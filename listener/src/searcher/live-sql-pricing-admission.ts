import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  rawExecutionEntryEnabled,
  type BotVmRuntimeCode,
} from "../shared/executor/botvm-executor.js";
import type { AdapterWorkControl } from "./adapter-work-intent.js";
import {
  type createEffectiveQuoteSessions,
  type EffectiveMidQuote,
  type EffectiveMidReplayState,
  type EffectiveMidRow,
  type EffectiveMidSnapshot,
} from "./blockscan-effective-mid.js";
import type { BlockScanObservedHeader } from "./blockscan-observed-header.js";
import type { BlockScanSimRejectCache } from "./blockscan-sim-reject-cache.js";
import { startupRevertFilterEnabled } from "./blockscan-startup-filter.js";
import {
  createBlockScanStartupExecutionPreflight,
  type StartupExecutionPreflight,
} from "./blockscan-startup-execution-preflight.js";
import { createStartupNodeSimulation } from "./blockscan-startup-node-simulation.js";
import { NATIVE_ETH_ENTRY_TOKEN, resolveEffectiveInputPathHops } from "./effective-input-path-policy.js";
import type { TokenEdge } from "./planner/token-graph.js";
import type { RethTransportScheduler } from "./reth-transport-scheduler.js";
import { RevmFatalError } from "./revm-sim-client.js";
import { sqlSelectorModules } from "./sql-edge-live-producer.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import type { startupPriceSessions } from "./sql-startup-price-sessions.js";
import { sqlSourceTemplateVariantId } from "./sql-trial-variant.js";
import type { StrictReadyFundingAsset } from "./strict-production-runtime-session.js";
import type { CanonicalSource } from "./venues/adapter-request-program.js";
import { blockScanEdgeKey, type CanonicalEdgeId } from "./venues/blockscan-state-capability.js";
import { sqlExecutionDefinitionForModule } from "./venues/selector-native-credit-definition.js";
import { defaultProgramBindingStore } from "./venues/selector-program-bindings.js";
import { selectExecutionPrograms } from "./venues/selector-program-role.js";

export const LIVE_WETH_ADDRESS = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
export const LIVE_SQL_MAX_INPUT_PATH_HOPS = 4;
export const LIVE_STARTUP_REVERT_FILTER_DEFAULT = true;
export const LIVE_STARTUP_PREFLIGHT_CONCURRENCY = 512;
export const LIVE_EFFECTIVE_MID_CONCURRENCY = 1024;
export const LIVE_PRICE_TRANSPORT_CAPACITY = 44;
export const LIVE_PRICE_PRODUCER_RESERVED = 4;
export const LIVE_FIXED_WETH_REFERENCE_INPUT = 20_000_000_000_000_000n;

export interface MultiCreditProgramAlias {
  readonly selector: string;
  readonly programKey: string;
  readonly programId: string | undefined;
  readonly alias: string;
}

function referencesCreditQuoteExpr(value: unknown): boolean {
  if (typeof value === "string") return value === "$creditQuote" || value.startsWith("$creditQuote.");
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(referencesCreditQuoteExpr);
  return Object.values(value).some(referencesCreditQuoteExpr);
}

const batchProbeCreditSelectors: ReadonlySet<string> = new Set(
  [...sqlSelectorModules.values()].flatMap((m) => {
    if (m.definition.domain !== "credit") return [];
    const execDef = sqlExecutionDefinitionForModule(m.definition);
    const entries = selectExecutionPrograms(execDef);
    if (entries.length === 0) return [];
    const selfContained = entries.every(
      (e) => e.program.execution !== undefined && !referencesCreditQuoteExpr(e.program.execution),
    );
    return selfContained ? [execDef.selector.toLowerCase()] : [];
  }),
);

/** True when a standing-credit edge compiles into a self-contained 0-RPC BatchProbe program. */
export function isBatchProbeCreditEdge(edge: Pick<TokenEdge, "adapterId" | "leavesStandingPosition">): boolean {
  if (!edge.leavesStandingPosition) return false;
  const match = /^execution:(0x[0-9a-f]{8}):/i.exec(edge.adapterId);
  return match ? batchProbeCreditSelectors.has(match[1]!.toLowerCase()) : false;
}

