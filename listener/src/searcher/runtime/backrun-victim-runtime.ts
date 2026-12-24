import { AsyncLocalStorage } from "node:async_hooks";
import { readPinnedWalletBalance } from "../../shared/pinned-wallet-balance.js";
import { ethers } from "ethers";
import {
  parseStateStreamR2LocalMode,
  parseStateStreamR3aLocalMode,
  StateStreamLocalR2Runner,
  type StateStreamR2LocalMode,
  type StateStreamR3aLocalMode,
} from "../simulator/r2-local.js";
import { ADDR } from "../../shared/constants/addresses.js";
import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import type { ReplayExecutionMode } from "./runtime-environment.js";
import type { BlockScanStateSnapshot } from "../blockscan-state-coordinator.js";
import {
  BackrunOverlayGraph,
  type NativeJointGraphSession,
  type OverlayEnumerateResult,
  type PublicOverlayQuote,
} from "../backrun/backrun-overlay-graph.js";
import type { ExecutionLegSessionHandle } from "../execution/execution-leg-policy.js";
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
  type BackrunEvaluationOutcome,
  type BackrunEvaluationReport,
  type BackrunRpcTransport,
  type HistoricalPredecessor,
  type HistoricalTargetHeader,
  type PublicBucketBOptions,
  type Round2ProbeMeasurement,
} from "../backrun/victim-evaluator.js";
import { classifyVictimLogs, type ObservedLogLike, type VictimLogImpact } from "../backrun/victim-touch.js";
import type {
  BuilderStateStreamKeepaliveEvent,
  BuilderStateStreamSnapshot,
} from "../orderflow/builder-state-stream-source.js";
import { PinnedRethQuoteBackend } from "../pinned-reth-quote-backend.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { buildSqlRuntimeRefreshBindings } from "../sql-edge-live-producer.js";
import { collectActiveSqlTouchEdgeIds } from "../sql-live-intake.js";
import { buildStateStreamStandbyEdgesByPoolAddress } from "../sql-pool-leg-resolver.js";
import {
  computeStateDiffDigest,
  isPrecompileOrZeroAddress,
  normalizeStateDiffWord,
  type SanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";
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
  /** Optional explicit override for Stage 2 State-Stream local R2 mode (`off|shadow|on`). */
  readonly stateStreamR2LocalMode?: StateStreamR2LocalMode;
  /** Optional explicit override for Step 3 State-Stream local R3a mode (`off|shadow|on`). */
  readonly stateStreamR3aLocalMode?: StateStreamR3aLocalMode;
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
  readonly funnel: {
    readonly originalImpacted: number;
    readonly cacheHits: number;
    readonly witnessHits: number;
    readonly dirtyProbes: number;
  };
}

export const CHAIN_SLOT_SENTINEL = "<chain>";

export interface SlotReadWitness {
  readonly feeRecipient: string;
  readonly slots: readonly (readonly [string, string])[];
  readonly values: readonly string[];
  readonly touchedAccounts?: readonly string[];
}

const CANONICAL_LOWER_ADDR_RE = /^0x[0-9a-f]{40}$/;
const CANONICAL_LOWER_WORD_RE = /^0x[0-9a-f]{64}$/;

const frozenStateDiffLookupCache = new WeakMap<
  SanitizedStateDiffOverrides,
  true | ReadonlyMap<string, ReadonlyMap<string, string>>
>();

function normalizeWitnessAddr(addr: string): string {
  return CANONICAL_LOWER_ADDR_RE.test(addr) ? addr : addr.toLowerCase();
}

function normalizeWitnessWord(word: string): string {
  if (CANONICAL_LOWER_WORD_RE.test(word)) return word;
  return normalizeStateDiffWord(word) ?? word.toLowerCase();
}

function getFrozenStateDiffLookupMode(
  mergedStateDiff: SanitizedStateDiffOverrides,
): true | ReadonlyMap<string, ReadonlyMap<string, string>> | null {
  if (!Object.isFrozen(mergedStateDiff)) return null;
  const cached = frozenStateDiffLookupCache.get(mergedStateDiff);
  if (cached !== undefined) return cached;

  let allCanonical = true;
  for (const [addr, slots] of Object.entries(mergedStateDiff)) {
    if (!Object.isFrozen(slots)) return null;
    if (addr !== addr.toLowerCase()) {
      allCanonical = false;
    }
    for (const [slot, val] of Object.entries(slots)) {
      if (typeof val !== "string" || !slot.startsWith("0x")) {
        allCanonical = false;
        continue;
      }
      if (slot !== normalizeWitnessWord(slot) || val !== normalizeWitnessWord(val)) {
        allCanonical = false;
      }
    }
  }
  if (allCanonical) {
    frozenStateDiffLookupCache.set(mergedStateDiff, true);
    return true;
  }
  const normalized = new Map<string, Map<string, string>>();
  for (const [addr, slots] of Object.entries(mergedStateDiff)) {
    const aLower = addr.toLowerCase();
    let slotMap = normalized.get(aLower);
    if (!slotMap) {
      slotMap = new Map<string, string>();
      normalized.set(aLower, slotMap);
    }
    for (const [slot, val] of Object.entries(slots)) {
      if (typeof val !== "string" || !slot.startsWith("0x")) continue;
      slotMap.set(normalizeWitnessWord(slot), normalizeWitnessWord(val));
    }
  }
  frozenStateDiffLookupCache.set(mergedStateDiff, normalized);
  return normalized;
}

