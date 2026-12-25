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
export const MSG_MDBX_DIRTY_EDGE_REQ = 11;
export const MSG_MDBX_DIRTY_EDGE_RESP = 12;
export const MSG_MDBX_R2_ENVELOPES_REQ = 13;
export const MSG_MDBX_R2_ENVELOPES_RESP = 14;
export const MSG_MDBX_R3A_REQ = 15;
export const MSG_MDBX_R3A_RESP = 16;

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
const OV_MASK_STATE_CLEAR = 1 << 5;

// MDBX common request header flags (msgs 11, 13, 15)
const MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE = 1 << 0;
const MDBX_REQ_FLAG_HAS_DEFAULT_RECORDER_BUNDLE = 1 << 1;
const MDBX_REQ_FLAG_HAS_HARNESS_ADDRS = 1 << 2;
const MDBX_REQ_FLAG_HAS_TWO_STAGE = 1 << 3; // msg 15
export const MDBX_REQ_FLAG_SKIP_WITNESS = 1 << 4; // msg 11
// Bit 5 (0x20) stays reserved for backward compatibility with legacy reserved-bit guards.
export const MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE = 1 << 6; // msg 11
export const MDBX_REQ_FLAG_HAS_DEADLINE = 1 << 7; // msg 15 explicit Option<deadline> flag (distinguishes None vs Some(0))

// MDBX common response header flags (msgs 12, 14, 16)
const MDBX_RESP_FLAG_OK = 1 << 0;
const MDBX_RESP_FLAG_STALE_TIP = 1 << 1;
const MDBX_RESP_FLAG_STATE_MASKING_ACTIVE = 1 << 2;
const MDBX_RESP_FLAG_HAS_FALLBACK_REASON = 1 << 3;

// MDBX DirtyEdge request per-edge flags (msg 11)
const DE_EDGE_HAS_VALUE = 1 << 0;
const DE_EDGE_HAS_GAS_PRICE = 1 << 1;
const DE_EDGE_HAS_RECORDER = 1 << 2;
const DE_EDGE_HAS_RECORDER_BUNDLE = 1 << 3;
const DE_EDGE_HAS_EXTRA_OVERRIDES = 1 << 4;

// MDBX DirtyEdge response per-edge outcome flags (msg 12)
const DE_OUT_OK = 1 << 0;
const DE_OUT_STATUS_OK = 1 << 1;
const DE_OUT_HAS_ERROR = 1 << 2;
const DE_OUT_HAS_ID = 1 << 3;
const DE_OUT_HAS_WITNESSED_SLOTS = 1 << 4;
const DE_OUT_UNWITNESSED_ACCOUNT_READ = 1 << 5;
const DE_OUT_HAS_TOUCHED_ACCOUNTS = 1 << 6;
const DE_OUT_REVERT_WITNESS_ELIGIBLE = 1 << 7;

// MDBX R2 response per-envelope outcome flags (msg 14)
const MDBX_R2_ENV_OK = 1 << 0;
const MDBX_R2_ENV_TIMED_OUT = 1 << 1;
const MDBX_R2_ENV_HAS_EVM_ERROR = 1 << 2;
const MDBX_R2_ENV_HAS_ID = 1 << 3;

// MDBX R3a request cycle body flag extension (msg 15)
const MDBX_R3A_CYC_HAS_INLINE_TEMPLATE = 1 << 4;
const MDBX_R3A_CYC_HAS_MAX_AMOUNT_IN = 1 << 5;
export const MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32 = 1 << 6;

// MDBX R3a two-stage request config flags (msg 15)
const MDBX_R3A_TS_CFG_ENABLED = 1 << 0;
const MDBX_R3A_TS_CFG_HAS_MIN_NET_PROFIT = 1 << 1;
const MDBX_R3A_TS_CFG_HAS_FINE_TOP_K = 1 << 2;
const MDBX_R3A_TS_CFG_HAS_FINE_COUNT = 1 << 3;

// MDBX R3a response cycle outcome flags (msg 16)
const MDBX_R3A_CYC_OUT_OK = 1 << 0;
const MDBX_R3A_CYC_OUT_HAS_ID = 1 << 1;
const MDBX_R3A_CYC_OUT_HAS_TWO_STAGE = 1 << 2;

// MDBX R3a response two-stage summary flags (msg 16)
const MDBX_R3A_TS_OUT_PRUNED_MASK = 0x03;
const MDBX_R3A_TS_OUT_HAS_BEST = 1 << 2;
const MDBX_R3A_TS_OUT_BEST_GROSS_NEG = 1 << 3;
const MDBX_R3A_TS_OUT_HAS_FINE_PROBES = 1 << 4;
const MDBX_R3A_TS_OUT_HAS_X_VERTEX = 1 << 5;
const MDBX_R3A_TS_OUT_HAS_TRIALS_RUN = 1 << 6;

export const MAX_R3A_FINE_PROBES = 64;

// MDBX R3a response trial outcome flags (msg 16, u16)
const MDBX_R3A_TRIAL_OK = 1 << 0;
const MDBX_R3A_TRIAL_TIMED_OUT = 1 << 1;
const MDBX_R3A_TRIAL_HAS_EVM_ERROR = 1 << 2;
const MDBX_R3A_TRIAL_HAS_EXEC_RESULT = 1 << 3;
const MDBX_R3A_TRIAL_STATUS_OK = 1 << 4;
const MDBX_R3A_TRIAL_GROSS_NEG = 1 << 5;
const MDBX_R3A_TRIAL_HAS_ERROR = 1 << 6;
const MDBX_R3A_TRIAL_HAS_PRE_REFUND = 1 << 7;
const MDBX_R3A_TRIAL_AMOUNT_IS_STR = 1 << 8;
export const MDBX_R3A_TRIAL_NOT_RUN = 1 << 9;

