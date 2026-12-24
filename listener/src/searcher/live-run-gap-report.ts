import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { gunzipSync } from "node:zlib";
import {
  PRODUCTION_BOTVM_ADDRESS,
  PRODUCTION_BOTVM_OWNER,
} from "./production-startup-package.mjs";
import {
  classifyBlockTopStrategyForTx,
  classifyWinnerPools,
  computeAtomicWinRate,
  isStrictClosedLoopAtomicFromReceiptAndTrace,
  parseShadowSubmissionGroupsFromFiles,
  scanBlockWindowTransactions,
  type BinaryCompetitionVerdict,
  type BlockRpcCache,
  type CanonicalBlockTopStrategyResult,
  type CatalogPoolStatusEntry,
  type CompetitorTriageRecord,
  type ScannedBlockData,
  type ScannedBlockTxEntry,
  type WinnerPoolClassification,
} from "./competitor-triage.js";
import {
  loadLiveRunVictimGroups,
  lookupFlightRecorderTrace,
  readLiveRunFlightRecorder,
  readLiveRunOrderflowFunnelRecords,
  readStateStreamReplayBundlesForRun,
  readStateStreamShadowCluesForRun,
  resolveLiveRunSelection,
  stageLiveRunReadyInput,
  summarizeFlightRecorderStalls,
  type FlightRecorderRunTrace,
  type FlightRecorderStallSummary,
  type LiveRunVictimMode,
  type LoadedLiveRunFlightRecorder,
  type ResolvedLiveRunInfo,
} from "./live-run-victim-selector.js";
import {
  loadProductionFamilyCallFoldingPolicy,
  type FamilyCallFoldingPolicy,
} from "./venues/selector-family-call-folding.js";
import { STAGE_ID, STALL_CODE } from "./backrun/victim-flight-recorder.js";

const COMMON_TOKEN_ADDRESSES = new Set<string>([
  "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", // WETH
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // USDC
  "0xdac17f958d2ee523a2206206994597c13d831ec7", // USDT
  "0x6b175474e89094c44da98b954eedeac495271d0f", // DAI
  "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599", // WBTC
]);

const CANONICAL_ORDERFLOW_CHANNELS = [
  "mev-blocker",
  "servo",
  "public-mempool",
  "mev-share",
] as const;

export type UnifiedStrategyKind = "BLOCKSCAN" | "BACKRUN" | "EXCLUDED" | "UNKNOWN";

export const UNIFIED_STRATEGY_KINDS: readonly UnifiedStrategyKind[] = Object.freeze([
  "BLOCKSCAN",
  "BACKRUN",
  "EXCLUDED",
  "UNKNOWN",
]);

export type BackrunTriggerSource =
  | "public-mempool"
  | "mev-blocker"
  | "servo"
  | "mev-share"
  | "state-stream"
  | "private-unseen";

export const BACKRUN_TRIGGER_SOURCES: readonly BackrunTriggerSource[] = Object.freeze([
  "public-mempool",
  "mev-blocker",
  "servo",
  "mev-share",
  "state-stream",
  "private-unseen",
]);

export type UnifiedEntrySource = BackrunTriggerSource | "blockscan";

export const UNIFIED_ENTRY_SOURCES: readonly UnifiedEntrySource[] = Object.freeze([
  "public-mempool",
  "mev-blocker",
  "servo",
  "mev-share",
  "state-stream",
  "blockscan",
  "private-unseen",
]);

export type UnifiedGapVerdict =
  | "WE_WON"
  | "LOSS_TARGET_BLOCK_MISSED"
  | "LOSS_QUARANTINED_POOL"
  | "LOSS_UNCOVERED_POOL"
  | "LOSS_ENTRY_NOT_RECEIVED"
  | "LOSS_FILTERED_OR_TIMEOUT"
  | "LOSS_NO_POSITIVE_EV"
  | "COMPETITION_LOST_ATOMIC"
  | "COMPETITION_LOST_NON_ATOMIC"
  | "NO_BACKRUNNER_OBSERVED";

export const UNIFIED_GAP_VERDICTS: readonly UnifiedGapVerdict[] = Object.freeze([
  "WE_WON",
  "LOSS_TARGET_BLOCK_MISSED",
  "LOSS_QUARANTINED_POOL",
  "LOSS_UNCOVERED_POOL",
  "LOSS_ENTRY_NOT_RECEIVED",
  "LOSS_FILTERED_OR_TIMEOUT",
  "LOSS_NO_POSITIVE_EV",
  "COMPETITION_LOST_ATOMIC",
  "COMPETITION_LOST_NON_ATOMIC",
  "NO_BACKRUNNER_OBSERVED",
]);

export type EntryNotReceivedSubTag =
  | "stream_not_pushed"
  | "blind_window"
  | "private_unseen"
  | "target_block_missed";

export interface TargetTxSelection {
  readonly blockNumber: number;
  readonly txIndex: number;
  readonly txHash: string;
  readonly from: string;
  readonly to: string | null;
  readonly selectorOrigin: "block-bribed-atomic" | "our-submission" | "explicit-filter";
}

const FILTERED_OR_TIMEOUT_STALL_CODES = new Set<number>([
  STALL_CODE.DROP_ADMIT_UNMATCHED_TO,
  STALL_CODE.DROP_ADMIT_ZERO_CALLDATA,
  STALL_CODE.DROP_ADMIT_KNOWN_NON_DEX,
  STALL_CODE.DROP_NONCE_TOO_HIGH,
  STALL_CODE.DROP_MAX_FEE_BELOW_BASE,
  STALL_CODE.DROP_QUEUED_NONCE_DEFERRED,
  STALL_CODE.DROP_QUEUE_FULL,
  STALL_CODE.DROP_PREEMPTED_IN_QUEUE,
  STALL_CODE.DROP_SLOT_DEADLINE_BEFORE_START,
  STALL_CODE.DROP_PRE_EVAL_EXPIRED,
  STALL_CODE.DROP_R1_DEADLINE,
  STALL_CODE.DROP_R2_PREEMPTED,
  STALL_CODE.DROP_ENUM_BUDGET_HIT,
  STALL_CODE.DROP_R3A_PREEMPTED,
  STALL_CODE.ABORT_PREEMPTED_BY_NEWER_FRAME,
  STALL_CODE.ABORT_SLOT_DEADLINE,
  STALL_CODE.ABORT_NEW_HEAD_ARRIVED,
  STALL_CODE.ABORT_EVAL_DEADLINE,
]);

const BLIND_WINDOW_STALL_CODES = new Set<number>([
  STALL_CODE.DROP_NO_HEAD,
  STALL_CODE.DROP_STALE_TARGET_BLOCK,
]);

const VICTIM_LOOKBACK_WINDOW = 15;

export type GapReportRpcCall = (method: string, params: unknown[]) => Promise<any>;

export interface OrderflowChannelFunnelRow {
  readonly source: string;
  readonly uniqueTxsSeen: number;
  readonly admittedCount: number;
  readonly filteredDropCount: number;
  readonly preQueueDropCount: number;
  readonly minedCount: number;
  readonly inclusionRatePct: number;
  readonly landingDistribution: {
    readonly d0: number;
    readonly d1: number;
    readonly d2: number;
    readonly d3Plus: number;
    readonly negative: number;
  };
}

export interface OrderflowFunnelCompactSummary {
  readonly journalDir: string | null;
  readonly metadataRecordsFiltered: number;
  readonly totalUniqueTxsSeen: number;
  readonly totalAdmitted: number;
  readonly totalFilteredDrop: number;
  readonly totalPreQueueDrop: number;
  readonly totalMined: number;
  readonly overallInclusionRatePct: number;
  readonly byChannel: readonly OrderflowChannelFunnelRow[];
}

export interface UnifiedGapOpportunity {
  readonly blockNumber: number;
  readonly txHash: string | null;
  readonly txIndex: number | null;
  readonly blockBuilder: string;
  /** Top-level strategy classification (`BLOCKSCAN` / `BACKRUN` / `EXCLUDED`). */
  readonly strategyKind: UnifiedStrategyKind;
  /** Multi-tag BACKRUN trigger sources (supports hybrid combinations like `["mev-blocker", "state-stream"]`). */
  readonly backrunTriggerSources: readonly BackrunTriggerSource[];
  /** Primary entry source tag for single-partition summaries. */
  readonly entrySource: UnifiedEntrySource;
  readonly gapVerdict: UnifiedGapVerdict;
  /** Orthogonal binary rival-nature verdict for submitted opportunities (`WE_WON` / `COMPETITION_LOST_ATOMIC` / `COMPETITION_LOST_NON_ATOMIC` / `NO_BACKRUNNER_OBSERVED`). */
  readonly competitionVerdict?: BinaryCompetitionVerdict;
  readonly entryNotReceivedSubTag?: EntryNotReceivedSubTag;
  readonly submitted: boolean;
  readonly submissionChannel: string | null;
  readonly streamKey: string | null;
  readonly victimTxHash: string | null;
  readonly victimDistance: number | null;
  readonly isStrictClosedLoopAtomic: boolean | null;
  readonly totalBuilderPaymentWei: string;
  readonly totalBuilderPaymentUeth: number;
  readonly priorityFeePaidWei: string;
  readonly coinbaseTransferWei: string;
  readonly rivalGasUsed: string;
  readonly ourBidWei: string;
  readonly ourGrossWei: string;
  readonly ourGasUsed: string;
  readonly ourMinTargetBlock: number | null;
  readonly ourMaxTargetBlock: number | null;
  readonly pools: readonly WinnerPoolClassification[];
  readonly streamPushedForPool: boolean;
  readonly ourTraceSummary: string | null;
  readonly builderStatsSummary?: string | null;
  readonly detail: string;
}

export interface StrategyKindSliceSummary {
  readonly strategyKind: UnifiedStrategyKind;
  readonly count: number;
  readonly submittedCount: number;
  readonly weWonCount: number;
  readonly atomicDenominator: number;
  readonly atomicWinRatePct: number;
  readonly totalPaymentWei: string;
  readonly totalPaymentUeth: number;
  readonly missedPaymentWei: string;
  readonly missedPaymentUeth: number;
}

export interface BackrunSourceSliceSummary {
  readonly backrunSource: BackrunTriggerSource;
  readonly count: number;
  readonly submittedCount: number;
  readonly weWonCount: number;
  readonly atomicDenominator: number;
  readonly atomicWinRatePct: number;
  readonly totalPaymentWei: string;
  readonly totalPaymentUeth: number;
  readonly missedPaymentWei: string;
  readonly missedPaymentUeth: number;
}

export interface EntrySourceSliceSummary {
  readonly entrySource: UnifiedEntrySource;
  readonly count: number;
  readonly submittedCount: number;
  readonly weWonCount: number;
  readonly atomicDenominator: number;
  readonly atomicWinRatePct: number;
  readonly totalPaymentWei: string;
  readonly totalPaymentUeth: number;
  readonly missedPaymentWei: string;
  readonly missedPaymentUeth: number;
}

export interface GapVerdictSliceSummary {
  readonly gapVerdict: UnifiedGapVerdict;
  readonly count: number;
  readonly totalPaymentWei: string;
  readonly totalPaymentUeth: number;
  readonly sampleBlocks: readonly number[];
  readonly subTagCounts?: Readonly<Partial<Record<EntryNotReceivedSubTag, number>>>;
}

export interface LiveRunGapReport {
  readonly schema: "live-run-gap-report/v2";
  readonly runId: string;
  readonly runDir: string;
  readonly sourceMode: "flight-recorder" | "legacy-run-artifacts";
  readonly pricedAddressSource: "flight-recorder" | "legacy-frames-union-journal";
  readonly activeFilters: {
    readonly strategyKinds: readonly UnifiedStrategyKind[];
    readonly backrunSources: readonly BackrunTriggerSource[];
  };
  readonly firstBlock: number;
  readonly lastBlock: number;
  readonly blocksScanned: number;
  readonly scanWallMs: number;
  readonly rpcCallCounts: {
    readonly getBlockByNumber: number;
    readonly getBlockReceipts: number;
    readonly debugTraceBlockByNumber: number;
  };
  /** Block numbers whose block call-trace RPC still returned null after retries (coinbase transfers incomplete). */
  readonly traceFailedBlocks: readonly number[];
  readonly stateStreamPushedBlocksCovered: number;
  readonly flightRecorderStalls: FlightRecorderStallSummary | null;
  readonly summary: {
    readonly totalOpportunities: number;
    readonly totalOnChainAtomicArbs: number;
    readonly submittedTotal: number;
    readonly weWonCount: number;
    readonly atomicDenominator: number;
    readonly atomicWinRatePct: number;
    readonly totalPaymentWei: string;
    readonly totalPaymentUeth: number;
    readonly totalMissedPaymentWei: string;
    readonly totalMissedPaymentUeth: number;
  };
  /** Slice 1a: Partitioned by top-level `strategyKind` (`BLOCKSCAN / BACKRUN / EXCLUDED`). */
  readonly byStrategyKind: Readonly<Record<UnifiedStrategyKind, StrategyKindSliceSummary>>;
  /** Slice 1b: Inclusive multi-tag breakdown by `backrunTriggerSources` (supports hybrid tags). */
  readonly byBackrunSource: Readonly<Record<BackrunTriggerSource, BackrunSourceSliceSummary>>;
  /** Slice 1c: Partitioned by primary `entrySource` tag. */
  readonly byEntrySource: Readonly<Record<UnifiedEntrySource, EntrySourceSliceSummary>>;
  /** Slice 2: Partitioned by single mutually-exclusive `gapVerdict`. */
  readonly byGapVerdict: Readonly<Record<UnifiedGapVerdict, GapVerdictSliceSummary>>;
  /** Compact Orderflow Funnel (`uniqueTxsSeen`, `mined`, `N+k` landing). */
  readonly orderflowFunnel: OrderflowFunnelCompactSummary;
  /** Top missed opportunities sorted by builder payment descending. */
  readonly topMissed: readonly UnifiedGapOpportunity[];
  /** Unified TargetTxSelector output feeding both Gap reconciliation and Stage 3 replay. */
  readonly selectedTargetTxs: readonly TargetTxSelection[];
  /** Complete unified Stage 1-3 opportunity set (filtered if view filters are active). */
  readonly opportunities: readonly UnifiedGapOpportunity[];
}

export interface LiveRunGapReportDiff {
  readonly schema: "live-run-gap-report-diff/v2";
  readonly prevRunId: string;
  readonly currRunId: string;
  readonly blocksScanned: { readonly prev: number; readonly curr: number };
  readonly summaryDelta: {
    readonly totalOpportunities: { readonly prev: number; readonly curr: number; readonly delta: number };
    readonly submittedTotal: { readonly prev: number; readonly curr: number; readonly delta: number };
    readonly weWonCount: { readonly prev: number; readonly curr: number; readonly delta: number };
    readonly atomicWinRatePct: { readonly prev: number; readonly curr: number; readonly delta: number };
    readonly totalMissedPaymentUeth: { readonly prev: number; readonly curr: number; readonly delta: number };
  };
  readonly orderflowFunnelDelta: {
    readonly uniqueTxsSeen: { readonly prev: number; readonly curr: number; readonly delta: number };
    readonly minedCount: { readonly prev: number; readonly curr: number; readonly delta: number };
  };
  readonly byEntrySourceDelta: Readonly<
    Record<
      UnifiedEntrySource,
      {
        readonly prevCount: number;
        readonly currCount: number;
        readonly deltaCount: number;
        readonly prevUeth: number;
        readonly currUeth: number;
        readonly deltaUeth: number;
        readonly prevWinRatePct: number;
        readonly currWinRatePct: number;
        readonly deltaWinRatePct: number;
      }
    >
  >;
  readonly byGapVerdictDelta: Readonly<
    Record<
      UnifiedGapVerdict,
      {
        readonly prevCount: number;
        readonly currCount: number;
        readonly deltaCount: number;
        readonly prevUeth: number;
        readonly currUeth: number;
        readonly deltaUeth: number;
      }
    >
  >;
}

