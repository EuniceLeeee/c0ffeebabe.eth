import type { SanitizedStateDiffOverrides } from "../simulator/state-diff-override.js";

/**
 * Pure types and constants facade for Builder PropAMM State-Stream v2 (`G10.f`).
 *
 * All WebSocket I/O, lossless JSON parsing, venue state accumulation, TTL expiry,
 * quote versioning (`P0-02`), and journal persistence live exclusively in Rust
 * (`state_stream_codec.rs` + `ws_stream.rs` + `state_stream_journal.rs`).
 */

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

export interface BuilderStateStreamConnectivityEvent {
  readonly streamName: string;
  readonly connectionEpoch: number;
  readonly connected: boolean;
  readonly reason: string;
  readonly receivedAtMs: number;
  readonly targetBlock: number | null;
  readonly targetSlot: number | null;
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
