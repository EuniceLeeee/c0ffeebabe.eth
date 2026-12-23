import { isRethExecutionFailure } from "../shared/rpc/execution-error-classifier.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AbiCoder, Interface, getAddress, keccak256 } from "ethers";
import type { AdapterWorkControl } from "./adapter-work-intent.js";
import type { StrictSimulationTransport } from "./strict-central-adapter-runtime.js";
import {
  buildSqlEdgeLiveProducer,
  sqlSelectorModules,
  verifiedDirectReissuedInstances,
  type SqlLiveMaterializedRoute,
  type SqlTrialMarket,
} from "./sql-edge-live-producer.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import type { LoadedTouchBindingsTable } from "./parquet-edge-touch-bindings.js";
import { isCapableSqlSourceTemplateLeg, isEnabledSqlExecutionLeg } from "./sql-execution-selectors.js";
import { PinnedRethQuoteBackend } from "./pinned-reth-quote-backend.js";
import { getEthersCallRpcError } from "./rpc-throttle-guard.js";
import type { RethTransportScheduler } from "./reth-transport-scheduler.js";
import type { StrictReadyFundingAsset } from "./strict-production-runtime-session.js";
import type { CanonicalSource } from "./venues/adapter-request-program.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "./venues/production-family-composition.js";
import { issueDirectSelectorSourceIdentity, type VerifiedV4PoolKeyTuple } from "./venues/selector-source-identity.js";
import { createSelectorCurrentSourceRouteCache, SelectorSourceRouteUnavailable } from "./venues/selector-source-issued-route.js";
import { reissueSqlDirectMaterializedInstance } from "./venues/selector-native-sql-live-materializer.js";
import { selectExecutionPrograms } from "./venues/selector-program-role.js";
import { defaultProgramBindingStore } from "./venues/selector-program-bindings.js";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";
import { sqlExecutionDefinitionForModule } from "./venues/selector-native-credit-definition.js";
import {
  collectCandidateImmutableTopologyCalls,
  type ImmutableTopologyCallSpec,
} from "./venues/declarative-immutable-topology.js";
import { resolvePrevalidatedExecutionLegOptimization } from "./execution/execution-leg-policy.js";
import type { StrictSessionPurpose } from "./strict-current-runtime-coordinator.js";
import type { PreparedFamilyInstance } from "./venues/adapter-family-runtime.js";
import type { StrictProductionRuntimeRoot } from "./strict-production-runtime-session.js";

const DEFAULT_V4_POOL_KEYS_TARGET = "0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e";
const V4_POOL_KEYS_IFACE = new Interface([
  "function poolKeys(bytes25) view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)",
]);
const V4_ABI_CODER = AbiCoder.defaultAbiCoder();

function resolveV4PoolKeyFallbackTarget(definition: SelectorNativeExecutionDefinition): string {
  for (const program of definition.programs) {
    const raw = program.resourceValues?.constants?.poolKeyFallbackTarget;
    if (typeof raw === "string" && /^0x[0-9a-f]{40}$/i.test(raw)) {
      return getAddress(raw).toLowerCase();
    }
  }
  return DEFAULT_V4_POOL_KEYS_TARGET;
}

function decodeAndVerifyV4PoolKey(raw: unknown, poolId: string): VerifiedV4PoolKeyTuple | "unavailable" {
  if (typeof raw !== "string" || !/^0x(?:[0-9a-f]{2})*$/i.test(raw)) return "unavailable";
  let decoded: ReturnType<Interface["decodeFunctionResult"]>;
  try {
    decoded = V4_POOL_KEYS_IFACE.decodeFunctionResult("poolKeys", raw);
  } catch {
    return "unavailable";
  }
  let currency0: string, currency1: string, hooks: string;
  try {
    currency0 = getAddress(String(decoded[0])).toLowerCase();
    currency1 = getAddress(String(decoded[1])).toLowerCase();
    hooks = getAddress(String(decoded[4])).toLowerCase();
  } catch {
    return "unavailable";
  }
  const fee = Number(decoded[2]);
  const tickSpacing = Number(decoded[3]);
  if (
    !Number.isSafeInteger(fee) || fee < 0 || fee > 16777215 ||
    !Number.isSafeInteger(tickSpacing) || tickSpacing < -8388608 || tickSpacing > 8388607 ||
    currency0 === currency1 || BigInt(currency0) >= BigInt(currency1)
  ) {
    return "unavailable";
  }
  const preimage = keccak256(
    V4_ABI_CODER.encode(
      ["address", "address", "uint24", "int24", "address"],
      [currency0, currency1, fee, tickSpacing, hooks],
    ),
  ).toLowerCase();
  if (preimage !== poolId) return "unavailable";
  return Object.freeze({ currency0, currency1, fee, tickSpacing, hooks });
}

