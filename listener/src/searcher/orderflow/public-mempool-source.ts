import { armPreOpenHandshakeTimeout } from "./ws-handshake-timeout.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { ADDR } from "../../shared/constants/addresses.js";
import { prepareGzipJsonRpcFetchInit } from "../../shared/rpc/gzip-json-rpc-provider.js";
import { recordAlchemyWsEvent } from "../../shared/state/alchemy-rpc-meter.js";
import type { ObservedTxJournalEvent } from "./observed-orderflow-journal.js";
import {
  parseHexQuantity,
  scrubBackrunSecrets,
  type BackrunCollector,
  type BackrunPendingTxEvent,
  type Eip2930AccessListEntry,
  type Eip7702Authorization,
  type TxSignatureFields,
} from "../backrun/types.js";
import type { ClaimRegistry } from "../claim/claim-registry.js";
import {
  DEFAULT_FORCE_INCLUDE_ROUTERS_PATH,
  loadForceIncludeRouters,
} from "../force-include.js";
import type { SqlPoolLegResolverOutput } from "../sql-pool-leg-resolver.js";
import { PRODUCTION_STRICT_FAMILY_DECLARATIONS } from "../strict-production-family-declarations.js";
import type { StrictProductionRuntimeRoot } from "../strict-production-runtime-session.js";

const MAX_SEEN_HASHES_DEFAULT = 32_768;
const MAX_MINED_HASHES = 16_384;
const MAX_SENDER_CACHE = 8_192;
const MAX_REVERT_CACHE_PER_BLOCK = 4_096;
const DEFAULT_RPC_TIMEOUT_MS = 5_000;
const DEFAULT_FETCH_BATCH_SIZE = 32;
const DEFAULT_FETCH_BATCH_DELAY_MS = 10;
const DEFAULT_MAX_FETCH_QUEUE_SIZE = 4_096;
const DEFAULT_MAX_DISPATCH_QUEUE_SIZE = 512;

const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const HASH_RE = /^0x[0-9a-f]{64}$/i;
const WETH_MAINNET_LOWER = ADDR.WETH.toLowerCase();
const DEFAULT_INDIRECT_CALLERS_MAX_ENTRIES = 40_960;

function normalizeNonZeroAddress(raw: unknown): string | null {
  if (typeof raw !== "string" || !ADDRESS_RE.test(raw)) return null;
  const lower = raw.toLowerCase();
  return lower === ZERO_ADDRESS ? null : lower;
}

function padHex32(raw: string): string {
  const clean = raw.startsWith("0x") || raw.startsWith("0X") ? raw.slice(2) : raw;
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length > 64) {
    throw new Error(`invalid 32-byte signature scalar: ${raw}`);
  }
  const even = clean.length % 2 === 1 ? `0${clean}` : clean;
  return ethers.zeroPadValue(`0x${even}`, 32);
}

function revertCacheKey(to: string, data: string): string {
  const sel = data.length >= 10 ? data.slice(0, 10).toLowerCase() : data.toLowerCase();
  const digest = createHash("sha256").update(data.toLowerCase()).digest("hex").slice(0, 24);
  return `${to.toLowerCase()}:${sel}:${digest}`;
}

function addBoundedFifoSet(set: Set<string>, value: string, maxSize: number): void {
  if (set.has(value)) return;
  while (set.size >= maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  set.add(value);
}

function safeWsLabel(wsUrl: string): string {
  try {
    const parsed = new URL(wsUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "<INVALID_WS_URL>";
  }
}

export function assertPublicMempoolWsUrl(wsUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(wsUrl);
  } catch {
    throw new Error("Invalid public mempool WS URL");
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`Public mempool source requires ws:// or wss:// URL, got protocol=${parsed.protocol}`);
  }
  return parsed;
}

export function isAlchemyWsEndpoint(wsUrl: string): boolean {
  try {
    const host = new URL(wsUrl).hostname.toLowerCase();
    return host === "alchemy.com" || host.endsWith(".alchemy.com") || host.endsWith(".alchemyapi.io");
  } catch {
    return false;
  }
}

export interface PublicMempoolTouchAddressSetInput {
  readonly runtimeRoot?: Pick<StrictProductionRuntimeRoot, "blockTouchedDependencyAddresses">;
  readonly poolLegResolver?: Pick<SqlPoolLegResolverOutput, "primaryIndex" | "extraIndex">;
  readonly claimRegistry?: Pick<ClaimRegistry, "targets" | "dependencyAddresses">;
  readonly canonicalIntakeTargets?: readonly string[];
  readonly forceIncludeRouters?: readonly string[];
  readonly forceIncludeRoutersPath?: string;
  readonly additionalAddresses?: Iterable<string>;
  readonly indirectCallerTracker?: IndirectCallerTracker;
}

export interface PublicMempoolTouchAddressBreakdown {
  readonly total: number;
  readonly poolAndDependencyCount: number;
  readonly claimDependencyCount: number;
  readonly canonicalIntakeCount: number;
  readonly forceIncludeRouterCount: number;
  readonly additionalCount: number;
}

export type PublicMempoolAdmissionTier = "direct" | "learned";

export type PublicMempoolAdmissionDecision =
  | {
      readonly admitted: true;
      readonly tier: PublicMempoolAdmissionTier;
      readonly reason: "to" | "eip7702_delegate" | "learned_to" | "learned_eip7702_delegate";
      readonly matchedAddress: string;
    }
  | { readonly admitted: false; readonly reason: "no_target" | "unmatched_address" };

export interface IndirectCallerEntry {
  readonly address: string;
  readonly lastSeenBlock: number;
  readonly hits: number;
}

export interface IndirectCallerSeedEntry {
  readonly address: string;
  readonly txCount?: number;
  readonly hits?: number;
  readonly lastBlock?: number;
  readonly lastSeenBlock?: number;
}

export interface IndirectCallerBlockTxTarget {
  readonly to: string | null;
  readonly delegates?: readonly string[];
  readonly status?: number | null;
}

export interface ObserveCanonicalBlockLogsInput {
  readonly blockNumber: number;
  readonly logs: readonly {
    readonly address: string;
    readonly topics?: readonly string[];
    readonly transactionHash?: string;
  }[];
  readonly txTargetsByHash?: ReadonlyMap<string, IndirectCallerBlockTxTarget>;
}

