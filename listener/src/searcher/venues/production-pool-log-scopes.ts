import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { EventFragment, getAddress } from "ethers";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import {
  POOL_LOG_SCOPE_INVALIDATE_BINDINGS,
  type PoolLogScopes,
} from "../pool-leg-refresh.js";
export { POOL_LOG_SCOPE_INVALIDATE_BINDINGS };
import { hashCanonical } from "./canonical-value.js";
import { createSqlEdgePriceLogScopes } from "./sql-edge-price-log-scopes.js";
import {
  validateDeclarativeLogScopeContract,
  validateDeclarativeLogScopeRule,
  type DeclarativeClaimPrecursorFixture,
  type DeclarativeEventTopicRef,
  type DeclarativeLogScopeContract,
  type DeclarativeLogScopeKind,
  type DeclarativeLogScopeRule,
  type SelectorNativeExecutionDefinition,
  type SelectorTouchedDirectActivity,
  type SelectorTouchedInnerSubtreeMatch,
  type SelectorTraceTouchProbe,
} from "./selector-native-definition.js";
import type { SelectorNativeCreditDefinition } from "./selector-native-credit-definition.js";

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const HEX_BYTES32_RE = /^0x[0-9a-f]{64}$/i;
const PADDED_ADDR_WORD_RE = /^0x0{24}[0-9a-f]{40}$/i;
const ZERO_ADDR_RE = /^0x0{40}$/;
const ZERO_WORD_RE = /^0x0{64}$/i;

type CompiledTopicAction =
  | { readonly kind: "ignore" }
  | { readonly kind: "invalidate-bindings" }
  | { readonly kind: "topic-bytes32"; readonly topicIndex: number }
  | { readonly kind: "topic-bytes32-pair"; readonly topicIndices: readonly [number, number] }
  | { readonly kind: "topic-address-word"; readonly topicIndex: number }
  | { readonly kind: "topic-address"; readonly topicIndex: number }
  | { readonly kind: "topic-addresses"; readonly topicIndices: readonly number[]; readonly allowPartial: boolean }
  | { readonly kind: "data-word-bytes32"; readonly wordIndex: number }
  | { readonly kind: "all-assets" }
  | { readonly kind: "erc20-mint-burn-all-assets" };

interface CompiledAnonymousSlice {
  readonly dataHexLength: number;
  readonly startHex: number;
  readonly endHex: number;
}

interface CompiledContractScope {
  readonly address: string;
  readonly source: string;
  readonly scopeKind: DeclarativeLogScopeKind;
  readonly idFormat: "keccak-bytes32" | "address-word" | "any-bytes32" | undefined;
  readonly settlementBalanceOnly: boolean;
  readonly unknownTopicBehavior: "fail-closed" | "ignore";
  readonly ignorePoolIdCalldataSelectors: ReadonlySet<string>;
  readonly bindingCheckLookupSelector: string | undefined;
  readonly topicRules: ReadonlyMap<string, CompiledTopicAction>;
  readonly anonymousRules: readonly CompiledAnonymousSlice[];
}

export interface CompiledTouchedScopeRegistry {
  readonly knownScopedSingletons: ReadonlySet<string>;
  readonly knownAssetScopedPools: ReadonlySet<string>;
  readonly keccakIdSingletons: ReadonlySet<string>;
  readonly addressWordSingletons: ReadonlySet<string>;
  readonly pairScopedSingletons: ReadonlySet<string>;
  readonly constantRateRails: ReadonlySet<string>;
  readonly nonPriceExternals: ReadonlySet<string>;
  readonly auditedZeroLogAdapters: ReadonlySet<string>;
  readonly statelessRouters: ReadonlySet<string>;
  readonly rateConservingVaultTopics: ReadonlySet<string>;
  readonly p2pShareTransferTopics: ReadonlySet<string>;
  readonly ignorePoolIdCalldataSelectorsByAddr: ReadonlyMap<string, ReadonlySet<string>>;
  readonly bindingCheckLookupSelectorByAddr: ReadonlyMap<string, string>;
  readonly contractsByAddr: ReadonlyMap<string, CompiledContractScope>;
  readonly assetEventRulesByTopic: ReadonlyMap<string, CompiledTopicAction>;
  readonly supportsContract: (addr: string, poolLogScopes: PoolLogScopes) => boolean;
  readonly syntheticAssetWitnessLog: (
    addr: string,
    asset: string,
  ) => { readonly address: string; readonly topics: readonly string[]; readonly data: string } | null;
  readonly buildPoolLogScopes: (base: PoolLogScopes) => PoolLogScopes;
}