export function readMergedStateDiffSlot(
  mergedStateDiff: SanitizedStateDiffOverrides,
  addrLower: string,
  slotLower: string,
): string {
  const normAddr = normalizeWitnessAddr(addrLower);
  const normSlot = normalizeWitnessWord(slotLower);
  const frozenMode = getFrozenStateDiffLookupMode(mergedStateDiff);
  if (frozenMode === true) {
    if (!Object.hasOwn(mergedStateDiff, normAddr)) return CHAIN_SLOT_SENTINEL;
    const slots = mergedStateDiff[normAddr]!;
    if (!Object.hasOwn(slots, normSlot)) return CHAIN_SLOT_SENTINEL;
    return slots[normSlot]!;
  }
  if (frozenMode !== null) {
    return frozenMode.get(normAddr)?.get(normSlot) ?? CHAIN_SLOT_SENTINEL;
  }
  if (Object.hasOwn(mergedStateDiff, normAddr)) {
    const slots = mergedStateDiff[normAddr]!;
    if (Object.hasOwn(slots, normSlot) && typeof slots[normSlot] === "string") {
      return normalizeWitnessWord(slots[normSlot]!);
    }
    for (const [k, v] of Object.entries(slots)) {
      if (typeof v !== "string" || !k.startsWith("0x")) continue;
      if (normalizeWitnessWord(k) === normSlot) {
        return normalizeWitnessWord(v);
      }
    }
  }
  for (const [addr, slots] of Object.entries(mergedStateDiff)) {
    if (addr.toLowerCase() !== normAddr) continue;
    if (Object.hasOwn(slots, normSlot) && typeof slots[normSlot] === "string") {
      return normalizeWitnessWord(slots[normSlot]!);
    }
    for (const [k, v] of Object.entries(slots)) {
      if (typeof v !== "string" || !k.startsWith("0x")) continue;
      if (normalizeWitnessWord(k) === normSlot) {
        return normalizeWitnessWord(v);
      }
    }
  }
  return CHAIN_SLOT_SENTINEL;
}

const HEX_STORAGE_SLOT_KEY_RE = /^0x[0-9a-f]{1,64}$/i;

function accountEntryHasNonStorageOverride(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const rec = entry as Record<string, unknown>;
  for (const [k, v] of Object.entries(rec)) {
    if (
      k === "balance" ||
      k === "nonce" ||
      k === "code" ||
      k === "state" ||
      k === "stateClear" ||
      k === "state_clear"
    ) {
      if (v !== undefined && v !== false) return true;
      continue;
    }
    if (!HEX_STORAGE_SLOT_KEY_RE.test(k) || typeof v !== "string") {
      return true;
    }
  }
  return false;
}

function snapshotHasNonStorageOverrideForAccount(
  mergedStateDiff: SanitizedStateDiffOverrides,
  addrLower: string,
): boolean {
  const normAddr = normalizeWitnessAddr(addrLower);
  if (Object.hasOwn(mergedStateDiff, normAddr)) {
    if (accountEntryHasNonStorageOverride(mergedStateDiff[normAddr])) return true;
  }
  for (const [addr, entry] of Object.entries(mergedStateDiff)) {
    if (addr.toLowerCase() !== normAddr) continue;
    if (accountEntryHasNonStorageOverride(entry)) return true;
  }
  return false;
}

export function witnessMatchesSnapshot(
  witness: SlotReadWitness | undefined,
  mergedStateDiff: SanitizedStateDiffOverrides,
  feeRecipient: string,
): boolean {
  if (!witness || witness.slots.length === 0 || witness.slots.length !== witness.values.length) {
    return false;
  }
  if (witness.feeRecipient !== feeRecipient.toLowerCase()) {
    return false;
  }
  if (witness.touchedAccounts && witness.touchedAccounts.length > 0) {
    for (let i = 0; i < witness.touchedAccounts.length; i++) {
      if (snapshotHasNonStorageOverrideForAccount(mergedStateDiff, witness.touchedAccounts[i]!)) {
        return false;
      }
    }
  }
  for (let i = 0; i < witness.slots.length; i++) {
    const [addrLower, slotLower] = witness.slots[i]!;
    if (snapshotHasNonStorageOverrideForAccount(mergedStateDiff, addrLower)) {
      return false;
    }
    if (readMergedStateDiffSlot(mergedStateDiff, addrLower, slotLower) !== witness.values[i]) {
      return false;
    }
  }
  return true;
}

