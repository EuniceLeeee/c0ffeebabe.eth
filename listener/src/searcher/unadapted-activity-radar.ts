// Observability only: no selected keys, pricing authority or scheduling decisions
// come from this radar. Exception-isolated and strictly bounded in memory.

export const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export const RADAR_WETH_ADDRESS = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const DEAD_ADDRESS = "0x000000000000000000000000000000000000dead";

const ADDRESS_TOPIC_RE = /^0x0{24}[0-9a-f]{40}$/i;
const WORD32_HEX_RE = /^0x[0-9a-f]{64}$/i;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const MAX_RETAINED_BLOCKS = 256;
const MAX_CUMULATIVE_ENTRIES = 2048;
const MAX_TOPICS_PER_ENTRY = 4;

export const DEFAULT_KNOWN_ADAPTED_EVENT_TOPIC0S: ReadonlyMap<string, string> = new Map([
  ["0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822", "univ2-swap"],
  ["0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1", "univ2-sync"],
  ["0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67", "univ3-swap"],
  ["0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f", "univ4-swap"],
  ["0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b", "balancer-v2-swap"],
  ["0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140", "curve-token-exchange"],
  ["0xd013ca23e77a65003c2c659c5442c00c805371b7fc1ebd4c206c41d1536bd90b", "curve-token-exchange-underlying"],
  ["0xdc004dbca4ef9c966218431ee5d9133d337ad018dd5b5c5493722803f75c64f7", "fluid-dex-swap"],
]);

export interface SingletonManagerConfig {
  readonly name: string;
  readonly poolIdTopicIndex: number;
  readonly swapTopic0s: ReadonlySet<string>;
}

export const DEFAULT_SINGLETON_MANAGERS: ReadonlyMap<string, SingletonManagerConfig> = new Map([
  [
    "0x000000000004444c5dc75cb358380d2e3de08a90",
    {
      name: "uniswap-v4",
      poolIdTopicIndex: 1,
      swapTopic0s: new Set(["0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f"]),
    },
  ],
  [
    "0xba12222222228d8ba445958a75a0704d566bf2c8",
    {
      name: "balancer-v2",
      poolIdTopicIndex: 1,
      swapTopic0s: new Set(["0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b"]),
    },
  ],
]);

export type RadarPoolClassification =
  | { readonly known: false }
  | { readonly known: true; readonly hasQuotedLeg: boolean; readonly selectors: readonly string[] };

export interface UnadaptedActivityRadarOptions {
  readonly trackedAssets: Iterable<string>;
  readonly classifyPool: (poolAddress: string, poolId: string | null) => RadarPoolClassification;
  readonly knownAdaptedEventTopic0s?: ReadonlyMap<string, string>;
  readonly singletonManagers?: ReadonlyMap<string, SingletonManagerConfig>;
}

export interface RadarBlockHeader {
  readonly number: number;
  readonly hash: string;
  readonly parentHash: string;
}

export interface RadarRawLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data?: string;
  readonly transactionHash?: string;
}

export interface UnquotedKnownPoolSummary {
  readonly poolAddress: string;
  readonly poolId: string | null;
  readonly selectors: readonly string[];
  readonly samplePair: readonly [string, string] | null;
  readonly touchedBlocks: number;
  readonly lastBlock: number;
  readonly swapTxCount: number;
  readonly sampleTxHash: string;
}

export interface NewProtocolPoolSummary {
  readonly poolAddress: string;
  readonly poolId: string | null;
  readonly protocolHint: string;
  readonly eventTopic0s: readonly string[];
  readonly samplePair: readonly [string, string] | null;
  readonly touchedBlocks: number;
  readonly lastBlock: number;
  readonly swapTxCount: number;
  readonly sampleTxHash: string;
}

export interface UnadaptedUnknownVenueSummary {
  readonly poolAddress: string;
  readonly eventTopic0s: readonly string[];
  readonly samplePair: readonly [string, string] | null;
  readonly touchedBlocks: number;
  readonly lastBlock: number;
  readonly swapTxCount: number;
  readonly sampleTxHash: string;
  readonly outerCall?: { readonly to: string; readonly selector: string };
}

