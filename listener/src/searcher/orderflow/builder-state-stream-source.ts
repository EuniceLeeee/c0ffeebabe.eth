import {
  computeStateDiffDigest,
  isPrecompileOrZeroAddress,
  sanitizeExternalStateOverrides,
  type SanitizedStateDiffOverrides,
} from "../simulator/state-diff-override.js";
import { scrubBackrunSecrets } from "../backrun/types.js";

export const DEFAULT_BUILDER_STATE_STREAM_URL = "wss://us-rpc.bombora.build/ws/pamm_quote_stream_v2";
export const DEFAULT_TITAN_EU_STATE_STREAM_URL = "wss://eu.data.titanbuilder.xyz/ws/pamm_quote_stream_v2";
export const DEFAULT_DUAL_BUILDER_STATE_STREAM_URLS: readonly string[] = Object.freeze([
  DEFAULT_BUILDER_STATE_STREAM_URL,
  DEFAULT_TITAN_EU_STATE_STREAM_URL,
]);
/**
 * Calibrated per-venue local safety ceiling (1,500ms):
 * Bombora/Titan enforce 400ms maker keepalive server-side and push authoritative `maker: null`
 * withdrawals, while active unchanged makers tick every 100-301ms. 1,500ms tolerates minor
 * network jitter without keeping multi-second ghost quotes.
 */
export const DEFAULT_STATE_STREAM_VENUE_TTL_MS = 1_500;
/** Official Bombora PropAMM taker block coinbase (`feeRecipient`) per Bombora docs. */
export const DEFAULT_BOMBORA_FEE_RECIPIENT = "0x85c2e985a4fb5c3ff25ee27ee424abd851e4cb33";
/** Official Titan Builder block coinbase (`titanbuilder.eth`) per https://docs.titanbuilder.xyz/general.md. */
export const DEFAULT_TITAN_FEE_RECIPIENT = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";
const MAX_VENUE_CLOCK_SKEW_MS = 250;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const INTEGER_TOKEN_RE = /^-?\d+$/;

export interface BuilderStateStreamVenueSnapshot {
  readonly venueKey: string;
  readonly quoteAddress: string | null;
  readonly maker: string | null;
  readonly pricedAddresses: readonly string[];
  readonly stateDiffAddresses: readonly string[];
  readonly stateDiff: SanitizedStateDiffOverrides;
  readonly inputDigest: string;
  readonly updatedAtMs: number;
  readonly expiresAtMs: number;
}

export interface BuilderStateStreamSnapshot {
  readonly streamName: string;
  readonly wsUrl: string;
  readonly connectionEpoch: number;
  readonly seq: number;
  readonly targetBlock: number | null;
  readonly targetSlot: number | null;
  readonly feeRecipient?: string;
  /** True iff activeVenueCount > 0 and every active venue supplied valid quoteAddress, blockNumber, and timestamp. */
  readonly hasTrustedMetadata: boolean;
  readonly receivedAtMs: number;
  readonly earliestExpiresAtMs: number;
  readonly activeVenueCount: number;
  readonly venues: readonly BuilderStateStreamVenueSnapshot[];
  /** Pool addresses explicitly advertised by non-conflicting active venues (newly mutated venues first). */
  readonly pricedAddresses: readonly string[];
  /** Contract addresses modified in `mergedStateDiff` (newly mutated venues first). */
  readonly stateDiffAddresses: readonly string[];
  /** Addresses invalidated by withdrawal (`maker: null`), TTL expiry, shrunk pricedAddresses, or slot conflict. */
  readonly withdrawnAddresses: readonly string[];
  /** Subset of `withdrawnAddresses` quarantined due to cross-venue same-slot value conflict. */
  readonly conflictingAddresses: readonly string[];
  /** Slot-level deep-merged `stateDiff` across non-conflicting active venues in THIS single builder stream. */
  readonly mergedStateDiff: SanitizedStateDiffOverrides;
  readonly stateDiffDigest: string;
  readonly slotCount: number;
  /** Exact per-venue content digest (`venueKey -> inputDigest`) for quote-version & withdrawal tracking. */
  readonly venueInputDigests?: Readonly<Record<string, string>>;
}

export interface BuilderStateStreamKeepaliveEvent {
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly targetBlock: number | null;
  readonly targetSlot: number | null;
  readonly receivedAtMs: number;
  readonly earliestExpiresAtMs: number;
  readonly venueExpiresAtMs: Readonly<Record<string, number>>;
  /** Merged stateDiff digest of the active venues being renewed by this keepalive. */
  readonly stateDiffDigest?: string;
  /** Per-venue content digests (`venueKey -> inputDigest`) active at keepalive time. */
  readonly venueInputDigests?: Readonly<Record<string, string>>;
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
  /** Per-venue local safety expiration ceiling in milliseconds (default 1,500 ms). */
  readonly venueTtlMs?: number;
  /** Optional builder coinbase `feeRecipient` for simulation (defaults to Bombora/Titan coinbase by stream; `null` disables). */
  readonly feeRecipient?: string | null;
  /** Optional HTTP handshake headers for permissioned WS feeds (e.g. `{ Authorization: "<key>" }`). */
  readonly wsHeaders?: Readonly<Record<string, string>>;
  /** When true, rejects any venue entry lacking a valid 20-byte `quoteAddress` or positive `blockNumber`. */
  readonly strictWireProtocol?: boolean;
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
  /** First snapshot in the current uninterrupted advertisement, independent of price changes. */
  readonly activeSinceSeq: number;
  readonly quoteAddress: string | null;
  readonly maker: string | null;
  readonly hasTrustedVenueMeta: boolean;
  readonly pricedAddresses: readonly string[];
  readonly stateDiffAddresses: readonly string[];
  readonly stateDiff: SanitizedStateDiffOverrides;
  readonly inputDigest: string;
  readonly pairSequences: ReadonlyMap<string, bigint>;
  readonly timestampNs: bigint | null;
  readonly updatedAtMs: number;
  readonly expiresAtMs: number;
}

