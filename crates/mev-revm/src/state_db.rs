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

#![allow(dead_code, clippy::type_complexity, clippy::needless_range_loop, clippy::collapsible_if, clippy::unnecessary_map_or, clippy::needless_lifetimes, clippy::needless_return, clippy::explicit_counter_loop, clippy::doc_overindented_list_items, clippy::doc_lazy_continuation, clippy::derivable_impls, clippy::needless_borrows_for_generic_args)]
use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::fs::{File, OpenOptions};
use std::os::unix::io::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock, RwLock};

use alloy_primitives::map::{AddressHashMap, B256HashMap, HashMap as FastHashMap};
use mev_contracts::BlockHeaderSummary;
use revm::bytecode::Bytecode;
use revm::database::DatabaseRef;
use revm::primitives::{keccak256, Address, Bytes, B256, KECCAK_EMPTY, U256};
use revm::state::AccountInfo;
use signet_libmdbx::{Database, Environment, EnvironmentFlags, Mode, Ro, RoSync, TxSync, TxUnsync};

use crate::exec_facts::CanonicalStateDiff;
use crate::sqlite_fixture::{
    write_recorded_sqlite_fixture, OfflineSqliteStateFixture, RecordedTapeAccountState,
    RecordedTapeHeader, RecordedTapeStateDump, SqliteFixtureError,
};

type RoTxSync = TxSync<RoSync>;
type RoTxUnsync = TxUnsync<Ro>;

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
pub const L1_NUM_SHARDS: usize = 16;
pub const MAX_HISTORICAL_UNWIND_BLOCKS: usize = 64;

// Process-wide immutable content-addressed bytecode cache bounds (Item #3)
pub const IMMUTABLE_BYTECODE_CACHE_SHARDS: usize = 64;
pub const IMMUTABLE_BYTECODE_CACHE_MAX_PER_SHARD: usize = 1_024;
pub const IMMUTABLE_BYTECODE_CACHE_MAX_ENTRIES: usize =
    IMMUTABLE_BYTECODE_CACHE_SHARDS * IMMUTABLE_BYTECODE_CACHE_MAX_PER_SHARD;

// Strictly block-scoped read-through MDBX cache bounds (Item #4, <= ~32 MB)
pub const BLOCK_READ_CACHE_SHARDS: usize = 64;
pub const BLOCK_READ_CACHE_MAX_ACCOUNTS: usize = 65_536;
pub const BLOCK_READ_CACHE_MAX_SLOTS: usize = 262_144;
pub const BLOCK_READ_CACHE_MAX_ACCOUNTS_PER_SHARD: usize =
    BLOCK_READ_CACHE_MAX_ACCOUNTS / BLOCK_READ_CACHE_SHARDS;
pub const BLOCK_READ_CACHE_MAX_SLOTS_PER_SHARD: usize =
    BLOCK_READ_CACHE_MAX_SLOTS / BLOCK_READ_CACHE_SHARDS;

// ---------------------------------------------------------------------------
// Process-Wide Immutable Content-Addressed Bytecode Cache (Item #3)
// ---------------------------------------------------------------------------

/// Strips a verified trailing Solidity/Vyper CBOR metadata appendix (`... <cbor_map> <u16_be len>`)
/// so random IPFS/Swarm hash bytes appended after deployed runtime bytecode never cause false
/// positives during instruction-boundary opcode scanning.
#[inline]
fn strip_solidity_cbor_metadata(bytecode: &[u8]) -> &[u8] {
    let len = bytecode.len();
    if len < 11 {
        return bytecode;
    }
    let meta_len = u16::from_be_bytes([bytecode[len - 2], bytecode[len - 1]]) as usize;
    if !(9..=256).contains(&meta_len) || meta_len + 2 > len {
        return bytecode;
    }
    let meta_start = len - 2 - meta_len;
    let meta = &bytecode[meta_start..len - 2];
    if !matches!(meta[0], 0xa1..=0xa5) {
        return bytecode;
    }
    let rest = &meta[1..];
    let known_key = rest.starts_with(b"\x64ipfs")
        || rest.starts_with(b"\x65bzzr0")
        || rest.starts_with(b"\x65bzzr1")
        || rest.starts_with(b"\x64solc")
        || rest.starts_with(b"\x65vyper")
        || rest.starts_with(b"\x6cexperimental");
    if known_key {
        &bytecode[..meta_start]
    } else {
        bytecode
    }
}

/// Walks valid EVM instruction boundaries to determine whether `bytecode` contains an executable
/// environment-sensitive / anti-simulation opcode:
/// - `PREVRANDAO` (`0x44`)
/// - `GASPRICE` (`0x3a`)
///
/// Advances past `PUSH1..=PUSH32` (`0x60..=0x7f`) immediate payloads (`1 + (op - 0x5f)`) so push
/// immediates NEVER cause false positives, skips EIP-7702 delegation designators (`0xef0100 ||
/// addr`), and strips verified Solidity/Vyper trailing CBOR metadata.
///
/// Deliberately does NOT flag `TIMESTAMP` (`0x42`), `NUMBER` (`0x43`), or `GAS` (`0x5a`) alone.
pub fn bytecode_has_env_sensitive_opcode(bytecode: &[u8]) -> bool {
    if bytecode.len() == 23 && bytecode.starts_with(&[0xef, 0x01, 0x00]) {
        return false;
    }
    let code = strip_solidity_cbor_metadata(bytecode);
    let mut pc = 0usize;
    while pc < code.len() {
        let op = code[pc];
        match op {
            0x3a | 0x44 => return true,
            0x60..=0x7f => {
                pc = pc.saturating_add(1 + usize::from(op - 0x5f));
            }
            _ => {
                pc += 1;
            }
        }
    }
    false
}

#[derive(Clone)]
struct CachedBytecodeEntry {
    bytecode: Bytecode,
    env_sensitive: bool,
}

#[repr(align(64))]
struct PaddedBytecodeShard(RwLock<B256HashMap<CachedBytecodeEntry>>);

impl Default for PaddedBytecodeShard {
    fn default() -> Self {
        Self(RwLock::new(B256HashMap::default()))
    }
}

#[inline]
fn immutable_bytecode_shard_idx(code_hash: B256) -> usize {
    let b = code_hash.as_slice();
    ((b[0] ^ b[31]) & 0x3f) as usize
}

/// Process-wide 64-shard `RwLock<FxHashMap<B256, CachedBytecodeEntry>>` keyed strictly by cryptographic
/// `code_hash: B256` (immutable forever across all blocks & reorgs), bounded to `<= 65,536`
/// entries (`1,024` per shard). Caches the 1-bit `env_sensitive` opcode scan flag alongside each
/// `Bytecode` on insert for O(1) lookup with zero extra lock.
pub struct ImmutableBytecodeCache {
    shards: [PaddedBytecodeShard; IMMUTABLE_BYTECODE_CACHE_SHARDS],
    max_per_shard: usize,
}

impl Default for ImmutableBytecodeCache {
    fn default() -> Self {
        Self::new()
    }
}

impl ImmutableBytecodeCache {
    pub fn new() -> Self {
        Self::with_max_per_shard(IMMUTABLE_BYTECODE_CACHE_MAX_PER_SHARD)
    }

    pub fn with_max_per_shard(max_per_shard: usize) -> Self {
        Self {
            shards: std::array::from_fn(|_| PaddedBytecodeShard::default()),
            max_per_shard: max_per_shard.max(1),
        }
    }

    #[inline]
    pub fn max_per_shard(&self) -> usize {
        self.max_per_shard
    }

    #[inline]
    pub fn get(&self, code_hash: B256) -> Option<Bytecode> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Some(Bytecode::default());
        }
        let shard = self.shards[immutable_bytecode_shard_idx(code_hash)]
            .0
            .read()
            .unwrap_or_else(|e| e.into_inner());
        shard.get(&code_hash).map(|entry| entry.bytecode.clone())
    }

    /// O(1) lookup of the cached `PREVRANDAO`/`GASPRICE` env-sensitivity bit for `code_hash`
    /// without cloning the underlying `Bytecode`.
    #[inline]
    pub fn get_env_sensitive(&self, code_hash: &B256) -> Option<bool> {
        if *code_hash == KECCAK_EMPTY || *code_hash == B256::ZERO {
            return Some(false);
        }
        let shard = self.shards[immutable_bytecode_shard_idx(*code_hash)]
            .0
            .read()
            .unwrap_or_else(|e| e.into_inner());
        shard.get(code_hash).map(|entry| entry.env_sensitive)
    }

    /// Alias of [`Self::get_env_sensitive`] for parity with `StateDb::code_hash_has_env_sensitive_opcode`.
    #[inline]
    pub fn code_hash_has_env_sensitive_opcode(&self, code_hash: &B256) -> Option<bool> {
        self.get_env_sensitive(code_hash)
    }

    #[inline]
    pub fn insert(&self, code_hash: B256, code: Bytecode) {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return;
        }
        let shard_lock = &self.shards[immutable_bytecode_shard_idx(code_hash)].0;
        if shard_lock
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(&code_hash)
        {
            return;
        }
        let env_sensitive = bytecode_has_env_sensitive_opcode(code.original_byte_slice());
        let mut shard = shard_lock.write().unwrap_or_else(|e| e.into_inner());
        if shard.contains_key(&code_hash) {
            return;
        }
        while shard.len() >= self.max_per_shard {
            let Some(evict_key) = shard.keys().next().copied() else {
                break;
            };
            shard.remove(&evict_key);
        }
        shard.insert(
            code_hash,
            CachedBytecodeEntry {
                bytecode: code,
                env_sensitive,
            },
        );
    }

    /// Look up or safely analyze (`Bytecode::new_raw_checked`, zero `unsafe`) raw bytecode bytes
    /// keyed by `keccak256(code_bytes)`.
    pub fn get_or_build_raw(&self, code_bytes: &[u8]) -> Result<(B256, Bytecode), StateDbError> {
        if code_bytes.is_empty() {
            return Ok((KECCAK_EMPTY, Bytecode::default()));
        }
        let code_hash = keccak256(code_bytes);
        if let Some(bc) = self.get(code_hash) {
            return Ok((code_hash, bc));
        }
        let bc = Bytecode::new_raw_checked(Bytes::copy_from_slice(code_bytes))
            .map_err(|e| StateDbError::DecodeError(format!("invalid revm bytecode: {e}")))?;
        self.insert(code_hash, bc.clone());
        Ok((code_hash, bc))
    }

    pub fn len(&self) -> usize {
        self.shards
            .iter()
            .map(|s| s.0.read().unwrap_or_else(|e| e.into_inner()).len())
            .sum()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn shard_len(&self, code_hash: B256) -> usize {
        self.shards[immutable_bytecode_shard_idx(code_hash)]
            .0
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }
}

static GLOBAL_IMMUTABLE_BYTECODE_CACHE: OnceLock<ImmutableBytecodeCache> = OnceLock::new();

#[inline]
pub fn global_immutable_bytecode_cache() -> &'static ImmutableBytecodeCache {
    GLOBAL_IMMUTABLE_BYTECODE_CACHE.get_or_init(ImmutableBytecodeCache::new)
}

// ---------------------------------------------------------------------------
// Strictly Block-Scoped Read-Through Cache for Immutable `DirectMdbxTip` (Item #4)
// ---------------------------------------------------------------------------

#[repr(align(64))]
struct PaddedBlockAccountShard(RwLock<AddressHashMap<Option<AccountInfo>>>);

impl Default for PaddedBlockAccountShard {
    fn default() -> Self {
        Self(RwLock::new(AddressHashMap::default()))
    }
}

#[repr(align(64))]
struct PaddedBlockStorageShard(RwLock<FastHashMap<(Address, U256), U256>>);

impl Default for PaddedBlockStorageShard {
    fn default() -> Self {
        Self(RwLock::new(FastHashMap::default()))
    }
}

#[inline]
fn block_account_shard_idx(addr: Address) -> usize {
    let b = addr.as_slice();
    ((b[19] ^ b[0] ^ b[11]) & 0x3f) as usize
}

#[inline]
fn block_storage_shard_idx(addr: Address, slot: U256) -> usize {
    let limbs = slot.as_limbs();
    let mix = (limbs[0]
        ^ limbs[3]
        ^ (limbs[0] >> 6)
        ^ u64::from(addr.as_slice()[19])
        ^ u64::from(addr.as_slice()[0])) as usize;
    mix & 0x3f
}

/// Strictly block-scoped 64-shard read-through cache for immutable persisted `DirectMdbxTip`
/// state, keyed by `(db_instance_id, block_hash, meta_txnid)`.
///
/// Coherence invariants:
/// - ONLY populated and read for `VerifiedReadMode::DirectMdbxTip` with non-zero `block_hash`,
///   matching `db_instance_id`, and matching `meta_txnid` (enforced in Release mode).
/// - NEVER mixed with `MdbxPlusTipDelta`, `MdbxWithUnwind`, or `L0Overlay` mutations.
/// - Atomically replaced with a brand-new empty `Arc<BlockReadCache>` on every block advance
///   or same-height reorg (`tip_hash` change), immediately dropping the previous block's cache.
pub struct BlockReadCache {
    db_instance_id: u64,
    block_hash: B256,
    meta_txnid: u64,
    accounts: [PaddedBlockAccountShard; BLOCK_READ_CACHE_SHARDS],
    storages: [PaddedBlockStorageShard; BLOCK_READ_CACHE_SHARDS],
    max_accounts_per_shard: usize,
    max_slots_per_shard: usize,
}

impl BlockReadCache {
    pub fn new(block_hash: B256, meta_txnid: u64) -> Self {
        Self::new_for_instance(0, block_hash, meta_txnid)
    }

    pub fn new_for_instance(db_instance_id: u64, block_hash: B256, meta_txnid: u64) -> Self {
        Self::with_bounds_for_instance(
            db_instance_id,
            block_hash,
            meta_txnid,
            BLOCK_READ_CACHE_MAX_ACCOUNTS_PER_SHARD,
            BLOCK_READ_CACHE_MAX_SLOTS_PER_SHARD,
        )
    }

    pub fn with_bounds(
        block_hash: B256,
        meta_txnid: u64,
        max_accounts_per_shard: usize,
        max_slots_per_shard: usize,
    ) -> Self {
        Self::with_bounds_for_instance(
            0,
            block_hash,
            meta_txnid,
            max_accounts_per_shard,
            max_slots_per_shard,
        )
    }

    pub fn with_bounds_for_instance(
        db_instance_id: u64,
        block_hash: B256,
        meta_txnid: u64,
        max_accounts_per_shard: usize,
        max_slots_per_shard: usize,
    ) -> Self {
        Self {
            db_instance_id,
            block_hash,
            meta_txnid,
            accounts: std::array::from_fn(|_| PaddedBlockAccountShard::default()),
            storages: std::array::from_fn(|_| PaddedBlockStorageShard::default()),
            max_accounts_per_shard: max_accounts_per_shard.max(1),
            max_slots_per_shard: max_slots_per_shard.max(1),
        }
    }

    #[inline]
    pub fn db_instance_id(&self) -> u64 {
        self.db_instance_id
    }

    #[inline]
    pub fn block_hash(&self) -> B256 {
        self.block_hash
    }

    #[inline]
    pub fn meta_txnid(&self) -> u64 {
        self.meta_txnid
    }

    #[inline]
    pub fn get_account(&self, address: Address) -> Option<Option<AccountInfo>> {
        let shard = self.accounts[block_account_shard_idx(address)]
            .0
            .read()
            .unwrap_or_else(|e| e.into_inner());
        shard.get(&address).cloned()
    }

    #[inline]
    pub fn insert_account(&self, address: Address, account: Option<AccountInfo>) {
        let mut shard = self.accounts[block_account_shard_idx(address)]
            .0
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if shard.contains_key(&address) {
            return;
        }
        while shard.len() >= self.max_accounts_per_shard {
            let Some(evict_key) = shard.keys().next().copied() else {
                break;
            };
            shard.remove(&evict_key);
        }
        shard.insert(address, account);
    }

    #[inline]
    pub fn get_storage(&self, address: Address, slot: U256) -> Option<U256> {
        let shard = self.storages[block_storage_shard_idx(address, slot)]
            .0
            .read()
            .unwrap_or_else(|e| e.into_inner());
        shard.get(&(address, slot)).copied()
    }

    #[inline]
    pub fn insert_storage(&self, address: Address, slot: U256, value: U256) {
        let mut shard = self.storages[block_storage_shard_idx(address, slot)]
            .0
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if shard.contains_key(&(address, slot)) {
            return;
        }
        while shard.len() >= self.max_slots_per_shard {
            let Some(evict_key) = shard.keys().next().copied() else {
                break;
            };
            shard.remove(&evict_key);
        }
        shard.insert((address, slot), value);
    }

    pub fn account_len(&self) -> usize {
        self.accounts
            .iter()
            .map(|s| s.0.read().unwrap_or_else(|e| e.into_inner()).len())
            .sum()
    }

    pub fn storage_len(&self) -> usize {
        self.storages
            .iter()
            .map(|s| s.0.read().unwrap_or_else(|e| e.into_inner()).len())
            .sum()
    }

    pub fn populated_account_shards(&self) -> usize {
        self.accounts
            .iter()
            .filter(|s| !s.0.read().unwrap_or_else(|e| e.into_inner()).is_empty())
            .count()
    }

    pub fn populated_storage_shards(&self) -> usize {
        self.storages
            .iter()
            .filter(|s| !s.0.read().unwrap_or_else(|e| e.into_inner()).is_empty())
            .count()
    }
}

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
    ThreadDisciplineViolation(String),
}

/// R-29 MDBX RO thread-slot discipline policy.
///
/// In production (`StrictPoolOnly`), ONLY fixed long-lived `HOT_POOL` (`mev-hot-*`) and
/// `BULK_POOL` (`mev-bulk-*`) threads may open `signet_libmdbx` RO transactions, eliminating
/// `MDBX_READERS_FULL` slot leaks and Tokio/Journal/SQLite I/O thread stalls.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MdbxThreadPolicy {
    /// Production default: ONLY `mev-hot-*` and `mev-bulk-*` threads may open MDBX RO txns.
    StrictPoolOnly,
    /// Unit-test harness mode: STILL unconditionally blocks Tokio/Journal/SQLite/IO threads,
    /// while permitting `cargo test` worker threads.
    AllowTestHarness,
}

impl Default for MdbxThreadPolicy {
    fn default() -> Self {
        #[cfg(test)]
        {
            Self::AllowTestHarness
        }
        #[cfg(not(test))]
        {
            Self::StrictPoolOnly
        }
    }
}

const FORBIDDEN_MDBX_THREAD_PREFIXES: &[&str] = &[
    "tokio-",
    "mev-journal",
    "mev-sqlite",
    "mev-io-",
    "mev-telemetry",
    "reqwest-",
];

const ALLOWED_MDBX_POOL_PREFIXES: &[&str] = &["mev-hot-", "mev-bulk-"];

#[inline]
fn is_on_allowed_mdbx_pool_thread() -> bool {
    std::thread::current()
        .name()
        .is_some_and(|n| ALLOWED_MDBX_POOL_PREFIXES.iter().any(|p| n.starts_with(p)))
}

#[inline]
fn run_mdbx_init_on_bulk_pool<R: Send + 'static, F: FnOnce() -> R + Send + 'static>(f: F) -> R {
    if is_on_allowed_mdbx_pool_thread() {
        f()
    } else {
        let spec = crate::compute_pool::FlatJobSpec::new(
            "state_db_mdbx_init",
            mev_contracts::ComputePriorityTier::CriticalCutover,
            mev_contracts::ComputeStage::Cutover,
        );
        crate::compute_pool::shared_flat_bulk_pool()
            .run_single(spec, Arc::new(AtomicBool::new(false)), f)
            .expect("shared_flat_bulk_pool must remain active during MDBX init")
    }
}

/// Enforces R-29 MDBX RO thread-slot discipline on the current OS thread.
pub fn assert_mdbx_ro_thread_allowed(policy: MdbxThreadPolicy) -> Result<(), StateDbError> {
    let thread = std::thread::current();
    let name = thread.name().unwrap_or("<unnamed>");
    if FORBIDDEN_MDBX_THREAD_PREFIXES
        .iter()
        .any(|p| name.starts_with(p))
    {
        return Err(StateDbError::ThreadDisciplineViolation(format!(
            "mdbx_thread_discipline_violation: forbidden I/O or background thread `{name}` attempted MDBX RO txn"
        )));
    }
    if policy == MdbxThreadPolicy::StrictPoolOnly
        && !ALLOWED_MDBX_POOL_PREFIXES
            .iter()
            .any(|p| name.starts_with(p))
    {
        return Err(StateDbError::ThreadDisciplineViolation(format!(
            "mdbx_thread_discipline_violation: thread `{name}` is not a fixed HOT_POOL (`mev-hot-*`) or BULK_POOL (`mev-bulk-*`) worker"
        )));
    }
    Ok(())
}

impl fmt::Display for StateDbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MdbxUnavailable(m) => {
                if m.trim().is_empty() {
                    write!(f, "parent_state_unavailable: mdbx unavailable")
                } else {
                    write!(f, "mdbx unavailable: {m}")
                }
            }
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
            Self::ConcurrentMutation(m) => {
                if m.trim().is_empty() {
                    write!(f, "mdbx concurrent mutation")
                } else {
                    write!(f, "mdbx concurrent mutation: {m}")
                }
            }
            Self::DecodeError(m) => {
                if m.trim().is_empty() {
                    write!(f, "reth mdbx decode error")
                } else {
                    write!(f, "reth mdbx decode error: {m}")
                }
            }
            Self::MissingBlockHash(n) => write!(f, "missing block hash for block {n}"),
            Self::MissingSeededState {
                kind,
                address,
                slot,
            } => write!(
                f,
                "missing seeded L1 state: kind={kind} address={address:?} slot={slot:?}"
            ),
            Self::Io(m) => {
                if m.trim().is_empty() {
                    write!(f, "mdbx_read_txn_error")
                } else {
                    write!(f, "mdbx_read_txn_error: {m}")
                }
            }
            Self::ThreadDisciplineViolation(m) => write!(f, "{m}"),
        }
    }
}

impl StateDbError {
    /// Structured, strictly non-empty machine-readable error reason (G5: never returns `""`).
    pub fn structured_reason(&self) -> String {
        match self {
            Self::StateMaskingActive {
                finish_block,
                unmasked_block,
            } => format!(
                "state_masking_active:finish={finish_block},unmasked={unmasked_block}"
            ),
            Self::StaleTip {
                requested_hash,
                mdbx_persisted_block,
                ..
            } => {
                if *mdbx_persisted_block == 0 {
                    format!("parent_state_unavailable:stale_tip:parent={requested_hash:#x},mdbx_block=0")
                } else {
                    format!("stale_tip:parent={requested_hash:#x},mdbx_block={mdbx_persisted_block}")
                }
            }
            Self::ConcurrentMutation(m) => {
                if m.trim().is_empty() {
                    "concurrent_mdbx_commit".to_string()
                } else {
                    format!("concurrent_mdbx_commit:{m}")
                }
            }
            Self::MdbxUnavailable(m) => {
                if m.trim().is_empty() {
                    "parent_state_unavailable".to_string()
                } else {
                    format!("parent_state_unavailable:{m}")
                }
            }
            Self::Io(m) => {
                if m.trim().is_empty() {
                    "mdbx_read_txn_error".to_string()
                } else if m.starts_with("mdbx_read_txn_error") {
                    m.clone()
                } else {
                    format!("mdbx_read_txn_error:{m}")
                }
            }
            Self::ThreadDisciplineViolation(m) => m.clone(),
            Self::DecodeError(m) => {
                if m.trim().is_empty() {
                    "mdbx_decode_error".to_string()
                } else {
                    format!("mdbx_decode_error:{m}")
                }
            }
            Self::MissingBlockHash(n) => {
                format!("parent_state_unavailable:missing_block_hash={n}")
            }
            Self::MissingSeededState {
                kind,
                address,
                slot,
            } => format!(
                "parent_state_unavailable:missing_seeded_{kind}:address={address:?},slot={slot:?}"
            ),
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
    let (_, bc) = global_immutable_bytecode_cache().get_or_build_raw(raw)?;
    Ok(bc)
}

#[inline]
fn decode_compact_bytecode_for_known_hash(
    code_hash: B256,
    buf: &[u8],
) -> Result<Bytecode, StateDbError> {
    let raw = decode_compact_bytecode_raw(buf)?;
    if raw.is_empty() {
        return Ok(Bytecode::default());
    }
    let bc = Bytecode::new_raw_checked(Bytes::copy_from_slice(raw))
        .map_err(|e| StateDbError::DecodeError(format!("invalid revm bytecode: {e}")))?;
    global_immutable_bytecode_cache().insert(code_hash, bc.clone());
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

/// Cached immutable MDBX snapshot metadata pinned strictly to `(txnid, main_root)` (`C11`).
///
/// In MDBX MVCC, every committed `meta_txnid` maps to an immutable B-tree root set, tip status,
/// and verified tip-hash outcomes. Caching these behind a 10 ns `read_active_meta()` check
/// eliminates 10–16 repeated B-tree walks per `verify_tip_for_parent` / `open_batch_snapshot`
/// while invalidating atomically the instant `meta_txnid` advances.
#[derive(Clone)]
struct CachedMmapTipMeta {
    txnid: u64,
    main_root: u32,
    status: MdbxTipStatus,
    accounts_root: u32,
    storages_root: u32,
    bytecodes_root: u32,
    canonical_headers_root: Option<u32>,
    header_numbers_root: Option<u32>,
    verified_tip_hashes: Vec<(B256, bool)>,
}

/// Pure-Rust zero-lock strictly read-only MDBX v3 B+tree reader.
pub struct MmapMdbxReader {
    dat_path: PathBuf,
    region: RwLock<Arc<MmapRegion>>,
    pagesize: usize,
    seqlock_retries: Arc<AtomicU64>,
    meta_cache: RwLock<Option<CachedMmapTipMeta>>,
}

#[inline]
fn is_required_state_table(table: &str) -> bool {
    matches!(
        table,
        "HashedAccounts"
            | "PlainAccountState"
            | "HashedStorages"
            | "PlainStorageState"
            | "Bytecodes"
    )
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
            meta_cache: RwLock::new(None),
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

    /// Extract entry `idx` from a DupSort leaf page (`P_LEAF` or `P_DUPFIX`) with full bounds checks.
    #[inline]
    fn dupsort_leaf_entry<'a>(
        p: &'a [u8],
        flags: u16,
        dupfix_ksize: u16,
        idx: usize,
    ) -> Result<&'a [u8], StateDbError> {
        if (flags & P_DUPFIX) != 0 {
            let ksize = dupfix_ksize as usize;
            if ksize == 0 {
                return Err(StateDbError::ConcurrentMutation(
                    "zero dupfix_ksize".into(),
                ));
            }
            let s = PAGEHDRSZ + idx * ksize;
            p.get(s..s + ksize)
                .ok_or_else(|| StateDbError::ConcurrentMutation("dupfix slice OOB".into()))
        } else if (flags & P_LEAF) != 0 {
            let (_, _, k, _) = Self::node_at(p, idx)?;
            Ok(k)
        } else {
            Err(StateDbError::ConcurrentMutation(format!(
                "unexpected sub-tree leaf page flags=0x{flags:04x}"
            )))
        }
    }

    /// Lookup a DupSort value starting with `subkey_prefix` (32 bytes for Reth storage tables).
    ///
    /// Implements exact `libmdbx` `MDBX_GET_BOTH_RANGE` lower-bound semantics:
    /// finds the smallest entry `E >= subkey_prefix` in total lexicographic order across the
    /// DupSort sub-B-tree (including across adjacent leaf boundaries when a stale branch separator
    /// shares the 32-byte `subkey_prefix` with an updated smaller compact value stored at the tail
    /// of `child[i - 1]`), and returns `Some(E)` iff `E.starts_with(subkey_prefix)`.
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
            // Stack of `(branch_page_slice, chosen_child_idx, branch_nkeys)` for exact
            // `MDBX_GET_BOTH_RANGE` next-leaf advancement when a leaf search lands at `lo == nkeys`.
            let mut branch_stack: [(&'a [u8], usize, usize); MAX_BTREE_DEPTH] =
                [(&[], 0, 0); MAX_BTREE_DEPTH];
            let mut stack_len = 0usize;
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
                    // C6.3: Compare FULL branch separator key `k` lexicographically against
                    // `subkey_prefix` (NEVER truncate `k` to 32 bytes!). In libmdbx DupSort
                    // sub-B-trees, a branch separator `S_i = [32B slot_hash][1..32B old_val]` is
                    // strictly `> subkey_prefix` (32B). When a slot is later updated to a
                    // lexicographically smaller compact value (`new_val < old_val`), libmdbx
                    // places `[slot_hash || new_val]` at the tail of `child[i - 1]` without
                    // rewriting `S_i`. Descending into `child[i - 1]` first finds `new_val <
                    // old_val` directly; if all entries in `child[i - 1]` are `< subkey_prefix`
                    // (`lo == nkeys`), we step right to `child[i]`'s leftmost leaf (`leaf[0]`).
                    let mut lo = 1usize;
                    let mut hi = nkeys;
                    while lo < hi {
                        let mid = (lo + hi) / 2;
                        let (_, _, k, _) = Self::node_at(p, mid)?;
                        if k <= subkey_prefix.as_slice() {
                            lo = mid + 1;
                        } else {
                            hi = mid;
                        }
                    }
                    let chosen = lo - 1;
                    if stack_len >= MAX_BTREE_DEPTH {
                        return Err(StateDbError::ConcurrentMutation(
                            "sub-tree branch stack overflow".into(),
                        ));
                    }
                    branch_stack[stack_len] = (p, chosen, nkeys);
                    stack_len += 1;
                    let (child, _, _, _) = Self::node_at(p, chosen)?;
                    pg = child;
                } else if (flags & (P_DUPFIX | P_LEAF)) != 0 {
                    // Per libmdbx mdbx.c, mp_lower increments by sizeof(indx_t) == 2 per key on
                    // both P_LEAF and P_DUPFIX pages.
                    let nkeys = (lower as usize) >> 1;
                    let mut lo = 0usize;
                    let mut hi = nkeys;
                    while lo < hi {
                        let mid = (lo + hi) / 2;
                        let k = Self::dupsort_leaf_entry(p, flags, dupfix_ksize, mid)?;
                        if k < subkey_prefix.as_slice() {
                            lo = mid + 1;
                        } else {
                            hi = mid;
                        }
                    }
                    if lo < nkeys {
                        let k = Self::dupsort_leaf_entry(p, flags, dupfix_ksize, lo)?;
                        if k.starts_with(subkey_prefix) {
                            return Ok(Some(k));
                        }
                        return Ok(None);
                    }
                    // `lo == nkeys`: every entry in this leaf is strictly `< subkey_prefix`.
                    // Exact `MDBX_GET_BOTH_RANGE` advances to the immediately following leaf
                    // via the recorded branch stack and checks its first entry `leaf[0]`.
                    let mut next_pg_opt: Option<u32> = None;
                    while stack_len > 0 {
                        stack_len -= 1;
                        let (bp, chosen, bnkeys) = branch_stack[stack_len];
                        if chosen + 1 < bnkeys {
                            let (right_child, _, _, _) = Self::node_at(bp, chosen + 1)?;
                            next_pg_opt = Some(right_child);
                            break;
                        }
                    }
                    let Some(mut right_pg) = next_pg_opt else {
                        return Ok(None);
                    };
                    for _step in 0..MAX_BTREE_DEPTH {
                        let rp = Self::get_page(data, ps, right_pg)?;
                        let (r_txnid, r_dupfix, r_flags, r_lower, _, r_pgno) =
                            Self::parse_page_hdr(rp)?;
                        if r_pgno != right_pg || r_txnid > max_txnid {
                            return Err(StateDbError::ConcurrentMutation(
                                "sub-tree next-leaf pgno/txnid mismatch".into(),
                            ));
                        }
                        let r_nkeys = (r_lower as usize) >> 1;
                        if (r_flags & P_BRANCH) != 0 {
                            if r_nkeys == 0 {
                                return Err(StateDbError::ConcurrentMutation(
                                    "empty sub-tree right branch".into(),
                                ));
                            }
                            let (leftmost, _, _, _) = Self::node_at(rp, 0)?;
                            right_pg = leftmost;
                        } else if (r_flags & (P_DUPFIX | P_LEAF)) != 0 {
                            if r_nkeys == 0 {
                                return Err(StateDbError::ConcurrentMutation(
                                    "empty sub-tree next leaf".into(),
                                ));
                            }
                            let k0 = Self::dupsort_leaf_entry(rp, r_flags, r_dupfix, 0)?;
                            if k0.starts_with(subkey_prefix) {
                                return Ok(Some(k0));
                            }
                            return Ok(None);
                        } else {
                            return Err(StateDbError::ConcurrentMutation(format!(
                                "unexpected sub-tree next-leaf page flags=0x{r_flags:04x}"
                            )));
                        }
                    }
                    return Err(StateDbError::ConcurrentMutation(
                        "sub-tree next-leaf max depth exceeded".into(),
                    ));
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
            if (flags & (P_DUPFIX | P_LEAF)) == 0 || (flags & P_BRANCH) != 0 {
                return Err(StateDbError::ConcurrentMutation(format!(
                    "unexpected inline subpage flags=0x{flags:04x}"
                )));
            }
            let nkeys = (lower as usize) >> 1;
            let mut lo = 0usize;
            let mut hi = nkeys;
            while lo < hi {
                let mid = (lo + hi) / 2;
                let k = Self::dupsort_leaf_entry(val, flags, dupfix_ksize, mid)?;
                if k < subkey_prefix.as_slice() {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            if lo < nkeys {
                let k = Self::dupsort_leaf_entry(val, flags, dupfix_ksize, lo)?;
                if k.starts_with(subkey_prefix) {
                    return Ok(Some(k));
                }
            }
            Ok(None)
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
                if is_required_state_table(table) {
                    return Err(StateDbError::MdbxUnavailable(format!(
                        "missing required MDBX table {table}"
                    )));
                }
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
                if is_required_state_table(table) {
                    return Err(StateDbError::MdbxUnavailable(format!(
                        "missing required MDBX table {table}"
                    )));
                }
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
        // Fast path (`C11`): ~10 ns `read_active_meta()` seqlock check against cached immutable
        // `(txnid, main_root) -> MdbxTipStatus + table roots`.
        {
            let region = self.current_region();
            if let Ok(meta) = self.read_active_meta(region.as_bytes()) {
                let guard = self.meta_cache.read().unwrap_or_else(|e| e.into_inner());
                if let Some(ref cached) = *guard {
                    if cached.txnid == meta.txnid && cached.main_root == meta.main_root {
                        return Ok(cached.status.clone());
                    }
                }
            }
        }

        let (txnid, cached_entry) = self.with_snapshot(|data, meta| {
            let ps = meta.pagesize;
            let hashed_accounts = Self::lookup_table(data, meta, "HashedAccounts")?;
            let plain_accounts = Self::lookup_table(data, meta, "PlainAccountState")?;
            let hashed_items = hashed_accounts.map(|t| t.items).unwrap_or(0);
            let plain_items = plain_accounts.map(|t| t.items).unwrap_or(0);
            let layout = if hashed_items > 0 {
                StorageLayout::V2Hashed
            } else if plain_items > 0 {
                StorageLayout::V1Plain
            } else if hashed_accounts.is_some() {
                StorageLayout::V2Hashed
            } else if plain_accounts.is_some() {
                StorageLayout::V1Plain
            } else {
                return Err(StateDbError::MdbxUnavailable(
                    "missing required MDBX account table (neither HashedAccounts nor PlainAccountState present)".into(),
                ));
            };
            let accounts_root = match layout {
                StorageLayout::V2Hashed => hashed_accounts.expect("checked above").root,
                StorageLayout::V1Plain => plain_accounts.expect("checked above").root,
            };
            let required_storage_tbl = match layout {
                StorageLayout::V2Hashed => "HashedStorages",
                StorageLayout::V1Plain => "PlainStorageState",
            };
            let storages_root = Self::lookup_table(data, meta, required_storage_tbl)?
                .ok_or_else(|| {
                    StateDbError::MdbxUnavailable(format!(
                        "missing required MDBX table {required_storage_tbl} for {layout:?} layout"
                    ))
                })?
                .root;
            let bytecodes_root = Self::lookup_table(data, meta, "Bytecodes")?
                .ok_or_else(|| {
                    StateDbError::MdbxUnavailable("missing required MDBX table Bytecodes".into())
                })?
                .root;
            let ch_tree_opt = Self::lookup_table(data, meta, "CanonicalHeaders")?;
            let hn_tree_opt = Self::lookup_table(data, meta, "HeaderNumbers")?;
            if ch_tree_opt.is_none() && hn_tree_opt.is_none() {
                return Err(StateDbError::MdbxUnavailable(
                    "missing required MDBX header table (neither HeaderNumbers nor CanonicalHeaders present)".into(),
                ));
            }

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

            if let Some(ch_tree) = ch_tree_opt {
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

            let status = MdbxTipStatus {
                layout,
                backend_kind: MdbxBackendKind::ReadOnlyMmap,
                meta_txnid: meta.txnid,
                persisted_block,
                finalized_block,
                state_masking_active,
                unmasked_block,
                tip_block_hash,
            };
            Ok(CachedMmapTipMeta {
                txnid: meta.txnid,
                main_root: meta.main_root,
                status,
                accounts_root,
                storages_root,
                bytecodes_root,
                canonical_headers_root: ch_tree_opt.map(|t| t.root),
                header_numbers_root: hn_tree_opt.map(|t| t.root),
                verified_tip_hashes: Vec::new(),
            })
        })?;
        let status = MdbxTipStatus {
            meta_txnid: txnid,
            ..cached_entry.status.clone()
        };
        {
            let mut guard = self.meta_cache.write().unwrap_or_else(|e| e.into_inner());
            let should_update = guard
                .as_ref()
                .is_none_or(|existing| existing.txnid < txnid || existing.main_root != cached_entry.main_root);
            if should_update {
                *guard = Some(CachedMmapTipMeta {
                    txnid,
                    status: status.clone(),
                    ..cached_entry
                });
            }
        }
        Ok(status)
    }

    fn verify_hash_matches_tip(
        &self,
        status: &MdbxTipStatus,
        block_hash: B256,
    ) -> Result<bool, StateDbError> {
        // C12.0 fail-closed same-height alternate hash guard:
        // If `status.tip_block_hash` is already known from `CanonicalHeaders[persisted_block]`,
        // NEVER fall through to `HeaderNumbers` (which may retain alternate/reorged hashes at N).
        if let Some(tip_h) = status.tip_block_hash {
            return Ok(tip_h == block_hash);
        }
        if status.persisted_block == 0 {
            return Ok(false);
        }

        // Verify live `meta_txnid` still matches `status.meta_txnid` (~10 ns volatile read).
        let mut region = self.current_region();
        let mut meta = self.read_active_meta(region.as_bytes())?;
        if meta.txnid != status.meta_txnid {
            region = self.maybe_remap_if_grown()?;
            meta = self.read_active_meta(region.as_bytes())?;
            if meta.txnid != status.meta_txnid {
                return Err(StateDbError::ConcurrentMutation(format!(
                    "mdbx txnid advanced during verified execution: expected={}, observed={}",
                    status.meta_txnid, meta.txnid
                )));
            }
        }

        let mut cached_roots: Option<(Option<u32>, Option<u32>)> = None;
        {
            let guard = self.meta_cache.read().unwrap_or_else(|e| e.into_inner());
            if let Some(ref cached) = *guard {
                if cached.txnid == meta.txnid
                    && cached.main_root == meta.main_root
                    && cached.status.persisted_block == status.persisted_block
                {
                    if let Some(&(_, matched)) = cached
                        .verified_tip_hashes
                        .iter()
                        .find(|(h, _)| *h == block_hash)
                    {
                        return Ok(matched);
                    }
                    cached_roots = Some((cached.header_numbers_root, cached.canonical_headers_root));
                }
            }
        }

        let data = region.as_bytes();
        let (hn_root, ch_root) = match cached_roots {
            Some(roots) => roots,
            None => (
                Self::lookup_table(data, meta, "HeaderNumbers")?.map(|t| t.root),
                Self::lookup_table(data, meta, "CanonicalHeaders")?.map(|t| t.root),
            ),
        };

        // Check `CanonicalHeaders[persisted_block]` FIRST before `HeaderNumbers`.
        // Only fall back to `HeaderNumbers[block_hash] == persisted_block` when `CanonicalHeaders`
        // has NO entry for `persisted_block` (Reth V2 static-file headers).
        let mut matched_opt: Option<bool> = None;
        if let Some(root) = ch_root {
            if let Some((v, _)) = Self::btree_get(
                data,
                meta.pagesize,
                meta.txnid,
                root,
                &status.persisted_block.to_be_bytes(),
            )? {
                if v.len() == 32 {
                    matched_opt = Some(B256::from_slice(v) == block_hash);
                } else {
                    return Err(StateDbError::DecodeError(format!(
                        "invalid CanonicalHeaders value len={}",
                        v.len()
                    )));
                }
            }
        }
        let matched = if let Some(m) = matched_opt {
            m
        } else if let Some(root) = hn_root {
            if let Some((v, _)) =
                Self::btree_get(data, meta.pagesize, meta.txnid, root, block_hash.as_slice())?
            {
                if v.len() == 8 {
                    let bn = u64::from_le_bytes(v.try_into().unwrap());
                    bn == status.persisted_block
                } else {
                    return Err(StateDbError::DecodeError(format!(
                        "invalid HeaderNumbers value len={}",
                        v.len()
                    )));
                }
            } else {
                false
            }
        } else {
            false
        };

        std::sync::atomic::fence(Ordering::Acquire);
        let meta_after = self.read_active_meta(data)?;
        if meta_after.txnid != meta.txnid {
            return Err(StateDbError::ConcurrentMutation(format!(
                "mdbx txnid advanced during verified tip hash check: expected={}, observed={}",
                meta.txnid, meta_after.txnid
            )));
        }

        {
            let mut guard = self.meta_cache.write().unwrap_or_else(|e| e.into_inner());
            if let Some(ref mut cached) = *guard {
                if cached.txnid == meta.txnid
                    && cached.main_root == meta.main_root
                    && cached.status.persisted_block == status.persisted_block
                    && !cached
                        .verified_tip_hashes
                        .iter()
                        .any(|(h, _)| *h == block_hash)
                {
                    if cached.verified_tip_hashes.len() >= 8 {
                        cached.verified_tip_hashes.clear();
                    }
                    cached.verified_tip_hashes.push((block_hash, matched));
                }
            }
        }
        Ok(matched)
    }

    fn open_batch_snapshot(
        &self,
        layout: StorageLayout,
        expected_txnid: Option<u64>,
    ) -> Result<MmapBatchSnapshot<'_>, StateDbError> {
        let mut region = self.current_region();
        let mut meta = self.read_active_meta(region.as_bytes())?;
        if let Some(exp) = expected_txnid {
            if meta.txnid != exp {
                region = self.maybe_remap_if_grown()?;
                meta = self.read_active_meta(region.as_bytes())?;
                if meta.txnid != exp {
                    return Err(StateDbError::ConcurrentMutation(format!(
                        "mdbx txnid advanced during verified execution: expected={exp}, observed={}",
                        meta.txnid
                    )));
                }
            }
        }
        let data = region.as_bytes();
        // Fast path (`C11`): reuse cached immutable table roots for `(meta.txnid, meta.main_root)`.
        let cached_roots = {
            let guard = self.meta_cache.read().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().and_then(|cached| {
                if cached.txnid == meta.txnid
                    && cached.main_root == meta.main_root
                    && cached.status.layout == layout
                {
                    Some((
                        cached.accounts_root,
                        cached.storages_root,
                        cached.bytecodes_root,
                        cached.canonical_headers_root,
                    ))
                } else {
                    None
                }
            })
        };
        let (accounts_root, storages_root, bytecodes_root, canonical_headers_root) =
            if let Some(roots) = cached_roots {
                roots
            } else {
                let accounts_tbl = match layout {
                    StorageLayout::V2Hashed => "HashedAccounts",
                    StorageLayout::V1Plain => "PlainAccountState",
                };
                let storages_tbl = match layout {
                    StorageLayout::V2Hashed => "HashedStorages",
                    StorageLayout::V1Plain => "PlainStorageState",
                };
                let accounts_root = Self::lookup_table(data, meta, accounts_tbl)?
                    .ok_or_else(|| {
                        StateDbError::MdbxUnavailable(format!(
                            "missing required MDBX table {accounts_tbl} for {layout:?} layout"
                        ))
                    })?
                    .root;
                let storages_root = Self::lookup_table(data, meta, storages_tbl)?
                    .ok_or_else(|| {
                        StateDbError::MdbxUnavailable(format!(
                            "missing required MDBX table {storages_tbl} for {layout:?} layout"
                        ))
                    })?
                    .root;
                let bytecodes_root = Self::lookup_table(data, meta, "Bytecodes")?
                    .ok_or_else(|| {
                        StateDbError::MdbxUnavailable("missing required MDBX table Bytecodes".into())
                    })?
                    .root;
                let canonical_headers_root =
                    Self::lookup_table(data, meta, "CanonicalHeaders")?.map(|t| t.root);
                (
                    accounts_root,
                    storages_root,
                    bytecodes_root,
                    canonical_headers_root,
                )
            };
        std::sync::atomic::fence(Ordering::Acquire);
        let meta_after = self.read_active_meta(data)?;
        if meta_after.txnid != meta.txnid {
            return Err(StateDbError::ConcurrentMutation(format!(
                "mdbx txnid advanced during batch open: expected={}, observed={}",
                meta.txnid, meta_after.txnid
            )));
        }
        Ok(MmapBatchSnapshot {
            reader: self,
            region,
            meta,
            layout,
            accounts_root,
            storages_root,
            bytecodes_root,
            canonical_headers_root,
            addr_hash_cache: RefCell::new(AddressHashMap::default()),
        })
    }
}

struct MmapBatchSnapshot<'a> {
    reader: &'a MmapMdbxReader,
    region: Arc<MmapRegion>,
    meta: MetaSnapshot,
    layout: StorageLayout,
    accounts_root: u32,
    storages_root: u32,
    bytecodes_root: u32,
    canonical_headers_root: Option<u32>,
    /// Worker-local cache of `keccak256(address)` matching `CooperativeBatchTx` (`C11`, 100% safe, `!Sync`).
    addr_hash_cache: RefCell<AddressHashMap<B256>>,
}

impl<'a> MmapBatchSnapshot<'a> {
    #[inline]
    fn check_seqlock(&self, data: &[u8]) -> Result<(), StateDbError> {
        std::sync::atomic::fence(Ordering::Acquire);
        let after = self.reader.read_active_meta(data)?;
        if after.txnid != self.meta.txnid {
            return Err(StateDbError::ConcurrentMutation(format!(
                "mdbx txnid advanced during verified batch execution: expected={}, observed={}",
                self.meta.txnid, after.txnid
            )));
        }
        Ok(())
    }

    #[inline]
    fn map_err_with_seqlock(&self, data: &[u8], err: StateDbError) -> StateDbError {
        if let Ok(after) = self.reader.read_active_meta(data) {
            if after.txnid != self.meta.txnid {
                return StateDbError::ConcurrentMutation(format!(
                    "mdbx txnid advanced during verified batch execution: expected={}, observed={}",
                    self.meta.txnid, after.txnid
                ));
            }
        }
        err
    }

    fn read_account(&self, address: Address) -> Result<Option<RethAccount>, StateDbError> {
        let root = self.accounts_root;
        let data = self.region.as_bytes();
        let addr_h = match self.layout {
            StorageLayout::V2Hashed => Some(cached_address_hash(&self.addr_hash_cache, address)),
            StorageLayout::V1Plain => None,
        };
        let key: &[u8] = match &addr_h {
            Some(h) => h.as_slice(),
            None => address.as_slice(),
        };
        let res = match MmapMdbxReader::btree_get(data, self.meta.pagesize, self.meta.txnid, root, key) {
            Ok(Some((v, _))) => decode_compact_account(v).map(Some),
            Ok(None) => Ok(None),
            Err(e) => Err(e),
        };
        match res {
            Ok(val) => {
                self.check_seqlock(data)?;
                Ok(val)
            }
            Err(e) => Err(self.map_err_with_seqlock(data, e)),
        }
    }

    fn read_storage(&self, address: Address, slot: U256) -> Result<U256, StateDbError> {
        let root = self.storages_root;
        let data = self.region.as_bytes();
        let slot_be = slot.to_be_bytes::<32>();
        let (addr_h, subkey) = match self.layout {
            StorageLayout::V2Hashed => (
                Some(cached_address_hash(&self.addr_hash_cache, address)),
                keccak256(slot_be).0,
            ),
            StorageLayout::V1Plain => (None, slot_be),
        };
        let key: &[u8] = match &addr_h {
            Some(h) => h.as_slice(),
            None => address.as_slice(),
        };
        let res = match MmapMdbxReader::dupsort_get_prefix(
            data,
            self.meta.pagesize,
            self.meta.txnid,
            root,
            key,
            &subkey,
        ) {
            Ok(Some(entry)) => decode_compact_storage_entry(entry, &subkey).map(|o| o.unwrap_or(U256::ZERO)),
            Ok(None) => Ok(U256::ZERO),
            Err(e) => Err(e),
        };
        match res {
            Ok(val) => {
                self.check_seqlock(data)?;
                Ok(val)
            }
            Err(e) => Err(self.map_err_with_seqlock(data, e)),
        }
    }

    fn read_bytecode_by_hash(&self, code_hash: B256) -> Result<Option<Bytecode>, StateDbError> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Some(Bytecode::default()));
        }
        if let Some(bc) = global_immutable_bytecode_cache().get(code_hash) {
            return Ok(Some(bc));
        }
        let root = self.bytecodes_root;
        let data = self.region.as_bytes();
        let res = match MmapMdbxReader::btree_get(
            data,
            self.meta.pagesize,
            self.meta.txnid,
            root,
            code_hash.as_slice(),
        ) {
            Ok(Some((v, _))) => decode_compact_bytecode_for_known_hash(code_hash, v).map(Some),
            Ok(None) => Ok(None),
            Err(e) => Err(e),
        };
        match res {
            Ok(val) => {
                self.check_seqlock(data)?;
                Ok(val)
            }
            Err(e) => Err(self.map_err_with_seqlock(data, e)),
        }
    }

