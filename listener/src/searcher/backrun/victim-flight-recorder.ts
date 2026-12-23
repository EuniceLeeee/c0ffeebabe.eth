import { createRequire } from "node:module";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as nodeZlib from "node:zlib";
import { RUST_ENUMERATOR_BINARY } from "../detector/blockscan-rust-artifact.js";
import type { BackrunEvaluationOutcome, BackrunEvaluationReport } from "./victim-evaluator.js";

const require = createRequire(import.meta.url);

interface SqliteStatementLike {
  run(...params: unknown[]): unknown;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

type SqliteDatabaseCtor = new (path: string, options?: { readonly readOnly?: boolean }) => SqliteDatabaseLike;

export function openNodeSqliteDatabase(
  dbPath: string,
  options?: { readonly readOnly?: boolean },
): SqliteDatabaseLike {
  const mod = require("node:sqlite") as { DatabaseSync: SqliteDatabaseCtor };
  return options ? new mod.DatabaseSync(dbPath, options) : new mod.DatabaseSync(dbPath);
}

interface NodeZstdApi {
  zstdCompressSync?: (buf: Uint8Array) => Buffer;
  zstdDecompressSync?: (buf: Uint8Array) => Buffer;
}

function zstdCompress(buf: Uint8Array): Buffer {
  const fn = (nodeZlib as unknown as NodeZstdApi).zstdCompressSync;
  if (typeof fn !== "function") throw new Error("Node.js runtime missing zlib.zstdCompressSync");
  return Buffer.from(fn(buf));
}

function zstdDecompress(buf: Uint8Array): Buffer {
  const fn = (nodeZlib as unknown as NodeZstdApi).zstdDecompressSync;
  if (typeof fn !== "function") throw new Error("Node.js runtime missing zlib.zstdDecompressSync");
  return Buffer.from(fn(buf));
}

export const FLIGHT_RECORDER_MAGIC = "MFR1";
export const FLIGHT_RECORDER_VERSION = 1;
export const FIXED_RECORD_HEADER_BYTES = 64;

export const FLAG_TERMINAL = 1 << 0;
export const FLAG_PAYLOAD_JSON = 1 << 1;
export const FLAG_PAYLOAD_RAW = 1 << 2;

export const STAGE_ID = Object.freeze({
  S0_INGRESS: 0,
  S1_ADMIT: 1,
  S2_QUEUE: 2,
  S3_R1_VICTIM: 3,
  S4_R2_PROBE: 4,
  S5_ENUM: 5,
  S6_R3A_SIZE: 6,
  S7_EV_GATE: 7,
  S8_PREEMPT: 8,
  S9_SIGN_WIRE: 9,
  S10_BUILDER_STAT: 10,
  S11_POSTMORTEM: 11,
} as const);

export type StageIdValue = (typeof STAGE_ID)[keyof typeof STAGE_ID];

export const STAGE_NAME_BY_ID: Readonly<Record<number, string>> = Object.freeze(
  Object.fromEntries(Object.entries(STAGE_ID).map(([k, v]) => [v, k])),
);

export const SOURCE_KIND = Object.freeze({
  PUBLIC_MEMPOOL: 0,
  MEV_BLOCKER: 1,
  SERVO: 2,
  MEV_SHARE: 3,
  BOMBORA_STATE_STREAM: 4,
  TITAN_EU_STATE_STREAM: 5,
  OTHER_STATE_STREAM: 6,
  BLOCKSCAN: 7,
} as const);

export type SourceKindValue = (typeof SOURCE_KIND)[keyof typeof SOURCE_KIND];

export const SOURCE_NAME_BY_ID: Readonly<Record<number, string>> = Object.freeze({
  0: "public-mempool",
  1: "mev-blocker",
  2: "servo",
  3: "mev-share",
  4: "bombora",
  5: "titan-eu",
  6: "state-stream",
  7: "blockscan",
});

export function sourceKindFromName(source: string): SourceKindValue {
  const s = source.trim().toLowerCase();
  if (s === "public-mempool") return SOURCE_KIND.PUBLIC_MEMPOOL;
  if (s === "mev-blocker") return SOURCE_KIND.MEV_BLOCKER;
  if (s === "servo") return SOURCE_KIND.SERVO;
  if (s === "mev-share") return SOURCE_KIND.MEV_SHARE;
  if (s.startsWith("bombora")) return SOURCE_KIND.BOMBORA_STATE_STREAM;
  if (s.startsWith("titan")) return SOURCE_KIND.TITAN_EU_STATE_STREAM;
  if (s.includes("state-stream") || s.includes("public-atomic")) return SOURCE_KIND.OTHER_STATE_STREAM;
  return SOURCE_KIND.BLOCKSCAN;
}

export const STALL_CODE = Object.freeze({
  OK: 0,
  // S0 Ingress
  DROP_MALFORMED_FRAME: 100,
  DROP_DUPLICATE_SEEN: 101,
  DROP_STALE_TARGET_BLOCK: 102,
  DROP_NO_HEAD: 103,
  // S1 Admit
  DROP_ADMIT_UNMATCHED_TO: 200,
  DROP_ADMIT_ZERO_CALLDATA: 201,
  DROP_ADMIT_KNOWN_NON_DEX: 202,
  DROP_NONCE_TOO_HIGH: 203,
  DROP_MAX_FEE_BELOW_BASE: 204,
  DROP_QUEUED_NONCE_DEFERRED: 205,
  DROP_ALREADY_MINED_OR_REPLACED: 206,
  // S2 Queue
  DROP_QUEUE_FULL: 300,
  DROP_PREEMPTED_IN_QUEUE: 301,
  DROP_SLOT_DEADLINE_BEFORE_START: 302,
  DROP_PRE_EVAL_EXPIRED: 303,
  DROP_QUOTE_WITHDRAWN: 304,
  // S3 R1 Victim
  DROP_R1_VICTIM_REVERTED: 400,
  DROP_R1_CACHED_REVERT: 401,
  DROP_R1_NO_IMPACTED_POOLS: 402,
  DROP_R1_DEADLINE: 403,
  DROP_R1_PREFIX_INCOMPLETE: 404,
  DROP_R1_PREFIX_DIVERGED: 405,
  // S4 R2 Probe
  DROP_R2_NO_PROBEABLE_EDGES: 500,
  DROP_R2_ALL_PROBES_FAILED: 501,
  STALL_R2_SLOW_EDGE: 502,
  DROP_R2_PREEMPTED: 503,
  // S5 Enum
  DROP_ENUM_NO_CYCLE: 600,
  DROP_ENUM_BUDGET_HIT: 601,
  // S6 R3a Size
  DROP_R3A_NO_PROFITABLE_AMOUNT: 700,
  DROP_R3A_ALL_CYCLES_REVERT: 701,
  DROP_R3A_PREEMPTED: 702,
  STALL_R3A_SLOW_CYCLE: 703,
  DROP_FINAL_VERIFICATION_FAILED: 704,
  // S7 EV & Risk Gate
  DROP_NET_PROFIT_BELOW_THRESHOLD: 800,
  DROP_PERMIT_INACTIVE: 801,
  DROP_PERMIT_OUTSIDE_WINDOW: 802,
  DROP_BALANCE_BELOW_MIN: 803,
  DROP_BRIBE_EXCEEDS_GROSS: 804,
  DROP_STANDING_UNAUTHORIZED: 805,
  // S8 Preempt / Abort
  ABORT_PREEMPTED_BY_NEWER_FRAME: 900,
  ABORT_SLOT_DEADLINE: 901,
  ABORT_NEW_HEAD_ARRIVED: 902,
  ABORT_EVAL_DEADLINE: 903,
  // S9 Sign & Wire
  FAIL_SIGN_ERROR: 1000,
  FAIL_BUILDER_CONN_RESET: 1001,
  FAIL_BUILDER_TIMEOUT: 1002,
  REJECT_BUILDER_SIM_FAILED: 1003,
  DROP_WAVE_PRE_ENQUEUE: 1004,
  SUBMITTED_TO_BUILDER: 1010,
  // S10 Builder Stat
  LOST_BUILDER_OUTBID: 1100,
  LOST_BUILDER_LATE_ARRIVAL: 1101,
  LOST_BUILDER_SIM_REVERT: 1102,
  WON_INCLUDED_ONCHAIN: 1110,
  // S11 Postmortem
  WIN_OUR_TX: 1200,
  LOSS_LATENCY: 1201,
  LOSS_BRIBE: 1202,
  LOSS_COVERAGE: 1203,
  LOSS_SIZING_ROUTE: 1204,
  LOSS_FALSE_NEGATIVE: 1205,
  NO_ONCHAIN_ARB: 1206,
  LOSS_QUARANTINED_POOL: 1207,
  // Generic RPC / internal error
  OTHER_RPC_ERROR: 1900,
} as const);

export type StallCodeValue = (typeof STALL_CODE)[keyof typeof STALL_CODE];

export const STALL_NAME_BY_CODE: Readonly<Record<number, string>> = Object.freeze(
  Object.fromEntries(Object.entries(STALL_CODE).map(([k, v]) => [v, k])),
);

/** Deterministic mapping from BackrunEvaluationOutcome to canonical (stageId, stallCode). */
export function isZeroPayloadStageDrop(stageId: StageIdValue, stallCode: StallCodeValue): boolean {
  return stageId <= STAGE_ID.S2_QUEUE && stallCode !== STALL_CODE.OK;
}

export function classifyEvaluationOutcome(
  outcome: BackrunEvaluationOutcome,
  opts?: { readonly abortedByPreemption?: boolean; readonly hasR2Timing?: boolean; readonly hasR3aTiming?: boolean },
): { readonly stageId: StageIdValue; readonly stallCode: StallCodeValue } {
  switch (outcome) {
    case "already_mined_or_replaced":
      return { stageId: STAGE_ID.S1_ADMIT, stallCode: STALL_CODE.DROP_ALREADY_MINED_OR_REPLACED };
    case "max_fee_below_next_base_fee":
      return { stageId: STAGE_ID.S1_ADMIT, stallCode: STALL_CODE.DROP_MAX_FEE_BELOW_BASE };
    case "queued_nonce_deferred":
      return { stageId: STAGE_ID.S1_ADMIT, stallCode: STALL_CODE.DROP_QUEUED_NONCE_DEFERRED };
    case "nonce_too_high":
      return { stageId: STAGE_ID.S1_ADMIT, stallCode: STALL_CODE.DROP_NONCE_TOO_HIGH };
    case "known_block_revert_cached":
      return { stageId: STAGE_ID.S3_R1_VICTIM, stallCode: STALL_CODE.DROP_R1_CACHED_REVERT };
    case "victim_reverted":
      return { stageId: STAGE_ID.S3_R1_VICTIM, stallCode: STALL_CODE.DROP_R1_VICTIM_REVERTED };
    case "prefix_incomplete":
      return { stageId: STAGE_ID.S3_R1_VICTIM, stallCode: STALL_CODE.DROP_R1_PREFIX_INCOMPLETE };
    case "prefix_diverged":
      return { stageId: STAGE_ID.S3_R1_VICTIM, stallCode: STALL_CODE.DROP_R1_PREFIX_DIVERGED };
    case "no_impacted_pools":
    case "impacted_pools_observed_no_compiler":
      return { stageId: STAGE_ID.S3_R1_VICTIM, stallCode: STALL_CODE.DROP_R1_NO_IMPACTED_POOLS };
    case "no_probeable_edges":
      return { stageId: STAGE_ID.S4_R2_PROBE, stallCode: STALL_CODE.DROP_R2_NO_PROBEABLE_EDGES };
    case "no_overlay_cycles":
      return { stageId: STAGE_ID.S5_ENUM, stallCode: STALL_CODE.DROP_ENUM_NO_CYCLE };
    case "no_profitable_amount":
      return { stageId: STAGE_ID.S6_R3A_SIZE, stallCode: STALL_CODE.DROP_R3A_NO_PROFITABLE_AMOUNT };
    case "final_verification_failed":
      return { stageId: STAGE_ID.S6_R3A_SIZE, stallCode: STALL_CODE.DROP_FINAL_VERIFICATION_FAILED };
    case "net_profit_below_threshold":
      return { stageId: STAGE_ID.S7_EV_GATE, stallCode: STALL_CODE.DROP_NET_PROFIT_BELOW_THRESHOLD };
    case "standing_position_unauthorized":
      return { stageId: STAGE_ID.S7_EV_GATE, stallCode: STALL_CODE.DROP_STANDING_UNAUTHORIZED };
    case "profitable_opportunity":
      return { stageId: STAGE_ID.S7_EV_GATE, stallCode: STALL_CODE.OK };
    case "deadline_or_aborted": {
      if (opts?.abortedByPreemption) {
        return { stageId: STAGE_ID.S8_PREEMPT, stallCode: STALL_CODE.ABORT_PREEMPTED_BY_NEWER_FRAME };
      }
      if (opts?.hasR3aTiming) {
        return { stageId: STAGE_ID.S8_PREEMPT, stallCode: STALL_CODE.ABORT_EVAL_DEADLINE };
      }
      if (opts?.hasR2Timing) {
        return { stageId: STAGE_ID.S8_PREEMPT, stallCode: STALL_CODE.ABORT_EVAL_DEADLINE };
      }
      return { stageId: STAGE_ID.S8_PREEMPT, stallCode: STALL_CODE.ABORT_EVAL_DEADLINE };
    }
    case "rpc_error":
    default:
      return { stageId: STAGE_ID.S8_PREEMPT, stallCode: STALL_CODE.OTHER_RPC_ERROR };
  }
}

export function resolveFlightRecorderEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.SEARCHER_FLIGHT_RECORDER?.trim();
  if (raw === undefined || raw === "") return true;
  return !/^(?:0|false|off|no)$/i.test(raw);
}