function parseHexBigIntSafe(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^0x[0-9a-fA-F]+$/.test(v.trim())) {
    return BigInt(v.trim());
  }
  if (typeof v === "string" && /^\d+$/.test(v.trim())) {
    return BigInt(v.trim());
  }
  return 0n;
}

function weiToUeth(wei: bigint): number {
  return Number((Number(wei) / 1e12).toFixed(2));
}

function normalizeObservedEntrySource(raw: string | undefined | null): UnifiedEntrySource | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (s === "public-mempool" || s === "public-a" || s === "public-b-pamm" || s.startsWith("public-b-pamm:")) {
    return "public-mempool";
  }
  if (s === "mev-blocker") return "mev-blocker";
  if (s === "servo") return "servo";
  if (s === "mev-share") return "mev-share";
  if (s.includes("bombora") || s.includes("titan") || s.includes("state-stream")) return "state-stream";
  if (s === "blockscan") return "blockscan";
  return null;
}

/**
 * Normalizes builder endpoint names (e.g. `titan-eu`, `bombora`) and on-chain block builder labels
 * (e.g. `titan`, `bombora.build`, `rsync-builder.xyz`, `BuilderNet`, `Quasar (quasar.win)`) into a
 * canonical builder-family key for cross-builder isolation checks.
 */
export function normalizeBuilderFamily(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s || s === "unknown") return null;
  if (s.includes("titan")) return "titan";
  if (s.includes("bombora") || s.includes("rsync")) return "bombora";
  if (s.includes("buildernet")) return "buildernet";
  if (s.includes("beaver")) return "beaverbuild";
  if (s.includes("flashbots")) return "flashbots";
  if (s.includes("quasar")) return "quasar";
  if (s.includes("eureka")) return "eureka";
  if (s.includes("ethgas")) return "ethgas";
  if (s.includes("ultrasound")) return "ultrasound";
  if (s.includes("boba")) return "boba";
  if (s.includes("lido")) return "lido-mev";
  return s;
}

export interface LoadedCatalogMetadataForRun {
  readonly catalogPoolStatus: Map<string, CatalogPoolStatusEntry>;
  /** Exact `candidateInstanceKey` / `canonicalEdgeId` (`candidate-edge:v1:<sha256>`) -> lowercase `poolAddress`. */
  readonly edgeIdToPoolAddress: Map<string, string>;
}

/**
 * Loads structured catalog & quarantine metadata (`poolAddress -> { quarantined, selectors, protocol }`)
 * AND the exact `edgeId -> poolAddress` lookup map from a live run's sealed release / staged Ready input
 * (`edge-touch-bindings.ndjson.gz` `q: true` is authoritative; `candidate-instances.ndjson.gz` /
 * `claim-instances.ndjson.gz` / `sql-live-input.json` enrich selectors, protocol, and edge-to-pool mapping).
 */
export function loadCatalogMetadataForRun(input: {
  readonly runInfo: Pick<ResolvedLiveRunInfo, "runDir" | "releaseDir" | "runtimeInputDir" | "runtimeInputEdgeSha256">;
  readonly readyStageRootDir?: string;
}): LoadedCatalogMetadataForRun {
  interface MutableMeta {
    selectors: Set<string>;
    protocol?: string;
    touchActive: number;
    touchQuarantined: number;
    catActive: number;
    catQuarantined: number;
  }
  const byPool = new Map<string, MutableMeta>();
  const edgeIdToPoolAddress = new Map<string, string>();
  const quarantinedEdgeKeys = new Set<string>();
  const getOrCreate = (addr: string): MutableMeta => {
    const low = addr.toLowerCase();
    let e = byPool.get(low);
    if (!e) {
      e = { selectors: new Set(), touchActive: 0, touchQuarantined: 0, catActive: 0, catQuarantined: 0 };
      byPool.set(low, e);
    }
    return e;
  };

  const readTextSafe = (filePath: string): string | null => {
    if (!existsSync(filePath)) return null;
    try {
      const buf = readFileSync(filePath);
      return filePath.endsWith(".gz") ? gunzipSync(buf).toString("utf8") : buf.toString("utf8");
    } catch {
      return null;
    }
  };

  const recordRow = (row: Record<string, unknown>, fromTouchBindings: boolean): void => {
    if (fromTouchBindings && typeof row.k === "string") {
      const key = row.k;
      const isQ = row.q === true;
      if (isQ) quarantinedEdgeKeys.add(key);
      const selMatch = key.match(/0x[0-9a-fA-F]{8}/);
      const addrMatches = key.match(/0x[0-9a-fA-F]{40}/g);
      if (addrMatches) {
        for (const a of addrMatches) {
          const low = a.toLowerCase();
          if (COMMON_TOKEN_ADDRESSES.has(low)) continue;
          const m = getOrCreate(low);
          if (selMatch) m.selectors.add(selMatch[0].toLowerCase());
          if (isQ) m.touchQuarantined++;
          else m.touchActive++;
        }
      }
      return;
    }
    const rawAddr =
      typeof row.target === "string"
        ? row.target
        : typeof row.pool === "string"
          ? row.pool
          : typeof row.poolAddress === "string"
            ? row.poolAddress
            : typeof row.address === "string"
              ? row.address
              : null;
    if (!rawAddr || !/^0x[0-9a-fA-F]{40}$/.test(rawAddr)) return;
    const low = rawAddr.toLowerCase();
    if (COMMON_TOKEN_ADDRESSES.has(low)) return;
    const m = getOrCreate(low);
    if (typeof row.selector === "string" && /^0x[0-9a-fA-F]{8}$/.test(row.selector)) {
      m.selectors.add(row.selector.toLowerCase());
    }
    if (!m.protocol) {
      const proto =
        typeof row.protocol === "string"
          ? row.protocol
          : typeof row.family === "string"
            ? row.family
            : typeof row.adapterId === "string"
              ? row.adapterId
              : undefined;
      if (proto) m.protocol = proto;
    }
    const edgeKey =
      typeof row.candidateInstanceKey === "string"
        ? row.candidateInstanceKey
        : typeof row.canonicalEdgeId === "string"
          ? row.canonicalEdgeId
          : typeof row.claimInstanceKey === "string"
            ? row.claimInstanceKey
            : typeof row.edgeId === "string"
              ? row.edgeId
              : typeof row.key === "string"
                ? row.key
                : null;
    if (edgeKey && edgeKey.length > 0 && !edgeIdToPoolAddress.has(edgeKey)) {
      edgeIdToPoolAddress.set(edgeKey, low);
    }
    const isQ = row.q === true || row.quarantined === true || (edgeKey !== null && quarantinedEdgeKeys.has(edgeKey));
    if (isQ) m.catQuarantined++;
    else m.catActive++;
  };

  const ingestFile = (filePath: string, fromTouchBindings: boolean): void => {
    const text = readTextSafe(filePath);
    if (!text) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    if (trimmed.startsWith("[")) {
      try {
        const arr = JSON.parse(trimmed) as unknown[];
        for (const item of arr) {
          if (item && typeof item === "object" && !Array.isArray(item)) {
            recordRow(item as Record<string, unknown>, fromTouchBindings);
          }
        }
        return;
      } catch {
        // fall through to NDJSON
      }
    } else if (trimmed.startsWith("{") && !trimmed.includes("\n")) {
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        const rows = Array.isArray(obj.edges)
          ? obj.edges
          : Array.isArray(obj.instances)
            ? obj.instances
            : Array.isArray(obj.pools)
              ? obj.pools
              : null;
        if (rows) {
          for (const item of rows) {
            if (item && typeof item === "object" && !Array.isArray(item)) {
              recordRow(item as Record<string, unknown>, fromTouchBindings);
            }
          }
          return;
        }
        recordRow(obj, fromTouchBindings);
        return;
      } catch {
        // fall through
      }
    }
    for (const line of text.split(/\r?\n/)) {
      const l = line.trim();
      if (!l || l[0] !== "{") continue;
      try {
        const obj = JSON.parse(l) as Record<string, unknown>;
        if (Array.isArray(obj.edges)) {
          for (const item of obj.edges) {
            if (item && typeof item === "object" && !Array.isArray(item)) {
              recordRow(item as Record<string, unknown>, fromTouchBindings);
            }
          }
        } else {
          recordRow(obj, fromTouchBindings);
        }
      } catch {
        // ignore malformed NDJSON line
      }
    }
  };

  const touchFiles: string[] = [];
  const catalogFiles: string[] = [
    join(input.runInfo.runDir, "sql-topology-cache.json"),
    join(input.runInfo.runDir, "sql-live-input.json"),
  ];

  if (input.runInfo.releaseDir && input.runInfo.runtimeInputDir) {
    try {
      const staged = stageLiveRunReadyInput({
        runInfo: input.runInfo,
        stageRootDir: input.readyStageRootDir ?? "/tmp/mev-gap-report-ready-cache",
      });
      if (staged) {
        if (staged.edgeTouchBindingsPath) touchFiles.push(staged.edgeTouchBindingsPath);
        touchFiles.push(join(staged.readyDir, "edge-touch-bindings.ndjson.gz"));
        catalogFiles.push(
          staged.inputPath,
          join(staged.readyDir, "candidate-instances.ndjson.gz"),
          join(staged.readyDir, "claim-instances.ndjson.gz"),
        );
      }
    } catch {
      // Non-fatal fallback
    }
  }

  const cfgPath = join(input.runInfo.runDir, "config.json");
  if (existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
      const readyRoot = typeof cfg.SEARCHER_READY_ROOT === "string" ? cfg.SEARCHER_READY_ROOT : null;
      const sqlInput = typeof cfg.SEARCHER_SQL_LIVE_INPUT_PATH === "string" ? cfg.SEARCHER_SQL_LIVE_INPUT_PATH : null;
      if (readyRoot) {
        touchFiles.push(
          join(readyRoot, "edge-touch-bindings.ndjson.gz"),
          join(dirname(readyRoot), "touch-bindings", "edge-touch-bindings.ndjson.gz"),
          join(readyRoot, "edge-touch-bindings.json"),
        );
        catalogFiles.push(
          join(readyRoot, "candidate-instances.ndjson.gz"),
          join(readyRoot, "claim-instances.ndjson.gz"),
        );
      }
      if (sqlInput) {
        const sqlDir = dirname(sqlInput);
        const releaseRoot = dirname(sqlDir);
        catalogFiles.push(
          sqlInput,
          join(sqlDir, "candidate-instances.ndjson.gz"),
          join(sqlDir, "claim-instances.ndjson.gz"),
        );
        touchFiles.push(
          join(sqlDir, "tables", "touch-bindings", "edge-touch-bindings.ndjson.gz"),
          join(releaseRoot, "acceptance", "tables", "touch-bindings", "edge-touch-bindings.ndjson.gz"),
        );
      }
    } catch {
      // ignore
    }
  }
  touchFiles.push(join(input.runInfo.runDir, "edge-touch-bindings.ndjson.gz"));

  const seen = new Set<string>();
  for (const tf of touchFiles) {
    const abs = resolve(tf);
    if (seen.has(abs)) continue;
    seen.add(abs);
    ingestFile(tf, true);
  }
  for (const cf of catalogFiles) {
    const abs = resolve(cf);
    if (seen.has(abs)) continue;
    seen.add(abs);
    ingestFile(cf, false);
  }

  const out = new Map<string, CatalogPoolStatusEntry>();
  for (const [address, meta] of byPool.entries()) {
    const hasTouch = meta.touchActive + meta.touchQuarantined > 0;
    const quarantined = hasTouch
      ? meta.touchQuarantined > 0 && meta.touchActive === 0
      : meta.catQuarantined > 0 && meta.catActive === 0;
    out.set(
      address,
      Object.freeze({
        address,
        quarantined,
        selectors: Object.freeze([...meta.selectors].sort()),
        ...(meta.protocol ? { protocol: meta.protocol } : {}),
      }),
    );
  }
  return { catalogPoolStatus: out, edgeIdToPoolAddress };
}

/**
 * Loads structured catalog & quarantine metadata (`poolAddress -> { quarantined, selectors, protocol }`)
 * from a live run's sealed release / staged Ready input.
 */
export function loadCatalogPoolStatusForRun(input: {
  readonly runInfo: Pick<ResolvedLiveRunInfo, "runDir" | "releaseDir" | "runtimeInputDir" | "runtimeInputEdgeSha256">;
  readonly readyStageRootDir?: string;
}): Map<string, CatalogPoolStatusEntry> {
  return loadCatalogMetadataForRun(input).catalogPoolStatus;
}

interface BlockBuilderStatsAcc {
  readonly byBuilder: Map<
    string,
    {
      passCount: number;
      maxBuilderPaymentWei: bigint;
      pammStatuses: Set<string>;
      otherStatuses: Map<string, number>;
      errorCount: number;
    }
  >;
}

/**
 * Loads `builder_stats_snapshot` rows from `events.jsonl` indexed by target block so submitted
 * State-Stream opportunities surface Titan `SimulationPass` / `builderPayment` / `pammStatus` directly.
 */
function loadBuilderStatsByBlockForRun(
  runInfo: ResolvedLiveRunInfo,
  targetBlocks: ReadonlySet<number>,
): ReadonlyMap<number, BlockBuilderStatsAcc> {
  const out = new Map<number, BlockBuilderStatsAcc>();
  const eventsPath = join(runInfo.runDir, "events.jsonl");
  if (runInfo.usedSudoReader || !existsSync(eventsPath)) return out;
  try {
    for (const rawLine of readFileSync(eventsPath, "utf8").split(/\r?\n/)) {
      if (!rawLine || !rawLine.includes("builder_stats_snapshot")) continue;
      try {
        const obj = JSON.parse(rawLine) as Record<string, unknown>;
        if (obj.type !== "builder_stats_snapshot") continue;
        const tb = Number(obj.target_block ?? obj.targetBlock ?? 0);
        if (!Number.isSafeInteger(tb) || tb <= 0) continue;
        if (targetBlocks.size > 0 && !targetBlocks.has(tb)) continue;
        const builder = normalizeBuilderFamily(String(obj.builder ?? "")) ?? String(obj.builder ?? "unknown").toLowerCase();
        let blkAcc = out.get(tb);
        if (!blkAcc) {
          blkAcc = { byBuilder: new Map() };
          out.set(tb, blkAcc);
        }
        let bAcc = blkAcc.byBuilder.get(builder);
        if (!bAcc) {
          bAcc = {
            passCount: 0,
            maxBuilderPaymentWei: 0n,
            pammStatuses: new Set<string>(),
            otherStatuses: new Map<string, number>(),
            errorCount: 0,
          };
          blkAcc.byBuilder.set(builder, bAcc);
        }
        const resObj =
          obj.result && typeof obj.result === "object" && !Array.isArray(obj.result)
            ? (obj.result as Record<string, unknown>)
            : null;
        if (resObj && typeof resObj.status === "string" && resObj.status) {
          if (resObj.status === "SimulationPass") {
            bAcc.passCount++;
          } else {
            bAcc.otherStatuses.set(resObj.status, (bAcc.otherStatuses.get(resObj.status) ?? 0) + 1);
          }
          const payWei = parseHexBigIntSafe(resObj.builderPayment);
          if (payWei > bAcc.maxBuilderPaymentWei) bAcc.maxBuilderPaymentWei = payWei;
          if (typeof resObj.pammStatus === "string" && resObj.pammStatus.trim()) {
            bAcc.pammStatuses.add(resObj.pammStatus.trim());
          }
        } else {
          bAcc.errorCount++;
        }
      } catch {
        // ignore malformed line
      }
    }
  } catch {
    // non-fatal
  }
  return out;
}