    fn canonical_header_hash(&self, block_number: u64) -> Result<Option<B256>, StateDbError> {
        let Some(root) = self.canonical_headers_root else {
            return Ok(None);
        };
        let data = self.region.as_bytes();
        let res = match MmapMdbxReader::btree_get(
            data,
            self.meta.pagesize,
            self.meta.txnid,
            root,
            &block_number.to_be_bytes(),
        ) {
            Ok(Some((v, _))) => {
                if v.len() == 32 {
                    Ok(Some(B256::from_slice(v)))
                } else {
                    Err(StateDbError::DecodeError(format!(
                        "invalid CanonicalHeaders value len={}",
                        v.len()
                    )))
                }
            }
            Ok(None) => Ok(None),
            Err(e) => Err(e),
        };
        match res {
            Ok(val) => {
                self.check_seqlock(data)?;
                Ok(val)
            }
            Err(e) => Err(self.map_err_with_seqlock(data, e)),
        }
    }
}

// ---------------------------------------------------------------------------
// Cooperative `signet-libmdbx` Strictly Read-Only Backend (Cached DBIs + Scoped BatchRoTx)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default)]
struct CachedMdbxDbis {
    hashed_accounts: Option<Database>,
    hashed_storages: Option<Database>,
    plain_account_state: Option<Database>,
    plain_storage_state: Option<Database>,
    bytecodes: Option<Database>,
    canonical_headers: Option<Database>,
    header_numbers: Option<Database>,
    stage_checkpoints: Option<Database>,
    chain_state: Option<Database>,
}

impl CachedMdbxDbis {
    fn open_all(tx: &RoTxSync) -> Self {
        Self {
            hashed_accounts: tx.open_db(Some("HashedAccounts")).ok(),
            hashed_storages: tx.open_db(Some("HashedStorages")).ok(),
            plain_account_state: tx.open_db(Some("PlainAccountState")).ok(),
            plain_storage_state: tx.open_db(Some("PlainStorageState")).ok(),
            bytecodes: tx.open_db(Some("Bytecodes")).ok(),
            canonical_headers: tx.open_db(Some("CanonicalHeaders")).ok(),
            header_numbers: tx.open_db(Some("HeaderNumbers")).ok(),
            stage_checkpoints: tx.open_db(Some("StageCheckpoints")).ok(),
            chain_state: tx.open_db(Some("ChainState")).ok(),
        }
    }

    #[inline]
    fn get_by_name(&self, table: &str) -> Option<Database> {
        match table {
            "HashedAccounts" => self.hashed_accounts,
            "HashedStorages" => self.hashed_storages,
            "PlainAccountState" => self.plain_account_state,
            "PlainStorageState" => self.plain_storage_state,
            "Bytecodes" => self.bytecodes,
            "CanonicalHeaders" => self.canonical_headers,
            "HeaderNumbers" => self.header_numbers,
            "StageCheckpoints" => self.stage_checkpoints,
            "ChainState" => self.chain_state,
            _ => None,
        }
    }

    fn required_handles_for_layout(
        &self,
        layout: StorageLayout,
    ) -> Result<(Database, Database, Database), StateDbError> {
        let (accounts_db, storages_db) = match layout {
            StorageLayout::V2Hashed => (
                self.hashed_accounts.ok_or_else(|| {
                    StateDbError::MdbxUnavailable(
                        "missing required MDBX table HashedAccounts for V2Hashed layout".into(),
                    )
                })?,
                self.hashed_storages.ok_or_else(|| {
                    StateDbError::MdbxUnavailable(
                        "missing required MDBX table HashedStorages for V2Hashed layout".into(),
                    )
                })?,
            ),
            StorageLayout::V1Plain => (
                self.plain_account_state.ok_or_else(|| {
                    StateDbError::MdbxUnavailable(
                        "missing required MDBX table PlainAccountState for V1Plain layout".into(),
                    )
                })?,
                self.plain_storage_state.ok_or_else(|| {
                    StateDbError::MdbxUnavailable(
                        "missing required MDBX table PlainStorageState for V1Plain layout".into(),
                    )
                })?,
            ),
        };
        let bytecodes_db = self.bytecodes.ok_or_else(|| {
            StateDbError::MdbxUnavailable("missing required MDBX table Bytecodes".into())
        })?;
        Ok((accounts_db, storages_db, bytecodes_db))
    }

    fn validate_required_for_tip(&self, layout: StorageLayout) -> Result<(), StateDbError> {
        let _ = self.required_handles_for_layout(layout)?;
        if self.header_numbers.is_none() && self.canonical_headers.is_none() {
            return Err(StateDbError::MdbxUnavailable(
                "missing required MDBX header table (neither HeaderNumbers nor CanonicalHeaders present)".into(),
            ));
        }
        Ok(())
    }
}

pub struct CooperativeMdbxReader {
    env: Environment,
    dbis: CachedMdbxDbis,
    thread_policy: MdbxThreadPolicy,
}

impl CooperativeMdbxReader {
    pub fn open(dir_path: &Path, thread_policy: MdbxThreadPolicy) -> Result<Self, StateDbError> {
        // P0-02 / R-29: Enforce thread discipline BEFORE opening any libmdbx RO txn!
        assert_mdbx_ro_thread_allowed(thread_policy)?;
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
        // Open and cache immutable DBI handles ONCE during open() using a short-lived RO tx
        // that is dropped immediately (libmdbx makes handles opened for existing tables
        // immediately visible to all subsequent transactions in the Environment).
        let tx = env
            .begin_ro_sync()
            .map_err(|e| StateDbError::MdbxUnavailable(format!("libmdbx init RO tx {}: {e}", dir_path.display())))?;
        let dbis = CachedMdbxDbis::open_all(&tx);
        drop(tx);
        Ok(Self { env, dbis, thread_policy })
    }