/**
 * Lossless JSON parser using Node 26 reviver `context.source` so 27-digit `pairSequences`
 * (`~2.92e26`) and 19-digit nanosecond `timestamp` integers decode directly to exact `bigint`
 * instead of collapsing adjacent sequences into lossy IEEE-754 floats.
 */
export function parseStateStreamJsonLossless(rawText: string): unknown {
  return JSON.parse(
    rawText,
    (_key: string, value: unknown, context?: { readonly source?: string }) => {
      if (
        typeof value === "number" &&
        !Number.isSafeInteger(value) &&
        context &&
        typeof context.source === "string" &&
        INTEGER_TOKEN_RE.test(context.source)
      ) {
        return BigInt(context.source);
      }
      return value;
    },
  );
}

function parseExactUnsignedBigInt(raw: unknown): bigint | null {
  if (typeof raw === "bigint") {
    return raw >= 0n ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) return BigInt(trimmed);
    return null;
  }
  if (typeof raw === "number") {
    // Refuse unsafe IEEE-754 numbers that already lost low digits!
    if (!Number.isSafeInteger(raw) || raw < 0) return null;
    return BigInt(raw);
  }
  return null;
}

function parseOptionalPositiveSafeInt(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : -1;
  }
  if (typeof raw === "bigint") {
    return raw > 0n && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : -1;
  }
  if (typeof raw === "string") {
    const t = raw.trim();
    if (/^0x[0-9a-fA-F]+$/.test(t)) {
      const b = BigInt(t);
      return b > 0n && b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : -1;
    }
    if (/^\d+$/.test(t)) {
      const n = Number(t);
      return Number.isSafeInteger(n) && n > 0 ? n : -1;
    }
  }
  return -1;
}

/**
 * Normalizes an asset-pair descriptor (`{ token_1, token_2 }`, `{ token0, token1 }`,
 * `{ tokenA, tokenB }`, `[tokenA, tokenB]`, or `"0x...:0x..."`) into canonical `"0xaaa:0xbbb"`.
 */
export function normalizeAssetPairKey(rawPair: unknown): string | null {
  let a: unknown;
  let b: unknown;
  if (Array.isArray(rawPair) && rawPair.length === 2) {
    [a, b] = rawPair;
  } else if (rawPair && typeof rawPair === "object") {
    const obj = rawPair as Record<string, unknown>;
    a = obj.token_1 ?? obj.token0 ?? obj.tokenA ?? obj.base;
    b = obj.token_2 ?? obj.token1 ?? obj.tokenB ?? obj.quote;
  } else if (typeof rawPair === "string") {
    const parts = rawPair.split(/[:/-]/);
    if (parts.length === 2) [a, b] = parts;
  }
  if (typeof a !== "string" || typeof b !== "string" || !ADDRESS_RE.test(a) || !ADDRESS_RE.test(b)) {
    return null;
  }
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  return al <= bl ? `${al}:${bl}` : `${bl}:${al}`;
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

function normalizeTimestampComparableNs(raw: unknown): bigint | null {
  let b = parseExactUnsignedBigInt(raw);
  if (b === null && typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    b = BigInt(Math.trunc(raw));
  }
  if (b === null || b <= 0n) return null;
  if (b >= 100_000_000_000_000_000n) return b;
  if (b >= 100_000_000_000_000n) return b * 1_000n;
  if (b >= 100_000_000_000n) return b * 1_000_000n;
  if (b >= 1_000_000_000n) return b * 1_000_000_000n;
  return null;
}

export function deriveStreamName(wsUrl: string): string {
  try {
    const host = new URL(wsUrl).hostname.toLowerCase();
    if (host.includes("bombora")) return "bombora";
    if (host.includes("titan")) {
      if (host === "eu.data.titanbuilder.xyz" || host.startsWith("eu.")) return "titan-eu";
      if (host === "us.data.titanbuilder.xyz" || host.startsWith("us.")) return "titan-us";
      if (host === "ap.data.titanbuilder.xyz" || host.startsWith("ap.")) return "titan-ap";
      return "titan";
    }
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
      : obj.stateOverride || obj.stateOverrides || obj.maker === null
        ? [obj]
        : [];
  return list.filter((v): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v)));
}

/**
 * Single-stream builder PropAMM quote / `stateDiff` WebSocket source implementing Bombora v2 semantics.
 *
 * Isolation & safety invariants:
 *   - 1 instance = 1 WS URL (physically prevents cross-builder state mixing).
 *   - First frame after connection replaces full table; WS disconnect clears all state immediately
 *     and increments `connectionEpoch`.
 *   - Authoritative primary key is normalized `quoteAddress`; `maker === null` (or empty override)
 *     executes immediate withdrawal and emits empty state when the last active venue withdraws.
 *   - Lossless `BigInt` parsing for 27-digit `pairSequences` and 19-digit `timestamp`; aligns
 *     `pairSequences` by normalized `assetPairs` key and drops out-of-order updates.
 *   - Per-venue conservative expiry (`1,500ms` default ceiling); an update to venue B NEVER extends
 *     venue A's deadline; keepalive-only frames renew deadlines via `onKeepalive` with 0 R2 re-probes.
 *   - Cross-venue same-slot value conflicts are quarantined rather than silently merged.
 */