function formatBlockBuilderStatsSummary(
  statsByBlock: ReadonlyMap<number, BlockBuilderStatsAcc>,
  blockNumber: number,
  filterBuilderFamilies?: ReadonlySet<string>,
): string | null {
  const blkAcc = statsByBlock.get(blockNumber);
  if (!blkAcc || blkAcc.byBuilder.size === 0) return null;
  const parts: string[] = [];
  for (const [builder, acc] of blkAcc.byBuilder.entries()) {
    if (filterBuilderFamilies && filterBuilderFamilies.size > 0 && !filterBuilderFamilies.has(builder)) {
      continue;
    }
    const sub: string[] = [];
    if (acc.passCount > 0) {
      const pammStr = acc.pammStatuses.size > 0 ? `,pamm=${[...acc.pammStatuses].sort().join("+")}` : "";
      sub.push(`SimulationPass=${acc.passCount}(maxPay=${weiToUeth(acc.maxBuilderPaymentWei).toFixed(2)}uETH${pammStr})`);
    }
    for (const [st, cnt] of [...acc.otherStatuses.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2)) {
      sub.push(`${st}=${cnt}`);
    }
    if (acc.errorCount > 0) sub.push(`err=${acc.errorCount}`);
    if (sub.length > 0) parts.push(`${builder}:${sub.join(",")}`);
  }
  return parts.length > 0 ? parts.join("; ") : null;
}

function summarizeStateStreamTracesForBlock(
  flightRecorder: LoadedLiveRunFlightRecorder,
  blockNumber: number,
  preferredBuilderFamily?: string | null,
): { readonly summary: string | null; readonly allFilteredOrTimeout: boolean } {
  if (!flightRecorder.available) return { summary: null, allFilteredOrTimeout: false };
  const traces = flightRecorder.byTargetBlock.get(blockNumber);
  if (!traces || traces.length === 0) return { summary: null, allFilteredOrTimeout: false };
  const ssTraces = traces.filter((t) => t.kind === "state_stream");
  if (ssTraces.length === 0) return { summary: null, allFilteredOrTimeout: false };

  const byStream = new Map<string, Map<string, number>>();
  const matchingStreamTraces: FlightRecorderRunTrace[] = [];
  for (const tr of ssTraces) {
    const stream = tr.streamName ?? tr.source ?? "state-stream";
    let stallMap = byStream.get(stream);
    if (!stallMap) {
      stallMap = new Map<string, number>();
      byStream.set(stream, stallMap);
    }
    const label = tr.stallCode !== STALL_CODE.OK ? tr.stallName : (tr.outcome || "ok");
    stallMap.set(label, (stallMap.get(label) ?? 0) + 1);
    if (preferredBuilderFamily && normalizeBuilderFamily(stream) === preferredBuilderFamily) {
      matchingStreamTraces.push(tr);
    }
  }
  const streamParts: string[] = [];
  for (const [stream, stallMap] of [...byStream.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const topStalls = [...stallMap.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([name, cnt]) => `${name}=${cnt}`)
      .join(",");
    streamParts.push(`${stream}:${topStalls}`);
  }
  const evalSet = matchingStreamTraces.length > 0 ? matchingStreamTraces : ssTraces;
  const allFilteredOrTimeout =
    evalSet.length > 0 && evalSet.every((tr) => FILTERED_OR_TIMEOUT_STALL_CODES.has(tr.stallCode));
  return { summary: streamParts.join("; "), allFilteredOrTimeout };
}

/**
 * Streams `state-stream-frames.jsonl` (or falls back to scoped sudo reader for root-owned runs)
 * to collect `pricedAddresses` per target block without buffering oversized JSONL files.
 */
async function loadStateStreamFramesPricedByBlock(
  runInfo: ResolvedLiveRunInfo,
  targetBlocks: ReadonlySet<number>,
): Promise<Map<number, Set<string>>> {
  const pricedByBlock = new Map<number, Set<string>>();
  const addAddresses = (targetBlock: number, addrs: readonly string[]): void => {
    if (!targetBlocks.has(targetBlock)) return;
    let set = pricedByBlock.get(targetBlock);
    if (!set) {
      set = new Set<string>();
      pricedByBlock.set(targetBlock, set);
    }
    for (const a of addrs) {
      if (typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a)) {
        set.add(a.toLowerCase());
      }
    }
  };

  const directPath = join(runInfo.runDir, "state-stream-frames.jsonl");
  if (!runInfo.usedSudoReader && existsSync(directPath)) {
    const rl = createInterface({
      input: createReadStream(directPath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const fr = (obj.frame && typeof obj.frame === "object" ? obj.frame : obj) as Record<string, unknown>;
        const tb = Number(fr.targetBlock);
        if (!Number.isSafeInteger(tb) || !targetBlocks.has(tb)) continue;
        const priced = Array.isArray(fr.pricedAddresses) ? (fr.pricedAddresses as string[]) : [];
        const diffKeys =
          fr.stateDiff && typeof fr.stateDiff === "object" ? Object.keys(fr.stateDiff as Record<string, unknown>) : [];
        addAddresses(tb, [...priced, ...diffKeys]);
      } catch {
        // skip malformed line
      }
    }
    return pricedByBlock;
  }

  try {
    const loaded = readStateStreamReplayBundlesForRun(runInfo, { targetBlocks });
    if (loaded.available) {
      for (const bundle of loaded.bundles) {
        for (const frame of bundle.frames) {
          addAddresses(frame.targetBlock ?? bundle.parentBlock + 1, [
            ...(frame.pricedAddresses ?? []),
            ...Object.keys(frame.stateDiff ?? {}),
          ]);
        }
      }
    }
  } catch {
    // non-fatal
  }
  return pricedByBlock;
}

function detectBlindWindowBlocks(
  runInfo: ResolvedLiveRunInfo,
  flightRecorder: LoadedLiveRunFlightRecorder,
  fromBlock: number,
  toBlock: number,
  scannedBlocks?: ReadonlyMap<number, ScannedBlockData>,
): Set<number> {
  const blindBlocks = new Set<number>();
  if (flightRecorder.available) {
    const sortedBlocks = scannedBlocks
      ? [...scannedBlocks.values()]
          .filter((b) => b.blockTimestampMs > 0)
          .sort((a, b) => a.blockNumber - b.blockNumber)
      : [];
    const resolveBlockByTimestampMs = (tsMs: number): number | null => {
      if (sortedBlocks.length === 0 || !Number.isFinite(tsMs) || tsMs <= 0) return null;
      for (let i = 0; i < sortedBlocks.length; i++) {
        const blk = sortedBlocks[i]!;
        const prevTs = i > 0 ? sortedBlocks[i - 1]!.blockTimestampMs : blk.blockTimestampMs - 12_000;
        if (tsMs > prevTs && tsMs <= blk.blockTimestampMs) {
          return blk.blockNumber;
        }
      }
      return null;
    };
    for (const trace of flightRecorder.traces) {
      if (!BLIND_WINDOW_STALL_CODES.has(trace.stallCode)) continue;
      if (trace.targetBlock > 0) {
        blindBlocks.add(trace.targetBlock);
      } else {
        const tsMs = trace.receivedAtMs ?? trace.waterfall[0]?.timestampMs ?? 0;
        const resolvedBlk = resolveBlockByTimestampMs(tsMs);
        if (resolvedBlk !== null) {
          blindBlocks.add(resolvedBlk);
        }
      }
    }
  }
  const eventsPath = join(runInfo.runDir, "events.jsonl");
  if (!runInfo.usedSudoReader && existsSync(eventsPath)) {
    try {
      const publishedHeads = new Set<number>();
      for (const rawLine of readFileSync(eventsPath, "utf8").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          const blk = Number(obj.blockNumber ?? obj.sourceBlock ?? obj.head ?? 0);
          if (Number.isSafeInteger(blk) && blk > 0) {
            publishedHeads.add(blk);
            const headLagMs = Number(obj.headerLagMs ?? obj.headLagMs ?? 0);
            const pricingMs = Number(obj.blockPricingMs ?? obj.pricingMs ?? 0);
            if (headLagMs + pricingMs >= 3_500) {
              blindBlocks.add(blk + 1);
            }
          }
        } catch {
          // ignore malformed line
        }
      }
      if (publishedHeads.size > 0) {
        for (let b = fromBlock; b <= toBlock; b++) {
          if (!publishedHeads.has(b - 1)) blindBlocks.add(b);
        }
      }
    } catch {
      // ignore
    }
  }
  return blindBlocks;
}

function resolveOurWalletAddresses(
  runInfo: ResolvedLiveRunInfo,
  explicitWallet?: string,
  explicitBotvmAddress?: string,
): Set<string> {
  const out = new Set<string>();
  if (explicitWallet && /^0x[0-9a-fA-F]{40}$/.test(explicitWallet)) out.add(explicitWallet.toLowerCase());
  if (explicitBotvmAddress && /^0x[0-9a-fA-F]{40}$/.test(explicitBotvmAddress)) out.add(explicitBotvmAddress.toLowerCase());
  if (!runInfo.usedSudoReader) {
    for (const fname of ["permit.json", "request.json", "run-contract.json"]) {
      const p = join(runInfo.runDir, fname);
      if (!existsSync(p)) continue;
      try {
        const obj = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
        for (const field of ["wallet", "owner", "executor", "botvmAddress"]) {
          const v = obj[field];
          if (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v)) out.add(v.toLowerCase());
        }
      } catch {
        // ignore
      }
    }
  }
  if (out.size === 0) {
    out.add(PRODUCTION_BOTVM_OWNER.toLowerCase());
    out.add(PRODUCTION_BOTVM_ADDRESS.toLowerCase());
  }
  return out;
}

export interface BuildLiveRunGapReportInput {
  readonly spec: string;
  readonly rpcUrl?: string;
  readonly rpcCall?: GapReportRpcCall;
  readonly runsRoot?: string;
  readonly orderflowJournalDir?: string;
  readonly fromBlock?: number;
  readonly toBlock?: number;
  readonly maxBlocks?: number;
  readonly top?: number;
  readonly concurrency?: number;
  readonly ourWallet?: string;
  readonly botvmAddress?: string;
  readonly foldingPolicy?: FamilyCallFoldingPolicy;
  readonly catalogPoolStatus?: ReadonlyMap<string, CatalogPoolStatusEntry>;
  /** Optional pre-loaded `candidateInstanceKey -> poolAddress` lookup map from `loadCatalogMetadataForRun`. */
  readonly edgeIdToPoolAddress?: ReadonlyMap<string, string>;
  readonly blockCache?: BlockRpcCache;
  readonly readyStageRootDir?: string;
  /** Unified TargetTxSelector mode (`bundled | seen | block-bribed-atomic`, default `block-bribed-atomic`). */
  readonly victimMode?: LiveRunVictimMode;
  /** In `--victim-mode seen`, whether to include `tx_filtered_drop` victims (default false). */
  readonly includeFilteredDrops?: boolean;
  /** Optional pre-computed canonical `triageCompetitorTx` records to avoid re-running triage. */
  readonly preTriagedByTxHash?: ReadonlyMap<string, CompetitorTriageRecord>;
  /** Optional front-end TargetTxSelector filters (`--tx`, `--tx-file`, `--address`, `--shadow-log`). */
  readonly filterTxHashes?: readonly string[];
  readonly filterAddresses?: readonly string[];
  readonly shadowLogFile?: string;
  /** Optional Stage 4 view filters (`--strategy-kind`, `--backrun-source`). */
  readonly strategyKinds?: readonly UnifiedStrategyKind[];
  readonly backrunSources?: readonly BackrunTriggerSource[];
}

export function parseStrategyKindFilter(raw: string | undefined): readonly UnifiedStrategyKind[] {
  if (!raw || !raw.trim()) return [];
  const out: UnifiedStrategyKind[] = [];
  for (const part of raw.split(",")) {
    const up = part.trim().toUpperCase();
    if (!up) continue;
    if (up === "BLOCKSCAN" || up === "BACKRUN" || up === "EXCLUDED" || up === "UNKNOWN") {
      if (!out.includes(up)) out.push(up);
    } else {
      throw new Error(
        `Invalid --strategy-kind value "${part.trim()}": expected one of ${UNIFIED_STRATEGY_KINDS.join(", ")}`,
      );
    }
  }
  return Object.freeze(out);
}

export function parseBackrunSourceFilter(raw: string | undefined): readonly BackrunTriggerSource[] {
  if (!raw || !raw.trim()) return [];
  const out: BackrunTriggerSource[] = [];
  for (const part of raw.split(",")) {
    const low = part.trim().toLowerCase();
    if (!low) continue;
    if ((BACKRUN_TRIGGER_SOURCES as readonly string[]).includes(low)) {
      const cast = low as BackrunTriggerSource;
      if (!out.includes(cast)) out.push(cast);
    } else {
      throw new Error(
        `Invalid --backrun-source value "${part.trim()}": expected one of ${BACKRUN_TRIGGER_SOURCES.join(", ")}`,
      );
    }
  }
  return Object.freeze(out);
}

function canonicalSortBackrunSources(tags: ReadonlySet<BackrunTriggerSource>): readonly BackrunTriggerSource[] {
  const ordered: BackrunTriggerSource[] = [];
  for (const src of BACKRUN_TRIGGER_SOURCES) {
    if (tags.has(src)) ordered.push(src);
  }
  return Object.freeze(ordered);
}

/**
 * Pure-offline Single-Pipeline Unified Gap Report (`live-run-gap-report/v2`):
 *
 *  - Stage 1: Protocol-agnostic sample set = ALL on-chain builder-paying strict closed-loop atomic
 *    txs in `[fromBlock..toBlock]` ∪ ALL of our submitted waves (victim backruns + state-stream).
 *  - Stage 2: Single `entrySource` tag per opportunity (`public-mempool | mev-blocker | servo |
 *    mev-share | state-stream | blockscan | private-unseen`), using unified `pricedAddresses` across
 *    `state-stream-frames.jsonl` ∪ `orderflow-journal` `state_stream_address_observed` ∪ `FlightRecorder`.
 *  - Stage 3: Single attribution pass via `competitor-triage.ts` + declarative `FamilyCallFoldingPolicy`
 *    (compiled from `selector-*.json`, zero hardcoding) assigning ONE mutually-exclusive `gapVerdict`.
 *  - Stage 4: Slice the SAME `opportunities` array by `entrySource` and by `gapVerdict` + compact
 *    Orderflow Funnel + `diffLiveRunGapReports(curr, prev)`.
 */
