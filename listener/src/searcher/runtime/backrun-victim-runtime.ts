import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { loadBotVmRuntimeCode } from "../../shared/executor/botvm-executor.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import { BackrunOverlayGraph } from "../backrun/backrun-overlay-graph.js";
import { BackrunRouteCompilerImpl } from "../backrun/backrun-route-compiler.js";
import {
  parseHexQuantity,
  toHexQuantity,
  type BackrunBlockHeader,
  type BackrunCollector,
  type BackrunPendingTxEvent,
  type BackrunPostVictimEdgeQuote,
} from "../backrun/types.js";
import {
  createHttpBackrunRpcTransport,
  VictimOverlayEvaluator,
  type BackrunEvaluatedWave,
  type BackrunEvaluationReport,
  type BackrunRpcTransport,
  type PublicBucketBOptions,
  type Round2ProbeMeasurement,
} from "../backrun/victim-evaluator.js";
import { classifyVictimLogs } from "../backrun/victim-touch.js";
import type {
  BuilderStateStreamKeepaliveEvent,
  BuilderStateStreamSnapshot,
} from "../orderflow/builder-state-stream-source.js";
import { PinnedRethQuoteBackend } from "../pinned-reth-quote-backend.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import {
  computeStateDiffDigest,
  isPrecompileOrZeroAddress,
  type SanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";
import { DEFAULT_CREDIT_LIVE_MARKER_PATH } from "../standing-guard.js";
import type { StrictProductionRuntimeSession } from "../strict-production-runtime-session.js";
import type { CanonicalSource } from "../venues/adapter-request-program.js";
import type { assembleLiveBlockScanRuntime } from "./live-blockscan-runtime.js";

/**
 * Victim trigger mode of the BlockScan runtime.
 *
 * The BlockScan runtime keeps advancing current-N pricing every block (same
 * catch-up, touch, reorg and continuation code). This module only adds the
 * backrun-specific stage on top of it: classify the victim's simulated logs with
 * the runtime's own touch resolver, probe the impacted edges after the victim,
 * enumerate cycles on a read-only overlay and size/verify them with the shared
 * `EthSimulateV1Simulator` (prefixCalls = [victim]).
 */

type LiveBlockScanRuntime = Awaited<ReturnType<typeof assembleLiveBlockScanRuntime>>;

const COMPILER_REFRESH_INTERVAL_BLOCKS = 50;

export interface BackrunVictimRuntimeOptions {
  readonly runtime: LiveBlockScanRuntime;
  readonly provider: ethers.JsonRpcProvider;
  readonly rpcUrl: string;
  readonly executorAddress: string;
  readonly ownerAddress: string;
  /** Dry-run injects the local runtime code; live verifies the deployed code. */
  readonly dryRun: boolean;
  readonly preferRawEntry?: boolean;
  readonly rpcConcurrency?: number;
  readonly collector?: Pick<BackrunCollector, "recordBlockRevert" | "isKnownBlockRevert" | "getPendingSenderTx">;
  readonly standingMarkerPath?: string;
  readonly bribeBps?: number;
  readonly minNetProfitWei?: bigint;
  readonly minSpreadBps?: number;
  readonly evalBudgetMs?: number;
  readonly round3bTailBudgetMs?: number;
  readonly getOwnerAvailableEthWei?: () => bigint | null;
  readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
  readonly log?: (line: string) => void;
}

export interface PinnedOwnerHeadState {
  readonly headHash: string;
  readonly balanceWei: bigint;
  readonly nonce: number;
}

export interface PinnedOwnerStateReader {
  read(pinnedHeadHash?: string): Promise<PinnedOwnerHeadState>;
  latestCachedBalanceWei(): bigint | null;
}

/**
 * Deduplicates concurrent in-flight `eth_getBalance` + `eth_getTransactionCount` queries per
 * `(ownerAddress, headHash)` and freezes the returned snapshot so parallel waves / A+B buckets
 * pin the exact same nonce and balance for a given canonical parent block hash.
 */
export function createPinnedOwnerStateReader(input: {
  readonly provider: Pick<ethers.JsonRpcProvider, "send">;
  readonly ownerAddress: string;
  readonly getCurrentHead: () => BackrunBlockHeader | undefined;
  readonly maxCachedHeads?: number;
}): PinnedOwnerStateReader {
  const ownerLower = input.ownerAddress.toLowerCase();
  const maxCached = Math.max(2, input.maxCachedHeads ?? 8);
  const cacheByHash = new Map<string, PinnedOwnerHeadState>();
  const inFlightByTag = new Map<string, Promise<PinnedOwnerHeadState>>();
  let latestBalanceWei: bigint | null = null;

  return {
    latestCachedBalanceWei: () => latestBalanceWei,
    async read(pinnedHeadHash?: string): Promise<PinnedOwnerHeadState> {
      const normalizedPin =
        pinnedHeadHash && /^0x[0-9a-fA-F]{64}$/.test(pinnedHeadHash)
          ? pinnedHeadHash.toLowerCase()
          : undefined;
      const head = input.getCurrentHead();
      const targetHash = normalizedPin ?? (head ? head.hash.toLowerCase() : undefined);
      if (targetHash) {
        const hit = cacheByHash.get(targetHash);
        if (hit) return hit;
      }
      const rpcTag = targetHash ?? "latest";
      const existing = inFlightByTag.get(rpcTag);
      if (existing) return existing;

      const task = Promise.all([
        input.provider.send("eth_getBalance", [ownerLower, rpcTag]),
        input.provider.send("eth_getTransactionCount", [ownerLower, rpcTag]),
      ])
        .then(([balance, nonce]) => {
          const snap: PinnedOwnerHeadState = Object.freeze({
            headHash: targetHash ?? "",
            balanceWei: BigInt(balance),
            nonce: Number(BigInt(nonce)),
          });
          latestBalanceWei = snap.balanceWei;
          if (targetHash) {
            cacheByHash.set(targetHash, snap);
            while (cacheByHash.size > maxCached) {
              const oldest = cacheByHash.keys().next().value;
              if (oldest === undefined) break;
              cacheByHash.delete(oldest);
            }
          }
          return snap;
        })
        .finally(() => {
          inFlightByTag.delete(rpcTag);
        });

      inFlightByTag.set(rpcTag, task);
      return task;
    },
  };
}

export interface BackrunHeadTimeline {
  readonly observedHeadNumber: number | null;
  readonly observedHeadHash: string | null;
  readonly pricedHeadNumber: number | null;
  readonly pricedHeadHash: string | null;
  readonly graphSourceBlock: number;
  readonly graphSourceHash: string;
  readonly graphGeneration: number;
  readonly lastHeaderWaitMs: number;
}

