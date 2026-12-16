import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { EventFragment, getAddress } from "ethers";
import { GENERATED_PRODUCTION_FAMILY_ENTRIES } from "../generated/production-family-entries.generated.js";
import type { PoolLogScopes } from "../pool-leg-refresh.js";
import { createSqlEdgePriceLogScopes } from "./sql-edge-price-log-scopes.js";
import {
  validateDeclarativeLogScopeContract,
  validateSharedTouchedDocument,
  type DeclarativeLogScopeContract,
  type DeclarativeLogScopeKind,
  type DeclarativeLogScopeRule,
  type SelectorNativeExecutionDefinition,
  type SharedTouchedDocument,
} from "./selector-native-definition.js";

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const HEX_BYTES32_RE = /^0x[0-9a-f]{64}$/i;
const PADDED_ADDR_WORD_RE = /^0x0{24}[0-9a-f]{40}$/i;
const ZERO_ADDR_RE = /^0x0{40}$/;
const ZERO_WORD_RE = /^0x0{64}$/i;

type CompiledTopicAction =
  | { readonly kind: "ignore" }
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
  readonly contractsByAddr: ReadonlyMap<string, CompiledContractScope>;
  readonly assetEventRulesByTopic: ReadonlyMap<string, CompiledTopicAction>;
  readonly supportsContract: (addr: string, poolLogScopes: PoolLogScopes) => boolean;
  readonly syntheticAssetWitnessLog: (addr: string, asset: string) => { readonly address: string; readonly topics: readonly string[]; readonly data: string } | null;
  readonly buildPoolLogScopes: (base: PoolLogScopes) => PoolLogScopes;
}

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
): void {
  const prior = sink.get(topic);
  if (prior !== undefined && !isDeepStrictEqual(prior, action)) {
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

let cachedSharedDoc: SharedTouchedDocument | undefined;
let cachedSharedVaultTopics: {
  readonly rateConservingVaultTopics: ReadonlySet<string>;
  readonly p2pShareTransferTopics: ReadonlySet<string>;
} | undefined;

export function loadSharedTouchedDocument(): SharedTouchedDocument {
  if (cachedSharedDoc) return cachedSharedDoc;
  const parsed = JSON.parse(
    readFileSync(new URL("./shared-touched.json", import.meta.url), "utf8"),
  ) as unknown;
  validateSharedTouchedDocument(parsed);
  cachedSharedDoc = Object.freeze(parsed);
  return cachedSharedDoc;
}

function compileSharedVaultTopicSets(sharedDoc: SharedTouchedDocument): {
  readonly rateConservingVaultTopics: ReadonlySet<string>;
  readonly p2pShareTransferTopics: ReadonlySet<string>;
} {
  const rateSet = new Set<string>();
  for (const entry of sharedDoc.rateConservingVaultEvents) {
    for (const t of expandRuleTopics(entry)) rateSet.add(t);
  }
  const p2pSet = new Set<string>();
  for (const entry of sharedDoc.p2pShareTransferEvents ?? []) {
    for (const t of expandRuleTopics(entry)) p2pSet.add(t);
  }
  return { rateConservingVaultTopics: rateSet, p2pShareTransferTopics: p2pSet };
}

export function sharedRateConservingVaultTopics(): ReadonlySet<string> {
  if (!cachedSharedVaultTopics) {
    cachedSharedVaultTopics = compileSharedVaultTopicSets(loadSharedTouchedDocument());
  }
  return cachedSharedVaultTopics.rateConservingVaultTopics;
}

export function sharedP2pShareTransferTopics(): ReadonlySet<string> {
  if (!cachedSharedVaultTopics) {
    cachedSharedVaultTopics = compileSharedVaultTopicSets(loadSharedTouchedDocument());
  }
  return cachedSharedVaultTopics.p2pShareTransferTopics;
}

export function compileDeclarativeLogScopeRegistry(
  familySources: readonly { readonly source: string; readonly logScopes: readonly DeclarativeLogScopeContract[] }[],
  sharedDoc: SharedTouchedDocument = loadSharedTouchedDocument(),
): CompiledTouchedScopeRegistry {
  validateSharedTouchedDocument(sharedDoc);
  const contractsByAddr = new Map<string, CompiledContractScope>();
  const rawContractByAddr = new Map<string, { readonly source: string; readonly raw: DeclarativeLogScopeContract }>();

  const registerContract = (source: string, raw: DeclarativeLogScopeContract) => {
    validateDeclarativeLogScopeContract(raw);
    const address = getAddress(raw.address).toLowerCase();
    const prior = rawContractByAddr.get(address);
    if (prior) {
      throw new Error(
        `duplicate declarative log-scope contract ${address} across ${prior.source} and ${source}`,
      );
    }
    rawContractByAddr.set(address, { source, raw });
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
    contractsByAddr.set(address, {
      address,
      source,
      scopeKind: raw.scopeKind,
      idFormat: raw.idFormat,
      settlementBalanceOnly: raw.settlementBalanceOnly === true,
      unknownTopicBehavior: raw.unknownTopicBehavior ?? (raw.scopeKind === "stateless-router" ? "ignore" : "fail-closed"),
      topicRules,
      anonymousRules,
    });
  };

  for (const fs of familySources) {
    for (const c of fs.logScopes) registerContract(fs.source, c);
  }
  for (const c of sharedDoc.logScopes) registerContract("shared-touched.json", c);

  const assetEventRulesByTopic = new Map<string, CompiledTopicAction>();
  for (const rule of sharedDoc.assetEventRules) {
    if (rule.kind === "anonymous-hex-slice") continue;
    const action = compileRuleAction(rule);
    if (!action) continue;
    for (const topic of expandRuleTopics(rule)) {
      addTopicAction(assetEventRulesByTopic, topic, action, "shared-touched.json:assetEventRules");
    }
  }

  const { rateConservingVaultTopics, p2pShareTransferTopics } = compileSharedVaultTopicSets(sharedDoc);

  const knownScopedSingletons = new Set<string>();
  const knownAssetScopedPools = new Set<string>();
  const keccakIdSingletons = new Set<string>();
  const addressWordSingletons = new Set<string>();
  const pairScopedSingletons = new Set<string>();
  const constantRateRails = new Set<string>();
  const nonPriceExternals = new Set<string>();
  const auditedZeroLogAdapters = new Set<string>();
  const statelessRouters = new Set<string>();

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
  }

  const supportsContract = (addr: string, poolLogScopes: PoolLogScopes): boolean => {
    const low = addr.toLowerCase();
    const compiled = contractsByAddr.get(low);
    if (!compiled) return false;
    const dummyWord = "0x" + "0".repeat(24) + "1".repeat(40);
    for (const [topic0, action] of compiled.topicRules) {
      if (action.kind === "ignore") continue;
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
    contractsByAddr,
    assetEventRulesByTopic,
    supportsContract,
    syntheticAssetWitnessLog,
    buildPoolLogScopes,
  });
}

let cachedDefs: readonly SelectorNativeExecutionDefinition[] | undefined;
let cachedRegistry: CompiledTouchedScopeRegistry | undefined;
let cachedScopes: PoolLogScopes | undefined;

function collectProductionExecutionDefinitions(): readonly SelectorNativeExecutionDefinition[] {
  return GENERATED_PRODUCTION_FAMILY_ENTRIES
    .map(entry => entry.module.selectorFamilyModule.definition)
    .filter(
      (d): d is SelectorNativeExecutionDefinition =>
        d.domain === "swap" || d.domain === "protocol" || d.domain === "claim",
    );
}

/** Unified compiled log-scope registry across all adapted families + shared-touched.json. */
export function productionLogScopeRegistry(): CompiledTouchedScopeRegistry {
  const defs = collectProductionExecutionDefinitions();
  if (
    cachedRegistry &&
    cachedDefs &&
    cachedDefs.length === defs.length &&
    defs.every((d, i) => d === cachedDefs![i] && Object.isFrozen(d))
  ) {
    return cachedRegistry;
  }
  const familySources = defs
    .filter((d) => d.touchedScopes?.logScopes && d.touchedScopes.logScopes.length > 0)
    .map((d) => ({
      source: `selector-${d.selector.slice(2).toLowerCase()}-family/touched.json`,
      logScopes: d.touchedScopes!.logScopes!,
    }));
  const registry = compileDeclarativeLogScopeRegistry(familySources, loadSharedTouchedDocument());
  const baseScopes = createSqlEdgePriceLogScopes(
    defs.filter((d) => d.domain === "swap" || d.domain === "protocol"),
  );
  const scopes = registry.buildPoolLogScopes(baseScopes);
  if (defs.every((d) => Object.isFrozen(d))) {
    cachedDefs = defs;
    cachedRegistry = registry;
    cachedScopes = scopes;
  }
  return registry;
}

/** Unified singleton & asset-scoped Vault log decoders across all adapted definitions. */
export function productionPoolLogScopes(): PoolLogScopes {
  const defs = collectProductionExecutionDefinitions();
  if (
    cachedScopes &&
    cachedDefs &&
    cachedDefs.length === defs.length &&
    defs.every((d, i) => d === cachedDefs![i] && Object.isFrozen(d))
  ) {
    return cachedScopes;
  }
  const registry = productionLogScopeRegistry();
  if (cachedScopes) return cachedScopes;
  const baseScopes = createSqlEdgePriceLogScopes(
    defs.filter((d) => d.domain === "swap" || d.domain === "protocol"),
  );
  return registry.buildPoolLogScopes(baseScopes);
}

let cachedEngineFingerprint: string | undefined;

/**
 * Build/acceptance-only fingerprint binding Rule 4.3 causal replay caches to:
 *   - `shared-touched.json`
 *   - the generic log-scope interpreter (`production-pool-log-scopes.ts`)
 *   - the generic refresh matcher (`pool-leg-refresh.ts`)
 *   - the Rule 4.3 replay engines (`rule4-causal-precision-replay.ts` + `claim-rule4-causal-replay.ts`)
 * NEVER invoked on Live hot paths.
 */
export function computeSharedTouchedEngineFingerprint(): string {
  if (cachedEngineFingerprint) return cachedEngineFingerprint;
  const h = createHash("sha256");
  const urls = [
    new URL("./shared-touched.json", import.meta.url),
    new URL("./production-pool-log-scopes.ts", import.meta.url),
    new URL("../pool-leg-refresh.ts", import.meta.url),
    new URL("../rule4-causal-precision-replay.ts", import.meta.url),
    new URL("../claim/claim-rule4-causal-replay.ts", import.meta.url),
  ];
  for (const u of urls) {
    h.update(u.pathname);
    h.update("\0");
    h.update(readFileSync(u));
    h.update("\0");
  }
  cachedEngineFingerprint = h.digest("hex");
  return cachedEngineFingerprint;
}