    fn open_batch_tx(
        &self,
        layout: StorageLayout,
        expected_txnid: Option<u64>,
    ) -> Result<MdbxBatchTx<'_>, StateDbError> {
        assert_mdbx_ro_thread_allowed(self.thread_policy)?;
        let (accounts_db, storages_db, bytecodes_db) =
            self.dbis.required_handles_for_layout(layout)?;
        // Worker-local `!Sync` RO txn: eliminates per-read Mutex lock/unlock AND reuses cached
        // `MDBX_cursor` handles inside `signet_libmdbx::PtrUnsync`'s `RefCell<DbCache>` safely.
        let tx = self
            .env
            .begin_ro_unsync()
            .map_err(|e| StateDbError::Io(format!("mdbx_read_txn_error: begin_ro_unsync: {e}")))?;
        let meta_txnid = tx.id().unwrap_or(0);
        if let Some(exp) = expected_txnid {
            if meta_txnid != exp {
                return Err(StateDbError::ConcurrentMutation(format!(
                    "libmdbx txnid advanced during verified execution: expected={exp}, observed={meta_txnid}"
                )));
            }
        }
        Ok(MdbxBatchTx {
            db_instance_id: 0,
            meta_txnid,
            inner: MdbxBatchTxInner::Cooperative(Box::new(CooperativeBatchTx {
                tx,
                accounts_db,
                storages_db,
                bytecodes_db,
                canonical_headers_db: self.dbis.canonical_headers,
                layout,
                addr_hash_cache: RefCell::new(AddressHashMap::default()),
            })),
        })
    }

    pub fn get_at_txnid(
        &self,
        table: &str,
        key: &[u8],
        expected_txnid: Option<u64>,
    ) -> Result<Option<Vec<u8>>, StateDbError> {
        assert_mdbx_ro_thread_allowed(self.thread_policy)?;
        let Some(db) = self.dbis.get_by_name(table) else {
            if is_required_state_table(table) {
                return Err(StateDbError::MdbxUnavailable(format!(
                    "missing required MDBX table {table}"
                )));
            }
            return Ok(None);
        };
        // Short-lived RoTxSync dropped immediately before returning!
        let tx = self
            .env
            .begin_ro_sync()
            .map_err(|e| StateDbError::Io(format!("mdbx_read_txn_error: begin_ro_sync: {e}")))?;
        if let Some(exp) = expected_txnid {
            let cur = tx.id().unwrap_or(0);
            if cur != exp {
                return Err(StateDbError::ConcurrentMutation(format!(
                    "libmdbx txnid advanced during verified execution: expected={exp}, observed={cur}"
                )));
            }
        }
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
        assert_mdbx_ro_thread_allowed(self.thread_policy)?;
        let Some(db) = self.dbis.get_by_name(table) else {
            if is_required_state_table(table) {
                return Err(StateDbError::MdbxUnavailable(format!(
                    "missing required MDBX table {table}"
                )));
            }
            return Ok(None);
        };
        let tx = self
            .env
            .begin_ro_sync()
            .map_err(|e| StateDbError::Io(format!("mdbx_read_txn_error: begin_ro_sync: {e}")))?;
        if let Some(exp) = expected_txnid {
            let cur = tx.id().unwrap_or(0);
            if cur != exp {
                return Err(StateDbError::ConcurrentMutation(format!(
                    "libmdbx txnid advanced during verified execution: expected={exp}, observed={cur}"
                )));
            }
        }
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
        assert_mdbx_ro_thread_allowed(self.thread_policy)?;
        let tx = self
            .env
            .begin_ro_sync()
            .map_err(|e| StateDbError::Io(format!("mdbx_read_txn_error: begin_ro_sync: {e}")))?;
        let meta_txnid = tx.id().unwrap_or(0);

        let hashed_entries = self
            .dbis
            .hashed_accounts
            .and_then(|db| tx.db_stat(&db).ok())
            .map(|s| s.entries())
            .unwrap_or(0);
        let plain_entries = self
            .dbis
            .plain_account_state
            .and_then(|db| tx.db_stat(&db).ok())
            .map(|s| s.entries())
            .unwrap_or(0);
        let layout = if hashed_entries > 0 {
            StorageLayout::V2Hashed
        } else if plain_entries > 0 {
            StorageLayout::V1Plain
        } else if self.dbis.hashed_accounts.is_some() {
            StorageLayout::V2Hashed
        } else if self.dbis.plain_account_state.is_some() {
            StorageLayout::V1Plain
        } else {
            return Err(StateDbError::MdbxUnavailable(
                "missing required MDBX account table (neither HashedAccounts nor PlainAccountState present)".into(),
            ));
        };
        self.dbis.validate_required_for_tip(layout)?;

        let mut persisted_block = 0u64;
        let mut finalized_block = None;
        let mut state_masking_active = false;
        let mut unmasked_block = 0u64;
        let mut tip_block_hash = None;
        let mut finish_seen = false;

        if let Some(cs_db) = self.dbis.chain_state {
            if let Ok(Some(v)) = tx.get::<Cow<'_, [u8]>>(cs_db.dbi(), &[0u8]) {
                if v.len() == 8 {
                    finalized_block = Some(u64::from_le_bytes(v.as_ref().try_into().unwrap()));
                }
            }
            if let Ok(Some(v)) = tx.get::<Cow<'_, [u8]>>(cs_db.dbi(), &[1u8]) {
                if v.len() == 8 {
                    persisted_block = u64::from_le_bytes(v.as_ref().try_into().unwrap());
                    unmasked_block = persisted_block;
                }
            }
        }

        if let Some(sc_db) = self.dbis.stage_checkpoints {
            if let Ok(Some(v)) = tx.get::<Cow<'_, [u8]>>(sc_db.dbi(), b"Finish") {
                let fc = decode_finish_checkpoint(v.as_ref())?;
                finish_seen = true;
                if fc.block_number >= persisted_block {
                    persisted_block = fc.block_number;
                }
                state_masking_active = fc.state_masking_active;
                unmasked_block = fc.unmasked_block;
            }
        }

        if let Some(ch_db) = self.dbis.canonical_headers {
            if let Ok(mut cur) = tx.cursor(ch_db) {
                if let Ok(Some((k, v))) = cur.last::<Cow<'_, [u8]>, Cow<'_, [u8]>>() {
                    if k.len() == 8 && v.len() == 32 {
                        let bn = u64::from_be_bytes(k.as_ref().try_into().unwrap());
                        if !finish_seen && (persisted_block == 0 || bn >= persisted_block) {
                            persisted_block = bn;
                            if !state_masking_active {
                                unmasked_block = bn;
                            }
                        }
                        if bn == persisted_block {
                            tip_block_hash = Some(B256::from_slice(v.as_ref()));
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

struct CooperativeBatchTx {
    /// Worker-local `!Sync` RO txn (`PtrUnsync`): zero Mutex overhead + built-in
    /// `RefCell<DbCache>` MDBX cursor reuse across every `storages_db` lookup.
    tx: RoTxUnsync,
    accounts_db: Database,
    storages_db: Database,
    bytecodes_db: Database,
    canonical_headers_db: Option<Database>,
    layout: StorageLayout,
    /// Worker-local cache of `keccak256(address)` eliminating repeated address hashing across
    /// `read_account` and `read_storage` in `V2Hashed` layout (100% safe, `!Sync`).
    addr_hash_cache: RefCell<AddressHashMap<B256>>,
}

enum MdbxBatchTxInner<'a> {
    Cooperative(Box<CooperativeBatchTx>),
    ReadOnlyMmap(MmapBatchSnapshot<'a>),
}

#[inline]
fn cached_address_hash(cache: &RefCell<AddressHashMap<B256>>, address: Address) -> B256 {
    if let Some(&h) = cache.borrow().get(&address) {
        return h;
    }
    let h = keccak256(address.as_slice());
    let mut map = cache.borrow_mut();
    if map.len() >= 4_096 {
        map.clear();
    }
    map.insert(address, h);
    h
}

/// Short-lived per-thread scoped MDBX read-only batch transaction.
///
/// Opens ONE `RoTxUnsync` (or `MmapBatchSnapshot`) verified against `expected_txnid` ONCE
/// when constructed and drops immediately at the end of the Rayon worker / batch scope
/// (NEVER held across frames/N-API calls so MDBX freelist reclamation is never pinned).
pub struct MdbxBatchTx<'a> {
    db_instance_id: u64,
    meta_txnid: u64,
    inner: MdbxBatchTxInner<'a>,
}

impl<'a> MdbxBatchTx<'a> {
    #[inline]
    pub fn db_instance_id(&self) -> u64 {
        self.db_instance_id
    }

    #[inline]
    pub fn meta_txnid(&self) -> u64 {
        self.meta_txnid
    }
    #[inline]
    pub fn read_account(&self, address: Address) -> Result<Option<RethAccount>, StateDbError> {
        match &self.inner {
            MdbxBatchTxInner::Cooperative(coop) => match coop.layout {
                StorageLayout::V2Hashed => {
                    let key = cached_address_hash(&coop.addr_hash_cache, address);
                    let val: Option<Cow<'_, [u8]>> = coop
                        .tx
                        .get(coop.accounts_db.dbi(), key.as_slice())
                        .map_err(|e| StateDbError::Io(format!("libmdbx batch get HashedAccounts: {e}")))?;
                    match val {
                        Some(bytes) => Ok(Some(decode_compact_account(bytes.as_ref())?)),
                        None => Ok(None),
                    }
                }
                StorageLayout::V1Plain => {
                    let val: Option<Cow<'_, [u8]>> = coop
                        .tx
                        .get(coop.accounts_db.dbi(), address.as_slice())
                        .map_err(|e| StateDbError::Io(format!("libmdbx batch get PlainAccountState: {e}")))?;
                    match val {
                        Some(bytes) => Ok(Some(decode_compact_account(bytes.as_ref())?)),
                        None => Ok(None),
                    }
                }
            },
            MdbxBatchTxInner::ReadOnlyMmap(snap) => snap.read_account(address),
        }
    }

    #[inline]
    pub fn read_storage(&self, address: Address, slot: U256) -> Result<U256, StateDbError> {
        match &self.inner {
            MdbxBatchTxInner::Cooperative(coop) => {
                let slot_be = slot.to_be_bytes::<32>();
                let (addr_h, subkey) = match coop.layout {
                    StorageLayout::V2Hashed => (
                        Some(cached_address_hash(&coop.addr_hash_cache, address)),
                        keccak256(slot_be).0,
                    ),
                    StorageLayout::V1Plain => (None, slot_be),
                };
                let key: &[u8] = match &addr_h {
                    Some(h) => h.as_slice(),
                    None => address.as_slice(),
                };
                // `RoTxUnsync::cursor` reuses the cached MDBX cursor handle from `RefCell<DbCache>`
                // without opening/closing a fresh cursor or acquiring any mutex on every SLOAD.
                let mut cursor = coop
                    .tx
                    .cursor(coop.storages_db)
                    .map_err(|e| StateDbError::Io(format!("libmdbx batch cursor storage: {e}")))?;
                let val: Option<Cow<'_, [u8]>> = cursor
                    .get_both_range(key, &subkey)
                    .map_err(|e| StateDbError::Io(format!("libmdbx batch get_both_range storage: {e}")))?;
                match val {
                    Some(entry) if entry.as_ref().starts_with(&subkey) => {
                        Ok(decode_compact_storage_entry(entry.as_ref(), &subkey)?.unwrap_or(U256::ZERO))
                    }
                    _ => Ok(U256::ZERO),
                }
            }
            MdbxBatchTxInner::ReadOnlyMmap(snap) => snap.read_storage(address, slot),
        }
    }

    #[inline]
    pub fn read_bytecode_by_hash(&self, code_hash: B256) -> Result<Option<Bytecode>, StateDbError> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Some(Bytecode::default()));
        }
        if let Some(bc) = global_immutable_bytecode_cache().get(code_hash) {
            return Ok(Some(bc));
        }
        match &self.inner {
            MdbxBatchTxInner::Cooperative(coop) => {
                let val: Option<Cow<'_, [u8]>> = coop
                    .tx
                    .get(coop.bytecodes_db.dbi(), code_hash.as_slice())
                    .map_err(|e| StateDbError::Io(format!("libmdbx batch get Bytecodes: {e}")))?;
                match val {
                    Some(bytes) => Ok(Some(decode_compact_bytecode_for_known_hash(
                        code_hash,
                        bytes.as_ref(),
                    )?)),
                    None => Ok(None),
                }
            }
            MdbxBatchTxInner::ReadOnlyMmap(snap) => snap.read_bytecode_by_hash(code_hash),
        }
    }

    #[inline]
    pub fn canonical_header_hash(&self, block_number: u64) -> Result<Option<B256>, StateDbError> {
        match &self.inner {
            MdbxBatchTxInner::Cooperative(coop) => {
                let Some(db) = coop.canonical_headers_db else {
                    return Ok(None);
                };
                let val: Option<Cow<'_, [u8]>> = coop
                    .tx
                    .get(db.dbi(), &block_number.to_be_bytes())
                    .map_err(|e| StateDbError::Io(format!("libmdbx batch get CanonicalHeaders: {e}")))?;
                match val {
                    Some(bytes) if bytes.len() == 32 => Ok(Some(B256::from_slice(bytes.as_ref()))),
                    Some(bytes) => Err(StateDbError::DecodeError(format!(
                        "invalid CanonicalHeaders value len={}",
                        bytes.len()
                    ))),
                    None => Ok(None),
                }
            }
            MdbxBatchTxInner::ReadOnlyMmap(snap) => snap.canonical_header_hash(block_number),
        }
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
        Self::open_with_policy(path, mode, seqlock_retries, MdbxThreadPolicy::default())
    }

    pub fn open_with_policy(
        path: &Path,
        mode: MdbxOpenMode,
        seqlock_retries: Arc<AtomicU64>,
        thread_policy: MdbxThreadPolicy,
    ) -> Result<Self, StateDbError> {
        let dir_path = resolve_mdbx_dir_path(path);
        // P0-02 / R-29: Route MDBX environment initialization, DBI handle caching, and initial
        // tip inspection onto `shared_bulk_pool()` (`mev-bulk-*`) whenever the caller is not
        // already on a fixed MDBX pool thread (`mev-hot-*` / `mev-bulk-*`). This guarantees Tokio
        // main and I/O threads NEVER open an MDBX RO transaction even during startup!
        run_mdbx_init_on_bulk_pool(move || {
            let backend = match mode {
                MdbxOpenMode::ReadOnlyMmap => {
                    MdbxBackend::ReadOnlyMmap(MmapMdbxReader::open(&dir_path, seqlock_retries)?)
                }
                MdbxOpenMode::CooperativeLibMdbx => {
                    MdbxBackend::Cooperative(CooperativeMdbxReader::open(&dir_path, thread_policy)?)
                }
                MdbxOpenMode::Auto => {
                    // Only attempt Cooperative libmdbx if mdbx.lck is writable by this process;
                    // otherwise libmdbx rejects EACCES and we seamlessly use O_RDONLY ReadOnlyMmap.
                    let lck_path = dir_path.join("mdbx.lck");
                    let lck_writable =
                        OpenOptions::new().read(true).write(true).open(&lck_path).is_ok();
                    if lck_writable {
                        match CooperativeMdbxReader::open(&dir_path, thread_policy) {
                            Ok(c) => MdbxBackend::Cooperative(c),
                            Err(e @ StateDbError::ThreadDisciplineViolation(_)) => return Err(e),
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

    pub fn open_batch_tx(
        &self,
        expected_txnid: Option<u64>,
    ) -> Result<MdbxBatchTx<'_>, StateDbError> {
        match &self.backend {
            MdbxBackend::Cooperative(c) => c.open_batch_tx(self.layout, expected_txnid),
            MdbxBackend::ReadOnlyMmap(m) => {
                let snap = m.open_batch_snapshot(self.layout, expected_txnid)?;
                let meta_txnid = snap.meta.txnid;
                Ok(MdbxBatchTx {
                    db_instance_id: 0,
                    meta_txnid,
                    inner: MdbxBatchTxInner::ReadOnlyMmap(snap),
                })
            }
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
    ///
    /// Precedence (fail-closed against same-height alternate hashes in `HeaderNumbers`):
    /// 1. If `status.tip_block_hash` is `Some(tip_h)`, immediately return `Ok(tip_h == block_hash)`.
    /// 2. If `CanonicalHeaders[status.persisted_block]` returns `Some(ch)`, immediately return
    ///    `Ok(ch == block_hash)` without consulting `HeaderNumbers`.
    /// 3. Only when `CanonicalHeaders` has NO entry for `status.persisted_block` (Reth V2
    ///    static-file headers where canonical headers live in `static_files/` rather than MDBX),
    ///    check `HeaderNumbers[block_hash] == status.persisted_block`.
    pub fn verify_hash_matches_tip(&self, status: &MdbxTipStatus, block_hash: B256) -> Result<bool, StateDbError> {
        if let MdbxBackend::ReadOnlyMmap(m) = &self.backend {
            return m.verify_hash_matches_tip(status, block_hash);
        }
        if let Some(tip_h) = status.tip_block_hash {
            return Ok(tip_h == block_hash);
        }
        if status.persisted_block == 0 {
            return Ok(false);
        }
        if let Some(ch) = self.canonical_header_hash_at_txnid(status.persisted_block, Some(status.meta_txnid))? {
            return Ok(ch == block_hash);
        }
        if let Some(bn) = self.block_number_by_hash_at_txnid(block_hash, Some(status.meta_txnid))? {
            return Ok(bn == status.persisted_block);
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
        if let Some(bc) = global_immutable_bytecode_cache().get(code_hash) {
            return Ok(Some(bc));
        }
        let Some(bytes) = self.raw_get("Bytecodes", code_hash.as_slice())? else {
            return Ok(None);
        };
        Ok(Some(decode_compact_bytecode_for_known_hash(code_hash, &bytes)?))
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
    /// Pre-computed `keccak256(code)` cached once when setting `code` so `basic_ref` avoids
    /// recomputing `Bytecode::hash_slow()` on every lookup (Item #3).
    pub code_hash: Option<B256>,
    pub state_clear: bool,
    pub state_diff: FastHashMap<U256, U256>,
}

impl L0AccountOverride {
    #[inline]
    pub fn set_code(&mut self, code: Bytecode, code_hash: B256) {
        self.code = Some(code);
        self.code_hash = Some(code_hash);
    }

    #[inline]
    pub fn resolved_code_hash(&self) -> Option<B256> {
        if let Some(h) = self.code_hash {
            return Some(h);
        }
        self.code.as_ref().map(|c| c.hash_slow())
    }
}

/// Per-tx / per-frame zero-allocation-lookup overlay (`L0`, backed by fast `foldhash` maps).
#[derive(Debug, Clone, Default)]
pub struct L0Overlay {
    pub accounts: AddressHashMap<L0AccountOverride>,
    pub codes_by_hash: B256HashMap<Bytecode>,
    pub block_hashes: FastHashMap<u64, B256>,
}

impl L0Overlay {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_capacity(accounts_cap: usize) -> Self {
        Self {
            accounts: AddressHashMap::with_capacity_and_hasher(accounts_cap, Default::default()),
            codes_by_hash: B256HashMap::default(),
            block_hashes: FastHashMap::default(),
        }
    }

    /// Constructs an [`L0Overlay`] directly from a [`CanonicalStateDiff`], avoiding any
    /// intermediate `Vec<WireMdbxAccountOverride>` round-trip (`C11`).
    pub fn from_canonical_state_diff(diff: &CanonicalStateDiff) -> Result<Self, StateDbError> {
        let mut l0 = Self::with_capacity(diff.accounts.len());
        l0.apply_canonical_state_diff(diff)?;
        Ok(l0)
    }

    /// Merges a [`CanonicalStateDiff`] directly onto this [`L0Overlay`] in place (`C11`).
    pub fn apply_canonical_state_diff(
        &mut self,
        diff: &CanonicalStateDiff,
    ) -> Result<(), StateDbError> {
        self.accounts.reserve(diff.accounts.len());
        for (&addr, acct) in &diff.accounts {
            let entry = self.accounts.entry(addr).or_default();
            if acct.state_clear {
                entry.state_clear = true;
            }
            if let Some(bal) = acct.balance {
                entry.balance = Some(bal);
            }
            if let Some(nonce) = acct.nonce {
                entry.nonce = Some(nonce);
            }
            if let Some(ref code_bytes) = acct.code {
                let (h, bc) = global_immutable_bytecode_cache().get_or_build_raw(code_bytes)?;
                entry.set_code(bc.clone(), h);
                self.codes_by_hash.insert(h, bc);
            }
            if !acct.slots.is_empty() {
                entry.state_diff.reserve(acct.slots.len());
                for (&slot_b256, &val_b256) in &acct.slots {
                    entry.state_diff.insert(
                        U256::from_be_bytes(slot_b256.0),
                        U256::from_be_bytes(val_b256.0),
                    );
                }
            }
        }
        Ok(())
    }

    pub fn set_account_override(&mut self, addr: Address, mut ov: L0AccountOverride) {
        if let Some(ref code) = ov.code {
            let h = ov.code_hash.unwrap_or_else(|| code.hash_slow());
            ov.code_hash = Some(h);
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

/// Partial pre-block account patch for hash-verified historical unwind (`MdbxWithUnwind`).
///
/// - `deleted == true`: account did NOT exist prior to the block (`basic_ref -> None`, `storage_ref -> 0`).
/// - `deleted == false`: merge any `Some(...)` fields over the MDBX base account so unchanged
///   fields (especially large contract `code_hash`) stay untouched without shipping 24 KB of bytecode!
///   Setting `code = Some(Bytecode::default())` / `code_hash = Some(KECCAK_EMPTY)` explicitly clears
///   code back to empty (e.g., if an EOA gained EIP-7702 delegation in that block).
#[derive(Debug, Clone, Default)]
pub struct PreAccountPatch {
    pub deleted: bool,
    pub balance: Option<U256>,
    pub nonce: Option<u64>,
    pub code: Option<Bytecode>,
    pub code_hash: Option<B256>,
}

impl PreAccountPatch {
    /// Merge a newer block's pre-state patch into an older block's pre-state patch
    /// (oldest-wins per field).
    pub fn merge_newer(&mut self, newer: &PreAccountPatch) {
        if self.deleted || newer.deleted {
            return;
        }
        if self.balance.is_none() {
            self.balance = newer.balance;
        }
        if self.nonce.is_none() {
            self.nonce = newer.nonce;
        }
        if self.code.is_none() && self.code_hash.is_none() {
            self.code = newer.code.clone();
            self.code_hash = newer.code_hash;
        } else if self.code.is_none() && self.code_hash == newer.code_hash {
            self.code = newer.code.clone();
        }
    }

    #[inline]
    pub fn is_complete(&self) -> bool {
        self.deleted
            || (self.balance.is_some()
                && self.nonce.is_some()
                && (self.code.is_some() || self.code_hash.is_some()))
    }
}

/// Per-block pre-state diff enabling hash-verified historical unwind from `block_hash -> parent_hash`.
#[derive(Debug, Clone)]
pub struct BlockPrestateUnwind {
    pub block_number: u64,
    pub block_hash: B256,
    pub parent_hash: B256,
    /// Per-account pre-block patches (`deleted: true` means account did not exist before `block_number`).
    pub pre_accounts: HashMap<Address, PreAccountPatch>,
    /// Pre-block storage values (`U256::ZERO` for slots newly written in `block_number`).
    pub pre_storages: HashMap<(Address, U256), U256>,
    /// Optional pre-block bytecodes (for selfdestructed/replaced accounts if any).
    pub pre_bytecodes: HashMap<B256, Bytecode>,
}

/// Composed oldest-wins pre-state overlay unwinding MDBX from `mdbx_tip` back to `target_block`.
#[derive(Debug, Clone)]
pub struct UnwindOverlay {
    pub target_block_number: u64,
    pub target_block_hash: B256,
    pub mdbx_tip_block_number: u64,
    pub mdbx_tip_block_hash: B256,
    pub accounts: HashMap<Address, PreAccountPatch>,
    pub storages: HashMap<(Address, U256), U256>,
    pub bytecodes: HashMap<B256, Bytecode>,
    pub block_hashes: HashMap<u64, B256>,
}

#[derive(Default)]
struct HistoricalUnwindChain {
    /// Bounded (max `MAX_HISTORICAL_UNWIND_BLOCKS = 64`) per-block pre-state unwinds keyed by `block_hash`.
    by_hash: HashMap<B256, BlockPrestateUnwind>,
    /// `(block_number, block_hash)` pairs for deterministic eviction of oldest blocks beyond 64.
    entries: Vec<(u64, B256)>,
    /// O(1) cache of composed overlays keyed by `(requested_hash, meta_txnid)`.
    composed_cache: HashMap<(B256, u64), Arc<UnwindOverlay>>,
}

#[derive(Debug, Clone)]
pub struct StateDbConfig {
    pub l1_max_accounts: usize,
    pub l1_max_slots: usize,
    pub l1_max_bytecode_bytes: usize,
    pub thread_policy: MdbxThreadPolicy,
}

impl StateDbConfig {
    /// Production strict configuration enforcing `MdbxThreadPolicy::StrictPoolOnly` (R-29).
    pub fn production_strict() -> Self {
        Self {
            l1_max_accounts: DEFAULT_L1_MAX_ACCOUNTS,
            l1_max_slots: DEFAULT_L1_MAX_SLOTS,
            l1_max_bytecode_bytes: DEFAULT_L1_MAX_BYTECODE_BYTES,
            thread_policy: MdbxThreadPolicy::StrictPoolOnly,
        }
    }

    pub fn with_thread_policy(mut self, policy: MdbxThreadPolicy) -> Self {
        self.thread_policy = policy;
        self
    }
}

impl Default for StateDbConfig {
    fn default() -> Self {
        Self {
            l1_max_accounts: DEFAULT_L1_MAX_ACCOUNTS,
            l1_max_slots: DEFAULT_L1_MAX_SLOTS,
            l1_max_bytecode_bytes: DEFAULT_L1_MAX_BYTECODE_BYTES,
            thread_policy: MdbxThreadPolicy::default(),
        }
    }
}

/// 64-byte cache-line isolated atomic counter preventing cross-core false sharing (`C11`).
#[repr(align(64))]
#[derive(Debug, Default)]
pub struct CachePaddedAtomicU64(AtomicU64);

impl CachePaddedAtomicU64 {
    #[inline]
    pub const fn new(v: u64) -> Self {
        Self(AtomicU64::new(v))
    }
}

impl std::ops::Deref for CachePaddedAtomicU64 {
    type Target = AtomicU64;

    #[inline]
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

const STATE_DB_METRICS_SHARDS: usize = 16;

static NEXT_STATE_DB_METRICS_SHARD: AtomicUsize = AtomicUsize::new(0);

thread_local! {
    static STATE_DB_METRICS_SHARD_IDX: usize =
        NEXT_STATE_DB_METRICS_SHARD.fetch_add(1, Ordering::Relaxed) & (STATE_DB_METRICS_SHARDS - 1);
}

#[inline]
fn current_metrics_shard_idx() -> usize {
    STATE_DB_METRICS_SHARD_IDX.with(|&idx| idx)
}

/// Per-thread 64-byte cache-line aligned hot counter shard eliminating BOTH false sharing
/// across counters AND cross-core `LOCK XADD` bounce across `mev-hot-*` / `mev-bulk-*` threads (`C11`).
#[repr(align(64))]
#[derive(Debug, Default)]
struct PaddedMetricsShard {
    l0_hits: AtomicU64,
    l1_hits: AtomicU64,
    tip_delta_hits: AtomicU64,
    unwind_hits: AtomicU64,
    l2_mdbx_reads: AtomicU64,
    l2_bytecode_reads: AtomicU64,
}

#[derive(Debug, Default)]
pub struct StateDbMetrics {
    pub l0_hits: CachePaddedAtomicU64,
    pub l1_hits: CachePaddedAtomicU64,
    pub tip_delta_hits: CachePaddedAtomicU64,
    pub unwind_hits: CachePaddedAtomicU64,
    pub l2_mdbx_reads: CachePaddedAtomicU64,
    pub l2_bytecode_reads: CachePaddedAtomicU64,
    pub stale_tip_rejects: CachePaddedAtomicU64,
    pub masking_rejects: CachePaddedAtomicU64,
    pub seqlock_retries: Arc<AtomicU64>,
    pub l1_invalidations: CachePaddedAtomicU64,
    shards: [PaddedMetricsShard; STATE_DB_METRICS_SHARDS],
}

impl StateDbMetrics {
    #[inline]
    pub fn inc_l0_hit(&self) {
        self.shards[current_metrics_shard_idx()]
            .l0_hits
            .fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn inc_l1_hit(&self) {
        self.shards[current_metrics_shard_idx()]
            .l1_hits
            .fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn inc_tip_delta_hit(&self) {
        self.shards[current_metrics_shard_idx()]
            .tip_delta_hits
            .fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn inc_unwind_hit(&self) {
        self.shards[current_metrics_shard_idx()]
            .unwind_hits
            .fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn inc_l2_mdbx_read(&self) {
        self.shards[current_metrics_shard_idx()]
            .l2_mdbx_reads
            .fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn inc_l2_bytecode_read(&self) {
        self.shards[current_metrics_shard_idx()]
            .l2_bytecode_reads
            .fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn load_l0_hits(&self) -> u64 {
        let mut total = self.l0_hits.load(Ordering::Relaxed);
        for s in &self.shards {
            total += s.l0_hits.load(Ordering::Relaxed);
        }
        total
    }

    #[inline]
    pub fn load_l1_hits(&self) -> u64 {
        let mut total = self.l1_hits.load(Ordering::Relaxed);
        for s in &self.shards {
            total += s.l1_hits.load(Ordering::Relaxed);
        }
        total
    }

    #[inline]
    pub fn load_tip_delta_hits(&self) -> u64 {
        let mut total = self.tip_delta_hits.load(Ordering::Relaxed);
        for s in &self.shards {
            total += s.tip_delta_hits.load(Ordering::Relaxed);
        }
        total
    }

    #[inline]
    pub fn load_unwind_hits(&self) -> u64 {
        let mut total = self.unwind_hits.load(Ordering::Relaxed);
        for s in &self.shards {
            total += s.unwind_hits.load(Ordering::Relaxed);
        }
        total
    }

    #[inline]
    pub fn load_l2_mdbx_reads(&self) -> u64 {
        let mut total = self.l2_mdbx_reads.load(Ordering::Relaxed);
        for s in &self.shards {
            total += s.l2_mdbx_reads.load(Ordering::Relaxed);
        }
        total
    }

    #[inline]
    pub fn load_l2_bytecode_reads(&self) -> u64 {
        let mut total = self.l2_bytecode_reads.load(Ordering::Relaxed);
        for s in &self.shards {
            total += s.l2_bytecode_reads.load(Ordering::Relaxed);
        }
        total
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct StateDbMetricsSnapshot {
    pub l0_hits: u64,
    pub l1_hits: u64,
    pub tip_delta_hits: u64,
    pub unwind_hits: u64,
    pub l2_mdbx_reads: u64,
    pub l2_bytecode_reads: u64,
    pub stale_tip_rejects: u64,
    pub masking_rejects: u64,
    pub seqlock_retries: u64,
    pub l1_invalidations: u64,
}

#[derive(Default)]
struct L1Header {
    parent_hash: B256,
    parent_number: u64,
    epoch: u64,
    block_hashes: HashMap<u64, B256>,
    tip_delta: Option<Arc<TipDeltaOverlay>>,
}

#[derive(Default)]
struct L1Shard {
    parent_hash: B256,
    epoch: u64,
    seeded_complete: bool,
    accounts: HashMap<Address, Option<AccountInfo>>,
    storages: HashMap<(Address, U256), U256>,
}

/// Cacheline-aligned L1 shard wrapper preventing false sharing across Rayon threads.
#[repr(align(64))]
#[derive(Default)]
struct PaddedL1Shard(RwLock<L1Shard>);

#[inline]
fn account_shard_idx(addr: Address) -> usize {
    let b = addr.as_slice();
    ((b[19] ^ b[0]) & 0x0f) as usize
}

#[inline]
fn storage_shard_idx(addr: Address, slot: U256) -> usize {
    let slot_low = (slot.as_limbs()[0] & 0xff) as u8;
    ((addr.as_slice()[19] ^ slot_low) & 0x0f) as usize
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
    /// MDBX is unmasked at `mdbx_tip` AND verified hash-chained `Arc<UnwindOverlay>` unwinds
    /// `mdbx_tip -> parent_hash` (`requested_block < mdbx_tip`, depth <= 64), pinned to `meta_txnid`.
    MdbxWithUnwind {
        mdbx_persisted_block: u64,
        meta_txnid: u64,
        layout: StorageLayout,
        overlay: Arc<UnwindOverlay>,
    },
    /// Verified complete L1 block seed for `parent_hash` (+ optional immutable MDBX `Bytecodes`).
    VerifiedSeedOnly,
    /// Native read-only offline SQLite fixture pinned to exact `(block_number, block_hash)` (`C12.1`).
    OfflineSqlite {
        block_number: u64,
        block_hash: B256,
    },
}

impl VerifiedReadMode {
    #[inline]
    pub fn pinned_txnid(&self) -> Option<u64> {
        match self {
            Self::DirectMdbxTip { meta_txnid, .. }
            | Self::MdbxPlusTipDelta { meta_txnid, .. }
            | Self::MdbxWithUnwind { meta_txnid, .. } => Some(*meta_txnid),
            Self::VerifiedSeedOnly | Self::OfflineSqlite { .. } => None,
        }
    }
}

static NEXT_DB_INSTANCE_ID: AtomicU64 = AtomicU64::new(1);

// ---------------------------------------------------------------------------
// Native Offline SQLite Read-Only Backend & Opt-In Read-Through Tape Recorder (`C12.1`)
// ---------------------------------------------------------------------------

struct OfflineSqliteBackend {
    fixture: Arc<OfflineSqliteStateFixture>,
    /// Pre-indexed `block_hash -> block_number` populated ONCE at open/attach time for O(1)
    /// `verify_tip_for_parent` without hitting SQLite per `view()` call.
    hash_to_block: B256HashMap<u64>,
    /// Pre-indexed `block_number -> block_hash` populated ONCE at open/attach time for O(1)
    /// `BLOCKHASH` queries.
    number_to_hash: BTreeMap<u64, B256>,
}

impl OfflineSqliteBackend {
    fn from_fixture(fixture: Arc<OfflineSqliteStateFixture>) -> Result<Self, StateDbError> {
        let headers = fixture
            .all_block_headers()
            .map_err(|e| StateDbError::DecodeError(format!("offline sqlite headers index: {e}")))?;
        let mut hash_to_block = B256HashMap::default();
        hash_to_block.reserve(headers.len());
        let mut number_to_hash = BTreeMap::new();
        for hdr in headers {
            if hdr.hash != B256::ZERO {
                hash_to_block.insert(hdr.hash, hdr.number);
                number_to_hash.insert(hdr.number, hdr.hash);
            }
        }
        Ok(Self {
            fixture,
            hash_to_block,
            number_to_hash,
        })
    }
}

/// Summary statistics returned by [`StateDbReadRecorder::flush_to_sqlite`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RecordedTapeStats {
    pub base_block: u64,
    pub headers_written: usize,
    pub base_accounts_written: usize,
    pub account_deltas_written: usize,
    pub bytecodes_written: usize,
    pub base_storage_written: usize,
    pub storage_deltas_written: usize,
}

#[repr(align(64))]
struct PaddedRecorderAccountShard(RwLock<AddressHashMap<BTreeMap<u64, RecordedTapeAccountState>>>);

impl Default for PaddedRecorderAccountShard {
    fn default() -> Self {
        Self(RwLock::new(AddressHashMap::default()))
    }
}

#[repr(align(64))]
struct PaddedRecorderStorageShard(RwLock<FastHashMap<(Address, U256), BTreeMap<u64, U256>>>);

impl Default for PaddedRecorderStorageShard {
    fn default() -> Self {
        Self(RwLock::new(FastHashMap::default()))
    }
}

#[repr(align(64))]
struct PaddedRecorderBytecodeShard(RwLock<B256HashMap<Vec<u8>>>);

impl Default for PaddedRecorderBytecodeShard {
    fn default() -> Self {
        Self(RwLock::new(B256HashMap::default()))
    }
}

/// Opt-in 64-shard read-through tape state recorder attached to [`StateDb`] ONLY when
/// `--record-tape-dir` is enabled (ZERO overhead in normal live runs where `read_recorder` is unset).
///
/// Captures every MDBX-served account, bytecode, storage slot, and block hash across L0, R1, R2,
/// SelfHeal, Claim, R3a, and Settlement keyed by `(block_number, ...)`, then flushes a compact,
/// self-contained SQLite file matching [`OfflineSqliteStateFixture`]'s exact schema so offline
/// replay reproduces point-in-time state identically at every recorded block height.
pub struct StateDbReadRecorder {
    accounts: [PaddedRecorderAccountShard; BLOCK_READ_CACHE_SHARDS],
    storages: [PaddedRecorderStorageShard; BLOCK_READ_CACHE_SHARDS],
    bytecodes: [PaddedRecorderBytecodeShard; IMMUTABLE_BYTECODE_CACHE_SHARDS],
    headers: RwLock<BTreeMap<u64, RecordedTapeHeader>>,
    block_hashes: RwLock<BTreeMap<u64, B256>>,
    metadata: RwLock<BTreeMap<String, String>>,
}

impl Default for StateDbReadRecorder {
    fn default() -> Self {
        Self::new()
    }
}

impl StateDbReadRecorder {
    pub fn new() -> Self {
        Self {
            accounts: std::array::from_fn(|_| PaddedRecorderAccountShard::default()),
            storages: std::array::from_fn(|_| PaddedRecorderStorageShard::default()),
            bytecodes: std::array::from_fn(|_| PaddedRecorderBytecodeShard::default()),
            headers: RwLock::new(BTreeMap::new()),
            block_hashes: RwLock::new(BTreeMap::new()),
            metadata: RwLock::new(BTreeMap::new()),
        }
    }

    pub fn set_metadata(&self, key: impl Into<String>, value: impl Into<String>) {
        self.metadata
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key.into(), value.into());
    }

    /// Records a canonical block header + EVM block environment (`coinbase`, `prevrandao`).
    pub fn record_block_header(
        &self,
        header: &BlockHeaderSummary,
        coinbase: Address,
        prevrandao: B256,
    ) {
        if header.hash != B256::ZERO {
            self.record_block_hash(header.number, header.hash);
        }
        if header.number > 0 && header.parent_hash != B256::ZERO {
            self.record_block_hash(header.number - 1, header.parent_hash);
        }
        self.headers
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                header.number,
                RecordedTapeHeader {
                    header: header.clone(),
                    coinbase,
                    prevrandao,
                },
            );
    }

    /// Records a canonical `(block_number, block_hash)` mapping for EVM `BLOCKHASH` lookback.
    pub fn record_block_hash(&self, block_number: u64, block_hash: B256) {
        if block_hash == B256::ZERO {
            return;
        }
        {
            let guard = self.block_hashes.read().unwrap_or_else(|e| e.into_inner());
            if guard.get(&block_number) == Some(&block_hash) {
                return;
            }
        }
        self.block_hashes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(block_number, block_hash);
    }

    /// Records an observed point-in-time account state at `block_number`.
    pub fn record_account(
        &self,
        block_number: u64,
        address: Address,
        account: Option<&AccountInfo>,
    ) {
        let state = match account {
            Some(info) => RecordedTapeAccountState {
                exists: true,
                nonce: info.nonce,
                balance: info.balance,
                code_hash: info.code_hash,
            },
            None => RecordedTapeAccountState {
                exists: false,
                nonce: 0,
                balance: U256::ZERO,
                code_hash: KECCAK_EMPTY,
            },
        };
        if let Some(info) = account {
            if let Some(ref code) = info.code {
                if info.code_hash != KECCAK_EMPTY && info.code_hash != B256::ZERO {
                    self.record_bytecode(info.code_hash, code);
                }
            }
        }
        let shard_idx = block_account_shard_idx(address);
        {
            let shard = self.accounts[shard_idx]
                .0
                .read()
                .unwrap_or_else(|e| e.into_inner());
            if shard
                .get(&address)
                .and_then(|m| m.get(&block_number))
                .is_some_and(|existing| existing == &state)
            {
                return;
            }
        }
        let mut shard = self.accounts[shard_idx]
            .0
            .write()
            .unwrap_or_else(|e| e.into_inner());
        shard.entry(address).or_default().insert(block_number, state);
    }

    /// Records an observed point-in-time storage slot value at `block_number`.
    pub fn record_storage(&self, block_number: u64, address: Address, slot: U256, value: U256) {
        let shard_idx = block_storage_shard_idx(address, slot);
        {
            let shard = self.storages[shard_idx]
                .0
                .read()
                .unwrap_or_else(|e| e.into_inner());
            if shard
                .get(&(address, slot))
                .and_then(|m| m.get(&block_number))
                .is_some_and(|&existing| existing == value)
            {
                return;
            }
        }
        let mut shard = self.storages[shard_idx]
            .0
            .write()
            .unwrap_or_else(|e| e.into_inner());
        shard
            .entry((address, slot))
            .or_default()
            .insert(block_number, value);
    }

    /// Records an immutable contract bytecode keyed by `code_hash`.
    pub fn record_bytecode(&self, code_hash: B256, bytecode: &Bytecode) {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return;
        }
        let shard_idx = immutable_bytecode_shard_idx(code_hash);
        {
            let shard = self.bytecodes[shard_idx]
                .0
                .read()
                .unwrap_or_else(|e| e.into_inner());
            if shard.contains_key(&code_hash) {
                return;
            }
        }
        let raw = bytecode.original_bytes().to_vec();
        let mut shard = self.bytecodes[shard_idx]
            .0
            .write()
            .unwrap_or_else(|e| e.into_inner());
        shard.entry(code_hash).or_insert(raw);
    }

    /// Records raw contract bytecode bytes keyed by `code_hash`.
    pub fn record_bytecode_raw(&self, code_hash: B256, raw: &[u8]) {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return;
        }
        let shard_idx = immutable_bytecode_shard_idx(code_hash);
        {
            let shard = self.bytecodes[shard_idx]
                .0
                .read()
                .unwrap_or_else(|e| e.into_inner());
            if shard.contains_key(&code_hash) {
                return;
            }
        }
        let mut shard = self.bytecodes[shard_idx]
            .0
            .write()
            .unwrap_or_else(|e| e.into_inner());
        shard.entry(code_hash).or_insert_with(|| raw.to_vec());
    }

    /// Returns `(min_block, max_block, active_header_count)` across full recorded block headers.
    pub fn recorded_header_range(&self) -> Option<(u64, u64, usize)> {
        let headers = self.headers.read().unwrap_or_else(|e| e.into_inner());
        let first = *headers.keys().next()?;
        let last = *headers.keys().next_back()?;
        Some((first, last, headers.len()))
    }

    /// Flushes all recorded headers, base state, per-block deltas, and bytecodes into a
    /// self-contained SQLite file readable directly by [`OfflineSqliteStateFixture`] &
    /// [`StateDb::open_offline_sqlite`].
    pub fn flush_to_sqlite(&self, path: &Path) -> Result<RecordedTapeStats, SqliteFixtureError> {
        let mut min_read_block: Option<u64> = None;
        let mut all_accounts: Vec<(Address, Vec<(u64, RecordedTapeAccountState)>)> = Vec::new();
        for shard_slot in &self.accounts {
            let shard = shard_slot.0.read().unwrap_or_else(|e| e.into_inner());
            for (&addr, by_blk) in shard.iter() {
                if let Some(&first_bn) = by_blk.keys().next() {
                    min_read_block = Some(min_read_block.map_or(first_bn, |m| m.min(first_bn)));
                }
                let entries: Vec<(u64, RecordedTapeAccountState)> =
                    by_blk.iter().map(|(&bn, st)| (bn, st.clone())).collect();
                if !entries.is_empty() {
                    all_accounts.push((addr, entries));
                }
            }
        }

        let mut all_storages: Vec<((Address, U256), Vec<(u64, U256)>)> = Vec::new();
        for shard_slot in &self.storages {
            let shard = shard_slot.0.read().unwrap_or_else(|e| e.into_inner());
            for (&key, by_blk) in shard.iter() {
                if let Some(&first_bn) = by_blk.keys().next() {
                    min_read_block = Some(min_read_block.map_or(first_bn, |m| m.min(first_bn)));
                }
                let entries: Vec<(u64, U256)> = by_blk.iter().map(|(&bn, &v)| (bn, v)).collect();
                if !entries.is_empty() {
                    all_storages.push((key, entries));
                }
            }
        }

        let mut merged_headers: BTreeMap<u64, RecordedTapeHeader> = self
            .headers
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        {
            let bhs = self.block_hashes.read().unwrap_or_else(|e| e.into_inner());
            for (&bn, &bh) in bhs.iter() {
                merged_headers.entry(bn).or_insert_with(|| RecordedTapeHeader {
                    header: BlockHeaderSummary {
                        number: bn,
                        hash: bh,
                        parent_hash: B256::ZERO,
                        timestamp_sec: 0,
                        base_fee_per_gas_wei: 0,
                        gas_limit: 36_000_000,
                        gas_used: 0,
                        slot: None,
                    },
                    coinbase: Address::ZERO,
                    prevrandao: B256::ZERO,
                });
            }
        }

        let base_block = min_read_block
            .or_else(|| merged_headers.keys().next().copied())
            .unwrap_or(0);

        let mut bytecodes: BTreeMap<B256, Vec<u8>> = BTreeMap::new();
        for shard_slot in &self.bytecodes {
            let shard = shard_slot.0.read().unwrap_or_else(|e| e.into_inner());
            for (&ch, raw) in shard.iter() {
                if ch != KECCAK_EMPTY && ch != B256::ZERO {
                    bytecodes.insert(ch, raw.clone());
                }
            }
        }

        let mut base_accounts = BTreeMap::new();
        let mut block_account_deltas = Vec::new();
        let mut referenced_code_hashes = Vec::new();
        for (addr, entries) in all_accounts {
            let mut iter = entries.into_iter();
            let Some((_, first_state)) = iter.next() else {
                continue;
            };
            if first_state.code_hash != KECCAK_EMPTY && first_state.code_hash != B256::ZERO {
                referenced_code_hashes.push(first_state.code_hash);
            }
            base_accounts.insert(addr, first_state.clone());
            let mut prev = first_state;
            for (bn, state) in iter {
                if state.code_hash != KECCAK_EMPTY && state.code_hash != B256::ZERO {
                    referenced_code_hashes.push(state.code_hash);
                }
                if bn > base_block && state != prev {
                    block_account_deltas.push((bn, addr, state.clone()));
                    prev = state;
                }
            }
        }
        block_account_deltas.sort_by_key(|(bn, addr, _)| (*bn, *addr));

        // Ensure every non-empty account `code_hash` present in the global immutable bytecode
        // cache is also persisted into `bytecodes` even if no direct `code_by_hash_ref` missed.
        let global_bc = global_immutable_bytecode_cache();
        for ch in referenced_code_hashes {
            if let std::collections::btree_map::Entry::Vacant(e) = bytecodes.entry(ch) {
                if let Some(bc) = global_bc.get(ch) {
                    e.insert(bc.original_bytes().to_vec());
                }
            }
        }

        let mut base_storage = BTreeMap::new();
        let mut block_storage_deltas = Vec::new();
        for ((addr, slot), entries) in all_storages {
            let mut iter = entries.into_iter();
            let Some((_, first_val)) = iter.next() else {
                continue;
            };
            if !first_val.is_zero() {
                base_storage.insert((addr, slot), first_val);
            }
            let mut prev = first_val;
            for (bn, val) in iter {
                if bn > base_block && val != prev {
                    block_storage_deltas.push((bn, addr, slot, val));
                    prev = val;
                }
            }
        }
        block_storage_deltas.sort_by_key(|(bn, addr, slot, _)| (*bn, *addr, *slot));

        let headers: Vec<RecordedTapeHeader> = merged_headers.into_values().collect();
        let metadata = self
            .metadata
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();

        let stats = RecordedTapeStats {
            base_block,
            headers_written: headers.len(),
            base_accounts_written: base_accounts.len(),
            account_deltas_written: block_account_deltas.len(),
            bytecodes_written: bytecodes.len(),
            base_storage_written: base_storage.len(),
            storage_deltas_written: block_storage_deltas.len(),
        };
        let dump = RecordedTapeStateDump {
            base_block,
            metadata,
            headers,
            base_accounts,
            block_account_deltas,
            bytecodes,
            base_storage,
            block_storage_deltas,
        };
        write_recorded_sqlite_fixture(path, &dump)?;
        Ok(stats)
    }
}

/// Thread-safe modular 3-tier `StateDb` shared across R1, R2, R3a, and 8-core new-block pricing.
pub struct StateDb {
    db_instance_id: u64,
    mdbx: Option<MdbxReader>,
    /// Native read-only offline SQLite backend (`C12.1`) serving point-in-time state through
    /// `L0Overlay -> BlockReadCache -> ImmutableBytecodeCache -> OfflineSqliteStateFixture`
    /// without `PreSizingStateSeeder` glue.
    offline_sqlite: Option<OfflineSqliteBackend>,
    /// Opt-in read-through tape state recorder (`None` by default = zero overhead in normal Live).
    read_recorder: OnceLock<Arc<StateDbReadRecorder>>,
    config: StateDbConfig,
    /// Lightweight block header + block hashes + tip_delta (never acquired on hot L1 account/slot reads!).
    l1_header: RwLock<L1Header>,
    l1_seeded_complete: AtomicBool,
    l1_epoch: AtomicU64,
    /// 16-shard lock-striped L1 account/storage cache (used by seeded snapshots & delta/unwind modes).
    l1_shards: [PaddedL1Shard; L1_NUM_SHARDS],
    /// Strictly block-scoped 64-shard read-through cache for immutable `DirectMdbxTip` reads.
    /// Atomically swapped to a brand-new empty `Arc<BlockReadCache>` on every `tip_hash` change
    /// (new block OR same-height reorg), immediately dropping the old block's cache.
    block_read_cache: RwLock<Option<Arc<BlockReadCache>>>,
    /// Bounded (max 64 blocks) hash-verified historical pre-state unwind chain.
    unwind_chain: RwLock<HistoricalUnwindChain>,
    /// Bounded sliding window (max 512 blocks) of verified canonical `block_number -> block_hash`
    /// entries supporting EVM `BLOCKHASH(n)` on Reth 2.12.1+ V2 nodes where `CanonicalHeaders`
    /// lives in `static_files/` rather than MDBX.
    canonical_block_hashes: RwLock<BTreeMap<u64, B256>>,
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
        let mdbx = MdbxReader::open_with_policy(path, mode, Arc::clone(&seqlock_retries), config.thread_policy)?;
        let metrics = StateDbMetrics {
            seqlock_retries,
            ..Default::default()
        };
        Ok(Self {
            db_instance_id: NEXT_DB_INSTANCE_ID.fetch_add(1, Ordering::Relaxed),
            mdbx: Some(mdbx),
            offline_sqlite: None,
            read_recorder: OnceLock::new(),
            config,
            l1_header: RwLock::new(L1Header::default()),
            l1_seeded_complete: AtomicBool::new(false),
            l1_epoch: AtomicU64::new(0),
            l1_shards: std::array::from_fn(|_| PaddedL1Shard::default()),
            block_read_cache: RwLock::new(None),
            unwind_chain: RwLock::new(HistoricalUnwindChain::default()),
            canonical_block_hashes: RwLock::new(BTreeMap::new()),
            metrics,
        })
    }

    /// Create an L1-only `StateDb` (no MDBX handle; used for unit tests or seeded replay).
    pub fn new_memory_only(config: StateDbConfig) -> Self {
        Self {
            db_instance_id: NEXT_DB_INSTANCE_ID.fetch_add(1, Ordering::Relaxed),
            mdbx: None,
            offline_sqlite: None,
            read_recorder: OnceLock::new(),
            config,
            l1_header: RwLock::new(L1Header::default()),
            l1_seeded_complete: AtomicBool::new(false),
            l1_epoch: AtomicU64::new(0),
            l1_shards: std::array::from_fn(|_| PaddedL1Shard::default()),
            block_read_cache: RwLock::new(None),
            unwind_chain: RwLock::new(HistoricalUnwindChain::default()),
            canonical_block_hashes: RwLock::new(BTreeMap::new()),
            metrics: StateDbMetrics::default(),
        }
    }

    /// Open a native read-only offline SQLite-backed `StateDb` (`C12.1`, 0 Alchemy CU).
    ///
    /// Pre-indexes all `block_hash -> block_number` headers once at open time so `verify_tip_for_parent`
    /// resolves in O(1) without querying SQLite per `view()` call, and serves all accounts,
    /// bytecodes, storage slots, and block hashes through `L0Overlay -> BlockReadCache ->
    /// ImmutableBytecodeCache -> OfflineSqliteStateFixture` on the exact same pipeline as Live!
    pub fn open_offline_sqlite(
        fixture: Arc<OfflineSqliteStateFixture>,
    ) -> Result<Self, StateDbError> {
        let mut db = Self::new_memory_only(StateDbConfig::default());
        db.attach_offline_sqlite(fixture)?;
        Ok(db)
    }

    /// Attach a read-only [`OfflineSqliteStateFixture`] backend to this `StateDb`, pre-indexing
    /// all block headers once for O(1) parent-hash verification.
    pub fn attach_offline_sqlite(
        &mut self,
        fixture: Arc<OfflineSqliteStateFixture>,
    ) -> Result<(), StateDbError> {
        let backend = OfflineSqliteBackend::from_fixture(fixture)?;
        self.offline_sqlite = Some(backend);
        self.drop_block_read_cache_if_mismatch(B256::ZERO);
        Ok(())
    }

    #[inline]
    pub fn has_offline_sqlite(&self) -> bool {
        self.offline_sqlite.is_some()
    }

    #[inline]
    pub fn offline_sqlite_fixture(&self) -> Option<&Arc<OfflineSqliteStateFixture>> {
        self.offline_sqlite.as_ref().map(|b| &b.fixture)
    }

    /// Returns `Some(block_number)` when this `StateDb` is serving `parent_hash` from its
    /// native offline SQLite backend (`mdbx.is_none()` and `parent_hash` is indexed in SQLite).
    #[inline]
    pub fn is_offline_sqlite_mode(&self, parent_hash: B256) -> Option<u64> {
        self.offline_sqlite_block_for(parent_hash)
    }

    #[inline]
    fn offline_sqlite_block_for(&self, parent_hash: B256) -> Option<u64> {
        if self.mdbx.is_some() || parent_hash == B256::ZERO {
            return None;
        }
        self.offline_sqlite
            .as_ref()
            .and_then(|b| b.hash_to_block.get(&parent_hash).copied())
    }

    /// Attaches an opt-in [`StateDbReadRecorder`] on `&mut self` (clearing any warm
    /// `BlockReadCache` so subsequent reads record cleanly).
    pub fn attach_read_recorder(&mut self, recorder: Arc<StateDbReadRecorder>) {
        self.read_recorder = OnceLock::from(recorder);
        self.drop_block_read_cache_if_mismatch(B256::ZERO);
    }

    /// Installs an opt-in [`StateDbReadRecorder`] on a shared `&self` (e.g., `Arc<StateDb>`),
    /// returning `true` if installed or `false` if a recorder was already attached.
    pub fn install_read_recorder(&self, recorder: Arc<StateDbReadRecorder>) -> bool {
        if self.read_recorder.set(recorder).is_ok() {
            self.drop_block_read_cache_if_mismatch(B256::ZERO);
            true
        } else {
            false
        }
    }

    #[inline]
    pub fn read_recorder(&self) -> Option<&Arc<StateDbReadRecorder>> {
        self.read_recorder.get()
    }

    /// Returns this `StateDb` instance's unique monotonic identity (`>= 1`).
    #[inline]
    pub fn db_instance_id(&self) -> u64 {
        self.db_instance_id
    }

    /// Returns a snapshot of the currently active block-scoped read cache, if any.
    pub fn active_block_read_cache(&self) -> Option<Arc<BlockReadCache>> {
        self.block_read_cache
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(Arc::clone)
    }

    /// Resolves or atomically rotates the strictly block-scoped `Arc<BlockReadCache>` for an
    /// immutable `DirectMdbxTip` `(tip_hash, meta_txnid)` snapshot.
    ///
    /// - Returns `None` when `self.mdbx.is_none()` or `tip_hash == B256::ZERO`.
    /// - Fast read-lock path on same `(tip_hash, meta_txnid)`.
    /// - Atomically swaps in a brand-new empty `Arc<BlockReadCache>` whenever `tip_hash` changes
    ///   (new block OR same-height reorg) or `meta_txnid` advances, immediately dropping the old
    ///   block's cache so ZERO stale slots are ever observable.
    /// - Never rolls back to an older `meta_txnid` (returns `None` for lagging workers).
    fn get_or_rotate_block_read_cache(
        &self,
        tip_hash: B256,
        meta_txnid: u64,
    ) -> Option<Arc<BlockReadCache>> {
        if (self.mdbx.is_none() && self.offline_sqlite.is_none()) || tip_hash == B256::ZERO {
            return None;
        }
        {
            let guard = self
                .block_read_cache
                .read()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(ref cur) = *guard {
                if cur.block_hash == tip_hash && cur.meta_txnid == meta_txnid {
                    return Some(Arc::clone(cur));
                }
                if cur.meta_txnid > meta_txnid {
                    return None;
                }
            }
        }
        let mut guard = self
            .block_read_cache
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(ref cur) = *guard {
            if cur.block_hash == tip_hash && cur.meta_txnid == meta_txnid {
                return Some(Arc::clone(cur));
            }
            if cur.meta_txnid > meta_txnid {
                return None;
            }
        }
        let fresh = Arc::new(BlockReadCache::new_for_instance(
            self.db_instance_id,
            tip_hash,
            meta_txnid,
        ));
        *guard = Some(Arc::clone(&fresh));
        Some(fresh)
    }

    /// Immediately drops the active `BlockReadCache` if its `block_hash` does not match `keep_hash`.
    fn drop_block_read_cache_if_mismatch(&self, keep_hash: B256) {
        let needs_drop = {
            let guard = self
                .block_read_cache
                .read()
                .unwrap_or_else(|e| e.into_inner());
            guard
                .as_ref()
                .is_some_and(|c| c.block_hash != keep_hash || keep_hash == B256::ZERO)
        };
        if needs_drop {
            let mut guard = self
                .block_read_cache
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if guard
                .as_ref()
                .is_some_and(|c| c.block_hash != keep_hash || keep_hash == B256::ZERO)
            {
                *guard = None;
            }
        }
    }

    #[inline]
    fn block_cache_for_mode(
        &self,
        parent_hash: B256,
        mode: &VerifiedReadMode,
    ) -> Option<Arc<BlockReadCache>> {
        match mode {
            VerifiedReadMode::DirectMdbxTip { meta_txnid, .. } => {
                self.get_or_rotate_block_read_cache(parent_hash, *meta_txnid)
            }
            VerifiedReadMode::OfflineSqlite {
                block_number,
                block_hash,
            } if *block_hash == parent_hash && parent_hash != B256::ZERO => {
                self.get_or_rotate_block_read_cache(parent_hash, *block_number)
            }
            // Ironclad coherence: NEVER share BlockReadCache with TipDelta, Unwind, SeedOnly, or mismatched OfflineSqlite!
            VerifiedReadMode::OfflineSqlite { .. }
            | VerifiedReadMode::MdbxPlusTipDelta { .. }
            | VerifiedReadMode::MdbxWithUnwind { .. }
            | VerifiedReadMode::VerifiedSeedOnly => None,
        }
    }

    /// Registers a verified canonical `(block_number, block_hash)` mapping into the bounded
    /// 512-block `BLOCKHASH` cache (used on Reth 2.12.1+ V2 static-file header nodes).
    pub fn register_canonical_block_hash(&self, number: u64, hash: B256) {
        if hash == B256::ZERO {
            return;
        }
        let mut map = self
            .canonical_block_hashes
            .write()
            .unwrap_or_else(|e| e.into_inner());
        map.insert(number, hash);
        while map.len() > 512 {
            let Some(&oldest) = map.keys().next() else {
                break;
            };
            map.remove(&oldest);
        }
    }

    /// Registers a batch of verified canonical `(block_number, block_hash)` mappings.
    pub fn register_canonical_block_hashes(&self, entries: impl IntoIterator<Item = (u64, B256)>) {
        let mut map = self
            .canonical_block_hashes
            .write()
            .unwrap_or_else(|e| e.into_inner());
        for (number, hash) in entries {
            if hash != B256::ZERO {
                map.insert(number, hash);
            }
        }
        while map.len() > 512 {
            let Some(&oldest) = map.keys().next() else {
                break;
            };
            map.remove(&oldest);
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

    pub fn unwind_chain_len(&self) -> usize {
        self.unwind_chain
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .by_hash
            .len()
    }

    pub fn metrics_snapshot(&self) -> StateDbMetricsSnapshot {
        StateDbMetricsSnapshot {
            l0_hits: self.metrics.load_l0_hits(),
            l1_hits: self.metrics.load_l1_hits(),
            tip_delta_hits: self.metrics.load_tip_delta_hits(),
            unwind_hits: self.metrics.load_unwind_hits(),
            l2_mdbx_reads: self.metrics.load_l2_mdbx_reads(),
            l2_bytecode_reads: self.metrics.load_l2_bytecode_reads(),
            stale_tip_rejects: self.metrics.stale_tip_rejects.load(Ordering::Relaxed),
            masking_rejects: self.metrics.masking_rejects.load(Ordering::Relaxed),
            seqlock_retries: self.metrics.seqlock_retries.load(Ordering::Relaxed),
            l1_invalidations: self.metrics.l1_invalidations.load(Ordering::Relaxed),
        }
    }

    /// Push a per-block pre-state unwind diff into the bounded (max 64 blocks) `HistoricalUnwindChain`.
    ///
    /// Deduplicates by `block_hash`, evicts the oldest blocks (lowest `block_number`) beyond 64,
    /// and invalidates cached composed unwind overlays.
    pub fn push_block_prestate_unwind(&self, unwind: BlockPrestateUnwind) {
        let mut chain = self.unwind_chain.write().unwrap_or_else(|e| e.into_inner());
        let bh = unwind.block_hash;
        if chain.by_hash.contains_key(&bh) {
            return;
        }
        let bn = unwind.block_number;
        chain.by_hash.insert(bh, unwind);
        chain.entries.push((bn, bh));
        while chain.by_hash.len() > MAX_HISTORICAL_UNWIND_BLOCKS {
            if let Some((min_idx, _)) = chain
                .entries
                .iter()
                .enumerate()
                .min_by_key(|(_, (num, _))| *num)
            {
                let (_, evict_hash) = chain.entries.remove(min_idx);
                chain.by_hash.remove(&evict_hash);
            } else {
                break;
            }
        }
        chain.composed_cache.clear();
    }

    /// Open a short-lived per-thread scoped MDBX batch transaction pinned to `mode`'s `meta_txnid`.
    ///
    /// Returns `Ok(None)` for `VerifiedSeedOnly` or memory-only `StateDb`.
    pub fn open_batch_tx(
        &self,
        mode: &VerifiedReadMode,
    ) -> Result<Option<MdbxBatchTx<'_>>, StateDbError> {
        let Some(txnid) = mode.pinned_txnid() else {
            return Ok(None);
        };
        let Some(ref mdbx) = self.mdbx else {
            return Ok(None);
        };
        let mut batch_tx = mdbx.open_batch_tx(Some(txnid))?;
        batch_tx.db_instance_id = self.db_instance_id;
        Ok(Some(batch_tx))
    }

    /// Atomically invalidate 16-shard L1 block-scoped cache when switching to a new parent block head.
    /// Immutable content-addressed bytecodes remain cached across blocks.
    pub fn set_block_head(
        &self,
        parent_number: u64,
        parent_hash: B256,
        recent_block_hashes: &[(u64, B256)],
    ) {
        let mut hdr = self.l1_header.write().unwrap_or_else(|e| e.into_inner());
        // Never allow a lagging older block request to roll L1 backwards and wipe current head cache.
        if hdr.parent_number > 0 && parent_number < hdr.parent_number {
            return;
        }
        if hdr.parent_hash != parent_hash {
            let new_epoch = self.l1_epoch.fetch_add(1, Ordering::SeqCst) + 1;
            self.l1_seeded_complete.store(false, Ordering::SeqCst);
            hdr.parent_hash = parent_hash;
            hdr.parent_number = parent_number;
            hdr.epoch = new_epoch;
            hdr.block_hashes.clear();
            // Drop tip_delta if it does not match the new head
            if hdr
                .tip_delta
                .as_ref()
                .map_or(false, |td| td.head_block_hash != parent_hash)
            {
                hdr.tip_delta = None;
            }
            for shard_slot in &self.l1_shards {
                let mut shard = shard_slot.0.write().unwrap_or_else(|e| e.into_inner());
                shard.accounts.clear();
                shard.storages.clear();
                shard.parent_hash = parent_hash;
                shard.epoch = new_epoch;
                shard.seeded_complete = false;
            }
            self.drop_block_read_cache_if_mismatch(parent_hash);
            self.metrics.l1_invalidations.fetch_add(1, Ordering::Relaxed);
        }
        hdr.block_hashes.insert(parent_number, parent_hash);
        for &(bn, bh) in recent_block_hashes {
            hdr.block_hashes.insert(bn, bh);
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
        let mut hdr = self.l1_header.write().unwrap_or_else(|e| e.into_inner());
        let new_epoch = self.l1_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        self.l1_seeded_complete.store(false, Ordering::SeqCst);
        let head_hash = overlay.head_block_hash;
        hdr.parent_hash = head_hash;
        hdr.parent_number = overlay.head_block_number;
        hdr.epoch = new_epoch;
        for (&bn, &bh) in &overlay.block_hashes {
            hdr.block_hashes.insert(bn, bh);
        }
        hdr.tip_delta = Some(Arc::new(overlay));
        for shard_slot in &self.l1_shards {
            let mut shard = shard_slot.0.write().unwrap_or_else(|e| e.into_inner());
            shard.accounts.clear();
            shard.storages.clear();
            shard.parent_hash = head_hash;
            shard.epoch = new_epoch;
            shard.seeded_complete = false;
        }
        self.drop_block_read_cache_if_mismatch(B256::ZERO);
        self.metrics.l1_invalidations.fetch_add(1, Ordering::Relaxed);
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
            let global_bc = global_immutable_bytecode_cache();
            for (h, bc) in bytecodes {
                global_bc.insert(h, bc);
            }
        }
        let mut acc_by_shard: [Vec<(Address, Option<AccountInfo>)>; L1_NUM_SHARDS] =
            std::array::from_fn(|_| Vec::new());
        for (addr, info) in accounts {
            acc_by_shard[account_shard_idx(addr)].push((addr, info));
        }
        let mut sto_by_shard: [Vec<((Address, U256), U256)>; L1_NUM_SHARDS] =
            std::array::from_fn(|_| Vec::new());
        for (k, v) in storages {
            sto_by_shard[storage_shard_idx(k.0, k.1)].push((k, v));
        }

        let mut hdr = self.l1_header.write().unwrap_or_else(|e| e.into_inner());
        let reset_shards = hdr.parent_hash != parent_hash;
        let epoch = if reset_shards {
            let new_epoch = self.l1_epoch.fetch_add(1, Ordering::SeqCst) + 1;
            hdr.parent_hash = parent_hash;
            hdr.parent_number = parent_number;
            hdr.epoch = new_epoch;
            hdr.block_hashes.clear();
            hdr.tip_delta = None;
            self.metrics.l1_invalidations.fetch_add(1, Ordering::Relaxed);
            new_epoch
        } else {
            hdr.epoch
        };
        self.l1_seeded_complete.store(true, Ordering::SeqCst);
        hdr.block_hashes.insert(parent_number, parent_hash);
        for &(bn, bh) in block_hashes {
            hdr.block_hashes.insert(bn, bh);
        }
        for shard_idx in 0..L1_NUM_SHARDS {
            let mut shard = self.l1_shards[shard_idx]
                .0
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if reset_shards {
                shard.accounts.clear();
                shard.storages.clear();
            }
            shard.parent_hash = parent_hash;
            shard.epoch = epoch;
            shard.seeded_complete = true;
            for (addr, info) in std::mem::take(&mut acc_by_shard[shard_idx]) {
                shard.accounts.insert(addr, info);
            }
            for (k, v) in std::mem::take(&mut sto_by_shard[shard_idx]) {
                shard.storages.insert(k, v);
            }
        }
    }

    /// Initialize (or reset) an incremental memory-only block state for demand-fetch miss-learning
    /// on `parent_hash`. Subsequent missing account/code/storage/block-hash reads through
    /// [`StateDb::strict_seeded_view`] fail closed with [`StateDbError::MissingSeededState`] /
    /// [`StateDbError::MissingBlockHash`] until seeded via [`StateDb::insert_memory_account`],
    /// [`StateDb::insert_memory_storage`], [`StateDb::insert_memory_block_hash`], or
    /// [`StateDb::merge_memory_state_batch`].
    pub fn init_memory_block_state(
        &self,
        parent_number: u64,
        parent_hash: B256,
        block_hashes: &[(u64, B256)],
    ) {
        let mut hdr = self.l1_header.write().unwrap_or_else(|e| e.into_inner());
        let new_epoch = self.l1_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        hdr.parent_hash = parent_hash;
        hdr.parent_number = parent_number;
        hdr.epoch = new_epoch;
        hdr.block_hashes.clear();
        hdr.tip_delta = None;
        hdr.block_hashes.insert(parent_number, parent_hash);
        for &(bn, bh) in block_hashes {
            hdr.block_hashes.insert(bn, bh);
        }
        self.l1_seeded_complete.store(true, Ordering::SeqCst);
        for shard_slot in &self.l1_shards {
            let mut shard = shard_slot.0.write().unwrap_or_else(|e| e.into_inner());
            shard.accounts.clear();
            shard.storages.clear();
            shard.parent_hash = parent_hash;
            shard.epoch = new_epoch;
            shard.seeded_complete = true;
        }
        self.metrics.l1_invalidations.fetch_add(1, Ordering::Relaxed);
    }

    /// Incrementally insert a demand-fetched account (and optional bytecode) into the seeded L1
    /// state for `parent_hash`. Passing `account = None` explicitly marks `address` as non-existent
    /// so subsequent strict reads return `Ok(None)` instead of missing again.
    pub fn insert_memory_account(
        &self,
        parent_hash: B256,
        address: Address,
        account: Option<AccountInfo>,
        bytecode: Option<Bytecode>,
    ) -> Result<(), StateDbError> {
        if let Some(bc) = bytecode {
            let computed = bc.hash_slow();
            let global_bc = global_immutable_bytecode_cache();
            if let Some(ref info) = account {
                if info.code_hash != KECCAK_EMPTY
                    && info.code_hash != B256::ZERO
                    && info.code_hash != computed
                {
                    global_bc.insert(info.code_hash, bc.clone());
                }
            }
            global_bc.insert(computed, bc);
        }
        let mut shard = self.l1_shards[account_shard_idx(address)]
            .0
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if !shard.seeded_complete || shard.parent_hash != parent_hash {
            return Err(StateDbError::StaleTip {
                requested_hash: parent_hash,
                mdbx_persisted_block: 0,
                tip_delta_head: Some(shard.parent_hash),
            });
        }
        shard.accounts.insert(address, account);
        Ok(())
    }

    /// Incrementally insert a demand-fetched storage slot value into the seeded L1 state for `parent_hash`.
    pub fn insert_memory_storage(
        &self,
        parent_hash: B256,
        address: Address,
        slot: U256,
        value: U256,
    ) -> Result<(), StateDbError> {
        let mut shard = self.l1_shards[storage_shard_idx(address, slot)]
            .0
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if !shard.seeded_complete || shard.parent_hash != parent_hash {
            return Err(StateDbError::StaleTip {
                requested_hash: parent_hash,
                mdbx_persisted_block: 0,
                tip_delta_head: Some(shard.parent_hash),
            });
        }
        shard.storages.insert((address, slot), value);
        Ok(())
    }

    /// Incrementally insert a demand-fetched block hash into the seeded L1 state for `parent_hash`.
    pub fn insert_memory_block_hash(
        &self,
        parent_hash: B256,
        number: u64,
        hash: B256,
    ) -> Result<(), StateDbError> {
        let mut hdr = self.l1_header.write().unwrap_or_else(|e| e.into_inner());
        if !self.l1_seeded_complete.load(Ordering::Acquire) || hdr.parent_hash != parent_hash {
            return Err(StateDbError::StaleTip {
                requested_hash: parent_hash,
                mdbx_persisted_block: 0,
                tip_delta_head: Some(hdr.parent_hash),
            });
        }
        hdr.block_hashes.insert(number, hash);
        Ok(())
    }

    /// Batch-merge demand-fetched accounts, bytecodes, storage slots, and block hashes into the
    /// seeded L1 state for `parent_hash` with minimal lock acquisition.
    pub fn merge_memory_state_batch(
        &self,
        parent_hash: B256,
        accounts: impl IntoIterator<Item = (Address, Option<AccountInfo>, Option<Bytecode>)>,
        storages: impl IntoIterator<Item = ((Address, U256), U256)>,
        block_hashes: &[(u64, B256)],
    ) -> Result<(), StateDbError> {
        let mut acc_by_shard: [Vec<(Address, Option<AccountInfo>)>; L1_NUM_SHARDS] =
            std::array::from_fn(|_| Vec::new());
        let mut codes_to_cache: Vec<(B256, Bytecode)> = Vec::new();
        for (addr, info, bc_opt) in accounts {
            if let Some(bc) = bc_opt {
                let computed = bc.hash_slow();
                if let Some(ref acct) = info {
                    if acct.code_hash != KECCAK_EMPTY
                        && acct.code_hash != B256::ZERO
                        && acct.code_hash != computed
                    {
                        codes_to_cache.push((acct.code_hash, bc.clone()));
                    }
                }
                codes_to_cache.push((computed, bc));
            }
            acc_by_shard[account_shard_idx(addr)].push((addr, info));
        }

        let mut sto_by_shard: [Vec<((Address, U256), U256)>; L1_NUM_SHARDS] =
            std::array::from_fn(|_| Vec::new());
        for (k, v) in storages {
            sto_by_shard[storage_shard_idx(k.0, k.1)].push((k, v));
        }

        if !codes_to_cache.is_empty() {
            let global_bc = global_immutable_bytecode_cache();
            for (h, bc) in codes_to_cache {
                global_bc.insert(h, bc);
            }
        }

        if !block_hashes.is_empty() {
            let mut hdr = self.l1_header.write().unwrap_or_else(|e| e.into_inner());
            if !self.l1_seeded_complete.load(Ordering::Acquire) || hdr.parent_hash != parent_hash {
                return Err(StateDbError::StaleTip {
                    requested_hash: parent_hash,
                    mdbx_persisted_block: 0,
                    tip_delta_head: Some(hdr.parent_hash),
                });
            }
            for &(bn, bh) in block_hashes {
                hdr.block_hashes.insert(bn, bh);
            }
        }

        for shard_idx in 0..L1_NUM_SHARDS {
            if acc_by_shard[shard_idx].is_empty() && sto_by_shard[shard_idx].is_empty() {
                continue;
            }
            let mut shard = self.l1_shards[shard_idx]
                .0
                .write()
                .unwrap_or_else(|e| e.into_inner());
            if !shard.seeded_complete || shard.parent_hash != parent_hash {
                return Err(StateDbError::StaleTip {
                    requested_hash: parent_hash,
                    mdbx_persisted_block: 0,
                    tip_delta_head: Some(shard.parent_hash),
                });
            }
            for (addr, info) in std::mem::take(&mut acc_by_shard[shard_idx]) {
                shard.accounts.insert(addr, info);
            }
            for (k, v) in std::mem::take(&mut sto_by_shard[shard_idx]) {
                shard.storages.insert(k, v);
            }
        }
        Ok(())
    }

    /// Build a strict demand-fetch `DatabaseRef` view locked to `parent_hash` and `l0`.
    /// Any read of an unseeded account, bytecode, storage slot, or block hash fails closed with
    /// [`StateDbError::MissingSeededState`] / [`StateDbError::MissingBlockHash`].
    pub fn strict_seeded_view<'a>(
        &'a self,
        parent_hash: B256,
        l0: &'a L0Overlay,
    ) -> Result<StrictSeededStateDbView<'a>, StateDbError> {
        let hdr = self.l1_header.read().unwrap_or_else(|e| e.into_inner());
        if !self.l1_seeded_complete.load(Ordering::Acquire) || hdr.parent_hash != parent_hash {
            return Err(StateDbError::StaleTip {
                requested_hash: parent_hash,
                mdbx_persisted_block: 0,
                tip_delta_head: Some(hdr.parent_hash),
            });
        }
        Ok(StrictSeededStateDbView {
            db: self,
            l0,
            parent_hash,
        })
    }

    fn read_strict_seeded_account(
        &self,
        parent_hash: B256,
        address: Address,
    ) -> Result<Option<AccountInfo>, StateDbError> {
        let shard = self.l1_shards[account_shard_idx(address)]
            .0
            .read()
            .unwrap_or_else(|e| e.into_inner());
        if !shard.seeded_complete || shard.parent_hash != parent_hash {
            return Err(StateDbError::ConcurrentMutation(
                "seeded L1 parent_hash changed during strict demand-fetch account lookup".into(),
            ));
        }
        if let Some(acct) = shard.accounts.get(&address) {
            self.metrics.inc_l1_hit();
            return Ok(acct.clone());
        }
        Err(StateDbError::MissingSeededState {
            kind: "account",
            address: Some(address),
            slot: None,
        })
    }

    fn read_strict_seeded_storage(
        &self,
        parent_hash: B256,
        address: Address,
        slot: U256,
    ) -> Result<U256, StateDbError> {
        let shard = self.l1_shards[storage_shard_idx(address, slot)]
            .0
            .read()
            .unwrap_or_else(|e| e.into_inner());
        if !shard.seeded_complete || shard.parent_hash != parent_hash {
            return Err(StateDbError::ConcurrentMutation(
                "seeded L1 parent_hash changed during strict demand-fetch storage lookup".into(),
            ));
        }
        if let Some(&val) = shard.storages.get(&(address, slot)) {
            self.metrics.inc_l1_hit();
            return Ok(val);
        }
        Err(StateDbError::MissingSeededState {
            kind: "storage",
            address: Some(address),
            slot: Some(slot),
        })
    }

    fn read_strict_seeded_code_by_hash(&self, code_hash: B256) -> Result<Bytecode, StateDbError> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Bytecode::default());
        }
        if let Some(code) = global_immutable_bytecode_cache().get(code_hash) {
            self.metrics.inc_l1_hit();
            return Ok(code);
        }
        Err(StateDbError::MissingSeededState {
            kind: "code",
            address: None,
            slot: Some(U256::from_be_bytes(code_hash.0)),
        })
    }

    fn read_strict_seeded_block_hash(
        &self,
        parent_hash: B256,
        number: u64,
    ) -> Result<B256, StateDbError> {
        let hdr = self.l1_header.read().unwrap_or_else(|e| e.into_inner());
        if !self.l1_seeded_complete.load(Ordering::Acquire) || hdr.parent_hash != parent_hash {
            return Err(StateDbError::ConcurrentMutation(
                "seeded L1 parent_hash changed during strict demand-fetch block_hash lookup".into(),
            ));
        }
        if let Some(&h) = hdr.block_hashes.get(&number) {
            self.metrics.inc_l1_hit();
            return Ok(h);
        }
        Err(StateDbError::MissingBlockHash(number))
    }

    /// Cache an immutable bytecode by its hash (content-addressed, safe across blocks).
    pub fn cache_bytecode(&self, code: Bytecode) -> B256 {
        let h = code.hash_slow();
        self.cache_bytecode_with_hash(h, code);
        h
    }

    /// Cache an immutable bytecode with an already-computed `code_hash` (avoids redundant `hash_slow`).
    /// Unified directly onto the process-wide 64-shard [`ImmutableBytecodeCache`] (`Dedup #6`).
    pub fn cache_bytecode_with_hash(&self, hash: B256, code: Bytecode) {
        global_immutable_bytecode_cache().insert(hash, code);
    }

    /// O(1) lookup of whether `code_hash` in the process-wide [`ImmutableBytecodeCache`]
    /// contains an executable `PREVRANDAO` (`0x44`) or `GASPRICE` (`0x3a`) opcode (`C13-1`).
    #[inline]
    pub fn code_hash_has_env_sensitive_opcode(&self, code_hash: &B256) -> Option<bool> {
        global_immutable_bytecode_cache().get_env_sensitive(code_hash)
    }

    fn try_resolve_historical_unwind(
        &self,
        mdbx: &MdbxReader,
        status: &MdbxTipStatus,
        requested_hash: B256,
    ) -> Result<Option<Arc<UnwindOverlay>>, StateDbError> {
        // 1. O(1) fast path: check composed overlay cache under read lock
        {
            let chain = self.unwind_chain.read().unwrap_or_else(|e| e.into_inner());
            if let Some(ov) = chain.composed_cache.get(&(requested_hash, status.meta_txnid)) {
                return Ok(Some(Arc::clone(ov)));
            }
            if chain.by_hash.is_empty() {
                return Ok(None);
            }
        }

        // 2. Verify requested_hash is a canonical historical block < persisted_block (depth <= 64)
        let mut requested_block_opt =
            mdbx.block_number_by_hash_at_txnid(requested_hash, Some(status.meta_txnid))?;
        if requested_block_opt.is_none() {
            // V1 MDBX fallback: if HeaderNumbers is absent, check candidate parent from unwind chain
            // and verify strictly against CanonicalHeaders[cand_bn] == requested_hash!
            let cand_bns: Vec<u64> = {
                let chain = self.unwind_chain.read().unwrap_or_else(|e| e.into_inner());
                chain
                    .by_hash
                    .values()
                    .filter(|u| u.parent_hash == requested_hash && u.block_number > 0)
                    .map(|u| u.block_number - 1)
                    .collect()
            };
            for cand_bn in cand_bns {
                if mdbx.canonical_header_hash_at_txnid(cand_bn, Some(status.meta_txnid))?
                    == Some(requested_hash)
                {
                    requested_block_opt = Some(cand_bn);
                    break;
                }
            }
        }
        let Some(requested_block) = requested_block_opt else {
            return Ok(None);
        };
        if requested_block >= status.persisted_block {
            return Ok(None);
        }
        let depth = status.persisted_block - requested_block;
        if depth > MAX_HISTORICAL_UNWIND_BLOCKS as u64 {
            return Ok(None);
        }
        // If CanonicalHeaders contains requested_block, verify canonical hash agreement too!
        if let Some(canon_req) =
            mdbx.canonical_header_hash_at_txnid(requested_block, Some(status.meta_txnid))?
        {
            if canon_req != requested_hash {
                return Ok(None);
            }
        }

        // 3. Resolve canonical persisted tip hash at `status.persisted_block`
        let tip_hash = if let Some(h) = status.tip_block_hash {
            h
        } else if let Some(h) =
            mdbx.canonical_header_hash_at_txnid(status.persisted_block, Some(status.meta_txnid))?
        {
            h
        } else {
            // Reth 2.12.1 static-file headers (CanonicalHeaders empty, HeaderNumbers populated):
            // find unwind entry at persisted_block and prove canonical via verify_hash_matches_tip!
            let tip_candidates: Vec<B256> = {
                let chain = self.unwind_chain.read().unwrap_or_else(|e| e.into_inner());
                chain
                    .by_hash
                    .values()
                    .filter(|u| u.block_number == status.persisted_block)
                    .map(|u| u.block_hash)
                    .collect()
            };
            let mut matched = None;
            for cand in tip_candidates {
                if mdbx.verify_hash_matches_tip(status, cand)? {
                    matched = Some(cand);
                    break;
                }
            }
            let Some(h) = matched else {
                return Ok(None);
            };
            h
        };

        // 4. Walk HistoricalUnwindChain backward from tip_hash -> requested_hash verifying strict
        //    hash linkage & contiguous block numbers at EVERY single step, then compose oldest-wins!
        let overlay = {
            let chain = self.unwind_chain.read().unwrap_or_else(|e| e.into_inner());
            if let Some(ov) = chain.composed_cache.get(&(requested_hash, status.meta_txnid)) {
                return Ok(Some(Arc::clone(ov)));
            }
            let mut blocks_desc: Vec<B256> = Vec::with_capacity(depth as usize);
            let mut cur_hash = tip_hash;
            let mut cur_bn = status.persisted_block;
            while cur_bn > requested_block {
                let Some(entry) = chain.by_hash.get(&cur_hash) else {
                    return Ok(None);
                };
                if entry.block_number != cur_bn || entry.block_hash != cur_hash {
                    return Ok(None);
                }
                blocks_desc.push(cur_hash);
                cur_hash = entry.parent_hash;
                cur_bn -= 1;
            }
            if cur_hash != requested_hash {
                return Ok(None);
            }

            let mut accounts: HashMap<Address, PreAccountPatch> = HashMap::new();
            let mut storages: HashMap<(Address, U256), U256> = HashMap::new();
            let mut bytecodes: HashMap<B256, Bytecode> = HashMap::new();
            let mut block_hashes: HashMap<u64, B256> = HashMap::new();
            block_hashes.insert(requested_block, requested_hash);

            // Iterate oldest-to-newest `(requested_block + 1)..=mdbx_persisted_block`: oldest wins!
            for bh in blocks_desc.iter().rev() {
                let blk = &chain.by_hash[bh];
                for (&addr, patch) in &blk.pre_accounts {
                    accounts
                        .entry(addr)
                        .and_modify(|existing| existing.merge_newer(patch))
                        .or_insert_with(|| patch.clone());
                }
                for (&k, &v) in &blk.pre_storages {
                    storages.entry(k).or_insert(v);
                }
                for (&ch, bc) in &blk.pre_bytecodes {
                    bytecodes.entry(ch).or_insert_with(|| bc.clone());
                }
            }

            Arc::new(UnwindOverlay {
                target_block_number: requested_block,
                target_block_hash: requested_hash,
                mdbx_tip_block_number: status.persisted_block,
                mdbx_tip_block_hash: tip_hash,
                accounts,
                storages,
                bytecodes,
                block_hashes,
            })
        };

        // 5. Cache composed overlay under `(requested_hash, meta_txnid)` for O(1) reuse
        {
            let mut chain = self.unwind_chain.write().unwrap_or_else(|e| e.into_inner());
            if chain.composed_cache.len() >= 16 {
                chain.composed_cache.clear();
            }
            chain
                .composed_cache
                .insert((requested_hash, status.meta_txnid), Arc::clone(&overlay));
        }
        Ok(Some(overlay))
    }

    /// Verify tip coherence and return a `VerifiedReadMode` for `parent_hash`.
    ///
    /// **FAIL-CLOSED GUARANTEE**:
    /// - Rejects active Reth state masking (`StateMaskingActive`).
    /// - Rejects any `parent_hash` that matches neither `mdbx_tip`, nor a verified `TipDeltaOverlay`,
    ///   nor a hash-verified contiguous `HistoricalUnwindChain` (depth <= 64)
    ///   (unless `parent_hash` has an explicitly seeded complete L1 snapshot).
    pub fn verify_tip_for_parent(&self, parent_hash: B256) -> Result<VerifiedReadMode, StateDbError> {
        // 0. Native offline SQLite backend (`C12.1`): when attached (and no MDBX is active),
        //    resolve `parent_hash` in O(1) via pre-indexed `hash_to_block` and fail closed with
        //    `StateDbError::StaleTip` if `parent_hash` is absent (ZERO silent fallback!).
        if self.mdbx.is_none() {
            if let Some(ref backend) = self.offline_sqlite {
                if let Some(&block_number) = backend.hash_to_block.get(&parent_hash) {
                    if parent_hash != B256::ZERO {
                        let _ = self.get_or_rotate_block_read_cache(parent_hash, block_number);
                        return Ok(VerifiedReadMode::OfflineSqlite {
                            block_number,
                            block_hash: parent_hash,
                        });
                    }
                }
                self.metrics.stale_tip_rejects.fetch_add(1, Ordering::Relaxed);
                return Err(StateDbError::StaleTip {
                    requested_hash: parent_hash,
                    mdbx_persisted_block: backend.fixture.base_block(),
                    tip_delta_head: None,
                });
            }
        }

        // 1. Check if L1 holds a verified complete block seed for this exact parent_hash
        {
            let hdr = self.l1_header.read().unwrap_or_else(|e| e.into_inner());
            if self.l1_seeded_complete.load(Ordering::Acquire) && hdr.parent_hash == parent_hash {
                return Ok(VerifiedReadMode::VerifiedSeedOnly);
            }
        }

        // 2. Otherwise MDBX must be present, unmasked, and matched directly, via TipDelta, or via HistoricalUnwind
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
            // Proactively rotate/drop any stale BlockReadCache on block change or same-height reorg!
            let _ = self.get_or_rotate_block_read_cache(parent_hash, status.meta_txnid);
            return Ok(VerifiedReadMode::DirectMdbxTip {
                mdbx_persisted_block: status.persisted_block,
                meta_txnid: status.meta_txnid,
            });
        }

        // 2b. Verified Tip-Delta match (MDBX unmasked at N-k, verified Arc<TipDeltaOverlay> bridges N-k -> N)
        let tip_delta_head = {
            let hdr = self.l1_header.read().unwrap_or_else(|e| e.into_inner());
            if let Some(ref td) = hdr.tip_delta {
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

        // 2c. Hash-verified HistoricalUnwindChain (requested_block < mdbx_persisted_block, depth <= 64)
        if status.persisted_block > 0 {
            if let Some(overlay) =
                self.try_resolve_historical_unwind(mdbx, &status, parent_hash)?
            {
                return Ok(VerifiedReadMode::MdbxWithUnwind {
                    mdbx_persisted_block: status.persisted_block,
                    meta_txnid: status.meta_txnid,
                    layout: mdbx.layout(),
                    overlay,
                });
            }
        }

        // 3. Mismatch -> FAIL CLOSED!
        self.metrics.stale_tip_rejects.fetch_add(1, Ordering::Relaxed);
        Err(StateDbError::StaleTip {
            requested_hash: parent_hash,
            mdbx_persisted_block: status.persisted_block,
            tip_delta_head,
        })
    }

    /// Release-mode identity check validating that `cache` is strictly bound to THIS `StateDb`
    /// instance, non-zero `parent_hash`, and exact `meta_txnid` (or `block_number` for native
    /// offline SQLite) (`C12.0` + `C12.1`).
    #[inline]
    fn is_block_cache_bound(
        &self,
        parent_hash: B256,
        mode: &VerifiedReadMode,
        cache: &BlockReadCache,
    ) -> bool {
        if parent_hash == B256::ZERO {
            return false;
        }
        match mode {
            VerifiedReadMode::DirectMdbxTip { meta_txnid, .. } => {
                cache.db_instance_id() == self.db_instance_id
                    && cache.block_hash() == parent_hash
                    && cache.meta_txnid() == *meta_txnid
            }
            VerifiedReadMode::OfflineSqlite {
                block_number,
                block_hash,
            } => {
                *block_hash == parent_hash
                    && cache.db_instance_id() == self.db_instance_id
                    && cache.block_hash() == parent_hash
                    && cache.meta_txnid() == *block_number
            }
            VerifiedReadMode::MdbxPlusTipDelta { .. }
            | VerifiedReadMode::MdbxWithUnwind { .. }
            | VerifiedReadMode::VerifiedSeedOnly => false,
        }
    }

    /// Release-mode identity check validating that `batch_tx` belongs to THIS `StateDb` instance
    /// and matches `mode`'s pinned `meta_txnid` (`C12.0`).
    #[inline]
    fn check_batch_tx_binding(
        &self,
        mode: &VerifiedReadMode,
        batch_tx: &MdbxBatchTx<'_>,
    ) -> Result<(), BatchTxMismatch> {
        if batch_tx.db_instance_id() != self.db_instance_id {
            return Err(BatchTxMismatch::DbInstanceId {
                expected: self.db_instance_id,
                observed: batch_tx.db_instance_id(),
            });
        }
        match mode.pinned_txnid() {
            Some(expected_txnid) if batch_tx.meta_txnid() == expected_txnid => Ok(()),
            Some(expected_txnid) => Err(BatchTxMismatch::MetaTxnid {
                expected: expected_txnid,
                observed: batch_tx.meta_txnid(),
            }),
            None => Err(BatchTxMismatch::UnexpectedForMode {
                observed: batch_tx.meta_txnid(),
            }),
        }
    }

    /// Unified bound constructor for every `StateDbView`, enforcing Release-mode validation of
    /// `(db_instance_id, meta_txnid, block_hash)` on both `block_cache` and `batch_tx` (`C12.0`).
    #[inline]
    fn build_bound_view<'a>(
        &'a self,
        parent_hash: B256,
        mode: VerifiedReadMode,
        l0: &'a L0Overlay,
        batch_tx: Option<&'a MdbxBatchTx<'a>>,
        block_cache: Option<Arc<BlockReadCache>>,
    ) -> StateDbView<'a> {
        let validated_cache =
            block_cache.filter(|c| self.is_block_cache_bound(parent_hash, &mode, c));
        let batch_tx_mismatch =
            batch_tx.and_then(|tx| self.check_batch_tx_binding(&mode, tx).err());
        let validated_tx = if batch_tx_mismatch.is_none() {
            batch_tx
        } else {
            None
        };
        StateDbView {
            db: self,
            l0,
            parent_hash,
            mode,
            batch_tx: validated_tx,
            batch_tx_mismatch,
            block_cache: validated_cache,
        }
    }

    /// Build a zero-overhead REVM `DatabaseRef` view locked to `parent_hash` and `l0`.
    pub fn view<'a>(
        &'a self,
        parent_hash: B256,
        l0: &'a L0Overlay,
    ) -> Result<StateDbView<'a>, StateDbError> {
        let mode = self.verify_tip_for_parent(parent_hash)?;
        let block_cache = self.block_cache_for_mode(parent_hash, &mode);
        Ok(self.build_bound_view(parent_hash, mode, l0, None, block_cache))
    }

    /// Build a `StateDbView` pinned to the latest live persisted Reth MDBX tip `meta_txnid`
    /// (enforcing `MdbxThreadPolicy::StrictPoolOnly` and `!state_masking_active`).
    ///
    /// Intended strictly for multi-second initial cold-start L0 pricing (`--fresh-prices`) across
    /// ~178k edges so a 12-second Ethereum slot rollover mid-scan does not fail with `StaleTip`.
    /// Per-block pricing and hot-path R2/R3a MUST ALWAYS use [`Self::view`] pinned to exact `parent_hash`.
    pub fn view_latest_persisted_mdbx_tip<'a>(
        &'a self,
        l0: &'a L0Overlay,
    ) -> Result<StateDbView<'a>, StateDbError> {
        let mdbx = self
            .mdbx
            .as_ref()
            .ok_or_else(|| StateDbError::MdbxUnavailable("no mdbx backend".into()))?;
        let status = mdbx.inspect_tip()?;
        if status.state_masking_active {
            return Err(StateDbError::StateMaskingActive {
                finish_block: status.persisted_block,
                unmasked_block: status.unmasked_block,
            });
        }
        if status.persisted_block == 0 {
            return Err(StateDbError::MdbxUnavailable(
                "mdbx persisted_block == 0".into(),
            ));
        }
        let parent_hash = status.tip_block_hash.unwrap_or(B256::ZERO);
        let mode = VerifiedReadMode::DirectMdbxTip {
            mdbx_persisted_block: status.persisted_block,
            meta_txnid: status.meta_txnid,
        };
        let block_cache = self.block_cache_for_mode(parent_hash, &mode);
        Ok(self.build_bound_view(parent_hash, mode, l0, None, block_cache))
    }

    /// Verify `parent_hash` ONCE and open a short-lived per-worker scoped [`MdbxBatchTx`] pinned
    /// to the verified `meta_txnid` (`C11`), usable by `LiveMdbxStateBackend::quote_single_leg_botvm`
    /// and batch pricing workers to eliminate per-SLOAD MDBX RO txn open/close overhead.
    pub fn open_verified_batch_tx_for_parent(
        &self,
        parent_hash: B256,
    ) -> Result<(VerifiedReadMode, Option<MdbxBatchTx<'_>>), StateDbError> {
        let mode = self.verify_tip_for_parent(parent_hash)?;
        let batch_tx = self.open_batch_tx(&mode)?;
        Ok((mode, batch_tx))
    }

    /// Open a short-lived per-worker scoped [`MdbxBatchTx`] pinned to the latest persisted Reth
    /// MDBX tip (for cold-start tip-following L0 pricing, enforcing `!state_masking_active`).
    pub fn open_verified_batch_tx_for_latest_tip(
        &self,
    ) -> Result<(B256, VerifiedReadMode, Option<MdbxBatchTx<'_>>), StateDbError> {
        let mdbx = self
            .mdbx
            .as_ref()
            .ok_or_else(|| StateDbError::MdbxUnavailable("no mdbx backend".into()))?;
        let status = mdbx.inspect_tip()?;
        if status.state_masking_active {
            return Err(StateDbError::StateMaskingActive {
                finish_block: status.persisted_block,
                unmasked_block: status.unmasked_block,
            });
        }
        if status.persisted_block == 0 {
            return Err(StateDbError::MdbxUnavailable(
                "mdbx persisted_block == 0".into(),
            ));
        }
        let parent_hash = status.tip_block_hash.unwrap_or(B256::ZERO);
        let mode = VerifiedReadMode::DirectMdbxTip {
            mdbx_persisted_block: status.persisted_block,
            meta_txnid: status.meta_txnid,
        };
        let batch_tx = self.open_batch_tx(&mode)?;
        Ok((parent_hash, mode, batch_tx))
    }

    /// Resolves the block-scoped `Arc<BlockReadCache>` ONCE per batch/session so hot loops
    /// can pass it into [`Self::view_with_verified_mode_tx_and_cache`] without re-acquiring
    /// `self.block_read_cache.read()` on every probe (`C11`).
    #[inline]
    pub fn block_cache_for_verified_mode(
        &self,
        parent_hash: B256,
        mode: &VerifiedReadMode,
    ) -> Option<Arc<BlockReadCache>> {
        self.block_cache_for_mode(parent_hash, mode)
    }

    /// Build a view with an already-verified mode (used by parallel rayon workers in the same batch).
    #[inline]
    pub fn view_with_verified_mode<'a>(
        &'a self,
        parent_hash: B256,
        mode: VerifiedReadMode,
        l0: &'a L0Overlay,
    ) -> StateDbView<'a> {
        self.view_with_verified_mode_and_tx(parent_hash, mode, l0, None)
    }

    /// Build a view with an already-verified mode and an optional per-thread scoped `MdbxBatchTx`.
    #[inline]
    pub fn view_with_verified_mode_and_tx<'a>(
        &'a self,
        parent_hash: B256,
        mode: VerifiedReadMode,
        l0: &'a L0Overlay,
        batch_tx: Option<&'a MdbxBatchTx<'a>>,
    ) -> StateDbView<'a> {
        let block_cache = self.block_cache_for_mode(parent_hash, &mode);
        self.view_with_verified_mode_tx_and_cache(parent_hash, mode, l0, batch_tx, block_cache)
    }

    /// Worker helper building a `StateDbView` from `(mode, batch_tx)` opened by
    /// [`Self::open_verified_batch_tx_for_parent`] (`C11`).
    #[inline]
    pub fn view_with_batch_tx<'a>(
        &'a self,
        parent_hash: B256,
        mode: &VerifiedReadMode,
        l0: &'a L0Overlay,
        batch_tx: Option<&'a MdbxBatchTx<'a>>,
    ) -> StateDbView<'a> {
        let block_cache = self.block_cache_for_mode(parent_hash, mode);
        self.view_with_verified_mode_tx_and_cache(
            parent_hash,
            mode.clone(),
            l0,
            batch_tx,
            block_cache,
        )
    }

    /// Build a view reusing an already-hoisted `Option<Arc<BlockReadCache>>` (zero `RwLock` on hot path).
    #[inline]
    pub fn view_with_verified_mode_tx_and_cache<'a>(
        &'a self,
        parent_hash: B256,
        mode: VerifiedReadMode,
        l0: &'a L0Overlay,
        batch_tx: Option<&'a MdbxBatchTx<'a>>,
        block_cache: Option<Arc<BlockReadCache>>,
    ) -> StateDbView<'a> {
        self.build_bound_view(parent_hash, mode, l0, batch_tx, block_cache)
    }

    #[inline]
    fn read_mdbx_account_direct(
        &self,
        mode: &VerifiedReadMode,
        address: Address,
        batch_tx: Option<&MdbxBatchTx<'_>>,
    ) -> Result<Option<AccountInfo>, StateDbError> {
        if let Some(tx) = batch_tx {
            if let Err(mismatch) = self.check_batch_tx_binding(mode, tx) {
                return Err(mismatch.into_error());
            }
            self.metrics.inc_l2_mdbx_read();
            return Ok(tx.read_account(address)?.map(|a| a.to_account_info()));
        }
        self.metrics.inc_l2_mdbx_read();
        let mdbx = self
            .mdbx
            .as_ref()
            .ok_or_else(|| StateDbError::MdbxUnavailable("no mdbx backend".into()))?;
        Ok(mdbx
            .read_account_at_txnid(address, mode.pinned_txnid())?
            .map(|a| a.to_account_info()))
    }

    #[inline]
    fn read_mdbx_storage_direct(
        &self,
        mode: &VerifiedReadMode,
        address: Address,
        slot: U256,
        batch_tx: Option<&MdbxBatchTx<'_>>,
    ) -> Result<U256, StateDbError> {
        if let Some(tx) = batch_tx {
            if let Err(mismatch) = self.check_batch_tx_binding(mode, tx) {
                return Err(mismatch.into_error());
            }
            self.metrics.inc_l2_mdbx_read();
            return tx.read_storage(address, slot);
        }
        self.metrics.inc_l2_mdbx_read();
        let mdbx = self
            .mdbx
            .as_ref()
            .ok_or_else(|| StateDbError::MdbxUnavailable("no mdbx backend".into()))?;
        mdbx.read_storage_at_txnid(address, slot, mode.pinned_txnid())
    }

    #[inline]
    fn block_number_for_recording(&self, parent_hash: B256, mode: &VerifiedReadMode) -> Option<u64> {
        match mode {
            VerifiedReadMode::DirectMdbxTip {
                mdbx_persisted_block,
                ..
            } => Some(*mdbx_persisted_block),
            VerifiedReadMode::OfflineSqlite { block_number, .. } => Some(*block_number),
            VerifiedReadMode::MdbxPlusTipDelta { overlay, .. } => Some(overlay.head_block_number),
            VerifiedReadMode::MdbxWithUnwind { overlay, .. } => Some(overlay.target_block_number),
            VerifiedReadMode::VerifiedSeedOnly => {
                let hdr = self.l1_header.read().unwrap_or_else(|e| e.into_inner());
                (hdr.parent_hash == parent_hash && hdr.parent_number > 0)
                    .then_some(hdr.parent_number)
            }
        }
    }

    fn read_offline_sqlite_account(
        &self,
        block_number: u64,
        address: Address,
    ) -> Result<Option<AccountInfo>, StateDbError> {
        let backend = self
            .offline_sqlite
            .as_ref()
            .ok_or_else(|| StateDbError::MdbxUnavailable("no offline sqlite backend".into()))?;
        self.metrics.inc_l2_mdbx_read();
        let acct_opt = backend
            .fixture
            .read_account_at_block(address, block_number)
            .map_err(|e| StateDbError::DecodeError(format!("offline sqlite account: {e}")))?;
        let Some(sa) = acct_opt else {
            return Ok(None);
        };
        if let Some(raw_code) = sa.code {
            if sa.code_hash != KECCAK_EMPTY && sa.code_hash != B256::ZERO {
                if global_immutable_bytecode_cache().get(sa.code_hash).is_none() {
                    let bc = if raw_code.is_empty() {
                        Bytecode::default()
                    } else {
                        Bytecode::new_raw_checked(Bytes::from(raw_code)).map_err(|e| {
                            StateDbError::DecodeError(format!(
                                "invalid offline sqlite bytecode for {address:#x}: {e}"
                            ))
                        })?
                    };
                    global_immutable_bytecode_cache().insert(sa.code_hash, bc);
                }
            }
        }
        Ok(Some(AccountInfo {
            balance: sa.balance,
            nonce: sa.nonce,
            code_hash: sa.code_hash,
            code: None,
            account_id: None,
        }))
    }

    fn read_offline_sqlite_storage(
        &self,
        block_number: u64,
        address: Address,
        slot: U256,
    ) -> Result<U256, StateDbError> {
        let backend = self
            .offline_sqlite
            .as_ref()
            .ok_or_else(|| StateDbError::MdbxUnavailable("no offline sqlite backend".into()))?;
        self.metrics.inc_l2_mdbx_read();
        backend
            .fixture
            .read_storage_at_block(address, slot, block_number)
            .map_err(|e| StateDbError::DecodeError(format!("offline sqlite storage: {e}")))
    }

    fn read_base_account(
        &self,
        parent_hash: B256,
        mode: &VerifiedReadMode,
        address: Address,
        batch_tx: Option<&MdbxBatchTx<'_>>,
        block_cache: Option<&BlockReadCache>,
    ) -> Result<Option<AccountInfo>, StateDbError> {
        // 0a. Native offline SQLite backend (`C12.1`): `BlockReadCache -> OfflineSqliteStateFixture`
        //     (strictly bound to `(db_instance_id, parent_hash, block_number)`, NEVER touches `l1_shards`!).
        if let VerifiedReadMode::OfflineSqlite {
            block_number,
            block_hash,
        } = mode
        {
            if *block_hash != parent_hash || parent_hash == B256::ZERO {
                return Err(StateDbError::ConcurrentMutation(
                    "OfflineSqlite mode block_hash does not match view parent_hash".into(),
                ));
            }
            let block_number = *block_number;
            if let Some(cache) = block_cache {
                if self.is_block_cache_bound(parent_hash, mode, cache) {
                    if let Some(acct) = cache.get_account(address) {
                        self.metrics.inc_l1_hit();
                        return Ok(acct);
                    }
                    let acct = self.read_offline_sqlite_account(block_number, address)?;
                    if let Some(rec) = self.read_recorder.get() {
                        rec.record_account(block_number, address, acct.as_ref());
                    }
                    cache.insert_account(address, acct.clone());
                    return Ok(acct);
                }
            }
            let acct = self.read_offline_sqlite_account(block_number, address)?;
            if let Some(rec) = self.read_recorder.get() {
                rec.record_account(block_number, address, acct.as_ref());
            }
            return Ok(acct);
        }

        // 0b. Fast path for immutable persisted `DirectMdbxTip`: 64-shard `BlockReadCache`
        //     (strictly validated in Release mode on `(db_instance_id, block_hash != ZERO, meta_txnid)`).
        if let Some(cache) = block_cache {
            if self.is_block_cache_bound(parent_hash, mode, cache) {
                if let Some(acct) = cache.get_account(address) {
                    self.metrics.inc_l1_hit();
                    return Ok(acct);
                }
                let acct = self.read_mdbx_account_direct(mode, address, batch_tx)?;
                if let Some(rec) = self.read_recorder.get() {
                    if let Some(bn) = self.block_number_for_recording(parent_hash, mode) {
                        rec.record_account(bn, address, acct.as_ref());
                    }
                }
                cache.insert_account(address, acct.clone());
                return Ok(acct);
            }
        }

        // 1a. Snapshot-captured TipDelta overlay (immune to concurrent set_block_head)
        if let VerifiedReadMode::MdbxPlusTipDelta { overlay, .. } = mode {
            if let Some(acct) = overlay.accounts.get(&address) {
                self.metrics.inc_tip_delta_hit();
                if let Some(rec) = self.read_recorder.get() {
                    rec.record_account(overlay.head_block_number, address, acct.as_ref());
                }
                return Ok(acct.clone());
            }
        }
        // 1b. Hash-verified HistoricalUnwind overlay (checked BEFORE L1 and BEFORE L2 MDBX!)
        if let VerifiedReadMode::MdbxWithUnwind { overlay, .. } = mode {
            if let Some(patch) = overlay.accounts.get(&address) {
                self.metrics.inc_unwind_hit();
                if patch.deleted {
                    if let Some(rec) = self.read_recorder.get() {
                        rec.record_account(overlay.target_block_number, address, None);
                    }
                    return Ok(None);
                }
                if patch.is_complete() {
                    let (code_hash, code) = if let Some(ref c) = patch.code {
                        let h = patch.code_hash.unwrap_or_else(|| {
                            if c.is_empty() {
                                KECCAK_EMPTY
                            } else {
                                c.hash_slow()
                            }
                        });
                        (h, if h == KECCAK_EMPTY { None } else { Some(c.clone()) })
                    } else {
                        (patch.code_hash.unwrap_or(KECCAK_EMPTY), None)
                    };
                    let info = AccountInfo {
                        balance: patch.balance.unwrap_or(U256::ZERO),
                        nonce: patch.nonce.unwrap_or(0),
                        code_hash,
                        code,
                        account_id: None,
                    };
                    if let Some(rec) = self.read_recorder.get() {
                        rec.record_account(overlay.target_block_number, address, Some(&info));
                    }
                    return Ok(Some(info));
                }
                // Partial patch (e.g. balance/nonce changed, code_hash unchanged on MDBX):
                // Read base account directly from MDBX (never L1!) and merge non-None fields over it!
                let base = self
                    .read_mdbx_account_direct(mode, address, batch_tx)?
                    .unwrap_or_default();
                let (code_hash, code) = if let Some(ref c) = patch.code {
                    let h = patch.code_hash.unwrap_or_else(|| {
                        if c.is_empty() {
                            KECCAK_EMPTY
                        } else {
                            c.hash_slow()
                        }
                    });
                    (h, if h == KECCAK_EMPTY { None } else { Some(c.clone()) })
                } else if let Some(h) = patch.code_hash {
                    (h, if h == base.code_hash { base.code } else { None })
                } else {
                    (base.code_hash, base.code)
                };
                let info = AccountInfo {
                    balance: patch.balance.unwrap_or(base.balance),
                    nonce: patch.nonce.unwrap_or(base.nonce),
                    code_hash,
                    code,
                    account_id: None,
                };
                if let Some(rec) = self.read_recorder.get() {
                    rec.record_account(overlay.target_block_number, address, Some(&info));
                }
                return Ok(Some(info));
            }
        }

        // 2. Check 16-shard lock-striped L1 cache ONLY for non-zero `parent_hash` AND non-`DirectMdbxTip`
        //    (`C12.0`: `B256::ZERO` and `DirectMdbxTip` NEVER read or write legacy `l1_shards`).
        let allow_l1_shards = parent_hash != B256::ZERO
            && !matches!(
                mode,
                VerifiedReadMode::DirectMdbxTip { .. } | VerifiedReadMode::OfflineSqlite { .. }
            );
        let shard_idx = account_shard_idx(address);
        let observed_epoch = if allow_l1_shards {
            let shard = self.l1_shards[shard_idx]
                .0
                .read()
                .unwrap_or_else(|e| e.into_inner());
            if shard.parent_hash == parent_hash {
                if let Some(acct) = shard.accounts.get(&address) {
                    self.metrics.inc_l1_hit();
                    return Ok(acct.clone());
                }
                if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
                    if !shard.seeded_complete {
                        return Err(StateDbError::ConcurrentMutation(
                            "seeded L1 snapshot invalidated during execution".into(),
                        ));
                    }
                    // For a seeded complete block snapshot, absent accounts are empty accounts.
                    self.metrics.inc_l1_hit();
                    return Ok(None);
                }
                (!shard.seeded_complete).then_some(shard.epoch)
            } else if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
                // Fail closed — never fall through to live L2 MDBX from VerifiedSeedOnly!
                return Err(StateDbError::ConcurrentMutation(
                    "seeded L1 parent_hash changed during execution".into(),
                ));
            } else {
                None
            }
        } else if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
            return Err(StateDbError::ConcurrentMutation(
                "seeded L1 parent_hash cannot be zero".into(),
            ));
        } else {
            None
        };

        // 3. L2 MDBX read pinned to verified `meta_txnid` (via scoped MdbxBatchTx if available!)
        let acct = self.read_mdbx_account_direct(mode, address, batch_tx)?;
        if let Some(rec) = self.read_recorder.get() {
            if let Some(bn) = self.block_number_for_recording(parent_hash, mode) {
                rec.record_account(bn, address, acct.as_ref());
            }
        }

        // 4. Populate bounded L1 shard ONLY if allowed, parent_hash & epoch still match (and not seeded!)
        if let Some(expected_epoch) = observed_epoch {
            if self.l1_epoch.load(Ordering::Acquire) == expected_epoch {
                let mut shard = self.l1_shards[shard_idx]
                    .0
                    .write()
                    .unwrap_or_else(|e| e.into_inner());
                if shard.epoch == expected_epoch
                    && shard.parent_hash == parent_hash
                    && !shard.seeded_complete
                {
                    let max_per_shard = (self.config.l1_max_accounts / L1_NUM_SHARDS).max(1);
                    if shard.accounts.len() >= max_per_shard {
                        shard.accounts.clear();
                    }
                    shard.accounts.insert(address, acct.clone());
                }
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
        batch_tx: Option<&MdbxBatchTx<'_>>,
        block_cache: Option<&BlockReadCache>,
    ) -> Result<U256, StateDbError> {
        // 0a. Native offline SQLite backend (`C12.1`): `BlockReadCache -> OfflineSqliteStateFixture`
        //     (strictly bound to `(db_instance_id, parent_hash, block_number)`, NEVER touches `l1_shards`!).
        if let VerifiedReadMode::OfflineSqlite {
            block_number,
            block_hash,
        } = mode
        {
            if *block_hash != parent_hash || parent_hash == B256::ZERO {
                return Err(StateDbError::ConcurrentMutation(
                    "OfflineSqlite mode block_hash does not match view parent_hash".into(),
                ));
            }
            let block_number = *block_number;
            if let Some(cache) = block_cache {
                if self.is_block_cache_bound(parent_hash, mode, cache) {
                    if let Some(val) = cache.get_storage(address, slot) {
                        self.metrics.inc_l1_hit();
                        return Ok(val);
                    }
                    let val = self.read_offline_sqlite_storage(block_number, address, slot)?;
                    if let Some(rec) = self.read_recorder.get() {
                        rec.record_storage(block_number, address, slot, val);
                    }
                    cache.insert_storage(address, slot, val);
                    return Ok(val);
                }
            }
            let val = self.read_offline_sqlite_storage(block_number, address, slot)?;
            if let Some(rec) = self.read_recorder.get() {
                rec.record_storage(block_number, address, slot, val);
            }
            return Ok(val);
        }

        // 0b. Fast path for immutable persisted `DirectMdbxTip`: 64-shard `BlockReadCache`
        //     (strictly validated in Release mode on `(db_instance_id, block_hash != ZERO, meta_txnid)`).
        if let Some(cache) = block_cache {
            if self.is_block_cache_bound(parent_hash, mode, cache) {
                if let Some(val) = cache.get_storage(address, slot) {
                    self.metrics.inc_l1_hit();
                    return Ok(val);
                }
                let val = self.read_mdbx_storage_direct(mode, address, slot, batch_tx)?;
                if let Some(rec) = self.read_recorder.get() {
                    if let Some(bn) = self.block_number_for_recording(parent_hash, mode) {
                        rec.record_storage(bn, address, slot, val);
                    }
                }
                cache.insert_storage(address, slot, val);
                return Ok(val);
            }
        }

        // 1a. Snapshot-captured TipDelta overlay (immune to concurrent set_block_head)
        if let VerifiedReadMode::MdbxPlusTipDelta { overlay, .. } = mode {
            if let Some(&val) = overlay.storages.get(&(address, slot)) {
                self.metrics.inc_tip_delta_hit();
                if let Some(rec) = self.read_recorder.get() {
                    rec.record_storage(overlay.head_block_number, address, slot, val);
                }
                return Ok(val);
            }
        }
        // 1b. Hash-verified HistoricalUnwind overlay (checked BEFORE L1 and BEFORE L2 MDBX!)
        if let VerifiedReadMode::MdbxWithUnwind { overlay, .. } = mode {
            if overlay.accounts.get(&address).is_some_and(|p| p.deleted) {
                self.metrics.inc_unwind_hit();
                if let Some(rec) = self.read_recorder.get() {
                    rec.record_storage(overlay.target_block_number, address, slot, U256::ZERO);
                }
                return Ok(U256::ZERO);
            }
            if let Some(&val) = overlay.storages.get(&(address, slot)) {
                self.metrics.inc_unwind_hit();
                if let Some(rec) = self.read_recorder.get() {
                    rec.record_storage(overlay.target_block_number, address, slot, val);
                }
                return Ok(val);
            }
        }

        // 2. Check 16-shard lock-striped L1 cache ONLY for non-zero `parent_hash` AND non-`DirectMdbxTip`
        //    (`C12.0`: `B256::ZERO` and `DirectMdbxTip` NEVER read or write legacy `l1_shards`).
        let allow_l1_shards = parent_hash != B256::ZERO
            && !matches!(
                mode,
                VerifiedReadMode::DirectMdbxTip { .. } | VerifiedReadMode::OfflineSqlite { .. }
            );
        let shard_idx = storage_shard_idx(address, slot);
        let observed_epoch = if allow_l1_shards {
            let shard = self.l1_shards[shard_idx]
                .0
                .read()
                .unwrap_or_else(|e| e.into_inner());
            if shard.parent_hash == parent_hash {
                if let Some(&val) = shard.storages.get(&(address, slot)) {
                    self.metrics.inc_l1_hit();
                    return Ok(val);
                }
                if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
                    if !shard.seeded_complete {
                        return Err(StateDbError::ConcurrentMutation(
                            "seeded L1 snapshot invalidated during execution".into(),
                        ));
                    }
                    self.metrics.inc_l1_hit();
                    return Ok(U256::ZERO);
                }
                (!shard.seeded_complete).then_some(shard.epoch)
            } else if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
                return Err(StateDbError::ConcurrentMutation(
                    "seeded L1 parent_hash changed during execution".into(),
                ));
            } else {
                None
            }
        } else if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
            return Err(StateDbError::ConcurrentMutation(
                "seeded L1 parent_hash cannot be zero".into(),
            ));
        } else {
            None
        };

        // 3. L2 MDBX read pinned to verified `meta_txnid` (via scoped MdbxBatchTx if available!)
        let val = self.read_mdbx_storage_direct(mode, address, slot, batch_tx)?;
        if let Some(rec) = self.read_recorder.get() {
            if let Some(bn) = self.block_number_for_recording(parent_hash, mode) {
                rec.record_storage(bn, address, slot, val);
            }
        }

        // 4. Populate bounded L1 shard ONLY if allowed, parent_hash & epoch still match (and not seeded!)
        if let Some(expected_epoch) = observed_epoch {
            if self.l1_epoch.load(Ordering::Acquire) == expected_epoch {
                let mut shard = self.l1_shards[shard_idx]
                    .0
                    .write()
                    .unwrap_or_else(|e| e.into_inner());
                if shard.epoch == expected_epoch
                    && shard.parent_hash == parent_hash
                    && !shard.seeded_complete
                {
                    let max_per_shard = (self.config.l1_max_slots / L1_NUM_SHARDS).max(1);
                    if shard.storages.len() >= max_per_shard {
                        shard.storages.clear();
                    }
                    shard.storages.insert((address, slot), val);
                }
            }
        }
        Ok(val)
    }

    fn read_base_code_by_hash(
        &self,
        _parent_hash: B256,
        mode: &VerifiedReadMode,
        code_hash: B256,
        batch_tx: Option<&MdbxBatchTx<'_>>,
    ) -> Result<Bytecode, StateDbError> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Bytecode::default());
        }
        // Check snapshot-captured TipDelta newly deployed bytecodes
        if let VerifiedReadMode::MdbxPlusTipDelta { overlay, .. } = mode {
            if let Some(code) = overlay.bytecodes.get(&code_hash) {
                self.metrics.inc_tip_delta_hit();
                if let Some(rec) = self.read_recorder.get() {
                    rec.record_bytecode(code_hash, code);
                }
                return Ok(code.clone());
            }
        }
        // Check HistoricalUnwind pre-block bytecodes
        if let VerifiedReadMode::MdbxWithUnwind { overlay, .. } = mode {
            if let Some(code) = overlay.bytecodes.get(&code_hash) {
                self.metrics.inc_unwind_hit();
                if let Some(rec) = self.read_recorder.get() {
                    rec.record_bytecode(code_hash, code);
                }
                return Ok(code.clone());
            }
        }
        // Unified process-wide 64-shard immutable content-addressed bytecode cache (`Dedup #6`):
        // serves Live MDBX, OfflineSqlite, and memory-only / seeded views with zero single-lock contention.
        if let Some(code) = global_immutable_bytecode_cache().get(code_hash) {
            self.metrics.inc_l1_hit();
            if let Some(rec) = self.read_recorder.get() {
                rec.record_bytecode(code_hash, &code);
            }
            return Ok(code);
        }
        // Immutable content-addressed Bytecodes read from MDBX or native OfflineSqliteStateFixture
        let fetched = if let Some(tx) = batch_tx {
            if let Err(mismatch) = self.check_batch_tx_binding(mode, tx) {
                return Err(mismatch.into_error());
            }
            self.metrics.inc_l2_bytecode_read();
            tx.read_bytecode_by_hash(code_hash)?
        } else if let Some(ref mdbx) = self.mdbx {
            self.metrics.inc_l2_bytecode_read();
            mdbx.read_bytecode_by_hash(code_hash)?
        } else if let Some(ref backend) = self.offline_sqlite {
            self.metrics.inc_l2_bytecode_read();
            let raw_opt = backend
                .fixture
                .read_bytecode(code_hash)
                .map_err(|e| StateDbError::DecodeError(format!("offline sqlite bytecode: {e}")))?;
            match raw_opt {
                Some(raw) if raw.is_empty() => Some(Bytecode::default()),
                Some(raw) => Some(Bytecode::new_raw_checked(Bytes::from(raw)).map_err(|e| {
                    StateDbError::DecodeError(format!(
                        "invalid offline sqlite bytecode {code_hash:#x}: {e}"
                    ))
                })?),
                None => None,
            }
        } else {
            None
        };
        if let Some(code) = fetched {
            global_immutable_bytecode_cache().insert(code_hash, code.clone());
            if let Some(rec) = self.read_recorder.get() {
                rec.record_bytecode(code_hash, &code);
            }
            return Ok(code);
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
        batch_tx: Option<&MdbxBatchTx<'_>>,
    ) -> Result<B256, StateDbError> {
        // Native offline SQLite backend (`C12.1`): serve verified block hashes `<= block_number`
        // directly from pre-indexed `number_to_hash` (O(1), NEVER touches `l1_shards`).
        if let VerifiedReadMode::OfflineSqlite {
            block_number,
            block_hash,
        } = mode
        {
            if *block_hash != parent_hash || parent_hash == B256::ZERO {
                return Err(StateDbError::ConcurrentMutation(
                    "OfflineSqlite mode block_hash does not match view parent_hash".into(),
                ));
            }
            let block_number = *block_number;
            if number > block_number {
                return Err(StateDbError::MissingBlockHash(number));
            }
            if let Some(ref backend) = self.offline_sqlite {
                if let Some(&h) = backend.number_to_hash.get(&number) {
                    if h != B256::ZERO {
                        self.metrics.inc_l1_hit();
                        if let Some(rec) = self.read_recorder.get() {
                            rec.record_block_hash(number, h);
                        }
                        return Ok(h);
                    }
                }
            }
            let map = self
                .canonical_block_hashes
                .read()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(&h) = map.get(&number) {
                self.metrics.inc_l1_hit();
                if let Some(rec) = self.read_recorder.get() {
                    rec.record_block_hash(number, h);
                }
                return Ok(h);
            }
            return Err(StateDbError::MissingBlockHash(number));
        }

        if let VerifiedReadMode::MdbxPlusTipDelta { overlay, .. } = mode {
            if let Some(&h) = overlay.block_hashes.get(&number) {
                self.metrics.inc_tip_delta_hit();
                if let Some(rec) = self.read_recorder.get() {
                    rec.record_block_hash(number, h);
                }
                return Ok(h);
            }
        }
        if let VerifiedReadMode::MdbxWithUnwind { overlay, .. } = mode {
            if let Some(&h) = overlay.block_hashes.get(&number) {
                self.metrics.inc_unwind_hit();
                if let Some(rec) = self.read_recorder.get() {
                    rec.record_block_hash(number, h);
                }
                return Ok(h);
            }
            if number > overlay.target_block_number {
                return Err(StateDbError::MissingBlockHash(number));
            }
        }
        if parent_hash != B256::ZERO {
            let hdr = self.l1_header.read().unwrap_or_else(|e| e.into_inner());
            if hdr.parent_hash == parent_hash {
                if let Some(&h) = hdr.block_hashes.get(&number) {
                    self.metrics.inc_l1_hit();
                    if let Some(rec) = self.read_recorder.get() {
                        rec.record_block_hash(number, h);
                    }
                    return Ok(h);
                }
            } else if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
                return Err(StateDbError::ConcurrentMutation(
                    "seeded L1 parent_hash changed during block_hash lookup".into(),
                ));
            }
        } else if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
            return Err(StateDbError::ConcurrentMutation(
                "seeded L1 parent_hash cannot be zero".into(),
            ));
        }
        if matches!(mode, VerifiedReadMode::VerifiedSeedOnly) {
            return Err(StateDbError::MissingBlockHash(number));
        }
        if let Some(tx) = batch_tx {
            if let Err(mismatch) = self.check_batch_tx_binding(mode, tx) {
                return Err(mismatch.into_error());
            }
            if let Some(h) = tx.canonical_header_hash(number)? {
                self.metrics.inc_l2_mdbx_read();
                if let Some(rec) = self.read_recorder.get() {
                    rec.record_block_hash(number, h);
                }
                return Ok(h);
            }
        } else if let Some(ref mdbx) = self.mdbx {
            if let Some(h) = mdbx.canonical_header_hash_at_txnid(number, mode.pinned_txnid())? {
                self.metrics.inc_l2_mdbx_read();
                if let Some(rec) = self.read_recorder.get() {
                    rec.record_block_hash(number, h);
                }
                return Ok(h);
            }
        }
        // Reth 2.12.1+ V2 static-file headers: `CanonicalHeaders` is empty in MDBX, so fall back
        // to the bounded verified canonical block-hash window (strictly bounded by the verified
        // view height so future block hashes are never exposed!).
        let max_allowed_block = match mode {
            VerifiedReadMode::DirectMdbxTip {
                mdbx_persisted_block,
                ..
            } => Some(*mdbx_persisted_block),
            VerifiedReadMode::MdbxPlusTipDelta { overlay, .. } => Some(overlay.head_block_number),
            VerifiedReadMode::MdbxWithUnwind { overlay, .. } => Some(overlay.target_block_number),
            VerifiedReadMode::VerifiedSeedOnly | VerifiedReadMode::OfflineSqlite { .. } => None,
        };
        if let Some(max_blk) = max_allowed_block {
            if number <= max_blk {
                let map = self
                    .canonical_block_hashes
                    .read()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(&h) = map.get(&number) {
                    self.metrics.inc_l1_hit();
                    if let Some(rec) = self.read_recorder.get() {
                        rec.record_block_hash(number, h);
                    }
                    return Ok(h);
                }
            }
        }
        Err(StateDbError::MissingBlockHash(number))
    }
}

