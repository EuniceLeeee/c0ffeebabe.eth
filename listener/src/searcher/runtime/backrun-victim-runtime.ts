import { randomBytes } from "node:crypto";
import { readPinnedWalletBalance } from "../../shared/pinned-wallet-balance.js";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import type { ReplayExecutionMode } from "./runtime-environment.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import {
  BackrunOverlayGraph,
  type NativeJointGraphSession,
  type PublicOverlayQuote,
} from "../backrun/backrun-overlay-graph.js";
import type { ExecutionLegSessionHandle } from "../execution/execution-leg-policy.js";
import {
  BackrunRouteCompilerImpl,
  buildPropAmmR2ProbeSpecsWithAudit,
  toNativeCompiledCycleTemplateEntry,
  type BackrunRouteCompilerTemplateExports,
  type NativeCompiledCycleTemplateEntry,
} from "../backrun/backrun-route-compiler.js";
import { nextBlockBaseFee } from "../ev-evaluator.js";
import {
  parseHexQuantity,
  toHexQuantity,
  type BackrunBlockHeader,
  type BackrunCollector,
  type BackrunPendingTxEvent,
  type BackrunPostVictimEdgeQuote,
} from "../backrun/types.js";
import {
  canonicalCycleRouteKey,
  createHttpBackrunRpcTransport,
  VictimOverlayEvaluator,
  type BackrunCycleAmountFact,
  type BackrunCycleExecutionFact,
  type BackrunEvaluatedWave,
  type BackrunEvaluationReport,
  type BackrunRpcTransport,
  type HistoricalPredecessor,
  type HistoricalTargetHeader,
  type PublicBucketBOptions,
  type Round2ProbeMeasurement,
  type VictimRuntimeSettlementContext,
} from "../backrun/victim-evaluator.js";
import { classifyVictimLogs, type ObservedLogLike, type VictimLogImpact } from "../backrun/victim-touch.js";
import { PinnedRethQuoteBackend } from "../pinned-reth-quote-backend.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { buildSqlRuntimeRefreshBindings } from "../sql-edge-live-producer.js";
import { collectActiveSqlTouchEdgeIds } from "../sql-live-intake.js";
import { buildStateStreamStandbyEdgesByPoolAddress } from "../sql-pool-leg-resolver.js";
import {
  isPrecompileOrZeroAddress,
  type SanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";
import {
  buildBatchProbeOwnerCode,
  buildBatchRecorderCode,
  STARTUP_BATCH_ITEM_GAS_CAP,
} from "../simulator/startup-prefix-batch-probe.js";
import { HOP_DIAGNOSTIC_SLOT } from "../simulator/direct-revert-hop.js";
import {
  getPreRefundInnerGasUsed,
  type EthSimulateV1SimulationResult,
} from "../simulator/eth-simulate-v1.js";
import { SOLVER_BATCH_MAX_ITEMS_PER_CALL } from "../simulator/solver-batch-probe.js";
import {
  getConfiguredRustRevmStateBridge,
  type BlockEdgeTopologyEntryWire,
  type ColdCompileEvent,
  type CommitBlockStateRequestWithGraphMeta,
  type CommitBlockStateResult,
  type HotInternalAccountOverrideWire,
  type InvalidateExecutionContextRequest,
  type InvalidateExecutionContextResult,
  type NativePropAmmOverlayPayload,
  type NativeStateStreamRuntimeHandle,
  type ObservedAddressRecord,
  type ProfitOrRfqHandoffEvent,
  type QuoteDependencyCheckRequest,
  type QuoteDependencyCheckResult,
  type RefreshedBaseQuoteEntry,
  type WarmProfitableCandidatePayload,
} from "../simulator/rust-revm-state-bridge.js";
import { BuilderBundleExecutor } from "../execution/builder-bundle-channel.js";
import { MevBlockerExecutor } from "../execution/mev-blocker-channel.js";
import { MevShareExecutor } from "../execution/mev-share-channel.js";
import { ServoExecutor } from "../execution/servo-channel.js";
import { DEFAULT_MEV_BLOCKER_WS_URL } from "../orderflow/mev-blocker-source.js";
import { DEFAULT_SERVO_WS_URL } from "../orderflow/servo-source.js";
import {
  resolveBackrunChannelConfig,
  type BackrunChannelKind,
  type ResolvedBackrunChannelConfig,
} from "../execution/execution-core.js";
import type { StandingGuardEdge } from "../standing-guard.js";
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
  /** Dedicated to a single CLI dry-run. Its simulator transport verifies every predecessor. */
  readonly historicalReplay?: {
    readonly simulatorUrl: string;
    readonly victimHash: string;
    readonly prefix: readonly HistoricalPredecessor[];
  };
  readonly dryRun: boolean;
  readonly rpcConcurrency?: number;
  readonly collector?: Pick<BackrunCollector, "recordBlockRevert" | "isKnownBlockRevert" | "getPendingSenderTx">;
  readonly standingMarkerPath?: string;
  readonly bribeBps?: number;
  readonly minNetProfitWei?: bigint;
  readonly minSpreadBps?: number;
  readonly evalBudgetMs?: number;
  readonly round3bTailBudgetMs?: number;
  /** Offline diagnostic replay only: defer eager PropAMM prewarm to on-demand prepareEdges while keeping identical cycle ranking. */
  readonly lazyPropAmmPrewarm?: boolean;
  /** Deprecated compatibility option retained strictly for `ProductionRuntime` callers (single-line Rust engine is always active). */
  readonly stateStreamR2LocalMode?: string;
  /** Deprecated compatibility option retained strictly for `ProductionRuntime` callers (single-line Rust engine is always active). */
  readonly stateStreamR3aLocalMode?: string;
  /** Optional unit-test seam forwarding `sessionFactory` to `BackrunOverlayGraph`. */
  readonly graphSessionFactory?: () => NativeJointGraphSession;
  readonly getOwnerAvailableEthWei?: (hash: string) => bigint | null | Promise<bigint>;
  readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
  readonly log?: (line: string) => void;
}

export interface BackrunLatencyTimes {
  readonly receivedAtMs: number;
  readonly queuedAtMs: number;
  readonly evalStartedAtMs: number;
  readonly firstWaveReadyAtMs?: number;
}

