import {
  computeStateDiffDigest,
  isPrecompileOrZeroAddress,
  sanitizeExternalStateOverrides,
  type SanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";
import { scrubBackrunSecrets } from "../backrun/types.js";

export const DEFAULT_BUILDER_STATE_STREAM_URL = "wss://us-rpc.bombora.build/ws/pamm_quote_stream_v2";
export const DEFAULT_STATE_STREAM_VENUE_TTL_MS = 24_000;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export interface BuilderStateStreamSnapshot {
  readonly streamName: string;
  readonly wsUrl: string;
  readonly seq: number;
  readonly receivedAtMs: number;
  readonly activeVenueCount: number;
  /** Pool addresses explicitly advertised by active venues (newly updated venues ordered first). */
  readonly pricedAddresses: readonly string[];
  /** Contract addresses modified in `mergedStateDiff` (newly updated venues ordered first). */
  readonly stateDiffAddresses: readonly string[];
  /** Slot-level deep-merged `stateDiff` across all active venues in THIS single builder stream. */
  readonly mergedStateDiff: SanitizedStateDiffOverrides;
  readonly stateDiffDigest: string;
  readonly slotCount: number;
}

export interface BuilderStateStreamWebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  close(): void;
}

export interface BuilderStateStreamSourceOptions {
  /** Single WS endpoint for this source instance (1 instance = 1 stream, zero cross-stream mixing). */
  readonly wsUrl?: string;
  readonly streamName?: string;
  /** Per-venue expiration window in milliseconds (default 24,000 ms = 2 slots). */
  readonly venueTtlMs?: number;
  /** Addresses that external stateDiff overrides must never touch (e.g. executor, owner). */
  readonly protectedAddresses?: readonly string[];
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly watchdogTimeoutMs?: number;
  readonly webSocketFactory?: (url: string) => BuilderStateStreamWebSocketLike;
  readonly onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

interface StoredVenueEntry {
  readonly venueKey: string;
  readonly pricedAddresses: readonly string[];
  readonly stateDiff: SanitizedStateDiffOverrides;
  readonly contentHash: string;
  readonly updatedAtMs: number;
}

/**
 * Converts builder stream timestamps in nanoseconds (19 digits, e.g. Bombora),
 * microseconds (16 digits), milliseconds (13 digits), or seconds (10 digits)
 * into epoch milliseconds. Never used for `blockOverrides.time` (which always uses `head.timestamp + 12`).
 */
export function normalizeStreamTimestampMs(raw: unknown, fallbackNowMs: number): number {
  if (typeof raw === "bigint") {
    if (raw <= 0n) return fallbackNowMs;
    if (raw >= 100_000_000_000_000_000n) return Number(raw / 1_000_000n);
    if (raw >= 100_000_000_000_000n) return Number(raw / 1_000n);
    if (raw >= 100_000_000_000n) return Number(raw);
    if (raw >= 1_000_000_000n) return Number(raw * 1_000n);
    return fallbackNowMs;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      return normalizeStreamTimestampMs(BigInt(trimmed), fallbackNowMs);
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return normalizeStreamTimestampMs(parsed, fallbackNowMs);
    }
    return fallbackNowMs;
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    if (raw >= 1e17) return Math.floor(raw / 1e6);
    if (raw >= 1e14) return Math.floor(raw / 1e3);
    if (raw >= 1e11) return Math.floor(raw);
    if (raw >= 1e9) return Math.floor(raw * 1e3);
    return fallbackNowMs;
  }
  return fallbackNowMs;
}

function deriveStreamName(wsUrl: string): string {
  try {
    const host = new URL(wsUrl).hostname.toLowerCase();
    if (host.includes("bombora")) return "bombora";
    if (host.includes("titan")) return "titan";
    if (host.includes("buildernet")) return "buildernet";
    if (host.includes("quasar")) return "quasar";
    if (host.includes("eureka")) return "eureka";
    return host.replace(/[^a-z0-9.-]/g, "_").slice(0, 40) || "builder-stream";
  } catch {
    return "builder-stream";
  }
}

function normalizePricedAddresses(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !ADDRESS_RE.test(item)) continue;
    const lower = item.toLowerCase();
    if (isPrecompileOrZeroAddress(lower)) continue;
    out.add(lower);
  }
  return Object.freeze([...out].sort());
}

function extractRawVenues(payload: unknown): readonly Record<string, unknown>[] {
  if (!payload || typeof payload !== "object") return [];
  if (Array.isArray(payload)) {
    return payload.filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v)));
  }
  const obj = payload as Record<string, unknown>;
  const list = Array.isArray(obj.venues)
    ? obj.venues
    : Array.isArray(obj.data)
      ? obj.data
      : obj.stateOverride || obj.stateOverrides
        ? [obj]
        : [];
  return list.filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v)));
}