export async function buildLiveRunGapReport(input: BuildLiveRunGapReportInput): Promise<LiveRunGapReport> {
  const startMs = Date.now();
  const rpcUrl = input.rpcUrl ?? "http://127.0.0.1:8545";
  const blockCache: BlockRpcCache = input.blockCache ?? new Map();
  const foldingPolicy = input.foldingPolicy ?? (await loadProductionFamilyCallFoldingPolicy());
  const effectiveVictimMode: LiveRunVictimMode = input.shadowLogFile
    ? "bundled"
    : (input.victimMode ?? "block-bribed-atomic");
  const includeFilteredDrops = input.includeFilteredDrops === true;

  const runInfo = resolveLiveRunSelection({
    spec: input.spec,
    runsRoot: input.runsRoot,
  });
  const flightRecorder = readLiveRunFlightRecorder(runInfo.runDir);
  const flightRecorderStalls = flightRecorder.available
    ? summarizeFlightRecorderStalls(flightRecorder.traces)
    : null;

  const loadedBundled = loadLiveRunVictimGroups({
    spec: runInfo.runDir,
    victimMode: "bundled",
    runsRoot: input.runsRoot,
    orderflowJournalDir: input.orderflowJournalDir,
    fromBlock: input.fromBlock,
    toBlock: input.toBlock,
  });
  const manualShadowGroups = input.shadowLogFile
    ? parseShadowSubmissionGroupsFromFiles([{ filePath: input.shadowLogFile }], {
        fromBlock: input.fromBlock,
        toBlock: input.toBlock,
      })
    : null;
  const activeSubmissionGroups = manualShadowGroups ?? loadedBundled.groups;
  const stateStreamShadowClues = manualShadowGroups ? [] : readStateStreamShadowCluesForRun(runInfo);

  // Resolve tight [firstBlock..lastBlock] scan window.
  const allCandidateBlocks: number[] = [];
  if (loadedBundled.effectiveFromBlock !== null) allCandidateBlocks.push(loadedBundled.effectiveFromBlock);
  if (loadedBundled.effectiveToBlock !== null) allCandidateBlocks.push(loadedBundled.effectiveToBlock);
  for (const g of loadedBundled.groups) {
    if (g.minTargetBlock > 0) allCandidateBlocks.push(g.minTargetBlock);
    if (g.maxTargetBlock > 0) allCandidateBlocks.push(g.maxTargetBlock);
  }
  for (const clue of stateStreamShadowClues) {
    if (clue.targetBlock > 0) allCandidateBlocks.push(clue.targetBlock);
  }
  for (const tr of flightRecorder.traces) {
    if (tr.targetBlock > 0) allCandidateBlocks.push(tr.targetBlock);
  }

  let firstBlock =
    input.fromBlock ??
    runInfo.targetWindowFromBlock ??
    loadedBundled.effectiveFromBlock ??
    (allCandidateBlocks.length > 0 ? Math.min(...allCandidateBlocks) : 0);
  let lastBlock =
    input.toBlock ??
    runInfo.targetWindowToBlock ??
    loadedBundled.effectiveToBlock ??
    (allCandidateBlocks.length > 0 ? Math.max(...allCandidateBlocks) : 0);

  const maxBlocks = Math.max(1, input.maxBlocks ?? 120);
  if (firstBlock > 0 && lastBlock >= firstBlock && lastBlock - firstBlock + 1 > maxBlocks) {
    firstBlock = lastBlock - maxBlocks + 1;
  }

  let catalogPoolStatus: ReadonlyMap<string, CatalogPoolStatusEntry>;
  let edgeIdToPoolAddress: ReadonlyMap<string, string>;
  if (input.catalogPoolStatus && input.edgeIdToPoolAddress) {
    catalogPoolStatus = input.catalogPoolStatus;
    edgeIdToPoolAddress = input.edgeIdToPoolAddress;
  } else if (!input.catalogPoolStatus) {
    const loadedMeta = loadCatalogMetadataForRun({
      runInfo,
      readyStageRootDir: input.readyStageRootDir,
    });
    catalogPoolStatus = loadedMeta.catalogPoolStatus;
    edgeIdToPoolAddress = input.edgeIdToPoolAddress ?? loadedMeta.edgeIdToPoolAddress;
  } else {
    catalogPoolStatus = input.catalogPoolStatus;
    edgeIdToPoolAddress =
      stateStreamShadowClues.length > 0 || activeSubmissionGroups.length > 0
        ? loadCatalogMetadataForRun({
            runInfo,
            readyStageRootDir: input.readyStageRootDir,
          }).edgeIdToPoolAddress
        : new Map<string, string>();
  }
  const knownCatalogAddresses = new Set<string>(catalogPoolStatus.keys());
  const resolvePoolAddressForEdgeId = (edgeId: string): string | null => {
    const mapped = edgeIdToPoolAddress.get(edgeId);
    if (mapped) return mapped;
    const m = edgeId.match(/0x[0-9a-fA-F]{40}/);
    return m ? m[0].toLowerCase() : null;
  };
  const ourWallets = resolveOurWalletAddresses(runInfo, input.ourWallet, input.botvmAddress);

  // Single-pass block scan delegated to canonical `competitor-triage.ts` (ZERO trace RPC in this file).
  const blockNumbers: number[] = [];
  if (firstBlock > 0 && lastBlock >= firstBlock) {
    for (let b = firstBlock; b <= lastBlock; b++) blockNumbers.push(b);
  }
  const blockNumberSet = new Set<number>(blockNumbers);
  const concurrency = Math.max(1, Math.min(12, input.concurrency ?? 6));
  const scanRes = await scanBlockWindowTransactions({
    blockNumbers,
    rpcUrl,
    rpcCall: input.rpcCall,
    blockCache,
    knownCatalogAddresses,
    foldingPolicy,
    concurrency,
  });
  const scannedBlocks = scanRes.blocks;
  const txIndexByHash = scanRes.txByHash;
  const rpcCallCounts = scanRes.rpcCallCounts;
  const traceFailedBlocks = scanRes.traceFailedBlocks;
  const builderStatsByBlock = loadBuilderStatsByBlockForRun(runInfo, blockNumberSet);

  // Orderflow journal + unified pricedAddresses (`state-stream-frames.jsonl` ∪ `orderflow-journal` ∪ `FlightRecorder`)
  let journalDir: string | null = null;
  let metadataRecordsFiltered = 0;
  let journalStateStreamPricedByBlock: ReadonlyMap<number, ReadonlySet<string>> = new Map();
  interface ChannelAcc {
    readonly seenHashes: Set<string>;
    readonly admittedHashes: Set<string>;
    readonly filteredDropHashes: Set<string>;
    readonly firstHeadByHash: Map<string, number>;
  }
  const channelAccs = new Map<string, ChannelAcc>();
  const getChannelAcc = (source: string): ChannelAcc => {
    let acc = channelAccs.get(source);
    if (!acc) {
      acc = {
        seenHashes: new Set(),
        admittedHashes: new Set(),
        filteredDropHashes: new Set(),
        firstHeadByHash: new Map(),
      };
      channelAccs.set(source, acc);
    }
    return acc;
  };
  for (const ch of CANONICAL_ORDERFLOW_CHANNELS) getChannelAcc(ch);

  const txHashByPrefix42 = new Map<string, string>();
  for (const h of txIndexByHash.keys()) {
    if (h.length >= 42 && h.startsWith("0x")) {
      txHashByPrefix42.set(h.slice(0, 42), h);
    }
  }

  const observedSourceByVictimHash = new Map<string, UnifiedEntrySource>();
  const observedSourceByVictimKeyPrefix = new Map<string, UnifiedEntrySource>();
  const filteredDropVictimHashes = new Set<string>();
  const admittedVictimHashes = new Set<string>();
  const lookupObservedVictimSource = (hash: string): UnifiedEntrySource | undefined =>
    observedSourceByVictimHash.get(hash) ??
    (hash.length >= 42 ? observedSourceByVictimKeyPrefix.get(hash.slice(0, 42)) : undefined);

  if (firstBlock > 0 && lastBlock >= firstBlock) {
    try {
      const funnelData = readLiveRunOrderflowFunnelRecords({
        runInfo,
        fromBlock: firstBlock,
        toBlock: lastBlock,
        orderflowJournalDir: input.orderflowJournalDir,
      });
      journalDir = funnelData.journalDir;
      metadataRecordsFiltered = funnelData.metadataRecordsFiltered;
      journalStateStreamPricedByBlock = funnelData.stateStreamAddressesByBlock;
      for (const rec of funnelData.txRecords) {
        const hash = rec.hash.toLowerCase();
        const acc = getChannelAcc(rec.source);
        acc.seenHashes.add(hash);
        const normSrc = normalizeObservedEntrySource(rec.source);
        if (normSrc && !observedSourceByVictimHash.has(hash)) {
          observedSourceByVictimHash.set(hash, normSrc);
        }
        if (rec.kind === "tx_admitted") {
          acc.admittedHashes.add(hash);
          admittedVictimHashes.add(hash);
        } else {
          acc.filteredDropHashes.add(hash);
          filteredDropVictimHashes.add(hash);
        }
        const prevHead = acc.firstHeadByHash.get(hash);
        if (prevHead === undefined || rec.headBlock < prevHead) {
          acc.firstHeadByHash.set(hash, rec.headBlock);
        }
      }
    } catch {
      // Journal unavailable
    }
  }

  if (flightRecorder.available) {
    for (const tr of flightRecorder.traces) {
      if (tr.kind !== "victim_tx") continue;
      if (!tr.victimTxHash && !tr.victimKeyPrefix) continue;
      if (firstBlock > 0 && tr.targetBlock > 0 && (tr.targetBlock < firstBlock || tr.targetBlock > lastBlock + 1)) {
        continue;
      }
      const prefix42 = tr.victimKeyPrefix ?? tr.victimTxHash!.slice(0, 42);
      const resolvedHash =
        tr.victimTxHash?.toLowerCase() ?? txHashByPrefix42.get(prefix42) ?? prefix42;
      const acc = getChannelAcc(tr.source);
      acc.seenHashes.add(resolvedHash);
      const normSrc = normalizeObservedEntrySource(tr.source);
      if (normSrc) {
        if (resolvedHash.length === 66 && !observedSourceByVictimHash.has(resolvedHash)) {
          observedSourceByVictimHash.set(resolvedHash, normSrc);
        }
        if (!observedSourceByVictimKeyPrefix.has(prefix42)) {
          observedSourceByVictimKeyPrefix.set(prefix42, normSrc);
        }
      }
      const isFiltered = tr.terminalStageId <= STAGE_ID.S1_ADMIT && tr.stallCode !== STALL_CODE.OK;
      if (isFiltered) {
        acc.filteredDropHashes.add(resolvedHash);
        filteredDropVictimHashes.add(resolvedHash);
      } else {
        acc.admittedHashes.add(resolvedHash);
        admittedVictimHashes.add(resolvedHash);
      }
      if (tr.targetBlock > 0 && !acc.firstHeadByHash.has(resolvedHash)) {
        acc.firstHeadByHash.set(resolvedHash, tr.targetBlock - 1);
      }
    }
  }

  // State-stream pricedAddresses single-source-of-truth selection:
  //   - New runs with `flight-recorder.sqlite` carrying deduplicated `S0_INGRESS` pricedAddresses:
  //     read directly from `VictimFlightRecorder` (100% block coverage, zero 32 MiB byte cap).
  //   - Legacy runs without `flight-recorder.sqlite` (e.g. 7b71de09):
  //     union `state-stream-frames.jsonl` ∪ `orderflow-journal` `state_stream_address_observed`.
  const unifiedPricedByBlock = new Map<number, Set<string>>();
  const allPricedAddressesAcrossRun = new Set<string>();
  const addPriced = (blkNum: number, addrs: Iterable<string>): void => {
    let set = unifiedPricedByBlock.get(blkNum);
    if (!set) {
      set = new Set<string>();
      unifiedPricedByBlock.set(blkNum, set);
    }
    for (const a of addrs) {
      if (typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a)) {
        const low = a.toLowerCase();
        set.add(low);
        allPricedAddressesAcrossRun.add(low);
      }
    }
  };
  const useFlightRecorderPricedSot =
    flightRecorder.available && flightRecorder.stateStreamPricedAddressesByBlock.size > 0;
  const pricedAddressSource: "flight-recorder" | "legacy-frames-union-journal" =
    useFlightRecorderPricedSot ? "flight-recorder" : "legacy-frames-union-journal";
  if (useFlightRecorderPricedSot) {
    for (const [blkNum, set] of flightRecorder.stateStreamPricedAddressesByBlock.entries()) {
      if (blockNumberSet.size === 0 || blockNumberSet.has(blkNum)) {
        addPriced(blkNum, set);
      }
    }
  } else {
    const framesPricedByBlock = await loadStateStreamFramesPricedByBlock(runInfo, blockNumberSet);
    for (const [blkNum, set] of framesPricedByBlock.entries()) addPriced(blkNum, set);
    for (const [blkNum, set] of journalStateStreamPricedByBlock.entries()) addPriced(blkNum, set);
    for (const [blkNum, set] of flightRecorder.stateStreamPricedAddressesByBlock.entries()) {
      addPriced(blkNum, set);
    }
  }

  const blindWindowBlocks = detectBlindWindowBlocks(
    runInfo,
    flightRecorder,
    firstBlock,
    lastBlock,
    scannedBlocks,
  );

  // Compact Orderflow Funnel summary
  const allUniqueSeen = new Set<string>();
  const allAdmitted = new Set<string>();
  const allFilteredDrop = new Set<string>();
  const allMined = new Set<string>();
  let totalPreQueueDrop = 0;
  const byChannelFunnel: OrderflowChannelFunnelRow[] = [];

  for (const [source, acc] of channelAccs.entries()) {
    const preQueueDrop = flightRecorder.preQueueDropsBySource.get(source) ?? 0;
    totalPreQueueDrop += preQueueDrop;
    let mined = 0;
    let d0 = 0;
    let d1 = 0;
    let d2 = 0;
    let d3Plus = 0;
    let negative = 0;
    for (const h of acc.seenHashes) {
      allUniqueSeen.add(h);
      if (acc.admittedHashes.has(h)) allAdmitted.add(h);
      if (acc.filteredDropHashes.has(h)) allFilteredDrop.add(h);
      const tx = txIndexByHash.get(h);
      if (tx) {
        mined++;
        allMined.add(h);
        const seenHead = acc.firstHeadByHash.get(h);
        if (seenHead !== undefined && seenHead > 0) {
          const delta = tx.blockNumber - seenHead;
          if (delta < 0) negative++;
          else if (delta === 0) d0++;
          else if (delta === 1) d1++;
          else if (delta === 2) d2++;
          else d3Plus++;
        }
      }
    }
    byChannelFunnel.push(
      Object.freeze({
        source,
        uniqueTxsSeen: acc.seenHashes.size,
        admittedCount: acc.admittedHashes.size,
        filteredDropCount: acc.filteredDropHashes.size,
        preQueueDropCount: preQueueDrop,
        minedCount: mined,
        inclusionRatePct:
          acc.seenHashes.size > 0 ? Number(((mined / acc.seenHashes.size) * 100).toFixed(2)) : 0,
        landingDistribution: Object.freeze({ d0, d1, d2, d3Plus, negative }),
      }),
    );
  }

  const orderflowFunnel: OrderflowFunnelCompactSummary = Object.freeze({
    journalDir,
    metadataRecordsFiltered,
    totalUniqueTxsSeen: allUniqueSeen.size,
    totalAdmitted: allAdmitted.size,
    totalFilteredDrop: allFilteredDrop.size,
    totalPreQueueDrop,
    totalMined: allMined.size,
    overallInclusionRatePct:
      allUniqueSeen.size > 0 ? Number(((allMined.size / allUniqueSeen.size) * 100).toFixed(2)) : 0,
    byChannel: Object.freeze(byChannelFunnel),
  });

  // Helpers over scanned blocks
  const isOurTx = (tx: ScannedBlockTxEntry): boolean =>
    ourWallets.has(tx.from) || (tx.to !== null && ourWallets.has(tx.to));

  const atomicCache = new Map<string, boolean>();
  const isStrictAtomic = (tx: ScannedBlockTxEntry): boolean => {
    const hit = atomicCache.get(tx.txHash);
    if (hit !== undefined) return hit;
    const pre = input.preTriagedByTxHash?.get(tx.txHash);
    if (pre) {
      const res = pre.strategyKind !== "EXCLUDED";
      atomicCache.set(tx.txHash, res);
      return res;
    }
    const blk = scannedBlocks.get(tx.blockNumber);
    const prior = blk ? blk.receipts.slice(0, tx.txIndex) : [];
    const res = isStrictClosedLoopAtomicFromReceiptAndTrace({
      txFrom: tx.from,
      txTo: tx.to,
      txIndex: tx.txIndex,
      status: tx.statusOk ? "0x1" : "0x0",
      receiptLogs: tx.logs,
      callTrace: tx.callTrace,
      blockMiner: tx.blockMiner,
      priorBlockReceipts: prior,
    });
    atomicCache.set(tx.txHash, res);
    return res;
  };

  const classifyTxPools = (tx: ScannedBlockTxEntry): readonly WinnerPoolClassification[] => {
    const pre = input.preTriagedByTxHash?.get(tx.txHash);
    if (pre?.winnerPools && pre.winnerPools.length > 0) return pre.winnerPools;
    const actors = new Set<string>([tx.from]);
    if (tx.to) actors.add(tx.to);
    return classifyWinnerPools({
      poolAddresses: tx.nonTokenPools,
      callTrace: tx.callTrace,
      callSelectorsByAddr: tx.callSelectorsByAddr,
      knownCatalogAddresses,
      catalogPoolStatus,
      foldingPolicy,
      actors,
    });
  };

  // =========================================================================
  // STAGE 1: Protocol-Agnostic Unified Sample Set
  //   (ALL builder-paying strict closed-loop atomic txs ∪ ALL submitted waves)
  // =========================================================================
  interface SubmissionBinding {
    readonly kind: "victim_backrun" | "state_stream";
    readonly channel: string;
    readonly entrySource: UnifiedEntrySource;
    readonly victimTxHash: string | null;
    readonly streamKey: string | null;
    readonly minTargetBlock: number;
    readonly maxTargetBlock: number;
    readonly ourBidWei: string;
    readonly ourGrossWei: string;
    readonly ourGasUsed: string;
    readonly targetPoolAddresses: ReadonlySet<string>;
    /** Canonical builder families (e.g. `titan`, `bombora`, `buildernet`) this submission was actually sent to. */
    readonly builderFamilies: ReadonlySet<string>;
  }

  // Deduplicate state-stream shadow clues per (streamName, targetBlock)
  interface StateStreamSubAcc {
    readonly streamName: string;
    readonly targetBlock: number;
    bestBidWei: bigint;
    bestGrossWei: bigint;
    bestGasUsed: bigint;
    readonly poolAddresses: Set<string>;
    readonly builderFamilies: Set<string>;
  }
  const ssSubsByKey = new Map<string, StateStreamSubAcc>();
  for (const clue of stateStreamShadowClues) {
    if (firstBlock > 0 && (clue.targetBlock < firstBlock || clue.targetBlock > lastBlock)) continue;
    const streamName = clue.streamName ?? "state-stream";
    const key = `${streamName}:${clue.targetBlock}`;
    let acc = ssSubsByKey.get(key);
    if (!acc) {
      acc = {
        streamName,
        targetBlock: clue.targetBlock,
        bestBidWei: 0n,
        bestGrossWei: 0n,
        bestGasUsed: 0n,
        poolAddresses: new Set<string>(),
        builderFamilies: new Set<string>(),
      };
      ssSubsByKey.set(key, acc);
    }
    const raw = clue as unknown as Record<string, unknown>;
    const bid = parseHexBigIntSafe(raw.coinbaseBidWei ?? raw.coinbaseBribeWei);
    const gross = parseHexBigIntSafe(raw.grossProfitWeth ?? raw.expectedGrossProfitWeth);
    const gas = parseHexBigIntSafe(raw.gasUsed);
    if (bid > acc.bestBidWei || (bid === acc.bestBidWei && gross > acc.bestGrossWei)) {
      acc.bestBidWei = bid;
      acc.bestGrossWei = gross;
      acc.bestGasUsed = gas;
    }
    for (const edgeId of clue.edgeIds ?? []) {
      const resolvedPool = resolvePoolAddressForEdgeId(edgeId);
      if (resolvedPool) acc.poolAddresses.add(resolvedPool);
    }
    const acceptedResults = (clue.builderResults ?? []).filter((r) => r.accepted);
    const builderSources =
      acceptedResults.length > 0
        ? acceptedResults.map((r) => r.builder)
        : (clue.builderResults ?? []).length > 0
          ? clue.builderResults.map((r) => r.builder)
          : (clue.builders ?? []);
    for (const b of builderSources) {
      const fam = normalizeBuilderFamily(b);
      if (fam) acc.builderFamilies.add(fam);
    }
    if (acc.builderFamilies.size === 0 && /titan/i.test(streamName)) {
      acc.builderFamilies.add("titan");
    }
  }

  const allSubmissions: SubmissionBinding[] = [];
  for (const grp of activeSubmissionGroups) {
    const channel = grp.channels?.[0] ?? "backrun";
    const src =
      normalizeObservedEntrySource(channel) ??
      observedSourceByVictimHash.get(grp.victimTxHash.toLowerCase()) ??
      "public-mempool";
    const poolSet = new Set<string>();
    for (const eid of grp.edgeIds) {
      const resolvedPool = resolvePoolAddressForEdgeId(eid);
      if (resolvedPool) poolSet.add(resolvedPool);
    }
    allSubmissions.push({
      kind: "victim_backrun",
      channel,
      entrySource: src,
      victimTxHash: grp.victimTxHash.toLowerCase(),
      streamKey: null,
      minTargetBlock: grp.minTargetBlock,
      maxTargetBlock: grp.maxTargetBlock,
      ourBidWei: grp.bestBidWei,
      ourGrossWei: grp.bestBidGrossWei,
      ourGasUsed: grp.bestBidGasUsed,
      targetPoolAddresses: poolSet,
      builderFamilies: new Set<string>(),
    });
  }
  for (const acc of ssSubsByKey.values()) {
    allSubmissions.push({
      kind: "state_stream",
      channel: acc.streamName,
      entrySource: "state-stream",
      victimTxHash: null,
      streamKey: `${acc.streamName}:${acc.targetBlock}`,
      minTargetBlock: acc.targetBlock,
      maxTargetBlock: acc.targetBlock,
      ourBidWei: acc.bestBidWei.toString(),
      ourGrossWei: acc.bestGrossWei.toString(),
      ourGasUsed: acc.bestGasUsed.toString(),
      targetPoolAddresses: acc.poolAddresses,
      builderFamilies: acc.builderFamilies,
    });
  }

  // Index our submissions against on-chain txs (1-to-many per txHash so sibling streams NEVER double-count builder payment!)
  const submissionsByMatchedTxHash = new Map<string, SubmissionBinding[]>();
  const attachSubmissionToTx = (txHash: string, sub: SubmissionBinding): void => {
    let list = submissionsByMatchedTxHash.get(txHash);
    if (!list) {
      list = [];
      submissionsByMatchedTxHash.set(txHash, list);
    }
    list.push(sub);
    matchedSubmissions.add(sub);
  };
  const pickPrimarySubmission = (subs: readonly SubmissionBinding[] | undefined): SubmissionBinding | null => {
    if (!subs || subs.length === 0) return null;
    let best = subs[0]!;
    let bestBid = parseHexBigIntSafe(best.ourBidWei);
    for (let i = 1; i < subs.length; i++) {
      const cand = subs[i]!;
      const bid = parseHexBigIntSafe(cand.ourBidWei);
      if (bid > bestBid) {
        best = cand;
        bestBid = bid;
      }
    }
    return best;
  };
  const matchedSubmissions = new Set<SubmissionBinding>();
  const unlinkedSubmissionOpportunities: UnifiedGapOpportunity[] = [];

  for (const sub of allSubmissions) {
    if (sub.kind === "victim_backrun" && sub.victimTxHash) {
      const victimTx = txIndexByHash.get(sub.victimTxHash);
      if (!victimTx) {
        const blk = scannedBlocks.get(sub.minTargetBlock);
        const frTrace = lookupFlightRecorderTrace(flightRecorder, sub.victimTxHash);
        const subTags: readonly BackrunTriggerSource[] =
          sub.entrySource !== "blockscan"
            ? Object.freeze([sub.entrySource])
            : Object.freeze<BackrunTriggerSource[]>(["private-unseen"]);
        unlinkedSubmissionOpportunities.push(
          Object.freeze({
            blockNumber: sub.minTargetBlock,
            txHash: null,
            txIndex: null,
            blockBuilder: blk?.blockBuilder ?? "unknown",
            strategyKind: "BACKRUN",
            backrunTriggerSources: subTags,
            entrySource: sub.entrySource,
            gapVerdict: "NO_BACKRUNNER_OBSERVED",
            competitionVerdict: "NO_BACKRUNNER_OBSERVED",
            submitted: true,
            submissionChannel: sub.channel,
            streamKey: null,
            victimTxHash: sub.victimTxHash,
            victimDistance: null,
            isStrictClosedLoopAtomic: null,
            totalBuilderPaymentWei: "0",
            totalBuilderPaymentUeth: 0,
            priorityFeePaidWei: "0",
            coinbaseTransferWei: "0",
            rivalGasUsed: "0",
            ourBidWei: sub.ourBidWei,
            ourGrossWei: sub.ourGrossWei,
            ourGasUsed: sub.ourGasUsed,
            ourMinTargetBlock: sub.minTargetBlock,
            ourMaxTargetBlock: sub.maxTargetBlock,
            pools: Object.freeze([]),
            streamPushedForPool: false,
            ourTraceSummary: frTrace
              ? `${frTrace.source}:${frTrace.terminalStage}:${frTrace.stallName}(${frTrace.totalMs}ms)`
              : null,
            detail: "victim_unmined_in_scan_window",
          }),
        );
        matchedSubmissions.add(sub);
        continue;
      }

      const blk = scannedBlocks.get(victimTx.blockNumber)!;
      const victimPools = new Set<string>(victimTx.nonTokenPools);
      const maxJ = Math.min(blk.txs.length - 1, victimTx.txIndex + VICTIM_LOOKBACK_WINDOW);
      let matchedWinner: ScannedBlockTxEntry | null = null;
      let matchedWinnerAtomic: boolean | null = null;

      for (let j = victimTx.txIndex + 1; j <= maxJ; j++) {
        const cand = blk.txs[j]!;
        if (!cand.statusOk || cand.from === victimTx.from) continue;
        if (isOurTx(cand)) {
          matchedWinner = cand;
          matchedWinnerAtomic = true;
          break;
        }
        const sharesPool = cand.nonTokenPools.some((p) => victimPools.has(p));
        if (!sharesPool) continue;
        const atomic = isStrictAtomic(cand);
        if (!matchedWinner || (!matchedWinnerAtomic && atomic)) {
          matchedWinner = cand;
          matchedWinnerAtomic = atomic;
          if (atomic) break;
        }
      }

      const targetMissed =
        victimTx.blockNumber < sub.minTargetBlock || victimTx.blockNumber > sub.maxTargetBlock;

      if (matchedWinner && (isOurTx(matchedWinner) || matchedWinnerAtomic === true)) {
        // Attach submission (including sibling channels) to this ONE atomic on-chain tx!
        attachSubmissionToTx(matchedWinner.txHash, sub);
      } else {
        // Either no backrunner, non-atomic rival, or target block missed without atomic winner
        const frTrace = lookupFlightRecorderTrace(flightRecorder, sub.victimTxHash);
        const pools = matchedWinner ? classifyTxPools(matchedWinner) : [];
        let gapVerdict: UnifiedGapVerdict;
        let subTag: EntryNotReceivedSubTag | undefined;
        let detail: string;
        if (matchedWinner && isOurTx(matchedWinner)) {
          gapVerdict = "WE_WON";
          detail = "our_tx_included";
        } else if (targetMissed) {
          gapVerdict = "LOSS_TARGET_BLOCK_MISSED";
          subTag = "target_block_missed";
          detail = `victim_block=${victimTx.blockNumber} outside [${sub.minTargetBlock}..${sub.maxTargetBlock}]`;
        } else if (!matchedWinner) {
          gapVerdict = "NO_BACKRUNNER_OBSERVED";
          detail = "no_shared_pool_follower_observed";
        } else {
          gapVerdict = "COMPETITION_LOST_NON_ATOMIC";
          detail = "rival_failed_strict_closed_loop_atomic";
        }
        const subTagSet = new Set<BackrunTriggerSource>();
        if (sub.entrySource !== "blockscan") subTagSet.add(sub.entrySource);
        const pushedBlk = unifiedPricedByBlock.get(victimTx.blockNumber);
        const winnerTouchesPushed = Boolean(
          pushedBlk && pools.some((p) => pushedBlk.has(p.address)),
        );
        if (winnerTouchesPushed) subTagSet.add("state-stream");
        const unlinkedSources = canonicalSortBackrunSources(subTagSet);
        const unlinkedStrategyKind: UnifiedStrategyKind =
          gapVerdict === "COMPETITION_LOST_NON_ATOMIC" ? "EXCLUDED" : "BACKRUN";
        const unlinkedCompetitionVerdict: BinaryCompetitionVerdict =
          matchedWinner && isOurTx(matchedWinner)
            ? "WE_WON"
            : !matchedWinner
              ? "NO_BACKRUNNER_OBSERVED"
              : matchedWinnerAtomic === true
                ? "COMPETITION_LOST_ATOMIC"
                : "COMPETITION_LOST_NON_ATOMIC";
        unlinkedSubmissionOpportunities.push(
          Object.freeze({
            blockNumber: victimTx.blockNumber,
            txHash: matchedWinner?.txHash ?? null,
            txIndex: matchedWinner?.txIndex ?? null,
            blockBuilder: blk.blockBuilder,
            strategyKind: unlinkedStrategyKind,
            backrunTriggerSources:
              unlinkedStrategyKind === "BACKRUN"
                ? unlinkedSources.length > 0
                  ? unlinkedSources
                  : Object.freeze<BackrunTriggerSource[]>(["private-unseen"])
                : Object.freeze([]),
            entrySource: sub.entrySource,
            gapVerdict,
            competitionVerdict: unlinkedCompetitionVerdict,
            ...(subTag ? { entryNotReceivedSubTag: subTag } : {}),
            submitted: true,
            submissionChannel: sub.channel,
            streamKey: null,
            victimTxHash: sub.victimTxHash,
            victimDistance: matchedWinner ? matchedWinner.txIndex - victimTx.txIndex : null,
            isStrictClosedLoopAtomic: matchedWinnerAtomic,
            totalBuilderPaymentWei: matchedWinner ? matchedWinner.totalBuilderPaymentWei.toString() : "0",
            totalBuilderPaymentUeth: matchedWinner ? weiToUeth(matchedWinner.totalBuilderPaymentWei) : 0,
            priorityFeePaidWei: matchedWinner ? matchedWinner.priorityFeePaidWei.toString() : "0",
            coinbaseTransferWei: matchedWinner ? matchedWinner.coinbaseTransferWei.toString() : "0",
            rivalGasUsed: matchedWinner ? matchedWinner.gasUsed.toString() : "0",
            ourBidWei: sub.ourBidWei,
            ourGrossWei: sub.ourGrossWei,
            ourGasUsed: sub.ourGasUsed,
            ourMinTargetBlock: sub.minTargetBlock,
            ourMaxTargetBlock: sub.maxTargetBlock,
            pools: Object.freeze(pools),
            streamPushedForPool: false,
            ourTraceSummary: frTrace
              ? `${frTrace.source}:${frTrace.terminalStage}:${frTrace.stallName}(${frTrace.totalMs}ms)`
              : null,
            detail,
          }),
        );
        matchedSubmissions.add(sub);
      }
      continue;
    }

    // State-stream submission matching (builder-isolated + pool-resolved, fail-closed on empty pools)
    const blk = scannedBlocks.get(sub.minTargetBlock);
    const blockBuilderFamily = blk ? normalizeBuilderFamily(blk.blockBuilder) : null;
    const builderMismatch = Boolean(
      blk &&
        sub.builderFamilies.size > 0 &&
        blockBuilderFamily !== null &&
        !sub.builderFamilies.has(blockBuilderFamily),
    );
    const pushedOnTargetBlock = unifiedPricedByBlock.get(sub.minTargetBlock);
    const streamSpecificTargets = new Set<string>();
    for (const p of sub.targetPoolAddresses) {
      if (pushedOnTargetBlock?.has(p) || allPricedAddressesAcrossRun.has(p)) {
        streamSpecificTargets.add(p);
      }
    }
    const effectiveMatchPools =
      streamSpecificTargets.size > 0 ? streamSpecificTargets : sub.targetPoolAddresses;
    let bestTx: ScannedBlockTxEntry | null = null;
    let bestAtomic: boolean | null = null;
    if (blk) {
      for (const tx of blk.txs) {
        if (!tx.statusOk) continue;
        if (isOurTx(tx)) {
          bestTx = tx;
          bestAtomic = true;
          break;
        }
        if (builderMismatch) continue;
        if (effectiveMatchPools.size === 0) continue;
        const overlaps = tx.nonTokenPools.some((p) => effectiveMatchPools.has(p));
        if (!overlaps) continue;
        const atomic = isStrictAtomic(tx);
        if (
          !bestTx ||
          (atomic && bestAtomic === false) ||
          (atomic === bestAtomic && tx.totalBuilderPaymentWei > bestTx.totalBuilderPaymentWei)
        ) {
          bestTx = tx;
          bestAtomic = atomic;
        }
      }
    }

    if (bestTx && (isOurTx(bestTx) || bestAtomic === true)) {
      // Merge sibling streams (e.g. titan-eu + bombora) onto ONE unique txHash — zero double counting!
      attachSubmissionToTx(bestTx.txHash, sub);
    } else {
      const pools = bestTx ? classifyTxPools(bestTx) : [];
      const ssBlockTrace = summarizeStateStreamTracesForBlock(
        flightRecorder,
        sub.minTargetBlock,
        normalizeBuilderFamily(sub.channel),
      );
      const ssBuilderStats = formatBlockBuilderStatsSummary(
        builderStatsByBlock,
        sub.minTargetBlock,
        sub.builderFamilies.size > 0 ? sub.builderFamilies : undefined,
      );
      const gapVerdict: UnifiedGapVerdict =
        bestTx && isOurTx(bestTx)
          ? "WE_WON"
          : bestTx && bestAtomic === true
            ? "COMPETITION_LOST_ATOMIC"
            : bestTx
              ? "COMPETITION_LOST_NON_ATOMIC"
              : "NO_BACKRUNNER_OBSERVED";
      const ssCompetitionVerdict: BinaryCompetitionVerdict =
        bestTx && isOurTx(bestTx)
          ? "WE_WON"
          : !bestTx
            ? "NO_BACKRUNNER_OBSERVED"
            : bestAtomic === true
              ? "COMPETITION_LOST_ATOMIC"
              : "COMPETITION_LOST_NON_ATOMIC";
      const unmatchedDetailBase = bestTx
        ? "rival_failed_strict_closed_loop_atomic"
        : builderMismatch
          ? `builder_mismatch(sent=${[...sub.builderFamilies].sort().join(",")},mined=${blk?.blockBuilder ?? "unknown"})`
          : effectiveMatchPools.size === 0
            ? "unresolved_submission_edge_pools"
            : "no_onchain_arb_on_target_block";
      unlinkedSubmissionOpportunities.push(
        Object.freeze({
          blockNumber: sub.minTargetBlock,
          txHash: bestTx?.txHash ?? null,
          txIndex: bestTx?.txIndex ?? null,
          blockBuilder: blk?.blockBuilder ?? "unknown",
          strategyKind: gapVerdict === "COMPETITION_LOST_NON_ATOMIC" ? "EXCLUDED" : "BACKRUN",
          backrunTriggerSources:
            gapVerdict === "COMPETITION_LOST_NON_ATOMIC"
              ? Object.freeze([])
              : Object.freeze<BackrunTriggerSource[]>(["state-stream"]),
          entrySource: "state-stream",
          gapVerdict,
          competitionVerdict: ssCompetitionVerdict,
          submitted: true,
          submissionChannel: sub.channel,
          streamKey: sub.streamKey,
          victimTxHash: null,
          victimDistance: null,
          isStrictClosedLoopAtomic: bestAtomic,
          totalBuilderPaymentWei: bestTx ? bestTx.totalBuilderPaymentWei.toString() : "0",
          totalBuilderPaymentUeth: bestTx ? weiToUeth(bestTx.totalBuilderPaymentWei) : 0,
          priorityFeePaidWei: bestTx ? bestTx.priorityFeePaidWei.toString() : "0",
          coinbaseTransferWei: bestTx ? bestTx.coinbaseTransferWei.toString() : "0",
          rivalGasUsed: bestTx ? bestTx.gasUsed.toString() : "0",
          ourBidWei: sub.ourBidWei,
          ourGrossWei: sub.ourGrossWei,
          ourGasUsed: sub.ourGasUsed,
          ourMinTargetBlock: sub.minTargetBlock,
          ourMaxTargetBlock: sub.maxTargetBlock,
          pools: Object.freeze(pools),
          streamPushedForPool: true,
          ourTraceSummary: ssBlockTrace.summary,
          ...(ssBuilderStats ? { builderStatsSummary: ssBuilderStats } : {}),
          detail: ssBuilderStats ? `${unmatchedDetailBase} | stats=${ssBuilderStats}` : unmatchedDetailBase,
        }),
      );
      matchedSubmissions.add(sub);
    }
  }

  // =========================================================================
  // FRONT-END TargetTxSelector (respects victimMode + includeFilteredDrops + tx/address filters)
  // =========================================================================
  const filterTxSet =
    input.filterTxHashes && input.filterTxHashes.length > 0
      ? new Set(input.filterTxHashes.map((h) => h.toLowerCase()))
      : null;
  const filterAddrSet =
    input.filterAddresses && input.filterAddresses.length > 0
      ? new Set(input.filterAddresses.map((a) => a.toLowerCase()))
      : null;

  const isEligibleObservedVictim = (victimHash: string): boolean => {
    if (admittedVictimHashes.has(victimHash)) return true;
    if (includeFilteredDrops && filteredDropVictimHashes.has(victimHash)) return true;
    return false;
  };

  interface SelectedCandidateTx {
    readonly blk: ScannedBlockData;
    readonly tx: ScannedBlockTxEntry;
    readonly ours: boolean;
    readonly linkedSubs: readonly SubmissionBinding[];
    readonly atomic: boolean;
    readonly selectorOrigin: TargetTxSelection["selectorOrigin"];
  }

  const selectedCandidates: SelectedCandidateTx[] = [];
  const selectedTargetTxs: TargetTxSelection[] = [];
  let totalOnChainAtomicArbs = 0;

  for (const blkNum of blockNumbers) {
    const blk = scannedBlocks.get(blkNum);
    if (!blk) continue;
    for (const tx of blk.txs) {
      if (!tx.statusOk) continue;
      if (filterTxSet && !filterTxSet.has(tx.txHash)) continue;
      if (filterAddrSet && !filterAddrSet.has(tx.from) && (!tx.to || !filterAddrSet.has(tx.to))) continue;
      const ours = isOurTx(tx);
      const linkedSubs = submissionsByMatchedTxHash.get(tx.txHash) ?? [];
      const hasLinkedSub = linkedSubs.length > 0;
      const paidBuilder = tx.coinbaseTransferWei > 0n || tx.priorityFeePaidWei > 0n;

      if (!ours && !hasLinkedSub && !filterTxSet) {
        if (effectiveVictimMode === "bundled") continue;
        if (!paidBuilder) continue;
      }

      const atomic = ours ? true : isStrictAtomic(tx);
      if (!ours && !hasLinkedSub && !atomic && !filterTxSet) continue;

      if (effectiveVictimMode === "seen" && !ours && !hasLinkedSub && !filterTxSet) {
        // Only admit on-chain atomic arbs whose overlapping predecessor victim was observed in our eligible seen set.
        let matchedSeenVictim = false;
        if (tx.txIndex > 0 && tx.nonTokenPools.length > 0) {
          const txPoolSet = new Set<string>(tx.nonTokenPools);
          const minI = Math.max(0, tx.txIndex - VICTIM_LOOKBACK_WINDOW);
          for (let i = tx.txIndex - 1; i >= minI; i--) {
            const prev = blk.txs[i]!;
            if (!prev.statusOk || prev.from === tx.from || prev.nonTokenPools.length === 0) continue;
            if (!prev.nonTokenPools.some((p) => txPoolSet.has(p))) continue;
            if (isEligibleObservedVictim(prev.txHash)) {
              matchedSeenVictim = true;
              break;
            }
          }
        }
        if (!matchedSeenVictim) continue;
      }

      if (atomic) totalOnChainAtomicArbs++;
      const selectorOrigin: TargetTxSelection["selectorOrigin"] = filterTxSet
        ? "explicit-filter"
        : hasLinkedSub || ours
          ? "our-submission"
          : "block-bribed-atomic";
      selectedCandidates.push({ blk, tx, ours, linkedSubs, atomic, selectorOrigin });
      selectedTargetTxs.push(
        Object.freeze({
          blockNumber: blkNum,
          txIndex: tx.txIndex,
          txHash: tx.txHash,
          from: tx.from,
          to: tx.to,
          selectorOrigin,
        }),
      );
    }
  }

  // =========================================================================
  // STAGE 2: Canonical `competitor-triage.ts` Strategy Classification (Replay-Gross-10%)
  //   SINGLE source of truth: NEVER overridden by external State-Stream logs!
  // =========================================================================
  const strategyByTxHash = new Map<string, CanonicalBlockTopStrategyResult>();
  let stratCursor = 0;
  const stratWorkers = Array.from(
    { length: Math.min(concurrency, Math.max(1, selectedCandidates.length)) },
    async () => {
      while (stratCursor < selectedCandidates.length) {
        const cand = selectedCandidates[stratCursor++]!;
        const pre = input.preTriagedByTxHash?.get(cand.tx.txHash);
        if (pre) {
          strategyByTxHash.set(
            cand.tx.txHash,
            Object.freeze({
              strategyKind: pre.strategyKind,
              ethWethGrossWei: BigInt(pre.ethWethGrossWei),
              topEthWethGrossWei: pre.topEthWethGrossWei ? BigInt(pre.topEthWethGrossWei) : null,
              profitMode: pre.profitMode,
              causalMethod: pre.causalMethod,
              victimTxHash: pre.victimTxHash,
              victimTxIndex: pre.victimTxIndex,
            }),
          );
          continue;
        }
        const strat = await classifyBlockTopStrategyForTx({
          block: cand.blk.block,
          receipts: cand.blk.receipts,
          tx: cand.tx,
          isStrictAtomic: cand.atomic,
          isOurs: cand.ours,
          rpcUrl,
          rpcCall: input.rpcCall,
          lookbackWindow: VICTIM_LOOKBACK_WINDOW,
        });
        strategyByTxHash.set(cand.tx.txHash, strat);
      }
    },
  );
  await Promise.all(stratWorkers);

  // =========================================================================
  // STAGE 3: Pure Live-Run Reconciliation (Verdicts + Backrun Entry Sub-Tags)
  // =========================================================================
  const rawOpportunities: UnifiedGapOpportunity[] = [...unlinkedSubmissionOpportunities].filter((o) => {
    if (filterTxSet && (!o.txHash || !filterTxSet.has(o.txHash)) && (!o.victimTxHash || !filterTxSet.has(o.victimTxHash))) {
      return false;
    }
    return true;
  });

  for (const cand of selectedCandidates) {
    const { blk, tx, ours, linkedSubs, atomic } = cand;
    const blkNum = blk.blockNumber;
    const linkedSub = pickPrimarySubmission(linkedSubs);
    const pushedOnBlock = unifiedPricedByBlock.get(blkNum);
    const isBlind = blindWindowBlocks.has(blkNum);

    // Declarative pool classification via FamilyCallFoldingPolicy (0 hardcoding!)
    const pools = classifyTxPools(tx);
    const poolAddrs = new Set<string>(pools.map((p) => p.address));
    const streamPushedForPool = Boolean(pushedOnBlock && [...poolAddrs].some((p) => pushedOnBlock.has(p)));
    const touchesKnownStateStreamPool = [...poolAddrs].some((p) => allPricedAddressesAcrossRun.has(p));

    // Canonical strategyKind from `competitor-triage.ts` (Replay-Gross-10% — IMMUTABLE!)
    const canonStrat = strategyByTxHash.get(tx.txHash);
    const strategyKind: UnifiedStrategyKind = canonStrat
      ? canonStrat.strategyKind
      : !ours && !atomic
        ? "EXCLUDED"
        : "UNKNOWN";

    let victimTxHash: string | null = null;
    let victimDistance: number | null = null;
    let matchedVictimObservedSource: UnifiedEntrySource | null = null;

    if (strategyKind === "BACKRUN") {
      victimTxHash = linkedSub?.victimTxHash ?? canonStrat?.victimTxHash ?? null;
      if (victimTxHash) {
        const vtx = txIndexByHash.get(victimTxHash);
        if (vtx && vtx.blockNumber === blkNum && vtx.txIndex < tx.txIndex) {
          victimDistance = tx.txIndex - vtx.txIndex;
        }
        matchedVictimObservedSource = lookupObservedVictimSource(victimTxHash) ?? null;
      } else if (tx.txIndex > 0 && tx.nonTokenPools.length > 0) {
        // Fallback predecessor lookup ONLY when `competitor-triage.ts` already proved BACKRUN.
        const txPoolSet = new Set<string>(tx.nonTokenPools);
        const minI = Math.max(0, tx.txIndex - VICTIM_LOOKBACK_WINDOW);
        let firstUnobserved: { readonly hash: string; readonly dist: number } | null = null;
        for (let i = tx.txIndex - 1; i >= minI; i--) {
          const prev = blk.txs[i]!;
          if (!prev.statusOk || prev.from === tx.from || prev.nonTokenPools.length === 0) continue;
          if (!prev.nonTokenPools.some((p) => txPoolSet.has(p))) continue;
          const obsSrc = lookupObservedVictimSource(prev.txHash);
          if (obsSrc) {
            victimTxHash = prev.txHash;
            victimDistance = tx.txIndex - i;
            matchedVictimObservedSource = obsSrc;
            break;
          }
          if (!firstUnobserved) {
            firstUnobserved = { hash: prev.txHash, dist: tx.txIndex - i };
          }
        }
        if (!victimTxHash && firstUnobserved) {
          victimTxHash = firstUnobserved.hash;
          victimDistance = firstUnobserved.dist;
        }
      }
    }

    // Backrun entry sub-tags ONLY attach when canonical strategyKind === "BACKRUN".
    const backrunTagSet = new Set<BackrunTriggerSource>();
    if (strategyKind === "BACKRUN") {
      for (const s of linkedSubs) {
        if (s.entrySource !== "blockscan") backrunTagSet.add(s.entrySource);
      }
      if (matchedVictimObservedSource && matchedVictimObservedSource !== "blockscan") {
        backrunTagSet.add(matchedVictimObservedSource);
      }
      if (streamPushedForPool || touchesKnownStateStreamPool) {
        backrunTagSet.add("state-stream");
      }
      if (backrunTagSet.size === 0) {
        backrunTagSet.add("private-unseen");
      }
    }
    const backrunTriggerSources = canonicalSortBackrunSources(backrunTagSet);

    let entrySource: UnifiedEntrySource;
    if (strategyKind === "BLOCKSCAN") {
      entrySource = "blockscan";
    } else if (linkedSub) {
      entrySource = linkedSub.entrySource;
    } else if (matchedVictimObservedSource) {
      entrySource = matchedVictimObservedSource;
    } else if (backrunTriggerSources.length > 0) {
      entrySource = backrunTriggerSources[0]!;
    } else {
      entrySource = "blockscan";
    }

    // Single mutually-exclusive `gapVerdict`
    const frTrace = lookupFlightRecorderTrace(flightRecorder, victimTxHash);
    const isStateStreamRelevant =
      entrySource === "state-stream" ||
      backrunTriggerSources.includes("state-stream") ||
      touchesKnownStateStreamPool;
    const ssBlockTrace = isStateStreamRelevant
      ? summarizeStateStreamTracesForBlock(flightRecorder, blkNum, normalizeBuilderFamily(blk.blockBuilder))
      : { summary: null, allFilteredOrTimeout: false };
    const traceSummary = frTrace
      ? `${frTrace.source}:${frTrace.terminalStage}:${frTrace.stallName}(${frTrace.totalMs}ms)`
      : ssBlockTrace.summary;
    const linkedBuilderFamilies = new Set<string>();
    for (const ls of linkedSubs) {
      for (const bf of ls.builderFamilies) linkedBuilderFamilies.add(bf);
    }
    const builderStatsSummary =
      linkedSub || isStateStreamRelevant
        ? formatBlockBuilderStatsSummary(
            builderStatsByBlock,
            blkNum,
            linkedBuilderFamilies.size > 0
              ? linkedBuilderFamilies
              : (() => {
                  const f = normalizeBuilderFamily(blk.blockBuilder);
                  return f ? new Set<string>([f]) : undefined;
                })(),
          )
        : null;

    let gapVerdict: UnifiedGapVerdict;
    let competitionVerdict: BinaryCompetitionVerdict | undefined;
    let entryNotReceivedSubTag: EntryNotReceivedSubTag | undefined;
    let detail: string;

    if (ours) {
      gapVerdict = "WE_WON";
      competitionVerdict = "WE_WON";
      detail = "our_tx_included_onchain";
    } else if (linkedSub) {
      competitionVerdict = atomic ? "COMPETITION_LOST_ATOMIC" : "COMPETITION_LOST_NON_ATOMIC";
      const targetMissed = linkedSubs.every(
        (s) => blkNum < s.minTargetBlock || blkNum > s.maxTargetBlock,
      );
      const siblingNote =
        linkedSubs.length > 1
          ? ` (merged ${linkedSubs.length} submissions: ${[...new Set(linkedSubs.map((s) => s.channel))].join("+")})`
          : "";
      const statsNote = builderStatsSummary ? ` | stats=${builderStatsSummary}` : "";
      if (targetMissed) {
        gapVerdict = "LOSS_TARGET_BLOCK_MISSED";
        entryNotReceivedSubTag = "target_block_missed";
        detail = `block=${blkNum} outside [${linkedSub.minTargetBlock}..${linkedSub.maxTargetBlock}]${siblingNote}${statsNote}`;
      } else if (atomic) {
        gapVerdict = "COMPETITION_LOST_ATOMIC";
        detail = `ourBid=${linkedSub.ourBidWei} rivalPay=${tx.totalBuilderPaymentWei}${siblingNote}${statsNote}`;
      } else {
        gapVerdict = "COMPETITION_LOST_NON_ATOMIC";
        detail = `rival_failed_strict_closed_loop_atomic${siblingNote}${statsNote}`;
      }
    } else {
      const hasQuarantined = pools.some((p) => p.status === "quarantined");
      const hasUncovered = pools.some((p) => p.status === "uncovered");
      const victimWasFiltered = Boolean(
        victimTxHash &&
          filteredDropVictimHashes.has(victimTxHash) &&
          !admittedVictimHashes.has(victimTxHash),
      );
      const traceWasFilteredOrTimeout = Boolean(
        frTrace && FILTERED_OR_TIMEOUT_STALL_CODES.has(frTrace.stallCode),
      );

      if (hasQuarantined) {
        gapVerdict = "LOSS_QUARANTINED_POOL";
        detail = `quarantined=${pools
          .filter((p) => p.status === "quarantined")
          .map((p) => p.address)
          .join(",")}`;
      } else if (hasUncovered) {
        gapVerdict = "LOSS_UNCOVERED_POOL";
        detail = `uncovered=${pools
          .filter((p) => p.status === "uncovered")
          .map((p) => p.address)
          .join(",")}`;
      } else if (isBlind) {
        gapVerdict = "LOSS_ENTRY_NOT_RECEIVED";
        entryNotReceivedSubTag = "blind_window";
        detail = "head_lag_or_no_head_blind_window";
      } else if (entrySource === "private-unseen") {
        gapVerdict = "LOSS_ENTRY_NOT_RECEIVED";
        entryNotReceivedSubTag = "private_unseen";
        detail = "predecessor_victim_unseen_in_orderflow";
      } else if ((entrySource === "state-stream" || touchesKnownStateStreamPool) && !streamPushedForPool) {
        gapVerdict = "LOSS_ENTRY_NOT_RECEIVED";
        entryNotReceivedSubTag = "stream_not_pushed";
        detail = "active_pool_not_in_unified_pricedAddresses";
      } else if (victimWasFiltered || traceWasFilteredOrTimeout || (!victimTxHash && ssBlockTrace.allFilteredOrTimeout)) {
        gapVerdict = "LOSS_FILTERED_OR_TIMEOUT";
        detail = victimWasFiltered
          ? "victim_filtered_drop_at_admission"
          : frTrace
            ? `stall=${frTrace.stallName}`
            : `state_stream_filtered_or_deadline(${ssBlockTrace.summary ?? "unknown"})`;
      } else {
        gapVerdict = "LOSS_NO_POSITIVE_EV";
        detail =
          !victimTxHash && ssBlockTrace.summary
            ? `state_stream_evaluated_no_submit(${ssBlockTrace.summary})`
            : "evaluated_cleanly_below_threshold_or_no_route";
      }
    }

    rawOpportunities.push(
      Object.freeze({
        blockNumber: blkNum,
        txHash: tx.txHash,
        txIndex: tx.txIndex,
        blockBuilder: blk.blockBuilder,
        strategyKind,
        backrunTriggerSources,
        entrySource,
        gapVerdict,
        ...(competitionVerdict ? { competitionVerdict } : {}),
        ...(entryNotReceivedSubTag ? { entryNotReceivedSubTag } : {}),
        submitted: linkedSub !== null || ours,
        submissionChannel: linkedSub?.channel ?? (ours ? entrySource : null),
        streamKey: linkedSub?.streamKey ?? null,
        victimTxHash,
        victimDistance,
        isStrictClosedLoopAtomic: atomic,
        totalBuilderPaymentWei: tx.totalBuilderPaymentWei.toString(),
        totalBuilderPaymentUeth: weiToUeth(tx.totalBuilderPaymentWei),
        priorityFeePaidWei: tx.priorityFeePaidWei.toString(),
        coinbaseTransferWei: tx.coinbaseTransferWei.toString(),
        rivalGasUsed: tx.gasUsed.toString(),
        ourBidWei: linkedSub?.ourBidWei ?? "0",
        ourGrossWei: linkedSub?.ourGrossWei ?? "0",
        ourGasUsed: linkedSub?.ourGasUsed ?? "0",
        ourMinTargetBlock: linkedSub?.minTargetBlock ?? null,
        ourMaxTargetBlock: linkedSub?.maxTargetBlock ?? null,
        pools: Object.freeze(pools),
        streamPushedForPool,
        ourTraceSummary: traceSummary,
        ...(builderStatsSummary ? { builderStatsSummary } : {}),
        detail,
      }),
    );
  }

  // Optional Stage 4 view filters (`--strategy-kind` / `--backrun-source`)
  const activeStrategyKinds = Object.freeze([...(input.strategyKinds ?? [])]);
  const activeBackrunSources = Object.freeze([...(input.backrunSources ?? [])]);
  const opportunities = rawOpportunities.filter((opp) => {
    if (activeStrategyKinds.length > 0 && !activeStrategyKinds.includes(opp.strategyKind)) {
      return false;
    }
    if (
      activeBackrunSources.length > 0 &&
      !opp.backrunTriggerSources.some((src) => activeBackrunSources.includes(src))
    ) {
      return false;
    }
    return true;
  });

  // =========================================================================
  // STAGE 4: Slice the SAME `opportunities` Array by `strategyKind`, `backrunSource`,
  //          `entrySource`, and `gapVerdict`
  // =========================================================================
  type SliceMutAcc = {
    count: number;
    submitted: number;
    weWon: number;
    noBackrunner: number;
    lostNonAtomic: number;
    totalPay: bigint;
    missedPay: bigint;
  };
  const newSliceAcc = (): SliceMutAcc => ({
    count: 0,
    submitted: 0,
    weWon: 0,
    noBackrunner: 0,
    lostNonAtomic: 0,
    totalPay: 0n,
    missedPay: 0n,
  });
  const bumpSlice = (acc: SliceMutAcc, opp: UnifiedGapOpportunity, pay: bigint): void => {
    acc.count++;
    acc.totalPay += pay;
    if (opp.gapVerdict !== "WE_WON") acc.missedPay += pay;
    if (opp.submitted) {
      acc.submitted++;
      if (opp.gapVerdict === "WE_WON") acc.weWon++;
      else if (opp.gapVerdict === "NO_BACKRUNNER_OBSERVED") acc.noBackrunner++;
      else if (opp.gapVerdict === "COMPETITION_LOST_NON_ATOMIC") acc.lostNonAtomic++;
    }
  };

  const kindAcc = {} as Record<UnifiedStrategyKind, SliceMutAcc>;
  for (const k of UNIFIED_STRATEGY_KINDS) kindAcc[k] = newSliceAcc();

  const backrunSrcAcc = {} as Record<BackrunTriggerSource, SliceMutAcc>;
  for (const bs of BACKRUN_TRIGGER_SOURCES) backrunSrcAcc[bs] = newSliceAcc();

  const sourceAcc = {} as Record<UnifiedEntrySource, SliceMutAcc>;
  for (const s of UNIFIED_ENTRY_SOURCES) sourceAcc[s] = newSliceAcc();

  const verdictAcc: Record<
    UnifiedGapVerdict,
    {
      count: number;
      totalPay: bigint;
      sampleBlocks: Set<number>;
      subTags: Partial<Record<EntryNotReceivedSubTag, number>>;
    }
  > = {} as any;
  for (const v of UNIFIED_GAP_VERDICTS) {
    verdictAcc[v] = { count: 0, totalPay: 0n, sampleBlocks: new Set(), subTags: {} };
  }

  let submittedTotal = 0;
  let submittedWeWon = 0;
  let submittedNoBackrunner = 0;
  let submittedLostNonAtomic = 0;
  let totalWeWon = 0;
  let totalPaymentWei = 0n;
  let totalMissedPaymentWei = 0n;

  for (const opp of opportunities) {
    const pay = BigInt(opp.totalBuilderPaymentWei);
    totalPaymentWei += pay;
    if (opp.gapVerdict === "WE_WON") totalWeWon++;
    else totalMissedPaymentWei += pay;

    bumpSlice(kindAcc[opp.strategyKind], opp, pay);
    for (const bs of opp.backrunTriggerSources) {
      bumpSlice(backrunSrcAcc[bs], opp, pay);
    }
    bumpSlice(sourceAcc[opp.entrySource], opp, pay);

    if (opp.submitted) {
      submittedTotal++;
      if (opp.gapVerdict === "WE_WON") submittedWeWon++;
      else if (opp.gapVerdict === "NO_BACKRUNNER_OBSERVED") submittedNoBackrunner++;
      else if (opp.gapVerdict === "COMPETITION_LOST_NON_ATOMIC") submittedLostNonAtomic++;
    }

    const va = verdictAcc[opp.gapVerdict];
    va.count++;
    va.totalPay += pay;
    if (opp.blockNumber > 0 && va.sampleBlocks.size < 8) va.sampleBlocks.add(opp.blockNumber);
    if (opp.entryNotReceivedSubTag) {
      va.subTags[opp.entryNotReceivedSubTag] = (va.subTags[opp.entryNotReceivedSubTag] ?? 0) + 1;
    }
  }

  const byStrategyKind = {} as Record<UnifiedStrategyKind, StrategyKindSliceSummary>;
  for (const k of UNIFIED_STRATEGY_KINDS) {
    const a = kindAcc[k];
    const rate = computeAtomicWinRate({
      submitted: a.submitted,
      WE_WON: a.weWon,
      NO_BACKRUNNER_OBSERVED: a.noBackrunner,
      COMPETITION_LOST_NON_ATOMIC: a.lostNonAtomic,
    });
    byStrategyKind[k] = Object.freeze({
      strategyKind: k,
      count: a.count,
      submittedCount: a.submitted,
      weWonCount: a.weWon,
      atomicDenominator: rate.denominator,
      atomicWinRatePct: rate.winRatePct,
      totalPaymentWei: a.totalPay.toString(),
      totalPaymentUeth: weiToUeth(a.totalPay),
      missedPaymentWei: a.missedPay.toString(),
      missedPaymentUeth: weiToUeth(a.missedPay),
    });
  }

  const byBackrunSource = {} as Record<BackrunTriggerSource, BackrunSourceSliceSummary>;
  for (const bs of BACKRUN_TRIGGER_SOURCES) {
    const a = backrunSrcAcc[bs];
    const rate = computeAtomicWinRate({
      submitted: a.submitted,
      WE_WON: a.weWon,
      NO_BACKRUNNER_OBSERVED: a.noBackrunner,
      COMPETITION_LOST_NON_ATOMIC: a.lostNonAtomic,
    });
    byBackrunSource[bs] = Object.freeze({
      backrunSource: bs,
      count: a.count,
      submittedCount: a.submitted,
      weWonCount: a.weWon,
      atomicDenominator: rate.denominator,
      atomicWinRatePct: rate.winRatePct,
      totalPaymentWei: a.totalPay.toString(),
      totalPaymentUeth: weiToUeth(a.totalPay),
      missedPaymentWei: a.missedPay.toString(),
      missedPaymentUeth: weiToUeth(a.missedPay),
    });
  }

  const byEntrySource = {} as Record<UnifiedEntrySource, EntrySourceSliceSummary>;
  for (const s of UNIFIED_ENTRY_SOURCES) {
    const a = sourceAcc[s];
    const rate = computeAtomicWinRate({
      submitted: a.submitted,
      WE_WON: a.weWon,
      NO_BACKRUNNER_OBSERVED: a.noBackrunner,
      COMPETITION_LOST_NON_ATOMIC: a.lostNonAtomic,
    });
    byEntrySource[s] = Object.freeze({
      entrySource: s,
      count: a.count,
      submittedCount: a.submitted,
      weWonCount: a.weWon,
      atomicDenominator: rate.denominator,
      atomicWinRatePct: rate.winRatePct,
      totalPaymentWei: a.totalPay.toString(),
      totalPaymentUeth: weiToUeth(a.totalPay),
      missedPaymentWei: a.missedPay.toString(),
      missedPaymentUeth: weiToUeth(a.missedPay),
    });
  }

  const byGapVerdict = {} as Record<UnifiedGapVerdict, GapVerdictSliceSummary>;
  for (const v of UNIFIED_GAP_VERDICTS) {
    const a = verdictAcc[v];
    const hasSubTags = Object.keys(a.subTags).length > 0;
    byGapVerdict[v] = Object.freeze({
      gapVerdict: v,
      count: a.count,
      totalPaymentWei: a.totalPay.toString(),
      totalPaymentUeth: weiToUeth(a.totalPay),
      sampleBlocks: Object.freeze([...a.sampleBlocks].sort((x, y) => x - y)),
      ...(hasSubTags ? { subTagCounts: Object.freeze({ ...a.subTags }) } : {}),
    });
  }

  const overallAtomicRate = computeAtomicWinRate({
    submitted: submittedTotal,
    WE_WON: submittedWeWon,
    NO_BACKRUNNER_OBSERVED: submittedNoBackrunner,
    COMPETITION_LOST_NON_ATOMIC: submittedLostNonAtomic,
  });

  const topN = Math.max(1, input.top ?? 20);
  const topMissed = [...opportunities]
    .filter((o) => o.gapVerdict !== "WE_WON" && o.gapVerdict !== "NO_BACKRUNNER_OBSERVED")
    .sort((a, b) => {
      const diff = BigInt(b.totalBuilderPaymentWei) - BigInt(a.totalBuilderPaymentWei);
      return diff > 0n ? 1 : diff < 0n ? -1 : a.blockNumber - b.blockNumber;
    })
    .slice(0, topN);

  return Object.freeze({
    schema: "live-run-gap-report/v2",
    runId: runInfo.runId,
    runDir: runInfo.runDir,
    sourceMode: flightRecorder.available ? "flight-recorder" : "legacy-run-artifacts",
    pricedAddressSource,
    activeFilters: Object.freeze({
      strategyKinds: activeStrategyKinds,
      backrunSources: activeBackrunSources,
    }),
    firstBlock,
    lastBlock,
    blocksScanned: scannedBlocks.size,
    scanWallMs: Date.now() - startMs,
    rpcCallCounts: Object.freeze({ ...rpcCallCounts }),
    traceFailedBlocks: Object.freeze([...traceFailedBlocks]),
    stateStreamPushedBlocksCovered: unifiedPricedByBlock.size,
    flightRecorderStalls,
    summary: Object.freeze({
      totalOpportunities: opportunities.length,
      totalOnChainAtomicArbs,
      submittedTotal,
      weWonCount: totalWeWon,
      atomicDenominator: overallAtomicRate.denominator,
      atomicWinRatePct: overallAtomicRate.winRatePct,
      totalPaymentWei: totalPaymentWei.toString(),
      totalPaymentUeth: weiToUeth(totalPaymentWei),
      totalMissedPaymentWei: totalMissedPaymentWei.toString(),
      totalMissedPaymentUeth: weiToUeth(totalMissedPaymentWei),
    }),
    byStrategyKind: Object.freeze(byStrategyKind),
    byBackrunSource: Object.freeze(byBackrunSource),
    byEntrySource: Object.freeze(byEntrySource),
    byGapVerdict: Object.freeze(byGapVerdict),
    orderflowFunnel,
    topMissed: Object.freeze(topMissed),
    selectedTargetTxs: Object.freeze(selectedTargetTxs),
    opportunities: Object.freeze(opportunities),
  });
}

