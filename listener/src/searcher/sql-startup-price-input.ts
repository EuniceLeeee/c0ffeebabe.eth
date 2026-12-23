import { findExecutionProgram, selectorExecutionPrograms, selectExecutionPrograms, selectorProgramProjection } from "./venues/selector-program-role.js";
import { getAddress } from "ethers";
import { prepareCreditFamilyRoutes, projectCreditRouteGraph } from "./adapter-credit-runtime.js";
import { sqlExecutionDefinitionForModule } from "./venues/selector-native-credit-definition.js";
import { selectorNativeStateCandidate } from "./venues/selector-native-discovery.js";
import { defaultProgramBindingStore } from "./venues/selector-program-bindings.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { setImmediate as yieldToLive } from "node:timers/promises";
import { isCapableSqlSourceTemplateLeg, isEnabledSqlExecutionLeg } from "./sql-execution-selectors.js";
import { sqlSelectorModules, type SqlTrialGraphMetadata, type SqlTrialMarket, type SqlLiveMaterializedRoute } from "./sql-edge-live-producer.js";
import type { SqlStartupPriceTrials } from "./sql-startup-price-sessions.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import { compileSqlTrialLegsForPurpose } from "./venues/selector-native-sql-trial.js";
import { selectorExecutionResourceKey } from "./venues/selector-execution-keys.js";
import { selectorNativeProgramKey, type SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";
import type { CanonicalSource } from "./venues/adapter-request-program.js";
import { sqlTrialVariantId, sqlSourceTemplateVariantId } from "./sql-trial-variant.js";
import { issueSelectorCurrentSourceRoutes } from "./venues/selector-source-issued-route.js";
import { resolveExecutionLegOptimization } from "./execution/execution-leg-policy.js";

/**
 * Quote-probe optimization for non-credit `source-lazy-on-quote` startup trials:
 * resolved exclusively via `resolveExecutionLegOptimization({ purpose: "quote-probe" })`
 * so startup probing keeps bounded allowances and per-leg debit/credit boundary checks.
 */
const QUOTE_PROBE_LEG_OPTIMIZATION = resolveExecutionLegOptimization({
  purpose: "quote-probe",
  isCredit: false,
});
import { createSelectorIdentityRequestReader, issueDirectSelectorSourceIdentity } from "./venues/selector-source-identity.js";
import { PRODUCTION_STRICT_SHADOW_FAMILY_CAPABILITY_CATALOG as catalog } from "./venues/production-family-composition.js";
import { buildFamilyRouteGraphView } from "./adapter-family-graph-runtime.js";
import { selectorSourceGraphNomination } from "./venues/selector-source-graph.js";
import { collectCandidateImmutableTopologyCalls } from "./venues/declarative-immutable-topology.js";

/**
 * Reads immutable static topology fold results (`sql-topology-fold-cache/v1`) from disk so
 * startup trial compilation and `isFastLegReady` can treat cached Curve/Balancer pools as
 * 0-RPC fast-ready without hitting RPC.
 */
export function loadSqlImmutableTopologyCache(
  cacheFile: string | undefined = process.env.SEARCHER_SQL_TOPOLOGY_CACHE_FILE?.trim(),
): ReadonlyMap<string, "reverted" | string> {
  const out = new Map<string, "reverted" | string>();
  const trimmed = cacheFile?.trim();
  if (!trimmed || !existsSync(trimmed)) return out;
  try {
    const raw = JSON.parse(readFileSync(trimmed, "utf8")) as {
      format?: unknown;
      topo?: Record<string, unknown>;
    };
    if (raw?.format === "sql-topology-fold-cache/v1" && raw.topo && typeof raw.topo === "object") {
      for (const [k, v] of Object.entries(raw.topo)) {
        if (v === "reverted" || (typeof v === "string" && /^0x[0-9a-f]*$/i.test(v))) {
          out.set(k, v === "reverted" ? "reverted" : v.toLowerCase());
        }
      }
    }
  } catch {
    /* Corrupt or partial cache file is safely ignored. */
  }
  return out;
}

/** Source-only startup:
 * - When `read`/`readCode` are omitted (live startup), project candidate topology
 *   with 0 RPC calls (`source-lazy-on-quote`); reachable directions confirm pool
 *   identity lazily on quote via `selectedAuthority`.
 * - When `read` & `readCode` are provided (explicit eager bind), confirm identity
 *   and materialize routes directly at `source`. */
export async function prepareSqlSourceStartupInputs(input: {
  edges: readonly SqlPriceEdge[];
  source: CanonicalSource;
  executor: string;
  transactionOrigin: string;
  signal?: AbortSignal;
  read?: (to: string, data: string) => Promise<string>;
  readCode?: (address: string) => Promise<string>;
  readStorage?: (address: string, slot: string) => Promise<string>;
  concurrency: number;
  admitCandidateSelectors?: boolean;
  /** Optional override for cached immutable static topology values (`sql-topology-cache.json`). */
  cachedTopologyValues?: ReadonlyMap<string, "reverted" | string>;
  /** Optional explicit path to `sql-topology-cache.json` (defaults to `SEARCHER_SQL_TOPOLOGY_CACHE_FILE`). */
  topologyCacheFile?: string;
  report?: (counts: { processed: number; locallyEncodable: number; unavailable: number }) => void;
}) {
  const isAdmittedLeg = input.admitCandidateSelectors ? isCapableSqlSourceTemplateLeg : isEnabledSqlExecutionLeg;
  const materialized: SqlLiveMaterializedRoute[] = [], unavailable: { sqlEdgeKey: string; reason: string }[] = [], markets = new Map<string, SqlTrialMarket>();
  if (!input.read || !input.readCode) {
    const edgeById = new Map<string, SqlPriceEdge>();
    type CachedExecDefMeta = {
      readonly execEntries: ReturnType<typeof selectExecutionPrograms>;
      readonly byKey: ReadonlyMap<string, ReturnType<typeof selectExecutionPrograms>[number]>;
      readonly entries: readonly { programKey: string; variant: string; policy: "on-touch" | "each-block" }[];
    };
    const defMetaCache = new WeakMap<SelectorNativeExecutionDefinition, CachedExecDefMeta>();
    const creditExecDefCache = new WeakMap<Parameters<typeof sqlExecutionDefinitionForModule>[0], SelectorNativeExecutionDefinition>();
    const getExecDefMeta = (
      def: SelectorNativeExecutionDefinition,
      defaultPolicy: "on-touch" | "each-block",
      isCredit = false,
    ): CachedExecDefMeta => {
      let meta = defMetaCache.get(def);
      if (!meta) {
        const execEntries = selectExecutionPrograms(def);
        if (!isCredit) {
          assert(def.directState && execEntries.every(e => e.program.type === "execution"),
            "active SQL selector requires authored execution templates");
        }
        const byKey = new Map(execEntries.map(e => [e.programKey, e] as const));
        const entries = execEntries.map(e => ({
          programKey: e.programKey,
          variant: sqlSourceTemplateVariantId(e.programKey),
          policy: e.program.sourceRefreshPolicy ?? e.program.refreshPolicy ?? defaultPolicy,
        }));
        meta = { execEntries, byKey, entries };
        defMetaCache.set(def, meta);
      }
      return meta;
    };
    const resolveValidBoundKey = (def: SelectorNativeExecutionDefinition, meta: CachedExecDefMeta, edgeId: string): string | undefined => {
      if (meta.execEntries.length <= 1) return meta.execEntries[0]?.programKey;
      const entry = defaultProgramBindingStore.getEntry(def.selector, edgeId);
      return entry && meta.byKey.has(entry.programKey) ? entry.programKey : undefined;
    };
    const templateVariants = new Map<string, readonly string[]>();
    let lastYield = performance.now(), lastReport = lastYield;
    for (const [index, edge] of input.edges.entries()) {
      input.signal?.throwIfAborted();
      const id = edge.candidateInstanceKey, m = sqlSelectorModules.get(edge.selector);
      edgeById.set(id, edge);
      if (!m || !isAdmittedLeg(m)) {
        unavailable.push({ sqlEdgeKey: id, reason: "selector is disabled or has no execution capability" });
      } else if (m.definition.domain === "credit") {
        let def = creditExecDefCache.get(m.definition);
        if (!def) {
          def = sqlExecutionDefinitionForModule(m.definition);
          creditExecDefCache.set(m.definition, def);
        }
        const meta = getExecDefMeta(def, "on-touch", true);
        const { entries } = meta;
        const boundKey = resolveValidBoundKey(def, meta, id);
        const active = boundKey !== undefined ? entries.filter(e => e.programKey === boundKey) : entries;
        if (edge.tokenInId != null || edge.tokenOutId != null) {
          unavailable.push({ sqlEdgeKey: id, reason: "credit SQL nomination does not support token-id settlement" });
        } else {
          const validEntries = active.filter(e => {
            const prog = meta.byKey.get(e.programKey)?.program;
            return !!prog && selectorNativeStateCandidate(def, {
              chainId: edge.chainId,
              target: edge.poolAddress,
              poolId: edge.poolId,
              poolNamespace: edge.poolNamespace,
              tokenIn: edge.tokenIn,
              tokenOut: edge.tokenOut,
            }, e.programKey) !== null;
          });
          if (validEntries.length === 0) {
            unavailable.push({ sqlEdgeKey: id, reason: "credit SQL nomination failed physical scope checks" });
          } else {
            const firstProg = meta.byKey.get(validEntries[0]!.programKey)!.program;
            const poolNamespace = selectorProgramProjection(firstProg)?.stateBinding?.poolNamespace;
            try {
              const tokenIn = getAddress(edge.tokenIn).toLowerCase();
              const tokenOut = getAddress(edge.tokenOut).toLowerCase();
              const graph: SqlTrialGraphMetadata = {
                tokenIn,
                tokenOut,
                slotKind: "lend",
                stateResourceKey: selectorExecutionResourceKey({
                  chainId: edge.chainId,
                  target: edge.poolAddress,
                  ...(poolNamespace !== undefined ? { poolId: edge.poolId!, poolNamespace } : {}),
                }),
              };
              markets.set(id, { graph, variants: new Map(validEntries.map(e => [e.variant, e.policy])) });
              templateVariants.set(id, validEntries.map(e => e.variant));
            } catch (error) {
              unavailable.push({ sqlEdgeKey: id, reason: "credit graph nomination unavailable: " + String(error) });
            }
          }
        }
      } else {
        const meta = getExecDefMeta(m.definition, "each-block");
        const { entries } = meta;
        const boundKey = resolveValidBoundKey(m.definition, meta, id);
        const active = boundKey !== undefined ? entries.filter(e => e.programKey === boundKey) : entries;
        try {
          const graph = selectorSourceGraphNomination(m.definition, edge);
          markets.set(id, { graph, variants: new Map(active.map(e => [e.variant, e.policy])) });
          templateVariants.set(id, active.map(e => e.variant));
        } catch (error) {
          unavailable.push({ sqlEdgeKey: id, reason: "source graph nomination unavailable: " + String(error) });
        }
      }
      if (performance.now() - lastYield >= 40) {
        await yieldToLive(); lastYield = performance.now();
        if (lastYield - lastReport >= 5000) {
          input.report?.({ processed: index + 1, locallyEncodable: markets.size, unavailable: unavailable.length });
          lastReport = lastYield;
        }
      }
    }
    input.report?.({ processed: input.edges.length, locallyEncodable: markets.size, unavailable: unavailable.length });

    const directTrialIds = new Set<string>();
    const evaluatedIds = new Set<string>();
    const cachedTopoMap = input.cachedTopologyValues ?? loadSqlImmutableTopologyCache(input.topologyCacheFile);
    const cachedStaticTopologyMemo = new Map<string, boolean>();
    const compiledById = new Map<string, {
      readonly boundKey: string | undefined;
      readonly out: ReturnType<SqlStartupPriceTrials["atSource"]>;
    }>();

    const resolveEdgeBoundKey = (edge: SqlPriceEdge): {
      readonly definition: SelectorNativeExecutionDefinition;
      readonly boundKey: string | undefined;
    } | null => {
      const m = sqlSelectorModules.get(edge.selector);
      if (!m || !isAdmittedLeg(m) || m.definition.domain === "credit") return null;
      const d = m.definition;
      const meta = getExecDefMeta(d, "each-block");
      return {
        definition: d,
        boundKey: resolveValidBoundKey(d, meta, edge.candidateInstanceKey),
      };
    };

    const compileDirectSourceTemplate = (
      edge: SqlPriceEdge,
      currentSource: CanonicalSource,
      resolved = resolveEdgeBoundKey(edge),
    ) => {
      if (!resolved) return null;
      const { definition: d, boundKey } = resolved;
      const topoSpecs = collectCandidateImmutableTopologyCalls({
        definition: d,
        edge,
        executor: input.executor,
        transactionOrigin: input.transactionOrigin,
        ...(boundKey === undefined ? {} : { programKey: boundKey }),
      });
      // Legs declaring immutable static topology RPCs (e.g. Curve coins / Balancer) stay on
      // selectedAuthority UNLESS every required static call is already cached in
      // sql-topology-cache.json (0-RPC compile).
      let foldedStaticCallResults: Map<string, "reverted" | string> | undefined;
      if (topoSpecs.length > 0) {
        if (cachedTopoMap.size === 0) return null;
        const folded = new Map<string, "reverted" | string>();
        for (const spec of topoSpecs) {
          const hit = cachedTopoMap.get(`${spec.target}:${spec.calldata}`);
          if (hit === undefined) return null;
          folded.set(`${spec.target}:${spec.calldata}`, hit);
        }
        foldedStaticCallResults = folded;
      }
      const direct = issueDirectSelectorSourceIdentity({
        definition: d,
        edge,
        source: currentSource,
        ...(boundKey === undefined ? {} : { programKey: boundKey }),
      });
      const result = direct.matches.length === 1
        ? compileSqlTrialLegsForPurpose(
            "quote-probe",
            {
              definition: d,
              edge,
              source: currentSource,
              executor: input.executor,
              transactionOrigin: input.transactionOrigin,
              sourceIdentity: direct.matches[0]!,
              ...(boundKey === undefined ? {} : { programKey: boundKey }),
            },
            foldedStaticCallResults,
          )
        : compileSqlTrialLegsForPurpose(
            "quote-probe",
            {
              definition: d,
              edge,
              source: currentSource,
              executor: input.executor,
              transactionOrigin: input.transactionOrigin,
              ...(boundKey === undefined ? {} : { programKey: boundKey }),
            },
            foldedStaticCallResults,
          );
      // When immutable static topology calls were folded from sql-topology-cache.json,
      // non-matching N-coin variants (e.g. Curve 2-coin on a 3-coin pool) are expected to
      // fail their folded static check while matching variants succeed cleanly.
      if (foldedStaticCallResults ? result.legs.length === 0 : !result.complete || result.legs.length === 0) {
        return null;
      }
      let graph: SqlTrialGraphMetadata | undefined;
      const sameTrialGraph = (a: SqlTrialGraphMetadata, b: SqlTrialGraphMetadata): boolean =>
        a.tokenIn === b.tokenIn &&
        a.tokenOut === b.tokenOut &&
        a.slotKind === b.slotKind &&
        a.protocolAction === b.protocolAction &&
        a.stateResourceKey === b.stateResourceKey;
      const programs = new Map<string, (typeof result.legs)[number]["leg"]>();
      for (const trial of result.legs) {
        const { tokenIn, tokenOut, poolNamespace, taxonomy } = trial;
        const g: SqlTrialGraphMetadata = {
          tokenIn,
          tokenOut,
          slotKind: taxonomy.slotKind,
          ...(taxonomy.protocolAction ? { protocolAction: taxonomy.protocolAction } : {}),
          stateResourceKey: selectorExecutionResourceKey({
            chainId: edge.chainId,
            target: edge.poolAddress,
            ...(edge.poolId ? { poolId: edge.poolId, poolNamespace: poolNamespace ?? undefined } : {}),
          }),
        };
        if (graph && !sameTrialGraph(graph, g)) return null;
        graph ??= g;
        const variant = sqlSourceTemplateVariantId(trial.programKey);
        if (programs.has(variant)) return null;
        programs.set(variant, trial.leg);
      }
      const market = markets.get(edge.candidateInstanceKey);
      if (!market || !graph || !sameTrialGraph(market.graph, graph)) return null;
      for (const variant of programs.keys()) {
        if (!market.variants.has(variant)) return null;
      }
      return {
        tokenIn: market.graph.tokenIn,
        tokenOut: market.graph.tokenOut,
        complete: true,
        programs,
      };
    };

    const isCachedStaticTopologyEdge = (id: string): boolean => {
      if (cachedTopoMap.size === 0) return false;
      const memo = cachedStaticTopologyMemo.get(id);
      if (memo !== undefined) return memo;
      const edge = edgeById.get(id);
      if (!edge || !markets.has(id)) {
        cachedStaticTopologyMemo.set(id, false);
        return false;
      }
      const resolved = resolveEdgeBoundKey(edge);
      if (!resolved) {
        cachedStaticTopologyMemo.set(id, false);
        return false;
      }
      const topoSpecs = collectCandidateImmutableTopologyCalls({
        definition: resolved.definition,
        edge,
        executor: input.executor,
        transactionOrigin: input.transactionOrigin,
        ...(resolved.boundKey === undefined ? {} : { programKey: resolved.boundKey }),
      });
      const allCached =
        topoSpecs.length > 0 &&
        topoSpecs.every((spec) => cachedTopoMap.has(`${spec.target}:${spec.calldata}`));
      cachedStaticTopologyMemo.set(id, allCached);
      return allCached;
    };

    const trials: SqlStartupPriceTrials = {
      ids: directTrialIds,
      templateVariants,
      isCachedStaticTopologyEdge,
      async prepareQuote(waveIds, currentSource) {
        let lastPrepareYield = performance.now();
        for (const id of waveIds) {
          input.signal?.throwIfAborted();
          if (evaluatedIds.has(id)) continue;
          evaluatedIds.add(id);
          const edge = edgeById.get(id);
          if (!edge || !markets.has(id)) continue;
          const resolved = resolveEdgeBoundKey(edge);
          const compiled = compileDirectSourceTemplate(edge, currentSource, resolved);
          if (compiled) {
            directTrialIds.add(id);
            compiledById.set(id, { boundKey: resolved?.boundKey, out: compiled });
          }
          if (performance.now() - lastPrepareYield >= 40) {
            await yieldToLive();
            lastPrepareYield = performance.now();
          }
        }
      },
      atSource(id, currentSource) {
        const edge = edgeById.get(id);
        assert(edge && directTrialIds.has(id), "source candidates require the formal current-source quote session");
        const resolved = resolveEdgeBoundKey(edge);
        const currentBoundKey = resolved?.boundKey;
        const hit = compiledById.get(id);
        if (hit && hit.boundKey === currentBoundKey) return hit.out;
        const compiled = compileDirectSourceTemplate(edge, currentSource, resolved);
        const market = markets.get(id);
        const out = compiled ?? {
          tokenIn: market?.graph.tokenIn ?? edge.tokenIn,
          tokenOut: market?.graph.tokenOut ?? edge.tokenOut,
          complete: false,
          programs: new Map(),
        };
        compiledById.set(id, { boundKey: currentBoundKey, out });
        return out;
      },
    };
    return { trials, markets, materialized, unavailable };
  }

  const rawRead = input.read, rawReadCode = input.readCode;
  const abort = new AbortController(), signal = input.signal ? AbortSignal.any([input.signal, abort.signal]) : abort.signal;
  const readIdentityRequests = createSelectorIdentityRequestReader({ source: input.source, signal, read: rawRead, readCode: rawReadCode, readStorage: input.readStorage });
  const codeCache = new Map<string, Promise<string>>();
  const readCode = (address: string) => { let p = codeCache.get(address); if (!p) { p = rawReadCode(address); codeCache.set(address, p); } return p; };
  let cursor = 0, processed = 0, lastReport = performance.now();
  async function worker() {
    try {
      for (;;) {
        signal.throwIfAborted(); const edge = input.edges[cursor++]; if (!edge) return;
        const id = edge.candidateInstanceKey, m = sqlSelectorModules.get(edge.selector);
        if (!m || !isAdmittedLeg(m)) { unavailable.push({ sqlEdgeKey: id, reason: "selector is disabled or has no execution capability" }); processed++; continue; }
        const isCredit = m.definition.domain === "credit";
        const execDef = sqlExecutionDefinitionForModule(m.definition);
        const execEntries = selectExecutionPrograms(execDef);
        if (!isCredit) {
          assert(m.definition.directState && execEntries.every(e => e.program.type === "execution"),
            "active SQL selector requires authored execution templates");
        }
        const boundKey = execEntries.length > 1 ? defaultProgramBindingStore.getValidProgramKey(execDef, id) : execEntries[0]!.programKey;
        const result = await issueSelectorCurrentSourceRoutes({
          catalog, definition: execDef, edge, source: input.source, executor: input.executor, transactionOrigin: input.transactionOrigin,
          signal, read: rawRead, readCode, readIdentityRequests,
          ...(!isCredit && QUOTE_PROBE_LEG_OPTIMIZATION ? { liveOptimization: QUOTE_PROBE_LEG_OPTIMIZATION } : {}),
          ...(boundKey === undefined ? {} : { programKey: boundKey }),
        });
        if (result.alternatives.length === 0) {
          unavailable.push({ sqlEdgeKey: id, reason: result.issues.join("; ") || "no independently bound execution route" });
        } else {
          const variants = new Map<string, "on-touch" | "each-block">();
          let commonGraph: ReturnType<typeof buildFamilyRouteGraphView>["edges"][number] | undefined;
          for (const route of result.alternatives) {
            const matchedExec = findExecutionProgram(execDef, route.programKey);
            assert(matchedExec, "issued route differs from selector declared execution templates");
            const strictFamily = catalog.forStrictFamily(route.instance.familyId);
            const projected = strictFamily.plugin.manifest.domain === "credit"
              ? buildFamilyRouteGraphView({
                  routes: [],
                  creditRoutes: prepareCreditFamilyRoutes({
                    family: strictFamily,
                    instance: route.instance,
                    source: input.source,
                    generation: input.source.generation,
                  }).routes.map(r => projectCreditRouteGraph({ family: strictFamily, route: r })),
                }).edges
              : buildFamilyRouteGraphView({ routes: route.instance.routes.map((r, i) => ({
                  family: catalog.forFamily(route.instance.familyId), descriptor: route.instance.descriptor, route: r, handle: route.instance.routeHandles[i]!,
                })) }).edges;
            assert.equal(projected.length, 1, "expected single projected direction edge");
            commonGraph ??= projected[0]!;
            const policy = matchedExec.program.sourceRefreshPolicy ?? matchedExec.program.refreshPolicy ?? (isCredit ? "on-touch" : "each-block");
            variants.set(projected[0]!.canonicalEdgeId!, policy);
            materialized.push({ sqlEdgeKey: id, ...route });
          }
          markets.set(id, { graph: commonGraph!, variants });
        }
        processed++;
        if (performance.now() - lastReport >= 5000) {
          input.report?.({ processed, locallyEncodable: markets.size, unavailable: unavailable.length });
          lastReport = performance.now();
        }
      }
    } catch (error) { if (!signal.aborted) abort.abort(error); throw error; }
  }
  assert(Number.isSafeInteger(input.concurrency) && input.concurrency > 0, "invalid source identity worker count");
  const settled = await Promise.allSettled(Array.from({ length: Math.min(input.edges.length, input.concurrency) }, worker));
  for (const result of settled) if (result.status === "rejected") throw result.reason;
  input.report?.({ processed, locallyEncodable: markets.size, unavailable: unavailable.length });
  const trials: SqlStartupPriceTrials = { ids: new Set(), atSource() { throw Error("source-bound execution does not use direct SQL trials"); } };
  return { trials, markets, materialized, unavailable };
}

export async function prepareSqlStartupPriceInputs(input: {
  edges: readonly SqlPriceEdge[]; source: CanonicalSource; executor: string; transactionOrigin: string; signal?: AbortSignal;
  report?: (counts: { processed: number; locallyEncodable: number; unavailable: number }) => void;
}) {
  const rows = new Map<string, SqlPriceEdge>(), markets = new Map<string, SqlTrialMarket>();
  const unavailable: { sqlEdgeKey: string; reason: string }[] = [];
  const policies = new Map<SelectorNativeExecutionDefinition, Map<string, "on-touch" | "each-block">>();
  function compile(edge: SqlPriceEdge, source: CanonicalSource) {
    const m = sqlSelectorModules.get(edge.selector); assert(m && isEnabledSqlExecutionLeg(m), "inactive SQL price selector");
    if (m.definition.domain === "credit") {
      return {
        legs: [],
        issues: ["credit price inputs require current source session"],
        complete: false,
        graph: undefined,
        variants: new Map<string, "on-touch" | "each-block">(),
        programs: new Map<string, never>(),
      };
    }
    const d = m.definition;
    const result = compileSqlTrialLegsForPurpose("quote-probe", {
      definition: d,
      edge,
      source,
      executor: input.executor,
      transactionOrigin: input.transactionOrigin,
    });
    let graph: SqlTrialGraphMetadata | undefined, p = policies.get(d);
    if (!p) { p = new Map(selectorExecutionPrograms(d).map(a => [selectorNativeProgramKey(a), a.refreshPolicy === "on-touch" ? "on-touch" : "each-block"])); policies.set(d, p); }
    const variants = new Map<string, "on-touch" | "each-block">(), programs = new Map<string, (typeof result.legs)[number]["leg"]>();
    for (const trial of result.legs) {
      const { tokenIn, tokenOut, poolNamespace, taxonomy } = trial;
      const g = { tokenIn, tokenOut, slotKind: taxonomy.slotKind, ...(taxonomy.protocolAction ? { protocolAction: taxonomy.protocolAction } : {}),
        stateResourceKey: selectorExecutionResourceKey({ chainId: edge.chainId, target: edge.poolAddress,
          ...(edge.poolId ? { poolId: edge.poolId, poolNamespace: poolNamespace ?? undefined } : {}) }) };
      const id = sqlTrialVariantId(trial.programKey, trial.leg.program), policy = p.get(trial.programKey);
      assert(policy && !variants.has(id), "duplicate or foreign SQL trial program");
      if (graph && JSON.stringify(graph) !== JSON.stringify(g)) return { ...result, complete: false, graph: undefined,
        variants: new Map<string, "on-touch" | "each-block">(), programs: new Map<string, (typeof trial)["leg"]>(), issues: ["encodings disagree on graph identity"] };
      graph ??= g; variants.set(id, policy); programs.set(id, trial.leg);
    }
    return { ...result, graph, variants, programs };
  }
  let lastYield = performance.now(), lastReport = lastYield;
  for (const [i, edge] of input.edges.entries()) {
    if (performance.now() - lastYield >= 40) {
      await yieldToLive(); lastYield = performance.now();
      if (lastYield - lastReport >= 5000) { input.report?.({ processed: i, locallyEncodable: markets.size, unavailable: unavailable.length }); lastReport = lastYield; }
    }
    input.signal?.throwIfAborted();
    const id = edge.candidateInstanceKey, m = sqlSelectorModules.get(edge.selector);
    if (!m || !isEnabledSqlExecutionLeg(m)) { unavailable.push({ sqlEdgeKey: id, reason: !m ? "unregistered conversion selector" : !m.activation.enabled ? "selector is disabled" : "selector has no independent conversion program" }); continue; }
    rows.set(id, edge);
    const c = compile(edge, input.source);
    if (c.graph) markets.set(id, { graph: c.graph, variants: c.variants });
    else unavailable.push({ sqlEdgeKey: id, reason: c.issues.join("; ") || "no compatible SQL execution recipe" });
  }
  const trials: SqlStartupPriceTrials = { ids: new Set(rows.keys()), atSource(id, source) {
    const e = rows.get(id); assert(e, "foreign SQL price edge");
    const m = markets.get(id), c = m && compile(e, source);
    const same = !!m && !!c?.graph && JSON.stringify(m.graph) === JSON.stringify(c.graph);
    return { tokenIn: m?.graph.tokenIn ?? e.tokenIn, tokenOut: m?.graph.tokenOut ?? e.tokenOut,
      complete: !!same && c!.complete, programs: same ? c!.programs : new Map() };
  } };
  return { trials, markets, unavailable };
}