/**
 * Single-stream builder PropAMM quote / `stateDiff` WebSocket source.
 *
 * Isolation & safety invariants:
 *   - 1 instance = 1 WS URL (physically prevents cross-builder state mixing).
 *   - All incoming overrides pass through `sanitizeExternalStateOverrides` (only `stateDiff` kept,
 *     63->64 hex slot left-padding, stripping `balance/nonce/code/state`, rejecting precompiles & protected addrs).
 *   - Within THIS single stream, venues are tracked per `venueKey` with TTL eviction and merged at
 *     **slot granularity** so multiple makers writing different slots on a shared oracle (e.g. `0xda7afeed`)
 *     never overwrite each other.
 */
export class BuilderStateStreamSource {
  readonly wsUrl: string;
  readonly streamName: string;
  readonly venueTtlMs: number;

  private readonly protectedAddresses: readonly string[];
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly watchdogTimeoutMs: number;
  private readonly wsFactory: (url: string) => BuilderStateStreamWebSocketLike;
  private readonly handlers = new Set<(snap: BuilderStateStreamSnapshot) => void>();
  private readonly venuesByKey = new Map<string, StoredVenueEntry>();

  private ws: BuilderStateStreamWebSocketLike | null = null;
  private stopped = false;
  private connected = false;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private lastFrameAtMs = 0;
  private seq = 0;
  private lastEmittedDigest = "";
  private currentSnapshot: BuilderStateStreamSnapshot | null = null;

  // Telemetry
  public framesReceived = 0;
  public malformedFramesDropped = 0;
  public staleVenuesDropped = 0;
  public duplicateFramesDropped = 0;
  public expiredVenuesEvicted = 0;
  public snapshotsEmitted = 0;
  public droppedNonStateDiffFields = 0;
  public droppedAccounts = 0;
  public droppedSlots = 0;
  public reconnectCount = 0;

  constructor(private readonly opts: BuilderStateStreamSourceOptions = {}) {
    this.wsUrl = opts.wsUrl?.trim() || DEFAULT_BUILDER_STATE_STREAM_URL;
    this.streamName = opts.streamName?.trim() || deriveStreamName(this.wsUrl);
    this.venueTtlMs =
      opts.venueTtlMs !== undefined && Number.isFinite(opts.venueTtlMs) && opts.venueTtlMs > 0
        ? Math.floor(opts.venueTtlMs)
        : DEFAULT_STATE_STREAM_VENUE_TTL_MS;
    this.protectedAddresses = Object.freeze((opts.protectedAddresses ?? []).map((a) => a.toLowerCase()));
    this.reconnectBaseMs = opts.reconnectBaseMs ?? 500;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? 15_000;
    this.watchdogTimeoutMs = opts.watchdogTimeoutMs ?? 30_000;
    this.wsFactory =
      opts.webSocketFactory ??
      ((url: string) => new WebSocket(url) as unknown as BuilderStateStreamWebSocketLike);
  }