export interface RadarCumulativeTotals {
  readonly unquotedKnownPools: number;
  readonly newPoolsKnownProtocol: number;
  readonly unadaptedUnknownVenues: number;
}

export interface RadarTopLists {
  readonly unquotedKnownPools: readonly UnquotedKnownPoolSummary[];
  readonly newPoolsKnownProtocol: readonly NewProtocolPoolSummary[];
  readonly unadaptedUnknownVenues: readonly UnadaptedUnknownVenueSummary[];
}

export type RadarSummary =
  | {
      readonly coverage: "complete_observed_input";
      readonly observedBlocks: number;
      readonly adaptedQuotedPoolsHit: number;
      readonly unquotedKnownPoolsHit: number;
      readonly newKnownProtocolPoolsHit: number;
      readonly unadaptedUnknownVenuesHit: number;
      readonly cumulativeTotals: RadarCumulativeTotals;
      readonly topLists?: RadarTopLists;
    }
  | {
      readonly coverage: "unavailable";
      readonly reason: "out_of_retained_range" | "missing_block_or_mode" | "different_branch" | "error";
      readonly cumulativeTotals: RadarCumulativeTotals;
      readonly topLists?: RadarTopLists;
    };

interface BlockBucket {
  readonly adaptedQuoted: Set<string>;
  readonly unquotedKnown: Set<string>;
  readonly newKnownProtocol: Set<string>;
  readonly unadaptedUnknown: Set<string>;
}

const createBucket = (): BlockBucket => ({
  adaptedQuoted: new Set<string>(),
  unquotedKnown: new Set<string>(),
  newKnownProtocol: new Set<string>(),
  unadaptedUnknown: new Set<string>(),
});

interface MutableUnquotedEntry {
  readonly poolAddress: string;
  readonly poolId: string | null;
  selectors: readonly string[];
  samplePair: readonly [string, string] | null;
  touchedBlocks: number;
  lastBlock: number;
  swapTxCount: number;
  sampleTxHash: string;
}

interface MutableNewProtocolEntry {
  readonly poolAddress: string;
  readonly poolId: string | null;
  protocolHint: string;
  readonly eventTopic0s: string[];
  samplePair: readonly [string, string] | null;
  touchedBlocks: number;
  lastBlock: number;
  swapTxCount: number;
  sampleTxHash: string;
}

interface MutableUnknownVenueEntry {
  readonly poolAddress: string;
  readonly eventTopic0s: string[];
  samplePair: readonly [string, string] | null;
  touchedBlocks: number;
  lastBlock: number;
  swapTxCount: number;
  sampleTxHash: string;
  outerCall?: { readonly to: string; readonly selector: string };
  outerCallAttempted: boolean;
}

interface CounterpartyFlow {
  readonly inByToken: Map<string, bigint>;
  readonly outByToken: Map<string, bigint>;
}

function isExcludedCounterparty(addr: string): boolean {
  return addr === ZERO_ADDRESS || addr === DEAD_ADDRESS;
}

function appendUniqueTopics(dest: string[], topics: Iterable<string>): void {
  for (const topic of topics) {
    if (dest.length >= MAX_TOPICS_PER_ENTRY) break;
    if (!dest.includes(topic)) dest.push(topic);
  }
}

function chooseSamplePair(flow: CounterpartyFlow | undefined): readonly [string, string] | null {
  if (!flow) return null;
  // Prefer strict net-in -> net-out tokens first so fee rebates do not mask the swap pair.
  for (const [tA, inAmt] of flow.inByToken) {
    if (inAmt <= (flow.outByToken.get(tA) ?? 0n)) continue;
    for (const [tB, outAmt] of flow.outByToken) {
      if (tB !== tA && outAmt > (flow.inByToken.get(tB) ?? 0n)) {
        return [tA, tB];
      }
    }
  }
  for (const [tA, inAmt] of flow.inByToken) {
    if (inAmt <= 0n) continue;
    for (const [tB, outAmt] of flow.outByToken) {
      if (tB !== tA && outAmt > 0n) {
        return [tA, tB];
      }
    }
  }
  return null;
}