function classifyUnavailableReason(reason: string): "staticFold" | "missingBinding" | "other" {
  const lower = reason.toLowerCase();
  if (
    lower.includes("immutable static topology") ||
    lower.includes("folded static check failed") ||
    lower.includes("declared runtime word") ||
    lower.includes("declared return word") ||
    lower.includes("short static topology return data") ||
    lower.includes("invalid folded static return data") ||
    lower.includes("declared call requires one function") ||
    lower.includes("unknown declared runtime comparison")
  ) {
    return "staticFold";
  }
  if (lower.includes("missing required binding field") || lower.includes("preimage")) {
    return "missingBinding";
  }
  return "other";
}

function isContractRevertError(err: unknown): boolean {
  const e = (getEthersCallRpcError(err) ?? err) as {
    code?: unknown;
    message?: unknown;
    data?: unknown;
    status?: unknown;
    statusCode?: unknown;
    cause?: unknown;
  };
  if (!e || typeof e !== "object" || e.cause || Number(e.status) >= 400 || Number(e.statusCode) >= 400) return false;
  if (e.code === 3 || e.code === "CALL_EXCEPTION") return true;
  if (isRethExecutionFailure(e)) return true;
  return e.code === -32000 && typeof e.data === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(e.data);
}

/** First-table simulations need current pool evidence to create their own
 * prices. That does not release downstream execution before publication. */
export function guardSqlSelectedAuthority<T>(input: {
  published: () => boolean;
  issue: (request: { purpose: StrictSessionPurpose; source: CanonicalSource; requiredEdgeIds: ReadonlySet<string>; control?: AdapterWorkControl }) => Promise<T>;
}) {
  return (request: Parameters<typeof input.issue>[0]) => {
    if (!input.published() && request.purpose !== "startup-price") {
      throw Error("SQL execution blocked until a complete usable price table is published");
    }
    return input.issue(request);
  };
}

/** Admission for a selected execution (or a startup-price frontier wave) at a
 * single source pin, issuing the selector's sole execution template after
 * optional pool/direction confirmation. Shares a source-pinned read cache
 * across waves at the same canonical source, dropping all cached reads on
 * source change so stale state can never cross block boundaries. */
