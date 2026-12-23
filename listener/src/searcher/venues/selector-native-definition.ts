import { EventFragment, FunctionFragment, ZeroAddress, getAddress, type ParamType } from "ethers";
import { hashCanonical } from "./canonical-value.js";
import { familyId, type FamilyId } from "./adapter-family-identifiers.js";
import type { ClaimTargetSource } from "./adapter-family-plugin.js";
import { selectorFamilyIdentity } from "./selector-execution-keys.js";
import { validateDeclarativeValue } from "./declarative-value-validation.js";
import { assertModuleData } from "./declarative-modules.js";
import {selectorExecutionPrograms,selectorProgramProjection} from './selector-program-role.js';

export type SelectorNativeData = Readonly<Record<string, any>>;
export interface SelectorNativeProgram {
  /** Canonical runtime data. Author metadata is removed before this type exists. */
  readonly type?:'independentIdentity'|'execution';
  /** Pure descriptor projection; the source compiler never writes a read flow here. */
  readonly projection?:SelectorNativeProgram['binding'];
  readonly parameters?: readonly { readonly path: readonly number[]; readonly role: "amountIn" | "minimumOut" | "recipient" | "executor" | "tokenIn" | "tokenOut" | "poolId" | "tokenInId" | "tokenOutId" | "bound" }[];
  readonly payment?: { readonly kind: "none" | "approval" | "pretransfer"; readonly address?: unknown };
  readonly values?: SelectorNativeData;
  readonly resourceValues?: SelectorNativeData;
  readonly binding?: {
    readonly nomination?: SelectorNativeData;
    readonly candidate?: unknown;
    readonly subject?: unknown;
    readonly flow?: SelectorNativeData;
    readonly facts: unknown;
    readonly descriptor: unknown;
    readonly descriptorReads?: SelectorNativeData;
    readonly match?: unknown;
    /** An authored reverse binding for a nominated direction, not call evidence.
     * Only the physical resource is available while deriving executable routes. */
    readonly stateBinding?: {
      readonly poolNamespace?: string;
      readonly candidate?: unknown;
      readonly poolIdTuple?: {readonly signature:string;readonly path:readonly number[];readonly fields:readonly string[]};
      /** Additional state-only proof of immutable membership after the
       * pool's own getters. Must not supply pricing parameters. */
      readonly authority?: SelectorNativeData;
    };
  };
  readonly routes?: {
    readonly target: unknown;
    readonly directions?: unknown;
    readonly allowedDirections?: readonly string[];
    readonly venue?: unknown;
    readonly resource?: unknown;
    /** Complete physical resource set for an atomic call spanning several pools. */
    readonly resources?: readonly unknown[];
    readonly checks?: readonly unknown[];
    readonly assertions?: readonly unknown[];
  };
  readonly context?: unknown;
  readonly state?: unknown;
  readonly checks?: readonly unknown[];
  readonly execution?: SelectorNativeData;
  readonly math?: SelectorNativeData;
  readonly runtimeMath?: SelectorNativeData;
  readonly quoteOutput?: SelectorNativeData;
  readonly runtimeEvidence?: SelectorNativeData;
  readonly observations?: SelectorNativeData;
  readonly receiptChecks?: { readonly observe: readonly string[]; readonly checks: readonly unknown[]; readonly tokenBalances?: unknown; readonly totalSupplies?: unknown };
  readonly dependencies?: unknown;
  readonly refreshPolicy?: "on-touch" | "each-block";
  readonly sourceRefreshPolicy?: "on-touch" | "each-block";
  /** Claim-domain declarative surplus read flow (compiled from selector-program/v1 `surplus`). */
  readonly surplusFlow?: SelectorNativeData;
  readonly ethCall?: { readonly signature: string; readonly arguments: readonly unknown[]; readonly outputWord: number };
}
/** An address-scoped direct execution state contract. Describes how to
 * monitor a proven direction; not evidence that a particular address owns it. */
export interface SelectorDirectState {
  readonly discoveryRuleHash:string;
  readonly pool:"edge.poolAddress";
  readonly poolId?:"edge.poolId";
  readonly poolNamespace?:string;
  readonly assets:readonly ["edge.tokenIn","edge.tokenOut"] | readonly ["edge.tokenOut"];
  readonly watch:"pool-touch";
  readonly on:readonly ("call-target"|"log-emitter"|"asset-transfer-endpoint"|"pool-id-event"|"oracle")[];
  readonly unclassifiedWatch:"each-block";
}
export interface SelectorOracleGetterCallSpec {
  readonly to?: string;
  readonly call?: string;
  readonly selector?: string;
  readonly args?: readonly string[];
}
export type SelectorRouteCalldataDecoder =
  | {
      readonly kind: "delegate-pair";
      readonly selectors: readonly string[];
    }
  | {
      readonly kind: "packed-bytes-hop-lookup";
      readonly signature: string;
      readonly argPath: readonly (number | string)[];
      readonly strideBytes: number;
      readonly feeOffsetBytes: number;
      readonly feeWidthBytes: number;
      readonly factoryCall: string;
      readonly poolLookupCall: string;
    }
  | {
      readonly kind: "fixed-word-addresses";
      readonly selectors: readonly string[];
      readonly wordIndices: readonly number[];
      readonly optionalWordIndices?: readonly number[];
    }
  | {
      readonly kind: "abi-bytes32-pool-ids";
      readonly signature: string;
      readonly fieldPath?: readonly (number | string)[];
      readonly arrayPath?: readonly (number | string)[];
      readonly itemField?: string;
      readonly bindRouterPoolId?: boolean;
      readonly extractLeadingAddress?: boolean;
    }
  | {
      readonly kind: "abi-address-path-lookup";
      readonly signature?: string;
      readonly pathArgIndex?: number;
      readonly selectors?: readonly string[];
      readonly leadingAddressArray?: boolean;
      readonly factoryCall?: string;
      readonly pairLookupCall?: string;
    }
  | {
      readonly kind: "word-address";
      readonly selectors: readonly string[];
      readonly wordIndex: number;
      readonly excludeEdgeAddresses?: boolean;
    };

export type SelectorOracleTouchProbe =
  | {
      readonly id: string;
      readonly kind: "oracle-getters";
      readonly rootCalls: readonly SelectorOracleGetterCallSpec[];
      readonly childCalls?: readonly SelectorOracleGetterCallSpec[];
      readonly traceCalls?: readonly SelectorOracleGetterCallSpec[];
    }
  | {
      readonly id: string;
      readonly kind: "sub-oracle";
      readonly oracleCall: string;
      readonly subOracleCall: string;
      readonly aggregatorCall?: string;
      readonly freshPriceTraceCall?: string;
      readonly tokens: readonly ("$tokenIn" | "$tokenOut")[];
    }
  | {
      readonly id: string;
      readonly kind: "swap-route-info";
      readonly call: string;
      readonly args: readonly string[];
      readonly routeDecoders: readonly SelectorRouteCalldataDecoder[];
    };
export type DeclarativeLogScopeKind =
  | "pool-id-bytes32"
  | "pool-id-address"
  | "asset-scoped"
  | "non-price-external"
  | "constant-rate-rail"
  | "immutable-zero-log-adapter"
  | "stateless-router";

export type DeclarativeLogScopeRule =
  | {
      readonly kind: "topic-bytes32";
      readonly topicIndex: number;
      readonly events?: readonly string[];
      readonly topics?: readonly string[];
    }
  | {
      readonly kind: "topic-bytes32-pair";
      readonly topicIndices: readonly [number, number];
      readonly events?: readonly string[];
      readonly topics?: readonly string[];
    }
  | {
      readonly kind: "topic-address-word";
      readonly topicIndex: number;
      readonly events?: readonly string[];
      readonly topics?: readonly string[];
    }
  | {
      readonly kind: "topic-address";
      readonly topicIndex: number;
      readonly events?: readonly string[];
      readonly topics?: readonly string[];
    }
  | {
      readonly kind: "topic-addresses";
      readonly topicIndices: readonly number[];
      readonly allowPartial?: boolean;
      readonly events?: readonly string[];
      readonly topics?: readonly string[];
    }
  | {
      readonly kind: "data-word-bytes32";
      readonly wordIndex: number;
      readonly events?: readonly string[];
      readonly topics?: readonly string[];
    }
  | {
      readonly kind: "anonymous-hex-slice";
      readonly dataHexLength: number;
      readonly startHex: number;
      readonly endHex: number;
    }
  | {
      readonly kind: "all-assets";
      readonly events?: readonly string[];
      readonly topics?: readonly string[];
    }
  | {
      readonly kind: "erc20-mint-burn-all-assets";
      readonly topics: readonly string[];
    }
  | {
      readonly kind: "ignore";
      readonly events?: readonly string[];
      readonly topics?: readonly string[];
    }
  | {
      readonly kind: "invalidate-bindings";
      readonly events?: readonly string[];
      readonly topics?: readonly string[];
    };

export interface DeclarativeLogScopeBindingCheck {
  readonly lookupSelector: string;
}

export interface DeclarativeLogScopeContract {
  readonly address: string;
  readonly scopeKind: DeclarativeLogScopeKind;
  readonly idFormat?: "keccak-bytes32" | "address-word" | "any-bytes32";
  readonly settlementBalanceOnly?: boolean;
  readonly unknownTopicBehavior?: "fail-closed" | "ignore";
  readonly ignorePoolIdCalldataSelectors?: readonly string[];
  readonly bindingCheck?: DeclarativeLogScopeBindingCheck;
  readonly rules?: readonly DeclarativeLogScopeRule[];
}

export interface DeclarativeEventTopicRef {
  readonly events?: readonly string[];
  readonly topics?: readonly string[];
}

export type DeclarativeDerivedExtraTouchRule =
  | {
      readonly kind: "pool-id-address-tail";
      readonly on: readonly ("call-target" | "log-emitter" | "asset-transfer-endpoint" | "rate-oracle-emitter")[];
      readonly assets: readonly ("edge.tokenIn" | "edge.tokenOut")[];
    }
  | {
      readonly kind: "pair-scoped-singletons";
      readonly includePoolAddress?: boolean;
      readonly includeTokens?: readonly ("edge.tokenIn" | "edge.tokenOut")[];
      readonly zeroAddressAsNativeSentinel?: boolean;
    };

export interface SelectorTouchedDirectActivity {
  readonly on: readonly (
    | "call-target"
    | "log-emitter"
    | "asset-transfer-endpoint"
    | "pool-id-event"
    | "asset-scoped-pool"
    | "oracle"
  )[];
  readonly assets?: readonly ("edge.tokenIn" | "edge.tokenOut")[];
  readonly requirePoolId?: boolean;
  readonly derivedExtraTouches?: readonly DeclarativeDerivedExtraTouchRule[];
}