function isRealSwapCounterparty(flow: CounterpartyFlow): boolean {
  let hasDistinctInOut = false;
  for (const [tA, inAmt] of flow.inByToken) {
    if (inAmt <= 0n) continue;
    for (const [tB, outAmt] of flow.outByToken) {
      if (outAmt > 0n && tA !== tB) {
        hasDistinctInOut = true;
        break;
      }
    }
    if (hasDistinctInOut) break;
  }
  if (!hasDistinctInOut) return false;

  // Filter pure exact-pass-through routers where every token nets to 0n.
  for (const [token, inAmt] of flow.inByToken) {
    if ((flow.outByToken.get(token) ?? 0n) !== inAmt) return true;
  }
  for (const [token, outAmt] of flow.outByToken) {
    if ((flow.inByToken.get(token) ?? 0n) !== outAmt) return true;
  }
  return false;
}

function evictLeastActiveIfFull<T extends { readonly touchedBlocks: number; readonly swapTxCount: number; readonly lastBlock: number }>(
  map: Map<string, T>,
): void {
  if (map.size < MAX_CUMULATIVE_ENTRIES) return;
  let victimKey: string | undefined;
  let victim: T | undefined;
  for (const [key, entry] of map) {
    if (
      victim === undefined ||
      entry.touchedBlocks < victim.touchedBlocks ||
      (entry.touchedBlocks === victim.touchedBlocks && entry.swapTxCount < victim.swapTxCount) ||
      (entry.touchedBlocks === victim.touchedBlocks &&
        entry.swapTxCount === victim.swapTxCount &&
        entry.lastBlock < victim.lastBlock)
    ) {
      victimKey = key;
      victim = entry;
    }
  }
  if (victimKey !== undefined) map.delete(victimKey);
}

interface MutableBaseEntry {
  samplePair: readonly [string, string] | null;
  touchedBlocks: number;
  lastBlock: number;
  swapTxCount: number;
  sampleTxHash: string;
}

function upsertLeaderboardEntry<T extends MutableBaseEntry>(
  map: Map<string, T>,
  key: string,
  blockNumber: number,
  txHash: string,
  samplePair: readonly [string, string] | null,
  create: () => T,
  onExisting: (entry: T) => void,
): void {
  const existing = map.get(key);
  if (existing !== undefined) {
    if (existing.lastBlock !== blockNumber) {
      existing.touchedBlocks++;
      existing.lastBlock = blockNumber;
    }
    existing.swapTxCount++;
    existing.sampleTxHash = txHash;
    if (samplePair !== null) existing.samplePair = samplePair;
    onExisting(existing);
    return;
  }
  evictLeastActiveIfFull(map);
  map.set(key, create());
}

function compareLeaderboard<T extends { readonly touchedBlocks: number; readonly swapTxCount: number; readonly lastBlock: number }>(
  a: T,
  b: T,
): number {
  return b.touchedBlocks - a.touchedBlocks || b.swapTxCount - a.swapTxCount || b.lastBlock - a.lastBlock;
}

function pickProtocolHint(
  topics: Iterable<string>,
  knownTopics: ReadonlyMap<string, string>,
): string | undefined {
  let fallback: string | undefined;
  for (const topic of topics) {
    const hint = knownTopics.get(topic);
    if (hint === undefined) continue;
    if (!hint.endsWith("-sync")) return hint;
    fallback ??= hint;
  }
  return fallback;
}

/**
 * Zero-extra-RPC per-block radar that identifies unquoted known pools,
 * new pools on known protocols, and unadapted unknown swap venues from
 * already-fetched block logs.
 */
export class UnadaptedActivityRadar {
  private readonly trackedAssets = new Set<string>([RADAR_WETH_ADDRESS]);
  private readonly classifyPool: UnadaptedActivityRadarOptions["classifyPool"];
  private readonly knownAdaptedEventTopic0s: Map<string, string>;
  private readonly singletonManagers: Map<string, SingletonManagerConfig>;