export function buildMultiCreditProgramAliases(): readonly MultiCreditProgramAlias[] {
  return [...sqlSelectorModules.values()].flatMap((m) => {
    if (m.definition.domain !== "credit") return [];
    const execDef = sqlExecutionDefinitionForModule(m.definition);
    const entries = selectExecutionPrograms(execDef);
    if (entries.length <= 1) return [];
    const selector = execDef.selector.toLowerCase();
    return entries.map((e) => {
      const rawMeta = e.program as unknown as { id?: unknown; meta?: { label?: unknown } };
      const programId =
        typeof rawMeta.id === "string"
          ? rawMeta.id
          : typeof rawMeta.meta?.label === "string"
            ? rawMeta.meta.label
            : undefined;
      return {
        selector,
        programKey: e.programKey,
        programId,
        alias: sqlSourceTemplateVariantId(e.programKey),
      };
    });
  });
}

/** Canonical Live + Acceptance startup execution preflight & BatchProbe factory. */
export function createLiveStartupExecutionPreflight(input: {
  readonly rpcUrl: string;
  readonly chainId: bigint;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly executorRuntimeCode?: BotVmRuntimeCode;
  readonly rawExecutionEntry?: boolean;
  readonly scheduler: RethTransportScheduler;
  readonly simRejects: BlockScanSimRejectCache;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly getVerifiedHeader?: (source: CanonicalSource) => BlockScanObservedHeader | undefined;
}): StartupExecutionPreflight {
  const env = input.environment ?? process.env;
  const rawExecutionEntry =
    input.rawExecutionEntry ?? rawExecutionEntryEnabled(env.SEARCHER_BOTVM_RAW_ENTRY);
  return createBlockScanStartupExecutionPreflight({
    executor: input.executor,
    transactionOrigin: input.transactionOrigin,
    simRejects: input.simRejects,
    concurrency: LIVE_STARTUP_PREFLIGHT_CONCURRENCY,
    filterTargetReverts: resolveLiveStartupRevertFilter(env),
    simulateStandalone: createStartupNodeSimulation({
      rpcUrl: input.rpcUrl,
      chainId: input.chainId,
      executor: input.executor,
      transactionOrigin: input.transactionOrigin,
      executorRuntimeCode: input.executorRuntimeCode,
      rawExecutionEntry,
      scheduler: input.scheduler,
      getVerifiedHeader: input.getVerifiedHeader,
    }),
  });
}

/**
 * Single shared per-direction effective-mid quote & multi-variant credit selector
 * used identically by Live (`createBlockScanPriceRuntime`) and Acceptance (`warm()`).
 */
