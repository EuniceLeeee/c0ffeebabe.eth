//! Single-source-of-truth versioned flat little-endian binary wire codec (`MVW1`)
//! for zero-copy N-API transport between TypeScript (`hot-wire-codec.ts`) and
//! Rust (`inproc_revm.rs`).
//!
//! Design invariants:
//! - Zero `serde_json`, zero hex encode/decode, zero `Box<dyn Trait>` on hot paths.
//! - Scalar lengths, counts, IDs, gas, timestamps, floats: little-endian.
//! - Fixed EVM primitives: `Address` = 20 raw bytes, `B256` = 32 raw bytes,
//!   `U256` = 32 raw big-endian bytes, `Bytes` = `u32` LE length + raw bytes.
//! - Strict bounds checks, allocation caps, enum validation, and trailing-byte rejection.

use alloy_primitives::{Address, Bytes, B256, U256};

pub const WIRE_MAGIC: [u8; 4] = *b"MVW1";
pub const WIRE_VERSION: u16 = 1;
pub const WIRE_HEADER_LEN: usize = 8;

pub const MSG_RUN_R2_REQ: u8 = 1;
pub const MSG_RUN_R2_RESP: u8 = 2;
pub const MSG_RUN_R3A_REQ: u8 = 3;
pub const MSG_RUN_R3A_RESP: u8 = 4;
pub const MSG_REGISTER_PROBE_TEMPLATE_REQ: u8 = 5;
pub const MSG_REGISTER_R3A_TEMPLATE_REQ: u8 = 6;
pub const MSG_APPLY_BASE_BLOCK_REQ: u8 = 7;
pub const MSG_APPLY_BASE_BLOCK_RESP: u8 = 8;
pub const MSG_MERGE_LEARNED_PATCH_REQ: u8 = 9;
pub const MSG_MERGE_LEARNED_PATCH_RESP: u8 = 10;
pub const MSG_MDBX_DIRTY_EDGE_REQ: u8 = 11;
pub const MSG_MDBX_DIRTY_EDGE_RESP: u8 = 12;
pub const MSG_MDBX_R2_ENVELOPES_REQ: u8 = 13;
pub const MSG_MDBX_R2_ENVELOPES_RESP: u8 = 14;
pub const MSG_MDBX_R3A_REQ: u8 = 15;
pub const MSG_MDBX_R3A_RESP: u8 = 16;

// Request header flags
pub const R2_FLAG_SKIP_WITNESS: u8 = 1 << 0;
pub const R2_FLAG_FRAME_DIFF: u8 = 1 << 1;
pub const R2_FLAG_RESET_SESSION: u8 = 1 << 2;
pub const R2_FLAG_HAS_SESSION: u8 = 1 << 3;

pub const R3A_FLAG_FRAME_DIFF: u8 = 1 << 1;
pub const R3A_FLAG_RESET_SESSION: u8 = 1 << 2;
pub const R3A_FLAG_HAS_SESSION: u8 = 1 << 3;

pub const BASE_FLAG_IS_REORG: u8 = 1 << 0;

// Response header flags
pub const R2_RESP_FLAG_STALE_PARENT: u8 = 1 << 0;
pub const R2_RESP_FLAG_NEED_FULL_FRAME: u8 = 1 << 1;

pub const R3A_RESP_FLAG_OK: u8 = 1 << 0;
pub const R3A_RESP_FLAG_STALE_PARENT: u8 = 1 << 1;
pub const R3A_RESP_FLAG_NEED_FULL_FRAME: u8 = 1 << 2;
pub const R3A_RESP_FLAG_HAS_TOP_MISS: u8 = 1 << 3;

pub const PATCH_RESP_FLAG_STALE_PARENT: u8 = 1 << 0;

// AccountOverride field mask
pub const OV_MASK_BALANCE: u8 = 1 << 0;
pub const OV_MASK_NONCE: u8 = 1 << 1;
pub const OV_MASK_INLINE_CODE: u8 = 1 << 2;
pub const OV_MASK_CODE_BUNDLE_ID: u8 = 1 << 3;
pub const OV_MASK_STATE_DIFF: u8 = 1 << 4;
pub const OV_MASK_STATE_CLEAR: u8 = 1 << 5;

// MDBX common request header flags (msgs 11, 13, 15)
pub const MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE: u8 = 1 << 0;
pub const MDBX_REQ_FLAG_HAS_DEFAULT_RECORDER_BUNDLE: u8 = 1 << 1; // msg 11
pub const MDBX_REQ_FLAG_HAS_HARNESS_ADDRS: u8 = 1 << 2; // msg 11
pub const MDBX_REQ_FLAG_HAS_TWO_STAGE: u8 = 1 << 3; // msg 15
pub const MDBX_REQ_FLAG_SKIP_WITNESS: u8 = 1 << 4; // msg 11
// Bit 5 (0x20) stays reserved for backward compatibility with legacy reserved-bit guards.
pub const MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE: u8 = 1 << 6; // msg 11
pub const MDBX_REQ_FLAG_HAS_DEADLINE: u8 = 1 << 7; // msg 15 (P0-C8: explicit Some(0) vs None)

// MDBX common response header flags (msgs 12, 14, 16)
pub const MDBX_RESP_FLAG_OK: u8 = 1 << 0;
pub const MDBX_RESP_FLAG_STALE_TIP: u8 = 1 << 1;
pub const MDBX_RESP_FLAG_STATE_MASKING_ACTIVE: u8 = 1 << 2;
pub const MDBX_RESP_FLAG_HAS_FALLBACK_REASON: u8 = 1 << 3;

// MDBX DirtyEdge request per-edge flags (msg 11)
pub const DE_EDGE_HAS_VALUE: u8 = 1 << 0;
pub const DE_EDGE_HAS_GAS_PRICE: u8 = 1 << 1;
pub const DE_EDGE_HAS_RECORDER: u8 = 1 << 2;
pub const DE_EDGE_HAS_RECORDER_BUNDLE: u8 = 1 << 3;
pub const DE_EDGE_HAS_EXTRA_OVERRIDES: u8 = 1 << 4;

// MDBX DirtyEdge response per-edge outcome flags (msg 12)
pub const DE_OUT_OK: u8 = 1 << 0;
pub const DE_OUT_STATUS_OK: u8 = 1 << 1;
pub const DE_OUT_HAS_ERROR: u8 = 1 << 2;
pub const DE_OUT_HAS_ID: u8 = 1 << 3;
pub const DE_OUT_HAS_WITNESSED_SLOTS: u8 = 1 << 4;
pub const DE_OUT_UNWITNESSED_ACCOUNT_READ: u8 = 1 << 5;
pub const DE_OUT_HAS_TOUCHED_ACCOUNTS: u8 = 1 << 6;
pub const DE_OUT_REVERT_WITNESS_ELIGIBLE: u8 = 1 << 7;

// MDBX R2 response per-envelope outcome flags (msg 14)
pub const MDBX_R2_ENV_OK: u8 = 1 << 0;
pub const MDBX_R2_ENV_TIMED_OUT: u8 = 1 << 1;
pub const MDBX_R2_ENV_HAS_EVM_ERROR: u8 = 1 << 2;
pub const MDBX_R2_ENV_HAS_ID: u8 = 1 << 3;

// MDBX R3a request cycle body flag extension (msg 15)
pub const MDBX_R3A_CYC_HAS_INLINE_TEMPLATE: u8 = 1 << 4;
pub const MDBX_R3A_CYC_HAS_MAX_AMOUNT_IN: u8 = 1 << 5;
pub const MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32: u8 = 1 << 6;

// MDBX R3a two-stage request config flags (msg 15)
pub const MDBX_R3A_TS_CFG_ENABLED: u8 = 1 << 0;
pub const MDBX_R3A_TS_CFG_HAS_MIN_NET_PROFIT: u8 = 1 << 1;
pub const MDBX_R3A_TS_CFG_HAS_FINE_TOP_K: u8 = 1 << 2;
pub const MDBX_R3A_TS_CFG_HAS_FINE_COUNT: u8 = 1 << 3;

// MDBX R3a response cycle outcome flags (msg 16)
pub const MDBX_R3A_CYC_OUT_OK: u8 = 1 << 0;
pub const MDBX_R3A_CYC_OUT_HAS_ID: u8 = 1 << 1;
pub const MDBX_R3A_CYC_OUT_HAS_TWO_STAGE: u8 = 1 << 2;

// MDBX R3a response two-stage summary flags (msg 16)
pub const MDBX_R3A_TS_OUT_PRUNED_MASK: u8 = 0x03;
pub const MDBX_R3A_TS_OUT_HAS_BEST: u8 = 1 << 2;
pub const MDBX_R3A_TS_OUT_BEST_GROSS_NEG: u8 = 1 << 3;
pub const MDBX_R3A_TS_OUT_HAS_FINE_PROBES: u8 = 1 << 4;
pub const MDBX_R3A_TS_OUT_HAS_X_VERTEX: u8 = 1 << 5;
pub const MDBX_R3A_TS_OUT_HAS_TRIALS_RUN: u8 = 1 << 6;
pub const MAX_R3A_FINE_PROBES: usize = 64;

// MDBX R3a response trial outcome flags (msg 16, u16)
pub const MDBX_R3A_TRIAL_OK: u16 = 1 << 0;
pub const MDBX_R3A_TRIAL_TIMED_OUT: u16 = 1 << 1;
pub const MDBX_R3A_TRIAL_HAS_EVM_ERROR: u16 = 1 << 2;
pub const MDBX_R3A_TRIAL_HAS_EXEC_RESULT: u16 = 1 << 3;
pub const MDBX_R3A_TRIAL_STATUS_OK: u16 = 1 << 4;
pub const MDBX_R3A_TRIAL_GROSS_NEG: u16 = 1 << 5;
pub const MDBX_R3A_TRIAL_HAS_ERROR: u16 = 1 << 6;
pub const MDBX_R3A_TRIAL_HAS_PRE_REFUND: u16 = 1 << 7;
pub const MDBX_R3A_TRIAL_AMOUNT_IS_STR: u16 = 1 << 8;
pub const MDBX_R3A_TRIAL_NOT_RUN: u16 = 1 << 9;

// BaseAccount field mask
pub const BASE_ACC_EXISTS_PRESENT: u8 = 1 << 0;
pub const BASE_ACC_EXISTS_VALUE: u8 = 1 << 1;
pub const BASE_ACC_HAS_BALANCE: u8 = 1 << 2;
pub const BASE_ACC_HAS_NONCE: u8 = 1 << 3;
pub const BASE_ACC_HAS_CODE: u8 = 1 << 4;
pub const BASE_ACC_REUSE_CACHED_CODE: u8 = 1 << 5;

// WireCall kind & flags
pub const CALL_KIND_INLINE: u8 = 0;
pub const CALL_KIND_TEMPLATE: u8 = 1;
pub const CALL_FLAG_HAS_VALUE: u8 = 1 << 0;
pub const CALL_FLAG_HAS_GAS_PRICE: u8 = 1 << 1;
pub const CALL_FLAG_HAS_GAS_LIMIT: u8 = 1 << 2;

// WireEnvelopeOutcome flags
pub const ENV_OUT_OK: u8 = 1 << 0;
pub const ENV_OUT_TIMED_OUT: u8 = 1 << 1;
pub const ENV_OUT_HAS_CACHE_MISS: u8 = 1 << 2;
pub const ENV_OUT_HAS_MISS_ADDR: u8 = 1 << 3;
pub const ENV_OUT_HAS_MISS_SLOT: u8 = 1 << 4;
pub const ENV_OUT_HAS_EVM_ERROR: u8 = 1 << 5;
pub const ENV_OUT_HAS_ID: u8 = 1 << 6;

// WireCallOutcome flags
pub const CALL_OUT_STATUS_OK: u8 = 1 << 0;
pub const CALL_OUT_HAS_PRE_REFUND: u8 = 1 << 1;
pub const CALL_OUT_HAS_ERROR: u8 = 1 << 2;

// R3a cycle flags
pub const R3A_CYC_HAS_PRE_BALANCE_SLOT: u8 = 1 << 0;
pub const R3A_CYC_HAS_GAS_PRICE: u8 = 1 << 1;
pub const R3A_CYC_HAS_VALUE: u8 = 1 << 2;
pub const R3A_CYC_EXPLICIT_CALLS: u8 = 1 << 3;
pub const R3A_CYC_USES_TEMPLATE_ID: u8 = 1 << 4;

// R3a explicit call flags
pub const R3A_EC_HAS_AMOUNT_U256: u8 = 1 << 0;
pub const R3A_EC_HAS_VALUE: u8 = 1 << 1;
pub const R3A_EC_HAS_GAS_LIMIT: u8 = 1 << 2;
pub const R3A_EC_HAS_GAS_PRICE: u8 = 1 << 3;
pub const R3A_EC_HAS_AMOUNT_STR: u8 = 1 << 4;

// R3a cycle outcome flags
pub const R3A_CYC_OUT_OK: u8 = 1 << 0;
pub const R3A_CYC_OUT_HAS_MISS: u8 = 1 << 1;
pub const R3A_CYC_OUT_HAS_MISS_ADDR: u8 = 1 << 2;
pub const R3A_CYC_OUT_HAS_MISS_SLOT: u8 = 1 << 3;

// R3a trial outcome flags (u16)
pub const R3A_TRIAL_OK: u16 = 1 << 0;
pub const R3A_TRIAL_TIMED_OUT: u16 = 1 << 1;
pub const R3A_TRIAL_HAS_CACHE_MISS: u16 = 1 << 2;
pub const R3A_TRIAL_HAS_MISS_ADDR: u16 = 1 << 3;
pub const R3A_TRIAL_HAS_MISS_SLOT: u16 = 1 << 4;
pub const R3A_TRIAL_HAS_EVM_ERROR: u16 = 1 << 5;
pub const R3A_TRIAL_HAS_EXEC_RESULT: u16 = 1 << 6;
pub const R3A_TRIAL_STATUS_OK: u16 = 1 << 7;
pub const R3A_TRIAL_GROSS_NEG: u16 = 1 << 8;
pub const R3A_TRIAL_HAS_ERROR: u16 = 1 << 9;
pub const R3A_TRIAL_HAS_PRE_REFUND: u16 = 1 << 10;
pub const R3A_TRIAL_AMOUNT_IS_STR: u16 = 1 << 11;

// MissKind tags
pub const MISS_KIND_NONE: u8 = 0;
pub const MISS_KIND_ACCOUNT: u8 = 1;
pub const MISS_KIND_CODE: u8 = 2;
pub const MISS_KIND_STORAGE: u8 = 3;
pub const MISS_KIND_BLOCK_HASH: u8 = 4;

// SpecId tags
pub const SPEC_TAG_NONE: u8 = 0;
pub const SPEC_TAG_PRAGUE: u8 = 1;
pub const SPEC_TAG_OSAKA: u8 = 2;

// CodeBundleId tags
pub const BUNDLE_ID_TAG_B256: u8 = 0;
pub const BUNDLE_ID_TAG_STR: u8 = 1;

// Safety caps
pub const MAX_WIRE_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_COUNT: usize = 65_536;
pub const MAX_CODE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_CALLDATA_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_STRING_BYTES: usize = 65_536;
pub const MAX_WITNESSED_SLOTS: usize = 256;
pub const MAX_TOUCHED_ACCOUNTS: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireError {
    TooShort { need: usize, rem: usize },
    PayloadTooLarge(usize),
    InvalidMagic([u8; 4]),
    UnsupportedVersion(u16),
    UnexpectedKind { expected: u8, got: u8 },
    TrailingBytes(usize),
    CountLimitExceeded { label: &'static str, count: usize, max: usize },
    InvalidEnumTag { label: &'static str, tag: u8 },
    InvalidUtf8(&'static str),
    ConflictingOverrideCode,
}

impl std::fmt::Display for WireError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TooShort { need, rem } => write!(f, "wire buffer truncated: need {need} bytes, remaining {rem}"),
            Self::PayloadTooLarge(n) => write!(f, "wire payload too large: {n} bytes > {MAX_WIRE_BYTES}"),
            Self::InvalidMagic(m) => write!(f, "invalid wire magic: {m:?}"),
            Self::UnsupportedVersion(v) => write!(f, "unsupported wire version: {v} (expected {WIRE_VERSION})"),
            Self::UnexpectedKind { expected, got } => write!(f, "unexpected wire message kind: expected {expected}, got {got}"),
            Self::TrailingBytes(n) => write!(f, "wire buffer has {n} trailing bytes"),
            Self::CountLimitExceeded { label, count, max } => write!(f, "wire {label} count {count} exceeds limit {max}"),
            Self::InvalidEnumTag { label, tag } => write!(f, "invalid wire enum tag for {label}: {tag}"),
            Self::InvalidUtf8(label) => write!(f, "invalid UTF-8 in wire field {label}"),
            Self::ConflictingOverrideCode => write!(f, "wire account override sets both inline code and codeBundleId"),
        }
    }
}

impl std::error::Error for WireError {}

pub type WireResult<T> = std::result::Result<T, WireError>;

// ---------------------------------------------------------------------------
// Zero-Allocation Bounds-Checked Reader & Growable Writer
// ---------------------------------------------------------------------------

pub struct WireReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> WireReader<'a> {
    #[inline]
    pub fn new(buf: &'a [u8]) -> WireResult<Self> {
        if buf.len() > MAX_WIRE_BYTES {
            return Err(WireError::PayloadTooLarge(buf.len()));
        }
        Ok(Self { buf, pos: 0 })
    }

    #[inline]
    pub fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    #[inline]
    pub fn finish(self) -> WireResult<()> {
        let rem = self.remaining();
        if rem != 0 {
            return Err(WireError::TrailingBytes(rem));
        }
        Ok(())
    }

    #[inline]
    pub fn read_slice(&mut self, n: usize) -> WireResult<&'a [u8]> {
        let rem = self.remaining();
        if n > rem {
            return Err(WireError::TooShort { need: n, rem });
        }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }

    #[inline]
    pub fn read_u8(&mut self) -> WireResult<u8> {
        Ok(self.read_slice(1)?[0])
    }

    #[inline]
    pub fn read_u16(&mut self) -> WireResult<u16> {
        let s = self.read_slice(2)?;
        Ok(u16::from_le_bytes([s[0], s[1]]))
    }

    #[inline]
    pub fn read_u32(&mut self) -> WireResult<u32> {
        let s = self.read_slice(4)?;
        Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
    }

    #[inline]
    pub fn read_u64(&mut self) -> WireResult<u64> {
        let s = self.read_slice(8)?;
        Ok(u64::from_le_bytes([
            s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
        ]))
    }

    #[inline]
    pub fn read_u128(&mut self) -> WireResult<u128> {
        let s = self.read_slice(16)?;
        Ok(u128::from_le_bytes([
            s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
            s[8], s[9], s[10], s[11], s[12], s[13], s[14], s[15],
        ]))
    }

    #[inline]
    pub fn read_f64(&mut self) -> WireResult<f64> {
        Ok(f64::from_bits(self.read_u64()?))
    }

    #[inline]
    pub fn read_address(&mut self) -> WireResult<Address> {
        let s = self.read_slice(20)?;
        Ok(Address::from_slice(s))
    }

    #[inline]
    pub fn read_b256(&mut self) -> WireResult<B256> {
        let s = self.read_slice(32)?;
        Ok(B256::from_slice(s))
    }

    #[inline]
    pub fn read_u256(&mut self) -> WireResult<U256> {
        let s = self.read_slice(32)?;
        Ok(U256::from_be_slice(s))
    }

    #[inline]
    pub fn read_bytes(&mut self, max_len: usize, label: &'static str) -> WireResult<Bytes> {
        let len = self.read_u32()? as usize;
        if len > max_len {
            return Err(WireError::CountLimitExceeded {
                label,
                count: len,
                max: max_len,
            });
        }
        let s = self.read_slice(len)?;
        Ok(Bytes::copy_from_slice(s))
    }

    #[inline]
    pub fn read_vec(&mut self, max_len: usize, label: &'static str) -> WireResult<Vec<u8>> {
        let len = self.read_u32()? as usize;
        if len > max_len {
            return Err(WireError::CountLimitExceeded {
                label,
                count: len,
                max: max_len,
            });
        }
        Ok(self.read_slice(len)?.to_vec())
    }

    #[inline]
    pub fn read_string_u16(&mut self, label: &'static str) -> WireResult<String> {
        let len = self.read_u16()? as usize;
        if len > MAX_STRING_BYTES {
            return Err(WireError::CountLimitExceeded {
                label,
                count: len,
                max: MAX_STRING_BYTES,
            });
        }
        let s = self.read_slice(len)?;
        std::str::from_utf8(s)
            .map(|v| v.to_string())
            .map_err(|_| WireError::InvalidUtf8(label))
    }

    #[inline]
    pub fn read_count_u32(&mut self, label: &'static str) -> WireResult<usize> {
        let n = self.read_u32()? as usize;
        if n > MAX_COUNT {
            return Err(WireError::CountLimitExceeded {
                label,
                count: n,
                max: MAX_COUNT,
            });
        }
        Ok(n)
    }

    #[inline]
    pub fn read_header(&mut self, expected_kind: u8) -> WireResult<u8> {
        let m = self.read_slice(4)?;
        let magic = [m[0], m[1], m[2], m[3]];
        if magic != WIRE_MAGIC {
            return Err(WireError::InvalidMagic(magic));
        }
        let version = self.read_u16()?;
        if version != WIRE_VERSION {
            return Err(WireError::UnsupportedVersion(version));
        }
        let kind = self.read_u8()?;
        if kind != expected_kind {
            return Err(WireError::UnexpectedKind {
                expected: expected_kind,
                got: kind,
            });
        }
        self.read_u8()
    }
}

pub struct WireWriter {
    buf: Vec<u8>,
}

impl WireWriter {
    #[inline]
    pub fn with_capacity(cap: usize) -> Self {
        Self {
            buf: Vec::with_capacity(cap),
        }
    }

    #[inline]
    pub fn into_vec(self) -> Vec<u8> {
        self.buf
    }

    #[inline]
    pub fn write_header(&mut self, kind: u8, flags: u8) {
        self.buf.extend_from_slice(&WIRE_MAGIC);
        self.buf.extend_from_slice(&WIRE_VERSION.to_le_bytes());
        self.buf.push(kind);
        self.buf.push(flags);
    }

    #[inline]
    pub fn write_u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    #[inline]
    pub fn write_u16(&mut self, v: u16) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    #[inline]
    pub fn write_u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    #[inline]
    pub fn write_u64(&mut self, v: u64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    #[inline]
    pub fn write_u128(&mut self, v: u128) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    #[inline]
    pub fn write_f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_bits().to_le_bytes());
    }

    #[inline]
    pub fn write_address(&mut self, a: &Address) {
        self.buf.extend_from_slice(a.as_slice());
    }

    #[inline]
    pub fn write_b256(&mut self, b: &B256) {
        self.buf.extend_from_slice(b.as_slice());
    }

    #[inline]
    pub fn write_u256(&mut self, v: &U256) {
        self.buf.extend_from_slice(&v.to_be_bytes::<32>());
    }

    #[inline]
    pub fn write_bytes_u32(&mut self, b: &[u8]) {
        self.write_u32(b.len() as u32);
        self.buf.extend_from_slice(b);
    }

    #[inline]
    pub fn write_string_u16(&mut self, s: &str) {
        let bytes = s.as_bytes();
        let capped = bytes.len().min(u16::MAX as usize);
        self.write_u16(capped as u16);
        self.buf.extend_from_slice(&bytes[..capped]);
    }
}