export interface CompiledFamilyTouchedScope extends CompiledTouchedScopeRegistry {
  readonly selector: string;
  readonly touchedDigest: string;
  readonly sameBlockInvariantReadSelectors: ReadonlySet<string>;
  readonly anchoredInvariantReadBundles: readonly {
    readonly anchorSelector: string;
    readonly allowedSelectors: ReadonlySet<string>;
  }[];
  readonly ignoreTransitiveStaticCallsFromSelectors: ReadonlySet<string>;
  readonly rateConservingVaultSelectors: ReadonlySet<string>;
  readonly witnessGatedRateConservingSelectors: ReadonlySet<string>;
  readonly directActivity: SelectorTouchedDirectActivity | undefined;
  readonly innerSubtreeMatch: SelectorTouchedInnerSubtreeMatch | undefined;
  readonly precursorFixtures: readonly DeclarativeClaimPrecursorFixture[];
  readonly traceProbes: readonly SelectorTraceTouchProbe[];
  readonly poolLogScopes: PoolLogScopes;
}

export type TouchedAwareFamilyDefinition =
  | SelectorNativeExecutionDefinition
  | SelectorNativeCreditDefinition;

const topicOf = (sig: string): string => EventFragment.from(sig).topicHash.toLowerCase();

function expandRuleTopics(rule: { readonly events?: readonly string[]; readonly topics?: readonly string[] }): string[] {
  const out = new Set<string>();
  for (const sig of rule.events ?? []) out.add(topicOf(sig));
  for (const t of rule.topics ?? []) out.add(t.toLowerCase());
  return [...out];
}

function topicAddress(word: string | undefined): string | null {
  if (typeof word !== "string" || !PADDED_ADDR_WORD_RE.test(word)) return null;
  const raw = "0x" + word.slice(26).toLowerCase();
  return ZERO_ADDR_RE.test(raw) ? null : getAddress(raw).toLowerCase();
}

function compileRuleAction(rule: DeclarativeLogScopeRule): CompiledTopicAction | null {
  switch (rule.kind) {
    case "ignore":
      return { kind: "ignore" };
    case "invalidate-bindings":
      return { kind: "invalidate-bindings" };
    case "topic-bytes32":
      return { kind: "topic-bytes32", topicIndex: rule.topicIndex };
    case "topic-bytes32-pair":
      return { kind: "topic-bytes32-pair", topicIndices: rule.topicIndices };
    case "topic-address-word":
      return { kind: "topic-address-word", topicIndex: rule.topicIndex };
    case "topic-address":
      return { kind: "topic-address", topicIndex: rule.topicIndex };
    case "topic-addresses":
      return { kind: "topic-addresses", topicIndices: rule.topicIndices, allowPartial: rule.allowPartial === true };
    case "data-word-bytes32":
      return { kind: "data-word-bytes32", wordIndex: rule.wordIndex };
    case "all-assets":
      return { kind: "all-assets" };
    case "erc20-mint-burn-all-assets":
      return { kind: "erc20-mint-burn-all-assets" };
    case "anonymous-hex-slice":
      return null;
  }
}

function addTopicAction(
  sink: Map<string, CompiledTopicAction>,
  topic: string,
  action: CompiledTopicAction,
  context: string,
  allowOverride = false,
): void {
  const prior = sink.get(topic);
  if (prior !== undefined && !isDeepStrictEqual(prior, action)) {
    if (allowOverride) return;
    throw new Error(`conflicting declarative log-scope rule for ${context} topic ${topic}`);
  }
  sink.set(topic, action);
}

