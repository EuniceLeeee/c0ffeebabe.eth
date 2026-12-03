import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export const DEFAULT_WITNESS_SOURCES_DIR = "/opt/mev-cloud/protocol-acceptance/witness-sources";
const TX_HASH_RE = /^0x[0-9a-f]{64}$/;
const MAX_STATE_DUMP_HEX_LEN = 32 * 1024 * 1024; // 32 MiB hex safety cap per dump

export interface WitnessLogRecord {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
  readonly index: number;
}

export interface WitnessTxRecord {
  readonly hash: string;
  readonly from: string;
  readonly to: string | null;
  readonly data: string;
  readonly value: string;
  readonly nonce: number;
  readonly blockNumber: number;
  readonly blockHash?: string;
  readonly transactionIndex: number;
  readonly serialized?: string;
}

export interface WitnessReceiptRecord {
  readonly status: number;
  readonly blockNumber: number;
  readonly blockHash: string;
  readonly index: number;
  readonly gasUsed?: string;
  readonly logs: readonly WitnessLogRecord[];
}

export interface WitnessBlockContextRecord {
  readonly blockNumber: number;
  readonly blockHash?: string;
  readonly parentBlockHash: string;
  readonly parentTimestamp?: number;
  readonly parentGasLimit?: string;
  readonly parentBaseFeePerGas?: string;
  readonly timestamp?: number;
  readonly gasLimit?: string;
  readonly baseFeePerGas?: string;
  readonly prevTxHashInBlock?: string | null;
}

export interface WitnessChainStateDumps {
  readonly preTxAnvilStateHex?: string;
  readonly postTxAnvilStateHex?: string;
}

export interface WitnessSourceRecord {
  readonly format: "witness-source-record/v1";
  readonly txHash: string;
  readonly blockNumber?: number;
  readonly blockHash?: string;
  readonly transactionIndex?: number;
  readonly tx?: WitnessTxRecord;
  readonly receipt?: WitnessReceiptRecord;
  readonly blockContext?: WitnessBlockContextRecord;
  readonly callTrace?: unknown;
  readonly chainStateDumps?: WitnessChainStateDumps;
  readonly updatedAtMs: number;
}

export type WitnessSourceUpsertPatch = {
  readonly blockNumber?: number;
  readonly blockHash?: string;
  readonly transactionIndex?: number;
  readonly tx?: WitnessTxRecord;
  readonly receipt?: WitnessReceiptRecord;
  readonly blockContext?: Partial<WitnessBlockContextRecord> & { readonly blockNumber: number; readonly parentBlockHash: string };
  readonly callTrace?: unknown;
  readonly chainStateDumps?: Partial<WitnessChainStateDumps>;
};

export interface WitnessSourceIndexEntry {
  readonly transactionIndex?: number;
  readonly blockNumber?: number;
  readonly hasTx: boolean;
  readonly hasReceipt: boolean;
  readonly hasBlockContext: boolean;
  readonly hasCallTrace: boolean;
  readonly hasPreTxDump: boolean;
  readonly hasPostTxDump: boolean;
  readonly updatedAtMs: number;
}

interface WitnessSourceIndexFile {
  readonly format: "witness-source-index/v1";
  readonly entries: Readonly<Record<string, WitnessSourceIndexEntry>>;
}

export function normalizeWitnessTxHash(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  return TX_HASH_RE.test(lower) ? lower : null;
}

function writeBytesAtomic(filePath: string, bytes: Buffer | string, mode = 0o644): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmp, bytes, { mode });
  renameSync(tmp, filePath);
}

function isValidIndexEntry(raw: unknown): raw is WitnessSourceIndexEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.hasTx !== "boolean" ||
    typeof r.hasReceipt !== "boolean" ||
    typeof r.hasBlockContext !== "boolean" ||
    typeof r.hasCallTrace !== "boolean" ||
    typeof r.hasPreTxDump !== "boolean" ||
    typeof r.hasPostTxDump !== "boolean" ||
    typeof r.updatedAtMs !== "number"
  ) {
    return false;
  }
  if (
    r.transactionIndex !== undefined &&
    (typeof r.transactionIndex !== "number" || !Number.isSafeInteger(r.transactionIndex) || r.transactionIndex < 0)
  ) {
    return false;
  }
  if (r.blockNumber !== undefined && (typeof r.blockNumber !== "number" || !Number.isSafeInteger(r.blockNumber) || r.blockNumber < 0)) {
    return false;
  }
  return true;
}

/**
 * Layer 1: Pure, objective, immutable Ethereum chain source store keyed by `txHash`.
 * Stores ONLY factual historical chain data (`tx`, `receipt`, `blockContext`, `callTrace`,
 * and pure pre-/post-tx Anvil state dumps built strictly from canonical block prefix txs).
 * Never stores `programHash`, `programKey`, BotVM outputs, pass/fail verdicts, or exclusion tags.
 */
export class WitnessSourceStore {
  readonly rootDir: string;
  readonly indexFile: string;
  readonly recordsDir: string;
  private readonly indexByTx = new Map<string, WitnessSourceIndexEntry>();
  private deferDepth = 0;
  private indexDirty = false;

