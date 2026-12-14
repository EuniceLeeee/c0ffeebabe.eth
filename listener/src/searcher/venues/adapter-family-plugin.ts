import type { PlanFragment } from "./route-leg-adapter.js";
import { ethers } from "ethers";
import type { RouteVenueMid } from "./mid-readers.js";
import type { AllowedTaxonomy } from "./route-leg-adapter.js";
import {
  type FamilyId,
  type InstanceKey,
  type LineageId,
  type RouteKey,
} from "./adapter-family-identifiers.js";
import type {
  AdapterRequest,
  AdapterRequestResult,
  CanonicalSource,
  RequestProgram,
  RequestRequirements,
  StaticEvidenceProgram,
} from "./adapter-request-program.js";
import {
  hashCanonical,
  type CanonicalValue,
} from "./canonical-value.js";
import {
  assertBoundFamilyOwnedAction,
  type FamilyOwnedActionAdapter,
} from "./family-owned-action.js";
import type { SwapObservationCapability } from "./swap-observation.js";
import type { AmountQuoteReusePolicy } from "../amount-quote-continuity.js";

export type { FamilyOwnedActionAdapter } from "./family-owned-action.js";

export type DiscoverySourceKind =
  | "factory-log"
  | "landed-log"
  | "observed-call"
  | "address-surface"
  | "canonical-registry";

export type Hex4 = `0x${string}`;
export type Hex32 = `0x${string}`;

export interface AbiArgumentProjection {
  readonly index: number;
  readonly type: string;
  readonly name: string;
}

export interface CallPattern {
  readonly id: string;
  readonly selector: Hex4;
  readonly signature: string;
  readonly candidateAddress:
    | { readonly from: "call-target" }
    | { readonly from: "argument"; readonly index: number };
  readonly argumentProjection?: readonly AbiArgumentProjection[];
}

export interface LogPattern {
  readonly id: string;
  readonly topic: Hex32;
  readonly signature: string;
  /**
   * How a logical instance is recovered when logs are emitted by shared
   * infrastructure instead of the instance address itself. Infrastructure
   * singleton addresses are identity sources; they are not instance
   * allowlists.
   */
  readonly emitter?:
    | { readonly mode: "address" }
    | {
        readonly mode:
          | "singleton-indexed-address"
          | "singleton-indexed-bytes32";
        readonly address: string;
        readonly topicIndex: number;
        readonly fromBlock: number;
      };
}

export interface AddressSurfacePattern {
  readonly id: string;
  readonly kind: "code-hash" | "interface" | "proxy-implementation";
  readonly fingerprint: string;
}

export type UnifiedObservation =
  | {
      readonly kind: "call";
      readonly source: CanonicalSource;
      readonly target: string;
      readonly sender?: string;
      readonly data: string;
      readonly transactionHash?: string;
      /** Supplied call-frame coordinates; retaining these never requests traces. */
      readonly traceAddress?: readonly number[];
      /** Source-bound input evidence, interpreted only by the owning declaration. */
      readonly opaque?: CanonicalValue;
      /** Historical nomination anchor when admission executes at a later source. */
      readonly evidenceSource?: CanonicalSource;
    }
  | {
      readonly kind: "log";
      readonly source: CanonicalSource;
      readonly address: string;
      readonly topics: readonly string[];
      readonly data: string;
      readonly transactionHash?: string;
    }
  | {
      readonly kind: "address-surface";
      readonly source: CanonicalSource;
      readonly address: string;
      readonly codeHash: string;
      readonly implementationWord: string;
      readonly interfaceFingerprints?: readonly string[];
      /**
       * Plugin-owned opaque payload (e.g. a cache-backed behavior-probe
       * sample). The framework never interprets it; the owning plugin's
       * decodeCandidate does. Without it the observation is still a valid
       * address surface for interface/proxy Families.
       */
      readonly opaque?: CanonicalValue;
    }
  | {
      /**
       * Projected factory-log incumbent surface: a pool admitted by a
       * factory bootstrap event. Carries the factory address, a canonical
       * pool-key projection, the last factory-log confirmation block, and
       * the raw bootstrap log (topic + topics + data) so catalog matching
       * and Family decodeCandidate can re-verify the admission.
       */
      readonly kind: "factory-log";
      readonly source: CanonicalSource;
      readonly factory: string;
      readonly poolKeyProjection: string;
      readonly lastFactoryLogBlock: number;
      readonly topic: Hex32;
      readonly topics: readonly string[];
      readonly data: string;
    };

/**
 * The only descriptor visible to central capture code. `opaqueBinding` is
 * interpreted synchronously by the owning plugin; the framework must never
 * branch on its fields or assign protocol meaning to it.
 */
export interface FamilyCaptureDescriptor {
  readonly familyId: FamilyId;
  readonly candidateIdentity: string;
  readonly source: CanonicalSource;
  readonly opaqueBinding: CanonicalValue;
}

export type CaptureObservationIntent =
  | {
      /**
       * A source-bound observation restored from the catalog-owned durable
       * inventory. The owning plugin validates that it matches one of its
       * declarations before the central executor is allowed to use it.
       */
      readonly kind: "provided-observation";
      readonly patternId: string;
      readonly observation: UnifiedObservation;
    }
  | {
      readonly kind: "address-surface";
      readonly patternId: string;
      readonly address: string;
      readonly interfaceFingerprints: readonly string[];
    }
  | {
      readonly kind: "declared-log";
      readonly patternId: string;
      readonly candidateIdentity: string;
    }
  | {
      readonly kind: "observed-call";
      readonly patternId: string;
      readonly transactionHash: string;
      readonly traceAddress: readonly number[];
    }
  | {
      readonly kind: "observed-log";
      readonly patternId: string;
      readonly transactionHash: string;
      readonly logIndex: number;
    };

export interface RouteCaptureVector {
  readonly kind: "route";
  readonly observations: readonly CaptureObservationIntent[];
  readonly amountIn: bigint;
  readonly minAmountOut: bigint;
  readonly executor: string;
  readonly runtimeEvidence: readonly RuntimeEvidence[];
}

export interface FundingCaptureVector {
  readonly kind: "funding";
  readonly assets: readonly string[];
  readonly bindings?: readonly FundingExecutionBinding[];
  readonly amount: bigint;
  readonly minProfit: bigint;
}

export interface CreditCaptureVector {
  readonly kind: "credit";
  readonly observations: readonly CaptureObservationIntent[];
  readonly collateralAmount: bigint;
  readonly debtBps: bigint;
  readonly minAmountOut: bigint;
  readonly executor: string;
  readonly runtimeEvidence: readonly RuntimeEvidence[];
}

export interface ClaimCaptureVector {
  readonly kind: "claim";
  readonly target: string;
  readonly tokenOut: string;
  readonly quotedSurplus: bigint;
  readonly executor: string;
}

export type FamilyCaptureVector =
  | RouteCaptureVector
  | FundingCaptureVector
  | CreditCaptureVector
  | ClaimCaptureVector;

export interface CaptureMaterializationSemantics {
  materialize(descriptor: FamilyCaptureDescriptor): FamilyCaptureVector;
}

export interface CaptureNominationInput {
  readonly address: string;
  readonly opaque: CanonicalValue;
  /**
   * Exact source observation that nominated this opaque candidate. The
   * framework only transports these canonical coordinates; a Family may use
   * them to recover protocol-owned calldata/identity without rescanning the
   * same history window. Retained candidates legitimately omit evidence.
   */
  readonly evidence?: {
    readonly transactionHash?: string;
    readonly blockNumber?: number;
    readonly blockHash?: string;
    readonly logIndex?: number;
  };
}

export interface CaptureNominationProvider {
  call(
    transaction: { readonly to: string; readonly data: string },
    blockTag?: number,
  ): Promise<string>;
  getCode(address: string, blockTag?: number): Promise<string>;
  getStorage(
    address: string,
    slot: string,
    blockTag?: number,
  ): Promise<string>;
  getLogs(filter: {
    readonly address?: string;
    readonly fromBlock?: number;
    readonly toBlock?: number;
    readonly topics?: readonly (string | null)[];
  }): Promise<readonly {
    readonly address: string;
    readonly topics: readonly string[];
    readonly data: string;
    readonly transactionHash?: string;
  }[]>;
  /**
   * Re-reads the real transaction receipt for a tx-bound nomination. The
   * plugin matches its declared log patterns against the receipt logs.
   */
  getTransactionReceipt(transactionHash: string): Promise<{
    readonly blockNumber?: number;
    readonly logs: readonly {
      readonly address: string;
      readonly topics: readonly string[];
      readonly data: string;
      readonly transactionHash?: string;
    }[];
  } | null>;
  /**
   * Optional transaction trace for tx-bound nominations (e.g. recovering a
   * real calldata frame from a recent log's transaction). Unavailable
   * implementations reject; the plugin then keeps the candidate unresolved
   * instead of fabricating evidence.
   */
  traceTransaction?(transactionHash: string): Promise<unknown>;
}

export interface CaptureNominationSemantics {
  nominate(input: {
    readonly nominations: readonly CaptureNominationInput[];
    readonly source: CanonicalSource;
    readonly provider: CaptureNominationProvider;
  }): Promise<readonly UnifiedObservation[]>;
}

/**
 * Retain-channel reverse-binding outcome. One outcome per input nomination,
 * in input order. "verified" carries the re-materialized observation (the
 * central pipeline still runs catalog matching + decodeCandidate + the
 * family lifecycle identity stage before admission); "unsupported" is an
 * explicit per-candidate refusal (the central pipeline then falls through
 * to the fresh nomination channel); "failed" is a chain-read failure
 * (same central fall-through). Plugin-owned semantics; the central
 * retained attestation decides channel order, never the plugin.
 */
export type ReverseBindingOutcome =
  | {
      readonly status: "verified";
      readonly observation: UnifiedObservation;
    }
  | { readonly status: "unsupported"; readonly reason: string }
  | { readonly status: "failed"; readonly reason: string };

/**
 * Plugin-owned retain-channel capability: re-materialize a real observation
 * for a cold candidate from chain truth (factory-child, registry-member,
 * PositionManager reverse lookup) without requiring recent activity. The
 * framework only executes the catalog-issued capability; no protocol
 * semantics in central paths.
 */
export interface CaptureReverseBindingSemantics {
  reverseBinding(input: {
    readonly nominations: readonly CaptureNominationInput[];
    readonly source: CanonicalSource;
    readonly provider: CaptureNominationProvider;
  }): Promise<readonly ReverseBindingOutcome[]>;
}

/**
 * Retain-channel declaration: either a real reverse-binding implementation
 * or an explicit unsupported declaration. The central retained attestation
 * reads this through the generated catalog projection (hasReverseBinding /
 * reverseBindingExplicitlyUnsupported / reverseBindingFor) and decides
 * channel order; the plugin only declares semantics.
 */
export type ReverseBindingDeclaration =
  | {
      readonly kind: "implementation";
      readonly reverseBinding:
        CaptureReverseBindingSemantics["reverseBinding"];
    }
  | { readonly kind: "explicitly-unsupported"; readonly reason: string };

/**
 * Framework-level declaration helper (no protocol semantics): declares a
 * family's retain channel as explicitly unsupported. Allowed by the
 * validator for swap/protocol/credit families; the central pipeline skips
 * the reverse-binding channel for that family and falls through to the
 * fresh nomination channel.
 */
export function explicitReverseBindingUnsupported(
  reason: string,
): ReverseBindingDeclaration {
  if (typeof reason !== "string" || reason.trim().length === 0) {
    throw new Error(
      "explicit reverse-binding unsupported reason must be a non-empty string",
    );
  }
  return Object.freeze({ kind: "explicitly-unsupported", reason });
}

export interface FamilyCandidate {
  readonly candidateKind: string;
}

/**
 * Canonical output of Funding discovery. Protocol-specific event layouts stay
 * inside the owning plugin; after decode the central rebuild only needs the
 * ERC20 asset that was proven by the observed funding event.
 */
export interface FundingTokenCandidate extends FamilyCandidate {
  readonly asset: string;
}

export type DiscoveryEvidenceChannel =
  | "nominate"
  | "tx-evidence"
  | "tx-evidence-or-reverse-binding";

/**
 * Candidate-source lanes a dynamic-discovery family owns. The central
 * coverage coordinator reads these through the generated catalog projection;
 * the plugin never maps sources itself.
 */
export type DiscoveryCandidateSourceKind =
  | "dex-token-domain"
  | "observed-interaction"
  | "canonical-registry";

export interface DiscoverySemantics<Candidate extends FamilyCandidate> {
  readonly sources: readonly DiscoverySourceKind[];
  /** Public-mempool shortlist only; never instance admission or coverage. */
  readonly canonicalIntakeTargets?: readonly string[];
  /**
   * Plugin-owned dynamic discovery candidate-source declaration (legacy
   * equivalent: "dex-token-domain" / "observed-interaction" /
   * "canonical-registry"). Only families that participate in the dynamic
   * protocol-discovery coverage coordinator declare this; address-surface
   * static families leave it unset and are excluded from coordinator
   * tracking. The central coordinator reads the declaration through the
   * generated catalog projection and never maps sources itself.
   */
  readonly candidateSources?: readonly DiscoveryCandidateSourceKind[];
  readonly callPatterns?: readonly CallPattern[];
  readonly logPatterns?: readonly LogPattern[];
  readonly addressSurfaces?: readonly AddressSurfacePattern[];
  /**
   * Required evidence channel declaration. Every route/protocol/credit
   * Family must state how the strict side re-derives its own admission
   * evidence: "nominate" means the plugin owns a nomination capability that
   * re-materializes real observations from opaque pool nominations;
   * "tx-evidence" means the Family admits only from real observed
   * transactions (verified txHash nominations whose receipts/traces the
   * strict side re-reads). "tx-evidence-or-reverse-binding" also permits a
   * declared cold state observation to enter the same identity lifecycle.
   * A Family with neither is rejected at definition
   * time, so a missing interface can never silently pass as "unresolved".
   * Legacy caches only nominate candidates; they never supply evidence.
   */
  /**
   * Retain-channel declaration (plugin-owned): reverse binding that
   * re-verifies a cold pool from chain truth without recent activity
   * (factory-child / registry-member / PositionManager). Either a real
   * implementation or an explicit unsupported declaration; the central
   * retained attestation decides channel order through the catalog
   * projection and never maps semantics itself.
   */
  readonly reverseBinding?: ReverseBindingDeclaration;
  /**
   * Plugin-owned declaration: the family's fresh nomination capability
   * consumes an opaque txHash seed (tx-bound nomination re-reading the real
   * receipt/trace). The central generic call-seed scanner only scans
   * candidates of families that declare this; log-reverse-lookup families
   * (which find their own recent logs) stay out of the scan. No protocol
   * semantics in central paths.
   */
  readonly txSeedNominations?: boolean;
  /**
   * Plugin-owned declaration: materialize the family's runtime evidence
   * from a real observed transaction (e.g. a tx-bound attestation derived
   * from the observation's transaction). The central descriptor builder
   * executes this capability for every family that declares it; families
   * without it carry an empty runtime-evidence list. The plugin declares
   * semantics; the central harness never interprets protocol payloads.
   */
  readonly runtimeEvidenceFromObservation?: (input: {
    readonly observation: UnifiedObservation;
    readonly source: CanonicalSource;
  }) => readonly RuntimeEvidence[];
  /**
   * Current-head route activation. The central dispatcher owns deadlines,
   * cancellation, read budgets and evidence hashing; the Family owns all
   * protocol-specific extraction and authorization reads.
   */
  readonly runtimeEvidenceRouteActivation?: {
    readonly mode: "current-head-block-scan";
    readonly scope: "family";
  };
  readonly pendingRuntimeEvidenceFromObservation?: (input: {
    readonly observation: UnifiedObservation;
    readonly source: CanonicalSource;
    call(read: {
      readonly to: string;
      readonly data: string;
    }): Promise<string>;
  }) => Promise<readonly RuntimeEvidence[]>;
  readonly evidenceChannel: DiscoveryEvidenceChannel;
  readonly nominate?: CaptureNominationSemantics;
  decodeCandidate(input: {
    readonly observation: UnifiedObservation;
    readonly matchedPatternId: string;
  }): Candidate | null;
  candidateKey(candidate: Candidate): string;
  /**
   * Plugin-owned instance nomination identity: the stable on-chain subject
   * (e.g. the protocol target) that all evidence rows for one instance
   * aggregate under. Defaults to the address surface; families whose
   * candidateKey embeds actor/pair/amount/txHash (so multiple evidence
   * rows map to one instance) declare this to dedupe at the instance
   * level without any central per-family branch.
   */
  readonly instanceNominationKey?: (candidate: unknown) => string;
  /** Family-owned physical pool projection. Declarative discovery derives it
   * from address/instance fields; handwritten address instances need no hook. */
  readonly candidatePoolIdentity?: (candidate: unknown) =>
    import("./candidate-pool-identity.js").CandidatePoolIdentity | null;
  /** Ordinary pool swaps share the default scope. Additive capabilities on
   * the same pool declare another scope; null disables cross-Family coverage. */
  readonly candidateCoverageScope?: string | null;
  /**
   * Legacy fallback replacement group for candidates without a physical pool
   * projection. Ordinary Swap pools use candidatePoolIdentity and scope. Equal keys
   * declare the same logical subject and the same complete capability, so a
   * currently verified member can cover the other nominations in one Ready
   * run. Independent capabilities must use different keys (or return null).
   * This only schedules work; it never grants another Family admission.
   */
  readonly candidateCoverageKey?: (candidate: unknown) => string | null;
}

export interface IdentityProvenance {
  readonly kind: string;
  readonly subject: string;
  readonly evidenceHash?: string;
}

export interface VerifiedIdentity {
  readonly familyId: FamilyId;
  readonly lineageId: LineageId;
  readonly subject: string;
  readonly provenance: readonly IdentityProvenance[];
}

export type IdentityVariantKind =
  | "factory-child"
  | "registry-member"
  | "standalone-contract"
  | "singleton-subinstance"
  | "custom";

export interface IdentityStepInput<
  Candidate extends FamilyCandidate,
  Evidence,
> {
  readonly candidate: Candidate;
  readonly evidence?: Evidence;
  readonly step: number;
  /** Central execution policy, snapshotted once per identity invocation.
   * Missing in isolated fixtures means exact comparison. Never a percentage. */
  readonly executionRoundingRawUnits?: bigint;
  /** Current central caller authority; never historical sender or JSON data. */
  readonly executor?: string;
  readonly transactionOrigin?: string;
  /** Current invocation cutoff supplied by the central runtime. Historical
   * discovery observations do not establish the source of binding reads. */
  readonly source?: CanonicalSource;
}

export type IdentityRejectReason = string;

export type IdentityDecision<Identity extends VerifiedIdentity> =
  | { readonly status: "continue" }
  | { readonly status: "verified"; readonly identity: Identity }
  | {
      readonly status: "chain-proven-rejected";
      readonly reasonCode: string;
      /** Request ids whose chain-proven outcomes (revert/empty/mismatch) prove the instance does not exist at the fixed cutoff. */
      readonly evidenceRequestIds: readonly string[];
    }
  | { readonly status: "retryable"; readonly reasonCode: string }
  | { readonly status: "invalid-program"; readonly reasonCode: string };

export interface IdentityVariant<
  Candidate extends FamilyCandidate,
  Identity extends VerifiedIdentity,
  Evidence = unknown,
> {
  readonly id: string;
  readonly kind: IdentityVariantKind;
  /** Explicitly binds the variant to the manifest lineage set. */
  readonly lineageId: LineageId;
  applies(candidate: Candidate): boolean;
  /** Optional asset facts interpreted by the Family. Central strict appends
   * standard metadata reads in this round and handles native ETH without
   * ERC20 calls. This is a declaration, not a separate identity lifecycle. */
  assets?(input: IdentityStepInput<Candidate, Evidence>): readonly import("../identity-asset-metadata.js").IdentityAssetDeclaration[];
  requirements(input: IdentityStepInput<Candidate, Evidence>): RequestRequirements;
  buildRequests(
    input: IdentityStepInput<Candidate, Evidence>,
  ): readonly AdapterRequest[];
  decode(input: {
    readonly step: IdentityStepInput<Candidate, Evidence>;
    readonly results: readonly AdapterRequestResult[];
    readonly assets?: readonly import("../identity-asset-metadata.js").IdentityAssetMetadata[];
  }): Evidence;
  decide(
    input: IdentityStepInput<Candidate, Evidence>,
  ): IdentityDecision<Identity>;
}

export interface IdentitySemantics<
  Candidate extends FamilyCandidate,
  Identity extends VerifiedIdentity,
> {
  /** Recheck identity/instance bindings before memo reuse at a new rebuild cutoff. */
  readonly memoReuse?: "recheck-identity";
  /** Statically bounded sequential rounds in a composed binding/proof program.
   * Explicit caller limits remain authoritative. Omitted preserves the default. */
  readonly requiredReadRounds?: number;
  readonly variants: readonly IdentityVariant<Candidate, Identity, unknown>[];
  identityKey(identity: Identity): string;
}

export type RuntimeRequirement =
  | {
      readonly kind: "source-state";
      readonly freshness: "pinned-block" | "current-head" | "tx-bound";
    }
  | {
      readonly kind: "execution-actor";
      readonly role: "executor" | "observed-sender" | "verified-actor";
    }
  | {
      readonly kind: "head-evidence";
      readonly scope: "family" | "instance";
      readonly evidenceKind: string;
    }
  | {
      readonly kind: "quote-completion";
      readonly mode: "return-data" | "return-or-revert-data" | "effect-delta";
    }
  | {
      readonly kind: "effect-observation";
      readonly effects: readonly (
        | "token-delta"
        | "native-delta"
        | "total-supply-delta"
        | "logs"
        | "trace"
      )[];
    }
  | {
      readonly kind: "extension-policy";
      readonly mode:
        | "proven-transparent"
        | "quote-and-final-sim"
        | "tx-bound"
        | "simulation-only";
      readonly extensionBinding: string;
    }
  | {
      readonly kind: "oracle-state";
      readonly oracleBinding: string;
      readonly maxSourceLagBlocks: number;
    }
  | {
      readonly kind: "opaque-payload";
      readonly slot: string;
      readonly evidenceKind: string;
    };

export interface RuntimeEvidence {
  readonly evidenceId: string;
  readonly familyId: FamilyId;
  readonly instanceKey?: InstanceKey;
  readonly kind: string;
  readonly scope: "source-block" | "head" | "transaction";
  readonly source: CanonicalSource;
  readonly txHash?: string;
  readonly evidenceHash: string;
  readonly sealedPayloadRef: string;
}

export interface FamilySharedBindingRef {
  readonly familyId: FamilyId;
  readonly bindingKind: string;
  readonly bindingKey: string;
  readonly fingerprint: string;
}

export interface SharedBindingRequestKey {
  readonly bindingKind: string;
  readonly bindingKey: string;
}