export async function quoteLiveEffectiveDirection(input: {
  readonly request: Parameters<EffectiveMidQuote>[0];
  readonly source: CanonicalSource;
  readonly maxInputPathHops: number;
  readonly entryTokens: ReadonlySet<string> | undefined;
  readonly quoteEdges: readonly TokenEdge[];
  readonly control: AdapterWorkControl;
  readonly executor: string;
  readonly steadyState?: boolean;
  readonly startupExecutionPreflight?: Partial<Pick<StartupExecutionPreflight, "quoteEffective">>;
  readonly sessions: ReturnType<typeof startupPriceSessions>;
  readonly strictQuotes: ReturnType<typeof createEffectiveQuoteSessions>;
  readonly multiCreditProgramAliases?: readonly MultiCreditProgramAlias[];
  readonly onResultKind?: (kind: "simulated" | "exact") => void;
}): Promise<Awaited<ReturnType<EffectiveMidQuote>>> {
  const { request, source, maxInputPathHops, control, sessions, strictQuotes } = input;
  const simulated = await input.startupExecutionPreflight?.quoteEffective?.({
    edge: request.edge,
    amountIn: request.amountIn,
    source,
    reference: request.reference,
    maxInputPathHops,
    entryTokens: input.entryTokens,
    edges: input.quoteEdges,
    control,
    prepareQuote: sessions.prepareInnerQuote,
    sessionFor: sessions.sessionFor,
    ...(request.lane === undefined ? {} : { lane: request.lane }),
    ...(input.steadyState ? { steadyState: true } : {}),
  });
  if (simulated !== undefined) {
    input.onResultKind?.("simulated");
    return simulated;
  }
  if (request.edge.executionVerification === "startup-simulation") {
    throw Object.assign(new Error("effective execution simulation unavailable"), {
      code: "CHAIN_AMOUNT_QUOTE_UNAVAILABLE",
    });
  }
  const quoteSession = strictQuotes.sessionFor(request.edge);
  const creditDebtBps =
    request.edge.edgeKind === "credit"
      ? quoteSession.creditDebtBpsCandidates({ edges: [request.edge] }).find((bps) => bps > 0n)
      : undefined;
  let quote: Awaited<ReturnType<typeof quoteSession.issueExact>> | undefined;
  if (request.edge.edgeKind === "credit" && creditDebtBps !== undefined) {
    const variants = quoteSession.executionVariantIds(request.edge);
    if (variants.length > 1) {
      const creditAliases = input.multiCreditProgramAliases ?? buildMultiCreditProgramAliases();
      const rawOwnedCreditEntries = quoteSession.ownsExecutionVariant
        ? creditAliases.filter((e) => quoteSession.ownsExecutionVariant(request.edge, e.alias))
        : [];
      const creditEdgeKey = blockScanEdgeKey(request.edge);
      const learnedCreditEntries =
        rawOwnedCreditEntries.length > 1 && creditEdgeKey.startsWith("candidate-edge:v1:")
          ? rawOwnedCreditEntries.filter((e) => {
              const learned = defaultProgramBindingStore.getEntry(e.selector, creditEdgeKey);
              return learned !== undefined && learned.programKey === e.programKey;
            })
          : [];
      const ownedCreditEntries =
        learnedCreditEntries.length === 1 ? learnedCreditEntries : rawOwnedCreditEntries;
      if (ownedCreditEntries.length === 1) {
        const sole = ownedCreditEntries[0]!;
        quote = await quoteSession.issueExact({
          ...request,
          variantId: sole.alias,
          creditDebtBps,
          executor: input.executor,
          runtimeEvidence: [],
          control,
        });
        quoteSession.confirmExecutionVariant(request.edge, sole.alias);
      } else if (ownedCreditEntries.length > 1) {
        const settled = await Promise.allSettled(
          ownedCreditEntries.map((entry) =>
            quoteSession.issueExact({
              ...request,
              variantId: entry.alias,
              creditDebtBps,
              executor: input.executor,
              runtimeEvidence: [],
              control,
            }),
          ),
        );
        let bestEntry: MultiCreditProgramAlias | undefined;
        let firstError: unknown;
        for (let i = 0; i < settled.length; i++) {
          const res = settled[i]!;
          if (res.status === "rejected" && res.reason instanceof RevmFatalError) {
            throw res.reason;
          }
          if (res.status === "fulfilled") {
            if (!quote || res.value.amountOut > quote.amountOut) {
              quote = res.value;
              bestEntry = ownedCreditEntries[i]!;
            }
          } else {
            firstError ??= res.reason;
          }
        }
        if (!quote) {
          throw firstError ?? new Error("credit effective quote failed across all variants");
        }
        if (bestEntry !== undefined) {
          quoteSession.confirmExecutionVariant(request.edge, bestEntry.alias);
          if (creditEdgeKey.startsWith("candidate-edge:v1:")) {
            defaultProgramBindingStore.bind(
              creditEdgeKey,
              bestEntry.programKey,
              bestEntry.programId,
              bestEntry.selector,
            );
          }
        }
      } else {
        const settled = await Promise.allSettled(
          variants.map((variantId) =>
            quoteSession.issueExact({
              ...request,
              variantId,
              creditDebtBps,
              executor: input.executor,
              runtimeEvidence: [],
              control,
            }),
          ),
        );
        let bestVariant: string | undefined;
        let firstError: unknown;
        for (let i = 0; i < settled.length; i++) {
          const res = settled[i]!;
          if (res.status === "rejected" && res.reason instanceof RevmFatalError) {
            throw res.reason;
          }
          if (res.status === "fulfilled") {
            if (!quote || res.value.amountOut > quote.amountOut) {
              quote = res.value;
              bestVariant = variants[i]!;
            }
          } else {
            firstError ??= res.reason;
          }
        }
        if (!quote) {
          throw firstError ?? new Error("credit effective quote failed across all variants");
        }
        if (bestVariant !== undefined) {
          quoteSession.confirmExecutionVariant(request.edge, bestVariant);
        }
      }
    }
  }
  quote ??= await quoteSession.issueExact({
    ...request,
    ...(creditDebtBps === undefined ? {} : { creditDebtBps }),
    executor: input.executor,
    runtimeEvidence: [],
    control,
  });
  const resolvedAmountIn =
    "amountIn" in quote && typeof quote.amountIn === "bigint"
      ? quote.amountIn
      : "collateralAmount" in quote && typeof quote.collateralAmount === "bigint"
        ? quote.collateralAmount
        : request.edge.edgeKind === "credit"
          ? request.amountIn
          : undefined;
  if (resolvedAmountIn === undefined) {
    throw new Error("effective quote lacks an input amount");
  }
  input.onResultKind?.("exact");
  return { ...quote, amountIn: resolvedAmountIn, pricingMethod: "exact" as const };
}

