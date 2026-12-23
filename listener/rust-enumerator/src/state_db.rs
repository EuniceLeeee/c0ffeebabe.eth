//! Strictly read-only 3-tier `StateDb` backed by Reth 2.12.1 MDBX (`L0 -> L1 -> L2`).
//!
//! Architecture & safety invariants:
//! - **READ-ONLY MDBX INVARIANT**: Never opens `mdbx.dat` read-write.
//!   - `Cooperative` backend uses `signet_libmdbx` with `Mode::ReadOnly | no_rdahead` and
//!     short-lived `RoTxSync` dropped immediately after every read batch (never pins freelist).
//!   - `ReadOnlyMmap` backend opens `mdbx.dat` with `O_RDONLY`, maps `PROT_READ | MAP_SHARED`
//!     with `MADV_RANDOM`, never touches `mdbx.lck`, performs full bounds checks on every page
//!     and node, and uses a meta-troika `txnid` seqlock (retrying on concurrent Reth commits).
//! - **RETH 2.12.1 STORAGE V2 & V1 SUPPORT**: Auto-detects Reth 2.12.1 `storage_v2`
//!   (`HashedAccounts`, `HashedStorages` DupSort, `Bytecodes`, `HeaderNumbers`, `ChainState`,
//!   `StageCheckpoints`) as well as legacy V1 (`PlainAccountState`, `PlainStorageState`,
//!   `CanonicalHeaders`).
//! - **FAIL-CLOSED STALE-TIP & STATE-MASKING GUARD**:
//!   - Decodes `StageCheckpoints[Finish]` to detect Reth 2.12.1 `--engine.num-state-masking-blocks`
//!     active state masking; refuses coherent account/storage reads with
//!     `StateDbError::StateMaskingActive` so callers fail closed to local Reth RPC/IPC.
//!   - Verifies `HeaderNumbers[parent_block_hash] == persisted_tip` (or `CanonicalHeaders` in V1)
//!     OR a hash-chained `TipDeltaChain` bridging `mdbx_tip -> parent_block_hash`; refuses any
//!     mismatch with `StateDbError::StaleTip`.
//! - **ZERO `Box<dyn Trait>` ON HOT PATHS**: All dispatch uses concrete structs and static enums.

use std::collections::HashMap;
use std::fmt;
use std::fs::{File, OpenOptions};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use revm::bytecode::Bytecode;
use revm::database::DatabaseRef;
use revm::primitives::{keccak256, Address, Bytes, B256, KECCAK_EMPTY, U256};
use revm::state::AccountInfo;
use signet_libmdbx::{Environment, EnvironmentFlags, Mode};

// ---------------------------------------------------------------------------
// MDBX v3 On-Disk Binary Constants (verified against libmdbx 0.13 / Reth 2.12.1)
// ---------------------------------------------------------------------------

const PAGEHDRSZ: usize = 20;
const NODESIZE: usize = 8;
const TREE_T_SIZE: usize = 48;
const META_MIN_SIZE: usize = 184;
const INVALID_PGNO: u32 = u32::MAX;

const P_BRANCH: u16 = 0x01;
const P_LEAF: u16 = 0x02;
const P_LARGE: u16 = 0x04;
const P_DUPFIX: u16 = 0x20;

const N_BIG: u8 = 0x01;
const N_TREE: u8 = 0x02;
const N_DUP: u8 = 0x04;

const MAX_BTREE_DEPTH: usize = 16;
const MAX_SEQLOCK_RETRIES: usize = 4;

// Default 32 GiB RAM-safe L1 bounds
pub const DEFAULT_L1_MAX_ACCOUNTS: usize = 65_536;
pub const DEFAULT_L1_MAX_SLOTS: usize = 262_144;
pub const DEFAULT_L1_MAX_BYTECODE_BYTES: usize = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Error & Status Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StateDbError {
    MdbxUnavailable(String),
    StateMaskingActive {
        finish_block: u64,
        unmasked_block: u64,
    },
    StaleTip {
        requested_hash: B256,
        mdbx_persisted_block: u64,
        tip_delta_head: Option<B256>,
    },
    ConcurrentMutation(String),
    DecodeError(String),
    MissingBlockHash(u64),
    MissingSeededState {
        kind: &'static str,
        address: Option<Address>,
        slot: Option<U256>,
    },
    Io(String),
}

impl fmt::Display for StateDbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MdbxUnavailable(m) => write!(f, "mdbx unavailable: {m}"),
            Self::StateMaskingActive {
                finish_block,
                unmasked_block,
            } => write!(
                f,
                "reth state masking active (finish_block={finish_block}, unmasked_block={unmasked_block}); start reth with --engine.persistence-threshold 0"
            ),
            Self::StaleTip {
                requested_hash,
                mdbx_persisted_block,
                tip_delta_head,
            } => write!(
                f,
                "stale mdbx tip for parent={requested_hash:#x} (mdbx_persisted_block={mdbx_persisted_block}, tip_delta_head={tip_delta_head:?})"
            ),
            Self::ConcurrentMutation(m) => write!(f, "mdbx concurrent mutation: {m}"),
            Self::DecodeError(m) => write!(f, "reth mdbx decode error: {m}"),
            Self::MissingBlockHash(n) => write!(f, "missing block hash for block {n}"),
            Self::MissingSeededState {
                kind,
                address,
                slot,
            } => write!(
                f,
                "missing seeded L1 state: kind={kind} address={address:?} slot={slot:?}"
            ),
            Self::Io(m) => write!(f, "mdbx io error: {m}"),
        }
    }
}

impl std::error::Error for StateDbError {}

impl revm::database::DBErrorMarker for StateDbError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MdbxOpenMode {
    /// Try cooperative `signet-libmdbx` RO if `mdbx.lck` is writable, else zero-lock `ReadOnlyMmap`.
    Auto,
    /// Strictly `O_RDONLY` `mmap(PROT_READ)` with `MADV_RANDOM` and seqlock (never touches `mdbx.lck`).
    ReadOnlyMmap,
    /// Strictly `signet-libmdbx` cooperative `Mode::ReadOnly` with short-lived `RoTxSync`.
    CooperativeLibMdbx,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StorageLayout {
    V2Hashed,
    V1Plain,
}

impl StorageLayout {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::V2Hashed => "v2-hashed",
            Self::V1Plain => "v1-plain",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MdbxBackendKind {
    CooperativeLibMdbx,
    ReadOnlyMmap,
}

impl MdbxBackendKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CooperativeLibMdbx => "libmdbx-ro",
            Self::ReadOnlyMmap => "mmap-ro-nolock",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinishCheckpoint {
    pub block_number: u64,
    pub state_masking_active: bool,
    pub unmasked_block: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MdbxTipStatus {
    pub layout: StorageLayout,
    pub backend_kind: MdbxBackendKind,
    pub meta_txnid: u64,
    pub persisted_block: u64,
    pub finalized_block: Option<u64>,
    pub state_masking_active: bool,
    pub unmasked_block: u64,
    pub tip_block_hash: Option<B256>,
}

// ---------------------------------------------------------------------------
// Reth 2.12.1 Compact Decoders (Accounts, Storage, Bytecodes, StageCheckpoints)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RethAccount {
    pub nonce: u64,
    pub balance: U256,
    pub code_hash: B256,
}

impl RethAccount {
    pub fn to_account_info(self) -> AccountInfo {
        AccountInfo {
            balance: self.balance,
            nonce: self.nonce,
            code_hash: self.code_hash,
            code: None,
            account_id: None,
        }
    }
}

/// Decode Reth Compact `Account` (`HashedAccounts` / `PlainAccountState` value).
///
/// Exact binary layout (verified on live Reth 2.12.1 `mdbx.dat`):
/// - `flags: u16` (little-endian):
///   - bits `0..4` (`0x000f`): `nonce_len` (`0..=8`)
///   - bits `4..10` (`0x03f0`): `balance_len` (`0..=32`)
///   - bit `10` (`0x0400`): `has_bytecode_hash` (`0` or `1`)
/// - `nonce`: `nonce_len` bytes big-endian
/// - `balance`: `balance_len` bytes big-endian
/// - `bytecode_hash`: optional 32 bytes if `has_bytecode_hash == 1` (else `KECCAK_EMPTY`)
pub fn decode_compact_account(buf: &[u8]) -> Result<RethAccount, StateDbError> {
    if buf.len() < 2 {
        return Err(StateDbError::DecodeError(format!(
            "compact account too short: len={}",
            buf.len()
        )));
    }
    let flags = u16::from_le_bytes([buf[0], buf[1]]);
    let nonce_len = (flags & 0x0f) as usize;
    let balance_len = ((flags >> 4) & 0x3f) as usize;
    let has_code_hash = ((flags >> 10) & 1) != 0;
    if nonce_len > 8 || balance_len > 32 {
        return Err(StateDbError::DecodeError(format!(
            "invalid compact account lengths: nonce_len={nonce_len} balance_len={balance_len}"
        )));
    }
    let expected = 2 + nonce_len + balance_len + if has_code_hash { 32 } else { 0 };
    if buf.len() != expected {
        return Err(StateDbError::DecodeError(format!(
            "compact account length mismatch: got={} expected={expected} (flags=0x{flags:04x})",
            buf.len()
        )));
    }
    let mut off = 2usize;
    let mut nonce_be = [0u8; 8];
    if nonce_len > 0 {
        nonce_be[8 - nonce_len..].copy_from_slice(&buf[off..off + nonce_len]);
        off += nonce_len;
    }
    let nonce = u64::from_be_bytes(nonce_be);
    let balance = if balance_len > 0 {
        let val = U256::from_be_slice(&buf[off..off + balance_len]);
        off += balance_len;
        val
    } else {
        U256::ZERO
    };
    let code_hash = if has_code_hash {
        B256::from_slice(&buf[off..off + 32])
    } else {
        KECCAK_EMPTY
    };
    Ok(RethAccount {
        nonce,
        balance,
        code_hash,
    })
}

/// Encode a `RethAccount` in exact Reth Compact format (used by unit tests & synthetic DBs).
pub fn encode_compact_account(acct: &RethAccount) -> Vec<u8> {
    let nonce_bytes = acct.nonce.to_be_bytes();
    let nonce_slice = strip_leading_zeros(&nonce_bytes);
    let bal_bytes = acct.balance.to_be_bytes::<32>();
    let bal_slice = strip_leading_zeros(&bal_bytes);
    let has_code = acct.code_hash != KECCAK_EMPTY;
    let flags: u16 = (nonce_slice.len() as u16)
        | ((bal_slice.len() as u16) << 4)
        | (if has_code { 1u16 << 10 } else { 0 });
    let mut out = Vec::with_capacity(2 + nonce_slice.len() + bal_slice.len() + if has_code { 32 } else { 0 });
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(nonce_slice);
    out.extend_from_slice(bal_slice);
    if has_code {
        out.extend_from_slice(acct.code_hash.as_slice());
    }
    out
}

/// Decode Reth `HashedStorages` / `PlainStorageState` DupSort value.
///
/// The full DupSort entry is `[32-byte subkey][0..=32 bytes compact BE U256]`.
pub fn decode_compact_storage_entry(entry: &[u8], expected_subkey: &[u8; 32]) -> Result<Option<U256>, StateDbError> {
    if entry.len() < 32 {
        return Err(StateDbError::DecodeError(format!(
            "storage dupsort entry shorter than 32B subkey: len={}",
            entry.len()
        )));
    }
    if &entry[..32] != expected_subkey {
        return Ok(None);
    }
    let val_bytes = &entry[32..];
    if val_bytes.len() > 32 {
        return Err(StateDbError::DecodeError(format!(
            "storage value exceeds 32 bytes: len={}",
            val_bytes.len()
        )));
    }
    if val_bytes.is_empty() {
        return Ok(Some(U256::ZERO));
    }
    Ok(Some(U256::from_be_slice(val_bytes)))
}

/// Encode a Reth DupSort storage entry (`32B subkey || compact BE U256`).
pub fn encode_compact_storage_entry(subkey: &[u8; 32], value: U256) -> Vec<u8> {
    let val_be = value.to_be_bytes::<32>();
    let trimmed = strip_leading_zeros(&val_be);
    let mut out = Vec::with_capacity(32 + trimmed.len());
    out.extend_from_slice(subkey);
    out.extend_from_slice(trimmed);
    out
}

/// Decode Reth 2.12.1 `Bytecodes` Compact value into a REVM 40.0.3 `Bytecode`.
///
/// Verified binary format on live Reth 2.12.1:
/// - `[0..4]`: `padded_len: u32` (big-endian)
/// - `[4..4+padded_len]`: bytecode bytes (for `LegacyAnalyzed`, padded with trailing zeros)
/// - `[4+padded_len]`: `variant: u8`:
///   - `0 | 1`: `LegacyRaw`
///   - `2`: `LegacyAnalyzed` followed by `original_len: u64` (BE) + JumpTable bitvec
///   - `3`: `Eof`
///   - `4`: `Eip7702` (`0xef0100 || 20B delegate address`)
pub fn decode_compact_bytecode(buf: &[u8]) -> Result<Bytecode, StateDbError> {
    let raw = decode_compact_bytecode_raw(buf)?;
    let bc = Bytecode::new_raw_checked(Bytes::copy_from_slice(raw))
        .map_err(|e| StateDbError::DecodeError(format!("invalid revm bytecode: {e}")))?;
    let _ = bc.hash_slow();
    Ok(bc)
}

/// Extract exact unpadded runtime bytecode slice from Reth 2.12.1 `Bytecodes` value (zero copy).
pub fn decode_compact_bytecode_raw(buf: &[u8]) -> Result<&[u8], StateDbError> {
    if buf.len() < 5 {
        return Err(StateDbError::DecodeError(format!(
            "compact bytecode too short: len={}",
            buf.len()
        )));
    }
    let padded_len = u32::from_be_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    let variant_off = 4usize
        .checked_add(padded_len)
        .ok_or_else(|| StateDbError::DecodeError("bytecode length overflow".into()))?;
    if variant_off >= buf.len() {
        return Err(StateDbError::DecodeError(format!(
            "compact bytecode truncated: padded_len={padded_len} total={}",
            buf.len()
        )));
    }
    let variant = buf[variant_off];
    let rest = &buf[variant_off + 1..];
    match variant {
        0 | 1 | 3 => Ok(&buf[4..variant_off]),
        2 => {
            if rest.len() < 8 {
                return Err(StateDbError::DecodeError(format!(
                    "LegacyAnalyzed bytecode missing original_len: rest_len={}",
                    rest.len()
                )));
            }
            let original_len = u64::from_be_bytes([
                rest[0], rest[1], rest[2], rest[3], rest[4], rest[5], rest[6], rest[7],
            ]) as usize;
            if original_len > padded_len {
                return Err(StateDbError::DecodeError(format!(
                    "LegacyAnalyzed original_len={original_len} > padded_len={padded_len}"
                )));
            }
            Ok(&buf[4..4 + original_len])
        }
        4 => {
            let slice = &buf[4..variant_off];
            if slice.len() != 23 || slice[0] != 0xef || slice[1] != 0x01 || slice[2] != 0x00 {
                return Err(StateDbError::DecodeError(format!(
                    "invalid EIP-7702 bytecode payload: len={}",
                    slice.len()
                )));
            }
            Ok(slice)
        }
        other => Err(StateDbError::DecodeError(format!(
            "unknown Reth bytecode variant tag: {other}"
        ))),
    }
}

/// Encode raw bytecode bytes into Reth Compact `Bytecodes` format (for unit tests).
pub fn encode_compact_bytecode(raw: &[u8]) -> Vec<u8> {
    let is_7702 = raw.len() == 23 && raw[0] == 0xef && raw[1] == 0x01 && raw[2] == 0x00;
    let mut out = Vec::with_capacity(4 + raw.len() + 1);
    out.extend_from_slice(&(raw.len() as u32).to_be_bytes());
    out.extend_from_slice(raw);
    out.push(if is_7702 { 4u8 } else { 0u8 });
    out
}

/// Decode Reth 2.12.1 `StageCheckpoints[Finish]` Compact entry.
///
/// Verified empirically on live Frankfurt Reth 2.12.1:
/// - Without stage extra (`AccountHashing` / `Finish` with `--engine.persistence-threshold 0`):
///   `[flags: u8][block_number_be: flags & 0x0f]` -> `state_masking_active = false`
/// - With state masking (`Finish` under default `--engine.num-state-masking-blocks 30`):
///   `14 01974299 070701 04 0197427b`:
///   - `flags = 0x14` (`block_len = 4`, `has_stage_checkpoint = true` bit `0x10`)
///   - `block_number = 0x01974299 = 26,690,201`
///   - stage extra contains variant tag (`07 07 01`) + compact block `04 0197427b = 26,690,171`
///     (i.e. `finish - 30` = masking boundary!).
///   Any `Finish` checkpoint with `has_extra` and an unmasked block `< finish_block` marks
///   `state_masking_active = true` so `StateDb` fails closed!
pub fn decode_finish_checkpoint(buf: &[u8]) -> Result<FinishCheckpoint, StateDbError> {
    if buf.is_empty() {
        return Err(StateDbError::DecodeError("empty Finish checkpoint".into()));
    }
    let flags = buf[0];
    let block_len = (flags & 0x0f) as usize;
    let has_stage_checkpoint = (flags & 0x10) != 0;
    if block_len > 8 || 1 + block_len > buf.len() {
        return Err(StateDbError::DecodeError(format!(
            "invalid Finish checkpoint header: flags=0x{flags:02x} len={}",
            buf.len()
        )));
    }
    let mut bn_be = [0u8; 8];
    bn_be[8 - block_len..].copy_from_slice(&buf[1..1 + block_len]);
    let block_number = u64::from_be_bytes(bn_be);
    let rem = &buf[1 + block_len..];

    if !has_stage_checkpoint || rem.is_empty() {
        return Ok(FinishCheckpoint {
            block_number,
            state_masking_active: false,
            unmasked_block: block_number,
        });
    }

    // Parse trailing compact block inside Finish's StageUnitCheckpoint (e.g. StateMasking).
    // Reth compact enum for StageUnitCheckpoint encodes enum discriminant + variant flags + compact u64.
    // Specifically on Reth 2.12.1: `07 07 01 <len_flags> <be_bytes>` where `<be_bytes>` is the unmasked block.
    // Fail-closed rule: if `has_stage_checkpoint` is set on Finish and we find a smaller block number
    // OR cannot prove it equals `block_number`, treat state masking as ACTIVE!
    if rem.len() >= 4 {
        let inner_flags = rem[3];
        let inner_len = (inner_flags & 0x0f) as usize;
        if inner_len <= 8 && 4 + inner_len == rem.len() {
            let mut um_be = [0u8; 8];
            um_be[8 - inner_len..].copy_from_slice(&rem[4..4 + inner_len]);
            let unmasked_block = u64::from_be_bytes(um_be);
            let active = unmasked_block < block_number;
            return Ok(FinishCheckpoint {
                block_number,
                state_masking_active: active,
                unmasked_block,
            });
        }
    }

    // Unknown non-empty Finish extra checkpoint -> fail closed conservatively.
    Ok(FinishCheckpoint {
        block_number,
        state_masking_active: true,
        unmasked_block: 0,
    })
}

#[inline]
fn strip_leading_zeros(bytes: &[u8]) -> &[u8] {
    let first_nz = bytes.iter().position(|&b| b != 0).unwrap_or(bytes.len());
    &bytes[first_nz..]
}

// ---------------------------------------------------------------------------
// Zero-Lock Strictly Read-Only Pure-Rust MDBX v3 `mmap` Reader
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
#[allow(dead_code)]
struct TreeInfo {
    flags: u16,
    height: u16,
    dupfix_size: u32,
    root: u32,
    items: u64,
    mod_txnid: u64,
}

impl TreeInfo {
    fn parse(bytes: &[u8]) -> Result<Self, StateDbError> {
        if bytes.len() < TREE_T_SIZE {
            return Err(StateDbError::DecodeError("tree_t shorter than 48B".into()));
        }
        Ok(Self {
            flags: u16::from_le_bytes([bytes[0], bytes[1]]),
            height: u16::from_le_bytes([bytes[2], bytes[3]]),
            dupfix_size: u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]),
            root: u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]),
            items: u64::from_le_bytes([
                bytes[32], bytes[33], bytes[34], bytes[35], bytes[36], bytes[37], bytes[38],
                bytes[39],
            ]),
            mod_txnid: u64::from_le_bytes([
                bytes[40], bytes[41], bytes[42], bytes[43], bytes[44], bytes[45], bytes[46],
                bytes[47],
            ]),
        })
    }
}