  private readonly blocks = new Map<string, { readonly n: number; readonly parent: string; readonly mode: string; readonly data: BlockBucket }>();
  private readonly unquotedKnownPools = new Map<string, MutableUnquotedEntry>();
  private readonly newPoolsKnownProtocol = new Map<string, MutableNewProtocolEntry>();
  private readonly unadaptedUnknownVenues = new Map<string, MutableUnknownVenueEntry>();

  constructor(options: UnadaptedActivityRadarOptions) {
    for (const asset of options.trackedAssets) {
      if (typeof asset === "string" && ADDRESS_RE.test(asset)) {
        const lower = asset.toLowerCase();
        if (lower !== ZERO_ADDRESS) this.trackedAssets.add(lower);
      }
    }
    this.classifyPool = options.classifyPool;

    this.knownAdaptedEventTopic0s = new Map();
    const topicSource = options.knownAdaptedEventTopic0s ?? DEFAULT_KNOWN_ADAPTED_EVENT_TOPIC0S;
    for (const [topic0, label] of topicSource) {
      this.knownAdaptedEventTopic0s.set(topic0.toLowerCase(), label);
    }

    this.singletonManagers = new Map();
    const managerSource = options.singletonManagers ?? DEFAULT_SINGLETON_MANAGERS;
    for (const [addr, cfg] of managerSource) {
      this.singletonManagers.set(addr.toLowerCase(), {
        name: cfg.name,
        poolIdTopicIndex: cfg.poolIdTopicIndex,
        swapTopic0s: new Set([...cfg.swapTopic0s].map(t => t.toLowerCase())),
      });
    }
  }