/** Log after evaluation to keep logging off the first-wave dispatch path. */
export function backrunLatencyFields(report: BackrunEvaluationReport, times: BackrunLatencyTimes): string {
  const { receivedAtMs, queuedAtMs, evalStartedAtMs, firstWaveReadyAtMs } = times;
  const d = report.diagnostics;
  const t = report.timingsMs;
  const tRec = t as unknown as Record<string, unknown>;
  const dRec = d as unknown as Record<string, unknown> | undefined;
  const readNum = (a: unknown, b: unknown): number | undefined =>
    typeof a === "number" && Number.isFinite(a)
      ? a
      : typeof b === "number" && Number.isFinite(b)
        ? b
        : undefined;
  const r3aRustMs = readNum(tRec.round3aLocalExecMs, dRec?.round3aLocalExecMs);
  const r3aTrials = readNum(tRec.round3aTrialsRun, dRec?.round3aTrialsRun);
  const r3aL2 = readNum(tRec.round3aL2Reads, dRec?.round3aL2Reads);
  return ` receivedAtMs=${receivedAtMs} queuedAtMs=${queuedAtMs} evalStartedAtMs=${evalStartedAtMs}` +
    ` queueMs=${evalStartedAtMs - queuedAtMs}` +
    (firstWaveReadyAtMs !== undefined ? ` firstWaveReadyAtMs=${firstWaveReadyAtMs}` : "") +
    (d?.coarseAmountsByCycle ? ` coarseCounts=${d.coarseAmountsByCycle.join(",")}` : "") +
    (d?.coarseWinnerEnumRank !== undefined ? ` coarseWinnerRank=${d.coarseWinnerEnumRank}` : "") +
    (t.round2MaxRpc !== undefined ? ` r2MaxRpc=${t.round2MaxRpc.toFixed(1)}ms` : "") +
    (t.round2RpcCriticalPathMs !== undefined ? ` r2RpcCrit=${t.round2RpcCriticalPathMs.toFixed(1)}ms` : "") +
    (t.round2PrepareMs !== undefined && t.round2PrepareMs >= 1 ? ` r2Prep=${t.round2PrepareMs.toFixed(1)}ms` : "") +
    (t.round2RpcWaves !== undefined && t.round2RpcWaves > 1 ? ` r2Waves=${t.round2RpcWaves}` : "") +
    (t.round2RetryTail !== undefined && t.round2RetryTail > 0 ? ` r2Retry=${t.round2RetryTail}` : "") +
    (t.round2Standalone !== undefined && t.round2Standalone > 0 ? ` r2Solo=${t.round2Standalone}` : "") +
    (t.round2LocalHitEnvelopes !== undefined && t.round2LocalHitEnvelopes > 0 ? ` r2LocHit=${t.round2LocalHitEnvelopes}` : "") +
    (t.round2LocalFallbackEnvelopes !== undefined && t.round2LocalFallbackEnvelopes > 0 ? ` r2LocFb=${t.round2LocalFallbackEnvelopes}` : "") +
    (t.round2LocalExecMs !== undefined && t.round2LocalExecMs > 0 ? ` r2LocMs=${t.round2LocalExecMs.toFixed(1)}ms` : "") +
    (t.round3aMaxRpc !== undefined ? ` r3aMaxRpc=${t.round3aMaxRpc.toFixed(1)}ms` : "") +
    (t.round3aRpcCriticalPathMs !== undefined ? ` r3aRpcCrit=${t.round3aRpcCriticalPathMs.toFixed(1)}ms` : "") +
    (t.round3aPrepareMs !== undefined && t.round3aPrepareMs >= 1 ? ` r3aPrep=${t.round3aPrepareMs.toFixed(1)}ms` : "") +
    (t.round3aBuildMs !== undefined ? ` r3aBuild=${t.round3aBuildMs.toFixed(1)}ms` : "") +
    (t.round3aCompileMs !== undefined ? ` r3aComp=${t.round3aCompileMs.toFixed(1)}ms` : "") +
    (t.round3aTemplateMs !== undefined ? ` r3aTmpl=${t.round3aTemplateMs.toFixed(1)}ms` : "") +
    (t.round3aDecodeMs !== undefined && t.round3aDecodeMs >= 0.5 ? ` r3aDec=${t.round3aDecodeMs.toFixed(1)}ms` : "") +
    (t.round3aRpcWaves !== undefined && t.round3aRpcWaves > 1 ? ` r3aWaves=${t.round3aRpcWaves}` : "") +
    (t.round3aRetryTail !== undefined && t.round3aRetryTail > 0 ? ` r3aRetry=${t.round3aRetryTail}` : "") +
    (t.round3aFallbackCount !== undefined && t.round3aFallbackCount > 0 ? ` r3aFb=${t.round3aFallbackCount}` : "") +
    (r3aRustMs !== undefined ? ` r3aRustMs=${r3aRustMs.toFixed(1)}ms` : "") +
    (r3aTrials !== undefined ? ` r3aTrials=${r3aTrials}` : "") +
    (r3aL2 !== undefined ? ` r3aL2=${r3aL2}` : "");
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

/** All signing transports consume the same head-pinned owner state and deployment checker. */
export function backrunSigningState(provider: ethers.JsonRpcProvider, reader: PinnedOwnerStateReader) {
  return {
    provider,
    getOwnerBalanceWei: async (_address: string, hash?: string) => (await reader.read(hash)).balanceWei,
    getOwnerNonce: async (_address: string, hash?: string) => (await reader.read(hash)).nonce,
  };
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
}): PinnedOwnerStateReader & { prefetch(headHash: string): void } {
  const ownerLower = input.ownerAddress.toLowerCase();
  const maxCached = Math.max(2, input.maxCachedHeads ?? 8);
  const cacheByHash = new Map<string, PinnedOwnerHeadState>();
  const inFlightByTag = new Map<string, { task: Promise<PinnedOwnerHeadState>; speculative: boolean }>();
  let latestBalanceWei: bigint | null = null;

  const load = async (rpcTag: string, speculative: boolean): Promise<PinnedOwnerHeadState> => {
    const cached = cacheByHash.get(rpcTag);
    if (cached) return cached;
    const pending = inFlightByTag.get(rpcTag);
    if (pending) {
      if (!speculative && pending.speculative) {
        // A failed warm-up must still allow the ordinary on-demand read, once per hash.
        return pending.task.catch(() => load(rpcTag, false));
      }
      return pending.task;
    }
    const task = Promise.all([
      rpcTag === "latest"
        ? input.provider.send("eth_getBalance", [ownerLower, rpcTag])
        : readPinnedWalletBalance(input.provider, ownerLower, rpcTag),
      input.provider.send("eth_getTransactionCount", [ownerLower, rpcTag]),
    ]).then(([balance, nonce]) => {
      const snap = Object.freeze({
        headHash: rpcTag === "latest" ? "" : rpcTag,
        balanceWei: BigInt(balance),
        nonce: Number(BigInt(nonce)),
      });
      if (snap.headHash) {
        cacheByHash.set(snap.headHash, snap);
        while (cacheByHash.size > maxCached) {
          cacheByHash.delete(cacheByHash.keys().next().value!);
        }
      }
      return snap;
    }).finally(() => {
      inFlightByTag.delete(rpcTag);
    });
    inFlightByTag.set(rpcTag, { task, speculative });
    return task;
  };

  return {
    latestCachedBalanceWei: () => latestBalanceWei,
    prefetch(headHash) {
      if (!/^0x[0-9a-fA-F]{64}$/.test(headHash)) return;
      void load(headHash.toLowerCase(), true).catch(() => {});
    },
    async read(pinnedHeadHash?: string): Promise<PinnedOwnerHeadState> {
      const normalizedPin =
        pinnedHeadHash && /^0x[0-9a-fA-F]{64}$/.test(pinnedHeadHash)
          ? pinnedHeadHash.toLowerCase()
          : undefined;
      const head = input.getCurrentHead();
      const targetHash = normalizedPin ?? (head ? head.hash.toLowerCase() : undefined);
      const snap = await load(targetHash ?? "latest", false);
      // Speculative or out-of-order responses must not change the evaluator's balance.
      if (!targetHash || targetHash === input.getCurrentHead()?.hash.toLowerCase()) {
        latestBalanceWei = snap.balanceWei;
      }
      return snap;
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

export interface PropAmmQuoteCacheStats {
  readonly witnessCacheHits: number;
  readonly cacheHits: number;
  readonly dirtyProbes: number;
  readonly invalidations: number;
  readonly unwitnessedFallbacks: number;
  readonly keepaliveRenewals: number;
  readonly cachedEdges: number;
}

export interface StateStreamR2WitnessFunnel {
  readonly originalImpacted: number;
  readonly cacheHits: number;
  readonly witnessHits: number;
  readonly dirtyProbes: number;
  readonly cappedEdges: number;
  readonly unwitnessedEdges: number;
}

export interface StateStreamEnumBreakdown {
  readonly closureWaitMs: number;
  readonly closureFallbackNonBlocking: boolean;
  readonly usedFrozenClosure: boolean;
}

export interface AttachStateStreamRuntimeOptions {
  readonly onObservedAddresses?: (records: readonly ObservedAddressRecord[]) => void;
  readonly onCommitBlockState?: (res: CommitBlockStateResult) => void;
}

export interface RfqOrColdRoutesHandoffCandidate extends WarmProfitableCandidatePayload {
  readonly grossProfitRaw?: string;
}

export interface RfqOrColdRoutesHandoffResult {
  readonly candidates: readonly RfqOrColdRoutesHandoffCandidate[];
  readonly cycleExecutions: readonly BackrunCycleExecutionFact[];
}

function parseOverlayQuantityBigInt(raw: string): bigint {
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

function convertNativePropAmmOverlay(
  raw: NativePropAmmOverlayPayload,
): PropAmmPublishedOverlay | null {
  if (!raw || !Array.isArray(raw.quotes) || raw.quotes.length === 0) return null;
  const quotes: BackrunPostVictimEdgeQuote[] = [];
  const quotesByEdgeId = new Map<string, BackrunPostVictimEdgeQuote>();
  for (const q of raw.quotes) {
    const amountIn = parseOverlayQuantityBigInt(q.amountIn);
    const amountOut = parseOverlayQuantityBigInt(q.amountOut);
    if (amountIn <= 0n || amountOut <= 0n) continue;
    const frozen = Object.freeze({ edgeId: q.edgeId, amountIn, amountOut });
    quotes.push(frozen);
    quotesByEdgeId.set(q.edgeId, frozen);
  }
  if (quotes.length === 0) return null;

  let venueKeysByEdgeId: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  if (raw.venueKeysByEdgeId) {
    const map = new Map<string, ReadonlySet<string>>();
    for (const [eid, vks] of Object.entries(raw.venueKeysByEdgeId)) {
      if (Array.isArray(vks) && vks.length > 0) {
        map.set(eid, new Set(vks));
      }
    }
    venueKeysByEdgeId = map;
  }

  const resolvedFeeRecipient =
    typeof raw.feeRecipient === "string"
      ? raw.feeRecipient
      : raw.feeRecipient && typeof raw.feeRecipient === "object" && raw.feeRecipient.kind === "address"
        ? raw.feeRecipient.address
        : undefined;
  const dependencyAddresses =
    Array.isArray(raw.dependencyAddresses) && raw.dependencyAddresses.length > 0
      ? [...raw.dependencyAddresses]
      : Object.keys(raw.mergedStateDiff ?? {}).sort();

  return Object.freeze({
    streamName: raw.streamName,
    connectionEpoch: raw.connectionEpoch,
    snapshotSeq: raw.snapshotSeq,
    headNumber: raw.headNumber,
    headHash: raw.headHash.toLowerCase(),
    targetBlock: raw.targetBlock,
    targetSlot: raw.targetSlot ?? null,
    graphGeneration: raw.graphGeneration,
    ...(resolvedFeeRecipient ? { feeRecipient: resolvedFeeRecipient } : {}),
    hasTrustedMetadata: raw.hasTrustedMetadata,
    stateDiffDigest: raw.stateDiffDigest,
    mergedStateDiff: raw.mergedStateDiff as SanitizedStateDiffOverrides,
    quotes: Object.freeze(quotes),
    quotesByEdgeId,
    disabledEdgeIds: Object.freeze([...(raw.disabledEdgeIds ?? [])]),
    dependencyAddresses: Object.freeze(dependencyAddresses),
    publishedAtMs: raw.publishedAtMs,
    earliestExpiresAtMs: raw.earliestExpiresAtMs,
    venueExpiresAtMs: Object.freeze({ ...(raw.venueExpiresAtMs ?? {}) }),
    ...(raw.venueInputDigests
      ? { venueInputDigests: Object.freeze({ ...raw.venueInputDigests }) }
      : {}),
    ...(venueKeysByEdgeId ? { venueKeysByEdgeId } : {}),
  });
}

export type StateStreamSnapshotEvaluationReport = BackrunEvaluationReport & {
  readonly shortCircuitedEmptyFrame?: boolean;
  readonly r2WitnessFunnel?: StateStreamR2WitnessFunnel;
  readonly enumBreakdown?: StateStreamEnumBreakdown;
};

export interface BackrunVictimRuntime {
  readonly graph: BackrunOverlayGraph;
  readonly rpc: BackrunRpcTransport;
  readonly compiler: BackrunRouteCompilerImpl & BackrunRouteCompilerTemplateExports;
  readonly settlementContext: VictimRuntimeSettlementContext;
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
  /** Asynchronously builds cached passive-address maps in chunked event-loop ticks before WS listener startup. */
  prewarmStateStreamTopology?(): Promise<void>;
  /**
   * Attaches the single-line Rust `NativeStateStreamRuntimeHandle` (`P0-01`, `P0-02`, Bucket B).
   * Wires pre-pricing `getForceRefreshEdgeIds()`, `invalidateExecutionContext(H)` -> 3-role
   * address drain, atomic `commitBlockState(...)` with full active PropAMM R2 probes audit,
   * mid-block `replacePublicQuotes` -> `swapJointSession`, and read-on-demand Bucket B overlays.
   */
  attachStateStreamRuntime(
    handle: NativeStateStreamRuntimeHandle,
    opts?: AttachStateStreamRuntimeOptions,
  ): () => void;
  /** Explicit `P0-01` Step 1 head invalidation + synchronous 3-role observed address drain. */
  invalidateStateStreamHead(
    req: InvalidateExecutionContextRequest,
  ): InvalidateExecutionContextResult | null;
  /** Lightweight `< 1 us` read-only Rust quote-dependency validation bridge (`P0-02`). */
  validateQuoteDependencies(req: QuoteDependencyCheckRequest): QuoteDependencyCheckResult;
  /** Async off-hot-path static template compiler for `ColdCompileEvent` (dynamic RFQ never cached, `P0-03`). */
  compileColdRoutesToNativeTemplates(event: ColdCompileEvent): Promise<number>;
  /** Evaluates dynamic RFQ / cold fallback routes from a 1-way `ProfitOrRfqHandoffEvent` for Wave 2 `0x16` merge (`ARCH-03`). */
  evaluateRfqOrColdRoutesHandoff(
    event: ProfitOrRfqHandoffEvent,
    opts?: {
      readonly head?: BackrunBlockHeader;
      readonly feeRecipient?: string;
      readonly remainingBudgetMs?: number;
      readonly signal?: AbortSignal;
      readonly deadlineAtMs?: number;
    },
  ): Promise<RfqOrColdRoutesHandoffResult>;
  evaluate(input: {
    readonly tx: BackrunPendingTxEvent;
    readonly head?: BackrunBlockHeader;
    readonly minedTxHashes?: ReadonlySet<string>;
    readonly skipSenderNonceCheck?: boolean;
    readonly blockPrefixTxs?: readonly BackrunPendingTxEvent[];
    readonly targetBlockOverrides?: HistoricalTargetHeader;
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
  /** Classifies external hint logs (e.g. Flashbots MEV-Share SSE) against the shared BlockScan touch resolver. */
  classifyHintLogs?(logs: readonly ObservedLogLike[], head?: BackrunBlockHeader): VictimLogImpact | null;
  /** Evaluates a 0-victim state override (`prefixCalls = []`, `stateDiff` overlay) for direct diagnostic callers. */
  evaluateStateOverride(input: {
    readonly publicQuotes?: readonly PublicOverlayQuote[];
    readonly streamName: string;
    readonly snapshotSeq: number;
    readonly head?: BackrunBlockHeader;
    readonly stateDiff: SanitizedStateDiffOverrides;
    readonly pricedEdgeIds: readonly string[];
    readonly stateDiffEdgeIds?: readonly string[];
    readonly preCachedQuotes?: readonly BackrunPostVictimEdgeQuote[];
    readonly disabledOverlayEdgeIds?: readonly string[];
    readonly blockFeeRecipient?: string;
    readonly victimTxHashOverride?: string;
    readonly replacementUuidOverride?: string;
    readonly victimSourceOverride?: BackrunEvaluatedWave["victimSource"];
    readonly evalBudgetMs?: number;
    readonly maxProbeEdges?: number;
    readonly incumbentRouteEdgeIds?: readonly string[];
    readonly onRound2Measured?: (measured: Round2ProbeMeasurement) => void;
    readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
    readonly signal?: AbortSignal;
  }): Promise<BackrunEvaluationReport>;
  /** Clears cached PropAMM overlay state immediately in Rust (for `streamName`, or all streams when omitted). */
  clearPropAmmOverlay(streamName?: string): void;
  /** Resolves the PropAMM `venueKey`s backing any subset of candidate `edgeIds` from Rust. */
  resolvePropAmmVenueKeysForEdges?(streamName: string, edgeIds: readonly string[]): ReadonlySet<string>;
  /** Read-on-demand same-block PropAMM overlay accessor for Bucket B (backed directly by Rust). */
  getFreshBlockPropAmmOverlay(
    head: BackrunBlockHeader,
    opts?: {
      readonly streamName?: string;
      readonly nowMs?: number;
      readonly maxAgeMs?: number;
      readonly requireTrustedMetadata?: boolean;
    },
  ): PropAmmPublishedOverlay | null;
  /** Read-on-demand per-stream fresh PropAMM overlays for Bucket B (backed directly by Rust). */
  getFreshBlockPropAmmOverlays(
    head: BackrunBlockHeader,
    opts?: {
      readonly nowMs?: number;
      readonly maxAgeMs?: number;
      readonly requireTrustedMetadata?: boolean;
    },
  ): readonly PropAmmPublishedOverlay[];
  shutdown(): Promise<void>;
}

const CLOSURE_ADDRESS_RE = /0x[0-9a-fA-F]{40}/g;

/**
 * Collects bounded block-start core addresses for closure-guided P2 local REVM prewarming:
 *   1. `executorAddress`, `ownerAddress`, canonical `WETH`
 *   2. Up to `maxCorePools` (default 80) counterparty pools from `graph.getClosureCorePools(80)`
 *   3. Flashpool / vault addresses referenced by `fundingSession.fundingChoices(...)` (when available)
 *   4. Funding assets (`WETH` + flash tokens) up to `maxTotalAddresses` (default 256)
 */
export function collectClosurePrewarmAddresses(input: {
  readonly graph: Pick<BackrunOverlayGraph, "getClosureCorePools">;
  readonly fundingAssets?: readonly string[];
  readonly fundingSession?: Pick<StrictProductionRuntimeSession, "fundingChoices">;
  readonly executorAddress: string;
  readonly ownerAddress: string;
  readonly maxCorePools?: number;
  readonly maxTotalAddresses?: number;
}): readonly string[] {
  const maxCorePools = Math.max(0, Math.trunc(input.maxCorePools ?? 80));
  const maxTotal = Math.max(16, Math.trunc(input.maxTotalAddresses ?? 256));
  const out: string[] = [];
  const seen = new Set<string>();
  const addAddr = (raw: string | undefined): void => {
    if (!raw || out.length >= maxTotal) return;
    const norm = raw.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(norm) || isPrecompileOrZeroAddress(norm) || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };

  addAddr(input.executorAddress);
  addAddr(input.ownerAddress);
  addAddr(ADDR.WETH);

  if (maxCorePools > 0) {
    for (const pool of input.graph.getClosureCorePools(maxCorePools)) {
      addAddr(pool);
    }
  }

  const assets = input.fundingAssets ?? [ADDR.WETH];
  if (input.fundingSession) {
    for (const asset of assets) {
      if (out.length >= maxTotal) break;
      let choices: readonly { readonly fundingId: string; readonly liquidityResourceKey?: string }[];
      try {
        choices = input.fundingSession.fundingChoices(asset);
      } catch {
        continue;
      }
      for (const choice of choices) {
        if (choice.liquidityResourceKey) {
          for (const m of choice.liquidityResourceKey.matchAll(CLOSURE_ADDRESS_RE)) {
            addAddr(m[0]);
          }
        }
        if (choice.fundingId) {
          for (const m of choice.fundingId.matchAll(CLOSURE_ADDRESS_RE)) {
            addAddr(m[0]);
          }
        }
      }
    }
  }

  for (const asset of assets) {
    addAddr(asset);
  }

  return Object.freeze(out);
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

export const DEFAULT_MAX_PROPAMM_PREWARM_SEEDS = 128;

/**
 * Pure State-Stream standby revival filter: returns quarantined standby edge IDs ONLY when
 * an active State-Stream frame explicitly supplies their pool address in `pricedAddresses`.
 * Never called on `stateDiffAddresses` alone, static BlockScan, or canonical/victim logs.
 */
export function collectStateStreamStandbyPricedEdges(
  cleanPricedAddresses: readonly string[],
  standbyEdgesByPoolAddr: ReadonlyMap<string, readonly string[]>,
  isCandidateEdge: (edgeId: string) => boolean,
): readonly string[] {
  if (cleanPricedAddresses.length === 0 || standbyEdgesByPoolAddr.size === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const addr of cleanPricedAddresses) {
    const ids = standbyEdgesByPoolAddr.get(addr.toLowerCase());
    if (!ids) continue;
    for (const id of ids) {
      if (seen.has(id)) continue;
      if (isCandidateEdge(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

export function buildVerifiedCallTargetIndex(
  producer: Pick<LiveBlockScanRuntime["sqlProducer"], "sqlEdges" | "touchBindings">,
): ReadonlyMap<string, readonly string[]> {
  const byAddress = new Map<string, Set<string>>();
  const add = (raw: string, id: string) => {
    const addr = raw.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(addr) || addr === ADDR.WETH.toLowerCase() ||
        isPrecompileOrZeroAddress(addr) || producer.touchBindings?.quarantinedEdgeKeys.has(id)) return;
    const ids = byAddress.get(addr) ?? new Set<string>();
    ids.add(id);
    byAddress.set(addr, ids);
  };
  const edges = producer.sqlEdges ?? [];
  const activeEdgeIds = collectActiveSqlTouchEdgeIds(edges);
  const { sqlPoolActivity } = buildSqlRuntimeRefreshBindings({ edges });
  for (const edge of edges) {
    if (!activeEdgeIds.has(edge.candidateInstanceKey)) continue;
    const on = sqlPoolActivity.get(edge.candidateInstanceKey)?.on;
    if (on?.includes("oracle") && edge.poolId === null && on.includes("call-target")) {
      add(edge.poolAddress, edge.candidateInstanceKey);
    }
  }
  for (const [id, touches] of producer.touchBindings?.sqlExtraPoolTouches ?? []) {
    if (!activeEdgeIds.has(id)) continue;
    for (const t of touches) {
      const on = t.activity?.on;
      if (
        t.poolId == null &&
        on?.includes("call-target") &&
        (on.includes("oracle") || on.every((k) => k === "call-target"))
      ) {
        add(t.poolAddress, id);
      }
    }
  }
  return new Map([...byAddress].map(([addr, ids]) => [addr, Object.freeze([...ids])]));
}

/**
 * Decouples the full zero-log call-target trigger index from the bounded `ExecutionLegSession`
 * prewarm budget so recovering oracle-backed call-targets never triggers unbounded prewarming
 * during authority refreshes.
 */
export function selectBoundedPropAmmPrewarmSeeds(
  producer: Pick<LiveBlockScanRuntime["sqlProducer"], "sqlEdges" | "touchBindings">,
  verifiedCallTargetEdgesByAddr: ReadonlyMap<string, readonly string[]>,
  maxSeeds = DEFAULT_MAX_PROPAMM_PREWARM_SEEDS,
): ReadonlySet<string> {
  const cap = Math.max(0, Math.trunc(maxSeeds));
  const seeds = new Set<string>();
  if (cap === 0) return seeds;

  const edges = producer.sqlEdges ?? [];
  const { sqlPoolActivity } = buildSqlRuntimeRefreshBindings({ edges });
  const quarantined = producer.touchBindings?.quarantinedEdgeKeys;
  for (const edge of edges) {
    if (seeds.size >= cap) return seeds;
    const id = edge.candidateInstanceKey;
    if (quarantined?.has(id)) continue;
    const on = sqlPoolActivity.get(id)?.on;
    if (edge.poolId === null && on?.includes("oracle") && on.includes("call-target")) {
      seeds.add(id);
    }
  }

  const rankedEntries = [...verifiedCallTargetEdgesByAddr.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  );
  for (const [, edgeIds] of rankedEntries) {
    for (const id of edgeIds) {
      if (seeds.size >= cap) return seeds;
      seeds.add(id);
    }
  }
  return seeds;
}

export function isStandaloneStateStreamTrigger(rawTriggerEnv: string | undefined): boolean {
  const tokens = (rawTriggerEnv ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => t === "builder-state-stream" || t === "state-stream");
}

export async function createBackrunVictimRuntime(options: BackrunVictimRuntimeOptions): Promise<BackrunVictimRuntime> {
  const { runtime } = options;
  const log = options.log ?? ((line: string) => console.log(`[searcher/backrun] ${line}`));
  const rpc = createHttpBackrunRpcTransport(options.rpcUrl, Math.max(12, (options.rpcConcurrency ?? 8) * 3));
  const standingMarkerPath =
    options.standingMarkerPath ?? process.env.SEARCHER_CREDIT_LIVE_MARKER_PATH ?? DEFAULT_CREDIT_LIVE_MARKER_PATH;
  const executorAddress = options.executorAddress.toLowerCase();
  const ownerAddress = options.ownerAddress.toLowerCase();

  const core = runtime.executionCore;
  if (core.executor.toLowerCase() !== executorAddress || core.owner.toLowerCase() !== ownerAddress) {
    throw new Error("backrun execution identity differs from pricing runtime");
  }
  const replay = options.historicalReplay;
  if (replay && !options.dryRun) throw new Error("historical replay requires dry-run");
  const simulator = core.createSimulator(replay?.simulatorUrl);
  const preferRawEntry = core.rawEntry;

  const graph = new BackrunOverlayGraph({
    hopTokensPerStep: 0,
    ...(options.graphSessionFactory ? { sessionFactory: options.graphSessionFactory } : {}),
  });
  let tokenEdgeById = new Map<string, TokenEdge>();
  let head: BackrunBlockHeader | undefined;
  let headWaiters: Array<(h: BackrunBlockHeader) => void> = [];

  // Unified single-line Rust state-stream attachment (`P0-01`, `P0-02`, Bucket B).
  let attachedStateStreamRuntime: NativeStateStreamRuntimeHandle | null = null;
  let attachedStateStreamOpts: AttachStateStreamRuntimeOptions | undefined;
  let lastInvalidatedHeadKey = "";
  const ownerStateReader = createPinnedOwnerStateReader({
    provider: options.provider,
    ownerAddress,
    getCurrentHead: () => head,
  });
  const mdbxBridge = getConfiguredRustRevmStateBridge();
  const batchProbeOwnerCode = buildBatchProbeOwnerCode(executorAddress);
  const batchRecorderCode = buildBatchRecorderCode(executorAddress, ownerAddress);
  const batchProbeOwnerBundleId = mdbxBridge?.registerCodeBundle(batchProbeOwnerCode) ?? undefined;
  const batchRecorderBundleId = mdbxBridge?.registerCodeBundle(batchRecorderCode) ?? undefined;
  const executorCodeBundleId =
    core.code && core.code.length > 2 ? (mdbxBridge?.registerCodeBundle(core.code) ?? undefined) : undefined;
  const baseProbeRequiredCodeBundleIds = [
    ...(batchProbeOwnerBundleId ? [batchProbeOwnerBundleId] : []),
    ...(batchRecorderBundleId ? [batchRecorderBundleId] : []),
    ...(executorCodeBundleId ? [executorCodeBundleId] : []),
  ];
  const probeDiagnosticKey = `0x${randomBytes(32).toString("hex")}`;
  // Shared R2 + R3a overrides (`P0-05`): clean EOA owner (balance ONLY, ZERO BatchProbe code!)
  // plus real executor runtime code (NO probe-only HOP_DIAGNOSTIC_SLOT mutation).
  const baseProbeSharedOverrides: readonly HotInternalAccountOverrideWire[] = Object.freeze([
    {
      address: ownerAddress,
      balance: toHexQuantity(10_000n * 10n ** 18n),
    },
    ...(core.code && core.code.length > 2
      ? [
          {
            address: executorAddress,
            ...(executorCodeBundleId
              ? { codeBundleId: executorCodeBundleId }
              : { codeHex: core.code }),
          },
        ]
      : []),
  ]);
  // Strictly R2/probe-only overrides (`P0-05`): BatchProbe owner harness code and
  // HOP_DIAGNOSTIC_SLOT authentication key — NEVER leaked into real R3a execution!
  const r2OnlyProbeOverrides: readonly HotInternalAccountOverrideWire[] = Object.freeze([
    {
      address: ownerAddress,
      balance: toHexQuantity(10_000n * 10n ** 18n),
      ...(batchProbeOwnerBundleId
        ? { codeBundleId: batchProbeOwnerBundleId }
        : { codeHex: batchProbeOwnerCode }),
      isR2ProbeOnly: true,
    },
    {
      address: executorAddress,
      ...(core.code && core.code.length > 2
        ? executorCodeBundleId
          ? { codeBundleId: executorCodeBundleId }
          : { codeHex: core.code }
        : {}),
      stateDiff: [[HOP_DIAGNOSTIC_SLOT, probeDiagnosticKey] as const],
      isR2ProbeOnly: true,
    },
  ]);

  // SQL inputs are sealed at runtime creation. Keep the full verified call-target
  // trigger index decoupled from the bounded ExecutionLegSession prewarm seed set.
  const verifiedCallTargetEdgesByAddr = buildVerifiedCallTargetIndex(runtime.sqlProducer);
  const propAmmPrewarmSeedIds = selectBoundedPropAmmPrewarmSeeds(
    runtime.sqlProducer,
    verifiedCallTargetEdgesByAddr,
  );
  const stateStreamStandbyEdgesByPoolAddr = buildStateStreamStandbyEdgesByPoolAddress({
    edges: runtime.sqlProducer.sqlEdges ?? [],
    touchBindings: runtime.sqlProducer.touchBindings,
    standbyEdgeKeys: runtime.sqlProducer.stateStreamStandbyEdgeKeys,
  });
  const allKnownPropAmmEdgeIds = (() => {
    const ids = new Set<string>(propAmmPrewarmSeedIds);
    for (const list of verifiedCallTargetEdgesByAddr.values()) {
      for (const id of list) ids.add(id);
    }
    // Allocate dormant Rust standby slots (`has_value = 0`, zero effect on static routing)
    // for quarantined State-Stream standby edges so they activate instantaneously when an
    // active State-Stream frame explicitly feeds their pool in `pricedAddresses`.
    for (const list of stateStreamStandbyEdgesByPoolAddr.values()) {
      for (const id of list) ids.add(id);
    }
    return Object.freeze([...ids]);
  })();
  const MAX_PREWARM_HOT_EDGES = 512;
  const MAX_DYNAMIC_OBSERVED_PROBE_EDGES = 2_048;
  const dynamicObservedProbeEdgeIds = new Set<string>();

  // Source-bound authority state, refreshed in the background every N blocks.
  let fundingSession: StrictProductionRuntimeSession | undefined;
  let legSessions: ExecutionLegSessionHandle | undefined;
  let authoritySource: CanonicalSource | undefined;
  let authorityRefreshInFlight: Promise<void> | undefined;
  let fundingBackend: PinnedRethQuoteBackend | undefined;
  // Read-only 0-RPC direct fast-path hint for cycle ranking; NEVER used to compile legs.
  const directFastIds: ReadonlySet<string> = runtime.sqlProducer.trials.ids;
  const isCachedStaticTopologyEdge = runtime.sqlProducer.trials.isCachedStaticTopologyEdge;
  const fundingAssets = [...new Set([ADDR.WETH.toLowerCase(), ...runtime.sqlProducer.flashTokens.map((t) => t.toLowerCase())])];
  let supportedFundingTokens: string[] = [ADDR.WETH.toLowerCase()];

  const compiler = new BackrunRouteCompilerImpl({
    graph,
    getFundingSession: () => fundingSession,
    getLegSession: (edge) => legSessions?.sessionFor(edge),
    prepareLegIds: async (ids) => {
      const current = legSessions;
      if (!current) return;
      await current.prepareEdges(ids);
    },
    isLegPrepared: (id) => Boolean(legSessions?.isPrepared(id)),
    isFastLegReady: (id) =>
      Boolean(legSessions?.isPrepared(id)) ||
      directFastIds.has(id) ||
      Boolean(isCachedStaticTopologyEdge?.(id)) ||
      Boolean(options.lazyPropAmmPrewarm && propAmmPrewarmSeedIds.has(id)),
    ...(isCachedStaticTopologyEdge
      ? { isCachedStaticTopologyReady: (id: string) => isCachedStaticTopologyEdge(id) }
      : {}),
    simulator,
    get tokenEdgeById() {
      return tokenEdgeById;
    },
    executorAddress,
    ownerAddress,
    executorRuntimeCode: core.code,
    preferRawEntry,
    get supportedFundingTokens() {
      return supportedFundingTokens;
    },
  });

  const refreshAuthority = async (source: CanonicalSource, capturedEpoch: number): Promise<void> => {
    const sourceHashLower = source.hash.toLowerCase();
    const deadlineAtMs = Date.now() + 5 * 60_000;
    const nextLegs = runtime.openExecutionLegSession(source, { deadlineAtMs });
    const nextBackend = new PinnedRethQuoteBackend(options.rpcUrl, source.hash, {
      transportScheduler: runtime.rethTransportScheduler,
      transportLane: "producer-bulk",
      allowSingleCallFallback: false,
      maxBatchSize: process.env.SEARCHER_STARTUP_BATCH_BULK_MODE === "1" ? 256 : 64,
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

    // Prewarm PropAMM / State-Stream active edges (+ WETH prefix hops) and recent hot
    // edges from the previous authority epoch so State-Stream Wave 1 hits the synchronous
    // ExecutionLegSession cache with 0 async wait and 0 RPC.
    // Offline diagnostic single-victim replay (lazyPropAmmPrewarm=true) prepares touched legs
    // on demand instead of spending CU prewarming all 128 PropAMM seeds for a single tx.
    const prewarmStartMs = performance.now();
    if (!options.lazyPropAmmPrewarm) {
      const prewarmSeedIds = new Set<string>(propAmmPrewarmSeedIds);
      for (const id of dynamicObservedProbeEdgeIds) {
        prewarmSeedIds.add(id);
      }
      const prewarmCandidates = compiler.collectEdgeIdsWithWethPrefixes(prewarmSeedIds);
      if (previousLegs) {
        let carried = 0;
        for (const id of previousLegs.preparedEdgeIds()) {
          if (carried >= MAX_PREWARM_HOT_EDGES) break;
          if (tokenEdgeById.has(id) && !prewarmCandidates.has(id)) {
            prewarmCandidates.add(id);
            carried++;
          }
        }
      }
      if (prewarmCandidates.size > 0) {
        try {
          const allCandidates = [...prewarmCandidates];
          const AUTH_PREWARM_CHUNK = 32;
          for (let off = 0; off < allCandidates.length; off += AUTH_PREWARM_CHUNK) {
            if (stopped || capturedEpoch !== executionEpoch) break;
            await nextLegs.prepareEdges(new Set(allCandidates.slice(off, off + AUTH_PREWARM_CHUNK)));
            if (off + AUTH_PREWARM_CHUNK < allCandidates.length) {
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          }
        } catch (error) {
          log(
            `execution leg prewarm partial failure block=${source.number}: ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    const prewarmMs = performance.now() - prewarmStartMs;

    // `P0-01`: Before mutating ANY live authority state (`legSessions`, `fundingSession`,
    // `authoritySource`, or `compiler.clearCaches()`), verify `capturedEpoch` and `source` are
    // still current. If a newer block (`H+1`) or same-height reorg (`Hash-B`) superseded this
    // refresh while in flight, discard `nextLegs`/`nextBackend` cleanly so we never overwrite
    // live authority or spuriously bump `compilerAuthorityEpoch`.
    const staleAuthorityRefresh =
      capturedEpoch <= 0 ||
      capturedEpoch !== executionEpoch ||
      (expectedObservedHead !== undefined &&
        (expectedObservedHead.number !== source.number ||
          expectedObservedHead.hash !== sourceHashLower)) ||
      (head !== undefined &&
        (source.number < head.number ||
          (source.number === head.number && head.hash.toLowerCase() !== sourceHashLower)));
    if (stopped || staleAuthorityRefresh) {
      void nextLegs.close().catch(() => {});
      void nextBackend.closeAndDrain().catch(() => {});
      return;
    }

    legSessions = nextLegs;
    fundingSession = nextFunding;
    fundingBackend = nextBackend;
    authoritySource = source;
    supportedFundingTokens = supported;
    graph.setDefaultFundingTokens(supported);
    schedulePrewarm();
    compiler.clearCaches();
    // Re-publish atomic block state on the exact active head (`P0-01`), marking
    // `isAuthorityRefresh: true` so Rust preserves per-block self-heal state (`P0-03B`).
    if (
      head &&
      attachedStateStreamRuntime &&
      graph.ready &&
      !stopped &&
      capturedEpoch === executionEpoch &&
      head.number === source.number &&
      head.hash.toLowerCase() === sourceHashLower
    ) {
      commitBlockStateToNative(head, {
        executionEpoch: capturedEpoch,
        isAuthorityRefresh: true,
      });
    }
    void previousLegs?.close().catch(() => {});
    void previousBackend?.closeAndDrain().catch(() => {});
    log(
      `authority refreshed source=${source.number} fundingTokens=${supported.length} ` +
        `directFastHints=${directFastIds.size} verifiedCallTargetAddrs=${verifiedCallTargetEdgesByAddr.size} ` +
        `prewarmSeeds=${propAmmPrewarmSeedIds.size} prewarmedExecLegs=${nextLegs.preparedCount()} ` +
        `prewarmMs=${prewarmMs.toFixed(1)}`,
    );
  };

  const stateStreamOnlyTrigger = isStandaloneStateStreamTrigger(process.env.SEARCHER_BACKRUN_TRIGGER);
  const MAX_OBSERVED_STREAM_HUB_TOKENS = 63;
  const observedStateStreamHubTokens = new Set<string>();
  const standbyOnlyEdgeIdSet = (() => {
    const out = new Set<string>();
    for (const ids of stateStreamStandbyEdgesByPoolAddr.values()) {
      for (const id of ids) out.add(id);
    }
    return out;
  })();

  // Endpoint-spread seeds for hub tokens are rebuilt once per pricing change on
  // the block path, so the first victim of a block does not pay the hub scan.
  let prewarmInFlight: Promise<unknown> | undefined;
  let prewarmAgain = false;
  const triggerClosurePrewarmForHead = (_targetHead: BackrunBlockHeader | undefined): void => {
    if (stopped || !graph.ready) return;
    const maxBaseHops = Math.max(1, Math.min(5, Math.trunc((runtime.enumerationMaxHops ?? 4) - 1)));
    const closurePrewarmOpts = {
      ...(observedStateStreamHubTokens.size > 0 ? { extraHubTokens: observedStateStreamHubTokens } : {}),
      allowProtocolRepeats: true,
      maxBaseHops,
    };
    void graph.prewarmClosureAsync(closurePrewarmOpts).catch(() => {});
  };

  let lastLoggedEndpointPrewarmBlock = -1;
  const schedulePrewarm = (): void => {
    // Launch closure build + local R2/R3a base-block prewarm IMMEDIATELY at block start without
    // stalling 600ms+ behind Joint-DFS endpoint signal prewarming!
    triggerClosurePrewarmForHead(head);
    if (prewarmInFlight) {
      prewarmAgain = true;
      return;
    }
    const prewarmBlock = graph.currentSourceBlock;
    // With Rust JointGraphSession::prewarmEndpointSignals (< 5ms), warm 2 hubs whenever Frozen
    // Closure is active (8 hubs otherwise), logging exactly once per sourceBlock.
    const endpointHubCap = graph.supportsNativeFrozenClosure
      ? graph.supportsNativeEndpointPrewarm
        ? 2
        : stateStreamOnlyTrigger
          ? 0
          : 2
      : 8;
    const prewarmStartedAt = performance.now();
    prewarmInFlight = graph.prewarmEndpointSignals(endpointHubCap)
      .then((warmed) => {
        const blockNum = graph.currentSourceBlock || prewarmBlock;
        if (blockNum > 0 && blockNum !== lastLoggedEndpointPrewarmBlock) {
          lastLoggedEndpointPrewarmBlock = blockNum;
          const elapsedMs =
            Number.isFinite(graph.lastEndpointPrewarmMs) && graph.lastEndpointPrewarmMs >= 0
              ? graph.lastEndpointPrewarmMs
              : performance.now() - prewarmStartedAt;
          log(`endpoint prewarm block=${blockNum} tokens=${warmed} ms=${elapsedMs.toFixed(2)}`);
        }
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
  let executionEpoch = 0;
  let expectedObservedHead: { readonly number: number; readonly hash: string } | undefined;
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

  const invalidateStateStreamHeadInternal = (
    req: InvalidateExecutionContextRequest,
  ): InvalidateExecutionContextResult | null => {
    const normHash = req.newHeadHash.toLowerCase();
    const key = `${req.newHeadNumber}:${normHash}`;
    if (key === lastInvalidatedHeadKey) return null;
    lastInvalidatedHeadKey = key;
    // `P0-01`: immediately advance monotonic `executionEpoch`, invalidate in-flight async header
    // resolution (`pricingSeq`), pin `expectedObservedHead`, and clear stale `head` BEFORE notifying Rust.
    executionEpoch =
      typeof req.executionEpoch === "number" &&
      Number.isSafeInteger(req.executionEpoch) &&
      req.executionEpoch > executionEpoch
        ? req.executionEpoch
        : executionEpoch + 1;
    pricingSeq++;
    expectedObservedHead = { number: req.newHeadNumber, hash: normHash };
    if (head && (head.number !== req.newHeadNumber || head.hash.toLowerCase() !== normHash)) {
      head = undefined;
    }
    if (!attachedStateStreamRuntime) return null;
    const res = attachedStateStreamRuntime.invalidateExecutionContext({
      ...req,
      newHeadHash: normHash,
      executionEpoch,
    });
    if (res.observedAddresses.length > 0) {
      attachedStateStreamOpts?.onObservedAddresses?.(res.observedAddresses);
    }
    return res;
  };

  // `P0-01` Step 1: as soon as BlockScan observes a new canonical head `H`, immediately advance
  // `executionEpoch`, clear stale `head`, invalidate `H-1` execution context, and drain prior-block
  // 3-role addresses BEFORE `recordHeadObserved(H)`.
  const unsubscribeObservedHead =
    runtime.onObservedHead?.((observed) => {
      if (stopped) return;
      try {
        invalidateStateStreamHeadInternal({
          newHeadNumber: observed.number,
          newHeadHash: observed.hash,
          newHeadTimestampSec: observed.timestamp,
          nowMs: Date.now(),
        });
      } catch (err) {
        log(
          `state-stream invalidateExecutionContext failed block=${observed.number}: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }) ?? (() => {});

  let publicQuotesVersion = 0;
  // `P0-D6` / `ARCH-05`: mid-block `replacePublicQuotes` notifies Rust via lightweight `swapJointSession`.
  const unsubscribePublicQuotesSwapped = graph.onPublicQuotesReplaced((ev) => {
    publicQuotesVersion++;
    if (stopped || !attachedStateStreamRuntime || !ev.session || ev.headNumber <= 0) return;
    try {
      attachedStateStreamRuntime.swapJointSession(
        {
          headNumber: ev.headNumber,
          headHash: ev.headHash,
          graphGeneration: ev.graphGeneration,
          reason: "replace_public_quotes",
        },
        ev.session,
      );
    } catch (err) {
      log(
        `state-stream swapJointSession failed block=${ev.headNumber}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });

  type CachedPassiveIndex = {
    readonly pricedEdgesByAddress: Record<string, string[]>;
    readonly stateDiffEdgesByAddress: Record<string, string[]>;
    readonly allEdgeIds: ReadonlySet<string>;
    readonly uniqueTokens: readonly string[];
  };
  let cachedPassiveIndex: CachedPassiveIndex | undefined;
  let passiveIndexPrewarmPromise: Promise<void> | undefined;
  let graphRebuildEpoch = 0;
  let lastCommittedRuntimeHandle: NativeStateStreamRuntimeHandle | null = null;
  let lastCommittedTopologyKey = "";
  const lastCommittedQuoteSigByEdge = new Map<string, string>();
  const lastCommittedSlotByEdge = new Map<string, number>();
  const pendingDeltaEdgeIds = new Set<string>();
  let pendingNativeCommitPromise: Promise<void> | undefined;

  let coldCompileScopeKey = "";
  const inFlightProbeEdges = new Set<string>();
  const doneProbeEdges = new Set<string>();
  const inFlightStaticSelfHealEdges = new Set<string>();
  const doneStaticSelfHealEdges = new Set<string>();
  const inFlightColdRouteKeys = new Set<string>();
  const doneColdRouteKeys = new Set<string>();
  const resetColdCompileDedup = (nextScope = ""): void => {
    coldCompileScopeKey = nextScope;
    inFlightProbeEdges.clear();
    doneProbeEdges.clear();
    inFlightStaticSelfHealEdges.clear();
    doneStaticSelfHealEdges.clear();
    inFlightColdRouteKeys.clear();
    doneColdRouteKeys.clear();
  };

  const collectPassiveSetup = (): {
    readonly wethLowerLocal: string;
    readonly candidateAddrs: readonly string[];
    readonly uniqueTokens: readonly string[];
  } => {
    const wethLowerLocal = ADDR.WETH.toLowerCase();
    const candidateAddrs = new Set<string>();
    const uniqueTokens = new Set<string>();
    const addCandidateAddr = (raw: string | undefined): void => {
      if (typeof raw !== "string") return;
      const lower = raw.toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(lower) || lower === wethLowerLocal || isPrecompileOrZeroAddress(lower)) return;
      candidateAddrs.add(lower);
    };
    for (const addr of runtime.strictRuntimeRoot?.()?.blockTouchedDependencyAddresses?.() ?? []) {
      addCandidateAddr(addr);
    }
    for (const addr of verifiedCallTargetEdgesByAddr.keys()) addCandidateAddr(addr);
    for (const sqlEdge of runtime.sqlProducer.sqlEdges ?? []) addCandidateAddr(sqlEdge.poolAddress);
    for (const touches of runtime.sqlProducer.touchBindings?.sqlExtraPoolTouches?.values() ?? []) {
      for (const t of touches) addCandidateAddr(t.poolAddress);
    }
    for (const eid of tokenEdgeById.keys()) {
      const edge = graph.getEdge(eid);
      if (!edge || !edge.conversion) continue;
      if (edge.tokenIn !== wethLowerLocal) uniqueTokens.add(edge.tokenIn);
      if (edge.tokenOut !== wethLowerLocal) uniqueTokens.add(edge.tokenOut);
      addCandidateAddr(edge.tokenEdge.target);
      addCandidateAddr(edge.tokenEdge.observationTarget);
      addCandidateAddr(edge.tokenEdge.stateResourceKey);
      if (edge.tokenEdge.stateResourceKeys) {
        for (const k of edge.tokenEdge.stateResourceKeys) addCandidateAddr(k);
      }
      for (const r of edge.resources) addCandidateAddr(r);
    }
    return { wethLowerLocal, candidateAddrs: [...candidateAddrs], uniqueTokens: [...uniqueTokens] };
  };

  const finalizePassiveIndex = (
    pricedMap: Map<string, Set<string>>,
    diffMap: Map<string, Set<string>>,
    uniqueTokens: readonly string[],
    isSyncCandidate: (eid: string) => boolean,
    usedPassive: boolean,
    hasPassive: boolean,
  ): CachedPassiveIndex => {
    const wethLowerLocal = ADDR.WETH.toLowerCase();
    const addMapping = (map: Map<string, Set<string>>, rawAddr: string, eid: string): void => {
      const addr = rawAddr.toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(addr) || addr === wethLowerLocal || isPrecompileOrZeroAddress(addr)) return;
      let set = map.get(addr);
      if (!set) map.set(addr, (set = new Set<string>()));
      set.add(eid);
    };
    if (!usedPassive) {
      for (const [addr, ids] of verifiedCallTargetEdgesByAddr.entries()) {
        for (const id of ids) {
          if (!isSyncCandidate(id)) continue;
          addMapping(pricedMap, addr, id);
          if (!standbyOnlyEdgeIdSet.has(id)) addMapping(diffMap, addr, id);
        }
      }
    }
    for (const [addr, ids] of stateStreamStandbyEdgesByPoolAddr.entries()) {
      for (const id of ids) {
        if (!isSyncCandidate(id)) continue;
        addMapping(pricedMap, addr, id);
      }
    }
    const pricedEdgesByAddress: Record<string, string[]> = {};
    const allEdgeIds = new Set<string>();
    for (const [addr, set] of pricedMap.entries()) {
      const arr = [...set];
      pricedEdgesByAddress[addr] = arr;
      for (const id of arr) allEdgeIds.add(id);
    }
    const stateDiffEdgesByAddress: Record<string, string[]> = {};
    for (const [addr, set] of diffMap.entries()) {
      const arr = [...set];
      stateDiffEdgesByAddress[addr] = arr;
      for (const id of arr) allEdgeIds.add(id);
    }
    graph.ensureStandbySlots([...allEdgeIds], { registerClosureHubs: false });
    const built: CachedPassiveIndex = { pricedEdgesByAddress, stateDiffEdgesByAddress, allEdgeIds, uniqueTokens };
    if (usedPassive || !hasPassive) {
      cachedPassiveIndex = built;
    }
    return built;
  };

  const prewarmStateStreamTopologyInternal = async (): Promise<void> => {
    if (cachedPassiveIndex) return;
    if (passiveIndexPrewarmPromise) return passiveIndexPrewarmPromise;
    passiveIndexPrewarmPromise = (async () => {
      const resolvedHead = head;
      if (!resolvedHead || !graph.ready || stopped) return;
      const wethLowerLocal = ADDR.WETH.toLowerCase();
      const isSyncCandidate = (eid: string): boolean => {
        const e = graph.getEdge(eid);
        return e !== undefined && e.conversion && e.tokenEdge.target.toLowerCase() !== wethLowerLocal;
      };
      const pricedMap = new Map<string, Set<string>>();
      const diffMap = new Map<string, Set<string>>();
      const addMapping = (map: Map<string, Set<string>>, rawAddr: string, eid: string): void => {
        const addr = rawAddr.toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(addr) || addr === wethLowerLocal || isPrecompileOrZeroAddress(addr)) return;
        let set = map.get(addr);
        if (!set) map.set(addr, (set = new Set<string>()));
        set.add(eid);
      };
      const { candidateAddrs, uniqueTokens } = collectPassiveSetup();
      const passive = runtime.strictRuntimeRoot?.()?.resolveBlockTouchedStateKeys?.passiveStateKeys;
      let usedPassive = false;
      if (passive) {
        const block = { number: resolvedHead.number, hash: resolvedHead.hash.toLowerCase() };
        let passiveOk = true;
        const CHUNK = 1_000;
        for (let i = 0; i < candidateAddrs.length; i++) {
          if (stopped) return;
          if (i > 0 && i % CHUNK === 0) {
            await new Promise<void>((r) => setImmediate(r));
          }
          const addr = candidateAddrs[i]!;
          try {
            let fallbackOnly: Set<string> | undefined;
            const keys = passive([addr], block, (poolObs) => {
              if (poolObs.fallbackLegIds.length > 0) {
                const directSet = new Set(poolObs.directLegIds);
                for (const fid of poolObs.fallbackLegIds) {
                  if (!directSet.has(fid)) (fallbackOnly ??= new Set()).add(fid);
                }
              }
            });
            for (const id of keys) {
              if (fallbackOnly?.has(id) || !isSyncCandidate(id)) continue;
              addMapping(pricedMap, addr, id);
              if (!standbyOnlyEdgeIdSet.has(id)) addMapping(diffMap, addr, id);
            }
          } catch {
            passiveOk = false;
            break;
          }
        }
        usedPassive = passiveOk;
      }
      if (stopped) return;
      await new Promise<void>((r) => setImmediate(r));
      if (!cachedPassiveIndex && !stopped) {
        finalizePassiveIndex(pricedMap, diffMap, uniqueTokens, isSyncCandidate, usedPassive, Boolean(passive));
      }
    })().finally(() => {
      passiveIndexPrewarmPromise = undefined;
    });
    return passiveIndexPrewarmPromise;
  };

  const getCachedPassiveAddressEdgeMaps = (
    resolvedHead: BackrunBlockHeader,
    isSyncCandidate: (eid: string) => boolean,
  ): CachedPassiveIndex => {
    if (cachedPassiveIndex) {
      return cachedPassiveIndex;
    }
    const wethLowerLocal = ADDR.WETH.toLowerCase();
    const pricedMap = new Map<string, Set<string>>();
    const diffMap = new Map<string, Set<string>>();
    const addMapping = (map: Map<string, Set<string>>, rawAddr: string, eid: string): void => {
      const addr = rawAddr.toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(addr) || addr === wethLowerLocal || isPrecompileOrZeroAddress(addr)) return;
      let set = map.get(addr);
      if (!set) map.set(addr, (set = new Set<string>()));
      set.add(eid);
    };
    const { candidateAddrs, uniqueTokens } = collectPassiveSetup();
    const passive = runtime.strictRuntimeRoot?.()?.resolveBlockTouchedStateKeys?.passiveStateKeys;
    let usedPassive = false;
    if (passive) {
      const block = { number: resolvedHead.number, hash: resolvedHead.hash.toLowerCase() };
      let passiveOk = true;
      for (const addr of candidateAddrs) {
        try {
          let fallbackOnly: Set<string> | undefined;
          const keys = passive([addr], block, (poolObs) => {
            if (poolObs.fallbackLegIds.length > 0) {
              const directSet = new Set(poolObs.directLegIds);
              for (const fid of poolObs.fallbackLegIds) {
                if (!directSet.has(fid)) (fallbackOnly ??= new Set()).add(fid);
              }
            }
          });
          for (const id of keys) {
            if (fallbackOnly?.has(id) || !isSyncCandidate(id)) continue;
            addMapping(pricedMap, addr, id);
            if (!standbyOnlyEdgeIdSet.has(id)) addMapping(diffMap, addr, id);
          }
        } catch {
          passiveOk = false;
          break;
        }
      }
      usedPassive = passiveOk;
    }
    return finalizePassiveIndex(pricedMap, diffMap, uniqueTokens, isSyncCandidate, usedPassive, Boolean(passive));
  };

  const commitBlockStateToNative = (
    resolvedHead: BackrunBlockHeader,
    commitOpts?: {
      readonly executionEpoch?: number;
      readonly isAuthorityRefresh?: boolean;
    },
  ): CommitBlockStateResult | null => {
    const activeNative = attachedStateStreamRuntime;
    if (!activeNative || !graph.ready) return null;
    const headHashLower = resolvedHead.hash.toLowerCase();
    const commitEpoch = commitOpts?.executionEpoch ?? executionEpoch;
    // `P0-01`: abort stale commits whose epoch was superseded or whose head hash no longer matches.
    if (
      commitEpoch <= 0 ||
      commitEpoch !== executionEpoch ||
      (expectedObservedHead &&
        (expectedObservedHead.number !== resolvedHead.number ||
          expectedObservedHead.hash !== headHashLower))
    ) {
      return null;
    }
    const wethLowerLocal = ADDR.WETH.toLowerCase();

    // Pre-fetch owner balance & nonce (`P0-B5`) + compute EIP-1559 `nextBlockBaseFee` (`P0-B6`).
    ownerStateReader.prefetch(headHashLower);
    const nextBaseFeeWei = (nextBlockBaseFee(resolvedHead) ?? resolvedHead.baseFeePerGas).toString();

    const isSyncCandidate = (eid: string): boolean => {
      const e = graph.getEdge(eid);
      return e !== undefined && e.conversion && e.tokenEdge.target.toLowerCase() !== wethLowerLocal;
    };

    // Build active + passive + standby address -> edge indexes matching `resolveStateStreamEdgesInternal`
    // (standby NEVER wakeable by stateDiff alone, fallbackOnly singleton managers strictly excluded).
    const cachedPassive = getCachedPassiveAddressEdgeMaps(resolvedHead, isSyncCandidate);
    const edgeSlotMap = graph.getEdgeSlotMap();

    // Collect full active + standby + dynamically observed + already-prepared passive target edges
    // and compile R2 probes with strict `R2ProbeRegistrationAudit` (ZERO silent drops!).
    const targetProbeEdgeIds = new Set<string>();
    for (const eid of allKnownPropAmmEdgeIds) {
      if (isSyncCandidate(eid)) targetProbeEdgeIds.add(eid);
    }
    for (const eid of dynamicObservedProbeEdgeIds) {
      if (isSyncCandidate(eid)) targetProbeEdgeIds.add(eid);
    }
    for (const ids of verifiedCallTargetEdgesByAddr.values()) {
      for (const eid of ids) {
        if (isSyncCandidate(eid)) targetProbeEdgeIds.add(eid);
      }
    }
    for (const ids of stateStreamStandbyEdgesByPoolAddr.values()) {
      for (const eid of ids) {
        if (isSyncCandidate(eid)) targetProbeEdgeIds.add(eid);
      }
    }
    if (legSessions) {
      for (const eid of legSessions.preparedEdgeIds()) {
        if (cachedPassive.allEdgeIds.has(eid) && isSyncCandidate(eid) && compiler.isEdgePrepared(eid)) {
          targetProbeEdgeIds.add(eid);
        }
      }
    } else if (cachedPassive.allEdgeIds.size <= 4_096) {
      for (const eid of cachedPassive.allEdgeIds) {
        if (compiler.isEdgePrepared(eid)) targetProbeEdgeIds.add(eid);
      }
    }
    const probeBuild = buildPropAmmR2ProbeSpecsWithAudit({
      compiler,
      graph,
      edgeSlotMap,
      targetEdgeIds: targetProbeEdgeIds,
      standbyEdgeIds: standbyOnlyEdgeIdSet,
      ownerAddress,
      diagnosticKeyHex: probeDiagnosticKey,
      gasLimit: Number(STARTUP_BATCH_ITEM_GAS_CAP + 500_000n),
      maxProbes: Math.max(4_096, targetProbeEdgeIds.size),
    });

    const topologyKey = `${graphRebuildEpoch}:${publicQuotesVersion}`;
    const isIncrementalCommit =
      lastCommittedRuntimeHandle === activeNative &&
      lastCommittedTopologyKey === topologyKey &&
      lastCommittedSlotByEdge.size > 0;

    // Gather non-WETH token -> WETH exact ratios + refreshed quotes (+ full topology on first/rebuilt commit).
    const tokenToWethRatios: Record<string, readonly [string, string]> = {};
    const refreshedQuotes: RefreshedBaseQuoteEntry[] = [];
    const edgeTopology: BlockEdgeTopologyEntryWire[] = [];
    const dynamicRfqEdgeIds: string[] = [];
    const publicQuoteEdgeIds: string[] = [];
    const nextQuoteSigUpdates: Array<readonly [string, string]> = [];
    const nextSlotUpdates: Array<readonly [string, number]> = [];
    const deltaEdgeSlotMap: Record<string, number> = {};

    const buildEdgeTopologyEntry = (
      eid: string,
      slotIndex: number,
      edge: NonNullable<ReturnType<BackrunOverlayGraph["getEdge"]>>,
      q: ReturnType<BackrunOverlayGraph["getQuote"]>,
    ): { readonly entry: BlockEdgeTopologyEntryWire; readonly isPublicQuote: boolean; readonly isDynamicRfq: boolean } => {
      const conflictRes =
        edge.conflictResources.length > 0 ? edge.conflictResources : [edge.instanceKey, ...edge.resources];
      const isPublicQuote = graph.getPublicQuote(eid) !== undefined;
      const adapterLower =
        typeof edge.tokenEdge.adapterId === "string" ? edge.tokenEdge.adapterId.toLowerCase() : "";
      const actionLower =
        typeof edge.tokenEdge.protocolAction === "string" ? edge.tokenEdge.protocolAction.toLowerCase() : "";
      const kindLower =
        typeof edge.tokenEdge.edgeKind === "string" ? edge.tokenEdge.edgeKind.toLowerCase() : "";
      const isDynamicRfq =
        isPublicQuote ||
        kindLower === "rfq" ||
        kindLower.includes("rfq") ||
        actionLower === "rfq" ||
        adapterLower.includes("rfq") ||
        adapterLower.includes("signed");
      return {
        isPublicQuote,
        isDynamicRfq,
        entry: {
          edgeId: eid,
          instanceKey: edge.instanceKey.toLowerCase(),
          tokenIn: edge.tokenIn,
          tokenOut: edge.tokenOut,
          resources: edge.resources,
          conflictResources: conflictRes,
          ...(typeof edge.tokenEdge.score === "number" && Number.isFinite(edge.tokenEdge.score)
            ? { depthScore: edge.tokenEdge.score }
            : {}),
          leavesStandingPosition: edge.leavesStandingPosition,
          conversion: edge.conversion,
          isDynamicRfq,
          slotIndex,
          ...(q && q.amountIn > 0n && q.amountOut > 0n
            ? { baseAmountInRaw: q.amountIn.toString(), baseAmountOutRaw: q.amountOut.toString() }
            : {}),
        },
      };
    };

    if (isIncrementalCommit) {
      for (const tok of cachedPassive.uniqueTokens) {
        const ratio = compiler.resolveTokenToWethRatio(tok);
        if (ratio && ratio.num > 0n && ratio.den > 0n) {
          tokenToWethRatios[tok] = [ratio.num.toString(), ratio.den.toString()];
        }
      }
      const deltaIter: Iterable<string> =
        pendingDeltaEdgeIds.size > 0
          ? pendingDeltaEdgeIds
          : commitOpts?.isAuthorityRefresh
            ? []
            : Object.keys(edgeSlotMap);
      for (const eid of deltaIter) {
        const slotIndex = edgeSlotMap[eid];
        if (slotIndex === undefined) continue;
        const edge = graph.getEdge(eid);
        if (!edge || !edge.conversion) continue;
        const q = graph.getQuote(eid);
        if (lastCommittedSlotByEdge.get(eid) !== slotIndex) {
          deltaEdgeSlotMap[eid] = slotIndex;
          nextSlotUpdates.push([eid, slotIndex]);
          const built = buildEdgeTopologyEntry(eid, slotIndex, edge, q);
          edgeTopology.push(built.entry);
          if (built.isPublicQuote) publicQuoteEdgeIds.push(eid);
          if (built.isDynamicRfq) dynamicRfqEdgeIds.push(eid);
        }
        if (!q || q.amountIn <= 0n || q.amountOut <= 0n || q.historical) continue;
        const sig = `${q.amountIn}:${q.amountOut}`;
        if (lastCommittedQuoteSigByEdge.get(eid) === sig) continue;
        nextQuoteSigUpdates.push([eid, sig]);
        refreshedQuotes.push({
          edgeId: eid,
          poolAddress: edge.tokenEdge.target.toLowerCase(),
          amountInRaw: q.amountIn.toString(),
          amountOutRaw: q.amountOut.toString(),
          stateResourceKeys: [
            (edge.tokenEdge.stateResourceKey ?? edge.tokenEdge.target).toLowerCase(),
            ...edge.resources,
          ],
        });
      }
    } else {
      const slotEdgeIds = Object.keys(edgeSlotMap);
      const seenTokens = new Set<string>([wethLowerLocal]);
      for (const eid of slotEdgeIds) {
        const slotIndex = edgeSlotMap[eid]!;
        const edge = graph.getEdge(eid);
        if (!edge || !edge.conversion) continue;
        const poolAddr = edge.tokenEdge.target.toLowerCase();
        for (const tok of [edge.tokenIn, edge.tokenOut]) {
          if (!seenTokens.has(tok)) {
            seenTokens.add(tok);
            const ratio = compiler.resolveTokenToWethRatio(tok);
            if (ratio && ratio.num > 0n && ratio.den > 0n) {
              tokenToWethRatios[tok] = [ratio.num.toString(), ratio.den.toString()];
            }
          }
        }
        const q = graph.getQuote(eid);
        const built = buildEdgeTopologyEntry(eid, slotIndex, edge, q);
        if (built.isPublicQuote) publicQuoteEdgeIds.push(eid);
        if (built.isDynamicRfq) dynamicRfqEdgeIds.push(eid);
        edgeTopology.push(built.entry);
        nextSlotUpdates.push([eid, slotIndex]);
        if (q && q.amountIn > 0n && q.amountOut > 0n) {
          nextQuoteSigUpdates.push([eid, `${q.amountIn}:${q.amountOut}`]);
          if (!q.historical) {
            refreshedQuotes.push({
              edgeId: eid,
              poolAddress: poolAddr,
              amountInRaw: q.amountIn.toString(),
              amountOutRaw: q.amountOut.toString(),
              stateResourceKeys: [
                (edge.tokenEdge.stateResourceKey ?? edge.tokenEdge.target).toLowerCase(),
                ...edge.resources,
              ],
            });
          }
        }
      }
    }

    const blockTouchedStateKeys = [...(runtime.lastOnChainBlockTouchedStateKeys?.() ?? [])];
    const fundingTokenIds = graph.resolveFundingTokenIds(supportedFundingTokens);
    const allowRepeatedTokens = runtime.enumerationAllowRepeatedTokens ?? false;
    const req: CommitBlockStateRequestWithGraphMeta = {
      chainId: Number(runtime.blockScanChainId ?? 1),
      headNumber: resolvedHead.number,
      headHash: headHashLower,
      parentHash: resolvedHead.parentHash.toLowerCase(),
      headTimestampSec: resolvedHead.timestamp,
      baseFeePerGasWei: resolvedHead.baseFeePerGas.toString(),
      nextBaseFeeWei,
      gasLimit: Number(resolvedHead.gasLimit),
      gasUsed: Number(resolvedHead.gasUsed),
      targetBlock: resolvedHead.number + 1,
      graphGeneration: graph.graphGeneration,
      executionEpoch: commitEpoch,
      isAuthorityRefresh: commitOpts?.isAuthorityRefresh === true,
      wethAddress: wethLowerLocal,
      executorAddress,
      ownerAddress,
      executionAdapterTag: compiler.getExecutionAdapterTag(),
      compilerAuthorityEpoch: compiler.getCompilerAuthorityEpoch(),
      propAmmR2Probes: probeBuild.probes,
      propAmmPricedEdgesByAddress: isIncrementalCommit ? {} : cachedPassive.pricedEdgesByAddress,
      propAmmStateDiffEdgesByAddress: isIncrementalCommit ? {} : cachedPassive.stateDiffEdgesByAddress,
      activeLegVersions: compiler.getActiveLegVersions(),
      tokenToWethRatios,
      refreshedQuotes,
      blockTouchedStateKeys,
      ...(batchRecorderBundleId ? { r2DefaultRecorderCodeBundleId: batchRecorderBundleId } : {}),
      r2HarnessAddresses: [ownerAddress, executorAddress],
      ...(baseProbeRequiredCodeBundleIds.length > 0
        ? { baseProbeRequiredCodeBundleIds }
        : {}),
      ...(baseProbeSharedOverrides.length > 0 ? { baseProbeSharedOverrides } : {}),
      ...(r2OnlyProbeOverrides.length > 0 ? { r2OnlyProbeOverrides } : {}),
      ...(probeBuild.audit.failedReasons.length > 0
        ? { preCommitFailedProbes: probeBuild.audit.failedReasons }
        : {}),
      edgeSlotMap: isIncrementalCommit ? deltaEdgeSlotMap : edgeSlotMap,
      edgeTopology,
      ...(isIncrementalCommit ? { isIncremental: true } : {}),
      ...(fundingTokenIds.length > 0 ? { fundingTokens: fundingTokenIds } : {}),
      ...(dynamicRfqEdgeIds.length > 0 ? { dynamicRfqEdgeIds } : {}),
      ...(publicQuoteEdgeIds.length > 0 ? { publicQuoteEdgeIds } : {}),
      maxHops: runtime.enumerationMaxHops,
      minSpreadBps: options.minSpreadBps ?? 1,
      ...(runtime.enumerationAllowRepeatedPools !== undefined
        ? { allowRepeatedPools: runtime.enumerationAllowRepeatedPools }
        : {}),
      ...(runtime.enumerationAllowRepeatedTokens !== undefined
        ? { allowRepeatedTokens: runtime.enumerationAllowRepeatedTokens }
        : {}),
      allowProtocolRepeats:
        (runtime.enumerationAllowProtocolRepeats ?? true) && !allowRepeatedTokens,
      ...(runtime.enumerationMaxPrefixDrawdownBps !== undefined
        ? { maxPrefixDrawdownBps: runtime.enumerationMaxPrefixDrawdownBps }
        : {}),
      hopTokensPerStep: graph.hopTokensPerStep,
    };

    try {
      const commitRes = activeNative.commitBlockState(req, graph.getNativeSession());
      if (!isIncrementalCommit) {
        lastCommittedQuoteSigByEdge.clear();
        lastCommittedSlotByEdge.clear();
        lastCommittedRuntimeHandle = activeNative;
        lastCommittedTopologyKey = topologyKey;
      }
      for (const [eid, slot] of nextSlotUpdates) {
        lastCommittedSlotByEdge.set(eid, slot);
      }
      for (const [eid, sig] of nextQuoteSigUpdates) {
        lastCommittedQuoteSigByEdge.set(eid, sig);
      }
      pendingDeltaEdgeIds.clear();
      attachedStateStreamOpts?.onCommitBlockState?.(commitRes);
      return commitRes;
    } catch (err) {
      log(
        `state-stream commitBlockState failed block=${resolvedHead.number}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  };

  const resolveHead = (resolvedHead: BackrunBlockHeader, waitMs = 0, snapEpoch = executionEpoch): void => {
    const headHashLower = resolvedHead.hash.toLowerCase();
    // `P0-01`: never publish or install a head whose captured `snapEpoch` was superseded by a newer head/reorg.
    if (
      snapEpoch <= 0 ||
      snapEpoch !== executionEpoch ||
      (expectedObservedHead &&
        (expectedObservedHead.number !== resolvedHead.number ||
          expectedObservedHead.hash !== headHashLower))
    ) {
      return;
    }
    const changedHead = !head || head.number !== resolvedHead.number || head.hash !== resolvedHead.hash;
    head = resolvedHead;
    // `P0-D6`: advance `graphGeneration` strictly AFTER `resolveHead` succeeds (never before!).
    graph.commitResolvedHeadGeneration();
    if (changedHead) {
      ownerStateReader.prefetch(resolvedHead.hash);
      if (graph.ready) {
        triggerClosurePrewarmForHead(resolvedHead);
      }
      if (!options.lazyPropAmmPrewarm && legSessions && (propAmmPrewarmSeedIds.size > 0 || dynamicObservedProbeEdgeIds.size > 0)) {
        void compiler
          .prewarmActiveLegs([...propAmmPrewarmSeedIds, ...dynamicObservedProbeEdgeIds], {
            maxEdges: 512,
            fastOnly: true,
          })
          .catch(() => {});
      }
    }
    // `P0-01` Step 4: ONE atomic `commitBlockState` publishing complete block `H` context to Rust!
    // For incremental steady-state blocks after initial attach, run on the immediate next tick
    // (`setImmediate`) so synchronous `publication-observer` stays under the C08 `< 20ms` budget
    // while `invalidateExecutionContext(H)` has already invalidated `H-1` synchronously (`P0-01`).
    if (attachedStateStreamRuntime && graph.ready && !stopped) {
      if (lastCommittedRuntimeHandle === attachedStateStreamRuntime && lastCommittedSlotByEdge.size > 0) {
        const deferredHead = resolvedHead;
        const deferredEpoch = snapEpoch;
        const commitPromise = new Promise<void>((resolve) => {
          setImmediate(() => {
            try {
              if (!stopped && attachedStateStreamRuntime && graph.ready && deferredEpoch === executionEpoch) {
                commitBlockStateToNative(deferredHead, {
                  executionEpoch: deferredEpoch,
                  isAuthorityRefresh: false,
                });
              }
            } finally {
              if (pendingNativeCommitPromise === commitPromise) {
                pendingNativeCommitPromise = undefined;
              }
              resolve();
            }
          });
        });
        pendingNativeCommitPromise = commitPromise;
      } else {
        commitBlockStateToNative(resolvedHead, {
          executionEpoch: snapEpoch,
          isAuthorityRefresh: false,
        });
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

  const scheduleAuthorityRefreshIfDue = (source: CanonicalSource, snapEpoch: number): void => {
    if (stopped || authorityRefreshInFlight || snapEpoch <= 0 || snapEpoch !== executionEpoch) {
      return;
    }
    const due =
      !authoritySource ||
      Math.abs(source.number - authoritySource.number) >= COMPILER_REFRESH_INTERVAL_BLOCKS ||
      source.number < authoritySource.number ||
      (source.number === authoritySource.number &&
        source.hash.toLowerCase() !== authoritySource.hash.toLowerCase());
    if (!due) return;
    const inFlight = refreshAuthority(source, snapEpoch)
      .catch((error) => {
        log(
          `authority refresh failed block=${source.number}: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        if (authorityRefreshInFlight === inFlight) {
          authorityRefreshInFlight = undefined;
        }
        // If this refresh was superseded by a newer head/reorg while in flight, immediately
        // schedule a fresh refresh for the active `head` if authority is still due (`P0-01`).
        if (!stopped && snapEpoch !== executionEpoch && head && executionEpoch > 0) {
          const curHashLower = head.hash.toLowerCase();
          const curMatchesExpected =
            expectedObservedHead === undefined ||
            (expectedObservedHead.number === head.number &&
              expectedObservedHead.hash === curHashLower);
          if (curMatchesExpected) {
            scheduleAuthorityRefreshIfDue(
              {
                number: head.number,
                hash: head.hash,
                generation: graph.currentSourceGeneration,
              },
              executionEpoch,
            );
          }
        }
      });
    authorityRefreshInFlight = inFlight;
  };

  const applyPricingSnapshot = (snapshot: BlockScanStateSnapshot, snapEpoch: number): void => {
    const started = performance.now();
    // `P0-D6`: defer `graphGeneration` increment until `resolveHead` succeeds!
    const result = graph.applyPricing(snapshot, { deferGenerationCommit: true });
    const projectionMs = performance.now() - started;
    if (result.mode === "initial" || result.mode === "rebuild") {
      graphRebuildEpoch++;
      pendingDeltaEdgeIds.clear();
      cachedPassiveIndex = undefined;
      tokenEdgeById = new Map(graph.tokenEdgeIndex());
      if (observedStateStreamHubTokens.size > 0) {
        graph.registerPriorityClosureHubTokens(observedStateStreamHubTokens);
      }
      if (propAmmPrewarmSeedIds.size > 0) {
        graph.registerClosureHubEdges(propAmmPrewarmSeedIds);
      }
      if (allKnownPropAmmEdgeIds.length > 0) {
        // Allocate dormant Rust slots for all 400+ zero-log call-targets without polluting
        // the bounded closure hub set `H` with 120+ non-stream long-tail tokens.
        graph.ensureStandbySlots(allKnownPropAmmEdgeIds, { registerClosureHubs: false });
      }
      compiler.clearCaches();
    } else if (result.mode === "delta") {
      for (const eid of graph.lastDeltaEdgeIds) {
        pendingDeltaEdgeIds.add(eid);
      }
    }
    const source: CanonicalSource = {
      number: snapshot.sourceBlock,
      hash: snapshot.sourceBlockHash,
      generation: snapshot.generation,
    };
    compiler.advanceHeadSource(source);

    scheduleAuthorityRefreshIfDue(source, snapEpoch);
    if (result.mode !== "unchanged") {
      schedulePrewarm();
    }
    log(`overlay ${result.mode} block=${result.sourceBlock} applied=${result.applied} removed=${result.removed} ` +
      `quoted=${graph.quotedEdgeCount} historical=${graph.historicalEdgeCount} ` +
      `current=${graph.quotedEdgeCount - graph.historicalEdgeCount} projectionMs=${projectionMs.toFixed(2)}`);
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
  const onPricing = (
    snapshot: BlockScanStateSnapshot,
    publishedHeader?: BlockScanObservedHeader,
    syncApply = false,
  ): void => {
    if (!snapshot.effectiveMids?.complete || stopped) return;
    latestPublishedSnapshot = snapshot;
    const seq = ++pricingSeq;
    const targetHash = snapshot.sourceBlockHash.toLowerCase();
    // `P0-01`: capture `snapEpoch` cleanly against `expectedObservedHead`.
    // If an observed reorg or newer head already superseded this snapshot, mark `snapEpoch = -1`
    // so neither `resolveHead` nor `refreshAuthority` can resurrect the stale block in Rust.
    let snapEpoch: number;
    const isStaleVsObserved =
      expectedObservedHead !== undefined &&
      (snapshot.sourceBlock < expectedObservedHead.number ||
        (snapshot.sourceBlock === expectedObservedHead.number &&
          targetHash !== expectedObservedHead.hash));
    if (isStaleVsObserved) {
      snapEpoch = -1;
    } else {
      if (
        expectedObservedHead === undefined ||
        snapshot.sourceBlock > expectedObservedHead.number
      ) {
        executionEpoch += 1;
        expectedObservedHead = { number: snapshot.sourceBlock, hash: targetHash };
      } else if (executionEpoch === 0) {
        executionEpoch = 1;
      }
      snapEpoch = executionEpoch;
    }
    const inlineHeader = resolveInlineHeader(targetHash, publishedHeader);
    if (snapEpoch > 0) {
      if (inlineHeader) head = inlineHeader;
      else head = undefined;
    }
    if (
      snapshot.sourceBlock !== graph.currentSourceBlock ||
      targetHash !== graph.currentSourceBlockHash?.toLowerCase()
    ) {
      graph.invalidateClosureForPendingCutBlock();
    }
    const runApply = (): Promise<void> | void => {
      if (stopped || seq !== pricingSeq || (snapEpoch > 0 && snapEpoch !== executionEpoch)) return;
      applyPricingSnapshot(snapshot, snapEpoch);
      if (snapEpoch <= 0) return;
      if (inlineHeader) {
        resolveHead(inlineHeader, 0, snapEpoch);
        return;
      }
      head = undefined;
      const waitStartedAt = performance.now();
      return fetchBackrunHeaderWithRetry(snapshot.sourceBlock, snapshot.sourceBlockHash, seq)
        .then((h) => {
          if (stopped || seq !== pricingSeq || snapEpoch !== executionEpoch) return;
          resolveHead(h, performance.now() - waitStartedAt, snapEpoch);
        })
        .catch((error) => {
          if (stopped || seq !== pricingSeq || snapEpoch !== executionEpoch) return;
          log(`header read failed after retry block=${snapshot.sourceBlock}: ${error instanceof Error ? error.message : String(error)}`);
        });
    };
    if (syncApply) {
      const maybeP = runApply();
      if (maybeP) {
        const p = maybeP.finally(() => {
          if (pricingApplyInFlight === p) pricingApplyInFlight = undefined;
        });
        pricingApplyInFlight = p;
      }
      return;
    }
    // Defer heavy `graph.applyPricing` projection off `publication-observer` onto `setImmediate`
    // so `observerMax` stays well below the 20ms C08 budget while `P0-01` epoch guards stay intact.
    const p: Promise<void> = new Promise<void>((resolve) => {
      setImmediate(() => {
        try {
          const maybeP = runApply();
          if (maybeP) {
            maybeP.finally(resolve);
            return;
          }
        } catch (error) {
          log(`deferred pricing apply error block=${snapshot.sourceBlock}: ${error instanceof Error ? error.message : String(error)}`);
        }
        resolve();
      });
    }).finally(() => {
      if (pricingApplyInFlight === p) pricingApplyInFlight = undefined;
    });
    pricingApplyInFlight = p;
  };

  const unsubscribe = runtime.onPricingPublished((snapshot, publishedHeader) =>
    onPricing(snapshot, publishedHeader, false),
  );
  if (initial?.effectiveMids?.complete) onPricing(initial, undefined, true);

  const root = runtime.strictRuntimeRoot();
  const wethLower = ADDR.WETH.toLowerCase();

  const evaluatorFor = (evalBudgetMs?: number) => new VictimOverlayEvaluator({
    rpc,
    graph,
    classifyVictimLogs: (logs, source, meta) => classifyVictimLogs({
      resolver: root.resolveBlockTouchedStateKeys,
      source,
      logs,
      victimCallTarget: meta?.callTarget,
      victimSender: meta?.sender,
      resolveCallTargetEdges: (targetAddr) => verifiedCallTargetEdgesByAddr.get(targetAddr) ?? [],
      isRoutable: (id) => {
        const e = graph.getEdge(id);
        return e !== undefined && e.conversion && graph.getQuote(id) !== undefined;
      },
      isWakeableViaCallTarget: (id) => {
        const e = graph.getEdge(id);
        return e !== undefined && e.conversion && e.tokenEdge.target.toLowerCase() !== wethLower;
      },
      isNonPriceImpactEdge: (id) =>
        graph.getEdge(id)?.tokenEdge.target.toLowerCase() === wethLower,
    }),
    standingMarkerPath,
    ...(options.collector ? { collector: options.collector } : {}),
    routeCompiler: compiler,
    openSolverSearchSession: core.openSolverSearchSession,
    ...(options.runtime.simRejects ? { simRejectCache: options.runtime.simRejects } : {}),
    ...core.backrun,
    ...(options.bribeBps !== undefined ? { bribeBps: options.bribeBps } : {}),
    ...(options.minNetProfitWei !== undefined ? { minNetProfitWei: options.minNetProfitWei } : {}),
    // Shared enumeration policy across BlockScan and every Backrun trigger mode.
    maxHops: runtime.enumerationMaxHops,
    ...(runtime.enumerationMaxPrefixDrawdownBps !== undefined
      ? { maxPrefixDrawdownBps: runtime.enumerationMaxPrefixDrawdownBps }
      : {}),
    ...(runtime.enumerationAllowRepeatedPools !== undefined
      ? { allowRepeatedPools: runtime.enumerationAllowRepeatedPools }
      : {}),
    ...(runtime.enumerationAllowRepeatedTokens !== undefined
      ? { allowRepeatedTokens: runtime.enumerationAllowRepeatedTokens }
      : {}),
    ...(runtime.enumerationAllowProtocolRepeats !== undefined
      ? { allowProtocolRepeats: runtime.enumerationAllowProtocolRepeats }
      : {}),
    ...(options.minSpreadBps !== undefined ? { minSpreadBps: options.minSpreadBps } : {}),
    evalBudgetMs: evalBudgetMs ?? options.evalBudgetMs ?? core.backrun.evalBudgetMs,
    ...(options.round3bTailBudgetMs !== undefined ? { round3bTailBudgetMs: options.round3bTailBudgetMs } : {}),
    getOwnerAvailableEthWei: options.getOwnerAvailableEthWei ??
      (hash => readPinnedWalletBalance(options.provider, ownerAddress, hash)),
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
              ...(victimTx.source ? { victimSource: victimTx.source } : {}),
              simulator,
              onWaveReady: emitWave,
              signal: claimSignal,
              deadlineAtMs: claimDeadline,
            }).catch((err) => {
              log(`claim check failed victim=${victimTx.hash}: ${err instanceof Error ? err.message : String(err)}`);
              return null;
            });
            // Reuse the exact single settled+lowered wave constructed inside ClaimCandidateSource
            // (identical to what `onWaveReady` emitted — zero pre-lowering calldata or wethPayment drift).
            return report?.settledWave ?? null;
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
      // Double-defense State-Stream Overlay Standby revival: ONLY activate quarantined standby
      // edges when this State-Stream frame explicitly names their pool in `pricedAddresses`
      // (NEVER from `stateDiffAddresses` alone, static BlockScan, or victim logs).
      for (const standbyId of collectStateStreamStandbyPricedEdges(
        cleanPriced,
        stateStreamStandbyEdgesByPoolAddr,
        isCandidateEdge,
      )) {
        pricedSet.add(standbyId);
      }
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

  const settlementContext: VictimRuntimeSettlementContext = Object.freeze({
    executorAddress,
    ownerAddress,
    executorRuntimeCode: core.code,
    preferRawEntry,
    bribeBps: BigInt(options.bribeBps ?? core.backrun.bribeBps),
    minNetProfitWei: options.minNetProfitWei ?? core.backrun.minNetProfitWei,
    ...(core.backrun.walletFloorWei !== undefined
      ? { walletFloorWei: core.backrun.walletFloorWei }
      : {}),
    standingMarkerPath,
    simulator,
  });

  const compileColdRoutesToNativeTemplates = async (event: ColdCompileEvent): Promise<number> => {
    const activeNative = attachedStateStreamRuntime;
    const missingProbeIds = Array.isArray(event.missingProbeEdgeIds)
      ? event.missingProbeEdgeIds.filter(
          (eid): eid is string => typeof eid === "string" && eid.length > 0,
        )
      : [];
    const missingStaticSelfHealIds = Array.isArray(event.missingStaticSelfHealEdgeIds)
      ? event.missingStaticSelfHealEdgeIds.filter(
          (eid): eid is string => typeof eid === "string" && eid.length > 0,
        )
      : [];
    if (
      !activeNative ||
      (event.routes.length === 0 &&
        missingProbeIds.length === 0 &&
        missingStaticSelfHealIds.length === 0) ||
      stopped
    ) {
      return 0;
    }
    if (authorityRefreshInFlight && !fundingSession) {
      await authorityRefreshInFlight.catch(() => {});
    }

    const scopeKey = `${event.headHash.toLowerCase()}:${compiler.getCompilerAuthorityEpoch()}`;
    if (coldCompileScopeKey !== scopeKey) {
      resetColdCompileDedup(scopeKey);
    }

    let registeredCount = 0;

    const prewarmEdgesChunked = async (edgeIds: readonly string[], chunkSize = 16): Promise<void> => {
      for (let off = 0; off < edgeIds.length; off += chunkSize) {
        if (stopped || coldCompileScopeKey !== scopeKey) break;
        const slice = edgeIds.slice(off, off + chunkSize);
        await compiler.prewarmActiveLegs(slice, { maxEdges: Math.max(64, slice.length * 4) }).catch(() => 0);
        if (off + chunkSize < edgeIds.length) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    };

    // Off-hot-path registration of missing PropAMM R2 probes (e.g. newly observed standby/normal
    // pools) so the NEXT frame probes them natively inside Rust (`ARCH-03`, `P0-01`).
    // Single-flight dedup + chunked yields prevent overlapping `prewarmActiveLegs` MainThread stalls.
    const pendingProbeIds = missingProbeIds.filter(
      (eid) => !inFlightProbeEdges.has(eid) && !doneProbeEdges.has(eid),
    );
    if (pendingProbeIds.length > 0) {
      for (const eid of pendingProbeIds) inFlightProbeEdges.add(eid);
      try {
        for (const eid of pendingProbeIds) {
          if (dynamicObservedProbeEdgeIds.size < MAX_DYNAMIC_OBSERVED_PROBE_EDGES) {
            dynamicObservedProbeEdgeIds.add(eid);
          }
        }
        graph.ensureStandbySlots(pendingProbeIds, { registerClosureHubs: false });
        await prewarmEdgesChunked(pendingProbeIds, 16);
        const probeBuild = buildPropAmmR2ProbeSpecsWithAudit({
          compiler,
          graph,
          edgeSlotMap: graph.getEdgeSlotMap(),
          targetEdgeIds: pendingProbeIds,
          standbyEdgeIds: standbyOnlyEdgeIdSet,
          ownerAddress,
          diagnosticKeyHex: probeDiagnosticKey,
          gasLimit: Number(STARTUP_BATCH_ITEM_GAS_CAP + 500_000n),
          maxProbes: Math.max(4_096, pendingProbeIds.length),
        });
        if (probeBuild.probes.length > 0) {
          registeredCount += activeNative.registerPropAmmR2Probes(probeBuild.probes);
        }
        if (coldCompileScopeKey === scopeKey) {
          for (const eid of pendingProbeIds) doneProbeEdges.add(eid);
        }
      } finally {
        for (const eid of pendingProbeIds) inFlightProbeEdges.delete(eid);
      }
    }

    // Off-hot-path registration of missing static base single-leg self-heal probes (`P0-03C`)
    // so Rust can self-heal drifted static pools without burning its 1/block probe slot.
    const pendingStaticSelfHealIds = missingStaticSelfHealIds.filter(
      (eid) => !inFlightStaticSelfHealEdges.has(eid) && !doneStaticSelfHealEdges.has(eid),
    );
    if (pendingStaticSelfHealIds.length > 0) {
      for (const eid of pendingStaticSelfHealIds) inFlightStaticSelfHealEdges.add(eid);
      try {
        await prewarmEdgesChunked(pendingStaticSelfHealIds, 16);
        const staticProbeBuild = buildPropAmmR2ProbeSpecsWithAudit({
          compiler,
          graph,
          edgeSlotMap: graph.getEdgeSlotMap(),
          targetEdgeIds: pendingStaticSelfHealIds,
          standbyEdgeIds: standbyOnlyEdgeIdSet,
          ownerAddress,
          diagnosticKeyHex: probeDiagnosticKey,
          gasLimit: Number(STARTUP_BATCH_ITEM_GAS_CAP + 500_000n),
          maxProbes: Math.max(4_096, pendingStaticSelfHealIds.length),
        });
        if (staticProbeBuild.probes.length > 0) {
          registeredCount += activeNative.registerBaseSingleLegProbes(staticProbeBuild.probes);
        }
        if (coldCompileScopeKey === scopeKey) {
          for (const eid of pendingStaticSelfHealIds) doneStaticSelfHealEdges.add(eid);
        }
      } finally {
        for (const eid of pendingStaticSelfHealIds) inFlightStaticSelfHealEdges.delete(eid);
      }
    }

    const staticRoutesAll = event.routes.filter((r) => !r.isDynamicRfq && r.edgeIds.length >= 2);
    const pendingRouteEntries: Array<{ readonly route: (typeof staticRoutesAll)[number]; readonly key: string }> = [];
    const seenBatchKeys = new Set<string>();
    for (const route of staticRoutesAll) {
      const rkey = canonicalCycleRouteKey(route.edgeIds);
      if (seenBatchKeys.has(rkey) || inFlightColdRouteKeys.has(rkey) || doneColdRouteKeys.has(rkey)) {
        continue;
      }
      seenBatchKeys.add(rkey);
      pendingRouteEntries.push({ route, key: rkey });
    }
    if (pendingRouteEntries.length === 0) return registeredCount;

    for (const { key } of pendingRouteEntries) inFlightColdRouteKeys.add(key);
    try {
      // Off-hot-path leg prewarm so compiled templates hit `CycleTemplateCache` on the NEXT frame (~10ms later).
      const allEdges = new Set<string>();
      for (const { route } of pendingRouteEntries) {
        for (const eid of route.edgeIds) allEdges.add(eid);
      }
      await prewarmEdgesChunked([...allEdges], 16);

      const authorityEpoch = compiler.getCompilerAuthorityEpoch();
      const compiledEntries: NativeCompiledCycleTemplateEntry[] = [];
      for (const { route, key } of pendingRouteEntries) {
        const compiled = compiler.compileCycleTemplateOnly({
          edgeIds: route.edgeIds,
          sourceBlock: Math.max(0, event.targetBlock - 1),
          sourceBlockHash: event.headHash,
        });
        if (!compiled || compiled.dynamicSignedOrUnsupported || compiled.templateBytes.length === 0) {
          if (coldCompileScopeKey === scopeKey) doneColdRouteKeys.add(key);
          continue;
        }
        const entry = toNativeCompiledCycleTemplateEntry(compiled, {
          compilerAuthorityEpoch: authorityEpoch,
          routeKey: canonicalCycleRouteKey(compiled.rotatedEdgeIds),
        });
        if (entry.cacheable) {
          compiledEntries.push(entry);
        }
        if (coldCompileScopeKey === scopeKey) doneColdRouteKeys.add(key);
      }
      if (compiledEntries.length > 0) {
        registeredCount += activeNative.registerCompiledTemplates(compiledEntries);
      }
    } finally {
      for (const { key } of pendingRouteEntries) inFlightColdRouteKeys.delete(key);
    }
    return registeredCount;
  };

  const evaluateRfqOrColdRoutesHandoff = async (
    event: ProfitOrRfqHandoffEvent,
    opts?: {
      readonly head?: BackrunBlockHeader;
      readonly feeRecipient?: string;
      readonly remainingBudgetMs?: number;
      readonly signal?: AbortSignal;
      readonly deadlineAtMs?: number;
    },
  ): Promise<RfqOrColdRoutesHandoffResult> => {
    const evalHead = opts?.head ?? head;
    if (!evalHead || event.rfqOrColdRoutes.length === 0 || stopped) {
      return Object.freeze({ candidates: Object.freeze([]), cycleExecutions: Object.freeze([]) });
    }
    if (authorityRefreshInFlight && !fundingSession) {
      await authorityRefreshInFlight.catch(() => {});
    }
    const deadlineAtMs =
      opts?.deadlineAtMs ??
      Math.min(
        event.frameDeadlineMs,
        event.quoteExpiryMs,
        Date.now() + Math.max(1, Math.trunc(opts?.remainingBudgetMs ?? 150)),
      );
    if (Date.now() >= deadlineAtMs || opts?.signal?.aborted) {
      return Object.freeze({ candidates: Object.freeze([]), cycleExecutions: Object.freeze([]) });
    }

    // Build exact per-edge quote override map: active dynamic `PublicOverlayQuote` (immutable
    // snapshot required by `compiler.compileLeg`) + R2 measured quotes from the Rust handoff.
    const quoteOverrides = new Map<string, { readonly amountIn: bigint; readonly amountOut: bigint }>();
    for (const q of event.frameR2Quotes) {
      try {
        const amountIn = BigInt(q.amountIn);
        const amountOut = BigInt(q.amountOut);
        if (amountIn > 0n && amountOut > 0n) {
          quoteOverrides.set(q.edgeId, { amountIn, amountOut });
        }
      } catch {
        // Skip malformed quote string fail-closed.
      }
    }
    for (const route of event.rfqOrColdRoutes) {
      for (const eid of route.edgeIds) {
        const pub = graph.getPublicQuote(eid);
        if (pub) {
          quoteOverrides.set(eid, pub);
        }
      }
    }

    const nextBaseFee = (() => {
      try {
        return BigInt(event.nextBaseFeeWei);
      } catch {
        return nextBlockBaseFee(evalHead) ?? evalHead.baseFeePerGas;
      }
    })();
    const feeRecipient =
      opts?.feeRecipient ??
      (event.feeRecipient.kind === "address" ? event.feeRecipient.address.toLowerCase() : undefined);
    const simSource: CanonicalSource = {
      number: evalHead.number,
      hash: evalHead.hash.toLowerCase(),
      generation: event.graphGeneration,
    };
    const simHeader: BlockScanObservedHeader = {
      number: evalHead.number,
      hash: evalHead.hash.toLowerCase(),
      parentHash: evalHead.parentHash.toLowerCase(),
      timestamp: evalHead.timestamp,
      baseFeePerGas: evalHead.baseFeePerGas,
      gasLimit: evalHead.gasLimit,
      gasUsed: evalHead.gasUsed,
      transactionHashes: [],
    };
    const coarseSeedsWeth = [
      10_000_000_000_000_000n,
      60_000_000_000_000_000n,
      350_000_000_000_000_000n,
      2_000_000_000_000_000_000n,
      11_000_000_000_000_000_000n,
      64_000_000_000_000_000_000n,
    ];
    const solverSearch = core.openSolverSearchSession({
      coarseGridWeth: coarseSeedsWeth,
      maxBatchItems: SOLVER_BATCH_MAX_ITEMS_PER_CALL,
    });

    const candidates: RfqOrColdRoutesHandoffCandidate[] = [];
    const cycleExecutions: BackrunCycleExecutionFact[] = [];
    const controller = new AbortController();
    const effectiveSignal = opts?.signal
      ? AbortSignal.any([opts.signal, controller.signal])
      : controller.signal;

    interface CompiledRfqTrial {
      readonly amountInRaw: bigint;
      readonly amountInWeth: bigint;
      readonly maxFlashAmount: bigint;
      readonly profitToken: string;
      readonly edgeIds: readonly string[];
      readonly executeCalldataHex: string;
      readonly plan: NonNullable<ReturnType<BackrunRouteCompilerImpl["compileCycleExecution"]>>["plan"];
    }
    interface BestRfqTrial {
      readonly trial: CompiledRfqTrial;
      readonly grossRaw: bigint;
      readonly grossWeth: bigint;
      readonly estNetWei: bigint;
      readonly gasUsed: bigint;
      readonly preRefundInnerGasUsed?: bigint;
      readonly preProfitTokenBalance: bigint;
      readonly standaloneTxGasMeasured: boolean;
    }
    interface RouteEvalState {
      readonly route: (typeof event.rfqOrColdRoutes)[number];
      readonly rot: NonNullable<ReturnType<BackrunRouteCompilerImpl["resolveCycleFlashRotations"]>[number]>;
      readonly flashTokenLower: string;
      readonly coarseTrials: CompiledRfqTrial[];
      readonly coarseStartIdx: number;
      readonly amountFacts: BackrunCycleAmountFact[];
      readonly coarseSamples: Array<{ readonly amount: bigint; readonly profit: bigint }>;
      bestTrial?: BestRfqTrial;
      fineTrials: CompiledRfqTrial[];
      fineStartIdx: number;
    }

    const activeStates: RouteEvalState[] = [];
    const allCoarsePlans: NonNullable<CompiledRfqTrial["plan"]>[] = [];

    // Pass 1: Compile ALL coarse trials across ALL routes so we execute ONE batched `simulateBatch`.
    for (const route of event.rfqOrColdRoutes) {
      if (Date.now() >= deadlineAtMs || effectiveSignal.aborted) break;
      if (route.edgeIds.length < 2) continue;

      const rotations = compiler.resolveCycleFlashRotations(route.edgeIds, 1, quoteOverrides);
      if (rotations.length === 0) continue;
      const rot = rotations[0]!;
      const flashTokenLower = rot.flashToken.toLowerCase();
      const gridPoints = solverSearch.buildCoarseSchedule({
        cycleIndex: route.cycleIndex,
        flashToken: flashTokenLower,
        maxFlashAmount: rot.maxFlashAmount,
        ...(flashTokenLower !== wethLower
          ? {
              convertWethToToken: (amountWeth: bigint) =>
                graph.wethToTokenAmount(flashTokenLower, amountWeth) ?? 0n,
              valueTokenInWeth: (amountRaw: bigint) =>
                graph.valueTokenInWeth(flashTokenLower, amountRaw),
            }
          : {}),
      });

      const trials: CompiledRfqTrial[] = [];
      for (const pt of gridPoints) {
        const amtRaw = pt.amountInRaw;
        const amtWeth = pt.effectiveWethAmount;
        if (amtRaw <= 0n || amtRaw > rot.maxFlashAmount) continue;
        const compiled = compiler.compileCycleExecution({
          edgeIds: rot.rotatedEdgeIds,
          amountInWeth: amtWeth,
          amountIn: amtRaw,
          sourceBlock: evalHead.number,
          sourceBlockHash: evalHead.hash,
          alreadyRotated: true,
          knownMaxFlashAmount: rot.maxFlashAmount,
          ...(rot.maxFlashAmountWeth !== undefined ? { knownMaxFlashAmountWeth: rot.maxFlashAmountWeth } : {}),
          quoteOverrides,
        });
        if (!compiled?.plan) continue;
        trials.push({
          amountInRaw: amtRaw,
          amountInWeth: amtWeth,
          maxFlashAmount: compiled.maxFlashAmount ?? rot.maxFlashAmount,
          profitToken: compiled.profitToken,
          edgeIds: compiled.rotatedEdgeIds ?? rot.rotatedEdgeIds,
          executeCalldataHex: compiled.executeCalldataHex,
          plan: compiled.plan,
        });
      }

      if (trials.length === 0) {
        cycleExecutions.push({
          cycleIndex: route.cycleIndex,
          routeId: canonicalCycleRouteKey(rot.rotatedEdgeIds),
          edgeIds: rot.rotatedEdgeIds,
          flashToken: rot.flashToken,
          profitToken: rot.flashToken,
          mode: "not_run",
          amounts: [],
        });
        continue;
      }

      solverSearch.recordEvaluatedCoarseGrid(
        route.cycleIndex,
        trials.map((t) => t.amountInRaw),
      );

      const coarseStartIdx = allCoarsePlans.length;
      for (const t of trials) allCoarsePlans.push(t.plan!);
      activeStates.push({
        route,
        rot,
        flashTokenLower,
        coarseTrials: trials,
        coarseStartIdx,
        amountFacts: [],
        coarseSamples: [],
        fineTrials: [],
        fineStartIdx: 0,
      });
    }

    const recordBatchResults = (
      state: RouteEvalState,
      batchTrials: readonly CompiledRfqTrial[],
      batchSims: readonly (EthSimulateV1SimulationResult | undefined)[],
      phase: "coarse" | "fine",
    ): void => {
      for (let i = 0; i < batchTrials.length; i++) {
        const trial = batchTrials[i]!;
        const sim = batchSims[i];
        if (!sim) {
          state.amountFacts.push({ amountInRaw: trial.amountInRaw, status: "not_run", phase });
          continue;
        }
        if (!sim.success || sim.gasUsed <= 0n) {
          state.amountFacts.push({
            amountInRaw: trial.amountInRaw,
            status: "revert",
            ...(sim.gasUsed > 0n ? { gasUsed: sim.gasUsed } : {}),
            phase,
          });
          continue;
        }
        const profitTokLower = trial.profitToken.toLowerCase();
        const grossWeth =
          profitTokLower === wethLower
            ? sim.grossProfit
            : (graph.valueTokenInWeth(profitTokLower, sim.grossProfit) ?? 0n);
        const estNetWei = grossWeth - sim.gasUsed * nextBaseFee;
        state.amountFacts.push({
          amountInRaw: trial.amountInRaw,
          status: "ok",
          grossProfitWeth: grossWeth,
          gasUsed: sim.gasUsed,
          estNetWei,
          phase,
        });
        if (phase === "coarse" && grossWeth > 0n) {
          state.coarseSamples.push({ amount: trial.amountInRaw, profit: grossWeth });
        }
        if (grossWeth > 0n && (!state.bestTrial || estNetWei > state.bestTrial.estNetWei)) {
          const preRefund = getPreRefundInnerGasUsed(sim);
          state.bestTrial = {
            trial,
            grossRaw: sim.grossProfit,
            grossWeth,
            estNetWei,
            gasUsed: sim.gasUsed,
            ...(preRefund !== undefined ? { preRefundInnerGasUsed: preRefund } : {}),
            preProfitTokenBalance: sim.preProfitTokenBalance ?? 0n,
            standaloneTxGasMeasured: sim.standaloneTxGasMeasured === true,
          };
        }
      }
    };

    // Single batched coarse simulation across ALL RFQ / cold routes (parallel REVM in one call).
    if (allCoarsePlans.length > 0 && Date.now() < deadlineAtMs && !effectiveSignal.aborted) {
      const allCoarseSims = await simulator
        .simulateBatch(allCoarsePlans, {
          source: simSource,
          header: simHeader,
          captureAmountEvidence: false,
          prefixCalls: [],
          extraStateDiffOverrides: event.mergedStateDiff as SanitizedStateDiffOverrides,
          ...(feeRecipient ? { blockFeeRecipient: feeRecipient } : {}),
          signal: effectiveSignal,
          deadlineAtMs,
        })
        .catch(() => []);
      for (const state of activeStates) {
        const slice = allCoarseSims.slice(
          state.coarseStartIdx,
          state.coarseStartIdx + state.coarseTrials.length,
        );
        recordBatchResults(state, state.coarseTrials, slice, "coarse");
      }
    }

    // Pass 2: Compile ALL 1-round parabolic fine refinement trials across ALL positive routes
    // and execute ONE batched `simulateBatch` call (`victim-evaluator.ts:4316-4327`).
    const allFinePlans: NonNullable<CompiledRfqTrial["plan"]>[] = [];
    if (Date.now() < deadlineAtMs && !effectiveSignal.aborted) {
      for (const state of activeStates) {
        const best = state.bestTrial;
        if (!best || best.grossWeth <= 0n) continue;
        const fineAmountsRaw = solverSearch.selectRefinementPoints({
          cycleIndex: state.route.cycleIndex,
          bestAmountInRaw: best.trial.amountInRaw,
          maxFlashAmount: best.trial.maxFlashAmount,
          samples: state.coarseSamples,
          count: SOLVER_BATCH_MAX_ITEMS_PER_CALL,
        });
        const fineTrials: CompiledRfqTrial[] = [];
        for (const amtRaw of fineAmountsRaw) {
          if (amtRaw <= 0n || (best.trial.maxFlashAmount > 0n && amtRaw > best.trial.maxFlashAmount)) {
            continue;
          }
          const amtWeth =
            state.flashTokenLower === wethLower
              ? amtRaw
              : (graph.valueTokenInWeth(state.flashTokenLower, amtRaw) ??
                  (best.trial.amountInRaw > 0n
                    ? (best.trial.amountInWeth * amtRaw) / best.trial.amountInRaw
                    : best.trial.amountInWeth));
          const compiled = compiler.compileCycleExecution({
            edgeIds: state.rot.rotatedEdgeIds,
            amountInWeth: amtWeth,
            amountIn: amtRaw,
            sourceBlock: evalHead.number,
            sourceBlockHash: evalHead.hash,
            alreadyRotated: true,
            knownMaxFlashAmount: state.rot.maxFlashAmount,
            ...(state.rot.maxFlashAmountWeth !== undefined
              ? { knownMaxFlashAmountWeth: state.rot.maxFlashAmountWeth }
              : {}),
            quoteOverrides,
          });
          if (!compiled?.plan) continue;
          fineTrials.push({
            amountInRaw: amtRaw,
            amountInWeth: amtWeth,
            maxFlashAmount: compiled.maxFlashAmount ?? best.trial.maxFlashAmount,
            profitToken: compiled.profitToken,
            edgeIds: compiled.rotatedEdgeIds ?? state.rot.rotatedEdgeIds,
            executeCalldataHex: compiled.executeCalldataHex,
            plan: compiled.plan,
          });
        }
        state.fineTrials = fineTrials;
        state.fineStartIdx = allFinePlans.length;
        for (const t of fineTrials) allFinePlans.push(t.plan!);
      }
    }

    if (allFinePlans.length > 0 && Date.now() < deadlineAtMs && !effectiveSignal.aborted) {
      const allFineSims = await simulator
        .simulateBatch(allFinePlans, {
          source: simSource,
          header: simHeader,
          captureAmountEvidence: false,
          prefixCalls: [],
          extraStateDiffOverrides: event.mergedStateDiff as SanitizedStateDiffOverrides,
          ...(feeRecipient ? { blockFeeRecipient: feeRecipient } : {}),
          signal: effectiveSignal,
          deadlineAtMs,
        })
        .catch(() => []);
      for (const state of activeStates) {
        if (state.fineTrials.length === 0) continue;
        const slice = allFineSims.slice(
          state.fineStartIdx,
          state.fineStartIdx + state.fineTrials.length,
        );
        recordBatchResults(state, state.fineTrials, slice, "fine");
      }
    }

    for (const state of activeStates) {
      const conflictSet = new Set<string>();
      for (const eid of state.rot.rotatedEdgeIds) {
        const edgeRec = graph.getEdge(eid);
        if (edgeRec) {
          conflictSet.add(edgeRec.instanceKey.toLowerCase());
          for (const r of edgeRec.resources) conflictSet.add(r.toLowerCase());
          for (const cr of edgeRec.conflictResources) conflictSet.add(cr.toLowerCase());
        } else {
          conflictSet.add(eid.toLowerCase());
        }
      }

      cycleExecutions.push({
        cycleIndex: state.route.cycleIndex,
        routeId: canonicalCycleRouteKey(state.rot.rotatedEdgeIds),
        edgeIds: state.rot.rotatedEdgeIds,
        flashToken: state.rot.flashToken,
        profitToken: state.coarseTrials[0]!.profitToken,
        mode: "direct_batch",
        amounts: Object.freeze(state.amountFacts),
      });

      const bestTrial = state.bestTrial;
      if (bestTrial && bestTrial.grossWeth > 0n) {
        candidates.push({
          cycleIndex: state.route.cycleIndex,
          edgeIds: bestTrial.trial.edgeIds,
          conflictResources: [...conflictSet],
          profitToken: bestTrial.trial.profitToken,
          amountInWeth: bestTrial.trial.amountInWeth.toString(),
          amountInRaw: bestTrial.trial.amountInRaw.toString(),
          grossProfitWeth: bestTrial.grossWeth.toString(),
          grossProfitRaw: bestTrial.grossRaw.toString(),
          estNetWei: bestTrial.estNetWei.toString(),
          gasUsed: bestTrial.gasUsed.toString(),
          ...(bestTrial.preRefundInnerGasUsed !== undefined
            ? { preRefundInnerGasUsed: bestTrial.preRefundInnerGasUsed.toString() }
            : {}),
          standaloneTxGasMeasured: bestTrial.standaloneTxGasMeasured,
          preProfitTokenBalance: bestTrial.preProfitTokenBalance.toString(),
          executeCalldataHex: bestTrial.trial.executeCalldataHex,
          pinnedVenueVersions: state.route.pinnedVenueVersions,
          sharedStateVersions: state.route.sharedStateVersions,
        });
      }
    }

    return Object.freeze({
      candidates: Object.freeze(candidates),
      cycleExecutions: Object.freeze(cycleExecutions),
    });
  };

  const getFreshBlockPropAmmOverlaysInternal = (
    queryHead: BackrunBlockHeader,
    opts?: {
      readonly streamName?: string;
      readonly nowMs?: number;
      readonly maxAgeMs?: number;
      readonly requireTrustedMetadata?: boolean;
    },
  ): readonly PropAmmPublishedOverlay[] => {
    if (!attachedStateStreamRuntime) return Object.freeze([]);
    const rawList = attachedStateStreamRuntime.getFreshBlockPropAmmOverlays({
      headNumber: queryHead.number,
      headHash: queryHead.hash.toLowerCase(),
      graphGeneration: graph.graphGeneration,
      ...(opts?.streamName !== undefined ? { streamName: opts.streamName } : {}),
      ...(opts?.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
      ...(opts?.maxAgeMs !== undefined ? { maxAgeMs: opts.maxAgeMs } : {}),
      ...(opts?.requireTrustedMetadata !== undefined
        ? { requireTrustedMetadata: opts.requireTrustedMetadata }
        : {}),
    });
    const out: PropAmmPublishedOverlay[] = [];
    for (const raw of rawList) {
      const converted = convertNativePropAmmOverlay(raw);
      if (converted) out.push(converted);
    }
    return Object.freeze(out);
  };

  return {
    graph,
    rpc,
    compiler,
    settlementContext,
    currentHead: () => head,
    timeline: () => ({
      observedHeadNumber: lastObservedHeader?.number ?? null,
      observedHeadHash: lastObservedHeader?.hash ?? null,
      pricedHeadNumber: head?.number ?? null,
      pricedHeadHash: head?.hash ?? null,
      graphSourceBlock: graph.currentSourceBlock,
      graphSourceHash: graph.currentSourceBlockHash,
      graphGeneration: graph.graphGeneration,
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
        const pending =
          pricingApplyInFlight ?? authorityRefreshInFlight ?? prewarmInFlight ?? pendingNativeCommitPromise;
        if (!pending) return;
        await pending.catch(() => {});
      }
    },
    prewarmStateStreamTopology: prewarmStateStreamTopologyInternal,
    attachStateStreamRuntime(handle, opts) {
      attachedStateStreamRuntime = handle;
      attachedStateStreamOpts = opts;
      lastInvalidatedHeadKey = "";
      lastCommittedRuntimeHandle = null;
      lastCommittedTopologyKey = "";
      lastCommittedQuoteSigByEdge.clear();
      lastCommittedSlotByEdge.clear();
      pendingDeltaEdgeIds.clear();
      resetColdCompileDedup("");
      // `P0-01` Step 2: wire read-only Rust `getForceRefreshEdgeIds()` directly into
      // `live-blockscan-runtime.ts` pre-pricing scan (cap 2,048, ZERO TS mutable mirror!).
      runtime.setDynamicForceRefreshEdgeIdsProvider?.(() => handle.getForceRefreshEdgeIds().edgeIds);
      // If a head + pricing snapshot is already ready and matches the active epoch, commit now.
      if (head && graph.ready && !stopped) {
        const commitEpoch = executionEpoch > 0 ? executionEpoch : (executionEpoch = 1);
        commitBlockStateToNative(head, {
          executionEpoch: commitEpoch,
          isAuthorityRefresh: false,
        });
      }
      return () => {
        if (attachedStateStreamRuntime === handle) {
          attachedStateStreamRuntime = null;
          attachedStateStreamOpts = undefined;
          lastCommittedRuntimeHandle = null;
          lastCommittedTopologyKey = "";
          lastCommittedQuoteSigByEdge.clear();
          lastCommittedSlotByEdge.clear();
          pendingDeltaEdgeIds.clear();
          resetColdCompileDedup("");
          runtime.setDynamicForceRefreshEdgeIdsProvider?.(undefined);
        }
      };
    },
    invalidateStateStreamHead(req) {
      return invalidateStateStreamHeadInternal(req);
    },
    validateQuoteDependencies(req) {
      if (!attachedStateStreamRuntime) {
        return Object.freeze({
          valid: false,
          reason: "state_stream_runtime_unattached",
          staleVenues: Object.freeze([]),
          staleSharedAddresses: Object.freeze([]),
        });
      }
      return attachedStateStreamRuntime.validateQuoteDependencies(req);
    },
    compileColdRoutesToNativeTemplates,
    evaluateRfqOrColdRoutesHandoff,
    async evaluate(input) {
      const evalHead = input.head ?? head;
      if (!evalHead) throw new Error("backrun overlay has no published head yet");
      if (authorityRefreshInFlight && !fundingSession) await authorityRefreshInFlight;
      const evaluator = input.evalBudgetMs !== undefined ? evaluatorFor(input.evalBudgetMs) : defaultEvaluator;
      if (replay && (input.tx.source !== "historical-replay" || input.tx.hash !== replay.victimHash)) {
        throw new Error("historical victim identity mismatch");
      }
      return evaluator.evaluate({
        ...(replay ? { historicalPrefix: replay.prefix } : {}),
        tx: input.tx,
        head: evalHead,
        ...(input.minedTxHashes ? { minedTxHashes: input.minedTxHashes } : {}),
        ...(input.skipSenderNonceCheck ? { skipSenderNonceCheck: true } : {}),
        ...(input.blockPrefixTxs ? { blockPrefixTxs: input.blockPrefixTxs } : {}),
        ...(input.targetBlockOverrides ? { targetBlockOverrides: input.targetBlockOverrides } : {}),
        ...(input.onWaveReady ? { onWaveReady: input.onWaveReady } : {}),
        ...(input.publicBucketB ? { publicBucketB: input.publicBucketB } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    resolveStateStreamEdges(input) {
      return resolveStateStreamEdgesInternal(input);
    },
    classifyHintLogs(logs, explicitHead) {
      const evalHead = explicitHead ?? head;
      if (!evalHead || !graph.ready || graph.currentSourceBlock !== evalHead.number) return null;
      return classifyVictimLogs({
        resolver: root.resolveBlockTouchedStateKeys,
        source: { number: evalHead.number, hash: evalHead.hash },
        logs,
        isRoutable: (id) => {
          const e = graph.getEdge(id);
          return e !== undefined && e.conversion && graph.getQuote(id) !== undefined;
        },
        isNonPriceImpactEdge: (id) =>
          graph.getEdge(id)?.tokenEdge.target.toLowerCase() === wethLower,
      });
    },
    async evaluateStateOverride(input) {
      if (pricingApplyInFlight) await pricingApplyInFlight.catch(() => {});
      const evalHead = input.head ?? head;
      if (!evalHead) throw new Error("backrun overlay has no published head yet");
      if (authorityRefreshInFlight && !fundingSession) await authorityRefreshInFlight;
      const evaluator = input.evalBudgetMs !== undefined ? evaluatorFor(input.evalBudgetMs) : defaultEvaluator;
      return evaluator.evaluateStateOverride({
        streamName: input.streamName,
        publicQuotes: input.publicQuotes,
        snapshotSeq: input.snapshotSeq,
        head: evalHead,
        stateDiff: input.stateDiff,
        pricedEdgeIds: input.pricedEdgeIds,
        ...(input.stateDiffEdgeIds ? { stateDiffEdgeIds: input.stateDiffEdgeIds } : {}),
        ...(input.preCachedQuotes ? { preCachedQuotes: input.preCachedQuotes } : {}),
        ...(input.disabledOverlayEdgeIds ? { disabledOverlayEdgeIds: input.disabledOverlayEdgeIds } : {}),
        ...(input.blockFeeRecipient ? { blockFeeRecipient: input.blockFeeRecipient } : {}),
        ...(input.victimTxHashOverride ? { victimTxHashOverride: input.victimTxHashOverride } : {}),
        ...(input.replacementUuidOverride ? { replacementUuidOverride: input.replacementUuidOverride } : {}),
        ...(input.victimSourceOverride ? { victimSourceOverride: input.victimSourceOverride } : {}),
        ...(input.evalBudgetMs !== undefined ? { evalBudgetMs: input.evalBudgetMs } : {}),
        ...(input.maxProbeEdges !== undefined ? { maxProbeEdges: input.maxProbeEdges } : {}),
        ...(input.incumbentRouteEdgeIds ? { incumbentRouteEdgeIds: input.incumbentRouteEdgeIds } : {}),
        ...(input.onRound2Measured ? { onRound2Measured: input.onRound2Measured } : {}),
        ...(input.onWaveReady ? { onWaveReady: input.onWaveReady } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    clearPropAmmOverlay(streamName?: string) {
      attachedStateStreamRuntime?.clearPropAmmOverlay(streamName ?? null);
    },
    resolvePropAmmVenueKeysForEdges(streamName: string, edgeIds: readonly string[]) {
      if (!attachedStateStreamRuntime) return new Set<string>();
      return new Set<string>(
        attachedStateStreamRuntime.resolvePropAmmVenueKeysForEdges(streamName, edgeIds),
      );
    },
    getFreshBlockPropAmmOverlay(queryHead, opts) {
      const overlays = getFreshBlockPropAmmOverlaysInternal(queryHead, opts);
      if (opts?.streamName !== undefined) {
        const target = opts.streamName.trim().toLowerCase();
        return overlays.find((o) => o.streamName.toLowerCase() === target) ?? null;
      }
      return overlays[0] ?? null;
    },
    getFreshBlockPropAmmOverlays(queryHead, opts) {
      return getFreshBlockPropAmmOverlaysInternal(queryHead, opts);
    },
    async shutdown() {
      stopped = true;
      unsubscribe();
      unsubscribeObservedHead();
      unsubscribePublicQuotesSwapped();
      runtime.setDynamicForceRefreshEdgeIdsProvider?.(undefined);
      attachedStateStreamRuntime = null;
      attachedStateStreamOpts = undefined;
      await pricingApplyInFlight?.catch(() => {});
      await authorityRefreshInFlight?.catch(() => {});
      await prewarmInFlight;
      await legSessions?.close().catch(() => {});
      await fundingBackend?.closeAndDrain().catch(() => {});
    },
  };
}


/** Preserve mined order, creations and receipt evidence for same-block predecessors. */
export async function loadHistoricalVictim(
  rpc: BackrunRpcTransport,
  txHash: string,
  opts: {
    readonly maxBlockPrefixTxs?: number;
    readonly knownTargetBlock?: number;
    readonly knownParentHead?: BackrunBlockHeader;
    readonly skipReceipts?: boolean;
  } = {},
): Promise<{
  readonly tx: BackrunPendingTxEvent;
  readonly rawSignedTx?: string;
  readonly minedBlock: number;
  readonly txIndex: number;
  readonly parentHead: BackrunBlockHeader;
  readonly blockPrefixTxs: readonly HistoricalPredecessor[];
  readonly prefixComplete: boolean;
  readonly targetBlockOverrides: HistoricalTargetHeader;
  readonly skippedRevertedPrefixTxs: number;
  readonly truncatedPrefixTxs: number;
}> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new Error(`invalid victim tx hash: ${txHash}`);
  const txHashLower = txHash.toLowerCase();
  const skipReceipts = Boolean(opts.skipReceipts);
  let raw: Record<string, unknown> | undefined;
  let minedBlock: number;
  let txIndex: number;
  let rawBlock: Record<string, unknown>;
  let receipts: Array<Record<string, unknown>> = [];

  if (opts.knownTargetBlock !== undefined && Number.isSafeInteger(opts.knownTargetBlock) && opts.knownTargetBlock > 1) {
    const knownTag = toHexQuantity(opts.knownTargetBlock);
    const batchReqs = [
      { jsonrpc: "2.0" as const, id: 1, method: "eth_getBlockByNumber", params: [knownTag, true] },
      ...(skipReceipts
        ? []
        : [{ jsonrpc: "2.0" as const, id: 2, method: "eth_getBlockReceipts", params: [knownTag] }]),
    ];
    const batchRes = batchReqs.length === 1
      ? [await rpc.postSingle(batchReqs[0]!)]
      : await rpc.postBatch(batchReqs);
    const blockRes = batchRes[0];
    const receiptsRes = skipReceipts ? undefined : batchRes[1];
    if (blockRes?.error || !blockRes?.result || (!skipReceipts && (receiptsRes?.error || !Array.isArray(receiptsRes?.result)))) {
      throw new Error("historical block or receipt RPC failed");
    }
    rawBlock = (blockRes.result as Record<string, unknown> | undefined) ?? {};
    const candidateTxs = (rawBlock.transactions as Array<Record<string, unknown>> | undefined) ?? [];
    const foundIdx = candidateTxs.findIndex((btx) => String(btx?.hash ?? "").toLowerCase() === txHashLower);
    if (foundIdx >= 0) {
      raw = candidateTxs[foundIdx]!;
      minedBlock = opts.knownTargetBlock;
      txIndex = foundIdx;
      receipts = skipReceipts ? [] : ((receiptsRes?.result as Array<Record<string, unknown>> | undefined) ?? []);
    } else {
      // Fall back to eth_getTransactionByHash so mismatched --target-block still reports exact minedBlock.
      const txRes = await rpc.postSingle({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionByHash", params: [txHash] });
      if (txRes.error || !txRes.result || typeof txRes.result !== "object") {
        throw new Error(`eth_getTransactionByHash failed: ${txRes.error?.message ?? "not found"}`);
      }
      raw = txRes.result as Record<string, unknown>;
      minedBlock = Number(parseHexQuantity(typeof raw.blockNumber === "string" ? raw.blockNumber : undefined) ?? 0n);
      txIndex = Number(parseHexQuantity(typeof raw.transactionIndex === "string" ? raw.transactionIndex : undefined) ?? -1n);
      if (minedBlock <= 1 || txIndex < 0) throw new Error(`victim ${txHash} is not mined in a canonical block`);
      const fbBatchReqs = [
        { jsonrpc: "2.0" as const, id: 1, method: "eth_getBlockByNumber", params: [toHexQuantity(minedBlock), true] },
        ...(skipReceipts
          ? []
          : [{ jsonrpc: "2.0" as const, id: 2, method: "eth_getBlockReceipts", params: [toHexQuantity(minedBlock)] }]),
      ];
      const fbRes = fbBatchReqs.length === 1
        ? [await rpc.postSingle(fbBatchReqs[0]!)]
        : await rpc.postBatch(fbBatchReqs);
      if (fbRes[0]?.error || !fbRes[0]?.result || (!skipReceipts && (fbRes[1]?.error || !Array.isArray(fbRes[1]?.result)))) {
        throw new Error("historical block or receipt RPC failed");
      }
      rawBlock = (fbRes[0].result as Record<string, unknown> | undefined) ?? {};
      receipts = skipReceipts ? [] : ((fbRes[1]?.result as Array<Record<string, unknown>> | undefined) ?? []);
    }
  } else {
    const txRes = await rpc.postSingle({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionByHash", params: [txHash] });
    if (txRes.error || !txRes.result || typeof txRes.result !== "object") {
      throw new Error(`eth_getTransactionByHash failed: ${txRes.error?.message ?? "not found"}`);
    }
    raw = txRes.result as Record<string, unknown>;
    minedBlock = Number(parseHexQuantity(typeof raw.blockNumber === "string" ? raw.blockNumber : undefined) ?? 0n);
    txIndex = Number(parseHexQuantity(typeof raw.transactionIndex === "string" ? raw.transactionIndex : undefined) ?? -1n);
    if (minedBlock <= 1 || txIndex < 0) throw new Error(`victim ${txHash} is not mined in a canonical block`);
    const batchReqs = [
      { jsonrpc: "2.0" as const, id: 1, method: "eth_getBlockByNumber", params: [toHexQuantity(minedBlock), true] },
      ...(skipReceipts
        ? []
        : [{ jsonrpc: "2.0" as const, id: 2, method: "eth_getBlockReceipts", params: [toHexQuantity(minedBlock)] }]),
    ];
    const batchRes = batchReqs.length === 1
      ? [await rpc.postSingle(batchReqs[0]!)]
      : await rpc.postBatch(batchReqs);
    if (batchRes[0]?.error || !batchRes[0]?.result || (!skipReceipts && (batchRes[1]?.error || !Array.isArray(batchRes[1]?.result)))) {
      throw new Error("historical block or receipt RPC failed");
    }
    rawBlock = (batchRes[0].result as Record<string, unknown> | undefined) ?? {};
    receipts = skipReceipts ? [] : ((batchRes[1]?.result as Array<Record<string, unknown>> | undefined) ?? []);
  }

  const tx = pendingTxFromRpc(raw);
  if (!tx.to) throw new Error(`victim ${txHash} is a contract creation`);
  let rawSignedTx: string | undefined;
  try {
    const txType = raw.type != null ? Number(BigInt(String(raw.type))) : undefined;
    if (
      txType !== 3 &&
      txType !== 4 &&
      typeof raw.r === "string" &&
      typeof raw.s === "string" &&
      (raw.yParity != null || raw.v != null)
    ) {
      const sig =
        raw.yParity != null
          ? { r: raw.r, s: raw.s, yParity: Number(BigInt(String(raw.yParity))) as 0 | 1 }
          : { r: raw.r, s: raw.s, v: Number(BigInt(String(raw.v))) };
      const rebuilt = ethers.Transaction.from({
        type: txType,
        chainId: raw.chainId != null ? BigInt(String(raw.chainId)) : 1n,
        nonce: Number(BigInt(String(raw.nonce ?? "0x0"))),
        gasLimit: raw.gas != null ? BigInt(String(raw.gas)) : 0n,
        gasPrice: raw.gasPrice != null ? BigInt(String(raw.gasPrice)) : undefined,
        maxFeePerGas: raw.maxFeePerGas != null ? BigInt(String(raw.maxFeePerGas)) : undefined,
        maxPriorityFeePerGas: raw.maxPriorityFeePerGas != null ? BigInt(String(raw.maxPriorityFeePerGas)) : undefined,
        to: typeof raw.to === "string" ? raw.to : null,
        value: raw.value != null ? BigInt(String(raw.value)) : 0n,
        data: typeof raw.input === "string" ? raw.input : typeof raw.data === "string" ? raw.data : "0x",
        accessList: Array.isArray(raw.accessList) ? (raw.accessList as ethers.AccessListish) : undefined,
        signature: sig,
      });
      if (rebuilt.hash?.toLowerCase() === tx.hash) {
        rawSignedTx = rebuilt.serialized.toLowerCase();
      }
    }
  } catch {
    rawSignedTx = undefined;
  }
  const parentHead =
    opts.knownParentHead &&
    opts.knownParentHead.number === minedBlock - 1 &&
    opts.knownParentHead.hash.toLowerCase() === String(rawBlock.parentHash ?? "").toLowerCase()
      ? opts.knownParentHead
      : await readBackrunHeader(rpc, toHexQuantity(minedBlock - 1));
  const blockTxs = (rawBlock.transactions as Array<Record<string, unknown>> | undefined) ?? [];
  const blockHash = String(rawBlock.hash).toLowerCase();
  if (!Array.isArray(blockTxs) || String(blockTxs[txIndex]?.hash).toLowerCase() !== tx.hash ||
      !/^0x[0-9a-f]{64}$/.test(blockHash) || parentHead.number !== minedBlock - 1 ||
      parseHexQuantity(String(rawBlock.number)) !== BigInt(minedBlock) ||
      String(rawBlock.parentHash).toLowerCase() !== parentHead.hash ||
      (raw.blockHash !== undefined && String(raw.blockHash).toLowerCase() !== blockHash) ||
      tx.hash !== txHashLower) {
    throw new Error("historical victim block identity mismatch");
  }
  const blockGasLimit = parseHexQuantity(typeof rawBlock.gasLimit === "string" ? rawBlock.gasLimit : undefined);
  const blockTimestampQty = parseHexQuantity(typeof rawBlock.timestamp === "string" ? rawBlock.timestamp : undefined);
  const blockBaseFeeQty = parseHexQuantity(
    typeof rawBlock.baseFeePerGas === "string" ? rawBlock.baseFeePerGas : undefined,
  );
  const blockMiner =
    typeof rawBlock.miner === "string" && /^0x[0-9a-fA-F]{40}$/.test(rawBlock.miner)
      ? rawBlock.miner.toLowerCase()
      : undefined;
  const blockPrevRandao =
    typeof rawBlock.mixHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(rawBlock.mixHash)
      ? rawBlock.mixHash.toLowerCase()
      : undefined;
  const targetBlockOverrides = {
    ...(blockGasLimit !== null ? { gasLimit: blockGasLimit } : {}),
    ...(blockTimestampQty !== null ? { timestamp: Number(blockTimestampQty) } : {}),
    ...(blockBaseFeeQty !== null ? { baseFeePerGas: blockBaseFeeQty } : {}),
    ...(blockMiner ? { feeRecipient: blockMiner } : {}),
    ...(blockPrevRandao ? { prevRandao: blockPrevRandao } : {}),
  };
  if (skipReceipts) {
    return {
      tx,
      ...(rawSignedTx ? { rawSignedTx } : {}),
      minedBlock,
      txIndex,
      parentHead,
      blockPrefixTxs: [],
      targetBlockOverrides,
      prefixComplete: true,
      skippedRevertedPrefixTxs: 0,
      truncatedPrefixTxs: txIndex,
    };
  }
  const statusByHash = new Map<string, "0x0" | "0x1" | null>();
  const logsByHash = new Map<string, NonNullable<HistoricalPredecessor["receiptLogs"]>>();
  for (const r of receipts) {
    if (typeof r.transactionHash !== "string") continue;
    const hash = r.transactionHash.toLowerCase();
    const receiptIndex = Number(parseHexQuantity(String(r.transactionIndex)) ?? -1n);
    const valid = !statusByHash.has(hash) && String(r.blockHash).toLowerCase() === blockHash &&
      String(blockTxs[receiptIndex]?.hash).toLowerCase() === hash;
    if (valid && Array.isArray(r.logs)) logsByHash.set(hash, r.logs);
    statusByHash.set(hash, valid && (r.status === "0x0" || r.status === "0x1") ? r.status : null);
  }
  const maxPrefix = opts.maxBlockPrefixTxs ?? txIndex;
  if (!Number.isSafeInteger(maxPrefix) || maxPrefix < 0) throw new Error("invalid historical prefix limit");
  const prefix = blockTxs.slice(0, Math.min(txIndex, maxPrefix)).map((btx, index): HistoricalPredecessor => {
    const pending = pendingTxFromRpc(btx);
    const transactionIndex = Number(parseHexQuantity(String(btx.transactionIndex)) ?? -1n);
    // Never treat the generic pending decoder's defaults as mined evidence.
    const valid = transactionIndex === index && String(btx.blockHash).toLowerCase() === blockHash &&
      /^0x[0-9a-f]{64}$/.test(pending.hash) && /^0x[0-9a-f]{40}$/.test(pending.from) &&
      (btx.to === null || (pending.to !== null && /^0x[0-9a-f]{40}$/.test(pending.to))) &&
      typeof (btx.input ?? btx.data) === "string" && /^0x(?:[0-9a-f]{2})*$/i.test(pending.data) &&
      [btx.type, btx.nonce, btx.gas, btx.value, btx.gasPrice ?? btx.maxFeePerGas]
        .every(field => typeof field === "string" && parseHexQuantity(field) !== null);
    return { ...pending, transactionIndex, receiptStatus: valid ? statusByHash.get(pending.hash) ?? null : null,
      receiptLogs: logsByHash.get(pending.hash) };
  });
  return {
    tx,
    ...(rawSignedTx ? { rawSignedTx } : {}),
    minedBlock,
    txIndex,
    parentHead,
    blockPrefixTxs: prefix,
    targetBlockOverrides,
    prefixComplete: prefix.length === txIndex && prefix.every(p => p.receiptStatus !== null),
    skippedRevertedPrefixTxs: 0,
    truncatedPrefixTxs: txIndex - prefix.length,
  };
}

export function pendingTxFromRpc(
  raw: Record<string, unknown>,
  sourceOverride: BackrunPendingTxEvent["source"] = "historical-replay",
): BackrunPendingTxEvent {
  const str = (v: unknown, fallback: string) => (typeof v === "string" ? v : fallback);
  return {
    source: sourceOverride,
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
    ...(typeof raw.maxFeePerBlobGas === "string" ? { maxFeePerBlobGas: raw.maxFeePerBlobGas } : {}),
    ...(Array.isArray(raw.blobVersionedHashes) && raw.blobVersionedHashes.length > 0
      ? { blobVersionedHashes: raw.blobVersionedHashes as readonly string[] }
      : {}),
  };
}

/**
 * Shared dry-run-only Backrun replay channel assembler (R02/R03).
 * Consumes `resolveBackrunChannelConfig` from `ExecutionCore` so replay inherits exact
 * production `minNetProfitWei` (`SEARCHER_BACKRUN_MIN_NET_WEI`), channel `targetBlockSpan`,
 * and standing-guard checks while hard-locking `dryRun: true, allowLiveSubmission: false`.
 */
export type ReplayDryRunBackrunChannelKind = Extract<
  BackrunChannelKind,
  "builder" | "public-mempool" | "mev-blocker" | "servo" | "mev-share"
>;

export interface ReplayDryRunBackrunChannelHandle {
  readonly config: ResolvedBackrunChannelConfig;
  readonly executor?: BuilderBundleExecutor;
  readonly dryRunBundles: readonly Record<string, unknown>[];
  submitWave(
    wave: BackrunEvaluatedWave,
    victimRawSignedTx?: string,
    victimTxHashes?: readonly string[],
  ): Promise<{
    readonly mode: "dry-run" | "live";
    readonly accepted: boolean;
    readonly replacementUuid: string;
    readonly targetBlock: number;
    readonly rejectedReason?: string;
    readonly channel?: string;
  }>;
}

/**
 * Shared dry-run-only Backrun replay channel assembler (R02/R03).
 * Consumes `resolveBackrunChannelConfig` from `ExecutionCore` so replay inherits exact
 * production `minNetProfitWei` (`SEARCHER_BACKRUN_MIN_NET_WEI`), channel `targetBlockSpan`,
 * and standing-guard checks while hard-locking `dryRun: true, allowLiveSubmission: false`.
 */
export function createReplayDryRunBackrunChannel(input: {
  readonly channel: ReplayDryRunBackrunChannelKind;
  readonly env: NodeJS.ProcessEnv;
  readonly replayMode: ReplayExecutionMode | "diagnostic-override";
  readonly claimEnabled?: boolean;
  readonly recordedMinNetProfitWei?: bigint;
  readonly recordedTargetBlockSpan?: 1 | 2 | 3;
  readonly diagnosticOverrides?: {
    readonly minNetProfitWei?: bigint;
    readonly targetBlockSpan?: 1 | 2 | 3;
  };
  readonly shadowLogPath: string;
  readonly executorAddress?: string;
  readonly resolveEdgeForStandingGuard: (edgeId: string) => StandingGuardEdge | undefined;
  readonly onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}): ReplayDryRunBackrunChannelHandle {
  const config = resolveBackrunChannelConfig({
    channel: input.channel,
    env: input.env,
    replayMode: input.replayMode,
    claimEnabled: input.claimEnabled,
    recordedMinNetProfitWei: input.recordedMinNetProfitWei,
    recordedTargetBlockSpan: input.recordedTargetBlockSpan,
    diagnosticOverrides: input.diagnosticOverrides,
  });

  if (input.channel === "builder" || input.channel === "public-mempool") {
    const executor = new BuilderBundleExecutor({
      dryRun: true,
      allowLiveSubmission: false,
      targetBlockSpan: config.targetBlockSpan,
      minNetProfitWei: config.minNetProfitWei,
      shadowLogPath: input.shadowLogPath,
      resolveEdgeForStandingGuard: input.resolveEdgeForStandingGuard,
      onLog: input.onLog,
    });
    return Object.freeze({
      config,
      executor,
      get dryRunBundles() {
        return executor.dryRunBundles as unknown as readonly Record<string, unknown>[];
      },
      submitWave: (wave: BackrunEvaluatedWave, victimRawSignedTx?: string) =>
        executor.submitEvaluatedWave(wave, victimRawSignedTx),
    });
  }

  const recordedDryRunBundles: Record<string, unknown>[] = [];

  if (input.channel === "mev-blocker") {
    const executor = new MevBlockerExecutor({
      transport: {
        endpointUrl: DEFAULT_MEV_BLOCKER_WS_URL,
        sendBundleOverWs: async () => {
          throw new Error("dry-run forbids mev-blocker sendBundleOverWs");
        },
        cancelBundleOverWs: async () => false,
      },
      dryRun: true,
      allowLiveSubmission: false,
      targetBlockSpan: config.targetBlockSpan,
      minNetProfitWei: config.minNetProfitWei,
      shadowLogPath: input.shadowLogPath,
      resolveEdgeForStandingGuard: input.resolveEdgeForStandingGuard,
      onLog: input.onLog,
    });
    return Object.freeze({
      config,
      dryRunBundles: recordedDryRunBundles,
      submitWave: async (wave: BackrunEvaluatedWave) => {
        const res = await executor.submitEvaluatedWave(wave);
        if (res.accepted) {
          recordedDryRunBundles.push({
            ...res,
            channel: "mev-blocker",
            mode: "dry-run",
            accepted: true,
            expectedNetProfitWei: wave.expectedNetProfitWei.toString(),
          });
        }
        return { ...res, channel: "mev-blocker" };
      },
    });
  }

  if (input.channel === "mev-share") {
    const executor = new MevShareExecutor({
      dryRun: true,
      allowLiveSubmission: false,
      targetBlockSpan: config.targetBlockSpan,
      minNetProfitWei: config.minNetProfitWei,
      shadowLogPath: input.shadowLogPath,
      ...(input.executorAddress ? { executorAddress: input.executorAddress } : {}),
      resolveEdgeForStandingGuard: input.resolveEdgeForStandingGuard,
      onLog: input.onLog,
    });
    return Object.freeze({
      config,
      dryRunBundles: recordedDryRunBundles,
      submitWave: async (
        wave: BackrunEvaluatedWave,
        _victimRawSignedTx?: string,
        victimTxHashes?: readonly string[],
      ) => {
        const res = await executor.submitEvaluatedWave(wave, victimTxHashes);
        if (res.accepted) {
          recordedDryRunBundles.push({
            ...res,
            channel: "mev-share",
            mode: "dry-run",
            accepted: true,
            expectedNetProfitWei: wave.expectedNetProfitWei.toString(),
          });
        }
        return { ...res, channel: "mev-share" };
      },
    });
  }

  const executor = new ServoExecutor({
    transport: {
      endpointUrl: DEFAULT_SERVO_WS_URL,
      sendBundle: async () => {
        throw new Error("dry-run forbids servo sendBundle");
      },
    },
    dryRun: true,
    allowLiveSubmission: false,
    targetBlockSpan: config.targetBlockSpan,
    minNetProfitWei: config.minNetProfitWei,
    shadowLogPath: input.shadowLogPath,
    resolveEdgeForStandingGuard: input.resolveEdgeForStandingGuard,
    onLog: input.onLog,
  });
  return Object.freeze({
    config,
    dryRunBundles: recordedDryRunBundles,
    submitWave: async (
      wave: BackrunEvaluatedWave,
      _victimRawSignedTx?: string,
      victimTxHashes?: readonly string[],
    ) => {
      const sWave: BackrunEvaluatedWave =
        wave.victimSource === "public-atomic" ? wave : { ...wave, victimSource: "servo" };
      const res = await executor.submitEvaluatedWave(sWave, victimTxHashes);
      if (res.accepted) {
        recordedDryRunBundles.push({
          ...res,
          channel: "servo",
          mode: "dry-run",
          accepted: true,
          expectedNetProfitWei: wave.expectedNetProfitWei.toString(),
        });
      }
      return { ...res, channel: "servo" };
    },
  });
}