function evalPoolIdAction(
  action: CompiledTopicAction,
  log: { readonly topics: readonly string[]; readonly data: string },
): readonly string[] | null {
  switch (action.kind) {
    case "ignore":
      return [];
    case "invalidate-bindings":
      return [POOL_LOG_SCOPE_INVALIDATE_BINDINGS];
    case "topic-bytes32": {
      const id = log.topics[action.topicIndex];
      return typeof id === "string" && HEX_BYTES32_RE.test(id) ? [id.toLowerCase()] : null;
    }
    case "topic-bytes32-pair": {
      const [i1, i2] = action.topicIndices;
      const w1 = log.topics[i1]?.toLowerCase();
      const w2 = log.topics[i2]?.toLowerCase();
      if (w1 && w2 && HEX_BYTES32_RE.test(w1) && HEX_BYTES32_RE.test(w2)) {
        return w1 === w2 ? [w1] : [w1, w2];
      }
      return null;
    }
    case "topic-address-word": {
      const p = log.topics[action.topicIndex];
      return typeof p === "string" && PADDED_ADDR_WORD_RE.test(p) ? [p.toLowerCase()] : null;
    }
    case "data-word-bytes32": {
      const start = 2 + action.wordIndex * 64;
      const end = start + 64;
      if (typeof log.data === "string" && log.data.startsWith("0x") && log.data.length >= end) {
        const w = log.data.slice(start, end);
        if (HEX_64_RE.test(w)) return [`0x${w.toLowerCase()}`];
      }
      return null;
    }
    default:
      return null;
  }
}

function evalAssetAction(
  action: CompiledTopicAction,
  log: { readonly topics: readonly string[]; readonly data: string },
): readonly string[] | null {
  switch (action.kind) {
    case "ignore":
      return [];
    case "invalidate-bindings":
      return [POOL_LOG_SCOPE_INVALIDATE_BINDINGS];
    case "topic-address": {
      const a = topicAddress(log.topics[action.topicIndex]);
      return a ? [a] : null;
    }
    case "topic-addresses": {
      const out: string[] = [];
      for (const idx of action.topicIndices) {
        const a = topicAddress(log.topics[idx]);
        if (!a) {
          if (!action.allowPartial) return null;
          continue;
        }
        if (!out.includes(a)) out.push(a);
      }
      return out.length > 0 ? out : null;
    }
    case "all-assets":
      return ["*all*"];
    case "erc20-mint-burn-all-assets": {
      if (log.topics.length !== 3) return null;
      const fromZero = ZERO_WORD_RE.test(log.topics[1] ?? "");
      const toZero = ZERO_WORD_RE.test(log.topics[2] ?? "");
      return fromZero || toZero ? ["*all*"] : [];
    }
    default:
      return null;
  }
}

function compileSingleContract(source: string, raw: DeclarativeLogScopeContract): CompiledContractScope {
  validateDeclarativeLogScopeContract(raw);
  const address = getAddress(raw.address).toLowerCase();
  const topicRules = new Map<string, CompiledTopicAction>();
  const anonymousRules: CompiledAnonymousSlice[] = [];
  for (const rule of raw.rules ?? []) {
    if (rule.kind === "anonymous-hex-slice") {
      anonymousRules.push({
        dataHexLength: rule.dataHexLength,
        startHex: rule.startHex,
        endHex: rule.endHex,
      });
      continue;
    }
    const action = compileRuleAction(rule);
    if (!action) continue;
    for (const topic of expandRuleTopics(rule)) {
      addTopicAction(topicRules, topic, action, `${source}:${address}`);
    }
  }
  const ignorePoolIdCalldataSelectors = new Set<string>(
    (raw.ignorePoolIdCalldataSelectors ?? []).map((s) => s.toLowerCase()),
  );
  return {
    address,
    source,
    scopeKind: raw.scopeKind,
    idFormat: raw.idFormat,
    settlementBalanceOnly: raw.settlementBalanceOnly === true,
    unknownTopicBehavior: raw.unknownTopicBehavior ?? (raw.scopeKind === "stateless-router" ? "ignore" : "fail-closed"),
    ignorePoolIdCalldataSelectors,
    bindingCheckLookupSelector: raw.bindingCheck?.lookupSelector.toLowerCase(),
    topicRules,
    anonymousRules,
  };
}

function mergeCompiledContractForAggregate(
  existing: CompiledContractScope,
  incoming: CompiledContractScope,
): CompiledContractScope {
  const topicRules = new Map<string, CompiledTopicAction>(existing.topicRules);
  for (const [t, act] of incoming.topicRules) {
    if (!topicRules.has(t)) topicRules.set(t, act);
  }
  const anonymousRules = [...existing.anonymousRules];
  for (const a of incoming.anonymousRules) {
    if (!anonymousRules.some((x) => isDeepStrictEqual(x, a))) anonymousRules.push(a);
  }
  const ignorePoolIdCalldataSelectors = new Set<string>([
    ...existing.ignorePoolIdCalldataSelectors,
    ...incoming.ignorePoolIdCalldataSelectors,
  ]);
  return {
    address: existing.address,
    source: `${existing.source}+${incoming.source}`,
    scopeKind: existing.scopeKind,
    idFormat: existing.idFormat ?? incoming.idFormat,
    settlementBalanceOnly: existing.settlementBalanceOnly || incoming.settlementBalanceOnly,
    unknownTopicBehavior:
      existing.unknownTopicBehavior === "fail-closed" || incoming.unknownTopicBehavior === "fail-closed"
        ? "fail-closed"
        : "ignore",
    ignorePoolIdCalldataSelectors,
    bindingCheckLookupSelector: existing.bindingCheckLookupSelector ?? incoming.bindingCheckLookupSelector,
    topicRules,
    anonymousRules,
  };
}

