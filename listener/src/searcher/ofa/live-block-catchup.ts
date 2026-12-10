import type { BlockScanObservedHeader } from "../blockscan-observed-header.js";
import type { EthSimulateV1Simulator } from "../simulator/eth-simulate-v1.js";
import {
  buildBatchProbeOwnerCode,
  buildBatchRecorderCode,
  decodeStartupBatchReturnData,
  encodeStartupBatchCalldata,
  STARTUP_BATCH_ITEM_GAS_CAP,
  STARTUP_BATCH_MAX_ITEMS_PER_CALL,
  type CompiledStartupBatchItem,
} from "../simulator/startup-prefix-batch-probe.js";
import type { StartupPrefixInput } from "../simulator/startup-prefix-program.js";
import type { ObservedLogLike, ShadowPriceGraph } from "./shadow-price-graph.js";
import { parseHexQuantity, toHexQuantity, type OfaPriceDeltaEntry } from "./types.js";
import type { OfaRouteCompiler, OfaRpcTransport } from "./victim-overlay-evaluator.js";

const OWNER_SIM_BALANCE_HEX = toHexQuantity(10_000n * 10n ** 18n);
const DEFAULT_BATCH_TX_GAS = 0xf00000n;
const ZERO_TX_HASH_PLACEHOLDER = "0x0000000000000000000000000000000000000000000000000000000000000001";
const MAX_REORG_WALKBACK = 16;

type CatchupCapableCompiler = OfaRouteCompiler & {
  readonly simulator?: EthSimulateV1Simulator;
  compileStartupPrefixInput?(edgeId: string): StartupPrefixInput | null;
};

export interface ShadowGraphCatchupInput {
  readonly rpc: OfaRpcTransport;
  readonly graph: ShadowPriceGraph;
  readonly compiler: CatchupCapableCompiler;
  readonly fromBlock: number;
  readonly fromBlockHash?: string;
  readonly toBlock: number;
  readonly toBlockHash: string;
  readonly toParentHash?: string;
  readonly toHeader?: BlockScanObservedHeader;
  readonly maxCatchupBlocks?: number;
  readonly initialLogChunkBlocks?: number;
  readonly probeBatchConcurrency?: number;
  readonly maxTouchedEdges?: number;
  readonly onProgress?: (info: {
    readonly phase: "logs" | "probe";
    readonly completed: number;
    readonly total: number;
    readonly touchedEdges: number;
  }) => void;
  readonly signal?: AbortSignal;
}

export interface ShadowGraphCatchupResult {
  readonly blocksScanned: number;
  readonly logsObserved: number;
  readonly touchedEdges: number;
  readonly perBlockRefreshed: number;
  readonly probedEdges: number;
  readonly appliedQuotes: number;
  readonly removedQuotes: number;
  readonly reorgDetected: boolean;
  readonly orphanedEdgesRecovered: number;
  readonly elapsedMs: number;
}

/**
 * Fetches logs over `[startBlock, endBlock]` with automatic recursive halving when
 * an RPC provider rejects a range for exceeding log-count or block-span limits.
 */
async function fetchLogsAdaptive(
  rpc: OfaRpcTransport,
  startBlock: number,
  endBlock: number,
  signal?: AbortSignal,
): Promise<ObservedLogLike[]> {
  signal?.throwIfAborted();
  const resp = await rpc.postSingle(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getLogs",
      params: [{ fromBlock: toHexQuantity(startBlock), toBlock: toHexQuantity(endBlock) }],
    },
    signal,
  );
  if (!resp.error && Array.isArray(resp.result)) {
    const out: ObservedLogLike[] = [];
    for (const raw of resp.result as Array<Record<string, unknown>>) {
      if (typeof raw?.address !== "string" || !Array.isArray(raw?.topics)) continue;
      out.push({
        address: raw.address,
        topics: raw.topics as readonly string[],
        data: typeof raw.data === "string" ? raw.data : "0x",
      });
    }
    return out;
  }
  if (startBlock >= endBlock) {
    throw new Error(
      `eth_getLogs failed on single block ${startBlock}: ${resp.error?.message ?? "unknown error"}`,
    );
  }
  const mid = Math.floor((startBlock + endBlock) / 2);
  const [left, right] = await Promise.all([
    fetchLogsAdaptive(rpc, startBlock, mid, signal),
    fetchLogsAdaptive(rpc, mid + 1, endBlock, signal),
  ]);
  return left.concat(right);
}