export interface IndirectCallerTrackerOptions {
  readonly triggerAddresses: Iterable<string>;
  readonly directAddresses?: Iterable<string>;
  readonly nonTriggerLogEmitters?: Iterable<string>;
  readonly maxEntries?: number;
  readonly seedAddresses?: Iterable<string | IndirectCallerSeedEntry>;
  readonly seedPath?: string;
  readonly persistPath?: string;
  readonly persistMinIntervalMs?: number;
  readonly loadPersisted?: boolean;
  readonly onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

function defaultForceIncludeRoutersPath(): string {
  if (existsSync(DEFAULT_FORCE_INCLUDE_ROUTERS_PATH)) {
    return DEFAULT_FORCE_INCLUDE_ROUTERS_PATH;
  }
  return fileURLToPath(new URL("../../../searcher/pools/force-include-routers.json", import.meta.url));
}

export function defaultIndirectCallersPath(): string {
  const rel = resolve("searcher", "pools", "indirect-callers.json");
  if (existsSync(rel)) {
    return rel;
  }
  return fileURLToPath(new URL("../../../searcher/pools/indirect-callers.json", import.meta.url));
}

function parseIndirectCallerEntries(raw: unknown): IndirectCallerEntry[] {
  const items = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? ((raw as Record<string, unknown>).entries ?? (raw as Record<string, unknown>).callers)
      : undefined;
  if (!Array.isArray(items)) return [];
  const out: IndirectCallerEntry[] = [];
  for (const item of items) {
    if (typeof item === "string") {
      const addr = normalizeNonZeroAddress(item);
      if (addr) out.push({ address: addr, lastSeenBlock: 0, hits: 1 });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const addr = normalizeNonZeroAddress(rec.address);
    if (!addr) continue;
    const rawBlk = Number(rec.lastSeenBlock ?? rec.lastBlock ?? 0);
    const lastSeenBlock = Number.isSafeInteger(rawBlk) && rawBlk >= 0 ? rawBlk : 0;
    const rawHits = Number(rec.hits ?? rec.txCount ?? 1);
    const hits = Number.isSafeInteger(rawHits) && rawHits >= 1 ? rawHits : 1;
    out.push({ address: addr, lastSeenBlock, hits });
  }
  return out;
}

/**
 * Data-driven bounded-LRU tracker of indirect callers (`tx.to` and EIP-7702 delegates)
 * whose canonical mined transactions emitted logs on addresses in the live touch set.
 * Seeds optionally from historical Parquet discovery (`indirect-callers.json`), updates from
 * live BlockScan canonical blocks with zero extra RPC, and persists atomically across restarts.
 */
export class IndirectCallerTracker {
  readonly maxEntries: number;
  readonly triggerAddresses: ReadonlySet<string>;
  readonly directAddresses: ReadonlySet<string>;
  readonly nonTriggerLogEmitters: ReadonlySet<string>;
  readonly persistPath?: string;
  readonly persistMinIntervalMs: number;

  // Map preserves insertion order: index 0 is LRU, last key is MRU.
  private readonly entries = new Map<string, IndirectCallerEntry>();
  private dirty = false;
  private lastPersistAtMs = 0;

  public seededCount = 0;
  public learnedNewCount = 0;
  public evictionCount = 0;
  public blockObservations = 0;
  public triggerLogHits = 0;
  public persistWriteCount = 0;
  public lastObservedBlock: number | null = null;

  constructor(opts: IndirectCallerTrackerOptions) {
    const max = opts.maxEntries ?? DEFAULT_INDIRECT_CALLERS_MAX_ENTRIES;
    if (!Number.isSafeInteger(max) || max <= 0) {
      throw new Error(`IndirectCallerTracker maxEntries must be positive integer, got ${max}`);
    }
    this.maxEntries = max;

    const nonTriggers = new Set<string>();
    const rawNonTriggers = opts.nonTriggerLogEmitters ?? [WETH_MAINNET_LOWER];
    for (const addr of rawNonTriggers) {
      const norm = normalizeNonZeroAddress(addr);
      if (norm) nonTriggers.add(norm);
    }
    this.nonTriggerLogEmitters = nonTriggers;

    const triggers = new Set<string>();
    for (const addr of opts.triggerAddresses) {
      const norm = normalizeNonZeroAddress(addr);
      if (norm && !nonTriggers.has(norm)) triggers.add(norm);
    }
    this.triggerAddresses = triggers;

    const directs = new Set<string>();
    if (opts.directAddresses) {
      for (const addr of opts.directAddresses) {
        const norm = normalizeNonZeroAddress(addr);
        if (norm) directs.add(norm);
      }
    }
    this.directAddresses = directs;

    this.persistPath = opts.persistPath?.trim() || undefined;
    this.persistMinIntervalMs = Math.max(0, opts.persistMinIntervalMs ?? 0);

    // 1. Load static Parquet historical seeds (oldest/least-frequent inserted first so
    //    highest-block / most-frequent seeds sit toward MRU if bounded).
    const seeds: IndirectCallerEntry[] = [];
    if (opts.seedPath && existsSync(opts.seedPath)) {
      try {
        const raw = JSON.parse(readFileSync(opts.seedPath, "utf8")) as unknown;
        seeds.push(...parseIndirectCallerEntries(raw));
      } catch (err) {
        opts.onLog?.("warn", `failed reading indirect-caller seed ${opts.seedPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (opts.seedAddresses) {
      for (const item of opts.seedAddresses) {
        if (typeof item === "string") {
          const norm = normalizeNonZeroAddress(item);
          if (norm) seeds.push({ address: norm, lastSeenBlock: 0, hits: 1 });
        } else {
          const norm = normalizeNonZeroAddress(item.address);
          if (norm) {
            const rawBlk = Number(item.lastSeenBlock ?? item.lastBlock ?? 0);
            const rawHits = Number(item.hits ?? item.txCount ?? 1);
            seeds.push({
              address: norm,
              lastSeenBlock: Number.isSafeInteger(rawBlk) && rawBlk >= 0 ? rawBlk : 0,
              hits: Number.isSafeInteger(rawHits) && rawHits >= 1 ? rawHits : 1,
            });
          }
        }
      }
    }
    if (seeds.length > 0) {
      seeds.sort(
        (a, b) =>
          a.lastSeenBlock - b.lastSeenBlock ||
          a.hits - b.hits ||
          a.address.localeCompare(b.address),
      );
      for (const s of seeds) {
        if (this.directAddresses.has(s.address)) continue;
        this.upsertInternal(s.address, s.lastSeenBlock, s.hits, false);
      }
      this.seededCount = this.entries.size;
    }

    // 2. Load persisted dynamic learned entries AFTER seeds so live recency takes MRU precedence.
    if (opts.loadPersisted !== false && this.persistPath && existsSync(this.persistPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.persistPath, "utf8")) as unknown;
        const persisted = parseIndirectCallerEntries(raw);
        for (const p of persisted) {
          if (this.directAddresses.has(p.address)) continue;
          this.upsertInternal(p.address, p.lastSeenBlock, p.hits, false);
        }
      } catch (err) {
        opts.onLog?.("warn", `failed reading learned-caller file ${this.persistPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.dirty = false;
  }

  get size(): number {
    return this.entries.size;
  }

  has(address: string): boolean {
    const norm = normalizeNonZeroAddress(address);
    return norm !== null && this.entries.has(norm);
  }

  get(address: string): IndirectCallerEntry | undefined {
    const norm = normalizeNonZeroAddress(address);
    return norm ? this.entries.get(norm) : undefined;
  }

  snapshot(): readonly IndirectCallerEntry[] {
    return [...this.entries.values()];
  }

  private upsertInternal(
    address: string,
    blockNumber: number,
    hitIncrement: number,
    countEviction: boolean,
  ): boolean {
    const prev = this.entries.get(address);
    if (prev !== undefined) {
      this.entries.delete(address);
      this.entries.set(address, {
        address,
        lastSeenBlock: Math.max(prev.lastSeenBlock, blockNumber),
        hits: prev.hits + hitIncrement,
      });
      return false;
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      if (countEviction) this.evictionCount++;
    }
    this.entries.set(address, {
      address,
      lastSeenBlock: blockNumber,
      hits: Math.max(1, hitIncrement),
    });
    return true;
  }

  /**
   * Observes one validated canonical block's logs + per-tx target map.
   * For every tx whose status isn't failed and whose logs emitted on an address
   * in `triggerAddresses`, adds `tx.to` and EIP-7702 delegates into the bounded LRU.
   */
  observeCanonicalBlock(input: ObserveCanonicalBlockLogsInput): {
    readonly matchedTxHashes: number;
    readonly recordedCallers: number;
    readonly newCallers: number;
  } {
    this.blockObservations++;
    if (Number.isSafeInteger(input.blockNumber)) {
      this.lastObservedBlock =
        this.lastObservedBlock === null
          ? input.blockNumber
          : Math.max(this.lastObservedBlock, input.blockNumber);
    }
    if (!input.txTargetsByHash || input.txTargetsByHash.size === 0 || input.logs.length === 0) {
      return { matchedTxHashes: 0, recordedCallers: 0, newCallers: 0 };
    }

    const hitTxHashes = new Set<string>();
    for (const log of input.logs) {
      const logAddr = normalizeNonZeroAddress(log.address);
      if (!logAddr || this.nonTriggerLogEmitters.has(logAddr) || !this.triggerAddresses.has(logAddr)) {
        continue;
      }
      this.triggerLogHits++;
      if (typeof log.transactionHash !== "string" || !HASH_RE.test(log.transactionHash)) continue;
      hitTxHashes.add(log.transactionHash.toLowerCase());
    }

    if (hitTxHashes.size === 0) {
      return { matchedTxHashes: 0, recordedCallers: 0, newCallers: 0 };
    }

    let recordedCallers = 0;
    let newCallers = 0;
    for (const txHash of hitTxHashes) {
      const target = input.txTargetsByHash.get(txHash);
      if (!target || target.status === 0) continue;

      const candidates = new Set<string>();
      const to = normalizeNonZeroAddress(target.to);
      if (to && !this.directAddresses.has(to)) {
        candidates.add(to);
      }
      if (Array.isArray(target.delegates)) {
        for (const d of target.delegates) {
          const delAddr = normalizeNonZeroAddress(d);
          if (delAddr && !this.directAddresses.has(delAddr)) {
            candidates.add(delAddr);
          }
        }
      }

      for (const caller of candidates) {
        const added = this.upsertInternal(caller, input.blockNumber, 1, true);
        recordedCallers++;
        if (added) {
          this.learnedNewCount++;
          newCallers++;
        }
        this.dirty = true;
      }
    }

    if (this.dirty && this.persistPath) {
      const now = Date.now();
      if (
        (newCallers > 0 && this.persistMinIntervalMs === 0) ||
        now - this.lastPersistAtMs >= this.persistMinIntervalMs
      ) {
        this.flush();
      }
    }

    return {
      matchedTxHashes: hitTxHashes.size,
      recordedCallers,
      newCallers,
    };
  }

  flush(): boolean {
    if (!this.persistPath || !this.dirty) return false;
    try {
      const dir = dirname(this.persistPath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.persistPath}.tmp.${process.pid}.${Date.now()}`;
      const doc: IndirectCallerPersistedDocument = {
        schemaVersion: 1,
        maxEntries: this.maxEntries,
        updatedAt: new Date().toISOString(),
        entries: [...this.entries.values()],
      };
      writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, this.persistPath);
      this.dirty = false;
      this.lastPersistAtMs = Date.now();
      this.persistWriteCount++;
      return true;
    } catch {
      return false;
    }
  }

  metrics(): Record<string, number | null> {
    return {
      count: this.entries.size,
      maxEntries: this.maxEntries,
      seededCount: this.seededCount,
      learnedNewCount: this.learnedNewCount,
      evictionCount: this.evictionCount,
      blockObservations: this.blockObservations,
      triggerLogHits: this.triggerLogHits,
      persistWriteCount: this.persistWriteCount,
      lastObservedBlock: this.lastObservedBlock,
    };
  }
}

export interface IndirectCallerPersistedDocument {
  readonly schemaVersion: 1;
  readonly maxEntries: number;
  readonly updatedAt: string;
  readonly entries: readonly IndirectCallerEntry[];
}

/**
 * Builds the data-driven admission prefilter address set from the shared touch resolver
 * (`StrictProductionRuntimeRoot` / `SqlPoolLegResolver`), claim registry dependencies,
 * declared canonical intake targets, and force-included routers.
 */
export function buildPublicMempoolTouchAddressSet(input: PublicMempoolTouchAddressSetInput): {
  readonly addresses: ReadonlySet<string>;
  readonly learnTriggerAddresses: ReadonlySet<string>;
  readonly breakdown: PublicMempoolTouchAddressBreakdown;
} {
  const poolAndDep = new Set<string>();
  const addPool = (raw: string): void => {
    const norm = normalizeNonZeroAddress(raw);
    if (norm) poolAndDep.add(norm);
  };
  if (input.runtimeRoot) {
    for (const addr of input.runtimeRoot.blockTouchedDependencyAddresses()) addPool(addr);
  }
  if (input.poolLegResolver) {
    for (const addr of input.poolLegResolver.primaryIndex.addresses) addPool(addr);
    for (const addr of input.poolLegResolver.extraIndex?.addresses ?? []) addPool(addr);
  }

  const claimDeps = new Set<string>();
  if (input.claimRegistry) {
    for (const t of input.claimRegistry.targets) {
      const norm = normalizeNonZeroAddress(t.target);
      if (norm) claimDeps.add(norm);
    }
    for (const addr of input.claimRegistry.dependencyAddresses()) {
      const norm = normalizeNonZeroAddress(addr);
      if (norm) claimDeps.add(norm);
    }
  }

  const intakeTargets = new Set<string>();
  const rawIntake =
    input.canonicalIntakeTargets ?? PRODUCTION_STRICT_FAMILY_DECLARATIONS.canonicalIntakeTargets;
  for (const addr of rawIntake) {
    const norm = normalizeNonZeroAddress(addr);
    if (norm) intakeTargets.add(norm);
  }

  const routerSet = new Set<string>();
  const rawRouters =
    input.forceIncludeRouters ??
    loadForceIncludeRouters(input.forceIncludeRoutersPath ?? defaultForceIncludeRoutersPath());
  for (const addr of rawRouters) {
    const norm = normalizeNonZeroAddress(addr);
    if (norm) routerSet.add(norm);
  }

  const extraSet = new Set<string>();
  if (input.additionalAddresses) {
    for (const addr of input.additionalAddresses) {
      const norm = normalizeNonZeroAddress(addr);
      if (norm) extraSet.add(norm);
    }
  }

  const learnTriggerAddresses = new Set<string>([
    ...poolAndDep,
    ...claimDeps,
    ...extraSet,
  ]);
  learnTriggerAddresses.delete(WETH_MAINNET_LOWER);

  const addresses = new Set<string>([
    ...poolAndDep,
    ...claimDeps,
    ...intakeTargets,
    ...routerSet,
    ...extraSet,
  ]);

  return {
    addresses,
    learnTriggerAddresses,
    breakdown: Object.freeze({
      total: addresses.size,
      poolAndDependencyCount: poolAndDep.size,
      claimDependencyCount: claimDeps.size,
      canonicalIntakeCount: intakeTargets.size,
      forceIncludeRouterCount: routerSet.size,
      additionalCount: extraSet.size,
    }),
  };
}

/**
 * Cheap zero-RPC admission prefilter applied before any simulation or queue entry.
 * Tier 1 (`direct`): `to` or EIP-7702 delegate matches a known graph/claim touch address or declared router/intake target.
 * Tier 2 (`learned`): `to` or EIP-7702 delegate matches a data-driven indirect caller learned from mined blocks or Parquet seed.
 */
export class PublicMempoolAdmissionFilter {
  readonly touchAddresses: ReadonlySet<string>;
  readonly breakdown: PublicMempoolTouchAddressBreakdown;
  readonly indirectCallerTracker?: IndirectCallerTracker;

  public admittedCount = 0;
  public admittedByDirectCount = 0;
  public admittedByLearnedCount = 0;
  public droppedCount = 0;
  public admittedByToCount = 0;
  public admittedByDelegateCount = 0;
  public droppedNoTargetCount = 0;
  public droppedUnmatchedAddressCount = 0;

  constructor(
    input:
      | PublicMempoolTouchAddressSetInput
      | {
          readonly addresses: ReadonlySet<string>;
          readonly breakdown?: PublicMempoolTouchAddressBreakdown;
          readonly indirectCallerTracker?: IndirectCallerTracker;
        },
  ) {
    this.indirectCallerTracker = input.indirectCallerTracker;
    if ("addresses" in input) {
      this.touchAddresses = new Set([...input.addresses].map((a) => a.toLowerCase()));
      this.breakdown = input.breakdown ?? Object.freeze({
        total: this.touchAddresses.size,
        poolAndDependencyCount: 0,
        claimDependencyCount: 0,
        canonicalIntakeCount: 0,
        forceIncludeRouterCount: 0,
        additionalCount: this.touchAddresses.size,
      });
    } else {
      const built = buildPublicMempoolTouchAddressSet(input);
      this.touchAddresses = built.addresses;
      this.breakdown = built.breakdown;
    }
  }

  check(
    tx: Pick<BackrunPendingTxEvent, "to" | "authorizationList">,
  ): PublicMempoolAdmissionDecision {
    const to = normalizeNonZeroAddress(tx.to);
    if (to && this.touchAddresses.has(to)) {
      return { admitted: true, tier: "direct", reason: "to", matchedAddress: to };
    }
    const auths = tx.authorizationList;
    if (Array.isArray(auths)) {
      for (const auth of auths) {
        const delegate = normalizeNonZeroAddress(auth?.address);
        if (delegate && this.touchAddresses.has(delegate)) {
          return { admitted: true, tier: "direct", reason: "eip7702_delegate", matchedAddress: delegate };
        }
      }
    }
    if (this.indirectCallerTracker) {
      if (to && this.indirectCallerTracker.has(to)) {
        return { admitted: true, tier: "learned", reason: "learned_to", matchedAddress: to };
      }
      if (Array.isArray(auths)) {
        for (const auth of auths) {
          const delegate = normalizeNonZeroAddress(auth?.address);
          if (delegate && this.indirectCallerTracker.has(delegate)) {
            return {
              admitted: true,
              tier: "learned",
              reason: "learned_eip7702_delegate",
              matchedAddress: delegate,
            };
          }
        }
      }
    }
    if (!to && (!Array.isArray(auths) || auths.length === 0)) {
      return { admitted: false, reason: "no_target" };
    }
    return { admitted: false, reason: "unmatched_address" };
  }

  evaluate(
    tx: Pick<BackrunPendingTxEvent, "to" | "authorizationList">,
  ): PublicMempoolAdmissionDecision {
    const decision = this.check(tx);
    if (decision.admitted) {
      this.admittedCount++;
      if (decision.tier === "direct") this.admittedByDirectCount++;
      else this.admittedByLearnedCount++;
      if (decision.reason === "to" || decision.reason === "learned_to") this.admittedByToCount++;
      else this.admittedByDelegateCount++;
    } else {
      this.droppedCount++;
      if (decision.reason === "no_target") this.droppedNoTargetCount++;
      else this.droppedUnmatchedAddressCount++;
    }
    return decision;
  }

  metrics(): Record<string, number> {
    return {
      touchAddressCount: this.touchAddresses.size,
      poolAndDependencyCount: this.breakdown.poolAndDependencyCount,
      claimDependencyCount: this.breakdown.claimDependencyCount,
      canonicalIntakeCount: this.breakdown.canonicalIntakeCount,
      forceIncludeRouterCount: this.breakdown.forceIncludeRouterCount,
      learnedCallerCount: this.indirectCallerTracker?.size ?? 0,
      seededCallerCount: this.indirectCallerTracker?.seededCount ?? 0,
      admittedCount: this.admittedCount,
      admittedByDirectCount: this.admittedByDirectCount,
      admittedByLearnedCount: this.admittedByLearnedCount,
      droppedCount: this.droppedCount,
      admittedByToCount: this.admittedByToCount,
      admittedByDelegateCount: this.admittedByDelegateCount,
      droppedNoTargetCount: this.droppedNoTargetCount,
      droppedUnmatchedAddressCount: this.droppedUnmatchedAddressCount,
    };
  }
}

export function isRpcTxMined(raw: Record<string, unknown>): boolean {
  return raw.blockNumber != null || raw.blockHash != null;
}

function normalizeAccessList(raw: unknown): readonly Eip2930AccessListEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Eip2930AccessListEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.address !== "string" || !ADDRESS_RE.test(rec.address)) continue;
    const storageKeys = Array.isArray(rec.storageKeys)
      ? rec.storageKeys.filter((k): k is string => typeof k === "string" && HASH_RE.test(k)).map((k) => k.toLowerCase())
      : [];
    out.push({ address: rec.address.toLowerCase(), storageKeys });
  }
  return out;
}

function normalizeAuthorizationList(raw: unknown): readonly Eip7702Authorization[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Eip7702Authorization[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.address !== "string" ||
      !ADDRESS_RE.test(rec.address) ||
      typeof rec.r !== "string" ||
      typeof rec.s !== "string"
    ) {
      continue;
    }
    const chainId = typeof rec.chainId === "string" ? rec.chainId : "0x0";
    const nonce = typeof rec.nonce === "string" ? rec.nonce : "0x0";
    out.push({
      chainId,
      address: rec.address.toLowerCase(),
      nonce,
      ...(typeof rec.yParity === "string" ? { yParity: rec.yParity } : {}),
      ...(typeof rec.v === "string" ? { v: rec.v } : {}),
      r: rec.r.toLowerCase(),
      s: rec.s.toLowerCase(),
    });
  }
  return out;
}

function normalizeSignature(raw: Record<string, unknown>): TxSignatureFields | undefined {
  const sigObj =
    raw.signature && typeof raw.signature === "object"
      ? (raw.signature as Record<string, unknown>)
      : raw;
  const r = typeof sigObj.r === "string" ? sigObj.r.toLowerCase() : undefined;
  const s = typeof sigObj.s === "string" ? sigObj.s.toLowerCase() : undefined;
  if (!r || !s || !/^0x[0-9a-f]+$/.test(r) || !/^0x[0-9a-f]+$/.test(s)) {
    return undefined;
  }
  const v = typeof sigObj.v === "string" ? sigObj.v.toLowerCase() : undefined;
  const yParity = typeof sigObj.yParity === "string" ? sigObj.yParity.toLowerCase() : undefined;
  if (v === undefined && yParity === undefined) return undefined;
  return {
    r,
    s,
    ...(v !== undefined ? { v } : {}),
    ...(yParity !== undefined ? { yParity } : {}),
  };
}

/**
 * Normalizes a JSON-RPC pending transaction object (`newPendingTransactions` full tx
 * or `eth_getTransactionByHash` result) into a `BackrunPendingTxEvent` retaining
 * all fields required to reconstruct the exact signed transaction bytes.
 */
export function normalizePublicPendingTx(
  raw: Record<string, unknown>,
  receivedAtMs = Date.now(),
): BackrunPendingTxEvent | null {
  const hash = typeof raw.hash === "string" ? raw.hash.toLowerCase() : "";
  const from = typeof raw.from === "string" ? raw.from.toLowerCase() : "";
  if (!HASH_RE.test(hash) || !ADDRESS_RE.test(from)) return null;

  const to = typeof raw.to === "string" && ADDRESS_RE.test(raw.to) ? raw.to.toLowerCase() : null;
  const data =
    typeof raw.input === "string"
      ? raw.input.toLowerCase()
      : typeof raw.data === "string"
        ? raw.data.toLowerCase()
        : "0x";
  const value = typeof raw.value === "string" ? raw.value : "0x0";
  const gas = typeof raw.gas === "string" ? raw.gas : "0x0";
  const nonce = typeof raw.nonce === "string" ? raw.nonce : "0x0";

  const accessList = normalizeAccessList(raw.accessList);
  const authorizationList = normalizeAuthorizationList(raw.authorizationList);
  const blobVersionedHashes =
    Array.isArray(raw.blobVersionedHashes) && raw.blobVersionedHashes.length > 0
      ? raw.blobVersionedHashes
          .filter((h): h is string => typeof h === "string" && HASH_RE.test(h))
          .map((h) => h.toLowerCase())
      : undefined;
  const signature = normalizeSignature(raw);
  const rawSignedTx =
    typeof raw.raw === "string" && /^0x[0-9a-fA-F]{10,}$/.test(raw.raw)
      ? raw.raw.toLowerCase()
      : undefined;

  return {
    source: "public-mempool",
    receivedAtMs,
    hash,
    from,
    to,
    data,
    value,
    gas,
    nonce,
    ...(typeof raw.maxFeePerGas === "string" ? { maxFeePerGas: raw.maxFeePerGas } : {}),
    ...(typeof raw.maxPriorityFeePerGas === "string"
      ? { maxPriorityFeePerGas: raw.maxPriorityFeePerGas }
      : {}),
    ...(typeof raw.gasPrice === "string" ? { gasPrice: raw.gasPrice } : {}),
    ...(typeof raw.type === "string" ? { type: raw.type } : {}),
    ...(typeof raw.chainId === "string" ? { chainId: raw.chainId } : {}),
    ...(accessList ? { accessList } : {}),
    ...(authorizationList ? { authorizationList } : {}),
    ...(blobVersionedHashes && blobVersionedHashes.length > 0 ? { blobVersionedHashes } : {}),
    ...(typeof raw.maxFeePerBlobGas === "string" ? { maxFeePerBlobGas: raw.maxFeePerBlobGas } : {}),
    ...(signature ? { signature } : {}),
    ...(rawSignedTx ? { rawSignedTx } : {}),
  };
}

/**
 * Re-serializes a normalized `BackrunPendingTxEvent` back into its signed RLP/EIP-2718
 * transaction hex and verifies `keccak256(serialized) === ev.hash`.
 * Supports Type 0 (legacy + EIP-155), Type 1 (EIP-2930), Type 2 (EIP-1559),
 * Type 3 (EIP-4844), and Type 4 (EIP-7702).
 */
export function serializeBackrunTxToRawHex(ev: BackrunPendingTxEvent): string | null {
  if (ev.rawSignedTx && /^0x[0-9a-fA-F]{10,}$/.test(ev.rawSignedTx)) {
    try {
      if (ethers.keccak256(ev.rawSignedTx).toLowerCase() === ev.hash.toLowerCase()) {
        return ev.rawSignedTx.toLowerCase();
      }
    } catch {
      // Fall through to structured reconstruction.
    }
  }
  if (!ev.signature) return null;
  try {
    const r = padHex32(ev.signature.r);
    const s = padHex32(ev.signature.s);
    const explicitType = ev.type !== undefined ? parseHexQuantity(ev.type) : null;
    const txType =
      explicitType !== null
        ? Number(explicitType)
        : ev.authorizationList && ev.authorizationList.length > 0
          ? 4
          : ev.blobVersionedHashes && ev.blobVersionedHashes.length > 0
            ? 3
            : ev.maxFeePerGas !== undefined
              ? 2
              : ev.accessList !== undefined
                ? 1
                : 0;

    let chainId = parseHexQuantity(ev.chainId) ?? 1n;
    let signature: ethers.SignatureLike;

    const toYParity = (n: bigint): 0 | 1 => ((n & 1n) === 1n ? 1 : 0);

    if (txType === 0) {
      const vBig = parseHexQuantity(ev.signature.v);
      const yBig = parseHexQuantity(ev.signature.yParity);
      if (vBig !== null) {
        if (vBig === 27n || vBig === 28n) {
          chainId = 0n;
          signature = { r, s, v: Number(vBig) };
        } else if (vBig >= 35n) {
          chainId = (vBig - 35n) / 2n;
          signature = { r, s, v: Number(vBig) };
        } else {
          signature = { r, s, yParity: toYParity(vBig) };
        }
      } else if (yBig !== null) {
        signature = { r, s, yParity: toYParity(yBig) };
      } else {
        return null;
      }
    } else {
      const yBig = parseHexQuantity(ev.signature.yParity);
      const vBig = parseHexQuantity(ev.signature.v);
      let yParity: 0 | 1;
      if (yBig !== null) {
        yParity = toYParity(yBig);
      } else if (vBig !== null) {
        yParity = vBig >= 27n ? toYParity(vBig - 27n) : toYParity(vBig);
      } else {
        return null;
      }
      signature = { r, s, yParity };
    }

    const nonceBig = parseHexQuantity(ev.nonce);
    const gasBig = parseHexQuantity(ev.gas);
    const valueBig = parseHexQuantity(ev.value) ?? 0n;
    if (nonceBig === null || gasBig === null) return null;

    const txLike: ethers.TransactionLike = {
      type: txType,
      chainId,
      nonce: Number(nonceBig),
      to: ev.to,
      value: valueBig,
      gasLimit: gasBig,
      data: ev.data || "0x",
      signature,
    };

    if (txType === 0 || txType === 1) {
      const gasPrice = parseHexQuantity(ev.gasPrice);
      if (gasPrice === null) return null;
      txLike.gasPrice = gasPrice;
    } else {
      const maxFee = parseHexQuantity(ev.maxFeePerGas);
      const maxPrio = parseHexQuantity(ev.maxPriorityFeePerGas) ?? 0n;
      if (maxFee === null) return null;
      txLike.maxFeePerGas = maxFee;
      txLike.maxPriorityFeePerGas = maxPrio;
    }

    if (txType >= 1 && ev.accessList) {
      txLike.accessList = ev.accessList.map((entry) => ({
        address: entry.address,
        storageKeys: [...entry.storageKeys],
      }));
    }

    if (txType === 3) {
      const maxBlobFee = parseHexQuantity(ev.maxFeePerBlobGas);
      if (maxBlobFee === null || !ev.blobVersionedHashes?.length) return null;
      txLike.maxFeePerBlobGas = maxBlobFee;
      txLike.blobVersionedHashes = [...ev.blobVersionedHashes];
    }

    if (txType === 4) {
      if (!ev.authorizationList?.length) return null;
      txLike.authorizationList = ev.authorizationList.map((auth) => {
        const authChain = parseHexQuantity(auth.chainId);
        const authNonce = parseHexQuantity(auth.nonce);
        if (authChain === null || authNonce === null) {
          throw new Error("invalid authorization entry");
        }
        const ay = parseHexQuantity(auth.yParity);
        const av = parseHexQuantity(auth.v);
        const yParity: 0 | 1 =
          ay !== null
            ? toYParity(ay)
            : av !== null
              ? (av >= 27n ? toYParity(av - 27n) : toYParity(av))
              : 0;
        return {
          chainId: authChain,
          address: auth.address,
          nonce: authNonce,
          signature: ethers.Signature.from({
            r: padHex32(auth.r),
            s: padHex32(auth.s),
            yParity,
          }),
        };
      });
    }

    const built = ethers.Transaction.from(txLike);
    if (!built.hash || built.hash.toLowerCase() !== ev.hash.toLowerCase()) {
      return null;
    }
    return built.serialized.toLowerCase();
  } catch {
    return null;
  }
}

export type PublicMempoolFullTxMode = "auto" | "alchemy" | "standard";
export type PublicMempoolActiveSubscriptionMode = "alchemy_full" | "standard_full" | "hash_only";

export interface PublicMempoolWsCollectorOptions {
  readonly wsUrl: string;
  readonly httpRpcUrl?: string;
  readonly admissionFilter?: PublicMempoolAdmissionFilter;
  readonly subscribeFullTx?: boolean;
  /** Full-tx WS subscription strategy when `subscribeFullTx` is true (default `"auto"`). */
  readonly fullTxSubscriptionMode?: PublicMempoolFullTxMode;
  readonly fetchRawOnAdmit?: boolean;
  readonly requireRawSignedTx?: boolean;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly fetchBatchSize?: number;
  readonly fetchBatchDelayMs?: number;
  readonly maxFetchQueueSize?: number;
  readonly maxDispatchQueueSize?: number;
  readonly maxSeenHashes?: number;
  readonly onOrderflowObserved?: (ev: ObservedTxJournalEvent) => void;
  readonly onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

interface PendingRpcCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Thin public-mempool WS orderflow source implementing `BackrunCollector`.
 *
 * Subscribes to `eth_subscribe("newPendingTransactions", true)` with automatic fallback to
 * hash-only `newPendingTransactions` + micro-batched `eth_getTransactionByHash`.
 * Reconnects with exponential backoff, deduplicates, drops stale (mined / used-nonce) txs,
 * enforces bounded drop-oldest queues, and runs the cheap data-driven admission prefilter
 * before dispatching into the shared `BackrunVictimRuntime`.
 */
export class PublicMempoolWsCollector implements BackrunCollector {
  readonly name = "public-mempool-ws";
  readonly wsUrl: string;
  readonly safeUrlLabel: string;

  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private fetchBatchTimer: ReturnType<typeof setTimeout> | null = null;
  private dispatchScheduled = false;
  private dispatchPaused = false;
  private attempt = 0;
  private nextRpcId = 1;
  private subscriptionId: string | null = null;
  private activeSubscriptionMode: PublicMempoolActiveSubscriptionMode | null = null;
  private hashOnlyStreakOnStandardFull = 0;
  private silentUpgradeAttemptedOnConn = false;
  private silentUpgradeInFlight = false;

  private readonly handlers = new Set<(tx: BackrunPendingTxEvent) => void>();
  private readonly pendingRpc = new Map<number, PendingRpcCall>();
  private readonly seenHashes = new Set<string>();
  private readonly minedHashes = new Set<string>();
  private readonly senderMinNonce = new Map<string, bigint>();
  private readonly senderPending = new Map<string, Map<bigint, BackrunPendingTxEvent>>();
  private readonly fetchHashQueue: string[] = [];
  private readonly dispatchQueue: BackrunPendingTxEvent[] = [];
  private revertCacheBlock = -1;
  private readonly revertCacheKeys = new Set<string>();
  private fetchInFlight = false;

  private readonly maxSeenHashes: number;
  private readonly maxFetchQueueSize: number;
  private readonly maxDispatchQueueSize: number;
  private readonly fetchBatchSize: number;
  private readonly fetchBatchDelayMs: number;
  private readonly subscribeFullTx: boolean;
  private readonly fullTxSubscriptionMode: PublicMempoolFullTxMode;
  private readonly fetchRawOnAdmit: boolean;
  private readonly requireRawSignedTx: boolean;

  // Telemetry counters
  public framesReceived = 0;
  public hashNotificationsReceived = 0;
  public fullTxNotificationsReceived = 0;
  public fullTxUpgrades = 0;
  public txEventsReceived = 0;
  public duplicateDropped = 0;
  public staleMinedDropped = 0;
  public staleNonceDropped = 0;
  public missingTxDropped = 0;
  public rawSerializeFailedDropped = 0;
  public fetchQueueDroppedOldest = 0;
  public queueDroppedOldest = 0;
  public admittedDispatched = 0;
  public revertCacheHits = 0;
  public reconnectCount = 0;
  public rpcFetchBatches = 0;
  public rpcFetchErrors = 0;

  constructor(private readonly opts: PublicMempoolWsCollectorOptions) {
    assertPublicMempoolWsUrl(opts.wsUrl);
    this.wsUrl = opts.wsUrl;
    this.safeUrlLabel = safeWsLabel(opts.wsUrl);
    this.maxSeenHashes = Math.max(256, opts.maxSeenHashes ?? MAX_SEEN_HASHES_DEFAULT);
    this.maxFetchQueueSize = Math.max(1, opts.maxFetchQueueSize ?? DEFAULT_MAX_FETCH_QUEUE_SIZE);
    this.maxDispatchQueueSize = Math.max(1, opts.maxDispatchQueueSize ?? DEFAULT_MAX_DISPATCH_QUEUE_SIZE);
    this.fetchBatchSize = Math.max(1, opts.fetchBatchSize ?? DEFAULT_FETCH_BATCH_SIZE);
    this.fetchBatchDelayMs = Math.max(0, opts.fetchBatchDelayMs ?? DEFAULT_FETCH_BATCH_DELAY_MS);
    this.subscribeFullTx = opts.subscribeFullTx ?? true;
    this.fullTxSubscriptionMode = opts.fullTxSubscriptionMode ?? "auto";
    this.fetchRawOnAdmit = opts.fetchRawOnAdmit ?? true;
    this.requireRawSignedTx = opts.requireRawSignedTx ?? false;
  }

  private log(level: "info" | "warn" | "error", msg: string): void {
    const clean = scrubBackrunSecrets(msg, {
      rpcUrl: this.wsUrl,
      ...(this.opts.httpRpcUrl ? { apiKey: this.opts.httpRpcUrl } : {}),
    });
    if (this.opts.onLog) {
      this.opts.onLog(level, clean);
      return;
    }
    const line = `[orderflow/public-mempool-ws] ${clean}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  onPendingTx(handler: (tx: BackrunPendingTxEvent) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.subscriptionId !== null;
  }

  getSubscriptionId(): string | null {
    return this.subscriptionId;
  }

  getSubscriptionMode(): PublicMempoolActiveSubscriptionMode | null {
    return this.activeSubscriptionMode;
  }

  recordBlockRevert(blockNumber: number, tx: Pick<BackrunPendingTxEvent, "to" | "data">): void {
    if (!tx.to || !tx.data || tx.data === "0x") return;
    if (blockNumber !== this.revertCacheBlock) {
      this.revertCacheBlock = blockNumber;
      this.revertCacheKeys.clear();
    }
    if (this.revertCacheKeys.size >= MAX_REVERT_CACHE_PER_BLOCK) {
      this.revertCacheKeys.clear();
    }
    this.revertCacheKeys.add(revertCacheKey(tx.to, tx.data));
  }

  isKnownBlockRevert(blockNumber: number, tx: Pick<BackrunPendingTxEvent, "to" | "data">): boolean {
    if (!tx.to || !tx.data || tx.data === "0x") return false;
    if (blockNumber !== this.revertCacheBlock) return false;
    const hit = this.revertCacheKeys.has(revertCacheKey(tx.to, tx.data));
    if (hit) this.revertCacheHits++;
    return hit;
  }

  getPendingSenderTx(from: string, nonce: bigint): BackrunPendingTxEvent | undefined {
    return this.senderPending.get(from.toLowerCase())?.get(nonce);
  }

  pruneSenderNoncesBelow(from: string, onChainNonce: bigint): void {
    const low = from.toLowerCase();
    const prevMin = this.senderMinNonce.get(low);
    if (prevMin === undefined || onChainNonce > prevMin) {
      if (this.senderMinNonce.size >= MAX_SENDER_CACHE && !this.senderMinNonce.has(low)) {
        const oldestKey = this.senderMinNonce.keys().next().value;
        if (oldestKey !== undefined) this.senderMinNonce.delete(oldestKey);
      }
      this.senderMinNonce.set(low, onChainNonce);
    }
    const map = this.senderPending.get(low);
    if (!map) return;
    for (const nonce of [...map.keys()]) {
      if (nonce < onChainNonce) map.delete(nonce);
    }
    if (map.size === 0) this.senderPending.delete(low);
  }

  markMinedTxHashes(hashes: Iterable<string>): void {
    for (const h of hashes) {
      if (typeof h === "string" && HASH_RE.test(h)) {
        addBoundedFifoSet(this.minedHashes, h.toLowerCase(), MAX_MINED_HASHES);
      }
    }
  }

  /** Pause dispatch draining (useful in tests verifying bounded drop-oldest queue behavior). */
  setDispatchPaused(paused: boolean): void {
    this.dispatchPaused = paused;
    if (!paused && this.dispatchQueue.length > 0) {
      this.scheduleDispatchDrain();
    }
  }

  async flushDispatchQueue(): Promise<void> {
    this.drainDispatchQueue();
  }

  metrics(): Record<string, unknown> {
    return {
      wsConnected: this.isConnected(),
      subscriptionId: this.subscriptionId,
      subscriptionMode: this.activeSubscriptionMode,
      fullTxUpgrades: this.fullTxUpgrades,
      framesReceived: this.framesReceived,
      hashNotificationsReceived: this.hashNotificationsReceived,
      fullTxNotificationsReceived: this.fullTxNotificationsReceived,
      txEventsReceived: this.txEventsReceived,
      admittedDispatched: this.admittedDispatched,
      duplicateDropped: this.duplicateDropped,
      staleMinedDropped: this.staleMinedDropped,
      staleNonceDropped: this.staleNonceDropped,
      missingTxDropped: this.missingTxDropped,
      rawSerializeFailedDropped: this.rawSerializeFailedDropped,
      fetchQueueDepth: this.fetchHashQueue.length,
      fetchQueueDroppedOldest: this.fetchQueueDroppedOldest,
      dispatchQueueDepth: this.dispatchQueue.length,
      queueDroppedOldest: this.queueDroppedOldest,
      reconnectCount: this.reconnectCount,
      rpcFetchBatches: this.rpcFetchBatches,
      rpcFetchErrors: this.rpcFetchErrors,
      ...(this.opts.admissionFilter ? { admission: this.opts.admissionFilter.metrics() } : {}),
    };
  }

  private startInFlight: Promise<void> | null = null;

  async start(): Promise<void> {
    if (this.startInFlight) return this.startInFlight;
    if (!this.stopped && (this.ws !== null || this.reconnectTimer !== null)) return;
    this.stopped = false;
    const p = this.connectOnce(true).finally(() => {
      if (this.startInFlight === p) this.startInFlight = null;
    });
    this.startInFlight = p;
    await p;
  }

  private async connectOnce(awaitInitialAck: boolean): Promise<void> {
    if (this.stopped) return;
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    this.subscriptionId = null;
    this.activeSubscriptionMode = null;
    this.hashOnlyStreakOnStandardFull = 0;
    this.silentUpgradeAttemptedOnConn = false;
    this.silentUpgradeInFlight = false;

    let resolveInitial: (() => void) | undefined;
    let rejectInitial: ((err: Error) => void) | undefined;
    const initialPromise = awaitInitialAck
      ? new Promise<void>((res, rej) => {
          resolveInitial = res;
          rejectInitial = rej;
        })
      : Promise.resolve();

    const subscribeWithParams = async (params: unknown[]): Promise<string> => {
      const subId = this.nextRpcId++;
      const promise = this.registerPendingRpc(subId, this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: subId,
          method: "eth_subscribe",
          params,
        }),
      );
      recordAlchemyWsEvent("eth_subscribe", this.wsUrl);
      const res = await promise;
      if (typeof res !== "string" || res.length === 0) {
        throw new Error("public mempool eth_subscribe returned invalid subscription id");
      }
      return res;
    };

    const unsubscribeQuietly = (subId: string): void => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const rpcId = this.nextRpcId++;
      try {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId,
            method: "eth_unsubscribe",
            params: [subId],
          }),
        );
      } catch {
        // Ignore best-effort unsubscribe failures.
      }
    };

    const probeSilentHashOnlyUpgrade = async (): Promise<void> => {
      const oldSubId = this.subscriptionId;
      if (!oldSubId || this.ws !== ws || this.stopped) return;
      this.silentUpgradeAttemptedOnConn = true;
      this.silentUpgradeInFlight = true;
      this.log(
        "warn",
        "newPendingTransactions(true) pushed hash-only strings; probing alchemy_pendingTransactions for full-tx push",
      );
      try {
        const newSubId = await subscribeWithParams(["alchemy_pendingTransactions"]);
        if (this.ws !== ws || this.stopped) {
          unsubscribeQuietly(newSubId);
          return;
        }
        this.subscriptionId = newSubId;
        this.activeSubscriptionMode = "alchemy_full";
        this.fullTxUpgrades++;
        unsubscribeQuietly(oldSubId);
        this.log("info", `upgraded ${this.safeUrlLabel} to alchemy_pendingTransactions full-tx subId=${newSubId}`);
      } catch (err) {
        if (this.ws === ws && !this.stopped) {
          this.activeSubscriptionMode = "hash_only";
        }
        const msg = err instanceof Error ? err.message : String(err);
        this.log("warn", `alchemy_pendingTransactions upgrade failed (${msg}); staying on hash-only`);
      } finally {
        this.silentUpgradeInFlight = false;
      }
    };

    const clearHandshakeTimeout = armPreOpenHandshakeTimeout({
      ws,
      isCurrent: () => this.ws === ws,
      timeoutMs: this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
      onTimeout: () => {
        if (rejectInitial) {
          const rej = rejectInitial;
          rejectInitial = undefined;
          rej(new Error("Public mempool WS handshake timeout"));
        }
        try {
          ws.close();
        } catch {
          // Ignore: close/reconnect path handles teardown.
        }
      },
    });

    ws.addEventListener("open", () => {
      clearHandshakeTimeout();
      this.attempt = 0;
      const runSub = async (): Promise<{ subId: string; mode: PublicMempoolActiveSubscriptionMode }> => {
        if (this.subscribeFullTx) {
          const preferAlchemy =
            this.fullTxSubscriptionMode === "alchemy" ||
            (this.fullTxSubscriptionMode === "auto" && isAlchemyWsEndpoint(this.wsUrl));
          if (preferAlchemy) {
            try {
              const subId = await subscribeWithParams(["alchemy_pendingTransactions"]);
              return { subId, mode: "alchemy_full" };
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              this.log("warn", `alchemy_pendingTransactions failed (${msg}); falling back to standard subscription`);
            }
          }
          try {
            const subId = await subscribeWithParams(["newPendingTransactions", true]);
            return { subId, mode: "standard_full" };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.log("warn", `full-tx pending subscription failed (${msg}); falling back to hash-only`);
          }
        }
        const subId = await subscribeWithParams(["newPendingTransactions"]);
        return { subId, mode: "hash_only" };
      };
      void runSub()
        .then(({ subId, mode }) => {
          this.subscriptionId = subId;
          this.activeSubscriptionMode = mode;
          this.log("info", `subscribed to ${this.safeUrlLabel} mode=${mode} subId=${subId}`);
          resolveInitial?.();
        })
        .catch((err) => {
          const safe = err instanceof Error ? err : new Error(String(err));
          this.log("error", `eth_subscribe failed: ${safe.message}`);
          rejectInitial?.(safe);
          try {
            ws.close();
          } catch {
            // Ignore.
          }
        });
    });

    ws.addEventListener("message", (evt) => {
      this.framesReceived++;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(evt.data));
      } catch {
        return;
      }
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === "object") {
            this.resolvePendingRpcMessage(item as Record<string, unknown>);
          }
        }
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      const msg = parsed as Record<string, unknown>;
      if (typeof msg.id === "number" && this.pendingRpc.has(msg.id)) {
        this.resolvePendingRpcMessage(msg);
        return;
      }
      if (msg.method === "eth_subscription" && msg.params && typeof msg.params === "object") {
        const subParams = msg.params as Record<string, unknown>;
        if (
          typeof subParams.subscription === "string" &&
          this.subscriptionId &&
          subParams.subscription !== this.subscriptionId
        ) {
          return;
        }
        const result = subParams.result;
        if (typeof result === "string") {
          this.handleIncomingHash(result);
          if (
            this.activeSubscriptionMode === "standard_full" &&
            this.fullTxSubscriptionMode === "auto" &&
            !this.silentUpgradeAttemptedOnConn &&
            !this.silentUpgradeInFlight
          ) {
            this.hashOnlyStreakOnStandardFull++;
            if (this.hashOnlyStreakOnStandardFull >= 3) {
              void probeSilentHashOnlyUpgrade();
            }
          }
        } else if (result && typeof result === "object") {
          this.hashOnlyStreakOnStandardFull = 0;
          this.fullTxNotificationsReceived++;
          void this.handleIncomingRawTxObject(result as Record<string, unknown>);
        }
      }
    });

    ws.addEventListener("error", () => {
      if (!this.stopped) {
        this.log("warn", `WebSocket error on ${this.safeUrlLabel}`);
      }
    });

    ws.addEventListener("close", (evt) => {
      clearHandshakeTimeout();
      if (this.ws === ws) this.ws = null;
      this.subscriptionId = null;
      this.failAllPendingRpc(new Error(`Public mempool WS closed code=${evt.code}`));
      if (rejectInitial) {
        const rej = rejectInitial;
        rejectInitial = undefined;
        rej(new Error(`Public mempool WS closed before subscribe ack code=${evt.code}`));
      }
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });

    await initialPromise;
    resolveInitial = undefined;
    rejectInitial = undefined;
  }

  private resolvePendingRpcMessage(msg: Record<string, unknown>): void {
    if (typeof msg.id !== "number") return;
    const pending = this.pendingRpc.get(msg.id);
    if (!pending) return;
    this.pendingRpc.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.error && typeof msg.error === "object") {
      const e = msg.error as { code?: unknown; message?: unknown };
      pending.reject(
        new Error(
          `Public mempool RPC error code=${String(e.code ?? "?")} msg=${scrubBackrunSecrets(String(e.message ?? "unknown"), { rpcUrl: this.wsUrl })}`,
        ),
      );
    } else {
      pending.resolve(msg.result);
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const base = this.opts.reconnectBaseMs ?? 500;
    const max = this.opts.reconnectMaxMs ?? 15_000;
    const delay = Math.min(max, base * Math.pow(2, Math.min(this.attempt, 6)));
    this.attempt++;
    this.reconnectCount++;
    this.log("warn", `reconnecting in ${delay}ms (attempt=${this.attempt})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce(false).catch((err) => {
        this.log("error", `reconnect failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, delay);
  }

  private registerPendingRpc(id: number, timeoutMs: number): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`Public mempool WS RPC timeout after ${timeoutMs}ms (id=${id})`));
      }, timeoutMs);
      this.pendingRpc.set(id, { resolve, reject, timer });
    });
  }

  private failAllPendingRpc(error: Error): void {
    for (const [id, pending] of this.pendingRpc) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pendingRpc.delete(id);
    }
  }

  private async postRpcBatch(
    requests: ReadonlyArray<{ readonly method: string; readonly params: readonly unknown[] }>,
  ): Promise<unknown[]> {
    if (requests.length === 0) return [];
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const timeoutMs = this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
      const ids = requests.map(() => this.nextRpcId++);
      const promises = ids.map((id) => this.registerPendingRpc(id, timeoutMs));
      const payload = requests.map((req, idx) => ({
        jsonrpc: "2.0",
        id: ids[idx]!,
        method: req.method,
        params: req.params,
      }));
      ws.send(JSON.stringify(payload));
      return Promise.all(promises);
    }
    if (this.opts.httpRpcUrl) {
      const payload = requests.map((req, idx) => ({
        jsonrpc: "2.0",
        id: idx + 1,
        method: req.method,
        params: req.params,
      }));
      const prepared = prepareGzipJsonRpcFetchInit(
        this.opts.httpRpcUrl,
        JSON.stringify(payload),
      );
      const res = await fetch(this.opts.httpRpcUrl, {
        method: "POST",
        headers: prepared.headers,
        body: prepared.body,
        signal: AbortSignal.timeout(this.opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP RPC ${res.status}`);
      const json = (await res.json()) as Array<{ id: number; result?: unknown; error?: { message?: string } }>;
      const byId = new Map(json.map((r) => [r.id, r]));
      return payload.map((p) => {
        const item = byId.get(p.id);
        if (!item) return null;
        if (item.error) throw new Error(item.error.message ?? "RPC error");
        return item.result;
      });
    }
    throw new Error("Public mempool WS is not connected");
  }

  private handleIncomingHash(rawHash: string): void {
    const hash = rawHash.toLowerCase();
    if (!HASH_RE.test(hash)) return;
    this.hashNotificationsReceived++;
    if (this.minedHashes.has(hash)) {
      this.staleMinedDropped++;
      return;
    }
    if (this.seenHashes.has(hash)) {
      this.duplicateDropped++;
      return;
    }
    addBoundedFifoSet(this.seenHashes, hash, this.maxSeenHashes);
    while (this.fetchHashQueue.length >= this.maxFetchQueueSize) {
      this.fetchHashQueue.shift();
      this.fetchQueueDroppedOldest++;
    }
    this.fetchHashQueue.push(hash);
    this.scheduleFetchFlush();
  }

  private scheduleFetchFlush(): void {
    if (this.stopped || this.fetchInFlight) return;
    if (this.fetchHashQueue.length >= this.fetchBatchSize) {
      if (this.fetchBatchTimer !== null) {
        clearTimeout(this.fetchBatchTimer);
        this.fetchBatchTimer = null;
      }
      void this.flushFetchQueue();
      return;
    }
    if (this.fetchBatchTimer === null) {
      this.fetchBatchTimer = setTimeout(() => {
        this.fetchBatchTimer = null;
        void this.flushFetchQueue();
      }, this.fetchBatchDelayMs);
    }
  }

  private async flushFetchQueue(): Promise<void> {
    if (this.stopped || this.fetchInFlight || this.fetchHashQueue.length === 0) return;
    this.fetchInFlight = true;
    try {
      while (!this.stopped && this.fetchHashQueue.length > 0 && (this.isConnected() || this.opts.httpRpcUrl)) {
        const batch = this.fetchHashQueue.splice(0, this.fetchBatchSize);
        this.rpcFetchBatches++;
        try {
          const results = await this.postRpcBatch(
            batch.map((hash) => ({ method: "eth_getTransactionByHash", params: [hash] })),
          );
          for (const res of results) {
            if (!res || typeof res !== "object") {
              this.missingTxDropped++;
              continue;
            }
            await this.handleIncomingRawTxObject(res as Record<string, unknown>, true);
          }
        } catch (err) {
          this.rpcFetchErrors++;
          this.log("warn", `eth_getTransactionByHash batch failed: ${err instanceof Error ? err.message : String(err)}`);
          break;
        }
      }
    } finally {
      this.fetchInFlight = false;
      if (!this.stopped && this.fetchHashQueue.length > 0 && this.isConnected()) {
        this.scheduleFetchFlush();
      }
    }
  }

  /**
   * Ingests a raw JSON-RPC tx object (from `eth_subscription`, batched `eth_getTransactionByHash`,
   * or unit tests). Applies dedupe, stale checks, sender cache indexing, cheap admission
   * prefilter, raw signed tx reconstruction/fallback, and bounded drop-oldest queueing.
   */
  async handleIncomingRawTxObject(
    raw: Record<string, unknown>,
    hashAlreadySeen = false,
  ): Promise<boolean> {
    const rawHash = typeof raw.hash === "string" ? raw.hash.toLowerCase() : "";
    if (!HASH_RE.test(rawHash)) return false;

    if (isRpcTxMined(raw) || this.minedHashes.has(rawHash)) {
      this.staleMinedDropped++;
      return false;
    }

    if (!hashAlreadySeen) {
      if (this.seenHashes.has(rawHash)) {
        this.duplicateDropped++;
        return false;
      }
      addBoundedFifoSet(this.seenHashes, rawHash, this.maxSeenHashes);
    }

    const ev = normalizePublicPendingTx(raw);
    if (!ev) return false;
    this.txEventsReceived++;

    const nonceBig = parseHexQuantity(ev.nonce);
    if (nonceBig !== null) {
      const minValidNonce = this.senderMinNonce.get(ev.from);
      if (minValidNonce !== undefined && nonceBig < minValidNonce) {
        this.staleNonceDropped++;
        return false;
      }

      if (this.senderPending.size >= MAX_SENDER_CACHE && !this.senderPending.has(ev.from)) {
        const oldestKey = this.senderPending.keys().next().value;
        if (oldestKey !== undefined) this.senderPending.delete(oldestKey);
      }
      let byNonce = this.senderPending.get(ev.from);
      if (!byNonce) {
        byNonce = new Map();
        this.senderPending.set(ev.from, byNonce);
      }
      byNonce.set(nonceBig, ev);
      if (byNonce.size > 16) {
        const oldestNonce = byNonce.keys().next().value;
        if (oldestNonce !== undefined) byNonce.delete(oldestNonce);
      }
    }

    if (this.opts.admissionFilter) {
      const decision = this.opts.admissionFilter.evaluate(ev);
      if (!decision.admitted) {
        this.opts.onOrderflowObserved?.({
          kind: "tx_filtered_drop",
          source: "public-mempool",
          dropReason: decision.reason === "no_target" ? "no_target" : "unmatched_address",
          txHash: ev.hash,
          seenAtMs: ev.receivedAtMs,
        });
        return false;
      }
    }

    let finalEv = ev;
    const serialized = serializeBackrunTxToRawHex(ev);
    if (serialized) {
      finalEv = { ...ev, rawSignedTx: serialized };
    } else if (this.fetchRawOnAdmit && (this.isConnected() || this.opts.httpRpcUrl)) {
      try {
        const [rawRes] = await this.postRpcBatch([
          { method: "eth_getRawTransactionByHash", params: [ev.hash] },
        ]);
        if (
          typeof rawRes === "string" &&
          /^0x[0-9a-fA-F]{10,}$/.test(rawRes) &&
          ethers.keccak256(rawRes).toLowerCase() === ev.hash.toLowerCase()
        ) {
          finalEv = { ...ev, rawSignedTx: rawRes.toLowerCase() };
        }
      } catch {
        // Ignore raw fetch error; handled by requireRawSignedTx below.
      }
    }

    if (this.requireRawSignedTx && !finalEv.rawSignedTx) {
      this.rawSerializeFailedDropped++;
      this.opts.onOrderflowObserved?.({
        kind: "tx_filtered_drop",
        source: "public-mempool",
        dropReason: "raw_serialize_failed",
        txHash: ev.hash,
        seenAtMs: ev.receivedAtMs,
      });
      return false;
    }

    this.enqueueForDispatch(finalEv);
    return true;
  }

  private enqueueForDispatch(ev: BackrunPendingTxEvent): void {
    while (this.dispatchQueue.length >= this.maxDispatchQueueSize) {
      const evicted = this.dispatchQueue.shift();
      this.queueDroppedOldest++;
      if (evicted) {
        this.opts.onOrderflowObserved?.({
          kind: "tx_filtered_drop",
          source: "public-mempool",
          dropReason: "queue_dropped",
          txHash: evicted.hash,
          seenAtMs: Date.now(),
        });
      }
    }
    this.dispatchQueue.push(ev);
    if (!this.dispatchPaused) {
      this.scheduleDispatchDrain();
    }
  }

  private scheduleDispatchDrain(): void {
    if (this.dispatchScheduled || this.stopped || this.dispatchPaused) return;
    this.dispatchScheduled = true;
    queueMicrotask(() => {
      this.dispatchScheduled = false;
      this.drainDispatchQueue();
    });
  }

  private drainDispatchQueue(): void {
    if (this.stopped || this.dispatchPaused) return;
    while (this.dispatchQueue.length > 0 && !this.stopped && !this.dispatchPaused) {
      const ev = this.dispatchQueue.shift()!;
      this.admittedDispatched++;
      this.opts.onOrderflowObserved?.({
        kind: "tx_admitted",
        source: "public-mempool",
        txHash: ev.hash,
        seenAtMs: ev.receivedAtMs,
      });
      for (const handler of this.handlers) {
        try {
          handler(ev);
        } catch (err) {
          this.log("error", `pendingTx handler threw: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.fetchBatchTimer !== null) {
      clearTimeout(this.fetchBatchTimer);
      this.fetchBatchTimer = null;
    }
    this.fetchHashQueue.length = 0;
    this.dispatchQueue.length = 0;
    this.failAllPendingRpc(new Error("PublicMempoolWsCollector stopped"));
    const ws = this.ws;
    this.ws = null;
    this.subscriptionId = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore.
      }
    }
  }
}