export interface SharedBindingSemantics<Descriptor> {
  references(descriptor: Descriptor): readonly SharedBindingRequestKey[];
  readonly program: RequestProgram<SharedBindingRequestKey, unknown>;
  canonicalProjection(input: unknown): CanonicalValue;
}

export interface CompiledInstanceDescriptor {
  readonly familyId: FamilyId;
  readonly lineageId: LineageId;
  readonly instanceKey: InstanceKey;
  readonly provenance: readonly IdentityProvenance[];
  readonly runtimeRequirements: readonly RuntimeRequirement[];
}

export interface InstanceSemantics<
  Identity extends VerifiedIdentity,
  Descriptor extends CompiledInstanceDescriptor,
  Draft extends object = Descriptor,
  StaticEvidence = unknown,
> {
  instanceKey(identity: Identity): InstanceKey;
  compileDraft(identity: Identity): Draft;
  readonly staticEvidence?: StaticEvidenceProgram<Draft, StaticEvidence>;
  finalizeDescriptor(input: {
    readonly identity: Identity;
    readonly draft: Draft;
    readonly staticEvidence?: StaticEvidence;
    readonly sharedBindings: readonly FamilySharedBindingRef[];
  }): Descriptor;
  staticBindingProjection(descriptor: Descriptor): CanonicalValue;
}

export interface RouteBindingRef {
  readonly bindingKey: string;
  readonly fingerprint: string;
}

export interface FamilyRouteDescriptor {
  readonly routeKey: RouteKey;
  readonly familyId: FamilyId;
  readonly lineageId: LineageId;
  readonly instanceKey: InstanceKey;
  readonly tokenIn: string;
  readonly tokenOut: string;
  /** Actual protocol settlement assets, not graph denomination. ERC20 is the
   * default. Native sides are bridged centrally; Family programs must perform
   * only the raw protocol operation, without their own wrap/unwrap. */
  readonly executionAssets?: {
    readonly input: "erc20" | "native";
    readonly output: "erc20" | "native";
  };
  readonly taxonomy: AllowedTaxonomy;
  readonly bindingRef: RouteBindingRef;
  readonly runtimeRequirements: readonly RuntimeRequirement[];
}

export interface FamilyGraphProjection {
  /** Family-owned root ActionAdapter for this route. */
  readonly routeActionAdapterId: string;
  /** Actual call/settlement target, which may differ from identity subject. */
  readonly executionTarget: string;
  /** Bound pool/manager address used by receipts; never substituted into calldata. */
  readonly observationTarget?: string;
  /** Typed logical resource ID used by receipts, distinct from execution identity. */
  readonly observationPoolId?: string;
  /** Stable venue identity without leaking protocol fields into TokenEdge. */
  readonly venueIdentity: CanonicalValue;
  /** Shared mutable resource across selectors/directions, independent of route identity. */
  readonly stateResourceKey?: string;
  /** Complete physical resource set for a composite execution route. */
  readonly stateResourceKeys?: readonly string[];
  /** Current executability and price are supplied by the funded startup table. */
  readonly executionVerification?: "startup-simulation";
  /** Identifies a central score/ranking row; the Family never supplies score. */
  readonly centralScoreKey?: string;
}

/** Startup pricing routing only. Not a Graph fingerprint or a replacement for
 * the Family's declared oracle, permission, time and other dependencies. */
export interface FamilyPricingPool {
  readonly poolAddress: string;
  readonly poolId?: string;
  readonly poolNamespace?: string;
  readonly resourceKey: string;
}
export interface RouteProjectionSemantics<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
> {
  project(input: { readonly descriptor: Descriptor }): readonly Route[];
  projectGraph(input: {
    readonly descriptor: Descriptor;
    readonly route: Route;
  }): FamilyGraphProjection;
  pricingPools?(input: { readonly descriptor: Descriptor; readonly route: Route }): readonly FamilyPricingPool[];
}

export interface CurrentPricingInput<PricingDescriptor, Route> {
  readonly descriptor: PricingDescriptor;
  readonly routes: readonly Route[];
  readonly source: CanonicalSource;
}

export interface BoundRequestProgram<Evidence> {
  readonly requirements: RequestRequirements;
  readonly requests: readonly AdapterRequest[];
  decode(results: readonly AdapterRequestResult[]): Evidence;
}

export interface RequestRoundEvidence {
  readonly results: readonly AdapterRequestResult[];
}

export function bindRequestResultRound(
  requirements: RequestRequirements,
  requests: readonly AdapterRequest[],
): BoundRequestProgram<RequestRoundEvidence> {
  return Object.freeze({
    requirements: Object.freeze({ ...requirements }),
    requests: Object.freeze([...requests]),
    decode(results: readonly AdapterRequestResult[]): RequestRoundEvidence {
      return Object.freeze({ results: Object.freeze([...results]) });
    },
  });
}

export function collectRequestProgramResults(
  initialResults: readonly AdapterRequestResult[],
  dependentEvidence: readonly unknown[],
): readonly AdapterRequestResult[] {
  const output = [...initialResults];
  for (const evidence of dependentEvidence) {
    if (
      evidence === null ||
      typeof evidence !== "object" ||
      !("results" in evidence) ||
      !Array.isArray((evidence as { readonly results?: unknown }).results)
    ) {
      throw new Error("dependent request round returned invalid evidence");
    }
    output.push(...(
      evidence as { readonly results: readonly AdapterRequestResult[] }
    ).results);
  }
  return Object.freeze(output);
}

export interface DependentRequestProgram<Input, Evidence> {
  requirements(input: Input): RequestRequirements;
  buildRequests(input: Input): readonly AdapterRequest[];
  buildDependentProgram?(input: {
    readonly programInput: Input;
    readonly completedRound: number;
    readonly initialResults: readonly AdapterRequestResult[];
    readonly priorEvidence: readonly unknown[];
  }): BoundRequestProgram<unknown> | null;
  decode(input: {
    readonly programInput: Input;
    readonly initialResults: readonly AdapterRequestResult[];
    readonly dependentEvidence: readonly unknown[];
  }): Evidence;
}

export interface MutationPricingEntry<PricingDescriptor, Route> {
  readonly descriptor: PricingDescriptor;
  readonly routes: readonly Route[];
  readonly stateKey: string;
  readonly dependencies: readonly string[];
}

/** Ready-root-local, synchronous event index. No RPC or dynamic state is captured. */
export interface CompiledMutationIndex {
  readonly dependencies: readonly string[];
  affectedStateKeys(input: { readonly observation: UnifiedObservation }): readonly string[];
}

/** Bind the returned runtime callback as strictly as definition-time methods. */
export function sealCompiledMutationIndex(input: CompiledMutationIndex): CompiledMutationIndex {
  const label = "compiled mutation index";
  assertPlainRecord(input, label);
  assertExactKeys(input, ["dependencies", "affectedStateKeys"], label);
  if (!Array.isArray(input.dependencies) || input.dependencies.some(key => typeof key !== "string" || key.length === 0)) {
    throw new Error("invalid compiled mutation dependencies");
  }
  // Keep neither the caller's mutable object nor its dependency array. A stable
  // resolver identity must not silently change behavior under the reader cache.
  const index: CompiledMutationIndex = {
    dependencies: Object.freeze([...input.dependencies]),
    affectedStateKeys: input.affectedStateKeys,
  };
  guardSynchronousMethod(index, "affectedStateKeys", `${label}.affectedStateKeys`, result => {
    if (!Array.isArray(result) || result.some(key => typeof key !== "string" || key.length === 0)) {
      throw new Error("invalid compiled mutation state keys");
    }
  });
  return Object.freeze(index);
}

export interface MutationSemantics<PricingDescriptor, Route> {
  /** Optional profile for ranking from a past, paid indication only. It is never
   * a claim about present output, execution success, or proof/cache reuse. */
  historicalRankTriggers?(entry:MutationPricingEntry<PricingDescriptor,Route>):
    {readonly economic:readonly string[];readonly assets:readonly string[];readonly constantIdentifiers?:readonly string[];
      /** Subset of assets whose verified market model is indifferent to another holder's zero-endpoint transfer. Ranking only. */
      readonly thirdPartySupplyIndependentAssets?:readonly string[];
      readonly managedPool?:{readonly manager:string;readonly poolId:string}}|undefined;
  /** Compile all directions together once, so shared events are decoded once. */
  compile?(input: {
    readonly entries: readonly MutationPricingEntry<PricingDescriptor, Route>[];
  }): CompiledMutationIndex;
  affectedStateKeys(input: {
    readonly descriptor: PricingDescriptor;
    readonly routes: readonly Route[];
    readonly observation: UnifiedObservation;
  }): readonly string[];
}

export interface LiveStateProjection<PricingDescriptor, Snapshot> {
  project(input: {
    readonly descriptor: PricingDescriptor;
    readonly snapshot: Snapshot;
  }): CanonicalValue;
}

export interface PricingSemantics<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  PricingDescriptor extends object,
  Snapshot extends object,
  Draft extends object = PricingDescriptor,
  StaticEvidence = unknown,
> {
  /** State-only is the default. Environment-sensitive prices opt into every source block. */
  readonly refreshPolicy?: "on-touch" | "each-block";
  /** Optional pure override for proven descriptor-specific variants. Uses only
   * issued descriptor/routes; no I/O, mutable state or source-time decisions. */
  refreshPolicyForInstance?(input: {
    readonly descriptor: PricingDescriptor;
    readonly routes: readonly Route[];
  }): "on-touch" | "each-block";
  stateKey(route: Route): string;
  staticBindingProjection(input: {
    readonly descriptor: Descriptor;
    readonly routes: readonly Route[];
  }): CanonicalValue;
  snapshotCompatibilityProjection(input: {
    readonly descriptor: Descriptor;
    readonly routes: readonly Route[];
  }): CanonicalValue;
  compileDraft(input: {
    readonly descriptor: Descriptor;
    readonly stateKey: string;
    readonly routes: readonly Route[];
  }): Draft;
  readonly staticEvidence?: StaticEvidenceProgram<Draft, StaticEvidence>;
  finalizePricingDescriptor(input: {
    readonly draft: Draft;
    readonly staticEvidence?: StaticEvidence;
    readonly sharedBindings: readonly FamilySharedBindingRef[];
  }): PricingDescriptor;
  readonly current: {
    requirements(
      input: CurrentPricingInput<PricingDescriptor, Route>,
    ): RequestRequirements;
    buildRequests(
      input: CurrentPricingInput<PricingDescriptor, Route>,
    ): readonly AdapterRequest[];
    buildDependentProgram?(input: {
      readonly current: CurrentPricingInput<PricingDescriptor, Route>;
      readonly completedRound: number;
      readonly initialResults: readonly AdapterRequestResult[];
      readonly priorEvidence: readonly unknown[];
    }): BoundRequestProgram<unknown> | null;
    decodeSnapshot(input: {
      readonly descriptor: PricingDescriptor;
      readonly initialResults: readonly AdapterRequestResult[];
      readonly dependentEvidence: readonly unknown[];
    }): Snapshot;
    deriveMids(input: {
      readonly descriptor: PricingDescriptor;
      readonly snapshot: Snapshot;
      readonly routes: readonly Route[];
    }): ReadonlyMap<RouteKey, RouteVenueMid>;
    classifyUnavailable?(input: {
      readonly descriptor: PricingDescriptor;
      readonly snapshot: Snapshot;
      readonly routes: readonly Route[];
    }): ReadonlyMap<RouteKey, string>;
  };
  dependencies(input: {
    readonly descriptor: PricingDescriptor;
    readonly routes: readonly Route[];
  }): readonly string[];
  readonly mutation?: MutationSemantics<PricingDescriptor, Route>;
  readonly liveStateProjection?: LiveStateProjection<PricingDescriptor, Snapshot>;
}

/** Ordered, issuer-validated prior legs of the SAME trial. Not a state override
 * or a consumer-authored route hint. A supporting Family replays their state
 * effects before quoting the current leg; unsupported prefixes fail closed. */
export interface ExactQuotePrefixStep {
  readonly descriptor: CompiledInstanceDescriptor;
  readonly route: FamilyRouteDescriptor;
  readonly amountIn: bigint;
  readonly amountOut: bigint;
}

/** Identity of an underlying state object, not of the Family that accesses it.
 * Plugins sharing an object must use the same schema and immutable binding. */
export interface ExactTrialStateRef {
  readonly key: string;
  readonly schema: string;
  readonly binding: string;
  /** Opaque resources used by the value, including read-only dependencies. */
  readonly dependencies?: readonly string[];
}

export interface ExactTrialState {
  /** Missing means untouched in this trial. Incompatible bindings throw rather
   * than permitting a fresh chain read to overwrite an earlier mutation. */
  get(ref: ExactTrialStateRef): unknown | undefined;
}

export interface ExactTrialStateChange {
  readonly ref: ExactTrialStateRef;
  readonly value: unknown;
}

export interface ExactQuoteInput<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
> {
  readonly descriptor: Descriptor;
  readonly route: Route;
  readonly amountIn: bigint;
  readonly source: CanonicalSource;
  readonly executor: string;
  /** Framework-bound outer transaction sender; never supplied by quote consumers. */
  readonly transactionOrigin?: string;
  readonly runtimeEvidence: readonly RuntimeEvidence[];
  readonly prefix?: readonly ExactQuotePrefixStep[];
  /** Framework-owned, source-bound view of this ordered trial only. */
  readonly trialState?: ExactTrialState;
}

export interface ExactQuoteResult<Evidence> {
  readonly amountOut: bigint;
  readonly evidence: Evidence;
  /** Complete quote-relevant mutations for a trialState-capable method. */
  readonly stateChanges?: readonly ExactTrialStateChange[];
  /** Other changed resources (e.g. an inventory payment). Without an updated
   * cell, a later dependent read must fail rather than use the block baseline. */
  readonly stateEffects?: readonly string[];
}

export type LocalExactAttempt<Evidence> =
  | {
      readonly status: "quoted";
      readonly result: ExactQuoteResult<Evidence>;
    }
  | {
      readonly status: "not-applicable";
      readonly reason: string;
    };

/** Local amount math must state whether its execution effects are modeled.
 * An explicit limitation preserves independent quotes, never sequential proof. */
export type ExactLocalStateModel<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  Evidence,
> = {
  quote(input: ExactQuoteInput<Descriptor, Route>): LocalExactAttempt<Evidence>;
  readonly unsupportedReason?: never;
} | {
  readonly unsupportedReason: string;
  readonly quote?: never;
};

export type ExactMethod<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  Evidence,
> =
  | {
      readonly id: string;
      /** Zero-input identity only. Positive amounts enter a declared request
       * method even when its state is already available and needs no reads. */
      readonly kind: "local";
      quote(
        input: ExactQuoteInput<Descriptor, Route>,
      ): LocalExactAttempt<Evidence>;
    }
  | ({
      readonly id: string;
      readonly kind: "request-program";
      /** Replays the full input.prefix in order, in isolated trial state. */
      readonly sequentialPrefix?: true;
      /** This method reads only amount-independent state for local math.
       * All reads depend on the route's existing pricing state key and not
       * block environment or caller state. Central touched invalidation owns
       * retention; this is a data declaration, never a Family reuse hook. */
      readonly stateOnlyReads?: true;
      /** Optional Family guarantee for carrying an amount quote as pricing data.
       * Covers every transitive state/code dependency and excludes block-environment
       * dependence of method selection, requests and output. Absence means fresh
       * cross-block work; this never carries an execution/Exact authority handle. */
      readonly reusePolicy?: AmountQuoteReusePolicy;
      readonly program: DependentRequestProgram<
        ExactQuoteInput<Descriptor, Route>,
        ExactQuoteResult<Evidence>
      >;
    } & ({
      /** Every successful positive-input path quotes input.amountIn through
       * chain execution (call return/revert data or observed simulation effects).
       * Source reads plus a local formula are not chain-produced amount quotes.
       * This declares provenance, not capacity or final execution success. */
      readonly chainAmountQuote: true;
      readonly trialState?: never;
    } | {
      readonly chainAmountQuote?: never;
      /** A local formula must model its quote-relevant execution effects or
       * explicitly declare why it cannot. This is independent of cross-block
       * read reuse; existing trial cells must overlay any new source reads. */
      readonly trialState: ExactLocalStateModel<Descriptor, Route, Evidence>;
    }));

export type ExactRequestProgram<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  Evidence,
> = DependentRequestProgram<
  ExactQuoteInput<Descriptor, Route>,
  ExactQuoteResult<Evidence>
>;

export function localZeroExactMethod<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  Evidence,
>(
  id: string,
  quote: (
    input: ExactQuoteInput<Descriptor, Route>,
  ) => ExactQuoteResult<Evidence>,
): ExactMethod<Descriptor, Route, Evidence> {
  return Object.freeze({
    id,
    kind: "local" as const,
    quote(input: ExactQuoteInput<Descriptor, Route>): LocalExactAttempt<Evidence> {
      if (input.amountIn !== 0n) {
        return Object.freeze({
          status: "not-applicable" as const,
          reason: "positive input requires the next exact method",
        });
      }
      return Object.freeze({
        status: "quoted" as const,
        result: quote(input),
      });
    },
  });
}

export interface ExactQuoteSemantics<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  Evidence,
> {
  methods(
    input: ExactQuoteInput<Descriptor, Route>,
  ): readonly ExactMethod<Descriptor, Route, Evidence>[];
  cacheCompatibilityProjection(
    input: ExactQuoteInput<Descriptor, Route>,
  ): CanonicalValue;
}

export interface ExecutionEffectInput<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
> {
  readonly descriptor: Descriptor;
  readonly route: Route;
  readonly amountIn: bigint;
  readonly quotedAmountOut: bigint;
}

export type ExpectedEffect =
  | {
      readonly kind: "token-delta";
      readonly token: string;
      readonly account: "executor" | "route-target";
      readonly direction: "increase" | "decrease";
    }
  | {
      readonly kind: "native-delta";
      readonly account: "executor" | "route-target";
      readonly direction: "increase" | "decrease";
    }
  | {
      readonly kind: "total-supply-delta";
      readonly token: string;
      readonly direction: "increase" | "decrease";
    };

export interface ExecutionRuntimeHop {
  readonly adapterId: string;
  readonly target: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
}

export interface ExecutionPrewarmCall {
  readonly from: string;
  /** Empty means the central runtime binds the current hop target. */
  readonly to: string;
  readonly calldata: string;
  readonly gasLimit: number;
}

/**
 * Plugin-owned execution facts consumed before a concrete exact result exists.
 * The central runtime treats this as opaque projection data: it neither knows
 * the protocol nor compares adapter/family ids. Infrastructure singleton
 * addresses are permitted here, but instance admission remains an identity
 * capability and can never be granted by this projection.
 */
export interface ExecutionRuntimeProjection {
  readonly allowanceSpender: string | null;
  readonly prewarmQuoteCalls: readonly ExecutionPrewarmCall[];
}

export const NO_EXECUTION_RUNTIME_PROJECTION: ExecutionRuntimeProjection =
  Object.freeze({
    allowanceSpender: null,
    prewarmQuoteCalls: Object.freeze([]),
  });

export function hopTargetExecutionRuntimeProjection(input: {
  readonly hop: ExecutionRuntimeHop;
}): ExecutionRuntimeProjection {
  return Object.freeze({
    allowanceSpender: input.hop.target,
    prewarmQuoteCalls: Object.freeze([]),
  });
}

export interface ExecutionSemantics<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  ExactEvidence,
> {
  /** Optional quote-free runtime program, compiled solely from strict route
   * authority. Null explicitly preserves the quoted path for unsupported variants. */
  buildRuntimeLeg?(input: {
    /** Canonical source already validated by the execution issuer. */
    readonly source?: CanonicalSource;
    readonly descriptor: Descriptor;
    readonly route: Route;
    readonly executor: string;
    readonly transactionOrigin?: string;
    readonly runtimeEvidence: readonly RuntimeEvidence[];
    readonly settlement?: import("../../adapters/runtime-amount-program.js").RuntimeSettlementRequest;
  }): import("../../adapters/runtime-amount-program.js").RuntimeAmountLeg | null;
  runtimeProjection(input: {
    readonly hop: ExecutionRuntimeHop;
  }): ExecutionRuntimeProjection;
  buildFragment(input: {
    readonly descriptor: Descriptor;
    readonly route: Route;
    readonly amountIn: bigint;
    readonly quotedAmountOut: bigint;
    readonly minAmountOut: bigint;
    /** Central 0/1 raw-unit policy for actual input debit, not a change to
     * amountIn. Optional for existing callers; Families may default to zero. */
    readonly quoteToleranceRawUnits?: bigint;
    readonly exactEvidence: ExactEvidence;
    readonly executor: string;
    /** The immutable origin from the sealed Exact invocation, when available. */
    readonly transactionOrigin?: string;
    readonly runtimeEvidence: readonly RuntimeEvidence[];
  }): PlanFragment;
  expectedEffects(
    input: ExecutionEffectInput<Descriptor, Route>,
  ): readonly ExpectedEffect[];
}

export interface RuntimeEvidenceProgramInput<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
> {
  readonly descriptor: Descriptor;
  readonly route?: Route;
  readonly source: CanonicalSource;
}

export interface OptionalFamilySemantics<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
> {
  readonly pendingEvidence?: RequestProgram<
    RuntimeEvidenceProgramInput<Descriptor, Route>,
    RuntimeEvidence
  >;
  readonly preparedQuote?: RequestProgram<
    ExactQuoteInput<Descriptor, Route>,
    ExactQuoteResult<unknown>
  >;
}

export type FamilyDomain = "swap" | "protocol" | "funding" | "credit" | "claim";

/**
 * Deliberate extension boundary: the frozen inventory has no active liquidity
 * Family. There is therefore no defineLiquidityFamily constructor until a
 * separate share/accounting/position policy is specified and hashed.
 */
export const RESERVED_FAMILY_DOMAINS = Object.freeze(["liquidity"] as const);
export type ReservedFamilyDomain = (typeof RESERVED_FAMILY_DOMAINS)[number];

