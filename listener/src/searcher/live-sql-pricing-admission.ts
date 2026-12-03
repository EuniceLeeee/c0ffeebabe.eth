import { JsonRpcProvider } from "ethers";
import { loadBotVmRuntimeCode } from "../shared/executor/botvm-executor.js";
import {
  buildEffectiveMids,
  createEffectiveQuoteSessions,
  exportEffectiveMidReplayState,
  type EffectiveMidReplayState,
  type EffectiveMidRow,
  type EffectiveMidSnapshot,
} from "./blockscan-effective-mid.js";
import { BlockScanSimRejectCache } from "./blockscan-sim-reject-cache.js";
import { startupRevertFilterEnabled } from "./blockscan-startup-filter.js";
import {
  createBlockScanStartupExecutionPreflight,
  type StartupContinuationState,
} from "./blockscan-startup-execution-preflight.js";
import { createStartupNodeSimulation } from "./blockscan-startup-node-simulation.js";
import { NATIVE_ETH_ENTRY_TOKEN, resolveEffectiveInputPathHops } from "./effective-input-path-policy.js";
import { createNodeStrictSourceSimulation } from "./node-strict-source-simulation.js";
import { PinnedRethQuoteBackend } from "./pinned-reth-quote-backend.js";
import type { TokenEdge } from "./planner/token-graph.js";
import { RethTransportScheduler } from "./reth-transport-scheduler.js";
import { createNodeFundingCache } from "./simulator/node-input-funding.js";
import { buildSqlEdgeLiveProducer, sqlSelectorModules } from "./sql-edge-live-producer.js";
import type { SqlPriceEdge } from "./sql-edge-price-index.js";
import { createSqlSelectedAuthority } from "./sql-live-selected-authority.js";
import { prepareSqlSourceStartupInputs } from "./sql-startup-price-input.js";
import { startupPriceSessions } from "./sql-startup-price-sessions.js";
import { sqlSourceTemplateVariantId } from "./sql-trial-variant.js";
import { createStrictCentralAdapterRuntime } from "./strict-central-adapter-runtime.js";
import type { StrictReadyFundingAsset } from "./strict-production-runtime-session.js";
import type { CanonicalSource } from "./venues/adapter-request-program.js";
import type { CanonicalEdgeId } from "./venues/blockscan-state-capability.js";
import type { SelectorNativeExecutionDefinition } from "./venues/selector-native-definition.js";
import {
  SelectorProgramBindingStore,
  withProgramBindingStore,
} from "./venues/selector-program-bindings.js";
import { selectExecutionPrograms } from "./venues/selector-program-role.js";

export const LIVE_WETH_ADDRESS = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
export const LIVE_SQL_MAX_INPUT_PATH_HOPS = 6;
export const LIVE_STARTUP_REVERT_FILTER_DEFAULT = true;
export const LIVE_PRICE_TRANSPORT_CAPACITY = 48;
export const LIVE_PRICE_PRODUCER_RESERVED = 4;
export const LIVE_FIXED_WETH_REFERENCE_INPUT = 20_000_000_000_000_000n;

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

/**
 * Shared Live SQL cold/incremental effective-mid builder.
 * Uses Live's exact `prepareSqlSourceStartupInputs`, `buildSqlEdgeLiveProducer`,
 * `createBlockScanStartupExecutionPreflight`, `createSqlSelectedAuthority`,
 * `startupPriceSessions`, and `buildEffectiveMids` without any test-side forks.
 */
