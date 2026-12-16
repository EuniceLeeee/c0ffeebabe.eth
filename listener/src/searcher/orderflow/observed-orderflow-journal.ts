import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, open as fsOpen, readdir, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  CONTINUATION_GC_GRACE_MS,
  CONTINUATION_RETAIN_WINDOW_BLOCKS,
} from "../blockscan-live-continuation.js";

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

export type OrderflowRecordKind =
  | "head_observed"
  | "tx_filtered_drop"
  | "tx_admitted"
  | "state_stream_address_observed"
  | "journal_gap_marker";
export type OrderflowTxSource = "mev-blocker" | "public-mempool";
export type OrderflowStateStreamName = "bombora" | "titan-eu" | "other";
export type OrderflowStateStreamAddressRole = "priced" | "stateDiff" | "withdrawn";
export type OrderflowJournalGapReason = "buffer_overflow" | "flush_error";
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
};

const CODE_TO_KIND: Record<number, OrderflowRecordKind | undefined> = {
  1: "head_observed",
  2: "tx_filtered_drop",
  3: "tx_admitted",
  4: "state_stream_address_observed",
  5: "journal_gap_marker",
};

const SOURCE_TO_CODE: Record<OrderflowTxSource, number> = {
  "mev-blocker": 1,
  "public-mempool": 2,
};

const CODE_TO_SOURCE: Record<number, OrderflowTxSource | undefined> = {
  1: "mev-blocker",
  2: "public-mempool",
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
const SEGMENT_FILE_RE = /^segment-([0-9]+)\.bin$/;
const DEFAULT_MAX_PENDING_BYTES = 8 * 1024 * 1024;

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
  return mask & 0xff;
}