export interface SelectorTouchedInnerSubtreeMatch {
  readonly innerSelector: string;
  readonly poolIdKeccakInputSlice?: {
    readonly byteOffset: number;
    readonly byteLength: number;
  };
}

export interface SelectorTouchedAnchoredReadBundle {
  readonly anchorSelector: string;
  readonly allowedSelectors: readonly string[];
}

export interface SelectorTouchedExternalCallFilters {
  readonly sameBlockInvariantReadSelectors?: readonly string[];
  readonly anchoredInvariantReadBundles?: readonly SelectorTouchedAnchoredReadBundle[];
  readonly ignoreTransitiveStaticCallsFromSelectors?: readonly string[];
  readonly rateConservingVaultSelectors?: readonly string[];
  readonly witnessGatedRateConservingSelectors?: readonly string[];
  readonly rateConservingVaultEvents?: readonly DeclarativeEventTopicRef[];
  readonly p2pShareTransferEvents?: readonly DeclarativeEventTopicRef[];
}

export interface DeclarativeClaimPrecursorFixtureLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
  readonly transactionHash?: string;
}

export interface DeclarativeClaimPrecursorFixture {
  readonly id: string;
  readonly description?: string;
  readonly blockNumber: number;
  readonly victimTxHash: string;
  readonly backrunTxHash?: string;
  readonly target: string;
  readonly tokenOut: string;
  readonly otherTokens?: readonly string[];
  readonly programId: string;
  readonly sideKey: string;
  readonly syntheticActionGroupPrefix: string;
  readonly externalTouches: readonly {
    readonly poolAddress: string;
    readonly on: readonly (
      | "call-target"
      | "log-emitter"
      | "rate-oracle-emitter"
      | "asset-transfer-endpoint"
      | "pool-id-event"
      | "asset-scoped-pool"
      | "oracle"
    )[];
    readonly assets?: readonly string[];
    readonly poolId?: string | null;
  }[];
  readonly logs: readonly DeclarativeClaimPrecursorFixtureLog[];
}

export interface SelectorTraceProbeAddressBitmask {
  readonly expr: string;
  readonly lowBits: number;
  readonly mask: string;
}

export interface SelectorTraceProbeMaxEdgesPerKey {
  readonly expr: string;
  readonly max: number;
}

export interface SelectorTraceProbeWhen {
  readonly poolAddressEquals?: string;
  readonly addressBitmask?: SelectorTraceProbeAddressBitmask;
  readonly maxEdgesPerKey?: SelectorTraceProbeMaxEdgesPerKey;
}

export interface SelectorTraceProbeStateOverride {
  readonly address: string;
  readonly code?: string;
  readonly balance?: string;
}

export interface SelectorTraceProbeCallSpec {
  readonly call: string;
  readonly args: readonly unknown[];
}

export interface SelectorTraceTouchProbe {
  readonly id: string;
  readonly when?: SelectorTraceProbeWhen;
  readonly to: string;
  readonly from?: string;
  readonly gas?: string;
  readonly stateOverrides?: readonly SelectorTraceProbeStateOverride[];
  readonly calls: readonly SelectorTraceProbeCallSpec[];
  readonly stopOnFirstHit?: boolean;
  readonly maxDiscoveredTargets?: number;
  readonly includeTargetInTouches?: boolean;
  readonly excludeAddresses?: readonly string[];
}

export interface SelectorTouchedScopesDeclaration {
  readonly format: "selector-touched/v1";
  readonly statelessRouters?: readonly string[];
  readonly wrapperTargets?: readonly string[];
  readonly internalSubSelectors?: readonly string[];
  readonly logScopes?: readonly DeclarativeLogScopeContract[];
  readonly assetEventRules?: readonly DeclarativeLogScopeRule[];
  readonly directActivity?: SelectorTouchedDirectActivity;
  readonly innerSubtreeMatch?: SelectorTouchedInnerSubtreeMatch;
  readonly externalCallFilters?: SelectorTouchedExternalCallFilters;
  readonly precursorFixtures?: readonly DeclarativeClaimPrecursorFixture[];
  readonly traceProbes?: readonly SelectorTraceTouchProbe[];
}

export interface SelectorOracleTouchDeclaration {
  readonly format: "selector-touched/v1";
  readonly statelessRouters?: readonly string[];
  readonly probes: readonly SelectorOracleTouchProbe[];
}
export interface SelectorNativeExecutionDefinition {
  readonly format: "selector-family/v2";
  readonly selector: string;
  readonly signature: string;
  readonly domain: "swap" | "protocol" | "claim";
  readonly activation?: { readonly enabled: boolean; readonly envKey: string };
  readonly targetSource?: ClaimTargetSource;
  readonly directState?:SelectorDirectState;
  readonly oracleTouch?: SelectorOracleTouchDeclaration;
  readonly touchedScopes?: SelectorTouchedScopesDeclaration;
  /** Physical manager custody, not an admission rule or a leg program. These
   * events and ERC20 transfers to/from this owner do not change logical pool
   * pricing state. Independent hook/oracle/dependency invalidation still runs. */
  readonly managerCustody?: { readonly manager: string; readonly additionalManagers?: readonly string[]; readonly erc20Transfers: "settlement-only"; readonly ledgerEvents: readonly string[];
    /** These canonical manager events name a physical pool independently of trade evidence. */
    readonly physicalPoolEvents?: readonly {readonly signature:string; readonly indexedPoolId:string}[] };
  readonly programs: readonly SelectorNativeProgram[];
  /** Acceptance-time pool direction reads. Not used by SQL execution. */
  readonly directionSupport?: SelectorNativeData;
  readonly unsupportedReason?: string;
}
const PROGRAM_FIELDS = ["type","projection","parameters", "payment", "values", "resourceValues", "binding", "routes", "context", "state", "checks", "execution", "math", "runtimeMath", "quoteOutput", "runtimeEvidence", "observations", "receiptChecks", "dependencies", "refreshPolicy", "sourceRefreshPolicy", "surplusFlow", "ethCall"];
const FORBIDDEN_CLAIM_INPUT_RUNTIME_REFS = new Set<string>(["amountIn", "minimumOut", "tokenIn"]);
const ALLOWED_CLAIM_PARAMETER_ROLES = new Set<string>(["recipient", "executor", "tokenOut", "poolId", "bound"]);

function assertNoClaimAmountInReference(value: unknown): void {
  if (typeof value === "string") {
    if (
      value === "$amountIn" ||
      value.startsWith("$amountIn.") ||
      value === "$quote.amountIn" ||
      value.startsWith("$quote.amountIn.")
    ) {
      throw new Error("selector-family Claim cannot reference amountIn");
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(assertNoClaimAmountInReference);
    return;
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec.runtime === "string" && FORBIDDEN_CLAIM_INPUT_RUNTIME_REFS.has(rec.runtime)) {
      throw new Error(`selector-family Claim cannot reference runtime ${rec.runtime}`);
    }
    Object.values(rec).forEach(assertNoClaimAmountInReference);
  }
}

function normalizeClaimTargetSource(raw: unknown): ClaimTargetSource {
  shape(raw, ["kind"], [], "claim targetSource");
  const ts = raw as Record<string, unknown>;
  if (ts.kind !== "claim-instances") {
    throw new Error(`selector-family Claim unsupported targetSource kind: ${String(ts.kind)}`);
  }
  return { kind: "claim-instances" };
}
function shape(value: any, required: readonly string[], optional: readonly string[], label: string): void {
  if (!value || typeof value !== "object" || Array.isArray(value) || required.some(key => !Object.hasOwn(value,key)) ||
      Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) throw new Error(`selector-native ${label} fields`);
}
const LOG_SCOPE_KINDS = new Set<string>([
  "pool-id-bytes32",
  "pool-id-address",
  "asset-scoped",
  "non-price-external",
  "constant-rate-rail",
  "immutable-zero-log-adapter",
  "stateless-router",
]);

function validateEventAndTopicRefs(r: Record<string, any>, label: string): void {
  const hasEvents = r.events !== undefined;
  const hasTopics = r.topics !== undefined;
  if (!hasEvents && !hasTopics) throw new Error(`${label} requires events or topics`);
  if (hasEvents) {
    if (!Array.isArray(r.events) || r.events.length === 0 || r.events.length > 128) {
      throw new Error(`invalid ${label} events`);
    }
    for (const sig of r.events) {
      if (typeof sig !== "string" || sig.length > 512 || EventFragment.from(sig).anonymous) {
        throw new Error(`invalid ${label} event signature`);
      }
    }
  }
  if (hasTopics) {
    if (!Array.isArray(r.topics) || r.topics.length === 0 || r.topics.length > 128) {
      throw new Error(`invalid ${label} topics`);
    }
    for (const t of r.topics) {
      if (typeof t !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(t)) {
        throw new Error(`invalid ${label} topic hash`);
      }
    }
  }
}