/** Fast IEEE 802.3 CRC32 matching Rust `flight_recorder::crc32_ieee`. */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

export function crc32Ieee(buf: Uint8Array, start = 0, end = buf.length): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ buf[i]!) & 0xff]!;
  }
  return (~crc) >>> 0;
}

export interface DecodedFlightEvent {
  readonly traceId: number;
  readonly timestampNs: bigint;
  readonly elapsedUs: number;
  readonly targetBlock: number;
  readonly stageId: number;
  readonly stageName: string;
  readonly sourceKind: number;
  readonly sourceName: string;
  readonly stallCode: number;
  readonly stallName: string;
  readonly flags: number;
  readonly isTerminal: boolean;
  readonly victimKeyPrefixHex: string;
  readonly payloadJson: Record<string, unknown> | null;
  readonly payloadRaw: Buffer;
}

export function decodeFlightRecorderSegment(buf: Buffer): DecodedFlightEvent[] {
  if (buf.length < 16) throw new Error("segment too short for MFR1 header");
  if (buf.subarray(0, 4).toString("ascii") !== FLIGHT_RECORDER_MAGIC) {
    throw new Error("invalid flight recorder magic");
  }
  const version = buf.readUInt16LE(4);
  if (version !== FLIGHT_RECORDER_VERSION) {
    throw new Error(`unsupported flight recorder version ${version}`);
  }
  const out: DecodedFlightEvent[] = [];
  let off = 16;
  while (off + 4 <= buf.length) {
    const bodyLen = buf.readUInt32LE(off);
    if (bodyLen < FIXED_RECORD_HEADER_BYTES) {
      throw new Error(`corrupt record length ${bodyLen} at offset ${off}`);
    }
    const recEnd = off + 4 + bodyLen;
    if (recEnd > buf.length) {
      // Truncated trailing write after crash: stop cleanly without discarding prior valid records.
      break;
    }
    const storedCrc = buf.readUInt32LE(recEnd - 4);
    const actualCrc = crc32Ieee(buf, off + 4, recEnd - 4);
    if (storedCrc !== actualCrc) {
      throw new Error(
        `flight recorder CRC mismatch at offset ${off}: stored=0x${storedCrc.toString(16)} actual=0x${actualCrc.toString(16)}`,
      );
    }
    const traceId = Number(buf.readBigUInt64LE(off + 4));
    const timestampNs = buf.readBigUInt64LE(off + 12);
    const elapsedUs = buf.readUInt32LE(off + 20);
    const targetBlock = Number(buf.readBigUInt64LE(off + 24));
    const stageId = buf.readUInt8(off + 32);
    const sourceKind = buf.readUInt8(off + 33);
    const stallCode = buf.readUInt16LE(off + 34);
    const flags = buf.readUInt16LE(off + 36);
    const payloadLen = buf.readUInt32LE(off + 38);
    if (payloadLen !== bodyLen - (FIXED_RECORD_HEADER_BYTES - 4) - 4) {
      throw new Error(`flight recorder payloadLen mismatch at offset ${off}`);
    }
    const victimKeyPrefixHex = `0x${buf.subarray(off + 44, off + 64).toString("hex")}`;
    const payloadRaw = Buffer.from(buf.subarray(off + FIXED_RECORD_HEADER_BYTES, recEnd - 4));
    let payloadJson: Record<string, unknown> | null = null;
    if ((flags & FLAG_PAYLOAD_JSON) !== 0 && payloadRaw.length > 0) {
      try {
        const parsed = JSON.parse(payloadRaw.toString("utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payloadJson = parsed as Record<string, unknown>;
        }
      } catch {
        payloadJson = null;
      }
    }
    out.push({
      traceId,
      timestampNs,
      elapsedUs,
      targetBlock,
      stageId,
      stageName: STAGE_NAME_BY_ID[stageId] ?? `STAGE_${stageId}`,
      sourceKind,
      sourceName: SOURCE_NAME_BY_ID[sourceKind] ?? `source_${sourceKind}`,
      stallCode,
      stallName: STALL_NAME_BY_CODE[stallCode] ?? `STALL_${stallCode}`,
      flags,
      isTerminal: (flags & FLAG_TERMINAL) !== 0,
      victimKeyPrefixHex,
      payloadJson,
      payloadRaw,
    });
    off = recEnd;
  }
  return out;
}

export function listFlightRecorderSegmentFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  // Deduplicate segments with identical numeric index (prefer uncompressed .frbin if both exist).
  const byIndex = new Map<string, string>();
  const raw = readdirSync(dir)
    .filter((f) => /^traces-(\d+)\.frbin(?:\.zst)?$/.test(f))
    .sort();
  for (const file of raw) {
    const idx = file.match(/^traces-(\d+)\.frbin/)![1]!;
    if (!byIndex.has(idx) || !file.endsWith(".zst")) {
      byIndex.set(idx, file);
    }
  }
  return [...byIndex.entries()]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([, f]) => f);
}

