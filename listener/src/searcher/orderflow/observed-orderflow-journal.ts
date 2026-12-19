import assert from "node:assert/strict";
import { createHash, randomUUID, type Hash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { chmod, mkdir, open as fsOpen, readdir, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { keccak256 } from "ethers";
import {
  CONTINUATION_GC_GRACE_MS,
  CONTINUATION_RETAIN_WINDOW_BLOCKS,
} from "../blockscan-live-continuation.js";

const MEV_SHARE_HASH32_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * Official Flashbots MEV-Share single-tx MatchingHash derivation (`mevshare/hints.go`):
 * `MatchingHash = keccak256(onChainTxHashBytes32)`.
 */
export function computeMevShareSingleTxMatchingHash(onChainTxHash: string): string | null {
  if (typeof onChainTxHash !== "string" || !MEV_SHARE_HASH32_RE.test(onChainTxHash)) return null;
  return keccak256(onChainTxHash.toLowerCase()).toLowerCase();
}

/**
 * Single Evidence identity lookup key expansion for MEV-Share:
 * given either a MatchingHash or an on-chain transaction hash, returns `[exactHash, keccak256(exactHash)]`
 * (deduplicated) so journal lookups and frame lookups resolve both identifiers identically.
 */
export function resolveMevShareEvidenceLookupHashes(queryHash: string): readonly string[] {
  if (typeof queryHash !== "string") return Object.freeze([]);
  const norm = queryHash.toLowerCase();
  if (!MEV_SHARE_HASH32_RE.test(norm)) return Object.freeze([]);
  const matching = computeMevShareSingleTxMatchingHash(norm);
  if (matching && matching !== norm) {
    return Object.freeze([norm, matching]);
  }
  return Object.freeze([norm]);
}

/**
 * Single Evidence identity extraction for Live MEV-Share events:
 * always preserves the top-level MatchingHash (`event.hash`, used for submission) and also
 * includes any disclosed on-chain `event.txs[].hash` identifiers so journal attribution
 * resolves both MatchingHash and on-chain tx hash queries.
 */
export function extractMevShareEventEvidenceHashes(event: {
  readonly hash: string;
  readonly txs?: readonly { readonly hash?: string | null }[];
}): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: unknown): void => {
    if (typeof candidate !== "string" || !MEV_SHARE_HASH32_RE.test(candidate)) return;
    const norm = candidate.toLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  add(event.hash);
  if (Array.isArray(event.txs)) {
    for (const tx of event.txs) {
      add(tx?.hash);
    }
  }
  return Object.freeze(out);
}

export const ORDERFLOW_RECORD_VERSION = 1;
export const ORDERFLOW_RECORD_BYTES = 48;
export const ORDERFLOW_SEGMENT_BLOCKS = 64;
export const ORDERFLOW_JOURNAL_DIRNAME = "orderflow-journal";

export const ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_CONNECTED = 0x01;
export const ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED = 0x02;
export const ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_SPAN2 = 0x04;
export const ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_SPAN2 = 0x08;
export const ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED = 0x10;
export const ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED = 0x20;
export const ORDERFLOW_HEAD_FLAG_STATE_STREAM_OTHER_CONNECTED = 0x40;
export const ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED = 0x80;
/** Stored in byte 3 of `head_observed` records (zero in older segments -> `false`). */
export const ORDERFLOW_HEAD_EXT_FLAG_SERVO_SPAN2 = 0x01;
export const ORDERFLOW_HEAD_EXT_FLAG_MEV_SHARE_CONNECTED = 0x02;
export const ORDERFLOW_HEAD_EXT_FLAG_MEV_SHARE_SPAN2 = 0x04;

export type OrderflowRecordKind =
  | "head_observed"
  | "tx_filtered_drop"
  | "tx_admitted"
  | "state_stream_address_observed"
  | "journal_gap_marker"
  | "block_window_sealed"
  | "block_window_integrity";
export type OrderflowTxSource = "mev-blocker" | "public-mempool" | "servo" | "mev-share";
export type OrderflowStateStreamName = "bombora" | "titan-eu" | "other";
export type OrderflowStateStreamAddressRole = "priced" | "stateDiff" | "withdrawn";
export type OrderflowJournalGapReason = "buffer_overflow" | "flush_error";
export type OrderflowBlockSealReason = "head_advanced" | "clean_shutdown";
export type OrderflowDropReason =
  | "none"
  | "unmatched_address"
  | "no_target"
  | "raw_serialize_failed"
  | "static_gas_filtered"
  | "queue_dropped";

const KIND_TO_CODE: Record<OrderflowRecordKind, number> = {
  head_observed: 1,
  tx_filtered_drop: 2,
  tx_admitted: 3,
  state_stream_address_observed: 4,
  journal_gap_marker: 5,
  block_window_sealed: 6,
  block_window_integrity: 7,
};

const CODE_TO_KIND: Record<number, OrderflowRecordKind | undefined> = {
  1: "head_observed",
  2: "tx_filtered_drop",
  3: "tx_admitted",
  4: "state_stream_address_observed",
  5: "journal_gap_marker",
  6: "block_window_sealed",
  7: "block_window_integrity",
};

const SEAL_REASON_TO_CODE: Record<OrderflowBlockSealReason, number> = {
  head_advanced: 1,
  clean_shutdown: 2,
};

const CODE_TO_SEAL_REASON: Record<number, OrderflowBlockSealReason | undefined> = {
  1: "head_advanced",
  2: "clean_shutdown",
};

const SOURCE_TO_CODE: Record<OrderflowTxSource, number> = {
  "mev-blocker": 1,
  "public-mempool": 2,
  servo: 3,
  "mev-share": 4,
};

const CODE_TO_SOURCE: Record<number, OrderflowTxSource | undefined> = {
  1: "mev-blocker",
  2: "public-mempool",
  3: "servo",
  4: "mev-share",
};

const STREAM_TO_CODE: Record<OrderflowStateStreamName, number> = {
  bombora: 1,
  "titan-eu": 2,
  other: 3,
};

const CODE_TO_STREAM: Record<number, OrderflowStateStreamName | undefined> = {
  1: "bombora",
  2: "titan-eu",
  3: "other",
};

const ROLE_TO_CODE: Record<OrderflowStateStreamAddressRole, number> = {
  priced: 1,
  stateDiff: 2,
  withdrawn: 3,
};

const CODE_TO_ROLE: Record<number, OrderflowStateStreamAddressRole | undefined> = {
  1: "priced",
  2: "stateDiff",
  3: "withdrawn",
};

const GAP_REASON_TO_CODE: Record<OrderflowJournalGapReason, number> = {
  buffer_overflow: 1,
  flush_error: 2,
};

const CODE_TO_GAP_REASON: Record<number, OrderflowJournalGapReason | undefined> = {
  1: "buffer_overflow",
  2: "flush_error",
};

const DROP_TO_CODE: Record<OrderflowDropReason, number> = {
  none: 0,
  unmatched_address: 1,
  no_target: 2,
  raw_serialize_failed: 3,
  static_gas_filtered: 4,
  queue_dropped: 5,
};

const CODE_TO_DROP: Record<number, OrderflowDropReason | undefined> = {
  0: "none",
  1: "unmatched_address",
  2: "no_target",
  3: "raw_serialize_failed",
  4: "static_gas_filtered",
  5: "queue_dropped",
};

const HASH32_RE = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS20_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX16_RE = /^[0-9a-fA-F]{16}$/;
const HEX56_RE = /^[0-9a-fA-F]{56}$/;
const SEGMENT_FILE_RE = /^segment-([0-9]+)\.bin$/;
const DEFAULT_MAX_PENDING_BYTES = 8 * 1024 * 1024;

/** Deterministic 8-byte (16 lowercase hex chars) run identifier embedded in 48B integrity seals. */
export function computeOrderflowRunIdHash64(runId: string): string {
  return createHash("sha256").update(runId, "utf8").digest("hex").slice(0, 16);
}

function createBlockIntegrityHash(runIdHash64Hex: string, headBlock: number): Hash {
  const prefix = Buffer.allocUnsafe(12);
  Buffer.from(runIdHash64Hex, "hex").copy(prefix, 0, 0, 8);
  prefix.writeUInt32BE(headBlock >>> 0, 8);
  return createHash("sha256").update(prefix);
}

export function normalizeOrderflowStateStreamName(raw: string | undefined | null): OrderflowStateStreamName {
  const lower = (raw ?? "").trim().toLowerCase();
  if (lower === "bombora" || lower.includes("bombora")) return "bombora";
  if (lower === "titan-eu" || lower.includes("titan")) return "titan-eu";
  return "other";
}

export interface OrderflowHeadFlags {
  readonly mevBlockerConnected: boolean;
  readonly publicMempoolConnected: boolean;
  readonly publicMempoolSpan2: boolean;
  readonly mevBlockerSpan2: boolean;
  readonly stateStreamBomboraConnected?: boolean;
  readonly stateStreamTitanEuConnected?: boolean;
  readonly stateStreamOtherConnected?: boolean;
  readonly servoConnected?: boolean;
  readonly servoSpan2?: boolean;
  readonly mevShareConnected?: boolean;
  readonly mevShareSpan2?: boolean;
}

export function encodeOrderflowHeadFlags(flags: OrderflowHeadFlags): number {
  let mask = 0;
  if (flags.mevBlockerConnected) mask |= ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_CONNECTED;
  if (flags.publicMempoolConnected) mask |= ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED;
  if (flags.publicMempoolSpan2) mask |= ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_SPAN2;
  if (flags.mevBlockerSpan2) mask |= ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_SPAN2;
  if (flags.stateStreamBomboraConnected) mask |= ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED;
  if (flags.stateStreamTitanEuConnected) mask |= ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED;
  if (flags.stateStreamOtherConnected) mask |= ORDERFLOW_HEAD_FLAG_STATE_STREAM_OTHER_CONNECTED;
  if (flags.servoConnected) mask |= ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED;
  return mask & 0xff;
}

export function encodeOrderflowHeadExtFlags(flags: OrderflowHeadFlags): number {
  let ext = 0;
  if (flags.servoSpan2) ext |= ORDERFLOW_HEAD_EXT_FLAG_SERVO_SPAN2;
  if (flags.mevShareConnected) ext |= ORDERFLOW_HEAD_EXT_FLAG_MEV_SHARE_CONNECTED;
  if (flags.mevShareSpan2) ext |= ORDERFLOW_HEAD_EXT_FLAG_MEV_SHARE_SPAN2;
  return ext & 0xff;
}

export function decodeOrderflowHeadFlags(mask: number, extMask = 0): OrderflowHeadFlags {
  return Object.freeze({
    mevBlockerConnected: (mask & ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_CONNECTED) !== 0,
    publicMempoolConnected: (mask & ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED) !== 0,
    publicMempoolSpan2: (mask & ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_SPAN2) !== 0,
    mevBlockerSpan2: (mask & ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_SPAN2) !== 0,
    stateStreamBomboraConnected: (mask & ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED) !== 0,
    stateStreamTitanEuConnected: (mask & ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED) !== 0,
    stateStreamOtherConnected: (mask & ORDERFLOW_HEAD_FLAG_STATE_STREAM_OTHER_CONNECTED) !== 0,
    servoConnected: (mask & ORDERFLOW_HEAD_FLAG_SERVO_CONNECTED) !== 0,
    servoSpan2: (extMask & ORDERFLOW_HEAD_EXT_FLAG_SERVO_SPAN2) !== 0,
    mevShareConnected: (extMask & ORDERFLOW_HEAD_EXT_FLAG_MEV_SHARE_CONNECTED) !== 0,
    mevShareSpan2: (extMask & ORDERFLOW_HEAD_EXT_FLAG_MEV_SHARE_SPAN2) !== 0,
  });
}

export type OrderflowJournalRecord =
  | {
      readonly kind: "head_observed";
      readonly headBlock: number;
      readonly seenAtMs: number;
      readonly hash: string;
      readonly flagsMask: number;
      readonly flags: OrderflowHeadFlags;
    }
  | {
      readonly kind: "tx_filtered_drop" | "tx_admitted";
      readonly source: OrderflowTxSource;
      readonly dropReason: OrderflowDropReason;
      readonly headBlock: number;
      readonly seenAtMs: number;
      readonly hash: string;
    }
  | {
      readonly kind: "state_stream_address_observed";
      readonly stream: OrderflowStateStreamName;
      readonly role: OrderflowStateStreamAddressRole;
      readonly headBlock: number;
      readonly targetBlock: number;
      readonly seenAtMs: number;
      readonly address: string;
    }
  | {
      readonly kind: "journal_gap_marker";
      readonly gapReason: OrderflowJournalGapReason;
      readonly headBlock: number;
      readonly seenAtMs: number;
      readonly droppedCount: number;
    }
  | {
      readonly kind: "block_window_sealed";
      readonly sealReason: OrderflowBlockSealReason;
      readonly headBlock: number;
      readonly seenAtMs: number;
      readonly hash: string;
    }
  | {
      readonly kind: "block_window_integrity";
      readonly sealReason: OrderflowBlockSealReason;
      readonly headBlock: number;
      readonly runIdHash64: string;
      readonly recordCount: number;
      readonly contentDigest28: string;
    };

export interface ObservedTxJournalEvent {
  readonly kind: "tx_filtered_drop" | "tx_admitted";
  readonly source: OrderflowTxSource;
  readonly dropReason?: OrderflowDropReason;
  readonly txHash: string;
  readonly seenAtMs?: number;
}

export interface ObservedStateStreamAddressEvent {
  readonly targetBlock: number;
  readonly stream: OrderflowStateStreamName | string;
  readonly role: OrderflowStateStreamAddressRole;
  readonly address: string;
  readonly seenAtMs?: number;
}

export function resolveOrderflowJournalDirFromContinuationDir(
  continuationDir: string | undefined | null,
): string | null {
  const trimmed = continuationDir?.trim();
  if (!trimmed) return null;
  return join(dirname(resolve(trimmed)), ORDERFLOW_JOURNAL_DIRNAME);
}

export function orderflowSegmentBaseBlock(headBlock: number): number {
  const safe = Math.max(0, Math.trunc(headBlock));
  return Math.floor(safe / ORDERFLOW_SEGMENT_BLOCKS) * ORDERFLOW_SEGMENT_BLOCKS;
}

export function orderflowSegmentFileName(segBase: number): string {
  return `segment-${segBase}.bin`;
}

export function encodeOrderflowRecord(rec: OrderflowJournalRecord): Buffer {
  assert(
    Number.isSafeInteger(rec.headBlock) && rec.headBlock >= 0 && rec.headBlock <= 0xffffffff,
    `invalid orderflow headBlock: ${rec.headBlock}`,
  );
  if (rec.kind === "block_window_integrity") {
    assert(HEX16_RE.test(rec.runIdHash64), `invalid 8-byte orderflow runIdHash64: ${rec.runIdHash64}`);
    assert(
      Number.isSafeInteger(rec.recordCount) && rec.recordCount >= 0 && rec.recordCount <= 0xffffffff,
      `invalid orderflow integrity recordCount: ${rec.recordCount}`,
    );
    assert(HEX56_RE.test(rec.contentDigest28), `invalid 28-byte orderflow contentDigest28: ${rec.contentDigest28}`);
    const buf = Buffer.allocUnsafe(ORDERFLOW_RECORD_BYTES);
    buf[0] = ORDERFLOW_RECORD_VERSION;
    buf[1] = KIND_TO_CODE.block_window_integrity;
    buf[2] = SEAL_REASON_TO_CODE[rec.sealReason];
    buf[3] = 0x01;
    buf.writeUInt32BE(rec.headBlock >>> 0, 4);
    Buffer.from(rec.runIdHash64, "hex").copy(buf, 8, 0, 8);
    buf.writeUInt32BE(rec.recordCount >>> 0, 16);
    Buffer.from(rec.contentDigest28, "hex").copy(buf, 20, 0, 28);
    return buf;
  }
  assert(
    Number.isSafeInteger(rec.seenAtMs) && rec.seenAtMs >= 0,
    `invalid orderflow seenAtMs: ${rec.seenAtMs}`,
  );

  const buf = Buffer.allocUnsafe(ORDERFLOW_RECORD_BYTES);
  buf[0] = ORDERFLOW_RECORD_VERSION;
  buf[1] = KIND_TO_CODE[rec.kind];
  buf.writeUInt32BE(rec.headBlock >>> 0, 4);
  buf.writeBigUInt64BE(BigInt(rec.seenAtMs), 8);

  if (rec.kind === "head_observed") {
    assert(HASH32_RE.test(rec.hash), `invalid 32-byte orderflow hash: ${rec.hash}`);
    buf[2] = rec.flagsMask & 0xff;
    buf[3] = encodeOrderflowHeadExtFlags(rec.flags);
    Buffer.from(rec.hash.slice(2), "hex").copy(buf, 16);
    return buf;
  }
  if (rec.kind === "state_stream_address_observed") {
    assert(ADDRESS20_RE.test(rec.address), `invalid 20-byte orderflow address: ${rec.address}`);
    buf[2] = STREAM_TO_CODE[rec.stream];
    buf[3] = ROLE_TO_CODE[rec.role];
    buf.fill(0, 16, 28);
    Buffer.from(rec.address.slice(2), "hex").copy(buf, 28);
    return buf;
  }
  if (rec.kind === "journal_gap_marker") {
    assert(
      Number.isSafeInteger(rec.droppedCount) && rec.droppedCount >= 0,
      `invalid orderflow droppedCount: ${rec.droppedCount}`,
    );
    buf[2] = GAP_REASON_TO_CODE[rec.gapReason];
    buf[3] = 0;
    buf.fill(0, 16, 40);
    buf.writeBigUInt64BE(BigInt(rec.droppedCount), 40);
    return buf;
  }
  if (rec.kind === "block_window_sealed") {
    assert(HASH32_RE.test(rec.hash), `invalid 32-byte orderflow seal hash: ${rec.hash}`);
    buf[2] = SEAL_REASON_TO_CODE[rec.sealReason];
    buf[3] = 0;
    Buffer.from(rec.hash.slice(2), "hex").copy(buf, 16);
    return buf;
  }

  assert(HASH32_RE.test(rec.hash), `invalid 32-byte orderflow hash: ${rec.hash}`);
  buf[2] = SOURCE_TO_CODE[rec.source];
  buf[3] = DROP_TO_CODE[rec.dropReason];
  Buffer.from(rec.hash.slice(2), "hex").copy(buf, 16);
  return buf;
}

export function decodeOrderflowRecord(buf: Buffer, offset = 0): OrderflowJournalRecord | null {
  if (offset < 0 || offset + ORDERFLOW_RECORD_BYTES > buf.length) return null;
  if (buf[offset] !== ORDERFLOW_RECORD_VERSION) return null;
  const kind = CODE_TO_KIND[buf[offset + 1]!];
  if (!kind) return null;
  const byte2 = buf[offset + 2]!;
  const byte3 = buf[offset + 3]!;
  const headBlock = buf.readUInt32BE(offset + 4);
  if (kind === "block_window_integrity") {
    const sealReason = CODE_TO_SEAL_REASON[byte2];
    if (!sealReason || byte3 !== 0x01) return null;
    const runIdHash64 = buf.subarray(offset + 8, offset + 16).toString("hex");
    const recordCount = buf.readUInt32BE(offset + 16);
    const contentDigest28 = buf.subarray(offset + 20, offset + 48).toString("hex");
    return Object.freeze({
      kind,
      sealReason,
      headBlock,
      runIdHash64,
      recordCount,
      contentDigest28,
    });
  }
  const seenAtBig = buf.readBigUInt64BE(offset + 8);
  if (seenAtBig > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const seenAtMs = Number(seenAtBig);

  if (kind === "head_observed") {
    const hash = "0x" + buf.subarray(offset + 16, offset + 48).toString("hex");
    return Object.freeze({
      kind,
      headBlock,
      seenAtMs,
      hash,
      flagsMask: byte2,
      flags: decodeOrderflowHeadFlags(byte2, byte3),
    });
  }
  if (kind === "state_stream_address_observed") {
    const stream = CODE_TO_STREAM[byte2];
    const role = CODE_TO_ROLE[byte3];
    if (!stream || !role) return null;
    const address = "0x" + buf.subarray(offset + 28, offset + 48).toString("hex");
    return Object.freeze({
      kind,
      stream,
      role,
      headBlock,
      targetBlock: headBlock + 1,
      seenAtMs,
      address,
    });
  }
  if (kind === "journal_gap_marker") {
    const gapReason = CODE_TO_GAP_REASON[byte2];
    if (!gapReason) return null;
    const droppedBig = buf.readBigUInt64BE(offset + 40);
    if (droppedBig > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Object.freeze({
      kind,
      gapReason,
      headBlock,
      seenAtMs,
      droppedCount: Number(droppedBig),
    });
  }
  if (kind === "block_window_sealed") {
    const sealReason = CODE_TO_SEAL_REASON[byte2];
    if (!sealReason) return null;
    const hash = "0x" + buf.subarray(offset + 16, offset + 48).toString("hex");
    return Object.freeze({
      kind,
      sealReason,
      headBlock,
      seenAtMs,
      hash,
    });
  }

  const hash = "0x" + buf.subarray(offset + 16, offset + 48).toString("hex");
  const source = CODE_TO_SOURCE[byte2];
  const dropReason = CODE_TO_DROP[byte3];
  if (!source || !dropReason) return null;
  return Object.freeze({
    kind,
    source,
    dropReason,
    headBlock,
    seenAtMs,
    hash,
  });
}

export interface OrderflowBufferIntegrity {
  readonly records: OrderflowJournalRecord[];
  readonly fullChunks: number;
  readonly truncatedTailBytes: number;
  readonly invalidRecordsSkipped: number;
}

export function decodeOrderflowBufferWithStats(bytes: Buffer): OrderflowBufferIntegrity {
  const fullChunks = Math.floor(bytes.length / ORDERFLOW_RECORD_BYTES);
  const truncatedTailBytes = bytes.length % ORDERFLOW_RECORD_BYTES;
  const records: OrderflowJournalRecord[] = [];
  let invalidRecordsSkipped = 0;
  for (let i = 0; i < fullChunks; i++) {
    const rec = decodeOrderflowRecord(bytes, i * ORDERFLOW_RECORD_BYTES);
    if (rec) {
      records.push(rec);
    } else {
      invalidRecordsSkipped++;
    }
  }
  return Object.freeze({
    records,
    fullChunks,
    truncatedTailBytes,
    invalidRecordsSkipped,
  });
}

export function decodeOrderflowBuffer(bytes: Buffer): OrderflowJournalRecord[] {
  return decodeOrderflowBufferWithStats(bytes).records;
}

export function readOrderflowWindowFileWithIntegrity(windowFilePath: string): OrderflowBufferIntegrity {
  if (!existsSync(windowFilePath)) {
    return Object.freeze({ records: [], fullChunks: 0, truncatedTailBytes: 0, invalidRecordsSkipped: 0 });
  }
  const st = statSync(windowFilePath);
  if (!st.isFile() || st.size === 0) {
    return Object.freeze({ records: [], fullChunks: 0, truncatedTailBytes: 0, invalidRecordsSkipped: 0 });
  }
  return decodeOrderflowBufferWithStats(readFileSync(windowFilePath));
}

export function readOrderflowWindowFile(windowFilePath: string): OrderflowJournalRecord[] {
  return readOrderflowWindowFileWithIntegrity(windowFilePath).records;
}

export interface OrderflowJournalCloseReceipt {
  readonly schema: "orderflow-journal-close-receipt/v1";
  readonly directory: string;
  readonly runId: string;
  readonly runIdHash64: string;
  readonly closedAtMs: number;
  readonly clean: boolean;
  readonly flushErrors: number;
  readonly droppedByOverflow: number;
  readonly recordsQueued: number;
  readonly recordsWritten: number;
  readonly minHeadBlock: number | null;
  readonly maxHeadBlock: number | null;
  readonly lastSealedHeadBlock: number | null;
  readonly unpersistedGapBlocks: readonly number[];
  readonly lastError: string | null;
}

export interface PersistedCloseReceiptOutcome {
  readonly receipt: OrderflowJournalCloseReceipt;
  readonly receiptPath: string | null;
  readonly persistError: string | null;
}

export function persistOrderflowJournalCloseReceipt(
  receipt: OrderflowJournalCloseReceipt,
  targetDir?: string | null,
): PersistedCloseReceiptOutcome {
  const dir = targetDir?.trim() || receipt.directory;
  if (!dir) {
    return Object.freeze({ receipt, receiptPath: null, persistError: null });
  }
  const receiptPath = join(dir, "orderflow-journal-close-receipt.json");
  try {
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 });
    return Object.freeze({ receipt, receiptPath, persistError: null });
  } catch (err) {
    return Object.freeze({
      receipt,
      receiptPath: null,
      persistError: err instanceof Error ? err.message : String(err),
    });
  }
}

export interface ObservedOrderflowJournalOptions {
  readonly directory: string;
  readonly runId?: string;
  readonly flushIntervalMs?: number;
  readonly flushThresholdBytes?: number;
  readonly maxPendingBytes?: number;
  readonly retainBlocks?: number;
  readonly gcGraceMs?: number;
  readonly onError?: (err: Error) => void;
}

/**
 * High-throughput, non-blocking 48-byte binary journal of observed pending tx hashes,
 * builder state-stream PropAMM addresses, gap markers, canonical block-head timestamps,
 * and in-band 48-byte block-window integrity seals (`kind=7`, computed during async batch
 * flushes with zero Wave 1 hot-path blocking).
 */
export class ObservedOrderflowJournal {
  readonly directory: string;
  readonly runId: string;
  readonly runIdHash64: string;
  private readonly flushIntervalMs: number;
  private readonly flushThresholdBytes: number;
  private readonly maxPendingBytes: number;
  private readonly retainBlocks: number;
  private readonly gcGraceMs: number;
  private readonly onError?: (err: Error) => void;

  private dirCreated = false;
  private closed = false;
  private pendingBySeg = new Map<number, Buffer[]>();
  private pendingBytes = 0;
  private pendingGaps = new Map<
    string,
    { headBlock: number; gapReason: OrderflowJournalGapReason; droppedCount: number; seenAtMs: number }
  >();
  private integrityStateByHeadBlock = new Map<number, { hash: Hash; recordCount: number }>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private activeSegBase: number | null = null;
  private activeHandle: FileHandle | null = null;
  private lastGcHeadBlock = -1;
  private lastOpenedHeadBlock = -1;
  private lastOpenedBlockHash = "0x" + "0".repeat(64);
  private minOpenedHeadBlock: number | null = null;
  private maxOpenedHeadBlock: number | null = null;
  private lastSealedHeadBlock: number | null = null;
  private unpersistedGapBlocksSet = new Set<number>();
  private lastFlushError: string | null = null;

  public recordsQueued = 0;
  public recordsWritten = 0;
  public segmentsPruned = 0;
  public droppedByOverflow = 0;
  public flushErrors = 0;

  constructor(opts: ObservedOrderflowJournalOptions) {
    this.directory = resolve(opts.directory);
    this.runId = (opts.runId && opts.runId.trim().length > 0 ? opts.runId.trim() : null) ?? randomUUID();
    this.runIdHash64 = computeOrderflowRunIdHash64(this.runId);
    this.flushIntervalMs = Math.max(10, opts.flushIntervalMs ?? 100);
    this.flushThresholdBytes = Math.max(ORDERFLOW_RECORD_BYTES, opts.flushThresholdBytes ?? 4096);
    this.maxPendingBytes = Math.max(
      ORDERFLOW_RECORD_BYTES * 2,
      opts.maxPendingBytes ?? DEFAULT_MAX_PENDING_BYTES,
    );
    this.retainBlocks = Math.max(ORDERFLOW_SEGMENT_BLOCKS * 2, opts.retainBlocks ?? CONTINUATION_RETAIN_WINDOW_BLOCKS);
    this.gcGraceMs = Math.max(0, opts.gcGraceMs ?? CONTINUATION_GC_GRACE_MS);
    this.onError = opts.onError;
  }

  recordHeadObserved(input: {
    readonly headBlock: number;
    readonly blockHash: string;
    readonly flags: OrderflowHeadFlags;
    readonly seenAtMs?: number;
  }): void {
    if (this.closed) return;
    if (!Number.isSafeInteger(input.headBlock) || input.headBlock <= 0) return;
    if (!HASH32_RE.test(input.blockHash)) return;
    const nowMs = input.seenAtMs ?? Date.now();
    const normHash = input.blockHash.toLowerCase();
    if (this.lastOpenedHeadBlock > 0 && input.headBlock > this.lastOpenedHeadBlock) {
      const sealedBlock = this.lastOpenedHeadBlock;
      this.lastSealedHeadBlock = sealedBlock;
      this.enqueue(
        sealedBlock,
        encodeOrderflowRecord({
          kind: "block_window_sealed",
          sealReason: "head_advanced",
          headBlock: sealedBlock,
          seenAtMs: nowMs,
          hash: this.lastOpenedBlockHash,
        }),
        true,
      );
    }
    this.lastOpenedHeadBlock = input.headBlock;
    this.lastOpenedBlockHash = normHash;
    if (this.minOpenedHeadBlock === null || input.headBlock < this.minOpenedHeadBlock) {
      this.minOpenedHeadBlock = input.headBlock;
    }
    if (this.maxOpenedHeadBlock === null || input.headBlock > this.maxOpenedHeadBlock) {
      this.maxOpenedHeadBlock = input.headBlock;
    }
    const flagsMask = encodeOrderflowHeadFlags(input.flags);
    this.enqueue(
      input.headBlock,
      encodeOrderflowRecord({
        kind: "head_observed",
        headBlock: input.headBlock,
        seenAtMs: nowMs,
        hash: normHash,
        flagsMask,
        flags: input.flags,
      }),
    );
  }

  recordTxEvent(headBlock: number, ev: ObservedTxJournalEvent): void {
    if (this.closed) return;
    if (!Number.isSafeInteger(headBlock) || headBlock <= 0) return;
    if (!HASH32_RE.test(ev.txHash)) return;
    const dropReason: OrderflowDropReason =
      ev.kind === "tx_admitted" ? "none" : (ev.dropReason ?? "unmatched_address");
    this.enqueue(
      headBlock,
      encodeOrderflowRecord({
        kind: ev.kind,
        source: ev.source,
        dropReason,
        headBlock,
        seenAtMs: ev.seenAtMs ?? Date.now(),
        hash: ev.txHash.toLowerCase(),
      }),
    );
  }

  recordStateStreamAddress(ev: ObservedStateStreamAddressEvent): void {
    if (this.closed) return;
    if (!Number.isSafeInteger(ev.targetBlock) || ev.targetBlock < 1) return;
    if (!ADDRESS20_RE.test(ev.address)) return;
    const headBlock = ev.targetBlock - 1;
    this.enqueue(
      headBlock,
      encodeOrderflowRecord({
        kind: "state_stream_address_observed",
        stream: normalizeOrderflowStateStreamName(ev.stream),
        role: ev.role,
        headBlock,
        targetBlock: ev.targetBlock,
        seenAtMs: ev.seenAtMs ?? Date.now(),
        address: ev.address.toLowerCase(),
      }),
    );
  }

  recordGapMarker(input: {
    readonly headBlock: number;
    readonly gapReason: OrderflowJournalGapReason;
    readonly droppedCount: number;
    readonly seenAtMs?: number;
  }): void {
    if (this.closed) return;
    if (!Number.isSafeInteger(input.headBlock) || input.headBlock < 0) return;
    const droppedCount = Math.max(0, Math.trunc(input.droppedCount));
    this.enqueue(
      input.headBlock,
      encodeOrderflowRecord({
        kind: "journal_gap_marker",
        gapReason: input.gapReason,
        headBlock: input.headBlock,
        seenAtMs: input.seenAtMs ?? Date.now(),
        droppedCount,
      }),
      true,
    );
  }

  private notePendingGap(headBlock: number, gapReason: OrderflowJournalGapReason, droppedCount: number, seenAtMs: number): void {
    const key = `${headBlock}:${gapReason}`;
    const existing = this.pendingGaps.get(key);
    if (existing) {
      existing.droppedCount += droppedCount;
      existing.seenAtMs = seenAtMs;
      return;
    }
    if (this.pendingGaps.size >= 256) {
      const oldestKey = this.pendingGaps.keys().next().value;
      if (oldestKey !== undefined) this.pendingGaps.delete(oldestKey);
    }
    this.pendingGaps.set(key, { headBlock, gapReason, droppedCount, seenAtMs });
  }

  private scheduleFlushTimer(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  private enqueue(headBlock: number, encoded: Buffer, bypassOverflowCap = false): void {
    if (!bypassOverflowCap && this.pendingBytes + encoded.length > this.maxPendingBytes) {
      this.droppedByOverflow++;
      this.notePendingGap(headBlock, "buffer_overflow", 1, Date.now());
      this.scheduleFlushTimer();
      return;
    }
    const segBase = orderflowSegmentBaseBlock(headBlock);
    let list = this.pendingBySeg.get(segBase);
    if (!list) {
      list = [];
      this.pendingBySeg.set(segBase, list);
    }
    list.push(encoded);
    this.pendingBytes += encoded.length;
    this.recordsQueued++;

    if (this.pendingBytes >= this.flushThresholdBytes) {
      if (this.flushTimer !== null) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      void this.flush();
      return;
    }
    this.scheduleFlushTimer();
  }

  async flush(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingGaps.size > 0) {
      for (const gap of this.pendingGaps.values()) {
        const segBase = orderflowSegmentBaseBlock(gap.headBlock);
        let list = this.pendingBySeg.get(segBase);
        if (!list) {
          list = [];
          this.pendingBySeg.set(segBase, list);
        }
        list.push(
          encodeOrderflowRecord({
            kind: "journal_gap_marker",
            gapReason: gap.gapReason,
            headBlock: gap.headBlock,
            seenAtMs: gap.seenAtMs,
            droppedCount: gap.droppedCount,
          }),
        );
        this.recordsQueued++;
      }
      this.pendingGaps.clear();
    }
    if (this.pendingBySeg.size === 0) {
      await this.flushChain;
      return;
    }
    const batch = this.pendingBySeg;
    this.pendingBySeg = new Map();
    this.pendingBytes = 0;

    // Track exact affected headBlocks per segment so a multi-block / multi-segment
    // I/O failure records a durable gap for EVERY unwritten block, never only the highest block.
    const countsBySegAndBlock = new Map<number, Map<number, number>>();
    for (const [segBase, chunks] of batch.entries()) {
      const byBlock = new Map<number, number>();
      for (const chunk of chunks) {
        if (chunk.length >= 8) {
          const blk = chunk.readUInt32BE(4);
          byBlock.set(blk, (byBlock.get(blk) ?? 0) + 1);
        }
      }
      countsBySegAndBlock.set(segBase, byBlock);
    }

    const writtenSegBases = new Set<number>();
    const run = async () => {
      if (!this.dirCreated) {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        await chmod(this.directory, 0o700).catch(() => {});
        this.dirCreated = true;
      }
      const segBases = [...batch.keys()].sort((a, b) => a - b);
      let highestSegBase = -1;
      for (const segBase of segBases) {
        const chunks = batch.get(segBase);
        if (!chunks || chunks.length === 0) continue;
        // Compute rolling per-headBlock SHA-256 & recordCount off the Wave 1 hot path
        // inside the existing async batch flush; append 48B `kind=7` integrity seals
        // right alongside `block_window_sealed` in the same write syscall.
        const outChunks: Buffer[] = [];
        for (const chunk of chunks) {
          outChunks.push(chunk);
          if (chunk.length !== ORDERFLOW_RECORD_BYTES) continue;
          const kindCode = chunk[1]!;
          if (kindCode === KIND_TO_CODE.block_window_integrity) continue;
          const blk = chunk.readUInt32BE(4);
          let st = this.integrityStateByHeadBlock.get(blk);
          if (!st) {
            st = { hash: createBlockIntegrityHash(this.runIdHash64, blk), recordCount: 0 };
            this.integrityStateByHeadBlock.set(blk, st);
          }
          st.hash.update(chunk);
          st.recordCount++;
          if (kindCode === KIND_TO_CODE.block_window_sealed) {
            const sealReason = CODE_TO_SEAL_REASON[chunk[2]!] ?? "head_advanced";
            const contentDigest28 = st.hash.copy().digest("hex").slice(0, 56);
            const integrityChunk = encodeOrderflowRecord({
              kind: "block_window_integrity",
              sealReason,
              headBlock: blk,
              runIdHash64: this.runIdHash64,
              recordCount: st.recordCount,
              contentDigest28,
            });
            outChunks.push(integrityChunk);
            this.recordsQueued++;
            this.integrityStateByHeadBlock.delete(blk);
            if (this.integrityStateByHeadBlock.size > 256) {
              const evictBelow = blk - 256;
              for (const staleBlk of this.integrityStateByHeadBlock.keys()) {
                if (staleBlk < evictBelow) this.integrityStateByHeadBlock.delete(staleBlk);
              }
            }
          }
        }
        const combined = outChunks.length === 1 ? outChunks[0]! : Buffer.concat(outChunks);
        const handle = await this.openSegmentHandle(segBase);
        const writeRes = await handle.write(combined);
        if (writeRes.bytesWritten !== combined.length) {
          throw new Error(
            `short write to ${orderflowSegmentFileName(segBase)}: ${writeRes.bytesWritten}/${combined.length} bytes`,
          );
        }
        writtenSegBases.add(segBase);
        const writtenBlocks = countsBySegAndBlock.get(segBase);
        if (writtenBlocks) {
          for (const blk of writtenBlocks.keys()) {
            this.unpersistedGapBlocksSet.delete(blk);
          }
        }
        this.recordsWritten += outChunks.length;
        if (segBase > highestSegBase) highestSegBase = segBase;
      }
      if (
        highestSegBase >= 0 &&
        (this.lastGcHeadBlock < 0 || highestSegBase >= this.lastGcHeadBlock + ORDERFLOW_SEGMENT_BLOCKS)
      ) {
        this.lastGcHeadBlock = highestSegBase;
        await this.pruneExpiredSegments(highestSegBase + ORDERFLOW_SEGMENT_BLOCKS - 1);
      }
    };

    this.flushChain = this.flushChain.then(run).catch((err) => {
      this.flushErrors++;
      this.lastFlushError = err instanceof Error ? err.message : String(err);
      const nowMs = Date.now();
      for (const [segBase, byBlock] of countsBySegAndBlock.entries()) {
        if (writtenSegBases.has(segBase)) continue;
        for (const [blk, count] of byBlock.entries()) {
          if (count <= 0) continue;
          this.unpersistedGapBlocksSet.add(blk);
          this.notePendingGap(blk, "flush_error", count, nowMs);
        }
      }
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
    });
    await this.flushChain;
  }

  private async openSegmentHandle(segBase: number): Promise<FileHandle> {
    if (this.activeHandle !== null && this.activeSegBase === segBase) {
      return this.activeHandle;
    }
    if (this.activeHandle !== null) {
      const prev = this.activeHandle;
      this.activeHandle = null;
      this.activeSegBase = null;
      await prev.datasync().catch(() => {});
      await prev.close().catch(() => {});
    }
    const filePath = join(this.directory, orderflowSegmentFileName(segBase));
    const handle = await fsOpen(filePath, "a", 0o600);
    await chmod(filePath, 0o600).catch(() => {});
    this.activeSegBase = segBase;
    this.activeHandle = handle;
    return handle;
  }

  async pruneExpiredSegments(currentHeadBlock: number, nowMs = Date.now()): Promise<readonly string[]> {
    if (!existsSync(this.directory)) return [];
    const minRetainedBlock = Math.max(0, currentHeadBlock - this.retainBlocks);
    const cutoffMs = nowMs - this.gcGraceMs;
    const entries = await readdir(this.directory);
    const deleted: string[] = [];
    for (const name of entries) {
      const m = SEGMENT_FILE_RE.exec(name);
      if (!m) continue;
      const segBase = Number(m[1]);
      if (!Number.isSafeInteger(segBase)) continue;
      const segMaxBlock = segBase + ORDERFLOW_SEGMENT_BLOCKS - 1;
      if (segMaxBlock >= minRetainedBlock) continue;
      if (segBase === this.activeSegBase) continue;
      const fullPath = join(this.directory, name);
      try {
        const st = await stat(fullPath);
        if (!st.isFile() || st.mtimeMs >= cutoffMs) continue;
        await unlink(fullPath);
        deleted.push(name);
        this.segmentsPruned++;
      } catch {
        // Ignore concurrent removal.
      }
    }
    return deleted;
  }

  healthReceipt(): OrderflowJournalCloseReceipt {
    const unpersisted = [...this.unpersistedGapBlocksSet].sort((a, b) => a - b);
    return Object.freeze({
      schema: "orderflow-journal-close-receipt/v1" as const,
      directory: this.directory,
      runId: this.runId,
      runIdHash64: this.runIdHash64,
      closedAtMs: Date.now(),
      clean:
        this.flushErrors === 0 &&
        this.droppedByOverflow === 0 &&
        this.pendingGaps.size === 0 &&
        unpersisted.length === 0,
      flushErrors: this.flushErrors,
      droppedByOverflow: this.droppedByOverflow,
      recordsQueued: this.recordsQueued,
      recordsWritten: this.recordsWritten,
      minHeadBlock: this.minOpenedHeadBlock,
      maxHeadBlock: this.maxOpenedHeadBlock,
      lastSealedHeadBlock: this.lastSealedHeadBlock,
      unpersistedGapBlocks: Object.freeze(unpersisted),
      lastError: this.lastFlushError,
    });
  }

  async close(): Promise<OrderflowJournalCloseReceipt> {
    if (this.closed) {
      await this.flushChain;
      return this.healthReceipt();
    }
    if (this.lastOpenedHeadBlock > 0 && this.lastSealedHeadBlock !== this.lastOpenedHeadBlock) {
      const sealedBlock = this.lastOpenedHeadBlock;
      this.lastSealedHeadBlock = sealedBlock;
      this.enqueue(
        sealedBlock,
        encodeOrderflowRecord({
          kind: "block_window_sealed",
          sealReason: "clean_shutdown",
          headBlock: sealedBlock,
          seenAtMs: Date.now(),
          hash: this.lastOpenedBlockHash,
        }),
        true,
      );
    }
    this.closed = true;
    await this.flush();
    if (this.activeHandle !== null) {
      const h = this.activeHandle;
      this.activeHandle = null;
      this.activeSegBase = null;
      try {
        await h.datasync();
      } catch (err) {
        this.flushErrors++;
        this.lastFlushError = err instanceof Error ? err.message : String(err);
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
      try {
        await h.close();
      } catch (err) {
        this.flushErrors++;
        this.lastFlushError = err instanceof Error ? err.message : String(err);
        this.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
    return this.healthReceipt();
  }
}

export type OrderflowVisibilityStatus =
  | "JOURNAL_UNAVAILABLE"
  | "TRIGGER_DISABLED_IN_LIVE"
  | "EVIDENCE_INCOMPLETE"
  | "SEEN_ADMITTED"
  | "SEEN_ADMITTED_SPAN_EXPIRED"
  | "SEEN_DROPPED_BY_ADMISSION"
  | "SEEN_TOO_LATE"
  | "SEEN_STATE_STREAM"
  | "STATE_STREAM_WITHDRAWN_ONLY"
  | "STATE_STREAM_ADDRESS_NOT_SEEN"
  | "NOT_SEEN_IN_WINDOW";

export type OrderflowTxVisibilityStatus =
  | "SEEN_ADMITTED"
  | "SEEN_ADMITTED_SPAN_EXPIRED"
  | "SEEN_DROPPED_BY_ADMISSION"
  | "SEEN_TOO_LATE"
  | "NOT_SEEN_IN_WINDOW"
  | "TRIGGER_DISABLED_IN_LIVE"
  | "EVIDENCE_INCOMPLETE"
  | "JOURNAL_UNAVAILABLE"
  | "NO_TX_HASH";

export type OrderflowStateStreamVisibilityStatus =
  | "SEEN_STATE_STREAM"
  | "STATE_STREAM_COINCIDENTAL_MATCH"
  | "STATE_STREAM_WITHDRAWN_ONLY"
  | "STATE_STREAM_ADDRESS_NOT_SEEN"
  | "STATE_STREAM_EVIDENCE_INCOMPLETE"
  | "STATE_STREAM_TELEMETRY_UNAVAILABLE"
  | "STATE_STREAM_NOT_APPLICABLE";

export type OrderflowEvidenceGapReason =
  | "journal_gap_marker"
  | "reorg_mixed_head"
  | "missing_target_head"
  | "missing_block_seal"
  | "block_hash_mismatch"
  | "run_id_mismatch"
  | "record_integrity_mismatch"
  | "truncated_tail"
  | "corrupt_records"
  | "missing_segment"
  | "io_error"
  | "touch_bindings_unavailable"
  | "multiple";

export interface StateStreamVisibilityMatch {
  readonly stream: OrderflowStateStreamName;
  readonly role: OrderflowStateStreamAddressRole;
  readonly address: string;
  readonly firstSeenAtMs: number;
}

export interface StateStreamRoleEvidence {
  readonly pricedMatch: StateStreamVisibilityMatch | null;
  readonly verifiedStateDiffMatch: StateStreamVisibilityMatch | null;
  readonly coincidentalClueMatch: StateStreamVisibilityMatch | null;
  readonly withdrawnOnly: boolean;
}

export interface OrderflowVisibilityClassifyOptions {
  /** Legacy flat candidate pool / call-target 20-byte addresses (backward compatibility). */
  readonly candidateAddresses?: readonly string[];
  /** Role-strict: pool addresses allowed to match journal `role="priced"` (and `withdrawn`). */
  readonly pricedPoolAddresses?: readonly string[];
  /** Role-strict: edge-verified oracle / storage targets allowed to match journal `role="stateDiff"` (and `withdrawn`). */
  readonly verifiedStateDiffAddresses?: readonly string[];
  /** Role-strict weak clue (e.g. unverified `victimTxTo`): matches `stateDiff` ONLY as `STATE_STREAM_COINCIDENTAL_MATCH`. */
  readonly coincidentalStateDiffClueAddresses?: readonly string[];
  /** True when the trade touches an oracleTouch / PropAMM family that is eligible for builder state-stream quotes. */
  readonly isPropAmmCandidate?: boolean;
  /** Optional canonical parent block hash (`targetBlock - 1`) to verify against journal head/seal records. */
  readonly expectedParentBlockHash?: string | null;
  /** Optional canonical target block hash (`targetBlock`) to verify against journal head/seal records. */
  readonly expectedTargetBlockHash?: string | null;
  /** Optional expected Live runId to verify against `block_window_integrity.runIdHash64`. */
  readonly expectedRunId?: string | null;
  /** Require a matching `block_window_sealed` + `block_window_integrity` seal for `targetBlock - 1`. */
  readonly requireBlockSeal?: boolean;
}

export interface VictimOrderflowVisibilityReport {
  readonly status: OrderflowVisibilityStatus;
  /** Orthogonal transaction-hash channel visibility (independent of state-stream address visibility). */
  readonly txVisibilityStatus?: OrderflowTxVisibilityStatus;
  /** Orthogonal state-stream address visibility (independent of tx-hash channel visibility). */
  readonly stateStreamStatus?: OrderflowStateStreamVisibilityStatus;
  readonly victimTxHash: string;
  readonly targetBlock: number;
  readonly firstSeenHeadBlock: number | null;
  readonly firstSeenAtMs: number | null;
  readonly headObservedAtMs: number | null;
  readonly source: OrderflowTxSource | null;
  readonly dropReason: OrderflowDropReason | null;
  readonly liveFlagsAtParentHead: OrderflowHeadFlags | null;
  readonly stateStreamMatch?: StateStreamVisibilityMatch | null;
  /** Preserves both priced-pool and verified stateDiff evidence when both exist, plus coincidental clues. */
  readonly stateStreamEvidence?: StateStreamRoleEvidence | null;
  /** True when the candidate address appeared ONLY as `withdrawn` for targetBlock (no active priced/stateDiff). */
  readonly stateStreamWithdrawnOnly?: boolean;
  readonly evidenceIncomplete?: boolean;
  readonly evidenceGapReason?: OrderflowEvidenceGapReason | null;
  readonly stateStreamTelemetryAvailable?: boolean;
}

export type StateStreamAddressObservation = Extract<
  OrderflowJournalRecord,
  { readonly kind: "state_stream_address_observed" }
>;

export type JournalGapMarkerRecord = Extract<
  OrderflowJournalRecord,
  { readonly kind: "journal_gap_marker" }
>;

export type BlockWindowSealedRecord = Extract<
  OrderflowJournalRecord,
  { readonly kind: "block_window_sealed" }
>;

export type BlockWindowIntegrityRecord = Extract<
  OrderflowJournalRecord,
  { readonly kind: "block_window_integrity" }
>;

export interface OrderflowWindowIntegrityInput {
  readonly truncatedTailBytes?: number;
  readonly invalidRecordsSkipped?: number;
  readonly missingSegmentFiles?: readonly string[];
  readonly ioErrorCount?: number;
  readonly expectedBlockHashByBlock?: ReadonlyMap<number, string>;
  readonly expectedRunId?: string | null;
  readonly requireBlockSeal?: boolean;
}

export interface OrderflowWindowIntegritySummary {
  readonly truncatedTailBytes: number;
  readonly invalidRecordsSkipped: number;
  readonly missingSegmentFiles: readonly string[];
  readonly ioErrorCount: number;
  readonly sealedHeadBlocks: ReadonlySet<number>;
  readonly hasBlockSealTelemetry: boolean;
  readonly hasIntegrityTelemetry: boolean;
  readonly requireBlockSeal: boolean;
  readonly integrityVerifiedBlocks: ReadonlySet<number>;
  readonly integrityMismatchBlocks: ReadonlySet<number>;
  readonly blockHashMismatchBlocks: ReadonlySet<number>;
  readonly runIdMismatchBlocks: ReadonlySet<number>;
  readonly runIdHashByHeadBlock: ReadonlyMap<number, string>;
  readonly observedRunIdHashes: ReadonlySet<string>;
  readonly hasCorruption: boolean;
}

export interface IndexedOrderflowWindow {
  readonly headByBlock: ReadonlyMap<
    number,
    {
      readonly seenAtMs: number;
      readonly blockHash: string;
      readonly flags: OrderflowHeadFlags;
      readonly distinctHashCount: number;
    }
  >;
  readonly reorgHeadBlocks: ReadonlySet<number>;
  readonly txRecordsByHash: ReadonlyMap<
    string,
    ReadonlyArray<Extract<OrderflowJournalRecord, { readonly kind: "tx_filtered_drop" | "tx_admitted" }>>
  >;
  readonly stateStreamByTargetBlock: ReadonlyMap<number, ReadonlyArray<StateStreamAddressObservation>>;
  readonly gapMarkersByHeadBlock: ReadonlyMap<number, ReadonlyArray<JournalGapMarkerRecord>>;
  readonly evidenceIncompleteBlocks: ReadonlySet<number>;
  readonly hasStateStreamTelemetry: boolean;
  readonly integrity: OrderflowWindowIntegritySummary;
  readonly allRecords: readonly OrderflowJournalRecord[];
}

const STATE_STREAM_HEAD_FLAGS_MASK =
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED |
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED |
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_OTHER_CONNECTED;

/**
 * Appends canonical `block_window_sealed` (kind=6) + `block_window_integrity` (kind=7) pairs
 * for closed blocks in a synthetic in-memory record array (used by unit test fixtures that
 * construct `OrderflowJournalRecord[]` directly instead of writing through `ObservedOrderflowJournal`).
 */
export function appendOrderflowBlockIntegritySeals(
  records: readonly OrderflowJournalRecord[],
  runId = "synthetic-test-run",
  options?: { readonly sealTailBlocks?: readonly number[] },
): readonly OrderflowJournalRecord[] {
  const out: OrderflowJournalRecord[] = [...records];
  const runIdHash64 = computeOrderflowRunIdHash64(runId);
  const tailBlockSet = new Set(options?.sealTailBlocks ?? []);
  const headsByBlock = new Map<number, Extract<OrderflowJournalRecord, { readonly kind: "head_observed" }>>();
  const existingSealed = new Set<number>();
  const existingIntegrity = new Set<number>();
  for (const rec of records) {
    if (rec.kind === "head_observed" && !headsByBlock.has(rec.headBlock)) {
      headsByBlock.set(rec.headBlock, rec);
    } else if (rec.kind === "block_window_sealed") {
      existingSealed.add(rec.headBlock);
    } else if (rec.kind === "block_window_integrity") {
      existingIntegrity.add(rec.headBlock);
    }
  }
  const headBlocks = [...headsByBlock.keys()].sort((a, b) => a - b);
  for (const blk of headBlocks) {
    const nextHead = headsByBlock.get(blk + 1);
    const isCleanShutdownTail = !nextHead && tailBlockSet.has(blk);
    if (!nextHead && !isCleanShutdownTail) continue;
    const head = headsByBlock.get(blk)!;
    const sealReason = nextHead ? "head_advanced" : "clean_shutdown";
    if (!existingSealed.has(blk)) {
      out.push({
        kind: "block_window_sealed",
        headBlock: blk,
        seenAtMs: nextHead ? nextHead.seenAtMs : head.seenAtMs + 1_000,
        hash: head.hash,
        sealReason,
      });
    }
    if (!existingIntegrity.has(blk)) {
      const nonIntegrityForBlk = out.filter(
        (r) => r.kind !== "block_window_integrity" && r.headBlock === blk,
      );
      const h = createBlockIntegrityHash(runIdHash64, blk);
      for (const r of nonIntegrityForBlk) {
        h.update(encodeOrderflowRecord(r));
      }
      out.push({
        kind: "block_window_integrity",
        headBlock: blk,
        sealReason,
        runIdHash64,
        recordCount: nonIntegrityForBlk.length,
        contentDigest28: h.digest("hex").slice(0, 56),
      });
    }
  }
  return out;
}

export function indexOrderflowWindowRecords(
  records: readonly OrderflowJournalRecord[],
  integrityInput?: OrderflowWindowIntegrityInput,
): IndexedOrderflowWindow {
  const headByBlockRaw = new Map<
    number,
    { seenAtMs: number; blockHash: string; flagsMask: number; extFlagsMask: number; hashes: Set<string> }
  >();
  const reorgHeadBlocks = new Set<number>();
  const txRecordsByHash = new Map<
    string,
    Array<Extract<OrderflowJournalRecord, { readonly kind: "tx_filtered_drop" | "tx_admitted" }>>
  >();
  const stateStreamByTargetBlock = new Map<number, StateStreamAddressObservation[]>();
  const gapMarkersByHeadBlock = new Map<number, JournalGapMarkerRecord[]>();
  const evidenceIncompleteBlocks = new Set<number>();
  const sealedHeadBlocks = new Set<number>();
  const sealHashesByBlock = new Map<number, Set<string>>();
  const rawNonIntegrityByBlock = new Map<number, Buffer[]>();
  const integrityRecordsByBlock = new Map<number, BlockWindowIntegrityRecord[]>();
  const observedRunIdHashes = new Set<string>();
  let hasStateStreamTelemetry = false;

  for (const rec of records) {
    if (rec.kind === "block_window_integrity") {
      observedRunIdHashes.add(rec.runIdHash64.toLowerCase());
      let igList = integrityRecordsByBlock.get(rec.headBlock);
      if (!igList) {
        igList = [];
        integrityRecordsByBlock.set(rec.headBlock, igList);
      }
      igList.push(rec);
      continue;
    }

    let rawList = rawNonIntegrityByBlock.get(rec.headBlock);
    if (!rawList) {
      rawList = [];
      rawNonIntegrityByBlock.set(rec.headBlock, rawList);
    }
    rawList.push(encodeOrderflowRecord(rec));

    if (rec.kind === "head_observed") {
      if ((rec.flagsMask & STATE_STREAM_HEAD_FLAGS_MASK) !== 0) {
        hasStateStreamTelemetry = true;
      }
      const normBlockHash = rec.hash.toLowerCase();
      const recExtFlagsMask = encodeOrderflowHeadExtFlags(rec.flags);
      const prev = headByBlockRaw.get(rec.headBlock);
      if (!prev) {
        headByBlockRaw.set(rec.headBlock, {
          seenAtMs: rec.seenAtMs,
          blockHash: normBlockHash,
          flagsMask: rec.flagsMask,
          extFlagsMask: recExtFlagsMask,
          hashes: new Set([normBlockHash]),
        });
      } else {
        prev.hashes.add(normBlockHash);
        if (prev.hashes.size > 1) {
          reorgHeadBlocks.add(rec.headBlock);
        }
        if (rec.seenAtMs < prev.seenAtMs) {
          prev.seenAtMs = rec.seenAtMs;
          prev.blockHash = normBlockHash;
        }
        // Only merge trigger flags across records describing the SAME block hash;
        // conflicting hashes at the same height are isolated via `reorgHeadBlocks`.
        if (prev.hashes.size === 1) {
          prev.flagsMask |= rec.flagsMask;
          prev.extFlagsMask |= recExtFlagsMask;
        }
      }
    } else if (rec.kind === "state_stream_address_observed") {
      hasStateStreamTelemetry = true;
      let arr = stateStreamByTargetBlock.get(rec.targetBlock);
      if (!arr) {
        arr = [];
        stateStreamByTargetBlock.set(rec.targetBlock, arr);
      }
      arr.push(rec);
    } else if (rec.kind === "journal_gap_marker") {
      let arr = gapMarkersByHeadBlock.get(rec.headBlock);
      if (!arr) {
        arr = [];
        gapMarkersByHeadBlock.set(rec.headBlock, arr);
      }
      arr.push(rec);
      evidenceIncompleteBlocks.add(rec.headBlock);
      evidenceIncompleteBlocks.add(rec.headBlock + 1);
    } else if (rec.kind === "block_window_sealed") {
      sealedHeadBlocks.add(rec.headBlock);
      let sHashes = sealHashesByBlock.get(rec.headBlock);
      if (!sHashes) {
        sHashes = new Set<string>();
        sealHashesByBlock.set(rec.headBlock, sHashes);
      }
      sHashes.add(rec.hash.toLowerCase());
    } else {
      const h = rec.hash.toLowerCase();
      let arr = txRecordsByHash.get(h);
      if (!arr) {
        arr = [];
        txRecordsByHash.set(h, arr);
      }
      arr.push(rec);
    }
  }

  const integrityVerifiedBlocks = new Set<number>();
  const integrityMismatchBlocks = new Set<number>();
  const blockHashMismatchBlocks = new Set<number>();
  const runIdMismatchBlocks = new Set<number>();
  const runIdHashByHeadBlock = new Map<number, string>();
  const expectedRunIdHash64 =
    integrityInput?.expectedRunId && integrityInput.expectedRunId.trim().length > 0
      ? computeOrderflowRunIdHash64(integrityInput.expectedRunId.trim())
      : null;

  const allObservedBlocks = new Set<number>([
    ...headByBlockRaw.keys(),
    ...sealedHeadBlocks,
    ...integrityRecordsByBlock.keys(),
    ...rawNonIntegrityByBlock.keys(),
  ]);
  for (const blk of allObservedBlocks) {
    const headEntry = headByBlockRaw.get(blk);
    const sealHashes = sealHashesByBlock.get(blk);
    const expectedBlkHash = integrityInput?.expectedBlockHashByBlock?.get(blk)?.toLowerCase();

    if (sealHashes && sealHashes.size > 1) {
      blockHashMismatchBlocks.add(blk);
    }
    if (headEntry && sealHashes) {
      for (const sh of sealHashes) {
        if (sh !== headEntry.blockHash) {
          blockHashMismatchBlocks.add(blk);
          break;
        }
      }
    }
    if (expectedBlkHash) {
      if (headEntry && headEntry.blockHash !== expectedBlkHash) {
        blockHashMismatchBlocks.add(blk);
      }
      if (sealHashes) {
        for (const sh of sealHashes) {
          if (sh !== expectedBlkHash) {
            blockHashMismatchBlocks.add(blk);
            break;
          }
        }
      }
    }

    const igList = integrityRecordsByBlock.get(blk);
    if (igList && igList.length > 0) {
      const distinctRuns = new Set(igList.map((g) => g.runIdHash64.toLowerCase()));
      const firstRun = igList[0]!.runIdHash64.toLowerCase();
      runIdHashByHeadBlock.set(blk, firstRun);
      if (distinctRuns.size > 1) {
        runIdMismatchBlocks.add(blk);
      }
      if (expectedRunIdHash64 && ![...distinctRuns].every((r) => r === expectedRunIdHash64)) {
        runIdMismatchBlocks.add(blk);
      }
      if (igList.length !== 1) {
        integrityMismatchBlocks.add(blk);
      } else {
        const ig = igList[0]!;
        const chunks = rawNonIntegrityByBlock.get(blk) ?? [];
        const h = createBlockIntegrityHash(ig.runIdHash64.toLowerCase(), blk);
        for (const c of chunks) h.update(c);
        const actualDigest28 = h.digest("hex").slice(0, 56);
        if (chunks.length !== ig.recordCount || actualDigest28 !== ig.contentDigest28.toLowerCase()) {
          integrityMismatchBlocks.add(blk);
        } else {
          integrityVerifiedBlocks.add(blk);
        }
      }
    }
  }

  const headByBlock = new Map<
    number,
    {
      readonly seenAtMs: number;
      readonly blockHash: string;
      readonly flags: OrderflowHeadFlags;
      readonly distinctHashCount: number;
    }
  >();
  for (const [blk, entry] of headByBlockRaw.entries()) {
    headByBlock.set(
      blk,
      Object.freeze({
        seenAtMs: entry.seenAtMs,
        blockHash: entry.blockHash,
        flags: decodeOrderflowHeadFlags(entry.flagsMask, entry.extFlagsMask),
        distinctHashCount: entry.hashes.size,
      }),
    );
  }
  for (const arr of txRecordsByHash.values()) {
    arr.sort((a, b) => a.headBlock - b.headBlock || a.seenAtMs - b.seenAtMs);
  }
  for (const arr of stateStreamByTargetBlock.values()) {
    arr.sort((a, b) => a.seenAtMs - b.seenAtMs || a.address.localeCompare(b.address));
  }
  const truncatedTailBytes = Math.max(0, Math.trunc(integrityInput?.truncatedTailBytes ?? 0));
  const invalidRecordsSkipped = Math.max(0, Math.trunc(integrityInput?.invalidRecordsSkipped ?? 0));
  const missingSegmentFiles = Object.freeze([...(integrityInput?.missingSegmentFiles ?? [])]);
  const ioErrorCount = Math.max(0, Math.trunc(integrityInput?.ioErrorCount ?? 0));
  const integrity: OrderflowWindowIntegritySummary = Object.freeze({
    truncatedTailBytes,
    invalidRecordsSkipped,
    missingSegmentFiles,
    ioErrorCount,
    sealedHeadBlocks,
    hasBlockSealTelemetry: sealedHeadBlocks.size > 0,
    hasIntegrityTelemetry: integrityRecordsByBlock.size > 0,
    requireBlockSeal: Boolean(integrityInput?.requireBlockSeal),
    integrityVerifiedBlocks,
    integrityMismatchBlocks,
    blockHashMismatchBlocks,
    runIdMismatchBlocks,
    runIdHashByHeadBlock,
    observedRunIdHashes,
    hasCorruption:
      truncatedTailBytes > 0 ||
      invalidRecordsSkipped > 0 ||
      missingSegmentFiles.length > 0 ||
      ioErrorCount > 0 ||
      integrityMismatchBlocks.size > 0 ||
      blockHashMismatchBlocks.size > 0 ||
      runIdMismatchBlocks.size > 0,
  });
  return Object.freeze({
    headByBlock,
    reorgHeadBlocks,
    txRecordsByHash,
    stateStreamByTargetBlock,
    gapMarkersByHeadBlock,
    evidenceIncompleteBlocks,
    hasStateStreamTelemetry,
    integrity,
    allRecords: records,
  });
}

export function indexOrderflowWindowFile(
  windowFilePath: string,
  integrityInput?: Pick<
    OrderflowWindowIntegrityInput,
    "expectedBlockHashByBlock" | "expectedRunId" | "requireBlockSeal"
  >,
): IndexedOrderflowWindow | null {
  if (!existsSync(windowFilePath)) return null;
  try {
    const parsed = readOrderflowWindowFileWithIntegrity(windowFilePath);
    if (
      parsed.records.length === 0 &&
      parsed.truncatedTailBytes === 0 &&
      parsed.invalidRecordsSkipped === 0
    ) {
      return null;
    }
    return indexOrderflowWindowRecords(parsed.records, {
      ...integrityInput,
      truncatedTailBytes: parsed.truncatedTailBytes,
      invalidRecordsSkipped: parsed.invalidRecordsSkipped,
    });
  } catch {
    return indexOrderflowWindowRecords([], { ...integrityInput, ioErrorCount: 1 });
  }
}

function normalizeAddressSet(list: readonly string[] | undefined): Set<string> {
  const out = new Set<string>();
  if (!list) return out;
  for (const addr of list) {
    if (typeof addr === "string" && ADDRESS20_RE.test(addr)) {
      out.add(addr.toLowerCase());
    }
  }
  return out;
}

function toVisibilityMatch(obs: StateStreamAddressObservation | null): StateStreamVisibilityMatch | null {
  if (!obs) return null;
  return Object.freeze({
    stream: obs.stream,
    role: obs.role,
    address: obs.address,
    firstSeenAtMs: obs.seenAtMs,
  });
}

function findMatchingStateStreamObservation(
  windowIndex: IndexedOrderflowWindow,
  targetBlock: number,
  opts: OrderflowVisibilityClassifyOptions | undefined,
  headNSeenAtMs: number | null,
): {
  readonly activeMatch: StateStreamAddressObservation | null;
  readonly coincidentalClueMatch: StateStreamAddressObservation | null;
  readonly roleEvidence: StateStreamRoleEvidence;
  readonly withdrawnOnly: boolean;
} {
  const emptyRoleEvidence: StateStreamRoleEvidence = Object.freeze({
    pricedMatch: null,
    verifiedStateDiffMatch: null,
    coincidentalClueMatch: null,
    withdrawnOnly: false,
  });
  const obsList = windowIndex.stateStreamByTargetBlock.get(targetBlock);
  if (!obsList || obsList.length === 0) {
    return { activeMatch: null, coincidentalClueMatch: null, roleEvidence: emptyRoleEvidence, withdrawnOnly: false };
  }

  const useRoleStrict =
    opts?.pricedPoolAddresses !== undefined ||
    opts?.verifiedStateDiffAddresses !== undefined ||
    opts?.coincidentalStateDiffClueAddresses !== undefined;

  const pricedSet = useRoleStrict
    ? normalizeAddressSet(opts?.pricedPoolAddresses)
    : normalizeAddressSet(opts?.candidateAddresses);
  const verifiedStateDiffSet = useRoleStrict
    ? normalizeAddressSet(opts?.verifiedStateDiffAddresses)
    : normalizeAddressSet(opts?.candidateAddresses);
  const coincidentalClueSet = useRoleStrict
    ? normalizeAddressSet(opts?.coincidentalStateDiffClueAddresses)
    : new Set<string>();

  if (pricedSet.size === 0 && verifiedStateDiffSet.size === 0 && coincidentalClueSet.size === 0) {
    return { activeMatch: null, coincidentalClueMatch: null, roleEvidence: emptyRoleEvidence, withdrawnOnly: false };
  }

  let bestPriced: StateStreamAddressObservation | null = null;
  let bestStateDiff: StateStreamAddressObservation | null = null;
  let bestCoincidentalClue: StateStreamAddressObservation | null = null;
  let sawWithdrawn = false;

  for (const obs of obsList) {
    if (headNSeenAtMs !== null && obs.seenAtMs >= headNSeenAtMs) continue;
    if (obs.role === "withdrawn") {
      if (pricedSet.has(obs.address) || verifiedStateDiffSet.has(obs.address)) {
        sawWithdrawn = true;
      }
      continue;
    }
    if (obs.role === "priced") {
      if (pricedSet.has(obs.address)) {
        if (!bestPriced || obs.seenAtMs < bestPriced.seenAtMs) bestPriced = obs;
      }
    } else if (obs.role === "stateDiff") {
      if (verifiedStateDiffSet.has(obs.address)) {
        if (!bestStateDiff || obs.seenAtMs < bestStateDiff.seenAtMs) bestStateDiff = obs;
      } else if (coincidentalClueSet.has(obs.address)) {
        if (!bestCoincidentalClue || obs.seenAtMs < bestCoincidentalClue.seenAtMs) {
          bestCoincidentalClue = obs;
        }
      }
    }
  }

  const activeMatch = bestPriced ?? bestStateDiff;
  const withdrawnOnly = activeMatch === null && sawWithdrawn;
  const roleEvidence: StateStreamRoleEvidence = Object.freeze({
    pricedMatch: toVisibilityMatch(bestPriced),
    verifiedStateDiffMatch: toVisibilityMatch(bestStateDiff),
    coincidentalClueMatch: toVisibilityMatch(bestCoincidentalClue),
    withdrawnOnly,
  });
  return {
    activeMatch,
    coincidentalClueMatch: activeMatch === null ? bestCoincidentalClue : null,
    roleEvidence,
    withdrawnOnly,
  };
}

function resolveGapReason(flags: {
  readonly hasGapMarker: boolean;
  readonly hasReorgAtWindow: boolean;
  readonly missingTargetHead: boolean;
  readonly missingBlockSeal: boolean;
  readonly blockHashMismatch: boolean;
  readonly runIdMismatch: boolean;
  readonly recordIntegrityMismatch: boolean;
  readonly truncatedTail: boolean;
  readonly corruptRecords: boolean;
  readonly missingSegment: boolean;
  readonly ioError: boolean;
}): OrderflowEvidenceGapReason | null {
  const reasons: OrderflowEvidenceGapReason[] = [];
  if (flags.hasGapMarker) reasons.push("journal_gap_marker");
  if (flags.hasReorgAtWindow) reasons.push("reorg_mixed_head");
  if (flags.missingTargetHead) reasons.push("missing_target_head");
  if (flags.missingBlockSeal) reasons.push("missing_block_seal");
  if (flags.blockHashMismatch) reasons.push("block_hash_mismatch");
  if (flags.runIdMismatch) reasons.push("run_id_mismatch");
  if (flags.recordIntegrityMismatch) reasons.push("record_integrity_mismatch");
  if (flags.truncatedTail) reasons.push("truncated_tail");
  if (flags.corruptRecords) reasons.push("corrupt_records");
  if (flags.missingSegment) reasons.push("missing_segment");
  if (flags.ioError) reasons.push("io_error");
  if (reasons.length === 0) return null;
  if (reasons.length > 1) return "multiple";
  return reasons[0]!;
}

/**
 * Classify whether Live actually observed and admitted `victimTxHash` during the active
 * 2-block submission window `[N - 2, N - 1]` prior to target block `N` arriving, AND
 * orthogonally classify whether a matching PropAMM contract address was observed on a
 * builder state-stream for target block `N`.
 *
 * Guarantees:
 *  - Positive observations (`tx_admitted`, `state_stream_address_observed`) are NEVER
 *    masked by stale zero parent-head connection flags (e.g., mid-slot WS reconnect).
 *  - Tx visibility and state-stream address visibility are evaluated orthogonally so
 *    a tx match never overwrites `stateStreamMatch` to null.
 *  - Reorged / mixed-hash heads, gap markers, or missing closing target head `N` never
 *    emit a false definitive negative (`NOT_SEEN_IN_WINDOW` / `STATE_STREAM_ADDRESS_NOT_SEEN`).
 *  - Withdrawn-only state-stream addresses surface `STATE_STREAM_WITHDRAWN_ONLY` (not
 *    executable and not miscounted as never-seen).
 *  - Coincidental address overlap on a non-PropAMM trade (`isPropAmmCandidate === false`)
 *    never promotes top-level status to `SEEN_STATE_STREAM`.
 */
export function classifyVictimOrderflowVisibility(
  windowIndex: IndexedOrderflowWindow | null | undefined,
  targetBlock: number,
  victimTxHash: string,
  opts?: OrderflowVisibilityClassifyOptions,
): VictimOrderflowVisibilityReport {
  const normHash = victimTxHash.toLowerCase();
  const base = {
    victimTxHash: normHash,
    targetBlock,
    firstSeenHeadBlock: null,
    firstSeenAtMs: null,
    headObservedAtMs: null,
    source: null,
    dropReason: null,
    liveFlagsAtParentHead: null,
    stateStreamMatch: null,
    stateStreamEvidence: null as StateStreamRoleEvidence | null,
    stateStreamWithdrawnOnly: false,
    evidenceIncomplete: false,
    evidenceGapReason: null as OrderflowEvidenceGapReason | null,
    stateStreamTelemetryAvailable: false,
  } as const;

  if (!windowIndex) {
    return Object.freeze({
      ...base,
      status: "JOURNAL_UNAVAILABLE",
      txVisibilityStatus: normHash ? "JOURNAL_UNAVAILABLE" : "NO_TX_HASH",
      stateStreamStatus: opts?.isPropAmmCandidate ? "STATE_STREAM_TELEMETRY_UNAVAILABLE" : "STATE_STREAM_NOT_APPLICABLE",
    });
  }
  const parentBlock = targetBlock - 1;
  const parentHead = windowIndex.headByBlock.get(parentBlock);
  const targetHead = windowIndex.headByBlock.get(targetBlock) ?? null;
  const headNSeenAtMs = targetHead?.seenAtMs ?? null;
  const hasGapMarker =
    windowIndex.evidenceIncompleteBlocks.has(parentBlock) ||
    windowIndex.evidenceIncompleteBlocks.has(targetBlock);
  const hasReorgAtWindow =
    windowIndex.reorgHeadBlocks.has(parentBlock) ||
    windowIndex.reorgHeadBlocks.has(targetBlock);
  const missingTargetHead = targetHead === null;
  const truncatedTail = windowIndex.integrity.truncatedTailBytes > 0;
  const corruptRecords = windowIndex.integrity.invalidRecordsSkipped > 0;
  const missingSegment = windowIndex.integrity.missingSegmentFiles.length > 0;
  const ioError = windowIndex.integrity.ioErrorCount > 0;
  const recordIntegrityMismatch =
    windowIndex.integrity.integrityMismatchBlocks.has(parentBlock) ||
    windowIndex.integrity.integrityMismatchBlocks.has(targetBlock);
  const expectedParentHash = opts?.expectedParentBlockHash?.toLowerCase() ?? null;
  const expectedTargetHash = opts?.expectedTargetBlockHash?.toLowerCase() ?? null;
  const blockHashMismatch =
    windowIndex.integrity.blockHashMismatchBlocks.has(parentBlock) ||
    windowIndex.integrity.blockHashMismatchBlocks.has(targetBlock) ||
    Boolean(expectedParentHash && parentHead && parentHead.blockHash.toLowerCase() !== expectedParentHash) ||
    Boolean(expectedTargetHash && targetHead && targetHead.blockHash.toLowerCase() !== expectedTargetHash);
  const expectedRunHash =
    opts?.expectedRunId && opts.expectedRunId.trim().length > 0
      ? computeOrderflowRunIdHash64(opts.expectedRunId.trim())
      : null;
  const parentRunHash = windowIndex.integrity.runIdHashByHeadBlock.get(parentBlock);
  const targetRunHash = windowIndex.integrity.runIdHashByHeadBlock.get(targetBlock);
  const runIdMismatch =
    windowIndex.integrity.runIdMismatchBlocks.has(parentBlock) ||
    windowIndex.integrity.runIdMismatchBlocks.has(targetBlock) ||
    Boolean(expectedRunHash && parentRunHash !== undefined && parentRunHash !== expectedRunHash) ||
    Boolean(expectedRunHash && targetRunHash !== undefined && targetRunHash !== expectedRunHash);
  // Definitive negative verdicts (NOT_SEEN_IN_WINDOW, STATE_STREAM_ADDRESS_NOT_SEEN, unhit TRIGGER_DISABLED)
  // ALWAYS require a verified parent-block integrity seal (both kind=6 block_window_sealed and kind=7
  // block_window_integrity passing digest/count verification). Positive hits remain preserved with
  // evidenceIncomplete=true, evidenceGapReason="missing_block_seal".
  const missingBlockSeal =
    parentHead !== undefined &&
    !windowIndex.integrity.integrityMismatchBlocks.has(parentBlock) &&
    (!windowIndex.integrity.sealedHeadBlocks.has(parentBlock) ||
      !windowIndex.integrity.integrityVerifiedBlocks.has(parentBlock));
  const hasStructuralCorruption =
    truncatedTail ||
    corruptRecords ||
    missingSegment ||
    ioError ||
    recordIntegrityMismatch ||
    blockHashMismatch ||
    runIdMismatch;
  const hasAnyActiveIncomplete =
    hasGapMarker || hasReorgAtWindow || hasStructuralCorruption || missingBlockSeal;

  // Evaluate state-stream address observations up-front so positive records are NEVER hidden
  // by missing parent head, stale parent flags, or an early tx-hash return.
  const {
    activeMatch: stateStreamMatched,
    coincidentalClueMatch,
    roleEvidence: stateStreamEvidence,
    withdrawnOnly: stateStreamWithdrawnOnly,
  } = findMatchingStateStreamObservation(windowIndex, targetBlock, opts, headNSeenAtMs);
  const stateStreamMatchObj: StateStreamVisibilityMatch | null = toVisibilityMatch(stateStreamMatched);
  const eligibleForStateStreamPromotion = opts?.isPropAmmCandidate !== false;

  const activeGapReason = resolveGapReason({
    hasGapMarker,
    hasReorgAtWindow,
    missingTargetHead: false,
    missingBlockSeal,
    blockHashMismatch,
    runIdMismatch,
    recordIntegrityMismatch,
    truncatedTail,
    corruptRecords,
    missingSegment,
    ioError,
  });
  const negativeGapReason = resolveGapReason({
    hasGapMarker,
    hasReorgAtWindow,
    missingTargetHead,
    missingBlockSeal,
    blockHashMismatch,
    runIdMismatch,
    recordIntegrityMismatch,
    truncatedTail,
    corruptRecords,
    missingSegment,
    ioError,
  });

  if (!parentHead) {
    if (stateStreamMatchObj && eligibleForStateStreamPromotion) {
      return Object.freeze({
        ...base,
        status: "SEEN_STATE_STREAM",
        txVisibilityStatus: normHash ? (hasAnyActiveIncomplete ? "EVIDENCE_INCOMPLETE" : "JOURNAL_UNAVAILABLE") : "NO_TX_HASH",
        stateStreamStatus: "SEEN_STATE_STREAM",
        firstSeenHeadBlock: stateStreamMatched!.headBlock,
        firstSeenAtMs: stateStreamMatched!.seenAtMs,
        headObservedAtMs: headNSeenAtMs,
        stateStreamMatch: stateStreamMatchObj,
        stateStreamEvidence,
        stateStreamWithdrawnOnly: false,
        evidenceIncomplete: hasAnyActiveIncomplete,
        evidenceGapReason: activeGapReason,
        stateStreamTelemetryAvailable: true,
      });
    }
    if (stateStreamWithdrawnOnly && eligibleForStateStreamPromotion) {
      return Object.freeze({
        ...base,
        status: "STATE_STREAM_WITHDRAWN_ONLY",
        txVisibilityStatus: normHash ? (hasAnyActiveIncomplete ? "EVIDENCE_INCOMPLETE" : "JOURNAL_UNAVAILABLE") : "NO_TX_HASH",
        stateStreamStatus: "STATE_STREAM_WITHDRAWN_ONLY",
        headObservedAtMs: headNSeenAtMs,
        stateStreamEvidence,
        stateStreamWithdrawnOnly: true,
        evidenceIncomplete: hasAnyActiveIncomplete,
        evidenceGapReason: activeGapReason,
        stateStreamTelemetryAvailable: true,
      });
    }
    const status = hasAnyActiveIncomplete ? "EVIDENCE_INCOMPLETE" : "JOURNAL_UNAVAILABLE";
    return Object.freeze({
      ...base,
      headObservedAtMs: headNSeenAtMs,
      stateStreamMatch: stateStreamMatchObj,
      stateStreamEvidence,
      stateStreamWithdrawnOnly,
      evidenceIncomplete: hasAnyActiveIncomplete,
      evidenceGapReason: activeGapReason,
      stateStreamTelemetryAvailable: windowIndex.hasStateStreamTelemetry,
      status,
      txVisibilityStatus: normHash ? status : "NO_TX_HASH",
      stateStreamStatus:
        stateStreamMatchObj || coincidentalClueMatch
          ? "STATE_STREAM_COINCIDENTAL_MATCH"
          : opts?.isPropAmmCandidate
            ? hasAnyActiveIncomplete
              ? "STATE_STREAM_EVIDENCE_INCOMPLETE"
              : "STATE_STREAM_TELEMETRY_UNAVAILABLE"
            : "STATE_STREAM_NOT_APPLICABLE",
    });
  }

  const parentFlags = parentHead.flags;
  const txTriggerConnected =
    parentFlags.mevBlockerConnected ||
    parentFlags.publicMempoolConnected ||
    Boolean(parentFlags.servoConnected) ||
    Boolean(parentFlags.mevShareConnected);
  const stateStreamConnected = Boolean(
    parentFlags.stateStreamBomboraConnected ||
      parentFlags.stateStreamTitanEuConnected ||
      parentFlags.stateStreamOtherConnected,
  );
  const telemetryAvailable =
    windowIndex.hasStateStreamTelemetry ||
    stateStreamConnected ||
    stateStreamMatchObj !== null ||
    coincidentalClueMatch !== null ||
    stateStreamWithdrawnOnly;

  const stateStreamStatus: OrderflowStateStreamVisibilityStatus =
    stateStreamMatchObj !== null
      ? eligibleForStateStreamPromotion
        ? "SEEN_STATE_STREAM"
        : "STATE_STREAM_COINCIDENTAL_MATCH"
      : coincidentalClueMatch !== null
        ? "STATE_STREAM_COINCIDENTAL_MATCH"
        : stateStreamWithdrawnOnly && eligibleForStateStreamPromotion
          ? "STATE_STREAM_WITHDRAWN_ONLY"
          : opts?.isPropAmmCandidate
            ? !telemetryAvailable
              ? hasStructuralCorruption || missingBlockSeal
                ? "STATE_STREAM_EVIDENCE_INCOMPLETE"
                : "STATE_STREAM_TELEMETRY_UNAVAILABLE"
              : hasAnyActiveIncomplete || missingTargetHead
                ? "STATE_STREAM_EVIDENCE_INCOMPLETE"
                : stateStreamConnected
                  ? "STATE_STREAM_ADDRESS_NOT_SEEN"
                  : "STATE_STREAM_TELEMETRY_UNAVAILABLE"
            : "STATE_STREAM_NOT_APPLICABLE";

  // Evaluate tx-hash observations independently (never gated out by stale parent flags!).
  // For MEV-Share, a single private tx's SSE `hash` is MatchingHash = keccak256(onChainTxHash);
  // check exact hash first and also resolve derived MatchingHash strictly for `source === "mev-share"`.
  const directRecs = normHash ? (windowIndex.txRecordsByHash.get(normHash) ?? []) : [];
  const mevShareDerivedHash = normHash ? computeMevShareSingleTxMatchingHash(normHash) : null;
  const mevShareDerivedRecs =
    mevShareDerivedHash && mevShareDerivedHash !== normHash
      ? (windowIndex.txRecordsByHash.get(mevShareDerivedHash) ?? []).filter(
          (r) => r.source === "mev-share",
        )
      : [];
  const txRecs =
    directRecs.length > 0 && mevShareDerivedRecs.length > 0
      ? [...directRecs, ...mevShareDerivedRecs]
      : directRecs.length > 0
        ? directRecs
        : mevShareDerivedRecs;
  if (txRecs.length > 0) {
    const headNm2Flags = windowIndex.headByBlock.get(targetBlock - 2)?.flags ?? parentFlags;
    const isBeforeTargetHead = (rec: { readonly headBlock: number; readonly seenAtMs: number }): boolean =>
      rec.headBlock <= targetBlock - 1 && (headNSeenAtMs === null || rec.seenAtMs < headNSeenAtMs);

    const admittedBeforeN = txRecs.filter(
      (r) => r.kind === "tx_admitted" && r.headBlock >= targetBlock - 2 && isBeforeTargetHead(r),
    );

    if (admittedBeforeN.length > 0) {
      // Check if any admitted record actually covered targetBlock N (`headBlock === N - 1`, or `N - 2` with span === 2).
      const activeForN = admittedBeforeN.find((r) => {
        if (r.headBlock === targetBlock - 1) return true;
        if (r.headBlock === targetBlock - 2) {
          if (r.source === "mev-blocker") return headNm2Flags.mevBlockerSpan2;
          if (r.source === "servo") return Boolean(headNm2Flags.servoSpan2);
          if (r.source === "mev-share") return Boolean(headNm2Flags.mevShareSpan2);
          return headNm2Flags.publicMempoolSpan2;
        }
        return false;
      });
      if (activeForN) {
        return Object.freeze({
          victimTxHash: normHash,
          targetBlock,
          status: "SEEN_ADMITTED",
          txVisibilityStatus: "SEEN_ADMITTED",
          stateStreamStatus,
          firstSeenHeadBlock: activeForN.headBlock,
          firstSeenAtMs: activeForN.seenAtMs,
          headObservedAtMs: headNSeenAtMs,
          source: activeForN.source,
          dropReason: null,
          liveFlagsAtParentHead: parentFlags,
          stateStreamMatch: stateStreamMatchObj,
          stateStreamEvidence,
          stateStreamWithdrawnOnly,
          evidenceIncomplete: hasAnyActiveIncomplete,
          evidenceGapReason: activeGapReason,
          stateStreamTelemetryAvailable: telemetryAvailable,
        });
      }
      const expired = admittedBeforeN[0]!;
      return Object.freeze({
        victimTxHash: normHash,
        targetBlock,
        status: "SEEN_ADMITTED_SPAN_EXPIRED",
        txVisibilityStatus: "SEEN_ADMITTED_SPAN_EXPIRED",
        stateStreamStatus,
        firstSeenHeadBlock: expired.headBlock,
        firstSeenAtMs: expired.seenAtMs,
        headObservedAtMs: headNSeenAtMs,
        source: expired.source,
        dropReason: null,
        liveFlagsAtParentHead: parentFlags,
        stateStreamMatch: stateStreamMatchObj,
        stateStreamEvidence,
        stateStreamWithdrawnOnly,
        evidenceIncomplete: hasAnyActiveIncomplete,
        evidenceGapReason: activeGapReason,
        stateStreamTelemetryAvailable: telemetryAvailable,
      });
    }

    const droppedBeforeN = txRecs.find(
      (r) => r.kind === "tx_filtered_drop" && r.headBlock >= targetBlock - 2 && isBeforeTargetHead(r),
    );
    if (droppedBeforeN) {
      return Object.freeze({
        victimTxHash: normHash,
        targetBlock,
        status: "SEEN_DROPPED_BY_ADMISSION",
        txVisibilityStatus: "SEEN_DROPPED_BY_ADMISSION",
        stateStreamStatus,
        firstSeenHeadBlock: droppedBeforeN.headBlock,
        firstSeenAtMs: droppedBeforeN.seenAtMs,
        headObservedAtMs: headNSeenAtMs,
        source: droppedBeforeN.source,
        dropReason: droppedBeforeN.dropReason,
        liveFlagsAtParentHead: parentFlags,
        stateStreamMatch: stateStreamMatchObj,
        stateStreamEvidence,
        stateStreamWithdrawnOnly,
        evidenceIncomplete: hasAnyActiveIncomplete,
        evidenceGapReason: activeGapReason,
        stateStreamTelemetryAvailable: telemetryAvailable,
      });
    }

    const lateRec = txRecs.find(
      (r) => r.headBlock >= targetBlock || (headNSeenAtMs !== null && r.seenAtMs >= headNSeenAtMs),
    );
    if (lateRec) {
      return Object.freeze({
        victimTxHash: normHash,
        targetBlock,
        status: "SEEN_TOO_LATE",
        txVisibilityStatus: "SEEN_TOO_LATE",
        stateStreamStatus,
        firstSeenHeadBlock: lateRec.headBlock,
        firstSeenAtMs: lateRec.seenAtMs,
        headObservedAtMs: headNSeenAtMs,
        source: lateRec.source,
        dropReason: lateRec.kind === "tx_filtered_drop" ? lateRec.dropReason : null,
        liveFlagsAtParentHead: parentFlags,
        stateStreamMatch: stateStreamMatchObj,
        stateStreamEvidence,
        stateStreamWithdrawnOnly,
        evidenceIncomplete: hasAnyActiveIncomplete,
        evidenceGapReason: activeGapReason,
        stateStreamTelemetryAvailable: telemetryAvailable,
      });
    }
  }

  const fallbackTxVisibilityStatus: OrderflowTxVisibilityStatus = !normHash
    ? "NO_TX_HASH"
    : hasAnyActiveIncomplete || missingTargetHead
      ? "EVIDENCE_INCOMPLETE"
      : !txTriggerConnected
        ? "TRIGGER_DISABLED_IN_LIVE"
        : "NOT_SEEN_IN_WINDOW";

  // Positive state-stream address observation (never masked by stale zero parent-head flags!).
  if (stateStreamMatchObj && eligibleForStateStreamPromotion) {
    return Object.freeze({
      victimTxHash: normHash,
      targetBlock,
      status: "SEEN_STATE_STREAM",
      txVisibilityStatus: fallbackTxVisibilityStatus,
      stateStreamStatus: "SEEN_STATE_STREAM",
      firstSeenHeadBlock: stateStreamMatched!.headBlock,
      firstSeenAtMs: stateStreamMatched!.seenAtMs,
      headObservedAtMs: headNSeenAtMs,
      source: null,
      dropReason: null,
      liveFlagsAtParentHead: parentFlags,
      stateStreamMatch: stateStreamMatchObj,
      stateStreamEvidence,
      stateStreamWithdrawnOnly: false,
      evidenceIncomplete: hasAnyActiveIncomplete,
      evidenceGapReason: activeGapReason,
      stateStreamTelemetryAvailable: true,
    });
  }

  // Withdrawn-only state-stream observation: surface explicitly instead of misreporting as address-never-seen.
  if (stateStreamWithdrawnOnly && eligibleForStateStreamPromotion) {
    return Object.freeze({
      ...base,
      status: "STATE_STREAM_WITHDRAWN_ONLY",
      txVisibilityStatus: fallbackTxVisibilityStatus,
      stateStreamStatus: "STATE_STREAM_WITHDRAWN_ONLY",
      headObservedAtMs: headNSeenAtMs,
      liveFlagsAtParentHead: parentFlags,
      stateStreamEvidence,
      stateStreamWithdrawnOnly: true,
      evidenceIncomplete: hasAnyActiveIncomplete,
      evidenceGapReason: activeGapReason,
      stateStreamTelemetryAvailable: true,
    });
  }

  if (hasAnyActiveIncomplete) {
    return Object.freeze({
      ...base,
      headObservedAtMs: headNSeenAtMs,
      liveFlagsAtParentHead: parentFlags,
      stateStreamMatch: stateStreamMatchObj,
      stateStreamEvidence,
      stateStreamWithdrawnOnly,
      evidenceIncomplete: true,
      evidenceGapReason: negativeGapReason,
      stateStreamTelemetryAvailable: telemetryAvailable,
      status: "EVIDENCE_INCOMPLETE",
      txVisibilityStatus: normHash ? "EVIDENCE_INCOMPLETE" : "NO_TX_HASH",
      stateStreamStatus,
    });
  }

  if (!txTriggerConnected && !stateStreamConnected) {
    return Object.freeze({
      ...base,
      headObservedAtMs: headNSeenAtMs,
      liveFlagsAtParentHead: parentFlags,
      stateStreamMatch: stateStreamMatchObj,
      stateStreamEvidence,
      stateStreamWithdrawnOnly,
      evidenceIncomplete: false,
      evidenceGapReason: null,
      stateStreamTelemetryAvailable: telemetryAvailable,
      status: "TRIGGER_DISABLED_IN_LIVE",
      txVisibilityStatus: normHash ? "TRIGGER_DISABLED_IN_LIVE" : "NO_TX_HASH",
      stateStreamStatus,
    });
  }

  // Never emit a definitive negative (`STATE_STREAM_ADDRESS_NOT_SEEN` or `NOT_SEEN_IN_WINDOW`)
  // without a closing `head_observed(targetBlock)` proving the window remained live until block N.
  if (missingTargetHead) {
    return Object.freeze({
      ...base,
      headObservedAtMs: null,
      liveFlagsAtParentHead: parentFlags,
      stateStreamMatch: stateStreamMatchObj,
      stateStreamEvidence,
      stateStreamWithdrawnOnly,
      evidenceIncomplete: true,
      evidenceGapReason: "missing_target_head",
      stateStreamTelemetryAvailable: telemetryAvailable,
      status: "EVIDENCE_INCOMPLETE",
      txVisibilityStatus: normHash ? "EVIDENCE_INCOMPLETE" : "NO_TX_HASH",
      stateStreamStatus,
    });
  }

  if (opts?.isPropAmmCandidate && stateStreamConnected) {
    return Object.freeze({
      ...base,
      headObservedAtMs: headNSeenAtMs,
      liveFlagsAtParentHead: parentFlags,
      stateStreamMatch: stateStreamMatchObj,
      stateStreamEvidence,
      stateStreamWithdrawnOnly,
      evidenceIncomplete: false,
      evidenceGapReason: null,
      stateStreamTelemetryAvailable: true,
      status: "STATE_STREAM_ADDRESS_NOT_SEEN",
      txVisibilityStatus: fallbackTxVisibilityStatus,
      stateStreamStatus,
    });
  }

  if (!txTriggerConnected) {
    return Object.freeze({
      ...base,
      headObservedAtMs: headNSeenAtMs,
      liveFlagsAtParentHead: parentFlags,
      stateStreamMatch: stateStreamMatchObj,
      stateStreamEvidence,
      stateStreamWithdrawnOnly,
      evidenceIncomplete: false,
      evidenceGapReason: null,
      stateStreamTelemetryAvailable: telemetryAvailable,
      status: "TRIGGER_DISABLED_IN_LIVE",
      txVisibilityStatus: normHash ? "TRIGGER_DISABLED_IN_LIVE" : "NO_TX_HASH",
      stateStreamStatus,
    });
  }

  return Object.freeze({
    ...base,
    headObservedAtMs: headNSeenAtMs,
    liveFlagsAtParentHead: parentFlags,
    stateStreamMatch: stateStreamMatchObj,
    stateStreamEvidence,
    stateStreamWithdrawnOnly,
    evidenceIncomplete: false,
    evidenceGapReason: null,
    stateStreamTelemetryAvailable: telemetryAvailable,
    status: "NOT_SEEN_IN_WINDOW",
    txVisibilityStatus: normHash ? "NOT_SEEN_IN_WINDOW" : "NO_TX_HASH",
    stateStreamStatus,
  });
}

/**
 * Extract all unique `tx_admitted` hashes whose live bundle targeted `targetBlock`
 * (`headBlock === N - 1`, or `headBlock === N - 2` when that source's `Span2` flag was active),
 * strictly excluding any transaction hash already mined/consumed in block `N - 1` (or earlier).
 */
export function selectUnconsumedObservedVictimsForBlock(input: {
  readonly windowIndex: IndexedOrderflowWindow;
  readonly targetBlock: number;
  readonly consumedTxHashes?: ReadonlySet<string>;
}): ReadonlyArray<{
  readonly txHash: string;
  readonly source: OrderflowTxSource;
  readonly firstSeenHeadBlock: number;
  readonly firstSeenAtMs: number;
}> {
  const { windowIndex, targetBlock } = input;
  const consumed = input.consumedTxHashes;
  let consumedMevShareMatchingHashes: Set<string> | undefined;
  if (consumed && consumed.size > 0) {
    consumedMevShareMatchingHashes = new Set<string>();
    for (const h of consumed) {
      const m = computeMevShareSingleTxMatchingHash(h);
      if (m) consumedMevShareMatchingHashes.add(m);
    }
  }
  const headNSeenAtMs = windowIndex.headByBlock.get(targetBlock)?.seenAtMs ?? null;
  const parentFlags = windowIndex.headByBlock.get(targetBlock - 1)?.flags;
  const headNm2Flags = windowIndex.headByBlock.get(targetBlock - 2)?.flags ?? parentFlags;

  const selected = new Map<
    string,
    {
      readonly txHash: string;
      readonly source: OrderflowTxSource;
      readonly firstSeenHeadBlock: number;
      readonly firstSeenAtMs: number;
    }
  >();

  for (const [txHash, recs] of windowIndex.txRecordsByHash.entries()) {
    if (consumed?.has(txHash)) continue;
    for (const r of recs) {
      if (r.kind !== "tx_admitted") continue;
      if (r.source === "mev-share" && consumedMevShareMatchingHashes?.has(txHash)) continue;
      if (headNSeenAtMs !== null && r.seenAtMs >= headNSeenAtMs) continue;
      const coversN =
        r.headBlock === targetBlock - 1 ||
        (r.headBlock === targetBlock - 2 &&
          Boolean(
            r.source === "mev-blocker"
              ? headNm2Flags?.mevBlockerSpan2
              : r.source === "servo"
                ? headNm2Flags?.servoSpan2
                : r.source === "mev-share"
                  ? headNm2Flags?.mevShareSpan2
                  : headNm2Flags?.publicMempoolSpan2,
          ));
      if (!coversN) continue;
      if (!selected.has(txHash)) {
        selected.set(txHash, {
          txHash,
          source: r.source,
          firstSeenHeadBlock: r.headBlock,
          firstSeenAtMs: r.seenAtMs,
        });
      }
      break;
    }
  }

  return [...selected.values()].sort(
    (a, b) => a.firstSeenAtMs - b.firstSeenAtMs || a.txHash.localeCompare(b.txHash),
  );
}

/**
 * Single canonical submission-evidence classifier shared by single-tx & batch replay reports (R01).
 * Pure zero-side-effect classifier strictly separating coarse solver gross, final-sim candidate EV,
 * channel rejection, dry-run channel acceptance, live submission receipts, and on-chain inclusion.
 */
export type ReplaySubmissionStage =
  | "none"
  | "coarse_only"
  | "candidate_only"
  | "channel_rejected"
  | "dry_run_accepted"
  | "live_submitted"
  | "included_on_chain";

export interface ReplaySubmissionEvidenceSummary {
  readonly outcome: string | null;
  readonly bestCoarseGrossWei: string;
  readonly bestFinalSimGrossWei: string;
  readonly bestSimGrossWei: string;
  readonly finalSimSuccessCount: number;
  readonly simPositiveCount: number;
  readonly bestProductionNetEvWei: string;
  readonly bestDryRunAcceptedNetEvWei: string;
  readonly bestLiveSubmittedNetEvWei: string;
  readonly bestIncludedOnChainNetEvWei: string;
  readonly bestSubmittedNetEvWei: string;
  readonly channelAcceptedCount: number;
  readonly channelRejectedCount: number;
  readonly submissionStage: ReplaySubmissionStage;
}

function parseReplayEvidenceBigInt(val: unknown): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isSafeInteger(val)) return BigInt(val);
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^-?\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  return 0n;
}

export function classifyReplaySubmissionSummary(summary: any): ReplaySubmissionEvidenceSummary {
  const outcome = typeof summary?.report?.outcome === "string" ? summary.report.outcome : null;
  const waves: any[] = Array.isArray(summary?.waves) ? summary.waves : [];
  const diag = summary?.report?.diagnostics;
  const bestCoarse = parseReplayEvidenceBigInt(
    diag?.bestCoarseGrossWei ??
      (summary?.report?.winningWave || waves.length ? undefined : diag?.bestGrossWeth),
  );
  const verifiedCount =
    Number.isSafeInteger(diag?.finalSimSuccessCount) && diag.finalSimSuccessCount > 0
      ? Number(diag.finalSimSuccessCount)
      : 0;
  let bestSim = verifiedCount ? parseReplayEvidenceBigInt(diag?.bestFinalSimGrossWei) : 0n;
  let bestCandidateNet = 0n;
  let positiveWaves = 0;
  const considerWave = (wave: any) => {
    const gross = parseReplayEvidenceBigInt(wave?.expectedGrossProfitWeth);
    if (gross <= 0n) return;
    if (gross > bestSim) bestSim = gross;
    const net = parseReplayEvidenceBigInt(wave?.expectedNetProfitWei);
    if (net > bestCandidateNet && outcome !== "standing_position_unauthorized") {
      bestCandidateNet = net;
    }
  };
  for (const wave of waves) {
    if (parseReplayEvidenceBigInt(wave?.expectedGrossProfitWeth) > 0n) positiveWaves++;
    considerWave(wave);
  }
  considerWave(summary?.report?.winningWave);
  const simPositiveCount = bestSim > 0n ? Math.max(1, verifiedCount, positiveWaves) : 0;

  let bestDryRunAcceptedNet = 0n;
  let bestLiveSubmittedNet = 0n;
  let bestIncludedOnChainNet = 0n;
  let channelAcceptedCount = 0;
  let channelRejectedCount = 0;

  const bundleRecords: any[] = [];
  for (const list of [
    summary?.builderBundles,
    summary?.recordedBundles,
    summary?.dryRunBundles,
    summary?.channelRejections,
  ]) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && typeof item === "object") bundleRecords.push(item);
      }
    }
  }
  for (const b of bundleRecords) {
    const statusLow = typeof b.status === "string" ? b.status.trim().toLowerCase() : "";
    const rejected =
      b.accepted === false ||
      b.rejected === true ||
      statusLow === "rejected" ||
      statusLow === "dropped" ||
      statusLow === "skipped" ||
      statusLow === "error";
    if (rejected) {
      channelRejectedCount++;
      continue;
    }
    const net = parseReplayEvidenceBigInt(
      b.expectedNetProfitWei ?? b.netProfitWei ?? b.netWei ?? b.profitWei,
    );
    const isLiveReceipt =
      b.mode === "live" &&
      (b.submitted === true ||
        (typeof b.bundleHash === "string" && b.bundleHash.length > 0) ||
        (typeof b.receiptId === "string" && b.receiptId.length > 0));
    if (isLiveReceipt) {
      channelAcceptedCount++;
      if (net > bestLiveSubmittedNet) bestLiveSubmittedNet = net;
    } else if (net > 0n || b.accepted === true || b.mode === "dry-run" || b.targetBlock !== undefined) {
      channelAcceptedCount++;
      if (net > bestDryRunAcceptedNet) bestDryRunAcceptedNet = net;
    }
  }

  for (const list of [summary?.liveReceipts, summary?.liveSubmissions]) {
    if (!Array.isArray(list)) continue;
    for (const rec of list) {
      if (!rec || typeof rec !== "object") continue;
      if (rec.accepted === false || rec.submitted === false) {
        channelRejectedCount++;
        continue;
      }
      const hasReceipt =
        rec.submitted === true ||
        (typeof rec.bundleHash === "string" && rec.bundleHash.length > 0) ||
        (typeof rec.receiptId === "string" && rec.receiptId.length > 0);
      if (!hasReceipt) continue;
      channelAcceptedCount++;
      const net = parseReplayEvidenceBigInt(rec.expectedNetProfitWei ?? rec.netProfitWei ?? rec.netWei);
      if (net > bestLiveSubmittedNet) bestLiveSubmittedNet = net;
    }
  }

  const onChainList = Array.isArray(summary?.onChainInclusions)
    ? summary.onChainInclusions
    : summary?.onChainInclusion && typeof summary.onChainInclusion === "object"
      ? [summary.onChainInclusion]
      : [];
  for (const inc of onChainList) {
    if (!inc || typeof inc !== "object") continue;
    const validTx = typeof inc.txHash === "string" && /^0x[0-9a-f]{64}$/i.test(inc.txHash);
    const validBlk = Number.isSafeInteger(inc.blockNumber) && inc.blockNumber > 0;
    if (!validTx || !validBlk) continue;
    const net = parseReplayEvidenceBigInt(inc.netProfitWei ?? inc.realizedNetProfitWei ?? inc.expectedNetProfitWei);
    if (net > bestIncludedOnChainNet) bestIncludedOnChainNet = net;
    if (net > bestLiveSubmittedNet) bestLiveSubmittedNet = net;
  }

  const bestSubmittedNet =
    bestIncludedOnChainNet > 0n
      ? bestIncludedOnChainNet
      : bestLiveSubmittedNet > 0n
        ? bestLiveSubmittedNet
        : bestDryRunAcceptedNet;

  let submissionStage: ReplaySubmissionStage = "none";
  if (bestIncludedOnChainNet > 0n) {
    submissionStage = "included_on_chain";
  } else if (bestLiveSubmittedNet > 0n) {
    submissionStage = "live_submitted";
  } else if (bestDryRunAcceptedNet > 0n) {
    submissionStage = "dry_run_accepted";
  } else if (channelRejectedCount > 0) {
    submissionStage = "channel_rejected";
  } else if (bestCandidateNet > 0n || simPositiveCount > 0) {
    submissionStage = "candidate_only";
  } else if (bestCoarse > 0n) {
    submissionStage = "coarse_only";
  }

  return Object.freeze({
    outcome,
    bestCoarseGrossWei: bestCoarse.toString(),
    bestFinalSimGrossWei: bestSim.toString(),
    bestSimGrossWei: bestSim.toString(),
    finalSimSuccessCount: Math.max(verifiedCount, simPositiveCount),
    simPositiveCount,
    bestProductionNetEvWei: bestCandidateNet.toString(),
    bestDryRunAcceptedNetEvWei: bestDryRunAcceptedNet.toString(),
    bestLiveSubmittedNetEvWei: bestLiveSubmittedNet.toString(),
    bestIncludedOnChainNetEvWei: bestIncludedOnChainNet.toString(),
    bestSubmittedNetEvWei: bestSubmittedNet.toString(),
    channelAcceptedCount,
    channelRejectedCount,
    submissionStage,
  });
}