export interface FamilyManifest<Domain extends FamilyDomain> {
  readonly familyId: FamilyId;
  readonly domain: Domain;
  readonly ownedActionAdapterIds: readonly string[];
  readonly requiredInfraActionAdapterIds: readonly string[];
  readonly allowedTaxonomy: readonly AllowedTaxonomy[];
  readonly supportedLineages: readonly LineageId[];
  /**
   * Plugin-owned legacy universe pool-adapter labels (e.g. "univ2",
   * "erc4626"). These are provenance labels consumed by the file-backed
   * pool universe and universe deploy trust; they are never an admission
   * gate — identity/lineage remains the authority. The central pipeline
   * only reads this declaration through the generated catalog projection;
   * it never hardcodes a family-specific label table.
   */
  readonly poolAdapterIds?: readonly string[];
  /**
   * Plugin-owned route/edge action-adapter labels (e.g. "univ2-swap",
   * "univ4-unlock"). These are the edge-adapter provenance labels consumed
   * by the legacy-shaped route ownership projection (findForEdge /
   * edgeAdapterIds ownership scans); they are never an admission gate —
   * catalog action ownership remains the authority. The central pipeline
   * only reads this declaration through the generated catalog projection;
   * it never hardcodes a family-specific label table.
   */
  readonly edgeAdapterIds?: readonly string[];
  /**
   * Plugin-owned funding priorities (funding domain only). These are the
   * planning/liquidity priorities consumed by the legacy-shaped funding
   * projection (flash-loan framework ordering); they are never an
   * admission gate — the strict funding capability remains the authority.
   * The central pipeline only reads this declaration through the generated
   * catalog projection; it never hardcodes a family-specific priority table.
   */
  readonly fundingPriority?: {
    readonly planningPriority: number;
    readonly liquidityPriority: number;
  };
  /**
   * Protocol-edge admission flag (plugin-owned). Families that only admit
   * instances when the central protocol-edge topology switch is enabled
   * declare true here; swap families and credit default to false. The
   * central pipeline reads this through the generated catalog projection,
   * never by naming a family.
   */
  readonly requiresProtocolEdgesFlag?: boolean;
  /** Generic low-latency mutable pool-state projection; Swap-only. */
  readonly livePoolStateKind?:
    | "constant-product-v2"
    | "concentrated-v3"
    | "singleton-v4";
}

export interface LandedEventSpec {
  readonly patternIds: readonly string[];
  classify(input: {
    readonly observation: UnifiedObservation;
  }): "swap" | "mutation" | null;
}

export interface SwapObservedEffect {
  readonly kind: "swap" | "mutation";
  readonly canonicalPayload: CanonicalValue;
}

export interface SwapObservationSpec {
  readonly patternIds: readonly string[];
  decode(input: {
    readonly observation: UnifiedObservation;
  }): readonly SwapObservedEffect[];
}

export interface PoolMaterializationSpec {
  readonly patternIds: readonly string[];
  candidateBinding(input: {
    readonly observation: UnifiedObservation;
  }): CanonicalValue | null;
}

export interface LocalVictimApplySpec {
  apply(input: {
    readonly preState: CanonicalValue;
    readonly observation: UnifiedObservation;
  }): CanonicalValue | null;
}

export interface VictimOverlaySpec {
  build(input: {
    readonly observation: UnifiedObservation;
  }): CanonicalValue | null;
}

/**
 * Central observation code normalizes a swap victim before a Family replay is
 * attempted. Protocol-specific post-state facts remain opaque canonical data
 * until the owning Family validates them against its descriptor.
 */
export interface NormalizedSwapVictimImpact {
  readonly pool: string;
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly amountIn: bigint;
  readonly amountOut?: bigint;
  readonly exactPostState?: CanonicalValue;
}

export interface VictimReplayLocalResult {
  readonly postImpact: CanonicalValue;
  readonly amountOut: bigint;
}

export interface VictimReplayOverlayTokenDeal {
  readonly token: string;
  readonly to: string;
  readonly amount: string;
  readonly balanceSlot?: number;
}

export interface VictimReplayOverlayCall {
  readonly from: string;
  readonly to: string;
  readonly calldata: string;
  readonly gasLimit?: number;
  readonly allowanceSlot?: number;
}

/** Pure state-override/call intent. The Family never executes these calls. */
export interface VictimReplayOverlayIntent {
  readonly whale: string;
  readonly tokenDeals: readonly VictimReplayOverlayTokenDeal[];
  readonly preCalls: readonly VictimReplayOverlayCall[];
}

/**
 * Full victim replay is one coherent capability: the Family binds a
 * normalized impact to one of its prepared routes, derives an optional local
 * and exact post-state, and constructs a pure overlay intent. Wall-clock time,
 * I/O and execution remain central concerns.
 */
export interface VictimReplaySpec<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
> {
  bind(input: {
    readonly descriptor: Descriptor;
    readonly routes: readonly Route[];
    readonly impact: NormalizedSwapVictimImpact;
  }): Route | null;
  applyLocal(input: {
    readonly descriptor: Descriptor;
    readonly route: Route;
    readonly preState: CanonicalValue;
    readonly impact: NormalizedSwapVictimImpact;
    readonly source: CanonicalSource;
  }): VictimReplayLocalResult | null;
  exactPostState?(input: {
    readonly descriptor: Descriptor;
    readonly route: Route;
    readonly impact: NormalizedSwapVictimImpact;
    readonly source: CanonicalSource;
  }): CanonicalValue | null;
  buildOverlay(input: {
    readonly descriptor: Descriptor;
    readonly route: Route;
    readonly impact: NormalizedSwapVictimImpact;
    readonly source: CanonicalSource;
    /** Central deterministic transaction validity, expressed in Unix seconds. */
    readonly validUntil: bigint;
  }): VictimReplayOverlayIntent | null;
}

export interface OracleVictimSpec {
  readonly callPatterns: readonly CallPattern[];
  /** Public-mempool shortlist only; never instance admission or coverage. */
  readonly canonicalIntakeTargets?: readonly string[];
  /** Matching stays Family-owned in decode(); this declares the generic effect. */
  readonly runtimeDetection: {
    readonly id: string;
    readonly affectedEdges: readonly {
      readonly adapterId: string;
      readonly target?: string;
      readonly tokenIn?: string;
      readonly tokenOut?: string;
    }[];
    readonly priceProbe: {
      readonly signature: string;
      readonly functionName: string;
      readonly amountIn: bigint;
      readonly outputIndex: number;
    };
    readonly maxSearchHops: number;
  };
  decode(input: {
    readonly observation: UnifiedObservation;
  }): CanonicalValue | null;
}

export interface SwapDomainSemantics<
  Descriptor extends CompiledInstanceDescriptor = CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor = FamilyRouteDescriptor,
> {
  /** Optional receipt semantics. Execution-only swap routes need neither. */
  readonly landedEvents?: LandedEventSpec;
  readonly observation?: SwapObservationSpec;
  /** Family-owned receipt batching/decoding projected into the detector. */
  readonly receiptObservation?: SwapObservationCapability;
  readonly victimSupport:
    | "none"
    | "detect-only"
    | "local-apply"
    | "overlay"
    | "replay";
  readonly poolMaterialization?: PoolMaterializationSpec;
  readonly localApply?: LocalVictimApplySpec;
  readonly overlay?: VictimOverlaySpec;
  readonly replay?: VictimReplaySpec<Descriptor, Route>;
}

export type ProtocolCandidateKind =
  | "observed-call"
  | "address-surface"
  | "factory-child"
  | "registry-member"
  | "standalone-contract";

export interface ProtocolDomainSemantics {
  readonly candidateKinds: readonly ProtocolCandidateKind[];
  /** Parameter binding may be read-free only when every route defers execution
   * admission and pricing to the central funded startup simulation. */
  readonly activeBehaviorProof: "required" | "startup-simulation";
  readonly oracleVictim?: OracleVictimSpec;
}

/**
 * Funding is not a graph route. It publishes source-bound liquidity offers
 * and contributes the borrow/repayment envelope around a centrally assembled
 * plan. Keeping this shape separate prevents a flash provider from inventing
 * token routes, mids or an exact quote merely to enter the catalog.
 */
/** Selector-owned resource binding retained from observed input through Ready and issuance. */
export interface FundingExecutionBinding {
  readonly chainId: number;
  readonly provider: string;
  readonly selector: string;
  readonly signature: string;
  readonly asset: string;
  readonly tokenId?: string;
  readonly poolId?: string;
  readonly poolNamespace?: string;
  readonly arguments?: readonly CanonicalValue[];
  readonly immutableParameters?: readonly { readonly path: readonly number[]; readonly type: string; readonly value: CanonicalValue }[];
}

export interface FundingSourceDescriptor {
  readonly binding?: FundingExecutionBinding;
  readonly liquidityHolder?: string;
  /** Physical balance capacity: excludes execution selector/family. */
  readonly liquidityResourceKey?: string;
  readonly fundingId: string;
  readonly instanceKey: string;
  readonly provider: string;
  readonly stateKey: string;
  readonly asset: string;
  readonly requiredReadKeys: readonly string[];
}

export interface FundingOfferDescriptor {
  readonly binding?: FundingExecutionBinding;
  readonly liquidityHolder?: string;
  readonly liquidityResourceKey?: string;
  readonly feeRate?: bigint;
  readonly feeScale?: bigint;
  readonly fundingId: string;
  readonly asset: string;
  readonly maxBorrow: bigint;
  readonly fee: bigint;
  readonly actionAdapterId: string;
  readonly planningPriority: number;
  readonly liquidityPriority: number;
}

export interface FundingLiquidityProgramInput<
  Source extends FundingSourceDescriptor,
> {
  readonly assets: readonly string[];
  readonly sources: readonly Source[];
  readonly source: CanonicalSource;
}

export interface FundingLiquiditySemantics<
  Source extends FundingSourceDescriptor,
  Evidence,
> {
  sources(assets: readonly string[], bindings?: readonly FundingExecutionBinding[]): readonly Source[];
  readonly program: RequestProgram<
    FundingLiquidityProgramInput<Source>,
    Evidence
  > & Pick<DependentRequestProgram<FundingLiquidityProgramInput<Source>, Evidence>, "buildDependentProgram">;
  deriveOffers(input: {
    readonly evidence: Evidence;
    readonly sources: readonly Source[];
  }): readonly FundingOfferDescriptor[];
}

export interface FundingBorrowBuildInput {
  readonly offer: FundingOfferDescriptor;
  readonly amount: bigint;
  readonly minProfit: bigint;
  readonly children: readonly PlanFragment[];
}

export interface FundingRepaymentSemantics {
  /** Optional metadata for isolated historical definitions. Native funding binds these per offer. */
  readonly target?: string;
  readonly liquidityHolder?: string;
  readonly mode: "approve-pull" | "transfer";
  readonly paramShape?: "none" | "tokens-and-amounts";
  /** Resource metadata for one encoder-validated selected funding root. This
   * projection carries no liquidity or execution authority. */
  executionResource?(input: {
    readonly node: import("../../types.js").ResolvedPlanNode;
    readonly executor: string;
  }): FundingExecutionResource;
  buildBorrowFragment(input: FundingBorrowBuildInput): PlanFragment;
  buildRepaymentFragment(input: {
    readonly offer: FundingOfferDescriptor;
    readonly amount: bigint;
  }): PlanFragment;
}

export interface FundingExecutionResource {
  readonly fundingId: string;
  readonly target: string;
  readonly liquidityHolder: string;
  readonly liquidityResourceKey: string;
  readonly asset: string;
  readonly amount: bigint;
}

export interface FundingDomainSemantics<
  Source extends FundingSourceDescriptor = FundingSourceDescriptor,
  Evidence = unknown,
> {
  readonly liquidity: FundingLiquiditySemantics<Source, Evidence>;
  readonly repayment: FundingRepaymentSemantics;
}

export interface CreditRiskProgramInput<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
> {
  readonly descriptor: Descriptor;
  readonly route: Route;
  readonly collateralAmount: bigint;
  readonly debtBps: bigint;
  readonly source: CanonicalSource;
  readonly executor: string;
  /** Trusted outer sender from the central caller authority, not quote consumers. */
  readonly transactionOrigin?: string;
  readonly runtimeEvidence: readonly RuntimeEvidence[];
}

export interface CreditPositionSemantics<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
> {
  /** Credit routes always create a position until final simulation proves closure. */
  readonly lifecycle: "standing-position";
  readonly finalSafety: "position-and-repayment-required";
  positionKey(input: {
    readonly descriptor: Descriptor;
    readonly route: Route;
  }): string;
}

export interface CreditRiskSemantics<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  Evidence,
> {
  readonly debtBpsCandidates: readonly bigint[];
  readonly blocksPrefixInversion: true;
  readonly evidence?: RequestProgram<
    CreditRiskProgramInput<Descriptor, Route>,
    Evidence
  > & Pick<DependentRequestProgram<CreditRiskProgramInput<Descriptor, Route>, Evidence>, "buildDependentProgram">;
  quoteOutputByDebtBps(input: {
    readonly descriptor: Descriptor;
    readonly route: Route;
    readonly collateralAmount: bigint;
    readonly debtBps: bigint;
    readonly evidence?: Evidence;
  }): bigint;
}

export interface CreditDomainSemantics<
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  Evidence,
> {
  readonly activeBehaviorProof: "required";
  readonly position: CreditPositionSemantics<Descriptor, Route>;
  readonly risk: CreditRiskSemantics<Descriptor, Route, Evidence>;
}

export type ClaimTargetSource = {
  readonly kind: "claim-instances";
};

export interface ClaimIdentitySide {
  readonly sideKey: string;
  readonly tokenOut: string;
  readonly metadata?: CanonicalValue;
}

export interface ClaimDomainSemantics {
  readonly version: 1;
  readonly targetSource: ClaimTargetSource;
  readonly identity: {
    requirements(input: {
      readonly target: string;
      readonly source: CanonicalSource;
    }): RequestRequirements;
    buildRequests(input: {
      readonly target: string;
      readonly source: CanonicalSource;
    }): readonly AdapterRequest[];
    decode(input: {
      readonly target: string;
      readonly source: CanonicalSource;
      readonly results: readonly AdapterRequestResult[];
    }): readonly ClaimIdentitySide[];
  };
  readonly pricing: {
    readonly refreshPolicy: "each-block" | "on-touch";
    readonly programIds: readonly string[];
    buildRequests(input: {
      readonly target: string;
      readonly tokenOut: string;
      readonly sideKey: string;
      readonly metadata?: CanonicalValue;
      readonly source: CanonicalSource;
    }): readonly AdapterRequest[];
    decodeSurplus(input: {
      readonly target: string;
      readonly tokenOut: string;
      readonly sideKey: string;
      readonly metadata?: CanonicalValue;
      readonly source: CanonicalSource;
      readonly results: readonly AdapterRequestResult[];
    }): bigint;
    decodeSurplusDetail(input: {
      readonly target: string;
      readonly tokenOut: string;
      readonly sideKey: string;
      readonly metadata?: CanonicalValue;
      readonly source: CanonicalSource;
      readonly results: readonly AdapterRequestResult[];
    }): { readonly surplus: bigint; readonly deficit: boolean };
  };
  readonly execution: {
    buildCalldata(input: {
      readonly target: string;
      readonly tokenOut: string;
      readonly executor: string;
      readonly recipient: string;
      readonly sideKey?: string;
      readonly metadata?: CanonicalValue;
    }): string;
    buildPseudoLegProgram(input: {
      readonly target: string;
      readonly tokenOut: string;
      readonly executor: string;
      readonly recipient?: string;
      readonly sideKey?: string;
      readonly metadata?: CanonicalValue;
    }): string;
  };
}

/**
 * Capability applicability table: the single source of truth deciding which
 * plugin slots each Family domain requires, allows, or forbids. Every
 * per-domain plugin shape below is a projection of MasterTemplate through
 * this table - the framework never hardcodes a per-family branch.
 */
export type FamilyCapabilityRequirement = "required" | "optional" | "never";

export const FAMILY_CAPABILITY_APPLICABILITY = Object.freeze({
  swap: Object.freeze({
    manifest: "required",
    capture: "optional",
    discovery: "required",
    identity: "required",
    instance: "required",
    routes: "required",
    pricing: "required",
    exact: "required",
    execution: "required",
    sharedBindings: "optional",
    optional: "optional",
    actionAdapters: "required",
    swap: "required",
    protocol: "never",
    credit: "never",
    funding: "never",
    claim: "never",
  }),
  protocol: Object.freeze({
    manifest: "required",
    capture: "optional",
    discovery: "required",
    identity: "required",
    instance: "required",
    routes: "required",
    pricing: "required",
    exact: "required",
    execution: "required",
    sharedBindings: "optional",
    optional: "optional",
    actionAdapters: "required",
    swap: "never",
    protocol: "required",
    credit: "never",
    funding: "never",
    claim: "never",
  }),
  credit: Object.freeze({
    manifest: "required",
    capture: "optional",
    discovery: "required",
    identity: "required",
    instance: "required",
    routes: "required",
    pricing: "optional",
    exact: "optional",
    execution: "required",
    sharedBindings: "never",
    optional: "never",
    actionAdapters: "required",
    swap: "never",
    protocol: "never",
    credit: "required",
    funding: "never",
    claim: "never",
  }),
  funding: Object.freeze({
    manifest: "required",
    capture: "optional",
    discovery: "required",
    identity: "never",
    instance: "never",
    routes: "never",
    pricing: "never",
    exact: "never",
    execution: "never",
    sharedBindings: "never",
    optional: "never",
    actionAdapters: "required",
    swap: "never",
    protocol: "never",
    credit: "never",
    funding: "required",
    claim: "never",
  }),
  claim: Object.freeze({
    manifest: "required",
    capture: "optional",
    discovery: "required",
    identity: "never",
    instance: "never",
    routes: "never",
    pricing: "never",
    exact: "never",
    execution: "never",
    sharedBindings: "never",
    optional: "never",
    actionAdapters: "required",
    swap: "never",
    protocol: "never",
    credit: "never",
    funding: "never",
    claim: "required",
  }),
} as const satisfies Readonly<Record<FamilyDomain, Readonly<Record<FamilyCapabilityKey, FamilyCapabilityRequirement>>>>);

export type FamilyCapabilityKey =
  | "manifest" | "capture" | "discovery" | "identity" | "instance"
  | "routes" | "pricing" | "exact" | "execution"
  | "sharedBindings" | "optional" | "actionAdapters"
  | "swap" | "protocol" | "credit" | "funding" | "claim";

export type FamilyCapabilityApplicability = Readonly<
  Record<FamilyDomain, Readonly<Record<FamilyCapabilityKey, FamilyCapabilityRequirement>>>
>;

/** Literal lookup of one domain/key requirement from the table. */
type FamilyCapabilityRequirementFor<
  Domain extends FamilyDomain,
  Key extends FamilyCapabilityKey,
> = Domain extends "swap"
  ? (typeof FAMILY_CAPABILITY_APPLICABILITY)["swap"][Key]
  : Domain extends "protocol"
  ? (typeof FAMILY_CAPABILITY_APPLICABILITY)["protocol"][Key]
  : Domain extends "credit"
  ? (typeof FAMILY_CAPABILITY_APPLICABILITY)["credit"][Key]
  : Domain extends "claim"
  ? (typeof FAMILY_CAPABILITY_APPLICABILITY)["claim"][Key]
  : (typeof FAMILY_CAPABILITY_APPLICABILITY)["funding"][Key];

/** One capability slot projected through the applicability table. */
type FamilyCapabilitySlice<
  Domain extends FamilyDomain,
  Key extends FamilyCapabilityKey,
  Shape,
> = FamilyCapabilityRequirementFor<Domain, Key> extends "required"
  ? { readonly [P in Key]: Shape }
  : FamilyCapabilityRequirementFor<Domain, Key> extends "optional"
    ? { readonly [P in Key]?: Shape }
    // "never" projects to an empty shape: the key does not exist on the
    // plugin type, so "key" in plugin narrows correctly and excess-key
    // checks reject supplying it.
    : Record<never, never>;

/**
 * MasterTemplate: the single family plugin template. Every domain-specific
 * plugin shape below is a projection of this template through the capability
 * applicability table (required / optional / never), so a future domain
 * (e.g. LP) picks its slots without touching central dispatch.
 */
export type MasterTemplate<
  Domain extends FamilyDomain,
  Candidate extends FamilyCandidate,
  Identity extends VerifiedIdentity,
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  PricingDescriptor extends object,
  PricingSnapshot extends object,
  ExactEvidence,
  InstanceDraft extends object = Descriptor,
  PricingDraft extends object = PricingDescriptor,
  InstanceStaticEvidence = unknown,
  PricingStaticEvidence = unknown,
  Source extends FundingSourceDescriptor = FundingSourceDescriptor,
  LiquidityEvidence = unknown,
  RiskEvidence = unknown,
> =
  FamilyCapabilitySlice<Domain, "manifest", FamilyManifest<Domain>> &
  FamilyCapabilitySlice<Domain, "capture", CaptureMaterializationSemantics> &
  FamilyCapabilitySlice<Domain, "discovery", DiscoverySemantics<Candidate>> &
  FamilyCapabilitySlice<Domain, "identity", IdentitySemantics<Candidate, Identity>> &
  FamilyCapabilitySlice<Domain, "instance", InstanceSemantics<
    Identity,
    Descriptor,
    InstanceDraft,
    InstanceStaticEvidence
  >> &
  FamilyCapabilitySlice<Domain, "routes", RouteProjectionSemantics<Descriptor, Route>> &
  FamilyCapabilitySlice<Domain, "pricing", PricingSemantics<
    Descriptor,
    Route,
    PricingDescriptor,
    PricingSnapshot,
    PricingDraft,
    PricingStaticEvidence
  >> &
  FamilyCapabilitySlice<Domain, "exact", ExactQuoteSemantics<Descriptor, Route, ExactEvidence>> &
  FamilyCapabilitySlice<Domain, "execution", ExecutionSemantics<Descriptor, Route, ExactEvidence>> &
  FamilyCapabilitySlice<Domain, "sharedBindings", SharedBindingSemantics<Descriptor>> &
  FamilyCapabilitySlice<Domain, "optional", OptionalFamilySemantics<Descriptor, Route>> &
  FamilyCapabilitySlice<Domain, "actionAdapters", readonly FamilyOwnedActionAdapter[]> &
  FamilyCapabilitySlice<Domain, "swap", SwapDomainSemantics<Descriptor, Route>> &
  FamilyCapabilitySlice<Domain, "protocol", ProtocolDomainSemantics> &
  FamilyCapabilitySlice<Domain, "credit", CreditDomainSemantics<Descriptor, Route, RiskEvidence>> &
  FamilyCapabilitySlice<Domain, "funding", FundingDomainSemantics<Source, LiquidityEvidence>> &
  FamilyCapabilitySlice<Domain, "claim", ClaimDomainSemantics>;

/**
 * Swap projection: MasterTemplate<"swap"> with pricing/exact required by the
 * applicability table. Kept as a named type so production entries and the
 * thin defineSwapFamily wrapper stay unchanged.
 */
export type SwapFamilyPlugin<
  Candidate extends FamilyCandidate,
  Identity extends VerifiedIdentity,
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  PricingDescriptor extends object,
  PricingSnapshot extends object,
  ExactEvidence,
  InstanceDraft extends object = Descriptor,
  PricingDraft extends object = PricingDescriptor,
  InstanceStaticEvidence = unknown,
  PricingStaticEvidence = unknown,
> = MasterTemplate<
  "swap",
  Candidate,
  Identity,
  Descriptor,
  Route,
  PricingDescriptor,
  PricingSnapshot,
  ExactEvidence,
  InstanceDraft,
  PricingDraft,
  InstanceStaticEvidence,
  PricingStaticEvidence
>;

/** Protocol projection: MasterTemplate<"protocol">. */
export type ProtocolFamilyPlugin<
  Candidate extends FamilyCandidate,
  Identity extends VerifiedIdentity,
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  PricingDescriptor extends object,
  PricingSnapshot extends object,
  ExactEvidence,
  InstanceDraft extends object = Descriptor,
  PricingDraft extends object = PricingDescriptor,
  InstanceStaticEvidence = unknown,
  PricingStaticEvidence = unknown,