/** Canonical Live + Acceptance startup target-revert filter policy. */
export function resolveLiveStartupRevertFilter(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return startupRevertFilterEnabled(
    env.SEARCHER_BLOCKSCAN_STARTUP_REVERT_FILTER ?? (LIVE_STARTUP_REVERT_FILTER_DEFAULT ? "1" : "0"),
  );
}

/** Canonical Live SQL + Acceptance input-path hop limit. */
export function resolveLiveSqlInputPathHops(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  return resolveEffectiveInputPathHops({
    ...env,
    SEARCHER_EFFECTIVE_MAX_INPUT_PATH_HOPS:
      env.SEARCHER_EFFECTIVE_MAX_INPUT_PATH_HOPS ?? String(LIVE_SQL_MAX_INPUT_PATH_HOPS),
  });
}

/** Derive flash-loanable preparatory entry tokens identically in Live and Acceptance. */
export function resolveLiveFlashEntryTokens(
  fundingAssets: readonly Pick<StrictReadyFundingAsset, "asset">[],
  wethAddress = LIVE_WETH_ADDRESS,
): Set<string> {
  const weth = wethAddress.toLowerCase();
  if (fundingAssets.length === 0) return new Set<string>([weth]);
  return new Set<string>([
    weth,
    NATIVE_ETH_ENTRY_TOKEN,
    ...fundingAssets.map((f) => f.asset.toLowerCase()),
  ]);
}

/**
 * Reconstruct the exact prior `TokenEdge[]` graph shape matching an on-disk
 * `EffectiveMidSnapshot` / `EffectiveMidReplayState` so `restoreEffectiveMidReplayState`
 * verifies serialized lineage cleanly across incremental edge updates.
 */