export interface DeclarativeLogScopeFamilySource {
  readonly source: string;
  readonly logScopes?: readonly DeclarativeLogScopeContract[];
  readonly assetEventRules?: readonly DeclarativeLogScopeRule[];
  readonly statelessRouters?: readonly string[];
  readonly rateConservingVaultEvents?: readonly DeclarativeEventTopicRef[];
  readonly p2pShareTransferEvents?: readonly DeclarativeEventTopicRef[];
}

export function compileDeclarativeLogScopeRegistry(
  familySources: readonly DeclarativeLogScopeFamilySource[],
  options?: { readonly strictUniqueAddresses?: boolean },
): CompiledTouchedScopeRegistry {
  const strictUnique = options?.strictUniqueAddresses === true;
  const contractsByAddr = new Map<string, CompiledContractScope>();
  const assetEventRulesByTopic = new Map<string, CompiledTopicAction>();
  const rateConservingVaultTopics = new Set<string>();
  const p2pShareTransferTopics = new Set<string>();
  const extraStatelessRouters = new Set<string>();

  for (const fs of familySources) {
    const seenInSource = new Set<string>();
    for (const raw of fs.logScopes ?? []) {
      const compiled = compileSingleContract(fs.source, raw);
      if (seenInSource.has(compiled.address)) {
        throw new Error(`duplicate declarative log-scope contract ${compiled.address} inside ${fs.source}`);
      }
      seenInSource.add(compiled.address);
      const prior = contractsByAddr.get(compiled.address);
      if (prior) {
        if (strictUnique) {
          throw new Error(
            `duplicate declarative log-scope contract ${compiled.address} across ${prior.source} and ${fs.source}`,
          );
        }
        contractsByAddr.set(compiled.address, mergeCompiledContractForAggregate(prior, compiled));
      } else {
        contractsByAddr.set(compiled.address, compiled);
      }
    }
    for (const rule of fs.assetEventRules ?? []) {
      validateDeclarativeLogScopeRule(rule);
      if (rule.kind === "anonymous-hex-slice") continue;
      const action = compileRuleAction(rule);
      if (!action) continue;
      for (const topic of expandRuleTopics(rule)) {
        addTopicAction(assetEventRulesByTopic, topic, action, `${fs.source}:assetEventRules`, !strictUnique);
      }
    }
    for (const r of fs.statelessRouters ?? []) {
      extraStatelessRouters.add(getAddress(r).toLowerCase());
    }
    for (const entry of fs.rateConservingVaultEvents ?? []) {
      for (const t of expandRuleTopics(entry)) rateConservingVaultTopics.add(t);
    }
    for (const entry of fs.p2pShareTransferEvents ?? []) {
      for (const t of expandRuleTopics(entry)) p2pShareTransferTopics.add(t);
    }
  }

  const knownScopedSingletons = new Set<string>();
  const knownAssetScopedPools = new Set<string>();
  const keccakIdSingletons = new Set<string>();
  const addressWordSingletons = new Set<string>();
  const pairScopedSingletons = new Set<string>();
  const constantRateRails = new Set<string>();
  const nonPriceExternals = new Set<string>();
  const auditedZeroLogAdapters = new Set<string>();
  const statelessRouters = new Set<string>(extraStatelessRouters);
  const ignorePoolIdCalldataSelectorsByAddr = new Map<string, ReadonlySet<string>>();
  const bindingCheckLookupSelectorByAddr = new Map<string, string>();

  for (const [addr, c] of contractsByAddr) {
    if (c.scopeKind === "pool-id-bytes32" || c.scopeKind === "pool-id-address") {
      knownScopedSingletons.add(addr);
    }
    if (c.scopeKind === "asset-scoped") knownAssetScopedPools.add(addr);
    if (c.idFormat === "keccak-bytes32") keccakIdSingletons.add(addr);
    if (c.idFormat === "address-word" || c.scopeKind === "pool-id-address") {
      addressWordSingletons.add(addr);
    }
    for (const action of c.topicRules.values()) {
      if (action.kind === "topic-bytes32-pair") {
        pairScopedSingletons.add(addr);
        break;
      }
    }
    if (c.scopeKind === "constant-rate-rail") constantRateRails.add(addr);
    if (c.scopeKind === "non-price-external") nonPriceExternals.add(addr);
    if (c.scopeKind === "immutable-zero-log-adapter") auditedZeroLogAdapters.add(addr);
    if (c.scopeKind === "stateless-router") statelessRouters.add(addr);
    if (c.ignorePoolIdCalldataSelectors.size > 0) {
      ignorePoolIdCalldataSelectorsByAddr.set(addr, c.ignorePoolIdCalldataSelectors);
    }
    if (c.bindingCheckLookupSelector) {
      bindingCheckLookupSelectorByAddr.set(addr, c.bindingCheckLookupSelector);
    }
  }

  const supportsContract = (addr: string, poolLogScopes: PoolLogScopes): boolean => {
    const low = addr.toLowerCase();
    const compiled = contractsByAddr.get(low);
    if (!compiled) return false;
    const dummyWord = "0x" + "0".repeat(24) + "1".repeat(40);
    for (const [topic0, action] of compiled.topicRules) {
      if (action.kind === "ignore" || action.kind === "invalidate-bindings") continue;
      const res = poolLogScopes({
        address: low,
        topics: [topic0, dummyWord, dummyWord, dummyWord],
        data: "0x" + "0".repeat(256),
      });
      if (Array.isArray(res) && res.length > 0) return true;
      return false;
    }
    for (const anon of compiled.anonymousRules) {
      const res = poolLogScopes({
        address: low,
        topics: [],
        data: "0x" + "1".repeat(anon.dataHexLength - 2),
      });
      if (Array.isArray(res) && res.length > 0) return true;
      return false;
    }
    return true;
  };

  const syntheticAssetWitnessLog = (
    addr: string,
    asset: string,
  ): { readonly address: string; readonly topics: readonly string[]; readonly data: string } | null => {
    const low = addr.toLowerCase();
    const padded = `0x000000000000000000000000${asset.toLowerCase().slice(2)}`;
    const compiled = contractsByAddr.get(low);
    const makeFromAction = (topic0: string, action: CompiledTopicAction) => {
      if (action.kind === "topic-address") {
        const topics = [topic0];
        while (topics.length <= action.topicIndex) topics.push(padded);
        return { address: low, topics, data: "0x" + "0".repeat(320) };
      }
      if (action.kind === "topic-addresses") {
        const maxIdx = Math.max(...action.topicIndices);
        const topics = [topic0];
        while (topics.length <= maxIdx) topics.push(padded);
        return { address: low, topics, data: "0x" + "0".repeat(320) };
      }
      return null;
    };
    if (compiled && compiled.scopeKind === "asset-scoped" && compiled.topicRules.size > 0) {
      for (const [t0, action] of compiled.topicRules) {
        const log = makeFromAction(t0, action);
        if (log) return log;
      }
      return null;
    }
    for (const [t0, action] of assetEventRulesByTopic) {
      const log = makeFromAction(t0, action);
      if (log) return log;
    }
    return null;
  };

  const buildPoolLogScopes = (base: PoolLogScopes): PoolLogScopes => {
    const read = (log: { address: string; topics: readonly string[]; data: string }): readonly string[] | null => {
      const addr = typeof log?.address === "string" ? log.address.toLowerCase() : "";
      const compiled = contractsByAddr.get(addr);
      if (!compiled || compiled.scopeKind === "asset-scoped") {
        return base(log);
      }
      if (!Array.isArray(log.topics) || typeof log.data !== "string") return null;
      if (log.topics.length === 0) {
        for (const anon of compiled.anonymousRules) {
          if (log.data.length === anon.dataHexLength && log.data.startsWith("0x")) {
            const slice = log.data.slice(anon.startHex, anon.endHex);
            if (HEX_64_RE.test(slice)) return [`0x${slice.toLowerCase()}`];
          }
        }
        return base(log);
      }
      const t0 = log.topics[0]?.toLowerCase();
      if (!t0) return null;
      const action = compiled.topicRules.get(t0);
      if (action) {
        return evalPoolIdAction(action, log);
      }
      const baseRes = base(log);
      if (baseRes !== null) return baseRes;
      if (compiled.unknownTopicBehavior === "ignore") return [];
      return null;
    };

    const readAssets = (log: { address: string; topics: readonly string[]; data: string }): readonly string[] | null => {
      if (!Array.isArray(log.topics) || log.topics.length < 1 || log.topics.length > 4) return null;
      const addr = typeof log?.address === "string" ? log.address.toLowerCase() : "";
      const t0 = log.topics[0]?.toLowerCase();
      if (!t0) return null;
      const compiled = contractsByAddr.get(addr);
      if (compiled && compiled.scopeKind === "asset-scoped" && compiled.topicRules.size > 0) {
        const action = compiled.topicRules.get(t0);
        return action ? evalAssetAction(action, log) : null;
      }
      const genericAction = assetEventRulesByTopic.get(t0);
      return genericAction ? evalAssetAction(genericAction, log) : null;
    };

    return Object.assign(read, {
      settlementBalanceOnly: (owner: string) => {
        const low = owner.toLowerCase();
        if (contractsByAddr.get(low)?.settlementBalanceOnly === true) return true;
        return base.settlementBalanceOnly?.(owner) === true;
      },
      readAssets,
      rateConservingVaultTopics,
      p2pShareTransferTopics,
    });
  };

  return Object.freeze({
    knownScopedSingletons,
    knownAssetScopedPools,
    keccakIdSingletons,
    addressWordSingletons,
    pairScopedSingletons,
    constantRateRails,
    nonPriceExternals,
    auditedZeroLogAdapters,
    statelessRouters,
    rateConservingVaultTopics,
    p2pShareTransferTopics,
    ignorePoolIdCalldataSelectorsByAddr,
    bindingCheckLookupSelectorByAddr,
    contractsByAddr,
    assetEventRulesByTopic,
    supportsContract,
    syntheticAssetWitnessLog,
    buildPoolLogScopes,
  });
}