> = MasterTemplate<
  "protocol",
  Candidate,
  Identity,
  Descriptor,
  Route,
  PricingDescriptor,
  PricingSnapshot,
  ExactEvidence,
  InstanceDraft,
  PricingDraft,
  InstanceStaticEvidence,
  PricingStaticEvidence
>;

/** Credit projection: MasterTemplate<"credit"> (pricing/exact optional). */
export type CreditFamilyPlugin<
  Candidate extends FamilyCandidate,
  Identity extends VerifiedIdentity,
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  RiskEvidence,
  InstanceDraft extends object = Descriptor,
  InstanceStaticEvidence = unknown,
  PricingDescriptor extends object = object,
  PricingSnapshot extends object = object,
  PricingDraft extends object = PricingDescriptor,
  PricingStaticEvidence = unknown,
> = MasterTemplate<
  "credit",
  Candidate,
  Identity,
  Descriptor,
  Route,
  PricingDescriptor,
  PricingSnapshot,
  RiskEvidence,
  InstanceDraft,
  PricingDraft,
  InstanceStaticEvidence,
  PricingStaticEvidence,
  FundingSourceDescriptor,
  unknown,
  RiskEvidence
>;

/** Funding projection: MasterTemplate<"funding"> (public slices never). */
export type FundingFamilyPlugin<
  Source extends FundingSourceDescriptor,
  LiquidityEvidence,
  Candidate extends FundingTokenCandidate = FundingTokenCandidate,
> = MasterTemplate<
  "funding",
  Candidate,
  VerifiedIdentity,
  CompiledInstanceDescriptor,
  FamilyRouteDescriptor,
  object,
  object,
  unknown,
  object,
  object,
  unknown,
  object,
  Source,
  LiquidityEvidence,
  unknown
>;

/** Claim projection: MasterTemplate<"claim"> (no graph routes / flash). */
export type ClaimFamilyPlugin<
  Candidate extends FamilyCandidate = FamilyCandidate,
> = MasterTemplate<
  "claim",
  Candidate,
  VerifiedIdentity,
  CompiledInstanceDescriptor,
  FamilyRouteDescriptor,
  object,
  object,
  unknown,
  object,
  object,
  unknown,
  object,
  FundingSourceDescriptor,
  unknown,
  unknown
>;

export type AdapterFamilyPlugin<
  Candidate extends FamilyCandidate,
  Identity extends VerifiedIdentity,
  Descriptor extends CompiledInstanceDescriptor,
  Route extends FamilyRouteDescriptor,
  PricingDescriptor extends object,
  PricingSnapshot extends object,
  ExactEvidence,
  InstanceDraft extends object = Descriptor,
  PricingDraft extends object = PricingDescriptor,
  InstanceStaticEvidence = unknown,
  PricingStaticEvidence = unknown,
> =
  | SwapFamilyPlugin<
      Candidate,
      Identity,
      Descriptor,
      Route,
      PricingDescriptor,
      PricingSnapshot,
      ExactEvidence,
      InstanceDraft,
      PricingDraft,
      InstanceStaticEvidence,
      PricingStaticEvidence
    >
  | ProtocolFamilyPlugin<
      Candidate,
      Identity,
      Descriptor,
      Route,
      PricingDescriptor,
      PricingSnapshot,
      ExactEvidence,
      InstanceDraft,
      PricingDraft,
      InstanceStaticEvidence,
      PricingStaticEvidence
    >;

export type AnyFamilyPlugin = AdapterFamilyPlugin<
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any
>;

/**
 * Unified plugin contract indexed by domain. Every Family - swap, protocol,
 * credit, funding, and any future domain (e.g. LP) - is defined through this
 * single discriminated type: the required/optional/prohibited capability
 * slots are decided by the domain, not by which constructor was used. The
 * concrete per-domain interfaces below remain as type aliases so existing
 * production entries keep working unchanged.
 */
export type FamilyPlugin<Domain extends FamilyDomain> =
  Domain extends "swap"
    ? AnySwapFamilyPlugin
    : Domain extends "protocol"
    ? AnyProtocolFamilyPlugin
    : Domain extends "credit"
    ? AnyCreditFamilyPlugin
    : Domain extends "claim"
    ? AnyClaimFamilyPlugin
    : AnyFundingFamilyPlugin;

export type AnySwapFamilyPlugin = SwapFamilyPlugin<
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any
>;

export type AnyProtocolFamilyPlugin = ProtocolFamilyPlugin<
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any,
  any
>;

export type AnyCreditFamilyPlugin = CreditFamilyPlugin<
  FamilyCandidate,
  VerifiedIdentity,
  CompiledInstanceDescriptor,
  FamilyRouteDescriptor,
  unknown,
  object,
  unknown
>;

export type AnyFundingFamilyPlugin = FundingFamilyPlugin<
  FundingSourceDescriptor,
  unknown,
  FundingTokenCandidate
>;

export type AnyClaimFamilyPlugin = ClaimFamilyPlugin<FamilyCandidate>;

export type AnyStrictFamilyPlugin =
  | AdapterFamilyPlugin<any, any, any, any, any, any, any, any, any, any, any>
  | FundingFamilyPlugin<FundingSourceDescriptor, unknown>
  | ClaimFamilyPlugin<FamilyCandidate>
  | CreditFamilyPlugin<
      FamilyCandidate,
      VerifiedIdentity,
      CompiledInstanceDescriptor,
      FamilyRouteDescriptor,
      unknown,
      object,
      unknown
    >;

declare const definedFamilyPluginTypeBrand: unique symbol;

export type DefinedFamilyPlugin<Plugin> = Readonly<Plugin> & {
  readonly [definedFamilyPluginTypeBrand]: "defined-family-plugin";
};

export interface DefinedFamilyPluginContractSummary {
  readonly contractKind: "defined-family-plugin";
  readonly familyId: FamilyId;
  readonly domain: FamilyDomain;
  readonly supportedLineages: readonly LineageId[];
  readonly ownedActionAdapterIds: readonly string[];
  readonly requiredInfraActionAdapterIds: readonly string[];
  readonly suppliedActionAdapterIds: readonly string[];
  readonly taxonomy: readonly string[];
  readonly definitionBoundaryHash: string;
}

export type AnyDefinedFamilyPlugin = DefinedFamilyPlugin<AnyFamilyPlugin>;
export type AnyDefinedStrictFamilyPlugin = DefinedFamilyPlugin<
  AnyStrictFamilyPlugin
>;

type FamilyPluginForDomain<Domain extends FamilyDomain> = Extract<
  AnyStrictFamilyPlugin,
  { readonly manifest: { readonly domain: Domain } }
>;

const definedFamilyPlugins = new WeakMap<
  object,
  DefinedFamilyPluginContractSummary
>();

function pluginForDomain<Domain extends FamilyDomain>(
  plugin: AnyStrictFamilyPlugin,
  domain: Domain,
): FamilyPluginForDomain<Domain> {
  if (plugin.manifest.domain !== domain) {
    throw new Error(
      `family manifest domain ${plugin.manifest.domain} does not match ${domain}`,
    );
  }
  return plugin as FamilyPluginForDomain<Domain>;
}

/**
 * Domain capability key sets derived from the single applicability table -
 * the runtime validator consumes the same table that projects the types, so
 * a domain's required/optional/never slots can never drift apart.
 */
function requiredCapabilityKeys(domain: FamilyDomain): readonly string[] {
  return Object.freeze(
    (Object.entries(FAMILY_CAPABILITY_APPLICABILITY[domain]) as
      readonly (readonly [FamilyCapabilityKey, FamilyCapabilityRequirement])[])
      .filter(([, requirement]) => requirement === "required")
      .map(([key]) => key),
  );
}

function optionalCapabilityKeys(domain: FamilyDomain): readonly string[] {
  return Object.freeze(
    (Object.entries(FAMILY_CAPABILITY_APPLICABILITY[domain]) as
      readonly (readonly [FamilyCapabilityKey, FamilyCapabilityRequirement])[])
      .filter(([, requirement]) => requirement === "optional")
      .map(([key]) => key),
  );
}

export function defineSwapFamily<
  C extends FamilyCandidate,
  I extends VerifiedIdentity,
  D extends CompiledInstanceDescriptor,
  R extends FamilyRouteDescriptor,
  PD extends object,
  PS extends object,
  E,
  ID extends object = D,
  PDR extends object = PD,
  ISE = unknown,
  PSE = unknown,
>(
  plugin: SwapFamilyPlugin<C, I, D, R, PD, PS, E, ID, PDR, ISE, PSE>,
): DefinedFamilyPlugin<
  SwapFamilyPlugin<C, I, D, R, PD, PS, E, ID, PDR, ISE, PSE>
> {
  return defineFamily(plugin);
}

export function defineProtocolFamily<
  C extends FamilyCandidate,
  I extends VerifiedIdentity,
  D extends CompiledInstanceDescriptor,
  R extends FamilyRouteDescriptor,
  PD extends object,
  PS extends object,
  E,
  ID extends object = D,
  PDR extends object = PD,
  ISE = unknown,
  PSE = unknown,
>(
  plugin: ProtocolFamilyPlugin<C, I, D, R, PD, PS, E, ID, PDR, ISE, PSE>,
): DefinedFamilyPlugin<
  ProtocolFamilyPlugin<C, I, D, R, PD, PS, E, ID, PDR, ISE, PSE>
> {
  return defineFamily(plugin);
}

export function defineFundingFamily<
  S extends FundingSourceDescriptor,
  E,
  C extends FundingTokenCandidate,
>(
  plugin: FundingFamilyPlugin<S, E, C>,
): DefinedFamilyPlugin<FundingFamilyPlugin<S, E, C>> {
  return defineFamily(plugin);
}

export function defineClaimFamily<C extends FamilyCandidate>(
  plugin: ClaimFamilyPlugin<C>,
): DefinedFamilyPlugin<ClaimFamilyPlugin<C>> {
  return defineFamily(plugin);
}

export function defineCreditFamily<
  C extends FamilyCandidate,
  I extends VerifiedIdentity,
  D extends CompiledInstanceDescriptor,
  R extends FamilyRouteDescriptor,
  E,
  ID extends object = D,
  ISE = unknown,
  PD extends object = object,
  PS extends object = object,
  PDr extends object = PD,
  PSE = unknown,
>(
  plugin: CreditFamilyPlugin<C, I, D, R, E, ID, ISE, PD, PS, PDr, PSE>,
): DefinedFamilyPlugin<CreditFamilyPlugin<C, I, D, R, E, ID, ISE, PD, PS, PDr, PSE>> {
  return defineFamily(plugin);
}

export function assertDefinedFamilyPlugin(
  value: unknown,
): asserts value is AnyDefinedStrictFamilyPlugin {
  if (value === null || typeof value !== "object") {
    throw new Error("family plugin must be an object");
  }
  const stored = definedFamilyPlugins.get(value);
  if (!stored) {
    throw new Error(
      "family plugin must come from defineSwapFamily or defineProtocolFamily " +
        "or defineFundingFamily or defineCreditFamily or defineClaimFamily",
    );
  }
  if (!Object.isFrozen(value)) {
    throw new Error("defined family plugin boundary is not frozen");
  }
  const current = validateFamilyPlugin(
    value as AnyStrictFamilyPlugin,
    stored.domain,
  );
  if (current.definitionBoundaryHash !== stored.definitionBoundaryHash) {
    throw new Error("defined family plugin contract summary changed after definition");
  }
}

export function definedFamilyPluginContractSummary(
  plugin: AnyDefinedStrictFamilyPlugin,
): DefinedFamilyPluginContractSummary {
  assertDefinedFamilyPlugin(plugin);
  return definedFamilyPlugins.get(plugin)!;
}

function defineFamily<Plugin extends AnyStrictFamilyPlugin>(
  plugin: Plugin,
): DefinedFamilyPlugin<Plugin> {
  if (definedFamilyPlugins.has(plugin)) {
    throw new Error("family plugin has already been defined");
  }
  const summary = validateFamilyPlugin(plugin, plugin.manifest.domain);
  installSynchronousGuards(plugin, plugin.manifest.domain);
  deepFreezeDefinition(plugin, "plugin", new Set<object>());
  deepFreezeDefinition(summary, "contract summary", new Set<object>());
  definedFamilyPlugins.set(plugin, summary);
  return plugin as DefinedFamilyPlugin<Plugin>;
}

type SynchronousResultGuard = (
  result: unknown,
  args: readonly unknown[],
) => void;

function installSynchronousGuards(
  plugin: AnyStrictFamilyPlugin,
  domain: FamilyDomain,
): void {
  if (plugin.capture !== undefined) {
    guardSynchronousMethod(
      plugin.capture,
      "materialize",
      "capture.materialize",
      (result, args) => validateCaptureMaterializationResult(
        plugin,
        result,
        args,
      ),
    );
  }
  if (domain === "funding") {
    const fundingPlugin = pluginForDomain(plugin, "funding");
    const funding = fundingPlugin.funding;
    guardSynchronousMethod(
      funding.liquidity,
      "sources",
      "funding.liquidity.sources",
    );
    guardRequestProgram(
      funding.liquidity.program,
      "funding.liquidity.program",
    );
    if (funding.liquidity.program.buildDependentProgram !== undefined) {
      guardSynchronousMethod(funding.liquidity.program, "buildDependentProgram", "funding.liquidity.program.buildDependentProgram");
    }
    guardSynchronousMethod(
      funding.liquidity,
      "deriveOffers",
      "funding.liquidity.deriveOffers",
    );
    guardSynchronousMethod(
      funding.repayment,
      "buildBorrowFragment",
      "funding.repayment.buildBorrowFragment",
    );
    guardSynchronousMethod(
      funding.repayment,
      "buildRepaymentFragment",
      "funding.repayment.buildRepaymentFragment",
    );
    if (funding.repayment.executionResource !== undefined) {
      guardSynchronousMethod(funding.repayment, "executionResource", "funding.repayment.executionResource");
    }
    for (const action of fundingPlugin.actionAdapters) {
      assertBoundFamilyOwnedAction(action);
    }
    return;
  }

  if (domain === "claim") {
    const claimPlugin = pluginForDomain(plugin, "claim");
    const claim = claimPlugin.claim;
    guardSynchronousMethod(claimPlugin.discovery, "decodeCandidate", "discovery.decodeCandidate");
    guardSynchronousMethod(claimPlugin.discovery, "candidateKey", "discovery.candidateKey");
    guardSynchronousMethod(claim.identity, "requirements", "claim.identity.requirements");
    guardSynchronousMethod(claim.identity, "buildRequests", "claim.identity.buildRequests");
    guardSynchronousMethod(claim.identity, "decode", "claim.identity.decode");
    guardSynchronousMethod(claim.pricing, "buildRequests", "claim.pricing.buildRequests");
    guardSynchronousMethod(claim.pricing, "decodeSurplus", "claim.pricing.decodeSurplus");
    guardSynchronousMethod(claim.pricing, "decodeSurplusDetail", "claim.pricing.decodeSurplusDetail");
    guardSynchronousMethod(claim.execution, "buildCalldata", "claim.execution.buildCalldata");
    guardSynchronousMethod(claim.execution, "buildPseudoLegProgram", "claim.execution.buildPseudoLegProgram");
    for (const action of claimPlugin.actionAdapters) {
      assertBoundFamilyOwnedAction(action);
    }
    return;
  }

  const routedPlugin = domain === "credit"
    ? pluginForDomain(plugin, "credit")
    : domain === "swap"
    ? pluginForDomain(plugin, "swap")
    : pluginForDomain(plugin, "protocol");
  const startupSimulationProof = domain === "protocol" &&
    pluginForDomain(plugin, "protocol").protocol.activeBehaviorProof === "startup-simulation";
  const identityActiveProof = domain === "credit" || domain === "protocol" && !startupSimulationProof;

  guardSynchronousMethod(
    routedPlugin.discovery,
    "decodeCandidate",
    "discovery.decodeCandidate",
  );
  guardSynchronousMethod(
    routedPlugin.discovery,
    "candidateKey",
    "discovery.candidateKey",
  );
  guardSynchronousMethod(
    routedPlugin.identity,
    "identityKey",
    "identity.identityKey",
  );
  for (const variant of routedPlugin.identity.variants) {
    const label = `identity variant ${variant.id}`;
    guardSynchronousMethod(variant, "applies", `${label}.applies`);
    if (variant.assets !== undefined) guardSynchronousMethod(variant, "assets", `${label}.assets`);
    guardSynchronousMethod(
      variant,
      "requirements",
      `${label}.requirements`,
      identityActiveProof
        ? requireActiveProofRequirements
        : undefined,
    );
    guardSynchronousMethod(
      variant,
      "buildRequests",
      `${label}.buildRequests`,
      identityActiveProof
        ? requireActiveProofRequests
        : undefined,
    );
    guardSynchronousMethod(
      variant,
      "decode",
      `${label}.decode`,
      identityActiveProof
        ? requireActiveProofEvidence
        : undefined,
    );
    guardSynchronousMethod(
      variant,
      "decide",
      `${label}.decide`,
      identityActiveProof
        ? requireActiveProofDecision
        : undefined,
    );
  }

  guardSynchronousMethod(
    routedPlugin.instance,
    "instanceKey",
    "instance.instanceKey",
  );
  guardSynchronousMethod(
    routedPlugin.instance,
    "compileDraft",
    "instance.compileDraft",
  );
  guardSynchronousMethod(
    routedPlugin.instance,
    "finalizeDescriptor",
    "instance.finalizeDescriptor",
  );
  guardSynchronousMethod(
    routedPlugin.instance,
    "staticBindingProjection",
    "instance.staticBindingProjection",
  );
  if (routedPlugin.instance.staticEvidence !== undefined) {
    guardRequestProgram(
      routedPlugin.instance.staticEvidence,
      "instance.staticEvidence",
    );
  }

  guardSynchronousMethod(routedPlugin.routes, "project", "routes.project");
  guardSynchronousMethod(
    routedPlugin.routes,
    "projectGraph",
    "routes.projectGraph",
    startupSimulationProof ? requireStartupSimulationProjection : undefined,
  );
  if (routedPlugin.routes.pricingPools !== undefined)
    guardSynchronousMethod(routedPlugin.routes, "pricingPools", "routes.pricingPools", validatePricingPools);

  if (domain === "credit") {
    const creditPlugin = pluginForDomain(plugin, "credit");
    guardOptionalPriceCapabilities(creditPlugin);
    guardSynchronousMethod(
      creditPlugin.execution,
      "buildFragment",
      "execution.buildFragment",
    );
    guardSynchronousMethod(
      creditPlugin.execution,
      "expectedEffects",
      "execution.expectedEffects",
    );
    guardSynchronousMethod(
      creditPlugin.credit.position,
      "positionKey",
      "credit.position.positionKey",
    );
    guardSynchronousMethod(
      creditPlugin.credit.risk,
      "quoteOutputByDebtBps",
      "credit.risk.quoteOutputByDebtBps",
    );
    if (creditPlugin.credit.risk.evidence !== undefined) {
      guardRequestProgram(
        creditPlugin.credit.risk.evidence,
        "credit.risk.evidence",
      );
      if (creditPlugin.credit.risk.evidence.buildDependentProgram !== undefined) {
        guardSynchronousMethod(creditPlugin.credit.risk.evidence, "buildDependentProgram", "credit.risk.evidence.buildDependentProgram");
      }
    }
    for (const action of creditPlugin.actionAdapters) {
      assertBoundFamilyOwnedAction(action);
    }
    return;
  }

  const pricedPlugin = domain === "swap"
    ? pluginForDomain(plugin, "swap")
    : pluginForDomain(plugin, "protocol");

  guardOptionalPriceCapabilities(pricedPlugin);
  if (pricedPlugin.execution.buildRuntimeLeg !== undefined) {
    guardSynchronousMethod(pricedPlugin.execution, "buildRuntimeLeg", "execution.buildRuntimeLeg");
  }
  guardSynchronousMethod(
    pricedPlugin.execution,
    "buildFragment",
    "execution.buildFragment",
  );
  guardSynchronousMethod(
    pricedPlugin.execution,
    "expectedEffects",
    "execution.expectedEffects",
  );

  if (pricedPlugin.sharedBindings !== undefined) {
    guardSynchronousMethod(
      pricedPlugin.sharedBindings,
      "references",
      "sharedBindings.references",
    );
    guardSynchronousMethod(
      pricedPlugin.sharedBindings,
      "canonicalProjection",
      "sharedBindings.canonicalProjection",
    );
    guardRequestProgram(
      pricedPlugin.sharedBindings.program,
      "sharedBindings.program",
    );
  }
  if (pricedPlugin.optional?.pendingEvidence !== undefined) {
    guardRequestProgram(
      pricedPlugin.optional.pendingEvidence,
      "optional.pendingEvidence",
    );
  }
  if (pricedPlugin.optional?.preparedQuote !== undefined) {
    guardRequestProgram(
      pricedPlugin.optional.preparedQuote,
      "optional.preparedQuote",
    );
  }

  // Official Family-owned actions are synchronously guarded and frozen by
  // bindFamilyOwnedAction. Replacing their callbacks here would both destroy
  // that immutable ownership receipt and hide the real action implementation
  // behind an author-written mutable wrapper.
  for (const action of pricedPlugin.actionAdapters) {
    assertBoundFamilyOwnedAction(action);
  }

  if (domain === "swap") {
    const swap = pluginForDomain(plugin, "swap").swap;
    if (swap.landedEvents !== undefined) guardSynchronousMethod(swap.landedEvents, "classify", "swap.landedEvents.classify");
    if (swap.observation !== undefined) guardSynchronousMethod(swap.observation, "decode", "swap.observation.decode");
    if (swap.poolMaterialization !== undefined) {
      guardSynchronousMethod(
        swap.poolMaterialization,
        "candidateBinding",
        "swap.poolMaterialization.candidateBinding",
      );
    }
    if (swap.localApply !== undefined) {
      guardSynchronousMethod(swap.localApply, "apply", "swap.localApply.apply");
    }
    if (swap.overlay !== undefined) {
      guardSynchronousMethod(swap.overlay, "build", "swap.overlay.build");
    }
    if (swap.replay !== undefined) {
      guardSynchronousMethod(swap.replay, "bind", "swap.replay.bind");
      guardSynchronousMethod(
        swap.replay,
        "applyLocal",
        "swap.replay.applyLocal",
      );
      if (swap.replay.exactPostState !== undefined) {
        guardSynchronousMethod(
          swap.replay,
          "exactPostState",
          "swap.replay.exactPostState",
        );
      }
      guardSynchronousMethod(
        swap.replay,
        "buildOverlay",
        "swap.replay.buildOverlay",
      );
    }
  } else {
    const protocol = pluginForDomain(plugin, "protocol").protocol;
    if (protocol.oracleVictim !== undefined) {
      guardSynchronousMethod(
        protocol.oracleVictim,
        "decode",
        "protocol.oracleVictim.decode",
      );
    }
  }
}