export function createSqlSelectedAuthority(input: {
  edges: readonly SqlPriceEdge[];
  fundingAssets: readonly StrictReadyFundingAsset[];
  swapTableSha256: string;
  fundingTableSha256: string;
  executionIdentity: { executor: string; transactionOrigin: string };
  rpcUrl: string;
  scheduler: RethTransportScheduler;
  signal: AbortSignal;
  candidateMarkets: ReadonlyMap<string, SqlTrialMarket>;
  /** Quarantined State-Stream standby edges: blocked from `startup-price` (static BlockScan),
   *  but allowed for on-demand `exact-execution` when explicitly revived by State-Stream `pricedAddresses`. */
  standbyOnlyEdgeKeys?: ReadonlySet<string>;
  creditSimulator?: StrictSimulationTransport;
  touchBindings?: LoadedTouchBindingsTable;
  enforceTouchBindingsContainment?: boolean;
  admitCandidateSelectors?: boolean;
}) {
  const checkLeg = input.admitCandidateSelectors ? isCapableSqlSourceTemplateLeg : isEnabledSqlExecutionLeg;
  const rows = new Map(input.edges.map(e => [e.candidateInstanceKey, e]));
  assert.equal(rows.size, input.edges.length, "duplicate selected SQL identities");
  const nominations = new Map([...input.candidateMarkets].map(([id, market]) => {
    assert(rows.has(id), "foreign selected SQL nomination");
    return [id, Object.freeze({ ...market.graph })] as const;
  }));
  const issueCurrent = createSelectorCurrentSourceRouteCache();
  type AnyModuleDef = Parameters<typeof sqlExecutionDefinitionForModule>[0];
  const execDefCache = new WeakMap<AnyModuleDef, SelectorNativeExecutionDefinition>();
  const execMetaCache = new WeakMap<SelectorNativeExecutionDefinition, {
    readonly entries: ReturnType<typeof selectExecutionPrograms>;
    readonly byKey: ReadonlyMap<string, ReturnType<typeof selectExecutionPrograms>[number]>;
    readonly supportsV4Fallback: boolean;
  }>();
  const getExecDef = (def: AnyModuleDef): SelectorNativeExecutionDefinition => {
    let execDef = execDefCache.get(def);
    if (!execDef) {
      execDef = sqlExecutionDefinitionForModule(def);
      execDefCache.set(def, execDef);
    }
    return execDef;
  };
  const getExecMeta = (def: SelectorNativeExecutionDefinition) => {
    let meta = execMetaCache.get(def);
    if (!meta) {
      const entries = selectExecutionPrograms(def);
      const byKey = new Map(entries.map(e => [e.programKey, e] as const));
      const supportsV4Fallback = def.programs.some(p => typeof p.resourceValues?.constants?.poolKeyFallbackTarget === "string");
      meta = { entries, byKey, supportsV4Fallback };
      execMetaCache.set(def, meta);
    }
    return meta;
  };
  const resolveLearnedProgramKey = (def: SelectorNativeExecutionDefinition, edgeId: string): string | undefined => {
    const meta = getExecMeta(def);
    if (meta.entries.length <= 1) return undefined;
    const entry = defaultProgramBindingStore.getEntry(def.selector, edgeId);
    return entry && meta.byKey.has(entry.programKey) ? entry.programKey : undefined;
  };
  const resolveBoundOrSoleKey = (def: SelectorNativeExecutionDefinition, edgeId: string): string | undefined => {
    const meta = getExecMeta(def);
    if (meta.entries.length <= 1) return meta.entries[0]!.programKey;
    const entry = defaultProgramBindingStore.getEntry(def.selector, edgeId);
    return entry && meta.byKey.has(entry.programKey) ? entry.programKey : undefined;
  };

  // Pin-scoped contract read & bytecode cache across frontier waves at the exact same source.
  let cachedPinKey = "";
  let pinnedCalls = new Map<string, Promise<string>>();
  let pinnedCodes = new Map<string, Promise<string>>();

  // Deterministic 0-RPC direct-execution template caches per SQL edge ID & bounded RuntimeRoot LRU.
  // Quote-probe (`startup-price`) and formal execution (`exact-execution`) caches are strictly isolated
  // so quote-mode legs can never leak into formal trade execution (while still sharing immutable topology reads).
  type CachedIssuedAlt = { readonly templateInstance: PreparedFamilyInstance; readonly routeKey: string; readonly programKey: string };
  type CachedDirectOutcome =
    | { readonly kind: "issued"; readonly alternatives: readonly CachedIssuedAlt[] }
    | { readonly kind: "unavailable"; readonly reason: string };
  const quoteDirectEdgeCache = new Map<string, CachedDirectOutcome>();
  if (input.standbyOnlyEdgeKeys?.size) {
    for (const qId of input.standbyOnlyEdgeKeys) {
      quoteDirectEdgeCache.set(qId, { kind: "unavailable", reason: "gate4-untrackable-silent-state" });
    }
  }
  const execDirectEdgeCache = new Map<string, CachedDirectOutcome>();
  const runtimeRootCache = new Map<string, StrictProductionRuntimeRoot>();
  const MAX_RUNTIME_ROOT_CACHE = 512;
  const currentLearnedKeyForId = (id: string): string | undefined => {
    const edge = rows.get(id);
    if (!edge) return undefined;
    const m = sqlSelectorModules.get(edge.selector);
    if (!m || m.definition.domain === "funding" || m.definition.domain === "claim") return undefined;
    return resolveLearnedProgramKey(getExecDef(m.definition), id);
  };
  // Immutable pool topology calls (e.g. Curve coins / MetaRegistry) and
  // Uniswap V4 PositionManager.poolKeys(bytes25) fallbacks are cached across
  // blocks so each pool is fetched at most once.
  const immutableTopologyCalls = new Map<string, Promise<"reverted" | string>>();
  const immutableV4PoolKeys = new Map<string, Promise<VerifiedV4PoolKeyTuple | "unavailable">>();
  const resolvedTopoDiskMap = new Map<string, "reverted" | string>();
  const resolvedV4DiskMap = new Map<string, VerifiedV4PoolKeyTuple | "unavailable">();
  const topologyCacheFile = process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE?.trim();
  let topoFlushTimer: NodeJS.Timeout | undefined;
  let topoFlushInFlight = false;
  let topoDirty = false;
  const scheduleTopologyFlush = () => {
    if (!topologyCacheFile || topoFlushTimer) return;
    topoFlushTimer = setTimeout(() => {
      topoFlushTimer = undefined;
      if (!topoDirty || topoFlushInFlight) return;
      topoFlushInFlight = true;
      topoDirty = false;
      const payload = JSON.stringify({
        format: "sql-topology-fold-cache/v1",
        topo: Object.fromEntries(resolvedTopoDiskMap),
        v4: Object.fromEntries(resolvedV4DiskMap),
      });
      const tmp = `${topologyCacheFile}.tmp.${process.pid}.${Date.now()}`;
      void mkdir(dirname(topologyCacheFile), { recursive: true })
        .then(() => writeFile(tmp, payload, "utf8"))
        .then(() => rename(tmp, topologyCacheFile))
        .catch(() => {})
        .finally(() => {
          topoFlushInFlight = false;
          if (topoDirty) scheduleTopologyFlush();
        });
    }, 2000);
    topoFlushTimer.unref?.();
  };
  if (topologyCacheFile && existsSync(topologyCacheFile)) {
    try {
      const raw = JSON.parse(readFileSync(topologyCacheFile, "utf8")) as {
        format?: unknown;
        topo?: Record<string, unknown>;
        v4?: Record<string, unknown>;
      };
      if (raw?.format === "sql-topology-fold-cache/v1") {
        if (raw.topo && typeof raw.topo === "object") {
          for (const [k, v] of Object.entries(raw.topo)) {
            if (v === "reverted" || (typeof v === "string" && /^0x[0-9a-f]*$/i.test(v))) {
              const norm = v === "reverted" ? "reverted" : v.toLowerCase();
              resolvedTopoDiskMap.set(k, norm);
              immutableTopologyCalls.set(k, Promise.resolve(norm));
            }
          }
        }
        if (raw.v4 && typeof raw.v4 === "object") {
          for (const [poolId, v] of Object.entries(raw.v4)) {
            if (v === "unavailable") {
              resolvedV4DiskMap.set(poolId, "unavailable");
              immutableV4PoolKeys.set(poolId, Promise.resolve("unavailable"));
            } else if (v && typeof v === "object") {
              const rec = v as VerifiedV4PoolKeyTuple;
              if (
                typeof rec.currency0 === "string" &&
                typeof rec.currency1 === "string" &&
                typeof rec.fee === "number" &&
                typeof rec.tickSpacing === "number" &&
                typeof rec.hooks === "string"
              ) {
                resolvedV4DiskMap.set(poolId, rec);
                immutableV4PoolKeys.set(poolId, Promise.resolve(rec));
              }
            }
          }
        }
      }
    } catch {
      /* Corrupt or partial cache file is safely ignored. */
    }
  }

  return async (request: {
    purpose?: StrictSessionPurpose;
    source: CanonicalSource;
    requiredEdgeIds: ReadonlySet<string>;
    control?: AdapterWorkControl;
    simulationTransport?: StrictSimulationTransport;
  }) => {
    const ids = [...request.requiredEdgeIds];
    if (!ids.some(id => nominations.has(id))) return undefined;
    const selected = ids.map(id => {
      const row = rows.get(id);
      assert(row && nominations.has(id), "foreign or topology-rejected selected SQL edge");
      return row;
    });
    const { source, control } = request;
    assert(Number.isSafeInteger(source.number) && source.number >= 0 && Number.isSafeInteger(source.generation) && source.generation >= 0 &&
      /^0x[0-9a-f]{64}$/.test(source.hash), "invalid selected SQL source");

    const open = () => {
      input.signal.throwIfAborted();
      control?.signal?.throwIfAborted();
      if (control?.deadlineAtMs !== undefined && Date.now() >= control.deadlineAtMs) throw Error("selected SQL authority deadline");
    };
    open();

    const isQuoteProbe = request.purpose === "startup-price";
    const purposeKey: "p" | "e" = isQuoteProbe ? "p" : "e";
    const legPurpose = isQuoteProbe ? "quote-probe" : "execution-flow";
    const directEdgeCache = isQuoteProbe ? quoteDirectEdgeCache : execDirectEdgeCache;
    const rootCacheKey = `${purposeKey}:${ids.map((id) => `${id}=${currentLearnedKeyForId(id) ?? ""}`).sort().join(",")}`;
    const cachedRoot = runtimeRootCache.get(rootCacheKey);
    if (cachedRoot) {
      runtimeRootCache.delete(rootCacheKey);
      runtimeRootCache.set(rootCacheKey, cachedRoot);
      return cachedRoot;
    }

    const pinKey = `${source.number}:${source.hash.toLowerCase()}:${source.generation}`;
    if (pinKey !== cachedPinKey) {
      cachedPinKey = pinKey;
      pinnedCalls = new Map();
      pinnedCodes = new Map();
    }
    const callCache = pinnedCalls, codeCache = pinnedCodes;

    const abort = new AbortController(), signal = AbortSignal.any([input.signal, abort.signal, ...(control?.signal ? [control.signal] : [])]);
    const checkOpen = () => { signal.throwIfAborted(); if (control?.deadlineAtMs !== undefined && Date.now() >= control.deadlineAtMs) throw Error("selected SQL authority deadline"); };
    checkOpen();
    const noRpc = async (): Promise<never> => { throw Error("0-RPC direct execution must not invoke identity RPC reads"); };
    const materialized: SqlLiveMaterializedRoute[] = [], unavailable: { sqlEdgeKey: string; reason: string }[] = [];

    // Pre-collect and batch any missing immutable topology reads and V4
    // PositionManager.poolKeys(bytes25) fallbacks across all uncached edges in
    // this wave so we never issue serial RPC round-trips.
    const edgeTopoSpecs = new Map<string, readonly ImmutableTopologyCallSpec[]>();
    const neededTopoSpecs = new Map<string, ImmutableTopologyCallSpec>();
    const neededV4PoolTargets = new Map<string, string>();
    const v4FallbackNeededEdges = new Set<string>();
    const uncachedEdges: SqlPriceEdge[] = [];
    const selectedIdSet = new Set(ids);
    let needCreditRead = false;
    let lastPrecollectYield = performance.now();
    for (const edge of selected) {
      if (selected.length > 500 && performance.now() - lastPrecollectYield >= 40) {
        await new Promise<void>(r => setImmediate(r));
        lastPrecollectYield = performance.now();
        checkOpen();
      }
      const sqlEdgeKey = edge.candidateInstanceKey;
      if (directEdgeCache.has(sqlEdgeKey)) continue;
      uncachedEdges.push(edge);
      const m = sqlSelectorModules.get(edge.selector);
      assert(m && checkLeg(m), "inactive or unregistered selected SQL direction");
      if (m.definition.domain === "credit") {
        needCreditRead = true;
        continue;
      }
      assert(m.definition.directState, "selected execution requires an authored source definition");
      const meta = getExecMeta(m.definition);
      const boundKey = resolveBoundOrSoleKey(m.definition, sqlEdgeKey);
      const specs = collectCandidateImmutableTopologyCalls({
        definition: m.definition,
        edge,
        ...input.executionIdentity,
        ...(boundKey === undefined ? {} : { programKey: boundKey }),
      });
      if (specs.length > 0) {
        edgeTopoSpecs.set(sqlEdgeKey, specs);
        for (const spec of specs) {
          const k = `${spec.target}:${spec.calldata}`;
          if (!neededTopoSpecs.has(k)) neededTopoSpecs.set(k, spec);
        }
      }
      const supportsV4Fallback =
        edge.selector.toLowerCase() === "0x48c89491" ||
        meta.supportsV4Fallback;
      if (
        supportsV4Fallback &&
        typeof edge.poolId === "string" &&
        /^0x[0-9a-f]{64}$/i.test(edge.poolId) &&
        !/^0x0{64}$/.test(edge.poolId)
      ) {
        const directCheck = issueDirectSelectorSourceIdentity({
          definition: m.definition,
          edge,
          source,
          ...(boundKey === undefined ? {} : { programKey: boundKey }),
        });
        if (directCheck.matches.length === 0) {
          const poolIdLower = edge.poolId.toLowerCase();
          v4FallbackNeededEdges.add(sqlEdgeKey);
          if (!neededV4PoolTargets.has(poolIdLower)) {
            neededV4PoolTargets.set(poolIdLower, resolveV4PoolKeyFallbackTarget(m.definition));
          }
        }
      }
    }

    const resolvedTopoValues = new Map<string, "reverted" | string>();
    const resolvedV4PoolKeys = new Map<string, VerifiedV4PoolKeyTuple | "unavailable">();
    if (neededTopoSpecs.size > 0 || neededV4PoolTargets.size > 0) {
      const uncachedSpecs = [...neededTopoSpecs.entries()].filter(([k]) => !immutableTopologyCalls.has(k));
      const uncachedV4PoolEntries = [...neededV4PoolTargets.entries()].filter(([poolId]) => !immutableV4PoolKeys.has(poolId));
      let topoBackend: PinnedRethQuoteBackend | undefined;
      if (uncachedSpecs.length > 0 || uncachedV4PoolEntries.length > 0) {
        topoBackend = new PinnedRethQuoteBackend(input.rpcUrl, source.hash, {
          transportScheduler: input.scheduler,
          transportLane: "producer-bulk",
          maxBatchSize: 128,
          maxConcurrentBatches: Math.min(16, Math.max(1, input.scheduler.snapshot().capacity)),
          retryRpcThrottle: true,
          allowSingleCallFallback: false,
          signal,
          ...(control?.deadlineAtMs !== undefined ? { deadlineAtMs: control.deadlineAtMs } : {}),
          scopeLabel: "SQL immutable topology fold",
        });
      }
      try {
        if (topoBackend) {
          const backend = topoBackend;
          for (const [k, spec] of uncachedSpecs) {
            const pending = (async (): Promise<"reverted" | string> => {
              try {
                const raw = await backend.call(
                  { to: spec.target, data: spec.calldata },
                  { signal, ...(control?.deadlineAtMs !== undefined ? { deadlineAtMs: control.deadlineAtMs } : {}) },
                );
                return typeof raw === "string" ? raw.toLowerCase() : "reverted";
              } catch (error) {
                if (isContractRevertError(error)) return "reverted";
                throw error;
              }
            })();
            immutableTopologyCalls.set(k, pending);
            void pending.catch(() => {
              if (immutableTopologyCalls.get(k) === pending) immutableTopologyCalls.delete(k);
            });
          }
          for (const [poolId, target] of uncachedV4PoolEntries) {
            const pending = (async (): Promise<VerifiedV4PoolKeyTuple | "unavailable"> => {
              try {
                const calldata = V4_POOL_KEYS_IFACE.encodeFunctionData("poolKeys", [poolId.slice(0, 52)]).toLowerCase();
                const raw = await backend.call(
                  { to: target, data: calldata },
                  { signal, ...(control?.deadlineAtMs !== undefined ? { deadlineAtMs: control.deadlineAtMs } : {}) },
                );
                return decodeAndVerifyV4PoolKey(raw, poolId);
              } catch (error) {
                if (isContractRevertError(error)) return "unavailable";
                throw error;
              }
            })();
            immutableV4PoolKeys.set(poolId, pending);
            void pending.catch(() => {
              if (immutableV4PoolKeys.get(poolId) === pending) immutableV4PoolKeys.delete(poolId);
            });
          }
        }
        const neededKeys = [...neededTopoSpecs.keys()];
        const neededV4Ids = [...neededV4PoolTargets.keys()];
        const [topoResults, v4Results] = await Promise.all([
          Promise.allSettled(neededKeys.map(async (k) => [k, await immutableTopologyCalls.get(k)!] as const)),
          Promise.allSettled(neededV4Ids.map(async (poolId) => [poolId, await immutableV4PoolKeys.get(poolId)!] as const)),
        ]);
        for (const res of topoResults) {
          if (res.status === "rejected") throw res.reason;
          resolvedTopoValues.set(res.value[0], res.value[1]);
          if (resolvedTopoDiskMap.get(res.value[0]) !== res.value[1]) {
            resolvedTopoDiskMap.set(res.value[0], res.value[1]);
            topoDirty = true;
          }
        }
        for (const res of v4Results) {
          if (res.status === "rejected") throw res.reason;
          resolvedV4PoolKeys.set(res.value[0], res.value[1]);
          if (resolvedV4DiskMap.get(res.value[0]) !== res.value[1]) {
            resolvedV4DiskMap.set(res.value[0], res.value[1]);
            topoDirty = true;
          }
        }
        if (topoDirty) scheduleTopologyFlush();
      } finally {
        await topoBackend?.closeAndDrain();
      }
      checkOpen();
    }

    const creditSimulator = request.simulationTransport ?? input.creditSimulator;
    const creditBackend = needCreditRead
      ? new PinnedRethQuoteBackend(input.rpcUrl, source.hash, {
          transportScheduler: input.scheduler,
          transportLane: "producer-bulk",
          maxBatchSize: 128,
          maxConcurrentBatches: Math.min(16, Math.max(1, input.scheduler.snapshot().capacity)),
          retryRpcThrottle: true,
          allowSingleCallFallback: false,
          signal,
          ...(control?.deadlineAtMs !== undefined ? { deadlineAtMs: control.deadlineAtMs } : {}),
          scopeLabel: "SQL credit binding",
        })
      : undefined;
    const readCreditCall = async (to: string, data: string): Promise<string> => {
      const key = `${to.toLowerCase()}:${data.toLowerCase()}`;
      let pending = callCache.get(key);
      if (!pending) {
        assert(creditBackend, "credit binding read backend missing");
        pending = creditBackend.call(
          { to, data },
          { signal, ...(control?.deadlineAtMs !== undefined ? { deadlineAtMs: control.deadlineAtMs } : {}) },
        ).then(
          raw => (typeof raw === "string" ? raw.toLowerCase() : "0x"),
          err => {
            if (isContractRevertError(err)) {
              const norm = err instanceof Error ? err : new Error(String(err));
              if ((norm as { data?: unknown }).data === undefined) {
                (norm as { code?: unknown }).code = 3;
                (norm as { data?: unknown }).data = "0x";
              }
              throw norm;
            }
            throw err;
          },
        );
        callCache.set(key, pending);
        void pending.catch(() => { if (callCache.get(key) === pending) callCache.delete(key); });
      }
      return pending;
    };
    const readCreditCode = async (addr: string): Promise<string> => {
      const key = addr.toLowerCase();
      let pending = codeCache.get(key);
      if (!pending) {
        assert(creditBackend, "credit binding code backend missing");
        pending = creditBackend.getCode(
          addr,
          { signal, ...(control?.deadlineAtMs !== undefined ? { deadlineAtMs: control.deadlineAtMs } : {}) },
        ).then(raw => (typeof raw === "string" ? raw.toLowerCase() : "0x"));
        codeCache.set(key, pending);
        void pending.catch(() => { if (codeCache.get(key) === pending) codeCache.delete(key); });
      }
      return pending;
    };

    let cursor = 0, lastYield = performance.now();
    let v4PoolKeysResolved = 0;
    let skipCacheForMissingCreditSim = false;
    const newlyIssued = new Map<string, CachedDirectOutcome>();
    const unavailableBySelector: Record<string, { total: number; staticFold: number; missingBinding: number }> = {};
    const recordNewUnavailable = (selector: string, reason: string) => {
      const sel = selector.toLowerCase();
      const bucket = unavailableBySelector[sel] ?? (unavailableBySelector[sel] = { total: 0, staticFold: 0, missingBinding: 0 });
      bucket.total++;
      const cls = classifyUnavailableReason(reason);
      if (cls === "staticFold") bucket.staticFold++;
      else if (cls === "missingBinding") bucket.missingBinding++;
    };
    async function workUncached() {
      try {
        for (;;) {
          if (uncachedEdges.length > 64 && performance.now() - lastYield >= 40) {
            await new Promise<void>(r => setImmediate(r));
            lastYield = performance.now();
          }
          checkOpen(); const edge = uncachedEdges[cursor++]; if (!edge) return;
          const sqlEdgeKey = edge.candidateInstanceKey, m = sqlSelectorModules.get(edge.selector);
          assert(m && checkLeg(m), "inactive or unregistered selected SQL direction");
          const isCredit = m.definition.domain === "credit";
          if (!isCredit) assert(m.definition.directState, "selected execution requires an authored source definition");
          const execDef = getExecDef(m.definition);
          const boundKey = resolveBoundOrSoleKey(execDef, sqlEdgeKey);
          const topoSpecs = edgeTopoSpecs.get(sqlEdgeKey);
          const foldedStaticCallResults = topoSpecs && topoSpecs.length > 0
            ? new Map(topoSpecs.map(spec => {
                const k = `${spec.target}:${spec.calldata}`;
                return [k, resolvedTopoValues.get(k)!] as const;
              }))
            : undefined;
          const liveOptimization = resolvePrevalidatedExecutionLegOptimization(
            legPurpose,
            isCredit,
            foldedStaticCallResults,
          );
          const resolvedV4Tuple = v4FallbackNeededEdges.has(sqlEdgeKey) && typeof edge.poolId === "string"
            ? resolvedV4PoolKeys.get(edge.poolId.toLowerCase())
            : undefined;
          const verifiedPoolKeyTuple = resolvedV4Tuple && resolvedV4Tuple !== "unavailable"
            ? resolvedV4Tuple
            : undefined;
          let result;
          try {
            result = await issueCurrent({
              catalog, definition: execDef, edge, source, signal, ...input.executionIdentity,
              directExecution: !isCredit,
              read: isCredit ? readCreditCall : noRpc,
              readCode: isCredit ? readCreditCode : noRpc,
              ...(isCredit && creditSimulator !== undefined ? { simulator: creditSimulator } : {}),
              ...(liveOptimization !== undefined ? { liveOptimization } : {}),
              ...(boundKey === undefined ? {} : { programKey: boundKey }),
              ...(verifiedPoolKeyTuple === undefined ? {} : { verifiedPoolKeyTuple }),
            });
          } catch (error) {
            if (error instanceof SelectorSourceRouteUnavailable) {
              const outcome: CachedDirectOutcome = { kind: "unavailable", reason: error.message };
              newlyIssued.set(sqlEdgeKey, outcome);
              if (!isCredit || creditSimulator !== undefined) {
                directEdgeCache.set(sqlEdgeKey, outcome);
              } else {
                skipCacheForMissingCreditSim = true;
              }
              recordNewUnavailable(edge.selector, error.message);
              continue;
            }
            if (!selectedIdSet.has(sqlEdgeKey) && !signal.aborted) {
              continue;
            }
            throw error;
          }
          if (result.alternatives.length === 0) {
            const reason = result.issues.join("; ") || "no issued runtime route";
            const outcome: CachedDirectOutcome = { kind: "unavailable", reason };
            newlyIssued.set(sqlEdgeKey, outcome);
            if (!isCredit || creditSimulator !== undefined) {
              directEdgeCache.set(sqlEdgeKey, outcome);
            } else {
              skipCacheForMissingCreditSim = true;
            }
            recordNewUnavailable(edge.selector, reason);
          } else {
            if (verifiedPoolKeyTuple !== undefined) v4PoolKeysResolved++;
            const alts = result.alternatives.map(({ instance, routeKey, programKey }) => {
              assert(getExecMeta(execDef).byKey.has(programKey), "selected route differs from declared execution templates");
              return { templateInstance: instance, routeKey, programKey };
            });
            const outcome: CachedDirectOutcome = { kind: "issued", alternatives: alts };
            newlyIssued.set(sqlEdgeKey, outcome);
            directEdgeCache.set(sqlEdgeKey, outcome);
          }
        }
      } catch (e) { if (!signal.aborted) abort.abort(e); throw e; }
    }
    const startedAtMs = performance.now();
    if (uncachedEdges.length > 0) {
      try {
        const workerCount = Math.min(32, uncachedEdges.length);
        const settled = await Promise.allSettled(Array.from({ length: workerCount }, () => workUncached()));
        for (const s of settled) if (s.status === "rejected") throw s.reason;
      } finally {
        await creditBackend?.closeAndDrain();
      }
      checkOpen();
    }
    for (const edge of selected) {
      const sqlEdgeKey = edge.candidateInstanceKey, m = sqlSelectorModules.get(edge.selector);
      assert(m && checkLeg(m), "inactive or unregistered selected SQL direction");
      if (m.definition.domain !== "credit") assert(m.definition.directState, "selected execution requires an authored source definition");
      const execDef = getExecDef(m.definition);
      const freshOutcome = newlyIssued.get(sqlEdgeKey);
      if (freshOutcome) {
        if (freshOutcome.kind === "unavailable") {
          unavailable.push({ sqlEdgeKey, reason: freshOutcome.reason });
        } else {
          for (const alt of freshOutcome.alternatives) {
            materialized.push({ sqlEdgeKey, instance: alt.templateInstance, routeKey: alt.routeKey, programKey: alt.programKey });
          }
        }
        continue;
      }
      const cachedEdge = directEdgeCache.get(sqlEdgeKey);
      assert(cachedEdge, "missing directEdgeCache entry after uncached resolution");
      if (cachedEdge.kind === "unavailable") {
        unavailable.push({ sqlEdgeKey, reason: cachedEdge.reason });
      } else {
        const learnedKey = resolveLearnedProgramKey(execDef, sqlEdgeKey);
        const matching = learnedKey
          ? cachedEdge.alternatives.filter(a => a.programKey === learnedKey)
          : cachedEdge.alternatives;
        const activeAlts = matching.length > 0 ? matching : cachedEdge.alternatives;
        for (const alt of activeAlts) {
          const instance = reissueSqlDirectMaterializedInstance({
            catalog,
            templateInstance: alt.templateInstance,
            source,
          });
          verifiedDirectReissuedInstances.add(instance);
          materialized.push({ sqlEdgeKey, instance, routeKey: alt.routeKey, programKey: alt.programKey });
        }
      }
    }
    if (uncachedEdges.length > 0 || selected.length >= 32 || unavailable.length > 0) {
      const reasons = new Map<string, number>();
      for (const row of unavailable) reasons.set(row.reason, (reasons.get(row.reason) ?? 0) + 1);
      console.log("[searcher/sql-source-lazy-identity] " + JSON.stringify({
        sourceBlock: source.number,
        mode: isQuoteProbe ? "quote-probe-0rpc" : "direct-0rpc",
        wallMs: Math.round(performance.now() - startedAtMs),
        requestedDirections: selected.length,
        issuedDirections: materialized.length,
        unavailableDirections: unavailable.length,
        v4PoolKeysResolved,
        unavailableBySelector,
        cachedCalls: callCache.size,
        cachedCodes: codeCache.size,
        reasons: [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([reason, count]) => ({ reason: reason.slice(0, 512), count })),
      }));
    }
    const scopedFundingAssets = request.purpose === "startup-price"
      ? input.fundingAssets.slice(0, 1)
      : input.fundingAssets;
    const builtRoot = buildSqlEdgeLiveProducer({
      source, edges: selected, swapTableSha256: input.swapTableSha256,
      fundingAssets: scopedFundingAssets, fundingTableSha256: input.fundingTableSha256, currentHead: source.number, materialized, unavailable,
      retainedUnavailableMarkets: new Map(unavailable.map(row => [row.sqlEdgeKey, nominations.get(row.sqlEdgeKey)!])),
      ...(input.touchBindings ? {
        touchBindings: input.touchBindings,
        enforceTouchBindingsContainment: input.enforceTouchBindingsContainment,
      } : {}),
      runtimeRootOnly: true,
      admitCandidateSelectors: input.admitCandidateSelectors,
    }).runtimeRoot;
    if (!skipCacheForMissingCreditSim) {
      if (runtimeRootCache.size >= MAX_RUNTIME_ROOT_CACHE) {
        const oldestKey = runtimeRootCache.keys().next().value;
        if (oldestKey !== undefined) runtimeRootCache.delete(oldestKey);
      }
      runtimeRootCache.set(rootCacheKey, builtRoot);
    }
    return builtRoot;
  };
}