export function computeFamilyTouchedDigest(def: TouchedAwareFamilyDefinition): string {
  return hashCanonical({
    selector: typeof def.selector === "string" ? def.selector.toLowerCase() : "",
    domain: def.domain,
    directState: "directState" in def ? def.directState ?? null : null,
    managerCustody: def.managerCustody ?? null,
    oracleTouch: def.oracleTouch ?? null,
    touchedScopes: def.touchedScopes ?? null,
  } as any);
}

const familyScopeMemo = new WeakMap<object, CompiledFamilyTouchedScope>();

/**
 * Compiles a 100% isolated per-selector Touch scope from ONLY that family's own
 * `touchedScopes`, `oracleTouch`, and `managerCustody`. Zero cross-family merging.
 */
export function compileFamilyTouchedScope(def: TouchedAwareFamilyDefinition): CompiledFamilyTouchedScope {
  if (Object.isFrozen(def)) {
    const hit = familyScopeMemo.get(def);
    if (hit) return hit;
  }
  const sel = typeof def.selector === "string" ? def.selector.toLowerCase() : "";
  const ts = def.touchedScopes;
  const filters = ts?.externalCallFilters;
  const registry = compileDeclarativeLogScopeRegistry(
    [
      {
        source: `selector-${sel.slice(2)}-family/touched.json`,
        logScopes: ts?.logScopes,
        assetEventRules: ts?.assetEventRules,
        statelessRouters: [...(ts?.statelessRouters ?? []), ...(def.oracleTouch?.statelessRouters ?? [])],
        rateConservingVaultEvents: filters?.rateConservingVaultEvents,
        p2pShareTransferEvents: filters?.p2pShareTransferEvents,
      },
    ],
    { strictUniqueAddresses: true },
  );
  const baseScopes =
    def.domain === "swap" || def.domain === "protocol"
      ? createSqlEdgePriceLogScopes([def])
      : createSqlEdgePriceLogScopes([]);
  const poolLogScopes = registry.buildPoolLogScopes(baseScopes);
  const compiled: CompiledFamilyTouchedScope = Object.freeze({
    ...registry,
    selector: sel,
    touchedDigest: computeFamilyTouchedDigest(def),
    sameBlockInvariantReadSelectors: new Set(
      (filters?.sameBlockInvariantReadSelectors ?? []).map((s) => s.toLowerCase()),
    ),
    anchoredInvariantReadBundles: Object.freeze(
      (filters?.anchoredInvariantReadBundles ?? []).map((b) =>
        Object.freeze({
          anchorSelector: b.anchorSelector.toLowerCase(),
          allowedSelectors: new Set(b.allowedSelectors.map((s) => s.toLowerCase())),
        }),
      ),
    ),
    ignoreTransitiveStaticCallsFromSelectors: new Set(
      (filters?.ignoreTransitiveStaticCallsFromSelectors ?? []).map((s) => s.toLowerCase()),
    ),
    rateConservingVaultSelectors: new Set(
      (filters?.rateConservingVaultSelectors ?? []).map((s) => s.toLowerCase()),
    ),
    witnessGatedRateConservingSelectors: new Set(
      (filters?.witnessGatedRateConservingSelectors ?? []).map((s) => s.toLowerCase()),
    ),
    directActivity: ts?.directActivity,
    innerSubtreeMatch: ts?.innerSubtreeMatch,
    precursorFixtures: Object.freeze([...(ts?.precursorFixtures ?? [])]),
    traceProbes: Object.freeze([...(ts?.traceProbes ?? [])]),
    poolLogScopes,
    supportsContract: (addr: string, overrideScopes?: PoolLogScopes) =>
      registry.supportsContract(addr, overrideScopes ?? poolLogScopes),
  });
  if (Object.isFrozen(def)) {
    familyScopeMemo.set(def, compiled);
  }
  return compiled;
}

