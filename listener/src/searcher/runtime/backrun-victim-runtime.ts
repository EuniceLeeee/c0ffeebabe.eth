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
} from "../backrun/types.js";
import {
  createHttpBackrunRpcTransport,
  VictimOverlayEvaluator,
  type BackrunEvaluatedWave,
  type BackrunEvaluationReport,
  type BackrunRpcTransport,
} from "../backrun/victim-evaluator.js";
import { classifyVictimLogs } from "../backrun/victim-touch.js";
import { PinnedRethQuoteBackend } from "../pinned-reth-quote-backend.js";
import type { TokenEdge } from "../planner/token-graph.js";
import { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import {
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
    readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
    readonly signal?: AbortSignal;
  }): Promise<BackrunEvaluationReport>;
  /** Resolves conversion edges (including unquoted standby PropAMM edges) from address-only state-stream keys. */
  resolveStateStreamEdges(input: {
    readonly pricedAddresses: readonly string[];
    readonly stateDiffAddresses: readonly string[];
    readonly head: BackrunBlockHeader;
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
    readonly evalBudgetMs?: number;
    readonly maxProbeEdges?: number;
    readonly onWaveReady?: (wave: BackrunEvaluatedWave) => Promise<void> | void;
    readonly signal?: AbortSignal;
  }): Promise<BackrunEvaluationReport>;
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
    head = resolvedHead;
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
    ...(options.dryRun && runtime.claimEnabled && runtime.evaluateClaimsForSnapshot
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
              edgeIds: best.candidate.exitEdgeIds,
              amountInWeth: 0n,
              profitToken: best.built.plan.profitToken,
              expectedGrossProfitRaw: best.simulation.netProfit,
              bribeMode: best.effectiveBribeMode,
              maxPriorityFeePerGas:
                best.effectiveBribeMode === "gas-priority-fee" && best.ev.gasUnits > 0n
                  ? best.ev.bidEth / best.ev.gasUnits
                  : 0n,
              executeCalldataHex: best.built.calldata,
              sweepCalldataHex: "0x",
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

  return {
    graph,
    rpc,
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
        ...(input.signal ? { signal: input.signal } : {}),
      });
    },
    resolveStateStreamEdges(input) {
      if (!graph.ready || graph.currentSourceBlock !== input.head.number) {
        return { pricedEdgeIds: [], stateDiffEdgeIds: [], skippedBlockMismatch: true };
      }
      const passive = root.resolveBlockTouchedStateKeys.passiveStateKeys;
      if (!passive) {
        return { pricedEdgeIds: [], stateDiffEdgeIds: [], skippedBlockMismatch: false };
      }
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
      try {
        const pricedSet = new Set<string>();
        if (cleanPriced.length > 0) {
          for (const id of passive(cleanPriced, block)) {
            if (isCandidateEdge(id)) pricedSet.add(id);
          }
        }
        const diffSet = new Set<string>();
        if (cleanDiff.length > 0) {
          for (const id of passive(cleanDiff, block)) {
            if (!pricedSet.has(id) && isCandidateEdge(id)) diffSet.add(id);
          }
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
        ...(input.evalBudgetMs !== undefined ? { evalBudgetMs: input.evalBudgetMs } : {}),
        ...(input.maxProbeEdges !== undefined ? { maxProbeEdges: input.maxProbeEdges } : {}),
        ...(input.onWaveReady ? { onWaveReady: input.onWaveReady } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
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
