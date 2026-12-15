import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { normalizeStateResourceKeys } from "./venues/route-state-resources.js";
import { beginPricingPhaseDiagnostics, type PricingPhaseStatus } from "./state-latency-diagnostics.js";
import { isVerifiedReorgActivity, revalidateReorgActivityTarget, type VerifiedReorgActivity } from "./blockscan-reorg-activity.js";
import {
  FlashFundingSnapshot,
  type AdapterRuntimePrepareResult,
  type AdapterRuntimePrepareTiming,
  type AdapterRuntimeSnapshot,
  type CurrentNExactExecutionContextResult,
  type FlashFundingCoverage,
  type FlashFundingFreshnessProof,
  type PrepareAdapterRuntimeInput,
  type PrepareCurrentNExactExecutionContextInput,
} from "./adapter-runtime-coordinator.js";
import type { CurrentSourceRuntimeCoordinator } from
  "./blockscan-runtime-loop.js";
import type {
  BlockScanStateCoverage,
  BlockScanStatePrepareResult,
  BlockScanStateSnapshot,
} from "./blockscan-state-coordinator.js";
import type {
  StrictFundingRuntimeProjection,
  StrictProductionRuntimeSession,
  StrictReadyPricingIndex,
} from
  "./strict-production-runtime-session.js";
import { strictReadyGraphContractFingerprint } from
  "./strict-production-runtime-session.js";
import type { CanonicalSource } from
  "./venues/adapter-request-program.js";
import {
  blockScanEdgeKey,
  exactSetHash,
  type StateKeyCoverage,
  type VerifiedGraphView,
} from "./venues/blockscan-state-capability.js";
import type { RouteVenueMid } from "./venues/mid-readers.js";
import type { StateBackend } from "../shared/state/state-backend.js";
import type { PinnedRethQuoteBackend } from "./pinned-reth-quote-backend.js";
import type { AdapterWorkControl } from "./adapter-work-intent.js";
import { effectiveHistoricalRankingHint, effectiveMidRowCarried, effectiveNativeChangesSince, effectiveRowExecutionVerified, exportEffectiveMidReplayState,
  reconcileEffectiveMidSnapshotToReady, restoreEffectiveMidReplayState,
  type EffectiveMidReplayState, type EffectiveMidSnapshot } from "./blockscan-effective-mid.js";
import { edgeInstanceKey } from "./venues/route-instance-identity.js";
import type { StrictSimulationTransport } from "./strict-central-adapter-runtime.js";
import { deltaMap, scannerConsumesEdge } from "./blockscan-pricing-delta.js";
import type { AdapterFamilyExactQuoteCache } from "./adapter-family-exact-quote-cache.js";

export type EffectiveFailureDisableMode = "startup-only" | "always" | "off";

export function resolveEffectiveFailureDisableMode(
  raw = process.env.SEARCHER_EFFECTIVE_FAILURE_DISABLE_MODE,
): EffectiveFailureDisableMode {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized || normalized === "startup-only") return "startup-only";
  if (normalized === "always") return "always";
  if (normalized === "off" || normalized === "0" || normalized === "false") return "off";
  throw new Error(
    `invalid SEARCHER_EFFECTIVE_FAILURE_DISABLE_MODE=${JSON.stringify(raw)} (expected "startup-only" | "always" | "off")`,
  );
}

function isEffectiveQuoteFailureStatus(status: string): boolean {
  return status === "quote-failed" || status === "no-output" || status === "unsupported";
}

export type StrictSessionPurpose =
  | "coarse-pricing"
  | "startup-price"
  | "source-n-runtime"
  | "exact-execution";

export interface StrictSessionRequest {
  readonly purpose: StrictSessionPurpose;
  readonly source: CanonicalSource;
  /** Source-owned transport, forwarded unchanged; not a per-session daemon. */
  readonly simulationTransport?: StrictSimulationTransport;
  readonly control?: {
    readonly deadlineAtMs?: number;
    readonly signal?: AbortSignal;
  };
  /** Explicit on every call; coarse-pricing must pass an empty array. */
  readonly fundingAssets: readonly string[];
  readonly touchedPools?: ReadonlySet<string>;
  readonly exactCallBackend?: Pick<StateBackend, "call">;
  readonly pricingCallBackend?: Pick<StateBackend, "call">;
  /** Same-pass successful reads only; misses keep the ordinary provider path. */
  readonly pricingCallCache?: Pick<PinnedRethQuoteBackend, "callCached">;
  /** Exact closure, or an explicit coarse-pricing scope for Ready membership changes. */
  readonly requiredEdgeIds?: ReadonlySet<string>;
}

export type StrictSessionProvider = (
  request: StrictSessionRequest,
) => Promise<StrictProductionRuntimeSession>;

/**
 * A critical-call view and the backend it was derived from are the same logical
 * pricing backend: the view only owns a separate pending queue on the same
 * transport, source, cancellation and retry policy. Compare through the owner
 * chain so passing the view to funding and the owner to the pass is not a
 * mismatch.
 */
function samePricingBackend(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  const root = (value: unknown): unknown => {
    let current = value;
    for (let depth = 0; depth < 8; depth += 1) {
      if (current === undefined || current === null) return current;
      const owner = (current as { quoteBackendOwner?: () => unknown }).quoteBackendOwner;
      if (typeof owner !== "function") return current;
      const next = owner.call(current);
      if (next === undefined || next === current) return current;
      current = next;
    }
    return current;
  };
  return root(left) === root(right);
}

/** Pass-owned work handle; Funding projection/authority is not caller supplied. */
export interface StrictFundingPreparation {
  settle(): Promise<void>;
}

export type StrictFundingPreparationInput = Pick<PrepareAdapterRuntimeInput,
  "graph" | "fundingTokens" | "deadlineAtMs" |
  "preparationSettleDeadlineAtMs" | "signal" | "pricingCallBackend" | "simulationTransport"
>;

export interface PrepareStrictRuntimeInput extends PrepareAdapterRuntimeInput {
  readonly fundingPreparation?: StrictFundingPreparation;
  readonly canonicalActivity?: StrictCanonicalActivityProof;
  /**
   * Source-owned canonical recheck for a resumed startup. Cached eth_call bytes
   * do not perform a new requireCanonical check. The callback must obey this
   * request's work controls; it supplies no pricing or execution authority.
   */
  readonly validateBeforePublish?: () => Promise<void>;
}

const EMPTY_FUNDING_ASSETS: readonly string[] = Object.freeze([]);

export interface StrictCanonicalActivityProof {
  readonly source: CanonicalSource;
  readonly parentHash?: string;
  /** Present only after the activity reader verified every canonical transition
   * from this published source through source; never a target-only touched set. */
  readonly previousSource?: { readonly number: number; readonly hash: string };
  /** Separate, complete old+new branch proof; never a naked forward range. */
  readonly reorg?: VerifiedReorgActivity;
  readonly touchedStateKeys: ReadonlySet<string>;
  readonly complete: true;
}

export type StrictPricingPublication =
  | {
      readonly kind: "baseline";
      readonly graphFingerprint: string;
      readonly snapshot: BlockScanStateSnapshot;
    }
  | {
      readonly kind: "delta";
      readonly graphFingerprint: string;
      readonly previousGeneration: number;
      readonly previousSourceBlock: number;
      readonly previousSourceBlockHash: string;
      readonly updates: readonly (readonly [string, RouteVenueMid])[];
      readonly removals: readonly string[];
      readonly snapshot: BlockScanStateSnapshot;
    };

export interface HistoricalPricingBaseline {
  readonly version: 1;
  readonly raw: BlockScanStateSnapshot;
  readonly pricing: BlockScanStateSnapshot;
  readonly lineage: EffectiveMidReplayState;
  readonly disabledInstances: readonly string[];
}

interface StrictPricingBuildResult {
  readonly snapshot: BlockScanStateSnapshot;
  readonly publication: StrictPricingPublication;
  /** Installed only by the successful atomic publication, never by a draft. */
  readonly rawBasis?: BlockScanStateSnapshot;
}

interface EffectiveCoverageKeySet {
  readonly keys: readonly string[];
  readonly hash: string;
}
type EffectiveCoverageKeyCache = Partial<Record<
  "expected" | "scanner" | "resolved" | "unavailable" | "unresolved" | "refreshed" | "carried",
  EffectiveCoverageKeySet
>>;

/** Content reuse only: no source, row validity, ownership or exclusion decision
 * is cached. All inputs here are freshly assembled primitive key arrays. */
function effectiveCoverageKeys(cache: EffectiveCoverageKeyCache, kind: keyof EffectiveCoverageKeyCache,
  keys: string[],
): EffectiveCoverageKeySet {
  const old = cache[kind];
  if (old && keys.length === old.keys.length && keys.every((key, i) => key === old.keys[i])) return old;
  return cache[kind] = { keys: Object.freeze(keys), hash: exactSetHash(keys) };
}

const publishedAtomicRuntimeSnapshots = new WeakSet<AdapterRuntimeSnapshot>();
export function isTrustedPublishedAtomicRuntimeSnapshot(snapshot: AdapterRuntimeSnapshot): boolean {
  return publishedAtomicRuntimeSnapshots.has(snapshot);
}

const provenImmutableFamilyMaps = new WeakSet<ReadonlyMap<string, string>>();
function sealImmutableStringMap(source: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  if (provenImmutableFamilyMaps.has(source)) return source;
  const copy = new Map(source);
  const reject = () => { throw new Error("immutable pricing map is readonly"); };
  Object.defineProperties(copy, {
    set: { value: reject },
    delete: { value: reject },
    clear: { value: reject },
  });
  Object.freeze(copy);
  provenImmutableFamilyMaps.add(copy);
  return copy;
}

const COVERAGE_OVERLAY_COMPACT = 4096;
class CoverageOverlayMap<K, V> implements ReadonlyMap<K, V> {
  readonly #base: ReadonlyMap<K, V>;
  readonly #sets: ReadonlyMap<K, V>;
  readonly size: number;

  private constructor(base: ReadonlyMap<K, V>, sets: ReadonlyMap<K, V>, size: number) {
    this.#base = base;
    this.#sets = sets;
    this.size = size;
    Object.freeze(this);
  }