export function validateDeclarativeLogScopeRule(value: unknown): asserts value is DeclarativeLogScopeRule {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid declarative log scope rule");
  }
  const r = value as Record<string, any>;
  switch (r.kind) {
    case "topic-bytes32":
    case "topic-address-word":
    case "topic-address":
      shape(r, ["kind", "topicIndex"], ["events", "topics"], `log scope ${r.kind}`);
      if (!Number.isSafeInteger(r.topicIndex) || r.topicIndex < 1 || r.topicIndex > 3) {
        throw new Error(`invalid log scope ${r.kind} topicIndex`);
      }
      validateEventAndTopicRefs(r, `log scope ${r.kind}`);
      return;
    case "topic-bytes32-pair":
      shape(r, ["kind", "topicIndices"], ["events", "topics"], "log scope topic-bytes32-pair");
      if (
        !Array.isArray(r.topicIndices) ||
        r.topicIndices.length !== 2 ||
        r.topicIndices.some((i: unknown) => !Number.isSafeInteger(i) || (i as number) < 1 || (i as number) > 3)
      ) {
        throw new Error("invalid log scope topic-bytes32-pair topicIndices");
      }
      validateEventAndTopicRefs(r, "log scope topic-bytes32-pair");
      return;
    case "topic-addresses":
      shape(r, ["kind", "topicIndices"], ["allowPartial", "events", "topics"], "log scope topic-addresses");
      if (
        !Array.isArray(r.topicIndices) ||
        r.topicIndices.length < 2 ||
        r.topicIndices.length > 3 ||
        r.topicIndices.some((i: unknown) => !Number.isSafeInteger(i) || (i as number) < 1 || (i as number) > 3)
      ) {
        throw new Error("invalid log scope topic-addresses topicIndices");
      }
      if (r.allowPartial !== undefined && typeof r.allowPartial !== "boolean") {
        throw new Error("invalid log scope topic-addresses allowPartial");
      }
      validateEventAndTopicRefs(r, "log scope topic-addresses");
      return;
    case "data-word-bytes32":
      shape(r, ["kind", "wordIndex"], ["events", "topics"], "log scope data-word-bytes32");
      if (!Number.isSafeInteger(r.wordIndex) || r.wordIndex < 0 || r.wordIndex > 16) {
        throw new Error("invalid log scope data-word-bytes32 wordIndex");
      }
      validateEventAndTopicRefs(r, "log scope data-word-bytes32");
      return;
    case "anonymous-hex-slice":
      shape(r, ["kind", "dataHexLength", "startHex", "endHex"], [], "log scope anonymous-hex-slice");
      if (
        !Number.isSafeInteger(r.dataHexLength) ||
        !Number.isSafeInteger(r.startHex) ||
        !Number.isSafeInteger(r.endHex) ||
        r.startHex < 2 ||
        r.endHex - r.startHex !== 64 ||
        r.endHex > r.dataHexLength
      ) {
        throw new Error("invalid log scope anonymous-hex-slice bounds");
      }
      return;
    case "all-assets":
    case "ignore":
    case "invalidate-bindings":
      shape(r, ["kind"], ["events", "topics"], `log scope ${r.kind}`);
      validateEventAndTopicRefs(r, `log scope ${r.kind}`);
      return;
    case "erc20-mint-burn-all-assets":
      shape(r, ["kind", "topics"], [], "log scope erc20-mint-burn-all-assets");
      validateEventAndTopicRefs(r, "log scope erc20-mint-burn-all-assets");
      return;
    default:
      throw new Error(`unsupported declarative log scope rule kind: ${String(r.kind)}`);
  }
}

export function validateDeclarativeLogScopeContract(value: unknown): asserts value is DeclarativeLogScopeContract {
  shape(
    value,
    ["address", "scopeKind"],
    ["idFormat", "settlementBalanceOnly", "unknownTopicBehavior", "ignorePoolIdCalldataSelectors", "bindingCheck", "rules"],
    "declarative log scope contract",
  );
  const c = value as Record<string, any>;
  if (typeof c.address !== "string" || getAddress(c.address) === ZeroAddress) {
    throw new Error("invalid declarative log scope contract address");
  }
  if (typeof c.scopeKind !== "string" || !LOG_SCOPE_KINDS.has(c.scopeKind)) {
    throw new Error(`invalid declarative log scopeKind: ${String(c.scopeKind)}`);
  }
  if (c.idFormat !== undefined && !["keccak-bytes32", "address-word", "any-bytes32"].includes(c.idFormat)) {
    throw new Error("invalid declarative log scope idFormat");
  }
  if (c.settlementBalanceOnly !== undefined && typeof c.settlementBalanceOnly !== "boolean") {
    throw new Error("invalid declarative log scope settlementBalanceOnly");
  }
  if (c.unknownTopicBehavior !== undefined && !["fail-closed", "ignore"].includes(c.unknownTopicBehavior)) {
    throw new Error("invalid declarative log scope unknownTopicBehavior");
  }
  if (c.ignorePoolIdCalldataSelectors !== undefined) {
    if (
      !Array.isArray(c.ignorePoolIdCalldataSelectors) ||
      c.ignorePoolIdCalldataSelectors.length > 32 ||
      c.ignorePoolIdCalldataSelectors.some((s: unknown) => typeof s !== "string" || !/^0x[0-9a-fA-F]{8}$/.test(s))
    ) {
      throw new Error("invalid declarative log scope ignorePoolIdCalldataSelectors");
    }
  }
  if (c.bindingCheck !== undefined) {
    shape(c.bindingCheck, ["lookupSelector"], [], "declarative log scope bindingCheck");
    if (typeof c.bindingCheck.lookupSelector !== "string" || !/^0x[0-9a-fA-F]{8}$/.test(c.bindingCheck.lookupSelector)) {
      throw new Error("invalid declarative log scope bindingCheck.lookupSelector");
    }
  }
  if (c.rules !== undefined) {
    if (!Array.isArray(c.rules) || c.rules.length > 64) {
      throw new Error("invalid declarative log scope rules");
    }
    for (const rule of c.rules) validateDeclarativeLogScopeRule(rule);
  }
}

const DIRECT_ACTIVITY_ON_KINDS = new Set<string>([
  "call-target",
  "log-emitter",
  "asset-transfer-endpoint",
  "pool-id-event",
  "asset-scoped-pool",
  "oracle",
]);
const EXTRA_TOUCH_ON_KINDS = new Set<string>([
  "call-target",
  "log-emitter",
  "rate-oracle-emitter",
  "asset-transfer-endpoint",
  "pool-id-event",
  "asset-scoped-pool",
  "oracle",
]);

function validateSelectorListBounded(list: unknown, label: string, maxLen = 128): void {
  if (list === undefined) return;
  if (
    !Array.isArray(list) ||
    list.length === 0 ||
    list.length > maxLen ||
    list.some((s: unknown) => typeof s !== "string" || !/^0x[0-9a-fA-F]{8}$/.test(s))
  ) {
    throw new Error(`invalid ${label}`);
  }
}

function validateDirectActivity(value: unknown): void {
  shape(value, ["on"], ["assets", "requirePoolId", "derivedExtraTouches"], "touched directActivity");
  const da = value as Record<string, any>;
  if (
    !Array.isArray(da.on) ||
    da.on.length === 0 ||
    da.on.length > 6 ||
    new Set(da.on).size !== da.on.length ||
    da.on.some((k: unknown) => typeof k !== "string" || !DIRECT_ACTIVITY_ON_KINDS.has(k))
  ) {
    throw new Error("invalid touched directActivity.on");
  }
  if (da.assets !== undefined) {
    if (
      !Array.isArray(da.assets) ||
      da.assets.length > 2 ||
      da.assets.some((a: unknown) => a !== "edge.tokenIn" && a !== "edge.tokenOut")
    ) {
      throw new Error("invalid touched directActivity.assets");
    }
  }
  if (da.requirePoolId !== undefined && typeof da.requirePoolId !== "boolean") {
    throw new Error("invalid touched directActivity.requirePoolId");
  }
  if (da.derivedExtraTouches !== undefined) {
    if (!Array.isArray(da.derivedExtraTouches) || da.derivedExtraTouches.length > 8) {
      throw new Error("invalid touched directActivity.derivedExtraTouches");
    }
    for (const rule of da.derivedExtraTouches) {
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
        throw new Error("invalid touched derivedExtraTouch rule");
      }
      const r = rule as Record<string, any>;
      if (r.kind === "pool-id-address-tail") {
        shape(r, ["kind", "on", "assets"], [], "derivedExtraTouch pool-id-address-tail");
        if (
          !Array.isArray(r.on) ||
          r.on.length === 0 ||
          r.on.some(
            (k: unknown) =>
              !["call-target", "log-emitter", "asset-transfer-endpoint", "rate-oracle-emitter"].includes(String(k)),
          )
        ) {
          throw new Error("invalid derivedExtraTouch pool-id-address-tail on");
        }
        if (
          !Array.isArray(r.assets) ||
          r.assets.length > 2 ||
          r.assets.some((a: unknown) => a !== "edge.tokenIn" && a !== "edge.tokenOut")
        ) {
          throw new Error("invalid derivedExtraTouch pool-id-address-tail assets");
        }
      } else if (r.kind === "pair-scoped-singletons") {
        shape(
          r,
          ["kind"],
          ["includePoolAddress", "includeTokens", "zeroAddressAsNativeSentinel"],
          "derivedExtraTouch pair-scoped-singletons",
        );
        if (r.includePoolAddress !== undefined && typeof r.includePoolAddress !== "boolean") {
          throw new Error("invalid derivedExtraTouch includePoolAddress");
        }
        if (r.zeroAddressAsNativeSentinel !== undefined && typeof r.zeroAddressAsNativeSentinel !== "boolean") {
          throw new Error("invalid derivedExtraTouch zeroAddressAsNativeSentinel");
        }
        if (r.includeTokens !== undefined) {
          if (
            !Array.isArray(r.includeTokens) ||
            r.includeTokens.length > 2 ||
            r.includeTokens.some((a: unknown) => a !== "edge.tokenIn" && a !== "edge.tokenOut")
          ) {
            throw new Error("invalid derivedExtraTouch includeTokens");
          }
        }
      } else {
        throw new Error(`unsupported derivedExtraTouch kind: ${String(r.kind)}`);
      }
    }
  }
}

function validateInnerSubtreeMatch(value: unknown): void {
  shape(value, ["innerSelector"], ["poolIdKeccakInputSlice"], "touched innerSubtreeMatch");
  const m = value as Record<string, any>;
  if (typeof m.innerSelector !== "string" || !/^0x[0-9a-fA-F]{8}$/.test(m.innerSelector)) {
    throw new Error("invalid touched innerSubtreeMatch.innerSelector");
  }
  if (m.poolIdKeccakInputSlice !== undefined) {
    shape(m.poolIdKeccakInputSlice, ["byteOffset", "byteLength"], [], "innerSubtreeMatch.poolIdKeccakInputSlice");
    const s = m.poolIdKeccakInputSlice as Record<string, any>;
    if (
      !Number.isSafeInteger(s.byteOffset) ||
      s.byteOffset < 0 ||
      s.byteOffset > 1024 ||
      !Number.isSafeInteger(s.byteLength) ||
      s.byteLength < 32 ||
      s.byteLength > 1024
    ) {
      throw new Error("invalid touched innerSubtreeMatch.poolIdKeccakInputSlice bounds");
    }
  }
}