#[derive(Debug, Clone, Copy)]
struct MetaSnapshot {
    txnid: u64,
    pagesize: usize,
    main_root: u32,
}

struct MmapRegion {
    ptr: *const u8,
    len: usize,
    _file: File,
}

// SAFETY: `MmapRegion` holds an immutable `PROT_READ` mapping owned by this struct and
// unmapped only in `Drop`. Concurrent reads through `&MmapRegion` are race-free at the
// Rust aliasing level (and coordinated with the external Reth writer via seqlock + bounds checks).
unsafe impl Send for MmapRegion {}
unsafe impl Sync for MmapRegion {}

impl MmapRegion {
    fn open_readonly(dat_path: &Path) -> Result<Self, StateDbError> {
        let file = OpenOptions::new()
            .read(true)
            .open(dat_path)
            .map_err(|e| StateDbError::MdbxUnavailable(format!("open {}: {e}", dat_path.display())))?;
        let meta = file
            .metadata()
            .map_err(|e| StateDbError::Io(format!("stat {}: {e}", dat_path.display())))?;
        let len = usize::try_from(meta.len())
            .map_err(|_| StateDbError::Io("mdbx.dat exceeds addressable space".into()))?;
        if len < 4096 * 3 {
            return Err(StateDbError::MdbxUnavailable(format!(
                "mdbx.dat too small: {len} bytes"
            )));
        }
        let ptr = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                len,
                libc::PROT_READ,
                libc::MAP_SHARED,
                file.as_raw_fd(),
                0,
            )
        };
        if ptr == libc::MAP_FAILED {
            let err = std::io::Error::last_os_error();
            return Err(StateDbError::MdbxUnavailable(format!(
                "mmap PROT_READ failed on {}: {err}",
                dat_path.display()
            )));
        }
        // Advise kernel MADV_RANDOM to avoid sequential readahead evicting Reth's hot page cache!
        unsafe {
            let _ = libc::madvise(ptr, len, libc::MADV_RANDOM);
        }
        Ok(Self {
            ptr: ptr as *const u8,
            len,
            _file: file,
        })
    }

    #[inline]
    fn as_bytes(&self) -> &[u8] {
        // SAFETY: `ptr` is valid for `len` bytes for the lifetime of `&self` (PROT_READ mapping).
        unsafe { std::slice::from_raw_parts(self.ptr, self.len) }
    }
}

impl Drop for MmapRegion {
    fn drop(&mut self) {
        if !self.ptr.is_null() && self.len > 0 {
            unsafe {
                let _ = libc::munmap(self.ptr as *mut libc::c_void, self.len);
            }
        }
    }
}

/// Pure-Rust zero-lock strictly read-only MDBX v3 B+tree reader.
pub struct MmapMdbxReader {
    dat_path: PathBuf,
    region: RwLock<Arc<MmapRegion>>,
    pagesize: usize,
    seqlock_retries: Arc<AtomicU64>,
}

impl MmapMdbxReader {
    pub fn open(path: &Path, seqlock_retries: Arc<AtomicU64>) -> Result<Self, StateDbError> {
        let dat_path = resolve_mdbx_dat_path(path);
        let region = Arc::new(MmapRegion::open_readonly(&dat_path)?);
        let pagesize = Self::parse_pagesize(region.as_bytes())?;
        let reader = Self {
            dat_path,
            region: RwLock::new(region),
            pagesize,
            seqlock_retries,
        };
        // Validate meta troika on open
        let _ = reader.read_active_meta(reader.current_region().as_bytes())?;
        Ok(reader)
    }

    fn parse_pagesize(bytes: &[u8]) -> Result<usize, StateDbError> {
        if bytes.len() < PAGEHDRSZ + META_MIN_SIZE {
            return Err(StateDbError::MdbxUnavailable("mdbx.dat shorter than meta page".into()));
        }
        let magic = u64::from_le_bytes(
            bytes[PAGEHDRSZ..PAGEHDRSZ + 8]
                .try_into()
                .map_err(|_| StateDbError::DecodeError("magic slice".into()))?,
        );
        // MDBX magic prefix 0x59659dbdef4c11xx (data version 2 or 3)
        if (magic >> 8) != 0x0059_659d_bdef_4c11 {
            return Err(StateDbError::MdbxUnavailable(format!(
                "not an MDBX file (magic=0x{magic:016x})"
            )));
        }
        let ps = u32::from_le_bytes(
            bytes[PAGEHDRSZ + 44..PAGEHDRSZ + 48]
                .try_into()
                .map_err(|_| StateDbError::DecodeError("pagesize slice".into()))?,
        ) as usize;
        if !(256..=65536).contains(&ps) || !ps.is_power_of_two() {
            return Err(StateDbError::DecodeError(format!("invalid MDBX pagesize={ps}")));
        }
        Ok(ps)
    }