  static apply<K, V>(prior: ReadonlyMap<K, V>, updates: readonly (readonly [K, V])[]): ReadonlyMap<K, V> {
    if (updates.length === 0) return prior;
    const base = prior instanceof CoverageOverlayMap ? prior.#base : prior;
    const nextSets = new Map<K, V>(prior instanceof CoverageOverlayMap ? prior.#sets : undefined);
    let nextSize = prior.size;
    for (let i = 0; i < updates.length; i++) {
      const [k, v] = updates[i]!;
      const existed = nextSets.has(k) || base.has(k);
      if (base.get(k) === v && base.has(k)) nextSets.delete(k);
      else nextSets.set(k, v);
      if (!existed) nextSize++;
    }
    if (nextSets.size > COVERAGE_OVERLAY_COMPACT) {
      const flat = new Map(base);
      for (const [k, v] of nextSets) flat.set(k, v);
      return new CoverageOverlayMap(flat, new Map(), flat.size);
    }
    return new CoverageOverlayMap(base, nextSets, nextSize);
  }

  has(key: K): boolean {
    return this.#sets.has(key) || this.#base.has(key);
  }

  get(key: K): V | undefined {
    return this.#sets.has(key) ? this.#sets.get(key) : this.#base.get(key);
  }

  *entries(): MapIterator<[K, V]> {
    for (const [k, v] of this.#base) {
      yield [k, this.#sets.has(k) ? this.#sets.get(k)! : v];
    }
    for (const [k, v] of this.#sets) {
      if (!this.#base.has(k)) yield [k, v];
    }
  }

  *keys(): MapIterator<K> {
    for (const [k] of this.entries()) yield k;
  }

  *values(): MapIterator<V> {
    for (const [, v] of this.entries()) yield v;
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries();
  }

  forEach(callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void {
    for (const [k, v] of this.entries()) callbackfn.call(thisArg, v, k, this);
  }
}

interface EffectiveInstanceIndex {
  readonly graphFingerprint: string;
  readonly familyMapRef?: ReadonlyMap<string, string>;
  readonly bindings: readonly { readonly edgeId: string; readonly familyId: string | undefined }[];
  readonly groups: ReadonlyMap<string, readonly string[]>;
  readonly groupKeyByEdgeId: ReadonlyMap<string, string>;
  disabledCount: number;
  disabledEdges: ReadonlySet<string>;
}

type StrictPricingProvenance =
  | "refreshed"
  | "carried"
  | "unavailable"
  | "unresolved";

/**
 * Atomic producer snapshot built only from one current-source strict session.
 * It intentionally implements the temporary scanner result shape while
 * owning no legacy registry, StateInstance compiler, cache or fallback.
 */
export class StrictCurrentRuntimeCoordinator
  implements CurrentSourceRuntimeCoordinator {
  private publishedPricing: BlockScanStateSnapshot | null = null;
  private bootstrapRawPricing: BlockScanStateSnapshot | null = null;
  /** Unpublished samples only; never an Exact handle or admission decision. */
  private bootstrapEffectiveDraft: {
    readonly graphKey: string;
    readonly snapshot: EffectiveMidSnapshot;
  } | null = null;
  /** Policy-only exclusions for this live run. Never written into Ready or
   * cleared by a new block, touched event, raw refresh or reorg. */
  private readonly disabledEffectiveInstances = new Set<string>();
  /** Instance groups proven live (`quoted` or verified historical ranking hint) in this run/baseline;
   * exempts already-proven live pools (e.g. PSM / active DEX) from transient `quote-failed` lockouts
   * while keeping cold-startup zombie/dead/dormant pools excluded from per-block head re-simulation. */
  private readonly everQuotedInstances = new Set<string>();
  private effectiveInstanceIndex: EffectiveInstanceIndex | null = null;
  private readonly effectiveCoverageKeyCache: EffectiveCoverageKeyCache = {};
  private pricingEpoch = 0;
  private fundingEpoch = 0;
  private readonly fundingPreparations = new WeakMap<StrictFundingPreparation, {
    readonly input: StrictFundingPreparationInput;
    readonly assetsKey: string;
    readonly epoch: number;
    readonly result: Promise<PromiseSettledResult<StrictProductionRuntimeSession>>;
  }>();

  constructor(
    private readonly sessionFor: StrictSessionProvider,
    private readonly resetSessions: () => void,
    private readonly onPricingPublication?: (
      publication: StrictPricingPublication,
    ) => void,
    private readonly effectivePricing?: (
      snapshot: BlockScanStateSnapshot,
      control: AdapterWorkControl,
      backend?: Pick<StateBackend, "call">,
      reuse?: { readonly previous?: EffectiveMidSnapshot;
        readonly touchedStateKeys?: ReadonlySet<string>;
        /** Available only for a complete forward or verified two-branch reorg range from the published effective base. */
        readonly actualTouchedBeforeForcedRefresh?: ReadonlySet<string>;
        readonly reorgCommonAncestorNumber?: number;
        readonly disabledEdgeIds?: ReadonlySet<string>;
        /** Family each-block keys merged into touchedStateKeys; transport batching hint only. */
        readonly perBlockRefreshStateKeys?: ReadonlySet<string>;
        /** Explicit quote target; snapshot remains the unmodified sizing reference. */
        readonly quoteGraph?: VerifiedGraphView },
      simulationTransport?: StrictSimulationTransport,
    ) => Promise<EffectiveMidSnapshot>,
    private readonly exactQuoteCache?: AdapterFamilyExactQuoteCache,
    /** Synchronous derived-column organization, only after publication guards. */
    private readonly organizePricing?: (snapshot: BlockScanStateSnapshot) => BlockScanStateSnapshot,
  ) {}

  latestPricingSnapshot(): BlockScanStateSnapshot | null {
    return this.publishedPricing;
  }

  private reorgBase: BlockScanStateSnapshot | null = null;

  /** Revoke execution/cache authority, but retain immutable pricing data until
   * a verified two-branch update replaces it. This is not a cold-start reset. */
  async retirePricingForReorg(source: { readonly number: number; readonly hash: string }): Promise<void> {
    const previous = this.publishedPricing;
    assert(previous?.effectiveMids?.complete && previous.sourceBlock === source.number &&
      previous.sourceBlockHash.toLowerCase() === source.hash.toLowerCase(), "reorg retirement source changed");
    if (this.reorgBase === previous) return;
    this.reorgBase = previous;
    this.pricingEpoch++;
    this.fundingEpoch++;
    this.bootstrapEffectiveDraft = null;
    this.exactQuoteCache?.resetState();
    this.resetSessions();
  }

  /** A cursor, not another exported/deep-copied table. The raw basis must stay
   * unchanged throughout a journal; a reset cannot silently start a new one. */
  continuationPricing() {
    return { raw: this.bootstrapRawPricing, pricing: this.reorgBase === null ? this.publishedPricing : null };
  }

  private continuationDisabled: string[] = [];
  takeContinuationDisabled(): readonly string[] {
    const changed = this.continuationDisabled;
    this.continuationDisabled = [];
    return changed;
  }

  private continuationReopenedDisabled: string[] = [];
  takeContinuationReopenedDisabled(): readonly string[] {
    const changed = this.continuationReopenedDisabled;
    this.continuationReopenedDisabled = [];
    return changed;
  }

  reopenDisabledEdges(edgeIds: ReadonlySet<string>): number {
    if (edgeIds.size === 0 || this.disabledEffectiveInstances.size === 0 || !this.publishedPricing) return 0;
    const index = this.effectiveInstanceIndexFor(this.publishedPricing);
    let reopened = 0;
    for (const [key, edges] of index.groups) {
      if (this.disabledEffectiveInstances.has(key) && edges.some(id => edgeIds.has(id))) {
        this.disabledEffectiveInstances.delete(key);
        this.continuationReopenedDisabled.push(key);
        reopened++;
      }
    }
    if (reopened > 0) {
      index.disabledCount = -1;
      index.disabledEdges = new Set();
    }
    return reopened;
  }

  exportHistoricalBaseline(): HistoricalPricingBaseline {
    assert(this.reorgBase === null && this.bootstrapRawPricing && this.publishedPricing?.effectiveMids?.complete,
      "complete published pricing required for historical baseline");
    return { version: 1, raw: this.bootstrapRawPricing, pricing: this.publishedPricing,
      lineage: exportEffectiveMidReplayState(this.publishedPricing.effectiveMids),
      disabledInstances: [...this.disabledEffectiveInstances] };
  }

  /** Data-only restore on a new coordinator. Rebind the graph
   * and rebuild its index through the current Ready root; persisted Funding,
   * sessions and opaque exact request evidence are deliberately not accepted. */
  async restoreHistoricalBaseline(baseline: HistoricalPricingBaseline, input: {
    readonly graph: VerifiedGraphView; readonly rawGraph: VerifiedGraphView;
    readonly weth: string; readonly control: AdapterWorkControl;
    readonly onVerifiedEffectiveRestore?:(table:EffectiveMidSnapshot,graph:VerifiedGraphView)=>void;
    readonly reconcileReady?: {
      readonly force?: boolean;
      readonly entryTokens?: ReadonlySet<string>;
      readonly priorEdgePricingDigests?: ReadonlyMap<string, string>;
      readonly nextEdgePricingDigests?: ReadonlyMap<string, string>;
      readonly ownsPaidVariant: (edge: VerifiedGraphView["edges"][number], variantId: string) => boolean;
      readonly retainUnquotedUnchangedEdge?: (edge: VerifiedGraphView["edges"][number]) => boolean;
    };
  }): Promise<{
    readonly readyReconciled: boolean;
    readonly retainedBoundEdgeIds: ReadonlySet<string>;
    readonly unboundEdgeIds: ReadonlySet<string>;
    readonly unsupportedEdgeIds: ReadonlySet<string>;
    readonly priorConsumedDirections: number;
    readonly nextConsumedDirections: number;
    readonly addedDirections: number;
    readonly removedDirections: number;
  }> {
    assert(this.publishedPricing === null && this.bootstrapRawPricing === null && baseline.version === 1,
      "historical pricing restore requires an empty coordinator");
    const { graph, rawGraph } = input, prior = baseline.pricing, raw = baseline.raw;
    for (const [stored, current] of [[prior, graph], [raw, rawGraph]] as const) {
      assert(stored.sourceBlock === current.sourceBlock && stored.sourceBlockHash === current.sourceBlockHash &&
        stored.generation === current.generation,
      "historical baseline graph/source mismatch");
    }
    assert(raw.sourceBlock <= prior.sourceBlock && prior.effectiveMids?.complete, "invalid historical raw basis");
    const session = await this.sessionFor({ purpose: "exact-execution", source: sourceFor(graph),
      fundingAssets: [], requiredEdgeIds: new Set(), control: input.control });
    assertSessionGraphSource(session, graph);
    const index = session.pricingIndex();
    const entries = (map: ReadonlyMap<string, unknown> | undefined) => [...(map ?? [])].sort(([a], [b]) => a.localeCompare(b));
    const expectedRows = graph.edges.filter(edge => scannerConsumesEdge(edge) || index.stateKeyByEdgeKey.has(blockScanEdgeKey(edge)))
      .map(blockScanEdgeKey).sort();
    const validInstances = new Set(graph.edges.map(edge => JSON.stringify([
      index.familyIdByEdgeKey.get(blockScanEdgeKey(edge)), edgeInstanceKey(edge),
    ])));
    const sameGraph = strictGraphPublicationFingerprint(prior.graph) === strictGraphPublicationFingerprint(graph) &&
      strictGraphPublicationFingerprint(raw.graph) === strictGraphPublicationFingerprint(rawGraph);
    const nextDigests = input.reconcileReady?.nextEdgePricingDigests;
    const priorDigests = input.reconcileReady?.priorEdgePricingDigests;
    const sameEdgeDigests =
      nextDigests === undefined
        ? true
        : priorDigests !== undefined &&
          expectedRows.every((id) => {
            const nextDigest = nextDigests.get(id);
            return nextDigest !== undefined && priorDigests.get(id) === nextDigest;
          });
    const sameReady = sameGraph && sameEdgeDigests &&
      isDeepStrictEqual(entries(prior.pricingStateKeyByEdgeKey), entries(index.stateKeyByEdgeKey)) &&
      isDeepStrictEqual(entries(prior.pricingFamilyIdByEdgeKey), entries(index.familyIdByEdgeKey)) &&
      isDeepStrictEqual([...(prior.perBlockRefreshStateKeys ?? [])].sort(), [...index.perBlockRefreshStateKeys].sort()) &&
      isDeepStrictEqual([...prior.effectiveMids.rows.keys()].sort(), expectedRows) &&
      Array.isArray(baseline.disabledInstances) && baseline.disabledInstances.every(key => validInstances.has(key));
    if (!input.reconcileReady || (sameReady && !input.reconcileReady.force)) {
      assert(sameGraph, "historical baseline graph/source mismatch");
      assert.deepEqual(entries(prior.pricingStateKeyByEdgeKey), entries(index.stateKeyByEdgeKey), "baseline state keys changed");
      assert.deepEqual(entries(prior.pricingFamilyIdByEdgeKey), entries(index.familyIdByEdgeKey), "baseline Family ownership changed");
      assert.deepEqual([...(prior.perBlockRefreshStateKeys ?? [])].sort(), [...index.perBlockRefreshStateKeys].sort(),
        "baseline per-block refresh policy changed");
      assert.deepEqual([...prior.effectiveMids.rows.keys()].sort(), expectedRows, "baseline effective table is not complete");
      assert(Array.isArray(baseline.disabledInstances) && baseline.disabledInstances.every(key => validInstances.has(key)),
        "baseline run exclusions differ from Ready");
      const restoredRaw = Object.freeze({ ...raw, graph: rawGraph });
      // A deserialized row has no in-process lineage yet. Authenticate the
      // complete source and every paid path before computing current coverage.
      restoreEffectiveMidReplayState(prior.effectiveMids, baseline.lineage, graph.edges, input.weth);
      input.onVerifiedEffectiveRestore?.(prior.effectiveMids,graph);
      const built = buildEffectivePricingSnapshot(restoredRaw, graph, index, prior.effectiveMids, null, this.effectiveCoverageKeyCache);
      this.exactQuoteCache?.resetState();
      this.resetSessions();
      for (const key of baseline.disabledInstances) this.disabledEffectiveInstances.add(key);
      this.seedEverQuotedInstances(built.snapshot);
      this.bootstrapRawPricing = restoredRaw;
      this.publishedPricing = built.snapshot;
      return {
        readyReconciled: false,
        retainedBoundEdgeIds: new Set(),
        unboundEdgeIds: new Set(),
        unsupportedEdgeIds: new Set(),
        priorConsumedDirections: prior.effectiveMids.rows.size,
        nextConsumedDirections: expectedRows.length,
        addedDirections: 0,
        removedDirections: 0,
      };
    }
    assert(Array.isArray(baseline.disabledInstances), "baseline run exclusions differ from Ready");
    const rawSession = await this.sessionFor({ purpose: "exact-execution", source: sourceFor(rawGraph),
      fundingAssets: [], requiredEdgeIds: new Set(), control: input.control });
    assertSessionGraphSource(rawSession, rawGraph);
    const rawIndex = rawSession.pricingIndex();
    const restoredRaw = reconcileHistoricalRawBasis(raw, rawGraph, rawIndex);
    const reconciled = reconcileEffectiveMidSnapshotToReady({
      priorSnapshot: prior.effectiveMids,
      priorLineage: baseline.lineage,
      priorEdges: prior.graph.edges,
      nextEdges: graph.edges,
      nextPricingStateKeyByEdgeKey: index.stateKeyByEdgeKey,
      ...(priorDigests ? { priorEdgePricingDigests: priorDigests } : {}),
      ...(nextDigests ? { nextEdgePricingDigests: nextDigests } : {}),
      weth: input.weth,
      entryTokens: input.reconcileReady.entryTokens,
      ownsPaidVariant: input.reconcileReady.ownsPaidVariant,
      ...(input.reconcileReady.retainUnquotedUnchangedEdge
        ? { retainUnquotedUnchangedEdge: input.reconcileReady.retainUnquotedUnchangedEdge }
        : {}),
    });
    input.onVerifiedEffectiveRestore?.(reconciled.snapshot, graph);
    const built = buildEffectivePricingSnapshot(restoredRaw, graph, index, reconciled.snapshot, null, this.effectiveCoverageKeyCache);
    const unboundGroups = new Set<string>();
    for (const edge of graph.edges) {
      const id = blockScanEdgeKey(edge);
      if (!reconciled.unboundEdgeIds.has(id)) continue;
      unboundGroups.add(JSON.stringify([index.familyIdByEdgeKey.get(id), edgeInstanceKey(edge)]));
    }
    this.exactQuoteCache?.resetState();
    this.resetSessions();
    for (const key of baseline.disabledInstances) {
      if (validInstances.has(key) && !unboundGroups.has(key)) {
        this.disabledEffectiveInstances.add(key);
      }
    }
    this.seedEverQuotedInstances(built.snapshot);
    this.bootstrapRawPricing = restoredRaw;
    this.publishedPricing = built.snapshot;
    return {
      readyReconciled: true,
      retainedBoundEdgeIds: reconciled.retainedBoundEdgeIds,
      unboundEdgeIds: reconciled.unboundEdgeIds,
      unsupportedEdgeIds: reconciled.unsupportedEdgeIds,
      priorConsumedDirections: reconciled.priorConsumedDirections,
      nextConsumedDirections: reconciled.nextConsumedDirections,
      addedDirections: reconciled.addedDirections,
      removedDirections: reconciled.removedDirections,
    };
  }

  async resetDynamicStateForReplay(): Promise<void> {
    this.reorgBase = null;
    this.pricingEpoch++;
    this.fundingEpoch++;
    this.publishedPricing = null;
    this.bootstrapRawPricing = null;
    this.bootstrapEffectiveDraft = null;
    // This reset also runs on live source-anchor retirement, not just replay.
    // Run exclusions survive; only a newly started coordinator retries them.
    this.exactQuoteCache?.resetState();
    this.resetSessions();
  }

  private rawBasisFor(graph: VerifiedGraphView, previous: BlockScanStateSnapshot | null,
    activity?: StrictCanonicalActivityProof): BlockScanStateSnapshot | null {
    const raw = this.bootstrapRawPricing;
    if (this.reorgBase !== null) {
      const proof = activity?.reorg;
      assert(raw && previous === this.reorgBase && proof && matchesReorgActivity(previous, graph, activity!) &&
        (raw.sourceBlock < proof.commonAncestor.number || (raw.sourceBlock === proof.commonAncestor.number &&
          raw.sourceBlockHash.toLowerCase() === proof.commonAncestor.hash.toLowerCase())) &&
        strictGraphPublicationFingerprint(raw.graph) === strictGraphPublicationFingerprint(graph),
      "reorg recovery lacks complete branch proof or retained canonical raw basis");
      return raw;
    }
    if (!this.effectivePricing || raw === null || previous === null ||
        strictGraphPublicationFingerprint(raw.graph) !== strictGraphPublicationFingerprint(graph) ||
        graph.sourceBlock < previous.sourceBlock || graph.generation < previous.generation ||
        (graph.sourceBlock === previous.sourceBlock &&
          graph.sourceBlockHash.toLowerCase() !== previous.sourceBlockHash.toLowerCase()) ||
        (graph.sourceBlock === previous.sourceBlock + 1 && activity?.parentHash !== undefined &&
          activity.parentHash.toLowerCase() !== previous.sourceBlockHash.toLowerCase())) return null;
    return raw;
  }

  startFundingPreparation(
    request: StrictFundingPreparationInput,
  ): StrictFundingPreparation {
    assert(this.reorgBase === null, "reorg recovery bars Funding until pricing is repaired");
    const input = Object.freeze({
      ...request,
      fundingTokens: Object.freeze([...request.fundingTokens]),
    });
    const deadlineAtMs = Math.min(input.deadlineAtMs,
      input.preparationSettleDeadlineAtMs ?? input.deadlineAtMs);
    assertWorkOpen(deadlineAtMs, input.signal);
    // Empty exact closure requests only the existing Funding preparation.
    // Install both handlers before yielding to activity scanning.
    const result = Promise.resolve().then(() => {
      assertWorkOpen(deadlineAtMs, input.signal);
      return this.sessionFor({
        purpose: "exact-execution",
        source: sourceFor(input.graph),
        control: controlFor(deadlineAtMs, input.signal),
        fundingAssets: input.fundingTokens,
        requiredEdgeIds: new Set<string>(),
        ...(input.simulationTransport === undefined
          ? {} : { simulationTransport: input.simulationTransport }),
        ...(input.pricingCallBackend === undefined
          ? {} : { pricingCallBackend: input.pricingCallBackend }),
      });
    }).then(
      (value): PromiseSettledResult<StrictProductionRuntimeSession> =>
        ({ status: "fulfilled", value }),
      (reason): PromiseSettledResult<StrictProductionRuntimeSession> =>
        ({ status: "rejected", reason }),
    );
    const handle = Object.freeze({ settle: async () => { await result; } });
    this.fundingPreparations.set(handle, {
      input,
      assetsKey: fundingAssetsKey(input.fundingTokens),
      epoch: this.fundingEpoch,
      result,
    });
    return handle;
  }

  async prepareCoarsePricing(input: {
    readonly graph: VerifiedGraphView;
    readonly simulationTransport?: StrictSimulationTransport;
    readonly deadlineAtMs: number;
    readonly familySettleDeadlineAtMs?: number;
    readonly signal?: AbortSignal;
    readonly touchedPools?: ReadonlySet<string>;
    readonly canonicalActivity?: StrictCanonicalActivityProof;
    readonly pricingCallBackend?: Pick<StateBackend, "call">;
  }): Promise<BlockScanStatePrepareResult> {
    const simulationTransport = input.simulationTransport;
    const settleDeadlineAtMs = Math.min(
      input.deadlineAtMs,
      input.familySettleDeadlineAtMs ?? input.deadlineAtMs,
    );
    assertWorkOpen(settleDeadlineAtMs, input.signal);
    const pricingEpoch = ++this.pricingEpoch;
    const previous = this.publishedPricing;
    const rawBasis = this.rawBasisFor(input.graph, previous, input.canonicalActivity);
    const sessionPromise = Promise.resolve().then(() => this.sessionFor({
      purpose: rawBasis === null ? "coarse-pricing" : "exact-execution",
      source: sourceFor(input.graph),
      control: controlFor(settleDeadlineAtMs, input.signal),
      fundingAssets: EMPTY_FUNDING_ASSETS,
      ...(simulationTransport === undefined ? {} : { simulationTransport }),
      ...(input.pricingCallBackend === undefined
        ? {}
        : { pricingCallBackend: input.pricingCallBackend }),
      ...(rawBasis !== null ? { requiredEdgeIds: new Set<string>() }
        : this.effectivePricing === undefined && previous !== null && input.touchedPools !== undefined
          ? { touchedPools: input.touchedPools } : {}),
    }));
    const { built } = await this.preparePricing(sessionPromise, input.graph, previous, rawBasis,
      pricingEpoch, controlFor(settleDeadlineAtMs, input.signal), input.pricingCallBackend,
      input.canonicalActivity, simulationTransport);
    if (this.reorgBase !== null) {
      assert(input.canonicalActivity?.reorg, "reorg publication requires branch proof");
      await revalidateReorgActivityTarget(input.canonicalActivity.reorg);
    }
    assertWorkOpen(settleDeadlineAtMs, input.signal);
    const published = this.publishPricing(built, pricingEpoch);
    return completePricingResult(published.snapshot);
  }

  async prepare(
    input: PrepareStrictRuntimeInput,
  ): Promise<AdapterRuntimePrepareResult> {
    assert(this.reorgBase === null, "reorg recovery requires pricing-only preparation");
    const simulationTransport = input.simulationTransport;
    const startedAtMs = Date.now();
    const settleDeadlineAtMs = Math.min(
      input.deadlineAtMs,
      input.preparationSettleDeadlineAtMs ?? input.deadlineAtMs,
    );
    assertWorkOpen(settleDeadlineAtMs, input.signal);
    const source = sourceFor(input.graph);
    const prefunding = input.fundingPreparation === undefined
      ? undefined : this.fundingPreparations.get(input.fundingPreparation);
    if (input.fundingPreparation !== undefined && (
      prefunding === undefined ||
      prefunding.epoch !== this.fundingEpoch ||
      prefunding.input.graph !== input.graph ||
      prefunding.assetsKey !== fundingAssetsKey(input.fundingTokens) ||
      prefunding.input.signal !== input.signal ||
      prefunding.input.deadlineAtMs !== input.deadlineAtMs ||
      prefunding.input.preparationSettleDeadlineAtMs !==
        input.preparationSettleDeadlineAtMs ||
      !samePricingBackend(prefunding.input.pricingCallBackend, input.pricingCallBackend) ||
      prefunding.input.simulationTransport !== simulationTransport
    )) {
      throw new Error("strict Funding preparation differs from current pass");
    }
    const pricingEpoch = ++this.pricingEpoch;
    const sessionStartedAtMs = Date.now();
    const previous = this.publishedPricing;
    const rawBasis = this.rawBasisFor(input.graph, previous, input.canonicalActivity);
    const sessionPromise = rawBasis !== null && prefunding !== undefined
      ? prefunding.result.then((settled) => {
          if (settled.status === "rejected") throw settled.reason;
          return settled.value;
        })
      : Promise.resolve().then(() => this.sessionFor({
          purpose: rawBasis === null ? "source-n-runtime" : "exact-execution",
          source,
          control: controlFor(settleDeadlineAtMs, input.signal),
          ...(simulationTransport === undefined ? {} : { simulationTransport }),
          fundingAssets: prefunding === undefined
            ? input.fundingTokens : EMPTY_FUNDING_ASSETS,
          ...(rawBasis !== null ? { requiredEdgeIds: new Set<string>() }
            : this.effectivePricing === undefined && previous !== null && input.touchedPools !== undefined
              ? { touchedPools: input.touchedPools } : {}),
          ...(input.pricingCallBackend === undefined
            ? {}
            : { pricingCallBackend: input.pricingCallBackend }),
        }));
    const executionStartedAtMs = Date.now();
    const executionPromise = input.prepareExecution === undefined
      ? Promise.resolve()
      : Promise.resolve().then(() => input.prepareExecution!({
          generation: source.generation,
          sourceBlock: source.number,
          sourceBlockHash: source.hash,
          deadlineAtMs: settleDeadlineAtMs,
          signal: input.signal ?? new AbortController().signal,
        }));
    const pricingPromise = this.preparePricing(sessionPromise, input.graph, previous, rawBasis,
      pricingEpoch, controlFor(settleDeadlineAtMs, input.signal), input.pricingCallBackend,
      input.canonicalActivity, simulationTransport);
    const [pricingResult, executionResult, fundingResult] = await Promise.allSettled([
      pricingPromise,
      executionPromise,
      prefunding?.result,
    ] as const);
    if (pricingResult.status === "rejected") throw pricingResult.reason;
    if (executionResult.status === "rejected") throw executionResult.reason;
    if (fundingResult.status === "rejected") throw fundingResult.reason;
    const preparedFunding = fundingResult.value;
    if (preparedFunding?.status === "rejected") throw preparedFunding.reason;
    const { session, built } = pricingResult.value;
    const fundingSession = preparedFunding?.value ?? session;
    if (prefunding !== undefined && prefunding.epoch !== this.fundingEpoch) {
      throw new Error("strict Funding preparation retired during join");
    }
    assertSessionGraphSource(fundingSession, input.graph);
    const executionMs = input.prepareExecution === undefined
      ? 0
      : Math.max(0, Date.now() - executionStartedAtMs);
    assertWorkOpen(input.deadlineAtMs, input.signal);
    const pricing = built.snapshot;
    const pricingMs = Math.max(0, Date.now() - sessionStartedAtMs);
    const funding = buildStrictFundingSnapshot(
      fundingSession.fundingProjection(prefunding === undefined
        ? undefined : controlFor(settleDeadlineAtMs, input.signal)),
      input.graph,
    );
    const fundingCoverage = funding.coverage;
    const completeness = pricing.coverage.unresolvedEdgeKeys.length > 0 ||
        fundingCoverage.unresolvedKeys.length > 0
      ? "degraded" as const
      : "complete" as const;
    const snapshot: AdapterRuntimeSnapshot = Object.freeze({
      completeness,
      generation: input.graph.generation,
      sourceBlock: input.graph.sourceBlock,
      sourceBlockHash: input.graph.sourceBlockHash,
      graph: input.graph,
      pricing,
      funding,
    });
    const canonicalStartedAtMs = Date.now();
    if (input.validateBeforePublish !== undefined) {
      assertWorkOpen(settleDeadlineAtMs, input.signal);
      await input.validateBeforePublish();
      // Validation yields: shutdown, deadline or a newer preparation may have
      // retired this work. publishPricing performs the final epoch check.
      assertWorkOpen(settleDeadlineAtMs, input.signal);
    }
    const finalCanonicalCasMs = input.validateBeforePublish === undefined
      ? 0 : Math.max(0, Date.now() - canonicalStartedAtMs);
    const published = this.publishPricing(built, pricingEpoch);
    const finalSnapshot = published.snapshot === pricing ? snapshot
      : Object.freeze({ ...snapshot, pricing: published.snapshot });
    if (
      Object.isFrozen(finalSnapshot) &&
      Object.isFrozen(finalSnapshot.pricing) &&
      Object.isFrozen(finalSnapshot.pricing.coverage)
    ) {
      publishedAtomicRuntimeSnapshots.add(finalSnapshot);
    }
    const finishedAtMs = Date.now();
    const timing: AdapterRuntimePrepareTiming = Object.freeze({
      startedAtMs,
      finishedAtMs,
      wallMs: Math.max(0, finishedAtMs - startedAtMs),
      pricingMs,
      fundingMs: 0,
      executionMs,
      finalCanonicalCasMs,
    });
    return Object.freeze({
      status: completeness,
      snapshot: finalSnapshot,
      pricing: completePricingResult(published.snapshot),
      fundingCoverage,
      issues: Object.freeze([]),
      timing,
    });
  }

  /** One preparation path for bootstrap and steady producers; one atomic join. */
  private async preparePricing(
    sessionPromise: Promise<StrictProductionRuntimeSession>,
    graph: VerifiedGraphView,
    previous: BlockScanStateSnapshot | null,
    rawBasis: BlockScanStateSnapshot | null,
    pricingEpoch: number,
    control: AdapterWorkControl,
    backend?: Pick<StateBackend, "call">,
    activity?: StrictCanonicalActivityProof,
    simulationTransport?: StrictSimulationTransport,
  ): Promise<{ session: StrictProductionRuntimeSession; built: StrictPricingBuildResult }> {
    // Raw is immutable after bootstrap, but effective/local Exact state still
    // obeys the Ready's environment-sensitive refresh policy every block.
    const actualTouchedBeforeForcedRefresh = activity?.touchedStateKeys;
    if (activity !== undefined && previous?.perBlockRefreshStateKeys?.length) {
      activity = { ...activity, touchedStateKeys: new Set([
        ...activity.touchedStateKeys, ...previous.perBlockRefreshStateKeys,
      ]) };
    }
    // A new raw epoch cannot reuse state authorized by an old graph/reorg.
    this.exactQuoteCache?.advanceState(sourceFor(graph),
      this.effectivePricing && rawBasis === null ? undefined : activity);
    const raw = sessionPromise.then(session => {
      // Soft Family settlement may return degraded coverage while the outer
      // runtime pass is still open. Cancellation, unlike that deadline, retires it.
      if (control.signal?.aborted) throw control.signal.reason ?? new Error("strict current runtime aborted");
      assertSessionGraphSource(session, graph);
      const built = rawBasis === null
        ? buildStrictPricingSnapshot(session, graph, {
            previous: this.effectivePricing === undefined ? previous : null, canonicalActivity: activity,
          })
        : { snapshot: rawBasis };
      return { session, built };
    });
    const quote = this.effectivePricing;
    if (!quote) {
      const result = await raw;
      if (!("publication" in result.built)) throw new Error("raw pricing publication missing");
      return { session: result.session, built: result.built };
    }
    const effective = (async () => {
      // Startup ordering is unchanged. Steady P sizing always uses the ORIGINAL
      // raw source and coverage; quoteGraph independently binds current Exact.
      const sizing = rawBasis ?? (await raw).built.snapshot;
      assertWorkOpen(control.deadlineAtMs ?? Infinity, control.signal);
      const draft = this.bootstrapEffectiveDraft;
      const resume = rawBasis === null && draft !== null &&
        draft.graphKey === strictGraphPublicationFingerprint(graph) &&
        draft.snapshot.source.number === graph.sourceBlock &&
        draft.snapshot.source.hash.toLowerCase() === graph.sourceBlockHash.toLowerCase() &&
        draft.snapshot.source.generation <= graph.generation ? draft.snapshot : undefined;
      const carryActivity = rawBasis !== null && activityAllowsEffectiveCarry(previous, graph, activity) ? activity : undefined;
      const sameSourceCarry =
        rawBasis !== null &&
        carryActivity === undefined &&
        previous?.effectiveMids?.complete === true &&
        previous.sourceBlock === graph.sourceBlock &&
        previous.sourceBlockHash.toLowerCase() === graph.sourceBlockHash.toLowerCase() &&
        graph.generation >= previous.generation;
      return quote(sizing, control, backend, {
        previous: rawBasis === null ? resume : previous?.effectiveMids,
        disabledEdgeIds: this.disabledEffectiveEdges(sizing),
        quoteGraph: rawBasis === null ? undefined : graph,
        touchedStateKeys:
          resume !== undefined || sameSourceCarry
            ? new Set<string>()
            : carryActivity?.touchedStateKeys,
        ...(carryActivity && previous?.perBlockRefreshStateKeys?.length
          ? { perBlockRefreshStateKeys: new Set(previous.perBlockRefreshStateKeys) }
          : {}),
        ...(carryActivity && previous?.effectiveMids?.complete &&
            graph.sourceBlock > previous.sourceBlock
          ? {
              actualTouchedBeforeForcedRefresh,
              ...(carryActivity.reorg === undefined
                ? {}
                : { reorgCommonAncestorNumber: carryActivity.reorg.commonAncestor.number }),
            }
          : {}),
      }, simulationTransport);
    })();
    // A rejection cannot leave the sibling pricing work detached from the
    // producer's existing cancellation/drain boundary.
    const [rawResult, effectiveResult] = await Promise.allSettled([raw, effective]);
    if (rawResult.status === "rejected") throw rawResult.reason;
    if (effectiveResult.status === "rejected") throw effectiveResult.reason;
    const { session, built } = rawResult.value;
    const effectiveMids = effectiveResult.value;
    // Retired/reset preparations must not overwrite the published table.
    // The amount builder itself rejects late quotes.
    if (pricingEpoch !== this.pricingEpoch) throw new Error("pricing publication retired during prepare");
    const source = sourceFor(graph);
    if (effectiveMids.source.number !== source.number ||
        effectiveMids.source.hash.toLowerCase() !== source.hash.toLowerCase() ||
        effectiveMids.source.generation !== source.generation) {
      throw new Error("effective pricing incomplete or mismatched source");
    }
    // Only successful samples from an unfinished bootstrap may be resumed.
    // A complete table carries failure statuses too, so it must become reusable
    // only through atomic publication, after abort/Funding/canonical fences.
    // Budget expiry may retain valid partial progress; cancellation may not.
    if (rawBasis === null && !effectiveMids.complete && !control.signal?.aborted) {
      for (const row of effectiveMids.rows.values()) {
        if (row.status !== "quoted") continue;
        this.bootstrapEffectiveDraft = {
          graphKey: strictGraphPublicationFingerprint(graph), snapshot: effectiveMids,
        };
        break;
      }
    }
    assertWorkOpen(control.deadlineAtMs ?? Infinity, control.signal);
    if (!effectiveMids.complete) throw new Error("effective pricing incomplete or mismatched source");
    return { session, built: diagnosePricingSync(graph, "coverage-assembly", () =>
      buildEffectivePricingSnapshot(built.snapshot, graph,
        session.pricingIndex(), effectiveMids, rawBasis === null ? null : previous, this.effectiveCoverageKeyCache)) };
  }

  private publishPricing(built: StrictPricingBuildResult, pricingEpoch: number): StrictPricingBuildResult {
    if (pricingEpoch !== this.pricingEpoch) throw new Error("pricing publication retired during prepare");
    // Only the successful atomic publication can retire an instance. Failed,
    // incomplete, cancelled or superseded drafts must not poison the next try.
    diagnosePricingSync(built.snapshot.graph, "failure-index", () => this.recordFailedEffectiveInstances(built.snapshot));
    const organized = diagnosePricingSync(built.snapshot.graph, "organize-view", () =>
      this.organizePricing?.(built.snapshot) ?? built.snapshot);
    if (organized !== built.snapshot) {
      const fastCov = fastEffectiveCoverageBySnapshot.get(built.snapshot);
      if (fastCov) fastEffectiveCoverageBySnapshot.set(organized, fastCov);
      built = Object.freeze({ ...built, snapshot: organized,
        publication: Object.freeze({ ...built.publication, snapshot: organized }) });
    }
    this.bootstrapEffectiveDraft = null;
    if (built.rawBasis !== undefined) this.bootstrapRawPricing = built.rawBasis;
    this.publishedPricing = built.snapshot;
    this.reorgBase = null;
    try {
      diagnosePricingSync(built.snapshot.graph, "publication-observer", () => this.onPricingPublication?.(built.publication));
    } catch {
      // Historical evidence is fail-open and cannot suppress pricing.
    }
    return built;
  }

  private effectiveInstanceIndexFor(pricing: BlockScanStateSnapshot): EffectiveInstanceIndex {
    // The graph helper caches only proven deeply immutable data. Family maps
    // are ReadonlyMap interfaces, not immutable objects: compare their values
    // unless sealed in provenImmutableFamilyMaps. No producer invalidation flags.
    const graphFingerprint = strictReadyGraphContractFingerprint(pricing.graph.edges);
    const familyMap = pricing.pricingFamilyIdByEdgeKey;
    const previous = this.effectiveInstanceIndex;
    if (previous?.graphFingerprint === graphFingerprint) {
      if (
        familyMap !== undefined &&
        previous.familyMapRef === familyMap &&
        provenImmutableFamilyMaps.has(familyMap)
      ) {
        return previous;
      }
      if (previous.bindings.every(binding =>
        binding.familyId === familyMap?.get(binding.edgeId))) return previous;
    }
    const bindings: EffectiveInstanceIndex["bindings"][number][] = [];
    const groups = new Map<string, string[]>();
    const groupKeyByEdgeId = new Map<string, string>();
    for (const edge of pricing.graph.edges) {
      const edgeId = blockScanEdgeKey(edge);
      const familyId = familyMap?.get(edgeId);
      bindings.push({ edgeId, familyId });
      if (familyId === undefined) continue;
      const key = JSON.stringify([familyId, edgeInstanceKey(edge)]);
      groupKeyByEdgeId.set(edgeId, key);
      const edges = groups.get(key);
      if (edges === undefined) groups.set(key, [edgeId]);
      else edges.push(edgeId);
    }
    return this.effectiveInstanceIndex = {
      graphFingerprint,
      familyMapRef: familyMap,
      bindings,
      groups,
      groupKeyByEdgeId,
      disabledCount: -1,
      disabledEdges: new Set(),
    };
  }

  private disabledEffectiveEdges(pricing: BlockScanStateSnapshot): ReadonlySet<string> | undefined {
    if (this.disabledEffectiveInstances.size === 0) return undefined;
    const index = this.effectiveInstanceIndexFor(pricing);
    // Run exclusions only grow, including across source retirement/reset.
    if (index.disabledCount !== this.disabledEffectiveInstances.size) {
      const disabled = new Set<string>();
      for (const [key, edges] of index.groups) {
        if (this.disabledEffectiveInstances.has(key)) for (const edgeId of edges) disabled.add(edgeId);
      }
      index.disabledEdges = disabled;
      index.disabledCount = this.disabledEffectiveInstances.size;
    }
    return index.disabledEdges;
  }

  private seedEverQuotedInstances(pricing: BlockScanStateSnapshot): void {
    const effective = pricing.effectiveMids;
    if (!effective) return;
    const index = this.effectiveInstanceIndexFor(pricing);
    for (const edge of pricing.graph.edges) {
      const edgeId = blockScanEdgeKey(edge);
      const gk = index.groupKeyByEdgeId.get(edgeId);
      if (gk === undefined || this.everQuotedInstances.has(gk)) continue;
      if (
        effective.rows.get(edgeId)?.status === "quoted" ||
        effectiveHistoricalRankingHint(effective, edge) !== undefined
      ) {
        this.everQuotedInstances.add(gk);
      }
    }
  }

  private recordFailedEffectiveInstances(pricing: BlockScanStateSnapshot): void {
    const effective = pricing.effectiveMids;
    if (!effective?.complete) return;
    const mode = resolveEffectiveFailureDisableMode();
    const index = this.effectiveInstanceIndexFor(pricing);
    const prevEffective = this.publishedPricing?.effectiveMids;
    const prevPerBlock = this.publishedPricing?.perBlockRefreshStateKeys;
    const curPerBlock = pricing.perBlockRefreshStateKeys;
    const samePerBlock = prevPerBlock === curPerBlock || (
      (prevPerBlock?.length ?? 0) === (curPerBlock?.length ?? 0) &&
      (prevPerBlock ?? []).every((k, i) => k === curPerBlock![i])
    );
    const nativeDelta =
      prevEffective !== undefined &&
      this.publishedPricing?.graph.edges === pricing.graph.edges &&
      samePerBlock
        ? effectiveNativeChangesSince(pricing, prevEffective)
        : undefined;
    let candidateGroups: Iterable<readonly [string, readonly string[]]>;
    if (nativeDelta !== undefined) {
      const touchedGroupKeys = new Set<string>();
      for (let i = 0; i < nativeDelta.updates.length; i++) {
        const [edgeId, row] = nativeDelta.updates[i]!;
        const gk = index.groupKeyByEdgeId.get(edgeId);
        if (gk === undefined) continue;
        if (row.status === "quoted") {
          this.everQuotedInstances.add(gk);
          continue;
        }
        if (
          mode !== "off" &&
          row.amountIn !== null &&
          row.amountIn > 0n &&
          isEffectiveQuoteFailureStatus(row.status) &&
          !this.disabledEffectiveInstances.has(gk) &&
          (mode === "always" || !this.everQuotedInstances.has(gk))
        ) {
          touchedGroupKeys.add(gk);
        }
      }
      if (mode === "off" || touchedGroupKeys.size === 0) return;
      const subset: [string, readonly string[]][] = [];
      for (const gk of touchedGroupKeys) {
        const gEdges = index.groups.get(gk);
        if (gEdges !== undefined) subset.push([gk, gEdges]);
      }
      candidateGroups = subset;
    } else {
      this.seedEverQuotedInstances(pricing);
      if (mode === "off") return;
      candidateGroups = index.groups;
    }
    const perBlockRefresh = new Set(pricing.perBlockRefreshStateKeys ?? []);
    const newlyDisabled: string[] = [];
    for (const [key, edges] of candidateGroups) {
      if (this.disabledEffectiveInstances.has(key)) continue;
      if (mode === "startup-only" && this.everQuotedInstances.has(key)) continue;
      // Unified failure set (quote-failed | no-output | unsupported), zero protocol
      // special-casing: in startup-only mode, any never-quoted group enters disabled
      // on its first failure while ever-quoted groups are preserved; in always mode,
      // all all-failed groups enter disabled.
      const allFailed = edges.every(edgeId => {
        const row = effective.rows.get(edgeId);
        if (
          row === undefined ||
          row.amountIn === null ||
          row.amountIn <= 0n ||
          !isEffectiveQuoteFailureStatus(row.status)
        ) {
          return false;
        }
        const stateKey = pricing.pricingStateKeyByEdgeKey?.get(edgeId);
        // Each-block pricing always gets a fresh attempt at its next source.
        return stateKey === undefined || !perBlockRefresh.has(stateKey);
      });
      if (allFailed) newlyDisabled.push(key);
    }
    for (const key of newlyDisabled) this.disabledEffectiveInstances.add(key);
    this.continuationDisabled.push(...newlyDisabled);
  }

  async prepareCurrentNExactExecutionContext(
    input: PrepareCurrentNExactExecutionContextInput,
  ): Promise<CurrentNExactExecutionContextResult> {
    assert(this.reorgBase === null, "reorg recovery bars Exact execution until pricing is repaired");
    const simulationTransport = input.simulationTransport;
    const startedAtMs = Date.now();
    const settleDeadlineAtMs = Math.min(
      input.deadlineAtMs,
      input.preparationSettleDeadlineAtMs ?? input.deadlineAtMs,
    );
    assertWorkOpen(settleDeadlineAtMs, input.signal);
    const source = sourceFor(input.graph);
    if (input.requiredEdgeIds === undefined) {
      throw new Error(
        "strict exact execution requires requiredEdgeIds from candidate closure",
      );
    }
    const session = await this.sessionFor({
      purpose: "exact-execution",
      source,
      control: controlFor(settleDeadlineAtMs, input.signal),
      fundingAssets: input.fundingTokens,
      requiredEdgeIds: input.requiredEdgeIds,
      ...(simulationTransport === undefined ? {} : { simulationTransport }),
    });
    if (input.prepareExecution !== undefined) {
      await input.prepareExecution({
        generation: source.generation,
        sourceBlock: source.number,
        sourceBlockHash: source.hash,
        deadlineAtMs: settleDeadlineAtMs,
        signal: input.signal ?? new AbortController().signal,
      });
    }
    assertWorkOpen(input.deadlineAtMs, input.signal);
    const funding = buildStrictFundingSnapshot(
      session.fundingProjection(),
      input.graph,
    );
    const finishedAtMs = Date.now();
    return Object.freeze({
      status: funding.coverage.unresolvedKeys.length > 0
        ? "degraded" as const
        : "complete" as const,
      context: Object.freeze({
        generation: input.graph.generation,
        sourceBlock: input.graph.sourceBlock,
        sourceBlockHash: input.graph.sourceBlockHash,
        graph: input.graph,
        funding,
      }),
      fundingCoverage: funding.coverage,
      issues: Object.freeze([]),
      timing: Object.freeze({
        startedAtMs,
        finishedAtMs,
        wallMs: Math.max(0, finishedAtMs - startedAtMs),
        fundingMs: Math.max(0, finishedAtMs - startedAtMs),
        executionMs: 0,
        finalCanonicalCasMs: 0,
      }),
    });
  }
}

function activityAllowsEffectiveCarry(previous: BlockScanStateSnapshot | null,
  graph: VerifiedGraphView, activity: StrictCanonicalActivityProof | undefined,
): activity is StrictCanonicalActivityProof {
  if (previous === null || activity?.complete !== true ||
      !sameCanonicalSource(activity.source, sourceFor(graph))) return false;
  if (activity.reorg !== undefined) return matchesReorgActivity(previous, graph, activity);
  const base = activity.previousSource;
  if (base !== undefined && (base.number !== previous.sourceBlock ||
      base.hash.toLowerCase() !== previous.sourceBlockHash.toLowerCase())) return false;
  if (graph.sourceBlock === previous.sourceBlock) {
    return graph.sourceBlockHash.toLowerCase() === previous.sourceBlockHash.toLowerCase() &&
      graph.generation >= previous.generation;
  }
  // Only a complete range rooted in the still-published table can bridge a
  // cancelled/coalesced block. A naked forward source remains insufficient.
  if (base !== undefined) return graph.sourceBlock > previous.sourceBlock && graph.generation > previous.generation;
  return graph.sourceBlock === previous.sourceBlock + 1 && graph.generation > previous.generation &&
    activity.parentHash?.toLowerCase() === previous.sourceBlockHash.toLowerCase();
}

function matchesReorgActivity(previous: BlockScanStateSnapshot, graph: VerifiedGraphView,
  activity: StrictCanonicalActivityProof): boolean {
  const proof = activity.reorg;
  return proof !== undefined && isVerifiedReorgActivity(proof) && activity.complete === true &&
    sameCanonicalSource(activity.source, sourceFor(graph)) && graph.generation > previous.generation &&
    graph.sourceBlock > previous.sourceBlock &&
    proof.previousSource.number === previous.sourceBlock && proof.previousSource.hash === previous.sourceBlockHash.toLowerCase() &&
    proof.target.number === graph.sourceBlock && proof.target.hash === graph.sourceBlockHash.toLowerCase() &&
    activity.previousSource?.number === previous.sourceBlock && activity.previousSource.hash.toLowerCase() === proof.previousSource.hash &&
    [...proof.touchedStateKeys].every(key => activity.touchedStateKeys.has(key));
}

const COVERAGE_HASH_CHUNK_SIZE = 256;
const JSON_OPEN_BRACKET = Buffer.from("[", "utf8");
const JSON_CLOSE_BRACKET = Buffer.from("]", "utf8");
const JSON_COMMA = Buffer.from(",", "utf8");

interface ChunkedCoverageBucket {
  readonly chunkKeys: readonly (readonly string[])[];
  readonly chunkBufs: readonly (Buffer | null)[];
  readonly totalCount: number;
  readonly set: EffectiveCoverageKeySet;
}

function buildFullChunkedCoverageBucket(
  codes: Uint8Array,
  targetCode: number | "resolved",
  expectedEdgeKeys: readonly string[],
  encodedKeyAt: readonly string[],
): ChunkedCoverageBucket {
  const numChunks = Math.ceil(expectedEdgeKeys.length / COVERAGE_HASH_CHUNK_SIZE);
  const chunkKeys: (readonly string[])[] = new Array(numChunks);
  const chunkBufs: (Buffer | null)[] = new Array(numChunks);
  let totalCount = 0;
  for (let c = 0; c < numChunks; c++) {
    const start = c * COVERAGE_HASH_CHUNK_SIZE;
    const end = Math.min(start + COVERAGE_HASH_CHUNK_SIZE, expectedEdgeKeys.length);
    let keys: string[] | undefined;
    let enc: string[] | undefined;
    for (let i = start; i < end; i++) {
      const code = codes[i]!;
      if (targetCode === "resolved" ? code <= 1 : code === targetCode) {
        (keys ??= []).push(expectedEdgeKeys[i]!);
        (enc ??= []).push(encodedKeyAt[i]!);
      }
    }
    if (keys && enc) {
      chunkKeys[c] = keys;
      chunkBufs[c] = Buffer.from(enc.join(","), "utf8");
      totalCount += keys.length;
    } else {
      chunkKeys[c] = [];
      chunkBufs[c] = null;
    }
  }
  return finalizeChunkedCoverageBucket(chunkKeys, chunkBufs, totalCount);
}

function updateChunkedCoverageBucket(
  prior: ChunkedCoverageBucket,
  dirtyChunks: ReadonlySet<number>,
  codes: Uint8Array,
  targetCode: number | "resolved",
  expectedEdgeKeys: readonly string[],
  encodedKeyAt: readonly string[],
): ChunkedCoverageBucket {
  if (dirtyChunks.size === 0) return prior;
  const chunkKeys = prior.chunkKeys.slice();
  const chunkBufs = prior.chunkBufs.slice();
  let totalCount = prior.totalCount;
  for (const c of dirtyChunks) {
    totalCount -= chunkKeys[c]!.length;
    const start = c * COVERAGE_HASH_CHUNK_SIZE;
    const end = Math.min(start + COVERAGE_HASH_CHUNK_SIZE, expectedEdgeKeys.length);
    let keys: string[] | undefined;
    let enc: string[] | undefined;
    for (let i = start; i < end; i++) {
      const code = codes[i]!;
      if (targetCode === "resolved" ? code <= 1 : code === targetCode) {
        (keys ??= []).push(expectedEdgeKeys[i]!);
        (enc ??= []).push(encodedKeyAt[i]!);
      }
    }
    if (keys && enc) {
      chunkKeys[c] = keys;
      chunkBufs[c] = Buffer.from(enc.join(","), "utf8");
      totalCount += keys.length;
    } else {
      chunkKeys[c] = [];
      chunkBufs[c] = null;
    }
  }
  return finalizeChunkedCoverageBucket(chunkKeys, chunkBufs, totalCount);
}

function finalizeChunkedCoverageBucket(
  chunkKeys: readonly (readonly string[])[],
  chunkBufs: readonly (Buffer | null)[],
  totalCount: number,
): ChunkedCoverageBucket {
  const flat: string[] = new Array(totalCount);
  let pos = 0;
  const hasher = createHash("sha256");
  hasher.update(JSON_OPEN_BRACKET);
  let first = true;
  for (let c = 0; c < chunkKeys.length; c++) {
    const kArr = chunkKeys[c]!;
    if (kArr.length === 0) continue;
    for (let j = 0; j < kArr.length; j++) flat[pos++] = kArr[j]!;
    if (!first) hasher.update(JSON_COMMA);
    hasher.update(chunkBufs[c]!);
    first = false;
  }
  hasher.update(JSON_CLOSE_BRACKET);
  return {
    chunkKeys,
    chunkBufs,
    totalCount,
    set: { keys: Object.freeze(flat), hash: hasher.digest("hex") },
  };
}

interface CachedEffectivePricingTopo {
  readonly expectedEdgeKeys: readonly string[];
  readonly encodedKeyAt: readonly string[];
  readonly expectedSet: ReadonlySet<string>;
  readonly indexByKey: ReadonlyMap<string, number>;
  readonly graphEdges: ReadonlyMap<string, VerifiedGraphView["edges"][number]>;
  readonly edgesAt: readonly VerifiedGraphView["edges"][number][];
  readonly familyIdsAt: readonly string[];
  readonly familyIndexAt: Uint16Array;
  readonly scannerKeyCount: number;
  readonly scannerKeyHash: string;
  readonly allFamilyIds: readonly string[];
  readonly sealedFamilyIdByEdgeKey: ReadonlyMap<string, string>;
}

const cachedEffectivePricingTopology = new WeakMap<
  StrictReadyPricingIndex,
  WeakMap<VerifiedGraphView["edges"], CachedEffectivePricingTopo>
>();

interface FastEffectiveCoverageState {
  readonly topo: CachedEffectivePricingTopo;
  /** 0 = refreshed, 1 = carried, 2 = unavailable, 3 = unresolved */
  readonly codes: Uint8Array;
  readonly familyIncompleteCounts: Int32Array;
  readonly refreshedIndices: readonly number[];
  readonly resolvedBucket: ChunkedCoverageBucket;
  readonly carriedBucket: ChunkedCoverageBucket;
  readonly unavailableBucket: ChunkedCoverageBucket;
  readonly unresolvedBucket: ChunkedCoverageBucket;
}

const fastEffectiveCoverageBySnapshot = new WeakMap<BlockScanStateSnapshot, FastEffectiveCoverageState>();
const SHARED_RESOLVED_COVERAGE: StateKeyCoverage = Object.freeze({ status: "resolved" });

/** The current publication owns effective coverage; raw retains its startup
 * source/map and supplies sizing only. It is never promoted to current state. */
function buildEffectivePricingSnapshot(raw: BlockScanStateSnapshot,
  graph: VerifiedGraphView, index: StrictReadyPricingIndex, effectiveMids: EffectiveMidSnapshot,
  previous: BlockScanStateSnapshot | null,
  keyCache: EffectiveCoverageKeyCache,
): StrictPricingBuildResult {
  const diagnostics = beginPricingPhaseDiagnostics(process.env.SEARCHER_STATE_LATENCY_DIAGNOSTICS === "1",
    "index-validation/preparation");
  let diagnosticStatus: PricingPhaseStatus = "failed";
  try {
    let byEdges = cachedEffectivePricingTopology.get(index);
    let topo = byEdges?.get(graph.edges);
    if (!topo) {
      const expectedKeys = effectiveCoverageKeys(keyCache, "expected", [...index.expectedEdgeKeys].sort());
      const expectedEdgeKeys = expectedKeys.keys;
      const encodedKeyAt: string[] = new Array(expectedEdgeKeys.length);
      for (let i = 0; i < expectedEdgeKeys.length; i++) encodedKeyAt[i] = JSON.stringify(expectedEdgeKeys[i]!);
      const expectedSet = new Set(expectedEdgeKeys);
      const indexByKey = new Map<string, number>();
      const graphEdges = new Map(graph.edges.map(edge => [blockScanEdgeKey(edge), edge]));
      const scannerKeys = graph.edges.filter(scannerConsumesEdge).map(blockScanEdgeKey);
      const scannerHashed = effectiveCoverageKeys(keyCache, "scanner", scannerKeys);
      if (expectedSet.size !== expectedEdgeKeys.length ||
          expectedKeys.hash !== index.expectedEdgeKeyHash ||
          index.readyGraphContractFingerprint !== strictReadyGraphContractFingerprint(graph.edges) ||
          scannerKeys.some(key => !expectedSet.has(key))) {
        throw new Error("effective pricing index differs from ready Graph");
      }
      const fams = new Set<string>();
      const edgesAt: VerifiedGraphView["edges"][number][] = new Array(expectedEdgeKeys.length);
      const familyIdsAt: string[] = new Array(expectedEdgeKeys.length);
      for (let i = 0; i < expectedEdgeKeys.length; i++) {
        const key = expectedEdgeKeys[i]!;
        indexByKey.set(key, i);
        const edge = graphEdges.get(key), familyId = index.familyIdByEdgeKey.get(key);
        if (!edge || !familyId || !index.stateKeyByEdgeKey.has(key)) {
          throw new Error(`effective pricing index omits ${key}`);
        }
        edgesAt[i] = edge;
        familyIdsAt[i] = familyId;
        fams.add(familyId);
      }
      const allFamilyIds = Object.freeze([...fams].sort());
      const famIdxMap = new Map<string, number>();
      for (let f = 0; f < allFamilyIds.length; f++) famIdxMap.set(allFamilyIds[f]!, f);
      const familyIndexAt = new Uint16Array(expectedEdgeKeys.length);
      for (let i = 0; i < expectedEdgeKeys.length; i++) familyIndexAt[i] = famIdxMap.get(familyIdsAt[i]!)!;
      topo = {
        expectedEdgeKeys,
        encodedKeyAt: Object.freeze(encodedKeyAt),
        expectedSet,
        indexByKey,
        graphEdges,
        edgesAt,
        familyIdsAt,
        familyIndexAt,
        scannerKeyCount: scannerKeys.length,
        scannerKeyHash: scannerHashed.hash,
        allFamilyIds,
        sealedFamilyIdByEdgeKey: sealImmutableStringMap(index.familyIdByEdgeKey),
      };
      if (Object.isFrozen(graph.edges)) {
        if (!byEdges) { byEdges = new WeakMap(); cachedEffectivePricingTopology.set(index, byEdges); }
        byEdges.set(graph.edges, topo);
      }
    }
    const { expectedEdgeKeys, encodedKeyAt, expectedSet: expected, indexByKey, edgesAt, familyIndexAt, allFamilyIds, sealedFamilyIdByEdgeKey } = topo;
    if (topo.scannerKeyCount !== graph.scannerEdgeCount ||
        topo.scannerKeyHash !== graph.scannerEdgeKeyHash ||
        (effectiveMids.rows.size > expected.size)) {
      throw new Error("effective pricing index differs from ready Graph");
    }
    if (effectiveMids.rows.size !== expected.size || !effectiveMids.rows.has(expectedEdgeKeys[0]!)) {
      for (const key of effectiveMids.rows.keys()) {
        if (!expected.has(key)) throw new Error("effective pricing index differs from ready Graph");
      }
    }
    diagnostics?.enter("row-classification");
    const canFastDeltaMaps = previous !== null &&
      previous.graph.edges === graph.edges &&
      previous.effectiveMids !== undefined &&
      previous.coverageByEdgeKey.size === expectedEdgeKeys.length &&
      previous.pricingProvenanceByEdgeKey?.size === expectedEdgeKeys.length;
    const forwardOrSameEffectiveSource =
      previous?.effectiveMids !== undefined &&
      (effectiveMids.source.number > previous.effectiveMids.source.number ||
        (effectiveMids.source.number === previous.effectiveMids.source.number &&
          effectiveMids.source.hash.toLowerCase() === previous.effectiveMids.source.hash.toLowerCase())) &&
      effectiveMids.maxInputPathHops === previous.effectiveMids.maxInputPathHops &&
      (effectiveMids.entryTokens?.length ?? 0) === (previous.effectiveMids.entryTokens?.length ?? 0) &&
      (effectiveMids.entryTokens ?? []).every((t, idx) => t === previous.effectiveMids!.entryTokens![idx]);
    const prevFast = canFastDeltaMaps && forwardOrSameEffectiveSource && previous !== null
      ? fastEffectiveCoverageBySnapshot.get(previous)
      : undefined;
    const nativeDelta = prevFast && prevFast.topo === topo && previous?.effectiveMids !== undefined
      ? effectiveNativeChangesSince(
          {
            sourceBlock: graph.sourceBlock,
            sourceBlockHash: graph.sourceBlockHash,
            generation: graph.generation,
            graph,
            effectiveMids,
          },
          previous.effectiveMids,
        )
      : undefined;

    const failures = new Map<string, StateKeyCoverage>();
    const failureCoverage = (status: "rejected" | "unresolved", reason: string): StateKeyCoverage => {
      const old = failures.get(reason);
      if (old !== undefined) return old;
      const coverage: StateKeyCoverage = Object.freeze({ status, reason });
      failures.set(reason, coverage);
      return coverage;
    };
    const currentRows = effectiveMids.rows;

    let coverageByEdgeKey: ReadonlyMap<string, StateKeyCoverage>;
    let pricingProvenanceByEdgeKey: ReadonlyMap<string, StrictPricingProvenance>;
    let codes: Uint8Array;
    let familyIncompleteCounts: Int32Array;
    let nextRefreshedIndices: number[];
    let resolvedBucket: ChunkedCoverageBucket;
    let carriedBucket: ChunkedCoverageBucket;
    let unavailableBucket: ChunkedCoverageBucket;
    let unresolvedBucket: ChunkedCoverageBucket;
    let resolvedSet: EffectiveCoverageKeySet;
    let unavailableSet: EffectiveCoverageKeySet;
    let unresolvedSet: EffectiveCoverageKeySet;
    let refreshedSet: EffectiveCoverageKeySet;
    let carriedSet: EffectiveCoverageKeySet;
    const incompleteFamilyIds: string[] = [];

    if (prevFast && nativeDelta !== undefined && previous !== null) {
      codes = prevFast.codes.slice();
      familyIncompleteCounts = prevFast.familyIncompleteCounts.slice();
      const dirtyIndexSet = new Set<number>(prevFast.refreshedIndices);
      for (let u = 0; u < nativeDelta.updates.length; u++) {
        const idx = indexByKey.get(nativeDelta.updates[u]![0]);
        if (idx !== undefined) dirtyIndexSet.add(idx);
      }
      for (let r = 0; r < nativeDelta.removals.length; r++) {
        const idx = indexByKey.get(nativeDelta.removals[r]!);
        if (idx !== undefined) dirtyIndexSet.add(idx);
      }
      const dirtyIndices = [...dirtyIndexSet].sort((a, b) => a - b);
      const covUpdates: [string, StateKeyCoverage][] = [];
      const provUpdates: [string, StrictPricingProvenance][] = [];
      const dirtyResolvedChunks = new Set<number>();
      const dirtyCarriedChunks = new Set<number>();
      const dirtyUnavailableChunks = new Set<number>();
      const dirtyUnresolvedChunks = new Set<number>();
      nextRefreshedIndices = [];

      for (let d = 0; d < dirtyIndices.length; d++) {
        const i = dirtyIndices[d]!;
        const key = expectedEdgeKeys[i]!;
        const edge = edgesAt[i]!;
        const row = currentRows.get(key);
        if (row && (row.edgeId !== key || (!Object.isFrozen(row) && (row.instanceKey !== edgeInstanceKey(edge) ||
            row.tokenIn.toLowerCase() !== edge.tokenIn.toLowerCase() || row.tokenOut.toLowerCase() !== edge.tokenOut.toLowerCase())))) {
          throw new Error(`effective pricing row differs from ready Graph: ${key}`);
        }
        const oldCode = codes[i]!;
        let newCode: number;
        let nextProv: StrictPricingProvenance;
        let nextCov: StateKeyCoverage;
        if (row?.status === "quoted" && (edge.executionVerification !== "startup-simulation" ||
            effectiveRowExecutionVerified(effectiveMids, row, edge))) {
          if (row.amountIn === null || row.amountIn <= 0n || row.amountOut === null || row.amountOut <= 0n ||
              row.effectiveMid === null || !Number.isFinite(row.effectiveMid) || row.effectiveMid <= 0) {
            throw new Error(`invalid effective pricing row: ${key}`);
          }
          const carried = effectiveMidRowCarried(effectiveMids, row);
          newCode = carried ? 1 : 0;
          nextProv = carried ? "carried" : "refreshed";
          nextCov = SHARED_RESOLVED_COVERAGE;
          if (!carried) nextRefreshedIndices.push(i);
        } else if (row?.status === "no-output" || row?.status === "unsupported" || row?.status === "disabled-for-run") {
          newCode = 2;
          nextProv = "unavailable";
          nextCov = failureCoverage("rejected", `effective-${row.status}`);
        } else {
          newCode = 3;
          nextProv = "unresolved";
          nextCov = failureCoverage("unresolved", row?.status === "quoted"
            ? "effective-execution-unverified" : `effective-${row?.status ?? "missing-row"}`);
        }
        if (oldCode !== newCode) {
          codes[i] = newCode;
          const chunkIdx = (i / COVERAGE_HASH_CHUNK_SIZE) | 0;
          if ((oldCode <= 1) !== (newCode <= 1)) dirtyResolvedChunks.add(chunkIdx);
          if ((oldCode === 1) !== (newCode === 1)) dirtyCarriedChunks.add(chunkIdx);
          if ((oldCode === 2) !== (newCode === 2)) dirtyUnavailableChunks.add(chunkIdx);
          if ((oldCode === 3) !== (newCode === 3)) dirtyUnresolvedChunks.add(chunkIdx);
          if (oldCode === 3) familyIncompleteCounts[familyIndexAt[i]!]!--;
          if (newCode === 3) familyIncompleteCounts[familyIndexAt[i]!]!++;
        }
        const prevCov = previous.coverageByEdgeKey.get(key);
        if (
          prevCov !== nextCov &&
          (!prevCov ||
            prevCov.status !== nextCov.status ||
            (prevCov.status !== "resolved" && nextCov.status !== "resolved" && prevCov.reason !== nextCov.reason))
        ) {
          covUpdates.push([key, nextCov]);
        }
        if (previous.pricingProvenanceByEdgeKey!.get(key) !== nextProv) {
          provUpdates.push([key, nextProv]);
        }
      }

      coverageByEdgeKey = CoverageOverlayMap.apply(previous.coverageByEdgeKey, covUpdates);
      pricingProvenanceByEdgeKey = CoverageOverlayMap.apply(previous.pricingProvenanceByEdgeKey!, provUpdates);

      for (let f = 0; f < allFamilyIds.length; f++) {
        if (familyIncompleteCounts[f]! > 0) incompleteFamilyIds.push(allFamilyIds[f]!);
      }

      diagnostics?.enter("coverage-key-hashes");
      resolvedBucket = updateChunkedCoverageBucket(
        prevFast.resolvedBucket,
        dirtyResolvedChunks,
        codes,
        "resolved",
        expectedEdgeKeys,
        encodedKeyAt,
      );
      carriedBucket = updateChunkedCoverageBucket(
        prevFast.carriedBucket,
        dirtyCarriedChunks,
        codes,
        1,
        expectedEdgeKeys,
        encodedKeyAt,
      );
      unavailableBucket = updateChunkedCoverageBucket(
        prevFast.unavailableBucket,
        dirtyUnavailableChunks,
        codes,
        2,
        expectedEdgeKeys,
        encodedKeyAt,
      );
      unresolvedBucket = updateChunkedCoverageBucket(
        prevFast.unresolvedBucket,
        dirtyUnresolvedChunks,
        codes,
        3,
        expectedEdgeKeys,
        encodedKeyAt,
      );
      resolvedSet = resolvedBucket.set;
      carriedSet = carriedBucket.set;
      unavailableSet = unavailableBucket.set;
      unresolvedSet = unresolvedBucket.set;
      keyCache.resolved = resolvedSet;
      keyCache.carried = carriedSet;
      keyCache.unavailable = unavailableSet;
      keyCache.unresolved = unresolvedSet;
      refreshedSet = effectiveCoverageKeys(
        keyCache,
        "refreshed",
        nextRefreshedIndices.map(i => expectedEdgeKeys[i]!),
      );
    } else {
      const refreshedEdgeKeys: string[] = [];
      const priorEffectiveRows = canFastDeltaMaps ? previous!.effectiveMids!.rows : undefined;
      const mutCoverage = canFastDeltaMaps ? new Map(previous!.coverageByEdgeKey) : new Map<string, StateKeyCoverage>();
      const mutProvenance = canFastDeltaMaps ? new Map(previous!.pricingProvenanceByEdgeKey!) : new Map<string, StrictPricingProvenance>();
      codes = new Uint8Array(expectedEdgeKeys.length);
      familyIncompleteCounts = new Int32Array(allFamilyIds.length);
      nextRefreshedIndices = [];
      for (let i = 0; i < expectedEdgeKeys.length; i++) {
        const key = expectedEdgeKeys[i]!;
        const row = currentRows.get(key);
        if (priorEffectiveRows && row !== undefined && row === priorEffectiveRows.get(key) && row.status !== "quoted" && Object.isFrozen(row)) {
          const st = row.status;
          if (st === "no-output" || st === "unsupported" || st === "disabled-for-run") {
            codes[i] = 2;
          } else {
            codes[i] = 3;
            familyIncompleteCounts[familyIndexAt[i]!]!++;
          }
          continue;
        }
        const edge = edgesAt[i]!;
        if (row && (row.edgeId !== key || (!Object.isFrozen(row) && (row.instanceKey !== edgeInstanceKey(edge) ||
            row.tokenIn.toLowerCase() !== edge.tokenIn.toLowerCase() || row.tokenOut.toLowerCase() !== edge.tokenOut.toLowerCase())))) {
          throw new Error(`effective pricing row differs from ready Graph: ${key}`);
        }
        if (row?.status === "quoted" && (edge.executionVerification !== "startup-simulation" ||
            effectiveRowExecutionVerified(effectiveMids, row, edge))) {
          if (row.amountIn === null || row.amountIn <= 0n || row.amountOut === null || row.amountOut <= 0n ||
              row.effectiveMid === null || !Number.isFinite(row.effectiveMid) || row.effectiveMid <= 0) {
            throw new Error(`invalid effective pricing row: ${key}`);
          }
          const carried = effectiveMidRowCarried(effectiveMids, row);
          codes[i] = carried ? 1 : 0;
          if (!carried) {
            nextRefreshedIndices.push(i);
            refreshedEdgeKeys.push(key);
          }
          mutProvenance.set(key, carried ? "carried" : "refreshed");
          mutCoverage.set(key, SHARED_RESOLVED_COVERAGE);
        } else if (row?.status === "no-output" || row?.status === "unsupported" || row?.status === "disabled-for-run") {
          codes[i] = 2;
          mutProvenance.set(key, "unavailable");
          mutCoverage.set(key, failureCoverage("rejected", `effective-${row.status}`));
        } else {
          codes[i] = 3;
          familyIncompleteCounts[familyIndexAt[i]!]!++;
          mutProvenance.set(key, "unresolved");
          mutCoverage.set(key, failureCoverage("unresolved", row?.status === "quoted"
            ? "effective-execution-unverified" : `effective-${row?.status ?? "missing-row"}`));
        }
      }
      coverageByEdgeKey = CoverageOverlayMap.apply(mutCoverage, []);
      pricingProvenanceByEdgeKey = CoverageOverlayMap.apply(mutProvenance, []);
      for (let f = 0; f < allFamilyIds.length; f++) {
        if (familyIncompleteCounts[f]! > 0) incompleteFamilyIds.push(allFamilyIds[f]!);
      }
      diagnostics?.enter("coverage-key-hashes");
      resolvedBucket = buildFullChunkedCoverageBucket(codes, "resolved", expectedEdgeKeys, encodedKeyAt);
      carriedBucket = buildFullChunkedCoverageBucket(codes, 1, expectedEdgeKeys, encodedKeyAt);
      unavailableBucket = buildFullChunkedCoverageBucket(codes, 2, expectedEdgeKeys, encodedKeyAt);
      unresolvedBucket = buildFullChunkedCoverageBucket(codes, 3, expectedEdgeKeys, encodedKeyAt);
      resolvedSet = resolvedBucket.set;
      carriedSet = carriedBucket.set;
      unavailableSet = unavailableBucket.set;
      unresolvedSet = unresolvedBucket.set;
      keyCache.resolved = resolvedSet;
      keyCache.carried = carriedSet;
      keyCache.unavailable = unavailableSet;
      keyCache.unresolved = unresolvedSet;
      refreshedSet = effectiveCoverageKeys(keyCache, "refreshed", refreshedEdgeKeys);
    }

    diagnostics?.enter("snapshot-publication");
    const coverage: BlockScanStateCoverage = Object.freeze({
      ...raw.coverage,
      expectedEdgeKeys,
      resolvedEdgeKeys: resolvedSet.keys,
      unavailableEdgeKeys: unavailableSet.keys,
      unresolvedEdgeKeys: unresolvedSet.keys,
      refreshedEdgeKeys: refreshedSet.keys,
      carriedEdgeKeys: carriedSet.keys,
      expectedEdgeKeyHash: index.expectedEdgeKeyHash,
      resolvedEdgeKeyHash: resolvedSet.hash,
      unavailableEdgeKeyHash: unavailableSet.hash,
      unresolvedEdgeKeyHash: unresolvedSet.hash,
      refreshedEdgeKeyHash: refreshedSet.hash,
      carriedEdgeKeyHash: carriedSet.hash,
    });
    const incompleteSet = incompleteFamilyIds.length > 0 ? new Set(incompleteFamilyIds) : undefined;
    const snapshot: BlockScanStateSnapshot = Object.freeze({
      ...raw, generation: graph.generation, sourceBlock: graph.sourceBlock,
      sourceBlockHash: graph.sourceBlockHash, graph,
      rawMidSource: Object.freeze({ number: raw.sourceBlock, hash: raw.sourceBlockHash, generation: raw.generation }),
      mids: raw.mids, effectiveMids, coverage, coverageByEdgeKey,
      perBlockRefreshStateKeys: index.perBlockRefreshStateKeys,
      pricingStateKeyByEdgeKey: index.stateKeyByEdgeKey,
      pricingFamilyIdByEdgeKey: sealedFamilyIdByEdgeKey,
      pricingProvenanceByEdgeKey,
      resolvedFamilyIds: incompleteSet === undefined ? allFamilyIds : Object.freeze(allFamilyIds.filter(id => !incompleteSet.has(id))),
      incompleteFamilyIds: Object.freeze(incompleteFamilyIds),
    });
    fastEffectiveCoverageBySnapshot.set(snapshot, {
      topo,
      codes,
      familyIncompleteCounts,
      refreshedIndices: nextRefreshedIndices,
      resolvedBucket,
      carriedBucket,
      unavailableBucket,
      unresolvedBucket,
    });
    const graphFingerprint = strictGraphPublicationFingerprint(graph);
    const publication: StrictPricingPublication = previous === null
      ? Object.freeze({ kind: "baseline", graphFingerprint, snapshot })
      : Object.freeze({ kind: "delta", graphFingerprint,
          previousGeneration: previous.generation, previousSourceBlock: previous.sourceBlock,
          previousSourceBlockHash: previous.sourceBlockHash,
          updates: Object.freeze([]), removals: Object.freeze([]), snapshot });
    const result = Object.freeze({ snapshot, publication, rawBasis: raw });
    diagnosticStatus = "returned";
    return result;
  } finally {
    diagnostics?.finish(graph, diagnosticStatus, "coverage-phase-diagnostics");
  }
}

function reconcileHistoricalRawBasis(
  raw: BlockScanStateSnapshot,
  rawGraph: VerifiedGraphView,
  rawIndex: StrictReadyPricingIndex,
): BlockScanStateSnapshot {
  const oldEdges = new Map(raw.graph.edges.map(edge => [blockScanEdgeKey(edge), edge]));
  const mids = new Map<string, RouteVenueMid>();
  const coverageByEdgeKey = new Map<string, StateKeyCoverage>();
  const pricingProvenanceByEdgeKey = new Map<string, StrictPricingProvenance>();
  const expectedEdgeKeys: string[] = [];
  const resolvedEdgeKeys: string[] = [];
  const unavailableEdgeKeys: string[] = [];
  const unresolvedEdgeKeys: string[] = [];
  const carriedEdgeKeys: string[] = [];
  const familyIds = new Set<string>();
  const incompleteFamilyIds = new Set<string>();
  const resolvedCov: StateKeyCoverage = Object.freeze({ status: "resolved" });
  const unresolvedCov: StateKeyCoverage = Object.freeze({ status: "unresolved", reason: "ready-reconciled-raw" });
  for (const edge of rawGraph.edges) {
    const key = blockScanEdgeKey(edge);
    const familyId = rawIndex.familyIdByEdgeKey.get(key);
    const stateKey = rawIndex.stateKeyByEdgeKey.get(key);
    if (!familyId || !stateKey) continue;
    expectedEdgeKeys.push(key);
    familyIds.add(familyId);
    const oldEdge = oldEdges.get(key);
    const oldMid = raw.mids.get(key);
    if (oldEdge && sameEdgeContract(oldEdge, edge) &&
        raw.pricingStateKeyByEdgeKey?.get(key) === stateKey &&
        raw.pricingFamilyIdByEdgeKey?.get(key) === familyId &&
        oldMid !== undefined && raw.coverageByEdgeKey.get(key)?.status === "resolved") {
      mids.set(key, strictMidForEdge(oldMid, edge));
      resolvedEdgeKeys.push(key);
      carriedEdgeKeys.push(key);
      coverageByEdgeKey.set(key, resolvedCov);
      pricingProvenanceByEdgeKey.set(key, "carried");
    } else {
      unresolvedEdgeKeys.push(key);
      incompleteFamilyIds.add(familyId);
      coverageByEdgeKey.set(key, unresolvedCov);
      pricingProvenanceByEdgeKey.set(key, "unresolved");
    }
  }
  expectedEdgeKeys.sort();
  resolvedEdgeKeys.sort();
  unavailableEdgeKeys.sort();
  unresolvedEdgeKeys.sort();
  carriedEdgeKeys.sort();
  const coverage: BlockScanStateCoverage = Object.freeze({
    ...raw.coverage,
    expectedEdgeKeys: Object.freeze(expectedEdgeKeys),
    resolvedEdgeKeys: Object.freeze(resolvedEdgeKeys),
    unavailableEdgeKeys: Object.freeze(unavailableEdgeKeys),
    unresolvedEdgeKeys: Object.freeze(unresolvedEdgeKeys),
    refreshedEdgeKeys: Object.freeze([]),
    carriedEdgeKeys: Object.freeze(carriedEdgeKeys),
    expectedEdgeKeyHash: rawIndex.expectedEdgeKeyHash,
    resolvedEdgeKeyHash: exactSetHash(resolvedEdgeKeys),
    unavailableEdgeKeyHash: exactSetHash(unavailableEdgeKeys),
    unresolvedEdgeKeyHash: exactSetHash(unresolvedEdgeKeys),
    refreshedEdgeKeyHash: exactSetHash([]),
    carriedEdgeKeyHash: exactSetHash(carriedEdgeKeys),
  });
  return Object.freeze({
    ...raw,
    generation: rawGraph.generation,
    sourceBlock: rawGraph.sourceBlock,
    sourceBlockHash: rawGraph.sourceBlockHash,
    graph: rawGraph,
    perBlockRefreshStateKeys: rawIndex.perBlockRefreshStateKeys,
    mids,
    coverage,
    coverageByEdgeKey,
    pricingStateKeyByEdgeKey: rawIndex.stateKeyByEdgeKey,
    pricingFamilyIdByEdgeKey: rawIndex.familyIdByEdgeKey,
    pricingProvenanceByEdgeKey,
    resolvedFamilyIds: Object.freeze([...familyIds].filter(id => !incompleteFamilyIds.has(id)).sort()),
    incompleteFamilyIds: Object.freeze([...incompleteFamilyIds].sort()),
  });
}

/** Reconcile raw observations at the original anchor; no old row becomes fresh.
 * The caller has already authenticated the parent and the sealed Ready. Only
 * newly selected instances may be read; current index/edge contracts must agree
 * for every retained observation before it can be reused.
 */
export function reconcileLiveContinuationRawPricing(
  session: StrictProductionRuntimeSession,
  graph: VerifiedGraphView,
  previous: BlockScanStateSnapshot,
): BlockScanStateSnapshot {
  assert(sameCanonicalSource(sourceFor(graph), {number:previous.sourceBlock,hash:previous.sourceBlockHash,
    generation:previous.generation}), "continuation raw source changed");
  assert(previous.coverage.expectedReadKeys.length === 0 && !previous.coverageByReadKey.size &&
    !previous.freshnessByReadKey.size && !previous.stateByStateKey.size, "unsupported raw read layout");
  const oldEdges = new Map(previous.graph.edges.map(edge => [blockScanEdgeKey(edge), edge]));
  const index = session.pricingIndex();
  const oldPerBlock = new Set(previous.perBlockRefreshStateKeys);
  const newPerBlock = new Set(index.perBlockRefreshStateKeys);
  for (const edge of graph.edges) {
    const key = blockScanEdgeKey(edge), old = oldEdges.get(key);
    if (!old) continue;
    assert.deepEqual(edge, old, "retained raw edge metadata changed");
    const state = index.stateKeyByEdgeKey.get(key);
    assert.equal(state, previous.pricingStateKeyByEdgeKey?.get(key), "retained raw state key changed");
    assert.equal(index.familyIdByEdgeKey.get(key), previous.pricingFamilyIdByEdgeKey?.get(key),
      "retained raw Family changed");
    if (state !== undefined) assert.equal(newPerBlock.has(state), oldPerBlock.has(state), "retained refresh policy changed");
  }
  assert(session.edges.every(edge => !oldEdges.has(blockScanEdgeKey(edge))), "continuation reread a retained instance");
  return buildStrictPricingSnapshot(session, graph, { previous, reuseSameSource: true }).snapshot;
}

function buildStrictPricingSnapshot(
  session: StrictProductionRuntimeSession,
  graph: VerifiedGraphView,
  input: {
    readonly previous: BlockScanStateSnapshot | null;
    readonly canonicalActivity?: StrictCanonicalActivityProof;
    /** Private to authenticated same-source membership reconciliation above. */
    readonly reuseSameSource?: boolean;
  },
): StrictPricingBuildResult {
  assertSessionGraphSource(session, graph);
  const sessionCoveredEdgeIds = new Set(session.edges.map(blockScanEdgeKey));
  const pricingIndex = session.pricingIndex();
  const perBlockRefresh = new Set(pricingIndex.perBlockRefreshStateKeys);
  const graphFingerprint = strictGraphPublicationFingerprint(graph);
  // Pricing capability is independent of strategy admission. A declared
  // Credit quote can be displayed without making a standing debt searchable.
  const pricedEdgeKeys = new Set(pricingIndex.expectedEdgeKeys);
  const scannerKeys = graph.edges.filter(scannerConsumesEdge).map(blockScanEdgeKey);
  if (
    scannerKeys.length !== graph.scannerEdgeCount ||
    exactSetHash(scannerKeys) !== graph.scannerEdgeKeyHash ||
    scannerKeys.some(key => !pricedEdgeKeys.has(key)) ||
    pricedEdgeKeys.size !== pricingIndex.expectedEdgeKeys.length ||
    exactSetHash([...pricedEdgeKeys]) !== pricingIndex.expectedEdgeKeyHash ||
    pricingIndex.readyGraphContractFingerprint !==
      strictReadyGraphContractFingerprint(graph.edges)
  ) {
    throw new Error("strict pricing index differs from ready Graph");
  }
  const previousEdgeByKey = new Map(
    (input.previous?.graph.edges ?? []).map((edge) => [
      blockScanEdgeKey(edge),
      edge,
    ] as const),
  );
  /*
   * A strict ready Graph is immutable between source generations. Once that
   * publication fingerprint and the expected edge set are unchanged, retain
   * the previous maps and delta only refreshed/status-changing entries. A
   * bootstrap or topology change uses the full assembly below; no carry is
   * authorized merely because a map happens to be available.
   */
  const previous = input.previous;
  const canDeltaPublish = previous !== null &&
    strictGraphPublicationFingerprint(previous.graph) === graphFingerprint &&
    previous.coverage.expectedEdgeKeys.length === pricedEdgeKeys.size &&
    previous.coverage.expectedEdgeKeyHash === pricingIndex.expectedEdgeKeyHash &&
    previous.coverageByEdgeKey.size === pricedEdgeKeys.size &&
    previous.pricingProvenanceByEdgeKey !== undefined &&
    previous.pricingProvenanceByEdgeKey.size === pricedEdgeKeys.size &&
    previous.pricingStateKeyByEdgeKey !== undefined &&
    previous.pricingStateKeyByEdgeKey.size === pricedEdgeKeys.size &&
    previous.pricingFamilyIdByEdgeKey !== undefined &&
    previous.pricingFamilyIdByEdgeKey.size === pricedEdgeKeys.size;
  const previousForDelta = canDeltaPublish ? previous : null;
  const fullMids = canDeltaPublish ? null : new Map<string, RouteVenueMid>();
  const midUpdates: (readonly [string, RouteVenueMid])[] = [];
  const midRemovals: string[] = [];
  const fullCoverageByEdgeKey = canDeltaPublish
    ? null
    : new Map<string, StateKeyCoverage>();
  const coverageUpdates: [string, StateKeyCoverage][] = [];
  const fullPricingProvenanceByEdgeKey = canDeltaPublish
    ? null
    : new Map<string, StrictPricingProvenance>();
  const pricingProvenanceUpdates: [string, StrictPricingProvenance][] = [];
  const fullPricingStateKeyByEdgeKey = canDeltaPublish
    ? null
    : new Map<string, string>();
  const fullPricingFamilyIdByEdgeKey = canDeltaPublish
    ? null
    : new Map<string, string>();
  const recordCoverage = (
    edgeKey: string,
    coverage: StateKeyCoverage,
  ): void => {
    if (canDeltaPublish) {
      const previousCoverage = previousForDelta!.coverageByEdgeKey.get(edgeKey);
      if (!sameStateKeyCoverage(previousCoverage, coverage)) {
        coverageUpdates.push([edgeKey, coverage]);
      }
      return;
    }
    fullCoverageByEdgeKey!.set(edgeKey, coverage);
  };
  const recordProvenance = (
    edgeKey: string,
    provenance: StrictPricingProvenance,
  ): void => {
    if (canDeltaPublish) {
      if (
        previousForDelta!.pricingProvenanceByEdgeKey!.get(edgeKey) !==
          provenance
      ) {
        pricingProvenanceUpdates.push([edgeKey, provenance]);
      }
      return;
    }
    fullPricingProvenanceByEdgeKey!.set(edgeKey, provenance);
  };
  const recordMid = (edgeKey: string, mid: RouteVenueMid): void => {
    if (canDeltaPublish) {
      if (previousForDelta!.mids.get(edgeKey) !== mid) {
        midUpdates.push(Object.freeze([edgeKey, mid] as const));
      }
      return;
    }
    fullMids!.set(edgeKey, mid);
  };
  const removeMid = (edgeKey: string): void => {
    if (canDeltaPublish && previousForDelta!.mids.has(edgeKey)) {
      midRemovals.push(edgeKey);
    }
  };
  const familyIds = new Set<string>();
  const incompleteFamilyIds = new Set<string>();
  const refreshedEdgeKeys: string[] = [];
  const carriedEdgeKeys: string[] = [];
  const expectedEdgeKeys: string[] = [];
  const resolvedEdgeKeys: string[] = [];
  const unavailableEdgeKeys: string[] = [];
  const unresolvedEdgeKeys: string[] = [];
  for (const edge of graph.edges) {
    const edgeKey = blockScanEdgeKey(edge);
    if (!pricedEdgeKeys.has(edgeKey)) continue;
    expectedEdgeKeys.push(edgeKey);
    const covered = sessionCoveredEdgeIds.has(edgeKey);
    const familyId = pricingIndex.familyIdByEdgeKey.get(edgeKey);
    const stateKey = pricingIndex.stateKeyByEdgeKey.get(edgeKey);
    if (familyId === undefined || stateKey === undefined) {
      throw new Error(`strict ready pricing index omits ${edgeKey}`);
    }
    if (covered) {
      if (
        session.familyIdForEdge(edge) !== familyId ||
        session.stateKeyForEdge(edge) !== stateKey
      ) {
        throw new Error(`strict pricing session contract differs at ${edgeKey}`);
      }
    }
    familyIds.add(familyId);
    if (!canDeltaPublish) {
      fullPricingStateKeyByEdgeKey!.set(edgeKey, stateKey);
      fullPricingFamilyIdByEdgeKey!.set(edgeKey, familyId);
    }
    const current = covered
      ? session.currentPricingForEdge(edge)
      : null;
    if (current === null) {
      if (input.reuseSameSource && previousEdgeByKey.has(edgeKey)) {
        const status = previous!.coverageByEdgeKey.get(edgeKey);
        const provenance = previous!.pricingProvenanceByEdgeKey?.get(edgeKey);
        assert(status && provenance, "retained raw observation lacks provenance");
        recordCoverage(edgeKey, status);
        recordProvenance(edgeKey, provenance);
        if (status.status === "resolved") {
          const mid = previous!.mids.get(edgeKey);
          assert(mid && (provenance === "refreshed" || provenance === "carried"), "invalid retained raw price");
          recordMid(edgeKey, mid);
          resolvedEdgeKeys.push(edgeKey);
          (provenance === "refreshed" ? refreshedEdgeKeys : carriedEdgeKeys).push(edgeKey);
        } else if (status.status === "rejected") {
          assert.equal(provenance, "unavailable");
          unavailableEdgeKeys.push(edgeKey);
        } else {
          assert.equal(provenance, "unresolved");
          unresolvedEdgeKeys.push(edgeKey);
          incompleteFamilyIds.add(familyId);
        }
        continue;
      }
      const carried = perBlockRefresh.has(stateKey) ? null : compatibleCarryForEdge({
        edge,
        edgeKey,
        stateKey,
        previous: input.previous,
        previousEdge: previousEdgeByKey.get(edgeKey),
        canonicalActivity: input.canonicalActivity,
        source: sourceFor(graph),
        familyId,
      });
      if (carried?.kind === "priced") {
        const mid = canDeltaPublish
          ? previousForDelta!.mids.get(edgeKey) ?? strictMidForEdge(carried.mid, edge)
          : strictMidForEdge(carried.mid, edge);
        recordMid(edgeKey, mid);
        resolvedEdgeKeys.push(edgeKey);
        carriedEdgeKeys.push(edgeKey);
        recordProvenance(edgeKey, "carried");
        recordCoverage(edgeKey, Object.freeze({ status: "resolved" as const }));
        continue;
      }
      if (carried?.kind === "unavailable") {
        unavailableEdgeKeys.push(edgeKey);
        removeMid(edgeKey);
        recordProvenance(edgeKey, "unavailable");
        recordCoverage(edgeKey, Object.freeze({
          status: "rejected" as const,
          reason: carried.reason,
        }));
        continue;
      }
      unresolvedEdgeKeys.push(edgeKey);
      incompleteFamilyIds.add(familyId);
      const reason = input.previous === null
        ? "bootstrap-missing-current-pricing"
        : "no-compatible-carry-base";
      removeMid(edgeKey);
      recordProvenance(edgeKey, "unresolved");
      recordCoverage(edgeKey, Object.freeze({
        status: "unresolved" as const,
        reason,
      }));
      continue;
    }
    if (current.status === "unresolved") {
      unresolvedEdgeKeys.push(edgeKey);
      incompleteFamilyIds.add(familyId);
      removeMid(edgeKey);
      recordProvenance(edgeKey, "unresolved");
      recordCoverage(edgeKey, Object.freeze({
        status: "unresolved" as const,
        reason: current.reason,
      }));
      continue;
    }
    if (current.status === "behavior-proven-unavailable") {
      unavailableEdgeKeys.push(edgeKey);
      removeMid(edgeKey);
      recordProvenance(edgeKey, "unavailable");
      recordCoverage(edgeKey, Object.freeze({
        status: "rejected" as const,
        reason: current.reason,
      }));
      continue;
    }
    resolvedEdgeKeys.push(edgeKey);
    refreshedEdgeKeys.push(edgeKey);
    recordProvenance(edgeKey, "refreshed");
    recordCoverage(edgeKey, Object.freeze({ status: "resolved" as const }));
    recordMid(edgeKey, strictMidForEdge(current.mid, edge));
  }
  expectedEdgeKeys.sort();
  resolvedEdgeKeys.sort();
  unavailableEdgeKeys.sort();
  unresolvedEdgeKeys.sort();
  refreshedEdgeKeys.sort();
  carriedEdgeKeys.sort();
  const expectedEdgeKeyHash = exactSetHash(expectedEdgeKeys);
  const resolvedEdgeKeyHash = exactSetHash(resolvedEdgeKeys);
  const unavailableEdgeKeyHash = exactSetHash(unavailableEdgeKeys);
  const unresolvedEdgeKeyHash = exactSetHash(unresolvedEdgeKeys);
  if (
    refreshedEdgeKeys.length + carriedEdgeKeys.length +
        unavailableEdgeKeys.length + unresolvedEdgeKeys.length !==
      expectedEdgeKeys.length
  ) {
    throw new Error("strict pricing edge partition violates expected count invariant");
  }
  if (
    expectedEdgeKeys.length !== pricedEdgeKeys.size ||
    expectedEdgeKeyHash !== pricingIndex.expectedEdgeKeyHash
  ) {
    throw new Error("strict pricing edge partition differs from ready Graph");
  }
  const coverageMapsUnchanged = canDeltaPublish &&
    previousForDelta!.coverage.expectedEdgeKeyHash ===
      expectedEdgeKeyHash &&
    previousForDelta!.coverage.resolvedEdgeKeyHash ===
      resolvedEdgeKeyHash &&
    previousForDelta!.coverage.unavailableEdgeKeyHash ===
      unavailableEdgeKeyHash &&
    previousForDelta!.coverage.unresolvedEdgeKeyHash ===
      unresolvedEdgeKeyHash &&
    coverageUpdates.length === 0;
  const coverageByEdgeKey = coverageMapsUnchanged
    ? previousForDelta!.coverageByEdgeKey
    : canDeltaPublish
      ? deltaMap(previousForDelta!.coverageByEdgeKey, coverageUpdates, [])
      : fullCoverageByEdgeKey!;
  const mids = canDeltaPublish
    ? deltaMap(previousForDelta!.mids, midUpdates, midRemovals)
    : fullMids!;
  const pricingProvenanceByEdgeKey = canDeltaPublish
    ? deltaMap(
        previousForDelta!.pricingProvenanceByEdgeKey!,
        pricingProvenanceUpdates,
        [],
      )
    : fullPricingProvenanceByEdgeKey!;
  const pricingStateKeyByEdgeKey = canDeltaPublish
    ? previousForDelta!.pricingStateKeyByEdgeKey!
    : fullPricingStateKeyByEdgeKey!;
  const pricingFamilyIdByEdgeKey = canDeltaPublish
    ? previousForDelta!.pricingFamilyIdByEdgeKey!
    : fullPricingFamilyIdByEdgeKey!;
  const coverageByReadKey = canDeltaPublish &&
      previousForDelta!.coverageByReadKey.size === 0
    ? previousForDelta!.coverageByReadKey
    : new Map();
  const freshnessByReadKey = canDeltaPublish &&
      previousForDelta!.freshnessByReadKey.size === 0
    ? previousForDelta!.freshnessByReadKey
    : new Map();
  const stateByStateKey = canDeltaPublish &&
      previousForDelta!.stateByStateKey.size === 0
    ? previousForDelta!.stateByStateKey
    : new Map();
  const coverage: BlockScanStateCoverage = Object.freeze({
    expectedStateKeys: Object.freeze([]),
    resolvedStateKeys: Object.freeze([]),
    unresolvedStateKeys: Object.freeze([]),
    expectedReadKeys: Object.freeze([]),
    resolvedReadKeys: Object.freeze([]),
    unresolvedReadKeys: Object.freeze([]),
    expectedEdgeKeys: Object.freeze(expectedEdgeKeys),
    resolvedEdgeKeys: Object.freeze(resolvedEdgeKeys),
    unavailableEdgeKeys: Object.freeze(unavailableEdgeKeys),
    unresolvedEdgeKeys: Object.freeze(unresolvedEdgeKeys),
    expectedStateKeyHash: exactSetHash([]),
    resolvedStateKeyHash: exactSetHash([]),
    unresolvedStateKeyHash: exactSetHash([]),
    expectedReadKeyHash: exactSetHash([]),
    resolvedReadKeyHash: exactSetHash([]),
    unresolvedReadKeyHash: exactSetHash([]),
    expectedEdgeKeyHash,
    resolvedEdgeKeyHash,
    unavailableEdgeKeyHash,
    unresolvedEdgeKeyHash,
    refreshedEdgeKeys: Object.freeze(refreshedEdgeKeys),
    carriedEdgeKeys: Object.freeze(carriedEdgeKeys),
    refreshedEdgeKeyHash: exactSetHash(refreshedEdgeKeys),
    carriedEdgeKeyHash: exactSetHash(carriedEdgeKeys),
  });
  const snapshot: BlockScanStateSnapshot = Object.freeze({
    perBlockRefreshStateKeys: pricingIndex.perBlockRefreshStateKeys,
    generation: graph.generation,
    sourceBlock: graph.sourceBlock,
    sourceBlockHash: graph.sourceBlockHash,
    graph,
    mids,
    coverageByReadKey,
    coverageByEdgeKey,
    freshnessByReadKey,
    stateByStateKey,
    resolvedFamilyIds: Object.freeze(
      [...familyIds].filter((familyId) =>
        !incompleteFamilyIds.has(familyId)
      ).sort(),
    ),
    incompleteFamilyIds: Object.freeze(
      [...incompleteFamilyIds].sort(),
    ),
    coverage,
    pricingProvenanceByEdgeKey,
    pricingStateKeyByEdgeKey,
    pricingFamilyIdByEdgeKey,
    laneTelemetry: Object.freeze([]),
    familyTelemetry: Object.freeze([]),
  });
  const publication: StrictPricingPublication = canDeltaPublish
    ? Object.freeze({
        kind: "delta" as const,
        graphFingerprint,
        previousGeneration: previousForDelta!.generation,
        previousSourceBlock: previousForDelta!.sourceBlock,
        previousSourceBlockHash: previousForDelta!.sourceBlockHash,
        updates: Object.freeze(midUpdates),
        removals: Object.freeze(midRemovals),
        snapshot,
      })
    : Object.freeze({
        kind: "baseline" as const,
        graphFingerprint,
        snapshot,
      });
  return Object.freeze({ snapshot, publication });
}

function completePricingResult(
  snapshot: BlockScanStateSnapshot,
): BlockScanStatePrepareResult {
  const degraded = snapshot.coverage.unresolvedEdgeKeys.length > 0;
  return Object.freeze({
    status: degraded ? "degraded" as const : "complete" as const,
    generation: snapshot.generation,
    sourceBlock: snapshot.sourceBlock,
    sourceBlockHash: snapshot.sourceBlockHash,
    coverage: snapshot.coverage,
    issues: Object.freeze([]),
    laneTelemetry: Object.freeze([]),
    familyTelemetry: Object.freeze([]),
    snapshot,
  });
}

function strictGraphPublicationFingerprint(graph: VerifiedGraphView): string {
  return [
    graph.orderedEdgeHash,
    graph.metadataHash,
    graph.ownershipHash,
    String(graph.scannerEdgeCount),
    graph.scannerEdgeKeyHash,
  ].join("\u001f");
}

function strictMidForEdge(
  mid: RouteVenueMid,
  edge: VerifiedGraphView["edges"][number],
): RouteVenueMid {
  return Object.freeze({
    ...mid,
    edges: [edge],
  });
}

function sameStateKeyCoverage(
  left: StateKeyCoverage | undefined,
  right: StateKeyCoverage,
): boolean {
  if (left === undefined || left.status !== right.status) return false;
  if (right.status === "resolved") return true;
  return "reason" in left && left.reason === right.reason;
}

function compatibleCarryForEdge(input: {
  readonly edge: VerifiedGraphView["edges"][number];
  readonly edgeKey: string;
  readonly stateKey: string | null;
  readonly previous: BlockScanStateSnapshot | null;
  readonly previousEdge: VerifiedGraphView["edges"][number] | undefined;
  readonly canonicalActivity: StrictCanonicalActivityProof | undefined;
  readonly source: CanonicalSource;
  readonly familyId: string;
}):
  | { readonly kind: "priced"; readonly mid: RouteVenueMid }
  | { readonly kind: "unavailable"; readonly reason: string }
  | null {
  const {
    edge,
    edgeKey,
    stateKey,
    previous,
    previousEdge,
    canonicalActivity,
    source,
    familyId,
  } = input;
  if (
    previous === null ||
    previousEdge === undefined ||
    stateKey === null ||
    canonicalActivity === undefined ||
    canonicalActivity.complete !== true ||
    !sameCanonicalSource(canonicalActivity.source, source) ||
    source.number <= previous.sourceBlock ||
    source.generation <= previous.generation ||
    !sameEdgeContract(previousEdge, edge)
  ) return null;
  if (canonicalActivity.touchedStateKeys.has(stateKey)) return null;
  const previousStateKey = previous.pricingStateKeyByEdgeKey?.get(edgeKey);
  if (previousStateKey !== stateKey) return null;
  const previousFamilyId = previous.pricingFamilyIdByEdgeKey?.get(edgeKey);
  if (previousFamilyId !== familyId) return null;
  const previousProvenance = previous.pricingProvenanceByEdgeKey?.get(edgeKey);
  if (
    previousProvenance === "unavailable" &&
    previous.coverageByEdgeKey.get(edgeKey)?.status === "rejected"
  ) {
    const previousCoverage = previous.coverageByEdgeKey.get(edgeKey);
    if (previousCoverage?.status === "rejected") {
      const reason = previousCoverage.reason;
      return reason.trim().length > 0
        ? { kind: "unavailable", reason }
        : null;
    }
  }
  if (previousProvenance !== "refreshed" && previousProvenance !== "carried") {
    return null;
  }
  if (previous.coverageByEdgeKey.get(edgeKey)?.status !== "resolved") return null;
  const mid = previous.mids.get(edgeKey);
  return mid === undefined ? null : { kind: "priced", mid };
}

function sameCanonicalSource(left: CanonicalSource, right: CanonicalSource): boolean {
  return left.number === right.number &&
    left.generation === right.generation &&
    left.hash.toLowerCase() === right.hash.toLowerCase();
}

function sameEdgeContract(
  left: VerifiedGraphView["edges"][number],
  right: VerifiedGraphView["edges"][number],
): boolean {
  return blockScanEdgeKey(left) === blockScanEdgeKey(right) &&
    left.adapterId === right.adapterId &&
    left.target.toLowerCase() === right.target.toLowerCase() &&
    left.tokenIn.toLowerCase() === right.tokenIn.toLowerCase() &&
    left.tokenOut.toLowerCase() === right.tokenOut.toLowerCase() &&
    left.slotKind === right.slotKind &&
    (left.protocolAction ?? "") === (right.protocolAction ?? "") &&
    left.edgeKind === right.edgeKind &&
    left.leavesStandingPosition === right.leavesStandingPosition &&
    left.executionVerification === right.executionVerification &&
    left.stateResourceKey === right.stateResourceKey &&
    JSON.stringify(left.stateResourceKeys === undefined ? null : normalizeStateResourceKeys(left.stateResourceKeys)) ===
      JSON.stringify(right.stateResourceKeys === undefined ? null : normalizeStateResourceKeys(right.stateResourceKeys)) &&
    left.observationTarget === right.observationTarget &&
    left.observationPoolId === right.observationPoolId &&
    (left.instanceKey ?? "") === (right.instanceKey ?? "") &&
    (left.executionVariantKey ?? "") === (right.executionVariantKey ?? "");
}

function buildStrictFundingSnapshot(
  projection: StrictFundingRuntimeProjection,
  graph: VerifiedGraphView,
): FlashFundingSnapshot {
  const coverageByFundingId = new Map<string, StateKeyCoverage>();
  const freshnessByFundingId = new Map<
    string,
    ReadonlyMap<string, FlashFundingFreshnessProof>
  >();
  const expectedKeys: string[] = [];
  const resolvedKeys: string[] = [];
  const unresolvedKeys: string[] = [];
  for (const outcome of projection.outcomes) {
    if (
      outcome.source.number !== graph.sourceBlock ||
      outcome.source.hash.toLowerCase() !== graph.sourceBlockHash.toLowerCase() ||
      outcome.source.generation !== graph.generation
    ) {
      throw new Error("strict Funding projection differs from ready Graph source");
    }
    if (coverageByFundingId.has(outcome.fundingId)) {
      throw new Error(`strict Funding projection duplicates ${outcome.fundingId}`);
    }
    expectedKeys.push(outcome.fundingId);
    if (outcome.status !== "verified") {
      unresolvedKeys.push(outcome.fundingId);
      coverageByFundingId.set(outcome.fundingId, Object.freeze({
        status: "unresolved" as const,
        reason: `${outcome.status}:${outcome.reasonCode}`,
      }));
      continue;
    }
    const receipt = outcome.workReceipt;
    if (
      receipt === null ||
      receipt.stage !== "pricing-current" ||
      receipt.familyId !== outcome.familyId ||
      receipt.source.number !== outcome.source.number ||
      receipt.source.hash.toLowerCase() !== outcome.source.hash.toLowerCase() ||
      receipt.source.generation !== outcome.source.generation ||
      receipt.generation !== outcome.source.generation ||
      receipt.failureStage !== null ||
      receipt.subjectKey.length === 0 ||
      receipt.dedupeKey === null ||
      receipt.dedupeKey.length === 0 ||
      outcome.trustedResultsFingerprint === null ||
      outcome.trustedResultsFingerprint.length === 0 ||
      outcome.evidenceRefs.length === 0
    ) {
      throw new Error(
        `verified strict Funding lacks work provenance ${outcome.fundingId}`,
      );
    }
    resolvedKeys.push(outcome.fundingId);
    coverageByFundingId.set(
      outcome.fundingId,
      Object.freeze({ status: "resolved" as const }),
    );
    freshnessByFundingId.set(outcome.fundingId, new Map([[outcome.stateKey,
      Object.freeze({
        kind: "strict-work" as const,
        source: Object.freeze({ ...outcome.source }),
        subjectKey: receipt.subjectKey,
        dedupeKey: receipt.dedupeKey,
        trustedResultsFingerprint: outcome.trustedResultsFingerprint,
        evidenceFingerprint: exactSetHash(outcome.evidenceRefs),
      }),
    ]]));
  }
  expectedKeys.sort();
  resolvedKeys.sort();
  unresolvedKeys.sort();
  const sources = new Map(projection.sources);
  for (const [token, source] of sources) {
    if (
      source.amount <= 0n ||
      source.fundingId === undefined ||
      coverageByFundingId.get(source.fundingId)?.status !== "resolved"
    ) {
      throw new Error(`strict Funding source is not resolved for ${token}`);
    }
  }
  const coverage: FlashFundingCoverage = Object.freeze({
    expectedKeys: Object.freeze(expectedKeys),
    resolvedKeys: Object.freeze(resolvedKeys),
    unresolvedKeys: Object.freeze(unresolvedKeys),
    expectedHash: exactSetHash(expectedKeys),
    resolvedHash: exactSetHash(resolvedKeys),
    unresolvedHash: exactSetHash(unresolvedKeys),
  });
  return new FlashFundingSnapshot(
    graph.generation,
    graph.sourceBlock,
    graph.sourceBlockHash,
    coverage,
    coverageByFundingId,
    freshnessByFundingId,
    sources,
  );
}

function fundingAssetsKey(assets: readonly string[]): string {
  return [...new Set(assets.map((asset) => asset.toLowerCase()))].sort().join(",");
}

function sourceFor(graph: VerifiedGraphView): CanonicalSource {
  return Object.freeze({
    number: graph.sourceBlock,
    hash: graph.sourceBlockHash,
    generation: graph.generation,
  });
}

/** Synchronous wall/CPU evidence only; never exclusive GC or scheduling attribution. */
function diagnosePricingSync<T>(graph: VerifiedGraphView, phase: string, work: () => T): T {
  if (process.env.SEARCHER_STATE_LATENCY_DIAGNOSTICS !== "1") return work();
  const diagnostics = beginPricingPhaseDiagnostics(true, phase);
  let status: PricingPhaseStatus = "failed";
  try {
    const result = work();
    status = "returned";
    return result;
  } finally {
    diagnostics?.finish(graph, status, "pricing-local-phase");
  }
}

function controlFor(
  deadlineAtMs: number,
  signal: AbortSignal | undefined,
): { readonly deadlineAtMs: number; readonly signal?: AbortSignal } {
  return Object.freeze({
    deadlineAtMs,
    ...(signal === undefined ? {} : { signal }),
  });
}

function assertWorkOpen(
  deadlineAtMs: number,
  signal: AbortSignal | undefined,
): void {
  if (!Number.isFinite(deadlineAtMs) || Date.now() >= deadlineAtMs) {
    throw new Error("strict current runtime deadline expired");
  }
  if (signal?.aborted) {
    throw signal.reason ?? new Error("strict current runtime aborted");
  }
}

function assertSessionGraphSource(
  session: StrictProductionRuntimeSession,
  graph: VerifiedGraphView,
): void {
  if (
    session.source.number !== graph.sourceBlock ||
    session.source.hash.toLowerCase() !== graph.sourceBlockHash.toLowerCase() ||
    session.source.generation !== graph.generation
  ) {
    throw new Error("strict session source differs from current GraphView");
  }
}
