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
      readonly delegateSelectors?: readonly string[];
      readonly uniV3ExactInputSelectors?: readonly string[];
      readonly curveRouteSelectors?: readonly string[];
      readonly balancerVaultSwapSelectors?: readonly string[];
      readonly pendleSwapSelectors?: readonly string[];
      readonly uniV2PathSelectors?: readonly string[];
      readonly firstWordPoolSelectors?: readonly string[];
      readonly factoryCall?: string;
      readonly v3GetPoolCall?: string;
      readonly v2GetPairCall?: string;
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
    };

export interface DeclarativeLogScopeContract {
  readonly address: string;
  readonly scopeKind: DeclarativeLogScopeKind;
  readonly idFormat?: "keccak-bytes32" | "address-word" | "any-bytes32";
  readonly settlementBalanceOnly?: boolean;
  readonly unknownTopicBehavior?: "fail-closed" | "ignore";
  readonly rules?: readonly DeclarativeLogScopeRule[];
}

export interface SelectorTouchedScopesDeclaration {
  readonly format: "selector-touched/v1";
  readonly statelessRouters?: readonly string[];
  readonly logScopes?: readonly DeclarativeLogScopeContract[];
}

export interface SharedTouchedDocument {
  readonly format: "shared-touched/v1";
  readonly logScopes: readonly DeclarativeLogScopeContract[];
  readonly assetEventRules: readonly DeclarativeLogScopeRule[];
  readonly p2pShareTransferEvents?: readonly {
    readonly events?: readonly string[];
    readonly topics?: readonly string[];
  }[];
  readonly rateConservingVaultEvents: readonly {
    readonly events?: readonly string[];
    readonly topics?: readonly string[];
  }[];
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
    ["idFormat", "settlementBalanceOnly", "unknownTopicBehavior", "rules"],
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
  if (c.rules !== undefined) {
    if (!Array.isArray(c.rules) || c.rules.length > 64) {
      throw new Error("invalid declarative log scope rules");
    }
    for (const rule of c.rules) validateDeclarativeLogScopeRule(rule);
  }
}

export function validateSelectorTouchedScopes(value: unknown): asserts value is SelectorTouchedScopesDeclaration {
  shape(value, ["format"], ["statelessRouters", "logScopes"], "selector touched scopes declaration");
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
  if ((d.logScopes?.length ?? 0) === 0 && (d.statelessRouters?.length ?? 0) === 0) {
    throw new Error("selector touchedScopes must declare at least one logScope or statelessRouter");
  }
}

export function validateSharedTouchedDocument(value: unknown): asserts value is SharedTouchedDocument {
  shape(
    value,
    ["format", "logScopes", "assetEventRules", "rateConservingVaultEvents"],
    ["p2pShareTransferEvents"],
    "shared touched document",
  );
  const d = value as Record<string, any>;
  if (d.format !== "shared-touched/v1") throw new Error("invalid shared-touched.json format");
  if (!Array.isArray(d.logScopes) || d.logScopes.length > 256) {
    throw new Error("invalid shared-touched.json logScopes");
  }
  const seen = new Set<string>();
  for (const c of d.logScopes) {
    validateDeclarativeLogScopeContract(c);
    const low = c.address.toLowerCase();
    if (seen.has(low)) throw new Error(`duplicate address in shared-touched.json: ${low}`);
    seen.add(low);
  }
  if (!Array.isArray(d.assetEventRules) || d.assetEventRules.length > 64) {
    throw new Error("invalid shared-touched.json assetEventRules");
  }
  for (const rule of d.assetEventRules) validateDeclarativeLogScopeRule(rule);
  if (d.p2pShareTransferEvents !== undefined) {
    if (!Array.isArray(d.p2pShareTransferEvents) || d.p2pShareTransferEvents.length > 16) {
      throw new Error("invalid shared-touched.json p2pShareTransferEvents");
    }
    for (const entry of d.p2pShareTransferEvents) {
      shape(entry, [], ["events", "topics"], "p2pShareTransferEvents entry");
      validateEventAndTopicRefs(entry as Record<string, any>, "p2pShareTransferEvents entry");
    }
  }
  if (!Array.isArray(d.rateConservingVaultEvents) || d.rateConservingVaultEvents.length > 64) {
    throw new Error("invalid shared-touched.json rateConservingVaultEvents");
  }
  for (const entry of d.rateConservingVaultEvents) {
    shape(entry, [], ["events", "topics"], "rateConservingVaultEvents entry");
    validateEventAndTopicRefs(entry as Record<string, any>, "rateConservingVaultEvents entry");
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
      shape(p, ["id", "kind", "call", "args"], [
        "delegateSelectors", "uniV3ExactInputSelectors", "curveRouteSelectors",
        "balancerVaultSwapSelectors", "pendleSwapSelectors", "uniV2PathSelectors",
        "firstWordPoolSelectors", "factoryCall", "v3GetPoolCall", "v2GetPairCall",
      ], "swap-route-info probe");
      FunctionFragment.from(String(p.call));
      if (!Array.isArray(p.args) || p.args.some((a: unknown) => typeof a !== "string")) {
        throw new Error("invalid swap-route-info args");
      }
      checkSelList(p.delegateSelectors, "delegateSelectors");
      checkSelList(p.uniV3ExactInputSelectors, "uniV3ExactInputSelectors");
      checkSelList(p.curveRouteSelectors, "curveRouteSelectors");
      checkSelList(p.balancerVaultSwapSelectors, "balancerVaultSwapSelectors");
      checkSelList(p.pendleSwapSelectors, "pendleSwapSelectors");
      checkSelList(p.uniV2PathSelectors, "uniV2PathSelectors");
      checkSelList(p.firstWordPoolSelectors, "firstWordPoolSelectors");
      if (p.factoryCall !== undefined) FunctionFragment.from(String(p.factoryCall));
      if (p.v3GetPoolCall !== undefined) FunctionFragment.from(String(p.v3GetPoolCall));
      if (p.v2GetPairCall !== undefined) FunctionFragment.from(String(p.v2GetPairCall));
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