    #[inline]
    fn current_region(&self) -> Arc<MmapRegion> {
        self.region
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn maybe_remap_if_grown(&self) -> Result<Arc<MmapRegion>, StateDbError> {
        let cur = self.current_region();
        let disk_len = std::fs::metadata(&self.dat_path)
            .map(|m| m.len() as usize)
            .unwrap_or(cur.len);
        if disk_len <= cur.len {
            return Ok(cur);
        }
        let fresh = Arc::new(MmapRegion::open_readonly(&self.dat_path)?);
        let mut guard = self.region.write().unwrap_or_else(|e| e.into_inner());
        *guard = Arc::clone(&fresh);
        Ok(fresh)
    }

    #[inline]
    unsafe fn read_u32_le_volatile(ptr: *const u8) -> u32 {
        if (ptr as usize) & 3 == 0 {
            u32::from_le(std::ptr::read_volatile(ptr as *const u32))
        } else {
            let mut b = [0u8; 4];
            for i in 0..4 {
                b[i] = std::ptr::read_volatile(ptr.add(i));
            }
            u32::from_le_bytes(b)
        }
    }

    #[inline]
    unsafe fn read_u64_le_volatile(ptr: *const u8) -> u64 {
        if (ptr as usize) & 7 == 0 {
            u64::from_le(std::ptr::read_volatile(ptr as *const u64))
        } else {
            let lo = Self::read_u32_le_volatile(ptr) as u64;
            let hi = Self::read_u32_le_volatile(ptr.add(4)) as u64;
            lo | (hi << 32)
        }
    }

    fn read_active_meta(&self, data: &[u8]) -> Result<MetaSnapshot, StateDbError> {
        std::sync::atomic::fence(Ordering::Acquire);
        let ps = self.pagesize;
        let mut best: Option<MetaSnapshot> = None;
        for i in 0..3usize {
            let base = i
                .checked_mul(ps)
                .and_then(|o| o.checked_add(PAGEHDRSZ))
                .ok_or_else(|| StateDbError::DecodeError("meta offset overflow".into()))?;
            if base
                .checked_add(META_MIN_SIZE)
                .is_none_or(|end| end > data.len())
            {
                return Err(StateDbError::DecodeError("meta page out of bounds".into()));
            }
            // Strict libmdbx seqlock order (mdbx.c: writer sets txnid_b=0, txnid_a=T+1,
            // main.root, then txnid_b=T+1): load tb1 -> Acquire -> ta1 & main_root -> Acquire -> ta2 & tb2.
            let (tb1, ta1, main_root, ta2, tb2) = unsafe {
                let m_ptr = data.as_ptr().add(base);
                let tb1 = Self::read_u64_le_volatile(m_ptr.add(176));
                if tb1 == 0 {
                    continue;
                }
                std::sync::atomic::fence(Ordering::Acquire);
                let ta1 = Self::read_u64_le_volatile(m_ptr.add(8));
                let main_root = Self::read_u32_le_volatile(m_ptr.add(88 + 8));
                std::sync::atomic::fence(Ordering::Acquire);
                let ta2 = Self::read_u64_le_volatile(m_ptr.add(8));
                let tb2 = Self::read_u64_le_volatile(m_ptr.add(176));
                (tb1, ta1, main_root, ta2, tb2)
            };
            if tb1 > 0 && tb1 == ta1 && ta1 == ta2 && ta2 == tb2 {
                if best.map_or(true, |b| ta1 > b.txnid) {
                    best = Some(MetaSnapshot {
                        txnid: ta1,
                        pagesize: ps,
                        main_root,
                    });
                }
            }
        }
        best.ok_or_else(|| StateDbError::ConcurrentMutation("no steady MDBX meta page".into()))
    }

    /// Execute a read-only snapshot closure under a meta-troika `txnid` seqlock.
    fn with_snapshot<T, F>(&self, mut f: F) -> Result<(u64, T), StateDbError>
    where
        F: FnMut(&[u8], MetaSnapshot) -> Result<T, StateDbError>,
    {
        for attempt in 0..MAX_SEQLOCK_RETRIES {
            let region = if attempt == 0 {
                self.current_region()
            } else {
                self.seqlock_retries.fetch_add(1, Ordering::Relaxed);
                self.maybe_remap_if_grown()?
            };
            let data = region.as_bytes();
            let meta_before = self.read_active_meta(data)?;
            match f(data, meta_before) {
                Ok(val) => {
                    std::sync::atomic::fence(Ordering::Acquire);
                    let meta_after = self.read_active_meta(data)?;
                    if meta_after.txnid == meta_before.txnid {
                        return Ok((meta_before.txnid, val));
                    }
                    // Writer committed mid-read; retry cleanly on the new txnid.
                    continue;
                }
                Err(StateDbError::ConcurrentMutation(_)) => {
                    continue;
                }
                Err(e) => {
                    // Check if a concurrent commit caused a transient page anomaly.
                    if let Ok(meta_after) = self.read_active_meta(data) {
                        if meta_after.txnid != meta_before.txnid {
                            continue;
                        }
                    }
                    return Err(e);
                }
            }
        }
        Err(StateDbError::ConcurrentMutation(
            "seqlock retries exhausted during concurrent Reth MDBX write".into(),
        ))
    }

    fn get_page<'a>(data: &'a [u8], ps: usize, pgno: u32) -> Result<&'a [u8], StateDbError> {
        let start = (pgno as usize)
            .checked_mul(ps)
            .ok_or_else(|| StateDbError::ConcurrentMutation("pgno overflow".into()))?;
        let end = start
            .checked_add(ps)
            .ok_or_else(|| StateDbError::ConcurrentMutation("pgno end overflow".into()))?;
        data.get(start..end)
            .ok_or_else(|| StateDbError::ConcurrentMutation(format!("pgno {pgno} out of bounds")))
    }

    #[inline]
    fn parse_page_hdr(p: &[u8]) -> Result<(u64, u16, u16, u16, u32, u32), StateDbError> {
        if p.len() < PAGEHDRSZ {
            return Err(StateDbError::ConcurrentMutation("page shorter than header".into()));
        }
        // Read page header fields via volatile loads so a recycled page's txnid/pgno/flags
        // cannot be hoisted or cached across concurrent writer commits.
        let (page_txnid, dupfix_ksize, flags, lower, mp_pages, pgno) = unsafe {
            let ptr = p.as_ptr();
            let page_txnid = Self::read_u64_le_volatile(ptr);
            let word2 = Self::read_u32_le_volatile(ptr.add(8));
            let dupfix_ksize = (word2 & 0xffff) as u16;
            let flags = ((word2 >> 16) & 0xffff) as u16;
            let mp_pages = Self::read_u32_le_volatile(ptr.add(12));
            let lower = (mp_pages & 0xffff) as u16;
            let pgno = Self::read_u32_le_volatile(ptr.add(16));
            (page_txnid, dupfix_ksize, flags, lower, mp_pages, pgno)
        };
        Ok((page_txnid, dupfix_ksize, flags, lower, mp_pages, pgno))
    }

    #[inline]
    fn node_at<'a>(p: &'a [u8], idx: usize) -> Result<(u32, u8, &'a [u8], usize), StateDbError> {
        let eoff = PAGEHDRSZ + idx * 2;
        let eb = p
            .get(eoff..eoff + 2)
            .ok_or_else(|| StateDbError::ConcurrentMutation("entry index out of bounds".into()))?;
        let rel = u16::from_le_bytes([eb[0], eb[1]]) as usize;
        let noff = PAGEHDRSZ + rel;
        let nh = p
            .get(noff..noff + NODESIZE)
            .ok_or_else(|| StateDbError::ConcurrentMutation("node header out of bounds".into()))?;
        let dsize_or_child = u32::from_le_bytes([nh[0], nh[1], nh[2], nh[3]]);
        let nflags = nh[4];
        let ksize = u16::from_le_bytes([nh[6], nh[7]]) as usize;
        let kstart = noff + NODESIZE;
        let kend = kstart + ksize;
        let key = p
            .get(kstart..kend)
            .ok_or_else(|| StateDbError::ConcurrentMutation("node key out of bounds".into()))?;
        Ok((dsize_or_child, nflags, key, kend))
    }

    fn read_node_value<'a>(
        data: &'a [u8],
        ps: usize,
        max_txnid: u64,
        p: &'a [u8],
        dsize: u32,
        nflags: u8,
        dstart: usize,
    ) -> Result<&'a [u8], StateDbError> {
        let len = dsize as usize;
        if (nflags & N_BIG) != 0 {
            let pg_bytes = p
                .get(dstart..dstart + 4)
                .ok_or_else(|| StateDbError::ConcurrentMutation("bigdata pgno OOB".into()))?;
            let opg = u32::from_le_bytes([pg_bytes[0], pg_bytes[1], pg_bytes[2], pg_bytes[3]]);
            let start = (opg as usize)
                .checked_mul(ps)
                .and_then(|o| o.checked_add(PAGEHDRSZ))
                .ok_or_else(|| StateDbError::ConcurrentMutation("bigdata offset overflow".into()))?;
            let end = start
                .checked_add(len)
                .ok_or_else(|| StateDbError::ConcurrentMutation("bigdata end overflow".into()))?;
            // Validate first overflow page header: P_LARGE, exact pgno, non-future txnid, and mp_pages capacity.
            let hdr_page = Self::get_page(data, ps, opg)?;
            let (otxnid, _, oflags, _, mp_pages, opgno) = Self::parse_page_hdr(hdr_page)?;
            if (oflags & P_LARGE) == 0 {
                return Err(StateDbError::ConcurrentMutation("overflow page missing P_LARGE".into()));
            }
            if opgno != opg {
                return Err(StateDbError::ConcurrentMutation("overflow page pgno mismatch".into()));
            }
            if otxnid > max_txnid {
                return Err(StateDbError::ConcurrentMutation("overflow page recycled (txnid > meta)".into()));
            }
            let span_bytes = (mp_pages as usize)
                .checked_mul(ps)
                .ok_or_else(|| StateDbError::ConcurrentMutation("overflow mp_pages overflow".into()))?;
            let needed = PAGEHDRSZ
                .checked_add(len)
                .ok_or_else(|| StateDbError::ConcurrentMutation("overflow needed len overflow".into()))?;
            if span_bytes < needed {
                return Err(StateDbError::ConcurrentMutation(
                    "overflow mp_pages shorter than payload".into(),
                ));
            }
            data.get(start..end)
                .ok_or_else(|| StateDbError::ConcurrentMutation("bigdata payload OOB".into()))
        } else {
            let end = dstart
                .checked_add(len)
                .ok_or_else(|| StateDbError::ConcurrentMutation("inline val overflow".into()))?;
            p.get(dstart..end)
                .ok_or_else(|| StateDbError::ConcurrentMutation("inline val OOB".into()))
        }
    }

    fn btree_get<'a>(
        data: &'a [u8],
        ps: usize,
        max_txnid: u64,
        root: u32,
        target: &[u8],
    ) -> Result<Option<(&'a [u8], u8)>, StateDbError> {
        if root == INVALID_PGNO {
            return Ok(None);
        }
        let mut pg = root;
        for _depth in 0..MAX_BTREE_DEPTH {
            let p = Self::get_page(data, ps, pg)?;
            let (page_txnid, _, flags, lower, _, page_pgno) = Self::parse_page_hdr(p)?;
            if page_pgno != pg || page_txnid > max_txnid {
                return Err(StateDbError::ConcurrentMutation("page pgno/txnid mismatch".into()));
            }
            let nkeys = (lower as usize) >> 1;
            if (flags & P_BRANCH) != 0 {
                if nkeys == 0 {
                    return Err(StateDbError::ConcurrentMutation("empty branch page".into()));
                }
                let mut lo = 1usize;
                let mut hi = nkeys;
                while lo < hi {
                    let mid = (lo + hi) / 2;
                    let (_, _, key, _) = Self::node_at(p, mid)?;
                    if key <= target {
                        lo = mid + 1;
                    } else {
                        hi = mid;
                    }
                }
                let (child, _, _, _) = Self::node_at(p, lo - 1)?;
                pg = child;
            } else if (flags & P_LEAF) != 0 {
                let mut lo = 0usize;
                let mut hi = nkeys;
                while lo < hi {
                    let mid = (lo + hi) / 2;
                    let (_, _, key, _) = Self::node_at(p, mid)?;
                    if key < target {
                        lo = mid + 1;
                    } else {
                        hi = mid;
                    }
                }
                if lo < nkeys {
                    let (dsize, nflags, key, dstart) = Self::node_at(p, lo)?;
                    if key == target {
                        let val = Self::read_node_value(data, ps, max_txnid, p, dsize, nflags, dstart)?;
                        return Ok(Some((val, nflags)));
                    }
                }
                return Ok(None);
            } else {
                return Err(StateDbError::ConcurrentMutation(format!(
                    "unexpected btree page flags=0x{flags:04x}"
                )));
            }
        }
        Err(StateDbError::ConcurrentMutation("btree max depth exceeded".into()))
    }

    fn btree_last<'a>(
        data: &'a [u8],
        ps: usize,
        max_txnid: u64,
        root: u32,
    ) -> Result<Option<(&'a [u8], &'a [u8])>, StateDbError> {
        if root == INVALID_PGNO {
            return Ok(None);
        }
        let mut pg = root;
        for _depth in 0..MAX_BTREE_DEPTH {
            let p = Self::get_page(data, ps, pg)?;
            let (page_txnid, _, flags, lower, _, page_pgno) = Self::parse_page_hdr(p)?;
            if page_pgno != pg || page_txnid > max_txnid {
                return Err(StateDbError::ConcurrentMutation("page pgno/txnid mismatch".into()));
            }
            let nkeys = (lower as usize) >> 1;
            if nkeys == 0 {
                return Ok(None);
            }
            let (dc, nflags, key, dstart) = Self::node_at(p, nkeys - 1)?;
            if (flags & P_BRANCH) != 0 {
                pg = dc;
            } else if (flags & P_LEAF) != 0 {
                let val = Self::read_node_value(data, ps, max_txnid, p, dc, nflags, dstart)?;
                return Ok(Some((key, val)));
            } else {
                return Err(StateDbError::ConcurrentMutation("invalid page in btree_last".into()));
            }
        }
        Err(StateDbError::ConcurrentMutation("btree_last max depth exceeded".into()))
    }

    /// Lookup a DupSort value starting with `subkey_prefix` (32 bytes for Reth storage tables).
    fn dupsort_get_prefix<'a>(
        data: &'a [u8],
        ps: usize,
        max_txnid: u64,
        root: u32,
        key: &[u8],
        subkey_prefix: &[u8; 32],
    ) -> Result<Option<&'a [u8]>, StateDbError> {
        let Some((val, nflags)) = Self::btree_get(data, ps, max_txnid, root, key)? else {
            return Ok(None);
        };
        if (nflags & N_DUP) == 0 {
            if val.starts_with(subkey_prefix) {
                return Ok(Some(val));
            }
            return Ok(None);
        }
        if (nflags & N_TREE) != 0 {
            let sub = TreeInfo::parse(val)?;
            if sub.root == INVALID_PGNO {
                return Ok(None);
            }
            let mut pg = sub.root;
            for _depth in 0..MAX_BTREE_DEPTH {
                let p = Self::get_page(data, ps, pg)?;
                let (page_txnid, dupfix_ksize, flags, lower, _, page_pgno) = Self::parse_page_hdr(p)?;
                if page_pgno != pg || page_txnid > max_txnid {
                    return Err(StateDbError::ConcurrentMutation("sub-tree pgno/txnid mismatch".into()));
                }
                if (flags & P_BRANCH) != 0 {
                    let nkeys = (lower as usize) >> 1;
                    if nkeys == 0 {
                        return Err(StateDbError::ConcurrentMutation("empty sub-tree branch".into()));
                    }
                    let mut lo = 1usize;
                    let mut hi = nkeys;
                    while lo < hi {
                        let mid = (lo + hi) / 2;
                        let (_, _, k, _) = Self::node_at(p, mid)?;
                        // DupSort branch separator keys are `[32B slot_hash][1..32B compact_val]`;
                        // compare only the 32B subkey prefix so an exact-prefix separator descends
                        // into child `mid` rather than falling into `mid - 1`.
                        let k_cmp = &k[..k.len().min(subkey_prefix.len())];
                        if k_cmp <= subkey_prefix.as_slice() {
                            lo = mid + 1;
                        } else {
                            hi = mid;
                        }
                    }
                    let (child, _, _, _) = Self::node_at(p, lo - 1)?;
                    pg = child;
                } else if (flags & P_DUPFIX) != 0 {
                    let ksize = dupfix_ksize as usize;
                    if ksize == 0 {
                        return Err(StateDbError::ConcurrentMutation("zero dupfix_ksize".into()));
                    }
                    // Per libmdbx mdbx.c, mp_lower increments by sizeof(indx_t) == 2 per key on P_DUPFIX too.
                    let nkeys = (lower as usize) >> 1;
                    let mut lo = 0usize;
                    let mut hi = nkeys;
                    while lo < hi {
                        let mid = (lo + hi) / 2;
                        let s = PAGEHDRSZ + mid * ksize;
                        let k = p.get(s..s + ksize).ok_or_else(|| {
                            StateDbError::ConcurrentMutation("dupfix slice OOB".into())
                        })?;
                        if k < subkey_prefix.as_slice() {
                            lo = mid + 1;
                        } else {
                            hi = mid;
                        }
                    }
                    if lo < nkeys {
                        let s = PAGEHDRSZ + lo * ksize;
                        let k = p.get(s..s + ksize).ok_or_else(|| {
                            StateDbError::ConcurrentMutation("dupfix match OOB".into())
                        })?;
                        if k.starts_with(subkey_prefix) {
                            return Ok(Some(k));
                        }
                    }
                    return Ok(None);
                } else if (flags & P_LEAF) != 0 {
                    let nkeys = (lower as usize) >> 1;
                    let mut lo = 0usize;
                    let mut hi = nkeys;
                    while lo < hi {
                        let mid = (lo + hi) / 2;
                        let (_, _, k, _) = Self::node_at(p, mid)?;
                        if k < subkey_prefix.as_slice() {
                            lo = mid + 1;
                        } else {
                            hi = mid;
                        }
                    }
                    if lo < nkeys {
                        let (_, _, k, _) = Self::node_at(p, lo)?;
                        if k.starts_with(subkey_prefix) {
                            return Ok(Some(k));
                        }
                    }
                    return Ok(None);
                } else {
                    return Err(StateDbError::ConcurrentMutation(format!(
                        "unexpected sub-tree page flags=0x{flags:04x}"
                    )));
                }
            }
            Err(StateDbError::ConcurrentMutation("sub-tree max depth exceeded".into()))
        } else {
            // Inline P_SUBP sub-page inside the main leaf node value (no independent page txnid).
            let (_, dupfix_ksize, flags, lower, _, _) = Self::parse_page_hdr(val)?;
            if (flags & P_DUPFIX) != 0 {
                let ksize = dupfix_ksize as usize;
                if ksize == 0 {
                    return Err(StateDbError::ConcurrentMutation("zero subpage dupfix_ksize".into()));
                }
                let nkeys = (lower as usize) >> 1;
                let mut lo = 0usize;
                let mut hi = nkeys;
                while lo < hi {
                    let mid = (lo + hi) / 2;
                    let s = PAGEHDRSZ + mid * ksize;
                    let k = val.get(s..s + ksize).ok_or_else(|| {
                        StateDbError::ConcurrentMutation("subpage dupfix OOB".into())
                    })?;
                    if k < subkey_prefix.as_slice() {
                        lo = mid + 1;
                    } else {
                        hi = mid;
                    }
                }
                if lo < nkeys {
                    let s = PAGEHDRSZ + lo * ksize;
                    let k = val.get(s..s + ksize).ok_or_else(|| {
                        StateDbError::ConcurrentMutation("subpage dupfix match OOB".into())
                    })?;
                    if k.starts_with(subkey_prefix) {
                        return Ok(Some(k));
                    }
                }
                return Ok(None);
            } else {
                let nkeys = (lower as usize) >> 1;
                let mut lo = 0usize;
                let mut hi = nkeys;
                while lo < hi {
                    let mid = (lo + hi) / 2;
                    let (_, _, k, _) = Self::node_at(val, mid)?;
                    if k < subkey_prefix.as_slice() {
                        lo = mid + 1;
                    } else {
                        hi = mid;
                    }
                }
                if lo < nkeys {
                    let (_, _, k, _) = Self::node_at(val, lo)?;
                    if k.starts_with(subkey_prefix) {
                        return Ok(Some(k));
                    }
                }
                return Ok(None);
            }
        }
    }

    fn lookup_table(data: &[u8], meta: MetaSnapshot, name: &str) -> Result<Option<TreeInfo>, StateDbError> {
        let Some((val, nflags)) = Self::btree_get(data, meta.pagesize, meta.txnid, meta.main_root, name.as_bytes())? else {
            return Ok(None);
        };
        if (nflags & N_TREE) == 0 || val.len() < TREE_T_SIZE {
            return Ok(None);
        }
        Ok(Some(TreeInfo::parse(val)?))
    }

    pub fn get_at_txnid(
        &self,
        table: &str,
        key: &[u8],
        expected_txnid: Option<u64>,
    ) -> Result<Option<Vec<u8>>, StateDbError> {
        let (_, val) = self.with_snapshot(|data, meta| {
            if let Some(exp) = expected_txnid {
                if meta.txnid != exp {
                    return Err(StateDbError::ConcurrentMutation(format!(
                        "mdbx txnid advanced during verified execution: expected={exp}, observed={}",
                        meta.txnid
                    )));
                }
            }
            let Some(tree) = Self::lookup_table(data, meta, table)? else {
                return Ok(None);
            };
            Ok(Self::btree_get(data, meta.pagesize, meta.txnid, tree.root, key)?.map(|(v, _)| v.to_vec()))
        })?;
        Ok(val)
    }

    pub fn get(&self, table: &str, key: &[u8]) -> Result<Option<Vec<u8>>, StateDbError> {
        self.get_at_txnid(table, key, None)
    }

    pub fn get_dupsort_prefix_at_txnid(
        &self,
        table: &str,
        key: &[u8],
        subkey_prefix: &[u8; 32],
        expected_txnid: Option<u64>,
    ) -> Result<Option<Vec<u8>>, StateDbError> {
        let (_, val) = self.with_snapshot(|data, meta| {
            if let Some(exp) = expected_txnid {
                if meta.txnid != exp {
                    return Err(StateDbError::ConcurrentMutation(format!(
                        "mdbx txnid advanced during verified execution: expected={exp}, observed={}",
                        meta.txnid
                    )));
                }
            }
            let Some(tree) = Self::lookup_table(data, meta, table)? else {
                return Ok(None);
            };
            Ok(
                Self::dupsort_get_prefix(data, meta.pagesize, meta.txnid, tree.root, key, subkey_prefix)?
                    .map(|v| v.to_vec()),
            )
        })?;
        Ok(val)
    }

    pub fn get_dupsort_prefix(
        &self,
        table: &str,
        key: &[u8],
        subkey_prefix: &[u8; 32],
    ) -> Result<Option<Vec<u8>>, StateDbError> {
        self.get_dupsort_prefix_at_txnid(table, key, subkey_prefix, None)
    }

    pub fn inspect_tip(&self) -> Result<MdbxTipStatus, StateDbError> {
        let (txnid, status) = self.with_snapshot(|data, meta| {
            let ps = meta.pagesize;
            let hashed_items = Self::lookup_table(data, meta, "HashedAccounts")?
                .map(|t| t.items)
                .unwrap_or(0);
            let plain_items = Self::lookup_table(data, meta, "PlainAccountState")?
                .map(|t| t.items)
                .unwrap_or(0);
            let layout = if hashed_items > 0 || plain_items == 0 {
                StorageLayout::V2Hashed
            } else {
                StorageLayout::V1Plain
            };

            let mut persisted_block = 0u64;
            let mut finalized_block = None;
            let mut state_masking_active = false;
            let mut unmasked_block = 0u64;
            let mut tip_block_hash = None;
            let mut finish_seen = false;

            if let Some(cs_tree) = Self::lookup_table(data, meta, "ChainState")? {
                if let Some((v, _)) = Self::btree_get(data, ps, meta.txnid, cs_tree.root, &[0u8])? {
                    if v.len() == 8 {
                        finalized_block = Some(u64::from_le_bytes(v.try_into().unwrap()));
                    }
                }
                if let Some((v, _)) = Self::btree_get(data, ps, meta.txnid, cs_tree.root, &[1u8])? {
                    if v.len() == 8 {
                        persisted_block = u64::from_le_bytes(v.try_into().unwrap());
                        unmasked_block = persisted_block;
                    }
                }
            }

            if let Some(sc_tree) = Self::lookup_table(data, meta, "StageCheckpoints")? {
                if let Some((v, _)) = Self::btree_get(data, ps, meta.txnid, sc_tree.root, b"Finish")? {
                    let fc = decode_finish_checkpoint(v)?;
                    finish_seen = true;
                    if fc.block_number >= persisted_block {
                        persisted_block = fc.block_number;
                    }
                    state_masking_active = fc.state_masking_active;
                    unmasked_block = fc.unmasked_block;
                }
            }

            if let Some(ch_tree) = Self::lookup_table(data, meta, "CanonicalHeaders")? {
                if ch_tree.items > 0 {
                    if let Some((k, v)) = Self::btree_last(data, ps, meta.txnid, ch_tree.root)? {
                        if k.len() == 8 && v.len() == 32 {
                            let bn = u64::from_be_bytes(k.try_into().unwrap());
                            if !finish_seen && (persisted_block == 0 || bn >= persisted_block) {
                                persisted_block = bn;
                                if !state_masking_active {
                                    unmasked_block = bn;
                                }
                            }
                            if bn == persisted_block {
                                tip_block_hash = Some(B256::from_slice(v));
                            }
                        }
                    }
                }
            }

            Ok(MdbxTipStatus {
                layout,
                backend_kind: MdbxBackendKind::ReadOnlyMmap,
                meta_txnid: meta.txnid,
                persisted_block,
                finalized_block,
                state_masking_active,
                unmasked_block,
                tip_block_hash,
            })
        })?;
        Ok(MdbxTipStatus {
            meta_txnid: txnid,
            ..status
        })
    }
}