export function buildPriorTokenEdgesForSnapshotRestore(
  snapshot: EffectiveMidSnapshot,
  replayState: EffectiveMidReplayState,
  edgeById: ReadonlyMap<string, SqlPriceEdge>,
  isCreditSelector: (selector: string) => boolean = (sel) =>
    sqlSelectorModules.get(sel.toLowerCase())?.definition.domain === "credit",
): TokenEdge[] {
  const allPathStepIds = new Set<string>();
  const simPathStepIds = new Set<string>();
  for (const ref of replayState.references) {
    for (const step of ref.path) {
      allPathStepIds.add(step.edgeId);
      if (
        step.executionVerification?.kind === "startup-simulation" ||
        step.pricingMethod === "startup-simulation"
      ) {
        simPathStepIds.add(step.edgeId);
      }
    }
  }
  const originRows = new Map<string, EffectiveMidRow>();
  for (const [key, rawOrigin] of replayState.poolOrigins ?? []) {
    originRows.set(key, rawOrigin);
  }
  const priorTokenEdges: TokenEdge[] = [];
  for (const [edgeId, row] of snapshot.rows) {
    const e = edgeById.get(edgeId);
    const originRow = originRows.get(edgeId);
    const hasSimProof =
      (row.status === "quoted" &&
        (row.executionVerification?.kind === "startup-simulation" ||
          row.pricingMethod === "startup-simulation")) ||
      (originRow?.status === "quoted" &&
        (originRow.executionVerification?.kind === "startup-simulation" ||
          originRow.pricingMethod === "startup-simulation"));
    const currentCredit = e ? isCreditSelector(e.selector) : false;
    const wasCredit = currentCredit && !hasSimProof && !allPathStepIds.has(edgeId);
    const needsSimVerification = hasSimProof || simPathStepIds.has(edgeId);
    priorTokenEdges.push({
      canonicalEdgeId: edgeId as CanonicalEdgeId,
      instanceKey: row.instanceKey,
      adapterId: e?.selector ?? "0x00000000",
      target: e?.poolAddress ?? NATIVE_ETH_ENTRY_TOKEN,
      stateResourceKey: e ? (e.poolId ?? e.poolAddress) : row.instanceKey,
      tokenIn: row.tokenIn,
      tokenOut: row.tokenOut,
      slotKind: wasCredit ? ("lend" as const) : ("swap" as const),
      edgeKind: wasCredit ? ("credit" as const) : ("swap" as const),
      leavesStandingPosition: wasCredit,
      ...(needsSimVerification ? { executionVerification: "startup-simulation" as const } : {}),
    });
  }
  return priorTokenEdges;
}

/**
 * Compute incremental price-refresh targets (`touchedStateKeys` & `requireFreshEdgeIds`)
 * using Live's exact non-credit full-spend producer eligibility rules.
 */
export function computeIncrementalPriceRefreshTargets(input: {
  readonly edges: readonly SqlPriceEdge[];
  readonly snapshot: EffectiveMidSnapshot;
  readonly changedSelectors: ReadonlySet<string>;
  readonly isEdgeExcluded?: (edge: SqlPriceEdge) => boolean;
}): {
  readonly touchedStateKeys: Set<string>;
  readonly requireFreshEdgeIds: Set<string>;
  readonly newEdgeCount: number;
  readonly recoveredPoisonedCount: number;
  readonly removedEdgeCount: number;
} {
  const edgeById = new Map(input.edges.map((e) => [e.candidateInstanceKey, e]));
  const quotedProducersByToken = new Map<string, Set<string>>();
  for (const e of input.edges) {
    const row = input.snapshot.rows.get(e.candidateInstanceKey);
    if (row?.status !== "quoted") continue;
    if (sqlSelectorModules.get(e.selector.toLowerCase())?.definition.domain === "credit") continue;
    if (row.amountSpent !== undefined && row.amountIn !== null && row.amountSpent < row.amountIn) continue;
    const out = e.tokenOut.toLowerCase();
    let producers = quotedProducersByToken.get(out);
    if (!producers) {
      producers = new Set<string>();
      quotedProducersByToken.set(out, producers);
    }
    producers.add((e.poolId ?? e.poolAddress).toLowerCase());
  }

  const touchedStateKeys = new Set<string>();
  const requireFreshEdgeIds = new Set<string>();
  let newEdgeCount = 0;
  let recoveredPoisonedCount = 0;

  for (const e of input.edges) {
    const isNewEdge = !input.snapshot.rows.has(e.candidateInstanceKey);
    const row = input.snapshot.rows.get(e.candidateInstanceKey);
    const isExcluded = input.isEdgeExcluded ? input.isEdgeExcluded(e) : false;
    const hasDisjointProducer = (() => {
      if (row?.status !== "missing-valuation") return false;
      const pk = (e.poolId ?? e.poolAddress).toLowerCase();
      const producers = quotedProducersByToken.get(e.tokenIn.toLowerCase());
      return Boolean(producers && [...producers].some((p) => p !== pk));
    })();
    const needsRecovery =
      !isExcluded &&
      ((row?.status === "quote-failed" && row.failureEvidence === undefined) || hasDisjointProducer);
    if (input.changedSelectors.has(e.selector.toLowerCase()) || isNewEdge || needsRecovery) {
      if (isNewEdge) newEdgeCount += 1;
      else if (needsRecovery && !input.changedSelectors.has(e.selector.toLowerCase())) {
        recoveredPoisonedCount += 1;
      }
      requireFreshEdgeIds.add(e.candidateInstanceKey);
      if (input.changedSelectors.has(e.selector.toLowerCase())) {
        touchedStateKeys.add((e.poolId ?? e.poolAddress).toLowerCase());
      }
    }
  }

  let removedEdgeCount = 0;
  for (const id of input.snapshot.rows.keys()) {
    if (!edgeById.has(id)) removedEdgeCount += 1;
  }

  return {
    touchedStateKeys,
    requireFreshEdgeIds,
    newEdgeCount,
    recoveredPoisonedCount,
    removedEdgeCount,
  };
}