#[derive(Debug, Clone, Copy)]
enum BatchTxMismatch {
    DbInstanceId { expected: u64, observed: u64 },
    MetaTxnid { expected: u64, observed: u64 },
    UnexpectedForMode { observed: u64 },
}

impl BatchTxMismatch {
    fn into_error(self) -> StateDbError {
        match self {
            Self::DbInstanceId { expected, observed } => StateDbError::ConcurrentMutation(format!(
                "mdbx batch_tx db_instance_id mismatch: expected={expected}, observed={observed}"
            )),
            Self::MetaTxnid { expected, observed } => StateDbError::ConcurrentMutation(format!(
                "mdbx batch_tx meta_txnid mismatch: expected={expected}, observed={observed}"
            )),
            Self::UnexpectedForMode { observed } => StateDbError::ConcurrentMutation(format!(
                "mdbx batch_tx attached to non-mdbx verified mode: observed_txnid={observed}"
            )),
        }
    }
}

/// Static-dispatch REVM `DatabaseRef` over `L0 -> L1/BlockReadCache/TipDelta/Unwind -> L2 (Read-Only MDBX)`.
pub struct StateDbView<'a> {
    db: &'a StateDb,
    l0: &'a L0Overlay,
    parent_hash: B256,
    mode: VerifiedReadMode,
    batch_tx: Option<&'a MdbxBatchTx<'a>>,
    batch_tx_mismatch: Option<BatchTxMismatch>,
    block_cache: Option<Arc<BlockReadCache>>,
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
        if let Some(mismatch) = self.batch_tx_mismatch {
            return Err(mismatch.into_error());
        }
        if let Some(ov) = self.l0.accounts.get(&address) {
            self.db.metrics.inc_l0_hit();
            // Skip base lookup ONLY when balance, nonce, and code are ALL explicitly supplied;
            // `state_clear` clears storage slots only and must preserve base balance/nonce/code.
            if ov.balance.is_some() && ov.nonce.is_some() && ov.code.is_some() {
                let code = ov.code.clone();
                let code_hash = ov.resolved_code_hash().unwrap_or(KECCAK_EMPTY);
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
                .read_base_account(
                    self.parent_hash,
                    &self.mode,
                    address,
                    self.batch_tx,
                    self.block_cache.as_deref(),
                )?
                .unwrap_or_default();
            let (code_hash, code) = if let Some(ref c) = ov.code {
                (ov.resolved_code_hash().unwrap_or(KECCAK_EMPTY), Some(c.clone()))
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
        self.db.read_base_account(
            self.parent_hash,
            &self.mode,
            address,
            self.batch_tx,
            self.block_cache.as_deref(),
        )
    }

    fn code_by_hash_ref(&self, code_hash: B256) -> Result<Bytecode, Self::Error> {
        if let Some(mismatch) = self.batch_tx_mismatch {
            return Err(mismatch.into_error());
        }
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Bytecode::default());
        }
        if let Some(c) = self.l0.codes_by_hash.get(&code_hash) {
            self.db.metrics.inc_l0_hit();
            return Ok(c.clone());
        }
        self.db
            .read_base_code_by_hash(self.parent_hash, &self.mode, code_hash, self.batch_tx)
    }

    fn storage_ref(&self, address: Address, index: U256) -> Result<U256, Self::Error> {
        if let Some(mismatch) = self.batch_tx_mismatch {
            return Err(mismatch.into_error());
        }
        if let Some(ov) = self.l0.accounts.get(&address) {
            if let Some(&v) = ov.state_diff.get(&index) {
                self.db.metrics.inc_l0_hit();
                return Ok(v);
            }
            if ov.state_clear {
                self.db.metrics.inc_l0_hit();
                return Ok(U256::ZERO);
            }
        }
        self.db.read_base_storage(
            self.parent_hash,
            &self.mode,
            address,
            index,
            self.batch_tx,
            self.block_cache.as_deref(),
        )
    }

    fn block_hash_ref(&self, number: u64) -> Result<B256, Self::Error> {
        if let Some(mismatch) = self.batch_tx_mismatch {
            return Err(mismatch.into_error());
        }
        if let Some(&h) = self.l0.block_hashes.get(&number) {
            self.db.metrics.inc_l0_hit();
            return Ok(h);
        }
        self.db
            .read_base_block_hash(self.parent_hash, &self.mode, number, self.batch_tx)
    }
}