// ---------------------------------------------------------------------------
// Cooperative `signet-libmdbx` Strictly Read-Only Backend (Short-Lived RoTx)
// ---------------------------------------------------------------------------

pub struct CooperativeMdbxReader {
    env: Environment,
}

impl CooperativeMdbxReader {
    pub fn open(dir_path: &Path) -> Result<Self, StateDbError> {
        let flags = EnvironmentFlags {
            mode: Mode::ReadOnly,
            no_rdahead: true,
            accede: true,
            ..Default::default()
        };
        let env = Environment::builder()
            .set_flags(flags)
            .set_max_dbs(64)
            .open(dir_path)
            .map_err(|e| StateDbError::MdbxUnavailable(format!("libmdbx RO open {}: {e}", dir_path.display())))?;
        Ok(Self { env })
    }

    pub fn get_at_txnid(
        &self,
        table: &str,
        key: &[u8],
        expected_txnid: Option<u64>,
    ) -> Result<Option<Vec<u8>>, StateDbError> {
        // Short-lived RoTxSync dropped immediately before returning!
        let tx = self
            .env
            .begin_ro_sync()
            .map_err(|e| StateDbError::Io(format!("begin_ro_sync: {e}")))?;
        if let Some(exp) = expected_txnid {
            let cur = tx.id().unwrap_or(0);
            if cur != exp {
                return Err(StateDbError::ConcurrentMutation(format!(
                    "libmdbx txnid advanced during verified execution: expected={exp}, observed={cur}"
                )));
            }
        }
        let db = match tx.open_db(Some(table)) {
            Ok(db) => db,
            Err(_) => return Ok(None),
        };
        let val: Option<Vec<u8>> = tx
            .get(db.dbi(), key)
            .map_err(|e| StateDbError::Io(format!("libmdbx get {table}: {e}")))?;
        drop(tx);
        Ok(val)
    }

    pub fn get(&self, table: &str, key: &[u8]) -> Result<Option<Vec<u8>>, StateDbError> {
        self.get_at_txnid(table, key, None)
    }

    pub fn get_dupsort_prefix_at_txnid(
        &self,
        table: &str,
        key: &[u8],
        subkey_prefix: &[u8; 32],
        expected_txnid: Option<u64>,
    ) -> Result<Option<Vec<u8>>, StateDbError> {
        let tx = self
            .env
            .begin_ro_sync()
            .map_err(|e| StateDbError::Io(format!("begin_ro_sync: {e}")))?;
        if let Some(exp) = expected_txnid {
            let cur = tx.id().unwrap_or(0);
            if cur != exp {
                return Err(StateDbError::ConcurrentMutation(format!(
                    "libmdbx txnid advanced during verified execution: expected={exp}, observed={cur}"
                )));
            }
        }
        let db = match tx.open_db(Some(table)) {
            Ok(db) => db,
            Err(_) => return Ok(None),
        };
        let mut cursor = tx
            .cursor(db)
            .map_err(|e| StateDbError::Io(format!("libmdbx cursor {table}: {e}")))?;
        let val: Option<Vec<u8>> = cursor
            .get_both_range(key, subkey_prefix)
            .map_err(|e| StateDbError::Io(format!("libmdbx get_both_range {table}: {e}")))?;
        drop(cursor);
        drop(tx);
        match val {
            Some(v) if v.starts_with(subkey_prefix) => Ok(Some(v)),
            _ => Ok(None),
        }
    }

    pub fn get_dupsort_prefix(
        &self,
        table: &str,
        key: &[u8],
        subkey_prefix: &[u8; 32],
    ) -> Result<Option<Vec<u8>>, StateDbError> {
        self.get_dupsort_prefix_at_txnid(table, key, subkey_prefix, None)
    }