  constructor(rootDir = DEFAULT_WITNESS_SOURCES_DIR) {
    this.rootDir = resolve(rootDir);
    this.indexFile = join(this.rootDir, "tx-index-map.json");
    this.recordsDir = join(this.rootDir, "records");
    this.loadIndex();
  }

  private loadIndex(): void {
    if (!existsSync(this.indexFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.indexFile, "utf8")) as Partial<WitnessSourceIndexFile>;
      if (parsed?.format !== "witness-source-index/v1" || !parsed.entries || typeof parsed.entries !== "object") {
        return;
      }
      for (const [k, v] of Object.entries(parsed.entries)) {
        const h = normalizeWitnessTxHash(k);
        if (h && isValidIndexEntry(v)) {
          this.indexByTx.set(h, v);
        }
      }
    } catch {
      // Ignore corrupt index and rebuild lazily on subsequent upserts
    }
  }

  recordPathFor(txHash: string): string {
    const norm = normalizeWitnessTxHash(txHash);
    if (!norm) throw new Error(`invalid txHash for WitnessSourceStore: ${txHash}`);
    return join(this.recordsDir, norm.slice(2, 4), `${norm}.json.gz`);
  }

  get size(): number {
    return this.indexByTx.size;
  }

  getIndexEntry(txHash: string): WitnessSourceIndexEntry | undefined {
    const norm = normalizeWitnessTxHash(txHash);
    return norm ? this.indexByTx.get(norm) : undefined;
  }

  hasReplaySource(txHash: string): boolean {
    const e = this.getIndexEntry(txHash);
    return Boolean(e && e.hasTx && e.hasReceipt);
  }

  hasStageFSource(txHash: string, needCallTrace: boolean): boolean {
    const e = this.getIndexEntry(txHash);
    return Boolean(e && e.hasTx && e.hasBlockContext && (!needCallTrace || e.hasCallTrace));
  }

  getTxIndex(txHash: string): number | undefined {
    return this.getIndexEntry(txHash)?.transactionIndex;
  }

  putTxIndex(txHash: string, transactionIndex: number, blockNumber?: number): void {
    const norm = normalizeWitnessTxHash(txHash);
    if (!norm || !Number.isSafeInteger(transactionIndex) || transactionIndex < 0) return;
    const prev = this.indexByTx.get(norm);
    if (
      prev &&
      prev.transactionIndex === transactionIndex &&
      (blockNumber === undefined || prev.blockNumber === blockNumber)
    ) {
      return;
    }
    const nextBlock =
      blockNumber !== undefined && Number.isSafeInteger(blockNumber) && blockNumber > 0
        ? blockNumber
        : prev?.blockNumber;
    const entry: WitnessSourceIndexEntry = {
      ...(nextBlock !== undefined ? { blockNumber: nextBlock } : {}),
      transactionIndex,
      hasTx: prev?.hasTx ?? false,
      hasReceipt: prev?.hasReceipt ?? false,
      hasBlockContext: prev?.hasBlockContext ?? false,
      hasCallTrace: prev?.hasCallTrace ?? false,
      hasPreTxDump: prev?.hasPreTxDump ?? false,
      hasPostTxDump: prev?.hasPostTxDump ?? false,
      updatedAtMs: Date.now(),
    };
    this.indexByTx.set(norm, entry);
    this.indexDirty = true;
    this.maybeFlushIndex();
  }

  read(txHash: string): WitnessSourceRecord | null {
    const norm = normalizeWitnessTxHash(txHash);
    if (!norm) return null;
    const file = this.recordPathFor(norm);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8")) as WitnessSourceRecord;
      if (parsed?.format !== "witness-source-record/v1" || normalizeWitnessTxHash(parsed.txHash) !== norm) {
        return null;
      }
      if (!this.indexByTx.has(norm)) {
        this.indexByTx.set(norm, this.summarizeRecord(parsed));
        this.indexDirty = true;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  upsert(txHash: string, patch: WitnessSourceUpsertPatch): WitnessSourceRecord {
    const norm = normalizeWitnessTxHash(txHash);
    if (!norm) throw new Error(`invalid txHash for WitnessSourceStore: ${txHash}`);

    // Never persist failed/reverted witness receipts into objective replay store
    if (patch.receipt && patch.receipt.status !== 1) {
      throw new Error(`refusing to persist non-succeeded witness receipt (status=${patch.receipt.status}) for ${norm}`);
    }

    const prev = this.read(norm);
    const nowMs = Date.now();

    const mergedTx = patch.tx ? { ...patch.tx, hash: norm } : prev?.tx;
    const mergedReceipt = patch.receipt ?? prev?.receipt;
    const mergedBlockContext: WitnessBlockContextRecord | undefined = patch.blockContext
      ? {
          ...(prev?.blockContext ?? {}),
          ...patch.blockContext,
          blockNumber: patch.blockContext.blockNumber,
          parentBlockHash: patch.blockContext.parentBlockHash.toLowerCase(),
          ...(patch.blockContext.blockHash ? { blockHash: patch.blockContext.blockHash.toLowerCase() } : {}),
          ...(patch.blockContext.prevTxHashInBlock !== undefined
            ? {
                prevTxHashInBlock:
                  patch.blockContext.prevTxHashInBlock === null
                    ? null
                    : (normalizeWitnessTxHash(patch.blockContext.prevTxHashInBlock) ?? prev?.blockContext?.prevTxHashInBlock ?? null),
              }
            : {}),
        }
      : prev?.blockContext;

    const mergedCallTrace = patch.callTrace !== undefined ? patch.callTrace : prev?.callTrace;

    const rawPreDump = patch.chainStateDumps?.preTxAnvilStateHex;
    const rawPostDump = patch.chainStateDumps?.postTxAnvilStateHex;
    const validPreDump =
      typeof rawPreDump === "string" && rawPreDump.startsWith("0x") && rawPreDump.length <= MAX_STATE_DUMP_HEX_LEN
        ? rawPreDump
        : prev?.chainStateDumps?.preTxAnvilStateHex;
    const validPostDump =
      typeof rawPostDump === "string" && rawPostDump.startsWith("0x") && rawPostDump.length <= MAX_STATE_DUMP_HEX_LEN
        ? rawPostDump
        : prev?.chainStateDumps?.postTxAnvilStateHex;
    const mergedDumps: WitnessChainStateDumps | undefined =
      validPreDump !== undefined || validPostDump !== undefined
        ? {
            ...(validPreDump !== undefined ? { preTxAnvilStateHex: validPreDump } : {}),
            ...(validPostDump !== undefined ? { postTxAnvilStateHex: validPostDump } : {}),
          }
        : undefined;

    const blockNumber =
      patch.blockNumber ??
      mergedReceipt?.blockNumber ??
      mergedTx?.blockNumber ??
      mergedBlockContext?.blockNumber ??
      prev?.blockNumber;
    const blockHash =
      (patch.blockHash ?? mergedReceipt?.blockHash ?? mergedTx?.blockHash ?? mergedBlockContext?.blockHash ?? prev?.blockHash)
        ?.toLowerCase();
    const transactionIndex =
      patch.transactionIndex ??
      mergedReceipt?.index ??
      mergedTx?.transactionIndex ??
      prev?.transactionIndex;

    const next: WitnessSourceRecord = {
      format: "witness-source-record/v1",
      txHash: norm,
      ...(blockNumber !== undefined ? { blockNumber } : {}),
      ...(blockHash !== undefined ? { blockHash } : {}),
      ...(transactionIndex !== undefined ? { transactionIndex } : {}),
      ...(mergedTx ? { tx: mergedTx } : {}),
      ...(mergedReceipt ? { receipt: mergedReceipt } : {}),
      ...(mergedBlockContext ? { blockContext: mergedBlockContext } : {}),
      ...(mergedCallTrace !== undefined ? { callTrace: mergedCallTrace } : {}),
      ...(mergedDumps ? { chainStateDumps: mergedDumps } : {}),
      updatedAtMs: nowMs,
    };

    const file = this.recordPathFor(norm);
    writeBytesAtomic(file, gzipSync(Buffer.from(JSON.stringify(next), "utf8"), { level: 1 }), 0o644);
    this.indexByTx.set(norm, this.summarizeRecord(next));
    this.indexDirty = true;
    this.maybeFlushIndex();
    return next;
  }

  private summarizeRecord(rec: WitnessSourceRecord): WitnessSourceIndexEntry {
    return {
      ...(rec.blockNumber !== undefined ? { blockNumber: rec.blockNumber } : {}),
      ...(rec.transactionIndex !== undefined ? { transactionIndex: rec.transactionIndex } : {}),
      hasTx: Boolean(rec.tx),
      hasReceipt: Boolean(rec.receipt && rec.receipt.status === 1),
      hasBlockContext: Boolean(rec.blockContext?.parentBlockHash),
      hasCallTrace: rec.callTrace !== undefined && rec.callTrace !== null,
      hasPreTxDump: typeof rec.chainStateDumps?.preTxAnvilStateHex === "string",
      hasPostTxDump: typeof rec.chainStateDumps?.postTxAnvilStateHex === "string",
      updatedAtMs: rec.updatedAtMs,
    };
  }

  private maybeFlushIndex(): void {
    if (this.deferDepth === 0) {
      this.flushIndex();
    }
  }

  flushIndex(): void {
    if (!this.indexDirty) return;
    const ordered: Record<string, WitnessSourceIndexEntry> = {};
    for (const k of [...this.indexByTx.keys()].sort((a, b) => a.localeCompare(b))) {
      ordered[k] = this.indexByTx.get(k)!;
    }
    const payload: WitnessSourceIndexFile = {
      format: "witness-source-index/v1",
      entries: ordered,
    };
    writeBytesAtomic(this.indexFile, JSON.stringify(payload, null, 2) + "\n", 0o644);
    this.indexDirty = false;
  }

  async withDeferredFlush<T>(fn: () => Promise<T>): Promise<T> {
    this.deferDepth++;
    try {
      return await fn();
    } finally {
      this.deferDepth--;
      if (this.deferDepth === 0) {
        this.flushIndex();
      }
    }
  }
}