/// Strict miss-detecting `DatabaseRef` over `L0Overlay` + seeded L1 `StateDb` shards.
///
/// Used by `RevmCoreInner`'s demand-fetch miss-learning path to discover every exact account,
/// bytecode, storage slot, and block hash read during execution against an offline state fixture
/// or pinned provider without maintaining a second REVM engine.
pub struct StrictSeededStateDbView<'a> {
    db: &'a StateDb,
    l0: &'a L0Overlay,
    parent_hash: B256,
}

impl<'a> DatabaseRef for StrictSeededStateDbView<'a> {
    type Error = StateDbError;

    fn basic_ref(&self, address: Address) -> Result<Option<AccountInfo>, Self::Error> {
        if let Some(ov) = self.l0.accounts.get(&address) {
            self.db.metrics.inc_l0_hit();
            if ov.balance.is_some() && ov.nonce.is_some() && ov.code.is_some() {
                let code = ov.code.clone();
                let code_hash = ov.resolved_code_hash().unwrap_or(KECCAK_EMPTY);
                return Ok(Some(AccountInfo {
                    balance: ov.balance.unwrap_or(U256::ZERO),
                    nonce: ov.nonce.unwrap_or(0),
                    code_hash,
                    code,
                    account_id: None,
                }));
            }
            let base = self
                .db
                .read_strict_seeded_account(self.parent_hash, address)?
                .unwrap_or_default();
            let (code_hash, code) = if let Some(ref c) = ov.code {
                (ov.resolved_code_hash().unwrap_or(KECCAK_EMPTY), Some(c.clone()))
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
            .read_strict_seeded_account(self.parent_hash, address)
    }

    fn code_by_hash_ref(&self, code_hash: B256) -> Result<Bytecode, Self::Error> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Bytecode::default());
        }
        if let Some(c) = self.l0.codes_by_hash.get(&code_hash) {
            self.db.metrics.inc_l0_hit();
            return Ok(c.clone());
        }
        self.db.read_strict_seeded_code_by_hash(code_hash)
    }

    fn storage_ref(&self, address: Address, index: U256) -> Result<U256, Self::Error> {
        if let Some(ov) = self.l0.accounts.get(&address) {
            if let Some(&v) = ov.state_diff.get(&index) {
                self.db.metrics.inc_l0_hit();
                return Ok(v);
            }
            if ov.state_clear {
                self.db.metrics.inc_l0_hit();
                return Ok(U256::ZERO);
            }
        }
        self.db
            .read_strict_seeded_storage(self.parent_hash, address, index)
    }

    fn block_hash_ref(&self, number: u64) -> Result<B256, Self::Error> {
        if let Some(&h) = self.l0.block_hashes.get(&number) {
            self.db.metrics.inc_l0_hit();
            return Ok(h);
        }
        self.db
            .read_strict_seeded_block_hash(self.parent_hash, number)
    }
}

// ---------------------------------------------------------------------------
// Unit Tests (Synthetic Real MDBX DB via signet-libmdbx + Cross-Backend Parity)
// ---------------------------------------------------------------------------

#[cfg(test)]
pub(crate) mod tests {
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