    pub fn inspect_tip(&self) -> Result<MdbxTipStatus, StateDbError> {
        let tx = self
            .env
            .begin_ro_sync()
            .map_err(|e| StateDbError::Io(format!("begin_ro_sync: {e}")))?;
        let meta_txnid = tx.id().unwrap_or(0);

        let hashed_entries = tx
            .open_db(Some("HashedAccounts"))
            .ok()
            .and_then(|db| tx.db_stat(&db).ok())
            .map(|s| s.entries())
            .unwrap_or(0);
        let plain_entries = tx
            .open_db(Some("PlainAccountState"))
            .ok()
            .and_then(|db| tx.db_stat(&db).ok())
            .map(|s| s.entries())
            .unwrap_or(0);
        let layout = if hashed_entries > 0 || plain_entries == 0 {
            StorageLayout::V2Hashed
        } else {
            StorageLayout::V1Plain
        };

        let mut persisted_block = 0u64;
        let mut finalized_block = None;
        let mut state_masking_active = false;
        let mut unmasked_block = 0u64;
        let mut tip_block_hash = None;
        let mut finish_seen = false;

        if let Ok(cs_db) = tx.open_db(Some("ChainState")) {
            if let Ok(Some(v)) = tx.get::<Vec<u8>>(cs_db.dbi(), &[0u8]) {
                if v.len() == 8 {
                    finalized_block = Some(u64::from_le_bytes(v.try_into().unwrap()));
                }
            }
            if let Ok(Some(v)) = tx.get::<Vec<u8>>(cs_db.dbi(), &[1u8]) {
                if v.len() == 8 {
                    persisted_block = u64::from_le_bytes(v.try_into().unwrap());
                    unmasked_block = persisted_block;
                }
            }
        }

        if let Ok(sc_db) = tx.open_db(Some("StageCheckpoints")) {
            if let Ok(Some(v)) = tx.get::<Vec<u8>>(sc_db.dbi(), b"Finish") {
                let fc = decode_finish_checkpoint(&v)?;
                finish_seen = true;
                if fc.block_number >= persisted_block {
                    persisted_block = fc.block_number;
                }
                state_masking_active = fc.state_masking_active;
                unmasked_block = fc.unmasked_block;
            }
        }

        if let Ok(ch_db) = tx.open_db(Some("CanonicalHeaders")) {
            if let Ok(mut cur) = tx.cursor(ch_db) {
                if let Ok(Some((k, v))) = cur.last::<Vec<u8>, Vec<u8>>() {
                    if k.len() == 8 && v.len() == 32 {
                        let bn = u64::from_be_bytes(k.try_into().unwrap());
                        if !finish_seen && (persisted_block == 0 || bn >= persisted_block) {
                            persisted_block = bn;
                            if !state_masking_active {
                                unmasked_block = bn;
                            }
                        }
                        if bn == persisted_block {
                            tip_block_hash = Some(B256::from_slice(&v));
                        }
                    }
                }
            }
        }

        drop(tx);
        Ok(MdbxTipStatus {
            layout,
            backend_kind: MdbxBackendKind::CooperativeLibMdbx,
            meta_txnid,
            persisted_block,
            finalized_block,
            state_masking_active,
            unmasked_block,
            tip_block_hash,
        })
    }
}

// ---------------------------------------------------------------------------
// Unified Static-Dispatch MdbxReader (Zero `Box<dyn Trait>`)
// ---------------------------------------------------------------------------

pub enum MdbxBackend {
    Cooperative(CooperativeMdbxReader),
    ReadOnlyMmap(MmapMdbxReader),
}

pub struct MdbxReader {
    backend: MdbxBackend,
    layout: StorageLayout,
}

impl MdbxReader {
    pub fn open(
        path: &Path,
        mode: MdbxOpenMode,
        seqlock_retries: Arc<AtomicU64>,
    ) -> Result<Self, StateDbError> {
        let dir_path = resolve_mdbx_dir_path(path);
        let backend = match mode {
            MdbxOpenMode::ReadOnlyMmap => {
                MdbxBackend::ReadOnlyMmap(MmapMdbxReader::open(&dir_path, seqlock_retries)?)
            }
            MdbxOpenMode::CooperativeLibMdbx => {
                MdbxBackend::Cooperative(CooperativeMdbxReader::open(&dir_path)?)
            }
            MdbxOpenMode::Auto => {
                // Only attempt Cooperative libmdbx if mdbx.lck is writable by this process;
                // otherwise libmdbx rejects EACCES and we seamlessly use O_RDONLY ReadOnlyMmap.
                let lck_path = dir_path.join("mdbx.lck");
                let lck_writable = OpenOptions::new().read(true).write(true).open(&lck_path).is_ok();
                if lck_writable {
                    match CooperativeMdbxReader::open(&dir_path) {
                        Ok(c) => MdbxBackend::Cooperative(c),
                        Err(_) => MdbxBackend::ReadOnlyMmap(MmapMdbxReader::open(
                            &dir_path,
                            seqlock_retries,
                        )?),
                    }
                } else {
                    MdbxBackend::ReadOnlyMmap(MmapMdbxReader::open(&dir_path, seqlock_retries)?)
                }
            }
        };
        let status = match &backend {
            MdbxBackend::Cooperative(c) => c.inspect_tip()?,
            MdbxBackend::ReadOnlyMmap(m) => m.inspect_tip()?,
        };
        Ok(Self {
            backend,
            layout: status.layout,
        })
    }

    #[inline]
    pub fn layout(&self) -> StorageLayout {
        self.layout
    }

    pub fn inspect_tip(&self) -> Result<MdbxTipStatus, StateDbError> {
        match &self.backend {
            MdbxBackend::Cooperative(c) => c.inspect_tip(),
            MdbxBackend::ReadOnlyMmap(m) => m.inspect_tip(),
        }
    }

    #[inline]
    fn raw_get_at_txnid(
        &self,
        table: &str,
        key: &[u8],
        expected_txnid: Option<u64>,
    ) -> Result<Option<Vec<u8>>, StateDbError> {
        match &self.backend {
            MdbxBackend::Cooperative(c) => c.get_at_txnid(table, key, expected_txnid),
            MdbxBackend::ReadOnlyMmap(m) => m.get_at_txnid(table, key, expected_txnid),
        }
    }

    #[inline]
    fn raw_get(&self, table: &str, key: &[u8]) -> Result<Option<Vec<u8>>, StateDbError> {
        self.raw_get_at_txnid(table, key, None)
    }

    #[inline]
    fn raw_get_dupsort_prefix_at_txnid(
        &self,
        table: &str,
        key: &[u8],
        subkey_prefix: &[u8; 32],
        expected_txnid: Option<u64>,
    ) -> Result<Option<Vec<u8>>, StateDbError> {
        match &self.backend {
            MdbxBackend::Cooperative(c) => {
                c.get_dupsort_prefix_at_txnid(table, key, subkey_prefix, expected_txnid)
            }
            MdbxBackend::ReadOnlyMmap(m) => {
                m.get_dupsort_prefix_at_txnid(table, key, subkey_prefix, expected_txnid)
            }
        }
    }

    /// Check if `block_hash` exists in `HeaderNumbers` (V2) pinned to `expected_txnid`.
    pub fn block_number_by_hash_at_txnid(
        &self,
        block_hash: B256,
        expected_txnid: Option<u64>,
    ) -> Result<Option<u64>, StateDbError> {
        let Some(v) = self.raw_get_at_txnid("HeaderNumbers", block_hash.as_slice(), expected_txnid)? else {
            return Ok(None);
        };
        if v.len() == 8 {
            Ok(Some(u64::from_le_bytes(v.try_into().unwrap())))
        } else {
            Err(StateDbError::DecodeError(format!(
                "invalid HeaderNumbers value len={}",
                v.len()
            )))
        }
    }

    /// Check if `block_hash` exists in `HeaderNumbers` (V2) and return its block number.
    pub fn block_number_by_hash(&self, block_hash: B256) -> Result<Option<u64>, StateDbError> {
        self.block_number_by_hash_at_txnid(block_hash, None)
    }

    /// Check `CanonicalHeaders[block_number]` (V1) pinned to `expected_txnid`.
    pub fn canonical_header_hash_at_txnid(
        &self,
        block_number: u64,
        expected_txnid: Option<u64>,
    ) -> Result<Option<B256>, StateDbError> {
        let Some(v) = self.raw_get_at_txnid("CanonicalHeaders", &block_number.to_be_bytes(), expected_txnid)? else {
            return Ok(None);
        };
        if v.len() == 32 {
            Ok(Some(B256::from_slice(&v)))
        } else {
            Err(StateDbError::DecodeError(format!(
                "invalid CanonicalHeaders value len={}",
                v.len()
            )))
        }
    }

    /// Check `CanonicalHeaders[block_number]` (V1) and return its canonical block hash.
    pub fn canonical_header_hash(&self, block_number: u64) -> Result<Option<B256>, StateDbError> {
        self.canonical_header_hash_at_txnid(block_number, None)
    }

    /// Verify whether `block_hash` is the EXACT persisted MDBX tip block atomically at `status.meta_txnid`!
    pub fn verify_hash_matches_tip(&self, status: &MdbxTipStatus, block_hash: B256) -> Result<bool, StateDbError> {
        if let Some(tip_h) = status.tip_block_hash {
            if tip_h == block_hash {
                return Ok(true);
            }
        }
        if status.persisted_block == 0 {
            return Ok(false);
        }
        if let Some(bn) = self.block_number_by_hash_at_txnid(block_hash, Some(status.meta_txnid))? {
            return Ok(bn == status.persisted_block);
        }
        if let Some(ch) = self.canonical_header_hash_at_txnid(status.persisted_block, Some(status.meta_txnid))? {
            return Ok(ch == block_hash);
        }
        Ok(false)
    }

    /// Read account directly from MDBX pinned to `expected_txnid` (`HashedAccounts` in V2, `PlainAccountState` in V1).
    pub fn read_account_at_txnid(
        &self,
        address: Address,
        expected_txnid: Option<u64>,
    ) -> Result<Option<RethAccount>, StateDbError> {
        let raw = match self.layout {
            StorageLayout::V2Hashed => {
                let key = keccak256(address.as_slice());
                self.raw_get_at_txnid("HashedAccounts", key.as_slice(), expected_txnid)?
            }
            StorageLayout::V1Plain => {
                self.raw_get_at_txnid("PlainAccountState", address.as_slice(), expected_txnid)?
            }
        };
        match raw {
            Some(bytes) => Ok(Some(decode_compact_account(&bytes)?)),
            None => Ok(None),
        }
    }

    /// Read account directly from MDBX (`HashedAccounts` in V2, `PlainAccountState` in V1).
    pub fn read_account_unchecked(&self, address: Address) -> Result<Option<RethAccount>, StateDbError> {
        self.read_account_at_txnid(address, None)
    }

    /// Read storage slot directly from MDBX pinned to `expected_txnid` (`HashedStorages` in V2, `PlainStorageState` in V1).
    pub fn read_storage_at_txnid(
        &self,
        address: Address,
        slot: U256,
        expected_txnid: Option<u64>,
    ) -> Result<U256, StateDbError> {
        let slot_be = slot.to_be_bytes::<32>();
        let (table, key_buf, subkey) = match self.layout {
            StorageLayout::V2Hashed => {
                let addr_h = keccak256(address.as_slice());
                let slot_h = keccak256(slot_be);
                ("HashedStorages", addr_h.0.to_vec(), slot_h.0)
            }
            StorageLayout::V1Plain => ("PlainStorageState", address.as_slice().to_vec(), slot_be),
        };
        let Some(entry) = self.raw_get_dupsort_prefix_at_txnid(table, &key_buf, &subkey, expected_txnid)? else {
            return Ok(U256::ZERO);
        };
        Ok(decode_compact_storage_entry(&entry, &subkey)?.unwrap_or(U256::ZERO))
    }

    /// Read storage slot directly from MDBX (`HashedStorages` in V2, `PlainStorageState` in V1).
    pub fn read_storage_unchecked(&self, address: Address, slot: U256) -> Result<U256, StateDbError> {
        self.read_storage_at_txnid(address, slot, None)
    }

    /// Read immutable content-addressed bytecode by `code_hash` from `Bytecodes`.
    pub fn read_bytecode_by_hash(&self, code_hash: B256) -> Result<Option<Bytecode>, StateDbError> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Some(Bytecode::default()));
        }
        let Some(bytes) = self.raw_get("Bytecodes", code_hash.as_slice())? else {
            return Ok(None);
        };
        Ok(Some(decode_compact_bytecode(&bytes)?))
    }

    /// Read raw unpadded bytecode bytes by `code_hash` (for byte-exact parity checks).
    pub fn read_raw_bytecode_by_hash(&self, code_hash: B256) -> Result<Option<Vec<u8>>, StateDbError> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Some(Vec::new()));
        }
        let Some(bytes) = self.raw_get("Bytecodes", code_hash.as_slice())? else {
            return Ok(None);
        };
        Ok(Some(decode_compact_bytecode_raw(&bytes)?.to_vec()))
    }
}

fn resolve_mdbx_dir_path(path: &Path) -> PathBuf {
    if path.file_name().and_then(|n| n.to_str()) == Some("mdbx.dat") {
        path.parent().unwrap_or(path).to_path_buf()
    } else {
        path.to_path_buf()
    }
}

fn resolve_mdbx_dat_path(path: &Path) -> PathBuf {
    if path.file_name().and_then(|n| n.to_str()) == Some("mdbx.dat") {
        path.to_path_buf()
    } else {
        path.join("mdbx.dat")
    }
}

// ---------------------------------------------------------------------------
// L0 Per-Tx/Frame Overlay & L1 Block Cache + Verified Tip-Delta Overlay
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct L0AccountOverride {
    pub balance: Option<U256>,
    pub nonce: Option<u64>,
    pub code: Option<Bytecode>,
    pub state_clear: bool,
    pub state_diff: HashMap<U256, U256>,
}

/// Per-tx / per-frame zero-allocation-lookup overlay (`L0`).
#[derive(Debug, Clone, Default)]
pub struct L0Overlay {
    pub accounts: HashMap<Address, L0AccountOverride>,
    pub codes_by_hash: HashMap<B256, Bytecode>,
    pub block_hashes: HashMap<u64, B256>,
}

impl L0Overlay {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_account_override(&mut self, addr: Address, ov: L0AccountOverride) {
        if let Some(ref code) = ov.code {
            let h = code.hash_slow();
            self.codes_by_hash.insert(h, code.clone());
        }
        self.accounts.insert(addr, ov);
    }

    pub fn merge_storage_diff(&mut self, addr: Address, slot: U256, value: U256) {
        self.accounts
            .entry(addr)
            .or_default()
            .state_diff
            .insert(slot, value);
    }

    pub fn register_code(&mut self, code: Bytecode) -> B256 {
        let h = code.hash_slow();
        self.codes_by_hash.insert(h, code);
        h
    }
}

/// Verified single-block post-state diff bridging `parent_hash -> block_hash`.
#[derive(Debug, Clone)]
pub struct VerifiedBlockDelta {
    pub block_number: u64,
    pub block_hash: B256,
    pub parent_hash: B256,
    /// Post-state accounts modified or destroyed (`None` = deleted/selfdestructed).
    pub accounts: HashMap<Address, Option<AccountInfo>>,
    /// Post-state storage slots modified in this block.
    pub storages: HashMap<(Address, U256), U256>,
    /// Newly deployed bytecodes in this block.
    pub bytecodes: HashMap<B256, Bytecode>,
}