  observeBlockLogs(
    block: RadarBlockHeader,
    logs: readonly RadarRawLog[],
    mode: string,
  ): void {
    try {
      if (!block || !Number.isSafeInteger(block.number) || block.number < 0 || typeof block.hash !== "string" || typeof block.parentHash !== "string") {
        return;
      }
      if (!Array.isArray(logs)) return;

      const blockHash = block.hash.toLowerCase();
      const parentHash = block.parentHash.toLowerCase();
      const existing = this.blocks.get(blockHash);
      if (existing !== undefined) {
        if (existing.mode !== mode) {
          this.blocks.set(blockHash, { ...existing, mode });
        }
        return;
      }

      const logsByTx = new Map<string, RadarRawLog[]>();
      for (const log of logs) {
        if (!log || typeof log.transactionHash !== "string" || log.transactionHash.length === 0) continue;
        const txHash = log.transactionHash.toLowerCase();
        let txLogs = logsByTx.get(txHash);
        if (txLogs === undefined) {
          txLogs = [];
          logsByTx.set(txHash, txLogs);
        }
        txLogs.push(log);
      }

      const bucket = createBucket();

      for (const [txHash, txLogs] of logsByTx) {
        const flows = new Map<string, CounterpartyFlow>();
        const nonTransferTopicsByEmitter = new Map<string, Set<string>>();
        const singletonHits = new Map<string, { readonly managerAddr: string; readonly poolId: string; readonly managerCfg: SingletonManagerConfig; readonly topic0s: Set<string> }>();
        const txTokens = new Set<string>();

        const ensureFlow = (addr: string): CounterpartyFlow => {
          let flow = flows.get(addr);
          if (flow === undefined) {
            flow = { inByToken: new Map(), outByToken: new Map() };
            flows.set(addr, flow);
          }
          return flow;
        };

        for (const log of txLogs) {
          if (typeof log.address !== "string" || !Array.isArray(log.topics)) continue;
          const emitter = log.address.toLowerCase();
          const topic0 = typeof log.topics[0] === "string" ? log.topics[0].toLowerCase() : undefined;

          if (
            log.topics.length === 3 &&
            topic0 === ERC20_TRANSFER_TOPIC &&
            typeof log.data === "string" &&
            WORD32_HEX_RE.test(log.data) &&
            this.trackedAssets.has(emitter) &&
            typeof log.topics[1] === "string" &&
            typeof log.topics[2] === "string" &&
            ADDRESS_TOPIC_RE.test(log.topics[1]) &&
            ADDRESS_TOPIC_RE.test(log.topics[2])
          ) {
            const amount = BigInt(log.data);
            if (amount > 0n) {
              const from = `0x${log.topics[1].slice(-40).toLowerCase()}`;
              const to = `0x${log.topics[2].slice(-40).toLowerCase()}`;
              txTokens.add(emitter);
              if (!isExcludedCounterparty(from)) {
                const flow = ensureFlow(from);
                flow.outByToken.set(emitter, (flow.outByToken.get(emitter) ?? 0n) + amount);
              }
              if (!isExcludedCounterparty(to)) {
                const flow = ensureFlow(to);
                flow.inByToken.set(emitter, (flow.inByToken.get(emitter) ?? 0n) + amount);
              }
            }
            continue;
          }

          if (topic0 !== undefined && topic0 !== ERC20_TRANSFER_TOPIC) {
            let topicsSet = nonTransferTopicsByEmitter.get(emitter);
            if (topicsSet === undefined) {
              topicsSet = new Set<string>();
              nonTransferTopicsByEmitter.set(emitter, topicsSet);
            }
            topicsSet.add(topic0);

            const managerCfg = this.singletonManagers.get(emitter);
            if (managerCfg !== undefined && managerCfg.swapTopic0s.has(topic0)) {
              const rawPoolId = log.topics[managerCfg.poolIdTopicIndex];
              if (typeof rawPoolId === "string" && WORD32_HEX_RE.test(rawPoolId)) {
                const poolId = rawPoolId.toLowerCase();
                const hitKey = JSON.stringify([emitter, poolId]);
                let hit = singletonHits.get(hitKey);
                if (hit === undefined) {
                  hit = { managerAddr: emitter, poolId, managerCfg, topic0s: new Set<string>() };
                  singletonHits.set(hitKey, hit);
                }
                hit.topic0s.add(topic0);
              }
            }
          }
        }

        const recordPoolHit = (
          poolAddress: string,
          poolId: string | null,
          samplePair: readonly [string, string] | null,
          emitterTopics: ReadonlySet<string> | undefined,
          singletonName: string | undefined,
        ): void => {
          let cls: RadarPoolClassification;
          try {
            cls = this.classifyPool(poolAddress, poolId);
          } catch {
            return;
          }

          const poolKey = JSON.stringify([poolAddress, poolId]);
          if (cls.known) {
            if (cls.hasQuotedLeg) {
              bucket.adaptedQuoted.add(poolKey);
              return;
            }
            bucket.unquotedKnown.add(poolKey);
            upsertLeaderboardEntry(
              this.unquotedKnownPools,
              poolKey,
              block.number,
              txHash,
              samplePair,
              () => ({
                poolAddress,
                poolId,
                selectors: [...cls.selectors],
                samplePair,
                touchedBlocks: 1,
                lastBlock: block.number,
                swapTxCount: 1,
                sampleTxHash: txHash,
              }),
              entry => {
                entry.selectors = [...cls.selectors];
              },
            );
            return;
          }

          const hasEmitterTopics = emitterTopics !== undefined && emitterTopics.size > 0;
          if (poolId === null && !hasEmitterTopics) {
            // An unknown plain address emitting zero non-Transfer logs cannot be
            // separated from an EOA/trader wallet from logs alone.
            return;
          }

          const protocolHint =
            (emitterTopics ? pickProtocolHint(emitterTopics, this.knownAdaptedEventTopic0s) : undefined) ??
            singletonName;

          if (poolId !== null || protocolHint !== undefined) {
            bucket.newKnownProtocol.add(poolKey);
            const resolvedHint = protocolHint ?? "unknown-singleton";
            upsertLeaderboardEntry(
              this.newPoolsKnownProtocol,
              poolKey,
              block.number,
              txHash,
              samplePair,
              () => {
                const eventTopic0s: string[] = [];
                if (emitterTopics !== undefined) appendUniqueTopics(eventTopic0s, emitterTopics);
                return {
                  poolAddress,
                  poolId,
                  protocolHint: resolvedHint,
                  eventTopic0s,
                  samplePair,
                  touchedBlocks: 1,
                  lastBlock: block.number,
                  swapTxCount: 1,
                  sampleTxHash: txHash,
                };
              },
              entry => {
                entry.protocolHint = resolvedHint;
                if (emitterTopics !== undefined) appendUniqueTopics(entry.eventTopic0s, emitterTopics);
              },
            );
            return;
          }

          bucket.unadaptedUnknown.add(poolAddress);
          upsertLeaderboardEntry(
            this.unadaptedUnknownVenues,
            poolAddress,
            block.number,
            txHash,
            samplePair,
            () => {
              const eventTopic0s: string[] = [];
              if (emitterTopics !== undefined) appendUniqueTopics(eventTopic0s, emitterTopics);
              return {
                poolAddress,
                eventTopic0s,
                samplePair,
                touchedBlocks: 1,
                lastBlock: block.number,
                swapTxCount: 1,
                sampleTxHash: txHash,
                outerCallAttempted: false,
              };
            },
            entry => {
              if (emitterTopics !== undefined) appendUniqueTopics(entry.eventTopic0s, emitterTopics);
            },
          );
        };

        for (const [addr, flow] of flows) {
          if (this.singletonManagers.has(addr)) continue;
          if (!isRealSwapCounterparty(flow)) continue;
          const pair = chooseSamplePair(flow);
          if (pair === null) continue;
          recordPoolHit(addr, null, pair, nonTransferTopicsByEmitter.get(addr), undefined);
        }

        const txPairFallback: readonly [string, string] | null = (() => {
          if (txTokens.size < 2) return null;
          const iter = txTokens.values();
          return [iter.next().value!, iter.next().value!];
        })();

        for (const hit of singletonHits.values()) {
          const pair = chooseSamplePair(flows.get(hit.managerAddr)) ?? txPairFallback;
          recordPoolHit(hit.managerAddr, hit.poolId, pair, hit.topic0s, hit.managerCfg.name);
        }
      }

      this.blocks.set(blockHash, { n: block.number, parent: parentHash, mode, data: bucket });
      while (this.blocks.size > MAX_RETAINED_BLOCKS) {
        this.blocks.delete(this.blocks.keys().next().value!);
      }
    } catch {
      // Diagnostic only: never throw into caller activity readers.
    }
  }