async function fetchBlockHeaderByNumber(
  rpc: OfaRpcTransport,
  blockNumber: number,
  signal?: AbortSignal,
): Promise<{ hash: string; parentHash: string } | null> {
  const resp = await rpc.postSingle(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getBlockByNumber",
      params: [toHexQuantity(blockNumber), false],
    },
    signal,
  );
  const raw = resp.result as Record<string, unknown> | null | undefined;
  if (!raw || typeof raw.hash !== "string" || typeof raw.parentHash !== "string") return null;
  return { hash: raw.hash.toLowerCase(), parentHash: raw.parentHash.toLowerCase() };
}

async function fetchObservedHeaderByHash(
  rpc: OfaRpcTransport,
  blockHash: string,
  fallbackNumber: number,
  signal?: AbortSignal,
): Promise<BlockScanObservedHeader | null> {
  const resp = await rpc.postSingle(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getBlockByHash",
      params: [blockHash, false],
    },
    signal,
  );
  const raw = resp.result as Record<string, unknown> | null | undefined;
  if (!raw || typeof raw.hash !== "string" || typeof raw.parentHash !== "string") return null;
  const baseFee = parseHexQuantity(raw.baseFeePerGas as string | undefined);
  if (baseFee <= 0n) return null;
  const gasLimit = parseHexQuantity(raw.gasLimit as string | undefined) || 36_000_000n;
  const gasUsed = parseHexQuantity(raw.gasUsed as string | undefined);
  return {
    number: Number(parseHexQuantity(raw.number as string | undefined)) || fallbackNumber,
    hash: raw.hash,
    parentHash: raw.parentHash,
    timestamp: Number(parseHexQuantity(raw.timestamp as string | undefined)),
    baseFeePerGas: baseFee,
    gasUsed,
    gasLimit,
    transactionHashes: [],
  };
}

/**
 * Catches up or refreshes `ShadowPriceGraph` across `(fromBlock .. toBlock]` using:
 *   1. Reorg detection + orphan-branch union recovery (`(orphaned dirty edges) ∪ (new-branch log edges)`,
 *      aligned with `blockscan-reorg-activity.ts`),
 *   2. Unified `graph.classifyTouchedEdgesFromLogs(logs, "block-advance")` (including verified oracle & V4-Hook touches),
 *   3. Shared `EthSimulateV1Simulator.simulateStartupPrefixBatch` (`prefixCalls: []`) with automatic
 *      `nearGasCap` / `retryTail` standalone fallback (falling back to raw batch probe only for mock compilers).
 */