let cachedDefs: readonly TouchedAwareFamilyDefinition[] | undefined;
let cachedFamilyScopes: ReadonlyMap<string, CompiledFamilyTouchedScope> | undefined;
let cachedRegistry: CompiledTouchedScopeRegistry | undefined;
let cachedScopes: PoolLogScopes | undefined;

function collectProductionTouchedDefinitions(): readonly TouchedAwareFamilyDefinition[] {
  return GENERATED_PRODUCTION_FAMILY_ENTRIES
    .map((entry) => entry.module.selectorFamilyModule.definition)
    .filter(
      (d): d is TouchedAwareFamilyDefinition =>
        d.domain === "swap" || d.domain === "protocol" || d.domain === "claim" || d.domain === "credit",
    );
}

function ensureProductionCaches(): {
  readonly defs: readonly TouchedAwareFamilyDefinition[];
  readonly bySelector: ReadonlyMap<string, CompiledFamilyTouchedScope>;
  readonly registry: CompiledTouchedScopeRegistry;
  readonly scopes: PoolLogScopes;
} {
  const defs = collectProductionTouchedDefinitions();
  if (
    cachedFamilyScopes &&
    cachedRegistry &&
    cachedScopes &&
    cachedDefs &&
    cachedDefs.length === defs.length &&
    defs.every((d, i) => d === cachedDefs![i] && Object.isFrozen(d))
  ) {
    return {
      defs: cachedDefs,
      bySelector: cachedFamilyScopes,
      registry: cachedRegistry,
      scopes: cachedScopes,
    };
  }
  const bySelector = new Map<string, CompiledFamilyTouchedScope>();
  const familySources: DeclarativeLogScopeFamilySource[] = [];
  for (const d of defs) {
    const sel = d.selector.toLowerCase();
    bySelector.set(sel, compileFamilyTouchedScope(d));
    const ts = d.touchedScopes;
    const filters = ts?.externalCallFilters;
    if (ts || d.oracleTouch?.statelessRouters?.length) {
      familySources.push({
        source: `selector-${sel.slice(2)}-family/touched.json`,
        logScopes: ts?.logScopes,
        assetEventRules: ts?.assetEventRules,
        statelessRouters: [...(ts?.statelessRouters ?? []), ...(d.oracleTouch?.statelessRouters ?? [])],
        rateConservingVaultEvents: filters?.rateConservingVaultEvents,
        p2pShareTransferEvents: filters?.p2pShareTransferEvents,
      });
    }
  }
  const registry = compileDeclarativeLogScopeRegistry(familySources, { strictUniqueAddresses: false });
  const baseScopes = createSqlEdgePriceLogScopes(
    defs.filter((d): d is SelectorNativeExecutionDefinition => d.domain === "swap" || d.domain === "protocol"),
  );
  const scopes = registry.buildPoolLogScopes(baseScopes);
  if (defs.every((d) => Object.isFrozen(d))) {
    cachedDefs = defs;
    cachedFamilyScopes = bySelector;
    cachedRegistry = registry;
    cachedScopes = scopes;
  }
  return { defs, bySelector, registry, scopes };
}