export class BuilderStateStreamSource {
  readonly wsUrl: string;
  readonly streamName: string;
  readonly venueTtlMs: number;
  readonly feeRecipient?: string;
  readonly strictWireProtocol: boolean;

  private readonly protectedAddresses: readonly string[];
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly watchdogTimeoutMs: number;
  private readonly wsFactory: (url: string) => BuilderStateStreamWebSocketLike;
  private readonly handlers = new Set<(snap: BuilderStateStreamSnapshot) => void>();
  private readonly keepaliveHandlers = new Set<(ev: BuilderStateStreamKeepaliveEvent) => void>();
  private readonly venuesByKey = new Map<string, StoredVenueEntry>();

  private ws: BuilderStateStreamWebSocketLike | null = null;
  private stopped = false;
  private connected = false;
  private awaitingFullFirstFrame = false;
  private connectionEpoch = 0;
  private currentTargetBlock: number | null = null;
  private currentTargetSlot: number | null = null;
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
  public malformedVenuesDropped = 0;
  public staleVenuesDropped = 0;
  public outOfOrderVenuesDropped = 0;
  public withdrawalCount = 0;
  public slotConflictsQuarantined = 0;
  public keepaliveFramesRenewed = 0;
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
    this.strictWireProtocol = opts.strictWireProtocol ?? false;
    if (opts.feeRecipient === null) {
      this.feeRecipient = undefined;
    } else if (typeof opts.feeRecipient === "string" && opts.feeRecipient.trim()) {
      const f = opts.feeRecipient.trim().toLowerCase();
      if (!ADDRESS_RE.test(f) || isPrecompileOrZeroAddress(f)) {
        throw new Error(`invalid state-stream feeRecipient: ${opts.feeRecipient}`);
      }
      this.feeRecipient = f;
    } else if (this.streamName === "bombora") {
      this.feeRecipient = DEFAULT_BOMBORA_FEE_RECIPIENT;
    } else if (this.streamName === "titan" || this.streamName.startsWith("titan-")) {
      this.feeRecipient = DEFAULT_TITAN_FEE_RECIPIENT;
    }
    this.protectedAddresses = Object.freeze((opts.protectedAddresses ?? []).map((a) => a.toLowerCase()));
    this.reconnectBaseMs = opts.reconnectBaseMs ?? 500;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? 15_000;
    this.watchdogTimeoutMs = opts.watchdogTimeoutMs ?? 30_000;
    const wsHeaders =
      opts.wsHeaders && Object.keys(opts.wsHeaders).length > 0 ? { ...opts.wsHeaders } : undefined;
    this.wsFactory =
      opts.webSocketFactory ??
      ((url: string) =>
        (wsHeaders
          ? new (WebSocket as unknown as new (u: string, init?: unknown) => BuilderStateStreamWebSocketLike)(
              url,
              { headers: wsHeaders },
            )
          : (new WebSocket(url) as unknown as BuilderStateStreamWebSocketLike)));
  }

  private log(level: "info" | "warn" | "error", msg: string): void {
    let clean = scrubBackrunSecrets(msg, { rpcUrl: this.wsUrl });
    if (this.opts.wsHeaders) {
      for (const secretVal of Object.values(this.opts.wsHeaders)) {
        if (secretVal && secretVal.length >= 4) {
          clean = clean.replaceAll(secretVal, "[WS_HEADER_REDACTED]");
        }
      }
    }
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

  currentConnectionEpoch(): number {
    return this.connectionEpoch;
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

  onKeepalive(handler: (ev: BuilderStateStreamKeepaliveEvent) => void): () => void {
    this.keepaliveHandlers.add(handler);
    return () => {
      this.keepaliveHandlers.delete(handler);
    };
  }

  /** Immediately evicts any venue state targeting blocks `<= canonicalHeadBlock`. */
  onCanonicalHeadAdvanced(canonicalHeadBlock: number, nowMs = Date.now()): void {
    if (this.currentTargetBlock !== null && this.currentTargetBlock <= canonicalHeadBlock) {
      const withdrawn = this.collectAllCurrentVenueAddresses();
      const hadActive = this.venuesByKey.size > 0 || this.currentSnapshot !== null;
      this.venuesByKey.clear();
      this.currentTargetBlock = null;
      this.currentTargetSlot = null;
      this.lastEmittedDigest = "";
      if (hadActive) {
        this.emitEmptySnapshot(nowMs, withdrawn);
      }
    }
  }

  metrics(): Record<string, unknown> {
    return {
      streamName: this.streamName,
      connected: this.connected,
      connectionEpoch: this.connectionEpoch,
      targetBlock: this.currentTargetBlock,
      targetSlot: this.currentTargetSlot,
      activeVenues: this.venuesByKey.size,
      framesReceived: this.framesReceived,
      snapshotsEmitted: this.snapshotsEmitted,
      keepaliveFramesRenewed: this.keepaliveFramesRenewed,
      duplicateFramesDropped: this.duplicateFramesDropped,
      withdrawalCount: this.withdrawalCount,
      slotConflictsQuarantined: this.slotConflictsQuarantined,
      outOfOrderVenuesDropped: this.outOfOrderVenuesDropped,
      staleVenuesDropped: this.staleVenuesDropped,
      expiredVenuesEvicted: this.expiredVenuesEvicted,
      malformedFramesDropped: this.malformedFramesDropped,
      malformedVenuesDropped: this.malformedVenuesDropped,
      droppedAccounts: this.droppedAccounts,
      droppedNonStateDiffFields: this.droppedNonStateDiffFields,
      droppedSlots: this.droppedSlots,
      reconnectCount: this.reconnectCount,
      lastSlotCount: this.currentSnapshot?.slotCount ?? 0,
    };
  }

  private collectAllCurrentVenueAddresses(): string[] {
    const out = new Set<string>();
    for (const entry of this.venuesByKey.values()) {
      if (entry.quoteAddress) out.add(entry.quoteAddress);
      for (const a of entry.pricedAddresses) out.add(a);
      for (const a of entry.stateDiffAddresses) out.add(a);
    }
    return [...out].sort();
  }

  private emitEmptySnapshot(nowMs: number, withdrawnAddresses: readonly string[]): BuilderStateStreamSnapshot {
    this.seq++;
    this.snapshotsEmitted++;
    const emptyDiff: SanitizedStateDiffOverrides = Object.freeze({});
    const snap: BuilderStateStreamSnapshot = Object.freeze({
      streamName: this.streamName,
      wsUrl: this.wsUrl,
      connectionEpoch: this.connectionEpoch,
      seq: this.seq,
      targetBlock: this.currentTargetBlock,
      targetSlot: this.currentTargetSlot,
      ...(this.feeRecipient ? { feeRecipient: this.feeRecipient } : {}),
      hasTrustedMetadata: false,
      receivedAtMs: nowMs,
      earliestExpiresAtMs: nowMs,
      activeVenueCount: 0,
      venues: Object.freeze([]),
      pricedAddresses: Object.freeze([]),
      stateDiffAddresses: Object.freeze([]),
      withdrawnAddresses: Object.freeze([...new Set(withdrawnAddresses)].sort()),
      conflictingAddresses: Object.freeze([]),
      mergedStateDiff: emptyDiff,
      stateDiffDigest: "none",
      slotCount: 0,
    });
    this.currentSnapshot = null;
    this.lastEmittedDigest = `${this.connectionEpoch}|${this.currentTargetBlock ?? "none"}|${this.currentTargetSlot ?? "none"}|none|`;
    for (const handler of this.handlers) {
      try {
        handler(snap);
      } catch (err) {
        this.log("warn", `snapshot handler error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return snap;
  }

  private resolveVenueIdentity(
    v: Record<string, unknown>,
    pricedAddresses: readonly string[],
    stateDiff: SanitizedStateDiffOverrides,
  ): { readonly venueKey: string; readonly quoteAddress: string | null } | null {
    if (v.quoteAddress !== undefined && v.quoteAddress !== null) {
      if (typeof v.quoteAddress !== "string" || !ADDRESS_RE.test(v.quoteAddress)) {
        return null;
      }
      const lower = v.quoteAddress.toLowerCase();
      if (isPrecompileOrZeroAddress(lower)) return null;
      return { venueKey: `quote:${lower}`, quoteAddress: lower };
    }
    if (this.strictWireProtocol) {
      return null;
    }
    // Synthetic offline test fallback ONLY when quoteAddress is omitted and strictWireProtocol is false.
    const explicitName =
      typeof v.venue === "string" && v.venue.trim()
        ? v.venue.trim().toLowerCase()
        : typeof v.name === "string" && v.name.trim()
          ? v.name.trim().toLowerCase()
          : typeof v.id === "string" && v.id.trim()
            ? v.id.trim().toLowerCase()
            : "";
    if (explicitName) {
      return { venueKey: `name:${explicitName}`, quoteAddress: null };
    }
    if (v.maker === null) {
      return null;
    }
    if (pricedAddresses.length > 0) {
      return { venueKey: `priced:${pricedAddresses.join(",")}`, quoteAddress: null };
    }
    const diffKeys = Object.keys(stateDiff);
    if (diffKeys.length > 0) {
      return { venueKey: `diff:${diffKeys.join(",")}`, quoteAddress: null };
    }
    return null;
  }

  private parseAlignedPairSequences(
    v: Record<string, unknown>,
  ): { readonly ok: true; readonly map: ReadonlyMap<string, bigint> } | { readonly ok: false } {
    const rawSeqs = v.pairSequences;
    const rawPairs = v.assetPairs;
    if (rawSeqs === undefined || rawSeqs === null) {
      return { ok: true, map: new Map() };
    }
    if (!Array.isArray(rawSeqs) || !Array.isArray(rawPairs) || rawSeqs.length !== rawPairs.length) {
      return { ok: false };
    }
    const map = new Map<string, bigint>();
    for (let i = 0; i < rawSeqs.length; i++) {
      const pairKey = normalizeAssetPairKey(rawPairs[i]);
      const seqVal = parseExactUnsignedBigInt(rawSeqs[i]);
      if (!pairKey || seqVal === null) {
        return { ok: false };
      }
      const existing = map.get(pairKey);
      if (existing === undefined || seqVal > existing) {
        map.set(pairKey, seqVal);
      }
    }
    return { ok: true, map };
  }

  /**
   * Pure deterministic frame ingestion (callable directly in offline unit tests).
   * Returns a new frozen `BuilderStateStreamSnapshot` if merged state or active set changed,
   * or `null` when keepalive-only / duplicate / empty.
   */
  ingestMessage(rawPayload: unknown, nowMs = Date.now()): BuilderStateStreamSnapshot | null {
    this.framesReceived++;
    this.lastFrameAtMs = nowMs;

    let parsed: unknown = rawPayload;
    if (typeof rawPayload === "string") {
      try {
        parsed = parseStateStreamJsonLossless(rawPayload);
      } catch {
        this.malformedFramesDropped++;
        return null;
      }
    } else if (rawPayload instanceof Uint8Array || Buffer.isBuffer(rawPayload)) {
      try {
        parsed = parseStateStreamJsonLossless(Buffer.from(rawPayload).toString("utf8"));
      } catch {
        this.malformedFramesDropped++;
        return null;
      }
    }

    if (!parsed || typeof parsed !== "object") {
      this.malformedFramesDropped++;
      return null;
    }

    const rawVenues = extractRawVenues(parsed);
    const withdrawnAddressSet = new Set<string>();
    const updatedVenueKeys = new Set<string>();
    let anyVenueMutated = false;
    let anyKeepaliveRenewed = false;
    const hadVenuesAtEntry = this.venuesByKey.size > 0;

    if (this.awaitingFullFirstFrame) {
      for (const a of this.collectAllCurrentVenueAddresses()) withdrawnAddressSet.add(a);
      this.venuesByKey.clear();
      this.currentTargetBlock = null;
      this.currentTargetSlot = null;
      this.awaitingFullFirstFrame = false;
      if (hadVenuesAtEntry) anyVenueMutated = true;
    }

    for (const v of rawVenues) {
      const parsedBlock = parseOptionalPositiveSafeInt(v.blockNumber);
      const parsedSlot = parseOptionalPositiveSafeInt(v.slot);
      if (parsedBlock === -1 || parsedSlot === -1) {
        this.malformedVenuesDropped++;
        continue;
      }
      if (this.strictWireProtocol && parsedBlock === null) {
        this.malformedVenuesDropped++;
        continue;
      }

      // Target block & slot progression checks (never let lagging block/slot overwrite newer state)
      if (parsedBlock !== null) {
        if (this.currentTargetBlock !== null) {
          if (parsedBlock < this.currentTargetBlock) {
            this.staleVenuesDropped++;
            continue;
          }
          if (parsedBlock > this.currentTargetBlock) {
            for (const a of this.collectAllCurrentVenueAddresses()) withdrawnAddressSet.add(a);
            this.venuesByKey.clear();
            this.currentTargetBlock = parsedBlock;
            this.currentTargetSlot = parsedSlot;
            this.lastEmittedDigest = "";
            anyVenueMutated = true;
          } else if (parsedSlot !== null) {
            if (this.currentTargetSlot !== null && parsedSlot < this.currentTargetSlot) {
              this.staleVenuesDropped++;
              continue;
            }
            if (this.currentTargetSlot !== null && parsedSlot > this.currentTargetSlot) {
              for (const a of this.collectAllCurrentVenueAddresses()) withdrawnAddressSet.add(a);
              this.venuesByKey.clear();
              this.currentTargetSlot = parsedSlot;
              this.lastEmittedDigest = "";
              anyVenueMutated = true;
            } else if (this.currentTargetSlot === null) {
              this.currentTargetSlot = parsedSlot;
            }
          }
        } else {
          this.currentTargetBlock = parsedBlock;
          this.currentTargetSlot = parsedSlot;
        }
      }

      const pricedAddresses = normalizePricedAddresses(v.pricedAddresses);
      const isAuthoritativeWithdraw = v.maker === null;
      const rawOverride = isAuthoritativeWithdraw ? undefined : (v.stateOverride ?? v.stateOverrides);
      const sanitized = isAuthoritativeWithdraw
        ? { stateDiff: Object.freeze({}) as SanitizedStateDiffOverrides, addressCount: 0, slotCount: 0, droppedAccounts: 0, droppedNonStateDiffFields: 0, droppedSlots: 0 }
        : sanitizeExternalStateOverrides(rawOverride, this.protectedAddresses);

      this.droppedAccounts += sanitized.droppedAccounts;
      this.droppedNonStateDiffFields += sanitized.droppedNonStateDiffFields;
      this.droppedSlots += sanitized.droppedSlots;

      const identity = this.resolveVenueIdentity(v, pricedAddresses, sanitized.stateDiff);
      if (!identity) {
        this.malformedVenuesDropped++;
        continue;
      }
      const { venueKey, quoteAddress } = identity;

      // Authoritative withdrawal (`maker === null` or explicit empty stateOverride on an known quoteAddress)
      if (isAuthoritativeWithdraw || (sanitized.slotCount === 0 && quoteAddress !== null)) {
        const existing = this.venuesByKey.get(venueKey);
        if (existing) {
          this.venuesByKey.delete(venueKey);
          if (existing.quoteAddress) withdrawnAddressSet.add(existing.quoteAddress);
          for (const a of existing.pricedAddresses) withdrawnAddressSet.add(a);
          for (const a of existing.stateDiffAddresses) withdrawnAddressSet.add(a);
          this.withdrawalCount++;
          anyVenueMutated = true;
        } else if (isAuthoritativeWithdraw) {
          if (quoteAddress) withdrawnAddressSet.add(quoteAddress);
          this.withdrawalCount++;
        }
        continue;
      }

      if (sanitized.slotCount === 0) {
        continue;
      }

      const rawTs = v.timestamp ?? v.ts;
      const hasExplicitTimestamp = rawTs !== undefined && rawTs !== null;
      const timestampNs = hasExplicitTimestamp ? normalizeTimestampComparableNs(rawTs) : null;
      if (hasExplicitTimestamp && timestampNs === null) {
        this.malformedVenuesDropped++;
        continue;
      }
      const tsMs = hasExplicitTimestamp ? normalizeStreamTimestampMs(rawTs, nowMs) : nowMs;
      if (nowMs - tsMs > this.venueTtlMs) {
        this.staleVenuesDropped++;
        continue;
      }

      const parsedPairs = this.parseAlignedPairSequences(v);
      if (!parsedPairs.ok) {
        // Corrupt pairSequences: quarantine by withdrawing any existing state for this venue!
        const existing = this.venuesByKey.get(venueKey);
        if (existing) {
          this.venuesByKey.delete(venueKey);
          if (existing.quoteAddress) withdrawnAddressSet.add(existing.quoteAddress);
          for (const a of existing.pricedAddresses) withdrawnAddressSet.add(a);
          for (const a of existing.stateDiffAddresses) withdrawnAddressSet.add(a);
          anyVenueMutated = true;
        }
        this.malformedVenuesDropped++;
        continue;
      }

      const prior = this.venuesByKey.get(venueKey);
      if (prior) {
        // Monotonic pairSequences check by normalized pair key (never array index!)
        let isOutOfOrder = false;
        if (parsedPairs.map.size > 0 && prior.pairSequences.size > 0) {
          for (const [pairKey, nextSeq] of parsedPairs.map) {
            const prevSeq = prior.pairSequences.get(pairKey);
            if (prevSeq !== undefined && nextSeq < prevSeq) {
              isOutOfOrder = true;
              break;
            }
          }
        } else if (
          timestampNs !== null &&
          prior.timestampNs !== null &&
          timestampNs < prior.timestampNs
        ) {
          isOutOfOrder = true;
        }
        if (isOutOfOrder) {
          this.outOfOrderVenuesDropped++;
          continue;
        }
      }

      const clampedOriginMs = Math.min(nowMs, tsMs + MAX_VENUE_CLOCK_SKEW_MS);
      const effectiveUpdatedAtMs = tsMs <= nowMs ? tsMs : nowMs;
      const expiresAtMs = clampedOriginMs + this.venueTtlMs;
      const stateDiffAddresses = Object.freeze(Object.keys(sanitized.stateDiff).sort());
      const inputDigest = `${computeStateDiffDigest(sanitized.stateDiff)}|${pricedAddresses.join(",")}`;
      const makerName = typeof v.maker === "string" && v.maker.trim() ? v.maker.trim() : null;
      const hasTrustedVenueMeta = Boolean(
        quoteAddress !== null && parsedBlock !== null && hasExplicitTimestamp && timestampNs !== null,
      );

      // A new advertisement under a reused key must not revive a previously withdrawn wave.
      let activeSinceSeq = prior && prior.maker === makerName && nowMs < prior.expiresAtMs
        ? prior.activeSinceSeq
        : this.seq + 1;
      if (prior) {
        const nextPricedSet = new Set(pricedAddresses);
        for (const oldP of prior.pricedAddresses) {
          if (!nextPricedSet.has(oldP)) {
            withdrawnAddressSet.add(oldP);
            activeSinceSeq = this.seq + 1;
          }
        }
        const nextDiffSet = new Set(stateDiffAddresses);
        for (const oldD of prior.stateDiffAddresses) {
          if (!nextDiffSet.has(oldD)) {
            withdrawnAddressSet.add(oldD);
            activeSinceSeq = this.seq + 1;
          }
        }
      }

      const mergedPairSeqs = new Map<string, bigint>(prior?.pairSequences ?? []);
      for (const [pk, sv] of parsedPairs.map) mergedPairSeqs.set(pk, sv);

      this.venuesByKey.set(venueKey, {
        venueKey,
        activeSinceSeq,
        quoteAddress,
        maker: makerName,
        hasTrustedVenueMeta,
        pricedAddresses,
        stateDiffAddresses,
        stateDiff: sanitized.stateDiff,
        inputDigest,
        pairSequences: mergedPairSeqs,
        timestampNs: timestampNs ?? prior?.timestampNs ?? null,
        updatedAtMs: effectiveUpdatedAtMs,
        expiresAtMs,
      });

      if (!prior || prior.inputDigest !== inputDigest || prior.activeSinceSeq !== activeSinceSeq) {
        anyVenueMutated = true;
        updatedVenueKeys.add(venueKey);
      } else if (expiresAtMs > prior.expiresAtMs) {
        anyKeepaliveRenewed = true;
      }
    }

    // Evict venues whose conservative per-venue deadline has expired (NEVER renewed by other venues!)
    let evicted = 0;
    for (const [key, entry] of [...this.venuesByKey.entries()]) {
      if (nowMs > entry.expiresAtMs) {
        this.venuesByKey.delete(key);
        if (entry.quoteAddress) withdrawnAddressSet.add(entry.quoteAddress);
        for (const a of entry.pricedAddresses) withdrawnAddressSet.add(a);
        for (const a of entry.stateDiffAddresses) withdrawnAddressSet.add(a);
        evicted++;
      }
    }
    if (evicted > 0) {
      this.expiredVenuesEvicted += evicted;
      anyVenueMutated = true;
    }

    if (!anyVenueMutated) {
      this.duplicateFramesDropped++;
      if (anyKeepaliveRenewed && this.venuesByKey.size > 0) {
        this.keepaliveFramesRenewed++;
        let earliest = Number.POSITIVE_INFINITY;
        const deadlines: Record<string, number> = {};
        const digests: Record<string, string> = {};
        for (const [vk, entry] of this.venuesByKey) {
          deadlines[vk] = entry.expiresAtMs;
          digests[vk] = entry.inputDigest;
          if (entry.expiresAtMs < earliest) earliest = entry.expiresAtMs;
        }
        const ev: BuilderStateStreamKeepaliveEvent = Object.freeze({
          streamName: this.streamName,
          connectionEpoch: this.connectionEpoch,
          targetBlock: this.currentTargetBlock,
          targetSlot: this.currentTargetSlot,
          receivedAtMs: nowMs,
          earliestExpiresAtMs: Number.isFinite(earliest) ? earliest : nowMs,
          venueExpiresAtMs: Object.freeze(deadlines),
          ...(this.currentSnapshot ? { stateDiffDigest: this.currentSnapshot.stateDiffDigest } : {}),
          venueInputDigests: Object.freeze(digests),
        });
        for (const kh of this.keepaliveHandlers) {
          try {
            kh(ev);
          } catch {
            // ignore keepalive listener errors
          }
        }
      }
      return null;
    }

    if (this.venuesByKey.size === 0) {
      if (hadVenuesAtEntry || withdrawnAddressSet.size > 0) {
        return this.emitEmptySnapshot(nowMs, [...withdrawnAddressSet]);
      }
      this.lastEmittedDigest = "";
      this.currentSnapshot = null;
      return null;
    }

    // Detect cross-venue same-(address, slot) value conflicts: never silently merge conflicting slot values!
    const slotOwner = new Map<string, { readonly venueKey: string; readonly val: string }>();
    const conflictingVenueKeys = new Set<string>();
    for (const entry of this.venuesByKey.values()) {
      for (const [addr, slots] of Object.entries(entry.stateDiff)) {
        for (const [slot, val] of Object.entries(slots)) {
          const composite = `${addr}:${slot}`;
          const prevOwner = slotOwner.get(composite);
          if (!prevOwner) {
            slotOwner.set(composite, { venueKey: entry.venueKey, val });
          } else if (prevOwner.venueKey !== entry.venueKey && prevOwner.val !== val) {
            conflictingVenueKeys.add(prevOwner.venueKey);
            conflictingVenueKeys.add(entry.venueKey);
          }
        }
      }
    }

    const conflictingAddressSet = new Set<string>();
    if (conflictingVenueKeys.size > 0) {
      this.slotConflictsQuarantined += conflictingVenueKeys.size;
      for (const vk of conflictingVenueKeys) {
        const entry = this.venuesByKey.get(vk);
        if (!entry) continue;
        // Quarantined entries stay in venuesByKey for conflict resolution, but lose continuity.
        this.venuesByKey.set(vk, { ...entry, activeSinceSeq: this.seq + 1 });
        if (entry.quoteAddress) {
          conflictingAddressSet.add(entry.quoteAddress);
          withdrawnAddressSet.add(entry.quoteAddress);
        }
        for (const a of entry.pricedAddresses) {
          conflictingAddressSet.add(a);
          withdrawnAddressSet.add(a);
        }
        for (const a of entry.stateDiffAddresses) {
          conflictingAddressSet.add(a);
          withdrawnAddressSet.add(a);
        }
      }
    }

    const orderedVenues = [...this.venuesByKey.values()]
      .filter((e) => !conflictingVenueKeys.has(e.venueKey))
      .sort((a, b) =>
        a.updatedAtMs !== b.updatedAtMs
          ? a.updatedAtMs - b.updatedAtMs
          : a.venueKey.localeCompare(b.venueKey),
      );

    if (orderedVenues.length === 0) {
      return this.emitEmptySnapshot(nowMs, [...withdrawnAddressSet]);
    }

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
      for (const addr of entry.stateDiffAddresses) {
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

    // Any address still actively advertised by a surviving non-conflicting venue is NOT fully withdrawn
    for (const activePriced of seenPriced) {
      if (!conflictingAddressSet.has(activePriced)) withdrawnAddressSet.delete(activePriced);
    }

    const emissionKey = [
      this.connectionEpoch,
      this.currentTargetBlock ?? "none",
      this.currentTargetSlot ?? "none",
      stateDiffDigest,
      orderedVenues.map((v) => `${v.venueKey}:${v.activeSinceSeq}`).sort().join(","),
      pricedOrdered.join(","),
      [...withdrawnAddressSet].sort().join(","),
    ].join("|");
    if (emissionKey === this.lastEmittedDigest) {
      this.duplicateFramesDropped++;
      return null;
    }
    this.lastEmittedDigest = emissionKey;
    this.seq++;
    this.snapshotsEmitted++;

    let earliestExpiresAtMs = Number.POSITIVE_INFINITY;
    let allTrusted = orderedVenues.length > 0;
    const venueInputDigests: Record<string, string> = {};
    const venueSnapshots: BuilderStateStreamVenueSnapshot[] = orderedVenues.map((entry) => {
      if (entry.expiresAtMs < earliestExpiresAtMs) earliestExpiresAtMs = entry.expiresAtMs;
      if (!entry.hasTrustedVenueMeta) allTrusted = false;
      venueInputDigests[entry.venueKey] = entry.inputDigest;
      return Object.freeze({
        venueKey: entry.venueKey,
        quoteAddress: entry.quoteAddress,
        maker: entry.maker,
        pricedAddresses: entry.pricedAddresses,
        stateDiffAddresses: entry.stateDiffAddresses,
        stateDiff: entry.stateDiff,
        inputDigest: entry.inputDigest,
        updatedAtMs: entry.updatedAtMs,
        expiresAtMs: entry.expiresAtMs,
      });
    });

    const snapshot: BuilderStateStreamSnapshot = Object.freeze({
      streamName: this.streamName,
      wsUrl: this.wsUrl,
      connectionEpoch: this.connectionEpoch,
      seq: this.seq,
      targetBlock: this.currentTargetBlock,
      targetSlot: this.currentTargetSlot,
      ...(this.feeRecipient ? { feeRecipient: this.feeRecipient } : {}),
      hasTrustedMetadata: allTrusted,
      receivedAtMs: nowMs,
      earliestExpiresAtMs: Number.isFinite(earliestExpiresAtMs) ? earliestExpiresAtMs : nowMs + this.venueTtlMs,
      activeVenueCount: orderedVenues.length,
      venues: Object.freeze(venueSnapshots),
      pricedAddresses: Object.freeze(pricedOrdered),
      stateDiffAddresses: Object.freeze(diffAddrOrdered),
      withdrawnAddresses: Object.freeze([...withdrawnAddressSet].sort()),
      conflictingAddresses: Object.freeze([...conflictingAddressSet].sort()),
      mergedStateDiff,
      stateDiffDigest,
      slotCount: totalSlotCount,
      venueInputDigests: Object.freeze(venueInputDigests),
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

  /** Atomic waves tolerate same-target price refreshes only within the original quote lifetime. */
  checkSnapshotQuotesStillActive(
    snapshot: BuilderStateStreamSnapshot,
    requiredVenueKeys?: ReadonlySet<string>,
    nowMs = Date.now(),
  ): string | null {
    if (this.stopped || !this.connected) return "stream_disconnected";
    if (this.connectionEpoch !== snapshot.connectionEpoch) return "stale_connection_epoch";
    if (
      this.currentTargetBlock !== null &&
      snapshot.targetBlock !== null &&
      this.currentTargetBlock !== snapshot.targetBlock
    ) {
      return "stale_target_block";
    }
    if (
      this.currentTargetSlot !== null &&
      snapshot.targetSlot !== null &&
      this.currentTargetSlot !== snapshot.targetSlot
    ) {
      return "stale_target_slot";
    }
    if (!this.currentSnapshot || this.venuesByKey.size === 0) return "quote_withdrawn";
    // Pre-evaluation has no route yet. An evaluated wave can lose its owners during a cache clear.
    if (!requiredVenueKeys) return null;
    if (requiredVenueKeys.size === 0) return "quote_withdrawn";
    for (const vk of requiredVenueKeys) {
      const cur = this.venuesByKey.get(vk);
      const original = snapshot.venues.find((v) => v.venueKey === vk);
      if (!original || !cur || cur.activeSinceSeq > snapshot.seq) return "quote_withdrawn";
      if (nowMs >= original.expiresAtMs || nowMs >= cur.expiresAtMs) return "quote_expired";
      if (snapshot.hasTrustedMetadata && !cur.hasTrustedVenueMeta) return "untrusted_live_metadata";
    }
    return null;
  }

  /**
   * Checks whether an already-submitted state-stream bundle's pinned venues remain continuously
   * active and un-expired (respecting same-digest keepalive renewals) in this stream.
   */
  checkSubmittedVenuesStillActive(
    input: {
      readonly connectionEpoch?: number;
      readonly snapshotSeq?: number;
      readonly targetBlock: number;
      readonly pinnedVenueKeys?: readonly string[];
    },
    nowMs = Date.now(),
  ): string | null {
    if (this.stopped) return "stream_disconnected";
    if (input.connectionEpoch !== undefined && this.connectionEpoch !== input.connectionEpoch) {
      return "stale_connection_epoch";
    }
    if (this.connectionEpoch > 0 && !this.connected) {
      return "stream_disconnected";
    }
    if (this.currentTargetBlock !== null && this.currentTargetBlock !== input.targetBlock) {
      return "stale_target_block";
    }
    if (!this.currentSnapshot || this.venuesByKey.size === 0) return "quote_withdrawn";
    if (!input.pinnedVenueKeys || input.pinnedVenueKeys.length === 0) return null;
    for (const vk of input.pinnedVenueKeys) {
      const cur = this.venuesByKey.get(vk);
      if (!cur || (input.snapshotSeq !== undefined && cur.activeSinceSeq > input.snapshotSeq)) {
        return "quote_withdrawn";
      }
      if (nowMs >= cur.expiresAtMs) return "quote_expired";
    }
    return null;
  }

  async start(): Promise<void> {
    if (!this.stopped && (this.ws !== null || this.reconnectTimer !== null)) return;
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
    this.venuesByKey.clear();
    this.currentTargetBlock = null;
    this.currentTargetSlot = null;
    this.lastEmittedDigest = "";
    this.currentSnapshot = null;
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
      this.connectionEpoch++;
      this.awaitingFullFirstFrame = true;
      this.attempt = 0;
      this.lastFrameAtMs = Date.now();
      this.log("info", `connected epoch=${this.connectionEpoch}`);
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
      const wasActive = this.venuesByKey.size > 0 || this.currentSnapshot !== null;
      const withdrawn = this.collectAllCurrentVenueAddresses();
      if (this.ws === sock) {
        this.ws = null;
        this.connected = false;
      }
      // Disconnect must immediately clear old venue state and wait for fresh full first frame on reconnect!
      this.connectionEpoch++;
      this.awaitingFullFirstFrame = true;
      this.venuesByKey.clear();
      this.currentTargetBlock = null;
      this.currentTargetSlot = null;
      this.lastEmittedDigest = "";
      this.currentSnapshot = null;
      if (wasActive && !this.stopped) {
        this.emitEmptySnapshot(Date.now(), withdrawn);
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