function guardOptionalPriceCapabilities(plugin: {
  readonly pricing?: PricingSemantics<any, any, any, any, any, any>;
  readonly exact?: ExactQuoteSemantics<any, any, any>;
}): void {
  const { pricing, exact } = plugin;
  if (pricing !== undefined) {
    for (const method of ["stateKey", "staticBindingProjection", "snapshotCompatibilityProjection",
      "compileDraft", "finalizePricingDescriptor", "dependencies"] as const) {
      guardSynchronousMethod(pricing, method, `pricing.${method}`);
    }
    if (pricing.staticEvidence !== undefined) guardRequestProgram(pricing.staticEvidence, "pricing.staticEvidence");
    for (const method of ["requirements", "buildRequests", "decodeSnapshot", "deriveMids"] as const) {
      guardSynchronousMethod(pricing.current, method, `pricing.current.${method}`);
    }
    for (const method of ["buildDependentProgram", "classifyUnavailable"] as const) {
      if (pricing.current[method] !== undefined) guardSynchronousMethod(pricing.current, method, `pricing.current.${method}`);
    }
    if (pricing.mutation !== undefined) {
      guardSynchronousMethod(pricing.mutation, "affectedStateKeys", "pricing.mutation.affectedStateKeys");
      if(pricing.mutation.historicalRankTriggers!==undefined)guardSynchronousMethod(pricing.mutation,"historicalRankTriggers","pricing.mutation.historicalRankTriggers");
      if (pricing.mutation.compile !== undefined) guardSynchronousMethod(pricing.mutation, "compile", "pricing.mutation.compile");
    }
    if (pricing.liveStateProjection !== undefined) guardSynchronousMethod(pricing.liveStateProjection, "project", "pricing.liveStateProjection.project");
  }
  if (exact !== undefined) {
    guardSynchronousMethod(exact, "methods", "exact.methods", validateExactMethodStateDeclarations);
    guardSynchronousMethod(exact, "cacheCompatibilityProjection", "exact.cacheCompatibilityProjection");
  }
}

function guardRequestProgram(program: object, label: string): void {
  guardSynchronousMethod(program, "requirements", `${label}.requirements`);
  guardSynchronousMethod(program, "buildRequests", `${label}.buildRequests`);
  guardSynchronousMethod(program, "decode", `${label}.decode`);
  const reusePolicy = (program as { readonly reusePolicy?: unknown }).reusePolicy;
  if (
    reusePolicy !== null &&
    typeof reusePolicy === "object" &&
    "dependencyKeys" in reusePolicy
  ) {
    guardSynchronousMethod(
      reusePolicy,
      "dependencyKeys",
      `${label}.reusePolicy.dependencyKeys`,
    );
  }
}

function guardSynchronousMethod(
  owner: object,
  key: PropertyKey,
  label: string,
  resultGuard?: SynchronousResultGuard,
): void {
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  if (descriptor === undefined || !("value" in descriptor)) {
    throw new Error(`${label} must be an own data function`);
  }
  const original = descriptor.value;
  assertSynchronousFunction(original, label);
  deepFreezeDefinition(original, `${label} callback`, new Set<object>());
  const guarded = function (this: unknown, ...args: unknown[]): unknown {
    const result = Reflect.apply(original, this, args);
    assertNonThenable(result, label);
    resultGuard?.(result, args);
    return result;
  };
  try {
    Object.defineProperty(owner, key, { ...descriptor, value: guarded });
  } catch {
    throw new Error(`${label} must be mutable until its Family is defined`);
  }
}

function assertNonThenable(value: unknown, label: string): void {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    return;
  }
  let then: unknown;
  try {
    then = (value as { readonly then?: unknown }).then;
  } catch {
    throw new Error(`${label} returned an unreadable thenable`);
  }
  if (typeof then === "function") {
    throw new Error(`${label} returned a thenable; it must be synchronous`);
  }
}

function requireStartupSimulationProjection(result: unknown): void {
  if (result === null || typeof result !== "object" ||
      (result as { readonly executionVerification?: unknown }).executionVerification !== "startup-simulation") {
    throw new Error("parameter-only binding requires startup-simulation on every graph route");
  }
}

function requireActiveProofRequirements(result: unknown): void {
  if (
    result === null ||
    typeof result !== "object" ||
    !Array.isArray((result as { readonly transports?: unknown }).transports) ||
    (result as { readonly transports: readonly unknown[] }).transports.length === 0
  ) {
    throw new Error(
      "identity active behavior proof requires a transport",
    );
  }
}

function requireActiveProofRequests(result: unknown): void {
  if (!Array.isArray(result) || result.length === 0) {
    throw new Error(
      "identity active behavior proof requires at least one request",
    );
  }
}

function requireActiveProofEvidence(
  result: unknown,
  args: readonly unknown[],
): void {
  const input = args[0];
  const results = input !== null && typeof input === "object"
    ? (input as { readonly results?: unknown }).results
    : undefined;
  if (
    !Array.isArray(results) ||
    results.length === 0 ||
    results.some((item) =>
      item === null ||
      typeof item !== "object" ||
      typeof (item as { readonly ok?: unknown }).ok !== "boolean"
    ) ||
    !results.some((item) => item.ok === true) ||
    result === undefined
  ) {
    throw new Error(
      "identity active behavior proof requires successful results and explicit evidence",
    );
  }
  // runRequestProgram already enforces required requests and result bindings.
  // Optional failures remain visible to the Family, which owns proof sufficiency.
}

function requireActiveProofDecision(
  result: unknown,
  args: readonly unknown[],
): void {
  if (
    result === null ||
    typeof result !== "object" ||
    (result as { readonly status?: unknown }).status !== "verified"
  ) {
    return;
  }
  const input = args[0];
  const step = input !== null && typeof input === "object"
    ? (input as { readonly step?: unknown }).step
    : undefined;
  const evidence = input !== null && typeof input === "object"
    ? (input as { readonly evidence?: unknown }).evidence
    : undefined;
  if (typeof step !== "number" || step <= 0 || evidence === undefined) {
    throw new Error(
      "identity cannot verify before active behavior proof evidence",
    );
  }
}