/** Pre-compiled isolated per-selector Touch scopes across all adapted families (O(1) cached). */
export function productionFamilyTouchedScopesBySelector(): ReadonlyMap<string, CompiledFamilyTouchedScope> {
  return ensureProductionCaches().bySelector;
}

/** Resolves the isolated Touch scope for a single selector (consulting caller definition overrides first). */
export function familyTouchedScopeForSelector(
  selector: string,
  definitionsOverride?: ReadonlyMap<string, TouchedAwareFamilyDefinition>,
): CompiledFamilyTouchedScope | null {
  const low = selector.toLowerCase();
  const override = definitionsOverride?.get(low);
  if (override && typeof override.selector === "string") {
    const prodHit = ensureProductionCaches().bySelector.get(low);
    if (override.touchedScopes === undefined && override.oracleTouch === undefined && prodHit) {
      return prodHit;
    }
    return compileFamilyTouchedScope(override);
  }
  return ensureProductionCaches().bySelector.get(low) ?? null;
}

/** Aggregate compiled log-scope registry across all adapted families (for inspection/tests; runtime dispatch uses per-selector scopes). */
export function productionLogScopeRegistry(): CompiledTouchedScopeRegistry {
  return ensureProductionCaches().registry;
}

/** Aggregate singleton & asset-scoped Vault log decoders across all adapted definitions. */
export function productionPoolLogScopes(): PoolLogScopes {
  return ensureProductionCaches().scopes;
}

