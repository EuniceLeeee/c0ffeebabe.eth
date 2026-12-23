/**
 * Single-source-of-truth TypeScript counterpart to `listener/rust-enumerator/src/wire_codec.rs`
 * (`MVW1` v1 flat little-endian binary wire codec).
 *
 * Eliminates `JSON.stringify` / `serde_json` / `JSON.parse` across N-API on both R2 probing
 * and R3a sizing, and supports:
 * - Stateful incremental State-Stream frame diffing (`StreamFrameDiffTracker`)
 * - Pre-registered static probe & R3a template ID caches
 * - Strict bounds checks on decode mirroring `wire_codec.rs`
 */

import type {
  LocalR2AccountOverride,
  LocalR2BaseAccount,
  LocalR2CallOutcome,
  LocalR2Envelope,
  LocalR2EnvelopeOutcome,
  LocalR2StorageEntry,
  LocalR2TargetEnv,
  LocalR3aCycleInput,
  LocalR3aCycleOutcome,
  LocalR3aTrialOutcome,
} from "./r2-local.js";

export const WIRE_MAGIC = Buffer.from("MVW1", "ascii");
export const WIRE_VERSION = 1;
export const WIRE_HEADER_LEN = 8;

export const MSG_RUN_R2_REQ = 1;
export const MSG_RUN_R2_RESP = 2;
export const MSG_RUN_R3A_REQ = 3;
export const MSG_RUN_R3A_RESP = 4;
export const MSG_REGISTER_PROBE_TEMPLATE_REQ = 5;
export const MSG_REGISTER_R3A_TEMPLATE_REQ = 6;
export const MSG_APPLY_BASE_BLOCK_REQ = 7;
export const MSG_APPLY_BASE_BLOCK_RESP = 8;
export const MSG_MERGE_LEARNED_PATCH_REQ = 9;
export const MSG_MERGE_LEARNED_PATCH_RESP = 10;

// Request header flags
export const R2_FLAG_SKIP_WITNESS = 1 << 0;
export const R2_FLAG_FRAME_DIFF = 1 << 1;
export const R2_FLAG_RESET_SESSION = 1 << 2;
export const R2_FLAG_HAS_SESSION = 1 << 3;

export const R3A_FLAG_FRAME_DIFF = 1 << 1;
export const R3A_FLAG_RESET_SESSION = 1 << 2;
export const R3A_FLAG_HAS_SESSION = 1 << 3;

export const BASE_FLAG_IS_REORG = 1 << 0;

// Response header flags
export const R2_RESP_FLAG_STALE_PARENT = 1 << 0;
export const R2_RESP_FLAG_NEED_FULL_FRAME = 1 << 1;

export const R3A_RESP_FLAG_OK = 1 << 0;
export const R3A_RESP_FLAG_STALE_PARENT = 1 << 1;
export const R3A_RESP_FLAG_NEED_FULL_FRAME = 1 << 2;
export const R3A_RESP_FLAG_HAS_TOP_MISS = 1 << 3;

export const PATCH_RESP_FLAG_STALE_PARENT = 1 << 0;

// AccountOverride field mask
const OV_MASK_BALANCE = 1 << 0;
const OV_MASK_NONCE = 1 << 1;
const OV_MASK_INLINE_CODE = 1 << 2;
const OV_MASK_CODE_BUNDLE_ID = 1 << 3;
const OV_MASK_STATE_DIFF = 1 << 4;

// BaseAccount field mask
const BASE_ACC_EXISTS_PRESENT = 1 << 0;
const BASE_ACC_EXISTS_VALUE = 1 << 1;
const BASE_ACC_HAS_BALANCE = 1 << 2;
const BASE_ACC_HAS_NONCE = 1 << 3;
const BASE_ACC_HAS_CODE = 1 << 4;
const BASE_ACC_REUSE_CACHED_CODE = 1 << 5;

// WireCall kind & flags
const CALL_KIND_INLINE = 0;
const CALL_KIND_TEMPLATE = 1;
const CALL_FLAG_HAS_VALUE = 1 << 0;
const CALL_FLAG_HAS_GAS_PRICE = 1 << 1;
const CALL_FLAG_HAS_GAS_LIMIT = 1 << 2;

// WireEnvelopeOutcome flags
const ENV_OUT_OK = 1 << 0;
const ENV_OUT_TIMED_OUT = 1 << 1;
const ENV_OUT_HAS_CACHE_MISS = 1 << 2;
const ENV_OUT_HAS_MISS_ADDR = 1 << 3;
const ENV_OUT_HAS_MISS_SLOT = 1 << 4;
const ENV_OUT_HAS_EVM_ERROR = 1 << 5;
const ENV_OUT_HAS_ID = 1 << 6;

// WireCallOutcome flags
const CALL_OUT_STATUS_OK = 1 << 0;
const CALL_OUT_HAS_PRE_REFUND = 1 << 1;
const CALL_OUT_HAS_ERROR = 1 << 2;

// R3a cycle flags
const R3A_CYC_HAS_PRE_BALANCE_SLOT = 1 << 0;
const R3A_CYC_HAS_GAS_PRICE = 1 << 1;
const R3A_CYC_HAS_VALUE = 1 << 2;
const R3A_CYC_EXPLICIT_CALLS = 1 << 3;
const R3A_CYC_USES_TEMPLATE_ID = 1 << 4;

// R3a explicit call flags
const R3A_EC_HAS_AMOUNT_U256 = 1 << 0;
const R3A_EC_HAS_VALUE = 1 << 1;
const R3A_EC_HAS_GAS_LIMIT = 1 << 2;
const R3A_EC_HAS_GAS_PRICE = 1 << 3;
const R3A_EC_HAS_AMOUNT_STR = 1 << 4;

// R3a cycle outcome flags
const R3A_CYC_OUT_OK = 1 << 0;
const R3A_CYC_OUT_HAS_MISS = 1 << 1;
const R3A_CYC_OUT_HAS_MISS_ADDR = 1 << 2;
const R3A_CYC_OUT_HAS_MISS_SLOT = 1 << 3;

// R3a trial outcome flags (u16)
const R3A_TRIAL_OK = 1 << 0;
const R3A_TRIAL_TIMED_OUT = 1 << 1;
const R3A_TRIAL_HAS_CACHE_MISS = 1 << 2;
const R3A_TRIAL_HAS_MISS_ADDR = 1 << 3;
const R3A_TRIAL_HAS_MISS_SLOT = 1 << 4;
const R3A_TRIAL_HAS_EVM_ERROR = 1 << 5;
const R3A_TRIAL_HAS_EXEC_RESULT = 1 << 6;
const R3A_TRIAL_STATUS_OK = 1 << 7;
const R3A_TRIAL_GROSS_NEG = 1 << 8;
const R3A_TRIAL_HAS_ERROR = 1 << 9;
const R3A_TRIAL_HAS_PRE_REFUND = 1 << 10;
const R3A_TRIAL_AMOUNT_IS_STR = 1 << 11;

const BUNDLE_ID_TAG_B256 = 0;
const BUNDLE_ID_TAG_STR = 1;

const MAX_WIRE_BYTES = 64 * 1024 * 1024;
const MAX_COUNT = 65_536;
const MAX_CALLDATA_BYTES = 4 * 1024 * 1024;
const MAX_STRING_BYTES = 65_536;

const MISS_KIND_NAMES: readonly (string | undefined)[] = [
  undefined,
  "account",
  "code",
  "storage",
  "block_hash",
];

const SPEC_TAG_NAMES: readonly (string | undefined)[] = [
  undefined,
  "PRAGUE",
  "OSAKA",
];

// Fast lookup table for hex nibble decoding (avoids regex & intermediate strings).
const HEX_LUT = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_LUT[48 + i] = i;
for (let i = 0; i < 6; i++) {
  HEX_LUT[65 + i] = 10 + i;
  HEX_LUT[97 + i] = 10 + i;
}