  private buildCumulativeTotals(): RadarCumulativeTotals {
    return {
      unquotedKnownPools: this.unquotedKnownPools.size,
      newPoolsKnownProtocol: this.newPoolsKnownProtocol.size,
      unadaptedUnknownVenues: this.unadaptedUnknownVenues.size,
    };
  }

  private buildTopLists(): RadarTopLists {
    const unquotedKnownPools = [...this.unquotedKnownPools.values()]
      .sort(compareLeaderboard)
      .slice(0, 5)
      .map((entry): UnquotedKnownPoolSummary => ({
        poolAddress: entry.poolAddress,
        poolId: entry.poolId,
        selectors: [...entry.selectors],
        samplePair: entry.samplePair,
        touchedBlocks: entry.touchedBlocks,
        lastBlock: entry.lastBlock,
        swapTxCount: entry.swapTxCount,
        sampleTxHash: entry.sampleTxHash,
      }));

    const newPoolsKnownProtocol = [...this.newPoolsKnownProtocol.values()]
      .sort(compareLeaderboard)
      .slice(0, 5)
      .map((entry): NewProtocolPoolSummary => ({
        poolAddress: entry.poolAddress,
        poolId: entry.poolId,
        protocolHint: entry.protocolHint,
        eventTopic0s: [...entry.eventTopic0s],
        samplePair: entry.samplePair,
        touchedBlocks: entry.touchedBlocks,
        lastBlock: entry.lastBlock,
        swapTxCount: entry.swapTxCount,
        sampleTxHash: entry.sampleTxHash,
      }));

    const unadaptedUnknownVenues = [...this.unadaptedUnknownVenues.values()]
      .sort(compareLeaderboard)
      .slice(0, 5)
      .map((entry): UnadaptedUnknownVenueSummary => ({
        poolAddress: entry.poolAddress,
        eventTopic0s: [...entry.eventTopic0s],
        samplePair: entry.samplePair,
        touchedBlocks: entry.touchedBlocks,
        lastBlock: entry.lastBlock,
        swapTxCount: entry.swapTxCount,
        sampleTxHash: entry.sampleTxHash,
        ...(entry.outerCall === undefined ? {} : { outerCall: entry.outerCall }),
      }));

    return { unquotedKnownPools, newPoolsKnownProtocol, unadaptedUnknownVenues };
  }