/**
 * Before-vs-After Gap Report delta comparator (`curr` minus `prev`) across both
 * `entrySource` and `gapVerdict` slices.
 */
export function diffLiveRunGapReports(
  curr: LiveRunGapReport,
  prev: LiveRunGapReport,
): LiveRunGapReportDiff {
  const numDelta = (p: number, c: number, digits = 2) =>
    Object.freeze({
      prev: p,
      curr: c,
      delta: digits === 0 ? c - p : Number((c - p).toFixed(digits)),
    });

  const byEntrySourceDelta = {} as Record<
    UnifiedEntrySource,
    {
      readonly prevCount: number;
      readonly currCount: number;
      readonly deltaCount: number;
      readonly prevUeth: number;
      readonly currUeth: number;
      readonly deltaUeth: number;
      readonly prevWinRatePct: number;
      readonly currWinRatePct: number;
      readonly deltaWinRatePct: number;
    }
  >;
  for (const s of UNIFIED_ENTRY_SOURCES) {
    const pS = prev.byEntrySource[s];
    const cS = curr.byEntrySource[s];
    byEntrySourceDelta[s] = Object.freeze({
      prevCount: pS.count,
      currCount: cS.count,
      deltaCount: cS.count - pS.count,
      prevUeth: pS.totalPaymentUeth,
      currUeth: cS.totalPaymentUeth,
      deltaUeth: Number((cS.totalPaymentUeth - pS.totalPaymentUeth).toFixed(2)),
      prevWinRatePct: pS.atomicWinRatePct,
      currWinRatePct: cS.atomicWinRatePct,
      deltaWinRatePct: Number((cS.atomicWinRatePct - pS.atomicWinRatePct).toFixed(2)),
    });
  }

  const byGapVerdictDelta = {} as Record<
    UnifiedGapVerdict,
    {
      readonly prevCount: number;
      readonly currCount: number;
      readonly deltaCount: number;
      readonly prevUeth: number;
      readonly currUeth: number;
      readonly deltaUeth: number;
    }
  >;
  for (const v of UNIFIED_GAP_VERDICTS) {
    const pV = prev.byGapVerdict[v];
    const cV = curr.byGapVerdict[v];
    byGapVerdictDelta[v] = Object.freeze({
      prevCount: pV.count,
      currCount: cV.count,
      deltaCount: cV.count - pV.count,
      prevUeth: pV.totalPaymentUeth,
      currUeth: cV.totalPaymentUeth,
      deltaUeth: Number((cV.totalPaymentUeth - pV.totalPaymentUeth).toFixed(2)),
    });
  }

  return Object.freeze({
    schema: "live-run-gap-report-diff/v2",
    prevRunId: prev.runId,
    currRunId: curr.runId,
    blocksScanned: Object.freeze({ prev: prev.blocksScanned, curr: curr.blocksScanned }),
    summaryDelta: Object.freeze({
      totalOpportunities: numDelta(prev.summary.totalOpportunities, curr.summary.totalOpportunities, 0),
      submittedTotal: numDelta(prev.summary.submittedTotal, curr.summary.submittedTotal, 0),
      weWonCount: numDelta(prev.summary.weWonCount, curr.summary.weWonCount, 0),
      atomicWinRatePct: numDelta(prev.summary.atomicWinRatePct, curr.summary.atomicWinRatePct, 2),
      totalMissedPaymentUeth: numDelta(
        prev.summary.totalMissedPaymentUeth,
        curr.summary.totalMissedPaymentUeth,
        2,
      ),
    }),
    orderflowFunnelDelta: Object.freeze({
      uniqueTxsSeen: numDelta(prev.orderflowFunnel.totalUniqueTxsSeen, curr.orderflowFunnel.totalUniqueTxsSeen, 0),
      minedCount: numDelta(prev.orderflowFunnel.totalMined, curr.orderflowFunnel.totalMined, 0),
    }),
    byEntrySourceDelta: Object.freeze(byEntrySourceDelta),
    byGapVerdictDelta: Object.freeze(byGapVerdictDelta),
  });
}