/// Verified contiguous delta chain bridging `base_block_hash (MDBX tip) -> head_block_hash`.
#[derive(Debug, Clone)]
pub struct TipDeltaOverlay {
    pub base_block_number: u64,
    pub base_block_hash: B256,
    pub head_block_number: u64,
    pub head_block_hash: B256,
    /// Flattened post-state across `base+1 ..= head`.
    pub accounts: HashMap<Address, Option<AccountInfo>>,
    pub storages: HashMap<(Address, U256), U256>,
    pub bytecodes: HashMap<B256, Bytecode>,
    pub block_hashes: HashMap<u64, B256>,
}

impl TipDeltaOverlay {
    /// Validate hash chain continuity (`base_hash -> deltas[0] -> ... -> deltas[last]`)
    /// and flatten into an O(1) lookup overlay.
    pub fn from_verified_chain(
        base_block_number: u64,
        base_block_hash: B256,
        deltas: &[VerifiedBlockDelta],
    ) -> Result<Self, StateDbError> {
        if deltas.is_empty() {
            return Err(StateDbError::DecodeError("empty tip delta chain".into()));
        }
        let mut expected_parent = base_block_hash;
        let mut expected_num = base_block_number + 1;
        let mut accounts = HashMap::new();
        let mut storages = HashMap::new();
        let mut bytecodes = HashMap::new();
        let mut block_hashes = HashMap::new();
        block_hashes.insert(base_block_number, base_block_hash);

        for d in deltas {
            if d.parent_hash != expected_parent || d.block_number != expected_num {
                return Err(StateDbError::StaleTip {
                    requested_hash: d.block_hash,
                    mdbx_persisted_block: base_block_number,
                    tip_delta_head: Some(expected_parent),
                });
            }
            for (addr, info) in &d.accounts {
                accounts.insert(*addr, info.clone());
            }
            for (k, v) in &d.storages {
                storages.insert(*k, *v);
            }
            for (h, c) in &d.bytecodes {
                bytecodes.insert(*h, c.clone());
            }
            block_hashes.insert(d.block_number, d.block_hash);
            expected_parent = d.block_hash;
            expected_num += 1;
        }

        let last = deltas.last().unwrap();
        Ok(Self {
            base_block_number,
            base_block_hash,
            head_block_number: last.block_number,
            head_block_hash: last.block_hash,
            accounts,
            storages,
            bytecodes,
            block_hashes,
        })
    }
}

#[derive(Debug, Clone)]
pub struct StateDbConfig {
    pub l1_max_accounts: usize,
    pub l1_max_slots: usize,
    pub l1_max_bytecode_bytes: usize,
}

impl Default for StateDbConfig {
    fn default() -> Self {
        Self {
            l1_max_accounts: DEFAULT_L1_MAX_ACCOUNTS,
            l1_max_slots: DEFAULT_L1_MAX_SLOTS,
            l1_max_bytecode_bytes: DEFAULT_L1_MAX_BYTECODE_BYTES,
        }
    }
}

#[derive(Debug, Default)]
pub struct StateDbMetrics {
    pub l0_hits: AtomicU64,
    pub l1_hits: AtomicU64,
    pub tip_delta_hits: AtomicU64,
    pub l2_mdbx_reads: AtomicU64,
    pub l2_bytecode_reads: AtomicU64,
    pub stale_tip_rejects: AtomicU64,
    pub masking_rejects: AtomicU64,
    pub seqlock_retries: Arc<AtomicU64>,
    pub l1_invalidations: AtomicU64,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct StateDbMetricsSnapshot {
    pub l0_hits: u64,
    pub l1_hits: u64,
    pub tip_delta_hits: u64,
    pub l2_mdbx_reads: u64,
    pub l2_bytecode_reads: u64,
    pub stale_tip_rejects: u64,
    pub masking_rejects: u64,
    pub seqlock_retries: u64,
    pub l1_invalidations: u64,
}

#[derive(Default)]
struct L1BlockCache {
    parent_hash: B256,
    parent_number: u64,
    /// When true, L1 holds an externally verified exact state snapshot for `parent_hash`
    /// (e.g. from prestateTracer / replay fixture); MDBX is used only for immutable `Bytecodes`.
    seeded_complete: bool,
    accounts: HashMap<Address, Option<AccountInfo>>,
    storages: HashMap<(Address, U256), U256>,
    block_hashes: HashMap<u64, B256>,
    tip_delta: Option<Arc<TipDeltaOverlay>>,
}

#[derive(Default)]
struct PersistentBytecodeCache {
    codes: HashMap<B256, Bytecode>,
    total_bytes: usize,
}

/// Verified read strategy locked for the duration of one execution / batch.
#[derive(Debug, Clone)]
pub enum VerifiedReadMode {
    /// MDBX is unmasked AND `HeaderNumbers[parent_hash] == persisted_tip` (or `CanonicalHeaders`),
    /// pinned to exact `meta_txnid` so concurrent Reth commits can never produce cross-block torn reads.
    DirectMdbxTip { mdbx_persisted_block: u64, meta_txnid: u64 },
    /// MDBX is unmasked at `mdbx_tip` AND verified `Arc<TipDeltaOverlay>` bridges `mdbx_tip -> parent_hash`,
    /// pinned to exact `meta_txnid` (immune to concurrent `set_block_head` mutations).
    MdbxPlusTipDelta {
        mdbx_persisted_block: u64,
        meta_txnid: u64,
        overlay: Arc<TipDeltaOverlay>,
    },
    /// Verified complete L1 block seed for `parent_hash` (+ optional immutable MDBX `Bytecodes`).
    VerifiedSeedOnly,
}

impl VerifiedReadMode {
    #[inline]
    pub fn pinned_txnid(&self) -> Option<u64> {
        match self {
            Self::DirectMdbxTip { meta_txnid, .. } | Self::MdbxPlusTipDelta { meta_txnid, .. } => {
                Some(*meta_txnid)
            }
            Self::VerifiedSeedOnly => None,
        }
    }
}

/// Thread-safe modular 3-tier `StateDb` shared across R1, R2, R3a, and 8-core new-block pricing.
pub struct StateDb {
    mdbx: Option<MdbxReader>,
    config: StateDbConfig,
    l1: RwLock<L1BlockCache>,
    /// Content-addressed immutable bytecode cache (keyed by keccak256 code_hash, never stale!).
    bytecodes: RwLock<PersistentBytecodeCache>,
    pub metrics: StateDbMetrics,
}

impl StateDb {
    /// Open a strictly read-only Reth MDBX-backed `StateDb`.
    pub fn open_mdbx(
        path: &Path,
        mode: MdbxOpenMode,
        config: StateDbConfig,
    ) -> Result<Self, StateDbError> {
        let seqlock_retries = Arc::new(AtomicU64::new(0));
        let mdbx = MdbxReader::open(path, mode, Arc::clone(&seqlock_retries))?;
        let metrics = StateDbMetrics {
            seqlock_retries,
            ..Default::default()
        };
        Ok(Self {
            mdbx: Some(mdbx),
            config,
            l1: RwLock::new(L1BlockCache::default()),
            bytecodes: RwLock::new(PersistentBytecodeCache::default()),
            metrics,
        })
    }

    /// Create an L1-only `StateDb` (no MDBX handle; used for unit tests or seeded replay).
    pub fn new_memory_only(config: StateDbConfig) -> Self {
        Self {
            mdbx: None,
            config,
            l1: RwLock::new(L1BlockCache::default()),
            bytecodes: RwLock::new(PersistentBytecodeCache::default()),
            metrics: StateDbMetrics::default(),
        }
    }

    pub fn has_mdbx(&self) -> bool {
        self.mdbx.is_some()
    }

    pub fn mdbx_reader(&self) -> Option<&MdbxReader> {
        self.mdbx.as_ref()
    }

    pub fn tip_status(&self) -> Result<Option<MdbxTipStatus>, StateDbError> {
        match &self.mdbx {
            Some(m) => Ok(Some(m.inspect_tip()?)),
            None => Ok(None),
        }
    }

    pub fn metrics_snapshot(&self) -> StateDbMetricsSnapshot {
        StateDbMetricsSnapshot {
            l0_hits: self.metrics.l0_hits.load(Ordering::Relaxed),
            l1_hits: self.metrics.l1_hits.load(Ordering::Relaxed),
            tip_delta_hits: self.metrics.tip_delta_hits.load(Ordering::Relaxed),
            l2_mdbx_reads: self.metrics.l2_mdbx_reads.load(Ordering::Relaxed),
            l2_bytecode_reads: self.metrics.l2_bytecode_reads.load(Ordering::Relaxed),
            stale_tip_rejects: self.metrics.stale_tip_rejects.load(Ordering::Relaxed),
            masking_rejects: self.metrics.masking_rejects.load(Ordering::Relaxed),
            seqlock_retries: self.metrics.seqlock_retries.load(Ordering::Relaxed),
            l1_invalidations: self.metrics.l1_invalidations.load(Ordering::Relaxed),
        }
    }

    /// Atomically invalidate L1 block-scoped cache when switching to a new parent block head.
    /// Immutable content-addressed bytecodes remain cached across blocks.
    pub fn set_block_head(
        &self,
        parent_number: u64,
        parent_hash: B256,
        recent_block_hashes: &[(u64, B256)],
    ) {
        let mut l1 = self.l1.write().unwrap_or_else(|e| e.into_inner());
        // Never allow a lagging older block request to roll L1 backwards and wipe current head cache.
        if l1.parent_number > 0 && parent_number < l1.parent_number {
            return;
        }
        if l1.parent_hash != parent_hash {
            l1.parent_hash = parent_hash;
            l1.parent_number = parent_number;
            l1.seeded_complete = false;
            l1.accounts.clear();
            l1.storages.clear();
            l1.block_hashes.clear();
            // Drop tip_delta if it does not match the new head
            if l1
                .tip_delta
                .as_ref()
                .map_or(false, |td| td.head_block_hash != parent_hash)
            {
                l1.tip_delta = None;
            }
            self.metrics.l1_invalidations.fetch_add(1, Ordering::Relaxed);
        }
        l1.block_hashes.insert(parent_number, parent_hash);
        for &(bn, bh) in recent_block_hashes {
            l1.block_hashes.insert(bn, bh);
        }
    }

    /// Install a verified hash-chained Tip-Delta overlay bridging `mdbx_tip -> parent_hash`.
    pub fn apply_verified_tip_delta(&self, overlay: TipDeltaOverlay) -> Result<(), StateDbError> {
        // Verify base_block_hash exists in MDBX if MDBX is present
        if let Some(ref mdbx) = self.mdbx {
            let status = mdbx.inspect_tip()?;
            if status.state_masking_active {
                self.metrics.masking_rejects.fetch_add(1, Ordering::Relaxed);
                return Err(StateDbError::StateMaskingActive {
                    finish_block: status.persisted_block,
                    unmasked_block: status.unmasked_block,
                });
            }
            if !mdbx.verify_hash_matches_tip(&status, overlay.base_block_hash)? {
                self.metrics.stale_tip_rejects.fetch_add(1, Ordering::Relaxed);
                return Err(StateDbError::StaleTip {
                    requested_hash: overlay.base_block_hash,
                    mdbx_persisted_block: status.persisted_block,
                    tip_delta_head: Some(overlay.head_block_hash),
                });
            }
        }
        let mut l1 = self.l1.write().unwrap_or_else(|e| e.into_inner());
        // Always flush cached L1 entries & seeded flag when installing a new TipDelta overlay.
        l1.accounts.clear();
        l1.storages.clear();
        l1.seeded_complete = false;
        self.metrics.l1_invalidations.fetch_add(1, Ordering::Relaxed);
        l1.parent_hash = overlay.head_block_hash;
        l1.parent_number = overlay.head_block_number;
        for (&bn, &bh) in &overlay.block_hashes {
            l1.block_hashes.insert(bn, bh);
        }
        l1.tip_delta = Some(Arc::new(overlay));
        Ok(())
    }

    /// Seed verified exact L1 state for `parent_hash` (used by replay / parity benchmarks / tests).
    pub fn seed_verified_block_state(
        &self,
        parent_number: u64,
        parent_hash: B256,
        accounts: impl IntoIterator<Item = (Address, Option<AccountInfo>)>,
        storages: impl IntoIterator<Item = ((Address, U256), U256)>,
        bytecodes: impl IntoIterator<Item = (B256, Bytecode)>,
        block_hashes: &[(u64, B256)],
    ) {
        {
            let mut bc_cache = self.bytecodes.write().unwrap_or_else(|e| e.into_inner());
            for (h, bc) in bytecodes {
                self.insert_bytecode_locked(&mut bc_cache, h, bc);
            }
        }
        let mut l1 = self.l1.write().unwrap_or_else(|e| e.into_inner());
        if l1.parent_hash != parent_hash {
            l1.accounts.clear();
            l1.storages.clear();
            l1.block_hashes.clear();
            l1.tip_delta = None;
            l1.parent_hash = parent_hash;
            l1.parent_number = parent_number;
            self.metrics.l1_invalidations.fetch_add(1, Ordering::Relaxed);
        }
        l1.seeded_complete = true;
        l1.block_hashes.insert(parent_number, parent_hash);
        for &(bn, bh) in block_hashes {
            l1.block_hashes.insert(bn, bh);
        }
        for (addr, info) in accounts {
            l1.accounts.insert(addr, info);
        }
        for (k, v) in storages {
            l1.storages.insert(k, v);
        }
    }

    /// Cache an immutable bytecode by its hash (content-addressed, safe across blocks).
    pub fn cache_bytecode(&self, code: Bytecode) -> B256 {
        let h = code.hash_slow();
        let mut bc_cache = self.bytecodes.write().unwrap_or_else(|e| e.into_inner());
        self.insert_bytecode_locked(&mut bc_cache, h, code);
        h
    }

    fn insert_bytecode_locked(
        &self,
        cache: &mut PersistentBytecodeCache,
        hash: B256,
        code: Bytecode,
    ) {
        if cache.codes.contains_key(&hash) {
            return;
        }
        let sz = code.len();
        if cache.total_bytes + sz > self.config.l1_max_bytecode_bytes && !cache.codes.is_empty() {
            cache.codes.clear();
            cache.total_bytes = 0;
        }
        cache.total_bytes += sz;
        cache.codes.insert(hash, code);
    }