function validateFamilyPlugin(
  plugin: AnyStrictFamilyPlugin,
  expectedDomain: FamilyDomain,
): DefinedFamilyPluginContractSummary {
  assertPlainRecord(plugin, "family plugin");
  assertExactTopLevelKeys(plugin, expectedDomain);
  const manifest = plugin.manifest;
  validateManifest(manifest, expectedDomain);
  if (plugin.capture !== undefined) validateCapture(plugin.capture);
  if (expectedDomain === "funding") {
    const fundingPlugin = pluginForDomain(plugin, "funding");
    validateDiscovery(fundingPlugin.discovery, expectedDomain);
    validateFundingDomain(
      fundingPlugin.funding,
      manifest,
    );
  } else if (expectedDomain === "claim") {
    const claimPlugin = pluginForDomain(plugin, "claim");
    validateDiscovery(claimPlugin.discovery, expectedDomain);
    validateClaimDomain(claimPlugin.claim, manifest);
  } else {
    const routedPlugin = expectedDomain === "credit"
      ? pluginForDomain(plugin, "credit")
      : expectedDomain === "swap"
      ? pluginForDomain(plugin, "swap")
      : pluginForDomain(plugin, "protocol");
    validateDiscovery(routedPlugin.discovery, expectedDomain);
    validateIdentity(routedPlugin.identity, manifest);
    validateInstance(routedPlugin.instance);
    validateRoutes(routedPlugin.routes);
    validateExecution(routedPlugin.execution);
    if (expectedDomain === "credit") {
      const creditPlugin = pluginForDomain(plugin, "credit");
      validateCreditDomain(creditPlugin.credit);
      if (creditPlugin.pricing !== undefined) validatePricing(creditPlugin.pricing);
      if (creditPlugin.exact !== undefined) validateExact(creditPlugin.exact);
    } else {
      const pricedPlugin = expectedDomain === "swap"
        ? pluginForDomain(plugin, "swap")
        : pluginForDomain(plugin, "protocol");
      validatePricing(pricedPlugin.pricing);
      validateExact(pricedPlugin.exact);
      if (pricedPlugin.sharedBindings !== undefined) {
        validateSharedBindings(pricedPlugin.sharedBindings);
      }
      if (pricedPlugin.optional !== undefined) {
        validateOptional(pricedPlugin.optional);
      }
    }
  }
  validateActions(plugin.actionAdapters, manifest);
  if (expectedDomain === "swap") {
    const swapPlugin = pluginForDomain(plugin, "swap");
    validateSwapDomain(
      swapPlugin.swap,
      swapPlugin.discovery,
    );
  } else if (expectedDomain === "protocol") {
    const protocolPlugin = pluginForDomain(plugin, "protocol");
    validateProtocolDomain(
      protocolPlugin.protocol,
      protocolPlugin.discovery,
      manifest as FamilyManifest<"protocol">,
    );
  }

  const supportedLineages = Object.freeze(
    [...manifest.supportedLineages].sort(),
  );
  const ownedActionAdapterIds = Object.freeze(
    [...manifest.ownedActionAdapterIds].sort(),
  );
  const requiredInfraActionAdapterIds = Object.freeze(
    [...manifest.requiredInfraActionAdapterIds].sort(),
  );
  const suppliedActionAdapterIds = Object.freeze(
    plugin.actionAdapters.map((action) => action.id).sort(),
  );
  const taxonomy = Object.freeze(
    manifest.allowedTaxonomy.map(taxonomyKey).sort(),
  );
  const discoveryPlugin = expectedDomain === "funding"
    ? pluginForDomain(plugin, "funding")
    : expectedDomain === "claim"
    ? pluginForDomain(plugin, "claim")
    : expectedDomain === "credit"
    ? pluginForDomain(plugin, "credit")
    : expectedDomain === "swap"
    ? pluginForDomain(plugin, "swap")
    : pluginForDomain(plugin, "protocol");
  const domainPolicy: CanonicalValue = expectedDomain === "funding"
    ? fundingDomainBoundary(pluginForDomain(plugin, "funding").funding)
    : expectedDomain === "claim"
    ? claimDomainBoundary(pluginForDomain(plugin, "claim").claim)
    : expectedDomain === "credit"
    ? creditDomainBoundary(pluginForDomain(plugin, "credit").credit)
    : null;
  const optionalCapabilities: readonly CanonicalValue[] =
    expectedDomain === "swap"
      ? pricedOptionalCapabilityNames(pluginForDomain(plugin, "swap"))
      : expectedDomain === "protocol"
      ? pricedOptionalCapabilityNames(pluginForDomain(plugin, "protocol"))
      : [];
  const identityVariants = expectedDomain === "funding" || expectedDomain === "claim"
    ? []
    : (expectedDomain === "credit"
      ? pluginForDomain(plugin, "credit")
      : expectedDomain === "swap"
      ? pluginForDomain(plugin, "swap")
      : pluginForDomain(plugin, "protocol")).identity.variants
      .map((variant) => ({
        id: variant.id,
        kind: variant.kind,
        lineageId: variant.lineageId,
        ...(variant.assets === undefined ? {} : { assets: "declared-settlement-v1" }),
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
  const boundary: CanonicalValue = {
    contractKind: "defined-family-plugin",
    familyId: manifest.familyId,
    domain: manifest.domain,
    supportedLineages,
    ownedActionAdapterIds,
    requiredInfraActionAdapterIds,
    suppliedActions: plugin.actionAdapters
      .map((action) => ({
        id: action.id,
        lineage: action.descriptor.lineage,
        edgeKind: action.descriptor.edgeKind,
        action: action.descriptor.action,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    taxonomy,
    capture: plugin.capture === undefined ? null : "plugin-materialized-v1",
    discoveryPatternIds:
      [...discoveryPatternIds(discoveryPlugin.discovery)].sort(),
    identityVariants,
    domainPolicy,
    optionalCapabilities,
  };
  return {
    contractKind: "defined-family-plugin",
    familyId: manifest.familyId,
    domain: manifest.domain,
    supportedLineages,
    ownedActionAdapterIds,
    requiredInfraActionAdapterIds,
    suppliedActionAdapterIds,
    taxonomy,
    definitionBoundaryHash: hashCanonical(boundary),
  };
}

function validateCapture(capture: CaptureMaterializationSemantics): void {
  assertPlainRecord(capture, "capture materialization");
  assertExactKeys(capture, ["materialize"], "capture materialization");
  assertSynchronousFunction(capture.materialize, "capture.materialize");
}

function validateCaptureMaterializationResult(
  plugin: AnyStrictFamilyPlugin,
  result: unknown,
  args: readonly unknown[],
): void {
  if (args.length !== 1) {
    throw new Error("capture.materialize requires exactly one descriptor");
  }
  const descriptor = args[0];
  assertPlainRecord(descriptor, "capture descriptor");
  assertExactKeys(
    descriptor as object,
    ["candidateIdentity", "familyId", "opaqueBinding", "source"],
    "capture descriptor",
  );
  const captureDescriptor = descriptor as unknown as FamilyCaptureDescriptor;
  if (captureDescriptor.familyId !== plugin.manifest.familyId) {
    throw new Error("capture descriptor Family does not match its plugin");
  }
  nonemptyString(
    captureDescriptor.candidateIdentity,
    "capture descriptor candidateIdentity",
  );
  validateCanonicalSource(captureDescriptor.source, "capture descriptor source");
  // This rejects functions, symbols, cycles and non-plain records before a
  // plugin can use opaque input as an escape hatch from the canonical model.
  hashCanonical(captureDescriptor.opaqueBinding);

  assertPlainRecord(result, "capture vector");
  const vector = result as FamilyCaptureVector;
  if (plugin.manifest.domain === "funding") {
    validateFundingCaptureVector(vector);
  } else if (plugin.manifest.domain === "claim") {
    validateClaimCaptureVector(vector);
  } else if (plugin.manifest.domain === "credit") {
    validateCreditCaptureVector(plugin, captureDescriptor, vector);
  } else {
    validateRouteCaptureVector(plugin, captureDescriptor, vector);
  }
  deepFreezeDefinition(vector, "capture vector", new Set<object>());
}

function validateRouteCaptureVector(
  plugin: AnyStrictFamilyPlugin,
  descriptor: FamilyCaptureDescriptor,
  vector: FamilyCaptureVector,
): void {
  if (vector.kind !== "route") {
    throw new Error(`${plugin.manifest.domain} capture must return a route vector`);
  }
  assertExactKeys(
    vector,
    [
      "amountIn",
      "executor",
      "kind",
      "minAmountOut",
      "observations",
      "runtimeEvidence",
    ],
    "route capture vector",
  );
  validatePositiveBigint(vector.amountIn, "route capture amountIn");
  validateNonnegativeBigint(
    vector.minAmountOut,
    "route capture minAmountOut",
  );
  validateAddress(vector.executor, "route capture executor");
  validateCaptureObservations(plugin, descriptor, vector.observations);
  validateCaptureRuntimeEvidence(
    plugin.manifest.familyId,
    descriptor.source,
    vector.runtimeEvidence,
  );
}

function validateFundingCaptureVector(vector: FamilyCaptureVector): void {
  if (vector.kind !== "funding") {
    throw new Error("funding capture must return a funding vector");
  }
  assertExactKeys(
    vector,
    ["amount", "assets", "bindings", "kind", "minProfit"],
    "funding capture vector",
    true,
    ["amount", "assets", "kind", "minProfit"],
  );
  if (!Array.isArray(vector.assets) || vector.assets.length === 0) {
    throw new Error("funding capture assets must be non-empty");
  }
  for (const asset of vector.assets) {
    validateAddress(asset, "funding capture asset");
  }
  if (new Set(vector.assets.map((asset) => asset.toLowerCase())).size !==
      vector.assets.length) {
    throw new Error("funding capture assets must be unique");
  }
  validatePositiveBigint(vector.amount, "funding capture amount");
  validateNonnegativeBigint(vector.minProfit, "funding capture minProfit");
}

function validateClaimCaptureVector(vector: FamilyCaptureVector): void {
  if (vector.kind !== "claim") {
    throw new Error("claim capture must return a claim vector");
  }
  assertExactKeys(
    vector,
    ["executor", "kind", "quotedSurplus", "target", "tokenOut"],
    "claim capture vector",
  );
  validateAddress(vector.target, "claim capture target");
  validateAddress(vector.tokenOut, "claim capture tokenOut");
  validateAddress(vector.executor, "claim capture executor");
  validatePositiveBigint(vector.quotedSurplus, "claim capture quotedSurplus");
}

function validateCreditCaptureVector(
  plugin: AnyStrictFamilyPlugin,
  descriptor: FamilyCaptureDescriptor,
  vector: FamilyCaptureVector,
): void {
  if (vector.kind !== "credit") {
    throw new Error("credit capture must return a credit vector");
  }
  assertExactKeys(
    vector,
    [
      "collateralAmount",
      "debtBps",
      "executor",
      "kind",
      "minAmountOut",
      "observations",
      "runtimeEvidence",
    ],
    "credit capture vector",
  );
  validatePositiveBigint(
    vector.collateralAmount,
    "credit capture collateralAmount",
  );
  validatePositiveBigint(vector.debtBps, "credit capture debtBps");
  if (vector.debtBps > 10_000n) {
    throw new Error("credit capture debtBps must not exceed 10000");
  }
  validateNonnegativeBigint(
    vector.minAmountOut,
    "credit capture minAmountOut",
  );
  validateAddress(vector.executor, "credit capture executor");
  validateCaptureObservations(plugin, descriptor, vector.observations);
  validateCaptureRuntimeEvidence(
    plugin.manifest.familyId,
    descriptor.source,
    vector.runtimeEvidence,
  );
}

function validateCaptureObservations(
  plugin: AnyStrictFamilyPlugin,
  descriptor: FamilyCaptureDescriptor,
  observations: readonly CaptureObservationIntent[],
): void {
  if (!Array.isArray(observations) || observations.length === 0) {
    throw new Error("capture observations must be non-empty");
  }
  if (!("discovery" in plugin)) {
    throw new Error("capture observations require discovery semantics");
  }
  const callPatternIds = new Set(
    (plugin.discovery.callPatterns ?? []).map((pattern) => pattern.id),
  );
  const logPatternIds = new Set(
    (plugin.discovery.logPatterns ?? []).map((pattern) => pattern.id),
  );
  const addressPatternIds = new Set(
    (plugin.discovery.addressSurfaces ?? []).map((pattern) => pattern.id),
  );
  for (const [index, observation] of observations.entries()) {
    const label = `capture observation ${index}`;
    assertPlainRecord(observation, label);
    switch (observation.kind) {
      case "provided-observation":
        assertExactKeys(
          observation,
          ["kind", "observation", "patternId"],
          label,
        );
        validateProvidedCaptureObservation(
          plugin,
          descriptor,
          observation.patternId,
          observation.observation,
          label,
        );
        break;
      case "address-surface":
        assertExactKeys(
          observation,
          ["address", "interfaceFingerprints", "kind", "patternId"],
          label,
        );
        assertCapturePattern(addressPatternIds, observation.patternId, label);
        validateAddress(observation.address, `${label} address`);
        if (!Array.isArray(observation.interfaceFingerprints)) {
          throw new Error(`${label} interfaceFingerprints must be an array`);
        }
        for (const fingerprint of observation.interfaceFingerprints) {
          nonemptyString(fingerprint, `${label} interface fingerprint`);
        }
        break;
      case "declared-log":
        assertExactKeys(
          observation,
          ["candidateIdentity", "kind", "patternId"],
          label,
        );
        assertCapturePattern(logPatternIds, observation.patternId, label);
        if (observation.candidateIdentity.toLowerCase() !==
            descriptor.candidateIdentity.toLowerCase()) {
          throw new Error(`${label} candidateIdentity is not descriptor-bound`);
        }
        break;
      case "observed-call":
        assertExactKeys(
          observation,
          ["kind", "patternId", "traceAddress", "transactionHash"],
          label,
        );
        assertCapturePattern(callPatternIds, observation.patternId, label);
        assertHex(observation.transactionHash, 32, `${label} transactionHash`);
        if (!Array.isArray(observation.traceAddress) ||
            observation.traceAddress.some((index: number) =>
              !Number.isSafeInteger(index) || index < 0
            )) {
          throw new Error(`${label} traceAddress must be nonnegative integers`);
        }
        break;
      case "observed-log":
        assertExactKeys(
          observation,
          ["kind", "logIndex", "patternId", "transactionHash"],
          label,
        );
        assertCapturePattern(logPatternIds, observation.patternId, label);
        assertHex(observation.transactionHash, 32, `${label} transactionHash`);
        if (!Number.isSafeInteger(observation.logIndex) ||
            observation.logIndex < 0) {
          throw new Error(`${label} logIndex must be a nonnegative integer`);
        }
        break;
      default:
        throw new Error(`${label} has unknown kind`);
    }
  }
}

function validateProvidedCaptureObservation(
  plugin: AnyStrictFamilyPlugin,
  descriptor: FamilyCaptureDescriptor,
  patternId: string,
  observation: UnifiedObservation,
  label: string,
): void {
  validateUnifiedCaptureObservation(observation, descriptor.source, label);
  if (!("discovery" in plugin)) {
    throw new Error(`${label} requires discovery semantics`);
  }
  const declared = observation.kind === "call"
    ? plugin.discovery.callPatterns?.some((pattern) =>
        pattern.id === patternId &&
        observation.data.slice(0, 10).toLowerCase() ===
          pattern.selector.toLowerCase()
      ) === true
    : observation.kind === "log"
      ? plugin.discovery.logPatterns?.some((pattern) =>
          pattern.id === patternId &&
          observation.topics[0]?.toLowerCase() === pattern.topic.toLowerCase()
        ) === true
      : observation.kind === "factory-log"
        ? plugin.discovery.logPatterns?.some((pattern) =>
            pattern.id === patternId &&
            observation.topic.toLowerCase() === pattern.topic.toLowerCase()
          ) === true
        : plugin.discovery.addressSurfaces?.some((pattern) => {
            if (pattern.id !== patternId) return false;
            if (pattern.kind === "code-hash") {
              return pattern.fingerprint.toLowerCase() ===
                observation.codeHash.toLowerCase();
            }
            if (pattern.kind === "proxy-implementation") {
              return !/^0x0{64}$/i.test(observation.implementationWord);
            }
            return observation.interfaceFingerprints?.includes(
              pattern.fingerprint,
            ) === true;
          }) === true;
  if (!declared) {
    throw new Error(`${label} does not match its plugin declaration`);
  }
}

function validateUnifiedCaptureObservation(
  observation: UnifiedObservation,
  source: CanonicalSource,
  label: string,
): void {
  assertPlainRecord(observation, `${label} observation`);
  validateCanonicalSource(observation.source, `${label} observation source`);
  if (
    observation.source.number !== source.number ||
    observation.source.generation !== source.generation ||
    observation.source.hash.toLowerCase() !== source.hash.toLowerCase()
  ) {
    throw new Error(`${label} observation is not descriptor-source-bound`);
  }
  switch (observation.kind) {
    case "call":
      validateAddress(observation.target, `${label} call target`);
      assertHexData(observation.data, `${label} call data`);
      break;
    case "log":
      validateAddress(observation.address, `${label} log address`);
      if (!Array.isArray(observation.topics) || observation.topics.length === 0) {
        throw new Error(`${label} log topics must be non-empty`);
      }
      for (const topic of observation.topics) {
        assertHex(topic, 32, `${label} log topic`);
      }
      assertHexData(observation.data, `${label} log data`);
      break;
    case "address-surface":
      validateAddress(observation.address, `${label} surface address`);
      assertHex(observation.codeHash, 32, `${label} code hash`);
      assertHex(observation.implementationWord, 32,
        `${label} implementation word`);
      break;
    case "factory-log":
      validateAddress(observation.factory, `${label} factory`);
      assertHex(observation.topic, 32, `${label} factory topic`);
      if (!Array.isArray(observation.topics) || observation.topics.length === 0) {
        throw new Error(`${label} factory topics must be non-empty`);
      }
      assertHexData(observation.data, `${label} factory data`);
      break;
  }
}

function assertCapturePattern(
  declared: ReadonlySet<string>,
  patternId: string,
  label: string,
): void {
  nonemptyString(patternId, `${label} patternId`);
  if (!declared.has(patternId)) {
    throw new Error(`${label} patternId is not declared by its plugin`);
  }
}

function validateCaptureRuntimeEvidence(
  family: FamilyId,
  source: CanonicalSource,
  evidence: readonly RuntimeEvidence[],
): void {
  if (!Array.isArray(evidence)) {
    throw new Error("capture runtimeEvidence must be an array");
  }
  for (const [index, item] of evidence.entries()) {
    const label = `capture runtimeEvidence ${index}`;
    assertPlainRecord(item, label);
    assertExactKeys(
      item,
      [
        "evidenceHash",
        "evidenceId",
        "familyId",
        "instanceKey",
        "kind",
        "scope",
        "sealedPayloadRef",
        "source",
        "txHash",
      ],
      label,
      true,
      [
        "evidenceHash",
        "evidenceId",
        "familyId",
        "kind",
        "scope",
        "sealedPayloadRef",
        "source",
      ],
    );
    if (item.familyId !== family) {
      throw new Error(`${label} Family is not plugin-bound`);
    }
    validateCanonicalSource(item.source, `${label} source`);
    if (hashCanonical({
      number: item.source.number,
      hash: item.source.hash,
      generation: item.source.generation,
    }) !== hashCanonical({
      number: source.number,
      hash: source.hash,
      generation: source.generation,
    })) {
      throw new Error(`${label} source is not descriptor-bound`);
    }
    nonemptyString(item.evidenceId, `${label} evidenceId`);
    nonemptyString(item.kind, `${label} kind`);
    if (!(["source-block", "head", "transaction"] as const)
      .includes(item.scope)) {
      throw new Error(`${label} scope is invalid`);
    }
    assertHex(item.evidenceHash, 32, `${label} evidenceHash`);
    if (!item.sealedPayloadRef.startsWith("onchain:") &&
        !ethers.isHexString(item.sealedPayloadRef)) {
      throw new Error(`${label} sealedPayloadRef must be onchain evidence or hex payload`);
    }
    if (item.txHash !== undefined) {
      assertHex(item.txHash, 32, `${label} txHash`);
    }
  }
}

function validateCanonicalSource(source: unknown, label: string): void {
  assertPlainRecord(source, label);
  assertExactKeys(source as object, ["generation", "hash", "number"], label);
  const value = source as CanonicalSource;
  if (!Number.isSafeInteger(value.number) || value.number < 0) {
    throw new Error(`${label}.number must be a nonnegative safe integer`);
  }
  if (!Number.isSafeInteger(value.generation) || value.generation < 0) {
    throw new Error(`${label}.generation must be a nonnegative safe integer`);
  }
  assertHex(value.hash, 32, `${label}.hash`);
}

function validateAddress(value: unknown, label: string): void {
  if (typeof value !== "string" || !ethers.isAddress(value)) {
    throw new Error(`${label} must be an EVM address`);
  }
}

function validateAddressList(
  values: readonly string[] | undefined,
  label: string,
): void {
  if (values === undefined) return;
  if (!Array.isArray(values)) throw new Error(`${label} must be an array`);
  const seen = new Set<string>();
  for (const value of values) {
    validateAddress(value, label);
    const normalized = ethers.getAddress(value).toLowerCase();
    if (normalized === ethers.ZeroAddress.toLowerCase() || seen.has(normalized)) {
      throw new Error(`${label} contains a duplicate or zero address`);
    }
    seen.add(normalized);
  }
}

function validatePositiveBigint(value: unknown, label: string): void {
  if (typeof value !== "bigint" || value <= 0n) {
    throw new Error(`${label} must be a positive bigint`);
  }
}

function validateNonnegativeBigint(value: unknown, label: string): void {
  if (typeof value !== "bigint" || value < 0n) {
    throw new Error(`${label} must be a nonnegative bigint`);
  }
}

function claimDomainBoundary(
  claim: FamilyPluginForDomain<"claim">["claim"],
): CanonicalValue {
  return {
    version: claim.version,
    targetSource: claim.targetSource,
    refreshPolicy: claim.pricing.refreshPolicy,
  };
}

function fundingDomainBoundary(
  funding: FamilyPluginForDomain<"funding">["funding"],
): CanonicalValue {
  return {
    binding: funding.repayment.target === undefined ? "selector-resource-per-offer" : "static-provider",
    target: funding.repayment.target ?? null,
    liquidityHolder: funding.repayment.liquidityHolder ?? null,
    repayment: funding.repayment.mode,
    paramShape: funding.repayment.paramShape ?? null,
    executionResource: funding.repayment.executionResource !== undefined,
  };
}

function creditDomainBoundary(
  credit: FamilyPluginForDomain<"credit">["credit"],
): CanonicalValue {
  return {
    activeBehaviorProof: credit.activeBehaviorProof,
    lifecycle: credit.position.lifecycle,
    finalSafety: credit.position.finalSafety,
    debtBpsCandidates: credit.risk.debtBpsCandidates,
    blocksPrefixInversion: credit.risk.blocksPrefixInversion,
  };
}

function pricedOptionalCapabilityNames(
  plugin:
    | FamilyPluginForDomain<"swap">
    | FamilyPluginForDomain<"protocol">,
): readonly CanonicalValue[] {
  return [
    plugin.sharedBindings === undefined ? null : "sharedBindings",
    plugin.optional?.pendingEvidence === undefined ? null : "pendingEvidence",
    plugin.optional?.preparedQuote === undefined ? null : "preparedQuote",
  ];
}

function assertExactTopLevelKeys(
  plugin: object,
  domain: FamilyDomain,
): void {
  const required = requiredCapabilityKeys(domain);
  const optional = optionalCapabilityKeys(domain);
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(plugin, key)) {
      throw new Error(`family plugin is missing required top-level capability ${key}`);
    }
  }
  for (const key of Reflect.ownKeys(plugin)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      throw new Error(
        `family plugin has unknown top-level capability ${String(key)}`,
      );
    }
    const descriptor = Object.getOwnPropertyDescriptor(plugin, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      throw new Error(
        `family plugin capability ${key} must be an enumerable data field`,
      );
    }
  }
}

function validateManifest(
  manifest: FamilyManifest<FamilyDomain>,
  expectedDomain: FamilyDomain,
): void {
  assertPlainRecord(manifest, "family manifest");
  assertExactKeys(manifest, [
    "allowedTaxonomy",
    "domain",
    "edgeAdapterIds",
    "familyId",
    "fundingPriority",
    "livePoolStateKind",
    "ownedActionAdapterIds",
    "poolAdapterIds",
    "requiresProtocolEdgesFlag",
    "requiredInfraActionAdapterIds",
    "supportedLineages",
  ], "family manifest", true, [
    "allowedTaxonomy",
    "domain",
    "familyId",
    "ownedActionAdapterIds",
    "requiredInfraActionAdapterIds",
    "supportedLineages",
  ]);
  if (manifest.domain !== expectedDomain) {
    throw new Error(
      `family manifest domain ${String(manifest.domain)} does not match ${expectedDomain}`,
    );
  }
  nonemptyString(manifest.familyId, "familyId");
  const owned = stringSet(
    manifest.ownedActionAdapterIds,
    "ownedActionAdapterIds",
    true,
  );
  const infra = stringSet(
    manifest.requiredInfraActionAdapterIds,
    "requiredInfraActionAdapterIds",
    false,
  );
  for (const actionId of owned) {
    if (infra.has(actionId)) {
      throw new Error(
        `${manifest.familyId} action ${actionId} cannot be both owned and shared infra`,
      );
    }
  }
  const lineages = stringSet(
    manifest.supportedLineages,
    "supportedLineages",
    true,
  );
  if (lineages.size !== manifest.supportedLineages.length) {
    throw new Error(`${manifest.familyId} duplicates a supported lineage`);
  }
  if (manifest.poolAdapterIds !== undefined) {
    stringSet(manifest.poolAdapterIds, "poolAdapterIds", true);
  }
  if (manifest.edgeAdapterIds !== undefined) {
    stringSet(manifest.edgeAdapterIds, "edgeAdapterIds", true);
    for (const edgeAdapterId of manifest.edgeAdapterIds) {
      if (!owned.has(edgeAdapterId)) {
        throw new Error(
          manifest.familyId + " edge adapter " + edgeAdapterId + " is not a family-owned action",
        );
      }
    }
  }
  if (manifest.fundingPriority !== undefined) {
    if (expectedDomain !== "funding") {
      throw new Error(
        manifest.familyId + " fundingPriority is only allowed for funding families",
      );
    }
    if (
      !Number.isSafeInteger(manifest.fundingPriority.planningPriority) ||
      !Number.isSafeInteger(manifest.fundingPriority.liquidityPriority)
    ) {
      throw new Error(
        manifest.familyId + " fundingPriority must be safe integers",
      );
    }
  }
  if (
    manifest.requiresProtocolEdgesFlag !== undefined &&
    typeof manifest.requiresProtocolEdgesFlag !== "boolean"
  ) {
    throw new Error(
      `${manifest.familyId} requiresProtocolEdgesFlag must be a boolean`,
    );
  }
  if (manifest.livePoolStateKind !== undefined) {
    if (expectedDomain !== "swap") {
      throw new Error(
        `${manifest.familyId} livePoolStateKind is only allowed for swap families`,
      );
    }
    if (!new Set([
      "constant-product-v2",
      "concentrated-v3",
      "singleton-v4",
    ]).has(manifest.livePoolStateKind)) {
      throw new Error(
        `${manifest.familyId} has unsupported livePoolStateKind`,
      );
    }
  }
  if (!Array.isArray(manifest.allowedTaxonomy) ||
      manifest.allowedTaxonomy.length === 0) {
    throw new Error(`${manifest.familyId} must declare allowed taxonomy`);
  }
  const taxonomy = new Set<string>();
  for (const item of manifest.allowedTaxonomy) {
    assertPlainRecord(item, "allowed taxonomy");
    assertExactKeys(item, ["protocolAction", "slotKind"], "allowed taxonomy", true);
    const key = taxonomyKey(item);
    if (taxonomy.has(key)) {
      throw new Error(`${manifest.familyId} duplicates taxonomy ${key}`);
    }
    taxonomy.add(key);
    if (expectedDomain === "swap") {
      if (item.slotKind !== "swap" || item.protocolAction !== undefined) {
        throw new Error(`${manifest.familyId} swap taxonomy must be swap/none`);
      }
    } else if (expectedDomain === "protocol" &&
        (item.slotKind !== "protocol" || item.protocolAction === undefined)) {
      throw new Error(
        `${manifest.familyId} protocol taxonomy requires protocolAction`,
      );
    } else if (expectedDomain === "claim" &&
        (item.slotKind !== "protocol" || item.protocolAction === undefined)) {
      throw new Error(
        `${manifest.familyId} claim taxonomy requires protocol/action`,
      );
    } else if (
      expectedDomain === "funding" &&
      (item.slotKind !== "flash" || item.protocolAction !== undefined)
    ) {
      throw new Error(`${manifest.familyId} funding taxonomy must be flash/none`);
    } else if (
      expectedDomain === "credit" &&
      (item.slotKind !== "lend" || item.protocolAction !== undefined)
    ) {
      throw new Error(`${manifest.familyId} credit taxonomy must be lend/none`);
    }
  }
}

function validateDiscovery(
  discovery: DiscoverySemantics<any>,
  domain: FamilyDomain,
): void {
  assertPlainRecord(discovery, "discovery semantics");
  assertExactKeys(
    discovery,
    [
      "addressSurfaces",
      "callPatterns",
      "canonicalIntakeTargets",
      "candidateSources",
      "candidateKey",
      "candidateCoverageKey",
      "candidatePoolIdentity",
      "candidateCoverageScope",
      "decodeCandidate",
      "evidenceChannel",
      "instanceNominationKey",
      "logPatterns",
      "nominate",
      "pendingRuntimeEvidenceFromObservation",
      "reverseBinding",
      "runtimeEvidenceRouteActivation",
      "runtimeEvidenceFromObservation",
      "sources",
      "txSeedNominations",
    ],
    "discovery semantics",
    true,
    ["candidateKey", "decodeCandidate", "evidenceChannel", "sources"],
  );
  if (discovery.candidateCoverageKey !== undefined &&
      typeof discovery.candidateCoverageKey !== "function") {
    throw new Error("discovery.candidateCoverageKey must be a function");
  }
  if (discovery.candidatePoolIdentity !== undefined &&
      typeof discovery.candidatePoolIdentity !== "function") {
    throw new Error("discovery.candidatePoolIdentity must be a function");
  }
  if (discovery.candidateCoverageScope !== undefined && discovery.candidateCoverageScope !== null &&
      (typeof discovery.candidateCoverageScope !== "string" ||
       !/^[a-z][a-z0-9:._-]*$/.test(discovery.candidateCoverageScope))) {
    throw new Error("discovery.candidateCoverageScope must be a canonical scope or null");
  }
  validateAddressList(
    discovery.canonicalIntakeTargets,
    "discovery canonicalIntakeTargets",
  );
  const activation = discovery.runtimeEvidenceRouteActivation;
  const pendingDerive = discovery.pendingRuntimeEvidenceFromObservation;
  if ((activation === undefined) !== (pendingDerive === undefined)) {
    throw new Error(
      "discovery runtime evidence activation requires a pending derivation",
    );
  }
  if (activation !== undefined) {
    assertPlainRecord(activation, "runtime evidence route activation");
    assertExactKeys(
      activation,
      ["mode", "scope"],
      "runtime evidence route activation",
    );
    if (
      activation.mode !== "current-head-block-scan" ||
      activation.scope !== "family"
    ) {
      throw new Error("unsupported runtime evidence route activation");
    }
    if (discovery.runtimeEvidenceFromObservation === undefined) {
      throw new Error(
        "pending runtime evidence requires ordinary observation derivation",
      );
    }
    if (typeof pendingDerive !== "function") {
      throw new Error(
        "discovery.pendingRuntimeEvidenceFromObservation must be a function",
      );
    }
  }
  // Retain-channel declaration is mandatory for every non-funding Family
  // (swap/protocol/credit): either a real reverse-binding implementation or
  // an explicit unsupported declaration. Funding discovery produces the
  // lender asset inventory and does not materialize venue instances through
  // this retain channel. A missing declaration is therefore a definition-
  // time failure only for non-funding families.
  if (domain !== "funding" && domain !== "claim" && discovery.reverseBinding === undefined) {
    throw new Error(
      "discovery must declare reverseBinding (implementation or " +
        "explicitly-unsupported) for swap/protocol/credit families",
    );
  }
  if (discovery.reverseBinding !== undefined) {
    assertPlainRecord(
      discovery.reverseBinding,
      "discovery reverse binding declaration",
    );
    assertExactKeys(
      discovery.reverseBinding,
      ["kind", "reason", "reverseBinding"],
      "discovery reverse binding declaration",
      true,
      ["kind"],
    );
    if (
      discovery.reverseBinding.kind === "implementation" &&
      typeof discovery.reverseBinding.reverseBinding !== "function"
    ) {
      throw new Error(
        "discovery reverseBinding implementation must declare a reverseBinding function",
      );
    }
    if (
      discovery.reverseBinding.kind === "implementation" &&
      typeof discovery.instanceNominationKey !== "function"
    ) {
      throw new Error(
        "discovery reverseBinding implementation must declare instanceNominationKey",
      );
    }
    if (
      discovery.reverseBinding.kind === "explicitly-unsupported" &&
      (typeof discovery.reverseBinding.reason !== "string" ||
        discovery.reverseBinding.reason.trim().length === 0)
    ) {
      throw new Error(
        "discovery reverseBinding explicitly-unsupported requires a non-empty reason",
      );
    }
    if (
      discovery.reverseBinding.kind !== "implementation" &&
      discovery.reverseBinding.kind !== "explicitly-unsupported"
    ) {
      throw new Error(
        "discovery reverseBinding declaration kind must be " +
          "\"implementation\" or \"explicitly-unsupported\"",
      );
    }
  }
  if (
    discovery.evidenceChannel !== "nominate" &&
    discovery.evidenceChannel !== "tx-evidence" &&
    discovery.evidenceChannel !== "tx-evidence-or-reverse-binding"
  ) {
    throw new Error(
      "discovery must declare a supported evidenceChannel",
    );
  }
  if (discovery.evidenceChannel === "nominate" &&
      discovery.nominate === undefined) {
    throw new Error(
      "discovery evidenceChannel=nominate requires a nominate capability",
    );
  }
  if (discovery.evidenceChannel !== "nominate" &&
      discovery.nominate !== undefined) {
    throw new Error(
      "discovery evidenceChannel=tx-evidence must not declare nominate; " +
        "pick one evidence channel",
    );
  }
  if (discovery.evidenceChannel !== "nominate" &&
      (discovery.callPatterns?.length ?? 0) === 0 &&
      (discovery.logPatterns?.length ?? 0) === 0) {
    throw new Error(
      "discovery evidenceChannel=tx-evidence requires call or log patterns " +
        "for receipt/trace decoding",
    );
  }
  if (discovery.evidenceChannel === "tx-evidence-or-reverse-binding" &&
      (discovery.reverseBinding?.kind !== "implementation" || !(discovery.addressSurfaces?.length))) {
    throw new Error("discovery state evidence requires a declared reverse binding and address surface");
  }
  if (discovery.nominate !== undefined) {
    assertPlainRecord(discovery.nominate, "discovery nomination semantics");
    assertExactKeys(
      discovery.nominate,
      ["nominate"],
      "discovery nomination semantics",
    );
    if (typeof discovery.nominate.nominate !== "function") {
      throw new Error("discovery nomination nominate must be a function");
    }
  }
  const sources = stringSet(discovery.sources, "discovery sources", true);
  const supported = new Set<DiscoverySourceKind>([
    "factory-log",
    "landed-log",
    "observed-call",
    "address-surface",
    "canonical-registry",
  ]);
  for (const source of sources) {
    if (!supported.has(source as DiscoverySourceKind)) {
      throw new Error(`unsupported discovery source ${source}`);
    }
  }
  const candidateSourceSet = new Set<DiscoveryCandidateSourceKind>([
    "dex-token-domain",
    "observed-interaction",
    "canonical-registry",
  ]);
  if (discovery.candidateSources !== undefined) {
    if (!Array.isArray(discovery.candidateSources) ||
        discovery.candidateSources.length === 0) {
      throw new Error(
        "discovery candidateSources must be a non-empty array when declared",
      );
    }
    for (const candidateSource of discovery.candidateSources) {
      if (!candidateSourceSet.has(candidateSource)) {
        throw new Error(
          `unsupported discovery candidateSource ${String(candidateSource)}`,
        );
      }
    }
    if (new Set(discovery.candidateSources).size !==
        discovery.candidateSources.length) {
      throw new Error("discovery candidateSources must not duplicate entries");
    }
  }
  assertSynchronousFunction(discovery.decodeCandidate, "discovery.decodeCandidate");
  assertSynchronousFunction(discovery.candidateKey, "discovery.candidateKey");
  const ids = discoveryPatternIds(discovery);
  if (ids.length === 0) {
    throw new Error("discovery must declare at least one pattern");
  }
  if (new Set(ids).size !== ids.length) {
    throw new Error("discovery pattern ids must be unique");
  }
  for (const pattern of discovery.callPatterns ?? []) {
    validateCallPattern(pattern, "call pattern");
  }
  for (const pattern of discovery.logPatterns ?? []) {
    validateLogPattern(pattern, "log pattern");
  }
  for (const pattern of discovery.addressSurfaces ?? []) {
    validateAddressSurfacePattern(pattern);
  }
}

function validateCallPattern(pattern: CallPattern, label: string): void {
  assertPlainRecord(pattern, label);
  assertExactKeys(
    pattern,
    [
      "argumentProjection",
      "candidateAddress",
      "id",
      "selector",
      "signature",
    ],
    label,
    true,
    ["candidateAddress", "id", "selector", "signature"],
  );
  assertIdentifier(pattern.id, `${label} id`);
  assertHex(pattern.selector, 4, `${label} ${pattern.id} selector`);
  assertIdentifier(pattern.signature, `${label} ${pattern.id} signature`);
  assertPlainRecord(
    pattern.candidateAddress,
    `${label} ${pattern.id} candidateAddress`,
  );
  switch (pattern.candidateAddress.from) {
    case "call-target":
      assertExactKeys(
        pattern.candidateAddress,
        ["from"],
        `${label} ${pattern.id} candidateAddress`,
      );
      break;
    case "argument":
      assertExactKeys(
        pattern.candidateAddress,
        ["from", "index"],
        `${label} ${pattern.id} candidateAddress`,
      );
      if (
        !Number.isInteger(pattern.candidateAddress.index) ||
        pattern.candidateAddress.index < 0
      ) {
        throw new Error(
          `${label} ${pattern.id} candidateAddress index must be non-negative`,
        );
      }
      break;
    default:
      throw new Error(
        `${label} ${pattern.id} has unsupported candidateAddress source`,
      );
  }
  if (pattern.argumentProjection !== undefined) {
    if (!Array.isArray(pattern.argumentProjection)) {
      throw new Error(`${label} ${pattern.id} argumentProjection must be an array`);
    }
    for (const projection of pattern.argumentProjection) {
      assertPlainRecord(projection, `${label} ${pattern.id} argument projection`);
      assertExactKeys(
        projection,
        ["index", "name", "type"],
        `${label} ${pattern.id} argument projection`,
      );
      if (!Number.isInteger(projection.index) || projection.index < 0) {
        throw new Error(
          `${label} ${pattern.id} argument projection index must be non-negative`,
        );
      }
      assertIdentifier(
        projection.name,
        `${label} ${pattern.id} argument projection name`,
      );
      assertIdentifier(
        projection.type,
        `${label} ${pattern.id} argument projection type`,
      );
    }
  }
}

function validateLogPattern(pattern: LogPattern, label: string): void {
  assertPlainRecord(pattern, label);
  assertExactKeys(pattern, ["emitter", "id", "signature", "topic"], label,
    true, ["id", "signature", "topic"]);
  assertIdentifier(pattern.id, `${label} id`);
  assertHex(pattern.topic, 32, `${label} ${pattern.id} topic`);
  assertIdentifier(pattern.signature, `${label} ${pattern.id} signature`);
  if (pattern.emitter === undefined) return;
  assertPlainRecord(pattern.emitter, `${label} ${pattern.id} emitter`);
  if (pattern.emitter.mode === "address") {
    assertExactKeys(
      pattern.emitter,
      ["mode"],
      `${label} ${pattern.id} emitter`,
    );
    return;
  }
  assertExactKeys(
    pattern.emitter,
    ["address", "fromBlock", "mode", "topicIndex"],
    `${label} ${pattern.id} emitter`,
  );
  if (
    pattern.emitter.mode !== "singleton-indexed-address" &&
    pattern.emitter.mode !== "singleton-indexed-bytes32"
  ) {
    throw new Error(`${label} ${pattern.id} has unsupported emitter mode`);
  }
  try {
    ethers.getAddress(pattern.emitter.address);
  } catch {
    throw new Error(`${label} ${pattern.id} emitter address is invalid`);
  }
  if (!Number.isSafeInteger(pattern.emitter.topicIndex) ||
      pattern.emitter.topicIndex < 1) {
    throw new Error(`${label} ${pattern.id} emitter topicIndex is invalid`);
  }
  if (!Number.isSafeInteger(pattern.emitter.fromBlock) ||
      pattern.emitter.fromBlock < 0) {
    throw new Error(`${label} ${pattern.id} emitter fromBlock is invalid`);
  }
}

function validateAddressSurfacePattern(pattern: AddressSurfacePattern): void {
  assertPlainRecord(pattern, "address surface");
  assertExactKeys(
    pattern,
    ["fingerprint", "id", "kind"],
    "address surface",
  );
  assertIdentifier(pattern.id, "address surface id");
  if (
    pattern.kind !== "code-hash" &&
    pattern.kind !== "interface" &&
    pattern.kind !== "proxy-implementation"
  ) {
    throw new Error(`address surface ${pattern.id} has unsupported kind`);
  }
  assertIdentifier(
    pattern.fingerprint,
    `address surface ${pattern.id} fingerprint`,
  );
}

function validateIdentity(
  identity: IdentitySemantics<any, any>,
  manifest: FamilyManifest<FamilyDomain>,
): void {
  assertPlainRecord(identity, "identity semantics");
  assertExactKeys(
    identity,
    ["identityKey", "memoReuse", "requiredReadRounds", "variants"],
    "identity semantics",
    false,
    ["identityKey", "variants"],
  );
  if (identity.memoReuse !== undefined && identity.memoReuse !== "recheck-identity") {
    throw new Error("identity.memoReuse must be recheck-identity when declared");
  }
  if (identity.requiredReadRounds !== undefined && (!Number.isSafeInteger(identity.requiredReadRounds) ||
      identity.requiredReadRounds < 1 || identity.requiredReadRounds > 256)) {
    throw new Error("identity.requiredReadRounds must be a bounded integer from 1 to 256");
  }
  assertSynchronousFunction(identity.identityKey, "identity.identityKey");
  if (!Array.isArray(identity.variants) || identity.variants.length === 0) {
    throw new Error(`${manifest.familyId} must declare an identity variant`);
  }
  const variantIds = new Set<string>();
  const variantLineages = new Set<string>();
  const allowedLineages = new Set<string>(manifest.supportedLineages);
  const kinds = new Set<IdentityVariantKind>([
    "factory-child",
    "registry-member",
    "standalone-contract",
    "singleton-subinstance",
    "custom",
  ]);
  for (const variant of identity.variants) {
    assertPlainRecord(variant, "identity variant");
    assertExactKeys(
      variant,
      [
        "applies",
        "assets",
        "buildRequests",
        "decide",
        "decode",
        "id",
        "kind",
        "lineageId",
        "requirements",
      ],
      "identity variant",
      false,
      ["applies", "buildRequests", "decide", "decode", "id", "kind", "lineageId", "requirements"],
    );
    const id = nonemptyString(variant.id, "identity variant id");
    if (variantIds.has(id)) throw new Error(`duplicate identity variant ${id}`);
    variantIds.add(id);
    if (!kinds.has(variant.kind)) {
      throw new Error(`identity variant ${id} has unsupported kind ${variant.kind}`);
    }
    const lineage = nonemptyString(variant.lineageId, `identity variant ${id} lineageId`);
    if (!allowedLineages.has(lineage)) {
      throw new Error(
        `identity variant ${id} lineage ${lineage} is absent from the manifest`,
      );
    }
    variantLineages.add(lineage);
    assertSynchronousFunction(variant.applies, `identity variant ${id}.applies`);
    if (variant.assets !== undefined) assertSynchronousFunction(variant.assets, `identity variant ${id}.assets`);
    assertSynchronousFunction(
      variant.requirements,
      `identity variant ${id}.requirements`,
    );
    assertSynchronousFunction(
      variant.buildRequests,
      `identity variant ${id}.buildRequests`,
    );
    assertSynchronousFunction(variant.decode, `identity variant ${id}.decode`);
    assertSynchronousFunction(variant.decide, `identity variant ${id}.decide`);
  }
  for (const lineage of allowedLineages) {
    if (!variantLineages.has(lineage)) {
      throw new Error(
        `${manifest.familyId} supported lineage ${lineage} has no identity variant`,
      );
    }
  }
}

function validateInstance(instance: InstanceSemantics<any, any, any, any>): void {
  assertPlainRecord(instance, "instance semantics");
  assertExactKeys(
    instance,
    [
      "compileDraft",
      "finalizeDescriptor",
      "instanceKey",
      "staticBindingProjection",
      "staticEvidence",
    ],
    "instance semantics",
    true,
    [
      "compileDraft",
      "finalizeDescriptor",
      "instanceKey",
      "staticBindingProjection",
    ],
  );
  assertSynchronousFunction(instance.instanceKey, "instance.instanceKey");
  assertSynchronousFunction(instance.compileDraft, "instance.compileDraft");
  assertSynchronousFunction(
    instance.finalizeDescriptor,
    "instance.finalizeDescriptor",
  );
  assertSynchronousFunction(
    instance.staticBindingProjection,
    "instance.staticBindingProjection",
  );
  if (instance.staticEvidence !== undefined) {
    validateRequestProgram(instance.staticEvidence, "instance.staticEvidence", true);
  }
}

function validatePricingPools(result:unknown):void {
  const label="routes.pricingPools";
  if(!Array.isArray(result)||result.length>256||Reflect.ownKeys(result).some(k=>typeof k!=="string"||k!=="length"&&!/^(0|[1-9]\d*)$/.test(k)))
    throw Error(label+" requires a bounded pool list");
  const keys=new Set<string>(),identities=new Set<string>();
  for(let i=0;i<result.length;i++){
    const descriptor=Object.getOwnPropertyDescriptor(result,i);if(!descriptor||!("value" in descriptor))throw Error(label+" requires dense data rows");
    const item=descriptor.value;assertPlainRecord(item,label);assertExactKeys(item,["poolAddress","poolId","poolNamespace","resourceKey"],label,true,["poolAddress","resourceKey"]);
    assertHex(item.poolAddress,20,label);if(ethers.getAddress(item.poolAddress)===ethers.ZeroAddress)throw Error(label+" requires a nonzero pool address");
    for(const k of ["poolId","poolNamespace","resourceKey"])if(Object.hasOwn(item,k)){
      const v=nonemptyString(item[k],label+"."+k);if(v.length>1024||/[\u0000-\u001f\u007f]/u.test(v))throw Error(label+" contains invalid data");
    }
    if(item.poolNamespace!==undefined&&item.poolId===undefined)throw Error(label+" requires poolId with namespace");
    const id=JSON.stringify([item.poolAddress.toLowerCase(),item.poolNamespace??null,item.poolId??null]);
    if(keys.has(item.resourceKey)||identities.has(id))throw Error(label+" repeated resource or pool");
    keys.add(item.resourceKey);identities.add(id);
  }
}
function validateRoutes(routes: RouteProjectionSemantics<any, any>): void {
  assertPlainRecord(routes, "route projection semantics");
  assertExactKeys(
    routes,
    ["project", "projectGraph","pricingPools"],
    "route projection semantics",true,["project","projectGraph"],
  );
  assertSynchronousFunction(routes.project, "routes.project");
  assertSynchronousFunction(routes.projectGraph, "routes.projectGraph");
  if(routes.pricingPools!==undefined)assertSynchronousFunction(routes.pricingPools,"routes.pricingPools");
}

function validatePricing(pricing: PricingSemantics<any, any, any, any, any, any>): void {
  assertPlainRecord(pricing, "pricing semantics");
  assertExactKeys(
    pricing,
    [
      "compileDraft",
      "current",
      "dependencies",
      "finalizePricingDescriptor",
      "liveStateProjection",
      "mutation",
      "snapshotCompatibilityProjection",
      "stateKey",
      "staticBindingProjection",
      "staticEvidence",
      "refreshPolicy",
      "refreshPolicyForInstance",
    ],
    "pricing semantics",
    true,
    [
      "compileDraft",
      "current",
      "dependencies",
      "finalizePricingDescriptor",
      "snapshotCompatibilityProjection",
      "stateKey",
      "staticBindingProjection",
    ],
  );
  if (pricing.refreshPolicy !== undefined && pricing.refreshPolicy !== "on-touch" && pricing.refreshPolicy !== "each-block") {
    throw new Error("pricing.refreshPolicy must be on-touch or each-block");
  }
  if (pricing.refreshPolicyForInstance !== undefined) {
    assertSynchronousFunction(pricing.refreshPolicyForInstance, "pricing.refreshPolicyForInstance");
  }
  assertSynchronousFunction(pricing.stateKey, "pricing.stateKey");
  assertSynchronousFunction(
    pricing.staticBindingProjection,
    "pricing.staticBindingProjection",
  );
  assertSynchronousFunction(
    pricing.snapshotCompatibilityProjection,
    "pricing.snapshotCompatibilityProjection",
  );
  assertSynchronousFunction(pricing.compileDraft, "pricing.compileDraft");
  assertSynchronousFunction(
    pricing.finalizePricingDescriptor,
    "pricing.finalizePricingDescriptor",
  );
  assertSynchronousFunction(pricing.dependencies, "pricing.dependencies");
  if (pricing.staticEvidence !== undefined) {
    validateRequestProgram(pricing.staticEvidence, "pricing.staticEvidence", true);
  }
  assertPlainRecord(pricing.current, "pricing.current");
  assertExactKeys(
    pricing.current,
    [
      "buildDependentProgram",
      "buildRequests",
      "classifyUnavailable",
      "decodeSnapshot",
      "deriveMids",
      "requirements",
    ],
    "pricing.current",
    true,
    ["buildRequests", "decodeSnapshot", "deriveMids", "requirements"],
  );
  assertSynchronousFunction(
    pricing.current.requirements,
    "pricing.current.requirements",
  );
  assertSynchronousFunction(
    pricing.current.buildRequests,
    "pricing.current.buildRequests",
  );
  if (pricing.current.buildDependentProgram !== undefined) {
    assertSynchronousFunction(
      pricing.current.buildDependentProgram,
      "pricing.current.buildDependentProgram",
    );
  }
  assertSynchronousFunction(
    pricing.current.decodeSnapshot,
    "pricing.current.decodeSnapshot",
  );
  assertSynchronousFunction(
    pricing.current.deriveMids,
    "pricing.current.deriveMids",
  );
  if (pricing.current.classifyUnavailable !== undefined) {
    assertSynchronousFunction(
      pricing.current.classifyUnavailable,
      "pricing.current.classifyUnavailable",
    );
  }
  if (pricing.mutation !== undefined) {
    assertPlainRecord(pricing.mutation, "pricing.mutation");
    assertExactKeys(
      pricing.mutation,
      ["affectedStateKeys", "compile", "historicalRankTriggers"],
      "pricing.mutation",
      true,
      ["affectedStateKeys"],
    );
    assertSynchronousFunction(
      pricing.mutation.affectedStateKeys,
      "pricing.mutation.affectedStateKeys",
    );
    if (pricing.mutation.compile !== undefined) {
      assertSynchronousFunction(pricing.mutation.compile, "pricing.mutation.compile");
    }
    if(pricing.mutation.historicalRankTriggers!==undefined)assertSynchronousFunction(pricing.mutation.historicalRankTriggers,"pricing.mutation.historicalRankTriggers");
  }
  if (pricing.liveStateProjection !== undefined) {
    assertPlainRecord(pricing.liveStateProjection, "pricing.liveStateProjection");
    assertExactKeys(
      pricing.liveStateProjection,
      ["project"],
      "pricing.liveStateProjection",
    );
    assertSynchronousFunction(
      pricing.liveStateProjection.project,
      "pricing.liveStateProjection.project",
    );
  }
}

function validateExact(exact: ExactQuoteSemantics<any, any, any>): void {
  assertPlainRecord(exact, "exact semantics");
  assertExactKeys(
    exact,
    [
      "cacheCompatibilityProjection",
      "methods",
    ],
    "exact semantics",
    true,
    ["cacheCompatibilityProjection", "methods"],
  );
  assertSynchronousFunction(exact.methods, "exact.methods");
  assertSynchronousFunction(
    exact.cacheCompatibilityProjection,
    "exact.cacheCompatibilityProjection",
  );
}

/** Validate dynamic per-invocation declarations at the plugin boundary. */
function validateExactMethodStateDeclarations(value: unknown): void {
  if (!Array.isArray(value)) throw new Error("exact.methods must return an array");
  for (const method of value) {
    assertPlainRecord(method, "exact method");
    if (method.kind === "local") {
      if (method.chainAmountQuote !== undefined || method.trialState !== undefined) {
        throw new Error("local exact method is zero-input only and cannot declare an amount model");
      }
      continue;
    }
    if (method.kind !== "request-program") throw new Error("unsupported exact method kind");
    const chain = method.chainAmountQuote === true, local = method.trialState !== undefined;
    if (chain === local || (method.chainAmountQuote !== undefined && !chain)) {
      throw new Error("request exact method must declare exactly one of chainAmountQuote:true or trialState");
    }
    if (!local) continue;
    const state = method.trialState;
    assertPlainRecord(state, "exact trialState");
    assertExactKeys(state, ["quote", "unsupportedReason"], "exact trialState", true, []);
    if (state.quote !== undefined && state.unsupportedReason === undefined) {
      assertSynchronousFunction(state.quote, "exact trialState.quote");
    } else if (state.quote !== undefined || typeof state.unsupportedReason !== "string" ||
        state.unsupportedReason.length === 0 || state.unsupportedReason.trim() !== state.unsupportedReason) {
      throw new Error("exact trialState must declare quote or a nonempty unsupportedReason, not both");
    }
  }
}

function validateExecution(execution: ExecutionSemantics<any, any, any>): void {
  assertPlainRecord(execution, "execution semantics");
  assertExactKeys(
    execution,
    ["buildFragment", "expectedEffects", "runtimeProjection", "buildRuntimeLeg"],
    "execution semantics",
    false,
    ["buildFragment", "expectedEffects", "runtimeProjection"],
  );
  assertSynchronousFunction(execution.buildFragment, "execution.buildFragment");
  if (execution.buildRuntimeLeg !== undefined) assertSynchronousFunction(execution.buildRuntimeLeg, "execution.buildRuntimeLeg");
  assertSynchronousFunction(execution.expectedEffects, "execution.expectedEffects");
  assertSynchronousFunction(
    execution.runtimeProjection,
    "execution.runtimeProjection",
  );
}

function validateSharedBindings(shared: SharedBindingSemantics<any>): void {
  assertPlainRecord(shared, "shared binding semantics");
  assertExactKeys(
    shared,
    ["canonicalProjection", "program", "references"],
    "shared binding semantics",
  );
  assertSynchronousFunction(shared.references, "sharedBindings.references");
  assertSynchronousFunction(
    shared.canonicalProjection,
    "sharedBindings.canonicalProjection",
  );
  validateRequestProgram(shared.program, "sharedBindings.program", false);
}

function validateOptional(optional: OptionalFamilySemantics<any, any>): void {
  assertPlainRecord(optional, "optional family semantics");
  assertExactKeys(
    optional,
    ["pendingEvidence", "preparedQuote"],
    "optional family semantics",
    true,
  );
  if (optional.pendingEvidence !== undefined) {
    validateRequestProgram(optional.pendingEvidence, "optional.pendingEvidence", false);
  }
  if (optional.preparedQuote !== undefined) {
    validateRequestProgram(optional.preparedQuote, "optional.preparedQuote", false);
  }
}

function validateRequestProgram(
  program: RequestProgram<any, any>,
  label: string,
  allowStatic: boolean,
  allowDependent = false,
): void {
  assertPlainRecord(program, label);
  assertExactKeys(
    program,
    ["buildRequests", "decode", "requirements", ...(allowStatic ? ["reusePolicy"] : []),
      ...(allowDependent ? ["buildDependentProgram"] : [])],
    label,
    allowStatic || allowDependent,
    ["buildRequests", "decode", "requirements"],
  );
  assertSynchronousFunction(program.requirements, `${label}.requirements`);
  assertSynchronousFunction(program.buildRequests, `${label}.buildRequests`);
  assertSynchronousFunction(program.decode, `${label}.decode`);
  if ("buildDependentProgram" in program) {
    assertSynchronousFunction(program.buildDependentProgram, `${label}.buildDependentProgram`);
  }
  if ("reusePolicy" in program) {
    if (!allowStatic) throw new Error(`${label} cannot declare reusePolicy`);
    const staticProgram = program as StaticEvidenceProgram<any, any>;
    assertPlainRecord(staticProgram.reusePolicy, `${label}.reusePolicy`);
    assertExactKeys(
      staticProgram.reusePolicy,
      ["codeSubjects", "dependencyKeys", "kind"],
      `${label}.reusePolicy`,
      true,
      ["kind"],
    );
    switch (staticProgram.reusePolicy.kind) {
      case "source-local":
        assertExactKeys(
          staticProgram.reusePolicy,
          ["kind"],
          `${label}.reusePolicy`,
        );
        break;
      case "immutable-code":
        assertExactKeys(
          staticProgram.reusePolicy,
          ["codeSubjects", "kind"],
          `${label}.reusePolicy`,
        );
        stringSet(
          staticProgram.reusePolicy.codeSubjects,
          `${label}.reusePolicy.codeSubjects`,
          true,
        );
        break;
      case "dependency-proof":
        assertExactKeys(
          staticProgram.reusePolicy,
          ["dependencyKeys", "kind"],
          `${label}.reusePolicy`,
        );
        assertSynchronousFunction(
          staticProgram.reusePolicy.dependencyKeys,
          `${label}.reusePolicy.dependencyKeys`,
        );
        break;
      default:
        throw new Error(`${label} has unsupported reuse policy`);
    }
  }
}

function validateActions(
  actions: readonly FamilyOwnedActionAdapter[],
  manifest: FamilyManifest<FamilyDomain>,
): void {
  if (!Array.isArray(actions)) throw new Error("actionAdapters must be an array");
  const supplied = new Set<string>();
  const owned = new Set<string>(manifest.ownedActionAdapterIds);
  for (const action of actions) {
    assertBoundFamilyOwnedAction(action);
    assertPlainRecord(action, "family ActionAdapter");
    assertExactKeys(
      action,
      [
        "descriptor",
        "encode",
        "field2Offset",
        "id",
        "isWrapper",
        "matchTrace",
      ],
      "family ActionAdapter",
    );
    const id = nonemptyString(action.id, "ActionAdapter id");
    if (supplied.has(id)) throw new Error(`duplicate ActionAdapter ${id}`);
    supplied.add(id);
    if (!owned.has(id)) {
      throw new Error(`${manifest.familyId} supplies unowned ActionAdapter ${id}`);
    }
    if (typeof action.isWrapper !== "boolean") {
      throw new Error(`ActionAdapter ${id} isWrapper must be boolean`);
    }
    if (
      action.field2Offset !== null &&
      typeof action.field2Offset !== "number" &&
      typeof action.field2Offset !== "function"
    ) {
      throw new Error(`ActionAdapter ${id} field2Offset is invalid`);
    }
    if (typeof action.field2Offset === "function") {
      assertSynchronousFunction(
        action.field2Offset,
        `ActionAdapter ${id}.field2Offset`,
      );
    }
    assertSynchronousFunction(action.encode, `ActionAdapter ${id}.encode`);
    assertSynchronousFunction(action.matchTrace, `ActionAdapter ${id}.matchTrace`);
    assertPlainRecord(action.descriptor, `ActionAdapter ${id}.descriptor`);
    assertExactKeys(
      action.descriptor,
      [
        "adapterId",
        "lineage",
        "edgeKind",
        "action",
        "canSendValue",
        "leavesStandingPositionDefault",
      ],
      `ActionAdapter ${id}.descriptor`,
    );
    if (action.descriptor.adapterId !== id) {
      throw new Error(`ActionAdapter ${id} descriptor adapterId does not match`);
    }
    nonemptyString(action.descriptor.lineage, `ActionAdapter ${id} lineage`);
    nonemptyString(action.descriptor.action, `ActionAdapter ${id} action`);
    if (
      typeof action.descriptor.canSendValue !== "boolean" ||
      typeof action.descriptor.leavesStandingPositionDefault !== "boolean"
    ) {
      throw new Error(`ActionAdapter ${id} descriptor flags must be boolean`);
    }
    const expectedEdgeKind = edgeKindForDomain(manifest.domain);
    if (action.descriptor.edgeKind !== expectedEdgeKind) {
      throw new Error(
        `ActionAdapter ${id} descriptor edgeKind must be ${expectedEdgeKind}`,
      );
    }
    if (manifest.domain === "funding") {
      if (
        action.descriptor.action !== "flash" ||
        action.descriptor.leavesStandingPositionDefault
      ) {
        throw new Error(
          `ActionAdapter ${id} funding descriptor must be an atomic flash action`,
        );
      }
    }
    if (manifest.domain === "claim") {
      if (
        action.descriptor.action !== "convert" ||
        action.descriptor.leavesStandingPositionDefault
      ) {
        throw new Error(
          `ActionAdapter ${id} claim descriptor must be an atomic convert action`,
        );
      }
    }
    if (manifest.domain === "credit") {
      const creditActions = new Set(["borrow", "repay", "supply", "withdraw"]);
      if (
        !creditActions.has(action.descriptor.action) ||
        !action.descriptor.leavesStandingPositionDefault
      ) {
        throw new Error(
          `ActionAdapter ${id} credit descriptor must preserve standing-position risk`,
        );
      }
    }
  }
  if (supplied.size !== owned.size) {
    const missing = [...owned].filter((id) => !supplied.has(id));
    throw new Error(
      `${manifest.familyId} must supply exactly its owned ActionAdapters ` +
        `(missing=${missing.join(",")})`,
    );
  }
}

function edgeKindForDomain(
  domain: FamilyDomain,
): "swap" | "protocol" | "flash" | "credit" {
  switch (domain) {
    case "swap":
      return "swap";
    case "protocol":
    case "claim":
      return "protocol";
    case "funding":
      return "flash";
    case "credit":
      return "credit";
  }
}

function validateClaimDomain(
  claim: ClaimDomainSemantics,
  manifest: FamilyManifest<FamilyDomain>,
): void {
  assertPlainRecord(claim, "claim domain semantics");
  assertExactKeys(
    claim,
    ["execution", "identity", "pricing", "targetSource", "version"],
    "claim domain semantics",
  );
  if (claim.version !== 1) {
    throw new Error(`${manifest.familyId} claim version must be 1`);
  }
  assertPlainRecord(claim.targetSource, "claim.targetSource");
  assertExactKeys(claim.targetSource, ["kind"], "claim.targetSource");
  if (claim.targetSource.kind !== "claim-instances") {
    throw new Error(`${manifest.familyId} unsupported claim.targetSource.kind`);
  }
  assertPlainRecord(claim.identity, "claim.identity");
  assertExactKeys(claim.identity, ["buildRequests", "decode", "requirements"], "claim.identity");
  assertSynchronousFunction(claim.identity.requirements, "claim.identity.requirements");
  assertSynchronousFunction(claim.identity.buildRequests, "claim.identity.buildRequests");
  assertSynchronousFunction(claim.identity.decode, "claim.identity.decode");
  assertPlainRecord(claim.pricing, "claim.pricing");
  assertExactKeys(
    claim.pricing,
    ["buildRequests", "decodeSurplus", "decodeSurplusDetail", "programIds", "refreshPolicy"],
    "claim.pricing",
  );
  if (claim.pricing.refreshPolicy !== "each-block" && claim.pricing.refreshPolicy !== "on-touch") {
    throw new Error(`${manifest.familyId} invalid claim.pricing.refreshPolicy`);
  }
  if (
    !Array.isArray(claim.pricing.programIds) ||
    claim.pricing.programIds.length === 0 ||
    claim.pricing.programIds.some((id) => typeof id !== "string" || id.length === 0)
  ) {
    throw new Error(`${manifest.familyId} invalid claim.pricing.programIds`);
  }
  assertSynchronousFunction(claim.pricing.buildRequests, "claim.pricing.buildRequests");
  assertSynchronousFunction(claim.pricing.decodeSurplus, "claim.pricing.decodeSurplus");
  assertSynchronousFunction(claim.pricing.decodeSurplusDetail, "claim.pricing.decodeSurplusDetail");
  assertPlainRecord(claim.execution, "claim.execution");
  assertExactKeys(claim.execution, ["buildCalldata", "buildPseudoLegProgram"], "claim.execution");
  assertSynchronousFunction(claim.execution.buildCalldata, "claim.execution.buildCalldata");
  assertSynchronousFunction(claim.execution.buildPseudoLegProgram, "claim.execution.buildPseudoLegProgram");
}

function validateFundingDomain(
  funding: FundingDomainSemantics<FundingSourceDescriptor, unknown>,
  manifest: FamilyManifest<FamilyDomain>,
): void {
  assertPlainRecord(funding, "funding domain semantics");
  assertExactKeys(
    funding,
    ["liquidity", "repayment"],
    "funding domain semantics",
  );
  assertPlainRecord(funding.liquidity, "funding.liquidity");
  assertExactKeys(
    funding.liquidity,
    ["deriveOffers", "program", "sources"],
    "funding.liquidity",
  );
  assertSynchronousFunction(
    funding.liquidity.sources,
    "funding.liquidity.sources",
  );
  validateRequestProgram(
    funding.liquidity.program,
    "funding.liquidity.program",
    false,
    true,
  );
  assertSynchronousFunction(
    funding.liquidity.deriveOffers,
    "funding.liquidity.deriveOffers",
  );

  assertPlainRecord(funding.repayment, "funding.repayment");
  assertExactKeys(
    funding.repayment,
    [
      "buildBorrowFragment",
      "buildRepaymentFragment",
      "liquidityHolder",
      "mode",
      "paramShape",
      "target",
      "executionResource",
    ],
    "funding.repayment",
    true,
    ["buildBorrowFragment", "buildRepaymentFragment", "mode"],
  );
  if (funding.repayment.target !== undefined) nonemptyString(funding.repayment.target, "funding repayment target");
  if (funding.repayment.liquidityHolder !== undefined) nonemptyString(funding.repayment.liquidityHolder, "funding repayment liquidityHolder");
  if (
    funding.repayment.mode !== "approve-pull" &&
    funding.repayment.mode !== "transfer"
  ) {
    throw new Error(`${manifest.familyId} has unsupported funding repayment mode`);
  }
  if (
    funding.repayment.paramShape !== undefined &&
    funding.repayment.paramShape !== "none" &&
    funding.repayment.paramShape !== "tokens-and-amounts"
  ) {
    throw new Error(`${manifest.familyId} has unsupported funding paramShape`);
  }
  assertSynchronousFunction(
    funding.repayment.buildBorrowFragment,
    "funding.repayment.buildBorrowFragment",
  );
  assertSynchronousFunction(
    funding.repayment.buildRepaymentFragment,
    "funding.repayment.buildRepaymentFragment",
  );
  if (funding.repayment.executionResource !== undefined) {
    assertSynchronousFunction(funding.repayment.executionResource, "funding.repayment.executionResource");
  }
}

function validateCreditDomain(
  credit: CreditDomainSemantics<
    CompiledInstanceDescriptor,
    FamilyRouteDescriptor,
    unknown
  >,
): void {
  assertPlainRecord(credit, "credit domain semantics");
  assertExactKeys(
    credit,
    ["activeBehaviorProof", "position", "risk"],
    "credit domain semantics",
  );
  if (credit.activeBehaviorProof !== "required") {
    throw new Error("credit activeBehaviorProof must be required");
  }
  assertPlainRecord(credit.position, "credit.position");
  assertExactKeys(
    credit.position,
    ["finalSafety", "lifecycle", "positionKey"],
    "credit.position",
  );
  if (credit.position.lifecycle !== "standing-position") {
    throw new Error("credit position lifecycle must be standing-position");
  }
  if (credit.position.finalSafety !== "position-and-repayment-required") {
    throw new Error(
      "credit position finalSafety must require position and repayment",
    );
  }
  assertSynchronousFunction(
    credit.position.positionKey,
    "credit.position.positionKey",
  );

  assertPlainRecord(credit.risk, "credit.risk");
  assertExactKeys(
    credit.risk,
    [
      "blocksPrefixInversion",
      "debtBpsCandidates",
      "evidence",
      "quoteOutputByDebtBps",
    ],
    "credit.risk",
    true,
    [
      "blocksPrefixInversion",
      "debtBpsCandidates",
      "quoteOutputByDebtBps",
    ],
  );
  if (credit.risk.blocksPrefixInversion !== true) {
    throw new Error("credit risk must block prefix inversion");
  }
  if (
    !Array.isArray(credit.risk.debtBpsCandidates) ||
    credit.risk.debtBpsCandidates.length === 0
  ) {
    throw new Error("credit risk must declare debtBpsCandidates");
  }
  let previous = 0n;
  for (const candidate of credit.risk.debtBpsCandidates) {
    if (typeof candidate !== "bigint" || candidate <= previous) {
      throw new Error(
        "credit debtBpsCandidates must be positive, unique and ascending",
      );
    }
    previous = candidate;
  }
  assertSynchronousFunction(
    credit.risk.quoteOutputByDebtBps,
    "credit.risk.quoteOutputByDebtBps",
  );
  if (credit.risk.evidence !== undefined) {
    validateRequestProgram(
      credit.risk.evidence,
      "credit.risk.evidence",
      false,
      true,
    );
  }
}

function validateSwapDomain(
  swap: SwapDomainSemantics,
  discovery: DiscoverySemantics<any>,
): void {
  assertPlainRecord(swap, "swap domain semantics");
  assertExactKeys(swap, [
    "landedEvents",
    "localApply",
    "observation",
    "overlay",
    "poolMaterialization",
    "receiptObservation",
    "replay",
    "victimSupport",
  ], "swap domain semantics", true, [
    "victimSupport",
  ]);
  const patternIds = new Set(discoveryPatternIds(discovery));
  if (swap.landedEvents !== undefined) {
    assertExactKeys(
    swap.landedEvents,
    ["classify", "patternIds"],
    "swap.landedEvents",
  );
  validatePatternConsumer(swap.landedEvents, "swap.landedEvents", patternIds);
  assertSynchronousFunction(swap.landedEvents.classify, "swap.landedEvents.classify");
  }
  if (swap.observation !== undefined) {
    assertExactKeys(
    swap.observation,
    ["decode", "patternIds"],
    "swap.observation",
  );
  validatePatternConsumer(swap.observation, "swap.observation", patternIds);
  assertSynchronousFunction(swap.observation.decode, "swap.observation.decode");
  }
  if (swap.victimSupport !== "none" && swap.receiptObservation === undefined) {
    throw new Error("swap victim support requires receiptObservation");
  }
  if (swap.receiptObservation !== undefined) {
  assertPlainRecord(swap.receiptObservation, "swap.receiptObservation");
  if (
    !Array.isArray(swap.receiptObservation.topics) ||
    (swap.receiptObservation.topics.length === 0 && !swap.receiptObservation.anonymousLogs?.length) ||
    swap.receiptObservation.topics.some((topic) =>
      typeof topic !== "string" || !ethers.isHexString(topic, 32)
    ) ||
    typeof swap.receiptObservation.observedPoolIdentity !== "function" ||
    typeof swap.receiptObservation.decodeReceiptImpacts !== "function"
  ) {
    throw new Error("swap.receiptObservation is invalid");
  }
  validateAddressList(
    swap.receiptObservation.canonicalIntakeTargets,
    "swap.receiptObservation canonicalIntakeTargets",
  );
  }
  if (swap.poolMaterialization !== undefined) {
    assertExactKeys(
      swap.poolMaterialization,
      ["candidateBinding", "patternIds"],
      "swap.poolMaterialization",
    );
    validatePatternConsumer(
      swap.poolMaterialization,
      "swap.poolMaterialization",
      patternIds,
    );
    assertSynchronousFunction(
      swap.poolMaterialization.candidateBinding,
      "swap.poolMaterialization.candidateBinding",
    );
  }
  if (swap.localApply !== undefined) {
    assertPlainRecord(swap.localApply, "swap.localApply");
    assertExactKeys(swap.localApply, ["apply"], "swap.localApply");
    assertSynchronousFunction(swap.localApply.apply, "swap.localApply.apply");
  }
  if (swap.overlay !== undefined) {
    assertPlainRecord(swap.overlay, "swap.overlay");
    assertExactKeys(swap.overlay, ["build"], "swap.overlay");
    assertSynchronousFunction(swap.overlay.build, "swap.overlay.build");
  }
  if (swap.replay !== undefined) {
    assertPlainRecord(swap.replay, "swap.replay");
    assertExactKeys(
      swap.replay,
      ["applyLocal", "bind", "buildOverlay", "exactPostState"],
      "swap.replay",
      true,
      ["applyLocal", "bind", "buildOverlay"],
    );
    assertSynchronousFunction(swap.replay.bind, "swap.replay.bind");
    assertSynchronousFunction(
      swap.replay.applyLocal,
      "swap.replay.applyLocal",
    );
    if (swap.replay.exactPostState !== undefined) {
      assertSynchronousFunction(
        swap.replay.exactPostState,
        "swap.replay.exactPostState",
      );
    }
    assertSynchronousFunction(
      swap.replay.buildOverlay,
      "swap.replay.buildOverlay",
    );
  }
  switch (swap.victimSupport) {
    case "none":
    case "detect-only":
      if (
        swap.localApply !== undefined ||
        swap.overlay !== undefined ||
        swap.replay !== undefined
      ) {
        throw new Error(`${swap.victimSupport} victim support cannot declare replay callbacks`);
      }
      break;
    case "local-apply":
      if (
        swap.localApply === undefined ||
        swap.overlay !== undefined ||
        swap.replay !== undefined
      ) {
        throw new Error("local-apply victim support requires only localApply");
      }
      break;
    case "overlay":
      if (
        swap.overlay === undefined ||
        swap.localApply !== undefined ||
        swap.replay !== undefined
      ) {
        throw new Error("overlay victim support requires only overlay");
      }
      break;
    case "replay":
      if (
        swap.replay === undefined ||
        swap.localApply !== undefined ||
        swap.overlay !== undefined
      ) {
        throw new Error("replay victim support requires only the combined replay contract");
      }
      break;
    default:
      throw new Error(`unsupported swap victimSupport ${String(swap.victimSupport)}`);
  }
}

function validateProtocolDomain(
  protocol: ProtocolDomainSemantics,
  discovery: DiscoverySemantics<any>,
  manifest: FamilyManifest<"protocol">,
): void {
  assertPlainRecord(protocol, "protocol domain semantics");
  assertExactKeys(
    protocol,
    ["activeBehaviorProof", "candidateKinds", "oracleVictim"],
    "protocol domain semantics",
    true,
    ["activeBehaviorProof", "candidateKinds"],
  );
  if (protocol.activeBehaviorProof !== "required" && protocol.activeBehaviorProof !== "startup-simulation") {
    throw new Error("protocol activeBehaviorProof must be required or startup-simulation");
  }
  const candidates = stringSet(protocol.candidateKinds, "protocol candidateKinds", true);
  const known = new Set<ProtocolCandidateKind>([
    "observed-call",
    "address-surface",
    "factory-child",
    "registry-member",
    "standalone-contract",
  ]);
  for (const candidate of candidates) {
    if (!known.has(candidate as ProtocolCandidateKind)) {
      throw new Error(`unsupported protocol candidate kind ${candidate}`);
    }
  }
  if (candidates.has("observed-call") &&
      !discovery.sources.includes("observed-call")) {
    throw new Error("observed-call protocol candidates require an observed-call source");
  }
  if (candidates.has("address-surface") &&
      !discovery.sources.includes("address-surface")) {
    throw new Error("address-surface protocol candidates require an address-surface source");
  }
  if (protocol.oracleVictim !== undefined) {
    assertPlainRecord(protocol.oracleVictim, "protocol.oracleVictim");
    assertExactKeys(
      protocol.oracleVictim,
      [
        "callPatterns",
        "canonicalIntakeTargets",
        "decode",
        "runtimeDetection",
      ],
      "protocol.oracleVictim",
      true,
      ["callPatterns", "decode", "runtimeDetection"],
    );
    validateAddressList(
      protocol.oracleVictim.canonicalIntakeTargets,
      "protocol oracleVictim canonicalIntakeTargets",
    );
    if (!Array.isArray(protocol.oracleVictim.callPatterns) ||
        protocol.oracleVictim.callPatterns.length === 0) {
      throw new Error("protocol oracleVictim must declare call patterns");
    }
    for (const pattern of protocol.oracleVictim.callPatterns) {
      validateCallPattern(pattern, "protocol oracleVictim call pattern");
    }
    const runtimeDetection = protocol.oracleVictim.runtimeDetection;
    assertPlainRecord(
      runtimeDetection,
      "protocol oracleVictim runtimeDetection",
    );
    assertExactKeys(
      runtimeDetection,
      ["affectedEdges", "id", "maxSearchHops", "priceProbe"],
      "protocol oracleVictim runtimeDetection",
    );
    if (
      typeof runtimeDetection.id !== "string" ||
      runtimeDetection.id.trim().length === 0 ||
      !Number.isSafeInteger(runtimeDetection.maxSearchHops) ||
      runtimeDetection.maxSearchHops <= 0 ||
      !Array.isArray(runtimeDetection.affectedEdges) ||
      runtimeDetection.affectedEdges.length === 0
    ) {
      throw new Error("protocol oracleVictim has invalid runtimeDetection");
    }
    for (const edge of runtimeDetection.affectedEdges) {
      assertPlainRecord(edge, "protocol oracleVictim affected edge");
      assertExactKeys(
        edge,
        ["adapterId", "target", "tokenIn", "tokenOut"],
        "protocol oracleVictim affected edge",
        true,
        ["adapterId"],
      );
      if (
        typeof edge.adapterId !== "string" ||
        !manifest.edgeAdapterIds?.includes(edge.adapterId)
      ) {
        throw new Error(
          "protocol oracleVictim affected edge is not Family-owned",
        );
      }
      validateAddressList(
        [edge.target, edge.tokenIn, edge.tokenOut].filter(
          (value): value is string => value !== undefined,
        ),
        "protocol oracleVictim affected edge address",
      );
    }
    const priceProbe = runtimeDetection.priceProbe;
    assertPlainRecord(priceProbe, "protocol oracleVictim priceProbe");
    assertExactKeys(
      priceProbe,
      ["amountIn", "functionName", "outputIndex", "signature"],
      "protocol oracleVictim priceProbe",
    );
    if (
      typeof priceProbe.signature !== "string" ||
      priceProbe.signature.trim().length === 0 ||
      typeof priceProbe.functionName !== "string" ||
      priceProbe.functionName.trim().length === 0 ||
      typeof priceProbe.amountIn !== "bigint" ||
      priceProbe.amountIn <= 0n ||
      !Number.isSafeInteger(priceProbe.outputIndex) ||
      priceProbe.outputIndex < 0
    ) {
      throw new Error("protocol oracleVictim has invalid priceProbe");
    }
    assertSynchronousFunction(
      protocol.oracleVictim.decode,
      "protocol.oracleVictim.decode",
    );
  }
}

function validatePatternConsumer(
  consumer: { readonly patternIds: readonly string[] },
  label: string,
  discoveryIds: ReadonlySet<string>,
): void {
  assertPlainRecord(consumer, label);
  const ids = stringSet(consumer.patternIds, `${label}.patternIds`, true);
  for (const id of ids) {
    if (!discoveryIds.has(id)) {
      throw new Error(`${label} references unknown discovery pattern ${id}`);
    }
  }
}

function discoveryPatternIds(
  discovery: DiscoverySemantics<any>,
): readonly string[] {
  return [
    ...(discovery.callPatterns ?? []).map((pattern) => pattern.id),
    ...(discovery.logPatterns ?? []).map((pattern) => pattern.id),
    ...(discovery.addressSurfaces ?? []).map((pattern) => pattern.id),
  ];
}

function taxonomyKey(item: AllowedTaxonomy): string {
  return `${item.slotKind}/${item.protocolAction ?? "none"}`;
}

function stringSet(
  value: readonly unknown[],
  label: string,
  nonempty: boolean,
): Set<string> {
  if (!Array.isArray(value) || (nonempty && value.length === 0)) {
    throw new Error(`${label} must be ${nonempty ? "a non-empty" : "an"} array`);
  }
  const result = new Set<string>();
  for (const item of value) {
    const normalized = nonemptyString(item, label);
    if (result.has(normalized)) throw new Error(`${label} contains duplicate ${normalized}`);
    result.add(normalized);
  }
  return result;
}

function nonemptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) {
    throw new Error(`${label} must be a non-empty string without surrounding whitespace`);
  }
  return value;
}

function assertIdentifier(value: unknown, label: string): void {
  nonemptyString(value, label);
}

function assertHex(value: unknown, bytes: number, label: string): void {
  if (typeof value !== "string" ||
      !new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(value)) {
    throw new Error(`${label} must be ${bytes}-byte hex`);
  }
}

function assertHexData(value: unknown, label: string): void {
  if (typeof value !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) {
    throw new Error(`${label} must be even-length hex data`);
  }
}

function assertSynchronousFunction(value: unknown, label: string): void {
  if (typeof value !== "function") throw new Error(`${label} must be a function`);
  if (value.constructor?.name === "AsyncFunction") {
    throw new Error(`${label} must be synchronous`);
  }
}

function assertPlainRecord(
  value: unknown,
  label: string,
): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a plain object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${label} must be a plain object`);
  }
}

function assertExactKeys(
  value: object,
  allowedKeys: readonly string[],
  label: string,
  optional = false,
  requiredKeys: readonly string[] = optional ? [] : allowedKeys,
): void {
  const allowed = new Set(allowedKeys);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      throw new Error(`${label} has unknown field ${String(key)}`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      throw new Error(`${label}.${key} must be an enumerable data field`);
    }
  }
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw new Error(`${label} is missing required field ${key}`);
    }
  }
}

function deepFreezeDefinition(
  value: unknown,
  path: string,
  stack: Set<object>,
): void {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return;
  }
  if (typeof value === "function") {
    deepFreezeFunction(value, path, stack);
    return;
  }
  if (stack.has(value)) throw new Error(`${path} must not contain cycles`);
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) &&
      prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${path} must contain only plain records and arrays`);
  }
  stack.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, index)) {
        throw new Error(`${path} must not contain sparse arrays`);
      }
      deepFreezeDefinition(value[index], `${path}.${index}`, stack);
    }
    const expected = new Set([
      "length",
      ...Array.from({ length: value.length }, (_, index) => String(index)),
    ]);
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || !expected.has(key)) {
        throw new Error(`${path} array has unsupported field ${String(key)}`);
      }
    }
  } else {
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") {
        throw new Error(`${path} must not contain symbol fields`);
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        descriptor === undefined ||
        !descriptor.enumerable ||
        !("value" in descriptor)
      ) {
        throw new Error(`${path}.${key} must be an enumerable data field`);
      }
      deepFreezeDefinition(descriptor.value, `${path}.${key}`, stack);
    }
  }
  stack.delete(value);
  Object.freeze(value);
}