  private log(level: "info" | "warn" | "error", msg: string): void {
    const clean = scrubBackrunSecrets(msg, { rpcUrl: this.wsUrl });
    if (this.opts.onLog) {
      this.opts.onLog(level, clean);
      return;
    }
    const line = `[searcher/state-stream:${this.streamName}] ${clean}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  isConnected(): boolean {
    return this.connected;
  }

  latestSnapshot(): BuilderStateStreamSnapshot | null {
    return this.currentSnapshot;
  }

  onSnapshot(handler: (snap: BuilderStateStreamSnapshot) => void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  metrics(): Record<string, unknown> {
    return {
      streamName: this.streamName,
      connected: this.connected,
      activeVenues: this.venuesByKey.size,
      framesReceived: this.framesReceived,
      snapshotsEmitted: this.snapshotsEmitted,
      duplicateFramesDropped: this.duplicateFramesDropped,
      staleVenuesDropped: this.staleVenuesDropped,
      expiredVenuesEvicted: this.expiredVenuesEvicted,
      malformedFramesDropped: this.malformedFramesDropped,
      droppedAccounts: this.droppedAccounts,
      droppedNonStateDiffFields: this.droppedNonStateDiffFields,
      droppedSlots: this.droppedSlots,
      reconnectCount: this.reconnectCount,
      lastSlotCount: this.currentSnapshot?.slotCount ?? 0,
    };
  }

  /**
   * Pure deterministic frame ingestion (callable directly in offline unit tests).
   * Returns a new frozen `BuilderStateStreamSnapshot` if merged state changed, or `null` when unchanged/empty.
   */
  ingestMessage(rawPayload: unknown, nowMs = Date.now()): BuilderStateStreamSnapshot | null {
    this.framesReceived++;
    this.lastFrameAtMs = nowMs;

    let parsed: unknown = rawPayload;
    if (typeof rawPayload === "string") {
      try {
        parsed = JSON.parse(rawPayload);
      } catch {
        this.malformedFramesDropped++;
        return null;
      }
    } else if (rawPayload instanceof Uint8Array || Buffer.isBuffer(rawPayload)) {
      try {
        parsed = JSON.parse(Buffer.from(rawPayload).toString("utf8"));
      } catch {
        this.malformedFramesDropped++;
        return null;
      }
    }

    const rawVenues = extractRawVenues(parsed);
    const updatedVenueKeys = new Set<string>();
    let anyVenueMutated = false;

    for (const v of rawVenues) {
      const tsMs = normalizeStreamTimestampMs(v.timestamp ?? v.ts, nowMs);
      if (nowMs - tsMs > this.venueTtlMs) {
        this.staleVenuesDropped++;
        continue;
      }
      const effectiveUpdatedAtMs = tsMs <= nowMs ? tsMs : nowMs;
      const pricedAddresses = normalizePricedAddresses(v.pricedAddresses);
      const rawOverride = v.stateOverride ?? v.stateOverrides;
      const sanitized = sanitizeExternalStateOverrides(rawOverride, this.protectedAddresses);
      this.droppedAccounts += sanitized.droppedAccounts;
      this.droppedNonStateDiffFields += sanitized.droppedNonStateDiffFields;
      this.droppedSlots += sanitized.droppedSlots;
      if (sanitized.slotCount === 0) continue;

      const explicitName =
        typeof v.venue === "string" && v.venue.trim()
          ? v.venue.trim().toLowerCase()
          : typeof v.name === "string" && v.name.trim()
            ? v.name.trim().toLowerCase()
            : typeof v.id === "string" && v.id.trim()
              ? v.id.trim().toLowerCase()
              : "";
      const venueKey =
        pricedAddresses.length > 0
          ? `priced:${pricedAddresses.join(",")}`
          : explicitName
            ? `name:${explicitName}`
            : `diff:${Object.keys(sanitized.stateDiff).join(",")}`;

      const contentHash = `${computeStateDiffDigest(sanitized.stateDiff)}|${pricedAddresses.join(",")}`;
      const prior = this.venuesByKey.get(venueKey);
      this.venuesByKey.set(venueKey, {
        venueKey,
        pricedAddresses,
        stateDiff: sanitized.stateDiff,
        contentHash,
        updatedAtMs: effectiveUpdatedAtMs,
      });
      if (!prior || prior.contentHash !== contentHash) {
        anyVenueMutated = true;
        updatedVenueKeys.add(venueKey);
      }
    }

    // Evict venues older than TTL
    let evicted = 0;
    for (const [key, entry] of [...this.venuesByKey.entries()]) {
      if (nowMs - entry.updatedAtMs > this.venueTtlMs) {
        this.venuesByKey.delete(key);
        evicted++;
      }
    }
    if (evicted > 0) {
      this.expiredVenuesEvicted += evicted;
      anyVenueMutated = true;
    }

    if (!anyVenueMutated) {
      this.duplicateFramesDropped++;
      return null;
    }

    if (this.venuesByKey.size === 0) {
      this.lastEmittedDigest = "";
      this.currentSnapshot = null;
      return null;
    }

    // Deep-merge per-venue stateDiff at slot granularity within THIS single stream.
    // Order oldest -> newest so if two venues ever touch the same slot, newest wins deterministically.
    const orderedVenues = [...this.venuesByKey.values()].sort((a, b) =>
      a.updatedAtMs !== b.updatedAtMs
        ? a.updatedAtMs - b.updatedAtMs
        : a.venueKey.localeCompare(b.venueKey),
    );
    const mergedByAddr = new Map<string, Map<string, string>>();
    for (const entry of orderedVenues) {
      for (const [addr, slots] of Object.entries(entry.stateDiff)) {
        let addrSlots = mergedByAddr.get(addr);
        if (!addrSlots) {
          addrSlots = new Map<string, string>();
          mergedByAddr.set(addr, addrSlots);
        }
        for (const [slot, val] of Object.entries(slots)) {
          addrSlots.set(slot, val);
        }
      }
    }

    const sortedAddrs = [...mergedByAddr.keys()].sort();
    const mergedObj: Record<string, Readonly<Record<string, string>>> = {};
    let totalSlotCount = 0;
    for (const addr of sortedAddrs) {
      const slotMap = mergedByAddr.get(addr)!;
      const frozenSlots: Record<string, string> = {};
      for (const s of [...slotMap.keys()].sort()) {
        frozenSlots[s] = slotMap.get(s)!;
        totalSlotCount++;
      }
      mergedObj[addr] = Object.freeze(frozenSlots);
    }
    const mergedStateDiff: SanitizedStateDiffOverrides = Object.freeze(mergedObj);
    const stateDiffDigest = computeStateDiffDigest(mergedStateDiff);

    // Order pricedAddresses and stateDiffAddresses with newly mutated venues FIRST for Round-2 priority.
    const pricedOrdered: string[] = [];
    const seenPriced = new Set<string>();
    const diffAddrOrdered: string[] = [];
    const seenDiffAddr = new Set<string>();
    const addVenueAddresses = (entry: StoredVenueEntry): void => {
      for (const addr of entry.pricedAddresses) {
        if (!seenPriced.has(addr)) {
          seenPriced.add(addr);
          pricedOrdered.push(addr);
        }
      }
      for (const addr of Object.keys(entry.stateDiff)) {
        if (!seenDiffAddr.has(addr)) {
          seenDiffAddr.add(addr);
          diffAddrOrdered.push(addr);
        }
      }
    };
    for (const entry of orderedVenues) {
      if (updatedVenueKeys.has(entry.venueKey)) addVenueAddresses(entry);
    }
    for (const entry of orderedVenues) {
      if (!updatedVenueKeys.has(entry.venueKey)) addVenueAddresses(entry);
    }

    const emissionKey = `${stateDiffDigest}|${pricedOrdered.join(",")}`;
    if (emissionKey === this.lastEmittedDigest) {
      this.duplicateFramesDropped++;
      return null;
    }
    this.lastEmittedDigest = emissionKey;
    this.seq++;
    this.snapshotsEmitted++;

    const snapshot: BuilderStateStreamSnapshot = Object.freeze({
      streamName: this.streamName,
      wsUrl: this.wsUrl,
      seq: this.seq,
      receivedAtMs: nowMs,
      activeVenueCount: this.venuesByKey.size,
      pricedAddresses: Object.freeze(pricedOrdered),
      stateDiffAddresses: Object.freeze(diffAddrOrdered),
      mergedStateDiff,
      stateDiffDigest,
      slotCount: totalSlotCount,
    });
    this.currentSnapshot = snapshot;

    for (const handler of this.handlers) {
      try {
        handler(snapshot);
      } catch (err) {
        this.log("warn", `snapshot handler error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return snapshot;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.connect();
    if (!this.watchdogTimer && this.watchdogTimeoutMs > 0) {
      const intervalMs = Math.max(1_000, Math.min(10_000, Math.floor(this.watchdogTimeoutMs / 3)));
      this.watchdogTimer = setInterval(() => {
        if (this.stopped || !this.connected || !this.ws) return;
        const idleMs = Date.now() - this.lastFrameAtMs;
        if (this.lastFrameAtMs > 0 && idleMs > this.watchdogTimeoutMs) {
          this.log("warn", `idle watchdog triggered (${idleMs}ms without frame); reconnecting`);
          try {
            this.ws.close();
          } catch {
            // ignore close error
          }
        }
      }, intervalMs);
      this.watchdogTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close();
      } catch {
        // ignore close error
      }
    }
  }

  private connect(): void {
    if (this.stopped) return;
    let sock: BuilderStateStreamWebSocketLike;
    try {
      sock = this.wsFactory(this.wsUrl);
    } catch (err) {
      this.log("warn", `WebSocket init failed: ${err instanceof Error ? err.message : String(err)}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = sock;
    sock.onopen = () => {
      if (this.stopped || this.ws !== sock) return;
      this.connected = true;
      this.attempt = 0;
      this.lastFrameAtMs = Date.now();
      this.log("info", `connected`);
    };
    sock.onmessage = (ev) => {
      if (this.stopped || this.ws !== sock) return;
      this.ingestMessage(ev.data, Date.now());
    };
    sock.onerror = () => {
      if (this.stopped || this.ws !== sock) return;
      this.log("warn", `WebSocket error`);
    };
    sock.onclose = () => {
      if (this.ws === sock) {
        this.ws = null;
        this.connected = false;
      }
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectCount++;
    const delayMs = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.min(this.attempt, 6));
    this.attempt++;
    this.log("warn", `reconnecting in ${delayMs}ms (attempt=${this.attempt})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }
}