/**
 * Exports a deterministic, secret-free JSON regression fixture from a `LiveRunGapReport`
 * (optionally filtered to a specific `--tx <HASH>`).
 */
export function exportLiveRunRegressionFixture(input: {
  readonly outputPath: string;
  readonly report: LiveRunGapReport;
  readonly txHash?: string;
}): string {
  const outPath = resolve(input.outputPath);
  mkdirSync(dirname(outPath), { recursive: true });
  const txLower = input.txHash?.toLowerCase();
  const fixture = {
    schema: "live-run-regression-fixture/v2",
    exportedAtIso: new Date().toISOString(),
    runId: input.report.runId,
    firstBlock: input.report.firstBlock,
    lastBlock: input.report.lastBlock,
    blocksScanned: input.report.blocksScanned,
    sourceMode: input.report.sourceMode,
    summary: input.report.summary,
    ...(txLower
      ? {
          txHash: txLower,
          matches: input.report.opportunities.filter(
            (o) => o.txHash === txLower || o.victimTxHash === txLower,
          ),
        }
      : {
          byEntrySource: input.report.byEntrySource,
          byGapVerdict: input.report.byGapVerdict,
          topMissed: input.report.topMissed,
        }),
  };
  writeFileSync(outPath, JSON.stringify(fixture, null, 2) + "\n", { mode: 0o600 });
  return outPath;
}