export function decodeOrderflowHeadFlags(mask: number): OrderflowHeadFlags {
  return Object.freeze({
    mevBlockerConnected: (mask & ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_CONNECTED) !== 0,
    publicMempoolConnected: (mask & ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED) !== 0,
    publicMempoolSpan2: (mask & ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_SPAN2) !== 0,
    mevBlockerSpan2: (mask & ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_SPAN2) !== 0,
    stateStreamBomboraConnected: (mask & ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED) !== 0,
    stateStreamTitanEuConnected: (mask & ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED) !== 0,
    stateStreamOtherConnected: (mask & ORDERFLOW_HEAD_FLAG_STATE_STREAM_OTHER_CONNECTED) !== 0,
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
    buf[3] = 0;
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
      flags: decodeOrderflowHeadFlags(byte2),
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

export function decodeOrderflowBuffer(bytes: Buffer): OrderflowJournalRecord[] {
  const fullRecords = Math.floor(bytes.length / ORDERFLOW_RECORD_BYTES);
  const out: OrderflowJournalRecord[] = [];
  for (let i = 0; i < fullRecords; i++) {
    const rec = decodeOrderflowRecord(bytes, i * ORDERFLOW_RECORD_BYTES);
    if (rec) out.push(rec);
  }
  return out;
}

export function readOrderflowWindowFile(windowFilePath: string): OrderflowJournalRecord[] {
  if (!existsSync(windowFilePath)) return [];
  const st = statSync(windowFilePath);
  if (!st.isFile() || st.size < ORDERFLOW_RECORD_BYTES) return [];
  return decodeOrderflowBuffer(readFileSync(windowFilePath));
}

export interface ObservedOrderflowJournalOptions {
  readonly directory: string;
  readonly flushIntervalMs?: number;
  readonly flushThresholdBytes?: number;
  readonly maxPendingBytes?: number;
  readonly retainBlocks?: number;
  readonly gcGraceMs?: number;
  readonly onError?: (err: Error) => void;
}

/**
 * High-throughput, non-blocking 48-byte binary journal of observed pending tx hashes,
 * builder state-stream PropAMM addresses, gap markers, and canonical block-head timestamps.
 * Buffered in bounded RAM and flushed asynchronously in batches so WS ingestion never
 * blocks on disk I/O.
 */
export class ObservedOrderflowJournal {
  readonly directory: string;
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
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private activeSegBase: number | null = null;
  private activeHandle: FileHandle | null = null;
  private lastGcHeadBlock = -1;

  public recordsQueued = 0;
  public recordsWritten = 0;
  public segmentsPruned = 0;
  public droppedByOverflow = 0;
  public flushErrors = 0;

  constructor(opts: ObservedOrderflowJournalOptions) {
    this.directory = resolve(opts.directory);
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
    const flagsMask = encodeOrderflowHeadFlags(input.flags);
    this.enqueue(
      input.headBlock,
      encodeOrderflowRecord({
        kind: "head_observed",
        headBlock: input.headBlock,
        seenAtMs: input.seenAtMs ?? Date.now(),
        hash: input.blockHash.toLowerCase(),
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

    let batchRecordCount = 0;
    let highestBatchHeadBlock = 0;
    for (const chunks of batch.values()) {
      batchRecordCount += chunks.length;
      for (const chunk of chunks) {
        if (chunk.length >= 8) {
          const blk = chunk.readUInt32BE(4);
          if (blk > highestBatchHeadBlock) highestBatchHeadBlock = blk;
        }
      }
    }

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
        const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
        const handle = await this.openSegmentHandle(segBase);
        await handle.write(combined);
        this.recordsWritten += chunks.length;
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
      if (!this.closed && batchRecordCount > 0) {
        this.notePendingGap(highestBatchHeadBlock, "flush_error", batchRecordCount, Date.now());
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

  async close(): Promise<void> {
    if (this.closed) {
      await this.flushChain;
      return;
    }
    this.closed = true;
    await this.flush();
    if (this.activeHandle !== null) {
      const h = this.activeHandle;
      this.activeHandle = null;
      this.activeSegBase = null;
      await h.datasync().catch(() => {});
      await h.close().catch(() => {});
    }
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
  | "STATE_STREAM_ADDRESS_NOT_SEEN"
  | "NOT_SEEN_IN_WINDOW";

export interface StateStreamVisibilityMatch {
  readonly stream: OrderflowStateStreamName;
  readonly role: OrderflowStateStreamAddressRole;
  readonly address: string;
  readonly firstSeenAtMs: number;
}

export interface OrderflowVisibilityClassifyOptions {
  /** Candidate pool / call-target 20-byte addresses touched by the trade (for PropAMM state-stream lookup). */
  readonly candidateAddresses?: readonly string[];
  /** True when the trade touches an oracleTouch / PropAMM family that is eligible for builder state-stream quotes. */
  readonly isPropAmmCandidate?: boolean;
}

export interface VictimOrderflowVisibilityReport {
  readonly status: OrderflowVisibilityStatus;
  readonly victimTxHash: string;
  readonly targetBlock: number;
  readonly firstSeenHeadBlock: number | null;
  readonly firstSeenAtMs: number | null;
  readonly headObservedAtMs: number | null;
  readonly source: OrderflowTxSource | null;
  readonly dropReason: OrderflowDropReason | null;
  readonly liveFlagsAtParentHead: OrderflowHeadFlags | null;
  readonly stateStreamMatch?: StateStreamVisibilityMatch | null;
  /** True when the candidate address appeared ONLY as `withdrawn` for targetBlock (no active priced/stateDiff). */
  readonly stateStreamWithdrawnOnly?: boolean;
  readonly evidenceIncomplete?: boolean;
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

export interface IndexedOrderflowWindow {
  readonly headByBlock: ReadonlyMap<
    number,
    { readonly seenAtMs: number; readonly blockHash: string; readonly flags: OrderflowHeadFlags }
  >;
  readonly txRecordsByHash: ReadonlyMap<
    string,
    ReadonlyArray<Extract<OrderflowJournalRecord, { readonly kind: "tx_filtered_drop" | "tx_admitted" }>>
  >;
  readonly stateStreamByTargetBlock: ReadonlyMap<number, ReadonlyArray<StateStreamAddressObservation>>;
  readonly gapMarkersByHeadBlock: ReadonlyMap<number, ReadonlyArray<JournalGapMarkerRecord>>;
  readonly evidenceIncompleteBlocks: ReadonlySet<number>;
  readonly hasStateStreamTelemetry: boolean;
  readonly allRecords: readonly OrderflowJournalRecord[];
}

const STATE_STREAM_HEAD_FLAGS_MASK =
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_BOMBORA_CONNECTED |
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_TITAN_EU_CONNECTED |
  ORDERFLOW_HEAD_FLAG_STATE_STREAM_OTHER_CONNECTED;

export function indexOrderflowWindowRecords(
  records: readonly OrderflowJournalRecord[],
): IndexedOrderflowWindow {
  const headByBlockRaw = new Map<
    number,
    { seenAtMs: number; blockHash: string; flagsMask: number }
  >();
  const txRecordsByHash = new Map<
    string,
    Array<Extract<OrderflowJournalRecord, { readonly kind: "tx_filtered_drop" | "tx_admitted" }>>
  >();
  const stateStreamByTargetBlock = new Map<number, StateStreamAddressObservation[]>();
  const gapMarkersByHeadBlock = new Map<number, JournalGapMarkerRecord[]>();
  const evidenceIncompleteBlocks = new Set<number>();
  let hasStateStreamTelemetry = false;

  for (const rec of records) {
    if (rec.kind === "head_observed") {
      if ((rec.flagsMask & STATE_STREAM_HEAD_FLAGS_MASK) !== 0) {
        hasStateStreamTelemetry = true;
      }
      const prev = headByBlockRaw.get(rec.headBlock);
      if (!prev) {
        headByBlockRaw.set(rec.headBlock, {
          seenAtMs: rec.seenAtMs,
          blockHash: rec.hash,
          flagsMask: rec.flagsMask,
        });
      } else {
        if (rec.seenAtMs < prev.seenAtMs) {
          prev.seenAtMs = rec.seenAtMs;
          prev.blockHash = rec.hash;
        }
        prev.flagsMask |= rec.flagsMask;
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
  const headByBlock = new Map<
    number,
    { readonly seenAtMs: number; readonly blockHash: string; readonly flags: OrderflowHeadFlags }
  >();
  for (const [blk, entry] of headByBlockRaw.entries()) {
    headByBlock.set(
      blk,
      Object.freeze({
        seenAtMs: entry.seenAtMs,
        blockHash: entry.blockHash,
        flags: decodeOrderflowHeadFlags(entry.flagsMask),
      }),
    );
  }
  for (const arr of txRecordsByHash.values()) {
    arr.sort((a, b) => a.headBlock - b.headBlock || a.seenAtMs - b.seenAtMs);
  }
  for (const arr of stateStreamByTargetBlock.values()) {
    arr.sort((a, b) => a.seenAtMs - b.seenAtMs || a.address.localeCompare(b.address));
  }
  return Object.freeze({
    headByBlock,
    txRecordsByHash,
    stateStreamByTargetBlock,
    gapMarkersByHeadBlock,
    evidenceIncompleteBlocks,
    hasStateStreamTelemetry,
    allRecords: records,
  });
}

function findMatchingStateStreamObservation(
  windowIndex: IndexedOrderflowWindow,
  targetBlock: number,
  candidateAddresses: readonly string[] | undefined,
  headNSeenAtMs: number | null,
): { readonly activeMatch: StateStreamAddressObservation | null; readonly withdrawnOnly: boolean } {
  if (!candidateAddresses || candidateAddresses.length === 0) {
    return { activeMatch: null, withdrawnOnly: false };
  }
  const obsList = windowIndex.stateStreamByTargetBlock.get(targetBlock);
  if (!obsList || obsList.length === 0) {
    return { activeMatch: null, withdrawnOnly: false };
  }
  const normalized = new Set<string>();
  for (const addr of candidateAddresses) {
    if (typeof addr === "string" && ADDRESS20_RE.test(addr)) {
      normalized.add(addr.toLowerCase());
    }
  }
  if (normalized.size === 0) {
    return { activeMatch: null, withdrawnOnly: false };
  }

  let bestPriced: StateStreamAddressObservation | null = null;
  let bestStateDiff: StateStreamAddressObservation | null = null;
  let sawWithdrawn = false;
  for (const obs of obsList) {
    if (!normalized.has(obs.address)) continue;
    if (headNSeenAtMs !== null && obs.seenAtMs >= headNSeenAtMs) continue;
    if (obs.role === "withdrawn") {
      sawWithdrawn = true;
      continue;
    }
    if (obs.role === "priced") {
      if (!bestPriced || obs.seenAtMs < bestPriced.seenAtMs) bestPriced = obs;
    } else if (obs.role === "stateDiff") {
      if (!bestStateDiff || obs.seenAtMs < bestStateDiff.seenAtMs) bestStateDiff = obs;
    }
  }
  const activeMatch = bestPriced ?? bestStateDiff;
  return { activeMatch, withdrawnOnly: activeMatch === null && sawWithdrawn };
}

/**
 * Classify whether Live actually observed and admitted `victimTxHash` during the active
 * 2-block submission window `[N - 2, N - 1]` prior to target block `N` arriving, or observed
 * a matching PropAMM contract address on a connected builder state-stream for target block `N`.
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
    stateStreamWithdrawnOnly: false,
    evidenceIncomplete: false,
    stateStreamTelemetryAvailable: false,
  } as const;

  if (!windowIndex) {
    return Object.freeze({ ...base, status: "JOURNAL_UNAVAILABLE" });
  }
  const parentHead = windowIndex.headByBlock.get(targetBlock - 1);
  const targetHead = windowIndex.headByBlock.get(targetBlock) ?? null;
  const hasGapForTarget =
    windowIndex.evidenceIncompleteBlocks.has(targetBlock - 1) ||
    windowIndex.evidenceIncompleteBlocks.has(targetBlock);
  if (!parentHead) {
    return Object.freeze({
      ...base,
      headObservedAtMs: targetHead?.seenAtMs ?? null,
      evidenceIncomplete: hasGapForTarget,
      stateStreamTelemetryAvailable: windowIndex.hasStateStreamTelemetry,
      status: hasGapForTarget ? "EVIDENCE_INCOMPLETE" : "JOURNAL_UNAVAILABLE",
    });
  }
  const headNSeenAtMs = targetHead?.seenAtMs ?? null;
  const parentFlags = parentHead.flags;
  const txTriggerConnected = parentFlags.mevBlockerConnected || parentFlags.publicMempoolConnected;
  const stateStreamConnected = Boolean(
    parentFlags.stateStreamBomboraConnected ||
      parentFlags.stateStreamTitanEuConnected ||
      parentFlags.stateStreamOtherConnected,
  );
  const telemetryAvailable = windowIndex.hasStateStreamTelemetry || stateStreamConnected;

  if (!txTriggerConnected && !stateStreamConnected) {
    return Object.freeze({
      ...base,
      headObservedAtMs: headNSeenAtMs,
      liveFlagsAtParentHead: parentFlags,
      evidenceIncomplete: hasGapForTarget,
      stateStreamTelemetryAvailable: telemetryAvailable,
      status: "TRIGGER_DISABLED_IN_LIVE",
    });
  }

  const txRecs = normHash && txTriggerConnected ? (windowIndex.txRecordsByHash.get(normHash) ?? []) : [];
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
          return r.source === "mev-blocker" ? headNm2Flags.mevBlockerSpan2 : headNm2Flags.publicMempoolSpan2;
        }
        return false;
      });
      if (activeForN) {
        return Object.freeze({
          victimTxHash: normHash,
          targetBlock,
          status: "SEEN_ADMITTED",
          firstSeenHeadBlock: activeForN.headBlock,
          firstSeenAtMs: activeForN.seenAtMs,
          headObservedAtMs: headNSeenAtMs,
          source: activeForN.source,
          dropReason: null,
          liveFlagsAtParentHead: parentFlags,
          stateStreamMatch: null,
          evidenceIncomplete: hasGapForTarget,
          stateStreamTelemetryAvailable: telemetryAvailable,
        });
      }
      const expired = admittedBeforeN[0]!;
      return Object.freeze({
        victimTxHash: normHash,
        targetBlock,
        status: "SEEN_ADMITTED_SPAN_EXPIRED",
        firstSeenHeadBlock: expired.headBlock,
        firstSeenAtMs: expired.seenAtMs,
        headObservedAtMs: headNSeenAtMs,
        source: expired.source,
        dropReason: null,
        liveFlagsAtParentHead: parentFlags,
        stateStreamMatch: null,
        evidenceIncomplete: hasGapForTarget,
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
        firstSeenHeadBlock: droppedBeforeN.headBlock,
        firstSeenAtMs: droppedBeforeN.seenAtMs,
        headObservedAtMs: headNSeenAtMs,
        source: droppedBeforeN.source,
        dropReason: droppedBeforeN.dropReason,
        liveFlagsAtParentHead: parentFlags,
        stateStreamMatch: null,
        evidenceIncomplete: hasGapForTarget,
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
        firstSeenHeadBlock: lateRec.headBlock,
        firstSeenAtMs: lateRec.seenAtMs,
        headObservedAtMs: headNSeenAtMs,
        source: lateRec.source,
        dropReason: lateRec.kind === "tx_filtered_drop" ? lateRec.dropReason : null,
        liveFlagsAtParentHead: parentFlags,
        stateStreamMatch: null,
        evidenceIncomplete: hasGapForTarget,
        stateStreamTelemetryAvailable: telemetryAvailable,
      });
    }
  }

  // Fallback to unified builder state-stream address visibility for PropAMM / stateDiff opportunities.
  const { activeMatch: stateStreamMatched, withdrawnOnly: stateStreamWithdrawnOnly } =
    findMatchingStateStreamObservation(
      windowIndex,
      targetBlock,
      opts?.candidateAddresses,
      headNSeenAtMs,
    );
  if (stateStreamMatched) {
    return Object.freeze({
      victimTxHash: normHash,
      targetBlock,
      status: "SEEN_STATE_STREAM",
      firstSeenHeadBlock: stateStreamMatched.headBlock,
      firstSeenAtMs: stateStreamMatched.seenAtMs,
      headObservedAtMs: headNSeenAtMs,
      source: null,
      dropReason: null,
      liveFlagsAtParentHead: parentFlags,
      stateStreamMatch: Object.freeze({
        stream: stateStreamMatched.stream,
        role: stateStreamMatched.role,
        address: stateStreamMatched.address,
        firstSeenAtMs: stateStreamMatched.seenAtMs,
      }),
      stateStreamWithdrawnOnly: false,
      evidenceIncomplete: hasGapForTarget,
      stateStreamTelemetryAvailable: true,
    });
  }

  if (hasGapForTarget) {
    return Object.freeze({
      ...base,
      headObservedAtMs: headNSeenAtMs,
      liveFlagsAtParentHead: parentFlags,
      stateStreamWithdrawnOnly,
      evidenceIncomplete: true,
      stateStreamTelemetryAvailable: telemetryAvailable,
      status: "EVIDENCE_INCOMPLETE",
    });
  }

  if (opts?.isPropAmmCandidate && stateStreamConnected) {
    return Object.freeze({
      ...base,
      headObservedAtMs: headNSeenAtMs,
      liveFlagsAtParentHead: parentFlags,
      stateStreamWithdrawnOnly,
      evidenceIncomplete: false,
      stateStreamTelemetryAvailable: true,
      status: "STATE_STREAM_ADDRESS_NOT_SEEN",
    });
  }

  if (!txTriggerConnected) {
    return Object.freeze({
      ...base,
      headObservedAtMs: headNSeenAtMs,
      liveFlagsAtParentHead: parentFlags,
      evidenceIncomplete: false,
      stateStreamTelemetryAvailable: telemetryAvailable,
      status: "TRIGGER_DISABLED_IN_LIVE",
    });
  }

  return Object.freeze({
    ...base,
    headObservedAtMs: headNSeenAtMs,
    liveFlagsAtParentHead: parentFlags,
    evidenceIncomplete: false,
    stateStreamTelemetryAvailable: telemetryAvailable,
    status: "NOT_SEEN_IN_WINDOW",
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
      if (headNSeenAtMs !== null && r.seenAtMs >= headNSeenAtMs) continue;
      const coversN =
        r.headBlock === targetBlock - 1 ||
        (r.headBlock === targetBlock - 2 &&
          Boolean(
            r.source === "mev-blocker"
              ? headNm2Flags?.mevBlockerSpan2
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
