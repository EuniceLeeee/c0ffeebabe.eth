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

export type OrderflowRecordKind = "head_observed" | "tx_filtered_drop" | "tx_admitted";
export type OrderflowTxSource = "mev-blocker" | "public-mempool";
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
};

const CODE_TO_KIND: Record<number, OrderflowRecordKind | undefined> = {
  1: "head_observed",
  2: "tx_filtered_drop",
  3: "tx_admitted",
};

const SOURCE_TO_CODE: Record<OrderflowTxSource, number> = {
  "mev-blocker": 1,
  "public-mempool": 2,
};

const CODE_TO_SOURCE: Record<number, OrderflowTxSource | undefined> = {
  1: "mev-blocker",
  2: "public-mempool",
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
const SEGMENT_FILE_RE = /^segment-([0-9]+)\.bin$/;

export interface OrderflowHeadFlags {
  readonly mevBlockerConnected: boolean;
  readonly publicMempoolConnected: boolean;
  readonly publicMempoolSpan2: boolean;
  readonly mevBlockerSpan2: boolean;
}

export function encodeOrderflowHeadFlags(flags: OrderflowHeadFlags): number {
  let mask = 0;
  if (flags.mevBlockerConnected) mask |= ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_CONNECTED;
  if (flags.publicMempoolConnected) mask |= ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED;
  if (flags.publicMempoolSpan2) mask |= ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_SPAN2;
  if (flags.mevBlockerSpan2) mask |= ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_SPAN2;
  return mask & 0xff;
}

export function decodeOrderflowHeadFlags(mask: number): OrderflowHeadFlags {
  return Object.freeze({
    mevBlockerConnected: (mask & ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_CONNECTED) !== 0,
    publicMempoolConnected: (mask & ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_CONNECTED) !== 0,
    publicMempoolSpan2: (mask & ORDERFLOW_HEAD_FLAG_PUBLIC_MEMPOOL_SPAN2) !== 0,
    mevBlockerSpan2: (mask & ORDERFLOW_HEAD_FLAG_MEV_BLOCKER_SPAN2) !== 0,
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
    };

export interface ObservedTxJournalEvent {
  readonly kind: "tx_filtered_drop" | "tx_admitted";
  readonly source: OrderflowTxSource;
  readonly dropReason?: OrderflowDropReason;
  readonly txHash: string;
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
  assert(HASH32_RE.test(rec.hash), `invalid 32-byte orderflow hash: ${rec.hash}`);

  const buf = Buffer.allocUnsafe(ORDERFLOW_RECORD_BYTES);
  buf[0] = ORDERFLOW_RECORD_VERSION;
  buf[1] = KIND_TO_CODE[rec.kind];
  if (rec.kind === "head_observed") {
    buf[2] = rec.flagsMask & 0xff;
    buf[3] = 0;
  } else {
    buf[2] = SOURCE_TO_CODE[rec.source];
    buf[3] = DROP_TO_CODE[rec.dropReason];
  }
  buf.writeUInt32BE(rec.headBlock >>> 0, 4);
  buf.writeBigUInt64BE(BigInt(rec.seenAtMs), 8);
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
  const hash = "0x" + buf.subarray(offset + 16, offset + 48).toString("hex");

  if (kind === "head_observed") {
    return Object.freeze({
      kind,
      headBlock,
      seenAtMs,
      hash,
      flagsMask: byte2,
      flags: decodeOrderflowHeadFlags(byte2),
    });
  }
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
  readonly retainBlocks?: number;
  readonly gcGraceMs?: number;
  readonly onError?: (err: Error) => void;
}

/**
 * High-throughput, non-blocking 48-byte binary journal of observed pending tx hashes and
 * canonical block-head timestamps. Buffered in RAM and flushed asynchronously in batches so
 * WS ingestion never blocks on disk I/O.
 */
export class ObservedOrderflowJournal {
  readonly directory: string;
  private readonly flushIntervalMs: number;
  private readonly flushThresholdBytes: number;
  private readonly retainBlocks: number;
  private readonly gcGraceMs: number;
  private readonly onError?: (err: Error) => void;

  private dirCreated = false;
  private closed = false;
  private pendingBySeg = new Map<number, Buffer[]>();
  private pendingBytes = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private activeSegBase: number | null = null;
  private activeHandle: FileHandle | null = null;
  private lastGcHeadBlock = -1;

  public recordsQueued = 0;
  public recordsWritten = 0;
  public segmentsPruned = 0;

  constructor(opts: ObservedOrderflowJournalOptions) {
    this.directory = resolve(opts.directory);
    this.flushIntervalMs = Math.max(10, opts.flushIntervalMs ?? 100);
    this.flushThresholdBytes = Math.max(ORDERFLOW_RECORD_BYTES, opts.flushThresholdBytes ?? 4096);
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

  private enqueue(headBlock: number, encoded: Buffer): void {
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
    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flush();
      }, this.flushIntervalMs);
      this.flushTimer.unref?.();
    }
  }

  async flush(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingBySeg.size === 0) {
      await this.flushChain;
      return;
    }
    const batch = this.pendingBySeg;
    this.pendingBySeg = new Map();
    this.pendingBytes = 0;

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
  | "SEEN_ADMITTED"
  | "SEEN_ADMITTED_SPAN_EXPIRED"
  | "SEEN_DROPPED_BY_ADMISSION"
  | "SEEN_TOO_LATE"
  | "NOT_SEEN_IN_WINDOW";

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
}

export interface IndexedOrderflowWindow {
  readonly headByBlock: ReadonlyMap<
    number,
    { readonly seenAtMs: number; readonly blockHash: string; readonly flags: OrderflowHeadFlags }
  >;
  readonly txRecordsByHash: ReadonlyMap<
    string,
    ReadonlyArray<Extract<OrderflowJournalRecord, { readonly kind: "tx_filtered_drop" | "tx_admitted" }>>
  >;
  readonly allRecords: readonly OrderflowJournalRecord[];
}

export function indexOrderflowWindowRecords(
  records: readonly OrderflowJournalRecord[],
): IndexedOrderflowWindow {
  const headByBlock = new Map<
    number,
    { readonly seenAtMs: number; readonly blockHash: string; readonly flags: OrderflowHeadFlags }
  >();
  const txRecordsByHash = new Map<
    string,
    Array<Extract<OrderflowJournalRecord, { readonly kind: "tx_filtered_drop" | "tx_admitted" }>>
  >();

  for (const rec of records) {
    if (rec.kind === "head_observed") {
      const prev = headByBlock.get(rec.headBlock);
      if (!prev || rec.seenAtMs < prev.seenAtMs) {
        headByBlock.set(rec.headBlock, {
          seenAtMs: rec.seenAtMs,
          blockHash: rec.hash,
          flags: rec.flags,
        });
      }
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
  for (const arr of txRecordsByHash.values()) {
    arr.sort((a, b) => a.headBlock - b.headBlock || a.seenAtMs - b.seenAtMs);
  }
  return Object.freeze({ headByBlock, txRecordsByHash, allRecords: records });
}

/**
 * Classify whether Live actually observed and admitted `victimTxHash` during the active
 * 2-block submission window `[N - 2, N - 1]` prior to target block `N` arriving.
 */
export function classifyVictimOrderflowVisibility(
  windowIndex: IndexedOrderflowWindow | null | undefined,
  targetBlock: number,
  victimTxHash: string,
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
  } as const;

  if (!windowIndex) {
    return Object.freeze({ ...base, status: "JOURNAL_UNAVAILABLE" });
  }
  const parentHead = windowIndex.headByBlock.get(targetBlock - 1);
  const targetHead = windowIndex.headByBlock.get(targetBlock) ?? null;
  if (!parentHead) {
    return Object.freeze({
      ...base,
      headObservedAtMs: targetHead?.seenAtMs ?? null,
      status: "JOURNAL_UNAVAILABLE",
    });
  }
  const headNSeenAtMs = targetHead?.seenAtMs ?? null;
  const parentFlags = parentHead.flags;
  if (!parentFlags.mevBlockerConnected && !parentFlags.publicMempoolConnected) {
    return Object.freeze({
      ...base,
      headObservedAtMs: headNSeenAtMs,
      liveFlagsAtParentHead: parentFlags,
      status: "TRIGGER_DISABLED_IN_LIVE",
    });
  }

  const txRecs = windowIndex.txRecordsByHash.get(normHash) ?? [];
  if (txRecs.length === 0) {
    return Object.freeze({
      ...base,
      headObservedAtMs: headNSeenAtMs,
      liveFlagsAtParentHead: parentFlags,
      status: "NOT_SEEN_IN_WINDOW",
    });
  }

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
    });
  }

  return Object.freeze({
    ...base,
    headObservedAtMs: headNSeenAtMs,
    liveFlagsAtParentHead: parentFlags,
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