    /// Verify tip coherence and return a `VerifiedReadMode` for `parent_hash`.
    ///
    /// **FAIL-CLOSED GUARANTEE**:
    /// - Rejects active Reth state masking (`StateMaskingActive`).
    /// - Rejects any `parent_hash` that matches neither `mdbx_tip` nor a verified `TipDeltaOverlay`
    ///   (unless `parent_hash` has an explicitly seeded complete L1 snapshot).
    pub fn verify_tip_for_parent(&self, parent_hash: B256) -> Result<VerifiedReadMode, StateDbError> {
        // 1. Check if L1 holds a verified complete block seed for this exact parent_hash
        {
            let l1 = self.l1.read().unwrap_or_else(|e| e.into_inner());
            if l1.seeded_complete && l1.parent_hash == parent_hash {
                return Ok(VerifiedReadMode::VerifiedSeedOnly);
            }
        }

        // 2. Otherwise MDBX must be present, unmasked, and matched directly or via TipDelta
        let Some(ref mdbx) = self.mdbx else {
            self.metrics.stale_tip_rejects.fetch_add(1, Ordering::Relaxed);
            return Err(StateDbError::StaleTip {
                requested_hash: parent_hash,
                mdbx_persisted_block: 0,
                tip_delta_head: None,
            });
        };

        let status = mdbx.inspect_tip()?;
        if status.state_masking_active {
            self.metrics.masking_rejects.fetch_add(1, Ordering::Relaxed);
            return Err(StateDbError::StateMaskingActive {
                finish_block: status.persisted_block,
                unmasked_block: status.unmasked_block,
            });
        }

        // 2a. Direct-at-tip match (e.g. Reth with --engine.persistence-threshold 0)
        if mdbx.verify_hash_matches_tip(&status, parent_hash)? {
            return Ok(VerifiedReadMode::DirectMdbxTip {
                mdbx_persisted_block: status.persisted_block,
                meta_txnid: status.meta_txnid,
            });
        }

        // 2b. Verified Tip-Delta match (MDBX unmasked at N-k, verified Arc<TipDeltaOverlay> bridges N-k -> N)
        let tip_delta_head = {
            let l1 = self.l1.read().unwrap_or_else(|e| e.into_inner());
            if let Some(ref td) = l1.tip_delta {
                if td.head_block_hash == parent_hash
                    && mdbx.verify_hash_matches_tip(&status, td.base_block_hash)?
                {
                    return Ok(VerifiedReadMode::MdbxPlusTipDelta {
                        mdbx_persisted_block: status.persisted_block,
                        meta_txnid: status.meta_txnid,
                        overlay: Arc::clone(td),
                    });
                }
                Some(td.head_block_hash)
            } else {
                None
            }
        };

        // 3. Mismatch -> FAIL CLOSED!
        self.metrics.stale_tip_rejects.fetch_add(1, Ordering::Relaxed);
        Err(StateDbError::StaleTip {
            requested_hash: parent_hash,
            mdbx_persisted_block: status.persisted_block,
            tip_delta_head,
        })
    }

    /// Build a zero-overhead REVM `DatabaseRef` view locked to `parent_hash` and `l0`.
    pub fn view<'a>(
        &'a self,
        parent_hash: B256,
        l0: &'a L0Overlay,
    ) -> Result<StateDbView<'a>, StateDbError> {
        let mode = self.verify_tip_for_parent(parent_hash)?;
        Ok(StateDbView {
            db: self,
            l0,
            parent_hash,
            mode,
        })
    }

    /// Build a view with an already-verified mode (used by parallel rayon workers in the same batch).
    #[inline]
    pub fn view_with_verified_mode<'a>(
        &'a self,
        parent_hash: B256,
        mode: VerifiedReadMode,
        l0: &'a L0Overlay,
    ) -> StateDbView<'a> {
        StateDbView {
            db: self,
            l0,
            parent_hash,
            mode,
        }
    }

    fn read_base_account(
        &self,
        parent_hash: B256,
        mode: &VerifiedReadMode,
        address: Address,
    ) -> Result<Option<AccountInfo>, StateDbError> {
        // 1. Snapshot-captured TipDelta overlay (immune to concurrent set_block_head)
        if let VerifiedReadMode::MdbxPlusTipDelta { overlay, .. } = mode {
            if let Some(acct) = overlay.accounts.get(&address) {
                self.metrics.tip_delta_hits.fetch_add(1, Ordering::Relaxed);
                return Ok(acct.clone());
            }
        }
        // 2. Check L1 under short read lock
        {
            let l1 = self.l1.read().unwrap_or_else(|e| e.into_inner());
            if l1.parent_hash == parent_hash {
                if let Some(acct) = l1.accounts.get(&address) {
                    self.metrics.l1_hits.fetch_add(1, Ordering::Relaxed);
                    return Ok(acct.clone());
                }
                if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
                    if !l1.seeded_complete {
                        return Err(StateDbError::ConcurrentMutation(
                            "seeded L1 snapshot invalidated during execution".into(),
                        ));
                    }
                    // For a seeded complete block snapshot, absent accounts are empty accounts.
                    self.metrics.l1_hits.fetch_add(1, Ordering::Relaxed);
                    return Ok(None);
                }
            } else if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
                // Fail closed — never fall through to live L2 MDBX from VerifiedSeedOnly!
                return Err(StateDbError::ConcurrentMutation(
                    "seeded L1 parent_hash changed during execution".into(),
                ));
            }
        }

        // 3. L2 MDBX read pinned to verified `meta_txnid` (fail-closed on concurrent Reth block commit!)
        let mdbx = self
            .mdbx
            .as_ref()
            .ok_or_else(|| StateDbError::MdbxUnavailable("no mdbx backend".into()))?;
        self.metrics.l2_mdbx_reads.fetch_add(1, Ordering::Relaxed);
        let acct = mdbx
            .read_account_at_txnid(address, mode.pinned_txnid())?
            .map(|a| a.to_account_info());

        // Populate bounded L1 cache
        {
            let mut l1 = self.l1.write().unwrap_or_else(|e| e.into_inner());
            if l1.parent_hash == parent_hash && !l1.seeded_complete {
                if l1.accounts.len() >= self.config.l1_max_accounts {
                    l1.accounts.clear();
                }
                l1.accounts.insert(address, acct.clone());
            }
        }
        Ok(acct)
    }

    fn read_base_storage(
        &self,
        parent_hash: B256,
        mode: &VerifiedReadMode,
        address: Address,
        slot: U256,
    ) -> Result<U256, StateDbError> {
        // 1. Snapshot-captured TipDelta overlay (immune to concurrent set_block_head)
        if let VerifiedReadMode::MdbxPlusTipDelta { overlay, .. } = mode {
            if let Some(&val) = overlay.storages.get(&(address, slot)) {
                self.metrics.tip_delta_hits.fetch_add(1, Ordering::Relaxed);
                return Ok(val);
            }
        }
        // 2. Check L1 under short read lock
        {
            let l1 = self.l1.read().unwrap_or_else(|e| e.into_inner());
            if l1.parent_hash == parent_hash {
                if let Some(&val) = l1.storages.get(&(address, slot)) {
                    self.metrics.l1_hits.fetch_add(1, Ordering::Relaxed);
                    return Ok(val);
                }
                if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
                    if !l1.seeded_complete {
                        return Err(StateDbError::ConcurrentMutation(
                            "seeded L1 snapshot invalidated during execution".into(),
                        ));
                    }
                    self.metrics.l1_hits.fetch_add(1, Ordering::Relaxed);
                    return Ok(U256::ZERO);
                }
            } else if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
                return Err(StateDbError::ConcurrentMutation(
                    "seeded L1 parent_hash changed during execution".into(),
                ));
            }
        }

        let mdbx = self
            .mdbx
            .as_ref()
            .ok_or_else(|| StateDbError::MdbxUnavailable("no mdbx backend".into()))?;
        self.metrics.l2_mdbx_reads.fetch_add(1, Ordering::Relaxed);
        let val = mdbx.read_storage_at_txnid(address, slot, mode.pinned_txnid())?;

        {
            let mut l1 = self.l1.write().unwrap_or_else(|e| e.into_inner());
            if l1.parent_hash == parent_hash && !l1.seeded_complete {
                if l1.storages.len() >= self.config.l1_max_slots {
                    l1.storages.clear();
                }
                l1.storages.insert((address, slot), val);
            }
        }
        Ok(val)
    }

    fn read_base_code_by_hash(
        &self,
        _parent_hash: B256,
        mode: &VerifiedReadMode,
        code_hash: B256,
    ) -> Result<Bytecode, StateDbError> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Bytecode::default());
        }
        // Check persistent content-addressed bytecode cache
        {
            let bc = self.bytecodes.read().unwrap_or_else(|e| e.into_inner());
            if let Some(code) = bc.codes.get(&code_hash) {
                self.metrics.l1_hits.fetch_add(1, Ordering::Relaxed);
                return Ok(code.clone());
            }
        }
        // Check snapshot-captured TipDelta newly deployed bytecodes
        if let VerifiedReadMode::MdbxPlusTipDelta { overlay, .. } = mode {
            if let Some(code) = overlay.bytecodes.get(&code_hash) {
                self.metrics.tip_delta_hits.fetch_add(1, Ordering::Relaxed);
                return Ok(code.clone());
            }
        }
        // Immutable content-addressed Bytecodes read from MDBX (safe even in VerifiedSeedOnly!)
        if let Some(ref mdbx) = self.mdbx {
            self.metrics.l2_bytecode_reads.fetch_add(1, Ordering::Relaxed);
            if let Some(code) = mdbx.read_bytecode_by_hash(code_hash)? {
                let mut bc = self.bytecodes.write().unwrap_or_else(|e| e.into_inner());
                self.insert_bytecode_locked(&mut bc, code_hash, code.clone());
                return Ok(code);
            }
        }
        Err(StateDbError::DecodeError(format!(
            "bytecode not found for hash {code_hash:#x}"
        )))
    }

    fn read_base_block_hash(
        &self,
        parent_hash: B256,
        mode: &VerifiedReadMode,
        number: u64,
    ) -> Result<B256, StateDbError> {
        if let VerifiedReadMode::MdbxPlusTipDelta { overlay, .. } = mode {
            if let Some(&h) = overlay.block_hashes.get(&number) {
                self.metrics.tip_delta_hits.fetch_add(1, Ordering::Relaxed);
                return Ok(h);
            }
        }
        {
            let l1 = self.l1.read().unwrap_or_else(|e| e.into_inner());
            if l1.parent_hash == parent_hash {
                if let Some(&h) = l1.block_hashes.get(&number) {
                    self.metrics.l1_hits.fetch_add(1, Ordering::Relaxed);
                    return Ok(h);
                }
            } else if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
                return Err(StateDbError::ConcurrentMutation(
                    "seeded L1 parent_hash changed during block_hash lookup".into(),
                ));
            }
        }
        if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
            return Err(StateDbError::MissingBlockHash(number));
        }
        if let Some(ref mdbx) = self.mdbx {
            if let Some(h) = mdbx.canonical_header_hash_at_txnid(number, mode.pinned_txnid())? {
                self.metrics.l2_mdbx_reads.fetch_add(1, Ordering::Relaxed);
                return Ok(h);
            }
        }
        Err(StateDbError::MissingBlockHash(number))
    }
}

/// Static-dispatch REVM `DatabaseRef` over `L0 -> L1/TipDelta -> L2 (Read-Only MDBX)`.
pub struct StateDbView<'a> {
    db: &'a StateDb,
    l0: &'a L0Overlay,
    parent_hash: B256,
    mode: VerifiedReadMode,
}

impl<'a> StateDbView<'a> {
    #[inline]
    pub fn mode(&self) -> &VerifiedReadMode {
        &self.mode
    }
}

impl<'a> DatabaseRef for StateDbView<'a> {
    type Error = StateDbError;

    fn basic_ref(&self, address: Address) -> Result<Option<AccountInfo>, Self::Error> {
        if let Some(ov) = self.l0.accounts.get(&address) {
            self.db.metrics.l0_hits.fetch_add(1, Ordering::Relaxed);
            // Skip base lookup ONLY when balance, nonce, and code are ALL explicitly supplied;
            // `state_clear` clears storage slots only and must preserve base balance/nonce/code.
            if ov.balance.is_some() && ov.nonce.is_some() && ov.code.is_some() {
                let code = ov.code.clone();
                let code_hash = code.as_ref().map(|c| c.hash_slow()).unwrap_or(KECCAK_EMPTY);
                return Ok(Some(AccountInfo {
                    balance: ov.balance.unwrap_or(U256::ZERO),
                    nonce: ov.nonce.unwrap_or(0),
                    code_hash,
                    code,
                    account_id: None,
                }));
            }
            // Partial override (e.g. only stateDiff, stateClear, or balance/code) -> merge over base!
            let base = self
                .db
                .read_base_account(self.parent_hash, &self.mode, address)?
                .unwrap_or_default();
            let (code_hash, code) = if let Some(ref c) = ov.code {
                (c.hash_slow(), Some(c.clone()))
            } else {
                (base.code_hash, base.code)
            };
            return Ok(Some(AccountInfo {
                balance: ov.balance.unwrap_or(base.balance),
                nonce: ov.nonce.unwrap_or(base.nonce),
                code_hash,
                code,
                account_id: None,
            }));
        }
        self.db
            .read_base_account(self.parent_hash, &self.mode, address)
    }

    fn code_by_hash_ref(&self, code_hash: B256) -> Result<Bytecode, Self::Error> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Bytecode::default());
        }
        if let Some(c) = self.l0.codes_by_hash.get(&code_hash) {
            self.db.metrics.l0_hits.fetch_add(1, Ordering::Relaxed);
            return Ok(c.clone());
        }
        self.db
            .read_base_code_by_hash(self.parent_hash, &self.mode, code_hash)
    }

    fn storage_ref(&self, address: Address, index: U256) -> Result<U256, Self::Error> {
        if let Some(ov) = self.l0.accounts.get(&address) {
            if let Some(&v) = ov.state_diff.get(&index) {
                self.db.metrics.l0_hits.fetch_add(1, Ordering::Relaxed);
                return Ok(v);
            }
            if ov.state_clear {
                self.db.metrics.l0_hits.fetch_add(1, Ordering::Relaxed);
                return Ok(U256::ZERO);
            }
        }
        self.db
            .read_base_storage(self.parent_hash, &self.mode, address, index)
    }

    fn block_hash_ref(&self, number: u64) -> Result<B256, Self::Error> {
        if let Some(&h) = self.l0.block_hashes.get(&number) {
            self.db.metrics.l0_hits.fetch_add(1, Ordering::Relaxed);
            return Ok(h);
        }
        self.db
            .read_base_block_hash(self.parent_hash, &self.mode, number)
    }
}