function validateExternalCallFilters(value: unknown): void {
  shape(
    value,
    [],
    [
      "sameBlockInvariantReadSelectors",
      "anchoredInvariantReadBundles",
      "ignoreTransitiveStaticCallsFromSelectors",
      "rateConservingVaultSelectors",
      "witnessGatedRateConservingSelectors",
      "rateConservingVaultEvents",
      "p2pShareTransferEvents",
    ],
    "touched externalCallFilters",
  );
  const f = value as Record<string, any>;
  validateSelectorListBounded(f.sameBlockInvariantReadSelectors, "sameBlockInvariantReadSelectors");
  validateSelectorListBounded(f.ignoreTransitiveStaticCallsFromSelectors, "ignoreTransitiveStaticCallsFromSelectors");
  validateSelectorListBounded(f.rateConservingVaultSelectors, "rateConservingVaultSelectors");
  validateSelectorListBounded(f.witnessGatedRateConservingSelectors, "witnessGatedRateConservingSelectors");
  if (f.anchoredInvariantReadBundles !== undefined) {
    if (!Array.isArray(f.anchoredInvariantReadBundles) || f.anchoredInvariantReadBundles.length > 16) {
      throw new Error("invalid anchoredInvariantReadBundles");
    }
    for (const bundle of f.anchoredInvariantReadBundles) {
      shape(bundle, ["anchorSelector", "allowedSelectors"], [], "anchoredInvariantReadBundle");
      const b = bundle as Record<string, any>;
      if (typeof b.anchorSelector !== "string" || !/^0x[0-9a-fA-F]{8}$/.test(b.anchorSelector)) {
        throw new Error("invalid anchoredInvariantReadBundle.anchorSelector");
      }
      validateSelectorListBounded(b.allowedSelectors, "anchoredInvariantReadBundle.allowedSelectors", 32);
    }
  }
  for (const field of ["rateConservingVaultEvents", "p2pShareTransferEvents"] as const) {
    if (f[field] !== undefined) {
      if (!Array.isArray(f[field]) || f[field].length > 64) {
        throw new Error(`invalid ${field}`);
      }
      for (const entry of f[field]) {
        shape(entry, [], ["events", "topics"], `${field} entry`);
        validateEventAndTopicRefs(entry as Record<string, any>, `${field} entry`);
      }
    }
  }
}

function validatePrecursorFixtures(value: unknown): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > 16) {
    throw new Error("invalid touched precursorFixtures");
  }
  const seenIds = new Set<string>();
  for (const item of value) {
    shape(
      item,
      [
        "id",
        "blockNumber",
        "victimTxHash",
        "target",
        "tokenOut",
        "programId",
        "sideKey",
        "syntheticActionGroupPrefix",
        "externalTouches",
        "logs",
      ],
      ["description", "backrunTxHash", "otherTokens"],
      "touched precursorFixture",
    );
    const fx = item as Record<string, any>;
    if (typeof fx.id !== "string" || !/^[a-z][a-z0-9-]{0,79}$/.test(fx.id) || seenIds.has(fx.id)) {
      throw new Error("invalid or duplicate precursorFixture id");
    }
    seenIds.add(fx.id);
    if (!Number.isSafeInteger(fx.blockNumber) || fx.blockNumber <= 0) {
      throw new Error("invalid precursorFixture blockNumber");
    }
    if (typeof fx.victimTxHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(fx.victimTxHash)) {
      throw new Error("invalid precursorFixture victimTxHash");
    }
    if (fx.backrunTxHash !== undefined && (typeof fx.backrunTxHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(fx.backrunTxHash))) {
      throw new Error("invalid precursorFixture backrunTxHash");
    }
    if (typeof fx.target !== "string" || getAddress(fx.target) === ZeroAddress) {
      throw new Error("invalid precursorFixture target");
    }
    if (typeof fx.tokenOut !== "string" || getAddress(fx.tokenOut) === ZeroAddress) {
      throw new Error("invalid precursorFixture tokenOut");
    }
    if (fx.otherTokens !== undefined) {
      if (!Array.isArray(fx.otherTokens) || fx.otherTokens.length > 16 || fx.otherTokens.some((a: unknown) => typeof a !== "string" || getAddress(a) === ZeroAddress)) {
        throw new Error("invalid precursorFixture otherTokens");
      }
    }
    if (typeof fx.programId !== "string" || !fx.programId || typeof fx.sideKey !== "string" || !fx.sideKey || typeof fx.syntheticActionGroupPrefix !== "string" || !fx.syntheticActionGroupPrefix) {
      throw new Error("invalid precursorFixture metadata");
    }
    if (!Array.isArray(fx.externalTouches) || fx.externalTouches.length > 32) {
      throw new Error("invalid precursorFixture externalTouches");
    }
    for (const et of fx.externalTouches) {
      shape(et, ["poolAddress", "on"], ["assets", "poolId"], "precursorFixture externalTouch");
      const e = et as Record<string, any>;
      if (typeof e.poolAddress !== "string" || getAddress(e.poolAddress) === ZeroAddress) {
        throw new Error("invalid precursorFixture externalTouch poolAddress");
      }
      if (!Array.isArray(e.on) || e.on.length === 0 || e.on.some((k: unknown) => typeof k !== "string" || !EXTRA_TOUCH_ON_KINDS.has(k))) {
        throw new Error("invalid precursorFixture externalTouch on");
      }
      if (e.assets !== undefined && (!Array.isArray(e.assets) || e.assets.some((a: unknown) => typeof a !== "string" || getAddress(a) === ZeroAddress))) {
        throw new Error("invalid precursorFixture externalTouch assets");
      }
      if (e.poolId !== undefined && e.poolId !== null && (typeof e.poolId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(e.poolId))) {
        throw new Error("invalid precursorFixture externalTouch poolId");
      }
    }
    if (!Array.isArray(fx.logs) || fx.logs.length === 0 || fx.logs.length > 32) {
      throw new Error("invalid precursorFixture logs");
    }
    for (const log of fx.logs) {
      shape(log, ["address", "topics", "data"], ["transactionHash"], "precursorFixture log");
      const l = log as Record<string, any>;
      if (typeof l.address !== "string" || getAddress(l.address) === ZeroAddress) {
        throw new Error("invalid precursorFixture log address");
      }
      if (!Array.isArray(l.topics) || l.topics.length > 4 || l.topics.some((t: unknown) => typeof t !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(t))) {
        throw new Error("invalid precursorFixture log topics");
      }
      if (typeof l.data !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(l.data)) {
        throw new Error("invalid precursorFixture log data");
      }
      if (l.transactionHash !== undefined && (typeof l.transactionHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(l.transactionHash))) {
        throw new Error("invalid precursorFixture log transactionHash");
      }
    }
  }
}

const TRACE_PROBE_REF_RE = /^(?:\$pool|\$tokenIn|\$tokenOut|\$hookData|\$weth|\$to|\$descriptor\.[a-zA-Z0-9_.-]+)$/;

function validateTraceProbeAddressExpr(val: unknown, label: string): void {
  if (typeof val !== "string" || val.length === 0 || val.length > 128) {
    throw new Error(`invalid ${label}`);
  }
  if (TRACE_PROBE_REF_RE.test(val)) return;
  if (/^0x[0-9a-fA-F]{40}$/.test(val) && getAddress(val) !== ZeroAddress) return;
  throw new Error(`invalid ${label}: ${val}`);
}

function validateTraceProbeArg(val: unknown, depth: number, label: string): void {
  if (depth > 4) throw new Error(`${label} exceeds max nesting depth`);
  if (typeof val === "boolean") return;
  if (typeof val === "number") {
    if (!Number.isSafeInteger(val)) throw new Error(`invalid numeric ${label}`);
    return;
  }
  if (typeof val === "string") {
    if (val.length > 256) throw new Error(`${label} string too long`);
    return;
  }
  if (Array.isArray(val)) {
    if (val.length > 32) throw new Error(`${label} tuple/array too long`);
    for (const item of val) validateTraceProbeArg(item, depth + 1, label);
    return;
  }
  throw new Error(`unsupported ${label} type`);
}

function validateTraceProbes(value: unknown): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    throw new Error("invalid touched traceProbes");
  }
  const seenIds = new Set<string>();
  for (const item of value) {
    shape(
      item,
      ["id", "to", "calls"],
      ["when", "from", "gas", "stateOverrides", "stopOnFirstHit", "maxDiscoveredTargets", "includeTargetInTouches", "excludeAddresses"],
      "touched traceProbe",
    );
    const p = item as Record<string, any>;
    if (typeof p.id !== "string" || !/^[a-z][a-z0-9-]{0,79}$/.test(p.id) || seenIds.has(p.id)) {
      throw new Error("invalid or duplicate traceProbe id");
    }
    seenIds.add(p.id);
    validateTraceProbeAddressExpr(p.to, "traceProbe.to");
    if (p.from !== undefined) validateTraceProbeAddressExpr(p.from, "traceProbe.from");
    if (p.gas !== undefined && (typeof p.gas !== "string" || !/^0x[0-9a-fA-F]{1,16}$/.test(p.gas))) {
      throw new Error("invalid traceProbe.gas");
    }
    if (p.stopOnFirstHit !== undefined && typeof p.stopOnFirstHit !== "boolean") {
      throw new Error("invalid traceProbe.stopOnFirstHit");
    }
    if (p.includeTargetInTouches !== undefined && typeof p.includeTargetInTouches !== "boolean") {
      throw new Error("invalid traceProbe.includeTargetInTouches");
    }
    if (
      p.maxDiscoveredTargets !== undefined &&
      (!Number.isSafeInteger(p.maxDiscoveredTargets) || p.maxDiscoveredTargets < 1 || p.maxDiscoveredTargets > 64)
    ) {
      throw new Error("invalid traceProbe.maxDiscoveredTargets");
    }
    if (p.when !== undefined) {
      shape(p.when, [], ["poolAddressEquals", "addressBitmask", "maxEdgesPerKey"], "traceProbe.when");
      const w = p.when as Record<string, any>;
      if (w.poolAddressEquals !== undefined) {
        if (typeof w.poolAddressEquals !== "string" || getAddress(w.poolAddressEquals) === ZeroAddress) {
          throw new Error("invalid traceProbe.when.poolAddressEquals");
        }
      }
      if (w.addressBitmask !== undefined) {
        shape(w.addressBitmask, ["expr", "lowBits", "mask"], [], "traceProbe.when.addressBitmask");
        validateTraceProbeAddressExpr(w.addressBitmask.expr, "traceProbe.when.addressBitmask.expr");
        if (!Number.isSafeInteger(w.addressBitmask.lowBits) || w.addressBitmask.lowBits < 1 || w.addressBitmask.lowBits > 160) {
          throw new Error("invalid traceProbe.when.addressBitmask.lowBits");
        }
        if (typeof w.addressBitmask.mask !== "string" || !/^0x[0-9a-fA-F]{1,40}$/.test(w.addressBitmask.mask)) {
          throw new Error("invalid traceProbe.when.addressBitmask.mask");
        }
      }
      if (w.maxEdgesPerKey !== undefined) {
        shape(w.maxEdgesPerKey, ["expr", "max"], [], "traceProbe.when.maxEdgesPerKey");
        validateTraceProbeAddressExpr(w.maxEdgesPerKey.expr, "traceProbe.when.maxEdgesPerKey.expr");
        if (!Number.isSafeInteger(w.maxEdgesPerKey.max) || w.maxEdgesPerKey.max < 1 || w.maxEdgesPerKey.max > 1024) {
          throw new Error("invalid traceProbe.when.maxEdgesPerKey.max");
        }
      }
    }
    if (p.stateOverrides !== undefined) {
      if (!Array.isArray(p.stateOverrides) || p.stateOverrides.length === 0 || p.stateOverrides.length > 8) {
        throw new Error("invalid traceProbe.stateOverrides");
      }
      for (const ov of p.stateOverrides) {
        shape(ov, ["address"], ["code", "balance"], "traceProbe.stateOverride");
        validateTraceProbeAddressExpr(ov.address, "traceProbe.stateOverride.address");
        if (ov.code === undefined && ov.balance === undefined) {
          throw new Error("traceProbe.stateOverride requires code or balance");
        }
        if (ov.code !== undefined && (typeof ov.code !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(ov.code) || ov.code.length > 4098)) {
          throw new Error("invalid traceProbe.stateOverride.code");
        }
        if (ov.balance !== undefined && (typeof ov.balance !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(ov.balance))) {
          throw new Error("invalid traceProbe.stateOverride.balance");
        }
      }
    }
    if (!Array.isArray(p.calls) || p.calls.length === 0 || p.calls.length > 4) {
      throw new Error("invalid traceProbe.calls");
    }
    for (const c of p.calls) {
      shape(c, ["call", "args"], [], "traceProbe.call");
      const fn = FunctionFragment.from(String(c.call));
      if (!Array.isArray(c.args) || c.args.length !== fn.inputs.length) {
        throw new Error("traceProbe.call args length differs from ABI");
      }
      for (const a of c.args) validateTraceProbeArg(a, 0, "traceProbe.call.arg");
    }
    if (p.excludeAddresses !== undefined) {
      if (!Array.isArray(p.excludeAddresses) || p.excludeAddresses.length > 16) {
        throw new Error("invalid traceProbe.excludeAddresses");
      }
      for (const ex of p.excludeAddresses) validateTraceProbeAddressExpr(ex, "traceProbe.excludeAddresses");
    }
  }
}