// ---------------------------------------------------------------------------
// Wire Data Structures
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireTargetEnv {
    pub number: u64,
    pub timestamp: u64,
    pub gas_limit: u64,
    pub base_fee_per_gas: u64,
    pub fee_recipient: Address,
    pub prevrandao: Option<B256>,
    pub excess_blob_gas: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireBundleId {
    Hash(B256),
    Text(String),
}

impl WireBundleId {
    #[inline]
    pub fn normalized_string(&self) -> String {
        match self {
            Self::Hash(h) => format!("{h:#x}"),
            Self::Text(s) => s.trim().to_ascii_lowercase(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireAccountOverride {
    pub address: Address,
    pub balance: Option<U256>,
    pub nonce: Option<u64>,
    pub inline_code: Option<Vec<u8>>,
    pub code_bundle_id: Option<WireBundleId>,
    pub state_diff: Vec<(U256, U256)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireFrameDiff {
    pub removed_addrs: Vec<Address>,
    pub removed_slots: Vec<(Address, U256)>,
    pub upserted_overrides: Vec<WireAccountOverride>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireSharedOverrides {
    Full(Vec<WireAccountOverride>),
    Diff(WireFrameDiff),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireCall {
    Inline {
        from: Address,
        to: Address,
        value: U256,
        gas_limit: u64,
        gas_price: Option<u64>,
        data: Bytes,
    },
    Template {
        template_id: u32,
        value_override: Option<U256>,
        gas_limit_override: Option<u64>,
        gas_price: Option<u64>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireEnvelope {
    pub id: Option<String>,
    pub local_overrides: Vec<WireAccountOverride>,
    pub calls: Vec<WireCall>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireRunR2Req {
    pub flags: u8,
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub session_id: u32,
    pub frame_seq: u64,
    pub max_threads: Option<usize>,
    pub deadline_ms_from_now: Option<u64>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub shared_overrides: WireSharedOverrides,
    pub envelopes: Vec<WireEnvelope>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireCallOutcome {
    pub status_ok: bool,
    pub gas_used: u64,
    pub pre_refund_inner_gas_used: Option<u64>,
    pub return_data: Bytes,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMissInfo {
    pub kind: u8,
    pub message: String,
    pub address: Option<Address>,
    pub slot: Option<U256>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireEnvelopeOutcome {
    pub id: Option<String>,
    pub ok: bool,
    pub timed_out: bool,
    pub miss: Option<WireMissInfo>,
    pub evm_error: Option<String>,
    pub calls: Vec<WireCallOutcome>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireRunR2Resp {
    pub flags: u8,
    pub spec_tag: u8,
    pub parent_hash: B256,
    pub witness_hits: u32,
    pub witness_misses: u32,
    pub exec_ms: f64,
    pub missing_code_bundle_ids: Vec<String>,
    pub outcomes: Vec<WireEnvelopeOutcome>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireProbeTemplateDef {
    pub from: Address,
    pub to: Address,
    pub value: U256,
    pub default_gas_limit: u64,
    pub data: Bytes,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireR3aTemplateDef {
    pub patch_offsets16: Vec<u32>,
    pub patch_offsets32: Vec<u32>,
    pub template_calldata: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireR3aAmount {
    U256(U256),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireR3aExplicitCall {
    pub amount: Option<WireR3aAmount>,
    pub value: Option<U256>,
    pub gas_limit: Option<u64>,
    pub gas_price: Option<u64>,
    pub data: Bytes,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireR3aCycleBody {
    TemplateId {
        template_id: u32,
        amounts: Vec<U256>,
    },
    InlineTemplate {
        patch_offsets16: Vec<u32>,
        patch_offsets32: Vec<u32>,
        template_calldata: Vec<u8>,
        amounts: Vec<U256>,
    },
    ExplicitCalls(Vec<WireR3aExplicitCall>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireR3aCycleInput {
    pub id: String,
    pub profit_token: Address,
    pub executor: Address,
    pub owner: Address,
    pub pre_balance_slot: Option<U256>,
    pub gas_limit: u64,
    pub gas_price: Option<u64>,
    pub value: U256,
    pub local_overrides: Vec<WireAccountOverride>,
    pub body: WireR3aCycleBody,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireRunR3aReq {
    pub flags: u8,
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub session_id: u32,
    pub frame_seq: u64,
    pub max_threads: Option<usize>,
    pub deadline_ms_from_now: Option<u64>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub shared_overrides: WireSharedOverrides,
    pub cycles: Vec<WireR3aCycleInput>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireR3aExecFields {
    pub status_ok: bool,
    pub gas_used: u64,
    pub pre_refund_inner_gas_used: Option<u64>,
    pub pre_balance: U256,
    pub post_balance: U256,
    pub gross_profit_negative: bool,
    pub gross_profit_abs: U256,
    pub return_data: Bytes,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireR3aTrialOutcome {
    pub amount: WireR3aAmount,
    pub ok: bool,
    pub timed_out: bool,
    pub miss: Option<WireMissInfo>,
    pub evm_error: Option<String>,
    pub exec: Option<WireR3aExecFields>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireR3aCycleOutcome {
    pub ok: bool,
    pub miss: Option<WireMissInfo>,
    pub trials: Vec<WireR3aTrialOutcome>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireRunR3aResp {
    pub flags: u8,
    pub spec_tag: u8,
    pub parent_hash: B256,
    pub exec_ms: f64,
    pub missing_code_bundle_ids: Vec<String>,
    pub top_miss: Option<WireMissInfo>,
    pub cycles: Vec<WireR3aCycleOutcome>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireBaseAccount {
    pub address: Address,
    pub exists: Option<bool>,
    pub balance: Option<U256>,
    pub nonce: Option<u64>,
    pub code: Option<Vec<u8>>,
    pub reuse_cached_code: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireCodeBundle {
    pub id: WireBundleId,
    pub code: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireApplyBaseBlockReq {
    pub is_reorg: bool,
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub code_bundles: Vec<WireCodeBundle>,
    pub base_accounts: Vec<WireBaseAccount>,
    pub base_storage: Vec<(Address, U256, U256)>,
    pub base_block_hashes: Vec<(u64, B256)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireApplyBaseBlockResp {
    pub spec_tag: u8,
    pub parent_hash: B256,
    pub applied_accounts: u32,
    pub applied_storage: u32,
    pub known_code_bundle_ids: Vec<String>,
    pub cached_code_addresses: Vec<Address>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMergeLearnedPatchReq {
    pub parent_hash: B256,
    pub accounts: Vec<WireBaseAccount>,
    pub storage: Vec<(Address, U256, U256)>,
    pub block_hashes: Vec<(u64, B256)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMergeLearnedPatchResp {
    pub stale_parent: bool,
    pub parent_hash: B256,
    pub applied_accounts: u32,
    pub applied_storage: u32,
    pub cached_code_addresses: Vec<Address>,
}

// ---------------------------------------------------------------------------
// Internal Read / Write Helpers
// ---------------------------------------------------------------------------

fn read_target_env(r: &mut WireReader<'_>) -> WireResult<WireTargetEnv> {
    let number = r.read_u64()?;
    let timestamp = r.read_u64()?;
    let gas_limit = r.read_u64()?;
    let base_fee_per_gas = r.read_u64()?;
    let fee_recipient = r.read_address()?;
    let has_prevrandao = r.read_u8()?;
    let prev_raw = r.read_b256()?;
    let prevrandao = match has_prevrandao {
        0 => None,
        1 => Some(prev_raw),
        tag => {
            return Err(WireError::InvalidEnumTag {
                label: "has_prevrandao",
                tag,
            })
        }
    };
    let excess_blob_gas = r.read_u64()?;
    Ok(WireTargetEnv {
        number,
        timestamp,
        gas_limit,
        base_fee_per_gas,
        fee_recipient,
        prevrandao,
        excess_blob_gas,
    })
}

fn write_target_env(w: &mut WireWriter, env: &WireTargetEnv) {
    w.write_u64(env.number);
    w.write_u64(env.timestamp);
    w.write_u64(env.gas_limit);
    w.write_u64(env.base_fee_per_gas);
    w.write_address(&env.fee_recipient);
    match &env.prevrandao {
        Some(p) => {
            w.write_u8(1);
            w.write_b256(p);
        }
        None => {
            w.write_u8(0);
            w.write_b256(&B256::ZERO);
        }
    }
    w.write_u64(env.excess_blob_gas);
}

fn read_bundle_id(r: &mut WireReader<'_>) -> WireResult<WireBundleId> {
    match r.read_u8()? {
        BUNDLE_ID_TAG_B256 => Ok(WireBundleId::Hash(r.read_b256()?)),
        BUNDLE_ID_TAG_STR => Ok(WireBundleId::Text(r.read_string_u16("bundle_id")?)),
        tag => Err(WireError::InvalidEnumTag {
            label: "bundle_id_tag",
            tag,
        }),
    }
}

fn write_bundle_id(w: &mut WireWriter, id: &WireBundleId) {
    match id {
        WireBundleId::Hash(h) => {
            w.write_u8(BUNDLE_ID_TAG_B256);
            w.write_b256(h);
        }
        WireBundleId::Text(s) => {
            w.write_u8(BUNDLE_ID_TAG_STR);
            w.write_string_u16(s);
        }
    }
}

fn read_account_override(r: &mut WireReader<'_>) -> WireResult<WireAccountOverride> {
    let address = r.read_address()?;
    let mask = r.read_u8()?;
    if (mask & OV_MASK_INLINE_CODE) != 0 && (mask & OV_MASK_CODE_BUNDLE_ID) != 0 {
        return Err(WireError::ConflictingOverrideCode);
    }
    let balance = if (mask & OV_MASK_BALANCE) != 0 {
        Some(r.read_u256()?)
    } else {
        None
    };
    let nonce = if (mask & OV_MASK_NONCE) != 0 {
        Some(r.read_u64()?)
    } else {
        None
    };
    let inline_code = if (mask & OV_MASK_INLINE_CODE) != 0 {
        Some(r.read_vec(MAX_CODE_BYTES, "override_code")?)
    } else {
        None
    };
    let code_bundle_id = if (mask & OV_MASK_CODE_BUNDLE_ID) != 0 {
        Some(read_bundle_id(r)?)
    } else {
        None
    };
    let state_diff = if (mask & OV_MASK_STATE_DIFF) != 0 {
        let n = r.read_count_u32("override_state_diff")?;
        let mut pairs = Vec::with_capacity(n);
        for _ in 0..n {
            let slot = r.read_u256()?;
            let val = r.read_u256()?;
            pairs.push((slot, val));
        }
        pairs
    } else {
        Vec::new()
    };
    Ok(WireAccountOverride {
        address,
        balance,
        nonce,
        inline_code,
        code_bundle_id,
        state_diff,
    })
}

fn write_account_override(w: &mut WireWriter, ov: &WireAccountOverride) {
    w.write_address(&ov.address);
    let mut mask = 0u8;
    if ov.balance.is_some() {
        mask |= OV_MASK_BALANCE;
    }
    if ov.nonce.is_some() {
        mask |= OV_MASK_NONCE;
    }
    if ov.inline_code.is_some() {
        mask |= OV_MASK_INLINE_CODE;
    }
    if ov.code_bundle_id.is_some() {
        mask |= OV_MASK_CODE_BUNDLE_ID;
    }
    if !ov.state_diff.is_empty() {
        mask |= OV_MASK_STATE_DIFF;
    }
    w.write_u8(mask);
    if let Some(b) = &ov.balance {
        w.write_u256(b);
    }
    if let Some(n) = ov.nonce {
        w.write_u64(n);
    }
    if let Some(code) = &ov.inline_code {
        w.write_bytes_u32(code);
    }
    if let Some(bid) = &ov.code_bundle_id {
        write_bundle_id(w, bid);
    }
    if !ov.state_diff.is_empty() {
        w.write_u32(ov.state_diff.len() as u32);
        for (slot, val) in &ov.state_diff {
            w.write_u256(slot);
            w.write_u256(val);
        }
    }
}

fn read_shared_overrides(r: &mut WireReader<'_>, is_diff: bool) -> WireResult<WireSharedOverrides> {
    if is_diff {
        let rm_addr_n = r.read_count_u32("removed_addrs")?;
        let mut removed_addrs = Vec::with_capacity(rm_addr_n);
        for _ in 0..rm_addr_n {
            removed_addrs.push(r.read_address()?);
        }
        let rm_slot_n = r.read_count_u32("removed_slots")?;
        let mut removed_slots = Vec::with_capacity(rm_slot_n);
        for _ in 0..rm_slot_n {
            removed_slots.push((r.read_address()?, r.read_u256()?));
        }
        let up_n = r.read_count_u32("upserted_overrides")?;
        let mut upserted_overrides = Vec::with_capacity(up_n);
        for _ in 0..up_n {
            upserted_overrides.push(read_account_override(r)?);
        }
        Ok(WireSharedOverrides::Diff(WireFrameDiff {
            removed_addrs,
            removed_slots,
            upserted_overrides,
        }))
    } else {
        let n = r.read_count_u32("shared_overrides")?;
        let mut list = Vec::with_capacity(n);
        for _ in 0..n {
            list.push(read_account_override(r)?);
        }
        Ok(WireSharedOverrides::Full(list))
    }
}

fn write_shared_overrides(w: &mut WireWriter, shared: &WireSharedOverrides) {
    match shared {
        WireSharedOverrides::Diff(diff) => {
            w.write_u32(diff.removed_addrs.len() as u32);
            for a in &diff.removed_addrs {
                w.write_address(a);
            }
            w.write_u32(diff.removed_slots.len() as u32);
            for (a, s) in &diff.removed_slots {
                w.write_address(a);
                w.write_u256(s);
            }
            w.write_u32(diff.upserted_overrides.len() as u32);
            for ov in &diff.upserted_overrides {
                write_account_override(w, ov);
            }
        }
        WireSharedOverrides::Full(list) => {
            w.write_u32(list.len() as u32);
            for ov in list {
                write_account_override(w, ov);
            }
        }
    }
}

fn read_base_account(r: &mut WireReader<'_>) -> WireResult<WireBaseAccount> {
    let address = r.read_address()?;
    let mask = r.read_u8()?;
    let exists = if (mask & BASE_ACC_EXISTS_PRESENT) != 0 {
        Some((mask & BASE_ACC_EXISTS_VALUE) != 0)
    } else {
        None
    };
    let balance = if (mask & BASE_ACC_HAS_BALANCE) != 0 {
        Some(r.read_u256()?)
    } else {
        None
    };
    let nonce = if (mask & BASE_ACC_HAS_NONCE) != 0 {
        Some(r.read_u64()?)
    } else {
        None
    };
    let code = if (mask & BASE_ACC_HAS_CODE) != 0 {
        Some(r.read_vec(MAX_CODE_BYTES, "base_account_code")?)
    } else {
        None
    };
    let reuse_cached_code = (mask & BASE_ACC_REUSE_CACHED_CODE) != 0;
    Ok(WireBaseAccount {
        address,
        exists,
        balance,
        nonce,
        code,
        reuse_cached_code,
    })
}

fn write_base_account(w: &mut WireWriter, acc: &WireBaseAccount) {
    w.write_address(&acc.address);
    let mut mask = 0u8;
    if let Some(ex) = acc.exists {
        mask |= BASE_ACC_EXISTS_PRESENT;
        if ex {
            mask |= BASE_ACC_EXISTS_VALUE;
        }
    }
    if acc.balance.is_some() {
        mask |= BASE_ACC_HAS_BALANCE;
    }
    if acc.nonce.is_some() {
        mask |= BASE_ACC_HAS_NONCE;
    }
    if acc.code.is_some() {
        mask |= BASE_ACC_HAS_CODE;
    }
    if acc.reuse_cached_code {
        mask |= BASE_ACC_REUSE_CACHED_CODE;
    }
    w.write_u8(mask);
    if let Some(b) = &acc.balance {
        w.write_u256(b);
    }
    if let Some(n) = acc.nonce {
        w.write_u64(n);
    }
    if let Some(code) = &acc.code {
        w.write_bytes_u32(code);
    }
}

fn read_miss_info(
    r: &mut WireReader<'_>,
    has_addr: bool,
    has_slot: bool,
) -> WireResult<WireMissInfo> {
    let kind = r.read_u8()?;
    if kind > MISS_KIND_BLOCK_HASH {
        return Err(WireError::InvalidEnumTag {
            label: "miss_kind",
            tag: kind,
        });
    }
    let message = r.read_string_u16("cache_miss")?;
    let address = if has_addr { Some(r.read_address()?) } else { None };
    let slot = if has_slot { Some(r.read_u256()?) } else { None };
    Ok(WireMissInfo {
        kind,
        message,
        address,
        slot,
    })
}

fn write_miss_info(w: &mut WireWriter, miss: &WireMissInfo) {
    w.write_u8(miss.kind);
    w.write_string_u16(&miss.message);
    if let Some(a) = &miss.address {
        w.write_address(a);
    }
    if let Some(s) = &miss.slot {
        w.write_u256(s);
    }
}

// ---------------------------------------------------------------------------
// Public Message Encoders & Decoders
// ---------------------------------------------------------------------------

pub fn decode_run_r2_req(buf: &[u8]) -> WireResult<WireRunR2Req> {
    let mut r = WireReader::new(buf)?;
    let flags = r.read_header(MSG_RUN_R2_REQ)?;
    let chain_id = r.read_u64()?;
    let parent_hash = r.read_b256()?;
    let target_env = read_target_env(&mut r)?;
    let session_id = r.read_u32()?;
    let frame_seq = r.read_u64()?;
    let max_threads_raw = r.read_u32()?;
    let max_threads = if max_threads_raw == 0 {
        None
    } else {
        Some(max_threads_raw as usize)
    };
    let deadline_raw = r.read_u32()?;
    let deadline_ms_from_now = if deadline_raw == 0 {
        None
    } else {
        Some(u64::from(deadline_raw))
    };

    let req_bundle_count = r.read_u16()? as usize;
    let mut required_code_bundle_ids = Vec::with_capacity(req_bundle_count);
    for _ in 0..req_bundle_count {
        required_code_bundle_ids.push(read_bundle_id(&mut r)?);
    }

    let shared_overrides = read_shared_overrides(&mut r, (flags & R2_FLAG_FRAME_DIFF) != 0)?;

    let env_count = r.read_count_u32("envelopes")?;
    let mut envelopes = Vec::with_capacity(env_count);
    for _ in 0..env_count {
        let id_str = r.read_string_u16("envelope_id")?;
        let id = if id_str.is_empty() { None } else { Some(id_str) };
        let loc_ov_count = r.read_u16()? as usize;
        let mut local_overrides = Vec::with_capacity(loc_ov_count);
        for _ in 0..loc_ov_count {
            local_overrides.push(read_account_override(&mut r)?);
        }
        let call_count = r.read_u16()? as usize;
        let mut calls = Vec::with_capacity(call_count);
        for _ in 0..call_count {
            match r.read_u8()? {
                CALL_KIND_INLINE => {
                    let from = r.read_address()?;
                    let to = r.read_address()?;
                    let cflags = r.read_u8()?;
                    let value = if (cflags & CALL_FLAG_HAS_VALUE) != 0 {
                        r.read_u256()?
                    } else {
                        U256::ZERO
                    };
                    let gas_limit = r.read_u64()?;
                    let gas_price = if (cflags & CALL_FLAG_HAS_GAS_PRICE) != 0 {
                        Some(r.read_u64()?)
                    } else {
                        None
                    };
                    let data = r.read_bytes(MAX_CALLDATA_BYTES, "call_data")?;
                    calls.push(WireCall::Inline {
                        from,
                        to,
                        value,
                        gas_limit,
                        gas_price,
                        data,
                    });
                }
                CALL_KIND_TEMPLATE => {
                    let template_id = r.read_u32()?;
                    let cflags = r.read_u8()?;
                    let value_override = if (cflags & CALL_FLAG_HAS_VALUE) != 0 {
                        Some(r.read_u256()?)
                    } else {
                        None
                    };
                    let gas_limit_override = if (cflags & CALL_FLAG_HAS_GAS_LIMIT) != 0 {
                        Some(r.read_u64()?)
                    } else {
                        None
                    };
                    let gas_price = if (cflags & CALL_FLAG_HAS_GAS_PRICE) != 0 {
                        Some(r.read_u64()?)
                    } else {
                        None
                    };
                    calls.push(WireCall::Template {
                        template_id,
                        value_override,
                        gas_limit_override,
                        gas_price,
                    });
                }
                tag => {
                    return Err(WireError::InvalidEnumTag {
                        label: "call_kind",
                        tag,
                    })
                }
            }
        }
        envelopes.push(WireEnvelope {
            id,
            local_overrides,
            calls,
        });
    }

    r.finish()?;
    Ok(WireRunR2Req {
        flags,
        chain_id,
        parent_hash,
        target_env,
        session_id,
        frame_seq,
        max_threads,
        deadline_ms_from_now,
        required_code_bundle_ids,
        shared_overrides,
        envelopes,
    })
}

pub fn encode_run_r2_req(req: &WireRunR2Req) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(256 + req.envelopes.len() * 64);
    let mut flags = req.flags;
    match &req.shared_overrides {
        WireSharedOverrides::Diff(_) => flags |= R2_FLAG_FRAME_DIFF,
        WireSharedOverrides::Full(_) => flags &= !R2_FLAG_FRAME_DIFF,
    }
    w.write_header(MSG_RUN_R2_REQ, flags);
    w.write_u64(req.chain_id);
    w.write_b256(&req.parent_hash);
    write_target_env(&mut w, &req.target_env);
    w.write_u32(req.session_id);
    w.write_u64(req.frame_seq);
    w.write_u32(req.max_threads.unwrap_or(0) as u32);
    w.write_u32(req.deadline_ms_from_now.unwrap_or(0).min(u32::MAX as u64) as u32);

    w.write_u16(req.required_code_bundle_ids.len() as u16);
    for bid in &req.required_code_bundle_ids {
        write_bundle_id(&mut w, bid);
    }
    write_shared_overrides(&mut w, &req.shared_overrides);

    w.write_u32(req.envelopes.len() as u32);
    for env in &req.envelopes {
        match &env.id {
            Some(s) => w.write_string_u16(s),
            None => w.write_u16(0),
        }
        w.write_u16(env.local_overrides.len() as u16);
        for ov in &env.local_overrides {
            write_account_override(&mut w, ov);
        }
        w.write_u16(env.calls.len() as u16);
        for call in &env.calls {
            match call {
                WireCall::Inline {
                    from,
                    to,
                    value,
                    gas_limit,
                    gas_price,
                    data,
                } => {
                    w.write_u8(CALL_KIND_INLINE);
                    w.write_address(from);
                    w.write_address(to);
                    let mut cf = 0u8;
                    if !value.is_zero() {
                        cf |= CALL_FLAG_HAS_VALUE;
                    }
                    if gas_price.is_some() {
                        cf |= CALL_FLAG_HAS_GAS_PRICE;
                    }
                    w.write_u8(cf);
                    if !value.is_zero() {
                        w.write_u256(value);
                    }
                    w.write_u64(*gas_limit);
                    if let Some(gp) = gas_price {
                        w.write_u64(*gp);
                    }
                    w.write_bytes_u32(data.as_ref());
                }
                WireCall::Template {
                    template_id,
                    value_override,
                    gas_limit_override,
                    gas_price,
                } => {
                    w.write_u8(CALL_KIND_TEMPLATE);
                    w.write_u32(*template_id);
                    let mut cf = 0u8;
                    if value_override.is_some() {
                        cf |= CALL_FLAG_HAS_VALUE;
                    }
                    if gas_limit_override.is_some() {
                        cf |= CALL_FLAG_HAS_GAS_LIMIT;
                    }
                    if gas_price.is_some() {
                        cf |= CALL_FLAG_HAS_GAS_PRICE;
                    }
                    w.write_u8(cf);
                    if let Some(v) = value_override {
                        w.write_u256(v);
                    }
                    if let Some(gl) = gas_limit_override {
                        w.write_u64(*gl);
                    }
                    if let Some(gp) = gas_price {
                        w.write_u64(*gp);
                    }
                }
            }
        }
    }
    w.into_vec()
}

pub fn encode_run_r2_resp(resp: &WireRunR2Resp) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(128 + resp.outcomes.len() * 128);
    w.write_header(MSG_RUN_R2_RESP, resp.flags);
    w.write_u8(resp.spec_tag);
    w.write_b256(&resp.parent_hash);
    w.write_u32(resp.witness_hits);
    w.write_u32(resp.witness_misses);
    w.write_f64(resp.exec_ms);

    w.write_u16(resp.missing_code_bundle_ids.len() as u16);
    for id in &resp.missing_code_bundle_ids {
        w.write_string_u16(id);
    }

    w.write_u32(resp.outcomes.len() as u32);
    for out in &resp.outcomes {
        let mut f = 0u8;
        if out.ok {
            f |= ENV_OUT_OK;
        }
        if out.timed_out {
            f |= ENV_OUT_TIMED_OUT;
        }
        if let Some(m) = &out.miss {
            f |= ENV_OUT_HAS_CACHE_MISS;
            if m.address.is_some() {
                f |= ENV_OUT_HAS_MISS_ADDR;
            }
            if m.slot.is_some() {
                f |= ENV_OUT_HAS_MISS_SLOT;
            }
        }
        if out.evm_error.is_some() {
            f |= ENV_OUT_HAS_EVM_ERROR;
        }
        if out.id.is_some() {
            f |= ENV_OUT_HAS_ID;
        }
        w.write_u8(f);
        if let Some(id) = &out.id {
            w.write_string_u16(id);
        }
        if let Some(m) = &out.miss {
            write_miss_info(&mut w, m);
        }
        if let Some(err) = &out.evm_error {
            w.write_string_u16(err);
        }
        w.write_u16(out.calls.len() as u16);
        for c in &out.calls {
            let mut cf = 0u8;
            if c.status_ok {
                cf |= CALL_OUT_STATUS_OK;
            }
            if c.pre_refund_inner_gas_used.is_some() {
                cf |= CALL_OUT_HAS_PRE_REFUND;
            }
            if c.error.is_some() {
                cf |= CALL_OUT_HAS_ERROR;
            }
            w.write_u8(cf);
            w.write_u64(c.gas_used);
            if let Some(pr) = c.pre_refund_inner_gas_used {
                w.write_u64(pr);
            }
            w.write_bytes_u32(c.return_data.as_ref());
            if let Some(err) = &c.error {
                w.write_string_u16(err);
            }
        }
    }
    w.into_vec()
}

pub fn decode_run_r2_resp(buf: &[u8]) -> WireResult<WireRunR2Resp> {
    let mut r = WireReader::new(buf)?;
    let flags = r.read_header(MSG_RUN_R2_RESP)?;
    let spec_tag = r.read_u8()?;
    if spec_tag > SPEC_TAG_OSAKA {
        return Err(WireError::InvalidEnumTag {
            label: "spec_tag",
            tag: spec_tag,
        });
    }
    let parent_hash = r.read_b256()?;
    let witness_hits = r.read_u32()?;
    let witness_misses = r.read_u32()?;
    let exec_ms = r.read_f64()?;

    let miss_b_count = r.read_u16()? as usize;
    let mut missing_code_bundle_ids = Vec::with_capacity(miss_b_count);
    for _ in 0..miss_b_count {
        missing_code_bundle_ids.push(r.read_string_u16("missing_bundle")?);
    }

    let out_count = r.read_count_u32("outcomes")?;
    let mut outcomes = Vec::with_capacity(out_count);
    for _ in 0..out_count {
        let f = r.read_u8()?;
        let id = if (f & ENV_OUT_HAS_ID) != 0 {
            Some(r.read_string_u16("outcome_id")?)
        } else {
            None
        };
        let miss = if (f & ENV_OUT_HAS_CACHE_MISS) != 0 {
            Some(read_miss_info(
                &mut r,
                (f & ENV_OUT_HAS_MISS_ADDR) != 0,
                (f & ENV_OUT_HAS_MISS_SLOT) != 0,
            )?)
        } else {
            None
        };
        let evm_error = if (f & ENV_OUT_HAS_EVM_ERROR) != 0 {
            Some(r.read_string_u16("evm_error")?)
        } else {
            None
        };
        let call_count = r.read_u16()? as usize;
        let mut calls = Vec::with_capacity(call_count);
        for _ in 0..call_count {
            let cf = r.read_u8()?;
            let gas_used = r.read_u64()?;
            let pre_refund_inner_gas_used = if (cf & CALL_OUT_HAS_PRE_REFUND) != 0 {
                Some(r.read_u64()?)
            } else {
                None
            };
            let return_data = r.read_bytes(MAX_CALLDATA_BYTES, "return_data")?;
            let error = if (cf & CALL_OUT_HAS_ERROR) != 0 {
                Some(r.read_string_u16("call_error")?)
            } else {
                None
            };
            calls.push(WireCallOutcome {
                status_ok: (cf & CALL_OUT_STATUS_OK) != 0,
                gas_used,
                pre_refund_inner_gas_used,
                return_data,
                error,
            });
        }
        outcomes.push(WireEnvelopeOutcome {
            id,
            ok: (f & ENV_OUT_OK) != 0,
            timed_out: (f & ENV_OUT_TIMED_OUT) != 0,
            miss,
            evm_error,
            calls,
        });
    }
    r.finish()?;
    Ok(WireRunR2Resp {
        flags,
        spec_tag,
        parent_hash,
        witness_hits,
        witness_misses,
        exec_ms,
        missing_code_bundle_ids,
        outcomes,
    })
}

pub fn decode_register_probe_templates_req(buf: &[u8]) -> WireResult<Vec<WireProbeTemplateDef>> {
    let mut r = WireReader::new(buf)?;
    let _flags = r.read_header(MSG_REGISTER_PROBE_TEMPLATE_REQ)?;
    let n = r.read_count_u32("probe_templates")?;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let from = r.read_address()?;
        let to = r.read_address()?;
        let value = r.read_u256()?;
        let default_gas_limit = r.read_u64()?;
        let data = r.read_bytes(MAX_CALLDATA_BYTES, "probe_template_data")?;
        out.push(WireProbeTemplateDef {
            from,
            to,
            value,
            default_gas_limit,
            data,
        });
    }
    r.finish()?;
    Ok(out)
}

pub fn encode_register_probe_templates_req(defs: &[WireProbeTemplateDef]) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(16 + defs.len() * 128);
    w.write_header(MSG_REGISTER_PROBE_TEMPLATE_REQ, 0);
    w.write_u32(defs.len() as u32);
    for d in defs {
        w.write_address(&d.from);
        w.write_address(&d.to);
        w.write_u256(&d.value);
        w.write_u64(d.default_gas_limit);
        w.write_bytes_u32(d.data.as_ref());
    }
    w.into_vec()
}

pub fn decode_register_r3a_templates_req(buf: &[u8]) -> WireResult<Vec<WireR3aTemplateDef>> {
    let mut r = WireReader::new(buf)?;
    let _flags = r.read_header(MSG_REGISTER_R3A_TEMPLATE_REQ)?;
    let n = r.read_count_u32("r3a_templates")?;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let p16_n = r.read_u16()? as usize;
        let mut patch_offsets16 = Vec::with_capacity(p16_n);
        for _ in 0..p16_n {
            patch_offsets16.push(r.read_u32()?);
        }
        let p32_n = r.read_u16()? as usize;
        let mut patch_offsets32 = Vec::with_capacity(p32_n);
        for _ in 0..p32_n {
            patch_offsets32.push(r.read_u32()?);
        }
        let template_calldata = r.read_vec(MAX_CALLDATA_BYTES, "r3a_template_data")?;
        out.push(WireR3aTemplateDef {
            patch_offsets16,
            patch_offsets32,
            template_calldata,
        });
    }
    r.finish()?;
    Ok(out)
}

pub fn encode_register_r3a_templates_req(defs: &[WireR3aTemplateDef]) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(16 + defs.len() * 256);
    w.write_header(MSG_REGISTER_R3A_TEMPLATE_REQ, 0);
    w.write_u32(defs.len() as u32);
    for d in defs {
        w.write_u16(d.patch_offsets16.len() as u16);
        for &o in &d.patch_offsets16 {
            w.write_u32(o);
        }
        w.write_u16(d.patch_offsets32.len() as u16);
        for &o in &d.patch_offsets32 {
            w.write_u32(o);
        }
        w.write_bytes_u32(&d.template_calldata);
    }
    w.into_vec()
}

pub fn decode_run_r3a_req(buf: &[u8]) -> WireResult<WireRunR3aReq> {
    let mut r = WireReader::new(buf)?;
    let flags = r.read_header(MSG_RUN_R3A_REQ)?;
    let chain_id = r.read_u64()?;
    let parent_hash = r.read_b256()?;
    let target_env = read_target_env(&mut r)?;
    let session_id = r.read_u32()?;
    let frame_seq = r.read_u64()?;
    let max_threads_raw = r.read_u32()?;
    let max_threads = if max_threads_raw == 0 {
        None
    } else {
        Some(max_threads_raw as usize)
    };
    let deadline_raw = r.read_u32()?;
    let deadline_ms_from_now = if deadline_raw == 0 {
        None
    } else {
        Some(u64::from(deadline_raw))
    };

    let req_bundle_count = r.read_u16()? as usize;
    let mut required_code_bundle_ids = Vec::with_capacity(req_bundle_count);
    for _ in 0..req_bundle_count {
        required_code_bundle_ids.push(read_bundle_id(&mut r)?);
    }

    let shared_overrides = read_shared_overrides(&mut r, (flags & R3A_FLAG_FRAME_DIFF) != 0)?;

    let cyc_count = r.read_count_u32("r3a_cycles")?;
    let mut cycles = Vec::with_capacity(cyc_count);
    for _ in 0..cyc_count {
        let id = r.read_string_u16("cycle_id")?;
        let profit_token = r.read_address()?;
        let executor = r.read_address()?;
        let owner = r.read_address()?;
        let cf = r.read_u8()?;
        let pre_balance_slot = if (cf & R3A_CYC_HAS_PRE_BALANCE_SLOT) != 0 {
            Some(r.read_u256()?)
        } else {
            None
        };
        let gas_price = if (cf & R3A_CYC_HAS_GAS_PRICE) != 0 {
            Some(r.read_u64()?)
        } else {
            None
        };
        let value = if (cf & R3A_CYC_HAS_VALUE) != 0 {
            r.read_u256()?
        } else {
            U256::ZERO
        };
        let gas_limit = r.read_u64()?;
        let loc_ov_count = r.read_u16()? as usize;
        let mut local_overrides = Vec::with_capacity(loc_ov_count);
        for _ in 0..loc_ov_count {
            local_overrides.push(read_account_override(&mut r)?);
        }

        let body = if (cf & R3A_CYC_EXPLICIT_CALLS) != 0 {
            let call_count = r.read_u16()? as usize;
            let mut calls = Vec::with_capacity(call_count);
            for _ in 0..call_count {
                let ef = r.read_u8()?;
                let amount = if (ef & R3A_EC_HAS_AMOUNT_U256) != 0 {
                    Some(WireR3aAmount::U256(r.read_u256()?))
                } else if (ef & R3A_EC_HAS_AMOUNT_STR) != 0 {
                    Some(WireR3aAmount::Text(r.read_string_u16("ec_amount")?))
                } else {
                    None
                };
                let value = if (ef & R3A_EC_HAS_VALUE) != 0 {
                    Some(r.read_u256()?)
                } else {
                    None
                };
                let gas_limit = if (ef & R3A_EC_HAS_GAS_LIMIT) != 0 {
                    Some(r.read_u64()?)
                } else {
                    None
                };
                let gas_price = if (ef & R3A_EC_HAS_GAS_PRICE) != 0 {
                    Some(r.read_u64()?)
                } else {
                    None
                };
                let data = r.read_bytes(MAX_CALLDATA_BYTES, "ec_data")?;
                calls.push(WireR3aExplicitCall {
                    amount,
                    value,
                    gas_limit,
                    gas_price,
                    data,
                });
            }
            WireR3aCycleBody::ExplicitCalls(calls)
        } else if (cf & R3A_CYC_USES_TEMPLATE_ID) != 0 {
            let template_id = r.read_u32()?;
            let amt_count = r.read_u16()? as usize;
            let mut amounts = Vec::with_capacity(amt_count);
            for _ in 0..amt_count {
                amounts.push(r.read_u256()?);
            }
            WireR3aCycleBody::TemplateId {
                template_id,
                amounts,
            }
        } else {
            let p16_n = r.read_u16()? as usize;
            let mut patch_offsets16 = Vec::with_capacity(p16_n);
            for _ in 0..p16_n {
                patch_offsets16.push(r.read_u32()?);
            }
            let p32_n = r.read_u16()? as usize;
            let mut patch_offsets32 = Vec::with_capacity(p32_n);
            for _ in 0..p32_n {
                patch_offsets32.push(r.read_u32()?);
            }
            let template_calldata = r.read_vec(MAX_CALLDATA_BYTES, "r3a_inline_template")?;
            let amt_count = r.read_u16()? as usize;
            let mut amounts = Vec::with_capacity(amt_count);
            for _ in 0..amt_count {
                amounts.push(r.read_u256()?);
            }
            WireR3aCycleBody::InlineTemplate {
                patch_offsets16,
                patch_offsets32,
                template_calldata,
                amounts,
            }
        };

        cycles.push(WireR3aCycleInput {
            id,
            profit_token,
            executor,
            owner,
            pre_balance_slot,
            gas_limit,
            gas_price,
            value,
            local_overrides,
            body,
        });
    }

    r.finish()?;
    Ok(WireRunR3aReq {
        flags,
        chain_id,
        parent_hash,
        target_env,
        session_id,
        frame_seq,
        max_threads,
        deadline_ms_from_now,
        required_code_bundle_ids,
        shared_overrides,
        cycles,
    })
}

pub fn encode_run_r3a_req(req: &WireRunR3aReq) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(256 + req.cycles.len() * 192);
    let mut flags = req.flags;
    match &req.shared_overrides {
        WireSharedOverrides::Diff(_) => flags |= R3A_FLAG_FRAME_DIFF,
        WireSharedOverrides::Full(_) => flags &= !R3A_FLAG_FRAME_DIFF,
    }
    w.write_header(MSG_RUN_R3A_REQ, flags);
    w.write_u64(req.chain_id);
    w.write_b256(&req.parent_hash);
    write_target_env(&mut w, &req.target_env);
    w.write_u32(req.session_id);
    w.write_u64(req.frame_seq);
    w.write_u32(req.max_threads.unwrap_or(0) as u32);
    w.write_u32(req.deadline_ms_from_now.unwrap_or(0).min(u32::MAX as u64) as u32);

    w.write_u16(req.required_code_bundle_ids.len() as u16);
    for bid in &req.required_code_bundle_ids {
        write_bundle_id(&mut w, bid);
    }
    write_shared_overrides(&mut w, &req.shared_overrides);

    w.write_u32(req.cycles.len() as u32);
    for cyc in &req.cycles {
        w.write_string_u16(&cyc.id);
        w.write_address(&cyc.profit_token);
        w.write_address(&cyc.executor);
        w.write_address(&cyc.owner);
        let mut cf = 0u8;
        if cyc.pre_balance_slot.is_some() {
            cf |= R3A_CYC_HAS_PRE_BALANCE_SLOT;
        }
        if cyc.gas_price.is_some() {
            cf |= R3A_CYC_HAS_GAS_PRICE;
        }
        if !cyc.value.is_zero() {
            cf |= R3A_CYC_HAS_VALUE;
        }
        match &cyc.body {
            WireR3aCycleBody::ExplicitCalls(_) => cf |= R3A_CYC_EXPLICIT_CALLS,
            WireR3aCycleBody::TemplateId { .. } => cf |= R3A_CYC_USES_TEMPLATE_ID,
            WireR3aCycleBody::InlineTemplate { .. } => {}
        }
        w.write_u8(cf);
        if let Some(s) = &cyc.pre_balance_slot {
            w.write_u256(s);
        }
        if let Some(gp) = cyc.gas_price {
            w.write_u64(gp);
        }
        if !cyc.value.is_zero() {
            w.write_u256(&cyc.value);
        }
        w.write_u64(cyc.gas_limit);
        w.write_u16(cyc.local_overrides.len() as u16);
        for ov in &cyc.local_overrides {
            write_account_override(&mut w, ov);
        }
        match &cyc.body {
            WireR3aCycleBody::ExplicitCalls(calls) => {
                w.write_u16(calls.len() as u16);
                for c in calls {
                    let mut ef = 0u8;
                    match &c.amount {
                        Some(WireR3aAmount::U256(_)) => ef |= R3A_EC_HAS_AMOUNT_U256,
                        Some(WireR3aAmount::Text(_)) => ef |= R3A_EC_HAS_AMOUNT_STR,
                        None => {}
                    }
                    if c.value.is_some() {
                        ef |= R3A_EC_HAS_VALUE;
                    }
                    if c.gas_limit.is_some() {
                        ef |= R3A_EC_HAS_GAS_LIMIT;
                    }
                    if c.gas_price.is_some() {
                        ef |= R3A_EC_HAS_GAS_PRICE;
                    }
                    w.write_u8(ef);
                    match &c.amount {
                        Some(WireR3aAmount::U256(a)) => w.write_u256(a),
                        Some(WireR3aAmount::Text(s)) => w.write_string_u16(s),
                        None => {}
                    }
                    if let Some(v) = &c.value {
                        w.write_u256(v);
                    }
                    if let Some(gl) = c.gas_limit {
                        w.write_u64(gl);
                    }
                    if let Some(gp) = c.gas_price {
                        w.write_u64(gp);
                    }
                    w.write_bytes_u32(c.data.as_ref());
                }
            }
            WireR3aCycleBody::TemplateId {
                template_id,
                amounts,
            } => {
                w.write_u32(*template_id);
                w.write_u16(amounts.len() as u16);
                for a in amounts {
                    w.write_u256(a);
                }
            }
            WireR3aCycleBody::InlineTemplate {
                patch_offsets16,
                patch_offsets32,
                template_calldata,
                amounts,
            } => {
                w.write_u16(patch_offsets16.len() as u16);
                for &o in patch_offsets16 {
                    w.write_u32(o);
                }
                w.write_u16(patch_offsets32.len() as u16);
                for &o in patch_offsets32 {
                    w.write_u32(o);
                }
                w.write_bytes_u32(template_calldata);
                w.write_u16(amounts.len() as u16);
                for a in amounts {
                    w.write_u256(a);
                }
            }
        }
    }
    w.into_vec()
}

pub fn encode_run_r3a_resp(resp: &WireRunR3aResp) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(128 + resp.cycles.len() * 256);
    let mut flags = resp.flags;
    if resp.top_miss.is_some() {
        flags |= R3A_RESP_FLAG_HAS_TOP_MISS;
    } else {
        flags &= !R3A_RESP_FLAG_HAS_TOP_MISS;
    }
    w.write_header(MSG_RUN_R3A_RESP, flags);
    w.write_u8(resp.spec_tag);
    w.write_b256(&resp.parent_hash);
    w.write_f64(resp.exec_ms);
    w.write_u16(resp.missing_code_bundle_ids.len() as u16);
    for id in &resp.missing_code_bundle_ids {
        w.write_string_u16(id);
    }
    if let Some(m) = &resp.top_miss {
        let mut mf = 0u8;
        if m.address.is_some() {
            mf |= 1;
        }
        if m.slot.is_some() {
            mf |= 2;
        }
        w.write_u8(mf);
        write_miss_info(&mut w, m);
    }

    w.write_u32(resp.cycles.len() as u32);
    for cyc in &resp.cycles {
        let mut cf = 0u8;
        if cyc.ok {
            cf |= R3A_CYC_OUT_OK;
        }
        if let Some(m) = &cyc.miss {
            cf |= R3A_CYC_OUT_HAS_MISS;
            if m.address.is_some() {
                cf |= R3A_CYC_OUT_HAS_MISS_ADDR;
            }
            if m.slot.is_some() {
                cf |= R3A_CYC_OUT_HAS_MISS_SLOT;
            }
        }
        w.write_u8(cf);
        if let Some(m) = &cyc.miss {
            write_miss_info(&mut w, m);
        }
        w.write_u16(cyc.trials.len() as u16);
        for t in &cyc.trials {
            let mut tf = 0u16;
            if t.ok {
                tf |= R3A_TRIAL_OK;
            }
            if t.timed_out {
                tf |= R3A_TRIAL_TIMED_OUT;
            }
            if let Some(m) = &t.miss {
                tf |= R3A_TRIAL_HAS_CACHE_MISS;
                if m.address.is_some() {
                    tf |= R3A_TRIAL_HAS_MISS_ADDR;
                }
                if m.slot.is_some() {
                    tf |= R3A_TRIAL_HAS_MISS_SLOT;
                }
            }
            if t.evm_error.is_some() {
                tf |= R3A_TRIAL_HAS_EVM_ERROR;
            }
            if let Some(ex) = &t.exec {
                tf |= R3A_TRIAL_HAS_EXEC_RESULT;
                if ex.status_ok {
                    tf |= R3A_TRIAL_STATUS_OK;
                }
                if ex.gross_profit_negative {
                    tf |= R3A_TRIAL_GROSS_NEG;
                }
                if ex.error.is_some() {
                    tf |= R3A_TRIAL_HAS_ERROR;
                }
                if ex.pre_refund_inner_gas_used.is_some() {
                    tf |= R3A_TRIAL_HAS_PRE_REFUND;
                }
            }
            if matches!(t.amount, WireR3aAmount::Text(_)) {
                tf |= R3A_TRIAL_AMOUNT_IS_STR;
            }
            w.write_u16(tf);
            match &t.amount {
                WireR3aAmount::U256(a) => w.write_u256(a),
                WireR3aAmount::Text(s) => w.write_string_u16(s),
            }
            if let Some(m) = &t.miss {
                write_miss_info(&mut w, m);
            }
            if let Some(err) = &t.evm_error {
                w.write_string_u16(err);
            }
            if let Some(ex) = &t.exec {
                w.write_u64(ex.gas_used);
                if let Some(pr) = ex.pre_refund_inner_gas_used {
                    w.write_u64(pr);
                }
                w.write_u256(&ex.pre_balance);
                w.write_u256(&ex.post_balance);
                w.write_u256(&ex.gross_profit_abs);
                w.write_bytes_u32(ex.return_data.as_ref());
                if let Some(err) = &ex.error {
                    w.write_string_u16(err);
                }
            }
        }
    }
    w.into_vec()
}

pub fn decode_run_r3a_resp(buf: &[u8]) -> WireResult<WireRunR3aResp> {
    let mut r = WireReader::new(buf)?;
    let flags = r.read_header(MSG_RUN_R3A_RESP)?;
    let spec_tag = r.read_u8()?;
    if spec_tag > SPEC_TAG_OSAKA {
        return Err(WireError::InvalidEnumTag {
            label: "spec_tag",
            tag: spec_tag,
        });
    }
    let parent_hash = r.read_b256()?;
    let exec_ms = r.read_f64()?;
    let miss_b_count = r.read_u16()? as usize;
    let mut missing_code_bundle_ids = Vec::with_capacity(miss_b_count);
    for _ in 0..miss_b_count {
        missing_code_bundle_ids.push(r.read_string_u16("missing_bundle")?);
    }
    let top_miss = if (flags & R3A_RESP_FLAG_HAS_TOP_MISS) != 0 {
        let mf = r.read_u8()?;
        Some(read_miss_info(&mut r, (mf & 1) != 0, (mf & 2) != 0)?)
    } else {
        None
    };

    let cyc_count = r.read_count_u32("r3a_cycle_outcomes")?;
    let mut cycles = Vec::with_capacity(cyc_count);
    for _ in 0..cyc_count {
        let cf = r.read_u8()?;
        let miss = if (cf & R3A_CYC_OUT_HAS_MISS) != 0 {
            Some(read_miss_info(
                &mut r,
                (cf & R3A_CYC_OUT_HAS_MISS_ADDR) != 0,
                (cf & R3A_CYC_OUT_HAS_MISS_SLOT) != 0,
            )?)
        } else {
            None
        };
        let t_count = r.read_u16()? as usize;
        let mut trials = Vec::with_capacity(t_count);
        for _ in 0..t_count {
            let tf = r.read_u16()?;
            let amount = if (tf & R3A_TRIAL_AMOUNT_IS_STR) != 0 {
                WireR3aAmount::Text(r.read_string_u16("trial_amount")?)
            } else {
                WireR3aAmount::U256(r.read_u256()?)
            };
            let t_miss = if (tf & R3A_TRIAL_HAS_CACHE_MISS) != 0 {
                Some(read_miss_info(
                    &mut r,
                    (tf & R3A_TRIAL_HAS_MISS_ADDR) != 0,
                    (tf & R3A_TRIAL_HAS_MISS_SLOT) != 0,
                )?)
            } else {
                None
            };
            let evm_error = if (tf & R3A_TRIAL_HAS_EVM_ERROR) != 0 {
                Some(r.read_string_u16("trial_evm_error")?)
            } else {
                None
            };
            let exec = if (tf & R3A_TRIAL_HAS_EXEC_RESULT) != 0 {
                let gas_used = r.read_u64()?;
                let pre_refund_inner_gas_used = if (tf & R3A_TRIAL_HAS_PRE_REFUND) != 0 {
                    Some(r.read_u64()?)
                } else {
                    None
                };
                let pre_balance = r.read_u256()?;
                let post_balance = r.read_u256()?;
                let gross_profit_abs = r.read_u256()?;
                let return_data = r.read_bytes(MAX_CALLDATA_BYTES, "trial_return_data")?;
                let error = if (tf & R3A_TRIAL_HAS_ERROR) != 0 {
                    Some(r.read_string_u16("trial_error")?)
                } else {
                    None
                };
                Some(WireR3aExecFields {
                    status_ok: (tf & R3A_TRIAL_STATUS_OK) != 0,
                    gas_used,
                    pre_refund_inner_gas_used,
                    pre_balance,
                    post_balance,
                    gross_profit_negative: (tf & R3A_TRIAL_GROSS_NEG) != 0,
                    gross_profit_abs,
                    return_data,
                    error,
                })
            } else {
                None
            };
            trials.push(WireR3aTrialOutcome {
                amount,
                ok: (tf & R3A_TRIAL_OK) != 0,
                timed_out: (tf & R3A_TRIAL_TIMED_OUT) != 0,
                miss: t_miss,
                evm_error,
                exec,
            });
        }
        cycles.push(WireR3aCycleOutcome {
            ok: (cf & R3A_CYC_OUT_OK) != 0,
            miss,
            trials,
        });
    }
    r.finish()?;
    Ok(WireRunR3aResp {
        flags,
        spec_tag,
        parent_hash,
        exec_ms,
        missing_code_bundle_ids,
        top_miss,
        cycles,
    })
}

pub fn decode_apply_base_block_req(buf: &[u8]) -> WireResult<WireApplyBaseBlockReq> {
    let mut r = WireReader::new(buf)?;
    let flags = r.read_header(MSG_APPLY_BASE_BLOCK_REQ)?;
    let chain_id = r.read_u64()?;
    let parent_hash = r.read_b256()?;
    let target_env = read_target_env(&mut r)?;

    let b_count = r.read_count_u32("code_bundles")?;
    let mut code_bundles = Vec::with_capacity(b_count);
    for _ in 0..b_count {
        let id = read_bundle_id(&mut r)?;
        let code = r.read_vec(MAX_CODE_BYTES, "bundle_code")?;
        code_bundles.push(WireCodeBundle { id, code });
    }

    let acc_count = r.read_count_u32("base_accounts")?;
    let mut base_accounts = Vec::with_capacity(acc_count);
    for _ in 0..acc_count {
        base_accounts.push(read_base_account(&mut r)?);
    }

    let st_count = r.read_count_u32("base_storage")?;
    let mut base_storage = Vec::with_capacity(st_count);
    for _ in 0..st_count {
        base_storage.push((r.read_address()?, r.read_u256()?, r.read_u256()?));
    }

    let bh_count = r.read_count_u32("base_block_hashes")?;
    let mut base_block_hashes = Vec::with_capacity(bh_count);
    for _ in 0..bh_count {
        base_block_hashes.push((r.read_u64()?, r.read_b256()?));
    }

    r.finish()?;
    Ok(WireApplyBaseBlockReq {
        is_reorg: (flags & BASE_FLAG_IS_REORG) != 0,
        chain_id,
        parent_hash,
        target_env,
        code_bundles,
        base_accounts,
        base_storage,
        base_block_hashes,
    })
}

pub fn encode_apply_base_block_req(req: &WireApplyBaseBlockReq) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(
        256 + req.base_accounts.len() * 64 + req.base_storage.len() * 84,
    );
    let flags = if req.is_reorg { BASE_FLAG_IS_REORG } else { 0 };
    w.write_header(MSG_APPLY_BASE_BLOCK_REQ, flags);
    w.write_u64(req.chain_id);
    w.write_b256(&req.parent_hash);
    write_target_env(&mut w, &req.target_env);

    w.write_u32(req.code_bundles.len() as u32);
    for b in &req.code_bundles {
        write_bundle_id(&mut w, &b.id);
        w.write_bytes_u32(&b.code);
    }
    w.write_u32(req.base_accounts.len() as u32);
    for a in &req.base_accounts {
        write_base_account(&mut w, a);
    }
    w.write_u32(req.base_storage.len() as u32);
    for (addr, slot, val) in &req.base_storage {
        w.write_address(addr);
        w.write_u256(slot);
        w.write_u256(val);
    }
    w.write_u32(req.base_block_hashes.len() as u32);
    for (num, h) in &req.base_block_hashes {
        w.write_u64(*num);
        w.write_b256(h);
    }
    w.into_vec()
}

pub fn encode_apply_base_block_resp(resp: &WireApplyBaseBlockResp) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(
        64 + resp.known_code_bundle_ids.len() * 68 + resp.cached_code_addresses.len() * 20,
    );
    w.write_header(MSG_APPLY_BASE_BLOCK_RESP, 0);
    w.write_u8(resp.spec_tag);
    w.write_b256(&resp.parent_hash);
    w.write_u32(resp.applied_accounts);
    w.write_u32(resp.applied_storage);
    w.write_u32(resp.known_code_bundle_ids.len() as u32);
    for id in &resp.known_code_bundle_ids {
        w.write_string_u16(id);
    }
    w.write_u32(resp.cached_code_addresses.len() as u32);
    for a in &resp.cached_code_addresses {
        w.write_address(a);
    }
    w.into_vec()
}

pub fn decode_apply_base_block_resp(buf: &[u8]) -> WireResult<WireApplyBaseBlockResp> {
    let mut r = WireReader::new(buf)?;
    let _flags = r.read_header(MSG_APPLY_BASE_BLOCK_RESP)?;
    let spec_tag = r.read_u8()?;
    let parent_hash = r.read_b256()?;
    let applied_accounts = r.read_u32()?;
    let applied_storage = r.read_u32()?;
    let kb_count = r.read_count_u32("known_bundle_ids")?;
    let mut known_code_bundle_ids = Vec::with_capacity(kb_count);
    for _ in 0..kb_count {
        known_code_bundle_ids.push(r.read_string_u16("known_bundle_id")?);
    }
    let ca_count = r.read_count_u32("cached_code_addresses")?;
    let mut cached_code_addresses = Vec::with_capacity(ca_count);
    for _ in 0..ca_count {
        cached_code_addresses.push(r.read_address()?);
    }
    r.finish()?;
    Ok(WireApplyBaseBlockResp {
        spec_tag,
        parent_hash,
        applied_accounts,
        applied_storage,
        known_code_bundle_ids,
        cached_code_addresses,
    })
}

pub fn decode_merge_learned_patch_req(buf: &[u8]) -> WireResult<WireMergeLearnedPatchReq> {
    let mut r = WireReader::new(buf)?;
    let _flags = r.read_header(MSG_MERGE_LEARNED_PATCH_REQ)?;
    let parent_hash = r.read_b256()?;
    let acc_count = r.read_count_u32("patch_accounts")?;
    let mut accounts = Vec::with_capacity(acc_count);
    for _ in 0..acc_count {
        accounts.push(read_base_account(&mut r)?);
    }
    let st_count = r.read_count_u32("patch_storage")?;
    let mut storage = Vec::with_capacity(st_count);
    for _ in 0..st_count {
        storage.push((r.read_address()?, r.read_u256()?, r.read_u256()?));
    }
    let bh_count = r.read_count_u32("patch_block_hashes")?;
    let mut block_hashes = Vec::with_capacity(bh_count);
    for _ in 0..bh_count {
        block_hashes.push((r.read_u64()?, r.read_b256()?));
    }
    r.finish()?;
    Ok(WireMergeLearnedPatchReq {
        parent_hash,
        accounts,
        storage,
        block_hashes,
    })
}

pub fn encode_merge_learned_patch_req(req: &WireMergeLearnedPatchReq) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(
        64 + req.accounts.len() * 64 + req.storage.len() * 84,
    );
    w.write_header(MSG_MERGE_LEARNED_PATCH_REQ, 0);
    w.write_b256(&req.parent_hash);
    w.write_u32(req.accounts.len() as u32);
    for a in &req.accounts {
        write_base_account(&mut w, a);
    }
    w.write_u32(req.storage.len() as u32);
    for (addr, slot, val) in &req.storage {
        w.write_address(addr);
        w.write_u256(slot);
        w.write_u256(val);
    }
    w.write_u32(req.block_hashes.len() as u32);
    for (num, h) in &req.block_hashes {
        w.write_u64(*num);
        w.write_b256(h);
    }
    w.into_vec()
}

pub fn encode_merge_learned_patch_resp(resp: &WireMergeLearnedPatchResp) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(64 + resp.cached_code_addresses.len() * 20);
    let flags = if resp.stale_parent {
        PATCH_RESP_FLAG_STALE_PARENT
    } else {
        0
    };
    w.write_header(MSG_MERGE_LEARNED_PATCH_RESP, flags);
    w.write_b256(&resp.parent_hash);
    w.write_u32(resp.applied_accounts);
    w.write_u32(resp.applied_storage);
    w.write_u32(resp.cached_code_addresses.len() as u32);
    for a in &resp.cached_code_addresses {
        w.write_address(a);
    }
    w.into_vec()
}

pub fn decode_merge_learned_patch_resp(buf: &[u8]) -> WireResult<WireMergeLearnedPatchResp> {
    let mut r = WireReader::new(buf)?;
    let flags = r.read_header(MSG_MERGE_LEARNED_PATCH_RESP)?;
    let parent_hash = r.read_b256()?;
    let applied_accounts = r.read_u32()?;
    let applied_storage = r.read_u32()?;
    let ca_count = r.read_count_u32("cached_code_addresses")?;
    let mut cached_code_addresses = Vec::with_capacity(ca_count);
    for _ in 0..ca_count {
        cached_code_addresses.push(r.read_address()?);
    }
    r.finish()?;
    Ok(WireMergeLearnedPatchResp {
        stale_parent: (flags & PATCH_RESP_FLAG_STALE_PARENT) != 0,
        parent_hash,
        applied_accounts,
        applied_storage,
        cached_code_addresses,
    })
}

// ---------------------------------------------------------------------------
// Phase 2 MdbxRevmEngine Binary Wire Types & Codecs (Message Types 11..16)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxAccountOverride {
    pub address: Address,
    pub balance: Option<U256>,
    pub nonce: Option<u64>,
    pub inline_code: Option<Vec<u8>>,
    pub code_bundle_id: Option<WireBundleId>,
    pub state_clear: bool,
    pub state_diff: Vec<(U256, U256)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxDirtyEdgeInput {
    pub id: Option<String>,
    pub from: Address,
    pub to: Address,
    pub data: Bytes,
    pub value: U256,
    pub gas_limit: u64,
    pub gas_price: Option<u64>,
    pub recorder: Option<Address>,
    pub recorder_code_bundle_id: Option<WireBundleId>,
    pub extra_overrides: Vec<WireMdbxAccountOverride>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxDirtyEdgeReq {
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub blob_base_fee: Option<u128>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub shared_state_overrides: Vec<WireMdbxAccountOverride>,
    pub default_recorder_code_bundle_id: Option<WireBundleId>,
    pub harness_addresses: Vec<Address>,
    pub edges: Vec<WireMdbxDirtyEdgeInput>,
    pub max_threads: Option<usize>,
    pub deadline_ms_from_now: Option<u64>,
    pub skip_witness: bool,
    pub touched_accounts_aware: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxDirtyEdgeOutcome {
    pub id: Option<String>,
    pub ok: bool,
    pub status_ok: bool,
    pub gas_used: u64,
    pub return_data: Bytes,
    pub error: Option<String>,
    pub witnessed_slots: Vec<(Address, B256)>,
    pub touched_accounts: Vec<Address>,
    pub unwitnessed_account_read: bool,
    pub revert_witness_eligible: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireMdbxDirtyEdgeResp {
    pub ok: bool,
    pub stale_tip: bool,
    pub state_masking_active: bool,
    pub fallback_reason: Option<String>,
    pub missing_code_bundle_ids: Vec<String>,
    pub threads_used: u32,
    pub results: Vec<WireMdbxDirtyEdgeOutcome>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR2CallInput {
    pub from: Address,
    pub to: Address,
    pub data: Bytes,
    pub value: U256,
    pub gas_limit: u64,
    pub gas_price: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR2EnvelopeInput {
    pub id: Option<String>,
    pub state_overrides: Vec<WireMdbxAccountOverride>,
    pub calls: Vec<WireMdbxR2CallInput>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR2Req {
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub blob_base_fee: Option<u128>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub shared_state_overrides: Vec<WireMdbxAccountOverride>,
    pub envelopes: Vec<WireMdbxR2EnvelopeInput>,
    pub max_threads: Option<usize>,
    pub deadline_ms_from_now: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR2EnvelopeOutcome {
    pub id: Option<String>,
    pub ok: bool,
    pub timed_out: bool,
    pub evm_error: Option<String>,
    pub calls: Vec<WireCallOutcome>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireMdbxR2Resp {
    pub ok: bool,
    pub stale_tip: bool,
    pub state_masking_active: bool,
    pub fallback_reason: Option<String>,
    pub missing_code_bundle_ids: Vec<String>,
    pub outcomes: Vec<WireMdbxR2EnvelopeOutcome>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR3aTwoStageConfig {
    pub enabled: bool,
    pub weth_address: Address,
    pub min_net_profit_wei: Option<U256>,
    pub fine_top_k: Option<u16>,
    pub fine_count: Option<u16>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum WireMdbxR3aPrunedStage {
    StageA = 1,
    StageBEv = 2,
    StageBTopk = 3,
}

impl WireMdbxR3aPrunedStage {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::StageA => "stage_a",
            Self::StageBEv => "stage_b_ev",
            Self::StageBTopk => "stage_b_topk",
        }
    }

    pub fn from_tag(tag: u8) -> Option<Self> {
        match tag {
            1 => Some(Self::StageA),
            2 => Some(Self::StageBEv),
            3 => Some(Self::StageBTopk),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR3aBestSummary {
    pub best_amount: U256,
    pub best_gross_negative: bool,
    pub best_gross_abs: U256,
    pub best_gas_used: u64,
    pub best_pre_balance: U256,
    pub best_post_balance: U256,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WireMdbxR3aTwoStageSummary {
    pub pruned_stage: Option<WireMdbxR3aPrunedStage>,
    pub best: Option<WireMdbxR3aBestSummary>,
    pub fine_probes: Vec<U256>,
    pub x_vertex: Option<U256>,
    pub trials_run: Option<u32>,
}

impl WireMdbxR3aTwoStageSummary {
    pub fn is_non_empty(&self) -> bool {
        self.pruned_stage.is_some()
            || self.best.is_some()
            || !self.fine_probes.is_empty()
            || self.x_vertex.is_some()
            || self.trials_run.is_some()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireMdbxR3aCycleBody {
    Empty,
    ExplicitCalls(Vec<WireR3aExplicitCall>),
    InlineTemplate {
        patch_offsets16: Vec<u32>,
        patch_offsets32: Vec<u32>,
        min_return_offsets32: Vec<u32>,
        template_calldata: Vec<u8>,
        amounts: Vec<U256>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR3aCycleInput {
    pub id: Option<String>,
    pub profit_token: Address,
    pub executor: Address,
    pub owner: Address,
    pub pre_balance_slot: Option<U256>,
    pub gas_limit: u64,
    pub gas_price: Option<u64>,
    pub value: U256,
    pub max_amount_in: Option<U256>,
    pub state_overrides: Vec<WireMdbxAccountOverride>,
    /// In-memory-only conflict resource keys for lossless conflict-aware R3a fine selection.
    /// Intentionally NOT serialized in binary MSG 15 (preserves 100% wire compatibility).
    pub conflict_resources: Vec<String>,
    pub body: WireMdbxR3aCycleBody,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR3aReq {
    pub chain_id: u64,
    pub parent_hash: B256,
    pub target_env: WireTargetEnv,
    pub blob_base_fee: Option<u128>,
    pub required_code_bundle_ids: Vec<WireBundleId>,
    pub state_overrides: Vec<WireMdbxAccountOverride>,
    pub cycles: Vec<WireMdbxR3aCycleInput>,
    pub max_threads: Option<usize>,
    pub deadline_ms_from_now: Option<u64>,
    pub two_stage: Option<WireMdbxR3aTwoStageConfig>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR3aTrialOutcome {
    pub amount: WireR3aAmount,
    pub ok: bool,
    pub timed_out: bool,
    pub not_run: bool,
    pub evm_error: Option<String>,
    pub exec: Option<WireR3aExecFields>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireMdbxR3aCycleOutcome {
    pub id: Option<String>,
    pub ok: bool,
    pub trials: Vec<WireMdbxR3aTrialOutcome>,
    pub two_stage: Option<WireMdbxR3aTwoStageSummary>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct WireMdbxR3aResp {
    pub ok: bool,
    pub stale_tip: bool,
    pub state_masking_active: bool,
    pub fallback_reason: Option<String>,
    pub missing_code_bundle_ids: Vec<String>,
    pub cycles: Vec<WireMdbxR3aCycleOutcome>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
}

#[inline]
fn bounded_cap(count: usize, rem: usize, min_elem_bytes: usize) -> usize {
    let max_fit = if min_elem_bytes == 0 {
        count
    } else {
        rem / min_elem_bytes
    };
    count.min(max_fit).min(4096)
}

fn read_mdbx_account_override(r: &mut WireReader<'_>) -> WireResult<WireMdbxAccountOverride> {
    let address = r.read_address()?;
    let mask = r.read_u8()?;
    if (mask & !0x3f) != 0 {
        return Err(WireError::InvalidEnumTag {
            label: "mdbx_override_mask",
            tag: mask,
        });
    }
    if (mask & OV_MASK_INLINE_CODE) != 0 && (mask & OV_MASK_CODE_BUNDLE_ID) != 0 {
        return Err(WireError::ConflictingOverrideCode);
    }
    let balance = if (mask & OV_MASK_BALANCE) != 0 {
        Some(r.read_u256()?)
    } else {
        None
    };
    let nonce = if (mask & OV_MASK_NONCE) != 0 {
        Some(r.read_u64()?)
    } else {
        None
    };
    let inline_code = if (mask & OV_MASK_INLINE_CODE) != 0 {
        Some(r.read_vec(MAX_CODE_BYTES, "mdbx_override_code")?)
    } else {
        None
    };
    let code_bundle_id = if (mask & OV_MASK_CODE_BUNDLE_ID) != 0 {
        Some(read_bundle_id(r)?)
    } else {
        None
    };
    let state_diff = if (mask & OV_MASK_STATE_DIFF) != 0 {
        let n = r.read_count_u32("mdbx_override_state_diff")?;
        let mut pairs = Vec::with_capacity(bounded_cap(n, r.remaining(), 64));
        for _ in 0..n {
            let slot = r.read_u256()?;
            let val = r.read_u256()?;
            pairs.push((slot, val));
        }
        pairs
    } else {
        Vec::new()
    };
    Ok(WireMdbxAccountOverride {
        address,
        balance,
        nonce,
        inline_code,
        code_bundle_id,
        state_clear: (mask & OV_MASK_STATE_CLEAR) != 0,
        state_diff,
    })
}

fn write_mdbx_account_override(w: &mut WireWriter, ov: &WireMdbxAccountOverride) {
    w.write_address(&ov.address);
    let mut mask = 0u8;
    if ov.balance.is_some() {
        mask |= OV_MASK_BALANCE;
    }
    if ov.nonce.is_some() {
        mask |= OV_MASK_NONCE;
    }
    if ov.code_bundle_id.is_some() {
        mask |= OV_MASK_CODE_BUNDLE_ID;
    } else if ov.inline_code.is_some() {
        mask |= OV_MASK_INLINE_CODE;
    }
    if !ov.state_diff.is_empty() {
        mask |= OV_MASK_STATE_DIFF;
    }
    if ov.state_clear {
        mask |= OV_MASK_STATE_CLEAR;
    }
    w.write_u8(mask);
    if let Some(b) = &ov.balance {
        w.write_u256(b);
    }
    if let Some(n) = ov.nonce {
        w.write_u64(n);
    }
    if let Some(bid) = &ov.code_bundle_id {
        write_bundle_id(w, bid);
    } else if let Some(code) = &ov.inline_code {
        w.write_bytes_u32(code);
    }
    if !ov.state_diff.is_empty() {
        w.write_u32(ov.state_diff.len() as u32);
        for (slot, val) in &ov.state_diff {
            w.write_u256(slot);
            w.write_u256(val);
        }
    }
}

pub fn encode_mdbx_dirty_edge_req(req: &WireMdbxDirtyEdgeReq) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(
        256 + req.shared_state_overrides.len() * 64 + req.edges.len() * 128,
    );
    let mut flags = 0u8;
    if req.blob_base_fee.is_some() {
        flags |= MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE;
    }
    if req.default_recorder_code_bundle_id.is_some() {
        flags |= MDBX_REQ_FLAG_HAS_DEFAULT_RECORDER_BUNDLE;
    }
    if !req.harness_addresses.is_empty() {
        flags |= MDBX_REQ_FLAG_HAS_HARNESS_ADDRS;
    }
    if req.skip_witness {
        flags |= MDBX_REQ_FLAG_SKIP_WITNESS;
    }
    if req.touched_accounts_aware {
        flags |= MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE;
    }
    w.write_header(MSG_MDBX_DIRTY_EDGE_REQ, flags);
    w.write_u64(req.chain_id);
    w.write_b256(&req.parent_hash);
    write_target_env(&mut w, &req.target_env);
    if let Some(bbf) = req.blob_base_fee {
        w.write_u128(bbf);
    }
    w.write_u32(req.max_threads.unwrap_or(0) as u32);
    w.write_u32(req.deadline_ms_from_now.unwrap_or(0).min(u32::MAX as u64) as u32);

    w.write_u16(req.required_code_bundle_ids.len() as u16);
    for bid in &req.required_code_bundle_ids {
        write_bundle_id(&mut w, bid);
    }
    if let Some(def_rec) = &req.default_recorder_code_bundle_id {
        write_bundle_id(&mut w, def_rec);
    }
    if !req.harness_addresses.is_empty() {
        w.write_u16(req.harness_addresses.len() as u16);
        for addr in &req.harness_addresses {
            w.write_address(addr);
        }
    }
    w.write_u32(req.shared_state_overrides.len() as u32);
    for ov in &req.shared_state_overrides {
        write_mdbx_account_override(&mut w, ov);
    }

    w.write_u32(req.edges.len() as u32);
    for edge in &req.edges {
        match &edge.id {
            Some(s) => w.write_string_u16(s),
            None => w.write_u16(0),
        }
        w.write_address(&edge.from);
        w.write_address(&edge.to);
        let mut ef = 0u8;
        if !edge.value.is_zero() {
            ef |= DE_EDGE_HAS_VALUE;
        }
        if edge.gas_price.is_some() {
            ef |= DE_EDGE_HAS_GAS_PRICE;
        }
        if edge.recorder.is_some() {
            ef |= DE_EDGE_HAS_RECORDER;
        }
        if edge.recorder_code_bundle_id.is_some() {
            ef |= DE_EDGE_HAS_RECORDER_BUNDLE;
        }
        if !edge.extra_overrides.is_empty() {
            ef |= DE_EDGE_HAS_EXTRA_OVERRIDES;
        }
        w.write_u8(ef);
        w.write_u64(edge.gas_limit);
        if !edge.value.is_zero() {
            w.write_u256(&edge.value);
        }
        if let Some(gp) = edge.gas_price {
            w.write_u64(gp);
        }
        if let Some(rec) = &edge.recorder {
            w.write_address(rec);
        }
        if let Some(rbid) = &edge.recorder_code_bundle_id {
            write_bundle_id(&mut w, rbid);
        }
        if !edge.extra_overrides.is_empty() {
            w.write_u16(edge.extra_overrides.len() as u16);
            for ov in &edge.extra_overrides {
                write_mdbx_account_override(&mut w, ov);
            }
        }
        w.write_bytes_u32(edge.data.as_ref());
    }
    w.into_vec()
}

pub fn decode_mdbx_dirty_edge_req(buf: &[u8]) -> WireResult<WireMdbxDirtyEdgeReq> {
    let mut r = WireReader::new(buf)?;
    let flags = r.read_header(MSG_MDBX_DIRTY_EDGE_REQ)?;
    let allowed_flags = MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE
        | MDBX_REQ_FLAG_HAS_DEFAULT_RECORDER_BUNDLE
        | MDBX_REQ_FLAG_HAS_HARNESS_ADDRS
        | MDBX_REQ_FLAG_SKIP_WITNESS
        | MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE;
    if (flags & !allowed_flags) != 0 {
        return Err(WireError::InvalidEnumTag {
            label: "mdbx_dirty_edge_req_flags",
            tag: flags,
        });
    }
    let skip_witness = (flags & MDBX_REQ_FLAG_SKIP_WITNESS) != 0;
    let touched_accounts_aware = (flags & MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE) != 0;
    let chain_id = r.read_u64()?;
    let parent_hash = r.read_b256()?;
    let target_env = read_target_env(&mut r)?;
    let blob_base_fee = if (flags & MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE) != 0 {
        Some(r.read_u128()?)
    } else {
        None
    };
    let max_threads_raw = r.read_u32()?;
    let max_threads = if max_threads_raw == 0 {
        None
    } else {
        Some(max_threads_raw as usize)
    };
    let deadline_raw = r.read_u32()?;
    let deadline_ms_from_now = if deadline_raw == 0 {
        None
    } else {
        Some(u64::from(deadline_raw))
    };

    let req_bundle_count = r.read_u16()? as usize;
    let mut required_code_bundle_ids =
        Vec::with_capacity(bounded_cap(req_bundle_count, r.remaining(), 3));
    for _ in 0..req_bundle_count {
        required_code_bundle_ids.push(read_bundle_id(&mut r)?);
    }
    let default_recorder_code_bundle_id =
        if (flags & MDBX_REQ_FLAG_HAS_DEFAULT_RECORDER_BUNDLE) != 0 {
            Some(read_bundle_id(&mut r)?)
        } else {
            None
        };
    let harness_addresses = if (flags & MDBX_REQ_FLAG_HAS_HARNESS_ADDRS) != 0 {
        let h_count = r.read_u16()? as usize;
        let mut addrs = Vec::with_capacity(bounded_cap(h_count, r.remaining(), 20));
        for _ in 0..h_count {
            addrs.push(r.read_address()?);
        }
        addrs
    } else {
        Vec::new()
    };

    let shared_count = r.read_count_u32("mdbx_shared_overrides")?;
    let mut shared_state_overrides =
        Vec::with_capacity(bounded_cap(shared_count, r.remaining(), 21));
    for _ in 0..shared_count {
        shared_state_overrides.push(read_mdbx_account_override(&mut r)?);
    }

    let edge_count = r.read_count_u32("mdbx_dirty_edges")?;
    let mut edges = Vec::with_capacity(bounded_cap(edge_count, r.remaining(), 55));
    for _ in 0..edge_count {
        let id_str = r.read_string_u16("dirty_edge_id")?;
        let id = if id_str.is_empty() { None } else { Some(id_str) };
        let from = r.read_address()?;
        let to = r.read_address()?;
        let ef = r.read_u8()?;
        if (ef & !0x1f) != 0 {
            return Err(WireError::InvalidEnumTag {
                label: "mdbx_dirty_edge_flags",
                tag: ef,
            });
        }
        let gas_limit = r.read_u64()?;
        let value = if (ef & DE_EDGE_HAS_VALUE) != 0 {
            r.read_u256()?
        } else {
            U256::ZERO
        };
        let gas_price = if (ef & DE_EDGE_HAS_GAS_PRICE) != 0 {
            Some(r.read_u64()?)
        } else {
            None
        };
        let recorder = if (ef & DE_EDGE_HAS_RECORDER) != 0 {
            Some(r.read_address()?)
        } else {
            None
        };
        let recorder_code_bundle_id = if (ef & DE_EDGE_HAS_RECORDER_BUNDLE) != 0 {
            Some(read_bundle_id(&mut r)?)
        } else {
            None
        };
        let extra_overrides = if (ef & DE_EDGE_HAS_EXTRA_OVERRIDES) != 0 {
            let n = r.read_u16()? as usize;
            let mut list = Vec::with_capacity(bounded_cap(n, r.remaining(), 21));
            for _ in 0..n {
                list.push(read_mdbx_account_override(&mut r)?);
            }
            list
        } else {
            Vec::new()
        };
        let data = r.read_bytes(MAX_CALLDATA_BYTES, "dirty_edge_data")?;
        edges.push(WireMdbxDirtyEdgeInput {
            id,
            from,
            to,
            data,
            value,
            gas_limit,
            gas_price,
            recorder,
            recorder_code_bundle_id,
            extra_overrides,
        });
    }

    r.finish()?;
    Ok(WireMdbxDirtyEdgeReq {
        chain_id,
        parent_hash,
        target_env,
        blob_base_fee,
        required_code_bundle_ids,
        shared_state_overrides,
        default_recorder_code_bundle_id,
        harness_addresses,
        edges,
        max_threads,
        deadline_ms_from_now,
        skip_witness,
        touched_accounts_aware,
    })
}

pub fn encode_mdbx_dirty_edge_resp(resp: &WireMdbxDirtyEdgeResp) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(128 + resp.results.len() * 128);
    let mut flags = 0u8;
    if resp.ok {
        flags |= MDBX_RESP_FLAG_OK;
    }
    if resp.stale_tip {
        flags |= MDBX_RESP_FLAG_STALE_TIP;
    }
    if resp.state_masking_active {
        flags |= MDBX_RESP_FLAG_STATE_MASKING_ACTIVE;
    }
    if resp.fallback_reason.is_some() {
        flags |= MDBX_RESP_FLAG_HAS_FALLBACK_REASON;
    }
    w.write_header(MSG_MDBX_DIRTY_EDGE_RESP, flags);
    w.write_u32(resp.threads_used);
    w.write_u64(resp.l2_mdbx_reads);
    w.write_f64(resp.exec_ms);
    if let Some(reason) = &resp.fallback_reason {
        w.write_string_u16(reason);
    }
    w.write_u16(resp.missing_code_bundle_ids.len() as u16);
    for id in &resp.missing_code_bundle_ids {
        w.write_string_u16(id);
    }

    w.write_u32(resp.results.len() as u32);
    for res in &resp.results {
        let slots_overflow = res.witnessed_slots.len() > MAX_WITNESSED_SLOTS;
        let touched_overflow = res.touched_accounts.len() > MAX_TOUCHED_ACCOUNTS;
        let unwitnessed = res.unwitnessed_account_read || slots_overflow || touched_overflow;
        // G4 anti-poisoning Guardrails 1-3: Revert witnesses are ONLY eligible for authentic
        // `revert` outcomes (NEVER Halt/OOG/timeout/MDBX error) with explicit non-empty
        // `touched_accounts` and `witnessed_slots`.
        let revert_eligible = !res.status_ok
            && res.revert_witness_eligible
            && res.error.as_deref() == Some("revert")
            && !res.touched_accounts.is_empty();
        let emit_slots = res.ok
            && !unwitnessed
            && !res.witnessed_slots.is_empty()
            && (res.status_ok || revert_eligible);
        let emit_touched = emit_slots && !res.touched_accounts.is_empty();
        let emit_revert_eligible = emit_slots && revert_eligible;
        let mut rf = 0u8;
        if res.ok {
            rf |= DE_OUT_OK;
        }
        if res.status_ok {
            rf |= DE_OUT_STATUS_OK;
        }
        if res.error.is_some() {
            rf |= DE_OUT_HAS_ERROR;
        }
        if res.id.is_some() {
            rf |= DE_OUT_HAS_ID;
        }
        if emit_slots {
            rf |= DE_OUT_HAS_WITNESSED_SLOTS;
        }
        if unwitnessed {
            rf |= DE_OUT_UNWITNESSED_ACCOUNT_READ;
        }
        if emit_touched {
            rf |= DE_OUT_HAS_TOUCHED_ACCOUNTS;
        }
        if emit_revert_eligible {
            rf |= DE_OUT_REVERT_WITNESS_ELIGIBLE;
        }
        w.write_u8(rf);
        if let Some(id) = &res.id {
            w.write_string_u16(id);
        }
        w.write_u64(res.gas_used);
        w.write_bytes_u32(res.return_data.as_ref());
        if let Some(err) = &res.error {
            w.write_string_u16(err);
        }
        if emit_slots {
            w.write_u16(res.witnessed_slots.len() as u16);
            for (addr, slot) in &res.witnessed_slots {
                w.write_address(addr);
                w.write_b256(slot);
            }
        }
        if emit_touched {
            w.write_u16(res.touched_accounts.len() as u16);
            for addr in &res.touched_accounts {
                w.write_address(addr);
            }
        }
    }
    w.into_vec()
}

pub fn decode_mdbx_dirty_edge_resp(buf: &[u8]) -> WireResult<WireMdbxDirtyEdgeResp> {
    let mut r = WireReader::new(buf)?;
    let flags = r.read_header(MSG_MDBX_DIRTY_EDGE_RESP)?;
    if (flags & !0x0f) != 0 {
        return Err(WireError::InvalidEnumTag {
            label: "mdbx_dirty_edge_resp_flags",
            tag: flags,
        });
    }
    let threads_used = r.read_u32()?;
    let l2_mdbx_reads = r.read_u64()?;
    let exec_ms = r.read_f64()?;
    let fallback_reason = if (flags & MDBX_RESP_FLAG_HAS_FALLBACK_REASON) != 0 {
        Some(r.read_string_u16("fallback_reason")?)
    } else {
        None
    };
    let miss_b_count = r.read_u16()? as usize;
    let mut missing_code_bundle_ids =
        Vec::with_capacity(bounded_cap(miss_b_count, r.remaining(), 2));
    for _ in 0..miss_b_count {
        missing_code_bundle_ids.push(r.read_string_u16("missing_bundle")?);
    }

    let res_count = r.read_count_u32("mdbx_dirty_edge_results")?;
    let mut results = Vec::with_capacity(bounded_cap(res_count, r.remaining(), 13));
    for _ in 0..res_count {
        let rf = r.read_u8()?;
        let id = if (rf & DE_OUT_HAS_ID) != 0 {
            Some(r.read_string_u16("dirty_edge_out_id")?)
        } else {
            None
        };
        let gas_used = r.read_u64()?;
        let return_data = r.read_bytes(MAX_CALLDATA_BYTES, "dirty_edge_return_data")?;
        let error = if (rf & DE_OUT_HAS_ERROR) != 0 {
            Some(r.read_string_u16("dirty_edge_error")?)
        } else {
            None
        };
        let raw_witnessed_slots = if (rf & DE_OUT_HAS_WITNESSED_SLOTS) != 0 {
            let slot_count = r.read_u16()? as usize;
            if slot_count > MAX_WITNESSED_SLOTS {
                return Err(WireError::CountLimitExceeded {
                    label: "witnessed_slots",
                    count: slot_count,
                    max: MAX_WITNESSED_SLOTS,
                });
            }
            let mut slots = Vec::with_capacity(bounded_cap(slot_count, r.remaining(), 52));
            for _ in 0..slot_count {
                slots.push((r.read_address()?, r.read_b256()?));
            }
            slots
        } else {
            Vec::new()
        };
        let raw_touched_accounts = if (rf & DE_OUT_HAS_TOUCHED_ACCOUNTS) != 0 {
            let acct_count = r.read_u16()? as usize;
            if acct_count > MAX_TOUCHED_ACCOUNTS {
                return Err(WireError::CountLimitExceeded {
                    label: "touched_accounts",
                    count: acct_count,
                    max: MAX_TOUCHED_ACCOUNTS,
                });
            }
            let mut addrs = Vec::with_capacity(bounded_cap(acct_count, r.remaining(), 20));
            for _ in 0..acct_count {
                addrs.push(r.read_address()?);
            }
            addrs
        } else {
            Vec::new()
        };
        let ok = (rf & DE_OUT_OK) != 0;
        let status_ok = (rf & DE_OUT_STATUS_OK) != 0;
        let unwitnessed_account_read = (rf & DE_OUT_UNWITNESSED_ACCOUNT_READ) != 0;
        let revert_eligible = !status_ok
            && (rf & DE_OUT_REVERT_WITNESS_ELIGIBLE) != 0
            && error.as_deref() == Some("revert")
            && !raw_touched_accounts.is_empty();
        let emit_witness = ok
            && !unwitnessed_account_read
            && !raw_witnessed_slots.is_empty()
            && (status_ok || revert_eligible);
        let (witnessed_slots, touched_accounts, revert_witness_eligible) = if emit_witness {
            (raw_witnessed_slots, raw_touched_accounts, revert_eligible)
        } else {
            (Vec::new(), Vec::new(), false)
        };
        results.push(WireMdbxDirtyEdgeOutcome {
            id,
            ok,
            status_ok,
            gas_used,
            return_data,
            error,
            witnessed_slots,
            touched_accounts,
            unwitnessed_account_read,
            revert_witness_eligible,
        });
    }
    r.finish()?;
    Ok(WireMdbxDirtyEdgeResp {
        ok: (flags & MDBX_RESP_FLAG_OK) != 0,
        stale_tip: (flags & MDBX_RESP_FLAG_STALE_TIP) != 0,
        state_masking_active: (flags & MDBX_RESP_FLAG_STATE_MASKING_ACTIVE) != 0,
        fallback_reason,
        missing_code_bundle_ids,
        threads_used,
        results,
        l2_mdbx_reads,
        exec_ms,
    })
}

pub fn encode_mdbx_r2_req(req: &WireMdbxR2Req) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(
        256 + req.shared_state_overrides.len() * 64 + req.envelopes.len() * 128,
    );
    let flags = if req.blob_base_fee.is_some() {
        MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE
    } else {
        0
    };
    w.write_header(MSG_MDBX_R2_ENVELOPES_REQ, flags);
    w.write_u64(req.chain_id);
    w.write_b256(&req.parent_hash);
    write_target_env(&mut w, &req.target_env);
    if let Some(bbf) = req.blob_base_fee {
        w.write_u128(bbf);
    }
    w.write_u32(req.max_threads.unwrap_or(0) as u32);
    w.write_u32(req.deadline_ms_from_now.unwrap_or(0).min(u32::MAX as u64) as u32);

    w.write_u16(req.required_code_bundle_ids.len() as u16);
    for bid in &req.required_code_bundle_ids {
        write_bundle_id(&mut w, bid);
    }
    w.write_u32(req.shared_state_overrides.len() as u32);
    for ov in &req.shared_state_overrides {
        write_mdbx_account_override(&mut w, ov);
    }

    w.write_u32(req.envelopes.len() as u32);
    for env in &req.envelopes {
        match &env.id {
            Some(s) => w.write_string_u16(s),
            None => w.write_u16(0),
        }
        w.write_u16(env.state_overrides.len() as u16);
        for ov in &env.state_overrides {
            write_mdbx_account_override(&mut w, ov);
        }
        w.write_u16(env.calls.len() as u16);
        for call in &env.calls {
            w.write_address(&call.from);
            w.write_address(&call.to);
            let mut cf = 0u8;
            if !call.value.is_zero() {
                cf |= CALL_FLAG_HAS_VALUE;
            }
            if call.gas_price.is_some() {
                cf |= CALL_FLAG_HAS_GAS_PRICE;
            }
            w.write_u8(cf);
            if !call.value.is_zero() {
                w.write_u256(&call.value);
            }
            w.write_u64(call.gas_limit);
            if let Some(gp) = call.gas_price {
                w.write_u64(gp);
            }
            w.write_bytes_u32(call.data.as_ref());
        }
    }
    w.into_vec()
}

pub fn decode_mdbx_r2_req(buf: &[u8]) -> WireResult<WireMdbxR2Req> {
    let mut r = WireReader::new(buf)?;
    let flags = r.read_header(MSG_MDBX_R2_ENVELOPES_REQ)?;
    if (flags & !MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE) != 0 {
        return Err(WireError::InvalidEnumTag {
            label: "mdbx_r2_req_flags",
            tag: flags,
        });
    }
    let chain_id = r.read_u64()?;
    let parent_hash = r.read_b256()?;
    let target_env = read_target_env(&mut r)?;
    let blob_base_fee = if (flags & MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE) != 0 {
        Some(r.read_u128()?)
    } else {
        None
    };
    let max_threads_raw = r.read_u32()?;
    let max_threads = if max_threads_raw == 0 {
        None
    } else {
        Some(max_threads_raw as usize)
    };
    let deadline_raw = r.read_u32()?;
    let deadline_ms_from_now = if deadline_raw == 0 {
        None
    } else {
        Some(u64::from(deadline_raw))
    };

    let req_bundle_count = r.read_u16()? as usize;
    let mut required_code_bundle_ids =
        Vec::with_capacity(bounded_cap(req_bundle_count, r.remaining(), 3));
    for _ in 0..req_bundle_count {
        required_code_bundle_ids.push(read_bundle_id(&mut r)?);
    }

    let shared_count = r.read_count_u32("mdbx_r2_shared_overrides")?;
    let mut shared_state_overrides =
        Vec::with_capacity(bounded_cap(shared_count, r.remaining(), 21));
    for _ in 0..shared_count {
        shared_state_overrides.push(read_mdbx_account_override(&mut r)?);
    }

    let env_count = r.read_count_u32("mdbx_r2_envelopes")?;
    let mut envelopes = Vec::with_capacity(bounded_cap(env_count, r.remaining(), 6));
    for _ in 0..env_count {
        let id_str = r.read_string_u16("mdbx_r2_env_id")?;
        let id = if id_str.is_empty() { None } else { Some(id_str) };
        let ov_count = r.read_u16()? as usize;
        let mut state_overrides = Vec::with_capacity(bounded_cap(ov_count, r.remaining(), 21));
        for _ in 0..ov_count {
            state_overrides.push(read_mdbx_account_override(&mut r)?);
        }
        let call_count = r.read_u16()? as usize;
        let mut calls = Vec::with_capacity(bounded_cap(call_count, r.remaining(), 53));
        for _ in 0..call_count {
            let from = r.read_address()?;
            let to = r.read_address()?;
            let cf = r.read_u8()?;
            if (cf & !(CALL_FLAG_HAS_VALUE | CALL_FLAG_HAS_GAS_PRICE)) != 0 {
                return Err(WireError::InvalidEnumTag {
                    label: "mdbx_r2_call_flags",
                    tag: cf,
                });
            }
            let value = if (cf & CALL_FLAG_HAS_VALUE) != 0 {
                r.read_u256()?
            } else {
                U256::ZERO
            };
            let gas_limit = r.read_u64()?;
            let gas_price = if (cf & CALL_FLAG_HAS_GAS_PRICE) != 0 {
                Some(r.read_u64()?)
            } else {
                None
            };
            let data = r.read_bytes(MAX_CALLDATA_BYTES, "mdbx_r2_call_data")?;
            calls.push(WireMdbxR2CallInput {
                from,
                to,
                data,
                value,
                gas_limit,
                gas_price,
            });
        }
        envelopes.push(WireMdbxR2EnvelopeInput {
            id,
            state_overrides,
            calls,
        });
    }

    r.finish()?;
    Ok(WireMdbxR2Req {
        chain_id,
        parent_hash,
        target_env,
        blob_base_fee,
        required_code_bundle_ids,
        shared_state_overrides,
        envelopes,
        max_threads,
        deadline_ms_from_now,
    })
}

pub fn encode_mdbx_r2_resp(resp: &WireMdbxR2Resp) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(128 + resp.outcomes.len() * 128);
    let mut flags = 0u8;
    if resp.ok {
        flags |= MDBX_RESP_FLAG_OK;
    }
    if resp.stale_tip {
        flags |= MDBX_RESP_FLAG_STALE_TIP;
    }
    if resp.state_masking_active {
        flags |= MDBX_RESP_FLAG_STATE_MASKING_ACTIVE;
    }
    if resp.fallback_reason.is_some() {
        flags |= MDBX_RESP_FLAG_HAS_FALLBACK_REASON;
    }
    w.write_header(MSG_MDBX_R2_ENVELOPES_RESP, flags);
    w.write_u64(resp.l2_mdbx_reads);
    w.write_f64(resp.exec_ms);
    if let Some(reason) = &resp.fallback_reason {
        w.write_string_u16(reason);
    }
    w.write_u16(resp.missing_code_bundle_ids.len() as u16);
    for id in &resp.missing_code_bundle_ids {
        w.write_string_u16(id);
    }

    w.write_u32(resp.outcomes.len() as u32);
    for out in &resp.outcomes {
        let mut ef = 0u8;
        if out.ok {
            ef |= MDBX_R2_ENV_OK;
        }
        if out.timed_out {
            ef |= MDBX_R2_ENV_TIMED_OUT;
        }
        if out.evm_error.is_some() {
            ef |= MDBX_R2_ENV_HAS_EVM_ERROR;
        }
        if out.id.is_some() {
            ef |= MDBX_R2_ENV_HAS_ID;
        }
        w.write_u8(ef);
        if let Some(id) = &out.id {
            w.write_string_u16(id);
        }
        if let Some(err) = &out.evm_error {
            w.write_string_u16(err);
        }
        w.write_u16(out.calls.len() as u16);
        for c in &out.calls {
            let mut cf = 0u8;
            if c.status_ok {
                cf |= CALL_OUT_STATUS_OK;
            }
            if c.pre_refund_inner_gas_used.is_some() {
                cf |= CALL_OUT_HAS_PRE_REFUND;
            }
            if c.error.is_some() {
                cf |= CALL_OUT_HAS_ERROR;
            }
            w.write_u8(cf);
            w.write_u64(c.gas_used);
            if let Some(pr) = c.pre_refund_inner_gas_used {
                w.write_u64(pr);
            }
            w.write_bytes_u32(c.return_data.as_ref());
            if let Some(err) = &c.error {
                w.write_string_u16(err);
            }
        }
    }
    w.into_vec()
}

pub fn decode_mdbx_r2_resp(buf: &[u8]) -> WireResult<WireMdbxR2Resp> {
    let mut r = WireReader::new(buf)?;
    let flags = r.read_header(MSG_MDBX_R2_ENVELOPES_RESP)?;
    if (flags & !0x0f) != 0 {
        return Err(WireError::InvalidEnumTag {
            label: "mdbx_r2_resp_flags",
            tag: flags,
        });
    }
    let l2_mdbx_reads = r.read_u64()?;
    let exec_ms = r.read_f64()?;
    let fallback_reason = if (flags & MDBX_RESP_FLAG_HAS_FALLBACK_REASON) != 0 {
        Some(r.read_string_u16("fallback_reason")?)
    } else {
        None
    };
    let miss_b_count = r.read_u16()? as usize;
    let mut missing_code_bundle_ids =
        Vec::with_capacity(bounded_cap(miss_b_count, r.remaining(), 2));
    for _ in 0..miss_b_count {
        missing_code_bundle_ids.push(r.read_string_u16("missing_bundle")?);
    }

    let out_count = r.read_count_u32("mdbx_r2_outcomes")?;
    let mut outcomes = Vec::with_capacity(bounded_cap(out_count, r.remaining(), 3));
    for _ in 0..out_count {
        let ef = r.read_u8()?;
        if (ef & !0x0f) != 0 {
            return Err(WireError::InvalidEnumTag {
                label: "mdbx_r2_env_out_flags",
                tag: ef,
            });
        }
        let id = if (ef & MDBX_R2_ENV_HAS_ID) != 0 {
            Some(r.read_string_u16("mdbx_r2_out_id")?)
        } else {
            None
        };
        let evm_error = if (ef & MDBX_R2_ENV_HAS_EVM_ERROR) != 0 {
            Some(r.read_string_u16("mdbx_r2_evm_error")?)
        } else {
            None
        };
        let call_count = r.read_u16()? as usize;
        let mut calls = Vec::with_capacity(bounded_cap(call_count, r.remaining(), 13));
        for _ in 0..call_count {
            let cf = r.read_u8()?;
            if (cf & !0x07) != 0 {
                return Err(WireError::InvalidEnumTag {
                    label: "mdbx_r2_call_out_flags",
                    tag: cf,
                });
            }
            let gas_used = r.read_u64()?;
            let pre_refund_inner_gas_used = if (cf & CALL_OUT_HAS_PRE_REFUND) != 0 {
                Some(r.read_u64()?)
            } else {
                None
            };
            let return_data = r.read_bytes(MAX_CALLDATA_BYTES, "mdbx_r2_return_data")?;
            let error = if (cf & CALL_OUT_HAS_ERROR) != 0 {
                Some(r.read_string_u16("mdbx_r2_call_error")?)
            } else {
                None
            };
            calls.push(WireCallOutcome {
                status_ok: (cf & CALL_OUT_STATUS_OK) != 0,
                gas_used,
                pre_refund_inner_gas_used,
                return_data,
                error,
            });
        }
        outcomes.push(WireMdbxR2EnvelopeOutcome {
            id,
            ok: (ef & MDBX_R2_ENV_OK) != 0,
            timed_out: (ef & MDBX_R2_ENV_TIMED_OUT) != 0,
            evm_error,
            calls,
        });
    }
    r.finish()?;
    Ok(WireMdbxR2Resp {
        ok: (flags & MDBX_RESP_FLAG_OK) != 0,
        stale_tip: (flags & MDBX_RESP_FLAG_STALE_TIP) != 0,
        state_masking_active: (flags & MDBX_RESP_FLAG_STATE_MASKING_ACTIVE) != 0,
        fallback_reason,
        missing_code_bundle_ids,
        outcomes,
        l2_mdbx_reads,
        exec_ms,
    })
}

pub fn encode_mdbx_r3a_req(req: &WireMdbxR3aReq) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(
        256 + req.state_overrides.len() * 64 + req.cycles.len() * 192,
    );
    let mut flags = 0u8;
    if req.blob_base_fee.is_some() {
        flags |= MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE;
    }
    if req.two_stage.is_some() {
        flags |= MDBX_REQ_FLAG_HAS_TWO_STAGE;
    }
    if req.deadline_ms_from_now.is_some() {
        flags |= MDBX_REQ_FLAG_HAS_DEADLINE;
    }
    w.write_header(MSG_MDBX_R3A_REQ, flags);
    w.write_u64(req.chain_id);
    w.write_b256(&req.parent_hash);
    write_target_env(&mut w, &req.target_env);
    if let Some(bbf) = req.blob_base_fee {
        w.write_u128(bbf);
    }
    w.write_u32(req.max_threads.unwrap_or(0) as u32);
    w.write_u32(req.deadline_ms_from_now.unwrap_or(0).min(u32::MAX as u64) as u32);

    w.write_u16(req.required_code_bundle_ids.len() as u16);
    for bid in &req.required_code_bundle_ids {
        write_bundle_id(&mut w, bid);
    }

    if let Some(ts) = &req.two_stage {
        let mut ts_flags = 0u8;
        if ts.enabled {
            ts_flags |= MDBX_R3A_TS_CFG_ENABLED;
        }
        if ts.min_net_profit_wei.is_some() {
            ts_flags |= MDBX_R3A_TS_CFG_HAS_MIN_NET_PROFIT;
        }
        if ts.fine_top_k.is_some() {
            ts_flags |= MDBX_R3A_TS_CFG_HAS_FINE_TOP_K;
        }
        if ts.fine_count.is_some() {
            ts_flags |= MDBX_R3A_TS_CFG_HAS_FINE_COUNT;
        }
        w.write_u8(ts_flags);
        w.write_address(&ts.weth_address);
        if let Some(min_net) = &ts.min_net_profit_wei {
            w.write_u256(min_net);
        }
        if let Some(top_k) = ts.fine_top_k {
            w.write_u16(top_k);
        }
        if let Some(fc) = ts.fine_count {
            w.write_u16(fc);
        }
    }

    w.write_u32(req.state_overrides.len() as u32);
    for ov in &req.state_overrides {
        write_mdbx_account_override(&mut w, ov);
    }

    w.write_u32(req.cycles.len() as u32);
    for cyc in &req.cycles {
        match &cyc.id {
            Some(s) => w.write_string_u16(s),
            None => w.write_u16(0),
        }
        w.write_address(&cyc.profit_token);
        w.write_address(&cyc.executor);
        w.write_address(&cyc.owner);
        let mut cf = 0u8;
        if cyc.pre_balance_slot.is_some() {
            cf |= R3A_CYC_HAS_PRE_BALANCE_SLOT;
        }
        if cyc.gas_price.is_some() {
            cf |= R3A_CYC_HAS_GAS_PRICE;
        }
        if !cyc.value.is_zero() {
            cf |= R3A_CYC_HAS_VALUE;
        }
        match &cyc.body {
            WireMdbxR3aCycleBody::Empty => {}
            WireMdbxR3aCycleBody::ExplicitCalls(_) => cf |= R3A_CYC_EXPLICIT_CALLS,
            WireMdbxR3aCycleBody::InlineTemplate {
                min_return_offsets32,
                ..
            } => {
                cf |= MDBX_R3A_CYC_HAS_INLINE_TEMPLATE;
                if !min_return_offsets32.is_empty() {
                    cf |= MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32;
                }
            }
        }
        if cyc.max_amount_in.is_some() {
            cf |= MDBX_R3A_CYC_HAS_MAX_AMOUNT_IN;
        }
        w.write_u8(cf);
        if let Some(s) = &cyc.pre_balance_slot {
            w.write_u256(s);
        }
        if let Some(gp) = cyc.gas_price {
            w.write_u64(gp);
        }
        if !cyc.value.is_zero() {
            w.write_u256(&cyc.value);
        }
        w.write_u64(cyc.gas_limit);
        if let Some(max_amt) = &cyc.max_amount_in {
            w.write_u256(max_amt);
        }
        w.write_u16(cyc.state_overrides.len() as u16);
        for ov in &cyc.state_overrides {
            write_mdbx_account_override(&mut w, ov);
        }
        match &cyc.body {
            WireMdbxR3aCycleBody::Empty => {}
            WireMdbxR3aCycleBody::ExplicitCalls(calls) => {
                w.write_u16(calls.len() as u16);
                for c in calls {
                    let mut ef = 0u8;
                    match &c.amount {
                        Some(WireR3aAmount::U256(_)) => ef |= R3A_EC_HAS_AMOUNT_U256,
                        Some(WireR3aAmount::Text(_)) => ef |= R3A_EC_HAS_AMOUNT_STR,
                        None => {}
                    }
                    if c.value.is_some() {
                        ef |= R3A_EC_HAS_VALUE;
                    }
                    if c.gas_limit.is_some() {
                        ef |= R3A_EC_HAS_GAS_LIMIT;
                    }
                    if c.gas_price.is_some() {
                        ef |= R3A_EC_HAS_GAS_PRICE;
                    }
                    w.write_u8(ef);
                    match &c.amount {
                        Some(WireR3aAmount::U256(a)) => w.write_u256(a),
                        Some(WireR3aAmount::Text(s)) => w.write_string_u16(s),
                        None => {}
                    }
                    if let Some(v) = &c.value {
                        w.write_u256(v);
                    }
                    if let Some(gl) = c.gas_limit {
                        w.write_u64(gl);
                    }
                    if let Some(gp) = c.gas_price {
                        w.write_u64(gp);
                    }
                    w.write_bytes_u32(c.data.as_ref());
                }
            }
            WireMdbxR3aCycleBody::InlineTemplate {
                patch_offsets16,
                patch_offsets32,
                min_return_offsets32,
                template_calldata,
                amounts,
            } => {
                w.write_u16(patch_offsets16.len() as u16);
                for &o in patch_offsets16 {
                    w.write_u32(o);
                }
                w.write_u16(patch_offsets32.len() as u16);
                for &o in patch_offsets32 {
                    w.write_u32(o);
                }
                if !min_return_offsets32.is_empty() {
                    w.write_u16(min_return_offsets32.len() as u16);
                    for &o in min_return_offsets32 {
                        w.write_u32(o);
                    }
                }
                w.write_bytes_u32(template_calldata);
                w.write_u16(amounts.len() as u16);
                for a in amounts {
                    w.write_u256(a);
                }
            }
        }
    }
    w.into_vec()
}

pub fn decode_mdbx_r3a_req(buf: &[u8]) -> WireResult<WireMdbxR3aReq> {
    let mut r = WireReader::new(buf)?;
    let flags = r.read_header(MSG_MDBX_R3A_REQ)?;
    let allowed_flags = MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE
        | MDBX_REQ_FLAG_HAS_TWO_STAGE
        | MDBX_REQ_FLAG_HAS_DEADLINE;
    if (flags & !allowed_flags) != 0 {
        return Err(WireError::InvalidEnumTag {
            label: "mdbx_r3a_req_flags",
            tag: flags,
        });
    }
    let chain_id = r.read_u64()?;
    let parent_hash = r.read_b256()?;
    let target_env = read_target_env(&mut r)?;
    let blob_base_fee = if (flags & MDBX_REQ_FLAG_HAS_BLOB_BASE_FEE) != 0 {
        Some(r.read_u128()?)
    } else {
        None
    };
    let max_threads_raw = r.read_u32()?;
    let max_threads = if max_threads_raw == 0 {
        None
    } else {
        Some(max_threads_raw as usize)
    };
    let deadline_raw = r.read_u32()?;
    let deadline_ms_from_now = if (flags & MDBX_REQ_FLAG_HAS_DEADLINE) != 0 {
        Some(u64::from(deadline_raw))
    } else if deadline_raw == 0 {
        None
    } else {
        Some(u64::from(deadline_raw))
    };

    let req_bundle_count = r.read_u16()? as usize;
    let mut required_code_bundle_ids =
        Vec::with_capacity(bounded_cap(req_bundle_count, r.remaining(), 3));
    for _ in 0..req_bundle_count {
        required_code_bundle_ids.push(read_bundle_id(&mut r)?);
    }

    let two_stage = if (flags & MDBX_REQ_FLAG_HAS_TWO_STAGE) != 0 {
        let ts_flags = r.read_u8()?;
        if (ts_flags & !0x0f) != 0 {
            return Err(WireError::InvalidEnumTag {
                label: "mdbx_r3a_two_stage_flags",
                tag: ts_flags,
            });
        }
        let weth_address = r.read_address()?;
        let min_net_profit_wei = if (ts_flags & MDBX_R3A_TS_CFG_HAS_MIN_NET_PROFIT) != 0 {
            Some(r.read_u256()?)
        } else {
            None
        };
        let fine_top_k = if (ts_flags & MDBX_R3A_TS_CFG_HAS_FINE_TOP_K) != 0 {
            Some(r.read_u16()?)
        } else {
            None
        };
        let fine_count = if (ts_flags & MDBX_R3A_TS_CFG_HAS_FINE_COUNT) != 0 {
            Some(r.read_u16()?)
        } else {
            None
        };
        Some(WireMdbxR3aTwoStageConfig {
            enabled: (ts_flags & MDBX_R3A_TS_CFG_ENABLED) != 0,
            weth_address,
            min_net_profit_wei,
            fine_top_k,
            fine_count,
        })
    } else {
        None
    };

    let shared_count = r.read_count_u32("mdbx_r3a_state_overrides")?;
    let mut state_overrides = Vec::with_capacity(bounded_cap(shared_count, r.remaining(), 21));
    for _ in 0..shared_count {
        state_overrides.push(read_mdbx_account_override(&mut r)?);
    }

    let cyc_count = r.read_count_u32("mdbx_r3a_cycles")?;
    let mut cycles = Vec::with_capacity(bounded_cap(cyc_count, r.remaining(), 73));
    for _ in 0..cyc_count {
        let id_str = r.read_string_u16("mdbx_r3a_cycle_id")?;
        let id = if id_str.is_empty() { None } else { Some(id_str) };
        let profit_token = r.read_address()?;
        let executor = r.read_address()?;
        let owner = r.read_address()?;
        let cf = r.read_u8()?;
        if (cf & !0x7f) != 0
            || ((cf & R3A_CYC_EXPLICIT_CALLS) != 0 && (cf & MDBX_R3A_CYC_HAS_INLINE_TEMPLATE) != 0)
            || ((cf & MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32) != 0
                && (cf & MDBX_R3A_CYC_HAS_INLINE_TEMPLATE) == 0)
        {
            return Err(WireError::InvalidEnumTag {
                label: "mdbx_r3a_cycle_flags",
                tag: cf,
            });
        }
        let pre_balance_slot = if (cf & R3A_CYC_HAS_PRE_BALANCE_SLOT) != 0 {
            Some(r.read_u256()?)
        } else {
            None
        };
        let gas_price = if (cf & R3A_CYC_HAS_GAS_PRICE) != 0 {
            Some(r.read_u64()?)
        } else {
            None
        };
        let value = if (cf & R3A_CYC_HAS_VALUE) != 0 {
            r.read_u256()?
        } else {
            U256::ZERO
        };
        let gas_limit = r.read_u64()?;
        let max_amount_in = if (cf & MDBX_R3A_CYC_HAS_MAX_AMOUNT_IN) != 0 {
            Some(r.read_u256()?)
        } else {
            None
        };
        let loc_ov_count = r.read_u16()? as usize;
        let mut loc_overrides = Vec::with_capacity(bounded_cap(loc_ov_count, r.remaining(), 21));
        for _ in 0..loc_ov_count {
            loc_overrides.push(read_mdbx_account_override(&mut r)?);
        }

        let body = if (cf & R3A_CYC_EXPLICIT_CALLS) != 0 {
            let call_count = r.read_u16()? as usize;
            let mut calls = Vec::with_capacity(bounded_cap(call_count, r.remaining(), 5));
            for _ in 0..call_count {
                let ef = r.read_u8()?;
                if (ef & !0x1f) != 0
                    || ((ef & R3A_EC_HAS_AMOUNT_U256) != 0 && (ef & R3A_EC_HAS_AMOUNT_STR) != 0)
                {
                    return Err(WireError::InvalidEnumTag {
                        label: "mdbx_r3a_ec_flags",
                        tag: ef,
                    });
                }
                let amount = if (ef & R3A_EC_HAS_AMOUNT_U256) != 0 {
                    Some(WireR3aAmount::U256(r.read_u256()?))
                } else if (ef & R3A_EC_HAS_AMOUNT_STR) != 0 {
                    Some(WireR3aAmount::Text(r.read_string_u16("mdbx_r3a_ec_amount")?))
                } else {
                    None
                };
                let value = if (ef & R3A_EC_HAS_VALUE) != 0 {
                    Some(r.read_u256()?)
                } else {
                    None
                };
                let gas_limit = if (ef & R3A_EC_HAS_GAS_LIMIT) != 0 {
                    Some(r.read_u64()?)
                } else {
                    None
                };
                let gas_price = if (ef & R3A_EC_HAS_GAS_PRICE) != 0 {
                    Some(r.read_u64()?)
                } else {
                    None
                };
                let data = r.read_bytes(MAX_CALLDATA_BYTES, "mdbx_r3a_ec_data")?;
                calls.push(WireR3aExplicitCall {
                    amount,
                    value,
                    gas_limit,
                    gas_price,
                    data,
                });
            }
            WireMdbxR3aCycleBody::ExplicitCalls(calls)
        } else if (cf & MDBX_R3A_CYC_HAS_INLINE_TEMPLATE) != 0 {
            let p16_n = r.read_u16()? as usize;
            let mut patch_offsets16 = Vec::with_capacity(bounded_cap(p16_n, r.remaining(), 4));
            for _ in 0..p16_n {
                patch_offsets16.push(r.read_u32()?);
            }
            let p32_n = r.read_u16()? as usize;
            let mut patch_offsets32 = Vec::with_capacity(bounded_cap(p32_n, r.remaining(), 4));
            for _ in 0..p32_n {
                patch_offsets32.push(r.read_u32()?);
            }
            let min_return_offsets32 = if (cf & MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32) != 0 {
                let min32_n = r.read_u16()? as usize;
                let mut v = Vec::with_capacity(bounded_cap(min32_n, r.remaining(), 4));
                for _ in 0..min32_n {
                    v.push(r.read_u32()?);
                }
                v
            } else {
                Vec::new()
            };
            let template_calldata = r.read_vec(MAX_CALLDATA_BYTES, "mdbx_r3a_inline_template")?;
            let amt_count = r.read_u16()? as usize;
            let mut amounts = Vec::with_capacity(bounded_cap(amt_count, r.remaining(), 32));
            for _ in 0..amt_count {
                amounts.push(r.read_u256()?);
            }
            WireMdbxR3aCycleBody::InlineTemplate {
                patch_offsets16,
                patch_offsets32,
                min_return_offsets32,
                template_calldata,
                amounts,
            }
        } else {
            WireMdbxR3aCycleBody::Empty
        };

        cycles.push(WireMdbxR3aCycleInput {
            id,
            profit_token,
            executor,
            owner,
            pre_balance_slot,
            gas_limit,
            gas_price,
            value,
            max_amount_in,
            state_overrides: loc_overrides,
            conflict_resources: Vec::new(),
            body,
        });
    }

    r.finish()?;
    Ok(WireMdbxR3aReq {
        chain_id,
        parent_hash,
        target_env,
        blob_base_fee,
        required_code_bundle_ids,
        state_overrides,
        cycles,
        max_threads,
        deadline_ms_from_now,
        two_stage,
    })
}

pub fn encode_mdbx_r3a_resp(resp: &WireMdbxR3aResp) -> Vec<u8> {
    let mut w = WireWriter::with_capacity(128 + resp.cycles.len() * 256);
    let mut flags = 0u8;
    if resp.ok {
        flags |= MDBX_RESP_FLAG_OK;
    }
    if resp.stale_tip {
        flags |= MDBX_RESP_FLAG_STALE_TIP;
    }
    if resp.state_masking_active {
        flags |= MDBX_RESP_FLAG_STATE_MASKING_ACTIVE;
    }
    if resp.fallback_reason.is_some() {
        flags |= MDBX_RESP_FLAG_HAS_FALLBACK_REASON;
    }
    w.write_header(MSG_MDBX_R3A_RESP, flags);
    w.write_u64(resp.l2_mdbx_reads);
    w.write_f64(resp.exec_ms);
    if let Some(reason) = &resp.fallback_reason {
        w.write_string_u16(reason);
    }
    w.write_u16(resp.missing_code_bundle_ids.len() as u16);
    for id in &resp.missing_code_bundle_ids {
        w.write_string_u16(id);
    }

    w.write_u32(resp.cycles.len() as u32);
    for cyc in &resp.cycles {
        let ts_opt = cyc.two_stage.as_ref().filter(|ts| ts.is_non_empty());
        let mut cf = 0u8;
        if cyc.ok {
            cf |= MDBX_R3A_CYC_OUT_OK;
        }
        if cyc.id.is_some() {
            cf |= MDBX_R3A_CYC_OUT_HAS_ID;
        }
        if ts_opt.is_some() {
            cf |= MDBX_R3A_CYC_OUT_HAS_TWO_STAGE;
        }
        w.write_u8(cf);
        if let Some(id) = &cyc.id {
            w.write_string_u16(id);
        }
        w.write_u16(cyc.trials.len() as u16);
        for t in &cyc.trials {
            let mut tf = 0u16;
            if t.ok {
                tf |= MDBX_R3A_TRIAL_OK;
            }
            if t.timed_out {
                tf |= MDBX_R3A_TRIAL_TIMED_OUT;
            }
            if t.not_run {
                tf |= MDBX_R3A_TRIAL_NOT_RUN;
            }
            if t.evm_error.is_some() {
                tf |= MDBX_R3A_TRIAL_HAS_EVM_ERROR;
            }
            // Invariant: `not_run` trials NEVER emit exec fields!
            let exec_to_write = if t.not_run { None } else { t.exec.as_ref() };
            if let Some(ex) = exec_to_write {
                tf |= MDBX_R3A_TRIAL_HAS_EXEC_RESULT;
                if ex.status_ok {
                    tf |= MDBX_R3A_TRIAL_STATUS_OK;
                }
                if ex.gross_profit_negative && !ex.gross_profit_abs.is_zero() {
                    tf |= MDBX_R3A_TRIAL_GROSS_NEG;
                }
                if ex.error.is_some() {
                    tf |= MDBX_R3A_TRIAL_HAS_ERROR;
                }
                if ex.pre_refund_inner_gas_used.is_some() {
                    tf |= MDBX_R3A_TRIAL_HAS_PRE_REFUND;
                }
            }
            if matches!(t.amount, WireR3aAmount::Text(_)) {
                tf |= MDBX_R3A_TRIAL_AMOUNT_IS_STR;
            }
            w.write_u16(tf);
            match &t.amount {
                WireR3aAmount::U256(a) => w.write_u256(a),
                WireR3aAmount::Text(s) => w.write_string_u16(s),
            }
            if let Some(err) = &t.evm_error {
                w.write_string_u16(err);
            }
            if let Some(ex) = exec_to_write {
                w.write_u64(ex.gas_used);
                if let Some(pr) = ex.pre_refund_inner_gas_used {
                    w.write_u64(pr);
                }
                w.write_u256(&ex.pre_balance);
                w.write_u256(&ex.post_balance);
                w.write_u256(&ex.gross_profit_abs);
                w.write_bytes_u32(ex.return_data.as_ref());
                if let Some(err) = &ex.error {
                    w.write_string_u16(err);
                }
            }
        }
        if let Some(ts) = ts_opt {
            let fp_len = ts.fine_probes.len().min(MAX_R3A_FINE_PROBES);
            let mut sf = ts.pruned_stage.map_or(0u8, |p| p as u8) & MDBX_R3A_TS_OUT_PRUNED_MASK;
            if let Some(best) = &ts.best {
                sf |= MDBX_R3A_TS_OUT_HAS_BEST;
                if best.best_gross_negative && !best.best_gross_abs.is_zero() {
                    sf |= MDBX_R3A_TS_OUT_BEST_GROSS_NEG;
                }
            }
            if fp_len > 0 {
                sf |= MDBX_R3A_TS_OUT_HAS_FINE_PROBES;
            }
            if ts.x_vertex.is_some() {
                sf |= MDBX_R3A_TS_OUT_HAS_X_VERTEX;
            }
            if ts.trials_run.is_some() {
                sf |= MDBX_R3A_TS_OUT_HAS_TRIALS_RUN;
            }
            w.write_u8(sf);
            if let Some(best) = &ts.best {
                w.write_u256(&best.best_amount);
                w.write_u256(&best.best_gross_abs);
                w.write_u64(best.best_gas_used);
                w.write_u256(&best.best_pre_balance);
                w.write_u256(&best.best_post_balance);
            }
            if fp_len > 0 {
                w.write_u16(fp_len as u16);
                for p in &ts.fine_probes[..fp_len] {
                    w.write_u256(p);
                }
            }
            if let Some(xv) = &ts.x_vertex {
                w.write_u256(xv);
            }
            if let Some(tr) = ts.trials_run {
                w.write_u32(tr);
            }
        }
    }
    w.into_vec()
}

pub fn decode_mdbx_r3a_resp(buf: &[u8]) -> WireResult<WireMdbxR3aResp> {
    let mut r = WireReader::new(buf)?;
    let flags = r.read_header(MSG_MDBX_R3A_RESP)?;
    if (flags & !0x0f) != 0 {
        return Err(WireError::InvalidEnumTag {
            label: "mdbx_r3a_resp_flags",
            tag: flags,
        });
    }
    let l2_mdbx_reads = r.read_u64()?;
    let exec_ms = r.read_f64()?;
    let fallback_reason = if (flags & MDBX_RESP_FLAG_HAS_FALLBACK_REASON) != 0 {
        Some(r.read_string_u16("fallback_reason")?)
    } else {
        None
    };
    let miss_b_count = r.read_u16()? as usize;
    let mut missing_code_bundle_ids =
        Vec::with_capacity(bounded_cap(miss_b_count, r.remaining(), 2));
    for _ in 0..miss_b_count {
        missing_code_bundle_ids.push(r.read_string_u16("missing_bundle")?);
    }

    let cyc_count = r.read_count_u32("mdbx_r3a_cycle_outcomes")?;
    let mut cycles = Vec::with_capacity(bounded_cap(cyc_count, r.remaining(), 3));
    for _ in 0..cyc_count {
        let cf = r.read_u8()?;
        if (cf & !0x07) != 0 {
            return Err(WireError::InvalidEnumTag {
                label: "mdbx_r3a_cyc_out_flags",
                tag: cf,
            });
        }
        let id = if (cf & MDBX_R3A_CYC_OUT_HAS_ID) != 0 {
            Some(r.read_string_u16("mdbx_r3a_cyc_out_id")?)
        } else {
            None
        };
        let t_count = r.read_u16()? as usize;
        let mut trials = Vec::with_capacity(bounded_cap(t_count, r.remaining(), 4));
        for _ in 0..t_count {
            let tf = r.read_u16()?;
            if (tf & !0x03ff) != 0
                || ((tf & MDBX_R3A_TRIAL_NOT_RUN) != 0
                    && (tf & MDBX_R3A_TRIAL_HAS_EXEC_RESULT) != 0)
            {
                return Err(WireError::InvalidEnumTag {
                    label: "mdbx_r3a_trial_flags",
                    tag: (tf >> 8) as u8,
                });
            }
            let amount = if (tf & MDBX_R3A_TRIAL_AMOUNT_IS_STR) != 0 {
                WireR3aAmount::Text(r.read_string_u16("mdbx_r3a_trial_amount")?)
            } else {
                WireR3aAmount::U256(r.read_u256()?)
            };
            let evm_error = if (tf & MDBX_R3A_TRIAL_HAS_EVM_ERROR) != 0 {
                Some(r.read_string_u16("mdbx_r3a_trial_evm_error")?)
            } else {
                None
            };
            let exec = if (tf & MDBX_R3A_TRIAL_HAS_EXEC_RESULT) != 0 {
                let gas_used = r.read_u64()?;
                let pre_refund_inner_gas_used = if (tf & MDBX_R3A_TRIAL_HAS_PRE_REFUND) != 0 {
                    Some(r.read_u64()?)
                } else {
                    None
                };
                let pre_balance = r.read_u256()?;
                let post_balance = r.read_u256()?;
                let gross_profit_abs = r.read_u256()?;
                let return_data = r.read_bytes(MAX_CALLDATA_BYTES, "mdbx_r3a_trial_return_data")?;
                let error = if (tf & MDBX_R3A_TRIAL_HAS_ERROR) != 0 {
                    Some(r.read_string_u16("mdbx_r3a_trial_error")?)
                } else {
                    None
                };
                Some(WireR3aExecFields {
                    status_ok: (tf & MDBX_R3A_TRIAL_STATUS_OK) != 0,
                    gas_used,
                    pre_refund_inner_gas_used,
                    pre_balance,
                    post_balance,
                    gross_profit_negative: (tf & MDBX_R3A_TRIAL_GROSS_NEG) != 0,
                    gross_profit_abs,
                    return_data,
                    error,
                })
            } else {
                None
            };
            trials.push(WireMdbxR3aTrialOutcome {
                amount,
                ok: (tf & MDBX_R3A_TRIAL_OK) != 0,
                timed_out: (tf & MDBX_R3A_TRIAL_TIMED_OUT) != 0,
                not_run: (tf & MDBX_R3A_TRIAL_NOT_RUN) != 0,
                evm_error,
                exec,
            });
        }

        let two_stage = if (cf & MDBX_R3A_CYC_OUT_HAS_TWO_STAGE) != 0 {
            let sf = r.read_u8()?;
            if (sf & !0x7f) != 0
                || ((sf & MDBX_R3A_TS_OUT_BEST_GROSS_NEG) != 0
                    && (sf & MDBX_R3A_TS_OUT_HAS_BEST) == 0)
            {
                return Err(WireError::InvalidEnumTag {
                    label: "mdbx_r3a_ts_summary_flags",
                    tag: sf,
                });
            }
            let pruned_stage = WireMdbxR3aPrunedStage::from_tag(sf & MDBX_R3A_TS_OUT_PRUNED_MASK);
            let best = if (sf & MDBX_R3A_TS_OUT_HAS_BEST) != 0 {
                let best_amount = r.read_u256()?;
                let best_gross_abs = r.read_u256()?;
                let best_gas_used = r.read_u64()?;
                let best_pre_balance = r.read_u256()?;
                let best_post_balance = r.read_u256()?;
                Some(WireMdbxR3aBestSummary {
                    best_amount,
                    best_gross_negative: (sf & MDBX_R3A_TS_OUT_BEST_GROSS_NEG) != 0,
                    best_gross_abs,
                    best_gas_used,
                    best_pre_balance,
                    best_post_balance,
                })
            } else {
                None
            };
            let fine_probes = if (sf & MDBX_R3A_TS_OUT_HAS_FINE_PROBES) != 0 {
                let fp_count = r.read_u16()? as usize;
                if fp_count > MAX_R3A_FINE_PROBES {
                    return Err(WireError::CountLimitExceeded {
                        label: "mdbx_r3a_fine_probes",
                        count: fp_count,
                        max: MAX_R3A_FINE_PROBES,
                    });
                }
                let mut probes = Vec::with_capacity(bounded_cap(fp_count, r.remaining(), 32));
                for _ in 0..fp_count {
                    probes.push(r.read_u256()?);
                }
                probes
            } else {
                Vec::new()
            };
            let x_vertex = if (sf & MDBX_R3A_TS_OUT_HAS_X_VERTEX) != 0 {
                Some(r.read_u256()?)
            } else {
                None
            };
            let trials_run = if (sf & MDBX_R3A_TS_OUT_HAS_TRIALS_RUN) != 0 {
                Some(r.read_u32()?)
            } else {
                None
            };
            Some(WireMdbxR3aTwoStageSummary {
                pruned_stage,
                best,
                fine_probes,
                x_vertex,
                trials_run,
            })
        } else {
            None
        };

        cycles.push(WireMdbxR3aCycleOutcome {
            id,
            ok: (cf & MDBX_R3A_CYC_OUT_OK) != 0,
            trials,
            two_stage,
        });
    }
    r.finish()?;
    Ok(WireMdbxR3aResp {
        ok: (flags & MDBX_RESP_FLAG_OK) != 0,
        stale_tip: (flags & MDBX_RESP_FLAG_STALE_TIP) != 0,
        state_masking_active: (flags & MDBX_RESP_FLAG_STATE_MASKING_ACTIVE) != 0,
        fallback_reason,
        missing_code_bundle_ids,
        cycles,
        l2_mdbx_reads,
        exec_ms,
    })
}

// ---------------------------------------------------------------------------
// Comprehensive Round-Trip & Malformed/Fuzz Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_env() -> WireTargetEnv {
        WireTargetEnv {
            number: 26_685_500,
            timestamp: 1_797_937_205,
            gas_limit: 36_000_000,
            base_fee_per_gas: 1_234_567_890,
            fee_recipient: Address::repeat_byte(0x48),
            prevrandao: Some(B256::repeat_byte(0x11)),
            excess_blob_gas: 393_216,
        }
    }

    #[test]
    fn r2_req_full_and_diff_roundtrip() {
        let req_full = WireRunR2Req {
            flags: R2_FLAG_HAS_SESSION | R2_FLAG_RESET_SESSION,
            chain_id: 1,
            parent_hash: B256::repeat_byte(0xaa),
            target_env: sample_env(),
            session_id: 7,
            frame_seq: 42,
            max_threads: Some(6),
            deadline_ms_from_now: Some(150),
            required_code_bundle_ids: vec![
                WireBundleId::Hash(B256::repeat_byte(0xcc)),
                WireBundleId::Text("custom-bundle".to_string()),
            ],
            shared_overrides: WireSharedOverrides::Full(vec![
                WireAccountOverride {
                    address: Address::repeat_byte(0x01),
                    balance: Some(U256::from(10_000_000_000_000_000_000u128)),
                    nonce: Some(9),
                    inline_code: None,
                    code_bundle_id: Some(WireBundleId::Hash(B256::repeat_byte(0xdd))),
                    state_diff: vec![(U256::from(0), U256::from(123456)), (U256::from(7), U256::ZERO)],
                },
                WireAccountOverride {
                    address: Address::repeat_byte(0x02),
                    balance: None,
                    nonce: None,
                    inline_code: Some(vec![0x60, 0x00, 0x60, 0x00, 0xf3]),
                    code_bundle_id: None,
                    state_diff: vec![],
                },
            ]),
            envelopes: vec![
                WireEnvelope {
                    id: Some("r2-p0".to_string()),
                    local_overrides: vec![WireAccountOverride {
                        address: Address::repeat_byte(0x99),
                        balance: Some(U256::ZERO),
                        nonce: Some(0),
                        inline_code: None,
                        code_bundle_id: Some(WireBundleId::Hash(B256::repeat_byte(0xee))),
                        state_diff: vec![],
                    }],
                    calls: vec![
                        WireCall::Template {
                            template_id: 12,
                            value_override: None,
                            gas_limit_override: Some(2_500_000),
                            gas_price: Some(1_000_000_000),
                        },
                        WireCall::Inline {
                            from: Address::repeat_byte(0x11),
                            to: Address::repeat_byte(0x22),
                            value: U256::from(77),
                            gas_limit: 500_000,
                            gas_price: None,
                            data: Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
                        },
                    ],
                },
            ],
        };
        let encoded = encode_run_r2_req(&req_full);
        let decoded = decode_run_r2_req(&encoded).unwrap();
        assert_eq!(decoded, req_full);

        // Diff variant
        let req_diff = WireRunR2Req {
            flags: R2_FLAG_HAS_SESSION | R2_FLAG_FRAME_DIFF,
            shared_overrides: WireSharedOverrides::Diff(WireFrameDiff {
                removed_addrs: vec![Address::repeat_byte(0x03)],
                removed_slots: vec![(Address::repeat_byte(0x01), U256::from(7))],
                upserted_overrides: vec![WireAccountOverride {
                    address: Address::repeat_byte(0x01),
                    balance: None,
                    nonce: None,
                    inline_code: None,
                    code_bundle_id: None,
                    state_diff: vec![(U256::from(0), U256::from(999999))],
                }],
            }),
            ..req_full
        };
        let enc_diff = encode_run_r2_req(&req_diff);
        let dec_diff = decode_run_r2_req(&enc_diff).unwrap();
        assert_eq!(dec_diff, req_diff);
    }

    #[test]
    fn r2_resp_and_r3a_roundtrip() {
        let r2_resp = WireRunR2Resp {
            flags: 0,
            spec_tag: SPEC_TAG_OSAKA,
            parent_hash: B256::repeat_byte(0xab),
            witness_hits: 52,
            witness_misses: 8,
            exec_ms: 1.425,
            missing_code_bundle_ids: vec![],
            outcomes: vec![
                WireEnvelopeOutcome {
                    id: None,
                    ok: true,
                    timed_out: false,
                    miss: None,
                    evm_error: None,
                    calls: vec![WireCallOutcome {
                        status_ok: true,
                        gas_used: 185_231,
                        pre_refund_inner_gas_used: Some(161_000),
                        return_data: Bytes::from_static(&[1, 2, 3, 4]),
                        error: None,
                    }],
                },
                WireEnvelopeOutcome {
                    id: Some("miss-1".to_string()),
                    ok: false,
                    timed_out: false,
                    miss: Some(WireMissInfo {
                        kind: MISS_KIND_STORAGE,
                        message: "cache-only storage miss".to_string(),
                        address: Some(Address::repeat_byte(0x55)),
                        slot: Some(U256::from(42)),
                    }),
                    evm_error: None,
                    calls: vec![],
                },
            ],
        };
        let enc = encode_run_r2_resp(&r2_resp);
        assert_eq!(decode_run_r2_resp(&enc).unwrap(), r2_resp);

        let r3a_req = WireRunR3aReq {
            flags: R3A_FLAG_HAS_SESSION | R3A_FLAG_RESET_SESSION,
            chain_id: 1,
            parent_hash: B256::repeat_byte(0xbb),
            target_env: sample_env(),
            session_id: 2,
            frame_seq: 99,
            max_threads: Some(4),
            deadline_ms_from_now: Some(80),
            required_code_bundle_ids: vec![WireBundleId::Hash(B256::repeat_byte(0x12))],
            shared_overrides: WireSharedOverrides::Full(vec![]),
            cycles: vec![
                WireR3aCycleInput {
                    id: "c0".to_string(),
                    profit_token: Address::repeat_byte(0xaa),
                    executor: Address::repeat_byte(0xbb),
                    owner: Address::repeat_byte(0xcc),
                    pre_balance_slot: Some(U256::from(3)),
                    gas_limit: 16_777_216,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    local_overrides: vec![],
                    body: WireR3aCycleBody::TemplateId {
                        template_id: 5,
                        amounts: vec![U256::from(1000u64), U256::from(5000u64)],
                    },
                },
                WireR3aCycleInput {
                    id: "c1".to_string(),
                    profit_token: Address::repeat_byte(0xaa),
                    executor: Address::repeat_byte(0xbb),
                    owner: Address::repeat_byte(0xcc),
                    pre_balance_slot: None,
                    gas_limit: 8_000_000,
                    gas_price: None,
                    value: U256::from(1),
                    local_overrides: vec![],
                    body: WireR3aCycleBody::ExplicitCalls(vec![WireR3aExplicitCall {
                        amount: Some(WireR3aAmount::Text("0x2a".to_string())),
                        value: Some(U256::from(2)),
                        gas_limit: Some(7_000_000),
                        gas_price: Some(2_000_000_000),
                        data: Bytes::from_static(&[0xba, 0x7c, 0x20, 0x00]),
                    }]),
                },
            ],
        };
        let enc_r3a = encode_run_r3a_req(&r3a_req);
        assert_eq!(decode_run_r3a_req(&enc_r3a).unwrap(), r3a_req);

        let r3a_resp = WireRunR3aResp {
            flags: R3A_RESP_FLAG_OK,
            spec_tag: SPEC_TAG_OSAKA,
            parent_hash: B256::repeat_byte(0xbb),
            exec_ms: 2.5,
            missing_code_bundle_ids: vec![],
            top_miss: None,
            cycles: vec![WireR3aCycleOutcome {
                ok: true,
                miss: None,
                trials: vec![
                    WireR3aTrialOutcome {
                        amount: WireR3aAmount::U256(U256::from(1000u64)),
                        ok: true,
                        timed_out: false,
                        miss: None,
                        evm_error: None,
                        exec: Some(WireR3aExecFields {
                            status_ok: true,
                            gas_used: 312_000,
                            pre_refund_inner_gas_used: Some(290_000),
                            pre_balance: U256::from(100),
                            post_balance: U256::from(250),
                            gross_profit_negative: false,
                            gross_profit_abs: U256::from(150),
                            return_data: Bytes::from_static(&[0x01]),
                            error: None,
                        }),
                    },
                    WireR3aTrialOutcome {
                        amount: WireR3aAmount::U256(U256::from(5000u64)),
                        ok: true,
                        timed_out: false,
                        miss: None,
                        evm_error: None,
                        exec: Some(WireR3aExecFields {
                            status_ok: true,
                            gas_used: 312_000,
                            pre_refund_inner_gas_used: Some(290_000),
                            pre_balance: U256::from(100),
                            post_balance: U256::from(40),
                            gross_profit_negative: true,
                            gross_profit_abs: U256::from(60),
                            return_data: Bytes::new(),
                            error: None,
                        }),
                    },
                ],
            }],
        };
        let enc_r3a_resp = encode_run_r3a_resp(&r3a_resp);
        assert_eq!(decode_run_r3a_resp(&enc_r3a_resp).unwrap(), r3a_resp);
    }

    #[test]
    fn base_block_patch_and_templates_roundtrip() {
        let base_req = WireApplyBaseBlockReq {
            is_reorg: true,
            chain_id: 1,
            parent_hash: B256::repeat_byte(0x10),
            target_env: sample_env(),
            code_bundles: vec![WireCodeBundle {
                id: WireBundleId::Hash(B256::repeat_byte(0x20)),
                code: vec![0x60, 0x01, 0x00],
            }],
            base_accounts: vec![
                WireBaseAccount {
                    address: Address::repeat_byte(0x30),
                    exists: Some(false),
                    balance: None,
                    nonce: None,
                    code: None,
                    reuse_cached_code: false,
                },
                WireBaseAccount {
                    address: Address::repeat_byte(0x31),
                    exists: Some(true),
                    balance: Some(U256::from(123)),
                    nonce: Some(4),
                    code: None,
                    reuse_cached_code: true,
                },
            ],
            base_storage: vec![(Address::repeat_byte(0x31), U256::from(1), U256::from(2))],
            base_block_hashes: vec![(26_685_499, B256::repeat_byte(0x10))],
        };
        let enc = encode_apply_base_block_req(&base_req);
        assert_eq!(decode_apply_base_block_req(&enc).unwrap(), base_req);

        let patch_req = WireMergeLearnedPatchReq {
            parent_hash: B256::repeat_byte(0x10),
            accounts: base_req.base_accounts.clone(),
            storage: base_req.base_storage.clone(),
            block_hashes: base_req.base_block_hashes.clone(),
        };
        let enc_p = encode_merge_learned_patch_req(&patch_req);
        assert_eq!(decode_merge_learned_patch_req(&enc_p).unwrap(), patch_req);

        let probe_defs = vec![WireProbeTemplateDef {
            from: Address::repeat_byte(0x01),
            to: Address::repeat_byte(0x02),
            value: U256::ZERO,
            default_gas_limit: 2_000_000,
            data: Bytes::from_static(&[0xaa, 0xbb, 0xcc]),
        }];
        let enc_pt = encode_register_probe_templates_req(&probe_defs);
        assert_eq!(decode_register_probe_templates_req(&enc_pt).unwrap(), probe_defs);

        let r3a_defs = vec![WireR3aTemplateDef {
            patch_offsets16: vec![4, 36],
            patch_offsets32: vec![68],
            template_calldata: vec![0u8; 128],
        }];
        let enc_rt = encode_register_r3a_templates_req(&r3a_defs);
        assert_eq!(decode_register_r3a_templates_req(&enc_rt).unwrap(), r3a_defs);
    }

    #[test]
    fn malformed_truncated_and_fuzzed_buffers_never_panic() {
        // 1. Empty & bad magic/version/kind
        assert!(matches!(decode_run_r2_req(&[]), Err(WireError::TooShort { .. })));
        assert!(matches!(decode_run_r2_req(b"BAD!1234"), Err(WireError::InvalidMagic(_))));
        let mut bad_ver = vec![b'M', b'V', b'W', b'1', 2, 0, MSG_RUN_R2_REQ, 0];
        assert!(matches!(decode_run_r2_req(&bad_ver), Err(WireError::UnsupportedVersion(2))));
        bad_ver[4] = 1;
        bad_ver[6] = MSG_RUN_R3A_REQ;
        assert!(matches!(decode_run_r2_req(&bad_ver), Err(WireError::UnexpectedKind { .. })));

        // 2. Truncate a valid message at EVERY single byte offset -> must return Err cleanly.
        let valid = encode_run_r2_req(&WireRunR2Req {
            flags: R2_FLAG_HAS_SESSION,
            chain_id: 1,
            parent_hash: B256::repeat_byte(0xaa),
            target_env: sample_env(),
            session_id: 1,
            frame_seq: 1,
            max_threads: Some(3),
            deadline_ms_from_now: Some(50),
            required_code_bundle_ids: vec![WireBundleId::Hash(B256::repeat_byte(0x11))],
            shared_overrides: WireSharedOverrides::Full(vec![WireAccountOverride {
                address: Address::repeat_byte(0x01),
                balance: Some(U256::from(1)),
                nonce: Some(2),
                inline_code: None,
                code_bundle_id: Some(WireBundleId::Hash(B256::repeat_byte(0x22))),
                state_diff: vec![(U256::from(5), U256::from(6))],
            }]),
            envelopes: vec![WireEnvelope {
                id: Some("e0".to_string()),
                local_overrides: vec![],
                calls: vec![WireCall::Inline {
                    from: Address::repeat_byte(0x01),
                    to: Address::repeat_byte(0x02),
                    value: U256::from(3),
                    gas_limit: 100_000,
                    gas_price: Some(10),
                    data: Bytes::from_static(&[1, 2, 3, 4, 5]),
                }],
            }],
        });
        for cut in 0..valid.len() {
            assert!(
                decode_run_r2_req(&valid[..cut]).is_err(),
                "truncated R2 req at {cut} must fail"
            );
        }
        // Trailing garbage must fail.
        let mut with_tail = valid.clone();
        with_tail.push(0x00);
        assert!(matches!(decode_run_r2_req(&with_tail), Err(WireError::TrailingBytes(1))));

        // 3. Conflicting inline_code + code_bundle_id mask rejected cleanly.
        let mut conflict = valid.clone();
        // Locate override mask byte (0x01 | 0x02 | 0x08 | 0x10 = 0x1b) and set OV_MASK_INLINE_CODE too.
        let pos = conflict
            .windows(21)
            .position(|w| w[..20] == [0x01u8; 20] && w[20] == (OV_MASK_BALANCE | OV_MASK_NONCE | OV_MASK_CODE_BUNDLE_ID | OV_MASK_STATE_DIFF))
            .unwrap();
        conflict[pos + 20] |= OV_MASK_INLINE_CODE;
        assert!(matches!(decode_run_r2_req(&conflict), Err(WireError::ConflictingOverrideCode)));

        // 4. Deterministic pseudo-random fuzzing across all decoders (must never panic).
        let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next_byte = || -> u8 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed & 0xff) as u8
        };
        for iter in 0..500 {
            let len = (iter % 256) + 8;
            let mut fuzzed = vec![0u8; len];
            for b in &mut fuzzed {
                *b = next_byte();
            }
            // Also test valid header + fuzzed body on every kind!
            if iter % 2 == 0 {
                fuzzed[0..4].copy_from_slice(&WIRE_MAGIC);
                fuzzed[4..6].copy_from_slice(&WIRE_VERSION.to_le_bytes());
                fuzzed[6] = ((iter / 2) % 10 + 1) as u8;
            }
            let _ = decode_run_r2_req(&fuzzed);
            let _ = decode_run_r2_resp(&fuzzed);
            let _ = decode_run_r3a_req(&fuzzed);
            let _ = decode_run_r3a_resp(&fuzzed);
            let _ = decode_register_probe_templates_req(&fuzzed);
            let _ = decode_register_r3a_templates_req(&fuzzed);
            let _ = decode_apply_base_block_req(&fuzzed);
            let _ = decode_apply_base_block_resp(&fuzzed);
            let _ = decode_merge_learned_patch_req(&fuzzed);
            let _ = decode_merge_learned_patch_resp(&fuzzed);
        }
    }

    #[test]
    fn mdbx_msgs_11_to_16_roundtrip_and_bounds_rejection() {
        // 1. MSG 11 / 12: DirtyEdge req & resp (with witnessedSlots, unwitnessed flag, harness_addresses, state_clear, blob_base_fee)
        let de_req = WireMdbxDirtyEdgeReq {
            chain_id: 1,
            parent_hash: B256::repeat_byte(0x42),
            target_env: sample_env(),
            blob_base_fee: Some(1_000_000_000_000u128),
            required_code_bundle_ids: vec![
                WireBundleId::Hash(B256::repeat_byte(0x11)),
                WireBundleId::Text("b_owner_01".to_string()),
            ],
            shared_state_overrides: vec![
                WireMdbxAccountOverride {
                    address: Address::repeat_byte(0x10),
                    balance: Some(U256::from(10_000_000_000u64)),
                    nonce: Some(3),
                    inline_code: None,
                    code_bundle_id: Some(WireBundleId::Text("b_owner_01".to_string())),
                    state_clear: false,
                    state_diff: vec![(U256::from(1), U256::from(999))],
                },
                WireMdbxAccountOverride {
                    address: Address::repeat_byte(0x11),
                    balance: None,
                    nonce: None,
                    inline_code: Some(vec![0x60, 0x00, 0xf3]),
                    code_bundle_id: None,
                    state_clear: true,
                    state_diff: vec![],
                },
            ],
            default_recorder_code_bundle_id: Some(WireBundleId::Text("b_rec_01".to_string())),
            harness_addresses: vec![Address::repeat_byte(0x10), Address::repeat_byte(0x12)],
            edges: vec![
                WireMdbxDirtyEdgeInput {
                    id: Some("p0".to_string()),
                    from: Address::repeat_byte(0x10),
                    to: Address::repeat_byte(0x10),
                    data: Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
                    value: U256::ZERO,
                    gas_limit: 4_000_000,
                    gas_price: Some(1_000_000_000),
                    recorder: Some(Address::repeat_byte(0x33)),
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                },
                WireMdbxDirtyEdgeInput {
                    id: None,
                    from: Address::repeat_byte(0x10),
                    to: Address::repeat_byte(0x20),
                    data: Bytes::from_static(&[0x01, 0x02]),
                    value: U256::from(55u64),
                    gas_limit: 500_000,
                    gas_price: None,
                    recorder: Some(Address::repeat_byte(0x34)),
                    recorder_code_bundle_id: Some(WireBundleId::Hash(B256::repeat_byte(0xab))),
                    extra_overrides: vec![WireMdbxAccountOverride {
                        address: Address::repeat_byte(0x44),
                        balance: None,
                        nonce: None,
                        inline_code: None,
                        code_bundle_id: None,
                        state_clear: false,
                        state_diff: vec![(U256::from(7), U256::from(8))],
                    }],
                },
            ],
            max_threads: Some(8),
            deadline_ms_from_now: Some(250),
            skip_witness: false,
            touched_accounts_aware: false,
        };
        let enc_de_req = encode_mdbx_dirty_edge_req(&de_req);
        assert_eq!(decode_mdbx_dirty_edge_req(&enc_de_req).unwrap(), de_req);

        // Verify MDBX_REQ_FLAG_SKIP_WITNESS & MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE round-trip
        // with zero extra bytes & preserve legacy compatibility
        let mut de_req_skip = de_req.clone();
        de_req_skip.skip_witness = true;
        let enc_de_req_skip = encode_mdbx_dirty_edge_req(&de_req_skip);
        assert_eq!(enc_de_req_skip.len(), enc_de_req.len());
        assert_eq!(enc_de_req_skip[7], enc_de_req[7] | MDBX_REQ_FLAG_SKIP_WITNESS);
        assert_eq!(decode_mdbx_dirty_edge_req(&enc_de_req_skip).unwrap(), de_req_skip);

        let mut de_req_aware = de_req.clone();
        de_req_aware.touched_accounts_aware = true;
        let enc_de_req_aware = encode_mdbx_dirty_edge_req(&de_req_aware);
        assert_eq!(enc_de_req_aware.len(), enc_de_req.len());
        assert_eq!(
            enc_de_req_aware[7],
            enc_de_req[7] | MDBX_REQ_FLAG_TOUCHED_ACCOUNTS_AWARE
        );
        assert_eq!(
            decode_mdbx_dirty_edge_req(&enc_de_req_aware).unwrap(),
            de_req_aware
        );

        // Reserved bits 3 (MSG 15 only), 5 (0x20), and 7 (0x80) must still be rejected on MSG 11
        for reserved_bit in [MDBX_REQ_FLAG_HAS_TWO_STAGE, 1 << 5, 1 << 7] {
            let mut bad_de_flags = enc_de_req_skip.clone();
            bad_de_flags[7] |= reserved_bit;
            assert!(matches!(
                decode_mdbx_dirty_edge_req(&bad_de_flags),
                Err(WireError::InvalidEnumTag {
                    label: "mdbx_dirty_edge_req_flags",
                    ..
                })
            ));
        }

        let de_resp = WireMdbxDirtyEdgeResp {
            ok: true,
            stale_tip: false,
            state_masking_active: false,
            fallback_reason: None,
            missing_code_bundle_ids: vec![],
            threads_used: 8,
            results: vec![
                WireMdbxDirtyEdgeOutcome {
                    id: Some("p0".to_string()),
                    ok: true,
                    status_ok: true,
                    gas_used: 120_000,
                    return_data: Bytes::from_static(&[0xaa, 0xbb, 0xcc]),
                    error: None,
                    witnessed_slots: vec![
                        (Address::repeat_byte(0x77), B256::ZERO),
                        (Address::repeat_byte(0x88), B256::repeat_byte(0x01)),
                    ],
                    touched_accounts: vec![
                        Address::repeat_byte(0x77),
                        Address::repeat_byte(0x88),
                    ],
                    unwitnessed_account_read: false,
                    revert_witness_eligible: false,
                },
                WireMdbxDirtyEdgeOutcome {
                    id: None,
                    ok: true,
                    status_ok: false,
                    gas_used: 55_000,
                    return_data: Bytes::from_static(&[0x08, 0xc3, 0x79, 0xa0]),
                    error: Some("revert".to_string()),
                    witnessed_slots: vec![],
                    touched_accounts: vec![],
                    unwitnessed_account_read: true,
                    revert_witness_eligible: false,
                },
                WireMdbxDirtyEdgeOutcome {
                    id: Some("p-det-revert".to_string()),
                    ok: true,
                    status_ok: false,
                    gas_used: 62_000,
                    return_data: Bytes::from_static(&[0x08, 0xc3, 0x79, 0xa0]),
                    error: Some("revert".to_string()),
                    witnessed_slots: vec![(Address::repeat_byte(0x77), B256::ZERO)],
                    touched_accounts: vec![
                        Address::repeat_byte(0x77),
                        Address::repeat_byte(0x99),
                    ],
                    unwitnessed_account_read: false,
                    revert_witness_eligible: true,
                },
            ],
            l2_mdbx_reads: 42,
            exec_ms: 3.125,
        };
        let enc_de_resp = encode_mdbx_dirty_edge_resp(&de_resp);
        assert_eq!(decode_mdbx_dirty_edge_resp(&enc_de_resp).unwrap(), de_resp);

        // Fallback response with stale_tip + state_masking_active + fallback_reason + missing bundles
        let de_resp_fb = WireMdbxDirtyEdgeResp {
            ok: false,
            stale_tip: true,
            state_masking_active: true,
            fallback_reason: Some("stale_tip:parent=0x42".to_string()),
            missing_code_bundle_ids: vec!["b_missing".to_string()],
            threads_used: 0,
            results: vec![],
            l2_mdbx_reads: 0,
            exec_ms: 0.125,
        };
        let enc_de_fb = encode_mdbx_dirty_edge_resp(&de_resp_fb);
        assert_eq!(decode_mdbx_dirty_edge_resp(&enc_de_fb).unwrap(), de_resp_fb);

        // 2. MSG 13 / 14: R2 Envelopes req & resp
        let r2_req = WireMdbxR2Req {
            chain_id: 1,
            parent_hash: B256::repeat_byte(0xaa),
            target_env: sample_env(),
            blob_base_fee: None,
            required_code_bundle_ids: vec![WireBundleId::Text("b_v4".to_string())],
            shared_state_overrides: de_req.shared_state_overrides.clone(),
            envelopes: vec![WireMdbxR2EnvelopeInput {
                id: Some("sb-0".to_string()),
                state_overrides: vec![WireMdbxAccountOverride {
                    address: Address::repeat_byte(0x99),
                    balance: Some(U256::ZERO),
                    nonce: Some(0),
                    inline_code: None,
                    code_bundle_id: Some(WireBundleId::Text("b_rec".to_string())),
                    state_clear: false,
                    state_diff: vec![],
                }],
                calls: vec![WireMdbxR2CallInput {
                    from: Address::repeat_byte(0x10),
                    to: Address::repeat_byte(0x20),
                    data: Bytes::from_static(&[0x12, 0x34, 0x56, 0x78]),
                    value: U256::from(100u64),
                    gas_limit: 2_000_000,
                    gas_price: Some(1_500_000_000),
                }],
            }],
            max_threads: Some(6),
            deadline_ms_from_now: Some(150),
        };
        let enc_r2_req = encode_mdbx_r2_req(&r2_req);
        assert_eq!(decode_mdbx_r2_req(&enc_r2_req).unwrap(), r2_req);

        let r2_resp = WireMdbxR2Resp {
            ok: true,
            stale_tip: false,
            state_masking_active: false,
            fallback_reason: None,
            missing_code_bundle_ids: vec![],
            outcomes: vec![
                WireMdbxR2EnvelopeOutcome {
                    id: Some("sb-0".to_string()),
                    ok: true,
                    timed_out: false,
                    evm_error: None,
                    calls: vec![WireCallOutcome {
                        status_ok: true,
                        gas_used: 180_000,
                        pre_refund_inner_gas_used: Some(155_000),
                        return_data: Bytes::from_static(&[0x00, 0x01]),
                        error: None,
                    }],
                },
                WireMdbxR2EnvelopeOutcome {
                    id: None,
                    ok: false,
                    timed_out: true,
                    evm_error: Some("timeout".to_string()),
                    calls: vec![],
                },
            ],
            l2_mdbx_reads: 17,
            exec_ms: 1.75,
        };
        let enc_r2_resp = encode_mdbx_r2_resp(&r2_resp);
        assert_eq!(decode_mdbx_r2_resp(&enc_r2_resp).unwrap(), r2_resp);

        // 3. MSG 15 / 16: R3a Sizing req & resp
        let r3a_req = WireMdbxR3aReq {
            chain_id: 1,
            parent_hash: B256::repeat_byte(0xcc),
            target_env: sample_env(),
            blob_base_fee: Some(42u128),
            required_code_bundle_ids: vec![WireBundleId::Hash(B256::repeat_byte(0x55))],
            state_overrides: de_req.shared_state_overrides.clone(),
            cycles: vec![
                WireMdbxR3aCycleInput {
                    id: Some("cyc-tmpl".to_string()),
                    profit_token: Address::repeat_byte(0xa1),
                    executor: Address::repeat_byte(0xa2),
                    owner: Address::repeat_byte(0xa3),
                    pre_balance_slot: Some(U256::from(9u64)),
                    gas_limit: 1_500_000,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    max_amount_in: None,
                    state_overrides: vec![],
                    conflict_resources: vec![],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![4],
                        min_return_offsets32: vec![],
                        template_calldata: vec![0xaa; 40],
                        amounts: vec![U256::from(1_000u64), U256::from(5_000u64)],
                    },
                },
                WireMdbxR3aCycleInput {
                    id: Some("cyc-explicit".to_string()),
                    profit_token: Address::ZERO,
                    executor: Address::repeat_byte(0xa2),
                    owner: Address::repeat_byte(0xa3),
                    pre_balance_slot: None,
                    gas_limit: 800_000,
                    gas_price: None,
                    value: U256::from(10u64),
                    max_amount_in: None,
                    state_overrides: vec![],
                    conflict_resources: vec![],
                    body: WireMdbxR3aCycleBody::ExplicitCalls(vec![
                        WireR3aExplicitCall {
                            amount: Some(WireR3aAmount::U256(U256::from(1234u64))),
                            value: Some(U256::ZERO),
                            gas_limit: Some(500_000),
                            gas_price: Some(2_000_000_000),
                            data: Bytes::from_static(&[0x11, 0x22]),
                        },
                        WireR3aExplicitCall {
                            amount: Some(WireR3aAmount::Text("custom-label".to_string())),
                            value: None,
                            gas_limit: None,
                            gas_price: None,
                            data: Bytes::new(),
                        },
                    ]),
                },
                WireMdbxR3aCycleInput {
                    id: None,
                    profit_token: Address::ZERO,
                    executor: Address::repeat_byte(0xa2),
                    owner: Address::repeat_byte(0xa3),
                    pre_balance_slot: None,
                    gas_limit: 800_000,
                    gas_price: None,
                    value: U256::ZERO,
                    max_amount_in: None,
                    state_overrides: vec![],
                    conflict_resources: vec![],
                    body: WireMdbxR3aCycleBody::Empty,
                },
            ],
            max_threads: Some(4),
            deadline_ms_from_now: Some(90),
            two_stage: None,
        };
        let enc_r3a_req = encode_mdbx_r3a_req(&r3a_req);
        assert_eq!(decode_mdbx_r3a_req(&enc_r3a_req).unwrap(), r3a_req);

        let r3a_resp = WireMdbxR3aResp {
            ok: true,
            stale_tip: false,
            state_masking_active: false,
            fallback_reason: None,
            missing_code_bundle_ids: vec![],
            cycles: vec![WireMdbxR3aCycleOutcome {
                id: Some("cyc-tmpl".to_string()),
                ok: true,
                trials: vec![
                    WireMdbxR3aTrialOutcome {
                        amount: WireR3aAmount::U256(U256::from(1_000u64)),
                        ok: true,
                        timed_out: false,
                        not_run: false,
                        evm_error: None,
                        exec: Some(WireR3aExecFields {
                            status_ok: true,
                            gas_used: 210_000,
                            pre_refund_inner_gas_used: Some(185_000),
                            pre_balance: U256::from(500u64),
                            post_balance: U256::from(900u64),
                            gross_profit_negative: false,
                            gross_profit_abs: U256::from(400u64),
                            return_data: Bytes::from_static(&[0x01]),
                            error: None,
                        }),
                    },
                    WireMdbxR3aTrialOutcome {
                        amount: WireR3aAmount::Text("custom-label".to_string()),
                        ok: true,
                        timed_out: false,
                        not_run: false,
                        evm_error: None,
                        exec: Some(WireR3aExecFields {
                            status_ok: false,
                            gas_used: 90_000,
                            pre_refund_inner_gas_used: Some(68_000),
                            pre_balance: U256::from(500u64),
                            post_balance: U256::from(400u64),
                            gross_profit_negative: true,
                            gross_profit_abs: U256::from(100u64),
                            return_data: Bytes::new(),
                            error: Some("revert".to_string()),
                        }),
                    },
                    WireMdbxR3aTrialOutcome {
                        amount: WireR3aAmount::U256(U256::from(5_000u64)),
                        ok: true,
                        timed_out: false,
                        not_run: true,
                        evm_error: None,
                        exec: None,
                    },
                    WireMdbxR3aTrialOutcome {
                        amount: WireR3aAmount::U256(U256::from(10_000u64)),
                        ok: false,
                        timed_out: true,
                        not_run: true,
                        evm_error: None,
                        exec: None,
                    },
                ],
                two_stage: None,
            }],
            l2_mdbx_reads: 99,
            exec_ms: 2.25,
        };
        let enc_r3a_resp = encode_mdbx_r3a_resp(&r3a_resp);
        assert_eq!(decode_mdbx_r3a_resp(&enc_r3a_resp).unwrap(), r3a_resp);

        // 4. Truncation at EVERY byte offset + trailing byte rejection across all 6 messages!
        for cut in 0..enc_de_req.len() {
            assert!(decode_mdbx_dirty_edge_req(&enc_de_req[..cut]).is_err());
        }
        for cut in 0..enc_de_resp.len() {
            assert!(decode_mdbx_dirty_edge_resp(&enc_de_resp[..cut]).is_err());
        }
        for cut in 0..enc_r2_req.len() {
            assert!(decode_mdbx_r2_req(&enc_r2_req[..cut]).is_err());
        }
        for cut in 0..enc_r2_resp.len() {
            assert!(decode_mdbx_r2_resp(&enc_r2_resp[..cut]).is_err());
        }
        for cut in 0..enc_r3a_req.len() {
            assert!(decode_mdbx_r3a_req(&enc_r3a_req[..cut]).is_err());
        }
        for cut in 0..enc_r3a_resp.len() {
            assert!(decode_mdbx_r3a_resp(&enc_r3a_resp[..cut]).is_err());
        }
        for (buf, check) in [
            (&enc_de_req, (|b: &[u8]| decode_mdbx_dirty_edge_req(b).is_err()) as fn(&[u8]) -> bool),
            (&enc_de_resp, |b| decode_mdbx_dirty_edge_resp(b).is_err()),
            (&enc_r2_req, |b| decode_mdbx_r2_req(b).is_err()),
            (&enc_r2_resp, |b| decode_mdbx_r2_resp(b).is_err()),
            (&enc_r3a_req, |b| decode_mdbx_r3a_req(b).is_err()),
            (&enc_r3a_resp, |b| decode_mdbx_r3a_resp(b).is_err()),
        ] {
            let mut tail = buf.clone();
            tail.push(0x00);
            assert!(check(&tail), "trailing byte must be rejected");
        }

        // 5. witnessed_slots overflow (> MAX_WITNESSED_SLOTS = 256) rejected cleanly!
        let mut overflow_w = WireWriter::with_capacity(64);
        overflow_w.write_header(MSG_MDBX_DIRTY_EDGE_RESP, MDBX_RESP_FLAG_OK);
        overflow_w.write_u32(1); // threads_used
        overflow_w.write_u64(0); // l2_mdbx_reads
        overflow_w.write_f64(0.1); // exec_ms
        overflow_w.write_u16(0); // missing bundles
        overflow_w.write_u32(1); // 1 result
        overflow_w.write_u8(DE_OUT_OK | DE_OUT_STATUS_OK | DE_OUT_HAS_WITNESSED_SLOTS);
        overflow_w.write_u64(21_000); // gas_used
        overflow_w.write_bytes_u32(&[]); // return_data
        overflow_w.write_u16((MAX_WITNESSED_SLOTS + 1) as u16); // 257 > 256!
        assert!(matches!(
            decode_mdbx_dirty_edge_resp(&overflow_w.into_vec()),
            Err(WireError::CountLimitExceeded {
                label: "witnessed_slots",
                count: 257,
                max: 256
            })
        ));

        // 5b. Direct encoder fail-closed: witnessed_slots.len() > 256 MUST set unwitnessed_account_read=true & emit 0 slots (never silently truncate)!
        let slots_257: Vec<(Address, B256)> = (0u64..=MAX_WITNESSED_SLOTS as u64)
            .map(|i| (Address::repeat_byte(0x77), B256::from(U256::from(i).to_be_bytes::<32>())))
            .collect();
        let enc_overflow_fail_closed = encode_mdbx_dirty_edge_resp(&WireMdbxDirtyEdgeResp {
            ok: true,
            stale_tip: false,
            state_masking_active: false,
            fallback_reason: None,
            missing_code_bundle_ids: vec![],
            threads_used: 1,
            results: vec![WireMdbxDirtyEdgeOutcome {
                id: Some("e-257".to_string()),
                ok: true,
                status_ok: true,
                gas_used: 50_000,
                return_data: Bytes::from_static(&[0x01]),
                error: None,
                witnessed_slots: slots_257,
                touched_accounts: vec![Address::repeat_byte(0x77)],
                unwitnessed_account_read: false,
                revert_witness_eligible: false,
            }],
            l2_mdbx_reads: 1,
            exec_ms: 0.5,
        });
        let dec_overflow_fail_closed = decode_mdbx_dirty_edge_resp(&enc_overflow_fail_closed).unwrap();
        assert_eq!(dec_overflow_fail_closed.results.len(), 1);
        assert!(dec_overflow_fail_closed.results[0].unwitnessed_account_read);
        assert!(dec_overflow_fail_closed.results[0].witnessed_slots.is_empty());
        assert!(dec_overflow_fail_closed.results[0].touched_accounts.is_empty());

        // 5c. touched_accounts overflow (> MAX_TOUCHED_ACCOUNTS = 256) rejected on decode AND
        //     fails closed on encode; Halt/OOG with revert_witness_eligible=true strips witness!
        let mut ta_overflow_w = WireWriter::with_capacity(128);
        ta_overflow_w.write_header(MSG_MDBX_DIRTY_EDGE_RESP, MDBX_RESP_FLAG_OK);
        ta_overflow_w.write_u32(1);
        ta_overflow_w.write_u64(0);
        ta_overflow_w.write_f64(0.1);
        ta_overflow_w.write_u16(0);
        ta_overflow_w.write_u32(1);
        ta_overflow_w.write_u8(
            DE_OUT_OK | DE_OUT_STATUS_OK | DE_OUT_HAS_WITNESSED_SLOTS | DE_OUT_HAS_TOUCHED_ACCOUNTS,
        );
        ta_overflow_w.write_u64(21_000);
        ta_overflow_w.write_bytes_u32(&[]);
        ta_overflow_w.write_u16(1);
        ta_overflow_w.write_address(&Address::repeat_byte(0x77));
        ta_overflow_w.write_b256(&B256::ZERO);
        ta_overflow_w.write_u16((MAX_TOUCHED_ACCOUNTS + 1) as u16); // 257 > 256!
        assert!(matches!(
            decode_mdbx_dirty_edge_resp(&ta_overflow_w.into_vec()),
            Err(WireError::CountLimitExceeded {
                label: "touched_accounts",
                count: 257,
                max: 256
            })
        ));

        let accts_257: Vec<Address> = (0u32..=(MAX_TOUCHED_ACCOUNTS as u32))
            .map(|i| {
                let mut raw = [0u8; 20];
                raw[16..20].copy_from_slice(&i.to_be_bytes());
                Address::from(raw)
            })
            .collect();
        let enc_ta_overflow = encode_mdbx_dirty_edge_resp(&WireMdbxDirtyEdgeResp {
            ok: true,
            stale_tip: false,
            state_masking_active: false,
            fallback_reason: None,
            missing_code_bundle_ids: vec![],
            threads_used: 1,
            results: vec![
                WireMdbxDirtyEdgeOutcome {
                    id: Some("ta-257".to_string()),
                    ok: true,
                    status_ok: true,
                    gas_used: 50_000,
                    return_data: Bytes::from_static(&[0x01]),
                    error: None,
                    witnessed_slots: vec![(Address::repeat_byte(0x77), B256::ZERO)],
                    touched_accounts: accts_257,
                    unwitnessed_account_read: false,
                    revert_witness_eligible: false,
                },
                WireMdbxDirtyEdgeOutcome {
                    id: Some("halt-must-not-cache".to_string()),
                    ok: true,
                    status_ok: false,
                    gas_used: 50_000,
                    return_data: Bytes::new(),
                    error: Some("halt: OutOfGas".to_string()),
                    witnessed_slots: vec![(Address::repeat_byte(0x77), B256::ZERO)],
                    touched_accounts: vec![Address::repeat_byte(0x77)],
                    unwitnessed_account_read: false,
                    revert_witness_eligible: true,
                },
            ],
            l2_mdbx_reads: 1,
            exec_ms: 0.5,
        });
        let dec_ta_overflow = decode_mdbx_dirty_edge_resp(&enc_ta_overflow).unwrap();
        assert!(dec_ta_overflow.results[0].unwitnessed_account_read);
        assert!(dec_ta_overflow.results[0].witnessed_slots.is_empty());
        assert!(dec_ta_overflow.results[0].touched_accounts.is_empty());
        assert!(!dec_ta_overflow.results[1].revert_witness_eligible);
        assert!(dec_ta_overflow.results[1].witnessed_slots.is_empty());
        assert!(dec_ta_overflow.results[1].touched_accounts.is_empty());

        // 6. Wrong message kind rejected cleanly!
        assert!(matches!(
            decode_mdbx_dirty_edge_req(&enc_r2_req),
            Err(WireError::UnexpectedKind { expected: 11, got: 13 })
        ));
        assert!(matches!(
            decode_mdbx_r3a_resp(&enc_r2_resp),
            Err(WireError::UnexpectedKind { expected: 16, got: 14 })
        ));

        // 7. 500-iter PRNG fuzz across msgs 11..16 (must never panic or OOM)
        let mut seed: u64 = 0xd1b5_4a32_d192_ed03;
        let mut next_byte = || -> u8 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed & 0xff) as u8
        };
        for iter in 0..500 {
            let len = (iter % 256) + 8;
            let mut fuzzed = vec![0u8; len];
            for b in &mut fuzzed {
                *b = next_byte();
            }
            if iter % 2 == 0 {
                fuzzed[0..4].copy_from_slice(&WIRE_MAGIC);
                fuzzed[4..6].copy_from_slice(&WIRE_VERSION.to_le_bytes());
                fuzzed[6] = ((iter / 2) % 6 + 11) as u8;
            }
            let _ = decode_mdbx_dirty_edge_req(&fuzzed);
            let _ = decode_mdbx_dirty_edge_resp(&fuzzed);
            let _ = decode_mdbx_r2_req(&fuzzed);
            let _ = decode_mdbx_r2_resp(&fuzzed);
            let _ = decode_mdbx_r3a_req(&fuzzed);
            let _ = decode_mdbx_r3a_resp(&fuzzed);
        }
    }

    #[test]
    fn mdbx_msgs_11_to_16_ts_cross_language_golden_parity() {
        // Exact hex buffers encoded by TypeScript `hot-wire-codec.ts` for msgs 11..16.
        // Proves 100% bit-for-bit Rust <-> TS wire compatibility on every message type!
        let m11_ts = hex::decode(
            "4d56573101000b0701000000000000004242424242424242424242424242424242424242424242424242424242424242b9459701000000008c4d2b6b00000000008793030000000000ca9a3b00000000484848484848484848484848484848484848484801111111111111111111111111111111111111111111111111111111111111111100000600000000000010000000000000000000000000000004000000960000000100010700625f6f776e6572010500625f726563010020202020202020202020202020202020202020200100000010101010101010101010101010101010101010103b00000000000000000000000000000000000000000000000000000000000000640300000000000000010700625f6f776e657201000000000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000020100000002006530101010101010101010101010101010101010101077777777777777777777777777777777777777770720a1070000000000000000000000000000000000000000000000000000000000000000000000000500ca9a3b00000000303030303030303030303030303030303030303004000000deadbeef",
        )
        .unwrap();
        let m12_ts = hex::decode(
            "4d56573101000c01040000000700000000000000000000000000f83f0000010000001b02006530085200000000000002000000abcd010077777777777777777777777777777777777777770000000000000000000000000000000000000000000000000000000000000000",
        )
        .unwrap();
        let m13_ts = hex::decode(
            "4d56573101000d0101000000000000004242424242424242424242424242424242424242424242424242424242424242b9459701000000008c4d2b6b00000000008793030000000000ca9a3b00000000484848484848484848484848484848484848484801111111111111111111111111111111111111111111111111111111111111111100000600000000000010000000000000000000000000000006000000640000000100010700625f6f776e65720100000010101010101010101010101010101010101010103b00000000000000000000000000000000000000000000000000000000000000640300000000000000010700625f6f776e65720100000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000002010000000300736230000001001010101010101010101010101010101010101010777777777777777777777777777777777777777702400d03000000000000ca9a3b00000000020000001234",
        )
        .unwrap();
        let m14_ts = hex::decode(
            "4d56573101000e010500000000000000000000000000e03f000001000000090300736230010003006000000000000000100000000000000100000001",
        )
        .unwrap();
        let m15_ts = hex::decode(
            "4d56573101000f0101000000000000004242424242424242424242424242424242424242424242424242424242424242b9459701000000008c4d2b6b00000000008793030000000000ca9a3b00000000484848484848484848484848484848484848484801111111111111111111111111111111111111111111111111111111111111111100000600000000000010000000000000000000000000000002000000500000000100010700625f6f776e65720100000010101010101010101010101010101010101010103b00000000000000000000000000000000000000000000000000000000000000640300000000000000010700625f6f776e65720100000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000002010000000200633077777777777777777777777777777777777777772020202020202020202020202020202020202020101010101010101010101010101010101010101013000000000000000000000000000000000000000000000000000000000000000000ca9a3b00000000e0930400000000000000010014000000000024000000111111110000000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000000fa0000000000000000000000000000000000000000000000000000000000000028",
        )
        .unwrap();
        let m16_ts = hex::decode(
            "4d565731010010010900000000000000000000000000024000000100000003020063300200990000000000000000000000000000000000000000000000000000000000000000fa00700000000000000020000000000000000000000000000000000000000000000000000000000000000000000000006400000000000000000000000000000000000000000000000000000000000000fa00000000000000000000000000000000000000000000000000000000000000960100000001b90000000000000000000000000000000000000000000000000000000000000000280070000000000000002000000000000000000000000000000000000000000000000000000000000000000000000000640000000000000000000000000000000000000000000000000000000000000028000000000000000000000000000000000000000000000000000000000000003c00000000",
        )
        .unwrap();

        let d11 = decode_mdbx_dirty_edge_req(&m11_ts).unwrap();
        assert_eq!(d11.chain_id, 1);
        assert_eq!(d11.blob_base_fee, Some(0x1000));
        assert_eq!(d11.harness_addresses, vec![Address::repeat_byte(0x20)]);
        assert_eq!(d11.shared_state_overrides[0].state_clear, true);
        assert_eq!(d11.edges[0].data, Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]));
        assert_eq!(encode_mdbx_dirty_edge_req(&d11), m11_ts);

        let d12 = decode_mdbx_dirty_edge_resp(&m12_ts).unwrap();
        assert!(d12.ok);
        assert_eq!(d12.threads_used, 4);
        assert_eq!(d12.l2_mdbx_reads, 7);
        assert_eq!(d12.results[0].witnessed_slots, vec![(Address::repeat_byte(0x77), B256::ZERO)]);
        assert_eq!(encode_mdbx_dirty_edge_resp(&d12), m12_ts);

        let d13 = decode_mdbx_r2_req(&m13_ts).unwrap();
        assert_eq!(d13.envelopes[0].id.as_deref(), Some("sb0"));
        assert_eq!(d13.envelopes[0].calls[0].data, Bytes::from_static(&[0x12, 0x34]));
        assert_eq!(encode_mdbx_r2_req(&d13), m13_ts);

        let d14 = decode_mdbx_r2_resp(&m14_ts).unwrap();
        assert!(d14.ok);
        assert_eq!(d14.outcomes[0].calls[0].pre_refund_inner_gas_used, Some(0x1000));
        assert_eq!(encode_mdbx_r2_resp(&d14), m14_ts);

        let d15 = decode_mdbx_r3a_req(&m15_ts).unwrap();
        assert_eq!(d15.cycles[0].id.as_deref(), Some("c0"));
        assert_eq!(d15.deadline_ms_from_now, Some(80));
        let mut expected_m15_reencoded = m15_ts.clone();
        expected_m15_reencoded[7] |= MDBX_REQ_FLAG_HAS_DEADLINE;
        assert_eq!(encode_mdbx_r3a_req(&d15), expected_m15_reencoded);

        let d16 = decode_mdbx_r3a_resp(&m16_ts).unwrap();
        assert!(d16.ok);
        assert_eq!(d16.cycles[0].trials[0].exec.as_ref().unwrap().gross_profit_negative, false);
        assert_eq!(d16.cycles[0].trials[0].exec.as_ref().unwrap().gross_profit_abs, U256::from(150u64));
        assert_eq!(d16.cycles[0].trials[1].exec.as_ref().unwrap().gross_profit_negative, true);
        assert_eq!(d16.cycles[0].trials[1].exec.as_ref().unwrap().gross_profit_abs, U256::from(60u64));
        assert_eq!(d16.cycles[0].two_stage, None);
        assert_eq!(encode_mdbx_r3a_resp(&d16), m16_ts);
    }

    #[test]
    fn mdbx_r3a_two_stage_round_trip_bounds_and_fuzz() {
        let weth = Address::repeat_byte(0xc0);
        let req_on = WireMdbxR3aReq {
            chain_id: 1,
            parent_hash: B256::repeat_byte(0xab),
            target_env: sample_env(),
            blob_base_fee: Some(123u128),
            required_code_bundle_ids: vec![WireBundleId::Text("b_exec".to_string())],
            state_overrides: vec![],
            cycles: vec![
                WireMdbxR3aCycleInput {
                    id: Some("ts-cyc-0".to_string()),
                    profit_token: weth,
                    executor: Address::repeat_byte(0x20),
                    owner: Address::repeat_byte(0x10),
                    pre_balance_slot: Some(U256::ZERO),
                    gas_limit: 1_200_000,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    max_amount_in: Some(U256::from(64_000_000_000_000_000_000u128)),
                    state_overrides: vec![],
                    conflict_resources: vec![],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![],
                        min_return_offsets32: vec![],
                        template_calldata: vec![0x11; 36],
                        amounts: vec![U256::from(10_000u64), U256::from(60_000u64)],
                    },
                },
                WireMdbxR3aCycleInput {
                    id: Some("ts-cyc-1".to_string()),
                    profit_token: Address::repeat_byte(0xd0),
                    executor: Address::repeat_byte(0x20),
                    owner: Address::repeat_byte(0x10),
                    pre_balance_slot: None,
                    gas_limit: 800_000,
                    gas_price: None,
                    value: U256::ZERO,
                    max_amount_in: None,
                    state_overrides: vec![],
                    conflict_resources: vec![],
                    body: WireMdbxR3aCycleBody::Empty,
                },
            ],
            max_threads: Some(6),
            deadline_ms_from_now: Some(150),
            two_stage: Some(WireMdbxR3aTwoStageConfig {
                enabled: true,
                weth_address: weth,
                min_net_profit_wei: Some(U256::from(50_000_000_000_000u128)),
                fine_top_k: Some(3),
                fine_count: Some(4),
            }),
        };
        let enc_req = encode_mdbx_r3a_req(&req_on);
        assert_eq!(decode_mdbx_r3a_req(&enc_req).unwrap(), req_on);

        // Two-stage disabled config also round-trips cleanly
        let mut req_off = req_on.clone();
        req_off.two_stage = Some(WireMdbxR3aTwoStageConfig {
            enabled: false,
            weth_address: weth,
            min_net_profit_wei: None,
            fine_top_k: None,
            fine_count: None,
        });
        let enc_req_off = encode_mdbx_r3a_req(&req_off);
        assert_eq!(decode_mdbx_r3a_req(&enc_req_off).unwrap(), req_off);

        let resp_on = WireMdbxR3aResp {
            ok: true,
            stale_tip: false,
            state_masking_active: false,
            fallback_reason: None,
            missing_code_bundle_ids: vec![],
            cycles: vec![
                WireMdbxR3aCycleOutcome {
                    id: Some("c-stage-a".to_string()),
                    ok: true,
                    trials: vec![WireMdbxR3aTrialOutcome {
                        amount: WireR3aAmount::U256(U256::from(10_000u64)),
                        ok: true,
                        timed_out: false,
                        not_run: false,
                        evm_error: None,
                        exec: Some(WireR3aExecFields {
                            status_ok: false,
                            gas_used: 45_000,
                            pre_refund_inner_gas_used: Some(23_000),
                            pre_balance: U256::from(100u64),
                            post_balance: U256::from(100u64),
                            gross_profit_negative: false,
                            gross_profit_abs: U256::ZERO,
                            return_data: Bytes::from_static(&[0xde, 0xad, 0xc0, 0xde]),
                            error: Some("revert".to_string()),
                        }),
                    }],
                    two_stage: Some(WireMdbxR3aTwoStageSummary {
                        pruned_stage: Some(WireMdbxR3aPrunedStage::StageA),
                        best: None,
                        fine_probes: vec![],
                        x_vertex: None,
                        trials_run: Some(1),
                    }),
                },
                WireMdbxR3aCycleOutcome {
                    id: Some("c-stage-b-ev".to_string()),
                    ok: true,
                    trials: vec![],
                    two_stage: Some(WireMdbxR3aTwoStageSummary {
                        pruned_stage: Some(WireMdbxR3aPrunedStage::StageBEv),
                        best: Some(WireMdbxR3aBestSummary {
                            best_amount: U256::from(10_000u64),
                            best_gross_negative: false,
                            best_gross_abs: U256::from(4_000u64),
                            best_gas_used: 180_000,
                            best_pre_balance: U256::from(1_000_000u64),
                            best_post_balance: U256::from(1_004_000u64),
                        }),
                        fine_probes: vec![],
                        x_vertex: None,
                        trials_run: Some(2),
                    }),
                },
                WireMdbxR3aCycleOutcome {
                    id: Some("c-fine-winner".to_string()),
                    ok: true,
                    trials: vec![],
                    two_stage: Some(WireMdbxR3aTwoStageSummary {
                        pruned_stage: None,
                        best: Some(WireMdbxR3aBestSummary {
                            best_amount: U256::from(5_000u64),
                            best_gross_negative: false,
                            best_gross_abs: U256::from(500_000_000_000_000u128),
                            best_gas_used: 215_000,
                            best_pre_balance: U256::from(1_000u64),
                            best_post_balance: U256::from(500_000_000_001_000u128),
                        }),
                        fine_probes: vec![
                            U256::from(5_000u64),
                            U256::from(4_400u64),
                            U256::from(5_600u64),
                            U256::from(3_500u64),
                        ],
                        x_vertex: Some(U256::from(5_000u64)),
                        trials_run: Some(8),
                    }),
                },
                WireMdbxR3aCycleOutcome {
                    id: Some("c-topk-drop".to_string()),
                    ok: true,
                    trials: vec![],
                    two_stage: Some(WireMdbxR3aTwoStageSummary {
                        pruned_stage: Some(WireMdbxR3aPrunedStage::StageBTopk),
                        best: Some(WireMdbxR3aBestSummary {
                            best_amount: U256::from(2_000u64),
                            best_gross_negative: true,
                            best_gross_abs: U256::from(42u64),
                            best_gas_used: 190_000,
                            best_pre_balance: U256::from(500u64),
                            best_post_balance: U256::from(458u64),
                        }),
                        fine_probes: vec![],
                        x_vertex: None,
                        trials_run: Some(4),
                    }),
                },
            ],
            l2_mdbx_reads: 77,
            exec_ms: 1.75,
        };
        let enc_resp = encode_mdbx_r3a_resp(&resp_on);
        assert_eq!(decode_mdbx_r3a_resp(&enc_resp).unwrap(), resp_on);

        // Truncation at every byte offset + trailing byte rejection
        for cut in 0..enc_req.len() {
            assert!(decode_mdbx_r3a_req(&enc_req[..cut]).is_err());
        }
        for cut in 0..enc_resp.len() {
            assert!(decode_mdbx_r3a_resp(&enc_resp[..cut]).is_err());
        }
        let mut req_tail = enc_req.clone();
        req_tail.push(0);
        assert!(decode_mdbx_r3a_req(&req_tail).is_err());
        let mut resp_tail = enc_resp.clone();
        resp_tail.push(0);
        assert!(decode_mdbx_r3a_resp(&resp_tail).is_err());

        // Bounds & invalid flag checks on MSG 16 two-stage summary
        // 1. fine_probes count > MAX_R3A_FINE_PROBES (65 > 64) rejected cleanly!
        let mut ov_w = WireWriter::with_capacity(64);
        ov_w.write_header(MSG_MDBX_R3A_RESP, MDBX_RESP_FLAG_OK);
        ov_w.write_u64(0);
        ov_w.write_f64(0.1);
        ov_w.write_u16(0);
        ov_w.write_u32(1);
        ov_w.write_u8(MDBX_R3A_CYC_OUT_OK | MDBX_R3A_CYC_OUT_HAS_TWO_STAGE);
        ov_w.write_u16(0); // 0 trials
        ov_w.write_u8(MDBX_R3A_TS_OUT_HAS_FINE_PROBES);
        ov_w.write_u16((MAX_R3A_FINE_PROBES + 1) as u16);
        assert!(matches!(
            decode_mdbx_r3a_resp(&ov_w.into_vec()),
            Err(WireError::CountLimitExceeded {
                label: "mdbx_r3a_fine_probes",
                count: 65,
                max: 64
            })
        ));

        // 2. BEST_GROSS_NEG without HAS_BEST rejected cleanly!
        let mut bad_sf = WireWriter::with_capacity(64);
        bad_sf.write_header(MSG_MDBX_R3A_RESP, MDBX_RESP_FLAG_OK);
        bad_sf.write_u64(0);
        bad_sf.write_f64(0.1);
        bad_sf.write_u16(0);
        bad_sf.write_u32(1);
        bad_sf.write_u8(MDBX_R3A_CYC_OUT_OK | MDBX_R3A_CYC_OUT_HAS_TWO_STAGE);
        bad_sf.write_u16(0);
        bad_sf.write_u8(MDBX_R3A_TS_OUT_BEST_GROSS_NEG); // missing HAS_BEST!
        assert!(matches!(
            decode_mdbx_r3a_resp(&bad_sf.into_vec()),
            Err(WireError::InvalidEnumTag {
                label: "mdbx_r3a_ts_summary_flags",
                ..
            })
        ));

        // 3. Invalid two-stage request header flags rejected cleanly!
        let mut bad_req = enc_req.clone();
        bad_req[7] |= 0x02; // reserved bit on msg 15
        assert!(matches!(
            decode_mdbx_r3a_req(&bad_req),
            Err(WireError::InvalidEnumTag {
                label: "mdbx_r3a_req_flags",
                ..
            })
        ));

        // 4. Bit-for-bit cross-language golden parity with TS `hot-wire-codec.ts` for two-stage MSG 15 & MSG 16!
        let m15_ts2 = hex::decode(
            "4d56573101000f090100000000000000abababababababababababababababababababababababababababababababab59559701000000002cd42c6b00000000008793030000000000ca9a3b00000000484848484848484848484848484848484848484800000000000000000000000000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000004000000780000000100010600625f657865630fc0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c000000000000000000000000000000000000000000000000000002d79883d20000300040000000000010000000300747330c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c02020202020202020202020202020202020202020101010101010101010101010101010101010101033000000000000000000000000000000000000000000000000000000000000000000ca9a3b0000000020a107000000000000000000000000000000000000000000000000000000000000000000001000000000010014000000000024000000aabbccdd000000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000002710000000000000000000000000000000000000000000000000000000000000ea60",
        )
        .unwrap();
        let m16_ts2 = hex::decode(
            "4d565731010010010b00000000000000000000000000f83f0000020000000703007473300100990000000000000000000000000000000000000000000000000000000000000027100000030000000000008002000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000005000000000000000000000000000000000000000000000000000000000000000400001000000017400000000000000000000000000000000000000000000000000000000000013880000000000000000000000000000000000000000000000000001c6bf52634000503403000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000001c6bf5263500002000000000000000000000000000000000000000000000000000000000000001388000000000000000000000000000000000000000000000000000000000000113000000000000000000000000000000000000000000000000000000000000013880600000007030074733100004101000000",
        )
        .unwrap();
        let d15_ts2 = decode_mdbx_r3a_req(&m15_ts2).unwrap();
        assert_eq!(d15_ts2.two_stage.as_ref().unwrap().enabled, true);
        assert_eq!(d15_ts2.two_stage.as_ref().unwrap().weth_address, weth);
        assert_eq!(
            d15_ts2.two_stage.as_ref().unwrap().min_net_profit_wei,
            Some(U256::from(50_000_000_000_000u128))
        );
        assert_eq!(d15_ts2.two_stage.as_ref().unwrap().fine_top_k, Some(3));
        assert_eq!(d15_ts2.two_stage.as_ref().unwrap().fine_count, Some(4));
        assert_eq!(d15_ts2.cycles[0].max_amount_in, Some(U256::from(0x100000u64)));
        assert_eq!(d15_ts2.deadline_ms_from_now, Some(120));
        let mut expected_m15_ts2_reencoded = m15_ts2.clone();
        expected_m15_ts2_reencoded[7] |= MDBX_REQ_FLAG_HAS_DEADLINE;
        assert_eq!(encode_mdbx_r3a_req(&d15_ts2), expected_m15_ts2_reencoded);

        let d16_ts2 = decode_mdbx_r3a_resp(&m16_ts2).unwrap();
        assert_eq!(d16_ts2.cycles.len(), 2);
        let ts_c0 = d16_ts2.cycles[0].two_stage.as_ref().unwrap();
        assert_eq!(ts_c0.pruned_stage, None);
        assert_eq!(ts_c0.best.as_ref().unwrap().best_amount, U256::from(5_000u64));
        assert_eq!(ts_c0.best.as_ref().unwrap().best_gas_used, 210_000);
        assert_eq!(ts_c0.fine_probes, vec![U256::from(5_000u64), U256::from(4_400u64)]);
        assert_eq!(ts_c0.x_vertex, Some(U256::from(5_000u64)));
        assert_eq!(ts_c0.trials_run, Some(6));
        let ts_c1 = d16_ts2.cycles[1].two_stage.as_ref().unwrap();
        assert_eq!(ts_c1.pruned_stage, Some(WireMdbxR3aPrunedStage::StageA));
        assert_eq!(ts_c1.trials_run, Some(1));
        assert_eq!(encode_mdbx_r3a_resp(&d16_ts2), m16_ts2);

        // 5. MSG 16 `MDBX_R3A_TRIAL_NOT_RUN` invalid flag combo (`NOT_RUN | HAS_EXEC_RESULT`) rejected cleanly!
        let mut bad_nr = WireWriter::with_capacity(64);
        bad_nr.write_header(MSG_MDBX_R3A_RESP, MDBX_RESP_FLAG_OK);
        bad_nr.write_u64(0);
        bad_nr.write_f64(0.1);
        bad_nr.write_u16(0);
        bad_nr.write_u32(1);
        bad_nr.write_u8(MDBX_R3A_CYC_OUT_OK);
        bad_nr.write_u16(1); // 1 trial
        bad_nr.write_u16(
            MDBX_R3A_TRIAL_OK | MDBX_R3A_TRIAL_NOT_RUN | MDBX_R3A_TRIAL_HAS_EXEC_RESULT,
        );
        bad_nr.write_u256(&U256::from(100u64));
        assert!(matches!(
            decode_mdbx_r3a_resp(&bad_nr.into_vec()),
            Err(WireError::InvalidEnumTag {
                label: "mdbx_r3a_trial_flags",
                ..
            })
        ));

        // 6. Reserved bit 10 (`1 << 10`) on trial flags rejected cleanly!
        let mut bad_res = WireWriter::with_capacity(64);
        bad_res.write_header(MSG_MDBX_R3A_RESP, MDBX_RESP_FLAG_OK);
        bad_res.write_u64(0);
        bad_res.write_f64(0.1);
        bad_res.write_u16(0);
        bad_res.write_u32(1);
        bad_res.write_u8(MDBX_R3A_CYC_OUT_OK);
        bad_res.write_u16(1);
        bad_res.write_u16(MDBX_R3A_TRIAL_OK | (1u16 << 10));
        bad_res.write_u256(&U256::from(100u64));
        assert!(matches!(
            decode_mdbx_r3a_resp(&bad_res.into_vec()),
            Err(WireError::InvalidEnumTag {
                label: "mdbx_r3a_trial_flags",
                ..
            })
        ));
    }

    #[test]
    fn p0_c8_msg15_min_return_offsets32_and_explicit_deadline_roundtrip() {
        let weth = Address::repeat_byte(0xc0);
        let make_req = |deadline: Option<u64>, min_ret: Vec<u32>| WireMdbxR3aReq {
            chain_id: 1,
            parent_hash: B256::repeat_byte(0xcd),
            target_env: sample_env(),
            blob_base_fee: None,
            required_code_bundle_ids: vec![],
            state_overrides: vec![],
            cycles: vec![WireMdbxR3aCycleInput {
                id: Some("c-minret".to_string()),
                profit_token: weth,
                executor: Address::repeat_byte(0x20),
                owner: Address::repeat_byte(0x10),
                pre_balance_slot: None,
                gas_limit: 1_200_000,
                gas_price: None,
                value: U256::ZERO,
                max_amount_in: Some(U256::from(2_048_000_000_000_000_000_000u128)),
                state_overrides: vec![],
                conflict_resources: vec![],
                body: WireMdbxR3aCycleBody::InlineTemplate {
                    patch_offsets16: vec![20],
                    patch_offsets32: vec![36],
                    min_return_offsets32: min_ret,
                    template_calldata: vec![0x55; 164],
                    amounts: vec![U256::from(10_000u64), U256::from(64_000_000u64)],
                },
            }],
            max_threads: Some(4),
            deadline_ms_from_now: deadline,
            two_stage: None,
        };

        // 1. Distinguish `None` vs `Some(0)` vs `Some(150)`: `Some(0)` MUST NEVER become `None`!
        let req_none = make_req(None, vec![]);
        let enc_none = encode_mdbx_r3a_req(&req_none);
        assert_eq!(enc_none[7] & MDBX_REQ_FLAG_HAS_DEADLINE, 0);
        assert_eq!(decode_mdbx_r3a_req(&enc_none).unwrap(), req_none);

        let req_zero = make_req(Some(0), vec![]);
        let enc_zero = encode_mdbx_r3a_req(&req_zero);
        assert_ne!(enc_zero[7] & MDBX_REQ_FLAG_HAS_DEADLINE, 0);
        assert_eq!(enc_zero.len(), enc_none.len());
        let dec_zero = decode_mdbx_r3a_req(&enc_zero).unwrap();
        assert_eq!(dec_zero.deadline_ms_from_now, Some(0));
        assert_eq!(dec_zero, req_zero);

        let req_pos = make_req(Some(250), vec![]);
        let enc_pos = encode_mdbx_r3a_req(&req_pos);
        assert_ne!(enc_pos[7] & MDBX_REQ_FLAG_HAS_DEADLINE, 0);
        assert_eq!(decode_mdbx_r3a_req(&enc_pos).unwrap(), req_pos);

        // Legacy compatibility: clearing HAS_DEADLINE on a non-zero deadline still decodes Some(250).
        let mut legacy_pos = enc_pos.clone();
        legacy_pos[7] &= !MDBX_REQ_FLAG_HAS_DEADLINE;
        assert_eq!(
            decode_mdbx_r3a_req(&legacy_pos).unwrap().deadline_ms_from_now,
            Some(250)
        );

        // 2. `min_return_offsets32` explicit round-trip + truncation rejection!
        let req_minret = make_req(Some(0), vec![68, 132]);
        let enc_minret = encode_mdbx_r3a_req(&req_minret);
        assert_eq!(enc_minret.len(), enc_zero.len() + 2 + 2 * 4);
        let dec_minret = decode_mdbx_r3a_req(&enc_minret).unwrap();
        assert_eq!(dec_minret, req_minret);
        for cut in 0..enc_minret.len() {
            assert!(
                decode_mdbx_r3a_req(&enc_minret[..cut]).is_err(),
                "truncated MSG 15 with min_return_offsets32 at byte {cut} must fail"
            );
        }

        // 3. Invalid cycle flag: `MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32` without `HAS_INLINE_TEMPLATE` rejected!
        let mut req_empty = make_req(None, vec![]);
        req_empty.cycles[0].body = WireMdbxR3aCycleBody::Empty;
        let mut bad_cf = encode_mdbx_r3a_req(&req_empty);
        // Locate `cf` right after: header(8) + chainId(8) + parent(32) + env(93) + maxThreads(4)
        // + deadline(4) + reqBundles(2) + sharedOv(4) + cycCount(4) + id(2+8) + 3*addr(60) = 229.
        let cf_off = 8 + 8 + 32 + 93 + 4 + 4 + 2 + 4 + 4 + (2 + 8) + 60;
        assert_eq!(bad_cf[cf_off], MDBX_R3A_CYC_HAS_MAX_AMOUNT_IN);
        bad_cf[cf_off] |= MDBX_R3A_CYC_HAS_MIN_RETURN_OFFSETS32;
        assert!(matches!(
            decode_mdbx_r3a_req(&bad_cf),
            Err(WireError::InvalidEnumTag {
                label: "mdbx_r3a_cycle_flags",
                ..
            })
        ));
    }
}