export async function buildLiveSqlEffectiveMidSnapshot(input: {
  readonly edges: readonly SqlPriceEdge[];
  readonly fundingAssets: readonly StrictReadyFundingAsset[];
  readonly fundingTableSha256: string;
  readonly swapTableSha256: string;
  readonly source: CanonicalSource;
  readonly rpcUrl: string;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly previousSnapshot?: EffectiveMidSnapshot;
  readonly previousPreflightContinuation?: StartupContinuationState;
  readonly touchedStateKeys?: ReadonlySet<string>;
  readonly requireFreshEdgeIds?: ReadonlySet<string>;
  readonly changedSelectors?: ReadonlySet<string>;
  readonly selectorDefinitions: ReadonlyMap<string, SelectorNativeExecutionDefinition>;
  readonly programBindings: SelectorProgramBindingStore;
  readonly admitCandidateSelectors?: boolean;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly logPrefix?: string;
}): Promise<{
  readonly snapshot: EffectiveMidSnapshot;
  readonly replayState: EffectiveMidReplayState;
  readonly preflightContinuation: StartupContinuationState;
}> {
  const env = input.environment ?? process.env;
  const logTag = input.logPrefix ?? "[live-sql/prices]";
  return withProgramBindingStore(input.programBindings, () =>
    input.programBindings.withDeferredFlush(async () => {
      const provider = new JsonRpcProvider(input.rpcUrl);
      const transportCapEnv = Number(env.MEV_ACCEPTANCE_PRICE_TRANSPORT_CONCURRENCY ?? "");
      const transportCapacity =
        Number.isInteger(transportCapEnv) && transportCapEnv >= 8
          ? transportCapEnv
          : LIVE_PRICE_TRANSPORT_CAPACITY;
      const scheduler = new RethTransportScheduler({
        capacity: transportCapacity,
        producerReserved: Math.min(LIVE_PRICE_PRODUCER_RESERVED, transportCapacity - 1),
        maxRetriesAtOne: 20,
        maxRetryDelayMs: 8_000,
      });
      const simRejects = new BlockScanSimRejectCache();
      const filterTargetReverts = resolveLiveStartupRevertFilter(env);
      const maxInputPathHops = resolveLiveSqlInputPathHops(env);
      const abort = new AbortController();
      const buildDeadlineAtMs = Date.now() + 2 * 60 * 60_000;
      const effectiveControl = { signal: abort.signal, deadlineAtMs: buildDeadlineAtMs };
      const quoteBackend = new PinnedRethQuoteBackend(input.rpcUrl, input.source.hash, {
        signal: abort.signal,
        deadlineAtMs: buildDeadlineAtMs,
        transportLane: "producer-bulk",
        scopeLabel: "live-sql-effective-mid",
        allowSingleCallFallback: false,
        maxBatchSize: 64,
        maxConcurrentBatches: 16,
        retryRpcThrottle: true,
        transportScheduler: scheduler,
      });
      const flashEntryTokens = resolveLiveFlashEntryTokens(input.fundingAssets, LIVE_WETH_ADDRESS);
      try {
        const { trials, markets, materialized, unavailable } = await prepareSqlSourceStartupInputs({
          edges: input.edges,
          source: input.source,
          executor: input.executor,
          transactionOrigin: input.transactionOrigin,
          signal: abort.signal,
          concurrency: transportCapacity * 32,
          admitCandidateSelectors: input.admitCandidateSelectors,
        });
        console.error(
          `${logTag} Nominated ${markets.size} candidate directions (unavailable=${unavailable.length}, maxHops=${maxInputPathHops}, filterTargetReverts=${filterTargetReverts}, ethSimulateConcurrency=${transportCapacity})`,
        );
        const producer = buildSqlEdgeLiveProducer({
          source: input.source,
          edges: input.edges,
          swapTableSha256: input.swapTableSha256,
          fundingAssets: input.fundingAssets,
          fundingTableSha256: input.fundingTableSha256,
          currentHead: input.source.number,
          materialized,
          unavailable,
          trialMarkets: markets,
          admitCandidateSelectors: input.admitCandidateSelectors,
        });
        const frozenGraph = Object.freeze([...producer.graph]);
        const botVmRuntimeCode = loadBotVmRuntimeCode(input.transactionOrigin);
        const simulateStandalone = createStartupNodeSimulation({
          rpcUrl: input.rpcUrl,
          chainId: 1n,
          executor: input.executor,
          transactionOrigin: input.transactionOrigin,
          executorRuntimeCode: botVmRuntimeCode,
          scheduler,
          requestsPerSecond: 200,
        });
        const preflight = createBlockScanStartupExecutionPreflight({
          executor: input.executor,
          transactionOrigin: input.transactionOrigin,
          simRejects,
          concurrency: 64,
          filterTargetReverts,
          simulateStandalone,
        });
        if (input.previousSnapshot !== undefined && input.previousPreflightContinuation !== undefined) {
          try {
            preflight.restoreContinuation(input.previousPreflightContinuation);
          } catch {
            // Ignore stale or incompatible preflight cache and fall back to fresh verification
          }
        }
        const edgeByIdForQuote = new Map(input.edges.map((e) => [e.candidateInstanceKey, e]));
        const creditFundingCache = createNodeFundingCache();
        const creditSimulator = createNodeStrictSourceSimulation({
          identity: { source: input.source, chainId: 1, rpcUrl: input.rpcUrl },
          control: effectiveControl,
          executionGasLimit: 0x1000000,
          timeoutMs: 180_000,
          scheduler,
          executor: input.executor,
          executorRuntimeCode: botVmRuntimeCode,
          allowExecutorCodeOverride: true,
          simulationMethod: "eth_simulateV1",
          tracePolicy: "forbid",
          fundingCache: creditFundingCache,
          onFatal() {},
        });
        try {
          const execId = {
            chainId: 1,
            executor: input.executor,
            transactionOrigin: input.transactionOrigin,
          };
          const selectedAuthority = createSqlSelectedAuthority({
            edges: input.edges,
            fundingAssets: input.fundingAssets,
            swapTableSha256: input.swapTableSha256,
            fundingTableSha256: input.fundingTableSha256,
            executionIdentity: execId,
            rpcUrl: input.rpcUrl,
            scheduler,
            signal: abort.signal,
            candidateMarkets: markets,
            creditSimulator: creditSimulator.transport,
            admitCandidateSelectors: input.admitCandidateSelectors,
          });
          const strictQuotes = createEffectiveQuoteSessions(async (requiredEdgeIds) => {
            const root = await selectedAuthority({
              purpose: "startup-price",
              source: input.source,
              requiredEdgeIds,
              simulationTransport: creditSimulator.transport,
            });
            return (root ?? producer.runtimeRoot).createSession({
              source: input.source,
              kind: "exact",
              requiredEdgeIds,
              fundingAssets: [],
              runtime: createStrictCentralAdapterRuntime({
                ...execId,
                generationFence: { assertCurrent() {} },
                exactCallBackend: quoteBackend,
                transportScheduler: scheduler,
                simulator: creditSimulator.transport,
                provider: {
                  getCode: (addr) => provider.getCode(addr, input.source.number),
                  getStorage: (addr, slot) => provider.getStorage(addr, slot, input.source.number),
                  call: (tx) => provider.call({ to: tx.to, data: tx.data, blockTag: input.source.number }),
                },
              }),
            });
          });
          const sessions = startupPriceSessions({
            source: input.source,
            executor: input.executor,
            trials,
            strict: strictQuotes,
          });

          const buildSnapshotPass = (
            prev: EffectiveMidSnapshot | undefined,
            touched: ReadonlySet<string> | undefined,
          ) => {
            let poolDisabledEdgeIds: Set<string> | undefined;
            for (const edge of frozenGraph) {
              if (simRejects.hasPool(edge)) {
                poolDisabledEdgeIds ??= new Set();
                poolDisabledEdgeIds.add(String(edge.canonicalEdgeId));
              }
            }
            let effectiveTouched: ReadonlySet<string> | undefined = touched;
            const isFirstIncrementalPass = prev !== undefined && prev === input.previousSnapshot;
            if (
              touched !== undefined &&
              isFirstIncrementalPass &&
              (input.changedSelectors?.size ?? 0) > 0
            ) {
              const expanded = new Set<string>(touched);
              for (const edge of frozenGraph) {
                if (input.changedSelectors?.has(edge.adapterId.toLowerCase())) {
                  expanded.add((edge.stateResourceKey ?? edge.target).toLowerCase());
                }
              }
              effectiveTouched = expanded;
            }
            return buildEffectiveMids({
              pricing: {
                sourceBlock: input.source.number,
                sourceBlockHash: input.source.hash,
                generation: input.source.generation,
                graph: { edges: frozenGraph },
                coverage: { resolvedEdgeKeys: frozenGraph.map((e) => String(e.canonicalEdgeId)) },
                mids: new Map(),
                pricingStateKeyByEdgeKey: new Map(
                  frozenGraph.map((e) => [String(e.canonicalEdgeId), e.stateResourceKey ?? e.target]),
                ),
              },
              previous: prev,
              touchedStateKeys: effectiveTouched,
              ...(isFirstIncrementalPass && (input.requireFreshEdgeIds?.size ?? 0) > 0
                ? { requireFreshEdgeIds: input.requireFreshEdgeIds }
                : {}),
              disabledEdgeIds: poolDisabledEdgeIds,
              weth: LIVE_WETH_ADDRESS,
              entryTokens: flashEntryTokens,
              fixedWethInput: LIVE_FIXED_WETH_REFERENCE_INPUT,
              maxInputPathHops,
              gasCostWei: null,
              enumerationSpreadBps: 0,
              control: effectiveControl,
              concurrency: 512,
              onProgress:
                prev !== undefined
                  ? undefined
                  : (progress) => {
                      console.error(`${logTag}-progress ${JSON.stringify(progress)}`);
                    },
              prepareQuote: sessions.prepareQuote,
              quote: async (req) => {
                const callControl = {
                  signal: req.control?.signal ?? abort.signal,
                  deadlineAtMs: req.control?.deadlineAtMs ?? Math.min(buildDeadlineAtMs, Date.now() + 600_000),
                };
                const quoted = req.edge.leavesStandingPosition
                  ? undefined
                  : await preflight.quoteEffective({
                      ...req,
                      entryTokens: flashEntryTokens,
                      control: callControl,
                      edges: frozenGraph,
                      prepareQuote: sessions.prepareQuote,
                      sessionFor: sessions.sessionFor,
                    });
                if (quoted !== undefined) return quoted;
                if (req.edge.executionVerification === "startup-simulation") {
                  throw Object.assign(new Error("effective execution simulation unavailable"), {
                    code: "CHAIN_AMOUNT_QUOTE_UNAVAILABLE",
                  });
                }
                const quoteSession = strictQuotes.sessionFor(req.edge);
                const creditDebtBps =
                  req.edge.edgeKind === "credit"
                    ? quoteSession.creditDebtBpsCandidates({ edges: [req.edge] }).find((bps) => bps > 0n)
                    : undefined;
                let exactQuote: Awaited<ReturnType<typeof quoteSession.issueExact>> | undefined;
                if (req.edge.edgeKind === "credit" && creditDebtBps !== undefined) {
                  const edgeIdStr = String(req.edge.canonicalEdgeId);
                  const sqlEdge = edgeByIdForQuote.get(edgeIdStr);
                  const sel = sqlEdge?.selector.toLowerCase();
                  const def = sel ? input.selectorDefinitions.get(sel) : undefined;
                  const execEntries = def ? selectExecutionPrograms(def) : [];
                  const ownedEntries = execEntries.filter((entry) =>
                    quoteSession.ownsExecutionVariant(req.edge, sqlSourceTemplateVariantId(entry.programKey)),
                  );
                  const variants = quoteSession.executionVariantIds(req.edge);
                  if (ownedEntries.length > 0) {
                    let bestEntry: (typeof ownedEntries)[number] | undefined;
                    let bestVariant: string | undefined;
                    let firstError: unknown;
                    for (const entry of ownedEntries) {
                      const aliasVariantId = sqlSourceTemplateVariantId(entry.programKey);
                      try {
                        const cand = await quoteSession.issueExact({
                          ...req,
                          variantId: aliasVariantId,
                          creditDebtBps,
                          executor: input.executor,
                          runtimeEvidence: [],
                          control: callControl,
                        });
                        if (!exactQuote || cand.amountOut > exactQuote.amountOut) {
                          exactQuote = cand;
                          bestEntry = entry;
                          bestVariant = aliasVariantId;
                        }
                      } catch (err) {
                        firstError ??= err;
                      }
                    }
                    if (!exactQuote) {
                      throw firstError ?? new Error("credit effective quote failed across all variants");
                    }
                    if (bestVariant !== undefined) quoteSession.confirmExecutionVariant(req.edge, bestVariant);
                    if (bestEntry && sel && execEntries.length > 1) {
                      input.programBindings.bind(
                        edgeIdStr,
                        bestEntry.programKey,
                        String((bestEntry.program as { readonly id?: string }).id ?? bestEntry.programKey),
                        sel,
                      );
                    }
                  } else if (variants.length > 1) {
                    let bestVariant: string | undefined;
                    let firstError: unknown;
                    for (const variantId of variants) {
                      try {
                        const cand = await quoteSession.issueExact({
                          ...req,
                          variantId,
                          creditDebtBps,
                          executor: input.executor,
                          runtimeEvidence: [],
                          control: callControl,
                        });
                        if (!exactQuote || cand.amountOut > exactQuote.amountOut) {
                          exactQuote = cand;
                          bestVariant = variantId;
                        }
                      } catch (err) {
                        firstError ??= err;
                      }
                    }
                    if (!exactQuote) {
                      throw firstError ?? new Error("credit effective quote failed across all variants");
                    }
                    if (bestVariant !== undefined) quoteSession.confirmExecutionVariant(req.edge, bestVariant);
                  }
                }
                exactQuote ??= await quoteSession.issueExact({
                  ...req,
                  ...(creditDebtBps === undefined ? {} : { creditDebtBps }),
                  executor: input.executor,
                  runtimeEvidence: [],
                  control: callControl,
                });
                const resolvedAmountIn =
                  "amountIn" in exactQuote && typeof exactQuote.amountIn === "bigint"
                    ? exactQuote.amountIn
                    : req.edge.edgeKind === "credit"
                      ? req.amountIn
                      : undefined;
                if (resolvedAmountIn === undefined) throw new Error("effective quote lacks an input amount");
                return { ...exactQuote, amountIn: resolvedAmountIn, pricingMethod: "exact" as const };
              },
            });
          };

          let snapshot = await buildSnapshotPass(input.previousSnapshot, input.touchedStateKeys);
          if (
            await preflight.run({
              effective: snapshot,
              edges: frozenGraph,
              control: effectiveControl,
              prepareQuote: sessions.prepareQuote,
              sessionFor: sessions.sessionFor,
            })
          ) {
            snapshot = await buildSnapshotPass(snapshot, new Set());
          }
          const replayState = exportEffectiveMidReplayState(snapshot);
          return {
            snapshot,
            replayState,
            preflightContinuation: preflight.exportContinuation(),
          };
        } finally {
          await creditSimulator.closeAndDrain().catch(() => {});
        }
      } finally {
        abort.abort();
        await quoteBackend.closeAndDrain().catch(() => {});
        provider.destroy();
      }
    }),
  );
}