export type HostSelectorAdmissionMode =
  | "sealed-live-pass"
  | "acceptance-all-adapted"
  | "replay-pinned-release"
  | "replay-explicit";

export interface HostSelectorScopeDescriptor {
  readonly hostKind: "live" | "dry-run" | "acceptance" | "replay" | "benchmark";
  readonly mode: HostSelectorAdmissionMode;
  readonly admitCandidateSelectors: boolean;
  readonly selectors: readonly string[];
  readonly scopeDigest: string;
}

/**
 * Resolves and enforces per-host selector admission scope:
 * - Live (`hostKind: "live"`) strictly rejects `admitCandidateSelectors: true` and uses ONLY
 *   the sealed PASS selector set active in the package.
 * - Acceptance (`hostKind: "acceptance"`) admits ALL adapted candidate selectors (including new,
 *   un-passed, and re-verifying families) with no prior PASS or Live package requirement.
 * - Replay (`hostKind: "replay"`) either pins the exact release selector set (`replay-pinned-release`,
 *   fail-closed when exact reproduction lacks original selector scope) or records an explicit
 *   workspace/custom scope (`replay-explicit`).
 */
export function resolveHostSelectorScope(input: {
  readonly hostKind: "live" | "dry-run" | "acceptance" | "replay" | "benchmark";
  readonly admitCandidateSelectors?: boolean;
  readonly activeSelectors: Iterable<string>;
  readonly pinnedReleaseSelectors?: Iterable<string> | null;
  readonly exactReproduction?: boolean;
}): HostSelectorScopeDescriptor {
  const admitCandidateSelectors = input.admitCandidateSelectors === true;
  if (input.hostKind === "live" && admitCandidateSelectors) {
    throw new Error("Live host forbids admitCandidateSelectors=true; Live may run ONLY sealed PASS selectors");
  }
  const normalizeSet = (items: Iterable<string>): string[] =>
    [...new Set([...items].map((s) => s.trim().toLowerCase()).filter((s) => /^0x[0-9a-f]{8}$/.test(s)))].sort();

  let mode: HostSelectorAdmissionMode;
  let selectors: string[];
  if (input.hostKind === "acceptance") {
    mode = "acceptance-all-adapted";
    selectors = normalizeSet(input.activeSelectors);
  } else if (input.hostKind === "live") {
    mode = "sealed-live-pass";
    selectors = normalizeSet(input.activeSelectors);
    assert(selectors.length > 0, "Live host requires >= 1 sealed PASS selector");
  } else if (input.hostKind === "replay") {
    if (input.pinnedReleaseSelectors != null) {
      mode = "replay-pinned-release";
      selectors = normalizeSet(input.pinnedReleaseSelectors);
      assert(
        selectors.length > 0,
        "Exact pinned release replay requires non-empty sealed selector set",
      );
    } else {
      if (input.exactReproduction) {
        throw new Error(
          "Exact historical reproduction requires pinned release selector scope; original release scope is missing",
        );
      }
      mode = "replay-explicit";
      selectors = normalizeSet(input.activeSelectors);
    }
  } else {
    mode = admitCandidateSelectors ? "acceptance-all-adapted" : "sealed-live-pass";
    selectors = normalizeSet(input.activeSelectors);
  }

  const scopeDigest = createHash("sha256")
    .update(JSON.stringify([mode, admitCandidateSelectors, selectors]))
    .digest("hex");

  return Object.freeze({
    hostKind: input.hostKind,
    mode,
    admitCandidateSelectors,
    selectors: Object.freeze(selectors),
    scopeDigest,
  });
}