// ---------------------------------------------------------------------------
// Unit Tests (Synthetic Real MDBX DB via signet-libmdbx + Cross-Backend Parity)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use signet_libmdbx::{DatabaseFlags, WriteFlags};

    fn temp_dir(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "state_db_test_{name}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    fn build_synthetic_reth_v2_mdbx(
        dir: &Path,
        tip_block: u64,
        tip_hash: B256,
        state_masking: bool,
        accounts: &[(Address, RethAccount)],
        storages: &[(Address, U256, U256)],
        bytecodes: &[(B256, Vec<u8>)],
    ) {
        let env = Environment::builder()
            .set_max_dbs(16)
            .open(dir)
            .expect("open synthetic rw mdbx");
        let tx = env.begin_rw_sync().unwrap();
        let db_ha = tx.create_db(Some("HashedAccounts"), DatabaseFlags::empty()).unwrap();
        let db_hs = tx.create_db(Some("HashedStorages"), DatabaseFlags::DUP_SORT).unwrap();
        let db_bc = tx.create_db(Some("Bytecodes"), DatabaseFlags::empty()).unwrap();
        let db_hn = tx.create_db(Some("HeaderNumbers"), DatabaseFlags::empty()).unwrap();
        let db_cs = tx.create_db(Some("ChainState"), DatabaseFlags::empty()).unwrap();
        let db_sc = tx.create_db(Some("StageCheckpoints"), DatabaseFlags::empty()).unwrap();

        for (addr, acct) in accounts {
            let k = keccak256(addr.as_slice());
            let v = encode_compact_account(acct);
            tx.put(db_ha, k.as_slice(), &v, WriteFlags::empty()).unwrap();
        }
        for &(addr, slot, val) in storages {
            let k = keccak256(addr.as_slice());
            let sk = keccak256(slot.to_be_bytes::<32>());
            let v = encode_compact_storage_entry(&sk.0, val);
            tx.put(db_hs, k.as_slice(), &v, WriteFlags::empty()).unwrap();
        }
        for (ch, raw) in bytecodes {
            let v = encode_compact_bytecode(raw);
            tx.put(db_bc, ch.as_slice(), &v, WriteFlags::empty()).unwrap();
        }
        tx.put(
            db_hn,
            tip_hash.as_slice(),
            &tip_block.to_le_bytes(),
            WriteFlags::empty(),
        )
        .unwrap();
        tx.put(
            db_cs,
            &[1u8],
            &tip_block.to_le_bytes(),
            WriteFlags::empty(),
        )
        .unwrap();

        // Encode StageCheckpoints[Finish]
        let bn_be = tip_block.to_be_bytes();
        let bn_trim = strip_leading_zeros(&bn_be);
        let mut finish_val = Vec::new();
        if state_masking {
            finish_val.push(0x10 | (bn_trim.len() as u8));
            finish_val.extend_from_slice(bn_trim);
            finish_val.extend_from_slice(&[0x07, 0x07, 0x01]);
            let masked = tip_block.saturating_sub(30).to_be_bytes();
            let m_trim = strip_leading_zeros(&masked);
            finish_val.push(m_trim.len() as u8);
            finish_val.extend_from_slice(m_trim);
        } else {
            finish_val.push(bn_trim.len() as u8);
            finish_val.extend_from_slice(bn_trim);
        }
        tx.put(db_sc, b"Finish", &finish_val, WriteFlags::empty()).unwrap();
        tx.commit().unwrap();
    }

    #[test]
    fn compact_account_and_finish_checkpoint_roundtrip() {
        let weth_hex = hex::decode("b1040101cbd3521fa4ce13536ff0d0a06b12ac47863b5c7be4185c2deaad1c61557033f56c7d4ea74429cbb25e23").unwrap();
        let acct = decode_compact_account(&weth_hex).unwrap();
        assert_eq!(acct.nonce, 1);
        assert_eq!(
            acct.balance,
            U256::from_str_radix("01cbd3521fa4ce13536ff0", 16).unwrap()
        );
        assert_eq!(encode_compact_account(&acct), weth_hex);

        // Live Reth 2.12.1 Finish checkpoint with 30-block state masking
        let finish_masked = hex::decode("1401974299070701040197427b").unwrap();
        let fc = decode_finish_checkpoint(&finish_masked).unwrap();
        assert_eq!(fc.block_number, 26_690_201);
        assert!(fc.state_masking_active);
        assert_eq!(fc.unmasked_block, 26_690_171);

        // Unmasked Finish checkpoint (with --engine.persistence-threshold 0)
        let finish_clean = hex::decode("0401974299").unwrap();
        let fc2 = decode_finish_checkpoint(&finish_clean).unwrap();
        assert_eq!(fc2.block_number, 26_690_201);
        assert!(!fc2.state_masking_active);
        assert_eq!(fc2.unmasked_block, 26_690_201);
    }

    #[test]
    fn compact_bytecode_legacy_analyzed_and_eip7702() {
        // EIP-7702 real mainnet format from Reth 2.12.1
        let raw_7702 = hex::decode("00000017ef01008a67b5020ee254ef48e3b6a04927f39baf7e408a04").unwrap();
        let slice = decode_compact_bytecode_raw(&raw_7702).unwrap();
        assert_eq!(slice.len(), 23);
        assert_eq!(&slice[..3], &[0xef, 0x01, 0x00]);
        let bc = decode_compact_bytecode(&raw_7702).unwrap();
        assert!(bc.is_eip7702());

        // LegacyAnalyzed format: padded_len=5 (code=4B + 1B pad), variant=2, orig_len=4, jumptable=1B
        let mut legacy = Vec::new();
        legacy.extend_from_slice(&5u32.to_be_bytes());
        legacy.extend_from_slice(&[0x60, 0x00, 0x5b, 0x00, 0x00]);
        legacy.push(2u8);
        legacy.extend_from_slice(&4u64.to_be_bytes());
        legacy.push(0x04u8);
        let decoded_raw = decode_compact_bytecode_raw(&legacy).unwrap();
        assert_eq!(decoded_raw, &[0x60, 0x00, 0x5b, 0x00]);
        let decoded_bc = decode_compact_bytecode(&legacy).unwrap();
        assert_eq!(decoded_bc.original_bytes().as_ref(), &[0x60, 0x00, 0x5b, 0x00]);
    }

    #[test]
    fn cross_backend_parity_stale_tip_and_tip_delta_guards() {
        let dir = temp_dir("v2_parity");
        let tip_block = 26_690_500u64;
        let tip_hash = B256::repeat_byte(0xAA);
        let next_hash = B256::repeat_byte(0xBB);
        let stale_hash = B256::repeat_byte(0xCC);

        let contract = Address::repeat_byte(0x11);
        let big_code = vec![0x60u8; 8192]; // > 1 page -> tests N_BIG overflow page!
        let big_code_hash = keccak256(&big_code);

        // Create 80 slots on `contract` so libmdbx builds a real DupSort sub-B+tree (N_DUP | N_TREE)!
        let mut storages = Vec::new();
        for i in 0u64..80 {
            storages.push((contract, U256::from(i), U256::from(i * 1000 + 7)));
        }
        let accounts = vec![(
            contract,
            RethAccount {
                nonce: 42,
                balance: U256::from(123_456_789u64),
                code_hash: big_code_hash,
            },
        )];
        build_synthetic_reth_v2_mdbx(
            &dir,
            tip_block,
            tip_hash,
            false,
            &accounts,
            &storages,
            &[(big_code_hash, big_code.clone())],
        );

        // Verify BOTH CooperativeLibMdbx and ReadOnlyMmap produce 100% identical results!
        for mode in [MdbxOpenMode::CooperativeLibMdbx, MdbxOpenMode::ReadOnlyMmap] {
            let db = StateDb::open_mdbx(&dir, mode, StateDbConfig::default()).unwrap();
            db.set_block_head(tip_block, tip_hash, &[]);

            // 1. Stale tip MUST fail closed!
            let stale_err = db.verify_tip_for_parent(stale_hash).unwrap_err();
            assert!(matches!(stale_err, StateDbError::StaleTip { .. }));

            // 2. Exact tip MUST succeed and read all 80 DupSort slots + 8KB N_BIG bytecode!
            let l0 = L0Overlay::new();
            let view = db.view(tip_hash, &l0).unwrap();
            assert!(matches!(
                view.mode(),
                VerifiedReadMode::DirectMdbxTip {
                    mdbx_persisted_block,
                    meta_txnid,
                } if *mdbx_persisted_block == tip_block && *meta_txnid > 0
            ));
            let info = view.basic_ref(contract).unwrap().unwrap();
            assert_eq!(info.nonce, 42);
            assert_eq!(info.balance, U256::from(123_456_789u64));
            assert_eq!(info.code_hash, big_code_hash);
            let code = view.code_by_hash_ref(big_code_hash).unwrap();
            assert_eq!(code.original_bytes().as_ref(), big_code.as_slice());

            for i in 0u64..80 {
                assert_eq!(
                    view.storage_ref(contract, U256::from(i)).unwrap(),
                    U256::from(i * 1000 + 7),
                    "slot {i} mismatch on mode={mode:?}"
                );
            }
            assert_eq!(view.storage_ref(contract, U256::from(999)).unwrap(), U256::ZERO);

            // 3. Verified Tip-Delta bridging tip_block -> tip_block + 1!
            let mut delta_storages = HashMap::new();
            delta_storages.insert((contract, U256::from(5)), U256::from(999_999u64));
            let delta = VerifiedBlockDelta {
                block_number: tip_block + 1,
                block_hash: next_hash,
                parent_hash: tip_hash,
                accounts: HashMap::new(),
                storages: delta_storages,
                bytecodes: HashMap::new(),
            };
            let overlay = TipDeltaOverlay::from_verified_chain(tip_block, tip_hash, &[delta]).unwrap();
            db.apply_verified_tip_delta(overlay).unwrap();

            let view2 = db.view(next_hash, &l0).unwrap();
            assert!(matches!(
                view2.mode(),
                VerifiedReadMode::MdbxPlusTipDelta {
                    mdbx_persisted_block,
                    meta_txnid,
                    ..
                } if *mdbx_persisted_block == tip_block && *meta_txnid > 0
            ));
            assert_eq!(view2.storage_ref(contract, U256::from(5)).unwrap(), U256::from(999_999u64));
            assert_eq!(view2.storage_ref(contract, U256::from(6)).unwrap(), U256::from(6007u64));
            // Astra P0-2: concurrent set_block_head(tip_block + 2) MUST NOT corrupt in-flight view2's TipDelta!
            db.set_block_head(tip_block + 2, B256::repeat_byte(0xcc), &[]);
            assert_eq!(view2.storage_ref(contract, U256::from(5)).unwrap(), U256::from(999_999u64));
            assert_eq!(view2.storage_ref(contract, U256::from(6)).unwrap(), U256::from(6007u64));
        }

        // 4. Active state masking MUST fail closed!
        let masked_dir = temp_dir("v2_masked");
        build_synthetic_reth_v2_mdbx(
            &masked_dir,
            tip_block,
            tip_hash,
            true,
            &accounts,
            &storages,
            &[(big_code_hash, big_code)],
        );
        let masked_db = StateDb::open_mdbx(&masked_dir, MdbxOpenMode::ReadOnlyMmap, StateDbConfig::default()).unwrap();
        let err = masked_db.verify_tip_for_parent(tip_hash).unwrap_err();
        assert!(matches!(
            err,
            StateDbError::StateMaskingActive {
                finish_block: 26_690_500,
                unmasked_block: 26_690_470
            }
        ));

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&masked_dir);
    }

    #[test]
    fn dupsort_multilevel_branch_first_key_and_finish_ahead_of_finalized() {
        let dir = temp_dir("v2_dupsort_branch");
        let finalized_block = 26_691_144u64;
        let finish_block = 26_691_220u64;
        let finish_hash = B256::repeat_byte(0x7e);
        let usdt = Address::repeat_byte(0xda);
        let mut storages = Vec::with_capacity(600);
        // 600 slots (~36 KB) force a multi-level DupSort sub-tree with P_BRANCH separators.
        for i in 0u64..600 {
            storages.push((
                usdt,
                U256::from(i),
                U256::from(i + 1) * U256::from(0x1_0000_0001u64),
            ));
        }
        build_synthetic_reth_v2_mdbx(
            &dir,
            finish_block,
            finish_hash,
            false,
            &[(
                usdt,
                RethAccount {
                    nonce: 1,
                    balance: U256::ZERO,
                    code_hash: KECCAK_EMPTY,
                },
            )],
            &storages,
            &[],
        );
        // Simulate Reth 2.12.1 live layout: ChainState[1] stays at finalized_block while Finish is at finish_block.
        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_cs = tx.open_db(Some("ChainState")).unwrap();
            tx.put(db_cs, &[0u8], &finalized_block.to_le_bytes(), WriteFlags::empty())
                .unwrap();
            tx.put(db_cs, &[1u8], &finalized_block.to_le_bytes(), WriteFlags::empty())
                .unwrap();
            tx.commit().unwrap();
        }
        for open_mode in [MdbxOpenMode::ReadOnlyMmap, MdbxOpenMode::CooperativeLibMdbx] {
            let db = StateDb::open_mdbx(&dir, open_mode, StateDbConfig::default()).unwrap();
            let st = db.tip_status().unwrap().unwrap();
            assert_eq!(st.persisted_block, finish_block);
            assert_eq!(st.finalized_block, Some(finalized_block));
            assert!(!st.state_masking_active);
            let l0 = L0Overlay::new();
            let view = db.view(finish_hash, &l0).unwrap();
            assert!(matches!(
                view.mode(),
                VerifiedReadMode::DirectMdbxTip { mdbx_persisted_block, .. }
                    if *mdbx_persisted_block == finish_block
            ));
            for i in 0u64..600 {
                assert_eq!(
                    view.storage_ref(usdt, U256::from(i)).unwrap(),
                    U256::from(i + 1) * U256::from(0x1_0000_0001u64),
                    "multilevel dupsort slot {i} mismatch on mode={open_mode:?}"
                );
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