    pub(crate) fn build_synthetic_reth_v2_mdbx(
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

    /// C6.3 P0 regression test: reproduces the exact live mainnet Balancer V2 Vault `staBAL3`
    /// `HashedStorages` DupSort sub-B-tree failure mode (`pg=59957856` stale branch separator
    /// `[32B slot_hash || 0xcedc0200...]` while updated live entry `[32B slot_hash || 0x0197b2bb...]`
    /// resides at `child[mid - 1]`'s tail leaf `pg=29619191 leaf[29]`), plus depth>=3 next-leaf
    /// step-right (`lo == nkeys` -> `child[mid]` `leaf[0]`) and deleted/absent slot checks.
    #[test]
    fn c63_dupsort_stale_branch_separator_smaller_value_and_next_leaf_step() {
        let dir = temp_dir("c63_dupsort_stale_sep");
        let tip_block = 26_718_972u64;
        let tip_hash = B256::repeat_byte(0xc6);
        let vault = Address::repeat_byte(0xba);
        let total_slots: u64 = 3_600; // ~230 KB -> guarantees depth >= 3 DupSort sub-B-tree!

        // Initial 31-byte compact values starting with `0xce` (matching Balancer V2 `0xcedc0200...`).
        let make_high_val = |i: u64| -> U256 {
            let mut b = [0u8; 32];
            b[1] = 0xce;
            b[2] = 0xdc;
            b[3] = 0x02;
            b[24..32].copy_from_slice(&(i + 1).to_be_bytes());
            U256::from_be_bytes(b)
        };
        // Updated 32-byte compact values starting with `0x01` (`0x0197b2bb... < 0xcedc0200...`!).
        let make_smaller_prefix_val = |i: u64| -> U256 {
            let mut b = [0u8; 32];
            b[0] = 0x01;
            b[1] = 0x97;
            b[2] = 0xb2;
            b[3] = 0xbb;
            b[24..32].copy_from_slice(&(0x1efddc962u64 + i).to_be_bytes());
            U256::from_be_bytes(b)
        };
        // Updated 32-byte compact values starting with `0xff` (`0xff... > 0xce...`).
        let make_larger_prefix_val = |i: u64| -> U256 {
            let mut b = [0u8; 32];
            b[0] = 0xff;
            b[1] = 0xee;
            b[24..32].copy_from_slice(&(i + 77).to_be_bytes());
            U256::from_be_bytes(b)
        };

        let mut initial_storages = Vec::with_capacity(total_slots as usize);
        let mut expected: HashMap<u64, U256> = HashMap::with_capacity(total_slots as usize);
        for i in 0..total_slots {
            let v = make_high_val(i);
            initial_storages.push((vault, U256::from(i), v));
            expected.insert(i, v);
        }
        build_synthetic_reth_v2_mdbx(
            &dir,
            tip_block,
            tip_hash,
            false,
            &[(
                vault,
                RethAccount {
                    nonce: 1,
                    balance: U256::ZERO,
                    code_hash: KECCAK_EMPTY,
                },
            )],
            &initial_storages,
            &[],
        );

        // Second RW commit: delete old `[slot_hash || 0xce...]` and insert updated values so
        // libmdbx keeps stale `0xce...` branch separators while relocating `0x01...` entries into
        // `child[i - 1]`'s tail leaf and keeping `0xff...` / unchanged entries in `child[i]`.
        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_hs = tx.open_db(Some("HashedStorages")).unwrap();
            let addr_h = keccak256(vault.as_slice());
            for i in 0..total_slots {
                let slot_h = keccak256(U256::from(i).to_be_bytes::<32>()).0;
                let old_entry = encode_compact_storage_entry(&slot_h, make_high_val(i));
                match i % 4 {
                    0 => {
                        // Smaller leading byte (`0x01 < 0xce`): moves left of stale separator!
                        let new_v = make_smaller_prefix_val(i);
                        let new_entry = encode_compact_storage_entry(&slot_h, new_v);
                        let _ = tx.del(db_hs, addr_h.as_slice(), Some(&old_entry)).unwrap();
                        tx.put(db_hs, addr_h.as_slice(), &new_entry, WriteFlags::empty())
                            .unwrap();
                        expected.insert(i, new_v);
                    }
                    1 => {
                        // Larger leading byte (`0xff > 0xce`): stays in right child `leaf[0]`!
                        let new_v = make_larger_prefix_val(i);
                        let new_entry = encode_compact_storage_entry(&slot_h, new_v);
                        let _ = tx.del(db_hs, addr_h.as_slice(), Some(&old_entry)).unwrap();
                        tx.put(db_hs, addr_h.as_slice(), &new_entry, WriteFlags::empty())
                            .unwrap();
                        expected.insert(i, new_v);
                    }
                    2 => {
                        // Unchanged (`0xce...`): exercises exact-separator boundary too.
                    }
                    _ => {
                        // Delete ~1/8 of slots (`i % 8 == 3`) to verify deleted/absent -> ZERO.
                        if i % 8 == 3 {
                            let _ = tx.del(db_hs, addr_h.as_slice(), Some(&old_entry)).unwrap();
                            expected.insert(i, U256::ZERO);
                        }
                    }
                }
            }
            tx.commit().unwrap();
        }

        // Verify the synthetic DB actually contains a multi-level (`depth >= 2`) DupSort sub-B-tree
        // with at least one real stale `0xce...` branch separator whose live entry moved to `0x01...`!
        let mmap_reader = MmapMdbxReader::open(&dir, Arc::new(AtomicU64::new(0))).unwrap();
        let (_, (max_depth, stale_left_hits, next_leaf_hits)) = mmap_reader
            .with_snapshot(|data, meta| {
                let hs = MmapMdbxReader::lookup_table(data, meta, "HashedStorages")?.unwrap();
                let addr_h = keccak256(vault.as_slice());
                let (v_val, v_flags) =
                    MmapMdbxReader::btree_get(data, meta.pagesize, meta.txnid, hs.root, addr_h.as_slice())?
                        .unwrap();
                assert_ne!(v_flags & (N_DUP | N_TREE), 0, "expected N_DUP | N_TREE sub-tree");
                let sub = TreeInfo::parse(v_val)?;
                let mut max_d = 0usize;
                let mut stale_left = 0usize;
                let mut right_sep = 0usize;
                // Walk all branch pages in sub-tree to count separator keys matching updated slots.
                let mut stack = vec![(sub.root, 0usize)];
                while let Some((pg, d)) = stack.pop() {
                    max_d = max_d.max(d);
                    let p = MmapMdbxReader::get_page(data, meta.pagesize, pg)?;
                    let (_, _, flags, lower, _, _) = MmapMdbxReader::parse_page_hdr(p)?;
                    if (flags & P_BRANCH) != 0 {
                        let nkeys = (lower as usize) >> 1;
                        for idx in 0..nkeys {
                            let (child, _, sep_k, _) = MmapMdbxReader::node_at(p, idx)?;
                            if idx > 0 && sep_k.len() >= 33 && sep_k[32] == 0xce {
                                let subk: [u8; 32] = sep_k[..32].try_into().unwrap();
                                if let Some(found) = MmapMdbxReader::dupsort_get_prefix(
                                    data,
                                    meta.pagesize,
                                    meta.txnid,
                                    hs.root,
                                    addr_h.as_slice(),
                                    &subk,
                                )? {
                                    if found.len() >= 33 && found[32] == 0x01 {
                                        stale_left += 1;
                                    } else if found.len() >= 33 && found[32] >= 0xce {
                                        right_sep += 1;
                                    }
                                }
                            }
                            stack.push((child, d + 1));
                        }
                    }
                }
                Ok((max_d, stale_left, right_sep))
            })
            .unwrap();
        assert!(
            max_depth >= 2,
            "expected multi-level DupSort sub-B-tree (depth >= 2), got depth={max_depth}"
        );
        assert!(
            stale_left_hits >= 1,
            "expected >=1 stale 0xce branch separator relocated to 0x01 in child[i-1], got {stale_left_hits}"
        );
        assert!(
            next_leaf_hits >= 1,
            "expected >=1 separator entry staying in child[i] leaf[0] (next-leaf step), got {next_leaf_hits}"
        );

        // Assert 100% bit-exact parity across ReadOnlyMmap (both direct & batch_tx) AND CooperativeLibMdbx!
        let db_mmap = StateDb::open_mdbx(&dir, MdbxOpenMode::ReadOnlyMmap, StateDbConfig::default()).unwrap();
        let db_coop = StateDb::open_mdbx(&dir, MdbxOpenMode::CooperativeLibMdbx, StateDbConfig::default()).unwrap();
        let l0 = L0Overlay::new();
        let view_mmap = db_mmap.view(tip_hash, &l0).unwrap();
        let view_coop = db_coop.view(tip_hash, &l0).unwrap();
        let btx_mmap = db_mmap.mdbx_reader().unwrap().open_batch_tx(None).unwrap();
        for i in 0..total_slots {
            let exp = expected[&i];
            let got_mmap = view_mmap.storage_ref(vault, U256::from(i)).unwrap();
            let got_btx = btx_mmap.read_storage(vault, U256::from(i)).unwrap();
            let got_coop = view_coop.storage_ref(vault, U256::from(i)).unwrap();
            assert_eq!(got_coop, exp, "coop mismatch at slot {i}");
            assert_eq!(got_mmap, exp, "ReadOnlyMmap mismatch at slot {i}");
            assert_eq!(got_btx, exp, "ReadOnlyMmap batch_tx mismatch at slot {i}");
        }
        // Absent slots beyond total_slots must all return ZERO on both backends.
        for i in total_slots..(total_slots + 100) {
            assert_eq!(view_mmap.storage_ref(vault, U256::from(i)).unwrap(), U256::ZERO);
            assert_eq!(btx_mmap.read_storage(vault, U256::from(i)).unwrap(), U256::ZERO);
            assert_eq!(view_coop.storage_ref(vault, U256::from(i)).unwrap(), U256::ZERO);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn batch_tx_cached_dbi_parity_and_concurrent_txnid_fail_closed() {
        let dir = temp_dir("batch_tx_parity");
        let tip_block = 26_692_000u64;
        let tip_hash = B256::repeat_byte(0x5a);
        let contract = Address::repeat_byte(0x21);
        let big_code = vec![0x60u8; 8192];
        let big_code_hash = keccak256(&big_code);

        let mut storages = Vec::new();
        for i in 0u64..120 {
            storages.push((contract, U256::from(i), U256::from(i * 17 + 3)));
        }
        build_synthetic_reth_v2_mdbx(
            &dir,
            tip_block,
            tip_hash,
            false,
            &[(
                contract,
                RethAccount {
                    nonce: 11,
                    balance: U256::from(9_876_543u64),
                    code_hash: big_code_hash,
                },
            )],
            &storages,
            &[(big_code_hash, big_code.clone())],
        );

        // Add CanonicalHeaders entry so batch canonical_header_hash is verified too!
        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_ch = tx
                .create_db(Some("CanonicalHeaders"), DatabaseFlags::empty())
                .unwrap();
            tx.put(
                db_ch,
                &tip_block.to_be_bytes(),
                tip_hash.as_slice(),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.commit().unwrap();
        }

        // Test BOTH CooperativeLibMdbx and ReadOnlyMmap:
        // 1. Batched reads via cached DBI + MdbxBatchTx match unbatched reads bit-for-bit.
        // 2. Advancing MDBX txnid causes stale pinned mode to fail closed with ConcurrentMutation.
        let mut old_modes: Vec<(MdbxOpenMode, VerifiedReadMode)> = Vec::new();
        for open_mode in [MdbxOpenMode::CooperativeLibMdbx, MdbxOpenMode::ReadOnlyMmap] {
            let db = StateDb::open_mdbx(&dir, open_mode, StateDbConfig::default()).unwrap();
            let mode = db.verify_tip_for_parent(tip_hash).unwrap();
            let l0 = L0Overlay::new();

            // Unbatched vs batched reads MUST match bit-for-bit (L1 unpopulated because set_block_head not called)
            let unbatched_view = db.view_with_verified_mode(tip_hash, mode.clone(), &l0);
            let batch_tx = db.open_batch_tx(&mode).unwrap().expect("mdbx batch tx");
            let batched_view =
                db.view_with_verified_mode_and_tx(tip_hash, mode.clone(), &l0, Some(&batch_tx));

            assert_eq!(
                batched_view.basic_ref(contract).unwrap(),
                unbatched_view.basic_ref(contract).unwrap(),
                "account mismatch on {open_mode:?}"
            );
            assert_eq!(
                batched_view.code_by_hash_ref(big_code_hash).unwrap().original_bytes(),
                unbatched_view.code_by_hash_ref(big_code_hash).unwrap().original_bytes(),
                "bytecode mismatch on {open_mode:?}"
            );
            assert_eq!(
                batched_view.block_hash_ref(tip_block).unwrap(),
                tip_hash,
                "canonical block hash mismatch on {open_mode:?}"
            );
            for i in 0u64..120 {
                assert_eq!(
                    batched_view.storage_ref(contract, U256::from(i)).unwrap(),
                    unbatched_view.storage_ref(contract, U256::from(i)).unwrap(),
                    "slot {i} mismatch on {open_mode:?}"
                );
            }
            assert_eq!(
                batched_view.storage_ref(contract, U256::from(9999u64)).unwrap(),
                U256::ZERO
            );
            drop(batched_view);
            drop(batch_tx);
            old_modes.push((open_mode, mode));
            // Drop db before opening a same-process RW env (libmdbx disallows two env handles
            // to the same path in one process; in production Reth is a separate OS process).
        }

        // Keep a live ReadOnlyMmap db AND an already-opened MdbxBatchTx across the external RW commit
        // to prove BOTH open_batch_tx and in-flight MmapBatchSnapshot fail closed on txnid advance!
        let live_mmap_db =
            StateDb::open_mdbx(&dir, MdbxOpenMode::ReadOnlyMmap, StateDbConfig::default()).unwrap();
        let live_mmap_mode = live_mmap_db.verify_tip_for_parent(tip_hash).unwrap();
        let inflight_mmap_tx = live_mmap_db
            .open_batch_tx(&live_mmap_mode)
            .unwrap()
            .expect("mmap batch tx");

        // Advance MDBX txnid via an external write transaction!
        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_hs = tx.open_db(Some("HashedStorages")).unwrap();
            tx.put(
                db_hs,
                keccak256(contract.as_slice()).as_slice(),
                &encode_compact_storage_entry(
                    &keccak256(U256::from(500u64).to_be_bytes::<32>()).0,
                    U256::from(777u64),
                ),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.commit().unwrap();
        }

        // In-flight MmapBatchSnapshot MUST fail closed on read after txnid advanced!
        assert!(matches!(
            inflight_mmap_tx.read_storage(contract, U256::ZERO),
            Err(StateDbError::ConcurrentMutation(_))
        ));
        drop(inflight_mmap_tx);
        drop(live_mmap_db);

        // Opening a new MdbxBatchTx pinned to the old txnid MUST fail closed with ConcurrentMutation on BOTH backends!
        for (open_mode, old_mode) in old_modes {
            let db = StateDb::open_mdbx(&dir, open_mode, StateDbConfig::default()).unwrap();
            let err = match db.open_batch_tx(&old_mode) {
                Ok(_) => panic!("stale txnid must fail closed on {open_mode:?}"),
                Err(e) => e,
            };
            assert!(
                matches!(err, StateDbError::ConcurrentMutation(_)),
                "expected ConcurrentMutation on {open_mode:?}, got {err:?}"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sharded_l1_concurrent_8_threads_and_block_head_isolation() {
        let dir = temp_dir("sharded_l1_concurrent");
        let tip_block = 26_692_100u64;
        let tip_hash_1 = B256::repeat_byte(0x11);
        let tip_hash_2 = B256::repeat_byte(0x22);

        // Create 64 accounts across all 16 shards (byte[19] ^ byte[0] spans 0..16) and 16 slots each!
        let mut accounts = Vec::new();
        let mut storages = Vec::new();
        for a in 0u8..64 {
            let mut raw = [0u8; 20];
            raw[0] = a >> 4;
            raw[19] = a;
            let addr = Address::from(raw);
            accounts.push((
                addr,
                RethAccount {
                    nonce: u64::from(a) + 1,
                    balance: U256::from(u64::from(a) * 1_000 + 5),
                    code_hash: KECCAK_EMPTY,
                },
            ));
            for s in 0u64..16 {
                storages.push((addr, U256::from(s), U256::from(u64::from(a) * 100 + s + 1)));
            }
        }
        build_synthetic_reth_v2_mdbx(&dir, tip_block, tip_hash_1, false, &accounts, &storages, &[]);

        let db = Arc::new(
            StateDb::open_mdbx(&dir, MdbxOpenMode::CooperativeLibMdbx, StateDbConfig::default())
                .unwrap(),
        );
        db.set_block_head(tip_block, tip_hash_1, &[]);
        let mode = db.verify_tip_for_parent(tip_hash_1).unwrap();

        // Hammer 16-shard L1 concurrently from 8 threads (cold misses -> parallel shard writes -> L1 hits!)
        let mut handles = Vec::new();
        for tid in 0..8usize {
            let db = Arc::clone(&db);
            let mode = mode.clone();
            let addrs: Vec<Address> = accounts.iter().map(|(a, _)| *a).collect();
            handles.push(std::thread::spawn(move || {
                let l0 = L0Overlay::new();
                let batch_tx = db.open_batch_tx(&mode).unwrap();
                let view = db.view_with_verified_mode_and_tx(
                    tip_hash_1,
                    mode.clone(),
                    &l0,
                    batch_tx.as_ref(),
                );
                for pass in 0..3 {
                    for i in 0..addrs.len() {
                        let idx = (i + tid * 7 + pass * 3) % addrs.len();
                        let target = addrs[idx];
                        let info = view.basic_ref(target).unwrap().unwrap();
                        assert_eq!(info.nonce, idx as u64 + 1);
                        assert_eq!(info.balance, U256::from(idx as u64 * 1_000 + 5));
                        for s in 0u64..16 {
                            assert_eq!(
                                view.storage_ref(target, U256::from(s)).unwrap(),
                                U256::from(idx as u64 * 100 + s + 1)
                            );
                        }
                    }
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let snap = db.metrics_snapshot();
        assert!(snap.l1_hits > 1000, "expected high L1 hits across 8 threads, got {}", snap.l1_hits);

        // Verify 64-shard `BlockReadCache` was populated across shards for tip_hash_1!
        let brc = db
            .active_block_read_cache()
            .expect("DirectMdbxTip must activate BlockReadCache");
        assert_eq!(brc.block_hash(), tip_hash_1);
        assert_eq!(brc.account_len(), 64);
        assert_eq!(brc.storage_len(), 64 * 16);
        assert!(
            brc.populated_account_shards() >= 16 && brc.populated_storage_shards() >= 32,
            "expected broad distribution across 64 BlockReadCache shards, got acct={} sto={}",
            brc.populated_account_shards(),
            brc.populated_storage_shards()
        );

        // Lagging set_block_head MUST NOT roll L1 or BlockReadCache backwards or invalidate!
        let inv_before = db.metrics_snapshot().l1_invalidations;
        db.set_block_head(tip_block - 1, B256::repeat_byte(0x01), &[]);
        assert_eq!(db.metrics_snapshot().l1_invalidations, inv_before);
        assert_eq!(
            db.active_block_read_cache().map(|c| c.block_hash()),
            Some(tip_hash_1)
        );

        // Advancing set_block_head to tip_hash_2 MUST atomically clear all 16 L1 shards AND drop tip_hash_1 BlockReadCache!
        db.set_block_head(tip_block + 1, tip_hash_2, &[]);
        assert_eq!(db.metrics_snapshot().l1_invalidations, inv_before + 1);
        assert!(
            db.active_block_read_cache().is_none(),
            "advancing block head must drop old BlockReadCache immediately"
        );
        for shard_slot in &db.l1_shards {
            let shard = shard_slot.0.read().unwrap();
            assert_eq!(shard.parent_hash, tip_hash_2);
            assert!(shard.accounts.is_empty());
            assert!(shard.storages.is_empty());
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn historical_unwind_multi_block_oldest_wins_and_fail_closed() {
        let dir = temp_dir("historical_unwind");
        let b_anchor = 26_692_500u64;
        let b_mid = 26_692_501u64;
        let b_tip = 26_692_502u64;

        let h_anchor = B256::repeat_byte(0xa0);
        let h_mid = B256::repeat_byte(0xa1);
        let h_tip = B256::repeat_byte(0xa2);

        let pool = Address::repeat_byte(0x55);
        let created_in_mid = Address::repeat_byte(0x66);
        let eoa_7702 = Address::repeat_byte(0x77);
        let untouched = Address::repeat_byte(0x88);

        let pool_code = vec![0x60, 0x00, 0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3];
        let pool_ch = keccak256(&pool_code);
        let created_code = vec![0x60, 0x01, 0x00];
        let created_ch = keccak256(&created_code);
        let del_7702_code = [
            0xef, 0x01, 0x00, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19,
            20,
        ]
        .to_vec();
        let del_7702_ch = keccak256(&del_7702_code);

        // MDBX persisted state is at `b_tip` (post-b_mid and post-b_tip mutations!):
        // - `pool`: balance=300 (was 100 at anchor, 200 after mid), nonce=3 (was 2 at anchor & mid, changed in tip!), code_hash=pool_ch (unchanged!)
        //   - slot 0 = 999 (was 111 at anchor, 555 after mid)
        //   - slot 1 = 42 (newly written in mid -> was 0 at anchor!)
        //   - slot 2 = 888 (untouched in both blocks -> stays 888!)
        // - `created_in_mid`: created in b_mid, modified in b_tip (slot 0 = 77) -> MUST return None & slot 0 = 0 at anchor!
        // - `eoa_7702`: gained EIP-7702 code in b_tip (was EOA with KECCAK_EMPTY at anchor!)
        // - `untouched`: balance=50, nonce=1, slot 0=12 (untouched across both blocks!)
        build_synthetic_reth_v2_mdbx(
            &dir,
            b_tip,
            h_tip,
            false,
            &[
                (
                    pool,
                    RethAccount {
                        nonce: 3,
                        balance: U256::from(300u64),
                        code_hash: pool_ch,
                    },
                ),
                (
                    created_in_mid,
                    RethAccount {
                        nonce: 2,
                        balance: U256::from(500u64),
                        code_hash: created_ch,
                    },
                ),
                (
                    eoa_7702,
                    RethAccount {
                        nonce: 5,
                        balance: U256::from(1000u64),
                        code_hash: del_7702_ch,
                    },
                ),
                (
                    untouched,
                    RethAccount {
                        nonce: 1,
                        balance: U256::from(50u64),
                        code_hash: KECCAK_EMPTY,
                    },
                ),
            ],
            &[
                (pool, U256::ZERO, U256::from(999u64)),
                (pool, U256::from(1u64), U256::from(42u64)),
                (pool, U256::from(2u64), U256::from(888u64)),
                (created_in_mid, U256::ZERO, U256::from(77u64)),
                (untouched, U256::ZERO, U256::from(12u64)),
            ],
            &[
                (pool_ch, pool_code.clone()),
                (created_ch, created_code),
                (del_7702_ch, del_7702_code),
            ],
        );

        // Register canonical HeaderNumbers for b_anchor and b_mid (simulating Reth 2.12.1 V2 where CanonicalHeaders is empty!)
        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_hn = tx.open_db(Some("HeaderNumbers")).unwrap();
            tx.put(db_hn, h_anchor.as_slice(), &b_anchor.to_le_bytes(), WriteFlags::empty())
                .unwrap();
            tx.put(db_hn, h_mid.as_slice(), &b_mid.to_le_bytes(), WriteFlags::empty())
                .unwrap();
            tx.commit().unwrap();
        }

        // Unwind for b_mid (anchor -> mid):
        let mut mid_accounts = HashMap::new();
        // pool: balance changed 100 -> 200 in mid; nonce & code unchanged (omitted!)
        mid_accounts.insert(
            pool,
            PreAccountPatch {
                deleted: false,
                balance: Some(U256::from(100u64)),
                nonce: None,
                code: None,
                code_hash: None,
            },
        );
        // created_in_mid: did NOT exist before mid!
        mid_accounts.insert(
            created_in_mid,
            PreAccountPatch {
                deleted: true,
                ..Default::default()
            },
        );
        let mut mid_storages = HashMap::new();
        mid_storages.insert((pool, U256::ZERO), U256::from(111u64));
        mid_storages.insert((pool, U256::from(1u64)), U256::ZERO); // newly written in mid
        let unwind_mid = BlockPrestateUnwind {
            block_number: b_mid,
            block_hash: h_mid,
            parent_hash: h_anchor,
            pre_accounts: mid_accounts,
            pre_storages: mid_storages,
            pre_bytecodes: HashMap::new(),
        };

        // Unwind for b_tip (mid -> tip):
        let mut tip_accounts = HashMap::new();
        // pool: balance changed 200 -> 300 AND nonce changed 2 -> 3 in tip; code unchanged!
        tip_accounts.insert(
            pool,
            PreAccountPatch {
                deleted: false,
                balance: Some(U256::from(200u64)),
                nonce: Some(2),
                code: None,
                code_hash: None,
            },
        );
        // created_in_mid: modified in tip after creation in mid (must stay deleted at anchor!)
        tip_accounts.insert(
            created_in_mid,
            PreAccountPatch {
                deleted: false,
                balance: Some(U256::from(250u64)),
                nonce: Some(1),
                code: None,
                code_hash: None,
            },
        );
        // eoa_7702: gained EIP-7702 delegation in tip -> pre-state clears code back to KECCAK_EMPTY!
        tip_accounts.insert(
            eoa_7702,
            PreAccountPatch {
                deleted: false,
                balance: None,
                nonce: Some(4),
                code: Some(Bytecode::default()),
                code_hash: Some(KECCAK_EMPTY),
            },
        );
        let mut tip_storages = HashMap::new();
        tip_storages.insert((pool, U256::ZERO), U256::from(555u64)); // older 111 must win at anchor!
        tip_storages.insert((created_in_mid, U256::ZERO), U256::from(33u64));
        let unwind_tip = BlockPrestateUnwind {
            block_number: b_tip,
            block_hash: h_tip,
            parent_hash: h_mid,
            pre_accounts: tip_accounts,
            pre_storages: tip_storages,
            pre_bytecodes: HashMap::new(),
        };

        for open_mode in [MdbxOpenMode::CooperativeLibMdbx, MdbxOpenMode::ReadOnlyMmap] {
            let db = StateDb::open_mdbx(&dir, open_mode, StateDbConfig::default()).unwrap();
            // Set L1 head to b_tip so we also prove unwound reads at b_anchor never read/pollute b_tip L1!
            db.set_block_head(b_tip, h_tip, &[]);
            // Warm L1 at b_tip with tip values (`pool` balance=300, slot0=999)!
            {
                let l0 = L0Overlay::new();
                let tip_view = db.view(h_tip, &l0).unwrap();
                assert_eq!(tip_view.basic_ref(pool).unwrap().unwrap().balance, U256::from(300u64));
                assert_eq!(tip_view.storage_ref(pool, U256::ZERO).unwrap(), U256::from(999u64));
            }

            // 1. Before pushing unwinds: b_anchor MUST fail closed with StaleTip!
            assert!(matches!(
                db.verify_tip_for_parent(h_anchor),
                Err(StateDbError::StaleTip { .. })
            ));

            // 2. Push ONLY b_tip (gap at b_mid!): b_anchor MUST fail closed with StaleTip!
            db.push_block_prestate_unwind(unwind_tip.clone());
            assert!(matches!(
                db.verify_tip_for_parent(h_anchor),
                Err(StateDbError::StaleTip { .. })
            ));
            // But b_mid (1 block back) ALREADY works!
            let mode_mid = db.verify_tip_for_parent(h_mid).unwrap();
            assert!(matches!(mode_mid, VerifiedReadMode::MdbxWithUnwind { .. }));
            {
                let l0 = L0Overlay::new();
                let v_mid = db.view_with_verified_mode(h_mid, mode_mid, &l0);
                let p_mid = v_mid.basic_ref(pool).unwrap().unwrap();
                assert_eq!(p_mid.balance, U256::from(200u64));
                assert_eq!(p_mid.nonce, 2);
                assert_eq!(p_mid.code_hash, pool_ch);
                assert_eq!(v_mid.storage_ref(pool, U256::ZERO).unwrap(), U256::from(555u64));
            }

            // 3. Push b_mid with broken parent_hash -> MUST fail closed for h_anchor!
            let mut bad_mid = unwind_mid.clone();
            bad_mid.block_hash = B256::repeat_byte(0xee);
            bad_mid.parent_hash = B256::repeat_byte(0xff);
            db.push_block_prestate_unwind(bad_mid);
            assert!(matches!(
                db.verify_tip_for_parent(h_anchor),
                Err(StateDbError::StaleTip { .. })
            ));

            // 4. Push exact hash-linked b_mid -> b_anchor MUST succeed with oldest-wins composition!
            db.push_block_prestate_unwind(unwind_mid.clone());
            // Dedup check: pushing same block_hash again is a no-op
            let len_before = db.unwind_chain_len();
            db.push_block_prestate_unwind(unwind_mid.clone());
            assert_eq!(db.unwind_chain_len(), len_before);

            let mode_a1 = db.verify_tip_for_parent(h_anchor).unwrap();
            let mode_a2 = db.verify_tip_for_parent(h_anchor).unwrap();
            // O(1) overlay cache reuse: exact same Arc pointer!
            match (&mode_a1, &mode_a2) {
                (
                    VerifiedReadMode::MdbxWithUnwind { overlay: o1, .. },
                    VerifiedReadMode::MdbxWithUnwind { overlay: o2, .. },
                ) => {
                    assert!(Arc::ptr_eq(o1, o2), "repeated verify_tip_for_parent must reuse cached Arc<UnwindOverlay>");
                }
                _ => panic!("expected MdbxWithUnwind"),
            }

            let l0 = L0Overlay::new();
            let batch_tx = db.open_batch_tx(&mode_a1).unwrap();
            let v_anchor =
                db.view_with_verified_mode_and_tx(h_anchor, mode_a1, &l0, batch_tx.as_ref());

            // `pool`: oldest balance=100 (from mid), nonce=2 (filled from tip!), unchanged code_hash=pool_ch (from MDBX!)
            let p_a = v_anchor.basic_ref(pool).unwrap().unwrap();
            assert_eq!(p_a.balance, U256::from(100u64));
            assert_eq!(p_a.nonce, 2);
            assert_eq!(p_a.code_hash, pool_ch);
            assert_eq!(
                v_anchor.code_by_hash_ref(pool_ch).unwrap().original_bytes().as_ref(),
                pool_code.as_slice()
            );
            // `pool` storages: slot 0 = 111 (oldest wins over 555!), slot 1 = 0 (newly written in mid), slot 2 = 888 (untouched MDBX!)
            assert_eq!(v_anchor.storage_ref(pool, U256::ZERO).unwrap(), U256::from(111u64));
            assert_eq!(v_anchor.storage_ref(pool, U256::from(1u64)).unwrap(), U256::ZERO);
            assert_eq!(v_anchor.storage_ref(pool, U256::from(2u64)).unwrap(), U256::from(888u64));

            // `created_in_mid`: deleted=true in mid wins over tip patch -> None & storage 0!
            assert_eq!(v_anchor.basic_ref(created_in_mid).unwrap(), None);
            assert_eq!(v_anchor.storage_ref(created_in_mid, U256::ZERO).unwrap(), U256::ZERO);

            // `eoa_7702`: code cleared back to KECCAK_EMPTY, nonce=4, balance=1000 preserved from MDBX!
            let e_a = v_anchor.basic_ref(eoa_7702).unwrap().unwrap();
            assert_eq!(e_a.balance, U256::from(1000u64));
            assert_eq!(e_a.nonce, 4);
            assert_eq!(e_a.code_hash, KECCAK_EMPTY);

            // `untouched`: exact MDBX values!
            let u_a = v_anchor.basic_ref(untouched).unwrap().unwrap();
            assert_eq!(u_a.balance, U256::from(50u64));
            assert_eq!(u_a.nonce, 1);
            assert_eq!(v_anchor.storage_ref(untouched, U256::ZERO).unwrap(), U256::from(12u64));

            // `block_hash_ref`: anchor block hash available, future block hash (> anchor) refused!
            assert_eq!(v_anchor.block_hash_ref(b_anchor).unwrap(), h_anchor);
            assert!(matches!(
                v_anchor.block_hash_ref(b_tip),
                Err(StateDbError::MissingBlockHash(_))
            ));

            // Verify tip L1 cache was NEVER corrupted by unwound reads at h_anchor!
            let tip_view_after = db.view(h_tip, &l0).unwrap();
            assert_eq!(tip_view_after.basic_ref(pool).unwrap().unwrap().balance, U256::from(300u64));
            assert_eq!(tip_view_after.storage_ref(pool, U256::ZERO).unwrap(), U256::from(999u64));
        }

        // 5. Verify bounded 64-block eviction (evicts oldest block_number even when pushed out of order!)
        let mem_db = StateDb::new_memory_only(StateDbConfig::default());
        for i in (1u64..=70).rev() {
            let mut bh = [0u8; 32];
            bh[24..32].copy_from_slice(&i.to_be_bytes());
            let mut ph = [0u8; 32];
            ph[24..32].copy_from_slice(&(i - 1).to_be_bytes());
            mem_db.push_block_prestate_unwind(BlockPrestateUnwind {
                block_number: i,
                block_hash: B256::from(bh),
                parent_hash: B256::from(ph),
                pre_accounts: HashMap::new(),
                pre_storages: HashMap::new(),
                pre_bytecodes: HashMap::new(),
            });
        }
        assert_eq!(mem_db.unwind_chain_len(), MAX_HISTORICAL_UNWIND_BLOCKS);
        let chain = mem_db.unwind_chain.read().unwrap();
        let min_kept = chain.by_hash.values().map(|u| u.block_number).min().unwrap();
        let max_kept = chain.by_hash.values().map(|u| u.block_number).max().unwrap();
        assert_eq!(min_kept, 7);
        assert_eq!(max_kept, 70);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn p0_03_missing_required_mdbx_tables_fail_closed_never_zero_or_none() {
        let tip_block = 26_693_000u64;
        let tip_hash = B256::repeat_byte(0x73);
        let addr = Address::repeat_byte(0x42);

        // Helper creating an MDBX DB with an explicit subset of tables!
        let build_partial_db = |name: &str, tables: &[(&str, DatabaseFlags)]| -> PathBuf {
            let dir = temp_dir(name);
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            for &(tbl, flags) in tables {
                let db = tx.create_db(Some(tbl), flags).unwrap();
                match tbl {
                    "HashedAccounts" => {
                        let acct = RethAccount {
                            nonce: 1,
                            balance: U256::from(100u64),
                            code_hash: KECCAK_EMPTY,
                        };
                        tx.put(
                            db,
                            keccak256(addr.as_slice()).as_slice(),
                            &encode_compact_account(&acct),
                            WriteFlags::empty(),
                        )
                        .unwrap();
                    }
                    "PlainAccountState" => {
                        let acct = RethAccount {
                            nonce: 1,
                            balance: U256::from(100u64),
                            code_hash: KECCAK_EMPTY,
                        };
                        tx.put(db, addr.as_slice(), &encode_compact_account(&acct), WriteFlags::empty())
                            .unwrap();
                    }
                    "HeaderNumbers" => {
                        tx.put(db, tip_hash.as_slice(), &tip_block.to_le_bytes(), WriteFlags::empty())
                            .unwrap();
                    }
                    "CanonicalHeaders" => {
                        tx.put(db, &tip_block.to_be_bytes(), tip_hash.as_slice(), WriteFlags::empty())
                            .unwrap();
                    }
                    "StageCheckpoints" => {
                        let bn_be = tip_block.to_be_bytes();
                        let trim = strip_leading_zeros(&bn_be);
                        let mut v = vec![trim.len() as u8];
                        v.extend_from_slice(trim);
                        tx.put(db, b"Finish", &v, WriteFlags::empty()).unwrap();
                    }
                    _ => {}
                }
            }
            tx.commit().unwrap();
            dir
        };

        // Case 1: V2Hashed DB missing `HashedStorages` -> MUST fail closed on BOTH backends!
        let dir_no_hs = build_partial_db(
            "p0_03_no_hashed_storages",
            &[
                ("HashedAccounts", DatabaseFlags::empty()),
                ("Bytecodes", DatabaseFlags::empty()),
                ("HeaderNumbers", DatabaseFlags::empty()),
                ("StageCheckpoints", DatabaseFlags::empty()),
            ],
        );
        for open_mode in [MdbxOpenMode::CooperativeLibMdbx, MdbxOpenMode::ReadOnlyMmap] {
            let err = match StateDb::open_mdbx(&dir_no_hs, open_mode, StateDbConfig::default()) {
                Ok(_) => panic!("missing HashedStorages must fail closed on {open_mode:?}"),
                Err(e) => e,
            };
            assert!(
                matches!(err, StateDbError::MdbxUnavailable(ref m) if m.contains("HashedStorages")),
                "expected MdbxUnavailable(HashedStorages) on {open_mode:?}, got {err:?}"
            );
        }
        // Also test low-level readers directly (`inspect_tip`, `open_batch_tx`, `get_dupsort_prefix_at_txnid`):
        let coop_no_hs = CooperativeMdbxReader::open(&dir_no_hs, MdbxThreadPolicy::AllowTestHarness).unwrap();
        assert!(matches!(
            coop_no_hs.inspect_tip(),
            Err(StateDbError::MdbxUnavailable(ref m)) if m.contains("HashedStorages")
        ));
        assert!(matches!(
            coop_no_hs.open_batch_tx(StorageLayout::V2Hashed, None),
            Err(StateDbError::MdbxUnavailable(ref m)) if m.contains("HashedStorages")
        ));
        assert!(matches!(
            coop_no_hs.get_dupsort_prefix_at_txnid("HashedStorages", &[0u8; 32], &[0u8; 32], None),
            Err(StateDbError::MdbxUnavailable(ref m)) if m.contains("HashedStorages")
        ));
        drop(coop_no_hs);
        let mmap_no_hs =
            MmapMdbxReader::open(&dir_no_hs, Arc::new(AtomicU64::new(0))).unwrap();
        assert!(matches!(
            mmap_no_hs.inspect_tip(),
            Err(StateDbError::MdbxUnavailable(ref m)) if m.contains("HashedStorages")
        ));
        assert!(matches!(
            mmap_no_hs.open_batch_snapshot(StorageLayout::V2Hashed, None),
            Err(StateDbError::MdbxUnavailable(ref m)) if m.contains("HashedStorages")
        ));
        assert!(matches!(
            mmap_no_hs.get_dupsort_prefix_at_txnid("HashedStorages", &[0u8; 32], &[0u8; 32], None),
            Err(StateDbError::MdbxUnavailable(ref m)) if m.contains("HashedStorages")
        ));
        drop(mmap_no_hs);

        // Case 2: DB missing BOTH `HashedAccounts` and `PlainAccountState` -> MUST fail closed!
        let dir_no_accts = build_partial_db(
            "p0_03_no_accounts",
            &[
                ("HashedStorages", DatabaseFlags::DUP_SORT),
                ("Bytecodes", DatabaseFlags::empty()),
                ("HeaderNumbers", DatabaseFlags::empty()),
                ("StageCheckpoints", DatabaseFlags::empty()),
            ],
        );
        for open_mode in [MdbxOpenMode::CooperativeLibMdbx, MdbxOpenMode::ReadOnlyMmap] {
            let err = match StateDb::open_mdbx(&dir_no_accts, open_mode, StateDbConfig::default()) {
                Ok(_) => panic!("missing account tables must fail closed on {open_mode:?}"),
                Err(e) => e,
            };
            assert!(
                matches!(err, StateDbError::MdbxUnavailable(_)),
                "expected MdbxUnavailable on {open_mode:?}, got {err:?}"
            );
        }

        // Case 3: V1Plain DB missing `PlainStorageState` -> MUST fail closed!
        let dir_no_ps = build_partial_db(
            "p0_03_no_plain_storage",
            &[
                ("PlainAccountState", DatabaseFlags::empty()),
                ("Bytecodes", DatabaseFlags::empty()),
                ("CanonicalHeaders", DatabaseFlags::empty()),
                ("StageCheckpoints", DatabaseFlags::empty()),
            ],
        );
        for open_mode in [MdbxOpenMode::CooperativeLibMdbx, MdbxOpenMode::ReadOnlyMmap] {
            let err = match StateDb::open_mdbx(&dir_no_ps, open_mode, StateDbConfig::default()) {
                Ok(_) => panic!("missing PlainStorageState must fail closed on {open_mode:?}"),
                Err(e) => e,
            };
            assert!(
                matches!(err, StateDbError::MdbxUnavailable(ref m) if m.contains("PlainStorageState")),
                "expected MdbxUnavailable(PlainStorageState) on {open_mode:?}, got {err:?}"
            );
        }

        // Case 4: V2Hashed DB missing `Bytecodes` -> MUST fail closed!
        let dir_no_bc = build_partial_db(
            "p0_03_no_bytecodes",
            &[
                ("HashedAccounts", DatabaseFlags::empty()),
                ("HashedStorages", DatabaseFlags::DUP_SORT),
                ("HeaderNumbers", DatabaseFlags::empty()),
                ("StageCheckpoints", DatabaseFlags::empty()),
            ],
        );
        for open_mode in [MdbxOpenMode::CooperativeLibMdbx, MdbxOpenMode::ReadOnlyMmap] {
            let err = match StateDb::open_mdbx(&dir_no_bc, open_mode, StateDbConfig::default()) {
                Ok(_) => panic!("missing Bytecodes must fail closed on {open_mode:?}"),
                Err(e) => e,
            };
            assert!(
                matches!(err, StateDbError::MdbxUnavailable(ref m) if m.contains("Bytecodes")),
                "expected MdbxUnavailable(Bytecodes) on {open_mode:?}, got {err:?}"
            );
        }

        // Case 5: Valid V1Plain DB with EMPTY `PlainStorageState` (table exists, 0 items!) MUST succeed and return U256::ZERO for absent keys!
        let dir_valid_v1 = build_partial_db(
            "p0_03_valid_v1_empty_storage",
            &[
                ("PlainAccountState", DatabaseFlags::empty()),
                ("PlainStorageState", DatabaseFlags::DUP_SORT),
                ("Bytecodes", DatabaseFlags::empty()),
                ("CanonicalHeaders", DatabaseFlags::empty()),
                ("StageCheckpoints", DatabaseFlags::empty()),
            ],
        );
        for open_mode in [MdbxOpenMode::CooperativeLibMdbx, MdbxOpenMode::ReadOnlyMmap] {
            let db = StateDb::open_mdbx(&dir_valid_v1, open_mode, StateDbConfig::default()).unwrap();
            let mode = db.verify_tip_for_parent(tip_hash).unwrap();
            let l0 = L0Overlay::new();
            let batch_tx = db.open_batch_tx(&mode).unwrap();
            let view = db.view_with_verified_mode_and_tx(tip_hash, mode, &l0, batch_tx.as_ref());
            assert_eq!(view.basic_ref(addr).unwrap().unwrap().balance, U256::from(100u64));
            assert_eq!(view.storage_ref(addr, U256::ZERO).unwrap(), U256::ZERO);
        }

        let _ = std::fs::remove_dir_all(&dir_no_hs);
        let _ = std::fs::remove_dir_all(&dir_no_accts);
        let _ = std::fs::remove_dir_all(&dir_no_ps);
        let _ = std::fs::remove_dir_all(&dir_no_bc);
        let _ = std::fs::remove_dir_all(&dir_valid_v1);
    }

    #[test]
    fn r29_mdbx_ro_thread_slot_discipline_blocks_tokio_journal_sqlite_and_allows_hot_bulk_pools() {
        for bad_name in [
            "tokio-runtime-worker",
            "mev-journal-actor",
            "mev-sqlite-writer",
            "mev-io-ws",
        ] {
            let name = bad_name.to_string();
            let res = std::thread::Builder::new()
                .name(name)
                .spawn(|| {
                    (
                        assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly),
                        assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::AllowTestHarness),
                    )
                })
                .unwrap()
                .join()
                .unwrap();
            assert!(
                matches!(res.0, Err(StateDbError::ThreadDisciplineViolation(_))),
                "StrictPoolOnly must reject {bad_name}"
            );
            assert!(
                matches!(res.1, Err(StateDbError::ThreadDisciplineViolation(_))),
                "AllowTestHarness must still reject forbidden thread {bad_name}"
            );
        }

        let arbitrary = std::thread::Builder::new()
            .name("random-ad-hoc-thread".to_string())
            .spawn(|| assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly))
            .unwrap()
            .join()
            .unwrap();
        assert!(matches!(
            arbitrary,
            Err(StateDbError::ThreadDisciplineViolation(_))
        ));

        for good_name in ["mev-hot-0", "mev-hot-3", "mev-bulk-0", "mev-bulk-1"] {
            let res = std::thread::Builder::new()
                .name(good_name.to_string())
                .spawn(|| assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly))
                .unwrap()
                .join()
                .unwrap();
            assert!(res.is_ok(), "pool thread {good_name} must be allowed: {res:?}");
        }

        let dir = temp_dir("r29_strict_pool");
        let tip = B256::repeat_byte(0x77);
        build_synthetic_reth_v2_mdbx(&dir, 100, tip, false, &[], &[], &[]);
        let db = std::sync::Arc::new(
            StateDb::open_mdbx(
                &dir,
                MdbxOpenMode::CooperativeLibMdbx,
                StateDbConfig::production_strict(),
            )
            .unwrap(),
        );

        let db_tokio = std::sync::Arc::clone(&db);
        let tokio_err = std::thread::Builder::new()
            .name("tokio-runtime-worker".to_string())
            .spawn(move || db_tokio.verify_tip_for_parent(tip).and_then(|m| db_tokio.open_batch_tx(&m).map(|_| ())))
            .unwrap()
            .join()
            .unwrap();
        assert!(matches!(
            tokio_err,
            Err(StateDbError::ThreadDisciplineViolation(_))
        ));

        let db_hot = std::sync::Arc::clone(&db);
        let hot_ok = std::thread::Builder::new()
            .name("mev-hot-0".to_string())
            .spawn(move || db_hot.verify_tip_for_parent(tip).and_then(|m| db_hot.open_batch_tx(&m).map(|_| ())))
            .unwrap()
            .join()
            .unwrap();
        assert!(hot_ok.is_ok(), "mev-hot-0 must open MDBX RO batch tx: {hot_ok:?}");
        // Close the first in-process libmdbx Environment handle before opening `&dir` again
        // (libmdbx forbids opening two Environment handles to the same DB path in one process).
        drop(db);

        // P0-02: Direct `CooperativeMdbxReader::open` on a Tokio thread MUST fail closed with
        // `ThreadDisciplineViolation` (no unchecked init RO tx bypass!), whereas
        // `StateDb::open_mdbx` called from Tokio main routes init + tip probe onto `mev-bulk-*`
        // so opening succeeds without ever creating an MDBX RO txn on Tokio!
        let dir_for_direct = dir.clone();
        let direct_tokio_err = std::thread::Builder::new()
            .name("tokio-runtime-worker".to_string())
            .spawn(move || {
                CooperativeMdbxReader::open(&dir_for_direct, MdbxThreadPolicy::StrictPoolOnly)
                    .map(|_| ())
            })
            .unwrap()
            .join()
            .unwrap();
        assert!(
            matches!(direct_tokio_err, Err(StateDbError::ThreadDisciplineViolation(_))),
            "direct CooperativeMdbxReader::open from Tokio thread must reject: {direct_tokio_err:?}"
        );

        let dir_for_open = dir.clone();
        let opened_from_tokio = std::thread::Builder::new()
            .name("tokio-runtime-worker".to_string())
            .spawn(move || {
                let opened = StateDb::open_mdbx(
                    &dir_for_open,
                    MdbxOpenMode::CooperativeLibMdbx,
                    StateDbConfig::production_strict(),
                )?;
                // Runtime RO txn on the same Tokio thread MUST STILL be rejected!
                let runtime_err = opened.tip_status();
                Ok::<_, StateDbError>((opened.has_mdbx(), runtime_err))
            })
            .unwrap()
            .join()
            .unwrap()
            .expect("StateDb::open_mdbx from Tokio thread must route init onto mev-bulk-*");
        assert!(opened_from_tokio.0);
        assert!(
            matches!(
                opened_from_tokio.1,
                Err(StateDbError::ThreadDisciplineViolation(_))
            ),
            "runtime tip_status on Tokio thread must still fail closed: {:?}",
            opened_from_tokio.1
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wave_r5_canonical_block_hash_window_resolves_reth_v2_and_bounds_future_blocks() {
        let db = StateDb::new_memory_only(StateDbConfig::default());
        let h100 = B256::repeat_byte(0xa0);
        let h101 = B256::repeat_byte(0xa1);
        let h102 = B256::repeat_byte(0xa2);
        db.register_canonical_block_hashes([(100, h100), (101, h101), (102, h102)]);

        // DirectMdbxTip pinned at 101 resolves <= 101 and refuses future 102!
        let l0 = L0Overlay::new();
        let tip_view = db.view_with_verified_mode(
            h101,
            VerifiedReadMode::DirectMdbxTip {
                mdbx_persisted_block: 101,
                meta_txnid: 7,
            },
            &l0,
        );
        assert_eq!(tip_view.block_hash_ref(100).unwrap(), h100);
        assert_eq!(tip_view.block_hash_ref(101).unwrap(), h101);
        assert!(matches!(
            tip_view.block_hash_ref(102),
            Err(StateDbError::MissingBlockHash(102))
        ));

        // VerifiedSeedOnly MUST remain strictly fail-closed (never consults canonical_block_hashes).
        db.set_block_head(101, h101, &[]);
        let seed_view = db.view_with_verified_mode(h101, VerifiedReadMode::VerifiedSeedOnly, &l0);
        assert!(matches!(
            seed_view.block_hash_ref(100),
            Err(StateDbError::MissingBlockHash(100))
        ));
    }

    #[test]
    fn u3_item3_immutable_bytecode_cache_hits_bounded_cap_and_l0_code_hash() {
        // 1. Bounded eviction & exact lookup by `code_hash` on an isolated `ImmutableBytecodeCache`.
        let small = ImmutableBytecodeCache::with_max_per_shard(3);
        assert_eq!(small.get(KECCAK_EMPTY).unwrap().len(), 0);
        assert_eq!(small.get(B256::ZERO).unwrap().len(), 0);

        // Generate 20 distinct bytecodes hashing into the SAME shard (shard 0) to verify bounded cap <= 3.
        let mut same_shard_entries: Vec<(B256, Vec<u8>)> = Vec::new();
        for nonce in 0u32..50_000 {
            let mut raw = vec![0x63]; // PUSH4 <nonce> STOP
            raw.extend_from_slice(&nonce.to_be_bytes());
            raw.push(0x00);
            let h = keccak256(&raw);
            if immutable_bytecode_shard_idx(h) == 0 {
                same_shard_entries.push((h, raw));
                if same_shard_entries.len() == 20 {
                    break;
                }
            }
        }
        assert_eq!(same_shard_entries.len(), 20);
        for (h, raw) in &same_shard_entries {
            let (got_h, bc) = small.get_or_build_raw(raw).expect("valid bytecode");
            assert_eq!(got_h, *h);
            assert_eq!(bc.original_bytes().as_ref(), raw.as_slice());
            assert!(
                small.shard_len(*h) <= 3,
                "shard cap 3 exceeded: {}",
                small.shard_len(*h)
            );
        }
        assert_eq!(small.shard_len(same_shard_entries[0].0), 3);
        assert!(small.len() <= IMMUTABLE_BYTECODE_CACHE_SHARDS * 3);

        // Repeat lookup on the most recently inserted entry hits without changing bytecode semantics.
        let (last_h, last_raw) = same_shard_entries.last().unwrap();
        let hit = small.get(*last_h).expect("last inserted entry must hit");
        assert_eq!(hit.original_bytes().as_ref(), last_raw.as_slice());
        let expected_safe =
            Bytecode::new_raw_checked(Bytes::copy_from_slice(last_raw)).expect("safe checked");
        assert_eq!(hit, expected_safe);

        // 2. Process-wide `global_immutable_bytecode_cache` prevents repeated MDBX `Bytecodes` reads
        //    even across TWO separate `StateDb` instances!
        let dir = temp_dir("u3_item3_global_bc");
        let tip_block = 26_701_003u64;
        let tip_hash = B256::repeat_byte(0x33);
        let contract = Address::repeat_byte(0x3c);
        // Unique bytecode payload (`PUSH32 <marker> POP JUMPDEST STOP`) so no prior test cached it.
        let mut unique_code = vec![0x7f];
        unique_code.extend_from_slice(b"u3_item3_unique_bytecode_marker!");
        unique_code.extend_from_slice(&[0x50, 0x5b, 0x00]);
        let unique_hash = keccak256(&unique_code);
        assert!(global_immutable_bytecode_cache().get(unique_hash).is_none());

        build_synthetic_reth_v2_mdbx(
            &dir,
            tip_block,
            tip_hash,
            false,
            &[(
                contract,
                RethAccount {
                    nonce: 7,
                    balance: U256::from(500u64),
                    code_hash: unique_hash,
                },
            )],
            &[],
            &[(unique_hash, unique_code.clone())],
        );

        let db1 = StateDb::open_mdbx(
            &dir,
            MdbxOpenMode::CooperativeLibMdbx,
            StateDbConfig::default(),
        )
        .unwrap();
        let l0_empty = L0Overlay::new();
        {
            let view1 = db1.view(tip_hash, &l0_empty).unwrap();
            let bc1 = view1.code_by_hash_ref(unique_hash).unwrap();
            assert_eq!(bc1.original_bytes().as_ref(), unique_code.as_slice());
            assert_eq!(db1.metrics_snapshot().l2_bytecode_reads, 1);

            // Second read in db1 hits global cache with ZERO additional MDBX bytecode reads!
            let bc1_again = view1.code_by_hash_ref(unique_hash).unwrap();
            assert_eq!(bc1_again.original_bytes().as_ref(), unique_code.as_slice());
            assert_eq!(db1.metrics_snapshot().l2_bytecode_reads, 1);
        }
        drop(db1);

        // Brand-new `StateDb` instance hits `global_immutable_bytecode_cache` on its VERY FIRST read (0 MDBX reads)!
        let db2 = StateDb::open_mdbx(
            &dir,
            MdbxOpenMode::CooperativeLibMdbx,
            StateDbConfig::default(),
        )
        .unwrap();
        {
            let view2 = db2.view(tip_hash, &l0_empty).unwrap();
            let bc2 = view2.code_by_hash_ref(unique_hash).unwrap();
            assert_eq!(bc2.original_bytes().as_ref(), unique_code.as_slice());
            assert_eq!(
                db2.metrics_snapshot().l2_bytecode_reads,
                0,
                "second StateDb must hit process-wide ImmutableBytecodeCache with 0 MDBX bytecode reads"
            );
        }

        // 3. `L0AccountOverride` preserves exact `code_hash` in full override, partial override, and legacy direct `.code = Some(...)`.
        let ov_code = vec![0x60, 0x2a, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3];
        let (ov_hash, ov_bc) = global_immutable_bytecode_cache()
            .get_or_build_raw(&ov_code)
            .unwrap();
        assert_eq!(ov_hash, keccak256(&ov_code));

        let mut l0 = L0Overlay::new();
        // (a) Full override via `set_code`
        let full_addr = Address::repeat_byte(0x31);
        let mut full_ov = L0AccountOverride {
            balance: Some(U256::from(123u64)),
            nonce: Some(9),
            ..Default::default()
        };
        full_ov.set_code(ov_bc.clone(), ov_hash);
        l0.set_account_override(full_addr, full_ov);

        // (b) Partial override on `contract` (inherits base balance=500, nonce=7; overrides code + cached code_hash)
        let mut part_ov = L0AccountOverride::default();
        part_ov.set_code(ov_bc.clone(), ov_hash);
        l0.set_account_override(contract, part_ov);

        // (c) Direct `.code = Some(...)` without setting `.code_hash` -> `resolved_code_hash()` fallback stays exact!
        let direct_addr = Address::repeat_byte(0x32);
        l0.accounts.entry(direct_addr).or_default().code = Some(ov_bc.clone());

        let view_ov = db2.view(tip_hash, &l0).unwrap();
        let full_info = view_ov.basic_ref(full_addr).unwrap().unwrap();
        assert_eq!(full_info.balance, U256::from(123u64));
        assert_eq!(full_info.nonce, 9);
        assert_eq!(full_info.code_hash, ov_hash);

        let part_info = view_ov.basic_ref(contract).unwrap().unwrap();
        assert_eq!(part_info.balance, U256::from(500u64));
        assert_eq!(part_info.nonce, 7);
        assert_eq!(part_info.code_hash, ov_hash);

        let direct_info = view_ov.basic_ref(direct_addr).unwrap().unwrap();
        assert_eq!(direct_info.code_hash, ov_hash);

        drop(view_ov);
        drop(db2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn u3_item4_block_read_cache_coherence_l0_isolation_and_same_height_reorg_eviction() {
        use signet_libmdbx::WriteFlags;

        // 1. Bounded per-shard caps on `BlockReadCache`
        let bounded = BlockReadCache::with_bounds(B256::repeat_byte(0x41), 1, 2, 3);
        for i in 0u8..200 {
            let mut raw = [0u8; 20];
            raw[19] = i;
            let addr = Address::from(raw);
            bounded.insert_account(addr, None);
            bounded.insert_storage(addr, U256::from(i), U256::from(u64::from(i) + 1));
        }
        assert!(bounded.account_len() <= BLOCK_READ_CACHE_SHARDS * 2);
        assert!(bounded.storage_len() <= BLOCK_READ_CACHE_SHARDS * 3);

        // 2. End-to-end coherence on real MDBX:
        //    - same `block_hash` serves identical values from `BlockReadCache` with 0 extra MDBX reads
        //    - `L0Overlay` sits strictly above `BlockReadCache` and NEVER leaks mutations into base cache
        //    - `MdbxPlusTipDelta` never pollutes `BlockReadCache`
        //    - **same-height reorg** (`hash_a -> hash_b` at SAME height `N`) atomically evicts ALL stale slots!
        let dir = temp_dir("u3_item4_block_read_cache_reorg");
        let height = 26_701_004u64;
        let hash_a = B256::repeat_byte(0xaa);
        let hash_b = B256::repeat_byte(0xbb);
        let pool = Address::repeat_byte(0x44);
        let other = Address::repeat_byte(0x45);

        build_synthetic_reth_v2_mdbx(
            &dir,
            height,
            hash_a,
            false,
            &[(
                pool,
                RethAccount {
                    nonce: 5,
                    balance: U256::from(1_000u64),
                    code_hash: KECCAK_EMPTY,
                },
            )],
            &[
                (pool, U256::ZERO, U256::from(111u64)),
                (pool, U256::from(1u64), U256::from(222u64)),
            ],
            &[],
        );

        // Test reusable worker-local cursor + addr_hash_cache on CooperativeLibMdbx AND
        // live same-height reorg eviction on ReadOnlyMmap (which allows concurrent RW env commit).
        {
            let coop_db = StateDb::open_mdbx(
                &dir,
                MdbxOpenMode::CooperativeLibMdbx,
                StateDbConfig::default(),
            )
            .unwrap();
            let mode_a = coop_db.verify_tip_for_parent(hash_a).unwrap();
            let batch_tx = coop_db.open_batch_tx(&mode_a).unwrap().expect("coop batch_tx");
            let empty_l0 = L0Overlay::new();

            // Cold reads via `RoTxUnsync` batch tx populate `BlockReadCache(hash_a)`.
            let view_cold =
                coop_db.view_with_verified_mode_and_tx(hash_a, mode_a.clone(), &empty_l0, Some(&batch_tx));
            let acc_cold = view_cold.basic_ref(pool).unwrap().unwrap();
            assert_eq!(acc_cold.balance, U256::from(1_000u64));
            assert_eq!(acc_cold.nonce, 5);
            assert_eq!(view_cold.storage_ref(pool, U256::ZERO).unwrap(), U256::from(111u64));
            assert_eq!(view_cold.storage_ref(pool, U256::from(1u64)).unwrap(), U256::from(222u64));
            assert_eq!(view_cold.storage_ref(pool, U256::from(99u64)).unwrap(), U256::ZERO);
            let l2_after_cold = coop_db.metrics_snapshot().l2_mdbx_reads;
            assert!(l2_after_cold >= 4);

            // Warm reads on same `hash_a` MUST hit `BlockReadCache` with ZERO additional MDBX reads!
            let hits_before = coop_db.metrics_snapshot().l1_hits;
            let view_warm =
                coop_db.view_with_verified_mode_and_tx(hash_a, mode_a.clone(), &empty_l0, Some(&batch_tx));
            assert_eq!(view_warm.basic_ref(pool).unwrap(), Some(acc_cold.clone()));
            assert_eq!(view_warm.storage_ref(pool, U256::ZERO).unwrap(), U256::from(111u64));
            assert_eq!(view_warm.storage_ref(pool, U256::from(1u64)).unwrap(), U256::from(222u64));
            assert_eq!(view_warm.storage_ref(pool, U256::from(99u64)).unwrap(), U256::ZERO);
            assert_eq!(
                coop_db.metrics_snapshot().l2_mdbx_reads,
                l2_after_cold,
                "same block_hash reads must hit BlockReadCache with 0 extra MDBX reads"
            );
            assert!(coop_db.metrics_snapshot().l1_hits >= hits_before + 4);

            // `L0Overlay` overrides MUST sit strictly above `BlockReadCache` and NEVER leak into it!
            let mut l0_mut = L0Overlay::new();
            l0_mut.set_account_override(
                pool,
                L0AccountOverride {
                    balance: Some(U256::from(999_999u64)),
                    nonce: Some(42),
                    state_diff: [(U256::ZERO, U256::from(777_777u64))].into_iter().collect(),
                    ..Default::default()
                },
            );
            l0_mut.set_account_override(
                other,
                L0AccountOverride {
                    balance: Some(U256::from(888_888u64)),
                    nonce: Some(1),
                    state_diff: [(U256::from(2u64), U256::from(666_666u64))].into_iter().collect(),
                    ..Default::default()
                },
            );
            let view_mut =
                coop_db.view_with_verified_mode_and_tx(hash_a, mode_a.clone(), &l0_mut, Some(&batch_tx));
            assert_eq!(view_mut.basic_ref(pool).unwrap().unwrap().balance, U256::from(999_999u64));
            assert_eq!(view_mut.storage_ref(pool, U256::ZERO).unwrap(), U256::from(777_777u64));
            assert_eq!(view_mut.storage_ref(pool, U256::from(1u64)).unwrap(), U256::from(222u64));
            assert_eq!(view_mut.basic_ref(other).unwrap().unwrap().balance, U256::from(888_888u64));
            assert_eq!(view_mut.storage_ref(other, U256::from(2u64)).unwrap(), U256::from(666_666u64));

            // Base cache MUST remain 100% clean after `l0_mut` reads!
            let view_clean =
                coop_db.view_with_verified_mode_and_tx(hash_a, mode_a, &empty_l0, Some(&batch_tx));
            assert_eq!(view_clean.basic_ref(pool).unwrap().unwrap().balance, U256::from(1_000u64));
            assert_eq!(view_clean.basic_ref(pool).unwrap().unwrap().nonce, 5);
            assert_eq!(view_clean.storage_ref(pool, U256::ZERO).unwrap(), U256::from(111u64));
            assert_eq!(view_clean.basic_ref(other).unwrap(), None);
            assert_eq!(view_clean.storage_ref(other, U256::from(2u64)).unwrap(), U256::ZERO);

            // Same-height `set_block_head(height, hash_b)` MUST drop `hash_a` BlockReadCache!
            coop_db.set_block_head(height, hash_a, &[]);
            assert_eq!(
                coop_db.active_block_read_cache().map(|c| c.block_hash()),
                Some(hash_a)
            );
            coop_db.set_block_head(height, hash_b, &[]);
            assert!(
                coop_db.active_block_read_cache().is_none(),
                "same-height reorg set_block_head MUST drop stale BlockReadCache immediately"
            );
        }

        // Now test LIVE same-height reorg (`hash_a -> hash_b` at SAME height `height`) on a SINGLE
        // long-lived `StateDb` instance WITHOUT even calling `set_block_head`!
        let live_db =
            StateDb::open_mdbx(&dir, MdbxOpenMode::ReadOnlyMmap, StateDbConfig::default()).unwrap();
        let empty_l0 = L0Overlay::new();
        {
            let view_a = live_db.view(hash_a, &empty_l0).unwrap();
            assert_eq!(view_a.basic_ref(pool).unwrap().unwrap().balance, U256::from(1_000u64));
            assert_eq!(view_a.storage_ref(pool, U256::ZERO).unwrap(), U256::from(111u64));
            assert_eq!(view_a.storage_ref(pool, U256::from(1u64)).unwrap(), U256::from(222u64));
            assert_eq!(
                live_db.active_block_read_cache().map(|c| c.block_hash()),
                Some(hash_a)
            );
        }

        // Apply TipDelta at height+1: must NOT touch/pollute `BlockReadCache`!
        let hash_next = B256::repeat_byte(0xcc);
        let td = TipDeltaOverlay::from_verified_chain(
            height,
            hash_a,
            &[VerifiedBlockDelta {
                block_number: height + 1,
                block_hash: hash_next,
                parent_hash: hash_a,
                accounts: HashMap::new(),
                storages: [((pool, U256::ZERO), U256::from(555u64))].into_iter().collect(),
                bytecodes: HashMap::new(),
            }],
        )
        .unwrap();
        live_db.apply_verified_tip_delta(td).unwrap();
        assert!(live_db.active_block_read_cache().is_none());
        {
            let view_td = live_db.view(hash_next, &empty_l0).unwrap();
            assert!(matches!(view_td.mode(), VerifiedReadMode::MdbxPlusTipDelta { .. }));
            assert_eq!(view_td.storage_ref(pool, U256::ZERO).unwrap(), U256::from(555u64));
            assert!(
                live_db.active_block_read_cache().is_none(),
                "MdbxPlusTipDelta MUST NOT populate BlockReadCache"
            );
        }

        // Re-warm `BlockReadCache` on `hash_a` before triggering same-height reorg!
        {
            let view_a2 = live_db.view(hash_a, &empty_l0).unwrap();
            assert_eq!(view_a2.storage_ref(pool, U256::ZERO).unwrap(), U256::from(111u64));
            assert_eq!(
                live_db.active_block_read_cache().map(|c| c.block_hash()),
                Some(hash_a)
            );
        }

        // Perform SAME-HEIGHT REORG on MDBX (`height` stays identical, `hash_a -> hash_b`, new state)!
        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_ha = tx.open_db(Some("HashedAccounts")).unwrap();
            let db_hs = tx.open_db(Some("HashedStorages")).unwrap();
            let db_hn = tx.open_db(Some("HeaderNumbers")).unwrap();
            let db_ch_opt = tx.open_db(Some("CanonicalHeaders")).ok();

            let addr_h = keccak256(pool.as_slice());
            tx.put(
                db_ha,
                addr_h.as_slice(),
                &encode_compact_account(&RethAccount {
                    nonce: 9,
                    balance: U256::from(2_000u64),
                    code_hash: KECCAK_EMPTY,
                }),
                WriteFlags::empty(),
            )
            .unwrap();
            // Overwrite slot 0 (111 -> 333) and slot 1 (222 -> 444) by deleting old dupsort entries first.
            let mut cur = tx.cursor(db_hs).unwrap();
            if cur
                .get_both_range::<Cow<'_, [u8]>>(
                    addr_h.as_slice(),
                    &keccak256(U256::ZERO.to_be_bytes::<32>()).0,
                )
                .unwrap()
                .is_some()
            {
                cur.del().unwrap();
            }
            if cur
                .get_both_range::<Cow<'_, [u8]>>(
                    addr_h.as_slice(),
                    &keccak256(U256::from(1u64).to_be_bytes::<32>()).0,
                )
                .unwrap()
                .is_some()
            {
                cur.del().unwrap();
            }
            drop(cur);
            tx.put(
                db_hs,
                addr_h.as_slice(),
                &encode_compact_storage_entry(
                    &keccak256(U256::ZERO.to_be_bytes::<32>()).0,
                    U256::from(333u64),
                ),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_hs,
                addr_h.as_slice(),
                &encode_compact_storage_entry(
                    &keccak256(U256::from(1u64).to_be_bytes::<32>()).0,
                    U256::from(444u64),
                ),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.del(db_hn, hash_a.as_slice(), None).unwrap();
            tx.put(
                db_hn,
                hash_b.as_slice(),
                &height.to_le_bytes(),
                WriteFlags::empty(),
            )
            .unwrap();
            if let Some(db_ch) = db_ch_opt {
                tx.put(
                    db_ch,
                    &height.to_be_bytes(),
                    hash_b.as_slice(),
                    WriteFlags::empty(),
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }

        // Reading `hash_b` (SAME HEIGHT!) MUST atomically rotate `BlockReadCache` and return ZERO stale slots!
        let view_b = live_db.view(hash_b, &empty_l0).unwrap();
        let active_after = live_db
            .active_block_read_cache()
            .expect("hash_b view must activate fresh BlockReadCache");
        assert_eq!(active_after.block_hash(), hash_b);
        assert_eq!(
            active_after.storage_len(),
            0,
            "fresh BlockReadCache on same-height reorg MUST start completely empty"
        );
        let acc_b = view_b.basic_ref(pool).unwrap().unwrap();
        assert_eq!(acc_b.balance, U256::from(2_000u64));
        assert_eq!(acc_b.nonce, 9);
        assert_eq!(view_b.storage_ref(pool, U256::ZERO).unwrap(), U256::from(333u64));
        assert_eq!(view_b.storage_ref(pool, U256::from(1u64)).unwrap(), U256::from(444u64));

        // Old `hash_a` must now fail closed with `StaleTip`!
        assert!(matches!(
            live_db.verify_tip_for_parent(hash_a),
            Err(StateDbError::StaleTip { .. })
        ));

        drop(view_b);
        drop(live_db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn c11_state_db_metrics_cacheline_isolation_and_exact_multithread_totals() {
        assert_eq!(std::mem::align_of::<CachePaddedAtomicU64>(), 64);
        assert_eq!(std::mem::align_of::<PaddedMetricsShard>(), 64);
        assert!(std::mem::size_of::<PaddedMetricsShard>() >= 64);

        let db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let mut handles = Vec::new();
        for _ in 0..8 {
            let db_c = Arc::clone(&db);
            handles.push(std::thread::spawn(move || {
                for _ in 0..2_000 {
                    db_c.metrics.inc_l0_hit();
                    db_c.metrics.inc_l1_hit();
                    db_c.metrics.inc_l2_mdbx_read();
                    db_c.metrics.inc_l2_bytecode_read();
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let snap = db.metrics_snapshot();
        assert_eq!(snap.l0_hits, 16_000);
        assert_eq!(snap.l1_hits, 16_000);
        assert_eq!(snap.l2_mdbx_reads, 16_000);
        assert_eq!(snap.l2_bytecode_reads, 16_000);
        assert_eq!(db.metrics.load_l2_mdbx_reads(), 16_000);
    }

    #[test]
    fn c11_l0_overlay_from_canonical_state_diff_and_mmap_batch_tx_helpers() {
        use crate::exec_facts::StateDiffAccountOverride;

        // 1. Direct `L0Overlay::from_canonical_state_diff` preserves balance, nonce, code, state_clear, slots.
        let a1 = Address::repeat_byte(0x51);
        let a2 = Address::repeat_byte(0x52);
        let raw_code = vec![0x60, 0x2a, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3];
        let slot1 = B256::from(U256::from(7u64).to_be_bytes::<32>());
        let val1 = B256::from(U256::from(0xdead_beefu64).to_be_bytes::<32>());

        let mut diff = CanonicalStateDiff::default();
        let mut ov1 = StateDiffAccountOverride {
            balance: Some(U256::from(12345u64)),
            nonce: Some(9),
            code: Some(raw_code.clone()),
            ..Default::default()
        };
        ov1.slots.insert(slot1, val1);
        diff.accounts.insert(a1, ov1);

        let ov2 = StateDiffAccountOverride {
            state_clear: true,
            ..Default::default()
        };
        diff.accounts.insert(a2, ov2);

        let l0 = L0Overlay::from_canonical_state_diff(&diff).unwrap();
        let e1 = l0.accounts.get(&a1).expect("a1 present");
        assert_eq!(e1.balance, Some(U256::from(12345u64)));
        assert_eq!(e1.nonce, Some(9));
        let expected_ch = keccak256(&raw_code);
        assert_eq!(e1.code_hash, Some(expected_ch));
        assert!(l0.codes_by_hash.contains_key(&expected_ch));
        assert_eq!(
            e1.state_diff.get(&U256::from(7u64)),
            Some(&U256::from(0xdead_beefu64))
        );
        assert!(l0.accounts.get(&a2).unwrap().state_clear);

        // 2. `open_verified_batch_tx_for_parent` + `view_with_batch_tx` + `MmapMdbxReader` meta cache
        //    + `MmapBatchSnapshot::addr_hash_cache` coherence.
        let dir = temp_dir("c11_mmap_cache_and_batch_helper");
        let height = 26_701_200u64;
        let hash_a = B256::repeat_byte(0x71);
        let pool = Address::repeat_byte(0x72);
        build_synthetic_reth_v2_mdbx(
            &dir,
            height,
            hash_a,
            false,
            &[(
                pool,
                RethAccount {
                    nonce: 3,
                    balance: U256::from(5_000u64),
                    code_hash: KECCAK_EMPTY,
                },
            )],
            &[
                (pool, U256::ZERO, U256::from(101u64)),
                (pool, U256::from(1u64), U256::from(202u64)),
            ],
            &[],
        );

        let mmap_db =
            StateDb::open_mdbx(&dir, MdbxOpenMode::ReadOnlyMmap, StateDbConfig::default()).unwrap();
        // Repeat verify+batch open twice on identical meta_txnid -> hits `meta_cache` cleanly!
        for _ in 0..2 {
            let (mode, batch_tx) = mmap_db
                .open_verified_batch_tx_for_parent(hash_a)
                .expect("verified batch tx");
            assert!(batch_tx.is_some());
            let empty_l0 = L0Overlay::new();
            let view = mmap_db.view_with_batch_tx(hash_a, &mode, &empty_l0, batch_tx.as_ref());
            let acc = view.basic_ref(pool).unwrap().unwrap();
            assert_eq!(acc.balance, U256::from(5_000u64));
            assert_eq!(acc.nonce, 3);
            assert_eq!(
                view.storage_ref(pool, U256::ZERO).unwrap(),
                U256::from(101u64)
            );
            assert_eq!(
                view.storage_ref(pool, U256::from(1u64)).unwrap(),
                U256::from(202u64)
            );
        }

        drop(mmap_db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn c12_0_zero_hash_eviction_never_torn_reads() {
        let dir = temp_dir("c12_0_zero_hash_eviction");
        let height_1 = 26_730_000u64;
        let height_2 = height_1 + 1;
        let hash_1 = B256::repeat_byte(0x11);
        let hash_2 = B256::repeat_byte(0x22);

        let account = Address::repeat_byte(0x31);
        // `usdt` slot hashes to shard 14 (`0x0e ^ 0 == 14`); `weth` slot hashes to shard 5.
        let usdt = Address::repeat_byte(0x0e);
        let usdt_slot = U256::ZERO;
        assert_eq!(storage_shard_idx(usdt, usdt_slot), 14);

        let weth = Address::repeat_byte(0x05);
        let weth_slot = U256::ZERO;
        assert_eq!(storage_shard_idx(weth, weth_slot), 5);

        let usdt_old = U256::from(100_000u64);
        let usdt_fresh = U256::from(200_000u64);
        let weth_old = U256::from(300_000u64);
        let weth_fresh = U256::from(400_000u64);

        // V2 MDBX without `CanonicalHeaders` -> `status.tip_block_hash == None` -> `B256::ZERO`!
        build_synthetic_reth_v2_mdbx(
            &dir,
            height_1,
            hash_1,
            false,
            &[(
                account,
                RethAccount {
                    nonce: 1,
                    balance: U256::from(1_000u64),
                    code_hash: KECCAK_EMPTY,
                },
            )],
            &[(usdt, usdt_slot, usdt_old), (weth, weth_slot, weth_old)],
            &[],
        );

        let db =
            StateDb::open_mdbx(&dir, MdbxOpenMode::ReadOnlyMmap, StateDbConfig::default()).unwrap();
        let empty_l0 = L0Overlay::new();

        // Read height_1 via BOTH `open_verified_batch_tx_for_latest_tip` and `view_latest_persisted_mdbx_tip`.
        {
            let (p_hash, mode, batch_tx) = db.open_verified_batch_tx_for_latest_tip().unwrap();
            assert_eq!(p_hash, B256::ZERO);
            assert!(db.block_cache_for_verified_mode(p_hash, &mode).is_none());
            let view =
                db.view_with_verified_mode_tx_and_cache(p_hash, mode, &empty_l0, batch_tx.as_ref(), None);
            assert_eq!(view.basic_ref(account).unwrap().unwrap().nonce, 1);
            assert_eq!(view.storage_ref(usdt, usdt_slot).unwrap(), usdt_old);
            assert_eq!(view.storage_ref(weth, weth_slot).unwrap(), weth_old);
        }
        {
            let view = db.view_latest_persisted_mdbx_tip(&empty_l0).unwrap();
            assert_eq!(view.basic_ref(account).unwrap().unwrap().nonce, 1);
            assert_eq!(view.storage_ref(usdt, usdt_slot).unwrap(), usdt_old);
            assert_eq!(view.storage_ref(weth, weth_slot).unwrap(), weth_old);
        }
        assert_eq!(db.metrics_snapshot().l1_hits, 0);
        assert!(db.active_block_read_cache().is_none());

        // Advance MDBX to height_2: nonce 1 -> 2, fresh USDT, fresh WETH.
        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_ha = tx.open_db(Some("HashedAccounts")).unwrap();
            let db_hs = tx.open_db(Some("HashedStorages")).unwrap();
            let db_hn = tx.open_db(Some("HeaderNumbers")).unwrap();
            let db_cs = tx.open_db(Some("ChainState")).unwrap();
            let db_sc = tx.open_db(Some("StageCheckpoints")).unwrap();

            tx.put(
                db_ha,
                keccak256(account.as_slice()).as_slice(),
                &encode_compact_account(&RethAccount {
                    nonce: 2,
                    balance: U256::from(2_000u64),
                    code_hash: KECCAK_EMPTY,
                }),
                WriteFlags::empty(),
            )
            .unwrap();

            for (addr, slot, old_v, new_v) in [
                (usdt, usdt_slot, usdt_old, usdt_fresh),
                (weth, weth_slot, weth_old, weth_fresh),
            ] {
                let addr_h = keccak256(addr.as_slice());
                let slot_h = keccak256(slot.to_be_bytes::<32>()).0;
                let old_entry = encode_compact_storage_entry(&slot_h, old_v);
                let _ = tx.del(db_hs, addr_h.as_slice(), Some(&old_entry)).unwrap();
                let new_entry = encode_compact_storage_entry(&slot_h, new_v);
                tx.put(db_hs, addr_h.as_slice(), &new_entry, WriteFlags::empty())
                    .unwrap();
            }

            tx.put(
                db_hn,
                hash_2.as_slice(),
                &height_2.to_le_bytes(),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(db_cs, &[1u8], &height_2.to_le_bytes(), WriteFlags::empty())
                .unwrap();
            let bn_be = height_2.to_be_bytes();
            let bn_trim = strip_leading_zeros(&bn_be);
            let mut fin = vec![bn_trim.len() as u8];
            fin.extend_from_slice(bn_trim);
            tx.put(db_sc, b"Finish", &fin, WriteFlags::empty()).unwrap();
            tx.commit().unwrap();
        }

        // Drive natural shard-14 eviction pressure (`DEFAULT_L1_MAX_SLOTS / L1_NUM_SHARDS == 16_384` slots).
        let natural_shard_cap = DEFAULT_L1_MAX_SLOTS / L1_NUM_SHARDS;
        assert_eq!(natural_shard_cap, 16_384);
        {
            let (p_hash, mode, batch_tx) = db.open_verified_batch_tx_for_latest_tip().unwrap();
            assert_eq!(p_hash, B256::ZERO);
            let view =
                db.view_with_verified_mode_tx_and_cache(p_hash, mode, &empty_l0, batch_tx.as_ref(), None);
            for k in 1u64..=(natural_shard_cap as u64) {
                let slot = U256::from(k * 256);
                assert_eq!(storage_shard_idx(usdt, slot), 14);
                assert_eq!(view.storage_ref(usdt, slot).unwrap(), U256::ZERO);
            }
            // Path A (`open_verified_batch_tx_for_latest_tip`): 100% fresh, ZERO torn read!
            let acc = view.basic_ref(account).unwrap().unwrap();
            assert_eq!(acc.nonce, 2);
            assert_eq!(acc.balance, U256::from(2_000u64));
            assert_eq!(view.storage_ref(usdt, usdt_slot).unwrap(), usdt_fresh);
            assert_eq!(view.storage_ref(weth, weth_slot).unwrap(), weth_fresh);
        }

        // Path B (`view_latest_persisted_mdbx_tip`): 100% fresh, ZERO torn read!
        {
            let view = db.view_latest_persisted_mdbx_tip(&empty_l0).unwrap();
            let acc = view.basic_ref(account).unwrap().unwrap();
            assert_eq!(acc.nonce, 2);
            assert_eq!(acc.balance, U256::from(2_000u64));
            assert_eq!(view.storage_ref(usdt, usdt_slot).unwrap(), usdt_fresh);
            assert_eq!(view.storage_ref(weth, weth_slot).unwrap(), weth_fresh);
        }

        // Legacy `l1_shards` and `BlockReadCache` must NEVER have served hits under `B256::ZERO` / `DirectMdbxTip`.
        assert_eq!(db.metrics_snapshot().l1_hits, 0);
        assert!(db.active_block_read_cache().is_none());

        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn c12_0_zero_hash_cache_wrong_txnid_arc_rejected() {
        let dir = temp_dir("c12_0_cache_txnid_arc");
        let height = 26_730_050u64;
        let hash_a = B256::repeat_byte(0xa1);
        let pool = Address::repeat_byte(0x61);
        let other = Address::repeat_byte(0x62);

        build_synthetic_reth_v2_mdbx(
            &dir,
            height,
            hash_a,
            false,
            &[(
                pool,
                RethAccount {
                    nonce: 1,
                    balance: U256::from(1_000u64),
                    code_hash: KECCAK_EMPTY,
                },
            )],
            &[(pool, U256::ZERO, U256::from(111u64))],
            &[],
        );

        let db1 =
            StateDb::open_mdbx(&dir, MdbxOpenMode::ReadOnlyMmap, StateDbConfig::default()).unwrap();
        let db2 =
            StateDb::open_mdbx(&dir, MdbxOpenMode::ReadOnlyMmap, StateDbConfig::default()).unwrap();
        assert_ne!(
            db1.db_instance_id(),
            db2.db_instance_id(),
            "each StateDb must have a distinct monotonic db_instance_id"
        );

        let empty_l0 = L0Overlay::new();
        let (mode1, tx1_opt) = db1.open_verified_batch_tx_for_parent(hash_a).unwrap();
        let tx1 = tx1_opt.expect("db1 batch_tx");
        let txnid_1 = mode1.pinned_txnid().unwrap();
        assert_eq!(tx1.db_instance_id(), db1.db_instance_id());
        assert_eq!(tx1.meta_txnid(), txnid_1);

        let cache_t1 = db1
            .block_cache_for_verified_mode(hash_a, &mode1)
            .expect("db1 active block cache");
        assert_eq!(cache_t1.db_instance_id(), db1.db_instance_id());
        assert_eq!(cache_t1.meta_txnid(), txnid_1);

        // Warm `cache_t1` with txnid_1 values AND poison an unrelated slot/account to detect cross-instance leak.
        {
            let v1 = db1.view_with_verified_mode_tx_and_cache(
                hash_a,
                mode1.clone(),
                &empty_l0,
                Some(&tx1),
                Some(Arc::clone(&cache_t1)),
            );
            assert_eq!(v1.basic_ref(pool).unwrap().unwrap().nonce, 1);
            assert_eq!(v1.storage_ref(pool, U256::ZERO).unwrap(), U256::from(111u64));
        }
        cache_t1.insert_storage(pool, U256::from(1u64), U256::from(999_999u64));
        cache_t1.insert_account(
            other,
            Some(AccountInfo {
                nonce: 77,
                balance: U256::from(888_888u64),
                code_hash: KECCAK_EMPTY,
                code: None,
                account_id: None,
            }),
        );

        // 1. Different `StateDb` instance (`db2`) with `db1`'s `Arc<BlockReadCache>` (even same hash & txnid!):
        //    MUST ignore `cache_t1` (never read poisoned data, never insert into `cache_t1`).
        let (mode2, tx2_opt) = db2.open_verified_batch_tx_for_parent(hash_a).unwrap();
        let tx2 = tx2_opt.expect("db2 batch_tx");
        {
            let v_cross = db2.view_with_verified_mode_tx_and_cache(
                hash_a,
                mode2.clone(),
                &empty_l0,
                Some(&tx2),
                Some(Arc::clone(&cache_t1)),
            );
            assert_eq!(
                v_cross.storage_ref(pool, U256::from(1u64)).unwrap(),
                U256::ZERO,
                "db2 MUST NOT serve poisoned slot from db1's BlockReadCache"
            );
            assert_eq!(
                v_cross.basic_ref(other).unwrap(),
                None,
                "db2 MUST NOT serve poisoned account from db1's BlockReadCache"
            );
            assert_eq!(
                v_cross.storage_ref(pool, U256::from(2u64)).unwrap(),
                U256::ZERO
            );
            assert_eq!(
                cache_t1.get_storage(pool, U256::from(2u64)),
                None,
                "db2 MUST NOT insert into mismatched db1 BlockReadCache"
            );
        }

        // 2. Mismatched `MdbxBatchTx` (different `db_instance_id`) MUST fail closed with ConcurrentMutation!
        {
            let v_bad_tx = db2.view_with_verified_mode_tx_and_cache(
                hash_a,
                mode2,
                &empty_l0,
                Some(&tx1),
                None,
            );
            assert!(matches!(
                v_bad_tx.basic_ref(pool),
                Err(StateDbError::ConcurrentMutation(_))
            ));
            assert!(matches!(
                v_bad_tx.storage_ref(pool, U256::ZERO),
                Err(StateDbError::ConcurrentMutation(_))
            ));
            assert!(matches!(
                v_bad_tx.code_by_hash_ref(B256::repeat_byte(0x55)),
                Err(StateDbError::ConcurrentMutation(_))
            ));
            assert!(matches!(
                v_bad_tx.block_hash_ref(height),
                Err(StateDbError::ConcurrentMutation(_))
            ));
        }

        // Advance MDBX `meta_txnid` (`txnid_1 -> txnid_2`) at SAME `hash_a` with updated state.
        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_ha = tx.open_db(Some("HashedAccounts")).unwrap();
            let db_hs = tx.open_db(Some("HashedStorages")).unwrap();
            let addr_h = keccak256(pool.as_slice());
            let slot0_h = keccak256(U256::ZERO.to_be_bytes::<32>()).0;
            tx.put(
                db_ha,
                addr_h.as_slice(),
                &encode_compact_account(&RethAccount {
                    nonce: 2,
                    balance: U256::from(2_000u64),
                    code_hash: KECCAK_EMPTY,
                }),
                WriteFlags::empty(),
            )
            .unwrap();
            let old_e = encode_compact_storage_entry(&slot0_h, U256::from(111u64));
            let _ = tx.del(db_hs, addr_h.as_slice(), Some(&old_e)).unwrap();
            let new_e = encode_compact_storage_entry(&slot0_h, U256::from(222u64));
            tx.put(db_hs, addr_h.as_slice(), &new_e, WriteFlags::empty())
                .unwrap();
            tx.commit().unwrap();
        }

        let (mode_t2, tx_t2_opt) = db1.open_verified_batch_tx_for_parent(hash_a).unwrap();
        let tx_t2 = tx_t2_opt.expect("db1 txnid_2 batch_tx");
        let txnid_2 = mode_t2.pinned_txnid().unwrap();
        assert!(txnid_2 > txnid_1);

        // 3. Stale `Arc<BlockReadCache>` from older `meta_txnid` (`txnid_1`) passed into SAME `db1`
        //    at `txnid_2` (same `hash_a`!): MUST ignore stale cache and serve fresh MDBX state!
        {
            let v_stale_cache = db1.view_with_verified_mode_tx_and_cache(
                hash_a,
                mode_t2.clone(),
                &empty_l0,
                Some(&tx_t2),
                Some(Arc::clone(&cache_t1)),
            );
            let acct = v_stale_cache.basic_ref(pool).unwrap().unwrap();
            assert_eq!(acct.nonce, 2, "stale txnid BlockReadCache MUST NOT serve nonce=1");
            assert_eq!(acct.balance, U256::from(2_000u64));
            assert_eq!(
                v_stale_cache.storage_ref(pool, U256::ZERO).unwrap(),
                U256::from(222u64),
                "stale txnid BlockReadCache MUST NOT serve slot0=111"
            );
            assert_eq!(
                v_stale_cache.storage_ref(pool, U256::from(3u64)).unwrap(),
                U256::ZERO
            );
            assert_eq!(
                cache_t1.get_storage(pool, U256::from(3u64)),
                None,
                "stale txnid BlockReadCache MUST NOT receive inserts from newer txnid"
            );
        }

        // 4. Passing `cache_t1` with `parent_hash == B256::ZERO` OR non-`DirectMdbxTip` mode
        //    MUST NOT panic (no debug_assert!) and MUST ignore `cache_t1` cleanly!
        {
            let v_zero = db1.view_with_verified_mode_tx_and_cache(
                B256::ZERO,
                mode_t2.clone(),
                &empty_l0,
                Some(&tx_t2),
                Some(Arc::clone(&cache_t1)),
            );
            assert_eq!(v_zero.basic_ref(pool).unwrap().unwrap().nonce, 2);
            assert_eq!(
                v_zero.storage_ref(pool, U256::ZERO).unwrap(),
                U256::from(222u64)
            );

            let hash_next = B256::repeat_byte(0xa2);
            let td = Arc::new(
                TipDeltaOverlay::from_verified_chain(
                    height,
                    hash_a,
                    &[VerifiedBlockDelta {
                        block_number: height + 1,
                        block_hash: hash_next,
                        parent_hash: hash_a,
                        accounts: HashMap::new(),
                        storages: [((pool, U256::ZERO), U256::from(333u64))]
                            .into_iter()
                            .collect(),
                        bytecodes: HashMap::new(),
                    }],
                )
                .unwrap(),
            );
            let mode_td = VerifiedReadMode::MdbxPlusTipDelta {
                mdbx_persisted_block: height,
                meta_txnid: txnid_2,
                overlay: td,
            };
            let v_td = db1.view_with_verified_mode_tx_and_cache(
                hash_next,
                mode_td,
                &empty_l0,
                Some(&tx_t2),
                Some(Arc::clone(&cache_t1)),
            );
            assert_eq!(
                v_td.storage_ref(pool, U256::ZERO).unwrap(),
                U256::from(333u64)
            );
            assert_eq!(
                v_td.storage_ref(pool, U256::from(1u64)).unwrap(),
                U256::ZERO,
                "MdbxPlusTipDelta MUST ignore mismatched BlockReadCache (never serve poisoned slot 1)"
            );
        }

        // 5. Mismatched `MdbxBatchTx` (older `meta_txnid = txnid_1`) passed into SAME `db1` with
        //    `mode_t2` (EVEN with a valid warm `cache_t2`!) MUST fail closed with ConcurrentMutation!
        let cache_t2 = db1
            .block_cache_for_verified_mode(hash_a, &mode_t2)
            .expect("db1 active txnid_2 cache");
        cache_t2.insert_storage(pool, U256::ZERO, U256::from(222u64));
        {
            let v_stale_tx = db1.view_with_verified_mode_tx_and_cache(
                hash_a,
                mode_t2,
                &empty_l0,
                Some(&tx1),
                Some(cache_t2),
            );
            assert!(matches!(
                v_stale_tx.basic_ref(pool),
                Err(StateDbError::ConcurrentMutation(_))
            ));
            assert!(matches!(
                v_stale_tx.storage_ref(pool, U256::ZERO),
                Err(StateDbError::ConcurrentMutation(_))
            ));
        }

        drop(tx1);
        drop(tx2);
        drop(tx_t2);
        drop(db1);
        drop(db2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn c12_0_same_height_alternate_hash_rejected() {
        let dir = temp_dir("c12_0_same_height_alt_hash");
        let height = 26_730_100u64;
        let hash_a = B256::repeat_byte(0xaa);
        let hash_b = B256::repeat_byte(0xbb);
        let hash_next = B256::repeat_byte(0xcc);

        build_synthetic_reth_v2_mdbx(&dir, height, hash_a, false, &[], &[], &[]);

        // Populate `CanonicalHeaders[N] = A` AND `HeaderNumbers[B] = N` (same-height alternate hash!).
        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_ch = tx
                .create_db(Some("CanonicalHeaders"), DatabaseFlags::empty())
                .unwrap();
            let db_hn = tx.open_db(Some("HeaderNumbers")).unwrap();
            tx.put(
                db_ch,
                &height.to_be_bytes(),
                hash_a.as_slice(),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_hn,
                hash_b.as_slice(),
                &height.to_le_bytes(),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.commit().unwrap();
        }

        for open_mode in [MdbxOpenMode::ReadOnlyMmap, MdbxOpenMode::CooperativeLibMdbx] {
            let db = StateDb::open_mdbx(&dir, open_mode, StateDbConfig::default()).unwrap();
            let reader = db.mdbx_reader().unwrap();
            let status = reader.inspect_tip().unwrap();
            assert_eq!(status.persisted_block, height);
            assert_eq!(status.tip_block_hash, Some(hash_a));

            // 1. With `status.tip_block_hash == Some(A)`: MUST accept A and IMMEDIATELY reject B!
            assert!(
                reader.verify_hash_matches_tip(&status, hash_a).unwrap(),
                "{open_mode:?} must accept canonical tip hash A"
            );
            assert!(
                !reader.verify_hash_matches_tip(&status, hash_b).unwrap(),
                "{open_mode:?} MUST reject same-height alternate hash B when tip_block_hash == Some(A)"
            );

            // 2. With `tip_block_hash == None`: MUST check `CanonicalHeaders[N]` BEFORE `HeaderNumbers`
            //    and STILL reject B!
            let status_no_tip = MdbxTipStatus {
                tip_block_hash: None,
                ..status.clone()
            };
            assert!(
                reader
                    .verify_hash_matches_tip(&status_no_tip, hash_a)
                    .unwrap(),
                "{open_mode:?} must accept A via CanonicalHeaders[N]"
            );
            assert!(
                !reader
                    .verify_hash_matches_tip(&status_no_tip, hash_b)
                    .unwrap(),
                "{open_mode:?} MUST reject B via CanonicalHeaders[N] before HeaderNumbers"
            );

            // 3. `StateDb::verify_tip_for_parent` MUST accept A and fail closed with `StaleTip` on B!
            assert!(matches!(
                db.verify_tip_for_parent(hash_a),
                Ok(VerifiedReadMode::DirectMdbxTip { mdbx_persisted_block, .. }) if mdbx_persisted_block == height
            ));
            assert!(
                matches!(
                    db.verify_tip_for_parent(hash_b),
                    Err(StateDbError::StaleTip { .. })
                ),
                "{open_mode:?} verify_tip_for_parent MUST fail closed with StaleTip on alternate hash B"
            );
        }

        // Also add `CanonicalHeaders[N+1] = hash_next` while `Finish` stays at `N` so `inspect_tip()`
        // naturally yields `tip_block_hash == None` while `CanonicalHeaders[N] == A` and `HeaderNumbers[B] == N`.
        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_ch = tx.open_db(Some("CanonicalHeaders")).unwrap();
            tx.put(
                db_ch,
                &(height + 1).to_be_bytes(),
                hash_next.as_slice(),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.commit().unwrap();
        }
        for open_mode in [MdbxOpenMode::ReadOnlyMmap, MdbxOpenMode::CooperativeLibMdbx] {
            let db = StateDb::open_mdbx(&dir, open_mode, StateDbConfig::default()).unwrap();
            let reader = db.mdbx_reader().unwrap();
            let status = reader.inspect_tip().unwrap();
            assert_eq!(status.persisted_block, height);
            assert_eq!(status.tip_block_hash, None);
            assert!(reader.verify_hash_matches_tip(&status, hash_a).unwrap());
            assert!(!reader.verify_hash_matches_tip(&status, hash_b).unwrap());
            assert!(matches!(
                db.verify_tip_for_parent(hash_b),
                Err(StateDbError::StaleTip { .. })
            ));
        }

        // Confirm Reth V2 static-file header fallback (no `CanonicalHeaders` entry) still works cleanly.
        let v2_dir = temp_dir("c12_0_v2_header_numbers_fallback");
        build_synthetic_reth_v2_mdbx(&v2_dir, height, hash_a, false, &[], &[], &[]);
        for open_mode in [MdbxOpenMode::ReadOnlyMmap, MdbxOpenMode::CooperativeLibMdbx] {
            let db = StateDb::open_mdbx(&v2_dir, open_mode, StateDbConfig::default()).unwrap();
            let reader = db.mdbx_reader().unwrap();
            let status = reader.inspect_tip().unwrap();
            assert_eq!(status.tip_block_hash, None);
            assert!(reader.verify_hash_matches_tip(&status, hash_a).unwrap());
            assert!(!reader.verify_hash_matches_tip(&status, hash_b).unwrap());
        }

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&v2_dir);
    }

    #[test]
    fn c12_1_statedb_offline_sqlite_backend_serves_r2_and_r3a_without_seeder() {
        let dir = temp_dir("c12_1_statedb_offline_sqlite");
        let sqlite_path = dir.join("recorded-tape.sqlite");

        let bh100 = B256::repeat_byte(0xa0);
        let bh101 = B256::repeat_byte(0xa1);
        let bh102 = B256::repeat_byte(0xa2);
        let unknown_bh = B256::repeat_byte(0xff);

        let contract = Address::repeat_byte(0x42);
        let eoa = Address::repeat_byte(0x77);
        let ephemeral = Address::repeat_byte(0x99);
        let slot0 = U256::from(0u64);
        let slot1 = U256::from(1u64);
        let slot2 = U256::from(2u64);

        let raw_code = vec![0x60, 0x2a, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3];
        let code_hash = keccak256(&raw_code);
        let analyzed = Bytecode::new_raw_checked(Bytes::from(raw_code.clone())).unwrap();

        let recorder = StateDbReadRecorder::new();
        recorder.set_metadata("schema", "c12.tape.sqlite.v1");
        let coinbase = Address::repeat_byte(0xcc);
        let prevrandao = B256::repeat_byte(0xdd);
        recorder.record_block_header(
            &BlockHeaderSummary {
                number: 100,
                hash: bh100,
                parent_hash: B256::repeat_byte(0x9f),
                timestamp_sec: 1_798_500_000,
                base_fee_per_gas_wei: 1_000_000_000,
                gas_limit: 36_000_000,
                gas_used: 12_000_000,
                slot: None,
            },
            coinbase,
            prevrandao,
        );
        recorder.record_block_header(
            &BlockHeaderSummary {
                number: 101,
                hash: bh101,
                parent_hash: bh100,
                timestamp_sec: 1_798_500_012,
                base_fee_per_gas_wei: 1_200_000_000,
                gas_limit: 36_000_000,
                gas_used: 15_000_000,
                slot: None,
            },
            coinbase,
            prevrandao,
        );
        recorder.record_block_header(
            &BlockHeaderSummary {
                number: 102,
                hash: bh102,
                parent_hash: bh101,
                timestamp_sec: 1_798_500_024,
                base_fee_per_gas_wei: 1_500_000_000,
                gas_limit: 36_000_000,
                gas_used: 18_000_000,
                slot: None,
            },
            coinbase,
            prevrandao,
        );

        // Record multi-block accounts, bytecodes, and storage slots (including cleared-to-zero
        // slot delta and deleted/created account delta).
        recorder.record_bytecode(code_hash, &analyzed);
        let acct_c_100 = AccountInfo {
            balance: U256::from(1_000u64),
            nonce: 1,
            code_hash,
            code: None,
            account_id: None,
        };
        let acct_c_101 = AccountInfo {
            balance: U256::from(2_500u64),
            nonce: 2,
            code_hash,
            code: None,
            account_id: None,
        };
        let acct_eoa_100 = AccountInfo {
            balance: U256::from(9_000u64),
            nonce: 7,
            code_hash: KECCAK_EMPTY,
            code: None,
            account_id: None,
        };
        recorder.record_account(100, contract, Some(&acct_c_100));
        recorder.record_account(101, contract, Some(&acct_c_101));
        recorder.record_account(102, contract, Some(&acct_c_101)); // unchanged at 102
        recorder.record_account(100, eoa, Some(&acct_eoa_100));
        recorder.record_account(100, ephemeral, None);
        recorder.record_account(
            102,
            ephemeral,
            Some(&AccountInfo {
                balance: U256::from(77u64),
                nonce: 1,
                code_hash: KECCAK_EMPTY,
                code: None,
                account_id: None,
            }),
        );

        recorder.record_storage(100, contract, slot0, U256::from(111u64));
        recorder.record_storage(101, contract, slot0, U256::from(222u64));
        recorder.record_storage(102, contract, slot0, U256::ZERO); // cleared to zero at 102!
        recorder.record_storage(100, contract, slot1, U256::from(555u64));
        recorder.record_storage(101, contract, slot2, U256::from(888u64)); // first observed at 101

        let stats = recorder
            .flush_to_sqlite(&sqlite_path)
            .expect("flush recorded sqlite fixture");
        assert_eq!(stats.base_block, 100);
        assert_eq!(stats.headers_written, 4); // 99 (parent_hash of 100) + 100 + 101 + 102
        assert_eq!(stats.bytecodes_written, 1);
        assert!(stats.account_deltas_written >= 2);
        assert!(stats.storage_deltas_written >= 2);

        // Open native offline SQLite `StateDb` (ZERO PreSizingStateSeeder, ZERO MDBX!).
        let fixture =
            Arc::new(OfflineSqliteStateFixture::open_readonly(&sqlite_path).expect("open fixture"));
        assert!(fixture.all_block_headers().expect("all headers").len() >= 3);
        let db = StateDb::open_offline_sqlite(Arc::clone(&fixture)).expect("open_offline_sqlite");
        assert!(db.has_offline_sqlite());
        assert!(!db.has_mdbx());
        assert_eq!(db.is_offline_sqlite_mode(bh100), Some(100));
        assert_eq!(db.is_offline_sqlite_mode(bh101), Some(101));
        assert_eq!(db.is_offline_sqlite_mode(bh102), Some(102));
        assert_eq!(db.is_offline_sqlite_mode(unknown_bh), None);
        assert!(matches!(
            db.verify_tip_for_parent(bh100),
            Ok(VerifiedReadMode::OfflineSqlite {
                block_number: 100,
                block_hash
            }) if block_hash == bh100
        ));

        // Fail closed with `StaleTip` on unknown block hash or B256::ZERO!
        assert!(matches!(
            db.verify_tip_for_parent(unknown_bh),
            Err(StateDbError::StaleTip { .. })
        ));
        assert!(matches!(
            db.verify_tip_for_parent(B256::ZERO),
            Err(StateDbError::StaleTip { .. })
        ));

        // Verify exact point-in-time reads across heights 100 -> 101 -> 102 with L0 overlay!
        let mut l0 = L0Overlay::default();
        let ov_slot = U256::from(99u64);
        let mut ov_diff = FastHashMap::default();
        ov_diff.insert(ov_slot, U256::from(7777u64));
        l0.accounts.insert(
            contract,
            L0AccountOverride {
                state_diff: ov_diff,
                ..L0AccountOverride::default()
            },
        );

        let v100 = db.view(bh100, &l0).expect("view@100");
        assert_eq!(v100.basic_ref(contract).unwrap().unwrap().balance, U256::from(1_000u64));
        assert_eq!(v100.basic_ref(contract).unwrap().unwrap().nonce, 1);
        assert!(v100.basic_ref(ephemeral).unwrap().is_none());
        assert_eq!(v100.storage_ref(contract, slot0).unwrap(), U256::from(111u64));
        assert_eq!(v100.storage_ref(contract, slot1).unwrap(), U256::from(555u64));
        assert_eq!(v100.storage_ref(contract, ov_slot).unwrap(), U256::from(7777u64));
        assert_eq!(
            v100.code_by_hash_ref(code_hash).unwrap().original_bytes().as_ref(),
            raw_code.as_slice()
        );
        assert_eq!(v100.block_hash_ref(100).unwrap(), bh100);
        // Future block hash must NOT be exposed at height 100!
        assert!(matches!(
            v100.block_hash_ref(101),
            Err(StateDbError::MissingBlockHash(101))
        ));
        // BlockReadCache MUST bind to `(db_instance_id, bh100, 100)` and NEVER touch `l1_shards`!
        let cache100 = db.active_block_read_cache().expect("bound BlockReadCache@100");
        assert_eq!(cache100.db_instance_id(), db.db_instance_id());
        assert_eq!(cache100.block_hash(), bh100);
        assert_eq!(cache100.meta_txnid(), 100);
        assert!(cache100.account_len() >= 1);
        assert!(cache100.storage_len() >= 2);
        for shard in &db.l1_shards {
            let g = shard.0.read().unwrap();
            assert!(g.accounts.is_empty(), "OfflineSqlite MUST NOT touch l1_shards.accounts");
            assert!(g.storages.is_empty(), "OfflineSqlite MUST NOT touch l1_shards.storages");
        }

        // Advance to block 101: BlockReadCache atomically rotates and delta values apply!
        let v101 = db.view(bh101, &l0).expect("view@101");
        assert_eq!(v101.basic_ref(contract).unwrap().unwrap().balance, U256::from(2_500u64));
        assert_eq!(v101.basic_ref(contract).unwrap().unwrap().nonce, 2);
        assert_eq!(v101.storage_ref(contract, slot0).unwrap(), U256::from(222u64));
        assert_eq!(v101.storage_ref(contract, slot2).unwrap(), U256::from(888u64));
        assert_eq!(v101.block_hash_ref(100).unwrap(), bh100);
        assert_eq!(v101.block_hash_ref(101).unwrap(), bh101);
        let cache101 = db.active_block_read_cache().expect("bound BlockReadCache@101");
        assert_eq!(cache101.block_hash(), bh101);
        assert_eq!(cache101.meta_txnid(), 101);

        // Advance to block 102: zeroed storage delta + created account delta both reflect cleanly!
        let v102 = db.view(bh102, &l0).expect("view@102");
        assert_eq!(v102.storage_ref(contract, slot0).unwrap(), U256::ZERO);
        assert_eq!(v102.basic_ref(ephemeral).unwrap().unwrap().balance, U256::from(77u64));
        assert_eq!(v102.basic_ref(eoa).unwrap().unwrap().balance, U256::from(9_000u64));
        for shard in &db.l1_shards {
            let g = shard.0.read().unwrap();
            assert!(g.accounts.is_empty(), "OfflineSqlite MUST NOT touch l1_shards.accounts");
            assert!(g.storages.is_empty(), "OfflineSqlite MUST NOT touch l1_shards.storages");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn c12_3a_state_db_uses_sharded_immutable_bytecode_cache_without_persistent_rwlock() {
        // Verify Dedup #6: ALL StateDb bytecode paths (cache_bytecode_with_hash,
        // seed_verified_block_state, insert_memory_account, merge_memory_state_batch,
        // view, and strict_seeded_view) unify onto the single 64-shard ImmutableBytecodeCache
        // with zero per-StateDb single-lock RwLock<PersistentBytecodeCache>.
        let make_unique_code = |tag: &[u8]| -> (B256, Bytecode, Vec<u8>) {
            let mut raw = vec![0x7f];
            let mut padded = [0x42u8; 32];
            let copy_len = tag.len().min(32);
            padded[..copy_len].copy_from_slice(&tag[..copy_len]);
            raw.extend_from_slice(&padded);
            raw.extend_from_slice(&[0x50, 0x5b, 0x00]); // POP JUMPDEST STOP
            let hash = keccak256(&raw);
            let bc = Bytecode::new_raw_checked(Bytes::from(raw.clone())).expect("valid bytecode");
            (hash, bc, raw)
        };

        let db_a = StateDb::new_memory_only(StateDbConfig::default());
        let db_b = StateDb::new_memory_only(StateDbConfig::default());
        let parent_a = B256::repeat_byte(0xc1);
        let parent_b = B256::repeat_byte(0xc2);
        let l0 = L0Overlay::new();

        // 1. `cache_bytecode_with_hash` populates global 64-shard ImmutableBytecodeCache directly.
        let (h1, bc1, raw1) = make_unique_code(b"c12_3a_dedup6_cache_bc_1");
        assert!(global_immutable_bytecode_cache().get(h1).is_none());
        db_a.cache_bytecode_with_hash(h1, bc1.clone());
        let hit1 = global_immutable_bytecode_cache()
            .get(h1)
            .expect("cache_bytecode_with_hash must populate global sharded cache");
        assert_eq!(hit1.original_bytes().as_ref(), raw1.as_slice());

        // 2. `seed_verified_block_state` on db_a makes bytecode immediately visible in
        //    `global_immutable_bytecode_cache()` AND readable via a separate `db_b` instance!
        let (h2, bc2, raw2) = make_unique_code(b"c12_3a_dedup6_seeded_bc_2");
        let addr_a = Address::repeat_byte(0xa1);
        db_a.seed_verified_block_state(
            100,
            parent_a,
            [(
                addr_a,
                Some(AccountInfo {
                    balance: U256::from(1u64),
                    nonce: 1,
                    code_hash: h2,
                    code: None,
                    account_id: None,
                }),
            )],
            [],
            [(h2, bc2.clone())],
            &[],
        );
        assert_eq!(
            global_immutable_bytecode_cache()
                .get(h2)
                .expect("seeded bytecode must live in global sharded cache")
                .original_bytes()
                .as_ref(),
            raw2.as_slice()
        );
        db_b.init_memory_block_state(101, parent_b, &[]);
        let view_b = db_b.view(parent_b, &l0).expect("db_b view");
        assert_eq!(
            view_b
                .code_by_hash_ref(h2)
                .expect("db_b must read unified sharded bytecode without duplicating RAM")
                .original_bytes()
                .as_ref(),
            raw2.as_slice()
        );

        // 3. `insert_memory_account` and `merge_memory_state_batch` populate the exact same
        //    64-shard cache, while an uncached hash still fails closed on `strict_seeded_view`.
        let (h3, bc3, raw3) = make_unique_code(b"c12_3a_dedup6_mem_acct_3");
        let (h4, bc4, raw4) = make_unique_code(b"c12_3a_dedup6_batch_bc_4");
        let (h_missing, _, _) = make_unique_code(b"c12_3a_dedup6_missing_5");
        let addr_3 = Address::repeat_byte(0xa3);
        let addr_4 = Address::repeat_byte(0xa4);
        db_b.insert_memory_account(
            parent_b,
            addr_3,
            Some(AccountInfo {
                balance: U256::ZERO,
                nonce: 1,
                code_hash: h3,
                code: None,
                account_id: None,
            }),
            Some(bc3),
        )
        .expect("insert_memory_account");
        db_b.merge_memory_state_batch(
            parent_b,
            [(
                addr_4,
                Some(AccountInfo {
                    balance: U256::ZERO,
                    nonce: 1,
                    code_hash: h4,
                    code: None,
                    account_id: None,
                }),
                Some(bc4),
            )],
            [],
            &[],
        )
        .expect("merge_memory_state_batch");

        let strict_b = db_b.strict_seeded_view(parent_b, &l0).expect("strict view");
        assert_eq!(
            strict_b
                .code_by_hash_ref(h3)
                .expect("strict view hits sharded cache for h3")
                .original_bytes()
                .as_ref(),
            raw3.as_slice()
        );
        assert_eq!(
            strict_b
                .code_by_hash_ref(h4)
                .expect("strict view hits sharded cache for h4")
                .original_bytes()
                .as_ref(),
            raw4.as_slice()
        );
        assert!(matches!(
            strict_b.code_by_hash_ref(h_missing),
            Err(StateDbError::MissingSeededState { kind: "code", .. })
        ));

        // 4. Concurrent multi-thread inserts/reads across shards on shared StateDb succeed cleanly.
        let shared_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let mut handles = Vec::new();
        for t in 0..4usize {
            let db_ref = Arc::clone(&shared_db);
            handles.push(std::thread::spawn(move || {
                for i in 0..16usize {
                    let tag = format!("c12_3a_mt_shard_{t}_{i}");
                    let (h, bc, raw) = make_unique_code(tag.as_bytes());
                    db_ref.cache_bytecode_with_hash(h, bc);
                    let got = global_immutable_bytecode_cache()
                        .get(h)
                        .expect("concurrent sharded cache hit");
                    assert_eq!(got.original_bytes().as_ref(), raw.as_slice());
                }
            }));
        }
        for h in handles {
            h.join().expect("worker thread must not panic");
        }
    }

    #[test]
    fn c13_bytecode_env_opcode_scan_skips_push_immediates() {
        // Empty bytecode -> false
        assert!(!bytecode_has_env_sensitive_opcode(&[]));

        // PUSH1..PUSH32 immediate payloads containing 0x44 (PREVRANDAO) and 0x3a (GASPRICE)
        // must NEVER cause false positives!
        assert!(!bytecode_has_env_sensitive_opcode(&[0x60, 0x44, 0x00]));
        assert!(!bytecode_has_env_sensitive_opcode(&[0x60, 0x3a, 0x00]));
        assert!(!bytecode_has_env_sensitive_opcode(&[0x61, 0x44, 0x3a, 0x50, 0x00]));

        let mut push32_clean = vec![0x7f];
        push32_clean.extend_from_slice(&[0x44, 0x3a, 0x44, 0x3a, 0x60, 0x7f, 0x44, 0x3a]);
        push32_clean.extend_from_slice(&[0x44; 24]);
        push32_clean.push(0x50); // POP
        push32_clean.push(0x00); // STOP
        assert!(!bytecode_has_env_sensitive_opcode(&push32_clean));

        // Truncated PUSH at end of bytecode must not panic or false-positive.
        assert!(!bytecode_has_env_sensitive_opcode(&[0x61, 0x44]));
        assert!(!bytecode_has_env_sensitive_opcode(&[0x7f, 0x3a, 0x44, 0x3a]));

        // Ordinary UniV2/V3 opcodes (TIMESTAMP 0x42, NUMBER 0x43, GAS 0x5a, COINBASE 0x41,
        // BASEFEE 0x48, PUSH0 0x5f) must NOT be flagged alone.
        assert!(!bytecode_has_env_sensitive_opcode(&[
            0x41, 0x50, // COINBASE; POP
            0x42, 0x50, // TIMESTAMP; POP
            0x43, 0x50, // NUMBER; POP
            0x48, 0x50, // BASEFEE; POP
            0x5a, 0x50, // GAS; POP
            0x5f, 0x50, // PUSH0; POP
            0x00, // STOP
        ]));

        // Executable PREVRANDAO (0x44) and GASPRICE (0x3a) AFTER push immediates MUST be flagged.
        assert!(bytecode_has_env_sensitive_opcode(&[0x60, 0x00, 0x44, 0x50, 0x00]));
        assert!(bytecode_has_env_sensitive_opcode(&[0x60, 0x00, 0x3a, 0x50, 0x00]));

        let mut push32_then_prevrandao = push32_clean.clone();
        push32_then_prevrandao.pop(); // remove STOP
        push32_then_prevrandao.push(0x44); // PREVRANDAO
        push32_then_prevrandao.push(0x00);
        assert!(bytecode_has_env_sensitive_opcode(&push32_then_prevrandao));

        let mut push32_then_gasprice = push32_clean.clone();
        push32_then_gasprice.pop();
        push32_then_gasprice.push(0x3a); // GASPRICE
        push32_then_gasprice.push(0x00);
        assert!(bytecode_has_env_sensitive_opcode(&push32_then_gasprice));

        // EIP-7702 delegation designator (`0xef0100 || 20-byte addr`) whose address contains
        // 0x44/0x3a must NOT false-positive.
        let mut eip7702 = vec![0xef, 0x01, 0x00];
        for _ in 0..10 {
            eip7702.extend_from_slice(&[0x44, 0x3a]);
        }
        assert_eq!(eip7702.len(), 23);
        assert!(!bytecode_has_env_sensitive_opcode(&eip7702));

        // Trailing Solidity CBOR metadata whose IPFS hash contains 0x44/0x3a must NOT false-positive,
        // while real executable PREVRANDAO before the CBOR metadata MUST still be flagged.
        let mut cbor_meta = Vec::new();
        cbor_meta.push(0xa2);
        cbor_meta.extend_from_slice(b"\x64ipfs\x58\x22\x12\x20");
        for _ in 0..16 {
            cbor_meta.extend_from_slice(&[0x44, 0x3a]);
        }
        cbor_meta.extend_from_slice(b"\x64solc\x43\x00\x08\x1a");
        let meta_len = u16::try_from(cbor_meta.len()).unwrap();
        let mut clean_with_cbor = vec![0x60, 0x01, 0x50, 0xfe];
        clean_with_cbor.extend_from_slice(&cbor_meta);
        clean_with_cbor.extend_from_slice(&meta_len.to_be_bytes());
        assert!(!bytecode_has_env_sensitive_opcode(&clean_with_cbor));

        let mut env_with_cbor = vec![0x44, 0x50, 0xfe];
        env_with_cbor.extend_from_slice(&cbor_meta);
        env_with_cbor.extend_from_slice(&meta_len.to_be_bytes());
        assert!(bytecode_has_env_sensitive_opcode(&env_with_cbor));

        // Verify O(1) caching in ImmutableBytecodeCache & StateDb::code_hash_has_env_sensitive_opcode.
        let cache = ImmutableBytecodeCache::with_max_per_shard(16);
        assert_eq!(cache.get_env_sensitive(&KECCAK_EMPTY), Some(false));
        assert_eq!(cache.get_env_sensitive(&B256::ZERO), Some(false));
        assert_eq!(cache.get_env_sensitive(&B256::repeat_byte(0x99)), None);

        let (h_clean, _) = cache.get_or_build_raw(&push32_clean).unwrap();
        let (h_prev, _) = cache.get_or_build_raw(&push32_then_prevrandao).unwrap();
        let (h_gp, _) = cache.get_or_build_raw(&push32_then_gasprice).unwrap();
        assert_eq!(cache.get_env_sensitive(&h_clean), Some(false));
        assert_eq!(cache.code_hash_has_env_sensitive_opcode(&h_clean), Some(false));
        assert_eq!(cache.get_env_sensitive(&h_prev), Some(true));
        assert_eq!(cache.get_env_sensitive(&h_gp), Some(true));

        let db = StateDb::new_memory_only(StateDbConfig::default());
        assert_eq!(db.code_hash_has_env_sensitive_opcode(&KECCAK_EMPTY), Some(false));
        let clean_bc = Bytecode::new_raw_checked(Bytes::from(push32_clean)).unwrap();
        let env_bc = Bytecode::new_raw_checked(Bytes::from(push32_then_prevrandao)).unwrap();
        let h_db_clean = db.cache_bytecode(clean_bc);
        let h_db_env = db.cache_bytecode(env_bc);
        assert_eq!(db.code_hash_has_env_sensitive_opcode(&h_db_clean), Some(false));
        assert_eq!(db.code_hash_has_env_sensitive_opcode(&h_db_env), Some(true));
    }
}