export async function catchUpShadowGraphByLogs(
  input: ShadowGraphCatchupInput,
): Promise<ShadowGraphCatchupResult> {
  const t0 = performance.now();
  const { rpc, graph, compiler, toBlock, toBlockHash, signal } = input;
  const hasSimProbe = Boolean(compiler.simulator && compiler.compileStartupPrefixInput);
  if (!hasSimProbe && !compiler.compileQuoteProbeItem) {
    return {
      blocksScanned: 0,
      logsObserved: 0,
      touchedEdges: 0,
      perBlockRefreshed: 0,
      probedEdges: 0,
      appliedQuotes: 0,
      removedQuotes: 0,
      reorgDetected: false,
      orphanedEdgesRecovered: 0,
      elapsedMs: performance.now() - t0,
    };
  }

  const prevHash = (input.fromBlockHash ?? graph.currentSourceBlockHash ?? "").toLowerCase();
  const nextHash = toBlockHash.toLowerCase();
  let resolvedParentHash = (input.toParentHash ?? input.toHeader?.parentHash ?? "").toLowerCase();

  let reorgDetected = false;
  if (toBlock <= input.fromBlock) {
    if (!prevHash || prevHash === nextHash) {
      return {
        blocksScanned: 0,
        logsObserved: 0,
        touchedEdges: 0,
        perBlockRefreshed: 0,
        probedEdges: 0,
        appliedQuotes: 0,
        removedQuotes: 0,
        reorgDetected: false,
        orphanedEdgesRecovered: 0,
        elapsedMs: performance.now() - t0,
      };
    }
    reorgDetected = true;
  } else if (toBlock === input.fromBlock + 1 && prevHash && resolvedParentHash && prevHash !== resolvedParentHash) {
    reorgDetected = true;
  } else if (toBlock > input.fromBlock + 1 && prevHash && input.fromBlock > 0) {
    const canonAtFrom = await fetchBlockHeaderByNumber(rpc, input.fromBlock, signal).catch(() => null);
    if (canonAtFrom && canonAtFrom.hash !== prevHash) {
      reorgDetected = true;
    }
  }

  let effectiveFromBlock = input.fromBlock;
  let rewindToAncestorBlock: number | undefined;
  const touchedEdgeSet = new Set<string>();
  let orphanedEdgesRecovered = 0;

  if (reorgDetected) {
    const searchTop = Math.min(input.fromBlock, toBlock - 1);
    const minWalk = Math.max(0, searchTop - MAX_REORG_WALKBACK);
    let ancestor = Math.max(0, Math.min(input.fromBlock, toBlock) - 1);
    for (let b = searchTop; b >= minWalk; b--) {
      const hist = graph.getBlockHistoryEntry(b);
      if (!hist) {
        ancestor = b;
        break;
      }
      const canon = await fetchBlockHeaderByNumber(rpc, b, signal).catch(() => null);
      if (canon && canon.hash === hist.blockHash) {
        ancestor = b;
        break;
      }
      ancestor = Math.max(0, b - 1);
    }
    effectiveFromBlock = ancestor;
    rewindToAncestorBlock = ancestor;
    const orphaned = graph.collectOrphanedDirtyEdges(ancestor);
    orphanedEdgesRecovered = orphaned.length;
    for (const eid of orphaned) touchedEdgeSet.add(eid);
  }

  const maxBlocks = input.maxCatchupBlocks ?? 15_600;
  const startBlock = Math.max(effectiveFromBlock + 1, toBlock - maxBlocks + 1);
  const blocksScanned = Math.max(0, toBlock - startBlock + 1);

  const directPhysicalTouchedSet = new Set<string>();
  let perBlockRefreshed = 0;
  if (blocksScanned > 0 || reorgDetected) {
    // Align with BlockScan (`strict-current-runtime-coordinator.ts`): time/environment-sensitive
    // pools (`perBlockRefreshEdgeIds`) can change price without emitting logs and must ALWAYS be refreshed.
    for (const eid of graph.perBlockRefreshEdgeIds) {
      if (graph.getEdge(eid)) {
        touchedEdgeSet.add(eid);
        directPhysicalTouchedSet.add(eid);
        perBlockRefreshed++;
      }
    }
  }

  let logsObserved = 0;
  if (blocksScanned > 0) {
    const chunkSize = Math.max(1, Math.min(input.initialLogChunkBlocks ?? 25, blocksScanned));
    const ranges: Array<[number, number]> = [];
    for (let b = startBlock; b <= toBlock; b += chunkSize) {
      ranges.push([b, Math.min(toBlock, b + chunkSize - 1)]);
    }

    let rangeIdx = 0;
    let rangesDone = 0;
    const logWorkers = Math.min(blocksScanned > 250 ? 8 : 4, ranges.length);
    await Promise.all(
      Array.from({ length: logWorkers }, async () => {
        while (rangeIdx < ranges.length) {
          const [a, b] = ranges[rangeIdx++]!;
          const logs = await fetchLogsAdaptive(rpc, a, b, signal);
          logsObserved += logs.length;
          if (logs.length > 0) {
            const impact = graph.classifyTouchedEdgesFromLogs(logs, "block-advance");
            for (const eid of impact.triggeredEdgeIds) {
              touchedEdgeSet.add(eid);
            }
            for (const eid of impact.directPhysicalEdgeIds) {
              directPhysicalTouchedSet.add(eid);
            }
          }
          rangesDone++;
          if (input.onProgress && (rangesDone === ranges.length || rangesDone % 25 === 0)) {
            input.onProgress({
              phase: "logs",
              completed: rangesDone,
              total: ranges.length,
              touchedEdges: touchedEdgeSet.size,
            });
          }
        }
      }),
    );
  }

  // Refresh ALL previously-quoted touched edges (never silently drop via a 6,000 cap!)
  // plus unquoted edges that received direct physical pool activity or per-block refresh flags
  // so newly-funded pools automatically wake up.
  const quotedTouched: string[] = [];
  const unquotedAwakened: string[] = [];
  for (const eid of touchedEdgeSet) {
    const edge = graph.getEdge(eid);
    if (!edge || edge.leavesStandingPosition) continue;
    if (graph.getQuote(eid)) {
      quotedTouched.push(eid);
    } else if (directPhysicalTouchedSet.has(eid)) {
      unquotedAwakened.push(eid);
    }
  }
  const allCandidates = quotedTouched.concat(unquotedAwakened);
  const targetEdges =
    input.maxTouchedEdges !== undefined &&
    Number.isFinite(input.maxTouchedEdges) &&
    input.maxTouchedEdges > 0
      ? allCandidates.slice(0, input.maxTouchedEdges)
      : allCandidates;

  if (targetEdges.length === 0) {
    graph.applyBlockPriceDelta(
      {
        kind: "price_delta",
        sourceBlock: toBlock,
        sourceBlockHash: toBlockHash,
        generation: toBlock,
        timestampMs: Date.now(),
        entries: [],
      },
      {
        parentHash: resolvedParentHash,
        dirtyEdgeIds: [],
        ...(rewindToAncestorBlock !== undefined ? { rewindToAncestorBlock } : {}),
      },
    );
    return {
      blocksScanned,
      logsObserved,
      touchedEdges: touchedEdgeSet.size,
      perBlockRefreshed,
      probedEdges: 0,
      appliedQuotes: 0,
      removedQuotes: 0,
      reorgDetected,
      orphanedEdgesRecovered,
      elapsedMs: performance.now() - t0,
    };
  }

  const entries: OfaPriceDeltaEntry[] = [];
  let probedEdges = 0;

  // Primary unified path: shared EthSimulateV1Simulator.simulateStartupPrefixBatch (Module B1).
  let resolvedHeader: BlockScanObservedHeader | null = input.toHeader ?? null;
  if (hasSimProbe && !resolvedHeader) {
    resolvedHeader = await fetchObservedHeaderByHash(rpc, toBlockHash, toBlock, signal).catch(() => null);
  }
  if (resolvedHeader && !resolvedParentHash) {
    resolvedParentHash = resolvedHeader.parentHash.toLowerCase();
  }

  if (hasSimProbe && resolvedHeader) {
    const PROBE_CHUNK_SIZE = 512;
    let processedTargetEdges = 0;
    for (let offset = 0; offset < targetEdges.length; offset += PROBE_CHUNK_SIZE) {
      signal?.throwIfAborted();
      const chunkEdges = targetEdges.slice(offset, offset + PROBE_CHUNK_SIZE);
      if (compiler.prepareEdges) {
        await compiler.prepareEdges(chunkEdges, signal);
      }
      const probeEdgeIds: string[] = [];
      const probeInputs: StartupPrefixInput[] = [];
      for (const edgeId of chunkEdges) {
        const pInput = compiler.compileStartupPrefixInput!(edgeId);
        if (pInput) {
          probeEdgeIds.push(edgeId);
          probeInputs.push(pInput);
        }
      }
      probedEdges += probeInputs.length;
      if (probeInputs.length > 0) {
        const chunkDeadlineMs =
          blocksScanned > 64
            ? Math.max(60_000, probeInputs.length * 120)
            : Math.max(20_000, probeInputs.length * 80);
        const simResults = await compiler.simulator!.simulateStartupPrefixBatch(
          probeInputs,
          {
            source: { number: toBlock, hash: toBlockHash, generation: toBlock },
            header: resolvedHeader,
            prefixCalls: [],
          },
          {
            signal: signal ?? new AbortController().signal,
            deadlineAtMs: Date.now() + chunkDeadlineMs,
          },
        );
        for (let i = 0; i < simResults.length; i++) {
          const eid = probeEdgeIds[i]!;
          const res = simResults[i]!;
          const last = res.kind === "success" && res.receipts.length > 0
            ? res.receipts[res.receipts.length - 1]
            : undefined;
          if (last && last.amountIn > 0n && last.amountOut > 0n) {
            entries.push({
              edgeId: eid,
              amountIn: last.amountIn.toString(),
              amountOut: last.amountOut.toString(),
              status: "quoted",
            });
          } else if (graph.getQuote(eid)) {
            // Drained or reverted pool on latest block: explicitly evict stale quote so
            // Rust enumeration never builds phantom cycles from dead anchor liquidity.
            entries.push({
              edgeId: eid,
              amountIn: null,
              amountOut: null,
              status: "removed",
            });
          }
        }
      }
      processedTargetEdges += chunkEdges.length;
      if (input.onProgress && targetEdges.length > PROBE_CHUNK_SIZE) {
        input.onProgress({
          phase: "probe",
          completed: processedTargetEdges,
          total: targetEdges.length,
          touchedEdges: touchedEdgeSet.size,
        });
      }
    }
  } else {
    // Fallback path for lightweight unit-test mock OfaRouteCompiler instances.
    const batches: string[][] = [];
    for (let i = 0; i < targetEdges.length; i += STARTUP_BATCH_MAX_ITEMS_PER_CALL) {
      batches.push(targetEdges.slice(i, i + STARTUP_BATCH_MAX_ITEMS_PER_CALL));
    }

    const batchRecorderCode = buildBatchRecorderCode(compiler.executorAddress, compiler.ownerAddress);
    const ownerCode = buildBatchProbeOwnerCode(compiler.executorAddress);
    let batchIdx = 0;
    const probeWorkers = Math.min(input.probeBatchConcurrency ?? 6, batches.length);

    await Promise.all(
      Array.from({ length: probeWorkers }, async () => {
        while (batchIdx < batches.length) {
          signal?.throwIfAborted();
          const slice = batches[batchIdx++]!;
          if (compiler.prepareEdges) {
            await compiler.prepareEdges(slice, signal);
          }
          const probeItems: Array<{ edgeId: string; item: CompiledStartupBatchItem }> = [];
          for (const edgeId of slice) {
            const item = compiler.compileQuoteProbeItem!(edgeId);
            if (item) probeItems.push({ edgeId, item });
          }
          if (probeItems.length === 0) continue;
          probedEdges += probeItems.length;

          const calldata = encodeStartupBatchCalldata(
            probeItems.map((p) => p.item),
            STARTUP_BATCH_ITEM_GAS_CAP,
          );
          const stateOverrides: Record<string, unknown> = {
            [compiler.ownerAddress]: { balance: OWNER_SIM_BALANCE_HEX, code: ownerCode },
            ...(compiler.executorRuntimeCode
              ? { [compiler.executorAddress]: { code: compiler.executorRuntimeCode } }
              : {}),
          };
          for (const p of probeItems) {
            stateOverrides[p.item.compiled.recorder] = { code: batchRecorderCode };
          }
          const resp = await rpc.postSingle(
            {
              jsonrpc: "2.0",
              id: 1,
              method: "eth_simulateV1",
              params: [
                {
                  blockStateCalls: [
                    {
                      blockOverrides: { baseFeePerGas: "0x0" },
                      stateOverrides,
                      calls: [
                        {
                          from: compiler.ownerAddress,
                          to: compiler.ownerAddress,
                          value: "0x0",
                          data: calldata,
                          gas: toHexQuantity(DEFAULT_BATCH_TX_GAS),
                          gasPrice: "0x0",
                        },
                      ],
                    },
                  ],
                  validation: false,
                  traceTransfers: false,
                },
                { blockHash: toBlockHash, requireCanonical: true },
              ],
            },
            signal,
          );
          if (resp.error) continue;
          const callRes = (resp.result as Array<{ calls?: Array<{ status?: string; returnData?: string }> }>)?.[0]
            ?.calls?.[0];
          if (!callRes || callRes.status !== "0x1" || typeof callRes.returnData !== "string") continue;
          const decoded = decodeStartupBatchReturnData(
            callRes.returnData,
            probeItems.map((p) => p.item),
            ZERO_TX_HASH_PLACEHOLDER,
            STARTUP_BATCH_ITEM_GAS_CAP,
          );
          for (let i = 0; i < decoded.length; i++) {
            const eid = probeItems[i]!.edgeId;
            const outcome = decoded[i]!;
            const last = outcome.ok && outcome.receipts.length > 0
              ? outcome.receipts[outcome.receipts.length - 1]
              : undefined;
            if (last && last.amountIn > 0n && last.amountOut > 0n) {
              entries.push({
                edgeId: eid,
                amountIn: last.amountIn.toString(),
                amountOut: last.amountOut.toString(),
                status: "quoted",
              });
            } else if (graph.getQuote(eid)) {
              entries.push({
                edgeId: eid,
                amountIn: null,
                amountOut: null,
                status: "removed",
              });
            }
          }
        }
      }),
    );
  }

  const deltaRes = graph.applyBlockPriceDelta(
    {
      kind: "price_delta",
      sourceBlock: toBlock,
      sourceBlockHash: toBlockHash,
      generation: toBlock,
      timestampMs: Date.now(),
      entries,
    },
    {
      parentHash: resolvedParentHash,
      dirtyEdgeIds: [...touchedEdgeSet],
      ...(rewindToAncestorBlock !== undefined ? { rewindToAncestorBlock } : {}),
    },
  );
  return {
    blocksScanned,
    logsObserved,
    touchedEdges: touchedEdgeSet.size,
    perBlockRefreshed,
    probedEdges,
    appliedQuotes: deltaRes.applied,
    removedQuotes: deltaRes.removed,
    reorgDetected,
    orphanedEdgesRecovered,
    elapsedMs: performance.now() - t0,
  };
}