export interface PropAmmPublishedOverlay {
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly snapshotSeq: number;
  readonly headNumber: number;
  readonly headHash: string;
  readonly targetBlock: number;
  readonly targetSlot: number | null;
  readonly graphGeneration: number;
  readonly feeRecipient?: string;
  readonly hasTrustedMetadata: boolean;
  readonly stateDiffDigest: string;
  readonly mergedStateDiff: SanitizedStateDiffOverrides;
  readonly quotes: readonly BackrunPostVictimEdgeQuote[];
  readonly quotesByEdgeId: ReadonlyMap<string, BackrunPostVictimEdgeQuote>;
  readonly disabledEdgeIds: readonly string[];
  /** Raw addresses touched by active PropAMM stateDiff/priced sets for victim-conflict detection. */
  readonly dependencyAddresses: readonly string[];
  readonly publishedAtMs: number;
  readonly earliestExpiresAtMs: number;
  readonly venueExpiresAtMs: Readonly<Record<string, number>>;
  readonly venueInputDigests?: Readonly<Record<string, string>>;
  readonly venueKeysByEdgeId?: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface PreparedPropAmmSnapshotPlan {
  readonly status: "ready";
  readonly scopeKey: string;
  readonly cacheEpoch: number;
  readonly snapshot: BuilderStateStreamSnapshot;
  readonly head: BackrunBlockHeader;
  readonly graphGeneration: number;
  readonly dirtyPricedEdgeIds: readonly string[];
  readonly dirtyStateDiffEdgeIds: readonly string[];
  readonly preCachedQuotes: readonly BackrunPostVictimEdgeQuote[];
  readonly disabledEdgeIds: readonly string[];
  readonly depDigestByEdgeId: ReadonlyMap<string, string>;
  readonly venueKeysByEdgeId: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Same-block incremental PropAMM R2 quote cache & immutable overlay publisher.
 *
 * Scoped strictly to `(streamName, connectionEpoch, headNumber, headHash, targetBlock, targetSlot,
 * graphGeneration, feeRecipient)`. Tracks dependency digests relative to the **last actually measured**
 * R2 probes (so intermediate frames coalesced by Latest-Wins never cause missed probes, capped edges
 * automatically retry when probe budget frees up, unchanged venues cost 0 R2 RPCs while renewing
 * deadlines via `applyKeepalive`, and withdrawn/failed/conflicting/capped edges are masked via
 * `disabledEdgeIds` so stale base-graph quotes cannot leak back in).
 */
export class PropAmmBlockQuoteCache {
  private currentScopeKey = "";
  private cacheEpoch = 0;
  private readonly measuredByEdgeId = new Map<
    string,
    | { readonly depDigest: string; readonly status: "quoted"; readonly quote: BackrunPostVictimEdgeQuote }
    | { readonly depDigest: string; readonly status: "failed" }
  >();
  private readonly everActiveEdgeIds = new Set<string>();
  private lastVenueKeysByEdgeId: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  private publishedOverlay: PropAmmPublishedOverlay | null = null;

  public cacheHits = 0;
  public cacheDirtyProbes = 0;
  public cacheInvalidations = 0;
  public keepaliveRenewals = 0;

  clear(): void {
    this.cacheEpoch++;
    this.currentScopeKey = "";
    this.measuredByEdgeId.clear();
    this.everActiveEdgeIds.clear();
    this.lastVenueKeysByEdgeId = new Map();
    this.publishedOverlay = null;
  }

  resolveVenueKeysForEdges(edgeIds: readonly string[]): ReadonlySet<string> {
    const out = new Set<string>();
    const map = this.publishedOverlay?.venueKeysByEdgeId ?? this.lastVenueKeysByEdgeId;
    for (const eid of edgeIds) {
      const vks = map.get(eid);
      if (vks) {
        for (const vk of vks) out.add(vk);
      }
    }
    return out;
  }

  prepareSnapshot(input: {
    readonly snapshot: BuilderStateStreamSnapshot;
    readonly head: BackrunBlockHeader;
    readonly graphGeneration: number;
    readonly expandRelatedEdgeIds: (ids: Iterable<string>) => ReadonlySet<string>;
    readonly resolveEdgesForAddresses: (
      addresses: readonly string[],
      opts?: { readonly excludeFallbackOnly?: boolean },
    ) => { readonly edgeIds: readonly string[]; readonly skippedBlockMismatch: boolean };
  }):
    | PreparedPropAmmSnapshotPlan
    | { readonly status: "block_mismatch" | "empty_cleared" } {
    const { snapshot, head, graphGeneration } = input;
    const headHash = head.hash.toLowerCase();
    const expectedTargetBlock = head.number + 1;
    if (snapshot.targetBlock !== null && snapshot.targetBlock !== expectedTargetBlock) {
      if (snapshot.targetBlock <= head.number) {
        this.clear();
      }
      return { status: "block_mismatch" };
    }
    const effectiveTargetBlock = snapshot.targetBlock ?? expectedTargetBlock;
    const scopeKey = [
      snapshot.streamName,
      snapshot.connectionEpoch,
      head.number,
      headHash,
      effectiveTargetBlock,
      snapshot.targetSlot ?? "none",
      graphGeneration,
      snapshot.feeRecipient ?? "none",
    ].join("|");

    if (scopeKey !== this.currentScopeKey) {
      this.clear();
      this.currentScopeKey = scopeKey;
    }

    if (snapshot.activeVenueCount === 0 || snapshot.slotCount === 0) {
      this.cacheEpoch++;
      this.measuredByEdgeId.clear();
      this.lastVenueKeysByEdgeId = new Map();
      this.publishedOverlay = null;
      this.cacheInvalidations++;
      return { status: "empty_cleared" };
    }

    const disabledRaw = new Set<string>();
    if (snapshot.withdrawnAddresses.length > 0) {
      const wRes = input.resolveEdgesForAddresses(snapshot.withdrawnAddresses, {
        excludeFallbackOnly: false,
      });
      if (wRes.skippedBlockMismatch) return { status: "block_mismatch" };
      for (const eid of input.expandRelatedEdgeIds(wRes.edgeIds)) {
        this.measuredByEdgeId.delete(eid);
        disabledRaw.add(eid);
      }
    }

    // Link each advertised pricedAddress / stateDiffAddress to the venueKeys & stateDiff addresses advertising it
    const venueDiffAddrsByPriced = new Map<string, Set<string>>();
    const venueKeysByAddr = new Map<string, Set<string>>();
    for (const v of snapshot.venues) {
      for (const pAddr of v.pricedAddresses) {
        let s = venueDiffAddrsByPriced.get(pAddr);
        if (!s) venueDiffAddrsByPriced.set(pAddr, (s = new Set()));
        for (const dAddr of v.stateDiffAddresses) s.add(dAddr);
        let vkSet = venueKeysByAddr.get(pAddr);
        if (!vkSet) venueKeysByAddr.set(pAddr, (vkSet = new Set()));
        vkSet.add(v.venueKey);
      }
      for (const dAddr of v.stateDiffAddresses) {
        let vkSet = venueKeysByAddr.get(dAddr);
        if (!vkSet) venueKeysByAddr.set(dAddr, (vkSet = new Set()));
        vkSet.add(v.venueKey);
      }
    }

    const slotDigestByAddr = new Map<string, string>();
    for (const [addr, slots] of Object.entries(snapshot.mergedStateDiff)) {
      slotDigestByAddr.set(addr, computeStateDiffDigest({ [addr]: slots }));
    }

    const depAddrsByEdge = new Map<string, Set<string>>();
    const venueKeysByEdge = new Map<string, Set<string>>();
    const pricedEdgeOrder: string[] = [];
    const pricedEdgeSet = new Set<string>();
    const diffEdgeOrder: string[] = [];
    const activeCandidateSet = new Set<string>();

    for (const pAddr of snapshot.pricedAddresses) {
      const res = input.resolveEdgesForAddresses([pAddr], { excludeFallbackOnly: true });
      if (res.skippedBlockMismatch) return { status: "block_mismatch" };
      const linkedDiffs = venueDiffAddrsByPriced.get(pAddr);
      const addrVks = venueKeysByAddr.get(pAddr);
      for (const eid of res.edgeIds) {
        activeCandidateSet.add(eid);
        if (!pricedEdgeSet.has(eid)) {
          pricedEdgeSet.add(eid);
          pricedEdgeOrder.push(eid);
        }
        if (addrVks) {
          let evks = venueKeysByEdge.get(eid);
          if (!evks) venueKeysByEdge.set(eid, (evks = new Set()));
          for (const vk of addrVks) evks.add(vk);
        }
        let deps = depAddrsByEdge.get(eid);
        if (!deps) depAddrsByEdge.set(eid, (deps = new Set()));
        if (slotDigestByAddr.has(pAddr)) deps.add(pAddr);
        if (linkedDiffs) {
          for (const da of linkedDiffs) {
            if (slotDigestByAddr.has(da)) deps.add(da);
          }
        }
      }
    }

    for (const dAddr of snapshot.stateDiffAddresses) {
      const res = input.resolveEdgesForAddresses([dAddr], { excludeFallbackOnly: true });
      if (res.skippedBlockMismatch) return { status: "block_mismatch" };
      const addrVks = venueKeysByAddr.get(dAddr);
      for (const eid of res.edgeIds) {
        activeCandidateSet.add(eid);
        if (!pricedEdgeSet.has(eid) && !diffEdgeOrder.includes(eid)) {
          diffEdgeOrder.push(eid);
        }
        if (addrVks) {
          let evks = venueKeysByEdge.get(eid);
          if (!evks) venueKeysByEdge.set(eid, (evks = new Set()));
          for (const vk of addrVks) evks.add(vk);
        }
        let deps = depAddrsByEdge.get(eid);
        if (!deps) depAddrsByEdge.set(eid, (deps = new Set()));
        if (slotDigestByAddr.has(dAddr)) deps.add(dAddr);
      }
    }

    // Any edge previously active in this block that is no longer in the active candidate set was withdrawn/dropped
    for (const prevId of this.everActiveEdgeIds) {
      if (!activeCandidateSet.has(prevId)) {
        this.measuredByEdgeId.delete(prevId);
        disabledRaw.add(prevId);
      }
    }
    for (const activeId of activeCandidateSet) {
      this.everActiveEdgeIds.add(activeId);
    }

    const depDigestByEdgeId = new Map<string, string>();
    const preCachedQuotes: BackrunPostVictimEdgeQuote[] = [];
    const dirtyPricedEdgeIds: string[] = [];
    const dirtyStateDiffEdgeIds: string[] = [];

    const classifyCandidate = (eid: string, isPriced: boolean): void => {
      if (disabledRaw.has(eid)) {
        // If this edge is actively re-supplied by a non-conflicting venue, allow re-probe unless conflicting!
        if (snapshot.conflictingAddresses.length > 0) {
          const confRes = input.resolveEdgesForAddresses(snapshot.conflictingAddresses, {
            excludeFallbackOnly: false,
          });
          if (input.expandRelatedEdgeIds(confRes.edgeIds).has(eid)) {
            this.measuredByEdgeId.delete(eid);
            return;
          }
        }
        disabledRaw.delete(eid);
      }
      const deps = depAddrsByEdge.get(eid);
      const depParts =
        deps && deps.size > 0
          ? [...deps]
              .sort()
              .map((a) => `${a}:${slotDigestByAddr.get(a) ?? "none"}`)
              .join(",")
          : `full:${snapshot.stateDiffDigest}`;
      const depDigest = `${eid}|${snapshot.feeRecipient ?? "none"}|${depParts}`;
      depDigestByEdgeId.set(eid, depDigest);

      const prior = this.measuredByEdgeId.get(eid);
      if (prior && prior.depDigest === depDigest) {
        this.cacheHits++;
        if (prior.status === "quoted") {
          preCachedQuotes.push(prior.quote);
        } else {
          disabledRaw.add(eid);
        }
        return;
      }
      this.cacheDirtyProbes++;
      if (isPriced) dirtyPricedEdgeIds.push(eid);
      else dirtyStateDiffEdgeIds.push(eid);
    };

    for (const eid of pricedEdgeOrder) classifyCandidate(eid, true);
    for (const eid of diffEdgeOrder) classifyCandidate(eid, false);

    // Expand disabled set across reverse/sibling/shared-resource edges, minus any valid preCached or dirty candidates
    const expandedDisabled = new Set<string>(input.expandRelatedEdgeIds(disabledRaw));
    for (const q of preCachedQuotes) expandedDisabled.delete(q.edgeId);
    for (const d of dirtyPricedEdgeIds) expandedDisabled.delete(d);
    for (const d of dirtyStateDiffEdgeIds) expandedDisabled.delete(d);

    const frozenVenueKeysByEdge = new Map<string, ReadonlySet<string>>();
    for (const [eid, s] of venueKeysByEdge) {
      frozenVenueKeysByEdge.set(eid, s);
    }
    this.lastVenueKeysByEdgeId = frozenVenueKeysByEdge;

    return {
      status: "ready",
      scopeKey,
      cacheEpoch: this.cacheEpoch,
      snapshot,
      head,
      graphGeneration,
      dirtyPricedEdgeIds,
      dirtyStateDiffEdgeIds,
      preCachedQuotes,
      disabledEdgeIds: [...expandedDisabled],
      depDigestByEdgeId,
      venueKeysByEdgeId: frozenVenueKeysByEdge,
    };
  }

  commitMeasurement(
    plan: PreparedPropAmmSnapshotPlan,
    measured: Round2ProbeMeasurement,
    expandRelatedEdgeIds: (ids: Iterable<string>) => ReadonlySet<string>,
    nowMs = Date.now(),
  ): PropAmmPublishedOverlay | null {
    if (plan.scopeKey !== this.currentScopeKey || plan.cacheEpoch !== this.cacheEpoch) {
      return this.publishedOverlay;
    }
    const quoteById = new Map<string, BackrunPostVictimEdgeQuote>();
    for (const q of measured.quotes) {
      if (q.amountIn > 0n && q.amountOut > 0n) {
        quoteById.set(q.edgeId, Object.freeze({ edgeId: q.edgeId, amountIn: q.amountIn, amountOut: q.amountOut }));
      }
    }

    for (const eid of measured.attemptedEdgeIds) {
      const depDigest = plan.depDigestByEdgeId.get(eid);
      if (!depDigest) continue;
      const q = quoteById.get(eid);
      if (q) {
        this.measuredByEdgeId.set(eid, { depDigest, status: "quoted", quote: q });
      } else {
        this.measuredByEdgeId.set(eid, { depDigest, status: "failed" });
      }
    }

    const finalQuotes: BackrunPostVictimEdgeQuote[] = [];
    const finalQuoteMap = new Map<string, BackrunPostVictimEdgeQuote>();
    const rawDisabled = new Set<string>([
      ...plan.disabledEdgeIds,
      ...measured.failedEdgeIds,
      ...measured.cappedEdgeIds,
      ...measured.deferredEdgeIds,
    ]);

    for (const [eid, expectedDigest] of plan.depDigestByEdgeId) {
      const entry = this.measuredByEdgeId.get(eid);
      if (entry && entry.depDigest === expectedDigest && entry.status === "quoted") {
        finalQuotes.push(entry.quote);
        finalQuoteMap.set(eid, entry.quote);
        rawDisabled.delete(eid);
      } else {
        rawDisabled.add(eid);
      }
    }

    const expandedDisabled = new Set<string>(expandRelatedEdgeIds(rawDisabled));
    for (const eid of finalQuoteMap.keys()) {
      expandedDisabled.delete(eid);
    }

    const venueExpires: Record<string, number> = {};
    const venueDigests: Record<string, string> = {};
    for (const v of plan.snapshot.venues) {
      venueExpires[v.venueKey] = v.expiresAtMs;
      venueDigests[v.venueKey] = v.inputDigest;
    }
    const depAddrs = [
      ...new Set([...plan.snapshot.pricedAddresses, ...plan.snapshot.stateDiffAddresses]),
    ].sort();

    const published: PropAmmPublishedOverlay = Object.freeze({
      streamName: plan.snapshot.streamName,
      connectionEpoch: plan.snapshot.connectionEpoch,
      snapshotSeq: plan.snapshot.seq,
      headNumber: plan.head.number,
      headHash: plan.head.hash.toLowerCase(),
      targetBlock: plan.snapshot.targetBlock ?? plan.head.number + 1,
      targetSlot: plan.snapshot.targetSlot,
      graphGeneration: plan.graphGeneration,
      ...(plan.snapshot.feeRecipient ? { feeRecipient: plan.snapshot.feeRecipient } : {}),
      hasTrustedMetadata: plan.snapshot.hasTrustedMetadata,
      stateDiffDigest: plan.snapshot.stateDiffDigest,
      mergedStateDiff: plan.snapshot.mergedStateDiff,
      quotes: Object.freeze(finalQuotes),
      quotesByEdgeId: finalQuoteMap,
      disabledEdgeIds: Object.freeze([...expandedDisabled].sort()),
      dependencyAddresses: Object.freeze(depAddrs),
      publishedAtMs: nowMs,
      earliestExpiresAtMs: plan.snapshot.earliestExpiresAtMs,
      venueExpiresAtMs: Object.freeze(venueExpires),
      venueInputDigests: Object.freeze(venueDigests),
      venueKeysByEdgeId: plan.venueKeysByEdgeId,
    });

    this.publishedOverlay = published;
    return published;
  }

  applyKeepalive(ev: BuilderStateStreamKeepaliveEvent): void {
    const cur = this.publishedOverlay;
    if (!cur) return;
    if (
      cur.streamName !== ev.streamName ||
      cur.connectionEpoch !== ev.connectionEpoch ||
      (ev.targetBlock !== null && cur.targetBlock !== ev.targetBlock) ||
      cur.targetSlot !== ev.targetSlot
    ) {
      return;
    }
    // Bind keepalive strictly to the published quote content version: Quote Y's keepalive
    // must NEVER extend Quote X's expiry while Quote Y is still awaiting evaluation.
    if (ev.stateDiffDigest !== undefined && ev.stateDiffDigest !== cur.stateDiffDigest) {
      return;
    }
    if (cur.venueInputDigests && ev.venueInputDigests) {
      for (const [vk, expectedDigest] of Object.entries(cur.venueInputDigests)) {
        if (ev.venueInputDigests[vk] !== expectedDigest) {
          return;
        }
      }
    }
    this.keepaliveRenewals++;
    this.publishedOverlay = Object.freeze({
      ...cur,
      earliestExpiresAtMs: ev.earliestExpiresAtMs,
      venueExpiresAtMs: ev.venueExpiresAtMs,
    });
  }

  getFreshOverlay(
    head: BackrunBlockHeader,
    currentGraphGeneration: number,
    opts?: {
      readonly nowMs?: number;
      readonly maxAgeMs?: number;
      readonly requireTrustedMetadata?: boolean;
    },
  ): PropAmmPublishedOverlay | null {
    const ov = this.publishedOverlay;
    if (!ov || ov.quotes.length === 0) return null;
    if (
      ov.headNumber !== head.number ||
      ov.headHash !== head.hash.toLowerCase() ||
      ov.targetBlock !== head.number + 1 ||
      ov.graphGeneration !== currentGraphGeneration
    ) {
      return null;
    }
    if (opts?.requireTrustedMetadata && !ov.hasTrustedMetadata) {
      return null;
    }
    const now = opts?.nowMs ?? Date.now();
    const expiry =
      opts?.maxAgeMs !== undefined
        ? Math.min(ov.earliestExpiresAtMs, ov.publishedAtMs + Math.max(0, opts.maxAgeMs))
        : ov.earliestExpiresAtMs;
    if (now >= expiry) return null;
    return ov;
  }
}

export interface BackrunVictimRuntime {
  readonly graph: BackrunOverlayGraph;
  readonly rpc: BackrunRpcTransport;
  /** Latest head whose complete pricing the overlay reflects. */
  currentHead(): BackrunBlockHeader | undefined;
  /** Timeline diagnostic snapshot separating observed head, priced head, and graph generation. */
  timeline(): BackrunHeadTimeline;
  /** Subscribes to canonical head + pricing publication transitions (including same-height reorgs). */
  onHeadResolved(
    listener: (
      head: BackrunBlockHeader,
      meta: {
        readonly sourceBlock: number;
        readonly sourceBlockHash: string;
        readonly generation: number;
        readonly headerWaitMs: number;
      },
    ) => void,
  ): () => void;
  /** Wait until the overlay reflects a complete pricing publication. */
  ready(): Promise<BackrunBlockHeader>;
  /** Resolves once the in-flight authority refresh and endpoint prewarm (if any) have finished. */
  settled(): Promise<void>;
  evaluate(input: {
    readonly tx: BackrunPendingTxEvent;
    readonly head?: BackrunBlockHeader;
    readonly minedTxHashes?: ReadonlySet<string>;
    readonly skipSenderNonceCheck?: boolean;
    readonly blockPrefixTxs?: readonly BackrunPendingTxEvent[];
    readonly evalBudgetMs?: number;
    readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<unknown> | unknown;
    readonly publicBucketB?: PublicBucketBOptions;
    readonly signal?: AbortSignal;
  }): Promise<BackrunEvaluationReport>;
  /** Resolves conversion edges (including unquoted standby PropAMM edges) from address-only state-stream keys. */
  resolveStateStreamEdges(input: {
    readonly pricedAddresses: readonly string[];
    readonly stateDiffAddresses: readonly string[];
    readonly head: BackrunBlockHeader;
    readonly excludeFallbackOnly?: boolean;
  }): {
    readonly pricedEdgeIds: readonly string[];
    readonly stateDiffEdgeIds: readonly string[];
    readonly skippedBlockMismatch: boolean;
  };
  /** Evaluates a 0-victim builder state-stream update (`prefixCalls = []`, `stateDiff` overlay). */
  evaluateStateOverride(input: {
    readonly streamName: string;
    readonly snapshotSeq: number;
    readonly head?: BackrunBlockHeader;
    readonly stateDiff: SanitizedStateDiffOverrides;
    readonly pricedEdgeIds: readonly string[];
    readonly stateDiffEdgeIds?: readonly string[];
    readonly preCachedQuotes?: readonly BackrunPostVictimEdgeQuote[];
    readonly disabledOverlayEdgeIds?: readonly string[];
    readonly blockFeeRecipient?: string;
    readonly evalBudgetMs?: number;
    readonly maxProbeEdges?: number;
    readonly onRound2Measured?: (measured: Round2ProbeMeasurement) => void;
    readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
    readonly signal?: AbortSignal;
  }): Promise<BackrunEvaluationReport>;
  /** Evaluates a full `BuilderStateStreamSnapshot` using the runtime's same-block incremental R2 cache. */
  evaluateStateStreamSnapshot(input: {
    readonly snapshot: BuilderStateStreamSnapshot;
    readonly head?: BackrunBlockHeader;
    readonly evalBudgetMs?: number;
    readonly maxProbeEdges?: number;
    readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
    readonly signal?: AbortSignal;
  }): Promise<BackrunEvaluationReport>;
  /** Renews same-block PropAMM venue deadlines on 0-RPC keepalive frames. */
  applyPropAmmKeepalive(ev: BuilderStateStreamKeepaliveEvent): void;
  /** Clears cached PropAMM overlay state immediately (for a specific `streamName`, or all streams when omitted). */
  clearPropAmmOverlay(streamName?: string): void;
  /** Resolves the PropAMM `venueKey`s backing any subset of candidate `edgeIds` for quote-withdrawal checks. */
  resolvePropAmmVenueKeysForEdges?(streamName: string, edgeIds: readonly string[]): ReadonlySet<string>;
  /** Read-only same-block PropAMM overlay accessor for Bucket B (returns matching fresh snapshot or null). */
  getFreshBlockPropAmmOverlay(
    head: BackrunBlockHeader,
    opts?: {
      readonly streamName?: string;
      readonly nowMs?: number;
      readonly maxAgeMs?: number;
      readonly requireTrustedMetadata?: boolean;
    },
  ): PropAmmPublishedOverlay | null;
  /** Read-only per-stream fresh PropAMM overlays (1 per active stream, never merged across streams). */
  getFreshBlockPropAmmOverlays(
    head: BackrunBlockHeader,
    opts?: {
      readonly nowMs?: number;
      readonly maxAgeMs?: number;
      readonly requireTrustedMetadata?: boolean;
    },
  ): readonly PropAmmPublishedOverlay[];
  readonly propAmmCache: PropAmmBlockQuoteCache;
  getPropAmmCacheForStream(streamName: string): PropAmmBlockQuoteCache;
  shutdown(): Promise<void>;
}

function toBackrunBlockHeader(
  raw: Pick<BlockScanObservedHeader, "number" | "hash" | "parentHash" | "timestamp" | "baseFeePerGas" | "gasLimit" | "gasUsed">,
): BackrunBlockHeader {
  return {
    number: raw.number,
    hash: raw.hash.toLowerCase(),
    parentHash: raw.parentHash.toLowerCase(),
    timestamp: raw.timestamp,
    baseFeePerGas: raw.baseFeePerGas ?? 0n,
    gasLimit: raw.gasLimit,
    gasUsed: raw.gasUsed,
  };
}

function parseHeader(raw: Record<string, unknown>): BackrunBlockHeader {
  const q = (v: unknown): bigint => {
    const parsed = parseHexQuantity(typeof v === "string" ? v : undefined);
    if (parsed === null) throw new Error("invalid header quantity");
    return parsed;
  };
  return {
    number: Number(q(raw.number)),
    hash: String(raw.hash).toLowerCase(),
    parentHash: String(raw.parentHash).toLowerCase(),
    timestamp: Number(q(raw.timestamp)),
    baseFeePerGas: raw.baseFeePerGas == null ? 0n : q(raw.baseFeePerGas),
    gasLimit: q(raw.gasLimit),
    gasUsed: q(raw.gasUsed),
  };
}

export async function readBackrunHeader(
  rpc: BackrunRpcTransport,
  blockTag: string,
): Promise<BackrunBlockHeader> {
  const byHash = /^0x[0-9a-fA-F]{64}$/.test(blockTag);
  const res = await rpc.postSingle({
    jsonrpc: "2.0",
    id: 1,
    method: byHash ? "eth_getBlockByHash" : "eth_getBlockByNumber",
    params: [blockTag, false],
  });
  if (res.error || !res.result || typeof res.result !== "object") {
    throw new Error(`header read failed: ${res.error?.message ?? "missing block"}`);
  }
  return parseHeader(res.result as Record<string, unknown>);
}

export async function createBackrunVictimRuntime(options: BackrunVictimRuntimeOptions): Promise<BackrunVictimRuntime> {
  const { runtime } = options;
  const log = options.log ?? ((line: string) => console.log(`[searcher/backrun] ${line}`));
  const rpc = createHttpBackrunRpcTransport(options.rpcUrl, Math.max(12, (options.rpcConcurrency ?? 8) * 3));
  const standingMarkerPath =
    options.standingMarkerPath ?? process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH ?? DEFAULT_CREDIT_LIVE_MARKER_PATH;
  const executorAddress = options.executorAddress.toLowerCase();
  const ownerAddress = options.ownerAddress.toLowerCase();

  // Prefer the deployed executor bytecode so simulation matches the live opcodes.
  const deployed = await options.provider.getCode(executorAddress).catch(() => "0x");
  const runtimeCodeImage = typeof deployed === "string" && deployed.length > 200
    ? Object.freeze({ code: deployed.toLowerCase(), keccak256: ethers.keccak256(deployed.toLowerCase()) })
    : loadBotVmRuntimeCode(ownerAddress);
  const preferRawEntry = options.preferRawEntry ?? true;
  const simulator = new EthSimulateV1Simulator(
    options.rpcUrl,
    executorAddress,
    ownerAddress,
    options.dryRun ? runtimeCodeImage : undefined,
    preferRawEntry,
    options.dryRun ? undefined : runtimeCodeImage,
    { solverBatchProbe: true, staticLowering: true },
  );

  const graph = new BackrunOverlayGraph({ hopTokensPerStep: 0 });
  const normalizeStreamCacheKey = (streamName?: string): string =>
    streamName && streamName.trim() ? streamName.trim().toLowerCase() : "bombora";
  const propAmmCachesByStream = new Map<string, PropAmmBlockQuoteCache>();
  const getOrCreatePropAmmCache = (streamName?: string): PropAmmBlockQuoteCache => {
    const key = normalizeStreamCacheKey(streamName);
    let cache = propAmmCachesByStream.get(key);
    if (!cache) {
      cache = new PropAmmBlockQuoteCache();
      propAmmCachesByStream.set(key, cache);
    }
    return cache;
  };
  const propAmmCache = getOrCreatePropAmmCache("bombora");
  let tokenEdgeById = new Map<string, TokenEdge>();
  let head: BackrunBlockHeader | undefined;
  let headWaiters: Array<(h: BackrunBlockHeader) => void> = [];

  // Source-bound authority state, refreshed in the background every N blocks.
  let fundingSession: StrictProductionRuntimeSession | undefined;
  let legSessions: Awaited<ReturnType<LiveBlockScanRuntime["openStageBProbeSession"]>> | undefined;
  let authoritySource: CanonicalSource | undefined;
  let authorityRefreshInFlight: Promise<void> | undefined;
  let fundingBackend: PinnedRethQuoteBackend | undefined;
  const preparedStrictIds = new Set<string>();
  const trialIds: ReadonlySet<string> = runtime.sqlProducer.trials.ids;
  const fundingAssets = [...new Set([ADDR.WETH.toLowerCase(), ...runtime.sqlProducer.flashTokens.map((t) => t.toLowerCase())])];
  let supportedFundingTokens: string[] = [ADDR.WETH.toLowerCase()];

  const compiler = new BackrunRouteCompilerImpl({
    graph,
    getFundingSession: () => fundingSession,
    getLegSession: (edge) => legSessions?.sessions.sessionFor(edge),
    prepareLegIds: async (ids) => {
      if (!legSessions) return;
      await legSessions.sessions.prepareQuote(ids);
      for (const id of ids) preparedStrictIds.add(id);
    },
    isFastLegReady: (id) => trialIds.has(id) || preparedStrictIds.has(id),
    simulator,
    get tokenEdgeById() {
      return tokenEdgeById;
    },
    executorAddress,
    ownerAddress,
    executorRuntimeCode: runtimeCodeImage.code,
    preferRawEntry,
    get supportedFundingTokens() {
      return supportedFundingTokens;
    },
  });

  const refreshAuthority = async (source: CanonicalSource): Promise<void> => {
    const deadlineAtMs = Date.now() + 5 * 60_000;
    const nextLegs = await runtime.openStageBProbeSession(source);
    const nextBackend = new PinnedRethQuoteBackend(options.rpcUrl, source.hash, {
      transportScheduler: runtime.rethTransportScheduler,
      transportLane: "producer-bulk",
      allowSingleCallFallback: false,
      maxBatchSize: 64,
      maxConcurrentBatches: 8,
      retryRpcThrottle: true,
      scopeLabel: "backrun-funding",
    });
    const nextFunding = await runtime.strictSessionFor({
      purpose: "exact-execution",
      source,
      fundingAssets,
      requiredEdgeIds: new Set<string>(),
      exactCallBackend: nextBackend,
      control: { deadlineAtMs },
    });
    const supported: string[] = [];
    for (const tok of fundingAssets) {
      if (nextFunding.fundingChoices(tok).length > 0) supported.push(tok);
    }
    if (supported.length === 0) supported.push(ADDR.WETH.toLowerCase());
    const previousLegs = legSessions;
    const previousBackend = fundingBackend;
    legSessions = nextLegs;
    fundingSession = nextFunding;
    fundingBackend = nextBackend;
    authoritySource = source;
    supportedFundingTokens = supported;
    graph.setDefaultFundingTokens(supported);
    schedulePrewarm();
    preparedStrictIds.clear();
    compiler.clearCaches();
    void previousLegs?.close().catch(() => {});
    void previousBackend?.closeAndDrain().catch(() => {});
    log(`authority refreshed source=${source.number} fundingTokens=${supported.length} trialLegs=${trialIds.size}`);
  };

  // Endpoint-spread seeds for hub tokens are rebuilt once per pricing change on
  // the block path, so the first victim of a block does not pay the hub scan.
  let prewarmInFlight: Promise<unknown> | undefined;
  let prewarmAgain = false;
  const schedulePrewarm = (): void => {
    if (prewarmInFlight) {
      prewarmAgain = true;
      return;
    }
    const prewarmStartedAt = performance.now();
    prewarmInFlight = graph.prewarmEndpointSignals()
      .then((warmed) => {
        if (warmed > 0) log(`endpoint prewarm block=${graph.currentSourceBlock} tokens=${warmed} ms=${(performance.now() - prewarmStartedAt).toFixed(1)}`);
      })
      .catch((error) => {
        log(`endpoint prewarm failed: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        prewarmInFlight = undefined;
        if (prewarmAgain) {
          prewarmAgain = false;
          schedulePrewarm();
        }
      });
  };

  let pricingSeq = 0;
  let stopped = false;
  let pricingApplyInFlight: Promise<void> | undefined;
  let lastObservedHeader: BackrunBlockHeader | undefined;
  let lastHeaderWaitMs = 0;
  const headListeners = new Set<
    (
      resolvedHead: BackrunBlockHeader,
      meta: {
        readonly sourceBlock: number;
        readonly sourceBlockHash: string;
        readonly generation: number;
        readonly headerWaitMs: number;
      },
    ) => void
  >();

  const resolveHead = (resolvedHead: BackrunBlockHeader, waitMs = 0): void => {
    const changedHead = !head || head.number !== resolvedHead.number || head.hash !== resolvedHead.hash;
    head = resolvedHead;
    if (changedHead) {
      for (const cache of propAmmCachesByStream.values()) {
        cache.clear();
      }
    }
    lastObservedHeader = resolvedHead;
    lastHeaderWaitMs = Math.max(0, Math.round(waitMs * 100) / 100);
    const waiters = headWaiters;
    headWaiters = [];
    for (const w of waiters) w(resolvedHead);
    const meta = {
      sourceBlock: graph.currentSourceBlock,
      sourceBlockHash: graph.currentSourceBlockHash,
      generation: graph.currentSourceGeneration,
      headerWaitMs: lastHeaderWaitMs,
    };
    for (const listener of [...headListeners]) {
      try {
        listener(resolvedHead, meta);
      } catch {
        // Isolate subscriber exceptions from the pricing publication path.
      }
    }
  };

  const applyPricingSnapshot = (snapshot: BlockScanStateSnapshot): void => {
    const result = graph.applyPricing(snapshot);
    if (result.mode === "initial" || result.mode === "rebuild") {
      tokenEdgeById = new Map(graph.tokenEdgeIndex());
      compiler.clearCaches();
    }
    const source: CanonicalSource = {
      number: snapshot.sourceBlock,
      hash: snapshot.sourceBlockHash,
      generation: snapshot.generation,
    };
    compiler.advanceHeadSource(source);

    const due =
      !authoritySource ||
      Math.abs(source.number - authoritySource.number) >= COMPILER_REFRESH_INTERVAL_BLOCKS ||
      source.number < authoritySource.number;
    if (due && !authorityRefreshInFlight) {
      authorityRefreshInFlight = refreshAuthority(source)
        .catch((error) => {
          log(`authority refresh failed block=${source.number}: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => {
          authorityRefreshInFlight = undefined;
        });
    }
    if (result.mode !== "unchanged") {
      schedulePrewarm();
      log(`overlay ${result.mode} block=${result.sourceBlock} applied=${result.applied} removed=${result.removed} ` +
        `quoted=${graph.quotedEdgeCount} historical=${graph.historicalEdgeCount}`);
    }
  };

  const initial = runtime.latestPricingSnapshot();
  let latestPublishedSnapshot: BlockScanStateSnapshot | null = initial?.effectiveMids?.complete
    ? initial
    : null;
  const resolveInlineHeader = (
    targetHash: string,
    publishedHeader?: BlockScanObservedHeader,
  ): BackrunBlockHeader | undefined => {
    if (head && head.hash === targetHash) return head;
    if (publishedHeader && publishedHeader.hash.toLowerCase() === targetHash) {
      return toBackrunBlockHeader(publishedHeader);
    }
    const runtimeHeader = runtime.headerFor?.(targetHash);
    if (runtimeHeader && runtimeHeader.hash.toLowerCase() === targetHash) {
      return toBackrunBlockHeader(runtimeHeader);
    }
    return undefined;
  };
  const fetchBackrunHeaderWithRetry = async (
    blockNumber: number,
    blockHash: string,
    seq: number,
  ): Promise<BackrunBlockHeader> => {
    try {
      return await readBackrunHeader(rpc, blockHash);
    } catch (firstError) {
      if (stopped || seq !== pricingSeq) throw firstError;
      log(
        `header read failed block=${blockNumber} (retrying once): ` +
          `${firstError instanceof Error ? firstError.message : String(firstError)}`,
      );
      return readBackrunHeader(rpc, blockHash);
    }
  };
  const onPricing = (snapshot: BlockScanStateSnapshot, publishedHeader?: BlockScanObservedHeader): void => {
    if (!snapshot.effectiveMids?.complete || stopped) return;
    latestPublishedSnapshot = snapshot;
    const seq = ++pricingSeq;
    const targetHash = snapshot.sourceBlockHash.toLowerCase();
    const inlineHeader = resolveInlineHeader(targetHash, publishedHeader);
    // Always apply the pricing publication immediately; never drop or delay a block's graph update.
    applyPricingSnapshot(snapshot);
    if (inlineHeader) {
      resolveHead(inlineHeader, 0);
      return;
    }
    head = undefined;
    const waitStartedAt = performance.now();
    const p = fetchBackrunHeaderWithRetry(snapshot.sourceBlock, snapshot.sourceBlockHash, seq)
      .then((h) => {
        if (stopped || seq !== pricingSeq) return;
        resolveHead(h, performance.now() - waitStartedAt);
      })
      .catch((error) => {
        if (stopped || seq !== pricingSeq) return;
        log(`header read failed after retry block=${snapshot.sourceBlock}: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        if (pricingApplyInFlight === p) pricingApplyInFlight = undefined;
      });
    pricingApplyInFlight = p;
  };

  const unsubscribe = runtime.onPricingPublished(onPricing);
  if (initial?.effectiveMids?.complete) onPricing(initial);

  const root = runtime.strictRuntimeRoot();
  const evaluatorFor = (evalBudgetMs?: number) => new VictimOverlayEvaluator({
    rpc,
    graph,
    classifyVictimLogs: (logs, source) => classifyVictimLogs({
      resolver: root.resolveBlockTouchedStateKeys,
      source,
      logs,
      isRoutable: (id) => {
        const e = graph.getEdge(id);
        return e !== undefined && e.conversion && graph.getQuote(id) !== undefined;
      },
      isNonPriceImpactEdge: (id) =>
        graph.getEdge(id)?.tokenEdge.target.toLowerCase() === ADDR.WETH.toLowerCase(),
    }),
    standingMarkerPath,
    ...(options.collector ? { collector: options.collector } : {}),
    routeCompiler: compiler,
    ...(options.bribeBps !== undefined ? { bribeBps: options.bribeBps } : {}),
    ...(options.minNetProfitWei !== undefined ? { minNetProfitWei: options.minNetProfitWei } : {}),
    // One hop limit for every trigger mode and every route kind (swap or credit).
    maxHops: runtime.enumerationMaxHops,
    ...(options.minSpreadBps !== undefined ? { minSpreadBps: options.minSpreadBps } : {}),
    evalBudgetMs: evalBudgetMs ?? options.evalBudgetMs ?? 450,
    ...(options.round3bTailBudgetMs !== undefined ? { round3bTailBudgetMs: options.round3bTailBudgetMs } : {}),
    ...(options.getOwnerAvailableEthWei ? { getOwnerAvailableEthWei: options.getOwnerAvailableEthWei } : {}),
    ...(options.onWaveReady ? { onWaveReady: options.onWaveReady } : {}),
    ...(runtime.claimEnabled && runtime.evaluateClaimsForSnapshot
      ? {
          onVictimLogsClaimCheck: async ({
            victimTx,
            head: evalHead,
            victimLogs,
            prefixVictimCalls,
            ethPrefixCalls,
            emitWave,
            signal: claimSignal,
            deadlineAtMs: claimDeadline,
          }) => {
            const snap = latestPublishedSnapshot ?? runtime.latestPricingSnapshot();
            if (!snap?.effectiveMids?.complete) return null;
            const report = await runtime.evaluateClaimsForSnapshot({
              snapshot: snap,
              header: {
                number: evalHead.number,
                hash: evalHead.hash,
                parentHash: evalHead.parentHash,
                transactionHashes: [],
                timestamp: evalHead.timestamp,
                baseFeePerGas: evalHead.baseFeePerGas,
                gasUsed: evalHead.gasUsed,
                gasLimit: evalHead.gasLimit,
              },
              logs: victimLogs,
              readPrefixCalls: prefixVictimCalls,
              simPrefixCalls: ethPrefixCalls,
              victimTxHash: victimTx.hash,
              simulator,
              onWaveReady: emitWave,
              signal: claimSignal,
              deadlineAtMs: claimDeadline,
            }).catch((err) => {
              log(`claim check failed victim=${victimTx.hash}: ${err instanceof Error ? err.message : String(err)}`);
              return null;
            });
            if (!report?.winner) return null;
            const best = report.winner;
            return {
              wave: 1,
              victimTxHash: victimTx.hash,
              targetBlock: evalHead.number + 1,
              replacementUuid: `claim:${best.claimQuote.instance.instanceId}`,
              parentBlockHash: evalHead.hash.toLowerCase(),
              originHeadNumber: evalHead.number,
              sourceGeneration: snap.generation,
              ...(victimTx.source ? { victimSource: victimTx.source } : {}),
              edgeIds: best.candidate.exitEdgeIds,
              amountInWeth: 0n,
              profitToken: best.built.plan.profitToken,
              expectedGrossProfitRaw: best.simulation.netProfit,
              bribeMode: best.effectiveBribeMode,
              maxPriorityFeePerGas:
                best.effectiveBribeMode === "gas-priority-fee" && best.ev.gasUnits > 0n
                  ? best.ev.bidEth / best.ev.gasUnits
                  : 0n,
              ...(best.simulation.preProfitTokenBalance !== undefined
                ? { preWethBalance: best.simulation.preProfitTokenBalance }
                : {}),
              executeCalldataHex: best.built.calldata,
              sweepCalldataHex: best.built.calldata,
              expectedGrossProfitWeth: best.ev.expectedProfitEth,
              expectedBaseGasCostWei: best.ev.gasCostEth,
              coinbaseBidWei: best.ev.bidEth,
              expectedNetProfitWei: best.ev.netEvWei,
              gasUsed: best.ev.gasUnits,
              nextBaseFeePerGas: best.ev.maxBaseFeePerGas,
              evalMs: 0,
            };
          },
        }
      : {}),
  });
  const defaultEvaluator = evaluatorFor();

  const resolveStateStreamEdgesInternal = (input: {
    readonly pricedAddresses: readonly string[];
    readonly stateDiffAddresses: readonly string[];
    readonly head: BackrunBlockHeader;
    readonly excludeFallbackOnly?: boolean;
  }): {
    readonly pricedEdgeIds: readonly string[];
    readonly stateDiffEdgeIds: readonly string[];
    readonly skippedBlockMismatch: boolean;
  } => {
    if (!graph.ready || graph.currentSourceBlock !== input.head.number) {
      return { pricedEdgeIds: [], stateDiffEdgeIds: [], skippedBlockMismatch: true };
    }
    const passive = root.resolveBlockTouchedStateKeys.passiveStateKeys;
    if (!passive) {
      return { pricedEdgeIds: [], stateDiffEdgeIds: [], skippedBlockMismatch: false };
    }
    const excludeFallback = input.excludeFallbackOnly !== false;
    const wethLower = ADDR.WETH.toLowerCase();
    const filterAddrs = (addrs: readonly string[]): string[] => {
      const out: string[] = [];
      const seen = new Set<string>();
      for (const raw of addrs) {
        const lower = raw.toLowerCase();
        if (seen.has(lower) || lower === wethLower || isPrecompileOrZeroAddress(lower)) continue;
        seen.add(lower);
        out.push(lower);
      }
      return out;
    };
    const cleanPriced = filterAddrs(input.pricedAddresses);
    const cleanDiff = filterAddrs(input.stateDiffAddresses);
    const block = { number: input.head.number, hash: input.head.hash.toLowerCase() };
    const isCandidateEdge = (id: string): boolean => {
      const edge = graph.getEdge(id);
      return edge !== undefined && edge.conversion && edge.tokenEdge.target.toLowerCase() !== wethLower;
    };
    const collectWithPassive = (addrs: readonly string[]): string[] => {
      if (addrs.length === 0) return [];
      let fallbackOnly: Set<string> | undefined;
      const keys = passive(
        addrs,
        block,
        excludeFallback
          ? (poolObs) => {
              if (poolObs.fallbackLegIds.length > 0) {
                const directSet = new Set(poolObs.directLegIds);
                for (const fid of poolObs.fallbackLegIds) {
                  if (!directSet.has(fid)) {
                    (fallbackOnly ??= new Set()).add(fid);
                  }
                }
              }
            }
          : undefined,
      );
      const out: string[] = [];
      for (const id of keys) {
        if (excludeFallback && fallbackOnly?.has(id)) continue;
        if (isCandidateEdge(id)) out.push(id);
      }
      return out;
    };
    try {
      const pricedSet = new Set<string>(collectWithPassive(cleanPriced));
      const diffSet = new Set<string>();
      for (const id of collectWithPassive(cleanDiff)) {
        if (!pricedSet.has(id)) diffSet.add(id);
      }
      return {
        pricedEdgeIds: [...pricedSet],
        stateDiffEdgeIds: [...diffSet],
        skippedBlockMismatch: false,
      };
    } catch {
      // Concurrent head/generation transition while invoking assertCanonicalSource: drop frame cleanly.
      return { pricedEdgeIds: [], stateDiffEdgeIds: [], skippedBlockMismatch: true };
    }
  };

  return {
    graph,
    rpc,
    propAmmCache,
    getPropAmmCacheForStream(streamName) {
      return getOrCreatePropAmmCache(streamName);
    },
    currentHead: () => head,
    timeline: () => ({
      observedHeadNumber: lastObservedHeader?.number ?? null,
      observedHeadHash: lastObservedHeader?.hash ?? null,
      pricedHeadNumber: head?.number ?? null,
      pricedHeadHash: head?.hash ?? null,
      graphSourceBlock: graph.currentSourceBlock,
      graphSourceHash: graph.currentSourceBlockHash,
      graphGeneration: graph.currentSourceGeneration,
      lastHeaderWaitMs,
    }),
    onHeadResolved: (listener) => {
      headListeners.add(listener);
      return () => {
        headListeners.delete(listener);
      };
    },
    ready: async () => {
      if (head && graph.ready) return head;
      return new Promise((resolve) => headWaiters.push(resolve));
    },
    async settled() {
      for (;;) {
        const pending = pricingApplyInFlight ?? authorityRefreshInFlight ?? prewarmInFlight;
        if (!pending) return;
        await pending.catch(() => {});
      }
    },
    async evaluate(input) {
      const evalHead = input.head ?? head;
      if (!evalHead) throw new Error("backrun overlay has no published head yet");
      if (authorityRefreshInFlight && !fundingSession) await authorityRefreshInFlight;
      const evaluator = input.evalBudgetMs !== undefined ? evaluatorFor(input.evalBudgetMs) : defaultEvaluator;
      return evaluator.evaluate({
        tx: input.tx,
        head: evalHead,
        ...(input.minedTxHashes ? { minedTxHashes: input.minedTxHashes } : {}),
        ...(input.skipSenderNonceCheck ? { skipSenderNonceCheck: true } : {}),
        ...(input.blockPrefixTxs ? { blockPrefixTxs: input.blockPrefixTxs } : {}),
        ...(input.onWaveReady ? { onWaveReady: input.onWaveReady } : {}),
        ...(input.publicBucketB ? { publicBucketB: input.publicBucketB } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    resolveStateStreamEdges(input) {
      return resolveStateStreamEdgesInternal(input);
    },
    async evaluateStateOverride(input) {
      const evalHead = input.head ?? head;
      if (!evalHead) throw new Error("backrun overlay has no published head yet");
      if (authorityRefreshInFlight && !fundingSession) await authorityRefreshInFlight;
      const evaluator = input.evalBudgetMs !== undefined ? evaluatorFor(input.evalBudgetMs) : defaultEvaluator;
      return evaluator.evaluateStateOverride({
        streamName: input.streamName,
        snapshotSeq: input.snapshotSeq,
        head: evalHead,
        stateDiff: input.stateDiff,
        pricedEdgeIds: input.pricedEdgeIds,
        ...(input.stateDiffEdgeIds ? { stateDiffEdgeIds: input.stateDiffEdgeIds } : {}),
        ...(input.preCachedQuotes ? { preCachedQuotes: input.preCachedQuotes } : {}),
        ...(input.disabledOverlayEdgeIds ? { disabledOverlayEdgeIds: input.disabledOverlayEdgeIds } : {}),
        ...(input.blockFeeRecipient ? { blockFeeRecipient: input.blockFeeRecipient } : {}),
        ...(input.evalBudgetMs !== undefined ? { evalBudgetMs: input.evalBudgetMs } : {}),
        ...(input.maxProbeEdges !== undefined ? { maxProbeEdges: input.maxProbeEdges } : {}),
        ...(input.onRound2Measured ? { onRound2Measured: input.onRound2Measured } : {}),
        ...(input.onWaveReady ? { onWaveReady: input.onWaveReady } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    async evaluateStateStreamSnapshot(input) {
      const evalHead = input.head ?? head;
      if (!evalHead) throw new Error("backrun overlay has no published head yet");
      if (authorityRefreshInFlight && !fundingSession) await authorityRefreshInFlight;
      const startedAt = performance.now();
      const targetBlock = evalHead.number + 1;
      const evalTxHash = ethers.id(
        `state-stream:${input.snapshot.streamName}:${targetBlock}:${input.snapshot.seq}`,
      );
      const streamCache = getOrCreatePropAmmCache(input.snapshot.streamName);
      const prepared = streamCache.prepareSnapshot({
        snapshot: input.snapshot,
        head: evalHead,
        graphGeneration: graph.currentSourceGeneration,
        expandRelatedEdgeIds: (ids) => graph.expandRelatedEdgeIds(ids),
        resolveEdgesForAddresses: (addresses, opts) => {
          const r = resolveStateStreamEdgesInternal({
            pricedAddresses: addresses,
            stateDiffAddresses: [],
            head: evalHead,
            excludeFallbackOnly: opts?.excludeFallbackOnly,
          });
          return { edgeIds: r.pricedEdgeIds, skippedBlockMismatch: r.skippedBlockMismatch };
        },
      });
      if (prepared.status !== "ready") {
        return {
          victimTxHash: evalTxHash,
          outcome: "no_impacted_pools",
          targetBlock,
          timingsMs: { total: performance.now() - startedAt, round1: 0 },
        };
      }
      if (
        prepared.dirtyPricedEdgeIds.length === 0 &&
        prepared.dirtyStateDiffEdgeIds.length === 0 &&
        prepared.preCachedQuotes.length === 0
      ) {
        streamCache.commitMeasurement(
          prepared,
          { quotes: [], attemptedEdgeIds: [], failedEdgeIds: [], deferredEdgeIds: [], cappedEdgeIds: [], round2Ms: 0 },
          (ids) => graph.expandRelatedEdgeIds(ids),
        );
        return {
          victimTxHash: evalTxHash,
          outcome: "no_impacted_pools",
          targetBlock,
          timingsMs: { total: performance.now() - startedAt, round1: 0 },
        };
      }
      const evaluator = input.evalBudgetMs !== undefined ? evaluatorFor(input.evalBudgetMs) : defaultEvaluator;
      return evaluator.evaluateStateOverride({
        streamName: input.snapshot.streamName,
        snapshotSeq: input.snapshot.seq,
        head: evalHead,
        stateDiff: input.snapshot.mergedStateDiff,
        pricedEdgeIds: prepared.dirtyPricedEdgeIds,
        stateDiffEdgeIds: prepared.dirtyStateDiffEdgeIds,
        preCachedQuotes: prepared.preCachedQuotes,
        disabledOverlayEdgeIds: prepared.disabledEdgeIds,
        ...(input.snapshot.feeRecipient ? { blockFeeRecipient: input.snapshot.feeRecipient } : {}),
        ...(input.evalBudgetMs !== undefined ? { evalBudgetMs: input.evalBudgetMs } : {}),
        ...(input.maxProbeEdges !== undefined ? { maxProbeEdges: input.maxProbeEdges } : {}),
        onRound2Measured: (measured) => {
          streamCache.commitMeasurement(prepared, measured, (ids) => graph.expandRelatedEdgeIds(ids));
        },
        ...(input.onWaveReady ? { onWaveReady: input.onWaveReady } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    applyPropAmmKeepalive(ev) {
      propAmmCachesByStream.get(normalizeStreamCacheKey(ev.streamName))?.applyKeepalive(ev);
    },
    clearPropAmmOverlay(streamName?: string) {
      if (streamName !== undefined) {
        propAmmCachesByStream.get(normalizeStreamCacheKey(streamName))?.clear();
        return;
      }
      for (const cache of propAmmCachesByStream.values()) {
        cache.clear();
      }
    },
    resolvePropAmmVenueKeysForEdges(streamName: string, edgeIds: readonly string[]) {
      return propAmmCachesByStream.get(normalizeStreamCacheKey(streamName))?.resolveVenueKeysForEdges(edgeIds) ?? new Set();
    },
    getFreshBlockPropAmmOverlay(queryHead, opts) {
      const gen = graph.currentSourceGeneration;
      if (opts?.streamName !== undefined) {
        return propAmmCachesByStream.get(normalizeStreamCacheKey(opts.streamName))?.getFreshOverlay(queryHead, gen, opts) ?? null;
      }
      const primary = propAmmCache.getFreshOverlay(queryHead, gen, opts);
      if (primary) return primary;
      for (const cache of propAmmCachesByStream.values()) {
        if (cache === propAmmCache) continue;
        const ov = cache.getFreshOverlay(queryHead, gen, opts);
        if (ov) return ov;
      }
      return null;
    },
    getFreshBlockPropAmmOverlays(queryHead, opts) {
      const gen = graph.currentSourceGeneration;
      const out: PropAmmPublishedOverlay[] = [];
      for (const cache of propAmmCachesByStream.values()) {
        const ov = cache.getFreshOverlay(queryHead, gen, opts);
        if (ov) out.push(ov);
      }
      return Object.freeze(out);
    },
    async shutdown() {
      stopped = true;
      unsubscribe();
      await pricingApplyInFlight?.catch(() => {});
      await authorityRefreshInFlight?.catch(() => {});
      await prewarmInFlight;
      await legSessions?.close().catch(() => {});
      await fundingBackend?.closeAndDrain().catch(() => {});
    },
  };
}


/** Historical victim: the transaction plus the successful transactions before it in its block. */
export async function loadHistoricalVictim(
  rpc: BackrunRpcTransport,
  txHash: string,
  opts: { readonly maxBlockPrefixTxs?: number } = {},
): Promise<{
  readonly tx: BackrunPendingTxEvent;
  readonly minedBlock: number;
  readonly txIndex: number;
  readonly parentHead: BackrunBlockHeader;
  readonly blockPrefixTxs: readonly BackrunPendingTxEvent[];
  readonly skippedRevertedPrefixTxs: number;
  readonly truncatedPrefixTxs: number;
}> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new Error(`invalid victim tx hash: ${txHash}`);
  const txRes = await rpc.postSingle({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionByHash", params: [txHash] });
  if (txRes.error || !txRes.result || typeof txRes.result !== "object") {
    throw new Error(`eth_getTransactionByHash failed: ${txRes.error?.message ?? "not found"}`);
  }
  const raw = txRes.result as Record<string, unknown>;
  const minedBlock = Number(parseHexQuantity(typeof raw.blockNumber === "string" ? raw.blockNumber : undefined) ?? 0n);
  const txIndex = Number(parseHexQuantity(typeof raw.transactionIndex === "string" ? raw.transactionIndex : undefined) ?? -1n);
  if (minedBlock <= 1 || txIndex < 0) throw new Error(`victim ${txHash} is not mined in a canonical block`);
  const tx = pendingTxFromRpc(raw);
  if (!tx.to) throw new Error(`victim ${txHash} is a contract creation`);
  const parentHead = await readBackrunHeader(rpc, toHexQuantity(minedBlock - 1));
  const [blockRes, receiptsRes] = await rpc.postBatch([
    { jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: [toHexQuantity(minedBlock), true] },
    { jsonrpc: "2.0", id: 2, method: "eth_getBlockReceipts", params: [toHexQuantity(minedBlock)] },
  ]);
  const blockTxs = (blockRes?.result as { transactions?: Array<Record<string, unknown>> } | undefined)?.transactions ?? [];
  const receipts = (receiptsRes?.result as Array<Record<string, unknown>> | undefined) ?? [];
  const statusByHash = new Map<string, string>();
  for (const r of receipts) {
    if (typeof r.transactionHash === "string") statusByHash.set(r.transactionHash.toLowerCase(), String(r.status));
  }
  const maxPrefix = opts.maxBlockPrefixTxs ?? 400;
  const prefix: BackrunPendingTxEvent[] = [];
  let skippedRevertedPrefixTxs = 0;
  for (const btx of blockTxs.slice(0, txIndex)) {
    const hash = String(btx.hash ?? "").toLowerCase();
    if (statusByHash.get(hash) !== "0x1" || typeof btx.to !== "string") {
      skippedRevertedPrefixTxs++;
      continue;
    }
    prefix.push(pendingTxFromRpc(btx));
  }
  const truncatedPrefixTxs = Math.max(0, prefix.length - maxPrefix);
  return {
    tx,
    minedBlock,
    txIndex,
    parentHead,
    blockPrefixTxs: truncatedPrefixTxs > 0 ? prefix.slice(prefix.length - maxPrefix) : prefix,
    skippedRevertedPrefixTxs,
    truncatedPrefixTxs,
  };
}

export function pendingTxFromRpc(raw: Record<string, unknown>): BackrunPendingTxEvent {
  const str = (v: unknown, fallback: string) => (typeof v === "string" ? v : fallback);
  return {
    source: "historical-replay",
    receivedAtMs: Date.now(),
    hash: str(raw.hash, "0x").toLowerCase(),
    from: str(raw.from, "").toLowerCase(),
    to: typeof raw.to === "string" ? raw.to.toLowerCase() : null,
    data: str(raw.input, str(raw.data, "0x")),
    value: str(raw.value, "0x0"),
    gas: str(raw.gas, "0x1000000"),
    nonce: str(raw.nonce, "0x0"),
    ...(typeof raw.gasPrice === "string" ? { gasPrice: raw.gasPrice } : {}),
    ...(typeof raw.maxFeePerGas === "string" ? { maxFeePerGas: raw.maxFeePerGas } : {}),
    ...(typeof raw.maxPriorityFeePerGas === "string" ? { maxPriorityFeePerGas: raw.maxPriorityFeePerGas } : {}),
    ...(typeof raw.type === "string" ? { type: raw.type } : {}),
    ...(Array.isArray(raw.accessList) ? { accessList: raw.accessList as BackrunPendingTxEvent["accessList"] } : {}),
    ...(Array.isArray(raw.authorizationList)
      ? { authorizationList: raw.authorizationList as BackrunPendingTxEvent["authorizationList"] }
      : {}),
    ...(Array.isArray(raw.blobVersionedHashes) && raw.blobVersionedHashes.length > 0
      ? { blobVersionedHashes: raw.blobVersionedHashes as readonly string[] }
      : {}),
  };
}