function buildSlotReadWitness(
  rawSlots: readonly (readonly [string, string])[] | undefined,
  mergedStateDiff: SanitizedStateDiffOverrides,
  feeRecipientLower: string,
  rawTouchedAccounts?: readonly string[],
): SlotReadWitness | undefined {
  if (!rawSlots || rawSlots.length === 0) return undefined;
  const seen = new Set<string>();
  const slots: Array<readonly [string, string]> = [];
  const values: string[] = [];
  for (let i = 0; i < rawSlots.length; i++) {
    const pair = rawSlots[i];
    if (
      !pair ||
      typeof pair[0] !== "string" ||
      typeof pair[1] !== "string" ||
      pair[0].length === 0 ||
      pair[1].length === 0
    ) {
      return undefined;
    }
    const addrLower = normalizeWitnessAddr(pair[0]);
    const slotLower = normalizeWitnessWord(pair[1]);
    const key = `${addrLower}|${slotLower}`;
    if (seen.has(key)) continue;
    seen.add(key);
    slots.push(Object.freeze([addrLower, slotLower] as const));
    values.push(readMergedStateDiffSlot(mergedStateDiff, addrLower, slotLower));
  }
  if (slots.length === 0) return undefined;
  let touchedAccounts: readonly string[] | undefined;
  if (Array.isArray(rawTouchedAccounts) && rawTouchedAccounts.length > 0) {
    const seenAccts = new Set<string>();
    const accts: string[] = [];
    for (let i = 0; i < rawTouchedAccounts.length; i++) {
      const raw = rawTouchedAccounts[i];
      if (typeof raw !== "string" || raw.length === 0) continue;
      const norm = normalizeWitnessAddr(raw);
      if (seenAccts.has(norm)) continue;
      seenAccts.add(norm);
      accts.push(norm);
    }
    if (accts.length > 0) {
      touchedAccounts = Object.freeze(accts);
    }
  }
  return Object.freeze({
    feeRecipient: feeRecipientLower,
    slots: Object.freeze(slots),
    values: Object.freeze(values),
    ...(touchedAccounts ? { touchedAccounts } : {}),
  });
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
export type PropAmmBlockQuoteCacheEntry =
  | {
      readonly depDigest: string;
      readonly status: "quoted";
      readonly quote: BackrunPostVictimEdgeQuote;
      readonly witness?: SlotReadWitness;
    }
  | {
      readonly depDigest: string;
      readonly status: "failed";
      readonly witness?: SlotReadWitness;
    };

export class PropAmmBlockQuoteCache {
  private currentScopeKey = "";
  private cacheEpoch = 0;
  private readonly measuredByEdgeId = new Map<string, PropAmmBlockQuoteCacheEntry>();
  private readonly everActiveEdgeIds = new Set<string>();
  private readonly everPricedEdgeIds = new Set<string>();
  private lastVenueKeysByEdgeId: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  private publishedOverlay: PropAmmPublishedOverlay | null = null;

  public cacheHits = 0;
  public witnessCacheHits = 0;
  public cacheDirtyProbes = 0;
  public cacheInvalidations = 0;
  public unwitnessedFallbacks = 0;
  public keepaliveRenewals = 0;

  stats(): PropAmmQuoteCacheStats {
    return Object.freeze({
      witnessCacheHits: this.witnessCacheHits,
      cacheHits: this.cacheHits,
      dirtyProbes: this.cacheDirtyProbes,
      invalidations: this.cacheInvalidations,
      unwitnessedFallbacks: this.unwitnessedFallbacks,
      keepaliveRenewals: this.keepaliveRenewals,
      cachedEdges: this.measuredByEdgeId.size,
    });
  }

  clear(): void {
    this.cacheEpoch++;
    this.currentScopeKey = "";
    this.measuredByEdgeId.clear();
    this.everActiveEdgeIds.clear();
    this.everPricedEdgeIds.clear();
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
      head.timestamp,
      head.baseFeePerGas !== undefined ? head.baseFeePerGas.toString() : "none",
      effectiveTargetBlock,
      snapshot.targetSlot ?? "none",
      graphGeneration,
      snapshot.feeRecipient ?? "none",
    ].join("|");

    if (scopeKey !== this.currentScopeKey) {
      if (this.currentScopeKey !== "") {
        this.cacheInvalidations++;
      }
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
        disabledRaw.add(eid);
      }
    }

    // A storage writer need not price the address it writes. Keep these two indexes separate.
    const pricedOwners = new Map<string, Set<string>>();
    const diffWriters = new Map<string, Set<string>>();
    const add = (index: Map<string, Set<string>>, id: string, value: string) => {
      let values = index.get(id);
      if (!values) index.set(id, (values = new Set()));
      values.add(value);
    };
    const venueDigests = new Map<string, string>();
    for (const v of snapshot.venues) {
      venueDigests.set(v.venueKey, v.inputDigest);
      for (const addr of v.pricedAddresses) add(pricedOwners, addr, v.venueKey);
      for (const addr of v.stateDiffAddresses) add(diffWriters, addr, v.venueKey);
    }

    const dependencies = new Map<string, Set<string>>();
    const venueKeysByEdge = new Map<string, Set<string>>();
    const pricedEdges = new Set<string>();
    const diffEdgeOrder: string[] = [];

    for (const pAddr of snapshot.pricedAddresses) {
      const res = input.resolveEdgesForAddresses([pAddr], { excludeFallbackOnly: true });
      if (res.skippedBlockMismatch) return { status: "block_mismatch" };
      // Direct writes to the priced contract can affect the probe regardless of who wrote them.
      const slots = snapshot.mergedStateDiff[pAddr];
      const directDigest = slots && computeStateDiffDigest({ [pAddr]: slots });
      for (const eid of res.edgeIds) {
        pricedEdges.add(eid);
        if (directDigest) add(dependencies, eid, `pool:${pAddr}:${directDigest}`);
        // inputDigest covers this owner's slots, even on contracts shared with other makers.
        for (const vk of pricedOwners.get(pAddr) ?? []) {
          add(venueKeysByEdge, eid, vk);
          add(dependencies, eid, `venue:${vk}:${venueDigests.get(vk)}`);
        }
      }
    }

    const activeCandidateSet = new Set(pricedEdges);
    for (const dAddr of snapshot.stateDiffAddresses) {
      const res = input.resolveEdgesForAddresses([dAddr], { excludeFallbackOnly: true });
      if (res.skippedBlockMismatch) return { status: "block_mismatch" };
      let digest: string | undefined;
      for (const eid of res.edgeIds) {
        // A shared writer cannot take over a priced edge, even after its owner withdraws.
        if (pricedEdges.has(eid) || this.everPricedEdgeIds.has(eid)) continue;
        if (!activeCandidateSet.has(eid)) {
          activeCandidateSet.add(eid);
          diffEdgeOrder.push(eid);
        }
        for (const vk of diffWriters.get(dAddr) ?? []) add(venueKeysByEdge, eid, vk);
        const slots = snapshot.mergedStateDiff[dAddr];
        if (slots) {
          digest ??= computeStateDiffDigest({ [dAddr]: slots });
          add(dependencies, eid, `diff:${dAddr}:${digest}`);
        }
      }
    }
    for (const eid of pricedEdges) this.everPricedEdgeIds.add(eid);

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

    let conflictingExpanded: ReadonlySet<string> | null = null;
    if (snapshot.conflictingAddresses.length > 0) {
      const confRes = input.resolveEdgesForAddresses(snapshot.conflictingAddresses, {
        excludeFallbackOnly: false,
      });
      if (confRes.skippedBlockMismatch) return { status: "block_mismatch" };
      conflictingExpanded = input.expandRelatedEdgeIds(confRes.edgeIds);
    }

    const depDigestByEdgeId = new Map<string, string>();
    const preCachedQuotes: BackrunPostVictimEdgeQuote[] = [];
    const dirtyPricedEdgeIds: string[] = [];
    const dirtyStateDiffEdgeIds: string[] = [];
    const feeRecipientKey = (snapshot.feeRecipient ?? "none").toLowerCase();
    let frameOriginalImpacted = 0;
    let frameCacheHits = 0;
    let frameWitnessHits = 0;
    let frameDirtyProbes = 0;

    const classifyCandidate = (eid: string, isPriced: boolean): void => {
      frameOriginalImpacted++;
      if (conflictingExpanded?.has(eid)) {
        this.measuredByEdgeId.delete(eid);
        disabledRaw.add(eid);
        return;
      }
      if (disabledRaw.has(eid)) {
        // A withdrawal on shared storage can also resolve to unaffected priced edges.
        // Their owner digest below decides reuse. Diff-only edges must be measured again.
        if (!isPriced) this.measuredByEdgeId.delete(eid);
        disabledRaw.delete(eid);
      }
      const deps = dependencies.get(eid);
      const depParts =
        deps && deps.size > 0
          ? [...deps].sort().join(",")
          : `full:${snapshot.stateDiffDigest}`;
      const depDigest = `${eid}|${snapshot.feeRecipient ?? "none"}|${depParts}`;
      depDigestByEdgeId.set(eid, depDigest);

      const prior = this.measuredByEdgeId.get(eid);
      if (prior) {
        if (prior.status === "failed") {
          // Deterministic Revert 3-guard + G4 anti-poisoning: failed entries NEVER reuse via depDigest;
          // they require a non-empty slot witness AND explicit touchedAccounts with zero non-storage overrides.
          if (
            prior.witness &&
            prior.witness.slots.length > 0 &&
            prior.witness.touchedAccounts &&
            prior.witness.touchedAccounts.length > 0 &&
            witnessMatchesSnapshot(prior.witness, snapshot.mergedStateDiff, feeRecipientKey)
          ) {
            this.cacheHits++;
            frameCacheHits++;
            if (prior.depDigest !== depDigest) {
              this.witnessCacheHits++;
              frameWitnessHits++;
            }
            disabledRaw.add(eid);
            return;
          }
        } else if (prior.witness && prior.witness.slots.length > 0) {
          if (witnessMatchesSnapshot(prior.witness, snapshot.mergedStateDiff, feeRecipientKey)) {
            this.cacheHits++;
            frameCacheHits++;
            if (prior.depDigest !== depDigest) {
              this.witnessCacheHits++;
              frameWitnessHits++;
            }
            preCachedQuotes.push(prior.quote);
            return;
          }
        } else if (prior.depDigest === depDigest) {
          this.cacheHits++;
          frameCacheHits++;
          preCachedQuotes.push(prior.quote);
          return;
        }
      }
      this.cacheDirtyProbes++;
      frameDirtyProbes++;
      if (isPriced) dirtyPricedEdgeIds.push(eid);
      else dirtyStateDiffEdgeIds.push(eid);
    };

    for (const eid of pricedEdges) classifyCandidate(eid, true);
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
      funnel: Object.freeze({
        originalImpacted: frameOriginalImpacted,
        cacheHits: frameCacheHits,
        witnessHits: frameWitnessHits,
        dirtyProbes: frameDirtyProbes,
      }),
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

    const unwitnessedSet = new Set(measured.unwitnessedEdgeIds ?? []);
    const feeRecipientKey = (plan.snapshot.feeRecipient ?? "none").toLowerCase();
    for (const eid of measured.attemptedEdgeIds) {
      const depDigest = plan.depDigestByEdgeId.get(eid);
      if (!depDigest) continue;
      const q = quoteById.get(eid);
      if (q) {
        const witness = unwitnessedSet.has(eid)
          ? undefined
          : buildSlotReadWitness(
              measured.witnessedSlotsByEdgeId?.get(eid),
              plan.snapshot.mergedStateDiff,
              feeRecipientKey,
              measured.touchedAccountsByEdgeId?.get(eid),
            );
        if (!witness) {
          this.unwitnessedFallbacks++;
        }
        this.measuredByEdgeId.set(
          eid,
          witness
            ? { depDigest, status: "quoted", quote: q, witness }
            : { depDigest, status: "quoted", quote: q },
        );
      } else {
        // Deterministic Revert 3-guard + G4 anti-poisoning:
        // 1) Strictly verified deterministic Revert (`failureKind === "revert"` + explicit `revertWitnessEligible`)
        //    — NEVER `zero_out`, nearGasCap, Halt/OOG, timeout, MDBX error, or compile_null;
        // 2) `!unwitnessedAccountRead && witnessedSlots.length > 0`;
        // 3) Explicit non-empty `touchedAccounts` recorded for non-storage override invalidation.
        const failureKind = measured.failureKindByEdgeId?.get(eid);
        const revertEligible =
          measured.revertWitnessEligibleEdgeIds === undefined ||
          measured.revertWitnessEligibleEdgeIds.has(eid);
        const touchedAccts = measured.touchedAccountsByEdgeId?.get(eid);
        const witness =
          failureKind === "revert" &&
          revertEligible &&
          !unwitnessedSet.has(eid) &&
          Array.isArray(touchedAccts) &&
          touchedAccts.length > 0
            ? buildSlotReadWitness(
                measured.witnessedSlotsByEdgeId?.get(eid),
                plan.snapshot.mergedStateDiff,
                feeRecipientKey,
                touchedAccts,
              )
            : undefined;
        if (witness && witness.touchedAccounts && witness.touchedAccounts.length > 0) {
          this.measuredByEdgeId.set(eid, { depDigest, status: "failed", witness });
        } else {
          this.measuredByEdgeId.delete(eid);
        }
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
      const isValidQuoted =
        entry !== undefined &&
        entry.status === "quoted" &&
        (entry.witness && entry.witness.slots.length > 0
          ? witnessMatchesSnapshot(entry.witness, plan.snapshot.mergedStateDiff, feeRecipientKey)
          : entry.depDigest === expectedDigest);
      if (isValidQuoted) {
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

export type StateStreamSnapshotEvaluationReport = BackrunEvaluationReport & {
  readonly shortCircuitedEmptyFrame?: boolean;
  readonly r2WitnessFunnel?: StateStreamR2WitnessFunnel;
  readonly enumBreakdown?: StateStreamEnumBreakdown;
};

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
  /** Evaluates a 0-victim builder state-stream update (`prefixCalls = []`, `stateDiff` overlay). */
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
  /** Evaluates a full `BuilderStateStreamSnapshot` using the runtime's same-block incremental R2 cache. */
  evaluateStateStreamSnapshot(input: {
    readonly snapshot: BuilderStateStreamSnapshot;
    readonly head?: BackrunBlockHeader;
    readonly evalBudgetMs?: number;
    readonly maxProbeEdges?: number;
    readonly incumbentRouteEdgeIds?: readonly string[];
    readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
    readonly signal?: AbortSignal;
  }): Promise<StateStreamSnapshotEvaluationReport>;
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
  readonly localR2Runner?: StateStreamLocalR2Runner;
  getPropAmmCacheForStream(streamName: string): PropAmmBlockQuoteCache;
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
  const r2LocalMode: StateStreamR2LocalMode =
    options.stateStreamR2LocalMode ??
    parseStateStreamR2LocalMode(process.env.SEARCHER_STATE_STREAM_R2_LOCAL);
  const r3aLocalMode: StateStreamR3aLocalMode =
    options.stateStreamR3aLocalMode ??
    parseStateStreamR3aLocalMode(process.env.SEARCHER_STATE_STREAM_R3A_LOCAL);
  const localR2Runner =
    r2LocalMode !== "off" || r3aLocalMode !== "off"
      ? new StateStreamLocalR2Runner({
          mode: r2LocalMode,
          r3aMode: r3aLocalMode,
          rpcUrl: replay?.simulatorUrl ?? options.rpcUrl,
          staticHotAddresses: [ownerAddress, executorAddress],
          onLog: log,
        })
      : undefined;
  if (localR2Runner) {
    simulator.setLocalR2Runner(localR2Runner);
    log(
      `state-stream local r2/r3a enabled r2=${r2LocalMode} r3a=${r3aLocalMode} inproc=${localR2Runner.isInProcess} maxThreads=${localR2Runner.maxThreads}`,
    );
  }

  const graph = new BackrunOverlayGraph({
    hopTokensPerStep: 0,
    ...(options.graphSessionFactory ? { sessionFactory: options.graphSessionFactory } : {}),
  });
  const stateStreamEnumContext = new AsyncLocalStorage<{ lastEnumResult?: OverlayEnumerateResult }>();
  const unsubscribeEnumObserver = graph.onEnumerateComplete((enumRes) => {
    const store = stateStreamEnumContext.getStore();
    if (store) store.lastEnumResult = enumRes;
  });
  const normalizeStreamCacheKey = (streamName?: string): string =>
    streamName && streamName.trim() ? streamName.trim().toLowerCase() : "bombora";
  const propAmmCachesByStream = new Map<string, PropAmmBlockQuoteCache>();
  interface ConvergedStateStreamSnapshot {
    readonly headHash: string;
    readonly graphGeneration: number;
    readonly targetBlock: number;
    readonly feeRecipient: string;
    readonly stateDiffDigest: string;
    readonly activeEdgeIdsKey: string;
    readonly disabledEdgeIdsKey: string;
    readonly outcome: BackrunEvaluationOutcome;
  }
  const CONVERGED_SHORT_CIRCUIT_OUTCOMES = new Set<string>([
    "no_impacted_pools",
    "no_probeable_edges",
    "no_overlay_cycles",
    "no_profitable_cycle",
    "no_profitable_amount",
    "final_verification_failed",
    "net_profit_below_threshold",
    "evaluated",
  ]);
  const NON_CONVERGED_OUTCOMES = new Set<string>([
    "deadline_or_aborted",
    "rpc_error",
    "budget_exhausted",
    "error",
    "stale_head",
    "head_not_ready",
    "prefix_incomplete",
    "prefix_diverged",
  ]);
  const lastConvergedSnapshotByStream = new Map<string, ConvergedStateStreamSnapshot>();
  const streamClearEpochByStream = new Map<string, number>();
  let globalClearEpoch = 0;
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

  const refreshAuthority = async (source: CanonicalSource): Promise<void> => {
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
      for (const id of allKnownPropAmmEdgeIds) {
        if (directFastIds.has(id) || Boolean(isCachedStaticTopologyEdge?.(id))) {
          prewarmSeedIds.add(id);
        }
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
          await nextLegs.prepareEdges(prewarmCandidates);
        } catch (error) {
          log(
            `execution leg prewarm partial failure block=${source.number}: ` +
              `${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    const prewarmMs = performance.now() - prewarmStartMs;

    legSessions = nextLegs;
    fundingSession = nextFunding;
    fundingBackend = nextBackend;
    authoritySource = source;
    supportedFundingTokens = supported;
    graph.setDefaultFundingTokens(supported);
    schedulePrewarm();
    compiler.clearCaches();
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
  const touchObservedStreamToken = (tok: string): void => {
    if (tok === ADDR.WETH.toLowerCase()) return;
    if (observedStateStreamHubTokens.has(tok)) {
      if (observedStateStreamHubTokens.size >= MAX_OBSERVED_STREAM_HUB_TOKENS) {
        observedStateStreamHubTokens.delete(tok);
        observedStateStreamHubTokens.add(tok);
      }
      return;
    }
    while (observedStateStreamHubTokens.size >= MAX_OBSERVED_STREAM_HUB_TOKENS) {
      const oldest = observedStateStreamHubTokens.values().next();
      if (oldest.done) break;
      observedStateStreamHubTokens.delete(oldest.value);
    }
    observedStateStreamHubTokens.add(tok);
  };

  // Endpoint-spread seeds for hub tokens are rebuilt once per pricing change on
  // the block path, so the first victim of a block does not pay the hub scan.
  let prewarmInFlight: Promise<unknown> | undefined;
  let prewarmAgain = false;
  const triggerClosurePrewarmForHead = (targetHead: BackrunBlockHeader | undefined): void => {
    if (stopped || !graph.ready) return;
    const maxBaseHops = Math.max(1, Math.min(5, Math.trunc((runtime.enumerationMaxHops ?? 4) - 1)));
    const closurePrewarmOpts = {
      ...(observedStateStreamHubTokens.size > 0 ? { extraHubTokens: observedStateStreamHubTokens } : {}),
      allowProtocolRepeats: true,
      maxBaseHops,
    };
    if (!localR2Runner || !targetHead) {
      // Trigger non-blocking off-thread closure prebuild immediately after block/graph pricing
      // updates even when localR2Runner is disabled or head header fetch is still pending!
      void graph.prewarmClosureAsync(closurePrewarmOpts).catch(() => {});
      return;
    }
    void (async () => {
      const obsHeader: BlockScanObservedHeader = {
        number: targetHead.number,
        hash: targetHead.hash,
        parentHash: targetHead.parentHash,
        timestamp: targetHead.timestamp,
        baseFeePerGas: targetHead.baseFeePerGas,
        gasLimit: targetHead.gasLimit,
        gasUsed: targetHead.gasUsed,
        transactionHashes: [],
      };
      const orderedFundingAssets =
        supportedFundingTokens.length > 0
          ? [...new Set([...supportedFundingTokens, ...fundingAssets])]
          : fundingAssets;
      // Start local R2/R3a base-block prewarming IMMEDIATELY at t=0ms of the new block concurrently
      // with the off-thread frozen closure rebuild (never stalling hot-slot prewarm behind closure).
      const coreClosureAddresses = collectClosurePrewarmAddresses({
        graph,
        fundingAssets: orderedFundingAssets,
        fundingSession,
        executorAddress,
        ownerAddress,
        maxCorePools: 80,
      });
      await Promise.all([
        graph.prewarmClosureAsync(closurePrewarmOpts).catch(() => {}),
        localR2Runner.prewarmBaseBlock({
          header: obsHeader,
          coreClosureAddresses,
        }),
      ]);
    })().catch((err) => {
      log(
        `state-stream local r2/r3a prewarmBaseBlock error block=${targetHead.number}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    });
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
            graph.lastEndpointPrewarmMs > 0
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
      globalClearEpoch++;
      lastConvergedSnapshotByStream.clear();
      for (const cache of propAmmCachesByStream.values()) {
        cache.clear();
      }
      if (localR2Runner) {
        if (graph.ready) {
          triggerClosurePrewarmForHead(resolvedHead);
        } else {
          void localR2Runner
            .setBlock({
              header: {
                number: resolvedHead.number,
                hash: resolvedHead.hash,
                parentHash: resolvedHead.parentHash,
                timestamp: resolvedHead.timestamp,
                baseFeePerGas: resolvedHead.baseFeePerGas,
                gasLimit: resolvedHead.gasLimit,
                gasUsed: resolvedHead.gasUsed,
                transactionHashes: [],
              },
            })
            .catch((err) => {
              log(`state-stream local r2 setBlock error: ${err instanceof Error ? err.message : String(err)}`);
            });
        }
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
    const started = performance.now();
    const result = graph.applyPricing(snapshot);
    const projectionMs = performance.now() - started;
    if (result.mode === "initial" || result.mode === "rebuild") {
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
      source.number < authoritySource.number ||
      (source.number === authoritySource.number &&
        source.hash.toLowerCase() !== authoritySource.hash.toLowerCase());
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
      lastConvergedSnapshotByStream.clear();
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

  return {
    graph,
    rpc,
    propAmmCache,
    ...(localR2Runner ? { localR2Runner } : {}),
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
    async evaluateStateStreamSnapshot(input) {
      const evalHead = input.head ?? head;
      if (!evalHead) throw new Error("backrun overlay has no published head yet");
      if (authorityRefreshInFlight && !fundingSession) await authorityRefreshInFlight;
      const startedAt = performance.now();
      const targetBlock = evalHead.number + 1;
      const evalTxHash = ethers.id(
        `state-stream:${input.snapshot.streamName}:${targetBlock}:${input.snapshot.seq}`,
      );
      const streamKey = normalizeStreamCacheKey(input.snapshot.streamName);
      const headHashLower = evalHead.hash.toLowerCase();
      const startGraphGen = graph.currentSourceGeneration;
      const feeRecipientLower = (input.snapshot.feeRecipient ?? "").toLowerCase();
      const currentStateDiffDigest = input.snapshot.stateDiffDigest;
      const streamCache = getOrCreatePropAmmCache(input.snapshot.streamName);
      const prepared = streamCache.prepareSnapshot({
        snapshot: input.snapshot,
        head: evalHead,
        graphGeneration: startGraphGen,
        expandRelatedEdgeIds: (ids) => graph.expandRelatedEdgeIds(ids, { includeExecutionResources: false }),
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
        lastConvergedSnapshotByStream.delete(streamKey);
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
          (ids) => graph.expandRelatedEdgeIds(ids, { includeExecutionResources: false }),
        );
        return {
          victimTxHash: evalTxHash,
          outcome: "no_impacted_pools",
          targetBlock,
          timingsMs: { total: performance.now() - startedAt, round1: 0 },
          r2WitnessFunnel: Object.freeze({
            originalImpacted: prepared.funnel.originalImpacted,
            cacheHits: prepared.funnel.cacheHits,
            witnessHits: prepared.funnel.witnessHits,
            dirtyProbes: prepared.funnel.dirtyProbes,
            cappedEdges: 0,
            unwitnessedEdges: 0,
          }),
        };
      }

      // Promote all actively observed live State-Stream PropAMM endpoints into `priorityClosureHubTokens`
      // so Frozen Closure hits on 100% of live State-Stream frames (~43 real maker tokens < 64 hub cap).
      const recordLiveStreamEdges = (edgeIds: Iterable<string>): void => {
        for (const eid of edgeIds) {
          const e = graph.getEdge(eid);
          if (!e || !e.conversion) continue;
          touchObservedStreamToken(e.tokenIn);
          touchObservedStreamToken(e.tokenOut);
        }
      };
      recordLiveStreamEdges(prepared.dirtyPricedEdgeIds);
      recordLiveStreamEdges(prepared.dirtyStateDiffEdgeIds);
      for (const q of prepared.preCachedQuotes) {
        const e = graph.getEdge(q.edgeId);
        if (e && e.conversion) {
          touchObservedStreamToken(e.tokenIn);
          touchObservedStreamToken(e.tokenOut);
        }
      }
      if (observedStateStreamHubTokens.size > 0) {
        const newlyAddedHubs = graph.registerPriorityClosureHubTokens(observedStateStreamHubTokens);
        if (newlyAddedHubs > 0 && graph.supportsNativeFrozenClosure) {
          const maxBaseHops = Math.max(1, Math.min(5, Math.trunc((runtime.enumerationMaxHops ?? 4) - 1)));
          void graph
            .prewarmClosureAsync({
              extraHubTokens: observedStateStreamHubTokens,
              allowProtocolRepeats: true,
              maxBaseHops,
            })
            .catch(() => {});
        }
      }

      const currentActiveEdgeIdsKey = prepared.preCachedQuotes
        .map((q) => q.edgeId)
        .sort()
        .join(",");
      const currentDisabledEdgeIdsKey = [...prepared.disabledEdgeIds].sort().join(",");

      // P0-5: Strict sound empty-frame short-circuit. Only fires when 0 edges are dirty AND
      // head/generation/targetBlock/feeRecipient, full mergedStateDiff digest, active edge set,
      // and disabled edge set are all identical to the last cleanly converged evaluation.
      if (
        prepared.dirtyPricedEdgeIds.length === 0 &&
        prepared.dirtyStateDiffEdgeIds.length === 0
      ) {
        const prevConverged = lastConvergedSnapshotByStream.get(streamKey);
        if (
          prevConverged &&
          prevConverged.headHash === headHashLower &&
          prevConverged.graphGeneration === startGraphGen &&
          prevConverged.targetBlock === targetBlock &&
          prevConverged.feeRecipient === feeRecipientLower &&
          prevConverged.stateDiffDigest === currentStateDiffDigest &&
          prevConverged.activeEdgeIdsKey === currentActiveEdgeIdsKey &&
          prevConverged.disabledEdgeIdsKey === currentDisabledEdgeIdsKey
        ) {
          streamCache.commitMeasurement(
            prepared,
            { quotes: [], attemptedEdgeIds: [], failedEdgeIds: [], deferredEdgeIds: [], cappedEdgeIds: [], round2Ms: 0 },
            (ids) => graph.expandRelatedEdgeIds(ids, { includeExecutionResources: false }),
          );
          return {
            victimTxHash: evalTxHash,
            outcome: prevConverged.outcome,
            targetBlock,
            timingsMs: {
              total: performance.now() - startedAt,
              round1: 0,
              round2: 0,
              enumerate: 0,
              round3a: 0,
            },
            shortCircuitedEmptyFrame: true,
            r2WitnessFunnel: Object.freeze({
              originalImpacted: prepared.funnel.originalImpacted,
              cacheHits: prepared.funnel.cacheHits,
              witnessHits: prepared.funnel.witnessHits,
              dirtyProbes: prepared.funnel.dirtyProbes,
              cappedEdges: 0,
              unwitnessedEdges: 0,
            }),
          };
        }
      }

      const startGlobalClearEpoch = globalClearEpoch;
      const startStreamClearEpoch = streamClearEpochByStream.get(streamKey) ?? 0;
      const evalState: {
        committedOverlay: PropAmmPublishedOverlay | null;
        measuredIncomplete: boolean;
        round2MeasuredCalled: boolean;
        waveEmitted: boolean;
        cappedEdges: number;
        unwitnessedEdges: number;
      } = {
        committedOverlay: null,
        measuredIncomplete: false,
        round2MeasuredCalled: false,
        waveEmitted: false,
        cappedEdges: 0,
        unwitnessedEdges: 0,
      };
      const isStillSameEpoch = () =>
        globalClearEpoch === startGlobalClearEpoch &&
        (streamClearEpochByStream.get(streamKey) ?? 0) === startStreamClearEpoch &&
        graph.currentSourceGeneration === startGraphGen &&
        (!head || head.hash.toLowerCase() === headHashLower);

      const evaluator = input.evalBudgetMs !== undefined ? evaluatorFor(input.evalBudgetMs) : defaultEvaluator;
      const enumCtx: { lastEnumResult?: OverlayEnumerateResult } = {};
      let result: BackrunEvaluationReport;
      try {
        result = await stateStreamEnumContext.run(enumCtx, () =>
          evaluator.evaluateStateOverride({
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
            ...(input.incumbentRouteEdgeIds ? { incumbentRouteEdgeIds: input.incumbentRouteEdgeIds } : {}),
            onRound2Measured: (measured) => {
              evalState.round2MeasuredCalled = true;
              evalState.cappedEdges += measured.cappedEdgeIds.length;
              if (measured.cappedEdgeIds.length > 0 || measured.deferredEdgeIds.length > 0) {
                evalState.measuredIncomplete = true;
              }
              const prevUnwitnessed = streamCache.unwitnessedFallbacks;
              evalState.committedOverlay = streamCache.commitMeasurement(
                prepared,
                measured,
                (ids) => graph.expandRelatedEdgeIds(ids, { includeExecutionResources: false }),
              );
              evalState.unwitnessedEdges += streamCache.unwitnessedFallbacks - prevUnwitnessed;
            },
            ...(input.onWaveReady
              ? {
                  onWaveReady: async (wave) => {
                    evalState.waveEmitted = true;
                    await input.onWaveReady!(wave);
                  },
                }
              : {}),
            ...(input.signal ? { signal: input.signal } : {}),
          }),
        );
      } catch (err) {
        if (isStillSameEpoch()) {
          lastConvergedSnapshotByStream.delete(streamKey);
        }
        throw err;
      }

      const stillSameEpoch = isStillSameEpoch();
      const outcomeStr = String(result.outcome);
      const enumTimedOut =
        enumCtx.lastEnumResult?.deadlineHit === true ||
        enumCtx.lastEnumResult?.stats?.deadlineHit === true;
      const convergedCleanly =
        stillSameEpoch &&
        !input.signal?.aborted &&
        !evalState.measuredIncomplete &&
        !evalState.waveEmitted &&
        !result.winningWave &&
        !enumTimedOut &&
        !NON_CONVERGED_OUTCOMES.has(outcomeStr) &&
        CONVERGED_SHORT_CIRCUIT_OUTCOMES.has(outcomeStr);

      if (convergedCleanly) {
        let finalActiveEdgeIdsKey: string | null = null;
        let finalDisabledEdgeIdsKey: string | null = null;
        if (evalState.committedOverlay) {
          finalActiveEdgeIdsKey = evalState.committedOverlay.quotes
            .map((q) => q.edgeId)
            .sort()
            .join(",");
          finalDisabledEdgeIdsKey = [...evalState.committedOverlay.disabledEdgeIds].sort().join(",");
        } else if (
          !evalState.round2MeasuredCalled &&
          prepared.dirtyPricedEdgeIds.length === 0 &&
          prepared.dirtyStateDiffEdgeIds.length === 0
        ) {
          finalActiveEdgeIdsKey = currentActiveEdgeIdsKey;
          finalDisabledEdgeIdsKey = currentDisabledEdgeIdsKey;
        }
        if (finalActiveEdgeIdsKey !== null && finalDisabledEdgeIdsKey !== null) {
          lastConvergedSnapshotByStream.set(streamKey, {
            headHash: headHashLower,
            graphGeneration: startGraphGen,
            targetBlock,
            feeRecipient: feeRecipientLower,
            stateDiffDigest: currentStateDiffDigest,
            activeEdgeIdsKey: finalActiveEdgeIdsKey,
            disabledEdgeIdsKey: finalDisabledEdgeIdsKey,
            outcome: result.outcome,
          });
        }
      } else if (stillSameEpoch) {
        lastConvergedSnapshotByStream.delete(streamKey);
      }

      const r2WitnessFunnel: StateStreamR2WitnessFunnel = Object.freeze({
        originalImpacted: prepared.funnel.originalImpacted,
        cacheHits: prepared.funnel.cacheHits,
        witnessHits: prepared.funnel.witnessHits,
        dirtyProbes: prepared.funnel.dirtyProbes,
        cappedEdges: evalState.cappedEdges,
        unwitnessedEdges: evalState.unwitnessedEdges,
      });
      const lastEnum = enumCtx.lastEnumResult;
      const enumBreakdown: StateStreamEnumBreakdown | undefined = lastEnum
        ? Object.freeze({
            closureWaitMs: lastEnum.closureWaitMs ?? 0,
            closureFallbackNonBlocking: lastEnum.closureFallbackNonBlocking === true,
            usedFrozenClosure: lastEnum.usedFrozenClosure === true,
          })
        : undefined;

      return {
        ...result,
        r2WitnessFunnel,
        ...(enumBreakdown ? { enumBreakdown } : {}),
      };
    },
    applyPropAmmKeepalive(ev) {
      propAmmCachesByStream.get(normalizeStreamCacheKey(ev.streamName))?.applyKeepalive(ev);
    },
    clearPropAmmOverlay(streamName?: string) {
      if (streamName !== undefined) {
        const key = normalizeStreamCacheKey(streamName);
        propAmmCachesByStream.get(key)?.clear();
        lastConvergedSnapshotByStream.delete(key);
        streamClearEpochByStream.set(key, (streamClearEpochByStream.get(key) ?? 0) + 1);
        return;
      }
      globalClearEpoch++;
      lastConvergedSnapshotByStream.clear();
      for (const [key, cache] of propAmmCachesByStream) {
        cache.clear();
        streamClearEpochByStream.set(key, (streamClearEpochByStream.get(key) ?? 0) + 1);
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
      unsubscribeEnumObserver();
      await pricingApplyInFlight?.catch(() => {});
      await authorityRefreshInFlight?.catch(() => {});
      await prewarmInFlight;
      await legSessions?.close().catch(() => {});
      await fundingBackend?.closeAndDrain().catch(() => {});
      await localR2Runner?.close().catch(() => {});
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