function formatPoolTags(pools: readonly WinnerPoolClassification[]): string {
  return pools
    .map((p) => {
      const tag = p.status === "quarantined" ? "QUARAN" : p.status === "uncovered" ? "UNCOVERED" : "ACTIVE";
      const parts: string[] = [];
      if (p.catalogSelectors.length > 0) parts.push(`sel=${p.catalogSelectors.join("/")}`);
      if (p.callSelectors.length > 0) parts.push(`call=${p.callSelectors.join("/")}`);
      if (p.foldedWrappers && p.foldedWrappers.length > 0) {
        parts.push(`wrappers=${p.foldedWrappers.map((w) => w.address).join("/")}`);
      }
      parts.push(tag);
      return `${p.address}(${parts.join(",")})`;
    })
    .join(" ");
}

function fmtSigned(n: number, digits = 0): string {
  const s = digits > 0 ? n.toFixed(digits) : String(n);
  return n > 0 ? `+${s}` : s;
}

/**
 * Formats the unified single-pipeline Gap Report (Slice 1 by entrySource, Slice 2 by gapVerdict,
 * compact Orderflow Funnel, top missed items, and optional Before-vs-After diff).
 */
export function formatLiveRunGapReport(
  report: LiveRunGapReport,
  diff?: LiveRunGapReportDiff | null,
): string {
  const lines: string[] = [];
  const s = report.summary;
  const filterDesc =
    report.activeFilters.strategyKinds.length > 0 || report.activeFilters.backrunSources.length > 0
      ? ` | filter(kind=${report.activeFilters.strategyKinds.join(",") || "*"},src=${report.activeFilters.backrunSources.join(",") || "*"})`
      : "";
  lines.push(
    `=== Unified Single-Pipeline Gap Report (${report.runId} | ${report.sourceMode} | priced=${report.pricedAddressSource} | ${report.blocksScanned} blocks [${report.firstBlock}..${report.lastBlock}] | ${report.scanWallMs}ms | streamPushedBlocks=${report.stateStreamPushedBlocksCovered}${filterDesc}) ===`,
  );
  lines.push(
    `summary: totalOpps=${s.totalOpportunities} onChainAtomic=${s.totalOnChainAtomicArbs} submitted=${s.submittedTotal} weWon=${s.weWonCount} atomicDenom=${s.atomicDenominator} AtomicWinRate=${s.atomicWinRatePct.toFixed(2)}% missedPay=${s.totalMissedPaymentUeth.toFixed(2)} uETH`,
  );
  if (report.traceFailedBlocks.length > 0) {
    lines.push(
      `[WARNING] INCOMPLETE_TRACE_COVERAGE: block call-trace RPC failed after retries on ${report.traceFailedBlocks.length} block(s): [${report.traceFailedBlocks.join(",")}] (coinbase transfers for those blocks are missing!)`,
    );
  }

  // Slice 1a: By strategyKind (BLOCKSCAN / BACKRUN / EXCLUDED)
  lines.push("[Slice 1a] By strategyKind (BLOCKSCAN / BACKRUN / EXCLUDED)");
  for (const kind of UNIFIED_STRATEGY_KINDS) {
    const row = report.byStrategyKind[kind];
    lines.push(
      `  ${kind.padEnd(16)} count=${String(row.count).padStart(4)} sub=${String(row.submittedCount).padStart(4)} won=${String(row.weWonCount).padStart(4)} AtomicWinRate=${row.atomicWinRatePct.toFixed(2).padStart(6)}% pay=${row.totalPaymentUeth.toFixed(2).padStart(10)} uETH`,
    );
  }

  // Slice 1b: By backrunTriggerSource (multi-tag inclusive)
  lines.push("[Slice 1b] By backrunTriggerSource (multi-tag)");
  for (const src of BACKRUN_TRIGGER_SOURCES) {
    const row = report.byBackrunSource[src];
    lines.push(
      `  ${src.padEnd(16)} count=${String(row.count).padStart(4)} sub=${String(row.submittedCount).padStart(4)} won=${String(row.weWonCount).padStart(4)} AtomicWinRate=${row.atomicWinRatePct.toFixed(2).padStart(6)}% pay=${row.totalPaymentUeth.toFixed(2).padStart(10)} uETH`,
    );
  }

  // Slice 2: By gapVerdict
  lines.push("[Slice 2] By gapVerdict");
  for (const v of UNIFIED_GAP_VERDICTS) {
    const row = report.byGapVerdict[v];
    const subTagStr = row.subTagCounts
      ? ` subTags=${JSON.stringify(row.subTagCounts)}`
      : "";
    lines.push(
      `  ${v.padEnd(28)} count=${String(row.count).padStart(4)} pay=${row.totalPaymentUeth.toFixed(2).padStart(10)} uETH${subTagStr}` +
        (row.sampleBlocks.length > 0 ? ` blocks=[${row.sampleBlocks.slice(0, 5).join(",")}]` : ""),
    );
  }

  // Compact Orderflow Funnel
  const f = report.orderflowFunnel;
  lines.push("[Orderflow Funnel]");
  lines.push(
    `  totals: seen=${f.totalUniqueTxsSeen} admit=${f.totalAdmitted} filt=${f.totalFilteredDrop} preQ=${f.totalPreQueueDrop} mined=${f.totalMined} (${f.overallInclusionRatePct}%) metaFiltered=${f.metadataRecordsFiltered}`,
  );
  for (const ch of f.byChannel) {
    const ld = ch.landingDistribution;
    lines.push(
      `  [${ch.source.padEnd(14)}] seen=${String(ch.uniqueTxsSeen).padStart(5)} admit=${String(ch.admittedCount).padStart(5)} filt=${String(ch.filteredDropCount).padStart(5)} preQ=${String(ch.preQueueDropCount).padStart(4)} mined=${String(ch.minedCount).padStart(5)} (${ch.inclusionRatePct.toFixed(1).padStart(5)}%) land(N+0=${ld.d0},N+1=${ld.d1},N+2=${ld.d2},N+3+=${ld.d3Plus})`,
    );
  }

  // Top Missed
  if (report.topMissed.length > 0) {
    lines.push(`[Top Missed (${report.topMissed.length})]`);
    for (let i = 0; i < Math.min(report.topMissed.length, 15); i++) {
      const m = report.topMissed[i]!;
      const tags = formatPoolTags(m.pools);
      const srcDesc =
        m.backrunTriggerSources.length > 0
          ? `${m.strategyKind}[${m.backrunTriggerSources.join("+")}]`
          : m.strategyKind;
      lines.push(
        `  #${i + 1} blk=${m.blockNumber} ${srcDesc} ${m.gapVerdict}${m.entryNotReceivedSubTag ? `(${m.entryNotReceivedSubTag})` : ""} pay=${m.totalBuilderPaymentUeth.toFixed(2)}uETH tx=${(m.txHash ?? "none").slice(0, 12)}` +
          (m.victimTxHash ? ` victim=${m.victimTxHash.slice(0, 12)}(d=${m.victimDistance ?? "?"})` : "") +
          (tags ? ` pools=[${tags}]` : ""),
      );
    }
  }

  // Diff
  if (diff) {
    lines.push(`[Compare Delta] ${diff.prevRunId} -> ${diff.currRunId}`);
    lines.push(
      `  AtomicWinRate: ${diff.summaryDelta.atomicWinRatePct.prev.toFixed(2)}% -> ${diff.summaryDelta.atomicWinRatePct.curr.toFixed(2)}% (${fmtSigned(diff.summaryDelta.atomicWinRatePct.delta, 2)}pp) | missedPay: ${diff.summaryDelta.totalMissedPaymentUeth.prev.toFixed(2)} -> ${diff.summaryDelta.totalMissedPaymentUeth.curr.toFixed(2)} uETH (${fmtSigned(diff.summaryDelta.totalMissedPaymentUeth.delta, 2)} uETH)`,
    );
    for (const src of UNIFIED_ENTRY_SOURCES) {
      const d = diff.byEntrySourceDelta[src];
      if (d.prevCount === 0 && d.currCount === 0) continue;
      lines.push(
        `  [src:${src.padEnd(14)}] cnt ${String(d.prevCount).padStart(3)} -> ${String(d.currCount).padStart(3)} (${fmtSigned(d.deltaCount)}) | ${d.prevUeth.toFixed(2)} -> ${d.currUeth.toFixed(2)} uETH (${fmtSigned(d.deltaUeth, 2)})`,
      );
    }
    for (const v of UNIFIED_GAP_VERDICTS) {
      const d = diff.byGapVerdictDelta[v];
      if (d.prevCount === 0 && d.currCount === 0) continue;
      lines.push(
        `  [vrd:${v.padEnd(26)}] cnt ${String(d.prevCount).padStart(3)} -> ${String(d.currCount).padStart(3)} (${fmtSigned(d.deltaCount)}) | ${d.prevUeth.toFixed(2)} -> ${d.currUeth.toFixed(2)} uETH (${fmtSigned(d.deltaUeth, 2)})`,
      );
    }
  }

  return lines.join("\n");
}