function deepFreezeFunction(
  value: Function,
  path: string,
  stack: Set<object>,
): void {
  if (stack.has(value)) throw new Error(`${path} must not contain cycles`);
  stack.add(value);
  for (const key of Reflect.ownKeys(value)) {
    // These are engine-owned poison-pill accessors on ordinary functions.
    if (key === "arguments" || key === "caller") continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new Error(`${path}.${String(key)} must be a data field`);
    }
    if (key === "prototype" && descriptor.value !== undefined) {
      deepFreezeFunctionPrototype(
        descriptor.value,
        `${path}.prototype`,
        stack,
        value,
      );
    } else {
      deepFreezeDefinition(
        descriptor.value,
        `${path}.${String(key)}`,
        stack,
      );
    }
  }
  stack.delete(value);
  Object.freeze(value);
}

function deepFreezeFunctionPrototype(
  value: unknown,
  path: string,
  stack: Set<object>,
  owner: Function,
): void {
  if (value === null || typeof value !== "object") return;
  if (stack.has(value)) throw new Error(`${path} must not contain cycles`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${path} must be a plain function prototype`);
  }
  stack.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new Error(`${path}.${String(key)} must be a data field`);
    }
    if (key === "constructor" && descriptor.value === owner) continue;
    deepFreezeDefinition(
      descriptor.value,
      `${path}.${String(key)}`,
      stack,
    );
  }
  stack.delete(value);
  Object.freeze(value);
}