let cachedEngineFingerprint: string | undefined;

/**
 * Build/acceptance-only fingerprint binding Touch v2 tables & Rule 4.3 causal replay caches to the
 * generic Touch / Refresh / Oracle / Rule 4.3 engine sources using REPO-RELATIVE path labels
 * (never absolute filesystem paths, so staging / packaging directories produce identical digests).
 * NEVER invoked on Live hot paths.
 */
export function computeTouchedEngineFingerprint(): string {
  if (cachedEngineFingerprint) return cachedEngineFingerprint;
  const h = createHash("sha256");
  const sources: readonly { readonly rel: string; readonly url: URL }[] = [
    { rel: "searcher/venues/production-pool-log-scopes.ts", url: new URL("./production-pool-log-scopes.ts", import.meta.url) },
    { rel: "searcher/venues/sql-edge-price-log-scopes.ts", url: new URL("./sql-edge-price-log-scopes.ts", import.meta.url) },
    { rel: "searcher/pool-leg-refresh.ts", url: new URL("../pool-leg-refresh.ts", import.meta.url) },
    { rel: "searcher/sql-pool-leg-resolver.ts", url: new URL("../sql-pool-leg-resolver.ts", import.meta.url) },
    { rel: "searcher/sql-edge-live-producer.ts", url: new URL("../sql-edge-live-producer.ts", import.meta.url) },
    { rel: "searcher/parquet-edge-touch-bindings.ts", url: new URL("../parquet-edge-touch-bindings.ts", import.meta.url) },
    { rel: "searcher/sql-oracle-touch-dependencies.ts", url: new URL("../sql-oracle-touch-dependencies.ts", import.meta.url) },
    { rel: "searcher/claim/claim-touch-bindings.ts", url: new URL("../claim/claim-touch-bindings.ts", import.meta.url) },
    { rel: "searcher/rule4-causal-precision-replay.ts", url: new URL("../rule4-causal-precision-replay.ts", import.meta.url) },
    { rel: "searcher/claim/claim-rule4-causal-replay.ts", url: new URL("../claim/claim-rule4-causal-replay.ts", import.meta.url) },
    { rel: "searcher/witness-replay/rule43-candidate-sampler.ts", url: new URL("../witness-replay/rule43-candidate-sampler.ts", import.meta.url) },
    { rel: "searcher/witness-replay/witness-selector.ts", url: new URL("../witness-replay/witness-selector.ts", import.meta.url) },
  ];
  for (const s of sources) {
    h.update(s.rel);
    h.update("\0");
    h.update(readFileSync(s.url));
    h.update("\0");
  }
  cachedEngineFingerprint = h.digest("hex");
  return cachedEngineFingerprint;
}

/** Backwards-compatible alias for `computeTouchedEngineFingerprint`. */
export const computeSharedTouchedEngineFingerprint = computeTouchedEngineFingerprint;