const ZERO_32 = Buffer.alloc(32);

function strip0x(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.charCodeAt(0) === 48 && (s.charCodeAt(1) === 120 || s.charCodeAt(1) === 88)) {
    return s.slice(2);
  }
  return s;
}

function isB256HexString(raw: string): boolean {
  const s = raw.trim();
  if (s.length !== 66) return false;
  if (s.charCodeAt(0) !== 48 || (s.charCodeAt(1) !== 120 && s.charCodeAt(1) !== 88)) return false;
  for (let i = 2; i < 66; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128 || HEX_LUT[c]! < 0) return false;
  }
  return true;
}

function isHexQuantityOrDecimalU256(raw: string): boolean {
  const s = raw.trim();
  if (s.length === 0) return false;
  if (s.length >= 2 && s.charCodeAt(0) === 48 && (s.charCodeAt(1) === 120 || s.charCodeAt(1) === 88)) {
    const hex = s.slice(2);
    if (hex.length === 0 || hex.length > 64) return false;
    for (let i = 0; i < hex.length; i++) {
      const c = hex.charCodeAt(i);
      if (c >= 128 || HEX_LUT[c]! < 0) return false;
    }
    return true;
  }
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/** Decode 32-byte BE unsigned integer at `buf[off..off+32]` into a `bigint`. */
function readU256BigInt(buf: Buffer, off: number): bigint {
  const w0 = buf.readBigUInt64BE(off);
  const w1 = buf.readBigUInt64BE(off + 8);
  const w2 = buf.readBigUInt64BE(off + 16);
  const w3 = buf.readBigUInt64BE(off + 24);
  if (w0 === 0n && w1 === 0n && w2 === 0n) return w3;
  return (w0 << 192n) | (w1 << 128n) | (w2 << 64n) | w3;
}

function formatU256Hex(buf: Buffer, off: number): string {
  return `0x${readU256BigInt(buf, off).toString(16)}`;
}

// ---------------------------------------------------------------------------
// Reusable Growable Binary Writer (eliminates per-field Buffer allocations)
// ---------------------------------------------------------------------------

class WireBufWriter {
  private buf: Buffer;
  private pos = 0;

  constructor(initialCap = 4096) {
    this.buf = Buffer.allocUnsafe(initialCap);
  }

  private ensure(extra: number): void {
    const need = this.pos + extra;
    if (need <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < need) nextCap *= 2;
    const next = Buffer.allocUnsafe(nextCap);
    this.buf.copy(next, 0, 0, this.pos);
    this.buf = next;
  }

  finish(): Buffer {
    return this.buf.subarray(0, this.pos);
  }

  writeHeader(kind: number, flags: number): void {
    this.ensure(WIRE_HEADER_LEN);
    WIRE_MAGIC.copy(this.buf, this.pos);
    this.buf.writeUInt16LE(WIRE_VERSION, this.pos + 4);
    this.buf[this.pos + 6] = kind & 0xff;
    this.buf[this.pos + 7] = flags & 0xff;
    this.pos += WIRE_HEADER_LEN;
  }

  writeU8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  writeU16(v: number): void {
    this.ensure(2);
    this.buf.writeUInt16LE(v >>> 0, this.pos);
    this.pos += 2;
  }

  writeU32(v: number): void {
    this.ensure(4);
    this.buf.writeUInt32LE(v >>> 0, this.pos);
    this.pos += 4;
  }

  writeU64(v: number | bigint): void {
    this.ensure(8);
    const big = typeof v === "bigint" ? v : BigInt(Math.trunc(v));
    this.buf.writeBigUInt64LE(big, this.pos);
    this.pos += 8;
  }

  writeAddressHex(addr: string): void {
    this.ensure(20);
    const clean = strip0x(addr);
    if (clean.length !== 40) {
      throw new Error(`hot-wire-codec: invalid address ${addr}`);
    }
    const written = this.buf.write(clean, this.pos, 20, "hex");
    if (written !== 20) {
      throw new Error(`hot-wire-codec: invalid address hex ${addr}`);
    }
    this.pos += 20;
  }

  writeB256Hex(raw: string): void {
    this.ensure(32);
    const clean = strip0x(raw);
    if (clean.length !== 64) {
      throw new Error(`hot-wire-codec: invalid b256 ${raw}`);
    }
    const written = this.buf.write(clean, this.pos, 32, "hex");
    if (written !== 32) {
      throw new Error(`hot-wire-codec: invalid b256 hex ${raw}`);
    }
    this.pos += 32;
  }

  writeU256HexOrDec(raw: string): void {
    this.ensure(32);
    const s = raw.trim();
    if (s.length >= 2 && s.charCodeAt(0) === 48 && (s.charCodeAt(1) === 120 || s.charCodeAt(1) === 88)) {
      const hex = s.slice(2);
      if (hex.length === 64) {
        const written = this.buf.write(hex, this.pos, 32, "hex");
        if (written !== 32) {
          throw new Error(`hot-wire-codec: invalid u256 hex ${raw}`);
        }
        this.pos += 32;
        return;
      }
      if (hex.length === 0) {
        ZERO_32.copy(this.buf, this.pos);
        this.pos += 32;
        return;
      }
      if (hex.length > 64) {
        throw new Error(`hot-wire-codec: u256 hex exceeds 32 bytes: ${raw}`);
      }
      const padded = hex.length % 2 === 1 ? `0${hex}` : hex;
      const byteLen = padded.length >>> 1;
      const zeroPad = 32 - byteLen;
      if (zeroPad > 0) {
        this.buf.fill(0, this.pos, this.pos + zeroPad);
      }
      const written = this.buf.write(padded, this.pos + zeroPad, byteLen, "hex");
      if (written !== byteLen) {
        throw new Error(`hot-wire-codec: invalid u256 hex ${raw}`);
      }
      this.pos += 32;
      return;
    }
    const v = BigInt(s);
    if (v < 0n || v >= (1n << 256n)) {
      throw new Error(`hot-wire-codec: u256 out of range: ${raw}`);
    }
    this.writeU256BigInt(v);
  }

  writeU256BigInt(v: bigint): void {
    this.ensure(32);
    const mask64 = 0xffffffffffffffffn;
    this.buf.writeBigUInt64BE((v >> 192n) & mask64, this.pos);
    this.buf.writeBigUInt64BE((v >> 128n) & mask64, this.pos + 8);
    this.buf.writeBigUInt64BE((v >> 64n) & mask64, this.pos + 16);
    this.buf.writeBigUInt64BE(v & mask64, this.pos + 24);
    this.pos += 32;
  }

  writeHexBytesU32(raw: string): void {
    const clean = strip0x(raw);
    if (clean.length === 0) {
      this.writeU32(0);
      return;
    }
    const normalized = clean.length % 2 === 1 ? `0${clean}` : clean;
    const byteLen = normalized.length >>> 1;
    this.ensure(4 + byteLen);
    this.buf.writeUInt32LE(byteLen, this.pos);
    this.pos += 4;
    const written = this.buf.write(normalized, this.pos, byteLen, "hex");
    if (written !== byteLen) {
      throw new Error(`hot-wire-codec: invalid hex bytes`);
    }
    this.pos += byteLen;
  }

  writeStringU16(s: string): void {
    if (s.length === 0) {
      this.writeU16(0);
      return;
    }
    const byteLen = Buffer.byteLength(s, "utf8");
    if (byteLen > MAX_STRING_BYTES) {
      throw new Error(`hot-wire-codec: string length ${byteLen} exceeds ${MAX_STRING_BYTES}`);
    }
    this.ensure(2 + byteLen);
    this.buf.writeUInt16LE(byteLen, this.pos);
    this.pos += 2;
    this.buf.write(s, this.pos, byteLen, "utf8");
    this.pos += byteLen;
  }

  writeBundleId(id: string): void {
    if (isB256HexString(id)) {
      this.writeU8(BUNDLE_ID_TAG_B256);
      this.writeB256Hex(id);
    } else {
      this.writeU8(BUNDLE_ID_TAG_STR);
      this.writeStringU16(id.trim().toLowerCase());
    }
  }

  writeTargetEnv(env: LocalR2TargetEnv): void {
    this.writeU64(env.number);
    this.writeU64(env.timestamp);
    this.writeU64(env.gasLimit);
    this.writeU64(env.baseFeePerGas);
    this.writeAddressHex(env.feeRecipient);
    if (env.prevrandao !== undefined) {
      this.writeU8(1);
      this.writeB256Hex(env.prevrandao);
    } else {
      this.writeU8(0);
      this.ensure(32);
      ZERO_32.copy(this.buf, this.pos);
      this.pos += 32;
    }
    this.writeU64(env.excessBlobGas ?? 0);
  }

  writeAccountOverride(ov: LocalR2AccountOverride): void {
    if (ov.code !== undefined && ov.codeBundleId !== undefined) {
      throw new Error(`hot-wire-codec: override for ${ov.address} sets both code and codeBundleId`);
    }
    this.writeAddressHex(ov.address);
    let mask = 0;
    if (ov.balance !== undefined) mask |= OV_MASK_BALANCE;
    if (ov.nonce !== undefined) mask |= OV_MASK_NONCE;
    if (ov.code !== undefined) mask |= OV_MASK_INLINE_CODE;
    if (ov.codeBundleId !== undefined) mask |= OV_MASK_CODE_BUNDLE_ID;
    if (ov.stateDiff && ov.stateDiff.length > 0) mask |= OV_MASK_STATE_DIFF;
    this.writeU8(mask);
    if (ov.balance !== undefined) this.writeU256HexOrDec(ov.balance);
    if (ov.nonce !== undefined) this.writeU64(ov.nonce);
    if (ov.code !== undefined) this.writeHexBytesU32(ov.code);
    if (ov.codeBundleId !== undefined) this.writeBundleId(ov.codeBundleId);
    if (ov.stateDiff && ov.stateDiff.length > 0) {
      this.writeU32(ov.stateDiff.length);
      for (let i = 0; i < ov.stateDiff.length; i++) {
        const pair = ov.stateDiff[i]!;
        this.writeU256HexOrDec(pair[0]);
        this.writeU256HexOrDec(pair[1]);
      }
    }
  }

  writeBaseAccount(acc: LocalR2BaseAccount): void {
    this.writeAddressHex(acc.address);
    let mask = 0;
    if (acc.exists !== undefined) {
      mask |= BASE_ACC_EXISTS_PRESENT;
      if (acc.exists) mask |= BASE_ACC_EXISTS_VALUE;
    }
    if (acc.balance !== undefined) mask |= BASE_ACC_HAS_BALANCE;
    if (acc.nonce !== undefined) mask |= BASE_ACC_HAS_NONCE;
    if (acc.code !== undefined) mask |= BASE_ACC_HAS_CODE;
    if (acc.reuseCachedCode === true) mask |= BASE_ACC_REUSE_CACHED_CODE;
    this.writeU8(mask);
    if (acc.balance !== undefined) this.writeU256HexOrDec(acc.balance);
    if (acc.nonce !== undefined) this.writeU64(acc.nonce);
    if (acc.code !== undefined) this.writeHexBytesU32(acc.code);
  }
}

// ---------------------------------------------------------------------------
// Strict Bounds-Checked Binary Reader
// ---------------------------------------------------------------------------

class WireBufReader {
  private readonly buf: Buffer;
  private pos = 0;

  constructor(buf: Buffer) {
    if (!Buffer.isBuffer(buf)) {
      throw new Error("hot-wire-codec: expected Buffer");
    }
    if (buf.length > MAX_WIRE_BYTES) {
      throw new Error(`hot-wire-codec: payload too large (${buf.length} > ${MAX_WIRE_BYTES})`);
    }
    this.buf = buf;
  }

  private need(n: number): void {
    if (n < 0 || this.pos + n > this.buf.length) {
      throw new Error(
        `hot-wire-codec: truncated buffer (need ${n}, remaining ${this.buf.length - this.pos})`,
      );
    }
  }

  finish(): void {
    const rem = this.buf.length - this.pos;
    if (rem !== 0) {
      throw new Error(`hot-wire-codec: ${rem} trailing bytes`);
    }
  }

  readHeader(expectedKind: number): number {
    this.need(WIRE_HEADER_LEN);
    if (
      this.buf[this.pos] !== WIRE_MAGIC[0] ||
      this.buf[this.pos + 1] !== WIRE_MAGIC[1] ||
      this.buf[this.pos + 2] !== WIRE_MAGIC[2] ||
      this.buf[this.pos + 3] !== WIRE_MAGIC[3]
    ) {
      throw new Error("hot-wire-codec: invalid wire magic");
    }
    const version = this.buf.readUInt16LE(this.pos + 4);
    if (version !== WIRE_VERSION) {
      throw new Error(`hot-wire-codec: unsupported version ${version}`);
    }
    const kind = this.buf[this.pos + 6]!;
    if (kind !== expectedKind) {
      throw new Error(`hot-wire-codec: unexpected kind ${kind} (expected ${expectedKind})`);
    }
    const flags = this.buf[this.pos + 7]!;
    this.pos += WIRE_HEADER_LEN;
    return flags;
  }

  readU8(): number {
    this.need(1);
    return this.buf[this.pos++]!;
  }

  readU16(): number {
    this.need(2);
    const v = this.buf.readUInt16LE(this.pos);
    this.pos += 2;
    return v;
  }

  readU32(): number {
    this.need(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  readCountU32(label: string): number {
    const n = this.readU32();
    if (n > MAX_COUNT) {
      throw new Error(`hot-wire-codec: ${label} count ${n} exceeds ${MAX_COUNT}`);
    }
    return n;
  }

  readU64BigInt(): bigint {
    this.need(8);
    const v = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return v;
  }

  readF64(): number {
    this.need(8);
    const v = this.buf.readDoubleLE(this.pos);
    this.pos += 8;
    return v;
  }

  readAddressHex(): string {
    this.need(20);
    const hex = this.buf.toString("hex", this.pos, this.pos + 20);
    this.pos += 20;
    return `0x${hex}`;
  }

  readB256Hex(): string {
    this.need(32);
    const hex = this.buf.toString("hex", this.pos, this.pos + 32);
    this.pos += 32;
    return `0x${hex}`;
  }

  readU256Hex(): string {
    this.need(32);
    const s = formatU256Hex(this.buf, this.pos);
    this.pos += 32;
    return s;
  }

  readU256BigInt(): bigint {
    this.need(32);
    const v = readU256BigInt(this.buf, this.pos);
    this.pos += 32;
    return v;
  }

  readHexBytesU32(): string {
    const len = this.readU32();
    if (len > MAX_CALLDATA_BYTES) {
      throw new Error(`hot-wire-codec: bytes length ${len} exceeds ${MAX_CALLDATA_BYTES}`);
    }
    this.need(len);
    if (len === 0) return "0x";
    const hex = this.buf.toString("hex", this.pos, this.pos + len);
    this.pos += len;
    return `0x${hex}`;
  }

  readStringU16(): string {
    const len = this.readU16();
    if (len > MAX_STRING_BYTES) {
      throw new Error(`hot-wire-codec: string length ${len} exceeds ${MAX_STRING_BYTES}`);
    }
    this.need(len);
    if (len === 0) return "";
    const s = this.buf.toString("utf8", this.pos, this.pos + len);
    this.pos += len;
    return s;
  }

  readMissInfo(hasAddr: boolean, hasSlot: boolean): {
    readonly cacheMiss: string;
    readonly missKind?: string;
    readonly missAddress?: string;
    readonly missSlot?: string;
  } {
    const kindTag = this.readU8();
    if (kindTag >= MISS_KIND_NAMES.length) {
      throw new Error(`hot-wire-codec: invalid missKind tag ${kindTag}`);
    }
    const missKind = MISS_KIND_NAMES[kindTag];
    const cacheMiss = this.readStringU16();
    const missAddress = hasAddr ? this.readAddressHex() : undefined;
    const missSlot = hasSlot ? this.readB256Hex() : undefined;
    return {
      cacheMiss,
      ...(missKind !== undefined ? { missKind } : {}),
      ...(missAddress !== undefined ? { missAddress } : {}),
      ...(missSlot !== undefined ? { missSlot } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// Stateful Incremental State-Stream Frame Diff Tracker
// ---------------------------------------------------------------------------

export interface EncodedFrameDiff {
  readonly removedAddrs: readonly string[];
  readonly removedSlots: ReadonlyArray<readonly [string, string]>;
  readonly upsertedOverrides: readonly LocalR2AccountOverride[];
}

interface SnapshotOverrideEntry {
  readonly address: string;
  readonly balance: string | undefined;
  readonly nonce: number | undefined;
  readonly code: string | undefined;
  readonly codeBundleId: string | undefined;
  readonly slots: Map<string, string>;
}

/**
 * Tracks the last confirmed shared-override snapshot per `(sessionId, parentHash)` so
 * consecutive 100ms State-Stream frames only serialize mutated/added/removed `(address, slot, value)`
 * deltas across N-API instead of resending all 175+ slots every frame.
 */
export class StreamFrameDiffTracker {
  private readonly sessions = new Map<
    number,
    { parentHash: string; entries: Map<string, SnapshotOverrideEntry> }
  >();

  resetAll(): void {
    this.sessions.clear();
  }

  resetSession(sessionId: number): void {
    this.sessions.delete(sessionId);
  }

  private canonicalizeWord32Hex(hex: string): string {
    const trimmed = hex.trim().toLowerCase();
    const body = trimmed.startsWith("0x") ? trimmed.slice(2) : trimmed;
    if (body.length === 64 && /^[0-9a-f]{64}$/.test(body)) return `0x${body}`;
    if (body.length > 0 && body.length <= 64 && /^[0-9a-f]+$/.test(body)) {
      return `0x${body.padStart(64, "0")}`;
    }
    return trimmed;
  }

  private normalizeOverrides(
    overrides: readonly LocalR2AccountOverride[],
  ): Map<string, SnapshotOverrideEntry> {
    const out = new Map<string, SnapshotOverrideEntry>();
    for (let i = 0; i < overrides.length; i++) {
      const ov = overrides[i]!;
      if (ov.code !== undefined && ov.codeBundleId !== undefined) {
        throw new Error(`hot-wire override for ${ov.address} sets both code and codeBundleId`);
      }
      const addr = ov.address.toLowerCase();
      const prev = out.get(addr);
      if (!prev) {
        const slots = new Map<string, string>();
        if (ov.stateDiff) {
          for (let j = 0; j < ov.stateDiff.length; j++) {
            const pair = ov.stateDiff[j]!;
            slots.set(
              this.canonicalizeWord32Hex(pair[0]),
              this.canonicalizeWord32Hex(pair[1]),
            );
          }
        }
        out.set(addr, {
          address: addr,
          balance: ov.balance?.toLowerCase(),
          nonce: ov.nonce,
          code: ov.code?.toLowerCase(),
          codeBundleId: ov.codeBundleId?.toLowerCase(),
          slots,
        });
      } else {
        const slots = prev.slots;
        if (ov.stateDiff) {
          for (let j = 0; j < ov.stateDiff.length; j++) {
            const pair = ov.stateDiff[j]!;
            slots.set(
              this.canonicalizeWord32Hex(pair[0]),
              this.canonicalizeWord32Hex(pair[1]),
            );
          }
        }
        // Code and codeBundleId are mutually exclusive: a later override setting one clears the other.
        const nextCode =
          ov.code !== undefined
            ? ov.code.toLowerCase()
            : ov.codeBundleId !== undefined
              ? undefined
              : prev.code;
        const nextCodeBundleId =
          ov.codeBundleId !== undefined
            ? ov.codeBundleId.toLowerCase()
            : ov.code !== undefined
              ? undefined
              : prev.codeBundleId;
        out.set(addr, {
          address: addr,
          balance: ov.balance !== undefined ? ov.balance.toLowerCase() : prev.balance,
          nonce: ov.nonce !== undefined ? ov.nonce : prev.nonce,
          code: nextCode,
          codeBundleId: nextCodeBundleId,
          slots,
        });
      }
    }
    return out;
  }

  /**
   * Prepare either a full reset snapshot (first frame for `(sessionId, parentHash)`) or a
   * minimal incremental diff against the previous frame. Returns a `commit()` handle that
   * must be called ONLY after Rust confirms execution without `NEED_FULL_FRAME`/`STALE_PARENT`.
   */
  prepare(
    sessionId: number,
    parentHash: string,
    overrides: readonly LocalR2AccountOverride[],
  ): {
    readonly isDiff: boolean;
    readonly fullOverrides?: readonly LocalR2AccountOverride[];
    readonly diff?: EncodedFrameDiff;
    readonly commit: () => void;
  } {
    const pHash = parentHash.toLowerCase();
    const curMap = this.normalizeOverrides(overrides);
    const prev = this.sessions.get(sessionId);
    const commit = () => {
      this.sessions.set(sessionId, { parentHash: pHash, entries: curMap });
    };

    if (!prev || prev.parentHash !== pHash) {
      return {
        isDiff: false,
        fullOverrides: overrides,
        commit,
      };
    }

    const removedAddrs: string[] = [];
    const removedSlots: Array<readonly [string, string]> = [];
    const upsertedOverrides: LocalR2AccountOverride[] = [];

    for (const [addr] of prev.entries) {
      if (!curMap.has(addr)) {
        removedAddrs.push(addr);
      }
    }

    for (const [addr, cur] of curMap) {
      const old = prev.entries.get(addr);
      if (!old) {
        const diffPairs: Array<readonly [string, string]> = [];
        for (const [s, v] of cur.slots) diffPairs.push([s, v]);
        upsertedOverrides.push({
          address: addr,
          ...(cur.balance !== undefined ? { balance: cur.balance } : {}),
          ...(cur.nonce !== undefined ? { nonce: cur.nonce } : {}),
          ...(cur.code !== undefined ? { code: cur.code } : {}),
          ...(cur.codeBundleId !== undefined ? { codeBundleId: cur.codeBundleId } : {}),
          ...(diffPairs.length > 0 ? { stateDiff: diffPairs } : {}),
        });
        continue;
      }

      // If any previously overridden account header field was cleared, remove+re-insert address cleanly.
      const clearedHeader =
        (old.balance !== undefined && cur.balance === undefined) ||
        (old.nonce !== undefined && cur.nonce === undefined) ||
        (old.code !== undefined && cur.code === undefined) ||
        (old.codeBundleId !== undefined && cur.codeBundleId === undefined);
      if (clearedHeader) {
        removedAddrs.push(addr);
        const diffPairs: Array<readonly [string, string]> = [];
        for (const [s, v] of cur.slots) diffPairs.push([s, v]);
        upsertedOverrides.push({
          address: addr,
          ...(cur.balance !== undefined ? { balance: cur.balance } : {}),
          ...(cur.nonce !== undefined ? { nonce: cur.nonce } : {}),
          ...(cur.code !== undefined ? { code: cur.code } : {}),
          ...(cur.codeBundleId !== undefined ? { codeBundleId: cur.codeBundleId } : {}),
          ...(diffPairs.length > 0 ? { stateDiff: diffPairs } : {}),
        });
        continue;
      }

      const balChanged = cur.balance !== old.balance;
      const nonceChanged = cur.nonce !== old.nonce;
      const codeChanged = cur.code !== old.code;
      const bundleChanged = cur.codeBundleId !== old.codeBundleId;

      for (const [slot] of old.slots) {
        if (!cur.slots.has(slot)) {
          removedSlots.push([addr, slot]);
        }
      }

      const changedSlots: Array<readonly [string, string]> = [];
      for (const [slot, val] of cur.slots) {
        if (old.slots.get(slot) !== val) {
          changedSlots.push([slot, val]);
        }
      }

      if (balChanged || nonceChanged || codeChanged || bundleChanged || changedSlots.length > 0) {
        upsertedOverrides.push({
          address: addr,
          ...(balChanged && cur.balance !== undefined ? { balance: cur.balance } : {}),
          ...(nonceChanged && cur.nonce !== undefined ? { nonce: cur.nonce } : {}),
          ...(codeChanged && cur.code !== undefined ? { code: cur.code } : {}),
          ...(bundleChanged && cur.codeBundleId !== undefined ? { codeBundleId: cur.codeBundleId } : {}),
          ...(changedSlots.length > 0 ? { stateDiff: changedSlots } : {}),
        });
      }
    }

    return {
      isDiff: true,
      diff: { removedAddrs, removedSlots, upsertedOverrides },
      commit,
    };
  }
}

// ---------------------------------------------------------------------------
// Public Encoders & Decoders
// ---------------------------------------------------------------------------

export interface BinaryR2EncodeInput {
  readonly chainId: number;
  readonly parentHash: string;
  readonly targetEnv: LocalR2TargetEnv;
  readonly sessionId?: number;
  readonly frameSeq?: number;
  readonly isFrameDiff?: boolean;
  readonly resetSession?: boolean;
  readonly skipWitness?: boolean;
  readonly maxThreads?: number;
  readonly deadlineMsFromNow?: number;
  readonly requiredCodeBundleIds: readonly string[];
  readonly sharedStateOverrides?: readonly LocalR2AccountOverride[];
  readonly frameDiff?: EncodedFrameDiff;
  readonly envelopes: readonly LocalR2Envelope[];
  /** Optional parallel template ID lookup for calls (`envelopes[i].calls[j]` -> `templateId`). */
  readonly resolveProbeTemplateId?: (envIdx: number, callIdx: number) => number | undefined;
}

export function encodeRunR2RequestBin(input: BinaryR2EncodeInput): Buffer {
  const w = new WireBufWriter(512 + input.envelopes.length * 128);
  let flags = 0;
  if (input.skipWitness) flags |= R2_FLAG_SKIP_WITNESS;
  if (input.sessionId !== undefined) flags |= R2_FLAG_HAS_SESSION;
  if (input.isFrameDiff && input.frameDiff) flags |= R2_FLAG_FRAME_DIFF;
  if (input.resetSession) flags |= R2_FLAG_RESET_SESSION;

  w.writeHeader(MSG_RUN_R2_REQ, flags);
  w.writeU64(input.chainId);
  w.writeB256Hex(input.parentHash);
  w.writeTargetEnv(input.targetEnv);
  w.writeU32(input.sessionId ?? 0);
  w.writeU64(input.frameSeq ?? 0);
  w.writeU32(input.maxThreads ?? 0);
  w.writeU32(input.deadlineMsFromNow !== undefined ? Math.max(1, Math.min(0xffffffff, Math.trunc(input.deadlineMsFromNow))) : 0);

  w.writeU16(input.requiredCodeBundleIds.length);
  for (let i = 0; i < input.requiredCodeBundleIds.length; i++) {
    w.writeBundleId(input.requiredCodeBundleIds[i]!);
  }

  if ((flags & R2_FLAG_FRAME_DIFF) !== 0 && input.frameDiff) {
    const diff = input.frameDiff;
    w.writeU32(diff.removedAddrs.length);
    for (let i = 0; i < diff.removedAddrs.length; i++) {
      w.writeAddressHex(diff.removedAddrs[i]!);
    }
    w.writeU32(diff.removedSlots.length);
    for (let i = 0; i < diff.removedSlots.length; i++) {
      const pair = diff.removedSlots[i]!;
      w.writeAddressHex(pair[0]);
      w.writeU256HexOrDec(pair[1]);
    }
    w.writeU32(diff.upsertedOverrides.length);
    for (let i = 0; i < diff.upsertedOverrides.length; i++) {
      w.writeAccountOverride(diff.upsertedOverrides[i]!);
    }
  } else {
    const shared = input.sharedStateOverrides ?? [];
    w.writeU32(shared.length);
    for (let i = 0; i < shared.length; i++) {
      w.writeAccountOverride(shared[i]!);
    }
  }

  w.writeU32(input.envelopes.length);
  for (let i = 0; i < input.envelopes.length; i++) {
    const env = input.envelopes[i]!;
    // Omit envelope ID string on wire; Rust returns outcomes 1:1 positional and TS restores `env.id`.
    w.writeU16(0);
    w.writeU16(env.stateOverrides.length);
    for (let j = 0; j < env.stateOverrides.length; j++) {
      w.writeAccountOverride(env.stateOverrides[j]!);
    }
    w.writeU16(env.calls.length);
    for (let cIdx = 0; cIdx < env.calls.length; cIdx++) {
      const call = env.calls[cIdx]!;
      const tmplId = input.resolveProbeTemplateId?.(i, cIdx);
      if (tmplId !== undefined) {
        w.writeU8(CALL_KIND_TEMPLATE);
        w.writeU32(tmplId);
        let cf = CALL_FLAG_HAS_GAS_LIMIT;
        if (call.gasPrice !== undefined) cf |= CALL_FLAG_HAS_GAS_PRICE;
        w.writeU8(cf);
        w.writeU64(call.gasLimit);
        if (call.gasPrice !== undefined) w.writeU64(call.gasPrice);
      } else {
        w.writeU8(CALL_KIND_INLINE);
        w.writeAddressHex(call.from);
        w.writeAddressHex(call.to);
        const hasNonZeroVal =
          call.value !== undefined && call.value !== "0x0" && call.value !== "0" && call.value !== "0x00";
        let cf = 0;
        if (hasNonZeroVal) cf |= CALL_FLAG_HAS_VALUE;
        if (call.gasPrice !== undefined) cf |= CALL_FLAG_HAS_GAS_PRICE;
        w.writeU8(cf);
        if (hasNonZeroVal) w.writeU256HexOrDec(call.value!);
        w.writeU64(call.gasLimit);
        if (call.gasPrice !== undefined) w.writeU64(call.gasPrice);
        w.writeHexBytesU32(call.data);
      }
    }
  }

  return w.finish();
}

export interface DecodedRunR2RespBin {
  readonly spec?: string;
  readonly parentHash: string;
  readonly staleParent: boolean;
  readonly needFullFrame: boolean;
  readonly missingCodeBundleIds: readonly string[];
  readonly witnessHits: number;
  readonly witnessMisses: number;
  readonly execMs: number;
  readonly outcomes: LocalR2EnvelopeOutcome[];
}

export function decodeRunR2ResponseBin(
  buf: Buffer,
  envelopeIds?: readonly string[],
): DecodedRunR2RespBin {
  const r = new WireBufReader(buf);
  const flags = r.readHeader(MSG_RUN_R2_RESP);
  const specTag = r.readU8();
  if (specTag >= SPEC_TAG_NAMES.length) {
    throw new Error(`hot-wire-codec: invalid spec tag ${specTag}`);
  }
  const spec = SPEC_TAG_NAMES[specTag];
  const parentHash = r.readB256Hex();
  const witnessHits = r.readU32();
  const witnessMisses = r.readU32();
  const execMs = r.readF64();

  const missingCount = r.readU16();
  const missingCodeBundleIds: string[] = [];
  for (let i = 0; i < missingCount; i++) {
    missingCodeBundleIds.push(r.readStringU16());
  }

  const outCount = r.readCountU32("outcomes");
  const outcomes: LocalR2EnvelopeOutcome[] = new Array(outCount);
  for (let i = 0; i < outCount; i++) {
    const f = r.readU8();
    const id =
      (f & ENV_OUT_HAS_ID) !== 0
        ? r.readStringU16()
        : (envelopeIds?.[i] ?? `env-${i}`);
    const miss =
      (f & ENV_OUT_HAS_CACHE_MISS) !== 0
        ? r.readMissInfo((f & ENV_OUT_HAS_MISS_ADDR) !== 0, (f & ENV_OUT_HAS_MISS_SLOT) !== 0)
        : undefined;
    const evmError = (f & ENV_OUT_HAS_EVM_ERROR) !== 0 ? r.readStringU16() : undefined;

    const callCount = r.readU16();
    const calls: LocalR2CallOutcome[] = new Array(callCount);
    for (let c = 0; c < callCount; c++) {
      const cf = r.readU8();
      const gasUsed = `0x${r.readU64BigInt().toString(16)}`;
      const preRefundInnerGasUsed =
        (cf & CALL_OUT_HAS_PRE_REFUND) !== 0 ? `0x${r.readU64BigInt().toString(16)}` : undefined;
      const returnData = r.readHexBytesU32();
      const error = (cf & CALL_OUT_HAS_ERROR) !== 0 ? r.readStringU16() : undefined;
      calls[c] = {
        status: (cf & CALL_OUT_STATUS_OK) !== 0 ? "0x1" : "0x0",
        gasUsed,
        ...(preRefundInnerGasUsed !== undefined ? { preRefundInnerGasUsed } : {}),
        returnData,
        ...(error !== undefined ? { error } : {}),
      };
    }

    outcomes[i] = {
      id,
      ok: (f & ENV_OUT_OK) !== 0,
      ...((f & ENV_OUT_TIMED_OUT) !== 0 ? { timedOut: true } : {}),
      ...(miss ? miss : {}),
      ...(evmError !== undefined ? { evmError } : {}),
      calls,
    };
  }
  r.finish();

  return {
    ...(spec !== undefined ? { spec } : {}),
    parentHash,
    staleParent: (flags & R2_RESP_FLAG_STALE_PARENT) !== 0,
    needFullFrame: (flags & R2_RESP_FLAG_NEED_FULL_FRAME) !== 0,
    missingCodeBundleIds,
    witnessHits,
    witnessMisses,
    execMs,
    outcomes,
  };
}

export interface BinaryProbeTemplateDef {
  readonly from: string;
  readonly to: string;
  readonly value?: string;
  readonly defaultGasLimit: number;
  readonly data: string;
}

export function encodeRegisterProbeTemplatesBin(defs: readonly BinaryProbeTemplateDef[]): Buffer {
  const w = new WireBufWriter(32 + defs.length * 256);
  w.writeHeader(MSG_REGISTER_PROBE_TEMPLATE_REQ, 0);
  w.writeU32(defs.length);
  for (let i = 0; i < defs.length; i++) {
    const d = defs[i]!;
    w.writeAddressHex(d.from);
    w.writeAddressHex(d.to);
    w.writeU256HexOrDec(d.value ?? "0x0");
    w.writeU64(d.defaultGasLimit);
    w.writeHexBytesU32(d.data);
  }
  return w.finish();
}

export interface BinaryR3aTemplateDef {
  readonly patchOffsets16: readonly number[];
  readonly patchOffsets32: readonly number[];
  readonly templateCalldataHex: string;
}

export function encodeRegisterR3aTemplatesBin(defs: readonly BinaryR3aTemplateDef[]): Buffer {
  const w = new WireBufWriter(32 + defs.length * 256);
  w.writeHeader(MSG_REGISTER_R3A_TEMPLATE_REQ, 0);
  w.writeU32(defs.length);
  for (let i = 0; i < defs.length; i++) {
    const d = defs[i]!;
    w.writeU16(d.patchOffsets16.length);
    for (let j = 0; j < d.patchOffsets16.length; j++) w.writeU32(d.patchOffsets16[j]!);
    w.writeU16(d.patchOffsets32.length);
    for (let j = 0; j < d.patchOffsets32.length; j++) w.writeU32(d.patchOffsets32[j]!);
    w.writeHexBytesU32(d.templateCalldataHex);
  }
  return w.finish();
}

export interface BinaryR3aEncodeInput {
  readonly chainId: number;
  readonly parentHash: string;
  readonly targetEnv: LocalR2TargetEnv;
  readonly sessionId?: number;
  readonly frameSeq?: number;
  readonly isFrameDiff?: boolean;
  readonly resetSession?: boolean;
  readonly maxThreads?: number;
  readonly deadlineMsFromNow?: number;
  readonly requiredCodeBundleIds: readonly string[];
  readonly stateOverrides?: readonly LocalR2AccountOverride[];
  readonly frameDiff?: EncodedFrameDiff;
  readonly cycles: readonly LocalR3aCycleInput[];
  readonly resolveR3aTemplateId?: (cycleIdx: number) => number | undefined;
}

export function encodeRunR3aRequestBin(input: BinaryR3aEncodeInput): Buffer {
  const w = new WireBufWriter(512 + input.cycles.length * 256);
  let flags = 0;
  if (input.sessionId !== undefined) flags |= R3A_FLAG_HAS_SESSION;
  if (input.isFrameDiff && input.frameDiff) flags |= R3A_FLAG_FRAME_DIFF;
  if (input.resetSession) flags |= R3A_FLAG_RESET_SESSION;

  w.writeHeader(MSG_RUN_R3A_REQ, flags);
  w.writeU64(input.chainId);
  w.writeB256Hex(input.parentHash);
  w.writeTargetEnv(input.targetEnv);
  w.writeU32(input.sessionId ?? 0);
  w.writeU64(input.frameSeq ?? 0);
  w.writeU32(input.maxThreads ?? 0);
  w.writeU32(input.deadlineMsFromNow !== undefined ? Math.max(1, Math.min(0xffffffff, Math.trunc(input.deadlineMsFromNow))) : 0);

  w.writeU16(input.requiredCodeBundleIds.length);
  for (let i = 0; i < input.requiredCodeBundleIds.length; i++) {
    w.writeBundleId(input.requiredCodeBundleIds[i]!);
  }

  if ((flags & R3A_FLAG_FRAME_DIFF) !== 0 && input.frameDiff) {
    const diff = input.frameDiff;
    w.writeU32(diff.removedAddrs.length);
    for (let i = 0; i < diff.removedAddrs.length; i++) w.writeAddressHex(diff.removedAddrs[i]!);
    w.writeU32(diff.removedSlots.length);
    for (let i = 0; i < diff.removedSlots.length; i++) {
      const pair = diff.removedSlots[i]!;
      w.writeAddressHex(pair[0]);
      w.writeU256HexOrDec(pair[1]);
    }
    w.writeU32(diff.upsertedOverrides.length);
    for (let i = 0; i < diff.upsertedOverrides.length; i++) {
      w.writeAccountOverride(diff.upsertedOverrides[i]!);
    }
  } else {
    const shared = input.stateOverrides ?? [];
    w.writeU32(shared.length);
    for (let i = 0; i < shared.length; i++) {
      w.writeAccountOverride(shared[i]!);
    }
  }

  w.writeU32(input.cycles.length);
  for (let i = 0; i < input.cycles.length; i++) {
    const cyc = input.cycles[i]!;
    w.writeStringU16(cyc.id);
    w.writeAddressHex(cyc.profitToken);
    w.writeAddressHex(cyc.executor);
    w.writeAddressHex(cyc.owner);

    const hasExplicitCalls = Boolean(cyc.calls && cyc.calls.length > 0);
    const tmplId = !hasExplicitCalls ? input.resolveR3aTemplateId?.(i) : undefined;
    const hasNonZeroVal =
      cyc.value !== undefined && cyc.value !== "0x0" && cyc.value !== "0" && cyc.value !== "0x00";

    let cf = 0;
    if (cyc.preBalanceSlot !== undefined) cf |= R3A_CYC_HAS_PRE_BALANCE_SLOT;
    if (cyc.gasPrice !== undefined) cf |= R3A_CYC_HAS_GAS_PRICE;
    if (hasNonZeroVal) cf |= R3A_CYC_HAS_VALUE;
    if (hasExplicitCalls) cf |= R3A_CYC_EXPLICIT_CALLS;
    else if (tmplId !== undefined) cf |= R3A_CYC_USES_TEMPLATE_ID;
    w.writeU8(cf);

    if (cyc.preBalanceSlot !== undefined) w.writeU256HexOrDec(cyc.preBalanceSlot);
    if (cyc.gasPrice !== undefined) w.writeU64(cyc.gasPrice);
    if (hasNonZeroVal) w.writeU256HexOrDec(cyc.value!);
    w.writeU64(cyc.gasLimit ?? 16_777_216);

    const locOv = cyc.stateOverrides ?? [];
    w.writeU16(locOv.length);
    for (let j = 0; j < locOv.length; j++) w.writeAccountOverride(locOv[j]!);

    if (hasExplicitCalls) {
      const calls = cyc.calls!;
      w.writeU16(calls.length);
      for (let j = 0; j < calls.length; j++) {
        const c = calls[j]!;
        let ef = 0;
        const amtIsNumeric = c.amountHex !== undefined && isHexQuantityOrDecimalU256(c.amountHex);
        if (c.amountHex !== undefined) {
          ef |= amtIsNumeric ? R3A_EC_HAS_AMOUNT_U256 : R3A_EC_HAS_AMOUNT_STR;
        }
        if (c.value !== undefined) ef |= R3A_EC_HAS_VALUE;
        if (c.gasLimit !== undefined) ef |= R3A_EC_HAS_GAS_LIMIT;
        if (c.gasPrice !== undefined) ef |= R3A_EC_HAS_GAS_PRICE;
        w.writeU8(ef);
        if (c.amountHex !== undefined) {
          if (amtIsNumeric) w.writeU256HexOrDec(c.amountHex);
          else w.writeStringU16(c.amountHex);
        }
        if (c.value !== undefined) w.writeU256HexOrDec(c.value);
        if (c.gasLimit !== undefined) w.writeU64(c.gasLimit);
        if (c.gasPrice !== undefined) w.writeU64(c.gasPrice);
        w.writeHexBytesU32(c.data);
      }
    } else if (tmplId !== undefined) {
      w.writeU32(tmplId);
      const amounts = cyc.amountsHex ?? [];
      w.writeU16(amounts.length);
      for (let j = 0; j < amounts.length; j++) w.writeU256HexOrDec(amounts[j]!);
    } else {
      if (!cyc.templateCalldataHex) {
        throw new Error(`hot-wire-codec: cycle ${cyc.id} missing templateCalldataHex and calls`);
      }
      const p16 = cyc.patchOffsets16 ?? [];
      const p32 = cyc.patchOffsets32 ?? [];
      w.writeU16(p16.length);
      for (let j = 0; j < p16.length; j++) w.writeU32(p16[j]!);
      w.writeU16(p32.length);
      for (let j = 0; j < p32.length; j++) w.writeU32(p32[j]!);
      w.writeHexBytesU32(cyc.templateCalldataHex);
      const amounts = cyc.amountsHex ?? [];
      w.writeU16(amounts.length);
      for (let j = 0; j < amounts.length; j++) w.writeU256HexOrDec(amounts[j]!);
    }
  }

  return w.finish();
}

export interface DecodedRunR3aRespBin {
  readonly ok: boolean;
  readonly spec?: string;
  readonly parentHash: string;
  readonly staleParent: boolean;
  readonly needFullFrame: boolean;
  readonly missingCodeBundleIds: readonly string[];
  readonly cacheMiss?: string;
  readonly missKind?: string;
  readonly missAddress?: string;
  readonly missSlot?: string;
  readonly execMs: number;
  readonly cycles: LocalR3aCycleOutcome[];
}

export function decodeRunR3aResponseBin(
  buf: Buffer,
  cycleIds?: readonly string[],
): DecodedRunR3aRespBin {
  const r = new WireBufReader(buf);
  const flags = r.readHeader(MSG_RUN_R3A_RESP);
  const specTag = r.readU8();
  if (specTag >= SPEC_TAG_NAMES.length) {
    throw new Error(`hot-wire-codec: invalid spec tag ${specTag}`);
  }
  const spec = SPEC_TAG_NAMES[specTag];
  const parentHash = r.readB256Hex();
  const execMs = r.readF64();

  const missingCount = r.readU16();
  const missingCodeBundleIds: string[] = [];
  for (let i = 0; i < missingCount; i++) {
    missingCodeBundleIds.push(r.readStringU16());
  }

  const topMiss =
    (flags & R3A_RESP_FLAG_HAS_TOP_MISS) !== 0
      ? (() => {
          const mf = r.readU8();
          return r.readMissInfo((mf & 1) !== 0, (mf & 2) !== 0);
        })()
      : undefined;

  const cycCount = r.readCountU32("r3a_cycles");
  const cycles: LocalR3aCycleOutcome[] = new Array(cycCount);
  for (let i = 0; i < cycCount; i++) {
    const cf = r.readU8();
    const cycMiss =
      (cf & R3A_CYC_OUT_HAS_MISS) !== 0
        ? r.readMissInfo(
            (cf & R3A_CYC_OUT_HAS_MISS_ADDR) !== 0,
            (cf & R3A_CYC_OUT_HAS_MISS_SLOT) !== 0,
          )
        : undefined;
    const trialCount = r.readU16();
    const trials: LocalR3aTrialOutcome[] = new Array(trialCount);
    for (let t = 0; t < trialCount; t++) {
      const tf = r.readU16();
      const amountHex = (tf & R3A_TRIAL_AMOUNT_IS_STR) !== 0 ? r.readStringU16() : r.readU256Hex();
      const tMiss =
        (tf & R3A_TRIAL_HAS_CACHE_MISS) !== 0
          ? r.readMissInfo(
              (tf & R3A_TRIAL_HAS_MISS_ADDR) !== 0,
              (tf & R3A_TRIAL_HAS_MISS_SLOT) !== 0,
            )
          : undefined;
      const evmError = (tf & R3A_TRIAL_HAS_EVM_ERROR) !== 0 ? r.readStringU16() : undefined;

      let execFields:
        | {
            readonly status: string;
            readonly gasUsed: string;
            readonly preRefundInnerGasUsed?: string;
            readonly preBalance: string;
            readonly postBalance: string;
            readonly grossProfit: string;
            readonly returnData: string;
            readonly error?: string;
          }
        | undefined;
      if ((tf & R3A_TRIAL_HAS_EXEC_RESULT) !== 0) {
        const gasUsed = `0x${r.readU64BigInt().toString(16)}`;
        const preRefundInnerGasUsed =
          (tf & R3A_TRIAL_HAS_PRE_REFUND) !== 0 ? `0x${r.readU64BigInt().toString(16)}` : undefined;
        const preBalance = r.readU256Hex();
        const postBalance = r.readU256Hex();
        const grossAbs = r.readU256BigInt();
        const grossProfit =
          (tf & R3A_TRIAL_GROSS_NEG) !== 0 ? `-${grossAbs.toString(10)}` : `0x${grossAbs.toString(16)}`;
        const returnData = r.readHexBytesU32();
        const error = (tf & R3A_TRIAL_HAS_ERROR) !== 0 ? r.readStringU16() : undefined;
        execFields = {
          status: (tf & R3A_TRIAL_STATUS_OK) !== 0 ? "0x1" : "0x0",
          gasUsed,
          ...(preRefundInnerGasUsed !== undefined ? { preRefundInnerGasUsed } : {}),
          preBalance,
          postBalance,
          grossProfit,
          returnData,
          ...(error !== undefined ? { error } : {}),
        };
      }

      trials[t] = {
        amountHex,
        ok: (tf & R3A_TRIAL_OK) !== 0,
        ...((tf & R3A_TRIAL_TIMED_OUT) !== 0 ? { timedOut: true } : {}),
        ...(tMiss ? tMiss : {}),
        ...(evmError !== undefined ? { evmError } : {}),
        ...(execFields ? execFields : {}),
      };
    }

    cycles[i] = {
      id: cycleIds?.[i] ?? `c-${i}`,
      ok: (cf & R3A_CYC_OUT_OK) !== 0,
      ...(cycMiss ? cycMiss : {}),
      trials,
    };
  }
  r.finish();

  return {
    ok: (flags & R3A_RESP_FLAG_OK) !== 0,
    ...(spec !== undefined ? { spec } : {}),
    parentHash,
    staleParent: (flags & R3A_RESP_FLAG_STALE_PARENT) !== 0,
    needFullFrame: (flags & R3A_RESP_FLAG_NEED_FULL_FRAME) !== 0,
    missingCodeBundleIds,
    ...(topMiss ? topMiss : {}),
    execMs,
    cycles,
  };
}

export function encodeApplyBaseBlockReqBin(input: {
  readonly chainId: number;
  readonly parentHash: string;
  readonly targetEnv: LocalR2TargetEnv;
  readonly codeBundles: ReadonlyArray<{ readonly id: string; readonly code: string }>;
  readonly baseAccounts: readonly LocalR2BaseAccount[];
  readonly baseStorage: readonly LocalR2StorageEntry[];
  readonly baseBlockHashes: Readonly<Record<string, string>>;
  readonly isReorg: boolean;
}): Buffer {
  const w = new WireBufWriter(
    512 + input.baseAccounts.length * 96 + input.baseStorage.length * 84,
  );
  w.writeHeader(MSG_APPLY_BASE_BLOCK_REQ, input.isReorg ? BASE_FLAG_IS_REORG : 0);
  w.writeU64(input.chainId);
  w.writeB256Hex(input.parentHash);
  w.writeTargetEnv(input.targetEnv);

  w.writeU32(input.codeBundles.length);
  for (let i = 0; i < input.codeBundles.length; i++) {
    const b = input.codeBundles[i]!;
    w.writeBundleId(b.id);
    w.writeHexBytesU32(b.code);
  }
  w.writeU32(input.baseAccounts.length);
  for (let i = 0; i < input.baseAccounts.length; i++) {
    w.writeBaseAccount(input.baseAccounts[i]!);
  }
  w.writeU32(input.baseStorage.length);
  for (let i = 0; i < input.baseStorage.length; i++) {
    const st = input.baseStorage[i]!;
    w.writeAddressHex(st.address);
    w.writeU256HexOrDec(st.slot);
    w.writeU256HexOrDec(st.value);
  }
  const bhEntries = Object.entries(input.baseBlockHashes);
  w.writeU32(bhEntries.length);
  for (let i = 0; i < bhEntries.length; i++) {
    const [numStr, hash] = bhEntries[i]!;
    const num = Number(numStr);
    if (!Number.isSafeInteger(num) || num < 0) {
      throw new Error(`hot-wire-codec: invalid baseBlockHashes key ${numStr}`);
    }
    w.writeU64(num);
    w.writeB256Hex(hash);
  }
  return w.finish();
}

export function decodeApplyBaseBlockRespBin(buf: Buffer): {
  readonly spec?: string;
  readonly parentHash: string;
  readonly appliedAccounts: number;
  readonly appliedStorage: number;
  readonly knownCodeBundleIds: string[];
  readonly cachedCodeAddresses: string[];
} {
  const r = new WireBufReader(buf);
  r.readHeader(MSG_APPLY_BASE_BLOCK_RESP);
  const specTag = r.readU8();
  const spec = SPEC_TAG_NAMES[specTag];
  const parentHash = r.readB256Hex();
  const appliedAccounts = r.readU32();
  const appliedStorage = r.readU32();
  const kbCount = r.readCountU32("known_bundle_ids");
  const knownCodeBundleIds: string[] = new Array(kbCount);
  for (let i = 0; i < kbCount; i++) knownCodeBundleIds[i] = r.readStringU16();
  const caCount = r.readCountU32("cached_code_addresses");
  const cachedCodeAddresses: string[] = new Array(caCount);
  for (let i = 0; i < caCount; i++) cachedCodeAddresses[i] = r.readAddressHex();
  r.finish();
  return {
    ...(spec !== undefined ? { spec } : {}),
    parentHash,
    appliedAccounts,
    appliedStorage,
    knownCodeBundleIds,
    cachedCodeAddresses,
  };
}

export function encodeMergeLearnedPatchReqBin(input: {
  readonly parentHash: string;
  readonly accounts: readonly LocalR2BaseAccount[];
  readonly storage: readonly LocalR2StorageEntry[];
  readonly blockHashes: Readonly<Record<string, string>>;
}): Buffer {
  const w = new WireBufWriter(
    128 + input.accounts.length * 96 + input.storage.length * 84,
  );
  w.writeHeader(MSG_MERGE_LEARNED_PATCH_REQ, 0);
  w.writeB256Hex(input.parentHash);
  w.writeU32(input.accounts.length);
  for (let i = 0; i < input.accounts.length; i++) {
    w.writeBaseAccount(input.accounts[i]!);
  }
  w.writeU32(input.storage.length);
  for (let i = 0; i < input.storage.length; i++) {
    const st = input.storage[i]!;
    w.writeAddressHex(st.address);
    w.writeU256HexOrDec(st.slot);
    w.writeU256HexOrDec(st.value);
  }
  const bhEntries = Object.entries(input.blockHashes);
  w.writeU32(bhEntries.length);
  for (let i = 0; i < bhEntries.length; i++) {
    const [numStr, hash] = bhEntries[i]!;
    const num = Number(numStr);
    if (!Number.isSafeInteger(num) || num < 0) {
      throw new Error(`hot-wire-codec: invalid blockHashes key ${numStr}`);
    }
    w.writeU64(num);
    w.writeB256Hex(hash);
  }
  return w.finish();
}

export function decodeMergeLearnedPatchRespBin(buf: Buffer): {
  readonly staleParent: boolean;
  readonly parentHash: string;
  readonly appliedAccounts: number;
  readonly appliedStorage: number;
  readonly cachedCodeAddresses: string[];
} {
  const r = new WireBufReader(buf);
  const flags = r.readHeader(MSG_MERGE_LEARNED_PATCH_RESP);
  const parentHash = r.readB256Hex();
  const appliedAccounts = r.readU32();
  const appliedStorage = r.readU32();
  const caCount = r.readCountU32("cached_code_addresses");
  const cachedCodeAddresses: string[] = new Array(caCount);
  for (let i = 0; i < caCount; i++) cachedCodeAddresses[i] = r.readAddressHex();
  r.finish();
  return {
    staleParent: (flags & PATCH_RESP_FLAG_STALE_PARENT) !== 0,
    parentHash,
    appliedAccounts,
    appliedStorage,
    cachedCodeAddresses,
  };
}

export function decodeU32ArrayBuffer(buf: Buffer): number[] {
  if ((buf.length & 3) !== 0) {
    throw new Error(`hot-wire-codec: u32 array buffer length ${buf.length} not multiple of 4`);
  }
  const n = buf.length >>> 2;
  const out: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = buf.readUInt32LE(i * 4);
  }
  return out;
}