export function validateSelectorTouchedScopes(value: unknown): asserts value is SelectorTouchedScopesDeclaration {
  shape(
    value,
    ["format"],
    [
      "statelessRouters",
      "wrapperTargets",
      "internalSubSelectors",
      "logScopes",
      "assetEventRules",
      "directActivity",
      "innerSubtreeMatch",
      "externalCallFilters",
      "precursorFixtures",
      "traceProbes",
    ],
    "selector touched scopes declaration",
  );
  const d = value as Record<string, any>;
  if (d.format !== "selector-touched/v1") throw new Error("invalid selector touched scopes format");
  if (d.statelessRouters !== undefined) {
    if (!Array.isArray(d.statelessRouters) || d.statelessRouters.length > 64) {
      throw new Error("invalid selector touched statelessRouters");
    }
    for (const r of d.statelessRouters) {
      if (typeof r !== "string" || getAddress(r) === ZeroAddress) {
        throw new Error("invalid selector touched statelessRouter address");
      }
    }
  }
  if (d.wrapperTargets !== undefined) {
    if (!Array.isArray(d.wrapperTargets) || d.wrapperTargets.length > 64) {
      throw new Error("invalid selector touched wrapperTargets");
    }
    for (const target of d.wrapperTargets) {
      if (typeof target !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(target) || getAddress(target) === ZeroAddress) {
        throw new Error("invalid selector touched wrapperTarget address");
      }
    }
  }
  if (d.internalSubSelectors !== undefined) {
    if (!Array.isArray(d.internalSubSelectors) || d.internalSubSelectors.length > 64) {
      throw new Error("invalid selector touched internalSubSelectors");
    }
    for (const sel of d.internalSubSelectors) {
      if (typeof sel !== "string" || !/^0x[0-9a-fA-F]{8}$/.test(sel)) {
        throw new Error("invalid selector touched internalSubSelector");
      }
    }
  }
  if (d.logScopes !== undefined) {
    if (!Array.isArray(d.logScopes) || d.logScopes.length > 128) {
      throw new Error("invalid selector touched logScopes");
    }
    const seen = new Set<string>();
    for (const c of d.logScopes) {
      validateDeclarativeLogScopeContract(c);
      const low = c.address.toLowerCase();
      if (seen.has(low)) throw new Error(`duplicate logScopes address in touched declaration: ${low}`);
      seen.add(low);
    }
  }
  if (d.assetEventRules !== undefined) {
    if (!Array.isArray(d.assetEventRules) || d.assetEventRules.length === 0 || d.assetEventRules.length > 64) {
      throw new Error("invalid selector touched assetEventRules");
    }
    for (const rule of d.assetEventRules) validateDeclarativeLogScopeRule(rule);
  }
  if (d.directActivity !== undefined) validateDirectActivity(d.directActivity);
  if (d.innerSubtreeMatch !== undefined) validateInnerSubtreeMatch(d.innerSubtreeMatch);
  if (d.externalCallFilters !== undefined) validateExternalCallFilters(d.externalCallFilters);
  if (d.precursorFixtures !== undefined) validatePrecursorFixtures(d.precursorFixtures);
  if (d.traceProbes !== undefined) validateTraceProbes(d.traceProbes);
  const hasAny =
    (d.logScopes?.length ?? 0) > 0 ||
    (d.statelessRouters?.length ?? 0) > 0 ||
    (d.wrapperTargets?.length ?? 0) > 0 ||
    (d.internalSubSelectors?.length ?? 0) > 0 ||
    (d.assetEventRules?.length ?? 0) > 0 ||
    d.directActivity !== undefined ||
    d.innerSubtreeMatch !== undefined ||
    d.externalCallFilters !== undefined ||
    (d.precursorFixtures?.length ?? 0) > 0 ||
    (d.traceProbes?.length ?? 0) > 0;
  if (!hasAny) {
    throw new Error("selector touchedScopes must declare at least one touch scope, activity, filter, or fixture");
  }
}