export function readFlightRecorderSegmentFile(filePath: string): DecodedFlightEvent[] {
  const raw = readFileSync(filePath);
  const buf = filePath.endsWith(".zst") ? zstdDecompress(raw) : raw;
  return decodeFlightRecorderSegment(buf);
}

export function readFlightRecorderDir(dir: string): DecodedFlightEvent[] {
  const files = listFlightRecorderSegmentFiles(dir);
  const events: DecodedFlightEvent[] = [];
  for (const file of files) {
    const decoded = readFlightRecorderSegmentFile(join(dir, file));
    for (let i = 0; i < decoded.length; i++) {
      events.push(decoded[i]!);
    }
  }
  return events;
}

/** Scrubs URL credentials/paths (without mangling Ethereum 64-hex tx/block hashes). */
export function scrubFlightRecorderMessage(
  msg: string,
  extraRedactor?: (s: string) => string,
): string {
  const step1 = extraRedactor ? extraRedactor(msg) : msg;
  return step1
    .replace(/\b(https?|wss?):\/\/([^/\s"'<>\\]+)([^\s"'<>\\]*)/gi, "$1://$2/[redacted]")
    .replace(/\b(api[_-]?key|token|secret|auth|password|private[_-]?key)\s*[:=]\s*[^\s,"'&;]+/gi, "$1=[redacted]");
}

export function compressFlightRecorderSegments(dir: string): { compressed: number; savedBytes: number } {
  if (!existsSync(dir)) return { compressed: 0, savedBytes: 0 };
  const files = readdirSync(dir)
    .filter((f) => /^traces-\d+\.frbin$/.test(f))
    .sort();
  let compressed = 0;
  let savedBytes = 0;
  for (const file of files) {
    const src = join(dir, file);
    const dst = `${src}.zst`;
    const raw = readFileSync(src);
    const zst = zstdCompress(raw);
    writeFileSync(dst, zst, { mode: 0o600 });
    unlinkSync(src);
    compressed++;
    savedBytes += Math.max(0, raw.length - zst.length);
  }
  return { compressed, savedBytes };
}

interface NativeFlightRecorderStats {
  readonly acceptedEvents: number;
  readonly writtenEvents: number;
  readonly droppedEvents: number;
  readonly bytesWritten: number;
  readonly segmentsRotated: number;
  readonly writeErrors: number;
  readonly closed: boolean;
}

interface NativeFlightRecorderInstance {
  allocateTraceId(): number;
  recordEvent(
    traceId: number,
    timestampNs: bigint | null | undefined,
    elapsedUs: number,
    targetBlock: number,
    stageId: number,
    sourceKind: number,
    stallCode: number,
    flags: number,
    victimKey: string,
    payloadUtf8?: string | null,
  ): boolean;
  stats(): NativeFlightRecorderStats;
  flush(): boolean;
  close(): NativeFlightRecorderStats;
}

type NativeFlightRecorderCtor = new (
  dir: string,
  queueCapacity?: number,
  maxSegmentBytes?: number,
) => NativeFlightRecorderInstance;

function tryLoadNativeFlightRecorderCtor(): NativeFlightRecorderCtor | null {
  try {
    if (!existsSync(RUST_ENUMERATOR_BINARY)) return null;
    const mod = require(RUST_ENUMERATOR_BINARY) as { NativeFlightRecorder?: NativeFlightRecorderCtor };
    return typeof mod.NativeFlightRecorder === "function" ? mod.NativeFlightRecorder : null;
  } catch {
    return null;
  }
}

export interface DeterministicReplayAnchors {
  readonly releaseCommit?: string;
  readonly botvmAddress?: string;
  readonly botvmCodeHash?: string;
  readonly overlayEpochId?: number;
  readonly parentBlockNumber?: number;
  readonly parentBlockHash?: string;
  readonly targetBlockTimestamp?: number;
  readonly targetBaseFeeWei?: string;
  readonly feeRecipient?: string;
  readonly rawTxHex?: string;
  readonly stateStreamRef?: {
    readonly streamName: string;
    readonly seq: number;
    readonly connectionEpoch?: number;
    readonly targetSlot?: number | null;
    readonly activeVenues?: number;
    readonly slotCount?: number;
  };
  readonly runtimeParams?: {
    readonly bribeBps?: number;
    readonly minNetProfitWei?: string;
    readonly nonce?: number;
    readonly evalBudgetMs?: number;
  };
}

export interface VictimFlightRecorderOptions {
  readonly directory: string;
  readonly enabled?: boolean;
  readonly queueCapacity?: number;
  readonly maxSegmentBytes?: number;
  readonly releaseCommit?: string;
  readonly botvmAddress?: string;
  readonly botvmCodeHash?: string;
  /** Optional set of lowercase addresses known by our 108-family SQL catalog (for uncovered pool detection). */
  readonly knownCatalogAddresses?: ReadonlySet<string>;
  /** Optional secret redactor (e.g. scrubBackrunSecrets) for errorMessage/diagnostic fields. */
  readonly redactText?: (msg: string) => string;
}

function safeMsToNs(ms: number | undefined): bigint {
  const effective = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : Date.now();
  return BigInt(effective) * 1_000_000n;
}

function safeElapsedUs(us: number | undefined): number {
  if (typeof us !== "number" || !Number.isFinite(us) || us <= 0) return 0;
  return Math.min(0xffffffff, Math.round(us));
}

/**
 * Shared single-source-of-truth Flight Recorder façade backed by Rust `NativeFlightRecorder`.
 * Hot-path writes are strictly non-blocking (<150ns in Rust) and never throw into trading threads.
 */
export class VictimFlightRecorder {
  public readonly directory: string;
  public readonly enabled: boolean;
  private readonly native: NativeFlightRecorderInstance | null;
  private readonly releaseCommit?: string;
  private readonly botvmAddress?: string;
  private readonly botvmCodeHash?: string;
  private knownCatalogAddresses?: ReadonlySet<string>;
  private redactText?: (msg: string) => string;
  private isClosed = false;
  private readonly firstSeenByVictim = new Map<string, { readonly source: string; readonly atMs: number }>();

  constructor(opts: VictimFlightRecorderOptions) {
    this.directory = opts.directory;
    this.enabled = opts.enabled ?? resolveFlightRecorderEnabled();
    this.releaseCommit = opts.releaseCommit;
    this.botvmAddress = opts.botvmAddress;
    this.botvmCodeHash = opts.botvmCodeHash;
    this.knownCatalogAddresses = opts.knownCatalogAddresses;
    this.redactText = opts.redactText;
    if (!this.enabled) {
      this.native = null;
      return;
    }
    const Ctor = tryLoadNativeFlightRecorderCtor();
    if (!Ctor) {
      this.native = null;
      return;
    }
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.directory, 0o700);
    } catch {
      // ignore chmod failures on non-owner dirs
    }
    this.native = new Ctor(this.directory, opts.queueCapacity, opts.maxSegmentBytes);
  }

  public isActive(): boolean {
    return this.enabled && this.native !== null && !this.isClosed;
  }

  public setKnownCatalogAddresses(addresses: ReadonlySet<string>): void {
    this.knownCatalogAddresses = addresses;
  }

  public setRedactor(fn: (msg: string) => string): void {
    this.redactText = fn;
  }

  public allocateTraceId(): number {
    try {
      return this.native && !this.isClosed ? this.native.allocateTraceId() : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Phase 0 Anti-Jitter fast path for high-frequency S0/S1/S2 drops:
   * transmits ONLY fixed-size primitive integers + `victimKey` across N-API
   * with zero JS payload allocation, zero JSON serialization, and `payload_utf8 = None`.
   */
  public recordDroppedStage(input: {
    readonly traceId?: number;
    readonly timestampNs?: bigint;
    readonly elapsedUs?: number;
    readonly targetBlock: number;
    readonly stageId: StageIdValue;
    readonly source: string | SourceKindValue;
    readonly stallCode: StallCodeValue;
    readonly victimKey: string;
    readonly terminal?: boolean;
  }): number {
    if (!this.native || this.isClosed) return 0;
    try {
      const tid =
        typeof input.traceId === "number" && Number.isFinite(input.traceId) && input.traceId > 0
          ? input.traceId
          : this.native.allocateTraceId();
      const src = typeof input.source === "number" ? input.source : sourceKindFromName(input.source);
      const flags = input.terminal === false ? 0 : FLAG_TERMINAL;
      const elapsedUs = safeElapsedUs(input.elapsedUs);
      const targetBlock = Number.isFinite(input.targetBlock) && input.targetBlock > 0 ? Math.trunc(input.targetBlock) : 0;
      this.native.recordEvent(
        tid,
        input.timestampNs ?? BigInt(Date.now()) * 1_000_000n,
        elapsedUs,
        targetBlock,
        input.stageId,
        src,
        input.stallCode,
        flags,
        String(input.victimKey ?? ""),
        null,
      );
      return tid;
    } catch {
      // Telemetry MUST NEVER throw into live MEV trading threads.
      return 0;
    }
  }

  public record(input: {
    readonly traceId?: number;
    readonly timestampNs?: bigint;
    readonly elapsedUs?: number;
    readonly targetBlock: number;
    readonly stageId: StageIdValue;
    readonly source: string | SourceKindValue;
    readonly stallCode: StallCodeValue;
    readonly terminal?: boolean;
    readonly victimKey: string;
    readonly payload?: Record<string, unknown>;
  }): number {
    if (!this.native || this.isClosed) return 0;
    if (isZeroPayloadStageDrop(input.stageId, input.stallCode)) {
      return this.recordDroppedStage({
        traceId: input.traceId,
        timestampNs: input.timestampNs,
        elapsedUs: input.elapsedUs,
        targetBlock: input.targetBlock,
        stageId: input.stageId,
        source: input.source,
        stallCode: input.stallCode,
        victimKey: input.victimKey,
        terminal: input.terminal ?? false,
      });
    }
    try {
      const tid =
        typeof input.traceId === "number" && Number.isFinite(input.traceId) && input.traceId > 0
          ? input.traceId
          : this.native.allocateTraceId();
      const src = typeof input.source === "number" ? input.source : sourceKindFromName(input.source);
      const flags = (input.terminal ? FLAG_TERMINAL : 0) | (input.payload ? FLAG_PAYLOAD_JSON : 0);
      const elapsedUs = safeElapsedUs(input.elapsedUs);
      const targetBlock = Number.isFinite(input.targetBlock) && input.targetBlock > 0 ? Math.trunc(input.targetBlock) : 0;
      const payloadStr = input.payload
        ? JSON.stringify(input.payload, (_k, v) => (typeof v === "bigint" ? v.toString() : v))
        : null;
      this.native.recordEvent(
        tid,
        input.timestampNs ?? BigInt(Date.now()) * 1_000_000n,
        elapsedUs,
        targetBlock,
        input.stageId,
        src,
        input.stallCode,
        flags,
        String(input.victimKey ?? ""),
        payloadStr,
      );
      return tid;
    } catch {
      // Telemetry MUST NEVER throw into live MEV trading threads.
      return 0;
    }
  }

  public trackFirstSeen(victimHash: string, source: string, atMs: number): {
    readonly isDuplicate: boolean;
    readonly firstSeenSource: string;
    readonly deltaFirstSeenUs: number;
  } {
    const key = victimHash.toLowerCase();
    const prev = this.firstSeenByVictim.get(key);
    if (prev) {
      return {
        isDuplicate: true,
        firstSeenSource: prev.source,
        deltaFirstSeenUs: Math.max(0, Math.round((atMs - prev.atMs) * 1000)),
      };
    }
    if (this.firstSeenByVictim.size >= 32_768) {
      const oldest = this.firstSeenByVictim.keys().next().value;
      if (oldest !== undefined) this.firstSeenByVictim.delete(oldest);
    }
    this.firstSeenByVictim.set(key, { source, atMs });
    return { isDuplicate: false, firstSeenSource: source, deltaFirstSeenUs: 0 };
  }

  /**
   * Zero-payload admission fact (`S1_ADMIT`, `STALL_CODE.OK`, non-terminal) recorded when a victim
   * transaction passes collector admission so FlightRecorder retains a correlatable record even before
   * evaluation finishes.
   */
  public recordAdmitted(input: {
    readonly txHash: string;
    readonly source: string;
    readonly targetBlock: number;
    readonly receivedAtMs: number;
  }): number {
    if (!this.native || this.isClosed) return 0;
    return this.recordDroppedStage({
      timestampNs: safeMsToNs(input.receivedAtMs),
      elapsedUs: 0,
      targetBlock: input.targetBlock,
      stageId: STAGE_ID.S1_ADMIT,
      source: input.source,
      stallCode: STALL_CODE.OK,
      terminal: false,
      victimKey: input.txHash,
    });
  }

  public recordAdmissionDrop(input: {
    readonly txHash: string;
    readonly source: string;
    readonly targetBlock: number;
    readonly from?: string;
    readonly to?: string | null;
    readonly inputData?: string;
    readonly reason: string;
    readonly receivedAtMs: number;
  }): number {
    if (!this.native || this.isClosed) return 0;
    const stallCode =
      input.reason === "no_target"
        ? STALL_CODE.DROP_ADMIT_ZERO_CALLDATA
        : input.reason === "queue_dropped"
          ? STALL_CODE.DROP_QUEUE_FULL
          : STALL_CODE.DROP_ADMIT_UNMATCHED_TO;
    const stageId = input.reason === "queue_dropped" ? STAGE_ID.S2_QUEUE : STAGE_ID.S1_ADMIT;
    return this.recordDroppedStage({
      timestampNs: safeMsToNs(input.receivedAtMs),
      elapsedUs: 0,
      targetBlock: input.targetBlock,
      stageId,
      source: input.source,
      stallCode,
      terminal: true,
      victimKey: input.txHash,
    });
  }

  /**
   * Zero-payload pre-evaluation drop recorder for `no_head`, `queue_full`, and pre-enqueue filters.
   * Always routes through primitive-only `recordDroppedStage` (zero V8 payload allocation across N-API).
   */
  public recordPreEvalDrop(input: {
    readonly txHash: string;
    readonly source: string;
    readonly targetBlock: number;
    readonly reason: "no_head" | "queue_full" | "stale_block" | "shutting_down" | "mev_share_filtered" | string;
    readonly receivedAtMs?: number;
    readonly elapsedUs?: number;
  }): number {
    if (!this.native || this.isClosed) return 0;
    let stageId: StageIdValue;
    let stallCode: StallCodeValue;
    if (input.reason === "no_head") {
      stageId = STAGE_ID.S0_INGRESS;
      stallCode = STALL_CODE.DROP_NO_HEAD;
    } else if (input.reason === "stale_block") {
      stageId = STAGE_ID.S0_INGRESS;
      stallCode = STALL_CODE.DROP_STALE_TARGET_BLOCK;
    } else if (input.reason === "queue_full") {
      stageId = STAGE_ID.S2_QUEUE;
      stallCode = STALL_CODE.DROP_QUEUE_FULL;
    } else if (input.reason === "shutting_down") {
      stageId = STAGE_ID.S2_QUEUE;
      stallCode = STALL_CODE.DROP_PRE_EVAL_EXPIRED;
    } else if (input.reason === "mev_share_filtered" || input.reason === "unmatched_address") {
      stageId = STAGE_ID.S1_ADMIT;
      stallCode = STALL_CODE.DROP_ADMIT_UNMATCHED_TO;
    } else {
      stageId = STAGE_ID.S2_QUEUE;
      stallCode = STALL_CODE.DROP_PRE_EVAL_EXPIRED;
    }
    return this.recordDroppedStage({
      timestampNs: safeMsToNs(input.receivedAtMs ?? Date.now()),
      elapsedUs: input.elapsedUs ?? 0,
      targetBlock: input.targetBlock,
      stageId,
      source: input.source,
      stallCode,
      terminal: true,
      victimKey: input.txHash,
    });
  }

  public recordVictimEvaluation(input: {
    readonly traceId?: number;
    readonly source: string;
    readonly txHash: string;
    readonly from?: string;
    readonly to?: string | null;
    readonly selector?: string;
    readonly report: BackrunEvaluationReport;
    readonly receivedAtMs: number;
    readonly queuedAtMs: number;
    readonly evalStartedAtMs: number;
    readonly firstWaveReadyAtMs?: number;
    readonly anchors?: DeterministicReplayAnchors;
  }): number {
    if (!this.native || this.isClosed) return 0;
    const { report } = input;
    const t = report.timingsMs;
    const { stageId, stallCode } = classifyEvaluationOutcome(report.outcome, {
      hasR2Timing: t.round2 !== undefined,
      hasR3aTiming: t.round3a !== undefined,
    });
    if (isZeroPayloadStageDrop(stageId, stallCode)) {
      return this.recordDroppedStage({
        traceId: input.traceId,
        timestampNs: safeMsToNs(input.receivedAtMs),
        elapsedUs: safeElapsedUs(t.total * 1000),
        targetBlock: report.targetBlock,
        stageId,
        source: input.source,
        stallCode,
        terminal: true,
        victimKey: input.txHash,
      });
    }
    const d = report.diagnostics;
    const seen = this.trackFirstSeen(input.txHash, input.source, input.receivedAtMs);

    const rawTouched = report.impact?.rawTouchedAddresses ?? [];
    const uncoveredAddresses =
      this.knownCatalogAddresses && rawTouched.length > 0
        ? rawTouched.filter((a) => !this.knownCatalogAddresses!.has(a.toLowerCase())).slice(0, 32)
        : [];
    const topCandidates = (report.topCandidates ?? []).slice(0, 3).map((c) => ({
      edgeIds: c.edgeIds,
      hops: c.hops,
      spreadBps: c.spreadBps,
    }));

    const safeAnchors = input.anchors
      ? {
          ...input.anchors,
          ...(typeof input.anchors.rawTxHex === "string" && input.anchors.rawTxHex.length > 131_072
            ? { rawTxHex: undefined, rawTxOmittedBytes: input.anchors.rawTxHex.length / 2 }
            : {}),
        }
      : undefined;
    const scrubbedError = report.errorMessage
      ? scrubFlightRecorderMessage(report.errorMessage, this.redactText).slice(0, 240)
      : undefined;

    return this.record({
      traceId: input.traceId,
      timestampNs: safeMsToNs(input.receivedAtMs),
      elapsedUs: safeElapsedUs(t.total * 1000),
      targetBlock: report.targetBlock,
      stageId,
      source: input.source,
      stallCode,
      terminal: report.outcome !== "profitable_opportunity",
      victimKey: input.txHash,
      payload: {
        kind: "victim_eval",
        victimTxHash: input.txHash.toLowerCase(),
        source: input.source,
        firstSeenSource: seen.firstSeenSource,
        deltaFirstSeenUs: seen.deltaFirstSeenUs,
        from: input.from?.toLowerCase() ?? null,
        to: input.to?.toLowerCase() ?? null,
        selector: input.selector ?? null,
        outcome: report.outcome,
        targetBlock: report.targetBlock,
        receivedAtMs: input.receivedAtMs,
        queuedAtMs: input.queuedAtMs,
        evalStartedAtMs: input.evalStartedAtMs,
        ...(input.firstWaveReadyAtMs !== undefined ? { firstWaveReadyAtMs: input.firstWaveReadyAtMs } : {}),
        timingsMs: {
          queue: Math.max(0, input.evalStartedAtMs - input.queuedAtMs),
          total: Number(t.total.toFixed(3)),
          ...(t.round1 !== undefined ? { r1: Number(t.round1.toFixed(3)) } : {}),
          ...(t.round2 !== undefined ? { r2: Number(t.round2.toFixed(3)) } : {}),
          ...(t.round2LocalExecMs !== undefined ? { r2Loc: Number(t.round2LocalExecMs.toFixed(3)) } : {}),
          ...(t.round2MaxRpc !== undefined ? { r2Rpc: Number(t.round2MaxRpc.toFixed(3)) } : {}),
          ...(t.enumerate !== undefined ? { enum: Number(t.enumerate.toFixed(3)) } : {}),
          ...(t.enumerateRust !== undefined ? { enumRust: Number(t.enumerateRust.toFixed(3)) } : {}),
          ...(t.round3a !== undefined ? { r3a: Number(t.round3a.toFixed(3)) } : {}),
          ...(t.round3aMaxRpc !== undefined ? { r3aRpc: Number(t.round3aMaxRpc.toFixed(3)) } : {}),
          ...(t.round3aFallbackCount !== undefined ? { r3aFb: t.round3aFallbackCount } : {}),
          ...(t.round3b !== undefined ? { r3b: Number(t.round3b.toFixed(3)) } : {}),
        },
        impact: report.impact
          ? {
              triggeredEdges: report.impact.triggeredEdgeIds.length,
              directPhysicalEdges: report.impact.directPhysicalEdgeIds.length,
              rawTouchedAddressesCount: rawTouched.length,
              rawTouchedAddresses: rawTouched.slice(0, 24),
              uncoveredAddresses,
            }
          : null,
        probedEdgesCount: report.probedEdgesCount ?? 0,
        overlayCandidatesCount: report.overlayCandidatesCount ?? 0,
        topCandidates,
        diagnostics: d
          ? {
              cyclesTested: d.cyclesTested,
              trialsSimulated: d.trialsSimulated,
              bestGrossWeth: d.bestGrossWeth.toString(),
              bestGasUsed: d.bestGasUsed.toString(),
              ...(d.coarseWinnerEnumRank !== undefined ? { coarseWinnerEnumRank: d.coarseWinnerEnumRank } : {}),
              ...(d.round2Funnel ? { round2Funnel: d.round2Funnel } : {}),
            }
          : null,
        winningWave: report.winningWave
          ? {
              wave: report.winningWave.wave,
              replacementUuid: report.winningWave.replacementUuid,
              amountInWeth: report.winningWave.amountInWeth.toString(),
              grossProfitWei: report.winningWave.expectedGrossProfitWeth.toString(),
              baseGasCostWei: report.winningWave.expectedBaseGasCostWei.toString(),
              coinbaseBidWei: report.winningWave.coinbaseBidWei.toString(),
              expectedNetProfitWei: report.winningWave.expectedNetProfitWei.toString(),
              gasUsed: report.winningWave.gasUsed.toString(),
              edgeIds: report.winningWave.edgeIds,
            }
          : null,
        ...(scrubbedError ? { errorMessage: scrubbedError } : {}),
        anchors: {
          ...(this.releaseCommit ? { releaseCommit: this.releaseCommit } : {}),
          ...(this.botvmAddress ? { botvmAddress: this.botvmAddress } : {}),
          ...(this.botvmCodeHash ? { botvmCodeHash: this.botvmCodeHash } : {}),
          ...(safeAnchors ?? {}),
        },
      },
    });
  }

  public recordStateStreamEvent(input: {
    readonly traceId?: number;
    readonly streamName: string;
    readonly seq: number;
    readonly targetBlock: number;
    readonly stageId: StageIdValue;
    readonly stallCode: StallCodeValue;
    readonly terminal: boolean;
    readonly elapsedUs?: number;
    readonly receivedAtMs: number;
    readonly payload?: Record<string, unknown>;
  }): number {
    if (!this.native || this.isClosed) return 0;
    if (isZeroPayloadStageDrop(input.stageId, input.stallCode)) {
      return this.recordDroppedStage({
        traceId: input.traceId,
        timestampNs: safeMsToNs(input.receivedAtMs),
        elapsedUs: safeElapsedUs(input.elapsedUs),
        targetBlock: input.targetBlock,
        stageId: input.stageId,
        source: input.streamName,
        stallCode: input.stallCode,
        terminal: input.terminal,
        victimKey: `${input.streamName}:${input.seq}`,
      });
    }
    return this.record({
      traceId: input.traceId,
      timestampNs: safeMsToNs(input.receivedAtMs),
      elapsedUs: safeElapsedUs(input.elapsedUs),
      targetBlock: input.targetBlock,
      stageId: input.stageId,
      source: input.streamName,
      stallCode: input.stallCode,
      terminal: input.terminal,
      victimKey: `${input.streamName}:${input.seq}`,
      payload: {
        kind: "state_stream",
        streamName: input.streamName,
        seq: input.seq,
        ...(this.releaseCommit ? { releaseCommit: this.releaseCommit } : {}),
        ...(this.botvmAddress ? { botvmAddress: this.botvmAddress } : {}),
        ...(input.payload ?? {}),
      },
    });
  }

  public stats(): NativeFlightRecorderStats | null {
    return this.native ? this.native.stats() : null;
  }

  public flush(): boolean {
    return this.native ? this.native.flush() : true;
  }

  public close(opts?: { readonly buildIndex?: boolean; readonly compressSegments?: boolean }): NativeFlightRecorderStats | null {
    if (!this.native) return null;
    if (this.isClosed) return this.native.stats();
    this.isClosed = true;
    const stats = this.native.close();
    if (opts?.buildIndex) {
      try {
        buildFlightRecorderSqliteIndex(this.directory);
      } catch {
        // indexing is offline-retryable; never fail process shutdown
      }
    }
    if (opts?.compressSegments) {
      try {
        compressFlightRecorderSegments(this.directory);
      } catch {
        // best-effort archival
      }
    }
    return stats;
  }
}

export interface FlightRecorderIndexSummary {
  readonly dbPath: string;
  readonly indexedEvents: number;
  readonly distinctTraces: number;
  readonly stallCounts: Readonly<Record<string, number>>;
}

/**
 * Builds or rebuilds `<flightRecorderDir>/index.sqlite` from all binary segments in `dir`
 * using Node 26 built-in `node:sqlite` (zero native npm dependencies).
 */
export function buildFlightRecorderSqliteIndex(flightRecorderDir: string): FlightRecorderIndexSummary {
  const segmentFiles = listFlightRecorderSegmentFiles(flightRecorderDir);
  const dbPath = join(flightRecorderDir, "index.sqlite");
  const db = openNodeSqliteDatabase(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS trace_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trace_id INTEGER NOT NULL,
        timestamp_ns TEXT NOT NULL,
        elapsed_us INTEGER NOT NULL,
        target_block INTEGER NOT NULL,
        stage_id INTEGER NOT NULL,
        stage_name TEXT NOT NULL,
        source_kind INTEGER NOT NULL,
        source_name TEXT NOT NULL,
        stall_code INTEGER NOT NULL,
        stall_name TEXT NOT NULL,
        is_terminal INTEGER NOT NULL,
        victim_key TEXT NOT NULL,
        victim_tx_hash TEXT,
        stream_name TEXT,
        stream_seq INTEGER,
        outcome TEXT,
        gross_wei TEXT,
        net_wei TEXT,
        onchain_winner_tx TEXT,
        postmortem_verdict TEXT,
        payload_json TEXT
      );
      DELETE FROM trace_events;
      CREATE INDEX IF NOT EXISTS idx_te_victim_tx ON trace_events(victim_tx_hash);
      CREATE INDEX IF NOT EXISTS idx_te_target_block ON trace_events(target_block);
      CREATE INDEX IF NOT EXISTS idx_te_stall_code ON trace_events(stall_code);
      CREATE INDEX IF NOT EXISTS idx_te_stream_seq ON trace_events(stream_name, stream_seq);
      CREATE INDEX IF NOT EXISTS idx_te_trace_id ON trace_events(trace_id);
    `);
    const insert = db.prepare(`
      INSERT INTO trace_events (
        trace_id, timestamp_ns, elapsed_us, target_block,
        stage_id, stage_name, source_kind, source_name,
        stall_code, stall_name, is_terminal, victim_key,
        victim_tx_hash, stream_name, stream_seq, outcome,
        gross_wei, net_wei, onchain_winner_tx, postmortem_verdict, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const distinct = new Set<number>();
    const stallCounts: Record<string, number> = {};
    let totalIndexed = 0;
    // Stream one segment at a time so V8 heap stays O(single segment) even on multi-GB runs.
    for (const segFile of segmentFiles) {
      const segEvents = readFlightRecorderSegmentFile(join(flightRecorderDir, segFile));
      db.exec("BEGIN");
      try {
        for (let i = 0; i < segEvents.length; i++) {
          const ev = segEvents[i]!;
          totalIndexed++;
          distinct.add(ev.traceId);
          if (ev.isTerminal) {
            stallCounts[ev.stallName] = (stallCounts[ev.stallName] ?? 0) + 1;
          }
          const p = ev.payloadJson;
          const victimTxHash = typeof p?.victimTxHash === "string" ? p.victimTxHash : null;
          const streamName = typeof p?.streamName === "string" ? p.streamName : null;
          const streamSeq = typeof p?.seq === "number" ? p.seq : null;
          const outcome = typeof p?.outcome === "string" ? p.outcome : null;
          const wave = p?.winningWave as Record<string, unknown> | undefined;
          const diag = p?.diagnostics as Record<string, unknown> | undefined;
          const grossWei =
            typeof wave?.grossProfitWei === "string"
              ? wave.grossProfitWei
              : typeof p?.grossProfitWei === "string"
                ? p.grossProfitWei
                : typeof diag?.bestGrossWeth === "string"
                  ? diag.bestGrossWeth
                  : null;
          const netWei =
            typeof wave?.expectedNetProfitWei === "string"
              ? wave.expectedNetProfitWei
              : typeof p?.expectedNetProfitWei === "string"
                ? p.expectedNetProfitWei
                : null;
          const winnerTx = typeof p?.onchainWinnerTx === "string" ? p.onchainWinnerTx : null;
          const pmVerdict = typeof p?.postmortemVerdict === "string" ? p.postmortemVerdict : null;
          insert.run(
            ev.traceId,
            ev.timestampNs.toString(),
            ev.elapsedUs,
            ev.targetBlock,
            ev.stageId,
            ev.stageName,
            ev.sourceKind,
            ev.sourceName,
            ev.stallCode,
            ev.stallName,
            ev.isTerminal ? 1 : 0,
            ev.victimKeyPrefixHex,
            victimTxHash,
            streamName,
            streamSeq,
            outcome,
            grossWei,
            netWei,
            winnerTx,
            pmVerdict,
            p ? JSON.stringify(p) : null,
          );
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    }
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      // ignore
    }
    return {
      dbPath,
      indexedEvents: totalIndexed,
      distinctTraces: distinct.size,
      stallCounts,
    };
  } finally {
    db.close();
  }
}