export const MAX_WITNESSED_SLOTS = 256;
export const MAX_TOUCHED_ACCOUNTS = 256;
const DEFAULT_CALL_GAS_LIMIT = 16_777_216;
const MAX_CODE_BYTES = 4 * 1024 * 1024;
const EMPTY_BUF = Buffer.alloc(0);
const ZERO_U32_BUF = Buffer.alloc(4);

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

  writeU128BigInt(v: bigint): void {
    if (v < 0n || v >= (1n << 128n)) {
      throw new Error(`hot-wire-codec: u128 out of range: ${v}`);
    }
    this.ensure(16);
    const mask64 = 0xffffffffffffffffn;
    this.buf.writeBigUInt64LE(v & mask64, this.pos);
    this.buf.writeBigUInt64LE((v >> 64n) & mask64, this.pos + 8);
    this.pos += 16;
  }

  writeU128HexOrDec(raw: string): void {
    const s = raw.trim();
    if (s.length === 0 || s === "0x" || s === "0X") {
      this.writeU128BigInt(0n);
      return;
    }
    const v = BigInt(s);
    this.writeU128BigInt(v);
  }

  writeF64(v: number): void {
    this.ensure(8);
    this.buf.writeDoubleLE(v, this.pos);
    this.pos += 8;
  }

  writeRawBuf(src: Buffer): void {
    if (src.length === 0) return;
    this.ensure(src.length);
    src.copy(this.buf, this.pos);
    this.pos += src.length;
  }

  writeRawBytesU32(src: Buffer): void {
    this.ensure(4 + src.length);
    this.buf.writeUInt32LE(src.length >>> 0, this.pos);
    this.pos += 4;
    if (src.length > 0) {
      src.copy(this.buf, this.pos);
      this.pos += src.length;
    }
  }

  writeHexBytesU32Cached(raw: string, cache?: HexBytesLruCache): void {
    if (cache) {
      this.writeRawBytesU32(cache.getOrDecode(raw));
      return;
    }
    this.writeHexBytesU32(raw);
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

  writeMdbxAccountOverride(ov: MdbxWireAccountOverride, hexCache?: HexBytesLruCache): void {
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
    if (ov.stateClear === true) mask |= OV_MASK_STATE_CLEAR;
    this.writeU8(mask);
    if (ov.balance !== undefined) this.writeU256HexOrDec(ov.balance);
    if (ov.nonce !== undefined) this.writeU64(ov.nonce);
    if (ov.code !== undefined) this.writeHexBytesU32Cached(ov.code, hexCache);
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

  readU128BigInt(): bigint {
    this.need(16);
    const lo = this.buf.readBigUInt64LE(this.pos);
    const hi = this.buf.readBigUInt64LE(this.pos + 8);
    this.pos += 16;
    return (hi << 64n) | lo;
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

  readBundleId(): string {
    const tag = this.readU8();
    if (tag === BUNDLE_ID_TAG_B256) return this.readB256Hex();
    if (tag === BUNDLE_ID_TAG_STR) return this.readStringU16();
    throw new Error(`hot-wire-codec: invalid bundle_id tag ${tag}`);
  }

  readTargetEnv(): MdbxWireTargetEnv {
    const number = Number(this.readU64BigInt());
    const timestamp = Number(this.readU64BigInt());
    const gasLimit = Number(this.readU64BigInt());
    const baseFeePerGas = Number(this.readU64BigInt());
    const feeRecipient = this.readAddressHex();
    const hasPrev = this.readU8();
    if (hasPrev !== 0 && hasPrev !== 1) {
      throw new Error(`hot-wire-codec: invalid has_prevrandao tag ${hasPrev}`);
    }
    const prevRaw = this.readB256Hex();
    const excessBlobGas = Number(this.readU64BigInt());
    return {
      number,
      timestamp,
      gasLimit,
      baseFeePerGas,
      feeRecipient,
      ...(hasPrev === 1 ? { prevrandao: prevRaw } : {}),
      excessBlobGas,
    };
  }

  readMdbxAccountOverride(): MdbxWireAccountOverride {
    const address = this.readAddressHex();
    const mask = this.readU8();
    if ((mask & ~0x3f) !== 0) {
      throw new Error(`hot-wire-codec: invalid mdbx_override_mask ${mask}`);
    }
    if ((mask & OV_MASK_INLINE_CODE) !== 0 && (mask & OV_MASK_CODE_BUNDLE_ID) !== 0) {
      throw new Error("hot-wire-codec: conflicting override inline code and codeBundleId");
    }
    const balance = (mask & OV_MASK_BALANCE) !== 0 ? this.readU256Hex() : undefined;
    const nonce = (mask & OV_MASK_NONCE) !== 0 ? Number(this.readU64BigInt()) : undefined;
    let code: string | undefined;
    if ((mask & OV_MASK_INLINE_CODE) !== 0) {
      const len = this.readU32();
      if (len > MAX_CODE_BYTES) {
        throw new Error(`hot-wire-codec: override code length ${len} exceeds ${MAX_CODE_BYTES}`);
      }
      this.need(len);
      code = len === 0 ? "0x" : `0x${this.buf.toString("hex", this.pos, this.pos + len)}`;
      this.pos += len;
    }
    const codeBundleId = (mask & OV_MASK_CODE_BUNDLE_ID) !== 0 ? this.readBundleId() : undefined;
    let stateDiff: Array<readonly [string, string]> | undefined;
    if ((mask & OV_MASK_STATE_DIFF) !== 0) {
      const n = this.readCountU32("mdbx_override_state_diff");
      stateDiff = new Array(n);
      for (let i = 0; i < n; i++) {
        stateDiff[i] = [this.readB256Hex(), this.readB256Hex()];
      }
    }
    const stateClear = (mask & OV_MASK_STATE_CLEAR) !== 0;
    return {
      address,
      ...(balance !== undefined ? { balance } : {}),
      ...(nonce !== undefined ? { nonce } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(codeBundleId !== undefined ? { codeBundleId } : {}),
      ...(stateClear ? { stateClear: true } : {}),
      ...(stateDiff !== undefined ? { stateDiff } : {}),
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

// ---------------------------------------------------------------------------
// Bounded Encoding Caches (Calldata Hex->Buffer LRU + Safe Shared-Overrides Cache)
// ---------------------------------------------------------------------------

/**
 * Bounded LRU cache of `hex string -> raw Buffer` conversions so repeated probe/R2/R3a
 * calldatas skip hex parsing and copy directly into `WireBufWriter`.
 */
export class HexBytesLruCache {
  private readonly entries = new Map<string, Buffer>();
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly maxItemBytes: number;
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(
    maxEntries = 4096,
    maxTotalBytes = 16 * 1024 * 1024,
    maxItemBytes = 256 * 1024,
  ) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
    this.maxTotalBytes = Math.max(1024, Math.trunc(maxTotalBytes));
    this.maxItemBytes = Math.max(64, Math.trunc(maxItemBytes));
  }

  getOrDecode(raw: string): Buffer {
    if (raw.length === 0 || raw === "0x" || raw === "0X") {
      return EMPTY_BUF;
    }
    const existing = this.entries.get(raw);
    if (existing !== undefined) {
      this.hits++;
      this.entries.delete(raw);
      this.entries.set(raw, existing);
      return existing;
    }
    this.misses++;
    const clean = strip0x(raw);
    if (clean.length === 0) return EMPTY_BUF;
    const normalized = clean.length % 2 === 1 ? `0${clean}` : clean;
    const byteLen = normalized.length >>> 1;
    const out = Buffer.allocUnsafe(byteLen);
    const written = out.write(normalized, 0, byteLen, "hex");
    if (written !== byteLen) {
      throw new Error("hot-wire-codec: invalid hex bytes");
    }
    if (byteLen <= this.maxItemBytes) {
      while (
        this.entries.size >= this.maxEntries ||
        (this.totalBytes + byteLen > this.maxTotalBytes && this.entries.size > 0)
      ) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldestBuf = this.entries.get(oldestKey)!;
        this.entries.delete(oldestKey);
        this.totalBytes -= oldestBuf.length;
        this.evictions++;
      }
      if (this.totalBytes + byteLen <= this.maxTotalBytes) {
        this.entries.set(raw, out);
        this.totalBytes += byteLen;
      }
    }
    return out;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  stats(): {
    readonly size: number;
    readonly totalBytes: number;
    readonly hits: number;
    readonly misses: number;
    readonly evictions: number;
  } {
    return {
      size: this.entries.size,
      totalBytes: this.totalBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }
}

interface FrozenOverrideSnapshot {
  readonly address: string;
  readonly balance: string | undefined;
  readonly nonce: number | undefined;
  readonly code: string | undefined;
  readonly codeBundleId: string | undefined;
  readonly stateClear: boolean;
  readonly stateDiff: ReadonlyArray<readonly [string, string]>;
}

function snapshotOverride(ov: MdbxWireAccountOverride): FrozenOverrideSnapshot {
  const diff: Array<readonly [string, string]> = [];
  if (ov.stateDiff && ov.stateDiff.length > 0) {
    for (let i = 0; i < ov.stateDiff.length; i++) {
      const pair = ov.stateDiff[i]!;
      diff.push([pair[0], pair[1]]);
    }
  }
  return {
    address: ov.address,
    balance: ov.balance,
    nonce: ov.nonce,
    code: ov.code,
    codeBundleId: ov.codeBundleId,
    stateClear: ov.stateClear === true,
    stateDiff: diff,
  };
}

function overrideMatchesSnapshot(
  ov: MdbxWireAccountOverride,
  snap: FrozenOverrideSnapshot,
): boolean {
  if (
    ov.address !== snap.address ||
    ov.balance !== snap.balance ||
    ov.nonce !== snap.nonce ||
    ov.code !== snap.code ||
    ov.codeBundleId !== snap.codeBundleId ||
    (ov.stateClear === true) !== snap.stateClear
  ) {
    return false;
  }
  const diff = ov.stateDiff;
  const len = diff ? diff.length : 0;
  if (len !== snap.stateDiff.length) return false;
  for (let i = 0; i < len; i++) {
    const a = diff![i]!;
    const b = snap.stateDiff[i]!;
    if (a[0] !== b[0] || a[1] !== b[1]) return false;
  }
  return true;
}

interface CachedOverrideListEntry {
  readonly snapshots: readonly FrozenOverrideSnapshot[];
  readonly totalSlots: number;
  readonly encoded: Buffer;
}

interface CachedSingleOverrideEntry {
  readonly snapshot: FrozenOverrideSnapshot;
  readonly encoded: Buffer;
}

/**
 * Collision-free, mutation-immune two-level cache for encoded `sharedStateOverrides` binary segments
 * (`[u32 count][WireMdbxAccountOverride...]`).
 *
 * - Level 1 (whole-list LRU): exact deep equality verified against immutable snapshots -> single
 *   `Buffer.copy` when R2/R3a/DirtyEdge share identical `sharedStateOverrides` within a frame.
 * - Level 2 (per-account LRU): when 1 of 15 contracts mutates on the next frame, the 14 unchanged
 *   contracts copy pre-encoded bytes directly without re-encoding 170+ hex slots.
 */
export class EncodedMdbxOverridesCache {
  private readonly listLru: CachedOverrideListEntry[] = [];
  private readonly singleLru = new Map<string, CachedSingleOverrideEntry>();
  private readonly maxLists: number;
  private readonly maxListBytes: number;
  private readonly maxSingles: number;
  private readonly maxSingleBytes: number;
  private listBytes = 0;
  private singleBytes = 0;
  private listHits = 0;
  private listMisses = 0;
  private overrideHits = 0;
  private overrideMisses = 0;

  constructor(
    maxLists = 16,
    maxListBytes = 8 * 1024 * 1024,
    maxSingles = 512,
    maxSingleBytes = 8 * 1024 * 1024,
  ) {
    this.maxLists = Math.max(1, Math.trunc(maxLists));
    this.maxListBytes = Math.max(4096, Math.trunc(maxListBytes));
    this.maxSingles = Math.max(1, Math.trunc(maxSingles));
    this.maxSingleBytes = Math.max(4096, Math.trunc(maxSingleBytes));
  }

  private singleKey(ov: MdbxWireAccountOverride): string {
    const slotLen = ov.stateDiff ? ov.stateDiff.length : 0;
    const firstSlot = slotLen > 0 ? ov.stateDiff![0]![0] : "";
    const lastVal = slotLen > 0 ? ov.stateDiff![slotLen - 1]![1] : "";
    return `${ov.address}|${slotLen}|${ov.balance ?? ""}|${ov.nonce ?? ""}|${ov.codeBundleId ?? ""}|${ov.stateClear === true ? "1" : "0"}|${firstSlot}|${lastVal}`;
  }

  private encodeSingle(ov: MdbxWireAccountOverride, hexCache?: HexBytesLruCache): Buffer {
    // Skip caching inline code overrides larger than 64 KiB
    const canCache = ov.code === undefined || ov.code.length <= 131_072;
    const key = canCache ? this.singleKey(ov) : "";
    if (canCache) {
      const hit = this.singleLru.get(key);
      if (hit && overrideMatchesSnapshot(ov, hit.snapshot)) {
        this.overrideHits++;
        this.singleLru.delete(key);
        this.singleLru.set(key, hit);
        return hit.encoded;
      }
    }
    this.overrideMisses++;
    const w = new WireBufWriter(64 + (ov.stateDiff ? ov.stateDiff.length * 64 : 0));
    w.writeMdbxAccountOverride(ov, hexCache);
    const encoded = Buffer.from(w.finish());
    if (canCache && encoded.length <= this.maxSingleBytes) {
      const prev = this.singleLru.get(key);
      if (prev) {
        this.singleBytes -= prev.encoded.length;
        this.singleLru.delete(key);
      }
      while (
        this.singleLru.size >= this.maxSingles ||
        (this.singleBytes + encoded.length > this.maxSingleBytes && this.singleLru.size > 0)
      ) {
        const oldestKey = this.singleLru.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = this.singleLru.get(oldestKey)!;
        this.singleLru.delete(oldestKey);
        this.singleBytes -= oldest.encoded.length;
      }
      if (this.singleBytes + encoded.length <= this.maxSingleBytes) {
        this.singleLru.set(key, { snapshot: snapshotOverride(ov), encoded });
        this.singleBytes += encoded.length;
      }
    }
    return encoded;
  }

  encodeList(
    overrides: readonly MdbxWireAccountOverride[],
    hexCache?: HexBytesLruCache,
  ): Buffer {
    const count = overrides.length;
    if (count === 0) return ZERO_U32_BUF;

    let totalSlots = 0;
    for (let i = 0; i < count; i++) {
      const d = overrides[i]!.stateDiff;
      if (d) totalSlots += d.length;
    }

    // Level 1: MRU scan of whole-list cache (exact immutable snapshot equality)
    for (let idx = this.listLru.length - 1; idx >= 0; idx--) {
      const entry = this.listLru[idx]!;
      if (entry.snapshots.length !== count || entry.totalSlots !== totalSlots) continue;
      let match = true;
      for (let i = 0; i < count; i++) {
        if (!overrideMatchesSnapshot(overrides[i]!, entry.snapshots[i]!)) {
          match = false;
          break;
        }
      }
      if (match) {
        this.listHits++;
        if (idx !== this.listLru.length - 1) {
          this.listLru.splice(idx, 1);
          this.listLru.push(entry);
        }
        return entry.encoded;
      }
    }

    this.listMisses++;
    const parts: Buffer[] = new Array(count);
    let bodyBytes = 0;
    for (let i = 0; i < count; i++) {
      const enc = this.encodeSingle(overrides[i]!, hexCache);
      parts[i] = enc;
      bodyBytes += enc.length;
    }
    const out = Buffer.allocUnsafe(4 + bodyBytes);
    out.writeUInt32LE(count >>> 0, 0);
    let pos = 4;
    for (let i = 0; i < count; i++) {
      const p = parts[i]!;
      p.copy(out, pos);
      pos += p.length;
    }

    if (out.length <= this.maxListBytes) {
      while (
        this.listLru.length >= this.maxLists ||
        (this.listBytes + out.length > this.maxListBytes && this.listLru.length > 0)
      ) {
        const evicted = this.listLru.shift()!;
        this.listBytes -= evicted.encoded.length;
      }
      if (this.listBytes + out.length <= this.maxListBytes) {
        this.listLru.push({
          snapshots: overrides.map(snapshotOverride),
          totalSlots,
          encoded: out,
        });
        this.listBytes += out.length;
      }
    }
    return out;
  }

  clear(): void {
    this.listLru.length = 0;
    this.singleLru.clear();
    this.listBytes = 0;
    this.singleBytes = 0;
  }

  stats(): {
    readonly listSize: number;
    readonly singleSize: number;
    readonly listHits: number;
    readonly listMisses: number;
    readonly overrideHits: number;
    readonly overrideMisses: number;
  } {
    return {
      listSize: this.listLru.length,
      singleSize: this.singleLru.size,
      listHits: this.listHits,
      listMisses: this.listMisses,
      overrideHits: this.overrideHits,
      overrideMisses: this.overrideMisses,
    };
  }
}

// ---------------------------------------------------------------------------
// Phase 2 MdbxRevmEngine Binary Wire Protocol (Message Types 11..16)
// ---------------------------------------------------------------------------

export interface MdbxWireTargetEnv {
  readonly number: number;
  readonly timestamp: number;
  readonly gasLimit: number;
  readonly baseFeePerGas: number;
  readonly feeRecipient: string;
  readonly prevrandao?: string;
  readonly excessBlobGas?: number;
  readonly blobBaseFee?: string;
}

export interface MdbxWireAccountOverride {
  readonly address: string;
  readonly balance?: string;
  readonly nonce?: number;
  readonly code?: string;
  readonly codeBundleId?: string;
  readonly stateClear?: boolean;
  readonly stateDiff?: ReadonlyArray<readonly [string, string]>;
}

export interface MdbxWireEncodeCaches {
  readonly hexBytesCache?: HexBytesLruCache;
  readonly overridesCache?: EncodedMdbxOverridesCache;
}

export interface MdbxWireDirtyEdgeInput {
  readonly id?: string;
  readonly from: string;
  readonly to: string;
  readonly data: string;
  readonly value?: string;
  readonly gasLimit?: number;
  readonly gasPrice?: number;
  readonly recorder?: string;
  readonly recorderCodeBundleId?: string;
  readonly extraOverrides?: readonly MdbxWireAccountOverride[];
}

export interface MdbxWireDirtyEdgeReq {
  readonly chainId: number;
  readonly parentHash: string;
  readonly targetEnv: MdbxWireTargetEnv;
  readonly requiredCodeBundleIds?: readonly string[];
  readonly sharedStateOverrides?: readonly MdbxWireAccountOverride[];
  readonly defaultRecorderCodeBundleId?: string;
  readonly harnessAddresses?: readonly string[];
  readonly edges: readonly MdbxWireDirtyEdgeInput[];
  readonly maxThreads?: number;
  readonly deadlineMsFromNow?: number;
  /** If true, omit per-edge id strings on wire (restored positionally on decode). */
  readonly omitIds?: boolean;
  /** If true, bypass TrackingDb slot-witness overhead on bulk/cold-start dirty-edge batches. */
  readonly skipWitness?: boolean;
  /** If true, caller validates `touchedAccounts` on deterministic Revert witnesses (G4). */
  readonly touchedAccountsAware?: boolean;
}

export interface MdbxWireDirtyEdgeOutcome {
  readonly id: string;
  readonly ok: boolean;
  readonly status: "0x1" | "0x0";
  readonly gasUsed: string;
  readonly returnData: string;
  readonly error?: string;
  readonly witnessedSlots?: readonly (readonly [string, string])[];
  readonly touchedAccounts?: readonly string[];
  readonly unwitnessedAccountRead?: boolean;
  readonly revertWitnessEligible?: boolean;
}

export interface MdbxWireDirtyEdgeResp {
  readonly ok: boolean;
  readonly staleTip?: boolean;
  readonly stateMaskingActive?: boolean;
  readonly fallbackReason?: string;
  readonly missingCodeBundleIds: readonly string[];
  readonly threadsUsed: number;
  readonly results: readonly MdbxWireDirtyEdgeOutcome[];
  readonly l2MdbxReads: number;
  readonly execMs: number;
}

export interface MdbxWireR2CallInput {
  readonly from: string;
  readonly to: string;
  readonly data: string;
  readonly value?: string;
  readonly gasLimit?: number;
  readonly gasPrice?: number;
}

export interface MdbxWireR2EnvelopeInput {
  readonly id?: string;
  readonly stateOverrides?: readonly MdbxWireAccountOverride[];
  readonly calls: readonly MdbxWireR2CallInput[];
}

export interface MdbxWireR2Req {
  readonly chainId: number;
  readonly parentHash: string;
  readonly targetEnv: MdbxWireTargetEnv;
  readonly requiredCodeBundleIds?: readonly string[];
  readonly sharedStateOverrides?: readonly MdbxWireAccountOverride[];
  readonly envelopes: readonly MdbxWireR2EnvelopeInput[];
  readonly maxThreads?: number;
  readonly deadlineMsFromNow?: number;
  readonly omitIds?: boolean;
}

export interface MdbxWireR2CallOutcome {
  readonly status: "0x1" | "0x0";
  readonly gasUsed: string;
  readonly preRefundInnerGasUsed?: string;
  readonly returnData: string;
  readonly error?: string;
}

export interface MdbxWireR2EnvelopeOutcome {
  readonly id: string;
  readonly ok: boolean;
  readonly timedOut?: boolean;
  readonly evmError?: string;
  readonly calls: readonly MdbxWireR2CallOutcome[];
}

export interface MdbxWireR2Resp {
  readonly ok: boolean;
  readonly staleTip?: boolean;
  readonly stateMaskingActive?: boolean;
  readonly fallbackReason?: string;
  readonly missingCodeBundleIds: readonly string[];
  readonly outcomes: readonly MdbxWireR2EnvelopeOutcome[];
  readonly l2MdbxReads: number;
  readonly execMs: number;
}

export type MdbxR3aPrunedStage = "stage_a" | "stage_b_ev" | "stage_b_topk";

export interface MdbxR3aTwoStageConfig {
  readonly enabled: boolean;
  /** Lowercase 20-byte WETH address. Step B-2 gasFloor EV gate applies ONLY when cycle.profitToken === wethAddress (non-WETH fails open). */
  readonly wethAddress: string;
  /** Optional min net profit in wei added to gasFloor in Step B-2 (default 0n, hex/dec string). */
  readonly minNetProfitWei?: string;
  /** Max surviving WETH cycles entering Step B-3 parabolic fine search (default 3; 0 = skip fine search). */
  readonly fineTopK?: number;
  /** Number of fine probes per selected cycle in Step B-3 (default 4, capped at 8). */
  readonly fineCount?: number;
}

export interface MdbxWireR3aExplicitCallInput {
  readonly amountHex?: string;
  readonly data: string;
  readonly value?: string;
  readonly gasLimit?: number;
  readonly gasPrice?: number;
}

export interface MdbxWireR3aCycleInput {
  readonly id?: string;
  readonly profitToken: string;
  readonly executor: string;
  readonly owner: string;
  readonly templateCalldataHex?: string;
  readonly patchOffsets16?: readonly number[];
  readonly patchOffsets32?: readonly number[];
  readonly minReturnOffsets32?: readonly number[];
  readonly amountsHex?: readonly string[];
  readonly maxAmountIn?: string;
  readonly calls?: readonly MdbxWireR3aExplicitCallInput[];
  readonly preBalanceSlot?: string;
  readonly gasLimit?: number;
  readonly gasPrice?: number;
  readonly value?: string;
  readonly stateOverrides?: readonly MdbxWireAccountOverride[];
}

export interface MdbxWireR3aReq {
  readonly chainId: number;
  readonly parentHash: string;
  readonly targetEnv: MdbxWireTargetEnv;
  readonly requiredCodeBundleIds?: readonly string[];
  readonly stateOverrides?: readonly MdbxWireAccountOverride[];
  readonly cycles: readonly MdbxWireR3aCycleInput[];
  readonly maxThreads?: number;
  readonly deadlineMsFromNow?: number;
  readonly omitIds?: boolean;
  readonly twoStage?: MdbxR3aTwoStageConfig;
}

export interface MdbxWireR3aTrialOutcome {
  readonly amountHex: string;
  readonly ok: boolean;
  readonly notRun?: boolean;
  readonly timedOut?: boolean;
  readonly evmError?: string;
  readonly status?: "0x1" | "0x0" | "not_run";
  readonly gasUsed?: string;
  readonly preRefundInnerGasUsed?: string;
  readonly preBalance?: string;
  readonly postBalance?: string;
  readonly grossProfit?: string;
  readonly returnData?: string;
  readonly error?: string;
}

export interface MdbxWireR3aCycleOutcome {
  readonly id: string;
  readonly ok: boolean;
  readonly trials: readonly MdbxWireR3aTrialOutcome[];
  readonly prunedStage?: MdbxR3aPrunedStage;
  readonly bestAmountHex?: string;
  readonly bestGrossProfit?: string;
  readonly bestGasUsed?: number;
  readonly bestPreBalance?: string;
  readonly bestPostBalance?: string;
  readonly fineProbes?: readonly string[];
  readonly xVertex?: string;
  readonly trialsRun?: number;
}

export interface MdbxWireR3aResp {
  readonly ok: boolean;
  readonly staleTip?: boolean;
  readonly stateMaskingActive?: boolean;
  readonly fallbackReason?: string;
  readonly missingCodeBundleIds: readonly string[];
  readonly cycles: readonly MdbxWireR3aCycleOutcome[];
  readonly l2MdbxReads: number;
  readonly execMs: number;
}

function isNonZeroU256Str(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const s = raw.trim();
  return s.length > 0 && s !== "0" && s !== "0x" && s !== "0X" && s !== "0x0" && s !== "0x00";
}

function writeMdbxOverridesSection(
  w: WireBufWriter,
  overrides: readonly MdbxWireAccountOverride[],
  caches?: MdbxWireEncodeCaches,
): void {
  if (caches?.overridesCache) {
    w.writeRawBuf(caches.overridesCache.encodeList(overrides, caches.hexBytesCache));
    return;
  }
  w.writeU32(overrides.length);
  for (let i = 0; i < overrides.length; i++) {
    w.writeMdbxAccountOverride(overrides[i]!, caches?.hexBytesCache);
  }
}

function parseU64FromHexOrNum(raw: string | number): bigint {
  if (typeof raw === "number") return BigInt(Math.trunc(raw));
  return BigInt(raw.trim());
}

// --- MSG 11 / 12: MDBX DirtyEdge ---

export function encodeMdbxDirtyEdgeReqBin(
  req: MdbxWireDirtyEdgeReq,
  caches?: MdbxWireEncodeCaches,
): Buffer {
  const shared = req.sharedStateOverrides ?? [];
  const reqBundles = req.requiredCodeBundleIds ?? [];
  const harness = req.harnessAddresses ?? [];
  const w = new WireBufWriter(256 + shared.length * 64 + req.edges.length * 128);

  let flags = 0;
  if (req.targetEnv.blobBaseFee !== undefined) flags |= MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE;
  if (req.defaultRecorderCodeBundleId !== undefined) flags |= MDBX_REQ_FLAG_HAS_DEFAULT_RECORDER_BUNDLE;
  if (harness.length > 0) flags |= MDBX_REQ_FLAG_HAS_HARNESS_ADDRS;
  if (req.skipWitness === true) flags |= MDBX_REQ_FLAG_SKIP_WITNESS;
  if (req.touchedAccountsAware === true) flags |= MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE;

  w.writeHeader(MSG_MDBX_DIRTY_EDGE_REQ, flags);
  w.writeU64(req.chainId);
  w.writeB256Hex(req.parentHash);
  w.writeTargetEnv(req.targetEnv);
  if (req.targetEnv.blobBaseFee !== undefined) {
    w.writeU128HexOrDec(req.targetEnv.blobBaseFee);
  }
  w.writeU32(
    req.maxThreads !== undefined
      ? Math.max(1, Math.min(0xffffffff, Math.trunc(req.maxThreads)))
      : 0,
  );
  w.writeU32(
    req.deadlineMsFromNow !== undefined
      ? Math.max(1, Math.min(0xffffffff, Math.trunc(req.deadlineMsFromNow)))
      : 0,
  );

  w.writeU16(reqBundles.length);
  for (let i = 0; i < reqBundles.length; i++) w.writeBundleId(reqBundles[i]!);
  if (req.defaultRecorderCodeBundleId !== undefined) {
    w.writeBundleId(req.defaultRecorderCodeBundleId);
  }
  if (harness.length > 0) {
    w.writeU16(harness.length);
    for (let i = 0; i < harness.length; i++) w.writeAddressHex(harness[i]!);
  }

  writeMdbxOverridesSection(w, shared, caches);

  w.writeU32(req.edges.length);
  for (let i = 0; i < req.edges.length; i++) {
    const edge = req.edges[i]!;
    if (req.omitIds || !edge.id) w.writeU16(0);
    else w.writeStringU16(edge.id);
    w.writeAddressHex(edge.from);
    w.writeAddressHex(edge.to);
    const hasVal = isNonZeroU256Str(edge.value);
    const hasExtra = Boolean(edge.extraOverrides && edge.extraOverrides.length > 0);
    let ef = 0;
    if (hasVal) ef |= DE_EDGE_HAS_VALUE;
    if (edge.gasPrice !== undefined) ef |= DE_EDGE_HAS_GAS_PRICE;
    if (edge.recorder !== undefined) ef |= DE_EDGE_HAS_RECORDER;
    if (edge.recorderCodeBundleId !== undefined) ef |= DE_EDGE_HAS_RECORDER_BUNDLE;
    if (hasExtra) ef |= DE_EDGE_HAS_EXTRA_OVERRIDES;
    w.writeU8(ef);
    w.writeU64(edge.gasLimit ?? DEFAULT_CALL_GAS_LIMIT);
    if (hasVal) w.writeU256HexOrDec(edge.value!);
    if (edge.gasPrice !== undefined) w.writeU64(edge.gasPrice);
    if (edge.recorder !== undefined) w.writeAddressHex(edge.recorder);
    if (edge.recorderCodeBundleId !== undefined) w.writeBundleId(edge.recorderCodeBundleId);
    if (hasExtra) {
      const extras = edge.extraOverrides!;
      w.writeU16(extras.length);
      for (let j = 0; j < extras.length; j++) {
        w.writeMdbxAccountOverride(extras[j]!, caches?.hexBytesCache);
      }
    }
    w.writeHexBytesU32Cached(edge.data, caches?.hexBytesCache);
  }
  return w.finish();
}

export function decodeMdbxDirtyEdgeReqBin(buf: Buffer): MdbxWireDirtyEdgeReq {
  const r = new WireBufReader(buf);
  const flags = r.readHeader(MSG_MDBX_DIRTY_EDGE_REQ);
  if ((flags & ~0x57) !== 0) {
    throw new Error(`hot-wire-codec: invalid mdbx_dirty_edge_req_flags ${flags}`);
  }
  const chainId = Number(r.readU64BigInt());
  const parentHash = r.readB256Hex();
  const baseEnv = r.readTargetEnv();
  const blobBaseFee =
    (flags & MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE) !== 0
      ? `0x${r.readU128BigInt().toString(16)}`
      : undefined;
  const targetEnv: MdbxWireTargetEnv = {
    ...baseEnv,
    ...(blobBaseFee !== undefined ? { blobBaseFee } : {}),
  };
  const maxThreadsRaw = r.readU32();
  const deadlineRaw = r.readU32();

  const reqBundleCount = r.readU16();
  const requiredCodeBundleIds: string[] = new Array(reqBundleCount);
  for (let i = 0; i < reqBundleCount; i++) requiredCodeBundleIds[i] = r.readBundleId();

  const defaultRecorderCodeBundleId =
    (flags & MDBX_REQ_FLAG_HAS_DEFAULT_RECORDER_BUNDLE) !== 0 ? r.readBundleId() : undefined;

  const harnessAddresses: string[] = [];
  if ((flags & MDBX_REQ_FLAG_HAS_HARNESS_ADDRS) !== 0) {
    const hCount = r.readU16();
    for (let i = 0; i < hCount; i++) harnessAddresses.push(r.readAddressHex());
  }

  const sharedCount = r.readCountU32("mdbx_shared_overrides");
  const sharedStateOverrides: MdbxWireAccountOverride[] = new Array(sharedCount);
  for (let i = 0; i < sharedCount; i++) sharedStateOverrides[i] = r.readMdbxAccountOverride();

  const edgeCount = r.readCountU32("mdbx_dirty_edges");
  const edges: MdbxWireDirtyEdgeInput[] = new Array(edgeCount);
  for (let i = 0; i < edgeCount; i++) {
    const idStr = r.readStringU16();
    const from = r.readAddressHex();
    const to = r.readAddressHex();
    const ef = r.readU8();
    if ((ef & ~0x1f) !== 0) {
      throw new Error(`hot-wire-codec: invalid mdbx_dirty_edge_flags ${ef}`);
    }
    const gasLimit = Number(r.readU64BigInt());
    const value = (ef & DE_EDGE_HAS_VALUE) !== 0 ? r.readU256Hex() : "0x0";
    const gasPrice = (ef & DE_EDGE_HAS_GAS_PRICE) !== 0 ? Number(r.readU64BigInt()) : undefined;
    const recorder = (ef & DE_EDGE_HAS_RECORDER) !== 0 ? r.readAddressHex() : undefined;
    const recorderCodeBundleId =
      (ef & DE_EDGE_HAS_RECORDER_BUNDLE) !== 0 ? r.readBundleId() : undefined;
    let extraOverrides: MdbxWireAccountOverride[] | undefined;
    if ((ef & DE_EDGE_HAS_EXTRA_OVERRIDES) !== 0) {
      const n = r.readU16();
      extraOverrides = new Array(n);
      for (let j = 0; j < n; j++) extraOverrides[j] = r.readMdbxAccountOverride();
    }
    const data = r.readHexBytesU32();
    edges[i] = {
      ...(idStr.length > 0 ? { id: idStr } : {}),
      from,
      to,
      data,
      value,
      gasLimit,
      ...(gasPrice !== undefined ? { gasPrice } : {}),
      ...(recorder !== undefined ? { recorder } : {}),
      ...(recorderCodeBundleId !== undefined ? { recorderCodeBundleId } : {}),
      ...(extraOverrides !== undefined ? { extraOverrides } : {}),
    };
  }
  r.finish();

  return {
    chainId,
    parentHash,
    targetEnv,
    requiredCodeBundleIds,
    sharedStateOverrides,
    ...(defaultRecorderCodeBundleId !== undefined ? { defaultRecorderCodeBundleId } : {}),
    ...(harnessAddresses.length > 0 ? { harnessAddresses } : {}),
    edges,
    ...(maxThreadsRaw > 0 ? { maxThreads: maxThreadsRaw } : {}),
    ...(deadlineRaw > 0 ? { deadlineMsFromNow: deadlineRaw } : {}),
    ...((flags & MDBX_REQ_FLAG_SKIP_WITNESS) !== 0 ? { skipWitness: true } : {}),
    ...((flags & MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE) !== 0
      ? { touchedAccountsAware: true }
      : {}),
  };
}

export function encodeMdbxDirtyEdgeRespBin(resp: MdbxWireDirtyEdgeResp): Buffer {
  const w = new WireBufWriter(128 + resp.results.length * 128);
  let flags = 0;
  if (resp.ok) flags |= MDBX_RESP_FLAG_OK;
  if (resp.staleTip) flags |= MDBX_RESP_FLAG_STALE_TIP;
  if (resp.stateMaskingActive) flags |= MDBX_RESP_FLAG_STATE_MASKING_ACTIVE;
  if (resp.fallbackReason !== undefined) flags |= MDBX_RESP_FLAG_HAS_FALLBACK_REASON;
  w.writeHeader(MSG_MDBX_DIRTY_EDGE_RESP, flags);
  w.writeU32(resp.threadsUsed);
  w.writeU64(resp.l2MdbxReads);
  w.writeF64(resp.execMs);
  if (resp.fallbackReason !== undefined) w.writeStringU16(resp.fallbackReason);
  w.writeU16(resp.missingCodeBundleIds.length);
  for (let i = 0; i < resp.missingCodeBundleIds.length; i++) {
    w.writeStringU16(resp.missingCodeBundleIds[i]!);
  }
  w.writeU32(resp.results.length);
  for (let i = 0; i < resp.results.length; i++) {
    const res = resp.results[i]!;
    const slots = res.witnessedSlots;
    const touched = res.touchedAccounts;
    const slotsOverflow = Boolean(slots && slots.length > MAX_WITNESSED_SLOTS);
    const touchedOverflow = Boolean(touched && touched.length > MAX_TOUCHED_ACCOUNTS);
    const unwitnessed = Boolean(res.unwitnessedAccountRead) || slotsOverflow || touchedOverflow;
    const revertEligible =
      res.status === "0x0" &&
      res.revertWitnessEligible === true &&
      res.error === "revert" &&
      Boolean(touched && touched.length > 0);
    const hasWitness =
      res.ok &&
      !unwitnessed &&
      Boolean(slots && slots.length > 0) &&
      (res.status === "0x1" || revertEligible);
    const hasTouched = hasWitness && Boolean(touched && touched.length > 0);
    const emitRevertEligible = hasWitness && revertEligible;
    let rf = 0;
    if (res.ok) rf |= DE_OUT_OK;
    if (res.status === "0x1") rf |= DE_OUT_STATUS_OK;
    if (res.error !== undefined) rf |= DE_OUT_HAS_ERROR;
    if (res.id.length > 0) rf |= DE_OUT_HAS_ID;
    if (hasWitness) rf |= DE_OUT_HAS_WITNESSED_SLOTS;
    if (unwitnessed) rf |= DE_OUT_UNWITNESSED_ACCOUNT_READ;
    if (hasTouched) rf |= DE_OUT_HAS_TOUCHED_ACCOUNTS;
    if (emitRevertEligible) rf |= DE_OUT_REVERT_WITNESS_ELIGIBLE;
    w.writeU8(rf);
    if (res.id.length > 0) w.writeStringU16(res.id);
    w.writeU64(parseU64FromHexOrNum(res.gasUsed));
    w.writeHexBytesU32(res.returnData);
    if (res.error !== undefined) w.writeStringU16(res.error);
    if (hasWitness) {
      w.writeU16(slots!.length);
      for (let s = 0; s < slots!.length; s++) {
        const pair = slots![s]!;
        w.writeAddressHex(pair[0]);
        w.writeB256Hex(pair[1]);
      }
    }
    if (hasTouched) {
      w.writeU16(touched!.length);
      for (let a = 0; a < touched!.length; a++) {
        w.writeAddressHex(touched![a]!);
      }
    }
  }
  return w.finish();
}

export function decodeMdbxDirtyEdgeRespBin(
  buf: Buffer,
  edgeIds?: readonly string[],
): MdbxWireDirtyEdgeResp {
  const r = new WireBufReader(buf);
  const flags = r.readHeader(MSG_MDBX_DIRTY_EDGE_RESP);
  if ((flags & ~0x0f) !== 0) {
    throw new Error(`hot-wire-codec: invalid mdbx_dirty_edge_resp_flags ${flags}`);
  }
  const threadsUsed = r.readU32();
  const l2MdbxReads = Number(r.readU64BigInt());
  const execMs = r.readF64();
  const fallbackReason =
    (flags & MDBX_RESP_FLAG_HAS_FALLBACK_REASON) !== 0 ? r.readStringU16() : undefined;
  const missCount = r.readU16();
  const missingCodeBundleIds: string[] = new Array(missCount);
  for (let i = 0; i < missCount; i++) missingCodeBundleIds[i] = r.readStringU16();

  const resCount = r.readCountU32("mdbx_dirty_edge_results");
  const results: MdbxWireDirtyEdgeOutcome[] = new Array(resCount);
  for (let i = 0; i < resCount; i++) {
    const rf = r.readU8();
    const id = (rf & DE_OUT_HAS_ID) !== 0 ? r.readStringU16() : (edgeIds?.[i] ?? `edge-${i}`);
    const ok = (rf & DE_OUT_OK) !== 0;
    const status: "0x1" | "0x0" = (rf & DE_OUT_STATUS_OK) !== 0 ? "0x1" : "0x0";
    const gasUsed = `0x${r.readU64BigInt().toString(16)}`;
    const returnData = r.readHexBytesU32();
    const error = (rf & DE_OUT_HAS_ERROR) !== 0 ? r.readStringU16() : undefined;
    let witnessedSlots: Array<readonly [string, string]> | undefined;
    if ((rf & DE_OUT_HAS_WITNESSED_SLOTS) !== 0) {
      const slotCount = r.readU16();
      if (slotCount > MAX_WITNESSED_SLOTS) {
        throw new Error(
          `hot-wire-codec: witnessed_slots count ${slotCount} exceeds ${MAX_WITNESSED_SLOTS}`,
        );
      }
      witnessedSlots = new Array(slotCount);
      for (let s = 0; s < slotCount; s++) {
        witnessedSlots[s] = [r.readAddressHex(), r.readB256Hex()];
      }
    }
    let touchedAccounts: string[] | undefined;
    if ((rf & DE_OUT_HAS_TOUCHED_ACCOUNTS) !== 0) {
      const acctCount = r.readU16();
      if (acctCount > MAX_TOUCHED_ACCOUNTS) {
        throw new Error(
          `hot-wire-codec: touched_accounts count ${acctCount} exceeds ${MAX_TOUCHED_ACCOUNTS}`,
        );
      }
      touchedAccounts = new Array(acctCount);
      for (let a = 0; a < acctCount; a++) {
        touchedAccounts[a] = r.readAddressHex();
      }
    }
    const unwitnessedAccountRead = (rf & DE_OUT_UNWITNESSED_ACCOUNT_READ) !== 0;
    const revertWitnessEligible =
      status === "0x0" &&
      (rf & DE_OUT_REVERT_WITNESS_ELIGIBLE) !== 0 &&
      error === "revert" &&
      touchedAccounts !== undefined &&
      touchedAccounts.length > 0;
    const emitWitness =
      ok &&
      !unwitnessedAccountRead &&
      witnessedSlots !== undefined &&
      witnessedSlots.length > 0 &&
      (status === "0x1" || revertWitnessEligible);
    results[i] = {
      id,
      ok,
      status,
      gasUsed,
      returnData,
      ...(error !== undefined ? { error } : {}),
      ...(emitWitness ? { witnessedSlots } : {}),
      ...(emitWitness && touchedAccounts !== undefined && touchedAccounts.length > 0
        ? { touchedAccounts }
        : {}),
      ...(unwitnessedAccountRead ? { unwitnessedAccountRead: true } : {}),
      ...(emitWitness && revertWitnessEligible ? { revertWitnessEligible: true } : {}),
    };
  }
  r.finish();

  return {
    ok: (flags & MDBX_RESP_FLAG_OK) !== 0,
    ...((flags & MDBX_RESP_FLAG_STALE_TIP) !== 0 ? { staleTip: true } : {}),
    ...((flags & MDBX_RESP_FLAG_STATE_MASKING_ACTIVE) !== 0 ? { stateMaskingActive: true } : {}),
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    missingCodeBundleIds,
    threadsUsed,
    results,
    l2MdbxReads,
    execMs,
  };
}

// --- MSG 13 / 14: MDBX R2 Envelopes ---

export function encodeMdbxR2ReqBin(
  req: MdbxWireR2Req,
  caches?: MdbxWireEncodeCaches,
): Buffer {
  const shared = req.sharedStateOverrides ?? [];
  const reqBundles = req.requiredCodeBundleIds ?? [];
  const w = new WireBufWriter(256 + shared.length * 64 + req.envelopes.length * 128);
  const flags = req.targetEnv.blobBaseFee !== undefined ? MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE : 0;
  w.writeHeader(MSG_MDBX_R2_ENVELOPES_REQ, flags);
  w.writeU64(req.chainId);
  w.writeB256Hex(req.parentHash);
  w.writeTargetEnv(req.targetEnv);
  if (req.targetEnv.blobBaseFee !== undefined) {
    w.writeU128HexOrDec(req.targetEnv.blobBaseFee);
  }
  w.writeU32(
    req.maxThreads !== undefined
      ? Math.max(1, Math.min(0xffffffff, Math.trunc(req.maxThreads)))
      : 0,
  );
  w.writeU32(
    req.deadlineMsFromNow !== undefined
      ? Math.max(1, Math.min(0xffffffff, Math.trunc(req.deadlineMsFromNow)))
      : 0,
  );

  w.writeU16(reqBundles.length);
  for (let i = 0; i < reqBundles.length; i++) w.writeBundleId(reqBundles[i]!);
  writeMdbxOverridesSection(w, shared, caches);

  w.writeU32(req.envelopes.length);
  for (let i = 0; i < req.envelopes.length; i++) {
    const env = req.envelopes[i]!;
    if (req.omitIds || !env.id) w.writeU16(0);
    else w.writeStringU16(env.id);
    const loc = env.stateOverrides ?? [];
    w.writeU16(loc.length);
    for (let j = 0; j < loc.length; j++) {
      w.writeMdbxAccountOverride(loc[j]!, caches?.hexBytesCache);
    }
    w.writeU16(env.calls.length);
    for (let c = 0; c < env.calls.length; c++) {
      const call = env.calls[c]!;
      w.writeAddressHex(call.from);
      w.writeAddressHex(call.to);
      const hasVal = isNonZeroU256Str(call.value);
      let cf = 0;
      if (hasVal) cf |= CALL_FLAG_HAS_VALUE;
      if (call.gasPrice !== undefined) cf |= CALL_FLAG_HAS_GAS_PRICE;
      w.writeU8(cf);
      if (hasVal) w.writeU256HexOrDec(call.value!);
      w.writeU64(call.gasLimit ?? DEFAULT_CALL_GAS_LIMIT);
      if (call.gasPrice !== undefined) w.writeU64(call.gasPrice);
      w.writeHexBytesU32Cached(call.data, caches?.hexBytesCache);
    }
  }
  return w.finish();
}

export function decodeMdbxR2ReqBin(buf: Buffer): MdbxWireR2Req {
  const r = new WireBufReader(buf);
  const flags = r.readHeader(MSG_MDBX_R2_ENVELOPES_REQ);
  if ((flags & ~MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE) !== 0) {
    throw new Error(`hot-wire-codec: invalid mdbx_r2_req_flags ${flags}`);
  }
  const chainId = Number(r.readU64BigInt());
  const parentHash = r.readB256Hex();
  const baseEnv = r.readTargetEnv();
  const blobBaseFee =
    (flags & MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE) !== 0
      ? `0x${r.readU128BigInt().toString(16)}`
      : undefined;
  const targetEnv: MdbxWireTargetEnv = {
    ...baseEnv,
    ...(blobBaseFee !== undefined ? { blobBaseFee } : {}),
  };
  const maxThreadsRaw = r.readU32();
  const deadlineRaw = r.readU32();

  const reqBundleCount = r.readU16();
  const requiredCodeBundleIds: string[] = new Array(reqBundleCount);
  for (let i = 0; i < reqBundleCount; i++) requiredCodeBundleIds[i] = r.readBundleId();

  const sharedCount = r.readCountU32("mdbx_r2_shared_overrides");
  const sharedStateOverrides: MdbxWireAccountOverride[] = new Array(sharedCount);
  for (let i = 0; i < sharedCount; i++) sharedStateOverrides[i] = r.readMdbxAccountOverride();

  const envCount = r.readCountU32("mdbx_r2_envelopes");
  const envelopes: MdbxWireR2EnvelopeInput[] = new Array(envCount);
  for (let i = 0; i < envCount; i++) {
    const idStr = r.readStringU16();
    const ovCount = r.readU16();
    const stateOverrides: MdbxWireAccountOverride[] = new Array(ovCount);
    for (let j = 0; j < ovCount; j++) stateOverrides[j] = r.readMdbxAccountOverride();
    const callCount = r.readU16();
    const calls: MdbxWireR2CallInput[] = new Array(callCount);
    for (let c = 0; c < callCount; c++) {
      const from = r.readAddressHex();
      const to = r.readAddressHex();
      const cf = r.readU8();
      if ((cf & ~(CALL_FLAG_HAS_VALUE | CALL_FLAG_HAS_GAS_PRICE)) !== 0) {
        throw new Error(`hot-wire-codec: invalid mdbx_r2_call_flags ${cf}`);
      }
      const value = (cf & CALL_FLAG_HAS_VALUE) !== 0 ? r.readU256Hex() : "0x0";
      const gasLimit = Number(r.readU64BigInt());
      const gasPrice = (cf & CALL_FLAG_HAS_GAS_PRICE) !== 0 ? Number(r.readU64BigInt()) : undefined;
      const data = r.readHexBytesU32();
      calls[c] = {
        from,
        to,
        data,
        value,
        gasLimit,
        ...(gasPrice !== undefined ? { gasPrice } : {}),
      };
    }
    envelopes[i] = {
      ...(idStr.length > 0 ? { id: idStr } : {}),
      stateOverrides,
      calls,
    };
  }
  r.finish();

  return {
    chainId,
    parentHash,
    targetEnv,
    requiredCodeBundleIds,
    sharedStateOverrides,
    envelopes,
    ...(maxThreadsRaw > 0 ? { maxThreads: maxThreadsRaw } : {}),
    ...(deadlineRaw > 0 ? { deadlineMsFromNow: deadlineRaw } : {}),
  };
}

export function encodeMdbxR2RespBin(resp: MdbxWireR2Resp): Buffer {
  const w = new WireBufWriter(128 + resp.outcomes.length * 128);
  let flags = 0;
  if (resp.ok) flags |= MDBX_RESP_FLAG_OK;
  if (resp.staleTip) flags |= MDBX_RESP_FLAG_STALE_TIP;
  if (resp.stateMaskingActive) flags |= MDBX_RESP_FLAG_STATE_MASKING_ACTIVE;
  if (resp.fallbackReason !== undefined) flags |= MDBX_RESP_FLAG_HAS_FALLBACK_REASON;
  w.writeHeader(MSG_MDBX_R2_ENVELOPES_RESP, flags);
  w.writeU64(resp.l2MdbxReads);
  w.writeF64(resp.execMs);
  if (resp.fallbackReason !== undefined) w.writeStringU16(resp.fallbackReason);
  w.writeU16(resp.missingCodeBundleIds.length);
  for (let i = 0; i < resp.missingCodeBundleIds.length; i++) {
    w.writeStringU16(resp.missingCodeBundleIds[i]!);
  }
  w.writeU32(resp.outcomes.length);
  for (let i = 0; i < resp.outcomes.length; i++) {
    const out = resp.outcomes[i]!;
    let ef = 0;
    if (out.ok) ef |= MDBX_R2_ENV_OK;
    if (out.timedOut) ef |= MDBX_R2_ENV_TIMED_OUT;
    if (out.evmError !== undefined) ef |= MDBX_R2_ENV_HAS_EVM_ERROR;
    if (out.id.length > 0) ef |= MDBX_R2_ENV_HAS_ID;
    w.writeU8(ef);
    if (out.id.length > 0) w.writeStringU16(out.id);
    if (out.evmError !== undefined) w.writeStringU16(out.evmError);
    w.writeU16(out.calls.length);
    for (let c = 0; c < out.calls.length; c++) {
      const call = out.calls[c]!;
      let cf = 0;
      if (call.status === "0x1") cf |= CALL_OUT_STATUS_OK;
      if (call.preRefundInnerGasUsed !== undefined) cf |= CALL_OUT_HAS_PRE_REFUND;
      if (call.error !== undefined) cf |= CALL_OUT_HAS_ERROR;
      w.writeU8(cf);
      w.writeU64(parseU64FromHexOrNum(call.gasUsed));
      if (call.preRefundInnerGasUsed !== undefined) {
        w.writeU64(parseU64FromHexOrNum(call.preRefundInnerGasUsed));
      }
      w.writeHexBytesU32(call.returnData);
      if (call.error !== undefined) w.writeStringU16(call.error);
    }
  }
  return w.finish();
}

export function decodeMdbxR2RespBin(
  buf: Buffer,
  envelopeIds?: readonly string[],
): MdbxWireR2Resp {
  const r = new WireBufReader(buf);
  const flags = r.readHeader(MSG_MDBX_R2_ENVELOPES_RESP);
  if ((flags & ~0x0f) !== 0) {
    throw new Error(`hot-wire-codec: invalid mdbx_r2_resp_flags ${flags}`);
  }
  const l2MdbxReads = Number(r.readU64BigInt());
  const execMs = r.readF64();
  const fallbackReason =
    (flags & MDBX_RESP_FLAG_HAS_FALLBACK_REASON) !== 0 ? r.readStringU16() : undefined;
  const missCount = r.readU16();
  const missingCodeBundleIds: string[] = new Array(missCount);
  for (let i = 0; i < missCount; i++) missingCodeBundleIds[i] = r.readStringU16();

  const outCount = r.readCountU32("mdbx_r2_outcomes");
  const outcomes: MdbxWireR2EnvelopeOutcome[] = new Array(outCount);
  for (let i = 0; i < outCount; i++) {
    const ef = r.readU8();
    if ((ef & ~0x0f) !== 0) {
      throw new Error(`hot-wire-codec: invalid mdbx_r2_env_out_flags ${ef}`);
    }
    const id = (ef & MDBX_R2_ENV_HAS_ID) !== 0 ? r.readStringU16() : (envelopeIds?.[i] ?? `env-${i}`);
    const evmError = (ef & MDBX_R2_ENV_HAS_EVM_ERROR) !== 0 ? r.readStringU16() : undefined;
    const callCount = r.readU16();
    const calls: MdbxWireR2CallOutcome[] = new Array(callCount);
    for (let c = 0; c < callCount; c++) {
      const cf = r.readU8();
      if ((cf & ~0x07) !== 0) {
        throw new Error(`hot-wire-codec: invalid mdbx_r2_call_out_flags ${cf}`);
      }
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
      ok: (ef & MDBX_R2_ENV_OK) !== 0,
      ...((ef & MDBX_R2_ENV_TIMED_OUT) !== 0 ? { timedOut: true } : {}),
      ...(evmError !== undefined ? { evmError } : {}),
      calls,
    };
  }
  r.finish();

  return {
    ok: (flags & MDBX_RESP_FLAG_OK) !== 0,
    ...((flags & MDBX_RESP_FLAG_STALE_TIP) !== 0 ? { staleTip: true } : {}),
    ...((flags & MDBX_RESP_FLAG_STATE_MASKING_ACTIVE) !== 0 ? { stateMaskingActive: true } : {}),
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    missingCodeBundleIds,
    outcomes,
    l2MdbxReads,
    execMs,
  };
}

// --- MSG 15 / 16: MDBX R3a Sizing ---

const PRUNED_STAGE_BY_TAG: readonly (MdbxR3aPrunedStage | undefined)[] = [
  undefined,
  "stage_a",
  "stage_b_ev",
  "stage_b_topk",
];

function prunedStageToTag(stage: MdbxR3aPrunedStage | undefined): number {
  if (stage === undefined) return 0;
  if (stage === "stage_a") return 1;
  if (stage === "stage_b_ev") return 2;
  if (stage === "stage_b_topk") return 3;
  throw new Error(`hot-wire-codec: invalid prunedStage ${String(stage)}`);
}

export function encodeMdbxR3aReqBin(
  req: MdbxWireR3aReq,
  caches?: MdbxWireEncodeCaches,
): Buffer {
  const shared = req.stateOverrides ?? [];
  const reqBundles = req.requiredCodeBundleIds ?? [];
  const w = new WireBufWriter(256 + shared.length * 64 + req.cycles.length * 192);
  let flags = 0;
  if (req.targetEnv.blobBaseFee !== undefined) flags |= MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE;
  if (req.twoStage !== undefined) flags |= MDBX_REQ_FLAG_HAS_TWO_STAGE;
  const hasDeadline =
    req.deadlineMsFromNow !== undefined && Number.isFinite(req.deadlineMsFromNow);
  if (hasDeadline) flags |= MDBX_REQ_FLAG_HAS_DEADLINE;
  w.writeHeader(MSG_MDBX_R3A_REQ, flags);
  w.writeU64(req.chainId);
  w.writeB256Hex(req.parentHash);
  w.writeTargetEnv(req.targetEnv);
  if (req.targetEnv.blobBaseFee !== undefined) {
    w.writeU128HexOrDec(req.targetEnv.blobBaseFee);
  }
  w.writeU32(
    req.maxThreads !== undefined
      ? Math.max(1, Math.min(0xffffffff, Math.trunc(req.maxThreads)))
      : 0,
  );
  w.writeU32(
    hasDeadline
      ? Math.max(0, Math.min(0xffffffff, Math.trunc(req.deadlineMsFromNow!)))
      : 0,
  );

  w.writeU16(reqBundles.length);
  for (let i = 0; i < reqBundles.length; i++) w.writeBundleId(reqBundles[i]!);

  if (req.twoStage !== undefined) {
    const ts = req.twoStage;
    let tsFlags = 0;
    if (ts.enabled) tsFlags |= MDBX_R3A_TS_CFG_ENABLED;
    if (ts.minNetProfitWei !== undefined) tsFlags |= MDBX_R3A_TS_CFG_HAS_MIN_NET_PROFIT;
    if (ts.fineTopK !== undefined) tsFlags |= MDBX_R3A_TS_CFG_HAS_FINE_TOP_K;
    if (ts.fineCount !== undefined) tsFlags |= MDBX_R3A_TS_CFG_HAS_FINE_COUNT;
    w.writeU8(tsFlags);
    w.writeAddressHex(ts.wethAddress);
    if (ts.minNetProfitWei !== undefined) w.writeU256HexOrDec(ts.minNetProfitWei);
    if (ts.fineTopK !== undefined) {
      w.writeU16(Math.max(0, Math.min(0xffff, Math.trunc(ts.fineTopK))));
    }
    if (ts.fineCount !== undefined) {
      w.writeU16(Math.max(0, Math.min(0xffff, Math.trunc(ts.fineCount))));
    }
  }

  writeMdbxOverridesSection(w, shared, caches);

  w.writeU32(req.cycles.length);
  for (let i = 0; i < req.cycles.length; i++) {
    const cyc = req.cycles[i]!;
    if (req.omitIds || !cyc.id) w.writeU16(0);
    else w.writeStringU16(cyc.id);
    w.writeAddressHex(cyc.profitToken);
    w.writeAddressHex(cyc.executor);
    w.writeAddressHex(cyc.owner);

    const hasExplicitCalls = Boolean(cyc.calls && cyc.calls.length > 0);
    const hasInlineTemplate = !hasExplicitCalls && cyc.templateCalldataHex !== undefined;
    const hasMinReturn32 =
      hasInlineTemplate && Boolean(cyc.minReturnOffsets32 && cyc.minReturnOffsets32.length > 0);
    const hasNonZeroVal = isNonZeroU256Str(cyc.value);
    const hasMaxAmt = cyc.maxAmountIn !== undefined;

    let cf = 0;
    if (cyc.preBalanceSlot !== undefined) cf |= R3A_CYC_HAS_PRE_BALANCE_SLOT;
    if (cyc.gasPrice !== undefined) cf |= R3A_CYC_HAS_GAS_PRICE;
    if (hasNonZeroVal) cf |= R3A_CYC_HAS_VALUE;
    if (hasExplicitCalls) cf |= R3A_CYC_EXPLICIT_CALLS;
    else if (hasInlineTemplate) cf |= MDBX_R3A_CYC_HAS_INLINE_TEMPLATE;
    if (hasMaxAmt) cf |= MDBX_R3A_CYC_HAS_MAX_AMOUNT_IN;
    if (hasMinReturn32) cf |= MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32;
    w.writeU8(cf);

    if (cyc.preBalanceSlot !== undefined) w.writeU256HexOrDec(cyc.preBalanceSlot);
    if (cyc.gasPrice !== undefined) w.writeU64(cyc.gasPrice);
    if (hasNonZeroVal) w.writeU256HexOrDec(cyc.value!);
    w.writeU64(cyc.gasLimit ?? DEFAULT_CALL_GAS_LIMIT);
    if (hasMaxAmt) w.writeU256HexOrDec(cyc.maxAmountIn!);

    const loc = cyc.stateOverrides ?? [];
    w.writeU16(loc.length);
    for (let j = 0; j < loc.length; j++) {
      w.writeMdbxAccountOverride(loc[j]!, caches?.hexBytesCache);
    }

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
        w.writeHexBytesU32Cached(c.data, caches?.hexBytesCache);
      }
    } else if (hasInlineTemplate) {
      const p16 = cyc.patchOffsets16 ?? [];
      const p32 = cyc.patchOffsets32 ?? [];
      w.writeU16(p16.length);
      for (let j = 0; j < p16.length; j++) w.writeU32(p16[j]!);
      w.writeU16(p32.length);
      for (let j = 0; j < p32.length; j++) w.writeU32(p32[j]!);
      if (hasMinReturn32) {
        const mr32 = cyc.minReturnOffsets32!;
        w.writeU16(mr32.length);
        for (let j = 0; j < mr32.length; j++) w.writeU32(mr32[j]!);
      }
      w.writeHexBytesU32Cached(cyc.templateCalldataHex!, caches?.hexBytesCache);
      const amounts = cyc.amountsHex ?? [];
      w.writeU16(amounts.length);
      for (let j = 0; j < amounts.length; j++) w.writeU256HexOrDec(amounts[j]!);
    }
  }
  return w.finish();
}

export function decodeMdbxR3aReqBin(buf: Buffer): MdbxWireR3aReq {
  const r = new WireBufReader(buf);
  const flags = r.readHeader(MSG_MDBX_R3A_REQ);
  if (
    (flags &
      ~(MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE | MDBX_REQ_FLAG_HAS_TWO_STAGE | MDBX_REQ_FLAG_HAS_DEADLINE)) !==
    0
  ) {
    throw new Error(`hot-wire-codec: invalid mdbx_r3a_req_flags ${flags}`);
  }
  const chainId = Number(r.readU64BigInt());
  const parentHash = r.readB256Hex();
  const baseEnv = r.readTargetEnv();
  const blobBaseFee =
    (flags & MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE) !== 0
      ? `0x${r.readU128BigInt().toString(16)}`
      : undefined;
  const targetEnv: MdbxWireTargetEnv = {
    ...baseEnv,
    ...(blobBaseFee !== undefined ? { blobBaseFee } : {}),
  };
  const maxThreadsRaw = r.readU32();
  const deadlineRaw = r.readU32();

  const reqBundleCount = r.readU16();
  const requiredCodeBundleIds: string[] = new Array(reqBundleCount);
  for (let i = 0; i < reqBundleCount; i++) requiredCodeBundleIds[i] = r.readBundleId();

  let twoStage: MdbxR3aTwoStageConfig | undefined;
  if ((flags & MDBX_REQ_FLAG_HAS_TWO_STAGE) !== 0) {
    const tsFlags = r.readU8();
    if ((tsFlags & ~0x0f) !== 0) {
      throw new Error(`hot-wire-codec: invalid mdbx_r3a_two_stage_flags ${tsFlags}`);
    }
    const wethAddress = r.readAddressHex();
    const minNetProfitWei =
      (tsFlags & MDBX_R3A_TS_CFG_HAS_MIN_NET_PROFIT) !== 0 ? r.readU256Hex() : undefined;
    const fineTopK = (tsFlags & MDBX_R3A_TS_CFG_HAS_FINE_TOP_K) !== 0 ? r.readU16() : undefined;
    const fineCount = (tsFlags & MDBX_R3A_TS_CFG_HAS_FINE_COUNT) !== 0 ? r.readU16() : undefined;
    twoStage = {
      enabled: (tsFlags & MDBX_R3A_TS_CFG_ENABLED) !== 0,
      wethAddress,
      ...(minNetProfitWei !== undefined ? { minNetProfitWei } : {}),
      ...(fineTopK !== undefined ? { fineTopK } : {}),
      ...(fineCount !== undefined ? { fineCount } : {}),
    };
  }

  const sharedCount = r.readCountU32("mdbx_r3a_state_overrides");
  const stateOverrides: MdbxWireAccountOverride[] = new Array(sharedCount);
  for (let i = 0; i < sharedCount; i++) stateOverrides[i] = r.readMdbxAccountOverride();

  const cycCount = r.readCountU32("mdbx_r3a_cycles");
  const cycles: MdbxWireR3aCycleInput[] = new Array(cycCount);
  for (let i = 0; i < cycCount; i++) {
    const idStr = r.readStringU16();
    const profitToken = r.readAddressHex();
    const executor = r.readAddressHex();
    const owner = r.readAddressHex();
    const cf = r.readU8();
    if (
      (cf & ~0x7f) !== 0 ||
      ((cf & R3A_CYC_EXPLICIT_CALLS) !== 0 && (cf & MDBX_R3A_CYC_HAS_INLINE_TEMPLATE) !== 0) ||
      ((cf & MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32) !== 0 &&
        (cf & MDBX_R3A_CYC_HAS_INLINE_TEMPLATE) === 0)
    ) {
      throw new Error(`hot-wire-codec: invalid mdbx_r3a_cycle_flags ${cf}`);
    }
    const preBalanceSlot =
      (cf & R3A_CYC_HAS_PRE_BALANCE_SLOT) !== 0 ? r.readB256Hex() : undefined;
    const gasPrice = (cf & R3A_CYC_HAS_GAS_PRICE) !== 0 ? Number(r.readU64BigInt()) : undefined;
    const value = (cf & R3A_CYC_HAS_VALUE) !== 0 ? r.readU256Hex() : "0x0";
    const gasLimit = Number(r.readU64BigInt());
    const maxAmountIn = (cf & MDBX_R3A_CYC_HAS_MAX_AMOUNT_IN) !== 0 ? r.readU256Hex() : undefined;
    const locCount = r.readU16();
    const locOverrides: MdbxWireAccountOverride[] = new Array(locCount);
    for (let j = 0; j < locCount; j++) locOverrides[j] = r.readMdbxAccountOverride();

    let calls: MdbxWireR3aExplicitCallInput[] | undefined;
    let templateCalldataHex: string | undefined;
    let patchOffsets16: number[] | undefined;
    let patchOffsets32: number[] | undefined;
    let minReturnOffsets32: number[] | undefined;
    let amountsHex: string[] | undefined;

    if ((cf & R3A_CYC_EXPLICIT_CALLS) !== 0) {
      const callCount = r.readU16();
      calls = new Array(callCount);
      for (let j = 0; j < callCount; j++) {
        const ef = r.readU8();
        if (
          (ef & ~0x1f) !== 0 ||
          ((ef & R3A_EC_HAS_AMOUNT_U256) !== 0 && (ef & R3A_EC_HAS_AMOUNT_STR) !== 0)
        ) {
          throw new Error(`hot-wire-codec: invalid mdbx_r3a_ec_flags ${ef}`);
        }
        const amountHex =
          (ef & R3A_EC_HAS_AMOUNT_U256) !== 0
            ? r.readU256Hex()
            : (ef & R3A_EC_HAS_AMOUNT_STR) !== 0
              ? r.readStringU16()
              : undefined;
        const cVal = (ef & R3A_EC_HAS_VALUE) !== 0 ? r.readU256Hex() : undefined;
        const cGl = (ef & R3A_EC_HAS_GAS_LIMIT) !== 0 ? Number(r.readU64BigInt()) : undefined;
        const cGp = (ef & R3A_EC_HAS_GAS_PRICE) !== 0 ? Number(r.readU64BigInt()) : undefined;
        const data = r.readHexBytesU32();
        calls[j] = {
          ...(amountHex !== undefined ? { amountHex } : {}),
          ...(cVal !== undefined ? { value: cVal } : {}),
          ...(cGl !== undefined ? { gasLimit: cGl } : {}),
          ...(cGp !== undefined ? { gasPrice: cGp } : {}),
          data,
        };
      }
    } else if ((cf & MDBX_R3A_CYC_HAS_INLINE_TEMPLATE) !== 0) {
      const p16n = r.readU16();
      patchOffsets16 = new Array(p16n);
      for (let j = 0; j < p16n; j++) patchOffsets16[j] = r.readU32();
      const p32n = r.readU16();
      patchOffsets32 = new Array(p32n);
      for (let j = 0; j < p32n; j++) patchOffsets32[j] = r.readU32();
      if ((cf & MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32) !== 0) {
        const mr32n = r.readU16();
        minReturnOffsets32 = new Array(mr32n);
        for (let j = 0; j < mr32n; j++) minReturnOffsets32[j] = r.readU32();
      }
      templateCalldataHex = r.readHexBytesU32();
      const amtCount = r.readU16();
      amountsHex = new Array(amtCount);
      for (let j = 0; j < amtCount; j++) amountsHex[j] = r.readU256Hex();
    }

    cycles[i] = {
      ...(idStr.length > 0 ? { id: idStr } : {}),
      profitToken,
      executor,
      owner,
      ...(preBalanceSlot !== undefined ? { preBalanceSlot } : {}),
      gasLimit,
      ...(gasPrice !== undefined ? { gasPrice } : {}),
      value,
      ...(maxAmountIn !== undefined ? { maxAmountIn } : {}),
      stateOverrides: locOverrides,
      ...(calls !== undefined ? { calls } : {}),
      ...(templateCalldataHex !== undefined ? { templateCalldataHex } : {}),
      ...(patchOffsets16 !== undefined ? { patchOffsets16 } : {}),
      ...(patchOffsets32 !== undefined ? { patchOffsets32 } : {}),
      ...(minReturnOffsets32 !== undefined ? { minReturnOffsets32 } : {}),
      ...(amountsHex !== undefined ? { amountsHex } : {}),
    };
  }
  r.finish();

  const deadlineMsFromNow =
    (flags & MDBX_REQ_FLAG_HAS_DEADLINE) !== 0
      ? deadlineRaw
      : deadlineRaw > 0
        ? deadlineRaw
        : undefined;

  return {
    chainId,
    parentHash,
    targetEnv,
    requiredCodeBundleIds,
    stateOverrides,
    cycles,
    ...(maxThreadsRaw > 0 ? { maxThreads: maxThreadsRaw } : {}),
    ...(deadlineMsFromNow !== undefined ? { deadlineMsFromNow } : {}),
    ...(twoStage !== undefined ? { twoStage } : {}),
  };
}

export function encodeMdbxR3aRespBin(resp: MdbxWireR3aResp): Buffer {
  const w = new WireBufWriter(128 + resp.cycles.length * 256);
  let flags = 0;
  if (resp.ok) flags |= MDBX_RESP_FLAG_OK;
  if (resp.staleTip) flags |= MDBX_RESP_FLAG_STALE_TIP;
  if (resp.stateMaskingActive) flags |= MDBX_RESP_FLAG_STATE_MASKING_ACTIVE;
  if (resp.fallbackReason !== undefined) flags |= MDBX_RESP_FLAG_HAS_FALLBACK_REASON;
  w.writeHeader(MSG_MDBX_R3A_RESP, flags);
  w.writeU64(resp.l2MdbxReads);
  w.writeF64(resp.execMs);
  if (resp.fallbackReason !== undefined) w.writeStringU16(resp.fallbackReason);
  w.writeU16(resp.missingCodeBundleIds.length);
  for (let i = 0; i < resp.missingCodeBundleIds.length; i++) {
    w.writeStringU16(resp.missingCodeBundleIds[i]!);
  }
  w.writeU32(resp.cycles.length);
  for (let i = 0; i < resp.cycles.length; i++) {
    const cyc = resp.cycles[i]!;
    const hasBest =
      cyc.bestAmountHex !== undefined ||
      cyc.bestGrossProfit !== undefined ||
      cyc.bestGasUsed !== undefined ||
      cyc.bestPreBalance !== undefined ||
      cyc.bestPostBalance !== undefined;
    const hasFineProbes = Boolean(cyc.fineProbes && cyc.fineProbes.length > 0);
    if (hasFineProbes && cyc.fineProbes!.length > MAX_R3A_FINE_PROBES) {
      throw new Error(
        `hot-wire-codec: fineProbes count ${cyc.fineProbes!.length} exceeds ${MAX_R3A_FINE_PROBES}`,
      );
    }
    const hasTwoStageSummary =
      cyc.prunedStage !== undefined ||
      hasBest ||
      hasFineProbes ||
      cyc.xVertex !== undefined ||
      cyc.trialsRun !== undefined;

    let cf = 0;
    if (cyc.ok) cf |= MDBX_R3A_CYC_OUT_OK;
    if (cyc.id.length > 0) cf |= MDBX_R3A_CYC_OUT_HAS_ID;
    if (hasTwoStageSummary) cf |= MDBX_R3A_CYC_OUT_HAS_TWO_STAGE;
    w.writeU8(cf);
    if (cyc.id.length > 0) w.writeStringU16(cyc.id);
    w.writeU16(cyc.trials.length);
    for (let t = 0; t < cyc.trials.length; t++) {
      const tr = cyc.trials[t]!;
      const amtIsNum = isHexQuantityOrDecimalU256(tr.amountHex);
      const isNotRun = tr.notRun === true || tr.status === "not_run";
      const hasExec = !isNotRun && tr.status !== undefined;
      let grossNeg = false;
      let grossAbs = 0n;
      if (hasExec && tr.grossProfit !== undefined) {
        const gp = tr.grossProfit.trim();
        if (gp.startsWith("-")) {
          grossAbs = BigInt(gp.slice(1));
          grossNeg = grossAbs > 0n;
        } else {
          grossAbs = BigInt(gp);
        }
      }
      let tf = 0;
      if (tr.ok) tf |= MDBX_R3A_TRIAL_OK;
      if (tr.timedOut) tf |= MDBX_R3A_TRIAL_TIMED_OUT;
      if (tr.evmError !== undefined) tf |= MDBX_R3A_TRIAL_HAS_EVM_ERROR;
      if (isNotRun) {
        tf |= MDBX_R3A_TRIAL_NOT_RUN;
      } else if (hasExec) {
        tf |= MDBX_R3A_TRIAL_HAS_EXEC_RESULT;
        if (tr.status === "0x1") tf |= MDBX_R3A_TRIAL_STATUS_OK;
        if (grossNeg) tf |= MDBX_R3A_TRIAL_GROSS_NEG;
        if (tr.error !== undefined) tf |= MDBX_R3A_TRIAL_HAS_ERROR;
        if (tr.preRefundInnerGasUsed !== undefined) tf |= MDBX_R3A_TRIAL_HAS_PRE_REFUND;
      }
      if (!amtIsNum) tf |= MDBX_R3A_TRIAL_AMOUNT_IS_STR;
      w.writeU16(tf);
      if (amtIsNum) w.writeU256HexOrDec(tr.amountHex);
      else w.writeStringU16(tr.amountHex);
      if (tr.evmError !== undefined) w.writeStringU16(tr.evmError);
      if (hasExec) {
        w.writeU64(parseU64FromHexOrNum(tr.gasUsed ?? "0x0"));
        if (tr.preRefundInnerGasUsed !== undefined) {
          w.writeU64(parseU64FromHexOrNum(tr.preRefundInnerGasUsed));
        }
        w.writeU256HexOrDec(tr.preBalance ?? "0x0");
        w.writeU256HexOrDec(tr.postBalance ?? "0x0");
        w.writeU256BigInt(grossAbs);
        w.writeHexBytesU32(tr.returnData ?? "0x");
        if (tr.error !== undefined) w.writeStringU16(tr.error);
      }
    }
    if (hasTwoStageSummary) {
      let bestGrossNeg = false;
      let bestGrossAbs = 0n;
      if (hasBest && cyc.bestGrossProfit !== undefined) {
        const gp = cyc.bestGrossProfit.trim();
        if (gp.startsWith("-")) {
          bestGrossAbs = BigInt(gp.slice(1));
          bestGrossNeg = bestGrossAbs > 0n;
        } else {
          bestGrossAbs = BigInt(gp);
        }
      }
      let sf = prunedStageToTag(cyc.prunedStage) & MDBX_R3A_TS_OUT_PRUNED_MASK;
      if (hasBest) sf |= MDBX_R3A_TS_OUT_HAS_BEST;
      if (hasBest && bestGrossNeg) sf |= MDBX_R3A_TS_OUT_BEST_GROSS_NEG;
      if (hasFineProbes) sf |= MDBX_R3A_TS_OUT_HAS_FINE_PROBES;
      if (cyc.xVertex !== undefined) sf |= MDBX_R3A_TS_OUT_HAS_X_VERTEX;
      if (cyc.trialsRun !== undefined) sf |= MDBX_R3A_TS_OUT_HAS_TRIALS_RUN;
      w.writeU8(sf);
      if (hasBest) {
        w.writeU256HexOrDec(cyc.bestAmountHex ?? "0x0");
        w.writeU256BigInt(bestGrossAbs);
        w.writeU64(cyc.bestGasUsed ?? 0);
        w.writeU256HexOrDec(cyc.bestPreBalance ?? "0x0");
        w.writeU256HexOrDec(cyc.bestPostBalance ?? "0x0");
      }
      if (hasFineProbes) {
        const probes = cyc.fineProbes!;
        w.writeU16(probes.length);
        for (let p = 0; p < probes.length; p++) {
          w.writeU256HexOrDec(probes[p]!);
        }
      }
      if (cyc.xVertex !== undefined) {
        w.writeU256HexOrDec(cyc.xVertex);
      }
      if (cyc.trialsRun !== undefined) {
        w.writeU32(Math.max(0, Math.min(0xffffffff, Math.trunc(cyc.trialsRun))));
      }
    }
  }
  return w.finish();
}

export function decodeMdbxR3aRespBin(
  buf: Buffer,
  cycleIds?: readonly string[],
): MdbxWireR3aResp {
  const r = new WireBufReader(buf);
  const flags = r.readHeader(MSG_MDBX_R3A_RESP);
  if ((flags & ~0x0f) !== 0) {
    throw new Error(`hot-wire-codec: invalid mdbx_r3a_resp_flags ${flags}`);
  }
  const l2MdbxReads = Number(r.readU64BigInt());
  const execMs = r.readF64();
  const fallbackReason =
    (flags & MDBX_RESP_FLAG_HAS_FALLBACK_REASON) !== 0 ? r.readStringU16() : undefined;
  const missCount = r.readU16();
  const missingCodeBundleIds: string[] = new Array(missCount);
  for (let i = 0; i < missCount; i++) missingCodeBundleIds[i] = r.readStringU16();

  const cycCount = r.readCountU32("mdbx_r3a_cycle_outcomes");
  const cycles: MdbxWireR3aCycleOutcome[] = new Array(cycCount);
  for (let i = 0; i < cycCount; i++) {
    const cf = r.readU8();
    if ((cf & ~0x07) !== 0) {
      throw new Error(`hot-wire-codec: invalid mdbx_r3a_cyc_out_flags ${cf}`);
    }
    const id =
      (cf & MDBX_R3A_CYC_OUT_HAS_ID) !== 0 ? r.readStringU16() : (cycleIds?.[i] ?? `c-${i}`);
    const tCount = r.readU16();
    const trials: MdbxWireR3aTrialOutcome[] = new Array(tCount);
    for (let t = 0; t < tCount; t++) {
      const tf = r.readU16();
      if ((tf & ~0x03ff) !== 0) {
        throw new Error(`hot-wire-codec: invalid mdbx_r3a_trial_flags ${tf}`);
      }
      const isNotRun = (tf & MDBX_R3A_TRIAL_NOT_RUN) !== 0;
      if (isNotRun && (tf & MDBX_R3A_TRIAL_HAS_EXEC_RESULT) !== 0) {
        throw new Error(`hot-wire-codec: invalid mdbx_r3a_trial_flags ${tf} (not_run with exec result)`);
      }
      const amountHex =
        (tf & MDBX_R3A_TRIAL_AMOUNT_IS_STR) !== 0 ? r.readStringU16() : r.readU256Hex();
      const evmError = (tf & MDBX_R3A_TRIAL_HAS_EVM_ERROR) !== 0 ? r.readStringU16() : undefined;

      let execFields:
        | {
            readonly status: "0x1" | "0x0";
            readonly gasUsed: string;
            readonly preRefundInnerGasUsed?: string;
            readonly preBalance: string;
            readonly postBalance: string;
            readonly grossProfit: string;
            readonly returnData: string;
            readonly error?: string;
          }
        | undefined;
      if ((tf & MDBX_R3A_TRIAL_HAS_EXEC_RESULT) !== 0) {
        const gasUsed = `0x${r.readU64BigInt().toString(16)}`;
        const preRefundInnerGasUsed =
          (tf & MDBX_R3A_TRIAL_HAS_PRE_REFUND) !== 0
            ? `0x${r.readU64BigInt().toString(16)}`
            : undefined;
        const preBalance = r.readU256Hex();
        const postBalance = r.readU256Hex();
        const grossAbs = r.readU256BigInt();
        const grossProfit =
          (tf & MDBX_R3A_TRIAL_GROSS_NEG) !== 0
            ? `-${grossAbs.toString(10)}`
            : `0x${grossAbs.toString(16)}`;
        const returnData = r.readHexBytesU32();
        const error = (tf & MDBX_R3A_TRIAL_HAS_ERROR) !== 0 ? r.readStringU16() : undefined;
        execFields = {
          status: (tf & MDBX_R3A_TRIAL_STATUS_OK) !== 0 ? "0x1" : "0x0",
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
        ok: (tf & MDBX_R3A_TRIAL_OK) !== 0,
        ...(isNotRun ? { notRun: true, status: "not_run" as const } : {}),
        ...((tf & MDBX_R3A_TRIAL_TIMED_OUT) !== 0 ? { timedOut: true } : {}),
        ...(evmError !== undefined ? { evmError } : {}),
        ...(execFields ? execFields : {}),
      };
    }

    let prunedStage: MdbxR3aPrunedStage | undefined;
    let bestAmountHex: string | undefined;
    let bestGrossProfit: string | undefined;
    let bestGasUsed: number | undefined;
    let bestPreBalance: string | undefined;
    let bestPostBalance: string | undefined;
    let fineProbes: string[] | undefined;
    let xVertex: string | undefined;
    let trialsRun: number | undefined;

    if ((cf & MDBX_R3A_CYC_OUT_HAS_TWO_STAGE) !== 0) {
      const sf = r.readU8();
      if (
        (sf & ~0x7f) !== 0 ||
        ((sf & MDBX_R3A_TS_OUT_BEST_GROSS_NEG) !== 0 && (sf & MDBX_R3A_TS_OUT_HAS_BEST) === 0)
      ) {
        throw new Error(`hot-wire-codec: invalid mdbx_r3a_ts_summary_flags ${sf}`);
      }
      prunedStage = PRUNED_STAGE_BY_TAG[sf & MDBX_R3A_TS_OUT_PRUNED_MASK];
      if ((sf & MDBX_R3A_TS_OUT_HAS_BEST) !== 0) {
        bestAmountHex = r.readU256Hex();
        const bestGrossAbs = r.readU256BigInt();
        bestGrossProfit =
          (sf & MDBX_R3A_TS_OUT_BEST_GROSS_NEG) !== 0
            ? `-${bestGrossAbs.toString(10)}`
            : `0x${bestGrossAbs.toString(16)}`;
        bestGasUsed = Number(r.readU64BigInt());
        bestPreBalance = r.readU256Hex();
        bestPostBalance = r.readU256Hex();
      }
      if ((sf & MDBX_R3A_TS_OUT_HAS_FINE_PROBES) !== 0) {
        const fpCount = r.readU16();
        if (fpCount > MAX_R3A_FINE_PROBES) {
          throw new Error(
            `hot-wire-codec: fine_probes count ${fpCount} exceeds ${MAX_R3A_FINE_PROBES}`,
          );
        }
        fineProbes = new Array(fpCount);
        for (let p = 0; p < fpCount; p++) fineProbes[p] = r.readU256Hex();
      }
      if ((sf & MDBX_R3A_TS_OUT_HAS_X_VERTEX) !== 0) {
        xVertex = r.readU256Hex();
      }
      if ((sf & MDBX_R3A_TS_OUT_HAS_TRIALS_RUN) !== 0) {
        trialsRun = r.readU32();
      }
    }

    cycles[i] = {
      id,
      ok: (cf & MDBX_R3A_CYC_OUT_OK) !== 0,
      trials,
      ...(prunedStage !== undefined ? { prunedStage } : {}),
      ...(bestAmountHex !== undefined ? { bestAmountHex } : {}),
      ...(bestGrossProfit !== undefined ? { bestGrossProfit } : {}),
      ...(bestGasUsed !== undefined ? { bestGasUsed } : {}),
      ...(bestPreBalance !== undefined ? { bestPreBalance } : {}),
      ...(bestPostBalance !== undefined ? { bestPostBalance } : {}),
      ...(fineProbes !== undefined && fineProbes.length > 0 ? { fineProbes } : {}),
      ...(xVertex !== undefined ? { xVertex } : {}),
      ...(trialsRun !== undefined ? { trialsRun } : {}),
    };
  }
  r.finish();

  return {
    ok: (flags & MDBX_RESP_FLAG_OK) !== 0,
    ...((flags & MDBX_RESP_FLAG_STALE_TIP) !== 0 ? { staleTip: true } : {}),
    ...((flags & MDBX_RESP_FLAG_STATE_MASKING_ACTIVE) !== 0 ? { stateMaskingActive: true } : {}),
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    missingCodeBundleIds,
    cycles,
    l2MdbxReads,
    execMs,
  };
}