export interface CrossScopeCacheReconciliationAudit {
  readonly ok: boolean;
  readonly reusedEdgeIds: readonly string[];
  readonly pendingCandidateEdgeIds: readonly string[];
  readonly excludedPriorEdgeIds: readonly string[];
  readonly leakedOutOfScopeEdgeIds: readonly string[];
}

/**
 * Verifies bidirectional cross-scope cache reconciliation invariants:
 * - Zero edges outside `admittedSelectors` may survive in `reconciledSnapshot.rows` (Live restoring
 *   from a superset Acceptance cache strictly excludes un-passed candidate selectors).
 * - Valid edges shared between `priorSnapshot` and `admittedEdges` are reusable without full re-quote.
 * - Admitted edges absent from `priorSnapshot` (e.g., new/un-passed candidates in Acceptance restoring
 *   from a Live subset cache) are explicitly surfaced in `pendingCandidateEdgeIds` for probing.
 */
export function auditCrossScopeCacheReconciliation(input: {
  readonly priorSnapshot: EffectiveMidSnapshot;
  readonly reconciledSnapshot: EffectiveMidSnapshot;
  readonly admittedEdges: readonly Pick<SqlPriceEdge, "candidateInstanceKey" | "selector">[];
  readonly admittedSelectors: ReadonlySet<string>;
  readonly allKnownEdgesById?: ReadonlyMap<string, Pick<SqlPriceEdge, "candidateInstanceKey" | "selector">>;
}): CrossScopeCacheReconciliationAudit {
  const admittedById = new Map<string, string>();
  for (const e of input.admittedEdges) {
    admittedById.set(e.candidateInstanceKey, e.selector.toLowerCase());
  }
  const leakedOutOfScopeEdgeIds: string[] = [];
  const reusedEdgeIds: string[] = [];
  for (const edgeId of input.reconciledSnapshot.rows.keys()) {
    const sel = admittedById.get(edgeId) ?? input.allKnownEdgesById?.get(edgeId)?.selector.toLowerCase();
    if (!admittedById.has(edgeId) || (sel !== undefined && !input.admittedSelectors.has(sel))) {
      leakedOutOfScopeEdgeIds.push(edgeId);
      continue;
    }
    if (input.priorSnapshot.rows.has(edgeId)) {
      reusedEdgeIds.push(edgeId);
    }
  }
  const pendingCandidateEdgeIds: string[] = [];
  for (const e of input.admittedEdges) {
    if (!input.admittedSelectors.has(e.selector.toLowerCase())) continue;
    if (!input.priorSnapshot.rows.has(e.candidateInstanceKey)) {
      pendingCandidateEdgeIds.push(e.candidateInstanceKey);
    }
  }
  const excludedPriorEdgeIds: string[] = [];
  for (const priorId of input.priorSnapshot.rows.keys()) {
    if (!admittedById.has(priorId)) {
      excludedPriorEdgeIds.push(priorId);
    }
  }
  return Object.freeze({
    ok: leakedOutOfScopeEdgeIds.length === 0,
    reusedEdgeIds: Object.freeze(reusedEdgeIds.sort()),
    pendingCandidateEdgeIds: Object.freeze(pendingCandidateEdgeIds.sort()),
    excludedPriorEdgeIds: Object.freeze(excludedPriorEdgeIds.sort()),
    leakedOutOfScopeEdgeIds: Object.freeze(leakedOutOfScopeEdgeIds.sort()),
  });
}