/**
 * Shared Live SQL edge materialization & quote-session builder for on-chain funnel classification,
 * ensuring Stage B/C target & prefix leg compilation uses 100% Live's nomination and authority logic.
 */
export async function createLiveSqlMaterializationSession(input: {
  readonly edges: readonly SqlPriceEdge[];
  readonly fundingAssets: readonly StrictReadyFundingAsset[];
  readonly fundingTableSha256: string;
  readonly swapTableSha256?: string;
  readonly source: CanonicalSource;
  readonly rpcUrl: string;
  readonly executor: string;
  readonly transactionOrigin: string;
  readonly rpcConcurrency?: number;
  readonly signal?: AbortSignal;
  readonly admitCandidateSelectors?: boolean;
  readonly providerRead: {
    getCode: (addr: string) => Promise<string>;
    getStorage: (addr: string, slot: string) => Promise<string>;
    call: (tx: { to: string; data: string }) => Promise<string>;
  };
}) {
  const authSignal = input.signal ?? new AbortController().signal;
  const execId = {
    chainId: 1,
    executor: input.executor.toLowerCase(),
    transactionOrigin: input.transactionOrigin.toLowerCase(),
  };
  const swapSha = input.swapTableSha256 ?? "a".repeat(64);
  const prep = await prepareSqlSourceStartupInputs({
    edges: input.edges,
    source: input.source,
    executor: execId.executor,
    transactionOrigin: execId.transactionOrigin,
    signal: authSignal,
    concurrency: 64,
    admitCandidateSelectors: input.admitCandidateSelectors,
  });
  const prod = buildSqlEdgeLiveProducer({
    source: input.source,
    edges: input.edges,
    swapTableSha256: swapSha,
    fundingAssets: input.fundingAssets,
    fundingTableSha256: input.fundingTableSha256,
    currentHead: input.source.number,
    materialized: prep.materialized,
    unavailable: prep.unavailable,
    trialMarkets: prep.markets,
    admitCandidateSelectors: input.admitCandidateSelectors,
  });
  const scheduler = new RethTransportScheduler({
    capacity: Math.max(2, input.rpcConcurrency ?? 16),
    producerReserved: 1,
  });
  const hasCredit = input.edges.some(
    (e) => sqlSelectorModules.get(e.selector.toLowerCase())?.definition.domain === "credit",
  );
  const exactBackend = new PinnedRethQuoteBackend(input.rpcUrl, input.source.hash, {
    transportScheduler: scheduler,
    transportLane: "producer-bulk",
    allowSingleCallFallback: false,
    maxBatchSize: 64,
    maxConcurrentBatches: 16,
    retryRpcThrottle: true,
  });
  const creditSimulator = hasCredit
    ? createNodeStrictSourceSimulation({
        identity: { source: input.source, chainId: 1, rpcUrl: input.rpcUrl },
        control: { signal: authSignal },
        executionGasLimit: 0x1000000,
        timeoutMs: 30_000,
        scheduler,
        executor: execId.executor,
        executorRuntimeCode: loadBotVmRuntimeCode(execId.transactionOrigin),
        allowExecutorCodeOverride: true,
        simulationMethod: "eth_simulateV1",
        tracePolicy: "forbid",
        fundingCache: createNodeFundingCache(),
        onFatal() {},
      })
    : undefined;
  const selectedAuthority = createSqlSelectedAuthority({
    edges: input.edges,
    fundingAssets: input.fundingAssets,
    swapTableSha256: swapSha,
    fundingTableSha256: input.fundingTableSha256,
    executionIdentity: execId,
    rpcUrl: input.rpcUrl,
    scheduler,
    signal: authSignal,
    candidateMarkets: prep.markets,
    admitCandidateSelectors: input.admitCandidateSelectors,
    ...(creditSimulator ? { creditSimulator: creditSimulator.transport } : {}),
  });
  const strictQuotes = createEffectiveQuoteSessions(async (requiredEdgeIds) => {
    const root = await selectedAuthority({
      purpose: "startup-price",
      source: input.source,
      requiredEdgeIds,
      ...(creditSimulator ? { simulationTransport: creditSimulator.transport } : {}),
    });
    return (root ?? prod.runtimeRoot).createSession({
      source: input.source,
      kind: "exact",
      requiredEdgeIds,
      fundingAssets: [],
      runtime: createStrictCentralAdapterRuntime({
        ...execId,
        generationFence: { assertCurrent() {} },
        exactCallBackend: exactBackend,
        transportScheduler: scheduler,
        ...(creditSimulator ? { simulator: creditSimulator.transport } : {}),
        provider: input.providerRead,
      }),
    });
  });
  const sessions = startupPriceSessions({
    source: input.source,
    executor: execId.executor,
    trials: prep.trials,
    strict: strictQuotes,
  });
  return {
    unavailable: prep.unavailable,
    graph: prod.graph,
    strictQuotes,
    sessions,
    async close(): Promise<void> {
      await creditSimulator?.closeAndDrain().catch(() => {});
      await exactBackend.closeAndDrain().catch(() => {});
    },
  };
}