  summary(
    base: { readonly number: number; readonly hash: string },
    target: { readonly number: number; readonly hash: string },
    mode: string,
    includeTopLists = false,
  ): RadarSummary {
    try {
      const cumulativeTotals = this.buildCumulativeTotals();
      const topExtra = includeTopLists ? { topLists: this.buildTopLists() } : {};
      const span = target.number - base.number;
      if (span < 0 || span > MAX_RETAINED_BLOCKS) {
        return { coverage: "unavailable", reason: "out_of_retained_range", cumulativeTotals, ...topExtra };
      }

      const baseHash = base.hash.toLowerCase();
      let hash = target.hash.toLowerCase();
      let all: BlockBucket | undefined;

      for (let n = target.number; n > base.number; n--) {
        const b = this.blocks.get(hash);
        if (!b || b.n !== n || b.mode !== mode) {
          return { coverage: "unavailable", reason: "missing_block_or_mode", cumulativeTotals, ...topExtra };
        }
        if (span === 1) {
          all = b.data;
        } else {
          all ??= createBucket();
          for (const v of b.data.adaptedQuoted) all.adaptedQuoted.add(v);
          for (const v of b.data.unquotedKnown) all.unquotedKnown.add(v);
          for (const v of b.data.newKnownProtocol) all.newKnownProtocol.add(v);
          for (const v of b.data.unadaptedUnknown) all.unadaptedUnknown.add(v);
        }
        hash = b.parent;
      }

      if (hash !== baseHash) {
        return { coverage: "unavailable", reason: "different_branch", cumulativeTotals, ...topExtra };
      }

      all ??= createBucket();
      return {
        coverage: "complete_observed_input",
        observedBlocks: span,
        adaptedQuotedPoolsHit: all.adaptedQuoted.size,
        unquotedKnownPoolsHit: all.unquotedKnown.size,
        newKnownProtocolPoolsHit: all.newKnownProtocol.size,
        unadaptedUnknownVenuesHit: all.unadaptedUnknown.size,
        cumulativeTotals,
        ...topExtra,
      };
    } catch {
      return {
        coverage: "unavailable",
        reason: "error",
        cumulativeTotals: { unquotedKnownPools: 0, newPoolsKnownProtocol: 0, unadaptedUnknownVenues: 0 },
      };
    }
  }

  pendingTxEnrichmentCandidates(limit: number): readonly { readonly contract: string; readonly txHash: string }[] {
    try {
      if (!Number.isFinite(limit) || limit <= 0) return [];
      const cap = Math.floor(limit);
      const candidates = [...this.unadaptedUnknownVenues.values()]
        .filter(entry => !entry.outerCallAttempted && entry.outerCall === undefined && entry.sampleTxHash.length > 0)
        .sort(compareLeaderboard)
        .slice(0, cap);

      const out: { readonly contract: string; readonly txHash: string }[] = [];
      for (const entry of candidates) {
        entry.outerCallAttempted = true;
        out.push({ contract: entry.poolAddress, txHash: entry.sampleTxHash });
      }
      return out;
    } catch {
      return [];
    }
  }

  recordOuterCall(contract: string, info: { readonly to: string; readonly selector: string }): void {
    try {
      if (typeof contract !== "string" || !info || typeof info.to !== "string" || typeof info.selector !== "string") return;
      const entry = this.unadaptedUnknownVenues.get(contract.toLowerCase());
      if (entry === undefined) return;
      entry.outerCallAttempted = true;
      entry.outerCall = {
        to: info.to.toLowerCase(),
        selector: info.selector.toLowerCase(),
      };
    } catch {
      // Diagnostic only.
    }
  }
}