export function validateSelectorOracleTouch(value: unknown): asserts value is SelectorOracleTouchDeclaration {
  shape(value, ["format", "probes"], ["statelessRouters"], "oracle touch declaration");
  const d = value as Record<string, any>;
  if (d.format !== "selector-touched/v1") throw new Error("invalid selector touched format");
  if (d.statelessRouters !== undefined) {
    if (!Array.isArray(d.statelessRouters) || d.statelessRouters.length > 64) {
      throw new Error("invalid selector oracle statelessRouters");
    }
    for (const r of d.statelessRouters) {
      if (typeof r !== "string" || getAddress(r) === ZeroAddress) {
        throw new Error("invalid selector oracle statelessRouter address");
      }
    }
  }
  if (!Array.isArray(d.probes) || d.probes.length < 1 || d.probes.length > 16) {
    throw new Error("selector oracle touch requires 1..16 probes");
  }
  const checkSelList = (list: unknown, label: string) => {
    if (list === undefined) return;
    if (!Array.isArray(list) || list.some(s => typeof s !== "string" || !/^0x[0-9a-fA-F]{8}$/.test(s))) {
      throw new Error(`invalid selector oracle ${label}`);
    }
  };
  const checkCallSpec = (spec: unknown, requireTo: boolean) => {
    shape(spec, requireTo ? ["to"] : [], ["to", "call", "selector", "args"], "oracle getter call");
    const c = spec as Record<string, any>;
    if (c.to !== undefined && c.to !== "$pool" && c.to !== "$tokenIn" && c.to !== "$tokenOut" && (typeof c.to !== "string" || getAddress(c.to) === ZeroAddress)) {
      throw new Error("invalid oracle getter target");
    }
    if ((c.call === undefined) === (c.selector === undefined)) {
      throw new Error("oracle getter call must declare exactly one of call or selector");
    }
    if (c.call !== undefined) FunctionFragment.from(String(c.call));
    if (c.selector !== undefined && (typeof c.selector !== "string" || !/^0x[0-9a-fA-F]{8}$/.test(c.selector))) {
      throw new Error("invalid oracle getter selector");
    }
    if (c.args !== undefined && (!Array.isArray(c.args) || c.args.some((a: unknown) => typeof a !== "string"))) {
      throw new Error("invalid oracle getter args");
    }
  };
  const seenIds = new Set<string>();
  for (const probe of d.probes) {
    if (!probe || typeof probe !== "object" || Array.isArray(probe)) throw new Error("invalid oracle touch probe");
    const p = probe as Record<string, any>;
    if (typeof p.id !== "string" || !/^[a-z][a-z0-9-]{0,79}$/.test(p.id) || seenIds.has(p.id)) {
      throw new Error("invalid or duplicate oracle touch probe id");
    }
    seenIds.add(p.id);
    if (p.kind === "oracle-getters") {
      shape(p, ["id", "kind", "rootCalls"], ["childCalls", "traceCalls"], "oracle-getters probe");
      if (!Array.isArray(p.rootCalls) || p.rootCalls.length < 1 || p.rootCalls.length > 16) {
        throw new Error("oracle-getters requires 1..16 rootCalls");
      }
      for (const rc of p.rootCalls) checkCallSpec(rc, true);
      for (const cc of p.childCalls ?? []) checkCallSpec(cc, false);
      for (const tc of p.traceCalls ?? []) checkCallSpec(tc, true);
    } else if (p.kind === "sub-oracle") {
      shape(p, ["id", "kind", "oracleCall", "subOracleCall", "tokens"], ["aggregatorCall", "freshPriceTraceCall"], "sub-oracle probe");
      FunctionFragment.from(String(p.oracleCall));
      FunctionFragment.from(String(p.subOracleCall));
      if (p.aggregatorCall !== undefined) FunctionFragment.from(String(p.aggregatorCall));
      if (p.freshPriceTraceCall !== undefined) FunctionFragment.from(String(p.freshPriceTraceCall));
      if (!Array.isArray(p.tokens) || p.tokens.length < 1 || p.tokens.some((t: unknown) => t !== "$tokenIn" && t !== "$tokenOut")) {
        throw new Error("invalid sub-oracle tokens");
      }
    } else if (p.kind === "swap-route-info") {
      shape(p, ["id", "kind", "call", "args", "routeDecoders"], [], "swap-route-info probe");
      FunctionFragment.from(String(p.call));
      if (!Array.isArray(p.args) || p.args.some((a: unknown) => typeof a !== "string")) {
        throw new Error("invalid swap-route-info args");
      }
      if (!Array.isArray(p.routeDecoders) || p.routeDecoders.length < 1 || p.routeDecoders.length > 32) {
        throw new Error("swap-route-info requires 1..32 routeDecoders");
      }
      const checkPath = (pathVal: unknown, label: string) => {
        if (
          !Array.isArray(pathVal) ||
          pathVal.length < 1 ||
          pathVal.length > 8 ||
          pathVal.some((seg: unknown) => (typeof seg !== "string" || !seg) && (!Number.isSafeInteger(seg) || (seg as number) < 0))
        ) {
          throw new Error(`invalid swap-route-info ${label}`);
        }
      };
      for (const dec of p.routeDecoders) {
        if (!dec || typeof dec !== "object" || Array.isArray(dec)) {
          throw new Error("invalid swap-route-info routeDecoder");
        }
        const r = dec as Record<string, any>;
        switch (r.kind) {
          case "delegate-pair":
            shape(r, ["kind", "selectors"], [], "routeDecoder delegate-pair");
            checkSelList(r.selectors, "delegate-pair selectors");
            if (!r.selectors.length) throw new Error("empty delegate-pair selectors");
            break;
          case "packed-bytes-hop-lookup":
            shape(
              r,
              ["kind", "signature", "argPath", "strideBytes", "feeOffsetBytes", "feeWidthBytes", "factoryCall", "poolLookupCall"],
              [],
              "routeDecoder packed-bytes-hop-lookup",
            );
            FunctionFragment.from(String(r.signature));
            checkPath(r.argPath, "packed-bytes-hop-lookup argPath");
            if (
              !Number.isSafeInteger(r.strideBytes) ||
              r.strideBytes < 21 ||
              r.strideBytes > 64 ||
              !Number.isSafeInteger(r.feeOffsetBytes) ||
              r.feeOffsetBytes < 20 ||
              !Number.isSafeInteger(r.feeWidthBytes) ||
              r.feeWidthBytes < 1 ||
              r.feeWidthBytes > 8 ||
              r.feeOffsetBytes + r.feeWidthBytes !== r.strideBytes
            ) {
              throw new Error("invalid packed-bytes-hop-lookup stride bounds");
            }
            FunctionFragment.from(String(r.factoryCall));
            FunctionFragment.from(String(r.poolLookupCall));
            break;
          case "fixed-word-addresses":
            shape(r, ["kind", "selectors", "wordIndices"], ["optionalWordIndices"], "routeDecoder fixed-word-addresses");
            checkSelList(r.selectors, "fixed-word-addresses selectors");
            if (!r.selectors.length) throw new Error("empty fixed-word-addresses selectors");
            if (
              !Array.isArray(r.wordIndices) ||
              r.wordIndices.length === 0 ||
              r.wordIndices.some((w: unknown) => !Number.isSafeInteger(w) || (w as number) < 0 || (w as number) > 128)
            ) {
              throw new Error("invalid fixed-word-addresses wordIndices");
            }
            if (
              r.optionalWordIndices !== undefined &&
              (!Array.isArray(r.optionalWordIndices) ||
                r.optionalWordIndices.some((w: unknown) => !Number.isSafeInteger(w) || (w as number) < 0 || (w as number) > 128))
            ) {
              throw new Error("invalid fixed-word-addresses optionalWordIndices");
            }
            break;
          case "abi-bytes32-pool-ids":
            shape(
              r,
              ["kind", "signature"],
              ["fieldPath", "arrayPath", "itemField", "bindRouterPoolId", "extractLeadingAddress"],
              "routeDecoder abi-bytes32-pool-ids",
            );
            FunctionFragment.from(String(r.signature));
            if ((r.fieldPath === undefined) === (r.arrayPath === undefined)) {
              throw new Error("abi-bytes32-pool-ids requires exactly one of fieldPath or arrayPath");
            }
            if (r.fieldPath !== undefined) checkPath(r.fieldPath, "abi-bytes32-pool-ids fieldPath");
            if (r.arrayPath !== undefined) {
              checkPath(r.arrayPath, "abi-bytes32-pool-ids arrayPath");
              if (typeof r.itemField !== "string" || !r.itemField) {
                throw new Error("abi-bytes32-pool-ids arrayPath requires itemField");
              }
            }
            if (r.bindRouterPoolId !== undefined && typeof r.bindRouterPoolId !== "boolean") {
              throw new Error("invalid abi-bytes32-pool-ids bindRouterPoolId");
            }
            if (r.extractLeadingAddress !== undefined && typeof r.extractLeadingAddress !== "boolean") {
              throw new Error("invalid abi-bytes32-pool-ids extractLeadingAddress");
            }
            break;
          case "abi-address-path-lookup":
            shape(
              r,
              ["kind"],
              ["signature", "pathArgIndex", "selectors", "leadingAddressArray", "factoryCall", "pairLookupCall"],
              "routeDecoder abi-address-path-lookup",
            );
            if (r.signature !== undefined) {
              FunctionFragment.from(String(r.signature));
              if (!Number.isSafeInteger(r.pathArgIndex) || r.pathArgIndex < 0 || r.pathArgIndex > 32) {
                throw new Error("abi-address-path-lookup signature requires pathArgIndex");
              }
            } else {
              checkSelList(r.selectors, "abi-address-path-lookup selectors");
              if (!r.selectors?.length || r.leadingAddressArray !== true) {
                throw new Error("abi-address-path-lookup without signature requires selectors and leadingAddressArray=true");
              }
            }
            if (r.factoryCall !== undefined) FunctionFragment.from(String(r.factoryCall));
            if (r.pairLookupCall !== undefined) FunctionFragment.from(String(r.pairLookupCall));
            break;
          case "word-address":
            shape(r, ["kind", "selectors", "wordIndex"], ["excludeEdgeAddresses"], "routeDecoder word-address");
            checkSelList(r.selectors, "word-address selectors");
            if (!r.selectors.length) throw new Error("empty word-address selectors");
            if (!Number.isSafeInteger(r.wordIndex) || r.wordIndex < 0 || r.wordIndex > 64) {
              throw new Error("invalid word-address wordIndex");
            }
            if (r.excludeEdgeAddresses !== undefined && typeof r.excludeEdgeAddresses !== "boolean") {
              throw new Error("invalid word-address excludeEdgeAddresses");
            }
            break;
          default:
            throw new Error(`unsupported swap-route-info routeDecoder kind: ${String(r.kind)}`);
        }
      }
    } else {
      throw new Error(`unsupported selector oracle touch probe kind: ${String(p.kind)}`);
    }
  }
}

export function validateSelectorDirectState(value:unknown):asserts value is SelectorDirectState {
  shape(value,["pool","assets","watch","on","unclassifiedWatch","discoveryRuleHash"],["poolId","poolNamespace"],"direct execution state");
  const s=value as SelectorDirectState;
  function tuple(actual:unknown,expected:readonly string[]){
    return Array.isArray(actual)&&actual.length===expected.length&&expected.every((x,i)=>x===actual[i]);
  }
  if(typeof s.discoveryRuleHash!=="string"||!/^[a-f0-9]{64}$/.test(s.discoveryRuleHash)||
    s.pool!=="edge.poolAddress"||s.watch!=="pool-touch"||s.unclassifiedWatch!=="each-block"||
    !(tuple(s.assets,["edge.tokenIn","edge.tokenOut"])||tuple(s.assets,["edge.tokenOut"]))||
    (s.poolId===undefined? s.poolNamespace!==undefined||(!tuple(s.on,["call-target","log-emitter","asset-transfer-endpoint"])&&!tuple(s.on,["call-target","log-emitter","asset-transfer-endpoint","oracle"])):
      s.poolId!=="edge.poolId"||typeof s.poolNamespace!=="string"||!/^[a-z0-9][a-z0-9:._-]{0,127}$/.test(s.poolNamespace)||(!tuple(s.on,["pool-id-event"])&&!tuple(s.on,["pool-id-event","oracle"]))))
    throw Error("invalid selector direct execution state");
}
function validateParameters(signature:string,program:SelectorNativeProgram):void {
  const fn=FunctionFragment.from(signature),parameters=program.parameters??[];
  const paths=parameters.map(p=>p.path);
  const prefix=(a:readonly number[],b:readonly number[])=>a.length<=b.length&&a.every((n,i)=>b[i]===n);
  for(let i=0;i<paths.length;i++)for(let j=i+1;j<paths.length;j++)if(prefix(paths[i]!,paths[j]!)||prefix(paths[j]!,paths[i]!))throw new Error('selector-native parameter paths overlap');
  function typeAt(path:readonly number[]):ParamType {
    let current=fn.inputs[path[0]!] as ParamType|undefined;
    for(const index of path.slice(1)){
      if(current?.baseType==='tuple')current=current.components?.[index];
      else if(current?.baseType==='array'&&(current.arrayLength===-1||index<current.arrayLength!))current=current.arrayChildren??undefined;
      else current=undefined;
    }
    if(!current)throw new Error('selector-native parameter path exceeds ABI');return current;
  }
  for(const parameter of parameters){const type=typeAt(parameter.path);
    if(['amountIn','minimumOut'].includes(parameter.role)&&!/^u?int[0-9]+$/.test(type.type)||
      ['tokenInId','tokenOutId'].includes(parameter.role)&&!/^uint[0-9]+$/.test(type.type)||
      parameter.role==='poolId'&&!/^(?:u?int[0-9]+|bytes(?:[0-9]+)?|address|string)$/.test(type.type)||
      ['recipient','executor','tokenIn','tokenOut'].includes(parameter.role)&&type.type!=='address')throw new Error('selector-native parameter role differs from ABI type');
  }
  if(program.execution)return;
  if(!parameters.some(p=>p.role==='amountIn'))throw new Error('selector-native simple call requires an amountIn parameter');
  function covered(type:ParamType,path:readonly number[]):boolean {
    if(paths.some(p=>prefix(p,path)))return true;
    if(type.baseType==='tuple')return type.components!.every((child,index)=>covered(child,[...path,index]));
    if(type.baseType==='array'&&type.arrayLength!==-1&&type.arrayLength!<=256)return Array.from({length:type.arrayLength!},(_,index)=>covered(type.arrayChildren!,[...path,index])).every(Boolean);
    return false;
  }
  if(!fn.inputs.every((type,index)=>covered(type,[index])))throw new Error('selector-native simple call must declare every ABI parameter as mutable or bound');
}
const deepFrozenNative = new WeakSet<object>();
export function freezeSelectorNative<T>(value: T): T {
  if (value && typeof value === "object") {
    if (deepFrozenNative.has(value)) return value;
    Object.values(value).forEach(freezeSelectorNative);
    Object.freeze(value);
    deepFrozenNative.add(value);
  }
  return value;
}
export function selectorNativeFamilyId(raw: Pick<SelectorNativeExecutionDefinition,"signature"|"selector">): FamilyId {
  return familyId(selectorFamilyIdentity(raw.signature, raw.selector).familyId);
}
const programKeyMemo = new WeakMap<object, string>();
export function selectorNativeProgramKey(program: SelectorNativeProgram): string {
  if (program && typeof program === "object") {
    const hit = programKeyMemo.get(program);
    if (hit !== undefined) return hit;
  }
  const key = `parameters:${hashCanonical(program as any)}`;
  if (program && typeof program === "object" && deepFrozenNative.has(program)) {
    programKeyMemo.set(program, key);
  }
  return key;
}
type PhysicalEvent = {readonly signature:string; readonly indexedPoolId:string};
// Activity evidence is neither part of the executable ABI nor an input to
// discovery. A custody declaration is shared by the per-recipe observation
// projection; copying it through JSON intentionally loses this optional hint.
// In that case the activity reader falls back to the full manager as before.
const physicalActivity = new WeakMap<object, readonly PhysicalEvent[]>();
export function selectorPhysicalPoolActivity(c:SelectorNativeExecutionDefinition["managerCustody"]):readonly PhysicalEvent[] {
  return c ? physicalActivity.get(c) ?? [] : [];
}
function checkedPhysicalActivity(input:unknown,def:SelectorNativeExecutionDefinition):readonly PhysicalEvent[] {
  const custody=def.managerCustody;
  if(!custody||!Array.isArray(input)||!input.length||input.length>16)throw Error("physical activity requires bounded events and verified manager custody");
  const topics=new Set([...custody.ledgerEvents,...(custody.physicalPoolEvents??[]).map(e=>e.signature)]
    .map(s=>EventFragment.from(s).topicHash.toLowerCase()));
  for(const p of def.programs){
    for(const e of p.observations?.events??[]) if(typeof e.signature==="string")topics.add(EventFragment.from(e.signature).topicHash.toLowerCase());
    for(const n of p.binding?.nomination?.poolIdLogs??[]) if(typeof n.topic==="string")topics.add(n.topic.toLowerCase());
  }
  const events=input.map(e=>{
    shape(e,["signature","indexedPoolId"],[],"physical activity event");
    if(typeof e.signature!=="string"||e.signature.length>512||typeof e.indexedPoolId!=="string"||!e.indexedPoolId)throw Error("invalid physical activity event");
    const f=EventFragment.from(e.signature),arg=f.inputs.filter(p=>p.name===e.indexedPoolId),topic=f.topicHash.toLowerCase();
    if(f.anonymous||arg.length!==1||!arg[0]!.indexed||arg[0]!.type!=="bytes32"||topics.has(topic))throw Error("invalid or conflicting physical activity ABI");
    topics.add(topic);return {signature:e.signature,indexedPoolId:e.indexedPoolId};
  });
  return freezeSelectorNative(events);
}
/** A single author syntax, with an optional one-program shorthand. Metadata is
 * validated as inert JSON, then omitted before any semantic fingerprint. */
