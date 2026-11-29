import assert from "node:assert/strict";
import type { AdapterWorkControl } from "./adapter-work-intent.js";
import { buildSqlEdgeLiveProducer, sqlSelectorModules, type SqlLiveMaterializedRoute, type SqlTrialMarket } from "./sql-edge-live-producer.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import { isEnabledSqlExecutionLeg } from "./sql-execution-selectors.js";
import { PinnedRethQuoteBackend } from "./pinned-reth-quote-backend.js";
import { getEthersCallRpcError } from "./rpc-throttle-guard.js";
import type { RethTransportScheduler } from "./reth-transport-scheduler.js";
import type { StrictReadyFundingAsset } from "./strict-production-runtime-session.js";
import type { CanonicalSource } from "./venues/adapter-request-program.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "./venues/production-family-composition.js";
import { createSelectorCurrentSourceRouteCache, SelectorSourceRouteUnavailable } from "./venues/selector-source-issued-route.js";
import { reissueSqlDirectMaterializedInstance } from "./venues/selector-native-sql-live-materializer.js";
import { selectExecutionPrograms, findExecutionProgram } from "./venues/selector-program-role.js";
import { defaultProgramBindingStore } from "./venues/selector-program-bindings.js";
import {
  collectCandidateImmutableTopologyCalls,
  type ImmutableTopologyCallSpec,
  type LiveCandidateExecutionOptimization,
} from "./venues/declarative-immutable-topology.js";
import type { StrictSessionPurpose } from "./strict-current-runtime-coordinator.js";
import type { PreparedFamilyInstance } from "./venues/adapter-family-runtime.js";
import type { StrictProductionRuntimeRoot } from "./strict-production-runtime-session.js";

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
  return e.code === -32000 && (
    (typeof e.data === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(e.data)) ||
    (typeof e.message === "string" && /^execution reverted\b/i.test(e.message))
  );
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
}) {
  const rows = new Map(input.edges.map(e => [e.candidateInstanceKey, e]));
  assert.equal(rows.size, input.edges.length, "duplicate selected SQL identities");
  const nominations = new Map([...input.candidateMarkets].map(([id, market]) => {
    assert(rows.has(id), "foreign selected SQL nomination");
    return [id, Object.freeze({ ...market.graph })] as const;
  }));
  const issueCurrent = createSelectorCurrentSourceRouteCache();

  // Pin-scoped contract read & bytecode cache across frontier waves at the exact same source.
  let cachedPinKey = "";
  let pinnedCalls = new Map<string, Promise<string>>();
  let pinnedCodes = new Map<string, Promise<string>>();

  // Deterministic 0-RPC direct-execution template cache per SQL edge ID & bounded RuntimeRoot LRU.
  type CachedIssuedAlt = { readonly templateInstance: PreparedFamilyInstance; readonly routeKey: string; readonly programKey: string };
  type CachedDirectOutcome =
    | { readonly kind: "issued"; readonly alternatives: readonly CachedIssuedAlt[] }
    | { readonly kind: "unavailable"; readonly reason: string };
  const directEdgeCache = new Map<string, CachedDirectOutcome>();
  const runtimeRootCache = new Map<string, StrictProductionRuntimeRoot>();
  const MAX_RUNTIME_ROOT_CACHE = 384;
  // Immutable pool topology calls (e.g. Curve coins / MetaRegistry) are cached
  // across blocks by "<target>:<calldata>" so each pool is fetched at most once.
  const immutableTopologyCalls = new Map<string, Promise<"reverted" | string>>();

  return async (request: { purpose?: StrictSessionPurpose; source: CanonicalSource; requiredEdgeIds: ReadonlySet<string>; control?: AdapterWorkControl }) => {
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

    const rootCacheKey = `${request.purpose === "startup-price" ? "p" : "e"}:${[...ids].sort().join(",")}`;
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

    // Pre-collect and batch any missing immutable topology reads across all
    // uncached edges in this wave so we never issue serial RPC round-trips.
    const edgeTopoSpecs = new Map<string, readonly ImmutableTopologyCallSpec[]>();
    const neededTopoSpecs = new Map<string, ImmutableTopologyCallSpec>();
    for (const edge of selected) {
      const sqlEdgeKey = edge.candidateInstanceKey;
      if (directEdgeCache.has(sqlEdgeKey)) continue;
      const m = sqlSelectorModules.get(edge.selector);
      assert(m && isEnabledSqlExecutionLeg(m), "inactive or unregistered selected SQL direction");
      assert(m.definition.directState, "selected execution requires an authored source definition");
      const execEntries = selectExecutionPrograms(m.definition);
      const boundKey = execEntries.length > 1
        ? defaultProgramBindingStore.getValidProgramKey(m.definition, sqlEdgeKey)
        : execEntries[0]!.programKey;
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
    }

    const resolvedTopoValues = new Map<string, "reverted" | string>();
    if (neededTopoSpecs.size > 0) {
      const uncachedSpecs = [...neededTopoSpecs.entries()].filter(([k]) => !immutableTopologyCalls.has(k));
      let topoBackend: PinnedRethQuoteBackend | undefined;
      if (uncachedSpecs.length > 0) {
        topoBackend = new PinnedRethQuoteBackend(input.rpcUrl, source.hash, {
          transportScheduler: input.scheduler,
          transportLane: "producer-bulk",
          maxBatchSize: 32,
          maxConcurrentBatches: Math.max(1, input.scheduler.snapshot().capacity),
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
        }
        const neededKeys = [...neededTopoSpecs.keys()];
        const results = await Promise.allSettled(
          neededKeys.map(async (k) => [k, await immutableTopologyCalls.get(k)!] as const),
        );
        for (const res of results) {
          if (res.status === "rejected") throw res.reason;
          resolvedTopoValues.set(res.value[0], res.value[1]);
        }
      } finally {
        await topoBackend?.closeAndDrain();
      }
      checkOpen();
    }

    let cursor = 0, lastYield = performance.now();
    async function work() {
      try {
        for (;;) {
          if (selected.length > 64 && performance.now() - lastYield >= 40) {
            await new Promise<void>(r => setImmediate(r));
            lastYield = performance.now();
          }
          checkOpen(); const edge = selected[cursor++]; if (!edge) return;
          const sqlEdgeKey = edge.candidateInstanceKey, m = sqlSelectorModules.get(edge.selector);
          assert(m && isEnabledSqlExecutionLeg(m), "inactive or unregistered selected SQL direction");
          assert(m.definition.directState, "selected execution requires an authored source definition");
          const cachedEdge = directEdgeCache.get(sqlEdgeKey);
          if (cachedEdge) {
            if (cachedEdge.kind === "unavailable") {
              unavailable.push({ sqlEdgeKey, reason: cachedEdge.reason });
            } else {
              const learnedKey = selectExecutionPrograms(m.definition).length > 1
                ? defaultProgramBindingStore.getValidProgramKey(m.definition, sqlEdgeKey)
                : undefined;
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
                materialized.push({ sqlEdgeKey, instance, routeKey: alt.routeKey, programKey: alt.programKey });
              }
            }
            continue;
          }
          const execEntries = selectExecutionPrograms(m.definition);
          const boundKey = execEntries.length > 1
            ? defaultProgramBindingStore.getValidProgramKey(m.definition, sqlEdgeKey)
            : execEntries[0]!.programKey;
          const topoSpecs = edgeTopoSpecs.get(sqlEdgeKey);
          const foldedStaticCallResults = topoSpecs && topoSpecs.length > 0
            ? new Map(topoSpecs.map(spec => {
                const k = `${spec.target}:${spec.calldata}`;
                return [k, resolvedTopoValues.get(k)!] as const;
              }))
            : undefined;
          const liveOptimization: LiveCandidateExecutionOptimization = {
            streamlineExactClearApproval: true,
            ...(foldedStaticCallResults ? { foldedStaticCallResults } : {}),
          };
          let result;
          try {
            result = await issueCurrent({
              catalog, definition: m.definition, edge, source, signal, ...input.executionIdentity,
              directExecution: true,
              read: noRpc, readCode: noRpc,
              liveOptimization,
              ...(boundKey === undefined ? {} : { programKey: boundKey }),
            });
          } catch (error) {
            if (error instanceof SelectorSourceRouteUnavailable) {
              directEdgeCache.set(sqlEdgeKey, { kind: "unavailable", reason: error.message });
              unavailable.push({ sqlEdgeKey, reason: error.message });
              continue;
            }
            throw error;
          }
          if (result.alternatives.length === 0) {
            const reason = result.issues.join("; ") || "no issued runtime route";
            directEdgeCache.set(sqlEdgeKey, { kind: "unavailable", reason });
            unavailable.push({ sqlEdgeKey, reason });
          } else {
            const alts = result.alternatives.map(({ instance, routeKey, programKey }) => {
              assert(findExecutionProgram(m.definition, programKey), "selected route differs from declared execution templates");
              materialized.push({ sqlEdgeKey, instance, routeKey, programKey });
              return { templateInstance: instance, routeKey, programKey };
            });
            directEdgeCache.set(sqlEdgeKey, { kind: "issued", alternatives: alts });
          }
        }
      } catch (e) { if (!signal.aborted) abort.abort(e); throw e; }
    }
    const startedAtMs = performance.now();
    const settled = await Promise.allSettled([work()]);
    for (const s of settled) if (s.status === "rejected") throw s.reason;
    checkOpen();
    const reasons = new Map<string, number>();
    for (const row of unavailable) reasons.set(row.reason, (reasons.get(row.reason) ?? 0) + 1);
    console.log("[searcher/sql-source-lazy-identity] " + JSON.stringify({
      sourceBlock: source.number,
      mode: "direct-0rpc",
      wallMs: Math.round(performance.now() - startedAtMs),
      requestedDirections: selected.length,
      issuedDirections: materialized.length,
      unavailableDirections: unavailable.length,
      cachedCalls: callCache.size,
      cachedCodes: codeCache.size,
      reasons: [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([reason, count]) => ({ reason: reason.slice(0, 512), count })),
    }));
    const scopedFundingAssets = request.purpose === "startup-price"
      ? input.fundingAssets.slice(0, 1)
      : input.fundingAssets;
    const builtRoot = buildSqlEdgeLiveProducer({
      source, edges: selected, swapTableSha256: input.swapTableSha256,
      fundingAssets: scopedFundingAssets, fundingTableSha256: input.fundingTableSha256, currentHead: source.number, materialized, unavailable,
      retainedUnavailableMarkets: new Map(unavailable.map(row => [row.sqlEdgeKey, nominations.get(row.sqlEdgeKey)!])),
      runtimeRootOnly: true,
    }).runtimeRoot;
    if (runtimeRootCache.size >= MAX_RUNTIME_ROOT_CACHE) {
      const oldestKey = runtimeRootCache.keys().next().value;
      if (oldestKey !== undefined) runtimeRootCache.delete(oldestKey);
    }
    runtimeRootCache.set(rootCacheKey, builtRoot);
    return builtRoot;
  };
}