const normalizedDefinitionMemo = new WeakMap<object, SelectorNativeExecutionDefinition>();
export function normalizeSelectorNativeExecutionDefinition(raw: unknown): SelectorNativeExecutionDefinition {
  if (raw !== null && typeof raw === "object") {
    const hit = normalizedDefinitionMemo.get(raw);
    if (hit !== undefined) return hit;
  }
  assertModuleData(raw);
  shape(raw,["selector","signature"],["format","domain","programs","activation","targetSource","managerCustody","physicalPoolActivity","unsupportedReason","meta","directionSupport","directState","oracleTouch","touchedScopes",...PROGRAM_FIELDS],"definition");
  const author=raw as Record<string,any>;
  if(Object.hasOwn(author,"directState"))validateSelectorDirectState(author.directState);
  if(Object.hasOwn(author,"oracleTouch")&&author.oracleTouch!==undefined)validateSelectorOracleTouch(author.oracleTouch);
  if(Object.hasOwn(author,"touchedScopes")&&author.touchedScopes!==undefined)validateSelectorTouchedScopes(author.touchedScopes);
  if(author.format!==undefined&&author.format!=="selector-family/v2")throw new Error("selector-family requires v2; legacy execution formats are not supported");
  const inline=PROGRAM_FIELDS.filter(field=>Object.hasOwn(author,field));
  if(Object.hasOwn(author,'programs')&&inline.length)throw new Error('selector-family cannot mix top-level execution fields with programs');
  const programs=Object.hasOwn(author,'programs')?author.programs:inline.length?[Object.fromEntries(inline.map(field=>[field,author[field]]))]:[];
  if(!Array.isArray(programs))throw new Error('selector-family programs must be an array');
  const value={format:'selector-family/v2',selector:author.selector,signature:author.signature,domain:author.domain===undefined?'swap':author.domain,
    ...(author.activation===undefined?{}:{activation:author.activation}),
    ...(author.targetSource===undefined?{}:{targetSource:normalizeClaimTargetSource(author.targetSource)}),
    ...(author.unsupportedReason===undefined?{}:{unsupportedReason:author.unsupportedReason}),
    ...(author.managerCustody===undefined?{}:{managerCustody:author.managerCustody}),
    ...(author.directionSupport===undefined?{}:{directionSupport:author.directionSupport}),
    ...(author.directState===undefined?{}:{directState:author.directState}),
    ...(author.oracleTouch===undefined?{}:{oracleTouch:author.oracleTouch}),
    ...(author.touchedScopes===undefined?{}:{touchedScopes:author.touchedScopes}),
    programs:programs.map((program:unknown)=>{
      shape(program,[],[...PROGRAM_FIELDS,'meta'],'program');
      const {meta:_meta,...semantic}=program as Record<string,any>;
      if(semantic.binding!==undefined){shape(semantic.binding,[],['nomination','candidate','subject','flow','facts','descriptor','descriptorReads','match','stateBinding'],'binding');
        semantic.binding={facts:{},descriptor:{},...semantic.binding};}
      if(semantic.projection!==undefined){shape(semantic.projection,['descriptor'],['facts','stateBinding'],'projection');
        semantic.projection={facts:{},...semantic.projection};}
      if(semantic.routes!==undefined){shape(semantic.routes,[],['target','directions','venue','resource','resources','checks','assertions','allowedDirections'],'routes');
        semantic.routes={target:'$descriptor.target',...semantic.routes};}
      return semantic;
    })} as SelectorNativeExecutionDefinition;
  if(!["swap","protocol","claim"].includes(value.domain)) throw new Error("selector-family execution domain");
  const isClaim = value.domain === "claim";
  if(isClaim){
    if(value.targetSource===undefined) throw new Error("selector-family Claim requires targetSource");
    assertNoClaimAmountInReference(value);
  }else if(value.targetSource!==undefined){
    throw new Error("targetSource is only valid for domain='claim'");
  }
  if(value.managerCustody!==undefined){
    const c=value.managerCustody;
    shape(c,["manager","erc20Transfers","ledgerEvents"],["physicalPoolEvents","additionalManagers"],"manager custody");
    if(getAddress(c.manager)===ZeroAddress||c.erc20Transfers!=="settlement-only"||!Array.isArray(c.ledgerEvents)||
      !c.ledgerEvents.length||c.ledgerEvents.length>16||c.ledgerEvents.some(s=>typeof s!=="string"||s.length>512||EventFragment.from(s).anonymous))
      throw new Error("selector-native manager custody declaration");
    if(c.additionalManagers!==undefined){
      if(!Array.isArray(c.additionalManagers)||!c.additionalManagers.length||c.additionalManagers.length>16)
        throw new Error("selector-native additionalManagers declaration");
      const seenManagers=new Set([getAddress(c.manager).toLowerCase()]);
      for(const m of c.additionalManagers){
        if(typeof m!=="string")throw new Error("selector-native additionalManagers entry");
        const norm=getAddress(m).toLowerCase();
        if(norm===ZeroAddress||seenManagers.has(norm))throw new Error("invalid or duplicate additionalManagers entry");
        seenManagers.add(norm);
      }
    }
    if(new Set(c.ledgerEvents.map(s=>EventFragment.from(s).topicHash)).size!==c.ledgerEvents.length)
      throw new Error("duplicate manager custody event");
    if(c.physicalPoolEvents!==undefined){
      if(!Array.isArray(c.physicalPoolEvents)||!c.physicalPoolEvents.length||c.physicalPoolEvents.length>16)throw Error("invalid physical pool events");
      const topics=new Set(c.ledgerEvents.map(s=>EventFragment.from(s).topicHash));
      for(const e of c.physicalPoolEvents){
        shape(e,["signature","indexedPoolId"],[],"physical pool event");
        if(typeof e.signature!=="string"||e.signature.length>512||typeof e.indexedPoolId!=="string"||!e.indexedPoolId)throw Error("invalid physical pool declaration");
        const f=EventFragment.from(e.signature),key=f.inputs.filter(p=>p.name===e.indexedPoolId);
        if(f.anonymous||key.length!==1||!key[0]!.indexed||key[0]!.type!=="bytes32"||topics.has(f.topicHash))throw Error("invalid/conflicting physical pool ABI");
        topics.add(f.topicHash);
      }
    }
  }
  selectorFamilyIdentity(value.signature,value.selector);
  if(value.activation){shape(value.activation,["enabled","envKey"],[],"activation");
    if(typeof value.activation.enabled!=="boolean"||!/^SEARCHER_FAMILY_[A-Z0-9_]+_ENABLED$/.test(value.activation.envKey)) throw new Error("selector-native activation");}
  if(!Array.isArray(value.programs)||value.programs.length>256||(!value.programs.length)!==Boolean(value.unsupportedReason)) throw new Error("selector-native executable programs or explicit non-entry reason required");
  if(value.programs.some(p=>p.type!==undefined)&&value.programs.some(p=>p.type===undefined))
    throw Error('selector definition cannot mix role-tagged and legacy programs');
  if(value.directState||value.programs.some(p=>p.type!==undefined)){
    if(value.programs.some(p=>p.type!=='independentIdentity'&&p.type!=='execution'))
      throw Error('source selector definition programs must declare explicit identity or execution roles');
    const execCount=value.programs.filter(p=>p.type==='execution').length;
    if(execCount<1||execCount>16)
      throw Error('selector source definition requires 1..16 execution programs');
  }
  if(Boolean(value.directState?.on.includes("oracle"))!==(value.oracleTouch!==undefined))
    throw Error("selector directState 'oracle' method must pair with touched.json probes");
  if(value.directState){
    const state=value.directState;
    const executable=selectorExecutionPrograms(value);
    if(executable.length<1||executable.length>16||executable.some(p=>!p.execution||p.routes?.resources||
      p.runtimeEvidence||p.dependencies||p.state||selectorProgramProjection(p)?.descriptorReads||
      (selectorProgramProjection(p)?.stateBinding?.poolNamespace??undefined)!==state.poolNamespace))
      throw Error("selector direct execution state requires standalone programs and declared physical pool scope");
    if(state.poolId&&(!value.managerCustody?.physicalPoolEvents?.length))
      throw Error("logical source state requires declared physical pool events");
  }
  if(value.unsupportedReason!==undefined && (typeof value.unsupportedReason!=="string"||!value.unsupportedReason.trim())) throw new Error("selector-native non-entry reason");
  const keys=new Set<string>();
  for(const p of value.programs){
    shape(p,[],PROGRAM_FIELDS,"program");
    if(p.type!==undefined&&!['independentIdentity','execution'].includes(p.type))throw Error('invalid selector program role');
    if(p.type==='independentIdentity'){
      const allowed=new Set(['type','values','resourceValues','binding','context','checks']);
      if(Object.keys(p).some(k=>!allowed.has(k))||!p.binding?.flow)throw Error('identity program must contain only an independent read binding');
      shape(p.binding,['flow','facts','descriptor'],['candidate'],'independent identity binding');
    }else if(p.type==='execution'){
      if(!p.execution||!p.projection||p.binding)throw Error('execution program requires pure projection, not identity binding');
    }else if(p.projection)throw Error('source projection requires explicit execution role');
    if(p.sourceRefreshPolicy!==undefined&&(!value.directState||!['on-touch','each-block'].includes(p.sourceRefreshPolicy)))throw Error('source refresh policy needs declared source state');
    if(p.type!=='independentIdentity'&&!p.execution&&!p.parameters?.length)throw new Error("selector-native parameters or execution required");
    if(p.values)shape(p.values,[],["abi","constants","expressions","programs","inputs"],"values");
    if(p.resourceValues)shape(p.resourceValues,[],["abi","constants","expressions","programs","inputs"],"resource values");
    if(p.payment){shape(p.payment,["kind"],["address"],"payment");if(!['none','approval','pretransfer'].includes(p.payment.kind)||p.payment.kind==='none'&&p.payment.address!==undefined)throw new Error('selector-native payment');}
    if(p.receiptChecks){shape(p.receiptChecks,["observe","checks"],["tokenBalances","totalSupplies"],"receipt checks");if(!Array.isArray(p.receiptChecks.checks)||!Array.isArray(p.receiptChecks.observe)||p.receiptChecks.observe.some((effect:string)=>!['return-data','revert-data','token-delta','native-delta','logs','total-supply-delta'].includes(effect)))throw new Error('selector-native receipt observations');}
    if(p.binding){shape(p.binding,["facts","descriptor"],["nomination","candidate","subject","flow","descriptorReads","match","stateBinding"],"binding");
      if(p.binding.flow){shape(p.binding.flow,["version","steps","result"],[],"binding flow");if(p.binding.flow.version!==1||!Array.isArray(p.binding.flow.steps)||!p.binding.flow.steps.length||p.binding.flow.steps.length>128)throw new Error('selector-native binding flow bounds');}}
    const projection=selectorProgramProjection(p);
    if(projection?.stateBinding){
      const declared=projection.stateBinding;
      shape(declared,[],["poolNamespace","candidate","authority","poolIdTuple"],"state binding");
      if(p.projection&&declared.authority!==undefined)throw Error('source projection cannot contain identity authority');
      if(declared.poolIdTuple){
        const t=declared.poolIdTuple;
        shape(t,["signature","path","fields"],[],"pool id tuple");
        const fn=FunctionFragment.from(t.signature);
        let part:ParamType|undefined;
        if(!Array.isArray(t.path)||!t.path.length||t.path.some((n:number)=>!Number.isSafeInteger(n)||n<0))throw Error("invalid pool tuple path");
        for(const [i,n] of t.path.entries()){
          part=i===0?fn.inputs[n]:part?.baseType==='tuple'?part.components?.[n]:undefined;
          if(!part)throw Error('pool tuple path exceeds ABI');
        }
        if(!declared.poolNamespace||part?.baseType!=="tuple"||!Array.isArray(t.fields)||t.fields.length!==part.components!.length||
          new Set(t.fields).size!==t.fields.length||t.fields.some((k:string)=>!/^[_a-zA-Z][_a-zA-Z0-9]*(\.[_a-zA-Z][_a-zA-Z0-9]*)*$/.test(k)||k.split('.').some((v:string)=>['__proto__','constructor','prototype'].includes(v))))
          throw Error("invalid physical pool tuple declaration");
      }
      if(declared.poolNamespace!==undefined&&(typeof declared.poolNamespace!=="string"||!/^[a-z0-9][a-z0-9:._-]{0,127}$/.test(declared.poolNamespace)))
        throw new Error("selector-native state binding pool namespace");
      const directions=p.routes?.directions;
      const derivesDirections=directions?.op==="map"||directions?.op==="flatMap";
      if(derivesDirections)validateDeclarativeValue(directions,"state binding directions");
      if((!value.directState&&!projection.flow)||!p.execution||p.parameters?.length||p.runtimeEvidence||
         !(Array.isArray(directions)&&directions.length||derivesDirections)||(!value.directState&&!p.routes?.checks?.length))
        throw new Error("selector-native state binding needs independent reads, explicit execution, and checked directions");
      if(declared.authority!==undefined){
        shape(declared.authority,["version","steps","result"],[],"state binding authority");
        if(declared.authority.version!==1||!Array.isArray(declared.authority.steps)||
           !declared.authority.steps.length||declared.authority.steps.length>128)
          throw new Error("selector-native state binding authority flow bounds");
      }
    }
    if(p.routes){shape(p.routes,["target"],["directions","venue","resource","resources","checks","assertions","allowedDirections"],"routes");
      if(p.routes.resources!==undefined&&(!Array.isArray(p.routes.resources)||!p.routes.resources.length||p.routes.resources.length>256))throw new Error('selector-native physical resources must be a nonempty bounded list');}
    if(p.refreshPolicy!==undefined&&!['on-touch','each-block'].includes(p.refreshPolicy))throw new Error("selector-native refresh policy");
    if(p.ethCall){shape(p.ethCall,["signature","arguments","outputWord"],[],"eth-call");
      const fn=FunctionFragment.from(p.ethCall.signature);if(!Array.isArray(p.ethCall.arguments)||fn.inputs.length!==p.ethCall.arguments.length||!Number.isSafeInteger(p.ethCall.outputWord)||p.ethCall.outputWord<0)throw new Error("selector-native eth-call ABI");}
    if(p.parameters){if(!Array.isArray(p.parameters)||p.parameters.length>256)throw new Error("selector-native parameters");
      for(const parameter of p.parameters){shape(parameter,["path","role"],[],"parameter");if(!Array.isArray(parameter.path)||!parameter.path.length||parameter.path.some((n:number)=>!Number.isSafeInteger(n)||n<0)||!['amountIn','minimumOut','recipient','executor','tokenIn','tokenOut','poolId','tokenInId','tokenOutId','bound'].includes(parameter.role))throw new Error("selector-native parameter role/path");
        if(isClaim&&!ALLOWED_CLAIM_PARAMETER_ROLES.has(parameter.role))throw new Error(`selector-family Claim forbids parameter role ${parameter.role}`);}}
    if(p.surplusFlow!==undefined){
      if(!isClaim||p.type==="independentIdentity")throw new Error("surplusFlow is only valid on domain='claim' execution programs");
      shape(p.surplusFlow,["version","steps","result"],[],"claim surplus flow");
      if(p.surplusFlow.version!==1||!Array.isArray(p.surplusFlow.steps)||!p.surplusFlow.steps.length||p.surplusFlow.steps.length>128)
        throw new Error("selector-native claim surplus flow bounds");
      validateDeclarativeValue(p.surplusFlow);
    }
    if(isClaim){
      if(p.type==="independentIdentity"){
        if(!p.binding?.flow)throw new Error("selector-family Claim identity program requires binding.flow");
        validateDeclarativeValue(p.binding.flow);
      }else{
        if(!p.surplusFlow)throw new Error("selector-family Claim execution program requires surplusFlow");
        if(!p.execution||!Array.isArray(p.execution.steps)||p.execution.steps.length===0)throw new Error("selector-family Claim execution program requires execution.steps");
        const effects=Array.isArray(p.execution.effects)?p.execution.effects:[];
        const debit=effects.find((e:any)=>e&&e.kind==="debit");
        if(!debit||String(debit.maximum)!=="0"||debit.equals!==undefined)throw new Error("selector-family Claim execution must enforce debitMaximum='0'");
        const mainCall=p.execution.steps.find((s:any)=>s&&s.call)?.call;
        if(!mainCall||typeof mainCall.signature!=="string"||!Array.isArray(mainCall.args))throw new Error("selector-family Claim execution step requires call");
        const callFn=FunctionFragment.from(mainCall.signature);
        if(callFn.selector.toLowerCase()!==value.selector.toLowerCase())throw new Error("selector-family Claim execution call selector differs from family selector");
        if(callFn.inputs.length!==mainCall.args.length)throw new Error("selector-family Claim execution call args length differs from ABI");
        validateDeclarativeValue(mainCall);
      }
    }
    if(p.type!=='independentIdentity')validateParameters(value.signature,p);
    const key=selectorNativeProgramKey(p);if(keys.has(key))throw new Error("duplicate selector-native parameter program");keys.add(key);
  }
  const normalized:SelectorNativeExecutionDefinition=freezeSelectorNative(JSON.parse(JSON.stringify({...value,selector:value.selector.toLowerCase(),signature:FunctionFragment.from(value.signature).format('full')})));
  const activity=author.physicalPoolActivity ?? (value.managerCustody && physicalActivity.get(value.managerCustody));
  if(Object.hasOwn(author,"physicalPoolActivity")||activity!==undefined){
    // Null, ambiguity or attempted reclassification of a pre-existing
    // observation is invalid, not an unstated licence to suppress refresh.
    const events=checkedPhysicalActivity(Object.hasOwn(author,"physicalPoolActivity")?author.physicalPoolActivity:activity,normalized);
    physicalActivity.set(normalized.managerCustody!,events);
  }
  normalizedDefinitionMemo.set(normalized, normalized);
  if (raw !== null && typeof raw === "object" && deepFrozenNative.has(raw)) {
    normalizedDefinitionMemo.set(raw, normalized);
  }
  return normalized;
}
export const validateSelectorNativeExecutionDefinition=(raw:unknown):void=>{normalizeSelectorNativeExecutionDefinition(raw);};
