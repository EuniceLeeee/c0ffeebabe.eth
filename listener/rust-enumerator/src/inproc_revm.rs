use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::rc::Rc;
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use revm::bytecode::Bytecode;
use revm::context::result::{EVMError, ExecutionResult};
use revm::context::{BlockEnv, TxEnv};
use revm::context_interface::block::BlobExcessGasAndPrice;
use revm::database::{Cache, CacheDB, Database, DatabaseRef};
use revm::interpreter::interpreter_types::Jumps;
use revm::interpreter::{Interpreter, InterpreterTypes};
use revm::primitives::hardfork::SpecId;
use revm::primitives::{keccak256, Address, Bytes, B256, KECCAK_EMPTY, U256};
use revm::state::AccountInfo;
use revm::{Context, DatabaseCommit, ExecuteEvm, MainBuilder, MainContext};
use revm_inspector::{InspectEvm, Inspector};
use serde::{Deserialize, Serialize};

use crate::wire_codec::{
    self, WireAccountOverride, WireApplyBaseBlockResp, WireBaseAccount, WireBundleId, WireCall,
    WireCallOutcome, WireEnvelopeOutcome, WireFrameDiff, WireMergeLearnedPatchResp, WireMissInfo,
    WireR3aAmount, WireR3aCycleBody, WireR3aCycleOutcome, WireR3aExecFields, WireR3aTrialOutcome,
    WireRunR2Resp, WireRunR3aResp, WireSharedOverrides, WireTargetEnv, MISS_KIND_ACCOUNT,
    MISS_KIND_BLOCK_HASH, MISS_KIND_CODE, MISS_KIND_STORAGE, R2_FLAG_HAS_SESSION,
    R2_FLAG_RESET_SESSION, R2_FLAG_SKIP_WITNESS, R2_RESP_FLAG_NEED_FULL_FRAME,
    R2_RESP_FLAG_STALE_PARENT, R3A_FLAG_HAS_SESSION, R3A_FLAG_RESET_SESSION,
    R3A_RESP_FLAG_NEED_FULL_FRAME, R3A_RESP_FLAG_OK, R3A_RESP_FLAG_STALE_PARENT, SPEC_TAG_OSAKA,
    SPEC_TAG_PRAGUE,
};

/// Default in-process compute threads when caller omits `max_threads`: leaves 1 core free on a 4-vCPU VM.
pub const DEFAULT_INPROC_COMPUTE_THREADS: usize = 3;
/// Hard ceiling on in-process compute threads (allows dedicated multi-core Reth hosts to scale up).
pub const MAX_INPROC_COMPUTE_THREADS: usize = 8;
pub const DEFAULT_MAX_WITNESS_ENTRIES: usize = 1024;
pub const HARD_MAX_WITNESS_ENTRIES: usize = 4096;

const MAINNET_CHAIN_ID: u64 = 1;
const MAX_PERSISTENT_CODE_ACCOUNTS: usize = 2048;
const MAX_PERSISTENT_CODE_BYTES: usize = 32 * 1024 * 1024;
const BALANCE_OF_SELECTOR: [u8; 4] = [0x70, 0xa0, 0x82, 0x31];
const BALANCE_OF_GAS_LIMIT: u64 = 200_000;
const DEFAULT_R3A_GAS_LIMIT: u64 = 16_777_216;

// P0-2 / P0-6 EVM environment opcode bitmask flags.
pub const ENV_BIT_BLOCKHASH: u8 = 1 << 0; // 0x40
pub const ENV_BIT_COINBASE: u8 = 1 << 1; // 0x41
pub const ENV_BIT_TIMESTAMP: u8 = 1 << 2; // 0x42
pub const ENV_BIT_NUMBER: u8 = 1 << 3; // 0x43
pub const ENV_BIT_PREVRANDAO: u8 = 1 << 4; // 0x44
pub const ENV_BIT_GASLIMIT: u8 = 1 << 5; // 0x45
pub const ENV_BIT_BASEFEE: u8 = 1 << 6; // 0x48
pub const ENV_BIT_BLOBBASEFEE: u8 = 1 << 7; // 0x4a

fn default_chain_id() -> u64 {
    MAINNET_CHAIN_ID
}

fn default_r3a_gas_limit() -> u64 {
    DEFAULT_R3A_GAS_LIMIT
}

type Result<T> = std::result::Result<T, String>;

fn err_msg(msg: impl Into<String>) -> String {
    msg.into()
}

// ---------------------------------------------------------------------------
// Parsing & Ethereum Mainnet Hardfork Profile (100% parity with revm-sim)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MainnetProfile {
    spec: SpecId,
    blob_fraction: u64,
    #[allow(dead_code)]
    max_block_blobs: u64,
}

fn mainnet_profile(timestamp: u64) -> Result<MainnetProfile> {
    if timestamp < 1_746_612_311 {
        return Err(err_msg("unsupported pre-Prague pinned profile"));
    }
    let spec = if timestamp >= 1_764_798_551 {
        SpecId::OSAKA
    } else {
        SpecId::PRAGUE
    };
    let (blob_fraction, max_block_blobs) = if timestamp >= 1_767_747_671 {
        (11_684_671, 21)
    } else if timestamp >= 1_765_290_071 {
        (8_346_193, 15)
    } else {
        (5_007_716, 9)
    };
    Ok(MainnetProfile {
        spec,
        blob_fraction,
        max_block_blobs,
    })
}

fn pinned_blob_price(excess: u64, fraction: u64) -> Result<u128> {
    let denominator = u128::from(fraction);
    let mut term = denominator;
    let mut output = 0u128;
    let mut i = 1u128;
    while term > 0 {
        output = output
            .checked_add(term)
            .ok_or_else(|| err_msg("blob fee overflow"))?;
        term = term
            .checked_mul(u128::from(excess))
            .ok_or_else(|| err_msg("blob fee overflow"))?
            / denominator
                .checked_mul(i)
                .ok_or_else(|| err_msg("blob fee overflow"))?;
        i += 1;
    }
    Ok(output / denominator)
}

fn parse_address(value: &str) -> Result<Address> {
    Address::from_str(value.trim()).map_err(|e| err_msg(format!("invalid address {value}: {e}")))
}

fn parse_b256(value: &str) -> Result<B256> {
    B256::from_str(value.trim()).map_err(|e| err_msg(format!("invalid b256 {value}: {e}")))
}

fn parse_hex_bytes(value: &str) -> Result<Vec<u8>> {
    let s = value
        .trim()
        .strip_prefix("0x")
        .or_else(|| value.trim().strip_prefix("0X"))
        .unwrap_or(value.trim());
    if s.is_empty() {
        return Ok(Vec::new());
    }
    let owned;
    let normalized = if s.len() % 2 == 1 {
        owned = format!("0{s}");
        owned.as_str()
    } else {
        s
    };
    hex::decode(normalized).map_err(|e| err_msg(format!("invalid hex bytes {value}: {e}")))
}

fn parse_u256(value: &str) -> Result<U256> {
    let trimmed = value.trim();
    if trimmed.starts_with("0x") || trimmed.starts_with("0X") {
        let bytes = parse_hex_bytes(trimmed)?;
        if bytes.len() > 32 {
            return Err(err_msg(format!("u256 hex exceeds 32 bytes: {value}")));
        }
        Ok(U256::from_be_slice(&bytes))
    } else {
        U256::from_str(trimmed).map_err(|e| err_msg(format!("invalid decimal u256 {value}: {e}")))
    }
}

fn build_bytecode(bytes: Vec<u8>) -> Result<Bytecode> {
    let bc = Bytecode::new_raw_checked(Bytes::from(bytes))
        .map_err(|e| err_msg(format!("invalid bytecode: {e}")))?;
    // Pre-populate OnceLock hash inside Arc<BytecodeInner> once so subsequent clones are O(1).
    let _ = bc.hash_slow();
    Ok(bc)
}

/// EIP-7702 delegation designator is exactly 23 bytes prefixed with `0xef0100`.
pub(crate) fn is_eip7702_delegation(bytes: &[u8]) -> bool {
    bytes.len() == 23 && bytes[0] == 0xef && bytes[1] == 0x01 && bytes[2] == 0x00
}

/// EIP-6780 allows cross-block caching ONLY for verified non-empty non-EIP-7702 contract bytecode.
pub(crate) fn is_cacheable_contract_code(bytes: &[u8]) -> bool {
    !bytes.is_empty() && !is_eip7702_delegation(bytes)
}

// ---------------------------------------------------------------------------
// Dedicated Bounded 3-Thread Compute Pool (P0-3)
// ---------------------------------------------------------------------------

type PoolJob = Box<dyn FnOnce() + Send + 'static>;

struct PoolQueue {
    jobs: VecDeque<PoolJob>,
    shutdown: bool,
}

struct ComputePool {
    max_threads: usize,
    shared: Arc<(Mutex<PoolQueue>, Condvar)>,
    workers: Vec<JoinHandle<()>>,
}

impl ComputePool {
    fn new(max_threads: usize) -> Self {
        let count = max_threads.clamp(1, MAX_INPROC_COMPUTE_THREADS);
        let shared = Arc::new((
            Mutex::new(PoolQueue {
                jobs: VecDeque::new(),
                shutdown: false,
            }),
            Condvar::new(),
        ));
        let mut workers = Vec::with_capacity(count);
        for idx in 0..count {
            let q = Arc::clone(&shared);
            let handle = thread::Builder::new()
                .name(format!("inproc-revm-{idx}"))
                .spawn(move || loop {
                    let job = {
                        let (lock, cv) = &*q;
                        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                        while guard.jobs.is_empty() && !guard.shutdown {
                            guard = cv.wait(guard).unwrap_or_else(|e| e.into_inner());
                        }
                        if guard.shutdown && guard.jobs.is_empty() {
                            return;
                        }
                        guard.jobs.pop_front()
                    };
                    if let Some(f) = job {
                        f();
                    }
                })
                .expect("failed to spawn inproc-revm worker thread");
            workers.push(handle);
        }
        Self {
            max_threads: count,
            shared,
            workers,
        }
    }

    /// Execute `count` indexed tasks across at most `min(count, max_workers, self.max_threads)`
    /// dedicated compute pool threads using dynamic work-stealing.
    ///
    /// Fast path: when `workers == 1`, executes inline on the calling thread with zero condvar
    /// wakeup overhead. For `workers > 1`, each worker batches its results locally and acquires
    /// the output mutex once on exit (eliminating `2 * count` per-task mutex locks).
    fn execute_parallel<T, F>(&self, count: usize, max_workers: usize, f: Arc<F>) -> Vec<T>
    where
        T: Send + 'static,
        F: Fn(usize) -> T + Send + Sync + 'static,
    {
        if count == 0 {
            return Vec::new();
        }
        let workers = count.min(max_workers.max(1)).min(self.max_threads).max(1);
        if workers == 1 {
            let mut out = Vec::with_capacity(count);
            for idx in 0..count {
                out.push(f(idx));
            }
            return out;
        }
        let collected: Arc<Mutex<Vec<(usize, T)>>> =
            Arc::new(Mutex::new(Vec::with_capacity(count)));
        let next_idx = Arc::new(AtomicUsize::new(0));
        let latch = Arc::new((Mutex::new(workers), Condvar::new()));

        struct LatchGuard(Arc<(Mutex<usize>, Condvar)>);
        impl Drop for LatchGuard {
            fn drop(&mut self) {
                let (lock, cv) = &*self.0;
                let mut rem = lock.lock().unwrap_or_else(|e| e.into_inner());
                *rem = rem.saturating_sub(1);
                if *rem == 0 {
                    cv.notify_all();
                }
            }
        }

        let per_worker_hint = (count / workers).saturating_add(2);
        {
            let (lock, cv) = &*self.shared;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            for _ in 0..workers {
                let f = Arc::clone(&f);
                let collected = Arc::clone(&collected);
                let next_idx = Arc::clone(&next_idx);
                let latch = Arc::clone(&latch);
                guard.jobs.push_back(Box::new(move || {
                    let _guard = LatchGuard(latch);
                    let mut local = Vec::with_capacity(per_worker_hint);
                    loop {
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        if idx >= count {
                            break;
                        }
                        local.push((idx, f(idx)));
                    }
                    if !local.is_empty() {
                        let mut out_guard = collected.lock().unwrap_or_else(|e| e.into_inner());
                        out_guard.extend(local);
                    }
                }));
            }
            cv.notify_all();
        }

        {
            let (lock, cv) = &*latch;
            let mut rem = lock.lock().unwrap_or_else(|e| e.into_inner());
            while *rem > 0 {
                rem = cv.wait(rem).unwrap_or_else(|e| e.into_inner());
            }
        }

        let mut slots: Vec<Option<T>> = (0..count).map(|_| None).collect();
        {
            let mut guard = collected.lock().unwrap_or_else(|e| e.into_inner());
            for (idx, val) in guard.drain(..) {
                slots[idx] = Some(val);
            }
        }
        slots
            .into_iter()
            .map(|item| item.expect("inproc-revm compute task missing output slot"))
            .collect()
    }
}

// ---------------------------------------------------------------------------
// Thread-Local Worker REVM Arena (Zero-Realloc CacheDB + RecordedReads + Scratch)
// ---------------------------------------------------------------------------

struct WorkerRevmArena {
    cache: Option<Cache>,
    recorded: Option<RecordedReads>,
    scratch_bytes: Vec<u8>,
}

impl WorkerRevmArena {
    fn new() -> Self {
        Self {
            cache: None,
            recorded: None,
            scratch_bytes: Vec::with_capacity(1024),
        }
    }

    #[inline]
    fn take_cache(&mut self) -> Cache {
        self.cache.take().unwrap_or_default()
    }

    #[inline]
    fn put_cache(&mut self, mut cache: Cache) {
        cache.accounts.clear();
        cache.contracts.clear();
        cache.contracts.insert(KECCAK_EMPTY, Bytecode::default());
        cache.contracts.insert(B256::ZERO, Bytecode::default());
        cache.logs.clear();
        cache.block_hashes.clear();
        // Bound retained hash table capacity to avoid unbounded memory growth on outlier txs.
        if cache.accounts.capacity() <= 4096 && cache.contracts.capacity() <= 1024 {
            self.cache = Some(cache);
        }
    }

    #[inline]
    fn take_recorded(&mut self) -> RecordedReads {
        let mut rec = self.recorded.take().unwrap_or_default();
        rec.clear();
        rec
    }

    #[inline]
    fn put_recorded(&mut self, mut rec: RecordedReads) {
        rec.clear();
        if rec.sloads.capacity() <= 4096 && rec.accounts.capacity() <= 1024 {
            self.recorded = Some(rec);
        }
    }
}

thread_local! {
    static WORKER_REVM_ARENA: RefCell<WorkerRevmArena> = RefCell::new(WorkerRevmArena::new());
}

#[inline]
fn arena_take_cache() -> Cache {
    WORKER_REVM_ARENA.with(|a| a.borrow_mut().take_cache())
}

#[inline]
fn arena_put_cache(cache: Cache) {
    WORKER_REVM_ARENA.with(|a| a.borrow_mut().put_cache(cache));
}

#[inline]
fn arena_take_recorded() -> RecordedReads {
    WORKER_REVM_ARENA.with(|a| a.borrow_mut().take_recorded())
}

#[inline]
fn arena_put_recorded(rec: RecordedReads) {
    WORKER_REVM_ARENA.with(|a| a.borrow_mut().put_recorded(rec));
}

impl Drop for ComputePool {
    fn drop(&mut self) {
        {
            let (lock, cv) = &*self.shared;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            guard.shutdown = true;
            cv.notify_all();
        }
        for handle in self.workers.drain(..) {
            let _ = handle.join();
        }
    }
}

// ---------------------------------------------------------------------------
// Bounded Persistent EIP-6780 Code Cache & StreamBaseCache
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
struct BoundedPersistentCodes {
    map: HashMap<Address, Bytecode>,
    order: VecDeque<Address>,
    total_bytes: usize,
}

impl BoundedPersistentCodes {
    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.total_bytes = 0;
    }

    fn get(&self, addr: &Address) -> Option<&Bytecode> {
        self.map.get(addr)
    }

    fn remove(&mut self, addr: &Address) {
        if let Some(prev) = self.map.remove(addr) {
            self.total_bytes = self
                .total_bytes
                .saturating_sub(prev.original_byte_slice().len());
        }
    }

    fn insert(&mut self, addr: Address, code: Bytecode) {
        let new_len = code.original_byte_slice().len();
        if new_len > MAX_PERSISTENT_CODE_BYTES {
            return;
        }
        if let Some(prev) = self.map.insert(addr, code) {
            self.total_bytes = self
                .total_bytes
                .saturating_sub(prev.original_byte_slice().len())
                + new_len;
        } else {
            self.order.push_back(addr);
            self.total_bytes += new_len;
        }
        while self.map.len() > MAX_PERSISTENT_CODE_ACCOUNTS
            || self.total_bytes > MAX_PERSISTENT_CODE_BYTES
        {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if oldest == addr {
                self.order.push_back(oldest);
                if self.map.len() <= 1 {
                    break;
                }
                continue;
            }
            if let Some(evicted) = self.map.remove(&oldest) {
                self.total_bytes = self
                    .total_bytes
                    .saturating_sub(evicted.original_byte_slice().len());
            }
        }
        if self.order.len() > self.map.len().saturating_mul(2) + 64 {
            let map = &self.map;
            self.order.retain(|a| map.contains_key(a));
        }
    }

    fn sorted_addresses(&self) -> Vec<String> {
        let mut addrs: Vec<String> = self.map.keys().map(|a| format!("{a:#x}")).collect();
        addrs.sort();
        addrs
    }
}

#[derive(Debug, Clone)]
enum StreamDbError {
    AccountMiss(Address),
    CodeMiss(B256),
    StorageMiss(Address, U256),
    BlockHashMiss(u64),
}

impl StreamDbError {
    #[inline]
    fn to_wire_miss(&self) -> WireMissInfo {
        match self {
            Self::AccountMiss(a) => WireMissInfo {
                kind: MISS_KIND_ACCOUNT,
                message: self.to_string(),
                address: Some(*a),
                slot: None,
            },
            Self::CodeMiss(_) => WireMissInfo {
                kind: MISS_KIND_CODE,
                message: self.to_string(),
                address: None,
                slot: None,
            },
            Self::StorageMiss(a, s) => WireMissInfo {
                kind: MISS_KIND_STORAGE,
                message: self.to_string(),
                address: Some(*a),
                slot: Some(*s),
            },
            Self::BlockHashMiss(_) => WireMissInfo {
                kind: MISS_KIND_BLOCK_HASH,
                message: self.to_string(),
                address: None,
                slot: None,
            },
        }
    }
}

impl std::fmt::Display for StreamDbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::AccountMiss(a) => write!(f, "cache-only account miss {a:#x}"),
            Self::CodeMiss(h) => write!(f, "cache-only code miss {h:#x}"),
            Self::StorageMiss(a, s) => write!(f, "cache-only storage miss {a:#x}:{s:#066x}"),
            Self::BlockHashMiss(n) => write!(f, "cache-only blockhash miss {n}"),
        }
    }
}

impl std::error::Error for StreamDbError {}
impl revm::database_interface::DBErrorMarker for StreamDbError {}

#[derive(Debug, Default, Clone)]
struct StreamBaseCache {
    accounts: HashMap<Address, Option<AccountInfo>>,
    codes_by_hash: HashMap<B256, Bytecode>,
    storage: HashMap<(Address, U256), U256>,
    block_hashes: HashMap<u64, B256>,
}

/// Strictly cache-only read-only base DB + per-frame `stateOverrides` overlay.
/// Sits UNDERNEATH `TrackingStreamDb` and `CacheDB` so EVERY initial read (both
/// canonical base AND overridden slots/accounts, including 0 values and `None` accounts)
/// passes through `TrackingStreamDb` and is captured in `ProbeWitness`.
struct ResolvedOverride {
    info: AccountInfo,
    state_diff: HashMap<U256, U256>,
}

struct OverlayStreamDb {
    base: Arc<StreamBaseCache>,
    parent: Option<Arc<OverlayStreamDb>>,
    overrides: HashMap<Address, ResolvedOverride>,
    override_codes: HashMap<B256, Bytecode>,
}

impl OverlayStreamDb {
    fn new(
        base: Arc<StreamBaseCache>,
        overrides: &[ParsedOverride],
    ) -> std::result::Result<Self, StreamDbError> {
        Self::build(base, None, overrides)
    }

    fn new_child(
        parent: Arc<OverlayStreamDb>,
        local_overrides: &[ParsedOverride],
    ) -> std::result::Result<Self, StreamDbError> {
        if local_overrides.is_empty() {
            return Ok(Self {
                base: Arc::clone(&parent.base),
                parent: Some(parent),
                overrides: HashMap::new(),
                override_codes: HashMap::new(),
            });
        }
        let base = Arc::clone(&parent.base);
        Self::build(base, Some(parent), local_overrides)
    }

    fn build(
        base: Arc<StreamBaseCache>,
        parent: Option<Arc<OverlayStreamDb>>,
        overrides: &[ParsedOverride],
    ) -> std::result::Result<Self, StreamDbError> {
        let mut resolved_map: HashMap<Address, ResolvedOverride> =
            HashMap::with_capacity(overrides.len());
        let mut override_codes: HashMap<B256, Bytecode> = HashMap::new();

        for ov in overrides {
            if let Some(existing) = resolved_map.get_mut(&ov.address) {
                if let Some(bal) = ov.balance {
                    existing.info.balance = bal;
                }
                if let Some(nonce) = ov.nonce {
                    existing.info.nonce = nonce;
                }
                if let Some((hash, code)) = &ov.code {
                    override_codes.insert(*hash, code.clone());
                    existing.info = existing.info.clone().with_code_and_hash(code.clone(), *hash);
                }
                for &(slot, val) in &ov.state_diff {
                    existing.state_diff.insert(slot, val);
                }
                continue;
            }

            let needs_base_account =
                ov.balance.is_none() || ov.nonce.is_none() || ov.code.is_none();
            let mut info = if needs_base_account {
                // Strictly fail closed on missing base account even when `ov.code` is set.
                if let Some(p) = &parent {
                    p.basic_ref(ov.address)?.unwrap_or_default()
                } else {
                    base.accounts
                        .get(&ov.address)
                        .cloned()
                        .ok_or(StreamDbError::AccountMiss(ov.address))?
                        .unwrap_or_default()
                }
            } else {
                AccountInfo::default()
            };
            if let Some(bal) = ov.balance {
                info.balance = bal;
            }
            if let Some(nonce) = ov.nonce {
                info.nonce = nonce;
            }
            if let Some((hash, code)) = &ov.code {
                override_codes.insert(*hash, code.clone());
                info = info.with_code_and_hash(code.clone(), *hash);
            }
            let mut state_diff = HashMap::with_capacity(ov.state_diff.len());
            for &(slot, val) in &ov.state_diff {
                state_diff.insert(slot, val);
            }
            resolved_map.insert(ov.address, ResolvedOverride { info, state_diff });
        }

        Ok(Self {
            base,
            parent,
            overrides: resolved_map,
            override_codes,
        })
    }
}

impl DatabaseRef for OverlayStreamDb {
    type Error = StreamDbError;

    fn basic_ref(&self, address: Address) -> std::result::Result<Option<AccountInfo>, Self::Error> {
        if let Some(ov) = self.overrides.get(&address) {
            return Ok(Some(ov.info.clone()));
        }
        if let Some(p) = &self.parent {
            return p.basic_ref(address);
        }
        self.base
            .accounts
            .get(&address)
            .cloned()
            .ok_or(StreamDbError::AccountMiss(address))
    }

    fn code_by_hash_ref(&self, code_hash: B256) -> std::result::Result<Bytecode, Self::Error> {
        if code_hash == KECCAK_EMPTY {
            return Ok(Bytecode::default());
        }
        if let Some(bc) = self.override_codes.get(&code_hash) {
            return Ok(bc.clone());
        }
        if let Some(p) = &self.parent {
            return p.code_by_hash_ref(code_hash);
        }
        self.base
            .codes_by_hash
            .get(&code_hash)
            .cloned()
            .ok_or(StreamDbError::CodeMiss(code_hash))
    }

    fn storage_ref(&self, address: Address, index: U256) -> std::result::Result<U256, Self::Error> {
        if let Some(ov) = self.overrides.get(&address) {
            if let Some(&val) = ov.state_diff.get(&index) {
                return Ok(val);
            }
        }
        if let Some(p) = &self.parent {
            return p.storage_ref(address, index);
        }
        self.base
            .storage
            .get(&(address, index))
            .copied()
            .ok_or(StreamDbError::StorageMiss(address, index))
    }

    fn block_hash_ref(&self, number: u64) -> std::result::Result<B256, Self::Error> {
        if let Some(p) = &self.parent {
            return p.block_hash_ref(number);
        }
        self.base
            .block_hashes
            .get(&number)
            .copied()
            .ok_or(StreamDbError::BlockHashMiss(number))
    }
}

// ---------------------------------------------------------------------------
// P0-2 & P0-6 ProbeWitness Tracking DB + Inspector + Bounded LRU Cache
// ---------------------------------------------------------------------------

#[derive(Default)]
struct RecordedReads {
    sloads: HashMap<(Address, U256), U256>,
    accounts: HashMap<Address, Option<(U256, u64, B256)>>,
    block_hashes: HashMap<u64, B256>,
    exec_touched_beneficiary: bool,
}

impl RecordedReads {
    #[inline]
    fn clear(&mut self) {
        self.sloads.clear();
        self.accounts.clear();
        self.block_hashes.clear();
        self.exec_touched_beneficiary = false;
    }
}

struct TrackingStreamDb<'a> {
    overlay: &'a OverlayStreamDb,
    beneficiary: Address,
    in_evm_exec: Rc<Cell<bool>>,
    recorded: RefCell<RecordedReads>,
}

impl<'a> TrackingStreamDb<'a> {
    fn new_with_recorded(
        overlay: &'a OverlayStreamDb,
        beneficiary: Address,
        in_evm_exec: Rc<Cell<bool>>,
        recorded: RecordedReads,
    ) -> Self {
        Self {
            overlay,
            beneficiary,
            in_evm_exec,
            recorded: RefCell::new(recorded),
        }
    }
}

impl<'a> DatabaseRef for TrackingStreamDb<'a> {
    type Error = StreamDbError;

    fn basic_ref(&self, address: Address) -> std::result::Result<Option<AccountInfo>, Self::Error> {
        let res = self.overlay.basic_ref(address)?;
        let active_exec = self.in_evm_exec.get();
        let mut rec = self.recorded.borrow_mut();
        if address == self.beneficiary {
            if active_exec {
                rec.exec_touched_beneficiary = true;
                rec.accounts.entry(address).or_insert_with(|| {
                    res.as_ref().map(|i| (i.balance, i.nonce, i.code_hash))
                });
            }
            // Note: post-exec `reward_beneficiary` touch (`active_exec == false`) is intentionally
            // NOT recorded into `witness.accounts` so cross-stream non-COINBASE probes stay shareable
            // across bombora vs titan-eu, while lookup still verifies `current_beneficiary` is cached!
        } else {
            rec.accounts.entry(address).or_insert_with(|| {
                res.as_ref().map(|i| (i.balance, i.nonce, i.code_hash))
            });
        }
        Ok(res)
    }

    fn code_by_hash_ref(&self, code_hash: B256) -> std::result::Result<Bytecode, Self::Error> {
        self.overlay.code_by_hash_ref(code_hash)
    }

    fn storage_ref(&self, address: Address, index: U256) -> std::result::Result<U256, Self::Error> {
        let val = self.overlay.storage_ref(address, index)?;
        // Explicitly record EVERY read slot, INCLUDING slots with observed value == U256::ZERO!
        self.recorded
            .borrow_mut()
            .sloads
            .entry((address, index))
            .or_insert(val);
        Ok(val)
    }

    fn block_hash_ref(&self, number: u64) -> std::result::Result<B256, Self::Error> {
        let hash = self.overlay.block_hash_ref(number)?;
        self.recorded.borrow_mut().block_hashes.entry(number).or_insert(hash);
        Ok(hash)
    }
}

struct ProbeWitnessInspector {
    env_mask: u8,
    frame_depth: usize,
    in_evm_exec: Rc<Cell<bool>>,
}

impl ProbeWitnessInspector {
    fn new(in_evm_exec: Rc<Cell<bool>>) -> Self {
        Self {
            env_mask: 0,
            frame_depth: 0,
            in_evm_exec,
        }
    }
}

impl<CTX, INTR: InterpreterTypes> Inspector<CTX, INTR> for ProbeWitnessInspector {
    #[inline]
    fn step(&mut self, interp: &mut Interpreter<INTR>, _context: &mut CTX) {
        match interp.bytecode.opcode() {
            0x40 => self.env_mask |= ENV_BIT_BLOCKHASH,
            0x41 => self.env_mask |= ENV_BIT_COINBASE,
            0x42 => self.env_mask |= ENV_BIT_TIMESTAMP,
            0x43 => self.env_mask |= ENV_BIT_NUMBER,
            0x44 => self.env_mask |= ENV_BIT_PREVRANDAO,
            0x45 => self.env_mask |= ENV_BIT_GASLIMIT,
            0x48 => self.env_mask |= ENV_BIT_BASEFEE,
            0x4a => self.env_mask |= ENV_BIT_BLOBBASEFEE,
            _ => {}
        }
    }

    #[inline]
    fn frame_start(
        &mut self,
        _context: &mut CTX,
        _frame_input: &mut revm::interpreter::FrameInput,
    ) -> Option<revm::handler::FrameResult> {
        self.frame_depth += 1;
        self.in_evm_exec.set(true);
        None
    }

    #[inline]
    fn frame_end(
        &mut self,
        _context: &mut CTX,
        _frame_input: &revm::interpreter::FrameInput,
        _frame_result: &mut revm::handler::FrameResult,
    ) {
        self.frame_depth = self.frame_depth.saturating_sub(1);
        if self.frame_depth == 0 {
            self.in_evm_exec.set(false);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct WitnessKey {
    parent_hash: B256,
    probe_calls_hash: B256,
}

#[derive(Debug, Clone)]
struct RecordedEnvValues {
    spec: SpecId,
    beneficiary: Address,
    timestamp: U256,
    number: U256,
    prevrandao: Option<B256>,
    gas_limit: u64,
    basefee: u64,
    blob_excess_gas_and_price: Option<BlobExcessGasAndPrice>,
}

#[derive(Debug, Clone)]
struct ProbeWitnessEntry {
    entry_id: u64,
    sloads: Vec<(Address, U256, U256)>,
    accounts: Vec<(Address, Option<(U256, u64, B256)>)>,
    block_hashes: Vec<(u64, B256)>,
    env_mask: u8,
    env_values: RecordedEnvValues,
    outcome: WireEnvelopeOutcome,
}

enum WitnessCheckResult {
    Hit,
    EnvMismatch,
    StateMismatch,
}

impl ProbeWitnessEntry {
    /// Fast environment & beneficiary check used by BOTH full `verify` and O(1) slot-incremental
    /// clean-set hits (zero `sloads` / `accounts` hash lookups when no witness slot changed).
    #[inline]
    fn verify_env_only(
        &self,
        overlay: &OverlayStreamDb,
        block_env: &BlockEnv,
        profile: MainnetProfile,
        calls: &[ParsedCall],
    ) -> WitnessCheckResult {
        if self.env_values.spec != profile.spec {
            return WitnessCheckResult::EnvMismatch;
        }
        // Tx validation invariants depend on block basefee and block gas_limit.
        for c in calls {
            if c.gas_price < u128::from(block_env.basefee) || c.gas_limit > block_env.gas_limit {
                return WitnessCheckResult::EnvMismatch;
            }
        }
        // Zero-tip -> non-zero-tip transition in a multi-call envelope credits beneficiary
        // after Call 0, invalidating any cached zero-tip witness where ENV_BIT_BASEFEE was unset.
        if calls.len() > 1
            && (self.env_mask & ENV_BIT_BASEFEE) == 0
            && calls.iter().any(|c| c.gas_price > u128::from(block_env.basefee))
        {
            return WitnessCheckResult::EnvMismatch;
        }
        if (self.env_mask & ENV_BIT_BLOCKHASH) != 0 {
            if block_env.number != self.env_values.number {
                return WitnessCheckResult::EnvMismatch;
            }
            for &(num, expected_hash) in &self.block_hashes {
                match overlay.block_hash_ref(num) {
                    Ok(cur) if cur == expected_hash => {}
                    _ => return WitnessCheckResult::EnvMismatch,
                }
            }
        }
        if (self.env_mask & ENV_BIT_COINBASE) != 0
            && block_env.beneficiary != self.env_values.beneficiary
        {
            return WitnessCheckResult::EnvMismatch;
        }
        if (self.env_mask & ENV_BIT_TIMESTAMP) != 0
            && block_env.timestamp != self.env_values.timestamp
        {
            return WitnessCheckResult::EnvMismatch;
        }
        if (self.env_mask & ENV_BIT_NUMBER) != 0 && block_env.number != self.env_values.number {
            return WitnessCheckResult::EnvMismatch;
        }
        if (self.env_mask & ENV_BIT_PREVRANDAO) != 0
            && block_env.prevrandao != self.env_values.prevrandao
        {
            return WitnessCheckResult::EnvMismatch;
        }
        if (self.env_mask & ENV_BIT_GASLIMIT) != 0
            && block_env.gas_limit != self.env_values.gas_limit
        {
            return WitnessCheckResult::EnvMismatch;
        }
        if (self.env_mask & ENV_BIT_BASEFEE) != 0 && block_env.basefee != self.env_values.basefee {
            return WitnessCheckResult::EnvMismatch;
        }
        if (self.env_mask & ENV_BIT_BLOBBASEFEE) != 0
            && block_env.blob_excess_gas_and_price != self.env_values.blob_excess_gas_and_price
        {
            return WitnessCheckResult::EnvMismatch;
        }
        // Fail-closed: new frame's beneficiary must exist in cache (matching revm reward_beneficiary).
        if overlay.basic_ref(block_env.beneficiary).is_err() {
            return WitnessCheckResult::StateMismatch;
        }
        // EIP-3651 coinbase warm-access safety: if the probe accessed the new beneficiary as a cold
        // address in the cached run, switching coinbase makes it warm (different gas).
        if block_env.beneficiary != self.env_values.beneficiary
            && self
                .accounts
                .iter()
                .any(|(addr, _)| *addr == block_env.beneficiary)
        {
            return WitnessCheckResult::EnvMismatch;
        }
        WitnessCheckResult::Hit
    }

    fn verify(
        &self,
        overlay: &OverlayStreamDb,
        block_env: &BlockEnv,
        profile: MainnetProfile,
        calls: &[ParsedCall],
    ) -> WitnessCheckResult {
        match self.verify_env_only(overlay, block_env, profile, calls) {
            WitnessCheckResult::Hit => {}
            other => return other,
        }
        // Verify EVERY recorded SLOAD (including 0-valued slots).
        for &(addr, slot, expected_val) in &self.sloads {
            match overlay.storage_ref(addr, slot) {
                Ok(cur) if cur == expected_val => {}
                _ => return WitnessCheckResult::StateMismatch,
            }
        }
        // Verify EVERY recorded account (including None / empty accounts).
        for &(addr, expected_acc) in &self.accounts {
            match overlay.basic_ref(addr) {
                Ok(None) => {
                    if expected_acc.is_some() {
                        return WitnessCheckResult::StateMismatch;
                    }
                }
                Ok(Some(info)) => match expected_acc {
                    Some((bal, nonce, code_hash))
                        if info.balance == bal
                            && info.nonce == nonce
                            && info.code_hash == code_hash => {}
                    _ => return WitnessCheckResult::StateMismatch,
                },
                Err(_) => return WitnessCheckResult::StateMismatch,
            }
        }
        WitnessCheckResult::Hit
    }
}

/// Up to 2 witness variants per `(parentHash, probeCallsHash)` so `bombora` and `titan-eu`
/// `COINBASE`-gated exclusive PropAMM witnesses coexist without ping-pong eviction.
const MAX_WITNESS_VARIANTS_PER_KEY: usize = 2;

#[derive(Debug, Clone, Copy)]
struct SessionCleanTag {
    entry_id: u64,
    local_overrides_hash: B256,
}

#[derive(Debug, Default)]
struct SessionCleanState {
    parent_hash: B256,
    base_version: u64,
    epoch: u64,
    clean_keys: HashMap<WitnessKey, SessionCleanTag>,
}

#[derive(Debug, Clone, Copy)]
struct SessionLookupCtx {
    session_id: u32,
    parent_hash: B256,
    base_version: u64,
    epoch: u64,
    local_overrides_hash: B256,
}

enum WitnessReadLookup {
    CleanHit {
        outcome: WireEnvelopeOutcome,
        entry_id: u64,
    },
    VerifiedHit {
        outcome: WireEnvelopeOutcome,
        entry_id: u64,
    },
    Miss {
        saw_env_mismatch: bool,
    },
}

enum WitnessBatchUpdate {
    Hit {
        key: WitnessKey,
        entry_id: u64,
        local_overrides_hash: B256,
        was_clean_hit: bool,
    },
    Miss {
        key: WitnessKey,
        saw_env_mismatch: bool,
        local_overrides_hash: B256,
        new_entry: Option<ProbeWitnessEntry>,
    },
}

struct ProbeWitnessLru {
    max_entries: usize,
    seq: u64,
    next_entry_id: u64,
    parent_hash: Option<B256>,
    map: HashMap<WitnessKey, (u64, Vec<ProbeWitnessEntry>)>,
    order: BTreeMap<u64, WitnessKey>,
    /// Inverted slot dependency index: `(contract, slot) -> dependent WitnessKeys`.
    slot_dependents: HashMap<(Address, U256), Vec<WitnessKey>>,
    /// Inverted account dependency index: `address -> dependent WitnessKeys`.
    account_dependents: HashMap<Address, Vec<WitnessKey>>,
    /// Per-stream-session slot-incremental clean set (invalidated ONLY for dirty witness slots).
    session_clean: HashMap<u32, SessionCleanState>,
    witness_hits: u64,
    witness_misses: u64,
    witness_evictions: u64,
    env_mismatches: u64,
    slot_incremental_hits: u64,
    slot_invalidations: u64,
}

impl ProbeWitnessLru {
    fn new(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.min(HARD_MAX_WITNESS_ENTRIES),
            seq: 0,
            next_entry_id: 1,
            parent_hash: None,
            map: HashMap::new(),
            order: BTreeMap::new(),
            slot_dependents: HashMap::new(),
            account_dependents: HashMap::new(),
            session_clean: HashMap::new(),
            witness_hits: 0,
            witness_misses: 0,
            witness_evictions: 0,
            env_mismatches: 0,
            slot_incremental_hits: 0,
            slot_invalidations: 0,
        }
    }

    fn alloc_entry_id(&mut self) -> u64 {
        let id = self.next_entry_id.max(1);
        self.next_entry_id = id.wrapping_add(1).max(1);
        id
    }

    fn clear_for_block(&mut self, parent_hash: B256) {
        self.parent_hash = Some(parent_hash);
        self.map.clear();
        self.order.clear();
        self.slot_dependents.clear();
        self.account_dependents.clear();
        self.session_clean.clear();
    }

    fn reset_session(&mut self, session_id: u32) {
        self.session_clean.remove(&session_id);
    }

    fn next_seq(&mut self) -> u64 {
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    fn index_entry_dependencies(&mut self, key: &WitnessKey, entry: &ProbeWitnessEntry) {
        for &(addr, slot, _) in &entry.sloads {
            let list = self.slot_dependents.entry((addr, slot)).or_default();
            if !list.contains(key) {
                list.push(key.clone());
            }
        }
        for &(addr, _) in &entry.accounts {
            let list = self.account_dependents.entry(addr).or_default();
            if !list.contains(key) {
                list.push(key.clone());
            }
        }
    }

    fn remove_key_dependencies(&mut self, key: &WitnessKey, variants: &[ProbeWitnessEntry]) {
        for entry in variants {
            for &(addr, slot, _) in &entry.sloads {
                if let Some(list) = self.slot_dependents.get_mut(&(addr, slot)) {
                    list.retain(|k| k != key);
                    if list.is_empty() {
                        self.slot_dependents.remove(&(addr, slot));
                    }
                }
            }
            for &(addr, _) in &entry.accounts {
                if let Some(list) = self.account_dependents.get_mut(&addr) {
                    list.retain(|k| k != key);
                    if list.is_empty() {
                        self.account_dependents.remove(&addr);
                    }
                }
            }
        }
        for sc in self.session_clean.values_mut() {
            sc.clean_keys.remove(key);
        }
    }

    /// Apply slot-level & account-level dirty delta to a stream session's clean set.
    /// Untouched edges stay in `clean_keys` and hit in O(1) without touching REVM or storage maps!
    fn advance_session_delta(
        &mut self,
        session_id: u32,
        parent_hash: B256,
        base_version: u64,
        new_epoch: u64,
        is_incremental: bool,
        dirty_slots: &[(Address, U256)],
        dirty_accounts: &[Address],
    ) {
        let sc = self.session_clean.entry(session_id).or_default();
        if is_incremental
            && sc.parent_hash == parent_hash
            && sc.base_version == base_version
            && sc.epoch.saturating_add(1) == new_epoch
        {
            for &(addr, slot) in dirty_slots {
                if let Some(keys) = self.slot_dependents.get(&(addr, slot)) {
                    for k in keys {
                        if sc.clean_keys.remove(k).is_some() {
                            self.slot_invalidations += 1;
                        }
                    }
                }
            }
            for &addr in dirty_accounts {
                if let Some(keys) = self.account_dependents.get(&addr) {
                    for k in keys {
                        if sc.clean_keys.remove(k).is_some() {
                            self.slot_invalidations += 1;
                        }
                    }
                }
            }
            sc.epoch = new_epoch;
        } else {
            sc.parent_hash = parent_hash;
            sc.base_version = base_version;
            sc.epoch = new_epoch;
            sc.clean_keys.clear();
        }
    }

    /// Lock-free parallel read lookup under shared `RwLock::read()`.
    fn lookup_read_only(
        &self,
        key: &WitnessKey,
        session_ctx: Option<SessionLookupCtx>,
        overlay: &OverlayStreamDb,
        block_env: &BlockEnv,
        profile: MainnetProfile,
        calls: &[ParsedCall],
    ) -> WitnessReadLookup {
        if self.max_entries == 0 {
            return WitnessReadLookup::Miss {
                saw_env_mismatch: false,
            };
        }
        let Some((_, variants)) = self.map.get(key) else {
            return WitnessReadLookup::Miss {
                saw_env_mismatch: false,
            };
        };

        // Tier 1: O(1) slot-incremental clean-set hit (zero SLOAD/account verification loops!).
        // Matched by monotonic `entry_id` (NEVER positional Vec index) so variant prepends or
        // concurrent cross-stream replacements can never alias a clean tag onto another variant.
        if let Some(ctx) = session_ctx {
            if let Some(sc) = self.session_clean.get(&ctx.session_id) {
                if sc.parent_hash == ctx.parent_hash
                    && sc.base_version == ctx.base_version
                    && sc.epoch == ctx.epoch
                {
                    if let Some(tag) = sc.clean_keys.get(key) {
                        if tag.local_overrides_hash == ctx.local_overrides_hash {
                            if let Some(entry) = variants.iter().find(|e| e.entry_id == tag.entry_id) {
                                if matches!(
                                    entry.verify_env_only(overlay, block_env, profile, calls),
                                    WitnessCheckResult::Hit
                                ) {
                                    return WitnessReadLookup::CleanHit {
                                        outcome: entry.outcome.clone(),
                                        entry_id: tag.entry_id,
                                    };
                                }
                            }
                        }
                    }
                }
            }
        }

        // Tier 2: Full witness verification (handles first frame, cross-stream hits, or reverted slots).
        let mut saw_env_mismatch = false;
        for entry in variants.iter() {
            match entry.verify(overlay, block_env, profile, calls) {
                WitnessCheckResult::Hit => {
                    return WitnessReadLookup::VerifiedHit {
                        outcome: entry.outcome.clone(),
                        entry_id: entry.entry_id,
                    };
                }
                WitnessCheckResult::EnvMismatch => {
                    saw_env_mismatch = true;
                }
                WitnessCheckResult::StateMismatch => {}
            }
        }
        WitnessReadLookup::Miss { saw_env_mismatch }
    }

    fn insert(&mut self, key: WitnessKey, mut entry: ProbeWitnessEntry) -> Option<u64> {
        if self.max_entries == 0 {
            return None;
        }
        // Only retain entries belonging to the currently active parentHash.
        if self.parent_hash != Some(key.parent_hash) {
            return None;
        }
        let entry_id = self.alloc_entry_id();
        entry.entry_id = entry_id;
        let new_seq = self.next_seq();
        if self.map.contains_key(&key) {
            let old_variants = {
                let (old_seq, variants) = self.map.get_mut(&key).unwrap();
                self.order.remove(old_seq);
                *old_seq = new_seq;
                let removed: Vec<ProbeWitnessEntry>;
                let is_pure = (entry.env_mask & ENV_BIT_COINBASE) == 0
                    && variants.iter().all(|v| (v.env_mask & ENV_BIT_COINBASE) == 0);
                if is_pure {
                    removed = std::mem::take(variants);
                    variants.push(entry.clone());
                } else if let Some(pos) = variants
                    .iter()
                    .position(|v| v.env_values.beneficiary == entry.env_values.beneficiary)
                {
                    removed = vec![variants.remove(pos)];
                    variants.insert(0, entry.clone());
                } else {
                    removed = if variants.len() >= MAX_WITNESS_VARIANTS_PER_KEY {
                        variants.pop().into_iter().collect()
                    } else {
                        Vec::new()
                    };
                    variants.insert(0, entry.clone());
                }
                removed
            };
            if !old_variants.is_empty() {
                self.remove_key_dependencies(&key, &old_variants);
                // Re-index any surviving variants on the same key.
                if let Some((_, variants)) = self.map.get(&key).cloned() {
                    for v in &variants {
                        self.index_entry_dependencies(&key, v);
                    }
                }
            } else {
                self.index_entry_dependencies(&key, &entry);
                // Invalidate all sessions' clean tags for `&key` whenever `variants` mutates/reorders.
                for sc in self.session_clean.values_mut() {
                    sc.clean_keys.remove(&key);
                }
            }
            self.order.insert(new_seq, key);
            return Some(entry_id);
        }
        while self.map.len() >= self.max_entries {
            if let Some((_, oldest_key)) = self.order.pop_first() {
                if let Some((_, evicted_variants)) = self.map.remove(&oldest_key) {
                    self.remove_key_dependencies(&oldest_key, &evicted_variants);
                    self.witness_evictions += 1;
                }
            } else {
                break;
            }
        }
        self.index_entry_dependencies(&key, &entry);
        self.order.insert(new_seq, key.clone());
        self.map.insert(key, (new_seq, vec![entry]));
        Some(entry_id)
    }

    fn commit_batch(
        &mut self,
        session_meta: Option<(u32, B256, u64, u64)>,
        updates: Vec<WitnessBatchUpdate>,
    ) {
        for upd in updates {
            match upd {
                WitnessBatchUpdate::Hit {
                    key,
                    entry_id,
                    local_overrides_hash,
                    was_clean_hit,
                } => {
                    self.witness_hits += 1;
                    if was_clean_hit {
                        self.slot_incremental_hits += 1;
                    }
                    let new_seq = self.next_seq();
                    let mut entry_still_present = false;
                    if let Some((old_seq, variants)) = self.map.get_mut(&key) {
                        entry_still_present = variants.iter().any(|e| e.entry_id == entry_id);
                        self.order.remove(old_seq);
                        *old_seq = new_seq;
                        self.order.insert(new_seq, key.clone());
                    }
                    if entry_still_present {
                        if let Some((sid, p_hash, base_ver, epoch)) = session_meta {
                            if let Some(sc) = self.session_clean.get_mut(&sid) {
                                if sc.parent_hash == p_hash
                                    && sc.base_version == base_ver
                                    && sc.epoch == epoch
                                {
                                    sc.clean_keys.insert(
                                        key,
                                        SessionCleanTag {
                                            entry_id,
                                            local_overrides_hash,
                                        },
                                    );
                                }
                            }
                        }
                    }
                }
                WitnessBatchUpdate::Miss {
                    key,
                    saw_env_mismatch,
                    local_overrides_hash,
                    new_entry,
                } => {
                    self.witness_misses += 1;
                    if saw_env_mismatch {
                        self.env_mismatches += 1;
                    }
                    if let Some(entry) = new_entry {
                        if let Some(entry_id) = self.insert(key.clone(), entry) {
                            if let Some((sid, p_hash, base_ver, epoch)) = session_meta {
                                if let Some(sc) = self.session_clean.get_mut(&sid) {
                                    if sc.parent_hash == p_hash
                                        && sc.base_version == base_ver
                                        && sc.epoch == epoch
                                    {
                                        sc.clean_keys.insert(
                                            key,
                                            SessionCleanTag {
                                                entry_id,
                                                local_overrides_hash,
                                            },
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    fn stats_snapshot(&self) -> WitnessStatsResponse {
        WitnessStatsResponse {
            witness_hits: self.witness_hits,
            witness_misses: self.witness_misses,
            witness_entries: self.map.len() as u64,
            witness_evictions: self.witness_evictions,
            env_mismatches: self.env_mismatches,
            slot_incremental_hits: self.slot_incremental_hits,
            slot_invalidations: self.slot_invalidations,
            parent_hash: self.parent_hash.map(|h| format!("{h:#x}")),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WitnessStatsResponse {
    witness_hits: u64,
    witness_misses: u64,
    witness_entries: u64,
    witness_evictions: u64,
    env_mismatches: u64,
    slot_incremental_hits: u64,
    slot_invalidations: u64,
    parent_hash: Option<String>,
}

#[inline]
fn spec_to_tag(spec: SpecId) -> u8 {
    match spec {
        SpecId::PRAGUE => SPEC_TAG_PRAGUE,
        SpecId::OSAKA => SPEC_TAG_OSAKA,
        _ => SPEC_TAG_OSAKA,
    }
}

#[inline]
fn miss_kind_str(tag: u8) -> &'static str {
    match tag {
        MISS_KIND_ACCOUNT => "account",
        MISS_KIND_CODE => "code",
        MISS_KIND_STORAGE => "storage",
        MISS_KIND_BLOCK_HASH => "block_hash",
        _ => "unknown",
    }
}

fn wire_call_to_stream(c: &WireCallOutcome) -> StreamCallOutcome {
    StreamCallOutcome {
        status: if c.status_ok {
            "0x1".to_string()
        } else {
            "0x0".to_string()
        },
        gas_used: format!("{:#x}", c.gas_used),
        pre_refund_inner_gas_used: c.pre_refund_inner_gas_used.map(|g| format!("{g:#x}")),
        return_data: format!("0x{}", hex::encode(c.return_data.as_ref())),
        error: c.error.clone(),
    }
}

fn wire_envelope_to_stream(o: &WireEnvelopeOutcome, fallback_id: &str) -> StreamEnvelopeOutcome {
    let (cache_miss, miss_kind, miss_address, miss_slot) = match &o.miss {
        Some(m) => (
            Some(m.message.clone()),
            Some(miss_kind_str(m.kind).to_string()),
            m.address.map(|a| format!("{a:#x}")),
            m.slot.map(|s| format!("{s:#066x}")),
        ),
        None => (None, None, None, None),
    };
    StreamEnvelopeOutcome {
        id: o.id.clone().unwrap_or_else(|| fallback_id.to_string()),
        ok: o.ok,
        timed_out: if o.timed_out { Some(true) } else { None },
        cache_miss,
        miss_kind,
        miss_address,
        miss_slot,
        evm_error: o.evm_error.clone(),
        calls: o.calls.iter().map(wire_call_to_stream).collect(),
    }
}

// ---------------------------------------------------------------------------
// Canonical JSON Contracts (matching revm-sim/src/r2_stream.rs + R3a batch)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamTargetEnv {
    number: u64,
    timestamp: u64,
    gas_limit: u64,
    base_fee_per_gas: u64,
    fee_recipient: String,
    #[serde(default)]
    prevrandao: Option<String>,
    #[serde(default)]
    excess_blob_gas: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamCodeBundle {
    id: String,
    code: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamBaseAccount {
    address: String,
    #[serde(default)]
    exists: Option<bool>,
    #[serde(default)]
    balance: Option<String>,
    #[serde(default)]
    nonce: Option<u64>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    reuse_cached_code: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamStorageEntry {
    address: String,
    slot: String,
    value: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamAccountOverride {
    address: String,
    #[serde(default)]
    balance: Option<String>,
    #[serde(default)]
    nonce: Option<u64>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    code_bundle_id: Option<String>,
    #[serde(default)]
    state_diff: Vec<(String, String)>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamCall {
    from: String,
    to: String,
    data: String,
    #[serde(default)]
    value: Option<String>,
    gas_limit: u64,
    #[serde(default)]
    gas_price: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamEnvelope {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    state_overrides: Vec<StreamAccountOverride>,
    calls: Vec<StreamCall>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamSetBlockRequest {
    #[serde(default = "default_chain_id")]
    chain_id: u64,
    parent_hash: String,
    target_env: StreamTargetEnv,
    #[serde(default)]
    code_bundles: Vec<StreamCodeBundle>,
    #[serde(default)]
    base_accounts: Vec<StreamBaseAccount>,
    #[serde(default)]
    base_storage: Vec<StreamStorageEntry>,
    #[serde(default)]
    base_block_hashes: HashMap<String, String>,
    #[serde(default, alias = "reorg")]
    is_reorg: bool,
    #[serde(default)]
    #[allow(dead_code)]
    rpc_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamPatchBaseRequest {
    parent_hash: String,
    #[serde(default)]
    accounts: Vec<StreamBaseAccount>,
    #[serde(default)]
    storage: Vec<StreamStorageEntry>,
    #[serde(default)]
    block_hashes: HashMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StreamRunR2Request {
    #[serde(default = "default_chain_id")]
    chain_id: u64,
    parent_hash: String,
    target_env: StreamTargetEnv,
    #[serde(default)]
    required_code_bundle_ids: Vec<String>,
    #[serde(default)]
    shared_state_overrides: Vec<StreamAccountOverride>,
    #[serde(default)]
    max_threads: Option<usize>,
    #[serde(default)]
    deadline_ms_from_now: Option<u64>,
    #[serde(default)]
    #[allow(dead_code)]
    learn_on_miss: Option<bool>,
    #[serde(default)]
    skip_witness: bool,
    envelopes: Vec<StreamEnvelope>,
}

#[derive(Debug, Clone)]
struct ParsedOverride {
    address: Address,
    balance: Option<U256>,
    nonce: Option<u64>,
    code: Option<(B256, Bytecode)>,
    state_diff: Vec<(U256, U256)>,
}

#[derive(Debug, Clone)]
struct ParsedCall {
    from: Address,
    to: Address,
    data: Bytes,
    value: U256,
    gas_limit: u64,
    gas_price: u128,
}

#[derive(Debug, Clone)]
struct ParsedEnvelope {
    id: String,
    probe_calls_hash: B256,
    local_overrides_hash: B256,
    overrides: Vec<ParsedOverride>,
    calls: Vec<ParsedCall>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamCallOutcome {
    status: String,
    gas_used: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pre_refund_inner_gas_used: Option<String>,
    return_data: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamEnvelopeOutcome {
    id: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    timed_out: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_miss: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    miss_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    miss_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    miss_slot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    evm_error: Option<String>,
    calls: Vec<StreamCallOutcome>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamR2Response {
    op: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    spec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stale_parent: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    missing_code_bundle_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    known_code_bundle_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cached_code_addresses: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    applied_accounts: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    applied_storage: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    learned_patches_applied: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    learner_enqueued: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    witness_hits: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    witness_misses: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exec_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    outcomes: Option<Vec<StreamEnvelopeOutcome>>,
}

// ---------------------------------------------------------------------------
// R3a Parametric Trial Batch Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct R3aExplicitCall {
    #[serde(default)]
    amount_hex: Option<String>,
    data: String,
    #[serde(default)]
    value: Option<String>,
    #[serde(default)]
    gas_limit: Option<u64>,
    #[serde(default)]
    gas_price: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct R3aCycleInput {
    id: String,
    profit_token: String,
    executor: String,
    owner: String,
    #[serde(default)]
    template_calldata_hex: Option<String>,
    #[serde(default)]
    patch_offsets16: Vec<usize>,
    #[serde(default)]
    patch_offsets32: Vec<usize>,
    #[serde(default)]
    amounts_hex: Vec<String>,
    #[serde(default)]
    calls: Vec<R3aExplicitCall>,
    #[serde(default)]
    pre_balance_slot: Option<String>,
    #[serde(default = "default_r3a_gas_limit")]
    gas_limit: u64,
    #[serde(default)]
    gas_price: Option<u64>,
    #[serde(default)]
    value: Option<String>,
    #[serde(default)]
    state_overrides: Vec<StreamAccountOverride>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct R3aBatchRequest {
    #[serde(default = "default_chain_id")]
    chain_id: u64,
    parent_hash: String,
    target_env: StreamTargetEnv,
    #[serde(default)]
    required_code_bundle_ids: Vec<String>,
    #[serde(default)]
    state_overrides: Vec<StreamAccountOverride>,
    #[serde(default)]
    max_threads: Option<usize>,
    #[serde(default)]
    deadline_ms_from_now: Option<u64>,
    cycles: Vec<R3aCycleInput>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct R3aTrialOutcome {
    amount_hex: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    timed_out: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_miss: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    miss_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    miss_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    miss_slot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    evm_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gas_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pre_refund_inner_gas_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pre_balance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    post_balance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gross_profit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    return_data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct R3aCycleOutcome {
    id: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_miss: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    miss_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    miss_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    miss_slot: Option<String>,
    trials: Vec<R3aTrialOutcome>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct R3aBatchResponse {
    op: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    spec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stale_parent: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    missing_code_bundle_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_miss: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    miss_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    miss_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    miss_slot: Option<String>,
    exec_ms: f64,
    cycles: Vec<R3aCycleOutcome>,
}

// ---------------------------------------------------------------------------
// State Validation, Block Env, Parsing Helpers
// ---------------------------------------------------------------------------

fn build_stream_block_env(env: &StreamTargetEnv) -> Result<(BlockEnv, MainnetProfile)> {
    let profile = mainnet_profile(env.timestamp)?;
    let mut block = BlockEnv::default();
    block.number = U256::from(env.number);
    block.timestamp = U256::from(env.timestamp);
    block.gas_limit = env.gas_limit;
    block.basefee = env.base_fee_per_gas;
    block.beneficiary = parse_address(&env.fee_recipient)?;
    block.prevrandao = match &env.prevrandao {
        Some(raw) => Some(parse_b256(raw)?),
        None => Some(B256::ZERO),
    };
    block.blob_excess_gas_and_price = Some(BlobExcessGasAndPrice {
        excess_blob_gas: env.excess_blob_gas,
        blob_gasprice: pinned_blob_price(env.excess_blob_gas, profile.blob_fraction)?,
    });
    Ok((block, profile))
}

enum CodeCacheAction {
    Insert(Bytecode),
    Remove,
    Keep,
}

struct ValidatedBaseChangeset {
    accounts: Vec<(Address, Option<AccountInfo>, CodeCacheAction)>,
    codes_by_hash: Vec<(B256, Bytecode)>,
    storage: Vec<((Address, U256), U256)>,
    block_hashes: Vec<(u64, B256)>,
}

fn validate_base_entries(
    persistent_codes: &BoundedPersistentCodes,
    clear_persistent_first: bool,
    accounts: &[StreamBaseAccount],
    storage: &[StreamStorageEntry],
    block_hashes: &HashMap<String, String>,
) -> Result<ValidatedBaseChangeset> {
    let mut staged_accounts = Vec::with_capacity(accounts.len());
    let mut staged_codes = Vec::new();
    let mut local_code_overlay: HashMap<Address, Option<Bytecode>> = HashMap::new();

    for acc in accounts {
        let addr = parse_address(&acc.address)?;
        if acc.exists == Some(false) {
            local_code_overlay.insert(addr, None);
            staged_accounts.push((addr, None, CodeCacheAction::Remove));
            continue;
        }
        let balance = match &acc.balance {
            Some(v) => parse_u256(v)?,
            None => U256::ZERO,
        };
        let nonce = acc.nonce.unwrap_or(0);
        let (code, cache_action) = match &acc.code {
            Some(hex_code) => {
                let bytes = parse_hex_bytes(hex_code)?;
                if bytes.is_empty() {
                    local_code_overlay.insert(addr, None);
                    (None, CodeCacheAction::Remove)
                } else {
                    let bc = build_bytecode(bytes)?;
                    let raw = bc.original_byte_slice();
                    if is_cacheable_contract_code(raw) {
                        local_code_overlay.insert(addr, Some(bc.clone()));
                        (Some(bc.clone()), CodeCacheAction::Insert(bc))
                    } else {
                        local_code_overlay.insert(addr, None);
                        (Some(bc), CodeCacheAction::Remove)
                    }
                }
            }
            None if acc.reuse_cached_code == Some(true) => {
                let cached = match local_code_overlay.get(&addr) {
                    Some(Some(bc)) => bc.clone(),
                    Some(None) => {
                        return Err(err_msg(format!(
                            "reuseCachedCode requested for evicted/non-cacheable contract {addr:#x}"
                        )));
                    }
                    None if clear_persistent_first => {
                        return Err(err_msg(format!(
                            "reuseCachedCode requested during reorg clear for {addr:#x}"
                        )));
                    }
                    None => persistent_codes.get(&addr).cloned().ok_or_else(|| {
                        err_msg(format!(
                            "reuseCachedCode requested for uncached contract {addr:#x}"
                        ))
                    })?,
                };
                (Some(cached), CodeCacheAction::Keep)
            }
            None => {
                local_code_overlay.insert(addr, None);
                (None, CodeCacheAction::Remove)
            }
        };

        let info_opt =
            if balance.is_zero() && nonce == 0 && code.is_none() && acc.exists != Some(true) {
                None
            } else {
                let mut info = AccountInfo::default()
                    .with_balance(balance)
                    .with_nonce(nonce);
                if let Some(bc) = code {
                    let hash = bc.hash_slow();
                    info = info.with_code(bc.clone());
                    staged_codes.push((hash, bc));
                }
                Some(info)
            };
        staged_accounts.push((addr, info_opt, cache_action));
    }

    let mut staged_storage = Vec::with_capacity(storage.len());
    for entry in storage {
        let addr = parse_address(&entry.address)?;
        let slot = parse_u256(&entry.slot)?;
        let value = parse_u256(&entry.value)?;
        staged_storage.push(((addr, slot), value));
    }

    let mut staged_block_hashes = Vec::with_capacity(block_hashes.len());
    for (num_str, hash_str) in block_hashes {
        let num = num_str
            .parse::<u64>()
            .map_err(|e| err_msg(format!("invalid baseBlockHashes key {num_str}: {e}")))?;
        staged_block_hashes.push((num, parse_b256(hash_str)?));
    }

    Ok(ValidatedBaseChangeset {
        accounts: staged_accounts,
        codes_by_hash: staged_codes,
        storage: staged_storage,
        block_hashes: staged_block_hashes,
    })
}

fn commit_base_changeset(
    base: &mut StreamBaseCache,
    persistent_codes: &mut BoundedPersistentCodes,
    changeset: ValidatedBaseChangeset,
) -> (usize, usize) {
    let applied_accounts = changeset.accounts.len();
    let applied_storage = changeset.storage.len();
    for (hash, bc) in changeset.codes_by_hash {
        base.codes_by_hash.insert(hash, bc);
    }
    for (addr, info_opt, action) in changeset.accounts {
        match action {
            CodeCacheAction::Insert(bc) => persistent_codes.insert(addr, bc),
            CodeCacheAction::Remove => persistent_codes.remove(&addr),
            CodeCacheAction::Keep => {}
        }
        base.accounts.insert(addr, info_opt);
    }
    for (k, v) in changeset.storage {
        base.storage.insert(k, v);
    }
    for (num, hash) in changeset.block_hashes {
        base.block_hashes.insert(num, hash);
    }
    (applied_accounts, applied_storage)
}

fn parse_overrides(
    raw_overrides: &[StreamAccountOverride],
    code_bundles: &HashMap<String, (B256, Bytecode)>,
    missing_bundles: &mut HashSet<String>,
) -> Result<Vec<ParsedOverride>> {
    let mut overrides = Vec::with_capacity(raw_overrides.len());
    for ov in raw_overrides {
        let address = parse_address(&ov.address)?;
        let balance = ov.balance.as_deref().map(parse_u256).transpose()?;
        let code = match (&ov.code, &ov.code_bundle_id) {
            (Some(_), Some(_)) => {
                return Err(err_msg(format!(
                    "override for {address:#x} sets both code and codeBundleId"
                )));
            }
            (Some(hex_code), None) => {
                let bytes = parse_hex_bytes(hex_code)?;
                let hash = keccak256(&bytes);
                Some((hash, build_bytecode(bytes)?))
            }
            (None, Some(bid)) => {
                let norm_id = bid.trim().to_ascii_lowercase();
                match code_bundles.get(&norm_id) {
                    Some((hash, bc)) => Some((*hash, bc.clone())),
                    None => {
                        missing_bundles.insert(norm_id);
                        None
                    }
                }
            }
            (None, None) => None,
        };
        let mut state_diff = Vec::with_capacity(ov.state_diff.len());
        for (slot_hex, val_hex) in &ov.state_diff {
            let slot = parse_u256(slot_hex)?;
            let val = parse_u256(val_hex)?;
            state_diff.push((slot, val));
        }
        overrides.push(ParsedOverride {
            address,
            balance,
            nonce: ov.nonce,
            code,
            state_diff,
        });
    }
    Ok(overrides)
}

/// Merge batch-wide `shared` overrides with per-envelope `local` overrides (`local` fields & slots
/// take precedence over `shared` on the same address, matching `mergeExtraStateDiffIntoEnvelopes`).
fn merge_shared_and_local_overrides(
    shared: &[ParsedOverride],
    local: &[ParsedOverride],
) -> Vec<ParsedOverride> {
    if shared.is_empty() {
        return local.to_vec();
    }
    if local.is_empty() {
        return shared.to_vec();
    }
    let mut out: Vec<ParsedOverride> = Vec::with_capacity(local.len() + shared.len());
    let mut idx_by_addr: HashMap<Address, usize> = HashMap::with_capacity(local.len() + shared.len());
    for ov in local {
        if let Some(&pos) = idx_by_addr.get(&ov.address) {
            let cur = &mut out[pos];
            if ov.balance.is_some() {
                cur.balance = ov.balance;
            }
            if ov.nonce.is_some() {
                cur.nonce = ov.nonce;
            }
            if ov.code.is_some() {
                cur.code = ov.code.clone();
            }
            for &(s, v) in &ov.state_diff {
                if let Some(pair) = cur.state_diff.iter_mut().find(|p| p.0 == s) {
                    pair.1 = v;
                } else {
                    cur.state_diff.push((s, v));
                }
            }
        } else {
            idx_by_addr.insert(ov.address, out.len());
            out.push(ov.clone());
        }
    }
    for ext in shared {
        if let Some(&pos) = idx_by_addr.get(&ext.address) {
            let cur = &mut out[pos];
            if cur.balance.is_none() {
                cur.balance = ext.balance;
            }
            if cur.nonce.is_none() {
                cur.nonce = ext.nonce;
            }
            if cur.code.is_none() {
                cur.code = ext.code.clone();
            }
            for &(s, v) in &ext.state_diff {
                if !cur.state_diff.iter().any(|p| p.0 == s) {
                    cur.state_diff.push((s, v));
                }
            }
        } else {
            idx_by_addr.insert(ext.address, out.len());
            out.push(ext.clone());
        }
    }
    out
}

/// Cryptographic 256-bit hash of the probe call sequence (independent of `streamName`
/// and `stateOverrides`) for cross-stream `ProbeWitness` cache lookup.
fn compute_probe_calls_hash(chain_id: u64, calls: &[ParsedCall]) -> B256 {
    let mut buf = Vec::with_capacity(16 + calls.len() * 128);
    buf.extend_from_slice(&chain_id.to_be_bytes());
    buf.extend_from_slice(&(calls.len() as u64).to_be_bytes());
    for c in calls {
        buf.extend_from_slice(c.from.as_slice());
        buf.extend_from_slice(c.to.as_slice());
        buf.extend_from_slice(&c.value.to_be_bytes::<32>());
        buf.extend_from_slice(&c.gas_limit.to_be_bytes());
        buf.extend_from_slice(&c.gas_price.to_be_bytes());
        buf.extend_from_slice(&(c.data.len() as u64).to_be_bytes());
        buf.extend_from_slice(c.data.as_ref());
    }
    keccak256(&buf)
}

fn parse_envelopes(
    chain_id: u64,
    shared_raw_overrides: &[StreamAccountOverride],
    envelopes: &[StreamEnvelope],
    code_bundles: &HashMap<String, (B256, Bytecode)>,
    default_base_fee: u64,
    skip_witness: bool,
) -> Result<(Vec<ParsedOverride>, Vec<ParsedEnvelope>, Vec<String>)> {
    let mut missing_bundles: HashSet<String> = HashSet::new();
    let shared_parsed =
        parse_overrides(shared_raw_overrides, code_bundles, &mut missing_bundles)?;
    let mut parsed = Vec::with_capacity(envelopes.len());

    for (idx, env) in envelopes.iter().enumerate() {
        let local_overrides = parse_overrides(&env.state_overrides, code_bundles, &mut missing_bundles)?;
        let mut calls = Vec::with_capacity(env.calls.len());
        for call in &env.calls {
            let value = match call.value.as_deref() {
                Some(v) => parse_u256(v)?,
                None => U256::ZERO,
            };
            calls.push(ParsedCall {
                from: parse_address(&call.from)?,
                to: parse_address(&call.to)?,
                data: Bytes::from(parse_hex_bytes(&call.data)?),
                value,
                gas_limit: call.gas_limit,
                gas_price: u128::from(call.gas_price.unwrap_or(default_base_fee)),
            });
        }
        let probe_calls_hash = if skip_witness {
            B256::ZERO
        } else {
            compute_probe_calls_hash(chain_id, &calls)
        };
        let local_overrides_hash = compute_overrides_hash(&local_overrides);
        parsed.push(ParsedEnvelope {
            id: env.id.clone().unwrap_or_else(|| format!("env-{idx}")),
            probe_calls_hash,
            local_overrides_hash,
            overrides: local_overrides,
            calls,
        });
    }

    let mut missing: Vec<String> = missing_bundles.into_iter().collect();
    missing.sort();
    Ok((shared_parsed, parsed, missing))
}

/// Lightweight borrow wrapper so `CacheDB` can reference a shared `OverlayStreamDb` with zero cloning.
struct OverlayRef<'a>(&'a OverlayStreamDb);

impl<'a> DatabaseRef for OverlayRef<'a> {
    type Error = StreamDbError;

    #[inline]
    fn basic_ref(&self, address: Address) -> std::result::Result<Option<AccountInfo>, Self::Error> {
        self.0.basic_ref(address)
    }

    #[inline]
    fn code_by_hash_ref(&self, code_hash: B256) -> std::result::Result<Bytecode, Self::Error> {
        self.0.code_by_hash_ref(code_hash)
    }

    #[inline]
    fn storage_ref(&self, address: Address, index: U256) -> std::result::Result<U256, Self::Error> {
        self.0.storage_ref(address, index)
    }

    #[inline]
    fn block_hash_ref(&self, number: u64) -> std::result::Result<B256, Self::Error> {
        self.0.block_hash_ref(number)
    }
}

/// Fast deterministic fingerprint over an envelope's local overrides (usually empty or 1 static recorder).
fn compute_overrides_hash(overrides: &[ParsedOverride]) -> B256 {
    if overrides.is_empty() {
        return B256::ZERO;
    }
    WORKER_REVM_ARENA.with(|arena| {
        let mut guard = arena.borrow_mut();
        let buf = &mut guard.scratch_bytes;
        buf.clear();
        buf.extend_from_slice(&(overrides.len() as u32).to_le_bytes());
        for ov in overrides {
            buf.extend_from_slice(ov.address.as_slice());
            match ov.balance {
                Some(b) => {
                    buf.push(1);
                    buf.extend_from_slice(&b.to_be_bytes::<32>());
                }
                None => buf.push(0),
            }
            match ov.nonce {
                Some(n) => {
                    buf.push(1);
                    buf.extend_from_slice(&n.to_le_bytes());
                }
                None => buf.push(0),
            }
            match &ov.code {
                Some((h, _)) => {
                    buf.push(1);
                    buf.extend_from_slice(h.as_slice());
                }
                None => buf.push(0),
            }
            buf.extend_from_slice(&(ov.state_diff.len() as u32).to_le_bytes());
            for &(slot, val) in &ov.state_diff {
                buf.extend_from_slice(&slot.to_be_bytes::<32>());
                buf.extend_from_slice(&val.to_be_bytes::<32>());
            }
        }
        keccak256(&buf[..])
    })
}

fn build_wire_block_env(env: &WireTargetEnv) -> Result<(BlockEnv, MainnetProfile)> {
    let profile = mainnet_profile(env.timestamp)?;
    let mut block = BlockEnv::default();
    block.number = U256::from(env.number);
    block.timestamp = U256::from(env.timestamp);
    block.gas_limit = env.gas_limit;
    block.basefee = env.base_fee_per_gas;
    block.beneficiary = env.fee_recipient;
    block.prevrandao = Some(env.prevrandao.unwrap_or(B256::ZERO));
    block.blob_excess_gas_and_price = Some(BlobExcessGasAndPrice {
        excess_blob_gas: env.excess_blob_gas,
        blob_gasprice: pinned_blob_price(env.excess_blob_gas, profile.blob_fraction)?,
    });
    Ok((block, profile))
}

fn parse_wire_overrides(
    raw_overrides: &[WireAccountOverride],
    code_bundles: &HashMap<String, (B256, Bytecode)>,
    missing_bundles: &mut HashSet<String>,
) -> Result<Vec<ParsedOverride>> {
    let mut overrides = Vec::with_capacity(raw_overrides.len());
    for ov in raw_overrides {
        let code = match (&ov.inline_code, &ov.code_bundle_id) {
            (Some(_), Some(_)) => {
                return Err(err_msg(format!(
                    "override for {:#x} sets both code and codeBundleId",
                    ov.address
                )));
            }
            (Some(bytes), None) => {
                let hash = keccak256(bytes);
                Some((hash, build_bytecode(bytes.clone())?))
            }
            (None, Some(bid)) => {
                let norm_id = bid.normalized_string();
                match code_bundles.get(&norm_id) {
                    Some((hash, bc)) => Some((*hash, bc.clone())),
                    None => {
                        missing_bundles.insert(norm_id);
                        None
                    }
                }
            }
            (None, None) => None,
        };
        overrides.push(ParsedOverride {
            address: ov.address,
            balance: ov.balance,
            nonce: ov.nonce,
            code,
            state_diff: ov.state_diff.clone(),
        });
    }
    Ok(overrides)
}

fn validate_wire_base_entries(
    persistent_codes: &BoundedPersistentCodes,
    clear_persistent_first: bool,
    accounts: &[WireBaseAccount],
    storage: &[(Address, U256, U256)],
    block_hashes: &[(u64, B256)],
) -> Result<ValidatedBaseChangeset> {
    let mut staged_accounts = Vec::with_capacity(accounts.len());
    let mut staged_codes = Vec::new();
    let mut local_code_overlay: HashMap<Address, Option<Bytecode>> = HashMap::new();

    for acc in accounts {
        let addr = acc.address;
        if acc.exists == Some(false) {
            local_code_overlay.insert(addr, None);
            staged_accounts.push((addr, None, CodeCacheAction::Remove));
            continue;
        }
        let balance = acc.balance.unwrap_or(U256::ZERO);
        let nonce = acc.nonce.unwrap_or(0);
        let (code, cache_action) = match &acc.code {
            Some(bytes) => {
                if bytes.is_empty() {
                    local_code_overlay.insert(addr, None);
                    (None, CodeCacheAction::Remove)
                } else {
                    let bc = build_bytecode(bytes.clone())?;
                    let raw = bc.original_byte_slice();
                    if is_cacheable_contract_code(raw) {
                        local_code_overlay.insert(addr, Some(bc.clone()));
                        (Some(bc.clone()), CodeCacheAction::Insert(bc))
                    } else {
                        local_code_overlay.insert(addr, None);
                        (Some(bc), CodeCacheAction::Remove)
                    }
                }
            }
            None if acc.reuse_cached_code => {
                let cached = match local_code_overlay.get(&addr) {
                    Some(Some(bc)) => bc.clone(),
                    Some(None) => {
                        return Err(err_msg(format!(
                            "reuseCachedCode requested for evicted/non-cacheable contract {addr:#x}"
                        )));
                    }
                    None if clear_persistent_first => {
                        return Err(err_msg(format!(
                            "reuseCachedCode requested during reorg clear for {addr:#x}"
                        )));
                    }
                    None => persistent_codes.get(&addr).cloned().ok_or_else(|| {
                        err_msg(format!(
                            "reuseCachedCode requested for uncached contract {addr:#x}"
                        ))
                    })?,
                };
                (Some(cached), CodeCacheAction::Keep)
            }
            None => {
                local_code_overlay.insert(addr, None);
                (None, CodeCacheAction::Remove)
            }
        };

        let info_opt =
            if balance.is_zero() && nonce == 0 && code.is_none() && acc.exists != Some(true) {
                None
            } else {
                let mut info = AccountInfo::default()
                    .with_balance(balance)
                    .with_nonce(nonce);
                if let Some(bc) = code {
                    let hash = bc.hash_slow();
                    info = info.with_code(bc.clone());
                    staged_codes.push((hash, bc));
                }
                Some(info)
            };
        staged_accounts.push((addr, info_opt, cache_action));
    }

    let mut staged_storage = Vec::with_capacity(storage.len());
    for &(addr, slot, value) in storage {
        staged_storage.push(((addr, slot), value));
    }

    Ok(ValidatedBaseChangeset {
        accounts: staged_accounts,
        codes_by_hash: staged_codes,
        storage: staged_storage,
        block_hashes: block_hashes.to_vec(),
    })
}

#[inline]
fn build_envelope_overlay(
    base: &Arc<StreamBaseCache>,
    shared_overlay: Option<&Arc<OverlayStreamDb>>,
    shared_fallback: &[ParsedOverride],
    local_overrides: &[ParsedOverride],
) -> std::result::Result<OverlayStreamDb, StreamDbError> {
    if let Some(shared_ov) = shared_overlay {
        return OverlayStreamDb::new_child(Arc::clone(shared_ov), local_overrides);
    }
    if !shared_fallback.is_empty() {
        let merged = merge_shared_and_local_overrides(shared_fallback, local_overrides);
        return OverlayStreamDb::new(Arc::clone(base), &merged);
    }
    OverlayStreamDb::new(Arc::clone(base), local_overrides)
}

#[inline]
fn tx_intrinsic_gas(data: &[u8]) -> u64 {
    let mut gas: u64 = 21_000;
    for &b in data {
        gas += if b == 0 { 4 } else { 16 };
    }
    gas
}

// ---------------------------------------------------------------------------
// Envelope Execution with Slot-Level Incremental ProbeWitness + Worker Arena
// ---------------------------------------------------------------------------

fn run_envelope_with_witness(
    base: &Arc<StreamBaseCache>,
    shared_overlay: Option<&Arc<OverlayStreamDb>>,
    shared_fallback: &[ParsedOverride],
    witness_cache: &Arc<RwLock<ProbeWitnessLru>>,
    session_meta: Option<(u32, B256, u64, u64)>,
    parent_hash: B256,
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    env: &ParsedEnvelope,
    deadline: Option<Instant>,
) -> (WireEnvelopeOutcome, Option<WitnessBatchUpdate>, bool /* witness_hit */) {
    if deadline.is_some_and(|d| Instant::now() >= d) {
        return (
            WireEnvelopeOutcome {
                id: None,
                ok: false,
                timed_out: true,
                miss: None,
                evm_error: None,
                calls: Vec::new(),
            },
            None,
            false,
        );
    }

    let overlay =
        match build_envelope_overlay(base, shared_overlay, shared_fallback, &env.overrides) {
            Ok(ov) => ov,
            Err(miss) => {
                return (
                    WireEnvelopeOutcome {
                        id: None,
                        ok: false,
                        timed_out: false,
                        miss: Some(miss.to_wire_miss()),
                        evm_error: None,
                        calls: Vec::new(),
                    },
                    None,
                    false,
                );
            }
        };

    let witness_key = WitnessKey {
        parent_hash,
        probe_calls_hash: env.probe_calls_hash,
    };

    let lookup_ctx = session_meta.map(|(sid, p_hash, base_ver, epoch)| SessionLookupCtx {
        session_id: sid,
        parent_hash: p_hash,
        base_version: base_ver,
        epoch,
        local_overrides_hash: env.local_overrides_hash,
    });

    // Lock-free parallel shared-read witness lookup (Tier 1 O(1) slot-incremental clean set,
    // then Tier 2 full witness verify). Zero exclusive Mutex contention across worker threads!
    let saw_env_mismatch = {
        let guard = witness_cache
            .read()
            .unwrap_or_else(|e| e.into_inner());
        match guard.lookup_read_only(&witness_key, lookup_ctx, &overlay, block_env, profile, &env.calls) {
            WitnessReadLookup::CleanHit { outcome, entry_id } => {
                return (
                    outcome,
                    Some(WitnessBatchUpdate::Hit {
                        key: witness_key,
                        entry_id,
                        local_overrides_hash: env.local_overrides_hash,
                        was_clean_hit: true,
                    }),
                    true,
                );
            }
            WitnessReadLookup::VerifiedHit { outcome, entry_id } => {
                return (
                    outcome,
                    Some(WitnessBatchUpdate::Hit {
                        key: witness_key,
                        entry_id,
                        local_overrides_hash: env.local_overrides_hash,
                        was_clean_hit: false,
                    }),
                    true,
                );
            }
            WitnessReadLookup::Miss { saw_env_mismatch } => saw_env_mismatch,
        }
    };

    // Witness miss: execute envelope in revm using thread-local WorkerRevmArena buffers.
    let in_evm_exec = Rc::new(Cell::new(true));
    let recorded_buf = arena_take_recorded();
    let tracking =
        TrackingStreamDb::new_with_recorded(&overlay, block_env.beneficiary, Rc::clone(&in_evm_exec), recorded_buf);
    let mut db = CacheDB {
        cache: arena_take_cache(),
        db: tracking,
    };
    let mut inspector = ProbeWitnessInspector::new(Rc::clone(&in_evm_exec));

    let mut outcomes = Vec::with_capacity(env.calls.len());
    let mut any_call_has_tip = false;

    for call in &env.calls {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            let CacheDB { cache, db: trk } = db;
            arena_put_cache(cache);
            arena_put_recorded(trk.recorded.into_inner());
            return (
                WireEnvelopeOutcome {
                    id: None,
                    ok: false,
                    timed_out: true,
                    miss: None,
                    evm_error: None,
                    calls: outcomes,
                },
                Some(WitnessBatchUpdate::Miss {
                    key: witness_key,
                    saw_env_mismatch,
                    local_overrides_hash: env.local_overrides_hash,
                    new_entry: None,
                }),
                false,
            );
        }
        if call.gas_price > u128::from(block_env.basefee) {
            any_call_has_tip = true;
        }
        inspector.frame_depth = 0;
        in_evm_exec.set(true);

        let tx = TxEnv::builder()
            .tx_type(Some(0))
            .caller(call.from)
            .to(call.to)
            .gas_limit(call.gas_limit)
            .gas_price(call.gas_price)
            .gas_priority_fee(None)
            .value(call.value)
            .data(call.data.clone())
            .chain_id(Some(chain_id))
            .build_fill();

        let ctx = Context::mainnet()
            .modify_cfg_chained(|cfg| {
                cfg.chain_id = chain_id;
                cfg.set_spec_and_mainnet_gas_params(profile.spec);
                cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
                cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
                cfg.disable_eip3607 = true;
                cfg.disable_nonce_check = true;
                cfg.tx_chain_id_check = false;
            })
            .with_block(block_env.clone())
            .with_db(&mut db);
        let mut evm = ctx.build_mainnet_with_inspector(&mut inspector);
        match evm.inspect_tx(tx) {
            Ok(res_and_state) => {
                let gas_used = res_and_state.result.tx_gas_used();
                let outcome = match &res_and_state.result {
                    ExecutionResult::Success { output, .. } => WireCallOutcome {
                        status_ok: true,
                        gas_used,
                        pre_refund_inner_gas_used: None,
                        return_data: output.data().clone(),
                        error: None,
                    },
                    ExecutionResult::Revert { output, .. } => WireCallOutcome {
                        status_ok: false,
                        gas_used,
                        pre_refund_inner_gas_used: None,
                        return_data: output.clone(),
                        error: Some("revert".to_string()),
                    },
                    ExecutionResult::Halt { reason, .. } => WireCallOutcome {
                        status_ok: false,
                        gas_used,
                        pre_refund_inner_gas_used: None,
                        return_data: Bytes::new(),
                        error: Some(format!("halt: {reason:?}")),
                    },
                };
                db.commit(res_and_state.state);
                if env.calls.len() > 1 {
                    if call.gas_price == u128::from(block_env.basefee)
                        && !db.db.recorded.borrow().exec_touched_beneficiary
                    {
                        db.cache.accounts.remove(&block_env.beneficiary);
                    } else if call.gas_price > u128::from(block_env.basefee) {
                        if let Ok(pre_ben) = overlay.basic_ref(block_env.beneficiary) {
                            db.db
                                .recorded
                                .borrow_mut()
                                .accounts
                                .entry(block_env.beneficiary)
                                .or_insert_with(|| {
                                    pre_ben.as_ref().map(|i| (i.balance, i.nonce, i.code_hash))
                                });
                        }
                    }
                }
                outcomes.push(outcome);
            }
            Err(EVMError::Database(miss)) => {
                // NEVER insert CacheMiss outcomes into ProbeWitness LRU!
                let CacheDB { cache, db: trk } = db;
                arena_put_cache(cache);
                arena_put_recorded(trk.recorded.into_inner());
                return (
                    WireEnvelopeOutcome {
                        id: None,
                        ok: false,
                        timed_out: false,
                        miss: Some(miss.to_wire_miss()),
                        evm_error: None,
                        calls: outcomes,
                    },
                    Some(WitnessBatchUpdate::Miss {
                        key: witness_key,
                        saw_env_mismatch,
                        local_overrides_hash: env.local_overrides_hash,
                        new_entry: None,
                    }),
                    false,
                );
            }
            Err(err) => {
                let CacheDB { cache, db: trk } = db;
                arena_put_cache(cache);
                arena_put_recorded(trk.recorded.into_inner());
                return (
                    WireEnvelopeOutcome {
                        id: None,
                        ok: false,
                        timed_out: false,
                        miss: None,
                        evm_error: Some(format!("evm-error: {err}")),
                        calls: outcomes,
                    },
                    Some(WitnessBatchUpdate::Miss {
                        key: witness_key,
                        saw_env_mismatch,
                        local_overrides_hash: env.local_overrides_hash,
                        new_entry: None,
                    }),
                    false,
                );
            }
        }
    }

    let final_outcome = WireEnvelopeOutcome {
        id: None,
        ok: true,
        timed_out: false,
        miss: None,
        evm_error: None,
        calls: outcomes,
    };

    // Extract recorded reads into compact witness vectors, then return maps to thread-local arena!
    let CacheDB { cache, db: trk } = db;
    arena_put_cache(cache);
    let recorded = trk.recorded.into_inner();

    let mut env_mask = inspector.env_mask;
    if recorded.exec_touched_beneficiary {
        env_mask |= ENV_BIT_COINBASE;
    }
    if !recorded.block_hashes.is_empty() {
        env_mask |= ENV_BIT_BLOCKHASH;
    }
    if env.calls.len() > 1 && any_call_has_tip {
        env_mask |= ENV_BIT_COINBASE | ENV_BIT_BASEFEE;
    }

    let sloads: Vec<(Address, U256, U256)> = recorded
        .sloads
        .iter()
        .map(|(&(a, s), &v)| (a, s, v))
        .collect();
    let accounts: Vec<(Address, Option<(U256, u64, B256)>)> = recorded
        .accounts
        .iter()
        .map(|(&a, &v)| (a, v))
        .collect();
    let block_hashes: Vec<(u64, B256)> = recorded
        .block_hashes
        .iter()
        .map(|(&n, &h)| (n, h))
        .collect();
    arena_put_recorded(recorded);

    let entry = ProbeWitnessEntry {
        entry_id: 0,
        sloads,
        accounts,
        block_hashes,
        env_mask,
        env_values: RecordedEnvValues {
            spec: profile.spec,
            beneficiary: block_env.beneficiary,
            timestamp: block_env.timestamp,
            number: block_env.number,
            prevrandao: block_env.prevrandao,
            gas_limit: block_env.gas_limit,
            basefee: block_env.basefee,
            blob_excess_gas_and_price: block_env.blob_excess_gas_and_price,
        },
        outcome: final_outcome.clone(),
    };

    (
        final_outcome,
        Some(WitnessBatchUpdate::Miss {
            key: witness_key,
            saw_env_mismatch,
            local_overrides_hash: env.local_overrides_hash,
            new_entry: Some(entry),
        }),
        false,
    )
}

/// Direct zero-witness envelope execution (`skipWitness == true`) backed by `WorkerRevmArena`.
fn run_envelope_direct(
    base: &Arc<StreamBaseCache>,
    shared_overlay: Option<&Arc<OverlayStreamDb>>,
    shared_fallback: &[ParsedOverride],
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    env: &ParsedEnvelope,
    deadline: Option<Instant>,
) -> WireEnvelopeOutcome {
    if deadline.is_some_and(|d| Instant::now() >= d) {
        return WireEnvelopeOutcome {
            id: None,
            ok: false,
            timed_out: true,
            miss: None,
            evm_error: None,
            calls: Vec::new(),
        };
    }

    let overlay =
        match build_envelope_overlay(base, shared_overlay, shared_fallback, &env.overrides) {
            Ok(ov) => ov,
            Err(miss) => {
                return WireEnvelopeOutcome {
                    id: None,
                    ok: false,
                    timed_out: false,
                    miss: Some(miss.to_wire_miss()),
                    evm_error: None,
                    calls: Vec::new(),
                };
            }
        };

    let mut db = CacheDB {
        cache: arena_take_cache(),
        db: overlay,
    };
    let mut outcomes = Vec::with_capacity(env.calls.len());

    for call in &env.calls {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            arena_put_cache(db.cache);
            return WireEnvelopeOutcome {
                id: None,
                ok: false,
                timed_out: true,
                miss: None,
                evm_error: None,
                calls: outcomes,
            };
        }

        let intrinsic_gas = tx_intrinsic_gas(call.data.as_ref());
        let tx = TxEnv::builder()
            .tx_type(Some(0))
            .caller(call.from)
            .to(call.to)
            .gas_limit(call.gas_limit)
            .gas_price(call.gas_price)
            .gas_priority_fee(None)
            .value(call.value)
            .data(call.data.clone())
            .chain_id(Some(chain_id))
            .build_fill();

        let ctx = Context::mainnet()
            .modify_cfg_chained(|cfg| {
                cfg.chain_id = chain_id;
                cfg.set_spec_and_mainnet_gas_params(profile.spec);
                cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
                cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
                cfg.disable_eip3607 = true;
                cfg.disable_nonce_check = true;
                cfg.tx_chain_id_check = false;
            })
            .with_block(block_env.clone())
            .with_db(&mut db);
        let mut evm = ctx.build_mainnet();
        match evm.transact(tx) {
            Ok(res_and_state) => {
                let gas_used = res_and_state.result.tx_gas_used();
                let pre_refund_inner = res_and_state
                    .result
                    .gas()
                    .total_gas_spent()
                    .saturating_sub(intrinsic_gas);
                let outcome = match &res_and_state.result {
                    ExecutionResult::Success { output, .. } => WireCallOutcome {
                        status_ok: true,
                        gas_used,
                        pre_refund_inner_gas_used: Some(pre_refund_inner),
                        return_data: output.data().clone(),
                        error: None,
                    },
                    ExecutionResult::Revert { output, .. } => WireCallOutcome {
                        status_ok: false,
                        gas_used,
                        pre_refund_inner_gas_used: Some(pre_refund_inner),
                        return_data: output.clone(),
                        error: Some("revert".to_string()),
                    },
                    ExecutionResult::Halt { reason, .. } => WireCallOutcome {
                        status_ok: false,
                        gas_used,
                        pre_refund_inner_gas_used: Some(pre_refund_inner),
                        return_data: Bytes::new(),
                        error: Some(format!("halt: {reason:?}")),
                    },
                };
                db.commit(res_and_state.state);
                outcomes.push(outcome);
            }
            Err(EVMError::Database(miss)) => {
                arena_put_cache(db.cache);
                return WireEnvelopeOutcome {
                    id: None,
                    ok: false,
                    timed_out: false,
                    miss: Some(miss.to_wire_miss()),
                    evm_error: None,
                    calls: outcomes,
                };
            }
            Err(err) => {
                arena_put_cache(db.cache);
                return WireEnvelopeOutcome {
                    id: None,
                    ok: false,
                    timed_out: false,
                    miss: None,
                    evm_error: Some(format!("evm-error: {err}")),
                    calls: outcomes,
                };
            }
        }
    }

    arena_put_cache(db.cache);
    WireEnvelopeOutcome {
        id: None,
        ok: true,
        timed_out: false,
        miss: None,
        evm_error: None,
        calls: outcomes,
    }
}

// ---------------------------------------------------------------------------
// R3a Trial Execution (Shared Cycle Overlay + Hoisted Pre-Balance + Arena)
// ---------------------------------------------------------------------------

struct PreparedR3aTrial {
    cycle_idx: usize,
    trial_idx: usize,
    amount: WireR3aAmount,
    profit_token: Address,
    executor: Address,
    owner: Address,
    pre_balance_slot: Option<U256>,
    calldata: Bytes,
    value: U256,
    gas_limit: u64,
    gas_price: u128,
}

#[inline]
fn signed_profit_parts(post: U256, pre: U256) -> (bool, U256) {
    if post >= pre {
        (false, post - pre)
    } else {
        (true, pre - post)
    }
}

fn format_signed_profit_parts(neg: bool, abs: U256) -> String {
    if neg {
        format!("-{abs}")
    } else {
        format!("{abs:#x}")
    }
}

fn wire_r3a_trial_to_json(t: &WireR3aTrialOutcome) -> R3aTrialOutcome {
    let amount_hex = match &t.amount {
        WireR3aAmount::U256(a) => format!("{a:#x}"),
        WireR3aAmount::Text(s) => s.clone(),
    };
    let (cache_miss, miss_kind, miss_address, miss_slot) = match &t.miss {
        Some(m) => (
            Some(m.message.clone()),
            Some(miss_kind_str(m.kind).to_string()),
            m.address.map(|a| format!("{a:#x}")),
            m.slot.map(|s| format!("{s:#066x}")),
        ),
        None => (None, None, None, None),
    };
    match &t.exec {
        Some(ex) => R3aTrialOutcome {
            amount_hex,
            ok: t.ok,
            timed_out: if t.timed_out { Some(true) } else { None },
            cache_miss,
            miss_kind,
            miss_address,
            miss_slot,
            evm_error: t.evm_error.clone(),
            status: Some(if ex.status_ok {
                "0x1".to_string()
            } else {
                "0x0".to_string()
            }),
            gas_used: Some(format!("{:#x}", ex.gas_used)),
            pre_refund_inner_gas_used: ex.pre_refund_inner_gas_used.map(|g| format!("{g:#x}")),
            pre_balance: Some(format!("{:#x}", ex.pre_balance)),
            post_balance: Some(format!("{:#x}", ex.post_balance)),
            gross_profit: Some(format_signed_profit_parts(
                ex.gross_profit_negative,
                ex.gross_profit_abs,
            )),
            return_data: Some(format!("0x{}", hex::encode(ex.return_data.as_ref()))),
            error: ex.error.clone(),
        },
        None => R3aTrialOutcome {
            amount_hex,
            ok: t.ok,
            timed_out: if t.timed_out { Some(true) } else { None },
            cache_miss,
            miss_kind,
            miss_address,
            miss_slot,
            evm_error: t.evm_error.clone(),
            status: None,
            gas_used: None,
            pre_refund_inner_gas_used: None,
            pre_balance: None,
            post_balance: None,
            gross_profit: None,
            return_data: None,
            error: None,
        },
    }
}

fn read_profit_token_balance<DB: DatabaseRef<Error = StreamDbError>>(
    db: &mut CacheDB<DB>,
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    profit_token: Address,
    executor: Address,
    owner: Address,
    pre_balance_slot: Option<U256>,
) -> std::result::Result<U256, std::result::Result<StreamDbError, String>> {
    if let Some(slot) = pre_balance_slot {
        // Ensure profit_token account itself is present in cache (strict fail-closed).
        db.basic(profit_token).map_err(Ok)?;
        return db.storage(profit_token, slot).map_err(Ok);
    }
    if profit_token == Address::ZERO {
        let acc = db.basic(executor).map_err(Ok)?;
        return Ok(acc.map(|a| a.balance).unwrap_or(U256::ZERO));
    }

    let mut calldata = [0u8; 36];
    calldata[0..4].copy_from_slice(&BALANCE_OF_SELECTOR);
    calldata[16..36].copy_from_slice(executor.as_slice());

    let tx = TxEnv::builder()
        .tx_type(Some(0))
        .caller(owner)
        .to(profit_token)
        .gas_limit(BALANCE_OF_GAS_LIMIT)
        .gas_price(u128::from(block_env.basefee))
        .gas_priority_fee(None)
        .value(U256::ZERO)
        .data(Bytes::copy_from_slice(&calldata))
        .chain_id(Some(chain_id))
        .build_fill();

    let ctx = Context::mainnet()
        .modify_cfg_chained(|cfg| {
            cfg.chain_id = chain_id;
            cfg.set_spec_and_mainnet_gas_params(profile.spec);
            cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
            cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
            cfg.disable_eip3607 = true;
            cfg.disable_nonce_check = true;
            cfg.tx_chain_id_check = false;
        })
        .with_block(block_env.clone())
        .with_db(&mut *db);
    let mut evm = ctx.build_mainnet();
    match evm.transact(tx) {
        Ok(res_and_state) => match &res_and_state.result {
            ExecutionResult::Success { output, .. } => {
                let bytes = output.data().as_ref();
                if bytes.len() < 32 {
                    return Err(Err(format!(
                        "balanceOf({executor:#x}) on {profit_token:#x} returned {} bytes (< 32)",
                        bytes.len()
                    )));
                }
                Ok(U256::from_be_slice(&bytes[0..32]))
            }
            ExecutionResult::Revert { .. } => Err(Err(format!(
                "balanceOf({executor:#x}) on {profit_token:#x} reverted"
            ))),
            ExecutionResult::Halt { reason, .. } => Err(Err(format!(
                "balanceOf({executor:#x}) on {profit_token:#x} halted: {reason:?}"
            ))),
        },
        Err(EVMError::Database(miss)) => Err(Ok(miss)),
        Err(err) => Err(Err(format!("balanceOf evm-error: {err}"))),
    }
}

fn wire_r3a_miss_outcome(amount: WireR3aAmount, miss: &StreamDbError) -> WireR3aTrialOutcome {
    WireR3aTrialOutcome {
        amount,
        ok: false,
        timed_out: false,
        miss: Some(miss.to_wire_miss()),
        evm_error: None,
        exec: None,
    }
}

fn wire_r3a_evm_error_outcome(amount: WireR3aAmount, msg: String) -> WireR3aTrialOutcome {
    WireR3aTrialOutcome {
        amount,
        ok: false,
        timed_out: false,
        miss: None,
        evm_error: Some(msg),
        exec: None,
    }
}

struct PreparedCycleContext {
    overlay: std::result::Result<Arc<OverlayStreamDb>, StreamDbError>,
    pre_balance: Option<std::result::Result<U256, std::result::Result<StreamDbError, String>>>,
}

fn run_single_r3a_trial(
    cycle_ctx: &PreparedCycleContext,
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    trial: &PreparedR3aTrial,
    deadline: Option<Instant>,
) -> WireR3aTrialOutcome {
    if deadline.is_some_and(|d| Instant::now() >= d) {
        return WireR3aTrialOutcome {
            amount: trial.amount.clone(),
            ok: false,
            timed_out: true,
            miss: None,
            evm_error: None,
            exec: None,
        };
    }

    let overlay = match &cycle_ctx.overlay {
        Ok(ov) => ov,
        Err(miss) => return wire_r3a_miss_outcome(trial.amount.clone(), miss),
    };

    let mut db = CacheDB {
        cache: arena_take_cache(),
        db: OverlayRef(overlay.as_ref()),
    };

    // 1. Reuse hoisted pre-balance if already computed for this cycle; otherwise read once.
    let pre_balance = match &cycle_ctx.pre_balance {
        Some(Ok(bal)) => *bal,
        Some(Err(Ok(miss))) => {
            arena_put_cache(db.cache);
            return wire_r3a_miss_outcome(trial.amount.clone(), miss);
        }
        Some(Err(Err(msg))) => {
            arena_put_cache(db.cache);
            return wire_r3a_evm_error_outcome(trial.amount.clone(), msg.clone());
        }
        None => match read_profit_token_balance(
            &mut db,
            chain_id,
            block_env,
            profile,
            trial.profit_token,
            trial.executor,
            trial.owner,
            trial.pre_balance_slot,
        ) {
            Ok(bal) => bal,
            Err(Ok(miss)) => {
                arena_put_cache(db.cache);
                return wire_r3a_miss_outcome(trial.amount.clone(), &miss);
            }
            Err(Err(msg)) => {
                arena_put_cache(db.cache);
                return wire_r3a_evm_error_outcome(trial.amount.clone(), msg);
            }
        },
    };

    // 2. Execute trial transaction against executor.
    let intrinsic_gas = tx_intrinsic_gas(trial.calldata.as_ref());
    let tx = TxEnv::builder()
        .tx_type(Some(0))
        .caller(trial.owner)
        .to(trial.executor)
        .gas_limit(trial.gas_limit)
        .gas_price(trial.gas_price)
        .gas_priority_fee(None)
        .value(trial.value)
        .data(trial.calldata.clone())
        .chain_id(Some(chain_id))
        .build_fill();

    let ctx = Context::mainnet()
        .modify_cfg_chained(|cfg| {
            cfg.chain_id = chain_id;
            cfg.set_spec_and_mainnet_gas_params(profile.spec);
            cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
            cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
            cfg.disable_eip3607 = true;
            cfg.disable_nonce_check = true;
            cfg.tx_chain_id_check = false;
        })
        .with_block(block_env.clone())
        .with_db(&mut db);
    let mut evm = ctx.build_mainnet();

    let result = match evm.transact(tx) {
        Ok(res_and_state) => {
            let gas_used = res_and_state.result.tx_gas_used();
            let pre_refund_inner = res_and_state
                .result
                .gas()
                .total_gas_spent()
                .saturating_sub(intrinsic_gas);

            match &res_and_state.result {
                ExecutionResult::Success { output, .. } => {
                    let ret_bytes = output.data().clone();
                    db.commit(res_and_state.state);
                    match read_profit_token_balance(
                        &mut db,
                        chain_id,
                        block_env,
                        profile,
                        trial.profit_token,
                        trial.executor,
                        trial.owner,
                        trial.pre_balance_slot,
                    ) {
                        Ok(post_balance) => {
                            let (neg, abs) = signed_profit_parts(post_balance, pre_balance);
                            WireR3aTrialOutcome {
                                amount: trial.amount.clone(),
                                ok: true,
                                timed_out: false,
                                miss: None,
                                evm_error: None,
                                exec: Some(WireR3aExecFields {
                                    status_ok: true,
                                    gas_used,
                                    pre_refund_inner_gas_used: Some(pre_refund_inner),
                                    pre_balance,
                                    post_balance,
                                    gross_profit_negative: neg,
                                    gross_profit_abs: abs,
                                    return_data: ret_bytes,
                                    error: None,
                                }),
                            }
                        }
                        Err(Ok(miss)) => wire_r3a_miss_outcome(trial.amount.clone(), &miss),
                        Err(Err(msg)) => wire_r3a_evm_error_outcome(trial.amount.clone(), msg),
                    }
                }
                ExecutionResult::Revert { output, .. } => WireR3aTrialOutcome {
                    amount: trial.amount.clone(),
                    ok: true,
                    timed_out: false,
                    miss: None,
                    evm_error: None,
                    exec: Some(WireR3aExecFields {
                        status_ok: false,
                        gas_used,
                        pre_refund_inner_gas_used: Some(pre_refund_inner),
                        pre_balance,
                        post_balance: pre_balance,
                        gross_profit_negative: false,
                        gross_profit_abs: U256::ZERO,
                        return_data: output.clone(),
                        error: Some("revert".to_string()),
                    }),
                },
                ExecutionResult::Halt { reason, .. } => WireR3aTrialOutcome {
                    amount: trial.amount.clone(),
                    ok: true,
                    timed_out: false,
                    miss: None,
                    evm_error: None,
                    exec: Some(WireR3aExecFields {
                        status_ok: false,
                        gas_used,
                        pre_refund_inner_gas_used: Some(pre_refund_inner),
                        pre_balance,
                        post_balance: pre_balance,
                        gross_profit_negative: false,
                        gross_profit_abs: U256::ZERO,
                        return_data: Bytes::new(),
                        error: Some(format!("halt: {reason:?}")),
                    }),
                },
            }
        }
        Err(EVMError::Database(miss)) => wire_r3a_miss_outcome(trial.amount.clone(), &miss),
        Err(err) => wire_r3a_evm_error_outcome(trial.amount.clone(), format!("evm-error: {err}")),
    };
    arena_put_cache(db.cache);
    result
}

// ---------------------------------------------------------------------------
// Engine Inner State, Stateful Frame Sessions, Templates & Binary N-API
// ---------------------------------------------------------------------------

const MAX_REGISTERED_TEMPLATES: usize = 65_536;

struct RegisteredProbeTemplate {
    from: Address,
    to: Address,
    value: U256,
    default_gas_limit: u64,
    data: Bytes,
    /// Cached `compute_probe_calls_hash` for `(chain_id, gas_limit, gas_price, value)`.
    cached_single_hash: RwLock<Option<(u64, u64, u128, U256, B256)>>,
}

impl RegisteredProbeTemplate {
    fn single_call_hash(&self, chain_id: u64, call: &ParsedCall) -> B256 {
        if let Ok(guard) = self.cached_single_hash.read() {
            if let Some((cid, gl, gp, val, h)) = *guard {
                if cid == chain_id
                    && gl == call.gas_limit
                    && gp == call.gas_price
                    && val == call.value
                {
                    return h;
                }
            }
        }
        let h = compute_probe_calls_hash(chain_id, std::slice::from_ref(call));
        if let Ok(mut guard) = self.cached_single_hash.write() {
            *guard = Some((chain_id, call.gas_limit, call.gas_price, call.value, h));
        }
        h
    }
}

struct RegisteredR3aTemplate {
    patch_offsets16: Vec<usize>,
    patch_offsets32: Vec<usize>,
    template_calldata: Vec<u8>,
}

struct StreamFrameSession {
    parent_hash: B256,
    epoch: u64,
    overrides: HashMap<Address, ParsedOverride>,
    cached_overlay: Option<(u64 /* base_version */, Arc<OverlayStreamDb>)>,
}

impl StreamFrameSession {
    fn from_full(
        parent_hash: B256,
        prev_epoch: u64,
        base_version: u64,
        snapshot: &Arc<StreamBaseCache>,
        full: Vec<ParsedOverride>,
    ) -> (Self, Option<Arc<OverlayStreamDb>>, Vec<ParsedOverride>) {
        let mut map: HashMap<Address, ParsedOverride> = HashMap::with_capacity(full.len());
        for ov in full {
            if let Some(cur) = map.get_mut(&ov.address) {
                if ov.balance.is_some() {
                    cur.balance = ov.balance;
                }
                if ov.nonce.is_some() {
                    cur.nonce = ov.nonce;
                }
                if ov.code.is_some() {
                    cur.code = ov.code;
                }
                for (s, v) in ov.state_diff {
                    if let Some(pair) = cur.state_diff.iter_mut().find(|p| p.0 == s) {
                        pair.1 = v;
                    } else {
                        cur.state_diff.push((s, v));
                    }
                }
            } else {
                map.insert(ov.address, ov);
            }
        }
        let shared_vec: Vec<ParsedOverride> = map.values().cloned().collect();
        let overlay_opt = if shared_vec.is_empty() {
            None
        } else {
            OverlayStreamDb::new(Arc::clone(snapshot), &shared_vec)
                .ok()
                .map(Arc::new)
        };
        let fallback = if overlay_opt.is_some() {
            Vec::new()
        } else {
            shared_vec
        };
        let cached_overlay = overlay_opt.as_ref().map(|ov| (base_version, Arc::clone(ov)));
        let sess = Self {
            parent_hash,
            epoch: prev_epoch.wrapping_add(1).max(1),
            overrides: map,
            cached_overlay,
        };
        (sess, overlay_opt, fallback)
    }

    fn apply_diff(
        &mut self,
        base_version: u64,
        snapshot: &Arc<StreamBaseCache>,
        removed_addrs: &[Address],
        removed_slots: &[(Address, U256)],
        upserted: Vec<ParsedOverride>,
    ) -> (
        Vec<(Address, U256)>,
        Vec<Address>,
        Option<Arc<OverlayStreamDb>>,
        Vec<ParsedOverride>,
    ) {
        let mut dirty_slots: Vec<(Address, U256)> =
            Vec::with_capacity(removed_slots.len() + upserted.len() * 4);
        let mut dirty_accounts: Vec<Address> = Vec::with_capacity(removed_addrs.len() + 2);

        for &addr in removed_addrs {
            if let Some(old) = self.overrides.remove(&addr) {
                dirty_accounts.push(addr);
                for (s, _) in old.state_diff {
                    dirty_slots.push((addr, s));
                }
            }
        }

        for &(addr, slot) in removed_slots {
            if let Some(cur) = self.overrides.get_mut(&addr) {
                if let Some(pos) = cur.state_diff.iter().position(|p| p.0 == slot) {
                    cur.state_diff.swap_remove(pos);
                    dirty_slots.push((addr, slot));
                }
                if cur.balance.is_none()
                    && cur.nonce.is_none()
                    && cur.code.is_none()
                    && cur.state_diff.is_empty()
                {
                    self.overrides.remove(&addr);
                }
            }
        }

        for up in upserted {
            let addr = up.address;
            if let Some(cur) = self.overrides.get_mut(&addr) {
                let mut acc_dirty = false;
                if let Some(bal) = up.balance {
                    if cur.balance != Some(bal) {
                        cur.balance = Some(bal);
                        acc_dirty = true;
                    }
                }
                if let Some(nonce) = up.nonce {
                    if cur.nonce != Some(nonce) {
                        cur.nonce = Some(nonce);
                        acc_dirty = true;
                    }
                }
                if let Some((hash, code)) = up.code {
                    let changed = cur.code.as_ref().map(|(h, _)| *h) != Some(hash);
                    if changed {
                        cur.code = Some((hash, code));
                        acc_dirty = true;
                    }
                }
                if acc_dirty {
                    dirty_accounts.push(addr);
                }
                for (s, v) in up.state_diff {
                    if let Some(pair) = cur.state_diff.iter_mut().find(|p| p.0 == s) {
                        if pair.1 != v {
                            pair.1 = v;
                            dirty_slots.push((addr, s));
                        }
                    } else {
                        cur.state_diff.push((s, v));
                        dirty_slots.push((addr, s));
                    }
                }
            } else {
                if up.balance.is_some() || up.nonce.is_some() || up.code.is_some() {
                    dirty_accounts.push(addr);
                }
                for &(s, _) in &up.state_diff {
                    dirty_slots.push((addr, s));
                }
                self.overrides.insert(addr, up);
            }
        }

        self.epoch = self.epoch.wrapping_add(1).max(1);

        // Reuse existing `Arc<OverlayStreamDb>` directly if nothing changed and `base_version` matches!
        if dirty_slots.is_empty() && dirty_accounts.is_empty() {
            if let Some(&(bv, ref ov)) = self.cached_overlay.as_ref() {
                if bv == base_version {
                    return (dirty_slots, dirty_accounts, Some(Arc::clone(ov)), Vec::new());
                }
            }
            if self.overrides.is_empty() {
                self.cached_overlay = None;
                return (dirty_slots, dirty_accounts, None, Vec::new());
            }
        }

        let shared_vec: Vec<ParsedOverride> = self.overrides.values().cloned().collect();
        let overlay_opt = if shared_vec.is_empty() {
            None
        } else {
            OverlayStreamDb::new(Arc::clone(snapshot), &shared_vec)
                .ok()
                .map(Arc::new)
        };
        let fallback = if overlay_opt.is_some() {
            Vec::new()
        } else {
            shared_vec
        };
        self.cached_overlay = overlay_opt.as_ref().map(|ov| (base_version, Arc::clone(ov)));
        (dirty_slots, dirty_accounts, overlay_opt, fallback)
    }
}

struct ActiveStreamBlock {
    chain_id: u64,
    parent_hash: B256,
    target_number: u64,
    base_version: u64,
    base_cache: StreamBaseCache,
    snapshot: Arc<StreamBaseCache>,
}

#[derive(Default)]
struct EngineState {
    code_bundles: HashMap<String, (B256, Bytecode)>,
    persistent_codes: BoundedPersistentCodes,
    active: Option<ActiveStreamBlock>,
    sessions: HashMap<u32, StreamFrameSession>,
    probe_templates: Vec<RegisteredProbeTemplate>,
    r3a_templates: Vec<RegisteredR3aTemplate>,
}

struct EngineCore {
    state: RwLock<EngineState>,
    witness_cache: Arc<RwLock<ProbeWitnessLru>>,
    pool: ComputePool,
    max_threads: usize,
}

impl EngineCore {
    /// Shared parallel R2 envelope executor used by both legacy JSON and `phase1-bin` paths.
    #[allow(clippy::too_many_arguments)]
    fn run_envelopes_core(
        &self,
        snapshot: Arc<StreamBaseCache>,
        shared_overlay_opt: Option<Arc<OverlayStreamDb>>,
        shared_fallback: Vec<ParsedOverride>,
        parsed_envelopes: Vec<ParsedEnvelope>,
        session_meta: Option<(u32, B256, u64, u64)>,
        parent_hash: B256,
        chain_id: u64,
        block_env: BlockEnv,
        profile: MainnetProfile,
        skip_witness: bool,
        workers: usize,
        deadline: Option<Instant>,
    ) -> (Vec<WireEnvelopeOutcome>, usize /* hits */, usize /* misses */) {
        let shared_fallback_arc = Arc::new(shared_fallback);
        let parsed_arc = Arc::new(parsed_envelopes);
        let benv_arc = Arc::new(block_env);

        if skip_witness {
            let outcomes = self.pool.execute_parallel(
                parsed_arc.len(),
                workers,
                Arc::new(move |idx| {
                    let env = &parsed_arc[idx];
                    run_envelope_direct(
                        &snapshot,
                        shared_overlay_opt.as_ref(),
                        &shared_fallback_arc,
                        chain_id,
                        &benv_arc,
                        profile,
                        env,
                        deadline,
                    )
                }),
            );
            return (outcomes, 0, 0);
        }

        let witness_arc = Arc::clone(&self.witness_cache);
        let triples = self.pool.execute_parallel(
            parsed_arc.len(),
            workers,
            Arc::new(move |idx| {
                let env = &parsed_arc[idx];
                run_envelope_with_witness(
                    &snapshot,
                    shared_overlay_opt.as_ref(),
                    &shared_fallback_arc,
                    &witness_arc,
                    session_meta,
                    parent_hash,
                    chain_id,
                    &benv_arc,
                    profile,
                    env,
                    deadline,
                )
            }),
        );
        let mut out_vec = Vec::with_capacity(triples.len());
        let mut batch_updates = Vec::with_capacity(triples.len());
        let mut witness_hits = 0usize;
        let mut witness_misses = 0usize;
        for (out, upd, was_hit) in triples {
            if was_hit {
                witness_hits += 1;
            } else {
                witness_misses += 1;
            }
            if let Some(u) = upd {
                batch_updates.push(u);
            }
            out_vec.push(out);
        }
        if !batch_updates.is_empty() {
            let mut guard = self
                .witness_cache
                .write()
                .unwrap_or_else(|e| e.into_inner());
            guard.commit_batch(session_meta, batch_updates);
        }
        (out_vec, witness_hits, witness_misses)
    }

    /// Shared parallel R3a trial executor with per-cycle shared `OverlayStreamDb` and hoisted `pre_balance`.
    #[allow(clippy::too_many_arguments)]
    fn run_r3a_core(
        &self,
        snapshot: Arc<StreamBaseCache>,
        shared_overlay_opt: Option<Arc<OverlayStreamDb>>,
        shared_fallback: &[ParsedOverride],
        cycle_local_overrides: &[Vec<ParsedOverride>],
        cycle_balance_meta: &[(Address, Address, Address, Option<U256>)],
        cycle_trial_counts: &[usize],
        prepared_trials: Vec<PreparedR3aTrial>,
        chain_id: u64,
        block_env: BlockEnv,
        profile: MainnetProfile,
        workers: usize,
        deadline: Option<Instant>,
    ) -> (bool, Option<WireMissInfo>, Vec<WireR3aCycleOutcome>) {
        // Build `Arc<OverlayStreamDb>` ONCE per cycle (and hoist `pre_balance` once per cycle!).
        let mut cycle_ctxs = Vec::with_capacity(cycle_trial_counts.len());
        let deadline_already_hit = deadline.is_some_and(|d| Instant::now() >= d);

        for c_idx in 0..cycle_trial_counts.len() {
            let loc = &cycle_local_overrides[c_idx];
            let overlay = if loc.is_empty() {
                if let Some(ref sh) = shared_overlay_opt {
                    Ok(Arc::clone(sh))
                } else {
                    OverlayStreamDb::new(Arc::clone(&snapshot), shared_fallback).map(Arc::new)
                }
            } else if let Some(ref sh) = shared_overlay_opt {
                OverlayStreamDb::new_child(Arc::clone(sh), loc).map(Arc::new)
            } else {
                let mut merged = shared_fallback.to_vec();
                merged.extend(loc.iter().cloned());
                OverlayStreamDb::new(Arc::clone(&snapshot), &merged).map(Arc::new)
            };

            let pre_balance = if !deadline_already_hit && cycle_trial_counts[c_idx] > 0 {
                if let Ok(ref ov) = overlay {
                    let (profit_token, executor, owner, pre_slot) = cycle_balance_meta[c_idx];
                    let mut db = CacheDB {
                        cache: arena_take_cache(),
                        db: OverlayRef(ov.as_ref()),
                    };
                    let res = read_profit_token_balance(
                        &mut db,
                        chain_id,
                        &block_env,
                        profile,
                        profit_token,
                        executor,
                        owner,
                        pre_slot,
                    );
                    arena_put_cache(db.cache);
                    Some(res)
                } else {
                    None
                }
            } else {
                None
            };

            cycle_ctxs.push(PreparedCycleContext {
                overlay,
                pre_balance,
            });
        }

        let trials_arc = Arc::new(prepared_trials);
        let ctxs_arc = Arc::new(cycle_ctxs);
        let benv_arc = Arc::new(block_env);

        let flat_results = self.pool.execute_parallel(
            trials_arc.len(),
            workers,
            Arc::new(move |idx| {
                let trial: &PreparedR3aTrial = &trials_arc[idx];
                let c_ctx: &PreparedCycleContext = &ctxs_arc[trial.cycle_idx];
                let out = run_single_r3a_trial(c_ctx, chain_id, &benv_arc, profile, trial, deadline);
                (trial.cycle_idx, trial.trial_idx, out)
            }),
        );

        let mut grouped: Vec<Vec<Option<WireR3aTrialOutcome>>> = cycle_trial_counts
            .iter()
            .map(|&n| vec![None; n])
            .collect();
        for (c_idx, t_idx, out) in flat_results {
            grouped[c_idx][t_idx] = Some(out);
        }

        let mut batch_ok = true;
        let mut first_miss: Option<WireMissInfo> = None;
        let mut cycle_outcomes = Vec::with_capacity(cycle_trial_counts.len());

        for mut slot_vec in grouped {
            let trials: Vec<WireR3aTrialOutcome> = slot_vec
                .drain(..)
                .map(|t| t.expect("missing r3a trial outcome"))
                .collect();
            let mut cyc_ok = true;
            let mut cyc_miss: Option<WireMissInfo> = None;
            for t in &trials {
                if !t.ok {
                    cyc_ok = false;
                    batch_ok = false;
                    if let Some(ref m) = t.miss {
                        if cyc_miss.is_none() {
                            cyc_miss = Some(m.clone());
                        }
                        if first_miss.is_none() {
                            first_miss = Some(m.clone());
                        }
                    }
                }
            }
            cycle_outcomes.push(WireR3aCycleOutcome {
                ok: cyc_ok,
                miss: cyc_miss,
                trials,
            });
        }
        (batch_ok, first_miss, cycle_outcomes)
    }

    fn execute_envelopes(&self, payload_json: &str) -> Result<String> {
        let started = Instant::now();
        let req: StreamRunR2Request = serde_json::from_str(payload_json)
            .map_err(|e| err_msg(format!("invalid executeEnvelopes payload: {e}")))?;
        if req.chain_id != MAINNET_CHAIN_ID {
            return Err(err_msg(format!(
                "executeEnvelopes only supports Ethereum mainnet chainId={}, got {}",
                MAINNET_CHAIN_ID, req.chain_id
            )));
        }
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (block_env, profile) = build_stream_block_env(&req.target_env)?;

        // Acquire brief read lock to grab immutable snapshot + parse envelopes against code bundles.
        let (snapshot, shared_parsed, parsed_envelopes, missing_required) = {
            let guard = self
                .state
                .read()
                .map_err(|_| err_msg("inproc revm state lock poisoned"))?;
            let active_snap = match &guard.active {
                Some(a)
                    if a.chain_id == req.chain_id
                        && a.parent_hash == parent_hash
                        && a.target_number == req.target_env.number =>
                {
                    Some(Arc::clone(&a.snapshot))
                }
                _ => None,
            };
            let Some(snap) = active_snap else {
                let resp = StreamR2Response {
                    op: "streamRunR2".to_string(),
                    spec: Some(format!("{:?}", profile.spec)),
                    parent_hash: Some(format!("{parent_hash:#x}")),
                    stale_parent: Some(true),
                    missing_code_bundle_ids: Vec::new(),
                    known_code_bundle_ids: None,
                    cached_code_addresses: None,
                    applied_accounts: None,
                    applied_storage: None,
                    learned_patches_applied: Some(0),
                    learner_enqueued: Some(0),
                    witness_hits: Some(0),
                    witness_misses: Some(0),
                    exec_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
                    outcomes: Some(Vec::new()),
                };
                return serde_json::to_string(&resp)
                    .map_err(|e| err_msg(format!("serialize response failed: {e}")));
            };

            let mut missing_required: Vec<String> = req
                .required_code_bundle_ids
                .iter()
                .map(|id| id.trim().to_ascii_lowercase())
                .filter(|id| !guard.code_bundles.contains_key(id.as_str()))
                .collect();
            let (shared_ovs, parsed, mut missing_inline) = parse_envelopes(
                req.chain_id,
                &req.shared_state_overrides,
                &req.envelopes,
                &guard.code_bundles,
                block_env.basefee,
                req.skip_witness,
            )?;
            missing_required.append(&mut missing_inline);
            missing_required.sort();
            missing_required.dedup();
            (snap, shared_ovs, parsed, missing_required)
        };

        if !missing_required.is_empty() {
            let resp = StreamR2Response {
                op: "streamRunR2".to_string(),
                spec: Some(format!("{:?}", profile.spec)),
                parent_hash: Some(format!("{parent_hash:#x}")),
                stale_parent: Some(false),
                missing_code_bundle_ids: missing_required,
                known_code_bundle_ids: None,
                cached_code_addresses: None,
                applied_accounts: None,
                applied_storage: None,
                learned_patches_applied: Some(0),
                learner_enqueued: Some(0),
                witness_hits: Some(0),
                witness_misses: Some(0),
                exec_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
                outcomes: Some(Vec::new()),
            };
            return serde_json::to_string(&resp)
                .map_err(|e| err_msg(format!("serialize response failed: {e}")));
        }

        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms));
        let workers = req
            .max_threads
            .unwrap_or(self.max_threads)
            .clamp(1, self.max_threads);

        let shared_overlay_opt: Option<Arc<OverlayStreamDb>> = if shared_parsed.is_empty() {
            None
        } else {
            OverlayStreamDb::new(Arc::clone(&snapshot), &shared_parsed)
                .ok()
                .map(Arc::new)
        };
        let shared_fallback = if shared_overlay_opt.is_some() {
            Vec::new()
        } else {
            shared_parsed
        };
        let env_ids: Vec<String> = parsed_envelopes.iter().map(|e| e.id.clone()).collect();

        let (wire_outcomes, witness_hits, witness_misses) = self.run_envelopes_core(
            snapshot,
            shared_overlay_opt,
            shared_fallback,
            parsed_envelopes,
            None,
            parent_hash,
            req.chain_id,
            block_env,
            profile,
            req.skip_witness,
            workers,
            deadline,
        );

        let outcomes: Vec<StreamEnvelopeOutcome> = wire_outcomes
            .iter()
            .zip(env_ids.iter())
            .map(|(w, id)| wire_envelope_to_stream(w, id))
            .collect();

        let resp = StreamR2Response {
            op: "streamRunR2".to_string(),
            spec: Some(format!("{:?}", profile.spec)),
            parent_hash: Some(format!("{parent_hash:#x}")),
            stale_parent: Some(false),
            missing_code_bundle_ids: Vec::new(),
            known_code_bundle_ids: None,
            cached_code_addresses: None,
            applied_accounts: None,
            applied_storage: None,
            learned_patches_applied: Some(0),
            learner_enqueued: Some(0),
            witness_hits: Some(witness_hits),
            witness_misses: Some(witness_misses),
            exec_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
            outcomes: Some(outcomes),
        };
        serde_json::to_string(&resp).map_err(|e| err_msg(format!("serialize response failed: {e}")))
    }

    /// Zero-copy binary R2 execution with stateful incremental frame diff, pre-registered probe
    /// template IDs, slot-level incremental witness invalidation, and thread-local REVM arena.
    fn execute_envelopes_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        let started = Instant::now();
        let req = wire_codec::decode_run_r2_req(payload)
            .map_err(|e| err_msg(format!("invalid binary executeEnvelopes payload: {e}")))?;
        if req.chain_id != MAINNET_CHAIN_ID {
            return Err(err_msg(format!(
                "executeEnvelopesBin only supports Ethereum mainnet chainId={}, got {}",
                MAINNET_CHAIN_ID, req.chain_id
            )));
        }
        let parent_hash = req.parent_hash;
        let (block_env, profile) = build_wire_block_env(&req.target_env)?;
        let spec_tag = spec_to_tag(profile.spec);
        let skip_witness = (req.flags & R2_FLAG_SKIP_WITNESS) != 0;
        let has_session = (req.flags & R2_FLAG_HAS_SESSION) != 0;
        let reset_session = (req.flags & R2_FLAG_RESET_SESSION) != 0;

        // Resolve snapshot, stateful frame session, code bundles, and probe templates.
        enum PrepOutcome {
            MissingBundles(Vec<String>),
            Ready {
                snapshot: Arc<StreamBaseCache>,
                shared_overlay_opt: Option<Arc<OverlayStreamDb>>,
                shared_fallback: Vec<ParsedOverride>,
                parsed_envelopes: Vec<ParsedEnvelope>,
                session_delta: Option<(u32, u64 /* base_version */, u64 /* epoch */, bool /* is_inc */, Vec<(Address, U256)>, Vec<Address>)>,
            },
        }

        let prep = {
            let mut guard = self
                .state
                .write()
                .map_err(|_| err_msg("inproc revm state lock poisoned"))?;
            let active_info = match &guard.active {
                Some(a)
                    if a.chain_id == req.chain_id
                        && a.parent_hash == parent_hash
                        && a.target_number == req.target_env.number =>
                {
                    Some((Arc::clone(&a.snapshot), a.base_version))
                }
                _ => None,
            };
            let Some((snapshot, base_version)) = active_info else {
                drop(guard);
                return Ok(wire_codec::encode_run_r2_resp(&WireRunR2Resp {
                    flags: R2_RESP_FLAG_STALE_PARENT,
                    spec_tag,
                    parent_hash,
                    witness_hits: 0,
                    witness_misses: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    missing_code_bundle_ids: Vec::new(),
                    outcomes: Vec::new(),
                }));
            };

            let mut missing_set: HashSet<String> = req
                .required_code_bundle_ids
                .iter()
                .map(WireBundleId::normalized_string)
                .filter(|id| !guard.code_bundles.contains_key(id.as_str()))
                .collect();

            // Check session readiness BEFORE mutating session state.
            if matches!(req.shared_overrides, WireSharedOverrides::Diff(_)) {
                let ok = has_session
                    && !reset_session
                    && guard
                        .sessions
                        .get(&req.session_id)
                        .is_some_and(|s| s.parent_hash == parent_hash);
                if !ok {
                    drop(guard);
                    return Ok(wire_codec::encode_run_r2_resp(&WireRunR2Resp {
                        flags: R2_RESP_FLAG_NEED_FULL_FRAME,
                        spec_tag,
                        parent_hash,
                        witness_hits: 0,
                        witness_misses: 0,
                        exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                        missing_code_bundle_ids: Vec::new(),
                        outcomes: Vec::new(),
                    }));
                }
            }

            // Parse overrides & envelopes atomically against `guard.code_bundles` + `guard.probe_templates`.
            let parsed_shared_upserts = match &req.shared_overrides {
                WireSharedOverrides::Full(list) => {
                    parse_wire_overrides(list, &guard.code_bundles, &mut missing_set)?
                }
                WireSharedOverrides::Diff(diff) => {
                    parse_wire_overrides(&diff.upserted_overrides, &guard.code_bundles, &mut missing_set)?
                }
            };

            let mut parsed_envelopes = Vec::with_capacity(req.envelopes.len());
            for (idx, env) in req.envelopes.iter().enumerate() {
                let local_overrides =
                    parse_wire_overrides(&env.local_overrides, &guard.code_bundles, &mut missing_set)?;
                let mut calls = Vec::with_capacity(env.calls.len());
                let mut fast_single_template_hash: Option<B256> = None;

                for (c_idx, wc) in env.calls.iter().enumerate() {
                    match wc {
                        WireCall::Inline {
                            from,
                            to,
                            value,
                            gas_limit,
                            gas_price,
                            data,
                        } => {
                            calls.push(ParsedCall {
                                from: *from,
                                to: *to,
                                data: data.clone(),
                                value: *value,
                                gas_limit: *gas_limit,
                                gas_price: u128::from(gas_price.unwrap_or(block_env.basefee)),
                            });
                        }
                        WireCall::Template {
                            template_id,
                            value_override,
                            gas_limit_override,
                            gas_price,
                        } => {
                            let tid = *template_id as usize;
                            let tmpl = if tid > 0 {
                                guard.probe_templates.get(tid - 1)
                            } else {
                                None
                            }
                            .ok_or_else(|| {
                                err_msg(format!(
                                    "unknown probe templateId {template_id} in envelope {idx}"
                                ))
                            })?;
                            let call = ParsedCall {
                                from: tmpl.from,
                                to: tmpl.to,
                                data: tmpl.data.clone(),
                                value: value_override.unwrap_or(tmpl.value),
                                gas_limit: gas_limit_override.unwrap_or(tmpl.default_gas_limit),
                                gas_price: u128::from(gas_price.unwrap_or(block_env.basefee)),
                            };
                            if !skip_witness && env.calls.len() == 1 && c_idx == 0 {
                                fast_single_template_hash =
                                    Some(tmpl.single_call_hash(req.chain_id, &call));
                            }
                            calls.push(call);
                        }
                    }
                }

                let probe_calls_hash = if skip_witness {
                    B256::ZERO
                } else if let Some(h) = fast_single_template_hash {
                    h
                } else {
                    compute_probe_calls_hash(req.chain_id, &calls)
                };
                let local_overrides_hash = compute_overrides_hash(&local_overrides);
                parsed_envelopes.push(ParsedEnvelope {
                    id: env.id.clone().unwrap_or_else(|| format!("env-{idx}")),
                    probe_calls_hash,
                    local_overrides_hash,
                    overrides: local_overrides,
                    calls,
                });
            }

            if !missing_set.is_empty() {
                let mut missing: Vec<String> = missing_set.into_iter().collect();
                missing.sort();
                PrepOutcome::MissingBundles(missing)
            } else {
                // Commit stateful session frame update (only after all validation succeeded!).
                let (shared_overlay_opt, shared_fallback, session_delta) = match &req.shared_overrides {
                    WireSharedOverrides::Diff(WireFrameDiff {
                        removed_addrs,
                        removed_slots,
                        ..
                    }) => {
                        let sess = guard
                            .sessions
                            .get_mut(&req.session_id)
                            .expect("checked session exists");
                        let (dirty_slots, dirty_accounts, ov_opt, fb) = sess.apply_diff(
                            base_version,
                            &snapshot,
                            removed_addrs,
                            removed_slots,
                            parsed_shared_upserts,
                        );
                        let epoch = sess.epoch;
                        (
                            ov_opt,
                            fb,
                            Some((req.session_id, base_version, epoch, true, dirty_slots, dirty_accounts)),
                        )
                    }
                    WireSharedOverrides::Full(_) => {
                        if has_session {
                            let prev_epoch = guard
                                .sessions
                                .get(&req.session_id)
                                .map(|s| s.epoch)
                                .unwrap_or(0);
                            let (sess, ov_opt, fb) = StreamFrameSession::from_full(
                                parent_hash,
                                prev_epoch,
                                base_version,
                                &snapshot,
                                parsed_shared_upserts,
                            );
                            let epoch = sess.epoch;
                            guard.sessions.insert(req.session_id, sess);
                            (
                                ov_opt,
                                fb,
                                Some((req.session_id, base_version, epoch, false, Vec::new(), Vec::new())),
                            )
                        } else {
                            let ov_opt = if parsed_shared_upserts.is_empty() {
                                None
                            } else {
                                OverlayStreamDb::new(Arc::clone(&snapshot), &parsed_shared_upserts)
                                    .ok()
                                    .map(Arc::new)
                            };
                            let fb = if ov_opt.is_some() {
                                Vec::new()
                            } else {
                                parsed_shared_upserts
                            };
                            (ov_opt, fb, None)
                        }
                    }
                };
                PrepOutcome::Ready {
                    snapshot,
                    shared_overlay_opt,
                    shared_fallback,
                    parsed_envelopes,
                    session_delta,
                }
            }
        };

        match prep {
            PrepOutcome::MissingBundles(missing) => {
                Ok(wire_codec::encode_run_r2_resp(&WireRunR2Resp {
                    flags: 0,
                    spec_tag,
                    parent_hash,
                    witness_hits: 0,
                    witness_misses: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    missing_code_bundle_ids: missing,
                    outcomes: Vec::new(),
                }))
            }
            PrepOutcome::Ready {
                snapshot,
                shared_overlay_opt,
                shared_fallback,
                parsed_envelopes,
                session_delta,
            } => {
                // Slot-level incremental invalidation ONCE per frame before parallel read verification!
                let session_meta = if !skip_witness {
                    if let Some((sid, base_ver, epoch, is_inc, ref dirty_slots, ref dirty_accounts)) =
                        session_delta
                    {
                        let mut w = self
                            .witness_cache
                            .write()
                            .unwrap_or_else(|e| e.into_inner());
                        w.advance_session_delta(
                            sid,
                            parent_hash,
                            base_ver,
                            epoch,
                            is_inc,
                            dirty_slots,
                            dirty_accounts,
                        );
                        Some((sid, parent_hash, base_ver, epoch))
                    } else {
                        None
                    }
                } else {
                    None
                };

                let deadline = req
                    .deadline_ms_from_now
                    .map(|ms| Instant::now() + Duration::from_millis(ms));
                let workers = req
                    .max_threads
                    .unwrap_or(self.max_threads)
                    .clamp(1, self.max_threads);

                let (outcomes, witness_hits, witness_misses) = self.run_envelopes_core(
                    snapshot,
                    shared_overlay_opt,
                    shared_fallback,
                    parsed_envelopes,
                    session_meta,
                    parent_hash,
                    req.chain_id,
                    block_env,
                    profile,
                    skip_witness,
                    workers,
                    deadline,
                );

                Ok(wire_codec::encode_run_r2_resp(&WireRunR2Resp {
                    flags: 0,
                    spec_tag,
                    parent_hash,
                    witness_hits: witness_hits as u32,
                    witness_misses: witness_misses as u32,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    missing_code_bundle_ids: Vec::new(),
                    outcomes,
                }))
            }
        }
    }

    fn execute_r3a_batch(&self, payload_json: &str) -> Result<String> {
        let started = Instant::now();
        let req: R3aBatchRequest = serde_json::from_str(payload_json)
            .map_err(|e| err_msg(format!("invalid executeR3aBatch payload: {e}")))?;
        if req.chain_id != MAINNET_CHAIN_ID {
            return Err(err_msg(format!(
                "executeR3aBatch only supports Ethereum mainnet chainId={}, got {}",
                MAINNET_CHAIN_ID, req.chain_id
            )));
        }
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (block_env, profile) = build_stream_block_env(&req.target_env)?;

        // Grab immutable base snapshot + resolve code bundles under brief read lock.
        let (snapshot, batch_overrides, cycle_local_overrides, missing_required) = {
            let guard = self
                .state
                .read()
                .map_err(|_| err_msg("inproc revm state lock poisoned"))?;
            let active_snap = match &guard.active {
                Some(a)
                    if a.chain_id == req.chain_id
                        && a.parent_hash == parent_hash
                        && a.target_number == req.target_env.number =>
                {
                    Some(Arc::clone(&a.snapshot))
                }
                _ => None,
            };
            let Some(snap) = active_snap else {
                let resp = R3aBatchResponse {
                    op: "executeR3aBatch".to_string(),
                    ok: false,
                    spec: Some(format!("{:?}", profile.spec)),
                    parent_hash: Some(format!("{parent_hash:#x}")),
                    stale_parent: Some(true),
                    missing_code_bundle_ids: Vec::new(),
                    cache_miss: None,
                    miss_kind: None,
                    miss_address: None,
                    miss_slot: None,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    cycles: Vec::new(),
                };
                return serde_json::to_string(&resp)
                    .map_err(|e| err_msg(format!("serialize response failed: {e}")));
            };

            let mut missing_set: HashSet<String> = req
                .required_code_bundle_ids
                .iter()
                .map(|id| id.trim().to_ascii_lowercase())
                .filter(|id| !guard.code_bundles.contains_key(id.as_str()))
                .collect();
            let batch_ovs =
                parse_overrides(&req.state_overrides, &guard.code_bundles, &mut missing_set)?;

            let mut per_cycle_local = Vec::with_capacity(req.cycles.len());
            for cyc in &req.cycles {
                if cyc.state_overrides.is_empty() {
                    per_cycle_local.push(Vec::new());
                } else {
                    per_cycle_local.push(parse_overrides(
                        &cyc.state_overrides,
                        &guard.code_bundles,
                        &mut missing_set,
                    )?);
                }
            }

            let mut missing_vec: Vec<String> = missing_set.into_iter().collect();
            missing_vec.sort();
            (snap, batch_ovs, per_cycle_local, missing_vec)
        };

        if !missing_required.is_empty() {
            let resp = R3aBatchResponse {
                op: "executeR3aBatch".to_string(),
                ok: false,
                spec: Some(format!("{:?}", profile.spec)),
                parent_hash: Some(format!("{parent_hash:#x}")),
                stale_parent: Some(false),
                missing_code_bundle_ids: missing_required,
                cache_miss: None,
                miss_kind: None,
                miss_address: None,
                miss_slot: None,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                cycles: Vec::new(),
            };
            return serde_json::to_string(&resp)
                .map_err(|e| err_msg(format!("serialize response failed: {e}")));
        }

        let mut prepared_trials: Vec<PreparedR3aTrial> = Vec::new();
        let mut cycle_trial_counts: Vec<usize> = Vec::with_capacity(req.cycles.len());
        let mut cycle_balance_meta: Vec<(Address, Address, Address, Option<U256>)> =
            Vec::with_capacity(req.cycles.len());

        for (cycle_idx, cyc) in req.cycles.iter().enumerate() {
            let profit_token = parse_address(&cyc.profit_token)?;
            let executor = parse_address(&cyc.executor)?;
            let owner = parse_address(&cyc.owner)?;
            let pre_balance_slot = cyc.pre_balance_slot.as_deref().map(parse_u256).transpose()?;
            cycle_balance_meta.push((profit_token, executor, owner, pre_balance_slot));
            let default_value = match cyc.value.as_deref() {
                Some(v) => parse_u256(v)?,
                None => U256::ZERO,
            };
            let default_gas_price = u128::from(cyc.gas_price.unwrap_or(block_env.basefee));

            if !cyc.calls.is_empty() {
                cycle_trial_counts.push(cyc.calls.len());
                for (trial_idx, call) in cyc.calls.iter().enumerate() {
                    let data = Bytes::from(parse_hex_bytes(&call.data)?);
                    let value = match call.value.as_deref() {
                        Some(v) => parse_u256(v)?,
                        None => default_value,
                    };
                    let amount = match &call.amount_hex {
                        Some(s) => WireR3aAmount::Text(s.clone()),
                        None => WireR3aAmount::U256(U256::from(trial_idx)),
                    };
                    prepared_trials.push(PreparedR3aTrial {
                        cycle_idx,
                        trial_idx,
                        amount,
                        profit_token,
                        executor,
                        owner,
                        pre_balance_slot,
                        calldata: data,
                        value,
                        gas_limit: call.gas_limit.unwrap_or(cyc.gas_limit),
                        gas_price: call
                            .gas_price
                            .map(u128::from)
                            .unwrap_or(default_gas_price),
                    });
                }
            } else {
                let template_hex = cyc.template_calldata_hex.as_deref().ok_or_else(|| {
                    err_msg(format!(
                        "cycle {} must provide either templateCalldataHex or calls",
                        cyc.id
                    ))
                })?;
                let template_bytes = parse_hex_bytes(template_hex)?;
                for &off in &cyc.patch_offsets16 {
                    if off + 16 > template_bytes.len() {
                        return Err(err_msg(format!(
                            "cycle {} patchOffsets16 offset {off} + 16 exceeds template len {}",
                            cyc.id,
                            template_bytes.len()
                        )));
                    }
                }
                for &off in &cyc.patch_offsets32 {
                    if off + 32 > template_bytes.len() {
                        return Err(err_msg(format!(
                            "cycle {} patchOffsets32 offset {off} + 32 exceeds template len {}",
                            cyc.id,
                            template_bytes.len()
                        )));
                    }
                }
                cycle_trial_counts.push(cyc.amounts_hex.len());
                for (trial_idx, amt_str) in cyc.amounts_hex.iter().enumerate() {
                    let amt = parse_u256(amt_str)?;
                    let be32 = amt.to_be_bytes::<32>();
                    if !cyc.patch_offsets16.is_empty() && amt > U256::from(u128::MAX) {
                        return Err(err_msg(format!(
                            "cycle {} amount {amt_str} exceeds uint128 for patchOffsets16",
                            cyc.id
                        )));
                    }
                    let mut patched = template_bytes.clone();
                    for &off in &cyc.patch_offsets16 {
                        patched[off..off + 16].copy_from_slice(&be32[16..32]);
                    }
                    for &off in &cyc.patch_offsets32 {
                        patched[off..off + 32].copy_from_slice(&be32);
                    }
                    prepared_trials.push(PreparedR3aTrial {
                        cycle_idx,
                        trial_idx,
                        amount: WireR3aAmount::U256(amt),
                        profit_token,
                        executor,
                        owner,
                        pre_balance_slot,
                        calldata: Bytes::from(patched),
                        value: default_value,
                        gas_limit: cyc.gas_limit,
                        gas_price: default_gas_price,
                    });
                }
            }
        }

        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms));
        let workers = req
            .max_threads
            .unwrap_or(self.max_threads)
            .clamp(1, self.max_threads);

        let shared_overlay_opt = if batch_overrides.is_empty() {
            None
        } else {
            OverlayStreamDb::new(Arc::clone(&snapshot), &batch_overrides)
                .ok()
                .map(Arc::new)
        };
        let shared_fallback = if shared_overlay_opt.is_some() {
            Vec::new()
        } else {
            batch_overrides
        };

        let (batch_ok, first_miss, wire_cycles) = self.run_r3a_core(
            snapshot,
            shared_overlay_opt,
            &shared_fallback,
            &cycle_local_overrides,
            &cycle_balance_meta,
            &cycle_trial_counts,
            prepared_trials,
            req.chain_id,
            block_env,
            profile,
            workers,
            deadline,
        );

        let cycle_outcomes: Vec<R3aCycleOutcome> = wire_cycles
            .iter()
            .zip(req.cycles.iter())
            .map(|(wc, cyc)| {
                let (cm, mk, ma, ms) = match &wc.miss {
                    Some(m) => (
                        Some(m.message.clone()),
                        Some(miss_kind_str(m.kind).to_string()),
                        m.address.map(|a| format!("{a:#x}")),
                        m.slot.map(|s| format!("{s:#066x}")),
                    ),
                    None => (None, None, None, None),
                };
                R3aCycleOutcome {
                    id: cyc.id.clone(),
                    ok: wc.ok,
                    cache_miss: cm,
                    miss_kind: mk,
                    miss_address: ma,
                    miss_slot: ms,
                    trials: wc.trials.iter().map(wire_r3a_trial_to_json).collect(),
                }
            })
            .collect();

        let (top_cm, top_mk, top_ma, top_ms) = match first_miss {
            Some(m) => (
                Some(m.message),
                Some(miss_kind_str(m.kind).to_string()),
                m.address.map(|a| format!("{a:#x}")),
                m.slot.map(|s| format!("{s:#066x}")),
            ),
            None => (None, None, None, None),
        };

        let resp = R3aBatchResponse {
            op: "executeR3aBatch".to_string(),
            ok: batch_ok,
            spec: Some(format!("{:?}", profile.spec)),
            parent_hash: Some(format!("{parent_hash:#x}")),
            stale_parent: Some(false),
            missing_code_bundle_ids: Vec::new(),
            cache_miss: top_cm,
            miss_kind: top_mk,
            miss_address: top_ma,
            miss_slot: top_ms,
            exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            cycles: cycle_outcomes,
        };
        serde_json::to_string(&resp).map_err(|e| err_msg(format!("serialize response failed: {e}")))
    }

    /// Zero-copy binary R3a batch execution with stateful frame diff, pre-registered R3a template
    /// IDs, shared per-cycle `OverlayStreamDb`, hoisted pre-balance, and thread-local arena reuse.
    fn execute_r3a_batch_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        let started = Instant::now();
        let req = wire_codec::decode_run_r3a_req(payload)
            .map_err(|e| err_msg(format!("invalid binary executeR3aBatch payload: {e}")))?;
        if req.chain_id != MAINNET_CHAIN_ID {
            return Err(err_msg(format!(
                "executeR3aBatchBin only supports Ethereum mainnet chainId={}, got {}",
                MAINNET_CHAIN_ID, req.chain_id
            )));
        }
        let parent_hash = req.parent_hash;
        let (block_env, profile) = build_wire_block_env(&req.target_env)?;
        let spec_tag = spec_to_tag(profile.spec);
        let has_session = (req.flags & R3A_FLAG_HAS_SESSION) != 0;
        let reset_session = (req.flags & R3A_FLAG_RESET_SESSION) != 0;

        enum R3aPrep {
            MissingBundles(Vec<String>),
            Ready {
                snapshot: Arc<StreamBaseCache>,
                shared_overlay_opt: Option<Arc<OverlayStreamDb>>,
                shared_fallback: Vec<ParsedOverride>,
                cycle_local_overrides: Vec<Vec<ParsedOverride>>,
                cycle_balance_meta: Vec<(Address, Address, Address, Option<U256>)>,
                cycle_trial_counts: Vec<usize>,
                prepared_trials: Vec<PreparedR3aTrial>,
            },
        }

        let prep = {
            let mut guard = self
                .state
                .write()
                .map_err(|_| err_msg("inproc revm state lock poisoned"))?;
            let active_info = match &guard.active {
                Some(a)
                    if a.chain_id == req.chain_id
                        && a.parent_hash == parent_hash
                        && a.target_number == req.target_env.number =>
                {
                    Some((Arc::clone(&a.snapshot), a.base_version))
                }
                _ => None,
            };
            let Some((snapshot, base_version)) = active_info else {
                drop(guard);
                return Ok(wire_codec::encode_run_r3a_resp(&WireRunR3aResp {
                    flags: R3A_RESP_FLAG_STALE_PARENT,
                    spec_tag,
                    parent_hash,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    missing_code_bundle_ids: Vec::new(),
                    top_miss: None,
                    cycles: Vec::new(),
                }));
            };

            if matches!(req.shared_overrides, WireSharedOverrides::Diff(_)) {
                let ok = has_session
                    && !reset_session
                    && guard
                        .sessions
                        .get(&req.session_id)
                        .is_some_and(|s| s.parent_hash == parent_hash);
                if !ok {
                    drop(guard);
                    return Ok(wire_codec::encode_run_r3a_resp(&WireRunR3aResp {
                        flags: R3A_RESP_FLAG_NEED_FULL_FRAME,
                        spec_tag,
                        parent_hash,
                        exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                        missing_code_bundle_ids: Vec::new(),
                        top_miss: None,
                        cycles: Vec::new(),
                    }));
                }
            }

            let mut missing_set: HashSet<String> = req
                .required_code_bundle_ids
                .iter()
                .map(WireBundleId::normalized_string)
                .filter(|id| !guard.code_bundles.contains_key(id.as_str()))
                .collect();

            let parsed_shared = match &req.shared_overrides {
                WireSharedOverrides::Full(list) => {
                    parse_wire_overrides(list, &guard.code_bundles, &mut missing_set)?
                }
                WireSharedOverrides::Diff(diff) => {
                    parse_wire_overrides(&diff.upserted_overrides, &guard.code_bundles, &mut missing_set)?
                }
            };

            let mut cycle_local_overrides = Vec::with_capacity(req.cycles.len());
            let mut cycle_balance_meta = Vec::with_capacity(req.cycles.len());
            let mut cycle_trial_counts = Vec::with_capacity(req.cycles.len());
            let mut prepared_trials = Vec::new();

            for (cycle_idx, cyc) in req.cycles.iter().enumerate() {
                cycle_local_overrides.push(parse_wire_overrides(
                    &cyc.local_overrides,
                    &guard.code_bundles,
                    &mut missing_set,
                )?);
                cycle_balance_meta.push((
                    cyc.profit_token,
                    cyc.executor,
                    cyc.owner,
                    cyc.pre_balance_slot,
                ));
                let default_gas_price = u128::from(cyc.gas_price.unwrap_or(block_env.basefee));

                match &cyc.body {
                    WireR3aCycleBody::ExplicitCalls(calls) => {
                        cycle_trial_counts.push(calls.len());
                        for (trial_idx, c) in calls.iter().enumerate() {
                            let amount = c
                                .amount
                                .clone()
                                .unwrap_or_else(|| WireR3aAmount::U256(U256::from(trial_idx)));
                            prepared_trials.push(PreparedR3aTrial {
                                cycle_idx,
                                trial_idx,
                                amount,
                                profit_token: cyc.profit_token,
                                executor: cyc.executor,
                                owner: cyc.owner,
                                pre_balance_slot: cyc.pre_balance_slot,
                                calldata: c.data.clone(),
                                value: c.value.unwrap_or(cyc.value),
                                gas_limit: c.gas_limit.unwrap_or(cyc.gas_limit),
                                gas_price: c
                                    .gas_price
                                    .map(u128::from)
                                    .unwrap_or(default_gas_price),
                            });
                        }
                    }
                    WireR3aCycleBody::TemplateId {
                        template_id,
                        amounts,
                    } => {
                        let tid = *template_id as usize;
                        let tmpl = if tid > 0 {
                            guard.r3a_templates.get(tid - 1)
                        } else {
                            None
                        }
                        .ok_or_else(|| {
                            err_msg(format!(
                                "unknown R3a templateId {template_id} for cycle {}",
                                cyc.id
                            ))
                        })?;
                        cycle_trial_counts.push(amounts.len());
                        for (trial_idx, &amt) in amounts.iter().enumerate() {
                            if !tmpl.patch_offsets16.is_empty() && amt > U256::from(u128::MAX) {
                                return Err(err_msg(format!(
                                    "cycle {} amount {amt:#x} exceeds uint128 for patchOffsets16",
                                    cyc.id
                                )));
                            }
                            let be32 = amt.to_be_bytes::<32>();
                            let mut patched = tmpl.template_calldata.clone();
                            for &off in &tmpl.patch_offsets16 {
                                patched[off..off + 16].copy_from_slice(&be32[16..32]);
                            }
                            for &off in &tmpl.patch_offsets32 {
                                patched[off..off + 32].copy_from_slice(&be32);
                            }
                            prepared_trials.push(PreparedR3aTrial {
                                cycle_idx,
                                trial_idx,
                                amount: WireR3aAmount::U256(amt),
                                profit_token: cyc.profit_token,
                                executor: cyc.executor,
                                owner: cyc.owner,
                                pre_balance_slot: cyc.pre_balance_slot,
                                calldata: Bytes::from(patched),
                                value: cyc.value,
                                gas_limit: cyc.gas_limit,
                                gas_price: default_gas_price,
                            });
                        }
                    }
                    WireR3aCycleBody::InlineTemplate {
                        patch_offsets16,
                        patch_offsets32,
                        template_calldata,
                        amounts,
                    } => {
                        for &off_u32 in patch_offsets16 {
                            let off = off_u32 as usize;
                            if off + 16 > template_calldata.len() {
                                return Err(err_msg(format!(
                                    "cycle {} patchOffsets16 offset {off} + 16 exceeds template len {}",
                                    cyc.id,
                                    template_calldata.len()
                                )));
                            }
                        }
                        for &off_u32 in patch_offsets32 {
                            let off = off_u32 as usize;
                            if off + 32 > template_calldata.len() {
                                return Err(err_msg(format!(
                                    "cycle {} patchOffsets32 offset {off} + 32 exceeds template len {}",
                                    cyc.id,
                                    template_calldata.len()
                                )));
                            }
                        }
                        cycle_trial_counts.push(amounts.len());
                        for (trial_idx, &amt) in amounts.iter().enumerate() {
                            if !patch_offsets16.is_empty() && amt > U256::from(u128::MAX) {
                                return Err(err_msg(format!(
                                    "cycle {} amount {amt:#x} exceeds uint128 for patchOffsets16",
                                    cyc.id
                                )));
                            }
                            let be32 = amt.to_be_bytes::<32>();
                            let mut patched = template_calldata.clone();
                            for &off_u32 in patch_offsets16 {
                                let off = off_u32 as usize;
                                patched[off..off + 16].copy_from_slice(&be32[16..32]);
                            }
                            for &off_u32 in patch_offsets32 {
                                let off = off_u32 as usize;
                                patched[off..off + 32].copy_from_slice(&be32);
                            }
                            prepared_trials.push(PreparedR3aTrial {
                                cycle_idx,
                                trial_idx,
                                amount: WireR3aAmount::U256(amt),
                                profit_token: cyc.profit_token,
                                executor: cyc.executor,
                                owner: cyc.owner,
                                pre_balance_slot: cyc.pre_balance_slot,
                                calldata: Bytes::from(patched),
                                value: cyc.value,
                                gas_limit: cyc.gas_limit,
                                gas_price: default_gas_price,
                            });
                        }
                    }
                }
            }

            if !missing_set.is_empty() {
                let mut missing: Vec<String> = missing_set.into_iter().collect();
                missing.sort();
                R3aPrep::MissingBundles(missing)
            } else {
                let (shared_overlay_opt, shared_fallback) = match &req.shared_overrides {
                    WireSharedOverrides::Diff(WireFrameDiff {
                        removed_addrs,
                        removed_slots,
                        ..
                    }) => {
                        let sess = guard
                            .sessions
                            .get_mut(&req.session_id)
                            .expect("checked session exists");
                        let (_, _, ov_opt, fb) = sess.apply_diff(
                            base_version,
                            &snapshot,
                            removed_addrs,
                            removed_slots,
                            parsed_shared,
                        );
                        (ov_opt, fb)
                    }
                    WireSharedOverrides::Full(_) => {
                        if has_session {
                            let prev_epoch = guard
                                .sessions
                                .get(&req.session_id)
                                .map(|s| s.epoch)
                                .unwrap_or(0);
                            let (sess, ov_opt, fb) = StreamFrameSession::from_full(
                                parent_hash,
                                prev_epoch,
                                base_version,
                                &snapshot,
                                parsed_shared,
                            );
                            guard.sessions.insert(req.session_id, sess);
                            (ov_opt, fb)
                        } else {
                            let ov_opt = if parsed_shared.is_empty() {
                                None
                            } else {
                                OverlayStreamDb::new(Arc::clone(&snapshot), &parsed_shared)
                                    .ok()
                                    .map(Arc::new)
                            };
                            let fb = if ov_opt.is_some() {
                                Vec::new()
                            } else {
                                parsed_shared
                            };
                            (ov_opt, fb)
                        }
                    }
                };
                R3aPrep::Ready {
                    snapshot,
                    shared_overlay_opt,
                    shared_fallback,
                    cycle_local_overrides,
                    cycle_balance_meta,
                    cycle_trial_counts,
                    prepared_trials,
                }
            }
        };

        match prep {
            R3aPrep::MissingBundles(missing) => {
                Ok(wire_codec::encode_run_r3a_resp(&WireRunR3aResp {
                    flags: 0,
                    spec_tag,
                    parent_hash,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    missing_code_bundle_ids: missing,
                    top_miss: None,
                    cycles: Vec::new(),
                }))
            }
            R3aPrep::Ready {
                snapshot,
                shared_overlay_opt,
                shared_fallback,
                cycle_local_overrides,
                cycle_balance_meta,
                cycle_trial_counts,
                prepared_trials,
            } => {
                let deadline = req
                    .deadline_ms_from_now
                    .map(|ms| Instant::now() + Duration::from_millis(ms));
                let workers = req
                    .max_threads
                    .unwrap_or(self.max_threads)
                    .clamp(1, self.max_threads);

                let (batch_ok, first_miss, cycles) = self.run_r3a_core(
                    snapshot,
                    shared_overlay_opt,
                    &shared_fallback,
                    &cycle_local_overrides,
                    &cycle_balance_meta,
                    &cycle_trial_counts,
                    prepared_trials,
                    req.chain_id,
                    block_env,
                    profile,
                    workers,
                    deadline,
                );

                Ok(wire_codec::encode_run_r3a_resp(&WireRunR3aResp {
                    flags: if batch_ok { R3A_RESP_FLAG_OK } else { 0 },
                    spec_tag,
                    parent_hash,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    missing_code_bundle_ids: Vec::new(),
                    top_miss: first_miss,
                    cycles,
                }))
            }
        }
    }

    fn apply_base_block_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        let req = wire_codec::decode_apply_base_block_req(payload)
            .map_err(|e| err_msg(format!("invalid binary applyBaseBlock payload: {e}")))?;
        if req.chain_id != MAINNET_CHAIN_ID {
            return Err(err_msg(format!(
                "applyBaseBlockBin only supports Ethereum mainnet chainId={}, got {}",
                MAINNET_CHAIN_ID, req.chain_id
            )));
        }
        let parent_hash = req.parent_hash;
        let (_block_env, profile) = build_wire_block_env(&req.target_env)?;

        // Strict keccak256 content-hash integrity check on all code bundles before mutating state.
        let mut validated_bundles: Vec<(String, (B256, Bytecode))> =
            Vec::with_capacity(req.code_bundles.len());
        for bundle in &req.code_bundles {
            let actual_hash = keccak256(&bundle.code);
            let declared_id = match &bundle.id {
                WireBundleId::Hash(h) => *h,
                WireBundleId::Text(s) => parse_b256(s)?,
            };
            if actual_hash != declared_id {
                return Err(err_msg(format!(
                    "codeBundleId mismatch: declared {declared_id:#x} != keccak256(code) {actual_hash:#x}"
                )));
            }
            validated_bundles.push((
                format!("{declared_id:#x}"),
                (actual_hash, build_bytecode(bundle.code.clone())?),
            ));
        }

        let mut guard = self
            .state
            .write()
            .map_err(|_| err_msg("inproc revm state lock poisoned"))?;

        let changeset = validate_wire_base_entries(
            &guard.persistent_codes,
            req.is_reorg,
            &req.base_accounts,
            &req.base_storage,
            &req.base_block_hashes,
        )?;
        let has_block_hashes = !changeset.block_hashes.is_empty();

        if req.is_reorg {
            guard.persistent_codes.clear();
        }
        for (id, bc) in validated_bundles {
            guard.code_bundles.insert(id, bc);
        }

        let same_block = guard.active.as_ref().is_some_and(|a| {
            a.chain_id == req.chain_id
                && a.parent_hash == parent_hash
                && a.target_number == req.target_env.number
        });

        let (applied_accounts, applied_storage) = if same_block && !req.is_reorg {
            let state = &mut *guard;
            let active = state.active.as_mut().expect("checked same_block");
            let counts = commit_base_changeset(
                &mut active.base_cache,
                &mut state.persistent_codes,
                changeset,
            );
            if counts.0 > 0 || counts.1 > 0 || has_block_hashes {
                active.base_version = active.base_version.wrapping_add(1).max(1);
                active.snapshot = Arc::new(active.base_cache.clone());
            }
            counts
        } else {
            let mut base_cache = StreamBaseCache::default();
            let counts = commit_base_changeset(
                &mut base_cache,
                &mut guard.persistent_codes,
                changeset,
            );
            let snapshot = Arc::new(base_cache.clone());
            guard.active = Some(ActiveStreamBlock {
                chain_id: req.chain_id,
                parent_hash,
                target_number: req.target_env.number,
                base_version: 1,
                base_cache,
                snapshot,
            });
            guard.sessions.clear();
            let mut w = self
                .witness_cache
                .write()
                .unwrap_or_else(|e| e.into_inner());
            w.clear_for_block(parent_hash);
            counts
        };

        let mut known_bundle_ids: Vec<String> = guard.code_bundles.keys().cloned().collect();
        known_bundle_ids.sort();
        let mut cached_code_addresses: Vec<Address> =
            guard.persistent_codes.map.keys().copied().collect();
        cached_code_addresses.sort();

        Ok(wire_codec::encode_apply_base_block_resp(
            &WireApplyBaseBlockResp {
                spec_tag: spec_to_tag(profile.spec),
                parent_hash,
                applied_accounts: applied_accounts as u32,
                applied_storage: applied_storage as u32,
                known_code_bundle_ids: known_bundle_ids,
                cached_code_addresses,
            },
        ))
    }

    fn merge_learned_patch_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        let req = wire_codec::decode_merge_learned_patch_req(payload)
            .map_err(|e| err_msg(format!("invalid binary mergeLearnedPatch payload: {e}")))?;
        let parent_hash = req.parent_hash;

        let mut guard = self
            .state
            .write()
            .map_err(|_| err_msg("inproc revm state lock poisoned"))?;

        let active_matches = guard
            .active
            .as_ref()
            .is_some_and(|a| a.parent_hash == parent_hash);
        if !active_matches {
            let active_parent = guard
                .active
                .as_ref()
                .map(|a| a.parent_hash)
                .unwrap_or(parent_hash);
            return Ok(wire_codec::encode_merge_learned_patch_resp(
                &WireMergeLearnedPatchResp {
                    stale_parent: true,
                    parent_hash: active_parent,
                    applied_accounts: 0,
                    applied_storage: 0,
                    cached_code_addresses: Vec::new(),
                },
            ));
        }

        let changeset = validate_wire_base_entries(
            &guard.persistent_codes,
            false,
            &req.accounts,
            &req.storage,
            &req.block_hashes,
        )?;
        let has_block_hashes = !changeset.block_hashes.is_empty();
        let state = &mut *guard;
        let active = state.active.as_mut().expect("checked active_matches");
        let (applied_accounts, applied_storage) = commit_base_changeset(
            &mut active.base_cache,
            &mut state.persistent_codes,
            changeset,
        );
        if applied_accounts > 0 || applied_storage > 0 || has_block_hashes {
            active.base_version = active.base_version.wrapping_add(1).max(1);
            active.snapshot = Arc::new(active.base_cache.clone());
        }
        let mut cached_code_addresses: Vec<Address> =
            state.persistent_codes.map.keys().copied().collect();
        cached_code_addresses.sort();

        Ok(wire_codec::encode_merge_learned_patch_resp(
            &WireMergeLearnedPatchResp {
                stale_parent: false,
                parent_hash,
                applied_accounts: applied_accounts as u32,
                applied_storage: applied_storage as u32,
                cached_code_addresses,
            },
        ))
    }

    fn register_probe_templates_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        let defs = wire_codec::decode_register_probe_templates_req(payload)
            .map_err(|e| err_msg(format!("invalid registerProbeTemplatesBin payload: {e}")))?;
        let mut guard = self
            .state
            .write()
            .map_err(|_| err_msg("inproc revm state lock poisoned"))?;
        if guard.probe_templates.len().saturating_add(defs.len()) > MAX_REGISTERED_TEMPLATES {
            return Err(err_msg(format!(
                "probe template registry limit ({MAX_REGISTERED_TEMPLATES}) exceeded"
            )));
        }
        let mut out = Vec::with_capacity(defs.len() * 4);
        for d in defs {
            guard.probe_templates.push(RegisteredProbeTemplate {
                from: d.from,
                to: d.to,
                value: d.value,
                default_gas_limit: d.default_gas_limit,
                data: d.data,
                cached_single_hash: RwLock::new(None),
            });
            let id = guard.probe_templates.len() as u32;
            out.extend_from_slice(&id.to_le_bytes());
        }
        Ok(out)
    }

    fn register_r3a_templates_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        let defs = wire_codec::decode_register_r3a_templates_req(payload)
            .map_err(|e| err_msg(format!("invalid registerR3aTemplatesBin payload: {e}")))?;
        let mut validated = Vec::with_capacity(defs.len());
        for (i, d) in defs.into_iter().enumerate() {
            let p16: Vec<usize> = d.patch_offsets16.into_iter().map(|x| x as usize).collect();
            let p32: Vec<usize> = d.patch_offsets32.into_iter().map(|x| x as usize).collect();
            for &off in &p16 {
                if off + 16 > d.template_calldata.len() {
                    return Err(err_msg(format!(
                        "r3a template {i} patchOffsets16 offset {off} + 16 exceeds len {}",
                        d.template_calldata.len()
                    )));
                }
            }
            for &off in &p32 {
                if off + 32 > d.template_calldata.len() {
                    return Err(err_msg(format!(
                        "r3a template {i} patchOffsets32 offset {off} + 32 exceeds len {}",
                        d.template_calldata.len()
                    )));
                }
            }
            validated.push(RegisteredR3aTemplate {
                patch_offsets16: p16,
                patch_offsets32: p32,
                template_calldata: d.template_calldata,
            });
        }

        let mut guard = self
            .state
            .write()
            .map_err(|_| err_msg("inproc revm state lock poisoned"))?;
        if guard.r3a_templates.len().saturating_add(validated.len()) > MAX_REGISTERED_TEMPLATES {
            return Err(err_msg(format!(
                "r3a template registry limit ({MAX_REGISTERED_TEMPLATES}) exceeded"
            )));
        }
        let mut out = Vec::with_capacity(validated.len() * 4);
        for t in validated {
            guard.r3a_templates.push(t);
            let id = guard.r3a_templates.len() as u32;
            out.extend_from_slice(&id.to_le_bytes());
        }
        Ok(out)
    }

    fn reset_stream_session(&self, session_id: u32) -> Result<bool> {
        let existed = {
            let mut guard = self
                .state
                .write()
                .map_err(|_| err_msg("inproc revm state lock poisoned"))?;
            guard.sessions.remove(&session_id).is_some()
        };
        {
            let mut w = self
                .witness_cache
                .write()
                .unwrap_or_else(|e| e.into_inner());
            w.reset_session(session_id);
        }
        Ok(existed)
    }

    fn new_core(max_threads: Option<u32>, max_witness_entries: Option<u32>) -> Self {
        let clamped_threads = max_threads
            .map(|t| t as usize)
            .unwrap_or(DEFAULT_INPROC_COMPUTE_THREADS)
            .clamp(1, MAX_INPROC_COMPUTE_THREADS);
        let clamped_witness = max_witness_entries
            .map(|w| (w as usize).min(HARD_MAX_WITNESS_ENTRIES))
            .unwrap_or(DEFAULT_MAX_WITNESS_ENTRIES);
        Self {
            state: RwLock::new(EngineState::default()),
            witness_cache: Arc::new(RwLock::new(ProbeWitnessLru::new(clamped_witness))),
            pool: ComputePool::new(clamped_threads),
            max_threads: clamped_threads,
        }
    }

    fn register_code_bundle(&self, bundle_id: &str, code_hex: &str) -> Result<bool> {
        let norm_id = bundle_id.trim().to_ascii_lowercase();
        if norm_id.is_empty() {
            return Err(err_msg("registerCodeBundle: empty bundle_id"));
        }
        let bytes = parse_hex_bytes(code_hex)?;
        let actual = keccak256(&bytes);
        // Enforce strict keccak256 content-hash integrity when bundle_id is a 32-byte hash (P0-10).
        if norm_id.starts_with("0x") && norm_id.len() == 66 {
            let declared = parse_b256(&norm_id)?;
            if actual != declared {
                return Err(err_msg(format!(
                    "codeBundleId mismatch: declared {declared:#x} != keccak256(code) {actual:#x}"
                )));
            }
        }
        let bc = build_bytecode(bytes)?;
        let mut guard = self
            .state
            .write()
            .map_err(|_| err_msg("inproc revm state lock poisoned"))?;
        guard.code_bundles.insert(norm_id, (actual, bc));
        Ok(true)
    }

    fn apply_base_block(&self, payload_json: &str) -> Result<String> {
        let req: StreamSetBlockRequest = serde_json::from_str(payload_json)
            .map_err(|e| err_msg(format!("invalid applyBaseBlock payload: {e}")))?;
        if req.chain_id != MAINNET_CHAIN_ID {
            return Err(err_msg(format!(
                "applyBaseBlock only supports Ethereum mainnet chainId={}, got {}",
                MAINNET_CHAIN_ID, req.chain_id
            )));
        }
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (_block_env, profile) = build_stream_block_env(&req.target_env)?;

        // Validate ALL codeBundles (strict keccak256 match) before mutating state (P0-10 / P0-11).
        let mut validated_bundles: Vec<(String, (B256, Bytecode))> =
            Vec::with_capacity(req.code_bundles.len());
        for bundle in &req.code_bundles {
            let declared_id = parse_b256(&bundle.id)?;
            let bytes = parse_hex_bytes(&bundle.code)?;
            let actual_hash = keccak256(&bytes);
            if actual_hash != declared_id {
                return Err(err_msg(format!(
                    "codeBundleId mismatch: declared {declared_id:#x} != keccak256(code) {actual_hash:#x}"
                )));
            }
            validated_bundles.push((format!("{declared_id:#x}"), (actual_hash, build_bytecode(bytes)?)));
        }

        let mut guard = self
            .state
            .write()
            .map_err(|_| err_msg("inproc revm state lock poisoned"))?;

        let changeset = validate_base_entries(
            &guard.persistent_codes,
            req.is_reorg,
            &req.base_accounts,
            &req.base_storage,
            &req.base_block_hashes,
        )?;
        let has_block_hashes = !changeset.block_hashes.is_empty();

        // Validation succeeded 100% — commit atomically.
        if req.is_reorg {
            guard.persistent_codes.clear();
        }
        for (id, bc) in validated_bundles {
            guard.code_bundles.insert(id, bc);
        }

        let same_block = guard.active.as_ref().is_some_and(|a| {
            a.chain_id == req.chain_id
                && a.parent_hash == parent_hash
                && a.target_number == req.target_env.number
        });

        let (applied_accounts, applied_storage) = if same_block && !req.is_reorg {
            let state = &mut *guard;
            let active = state.active.as_mut().expect("checked same_block");
            let counts = commit_base_changeset(
                &mut active.base_cache,
                &mut state.persistent_codes,
                changeset,
            );
            if counts.0 > 0 || counts.1 > 0 || has_block_hashes {
                active.base_version = active.base_version.wrapping_add(1).max(1);
                active.snapshot = Arc::new(active.base_cache.clone());
            }
            counts
        } else {
            let mut base_cache = StreamBaseCache::default();
            let counts = commit_base_changeset(
                &mut base_cache,
                &mut guard.persistent_codes,
                changeset,
            );
            let snapshot = Arc::new(base_cache.clone());
            guard.active = Some(ActiveStreamBlock {
                chain_id: req.chain_id,
                parent_hash,
                target_number: req.target_env.number,
                base_version: 1,
                base_cache,
                snapshot,
            });
            guard.sessions.clear();
            // Reset per-block ProbeWitness LRU whenever parentHash changes or on reorg!
            let mut w = self
                .witness_cache
                .write()
                .unwrap_or_else(|e| e.into_inner());
            w.clear_for_block(parent_hash);
            counts
        };

        let mut known_bundle_ids: Vec<String> = guard.code_bundles.keys().cloned().collect();
        known_bundle_ids.sort();
        let cached_code_addresses = guard.persistent_codes.sorted_addresses();

        let resp = StreamR2Response {
            op: "streamSetBlock".to_string(),
            spec: Some(format!("{:?}", profile.spec)),
            parent_hash: Some(format!("{parent_hash:#x}")),
            stale_parent: None,
            missing_code_bundle_ids: Vec::new(),
            known_code_bundle_ids: Some(known_bundle_ids),
            cached_code_addresses: Some(cached_code_addresses),
            applied_accounts: Some(applied_accounts),
            applied_storage: Some(applied_storage),
            learned_patches_applied: None,
            learner_enqueued: None,
            witness_hits: None,
            witness_misses: None,
            exec_ms: None,
            outcomes: None,
        };
        serde_json::to_string(&resp).map_err(|e| err_msg(format!("serialize response failed: {e}")))
    }

    fn merge_learned_patch(&self, payload_json: &str) -> Result<String> {
        let req: StreamPatchBaseRequest = serde_json::from_str(payload_json)
            .map_err(|e| err_msg(format!("invalid mergeLearnedPatch payload: {e}")))?;
        let parent_hash = parse_b256(&req.parent_hash)?;

        let mut guard = self
            .state
            .write()
            .map_err(|_| err_msg("inproc revm state lock poisoned"))?;

        let active_matches = guard
            .active
            .as_ref()
            .is_some_and(|a| a.parent_hash == parent_hash);
        if !active_matches {
            let active_parent = guard
                .active
                .as_ref()
                .map(|a| format!("{:#x}", a.parent_hash))
                .unwrap_or_else(|| format!("{parent_hash:#x}"));
            let resp = StreamR2Response {
                op: "streamPatchBase".to_string(),
                spec: None,
                parent_hash: Some(active_parent),
                stale_parent: Some(true),
                missing_code_bundle_ids: Vec::new(),
                known_code_bundle_ids: None,
                cached_code_addresses: None,
                applied_accounts: Some(0),
                applied_storage: Some(0),
                learned_patches_applied: Some(0),
                learner_enqueued: None,
                witness_hits: None,
                witness_misses: None,
                exec_ms: None,
                outcomes: None,
            };
            return serde_json::to_string(&resp)
                .map_err(|e| err_msg(format!("serialize response failed: {e}")));
        }

        // Atomic validation BEFORE mutating base_cache (P0-11).
        let changeset = validate_base_entries(
            &guard.persistent_codes,
            false,
            &req.accounts,
            &req.storage,
            &req.block_hashes,
        )?;
        let has_block_hashes = !changeset.block_hashes.is_empty();
        let state = &mut *guard;
        let active = state.active.as_mut().expect("checked active_matches");
        let (applied_accounts, applied_storage) = commit_base_changeset(
            &mut active.base_cache,
            &mut state.persistent_codes,
            changeset,
        );
        if applied_accounts > 0 || applied_storage > 0 || has_block_hashes {
            active.base_version = active.base_version.wrapping_add(1).max(1);
            active.snapshot = Arc::new(active.base_cache.clone());
        }
        let cached_code_addresses = state.persistent_codes.sorted_addresses();

        let resp = StreamR2Response {
            op: "streamPatchBase".to_string(),
            spec: None,
            parent_hash: Some(format!("{parent_hash:#x}")),
            stale_parent: Some(false),
            missing_code_bundle_ids: Vec::new(),
            known_code_bundle_ids: None,
            cached_code_addresses: Some(cached_code_addresses),
            applied_accounts: Some(applied_accounts),
            applied_storage: Some(applied_storage),
            learned_patches_applied: Some(0),
            learner_enqueued: None,
            witness_hits: None,
            witness_misses: None,
            exec_ms: None,
            outcomes: None,
        };
        serde_json::to_string(&resp).map_err(|e| err_msg(format!("serialize response failed: {e}")))
    }

    fn witness_stats(&self) -> String {
        let stats = self
            .witness_cache
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .stats_snapshot();
        serde_json::to_string(&stats).unwrap_or_else(|_| "{}".to_string())
    }
}

#[cfg(feature = "napi")]
mod napi_bindings {
    use super::*;
    use napi::bindgen_prelude::{AsyncTask, Buffer};
    use napi::{Env, Error, Task};
    use napi_derive::napi;

    #[inline]
    fn to_napi_err(msg: String) -> Error {
        Error::from_reason(msg)
    }

    pub struct ExecuteEnvelopesTask {
        core: Arc<EngineCore>,
        payload_json: String,
    }

    #[napi]
    impl Task for ExecuteEnvelopesTask {
        type Output = String;
        type JsValue = String;

        fn compute(&mut self) -> napi::Result<Self::Output> {
            self.core
                .execute_envelopes(&self.payload_json)
                .map_err(to_napi_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
            Ok(output)
        }
    }

    pub struct ExecuteEnvelopesBinTask {
        core: Arc<EngineCore>,
        payload: Vec<u8>,
    }

    #[napi]
    impl Task for ExecuteEnvelopesBinTask {
        type Output = Vec<u8>;
        type JsValue = Buffer;

        fn compute(&mut self) -> napi::Result<Self::Output> {
            self.core
                .execute_envelopes_bin(&self.payload)
                .map_err(to_napi_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
            Ok(Buffer::from(output))
        }
    }

    pub struct ExecuteR3aBatchTask {
        core: Arc<EngineCore>,
        payload_json: String,
    }

    #[napi]
    impl Task for ExecuteR3aBatchTask {
        type Output = String;
        type JsValue = String;

        fn compute(&mut self) -> napi::Result<Self::Output> {
            self.core
                .execute_r3a_batch(&self.payload_json)
                .map_err(to_napi_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
            Ok(output)
        }
    }

    pub struct ExecuteR3aBatchBinTask {
        core: Arc<EngineCore>,
        payload: Vec<u8>,
    }

    #[napi]
    impl Task for ExecuteR3aBatchBinTask {
        type Output = Vec<u8>;
        type JsValue = Buffer;

        fn compute(&mut self) -> napi::Result<Self::Output> {
            self.core
                .execute_r3a_batch_bin(&self.payload)
                .map_err(to_napi_err)
        }

        fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
            Ok(Buffer::from(output))
        }
    }

    #[napi]
    pub struct InProcessRevmEngine {
        pub(super) core: Arc<EngineCore>,
    }

    #[napi]
    impl InProcessRevmEngine {
        #[napi(constructor)]
        pub fn new(max_threads: Option<u32>, max_witness_entries: Option<u32>) -> Self {
            Self {
                core: Arc::new(EngineCore::new_core(max_threads, max_witness_entries)),
            }
        }

        #[napi]
        pub fn register_code_bundle(&self, bundle_id: String, code_hex: String) -> napi::Result<bool> {
            self.core
                .register_code_bundle(&bundle_id, &code_hex)
                .map_err(to_napi_err)
        }

        #[napi]
        pub fn register_probe_templates_bin(&self, payload: Buffer) -> napi::Result<Buffer> {
            self.core
                .register_probe_templates_bin(payload.as_ref())
                .map(Buffer::from)
                .map_err(to_napi_err)
        }

        #[napi(js_name = "registerR3aTemplatesBin")]
        pub fn register_r3a_templates_bin(&self, payload: Buffer) -> napi::Result<Buffer> {
            self.core
                .register_r3a_templates_bin(payload.as_ref())
                .map(Buffer::from)
                .map_err(to_napi_err)
        }

        #[napi]
        pub fn reset_stream_session(&self, session_id: u32) -> napi::Result<bool> {
            self.core
                .reset_stream_session(session_id)
                .map_err(to_napi_err)
        }

        #[napi]
        pub fn apply_base_block_bin(&self, payload: Buffer) -> napi::Result<Buffer> {
            self.core
                .apply_base_block_bin(payload.as_ref())
                .map(Buffer::from)
                .map_err(to_napi_err)
        }

        #[napi]
        pub fn merge_learned_patch_bin(&self, payload: Buffer) -> napi::Result<Buffer> {
            self.core
                .merge_learned_patch_bin(payload.as_ref())
                .map(Buffer::from)
                .map_err(to_napi_err)
        }

        #[napi]
        pub fn apply_base_block(&self, payload_json: String) -> napi::Result<String> {
            self.core
                .apply_base_block(&payload_json)
                .map_err(to_napi_err)
        }

        #[napi]
        pub fn merge_learned_patch(&self, payload_json: String) -> napi::Result<String> {
            self.core
                .merge_learned_patch(&payload_json)
                .map_err(to_napi_err)
        }

        #[napi]
        pub fn execute_envelopes(&self, payload_json: String) -> napi::Result<String> {
            self.core
                .execute_envelopes(&payload_json)
                .map_err(to_napi_err)
        }

        #[napi]
        pub fn execute_envelopes_async(
            &self,
            payload_json: String,
        ) -> AsyncTask<ExecuteEnvelopesTask> {
            AsyncTask::new(ExecuteEnvelopesTask {
                core: Arc::clone(&self.core),
                payload_json,
            })
        }

        #[napi]
        pub fn execute_envelopes_bin(&self, payload: Buffer) -> napi::Result<Buffer> {
            self.core
                .execute_envelopes_bin(payload.as_ref())
                .map(Buffer::from)
                .map_err(to_napi_err)
        }

        #[napi]
        pub fn execute_envelopes_bin_async(
            &self,
            payload: Buffer,
        ) -> AsyncTask<ExecuteEnvelopesBinTask> {
            AsyncTask::new(ExecuteEnvelopesBinTask {
                core: Arc::clone(&self.core),
                payload: payload.as_ref().to_vec(),
            })
        }

        #[napi]
        pub fn execute_r3a_batch_async(
            &self,
            payload_json: String,
        ) -> AsyncTask<ExecuteR3aBatchTask> {
            AsyncTask::new(ExecuteR3aBatchTask {
                core: Arc::clone(&self.core),
                payload_json,
            })
        }

        #[napi(js_name = "executeR3aBatchBin")]
        pub fn execute_r3a_batch_bin(&self, payload: Buffer) -> napi::Result<Buffer> {
            self.core
                .execute_r3a_batch_bin(payload.as_ref())
                .map(Buffer::from)
                .map_err(to_napi_err)
        }

        #[napi(js_name = "executeR3aBatchBinAsync")]
        pub fn execute_r3a_batch_bin_async(
            &self,
            payload: Buffer,
        ) -> AsyncTask<ExecuteR3aBatchBinTask> {
            AsyncTask::new(ExecuteR3aBatchBinTask {
                core: Arc::clone(&self.core),
                payload: payload.as_ref().to_vec(),
            })
        }

        #[napi]
        pub fn witness_stats(&self) -> String {
            self.core.witness_stats()
        }

        #[napi]
        pub fn supports_skip_witness(&self) -> bool {
            true
        }

        #[napi]
        pub fn supports_binary_wire(&self) -> bool {
            true
        }
    }
}

#[cfg(feature = "napi")]
pub use napi_bindings::{
    ExecuteEnvelopesBinTask, ExecuteEnvelopesTask, ExecuteR3aBatchBinTask, ExecuteR3aBatchTask,
    InProcessRevmEngine,
};

#[cfg(not(feature = "napi"))]
pub struct InProcessRevmEngine {
    core: Arc<EngineCore>,
}

#[cfg(not(feature = "napi"))]
impl InProcessRevmEngine {
    pub fn new(max_threads: Option<u32>, max_witness_entries: Option<u32>) -> Self {
        Self {
            core: Arc::new(EngineCore::new_core(max_threads, max_witness_entries)),
        }
    }

    pub fn register_code_bundle(&self, bundle_id: String, code_hex: String) -> Result<bool> {
        self.core.register_code_bundle(&bundle_id, &code_hex)
    }

    pub fn register_probe_templates_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        self.core.register_probe_templates_bin(payload)
    }

    pub fn register_r3a_templates_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        self.core.register_r3a_templates_bin(payload)
    }

    pub fn reset_stream_session(&self, session_id: u32) -> Result<bool> {
        self.core.reset_stream_session(session_id)
    }

    pub fn apply_base_block_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        self.core.apply_base_block_bin(payload)
    }

    pub fn merge_learned_patch_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        self.core.merge_learned_patch_bin(payload)
    }

    pub fn apply_base_block(&self, payload_json: String) -> Result<String> {
        self.core.apply_base_block(&payload_json)
    }

    pub fn merge_learned_patch(&self, payload_json: String) -> Result<String> {
        self.core.merge_learned_patch(&payload_json)
    }

    pub fn execute_envelopes(&self, payload_json: String) -> Result<String> {
        self.core.execute_envelopes(&payload_json)
    }

    pub fn execute_envelopes_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        self.core.execute_envelopes_bin(payload)
    }

    pub fn execute_r3a_batch(&self, payload_json: String) -> Result<String> {
        self.core.execute_r3a_batch(&payload_json)
    }

    pub fn execute_r3a_batch_bin(&self, payload: &[u8]) -> Result<Vec<u8>> {
        self.core.execute_r3a_batch_bin(payload)
    }

    pub fn witness_stats(&self) -> String {
        self.core.witness_stats()
    }

    pub fn supports_skip_witness(&self) -> bool {
        true
    }

    pub fn supports_binary_wire(&self) -> bool {
        true
    }
}

// ---------------------------------------------------------------------------
// Comprehensive Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const OWNER: &str = "0xb8578b6de173c8554ff0390db5a7effa567dda3c";
    const COINBASE_BOMBORA: &str = "0x4838b106fce9647bdf1e7877bf73ce8b0bad5f97";
    const COINBASE_TITAN: &str = "0x95222290dd7278aa3ddd389cc1e1d165cc4bafe5";
    const TARGET: &str = "0x000000000000000000000000000000000000c001";
    const OTHER: &str = "0x000000000000000000000000000000000000c002";
    const EMPTY_ADDR: &str = "0x000000000000000000000000000000000000e0e0";
    const PARENT_A: &str = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const PARENT_B: &str = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    fn slot_hex(n: u64) -> String {
        format!("0x{n:064x}")
    }

    fn base_env_json(fee_recipient: &str) -> Value {
        json!({
            "number": 26_676_200u64,
            "timestamp": 1_797_825_182u64,
            "gasLimit": 36_000_000u64,
            "baseFeePerGas": 1_000_000_000u64,
            "feeRecipient": fee_recipient,
            "prevrandao": "0x1111111111111111111111111111111111111111111111111111111111111111",
            "excessBlobGas": 0u64
        })
    }

    fn parse_stats(engine: &InProcessRevmEngine) -> Value {
        serde_json::from_str(&engine.witness_stats()).unwrap()
    }

    fn run_r2_sync(engine: &InProcessRevmEngine, req: Value) -> Value {
        let out = engine.core.execute_envelopes(&req.to_string()).unwrap();
        serde_json::from_str(&out).unwrap()
    }

    fn run_r3a_sync(engine: &InProcessRevmEngine, req: Value) -> Value {
        let out = engine.core.execute_r3a_batch(&req.to_string()).unwrap();
        serde_json::from_str(&out).unwrap()
    }

    #[test]
    fn thread_cap_and_witness_cap_enforced() {
        let eng = InProcessRevmEngine::new(Some(16), Some(999_999));
        assert_eq!(eng.core.max_threads, MAX_INPROC_COMPUTE_THREADS);
        assert_eq!(eng.core.pool.max_threads, MAX_INPROC_COMPUTE_THREADS);
        assert_eq!(
            eng.core.witness_cache.read().unwrap().max_entries,
            HARD_MAX_WITNESS_ENTRIES
        );

        let eng_default = InProcessRevmEngine::new(None, None);
        assert_eq!(eng_default.core.max_threads, DEFAULT_INPROC_COMPUTE_THREADS);
        assert_eq!(
            eng_default.core.witness_cache.read().unwrap().max_entries,
            DEFAULT_MAX_WITNESS_ENTRIES
        );

        let eng_six = InProcessRevmEngine::new(Some(6), None);
        assert_eq!(eng_six.core.max_threads, 6);
        assert_eq!(eng_six.core.pool.max_threads, 6);
    }

    #[test]
    fn witness_zero_sload_invalidated_when_later_frame_writes_nonzero() {
        let eng = InProcessRevmEngine::new(Some(3), Some(1024));
        // Bytecode: SLOAD(0) -> return 32-byte value (PUSH0 SLOAD PUSH0 MSTORE PUSH1 32 PUSH0 RETURN)
        let code = "0x5f545f5260205ff3";
        eng.apply_base_block(
            json!({
                "chainId": 1,
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "baseAccounts": [
                    { "address": OWNER, "balance": "0x21e19e0c9bab2400000", "nonce": 1 },
                    { "address": COINBASE_BOMBORA, "balance": "0x0", "nonce": 0, "exists": true },
                    { "address": TARGET, "balance": "0x0", "nonce": 1, "code": code },
                    { "address": OTHER, "balance": "0x0", "nonce": 1, "code": "0x00" }
                ],
                "baseStorage": [
                    { "address": TARGET, "slot": slot_hex(0), "value": slot_hex(0) }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let call = json!({ "from": OWNER, "to": TARGET, "data": "0x", "gasLimit": 100_000 });

        // Frame 1: reads slot 0 == 0 -> witness miss, records (TARGET, 0, 0).
        let r1 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "envelopes": [{ "id": "f1", "stateOverrides": [], "calls": [call.clone()] }]
            }),
        );
        assert_eq!(r1["outcomes"][0]["ok"], true);
        assert_eq!(r1["outcomes"][0]["calls"][0]["returnData"], slot_hex(0));
        assert_eq!(r1["witnessHits"], 0);
        assert_eq!(r1["witnessMisses"], 1);

        // Frame 2: mutates UNRELATED contract `OTHER` -> witness MUST HIT!
        let r2 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "envelopes": [{
                    "id": "f2",
                    "stateOverrides": [{ "address": OTHER, "stateDiff": [[slot_hex(9), slot_hex(777)]] }],
                    "calls": [call.clone()]
                }]
            }),
        );
        assert_eq!(r2["outcomes"][0]["id"], "f2");
        assert_eq!(r2["outcomes"][0]["calls"][0]["returnData"], slot_hex(0));
        assert_eq!(r2["witnessHits"], 1);

        // Frame 3: writes non-zero (42) to previously-0 slot 0 -> MUST INVALIDATE witness!
        let r3 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "envelopes": [{
                    "id": "f3",
                    "stateOverrides": [{ "address": TARGET, "stateDiff": [[slot_hex(0), slot_hex(42)]] }],
                    "calls": [call]
                }]
            }),
        );
        assert_eq!(r3["outcomes"][0]["ok"], true);
        assert_eq!(r3["outcomes"][0]["calls"][0]["returnData"], slot_hex(42));
        assert_eq!(r3["witnessHits"], 0);
        assert_eq!(r3["witnessMisses"], 1);
    }

    #[test]
    fn witness_empty_account_invalidated_when_funded_or_deployed() {
        let eng = InProcessRevmEngine::new(Some(3), Some(1024));
        // Bytecode: BALANCE(EMPTY_ADDR) + EXTCODESIZE(EMPTY_ADDR) -> return 32-byte word
        let mut code = vec![0x73u8]; // PUSH20
        code.extend_from_slice(&hex::decode(&EMPTY_ADDR[2..]).unwrap());
        code.extend_from_slice(&[
            0x80, // DUP1
            0x31, // BALANCE
            0x90, // SWAP1
            0x3b, // EXTCODESIZE
            0x01, // ADD
            0x5f, 0x52, // PUSH0 MSTORE
            0x60, 0x20, 0x5f, 0xf3, // RETURN(0, 32)
        ]);
        let code_hex = format!("0x{}", hex::encode(&code));

        eng.apply_base_block(
            json!({
                "chainId": 1,
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "baseAccounts": [
                    { "address": OWNER, "balance": "0x21e19e0c9bab2400000", "nonce": 1 },
                    { "address": COINBASE_BOMBORA, "balance": "0x0", "nonce": 0, "exists": true },
                    { "address": TARGET, "balance": "0x0", "nonce": 1, "code": code_hex },
                    { "address": EMPTY_ADDR, "exists": false }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let call = json!({ "from": OWNER, "to": TARGET, "data": "0x", "gasLimit": 100_000 });
        let r1 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "envelopes": [{ "id": "e1", "stateOverrides": [], "calls": [call.clone()] }]
            }),
        );
        assert_eq!(r1["outcomes"][0]["calls"][0]["returnData"], slot_hex(0));

        // Frame 2: same empty account -> HIT.
        let r2 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "envelopes": [{ "id": "e2", "stateOverrides": [], "calls": [call.clone()] }]
            }),
        );
        assert_eq!(r2["witnessHits"], 1);

        // Frame 3: fund previously-empty account with 100 wei -> MUST INVALIDATE!
        let r3 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "envelopes": [{
                    "id": "e3",
                    "stateOverrides": [{ "address": EMPTY_ADDR, "balance": "0x64" }],
                    "calls": [call.clone()]
                }]
            }),
        );
        assert_eq!(r3["witnessHits"], 0);
        assert_eq!(r3["outcomes"][0]["calls"][0]["returnData"], slot_hex(100));

        // Frame 4: deploy 3-byte code to previously-empty account -> MUST INVALIDATE!
        let r4 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "envelopes": [{
                    "id": "e4",
                    "stateOverrides": [{ "address": EMPTY_ADDR, "balance": "0x0", "nonce": 1, "code": "0x600100" }],
                    "calls": [call]
                }]
            }),
        );
        assert_eq!(r4["witnessHits"], 0);
        assert_eq!(r4["outcomes"][0]["calls"][0]["returnData"], slot_hex(3));
    }

    #[test]
    fn witness_coinbase_invalidates_coinbase_aware_probe_but_hits_cross_stream_non_coinbase() {
        let eng = InProcessRevmEngine::new(Some(3), Some(1024));
        // TARGET reads COINBASE (0x41) and returns it.
        let coinbase_code = "0x415f5260205ff3";
        // OTHER reads SLOAD(0) (does NOT read COINBASE).
        let pure_code = "0x5f545f5260205ff3";

        eng.apply_base_block(
            json!({
                "chainId": 1,
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "baseAccounts": [
                    { "address": OWNER, "balance": "0x21e19e0c9bab2400000", "nonce": 1 },
                    { "address": COINBASE_BOMBORA, "balance": "0x0", "nonce": 0, "exists": true },
                    { "address": COINBASE_TITAN, "balance": "0x0", "nonce": 0, "exists": true },
                    { "address": TARGET, "balance": "0x0", "nonce": 1, "code": coinbase_code },
                    { "address": OTHER, "balance": "0x0", "nonce": 1, "code": pure_code }
                ],
                "baseStorage": [
                    { "address": OTHER, "slot": slot_hex(0), "value": slot_hex(12345) }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let env_cb = json!({ "id": "cb", "stateOverrides": [], "calls": [{ "from": OWNER, "to": TARGET, "data": "0x", "gasLimit": 100_000 }] });
        let env_pure = json!({ "id": "pure", "stateOverrides": [], "calls": [{ "from": OWNER, "to": OTHER, "data": "0x", "gasLimit": 100_000 }] });

        // Frame 1 on bombora: populates witness for both probes.
        let r1 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "envelopes": [env_cb.clone(), env_pure.clone()]
            }),
        );
        assert!(r1["outcomes"][0]["calls"][0]["returnData"]
            .as_str()
            .unwrap()
            .ends_with(&COINBASE_BOMBORA[2..]));
        assert_eq!(r1["outcomes"][1]["calls"][0]["returnData"], slot_hex(12345));
        assert_eq!(r1["witnessHits"], 0);

        // Frame 2 on titan-eu (different feeRecipient):
        // - COINBASE probe MUST INVALIDATE (envMismatch) and return COINBASE_TITAN!
        // - Non-COINBASE probe MUST HIT CROSS-STREAM CACHE!
        let r2 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_TITAN),
                "envelopes": [env_cb, env_pure]
            }),
        );
        assert!(r2["outcomes"][0]["calls"][0]["returnData"]
            .as_str()
            .unwrap()
            .ends_with(&COINBASE_TITAN[2..]));
        assert_eq!(r2["outcomes"][1]["calls"][0]["returnData"], slot_hex(12345));
        assert_eq!(r2["witnessHits"], 1);
        assert_eq!(r2["witnessMisses"], 1);
        let stats = parse_stats(&eng);
        assert_eq!(stats["envMismatches"], 1);
    }

    #[test]
    fn witness_dual_coinbase_variants_coexist_without_ping_pong_thrashing() {
        let eng = InProcessRevmEngine::new(Some(3), Some(1024));
        // TARGET reads COINBASE (0x41) XOR SLOAD(0) so it depends on BOTH coinbase AND storage slot 0!
        // Bytecode: COINBASE PUSH0 SLOAD XOR PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
        let cb_and_slot_code = "0x415f54185f5260205ff3";
        // OTHER reads SLOAD(0) (does NOT read COINBASE).
        let pure_code = "0x5f545f5260205ff3";

        eng.apply_base_block(
            json!({
                "chainId": 1,
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "baseAccounts": [
                    { "address": OWNER, "balance": "0x21e19e0c9bab2400000", "nonce": 1 },
                    { "address": COINBASE_BOMBORA, "balance": "0x0", "nonce": 0, "exists": true },
                    { "address": COINBASE_TITAN, "balance": "0x0", "nonce": 0, "exists": true },
                    { "address": TARGET, "balance": "0x0", "nonce": 1, "code": cb_and_slot_code },
                    { "address": OTHER, "balance": "0x0", "nonce": 1, "code": pure_code }
                ],
                "baseStorage": [
                    { "address": TARGET, "slot": slot_hex(0), "value": slot_hex(0) },
                    { "address": OTHER, "slot": slot_hex(0), "value": slot_hex(77) }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let env_cb = json!({ "id": "cb", "stateOverrides": [], "calls": [{ "from": OWNER, "to": TARGET, "data": "0x", "gasLimit": 100_000 }] });
        let env_pure = json!({ "id": "pure", "stateOverrides": [], "calls": [{ "from": OWNER, "to": OTHER, "data": "0x", "gasLimit": 100_000 }] });

        // Frame 1 (bombora): warms bombora variant + pure probe.
        let r1 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "sharedStateOverrides": [{ "address": OTHER, "stateDiff": [[slot_hex(0), slot_hex(77)]] }],
                "envelopes": [env_cb.clone(), env_pure.clone()]
            }),
        );
        assert_eq!(r1["witnessHits"], 0);

        // Frame 2 (titan-eu): warms titan-eu variant without evicting bombora variant!
        let r2 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_TITAN),
                "sharedStateOverrides": [{ "address": OTHER, "stateDiff": [[slot_hex(0), slot_hex(77)]] }],
                "envelopes": [env_cb.clone(), env_pure.clone()]
            }),
        );
        assert_eq!(r2["witnessHits"], 1);
        assert_eq!(r2["witnessMisses"], 1);

        // Frame 3 (bombora again): BOTH cb AND pure MUST HIT (0 ping-pong thrashing)!
        let r3 = serde_json::from_str::<Value>(
            &eng.execute_envelopes(
                json!({
                    "parentHash": PARENT_A,
                    "targetEnv": base_env_json(COINBASE_BOMBORA),
                    "sharedStateOverrides": [{ "address": OTHER, "stateDiff": [[slot_hex(0), slot_hex(77)]] }],
                    "envelopes": [env_cb.clone(), env_pure.clone()]
                })
                .to_string(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(r3["witnessHits"], 2);
        assert_eq!(r3["witnessMisses"], 0);
        assert!(r3["outcomes"][0]["calls"][0]["returnData"]
            .as_str()
            .unwrap()
            .ends_with(&COINBASE_BOMBORA[2..]));

        // Frame 4 (titan-eu again): BOTH cb AND pure MUST HIT!
        let r4 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_TITAN),
                "sharedStateOverrides": [{ "address": OTHER, "stateDiff": [[slot_hex(0), slot_hex(77)]] }],
                "envelopes": [env_cb.clone(), env_pure.clone()]
            }),
        );
        assert_eq!(r4["witnessHits"], 2);
        assert_eq!(r4["witnessMisses"], 0);
        assert!(r4["outcomes"][0]["calls"][0]["returnData"]
            .as_str()
            .unwrap()
            .ends_with(&COINBASE_TITAN[2..]));

        // Frame 5 (bombora with TARGET slot 0 changed to 1): MUST invalidate bombora variant cleanly,
        // and Frame 6 (titan-eu with TARGET slot 0 changed to 1) MUST also invalidate titan variant!
        let r5 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "sharedStateOverrides": [{ "address": TARGET, "stateDiff": [[slot_hex(0), slot_hex(1)]] }],
                "envelopes": [env_cb.clone(), env_pure.clone()]
            }),
        );
        assert_eq!(r5["witnessHits"], 1); // pure still hits, cb invalidates
        assert_eq!(r5["witnessMisses"], 1);

        let r6 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_TITAN),
                "sharedStateOverrides": [{ "address": TARGET, "stateDiff": [[slot_hex(0), slot_hex(1)]] }],
                "envelopes": [env_cb, env_pure]
            }),
        );
        assert_eq!(r6["witnessHits"], 1); // pure still hits, titan cb also invalidates on slot 0 change!
        assert_eq!(r6["witnessMisses"], 1);
    }

    #[test]
    fn witness_env_opcodes_blockhash_gaslimit_timestamp_basefee_prevrandao_blobbasefee_invalidate() {
        let eng = InProcessRevmEngine::new(Some(3), Some(1024));
        // Contracts for each env opcode:
        // 0x40 BLOCKHASH(NUMBER - 1): PUSH1 1 NUMBER SUB BLOCKHASH PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
        let c_blockhash = "0x60014303405f5260205ff3";
        let c_timestamp = "0x425f5260205ff3"; // 0x42
        let c_gaslimit = "0x455f5260205ff3"; // 0x45
        let c_basefee = "0x485f5260205ff3"; // 0x48
        let c_prevrandao = "0x445f5260205ff3"; // 0x44
        let c_blobbasefee = "0x4a5f5260205ff3"; // 0x4a

        let addrs = [
            "0x000000000000000000000000000000000000d001",
            "0x000000000000000000000000000000000000d002",
            "0x000000000000000000000000000000000000d003",
            "0x000000000000000000000000000000000000d004",
            "0x000000000000000000000000000000000000d005",
            "0x000000000000000000000000000000000000d006",
        ];
        let codes = [
            c_blockhash,
            c_timestamp,
            c_gaslimit,
            c_basefee,
            c_prevrandao,
            c_blobbasefee,
        ];
        let mut base_accounts = vec![
            json!({ "address": OWNER, "balance": "0x21e19e0c9bab2400000", "nonce": 1 }),
            json!({ "address": COINBASE_BOMBORA, "balance": "0x0", "nonce": 0, "exists": true }),
        ];
        for (a, c) in addrs.iter().zip(codes.iter()) {
            base_accounts.push(json!({ "address": a, "balance": "0x0", "nonce": 1, "code": c }));
        }

        eng.apply_base_block(
            json!({
                "chainId": 1,
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "baseAccounts": base_accounts,
                "baseBlockHashes": { "26676199": PARENT_A }
            })
            .to_string(),
        )
        .unwrap();

        let make_env_call = |addr: &str| {
            json!({ "id": addr, "stateOverrides": [], "calls": [{ "from": OWNER, "to": addr, "data": "0x", "gasLimit": 100_000, "gasPrice": 5_000_000_000u64 }] })
        };

        // Prime all 6 env-dependent witnesses.
        let r_prime = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "envelopes": addrs.iter().map(|a| make_env_call(a)).collect::<Vec<_>>()
            }),
        );
        assert_eq!(r_prime["witnessHits"], 0);
        for i in 0..6 {
            assert_eq!(r_prime["outcomes"][i]["ok"], true);
        }

        // 1. Mutate TIMESTAMP -> only d002 (TIMESTAMP) misses!
        let mut t_env = base_env_json(COINBASE_BOMBORA);
        t_env["timestamp"] = json!(1_797_825_190u64);
        let r_ts = run_r2_sync(
            &eng,
            json!({ "parentHash": PARENT_A, "targetEnv": t_env, "envelopes": [make_env_call(addrs[1])] }),
        );
        assert_eq!(r_ts["witnessHits"], 0);
        assert_eq!(r_ts["outcomes"][0]["calls"][0]["returnData"], slot_hex(1_797_825_190));

        // 2. Mutate GASLIMIT -> d003 (GASLIMIT) misses!
        let mut gl_env = base_env_json(COINBASE_BOMBORA);
        gl_env["gasLimit"] = json!(40_000_000u64);
        let r_gl = run_r2_sync(
            &eng,
            json!({ "parentHash": PARENT_A, "targetEnv": gl_env, "envelopes": [make_env_call(addrs[2])] }),
        );
        assert_eq!(r_gl["witnessHits"], 0);
        assert_eq!(r_gl["outcomes"][0]["calls"][0]["returnData"], slot_hex(40_000_000));

        // 3. Mutate BASEFEE -> d004 (BASEFEE) misses!
        let mut bf_env = base_env_json(COINBASE_BOMBORA);
        bf_env["baseFeePerGas"] = json!(2_000_000_000u64);
        let r_bf = run_r2_sync(
            &eng,
            json!({ "parentHash": PARENT_A, "targetEnv": bf_env, "envelopes": [make_env_call(addrs[3])] }),
        );
        assert_eq!(r_bf["witnessHits"], 0);
        assert_eq!(r_bf["outcomes"][0]["calls"][0]["returnData"], slot_hex(2_000_000_000));

        // 4. Mutate PREVRANDAO -> d005 (PREVRANDAO) misses!
        let mut pr_env = base_env_json(COINBASE_BOMBORA);
        pr_env["prevrandao"] = json!(PARENT_B);
        let r_pr = run_r2_sync(
            &eng,
            json!({ "parentHash": PARENT_A, "targetEnv": pr_env, "envelopes": [make_env_call(addrs[4])] }),
        );
        assert_eq!(r_pr["witnessHits"], 0);
        assert_eq!(r_pr["outcomes"][0]["calls"][0]["returnData"], PARENT_B);

        // 5. Mutate EXCESS_BLOB_GAS -> d006 (BLOBBASEFEE) misses!
        let mut bb_env = base_env_json(COINBASE_BOMBORA);
        bb_env["excessBlobGas"] = json!(50_000_000u64);
        let r_bb = run_r2_sync(
            &eng,
            json!({ "parentHash": PARENT_A, "targetEnv": bb_env, "envelopes": [make_env_call(addrs[5])] }),
        );
        assert_eq!(r_bb["witnessHits"], 0);
        assert_ne!(r_bb["outcomes"][0]["calls"][0]["returnData"], slot_hex(1));

        // 6. Patch BLOCKHASH(26676199) to PARENT_B -> d001 (BLOCKHASH) misses!
        eng.merge_learned_patch(
            json!({
                "parentHash": PARENT_A,
                "blockHashes": { "26676199": PARENT_B }
            })
            .to_string(),
        )
        .unwrap();
        let r_bh = run_r2_sync(
            &eng,
            json!({ "parentHash": PARENT_A, "targetEnv": base_env_json(COINBASE_BOMBORA), "envelopes": [make_env_call(addrs[0])] }),
        );
        assert_eq!(r_bh["witnessHits"], 0);
        assert_eq!(r_bh["outcomes"][0]["calls"][0]["returnData"], PARENT_B);

        let stats = parse_stats(&eng);
        assert_eq!(stats["envMismatches"], 6);
    }

    #[test]
    fn witness_lru_evicts_least_recently_used_and_clears_on_new_parent_hash() {
        let eng = InProcessRevmEngine::new(Some(3), Some(3));
        // Echo first 32 bytes of calldata: PUSH0 CALLDATALOAD PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
        let echo_code = "0x5f355f5260205ff3";
        eng.apply_base_block(
            json!({
                "chainId": 1,
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "baseAccounts": [
                    { "address": OWNER, "balance": "0x21e19e0c9bab2400000", "nonce": 1 },
                    { "address": COINBASE_BOMBORA, "balance": "0x0", "nonce": 0, "exists": true },
                    { "address": TARGET, "balance": "0x0", "nonce": 1, "code": echo_code }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let call_with = |n: u64| {
            json!({ "id": format!("p{n}"), "stateOverrides": [], "calls": [{ "from": OWNER, "to": TARGET, "data": slot_hex(n), "gasLimit": 100_000 }] })
        };

        // Insert 1, 2, 3 (fills cap = 3).
        for n in 1..=3 {
            let r = run_r2_sync(
                &eng,
                json!({ "parentHash": PARENT_A, "targetEnv": base_env_json(COINBASE_BOMBORA), "envelopes": [call_with(n)] }),
            );
            assert_eq!(r["witnessHits"], 0);
        }
        assert_eq!(parse_stats(&eng)["witnessEntries"], 3);
        assert_eq!(parse_stats(&eng)["witnessEvictions"], 0);

        // Touch 1 -> makes 2 the LRU entry.
        let r_touch1 = run_r2_sync(
            &eng,
            json!({ "parentHash": PARENT_A, "targetEnv": base_env_json(COINBASE_BOMBORA), "envelopes": [call_with(1)] }),
        );
        assert_eq!(r_touch1["witnessHits"], 1);

        // Insert 4 -> MUST evict 2 (keeping 1, 3, 4)!
        let r4 = run_r2_sync(
            &eng,
            json!({ "parentHash": PARENT_A, "targetEnv": base_env_json(COINBASE_BOMBORA), "envelopes": [call_with(4)] }),
        );
        assert_eq!(r4["witnessHits"], 0);
        assert_eq!(parse_stats(&eng)["witnessEntries"], 3);
        assert_eq!(parse_stats(&eng)["witnessEvictions"], 1);

        // 1 MUST still hit, 2 MUST miss!
        let r_check1 = run_r2_sync(
            &eng,
            json!({ "parentHash": PARENT_A, "targetEnv": base_env_json(COINBASE_BOMBORA), "envelopes": [call_with(1)] }),
        );
        assert_eq!(r_check1["witnessHits"], 1);
        let r_check2 = run_r2_sync(
            &eng,
            json!({ "parentHash": PARENT_A, "targetEnv": base_env_json(COINBASE_BOMBORA), "envelopes": [call_with(2)] }),
        );
        assert_eq!(r_check2["witnessHits"], 0);

        // Switch to PARENT_B -> witness cache MUST clear to 0 entries!
        let mut env_b = base_env_json(COINBASE_BOMBORA);
        env_b["number"] = json!(26_676_201u64);
        env_b["timestamp"] = json!(1_797_825_194u64);
        eng.apply_base_block(
            json!({
                "chainId": 1,
                "parentHash": PARENT_B,
                "targetEnv": env_b,
                "baseAccounts": []
            })
            .to_string(),
        )
        .unwrap();
        let st = parse_stats(&eng);
        assert_eq!(st["witnessEntries"], 0);
        assert_eq!(st["parentHash"], PARENT_B);
    }

    #[test]
    fn cache_miss_fails_closed_and_is_never_inserted_into_witness_lru() {
        let eng = InProcessRevmEngine::new(Some(3), Some(1024));
        // Reads slot 7 (NOT seeded in baseStorage -> MUST StorageMiss, NEVER return 0!).
        let read_slot7 = "0x6007545f5260205ff3";
        eng.apply_base_block(
            json!({
                "chainId": 1,
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "baseAccounts": [
                    { "address": OWNER, "balance": "0x21e19e0c9bab2400000", "nonce": 1 },
                    { "address": COINBASE_BOMBORA, "balance": "0x0", "nonce": 0, "exists": true },
                    { "address": TARGET, "balance": "0x0", "nonce": 1, "code": read_slot7 }
                ],
                "baseStorage": []
            })
            .to_string(),
        )
        .unwrap();

        let env = json!({ "id": "miss", "stateOverrides": [], "calls": [{ "from": OWNER, "to": TARGET, "data": "0x", "gasLimit": 100_000 }] });
        let r1 = run_r2_sync(
            &eng,
            json!({ "parentHash": PARENT_A, "targetEnv": base_env_json(COINBASE_BOMBORA), "envelopes": [env.clone()] }),
        );
        assert_eq!(r1["outcomes"][0]["ok"], false);
        assert_eq!(r1["outcomes"][0]["missKind"], "storage");
        assert_eq!(r1["outcomes"][0]["missAddress"], TARGET);
        assert_eq!(r1["outcomes"][0]["missSlot"], slot_hex(7));
        assert_eq!(parse_stats(&eng)["witnessEntries"], 0, "CacheMiss must NEVER be cached");

        // Now patch slot 7 via mergeLearnedPatch -> subsequent execution MUST succeed!
        eng.merge_learned_patch(
            json!({
                "parentHash": PARENT_A,
                "storage": [{ "address": TARGET, "slot": slot_hex(7), "value": slot_hex(999) }]
            })
            .to_string(),
        )
        .unwrap();
        let r2 = run_r2_sync(
            &eng,
            json!({ "parentHash": PARENT_A, "targetEnv": base_env_json(COINBASE_BOMBORA), "envelopes": [env] }),
        );
        assert_eq!(r2["outcomes"][0]["ok"], true);
        assert_eq!(r2["outcomes"][0]["calls"][0]["returnData"], slot_hex(999));
        assert_eq!(parse_stats(&eng)["witnessEntries"], 1);
    }

    #[test]
    fn r3a_batch_patches_template_in_rust_and_fails_closed_on_cache_miss() {
        let eng = InProcessRevmEngine::new(Some(3), Some(1024));
        let token = "0x000000000000000000000000000000000000a001";
        let executor = "0x4af9495c4ac24c5cd3b0c90611550a1996415bce";
        let bal_slot = slot_hex(0);

        // Minimal ERC20-like token where slot 0 holds executor balance:
        // - If selector == 0x70a08231 (balanceOf): returns SLOAD(0)
        // - Else (mint profit): reads calldata[4..36] amount, stores SLOAD(0) + amount into slot 0, returns 1
        // Bytecode:
        //   PUSH0 CALLDATALOAD PUSH1 0xe0 SHR
        //   PUSH4 0x70a08231 EQ PUSH1 0x1e JUMPI
        //   PUSH1 4 CALLDATALOAD PUSH0 SLOAD ADD PUSH0 SSTORE PUSH1 1 PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
        //   JUMPDEST (0x1e): PUSH0 SLOAD PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
        let token_code_bytes: Vec<u8> = vec![
            0x5f, 0x35, 0x60, 0xe0, 0x1c, // 0..5
            0x63, 0x70, 0xa0, 0x82, 0x31, // 5..10
            0x14, // 10
            0x60, 0x1e, 0x57, // 11..14
            0x60, 0x04, 0x35, // 14..17: amount
            0x5f, 0x54, 0x01, // 17..20: sload(0) + amount
            0x5f, 0x55, // 20..22: sstore(0, ...)
            0x60, 0x01, 0x5f, 0x52, // 22..26
            0x60, 0x20, 0x5f, 0xf3, // 26..30 (0x1e)
            0x5b, // 30 (0x1e): JUMPDEST
            0x5f, 0x54, 0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3,
        ];
        let token_code = format!("0x{}", hex::encode(&token_code_bytes));

        // Minimal executor: reads uint256 at calldata[4..36] (`amountIn`), computes profit = amountIn * 2,
        // calls `token` with [0x11223344 || profit] so token adds `profit` to slot 0, then returns profit!
        let mut exec_bytes: Vec<u8> = Vec::new();
        // PUSH1 4 CALLDATALOAD PUSH1 2 MUL -> profit
        exec_bytes.extend_from_slice(&[0x60, 0x04, 0x35, 0x60, 0x02, 0x02]);
        // Store [0x11223344 (at offset 0) || profit (at offset 4)]
        exec_bytes.extend_from_slice(&[0x63, 0x11, 0x22, 0x33, 0x44, 0x60, 0xe0, 0x1b, 0x5f, 0x52]);
        exec_bytes.extend_from_slice(&[0x80, 0x60, 0x04, 0x52]); // DUP1 PUSH1 4 MSTORE
        // CALL(gas, token, 0, 0, 36, 0, 0)
        exec_bytes.extend_from_slice(&[0x5f, 0x5f, 0x60, 0x24, 0x5f, 0x5f, 0x73]);
        exec_bytes.extend_from_slice(&hex::decode(&token[2..]).unwrap());
        exec_bytes.extend_from_slice(&[0x5a, 0xf1, 0x50]); // GAS CALL POP
        // Return profit (still on stack)
        exec_bytes.extend_from_slice(&[0x5f, 0x52, 0x60, 0x20, 0x5f, 0xf3]);
        let exec_code = format!("0x{}", hex::encode(&exec_bytes));
        let exec_bundle_id = format!("{:#x}", keccak256(&exec_bytes));
        assert!(eng.register_code_bundle(exec_bundle_id.clone(), exec_code).unwrap());

        eng.apply_base_block(
            json!({
                "chainId": 1,
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "baseAccounts": [
                    { "address": OWNER, "balance": "0x21e19e0c9bab2400000", "nonce": 1 },
                    { "address": COINBASE_BOMBORA, "balance": "0x0", "nonce": 0, "exists": true },
                    { "address": executor, "balance": "0x0", "nonce": 1, "code": "0x00" },
                    { "address": token, "balance": "0x0", "nonce": 1, "code": token_code }
                ],
                "baseStorage": [
                    { "address": token, "slot": bal_slot, "value": slot_hex(1000) }
                ]
            })
            .to_string(),
        )
        .unwrap();

        // Template calldata: 4-byte selector + 32-byte uint256 word (zeros); patchOffsets16 = [20] (= 4 + 16)!
        let template_hex = format!("0xdeadbeef{}", "00".repeat(32));

        // 1. Warm cache hit across 4 parallel amounts (with preBalanceSlot AND via balanceOf)!
        let res = run_r3a_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "stateOverrides": [
                    { "address": executor, "balance": "0x0", "codeBundleId": exec_bundle_id }
                ],
                "cycles": [
                    {
                        "id": "cyc-slot",
                        "profitToken": token,
                        "executor": executor,
                        "owner": OWNER,
                        "templateCalldataHex": template_hex,
                        "patchOffsets16": [20],
                        "amountsHex": ["0x10", "0x20", "0x100", "0x1000"],
                        "preBalanceSlot": bal_slot,
                        "gasLimit": 500_000
                    },
                    {
                        "id": "cyc-balanceof",
                        "profitToken": token,
                        "executor": executor,
                        "owner": OWNER,
                        "templateCalldataHex": template_hex,
                        "patchOffsets16": [20],
                        "amountsHex": ["0x5", "0x15"],
                        "gasLimit": 500_000
                    }
                ]
            }),
        );
        assert_eq!(res["ok"], true);
        assert_eq!(res["cycles"].as_array().unwrap().len(), 2);
        let c0 = &res["cycles"][0];
        assert_eq!(c0["ok"], true);
        let expected_profits = ["0x20", "0x40", "0x200", "0x2000"];
        for (i, exp) in expected_profits.iter().enumerate() {
            let t = &c0["trials"][i];
            assert_eq!(t["ok"], true);
            assert_eq!(t["status"], "0x1");
            assert_eq!(t["preBalance"], "0x3e8"); // 1000
            assert_eq!(t["grossProfit"], *exp);
            let inner_gas = u64::from_str_radix(&t["preRefundInnerGasUsed"].as_str().unwrap()[2..], 16).unwrap();
            let total_gas = u64::from_str_radix(&t["gasUsed"].as_str().unwrap()[2..], 16).unwrap();
            assert!(inner_gas > 0 && inner_gas < total_gas);
        }
        let c1 = &res["cycles"][1];
        assert_eq!(c1["ok"], true);
        assert_eq!(c1["trials"][0]["grossProfit"], "0xa");
        assert_eq!(c1["trials"][1]["grossProfit"], "0x2a");

        // 2. Cold storage miss MUST fail closed (`ok: false`, `missKind: "storage"`) and NEVER return 0!
        let res_miss = run_r3a_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "stateOverrides": [
                    { "address": executor, "balance": "0x0", "codeBundleId": exec_bundle_id }
                ],
                "cycles": [{
                    "id": "cyc-miss",
                    "profitToken": token,
                    "executor": executor,
                    "owner": OWNER,
                    "templateCalldataHex": template_hex,
                    "patchOffsets16": [20],
                    "amountsHex": ["0x10"],
                    "preBalanceSlot": slot_hex(99),
                    "gasLimit": 500_000
                }]
            }),
        );
        assert_eq!(res_miss["ok"], false);
        assert_eq!(res_miss["missKind"], "storage");
        assert_eq!(res_miss["missAddress"], token);
        assert_eq!(res_miss["missSlot"], slot_hex(99));
        assert_eq!(res_miss["cycles"][0]["ok"], false);
        assert_eq!(res_miss["cycles"][0]["trials"][0]["ok"], false);
    }

    #[test]
    fn eip6780_code_persistence_excludes_eip7702_and_clears_on_reorg() {
        let eng = InProcessRevmEngine::new(Some(3), Some(1024));
        let eip7702_addr = "0x0000000000000000000000000000000000007702";
        let eip7702_code = format!("0xef0100{}", "22".repeat(20));
        let contract_code = "0x602a5f5260205ff3";

        let r1: Value = serde_json::from_str(
            &eng.apply_base_block(
                json!({
                    "chainId": 1,
                    "parentHash": PARENT_A,
                    "targetEnv": base_env_json(COINBASE_BOMBORA),
                    "baseAccounts": [
                        { "address": TARGET, "balance": "0x0", "nonce": 1, "code": contract_code },
                        { "address": eip7702_addr, "balance": "0x0", "nonce": 1, "code": eip7702_code }
                    ]
                })
                .to_string(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(r1["cachedCodeAddresses"], json!([TARGET]));

        // Normal next block: TARGET can reuseCachedCode, EIP-7702 CANNOT.
        let mut env_b = base_env_json(COINBASE_BOMBORA);
        env_b["number"] = json!(26_676_201u64);
        env_b["timestamp"] = json!(1_797_825_194u64);
        assert!(eng
            .apply_base_block(
                json!({
                    "chainId": 1,
                    "parentHash": PARENT_B,
                    "targetEnv": env_b,
                    "baseAccounts": [
                        { "address": TARGET, "balance": "0x0", "nonce": 1, "reuseCachedCode": true }
                    ]
                })
                .to_string(),
            )
            .is_ok());

        // Reorg (`reorg: true`): MUST clear persistent_codes so reuseCachedCode fails closed!
        assert!(eng
            .apply_base_block(
                json!({
                    "chainId": 1,
                    "parentHash": PARENT_A,
                    "targetEnv": base_env_json(COINBASE_BOMBORA),
                    "reorg": true,
                    "baseAccounts": [
                        { "address": TARGET, "balance": "0x0", "nonce": 1, "reuseCachedCode": true }
                    ]
                })
                .to_string(),
            )
            .is_err());
    }

    #[test]
    fn multicall_probe_witness_tracks_beneficiary_read_in_call1_and_blocks_zero_to_tip_transition() {
        let eng = InProcessRevmEngine::new(Some(3), Some(1024));
        // Call 0 target: simple pure return (0x60015f5260205ff3) — does NOT touch coinbase.
        let noop_code = "0x60015f5260205ff3";
        // Call 1 target: reads BALANCE(COINBASE_BOMBORA) directly WITHOUT executing opcode 0x41 COINBASE!
        // PUSH20 <COINBASE_BOMBORA> BALANCE PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
        let ben_hex = COINBASE_BOMBORA.trim_start_matches("0x");
        let read_ben_balance_code = format!("0x73{ben_hex}315f5260205ff3");
        let target2 = "0x0000000000000000000000000000000000001002";

        let mut env_10gwei = base_env_json(COINBASE_BOMBORA);
        env_10gwei["baseFeePerGas"] = json!(10_000_000_000u64);

        eng.apply_base_block(
            json!({
                "chainId": 1,
                "parentHash": PARENT_A,
                "targetEnv": env_10gwei,
                "baseAccounts": [
                    { "address": OWNER, "balance": "0x21e19e0c9bab2400000", "nonce": 1 },
                    { "address": COINBASE_BOMBORA, "balance": "0x100", "nonce": 0, "exists": true },
                    { "address": COINBASE_TITAN, "balance": "0x200", "nonce": 0, "exists": true },
                    { "address": TARGET, "balance": "0x0", "nonce": 1, "code": noop_code },
                    { "address": target2, "balance": "0x0", "nonce": 1, "code": read_ben_balance_code }
                ]
            })
            .to_string(),
        )
        .unwrap();

        // Path A: Multi-call envelope with 0 tip (`gasPrice == baseFee == 10 gwei`).
        // Call 0 ends and triggers post-exec `reward_beneficiary`, which previously cached
        // `COINBASE_BOMBORA` in `CacheDB::cache.accounts` and masked Call 1's `BALANCE(COINBASE_BOMBORA)`.
        let make_mc_env = |overrides: Value| {
            json!({
                "id": "mc-ben",
                "stateOverrides": overrides,
                "calls": [
                    { "from": OWNER, "to": TARGET, "data": "0x", "gasLimit": 100_000, "gasPrice": 10_000_000_000u64 },
                    { "from": OWNER, "to": target2, "data": "0x", "gasLimit": 100_000, "gasPrice": 10_000_000_000u64 }
                ]
            })
        };

        let r1 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": env_10gwei,
                "envelopes": [make_mc_env(json!([]))]
            }),
        );
        assert_eq!(r1["witnessHits"], 0);
        assert_eq!(r1["outcomes"][0]["calls"][1]["returnData"], slot_hex(0x100));

        // Re-run with stateOverride modifying COINBASE_BOMBORA balance to 0x999 -> MUST MISS witness cache!
        let r2 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": env_10gwei,
                "envelopes": [make_mc_env(json!([{ "address": COINBASE_BOMBORA, "balance": "0x999" }]))]
            }),
        );
        assert_eq!(r2["witnessHits"], 0, "stateOverride on beneficiary read in Call 1 MUST miss witness");
        assert_eq!(r2["outcomes"][0]["calls"][1]["returnData"], slot_hex(0x999));

        // Re-run on another stream (`COINBASE_TITAN`, same basefee) -> MUST MISS (EIP-3651 + ENV_BIT_COINBASE)!
        let mut env_titan = base_env_json(COINBASE_TITAN);
        env_titan["baseFeePerGas"] = json!(10_000_000_000u64);
        let r3 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": env_titan,
                "envelopes": [make_mc_env(json!([]))]
            }),
        );
        assert_eq!(r3["witnessHits"], 0, "different coinbase when Call 1 read beneficiary MUST miss witness");
        assert_eq!(r3["outcomes"][0]["calls"][1]["returnData"], slot_hex(0x100));

        // Path B: Zero-tip -> non-zero-tip basefee drop in multi-call envelope!
        // First prime a clean multi-call envelope where NEITHER Call 0 nor Call 1 touches beneficiary
        // at gasPrice == baseFee == 10 gwei (so ENV_BIT_BASEFEE == 0).
        let noop_mc = json!({
            "id": "mc-zero-to-tip",
            "stateOverrides": [],
            "calls": [
                { "from": OWNER, "to": TARGET, "data": "0x", "gasLimit": 100_000, "gasPrice": 10_000_000_000u64 },
                { "from": OWNER, "to": TARGET, "data": "0x", "gasLimit": 100_000, "gasPrice": 10_000_000_000u64 }
            ]
        });
        let p1 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": env_10gwei,
                "envelopes": [noop_mc]
            }),
        );
        assert_eq!(p1["witnessHits"], 0);

        // Same basefee -> cache hit.
        let p2 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": env_10gwei,
                "envelopes": [noop_mc]
            }),
        );
        assert_eq!(p2["witnessHits"], 1);

        // Lower basefee to 2 gwei while calls still have gasPrice = 10 gwei (now 8 gwei tip!):
        // MUST return EnvMismatch instead of falsely hitting cached zero-tip witness!
        let mut env_2gwei = base_env_json(COINBASE_BOMBORA);
        env_2gwei["baseFeePerGas"] = json!(2_000_000_000u64);
        let p3 = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": env_2gwei,
                "envelopes": [noop_mc]
            }),
        );
        assert_eq!(
            p3["witnessHits"], 0,
            "zero-tip -> non-zero-tip multi-call transition MUST miss witness via EnvMismatch"
        );
    }

    #[test]
    fn skip_witness_bypasses_probe_witness_lru_and_reports_pre_refund_inner_gas() {
        // Capacity = 1 witness entry so any accidental insertion would evict the seeded R2 entry!
        let eng = InProcessRevmEngine::new(Some(3), Some(1));
        assert!(eng.supports_skip_witness());
        // SSTORE(slot 1, 0) clears pre-seeded non-zero slot 1 (generating EIP-3529 4,800 gas refund)
        // and returns 0x2a: PUSH0 PUSH1 1 SSTORE PUSH1 0x2a PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
        let clear_and_return_code = "0x5f600155602a5f5260205ff3";
        let env_json = base_env_json(COINBASE_BOMBORA);

        eng.apply_base_block(
            json!({
                "chainId": 1,
                "parentHash": PARENT_A,
                "targetEnv": env_json,
                "baseAccounts": [
                    { "address": OWNER, "balance": "0x21e19e0c9bab2400000", "nonce": 1 },
                    { "address": COINBASE_BOMBORA, "balance": "0x0", "nonce": 0, "exists": true },
                    { "address": TARGET, "balance": "0x0", "nonce": 1, "code": clear_and_return_code }
                ],
                "baseStorage": [
                    { "address": TARGET, "slot": slot_hex(1), "value": slot_hex(7) }
                ]
            })
            .to_string(),
        )
        .unwrap();

        // Seed 1 R2 witness entry so LRU is at full capacity (1/1).
        let seeded = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": env_json,
                "envelopes": [{
                    "id": "r2-seed",
                    "stateOverrides": [],
                    "calls": [{ "from": OWNER, "to": TARGET, "data": "0x0102", "gasLimit": 200_000 }]
                }]
            }),
        );
        assert_eq!(seeded["outcomes"][0]["ok"], true);
        let before: Value = serde_json::from_str(&eng.witness_stats()).unwrap();
        assert_eq!(before["witnessEntries"], 1);
        assert_eq!(before["witnessEvictions"], 0);

        // Execute 2 parallel direct envelopes with `skipWitness: true`.
        let direct = run_r2_sync(
            &eng,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": env_json,
                "skipWitness": true,
                "envelopes": [
                    {
                        "id": "r3a-direct-0",
                        "stateOverrides": [],
                        "calls": [{ "from": OWNER, "to": TARGET, "data": "0xba7c2000", "gasLimit": 200_000 }]
                    },
                    {
                        "id": "r3a-direct-1",
                        "stateOverrides": [],
                        "calls": [{ "from": OWNER, "to": TARGET, "data": "0x061cf194", "gasLimit": 200_000 }]
                    }
                ]
            }),
        );
        assert_eq!(direct["witnessHits"], 0);
        assert_eq!(direct["witnessMisses"], 0);
        let after: Value = serde_json::from_str(&eng.witness_stats()).unwrap();
        assert_eq!(after["witnessEntries"], before["witnessEntries"]);
        assert_eq!(after["witnessEvictions"], before["witnessEvictions"]);
        assert_eq!(after["witnessHits"], before["witnessHits"]);
        assert_eq!(after["witnessMisses"], before["witnessMisses"]);

        let c0 = &direct["outcomes"][0]["calls"][0];
        assert_eq!(c0["status"], "0x1");
        assert_eq!(c0["returnData"], slot_hex(0x2a));
        let gas_used = u64::from_str_radix(c0["gasUsed"].as_str().unwrap().trim_start_matches("0x"), 16).unwrap();
        let pre_refund_inner = u64::from_str_radix(
            c0["preRefundInnerGasUsed"].as_str().unwrap().trim_start_matches("0x"),
            16,
        )
        .unwrap();
        assert!(pre_refund_inner > 0);
        // SSTORE clear refunded gas at tx end, so intrinsic (21052) + pre_refund_inner > gas_used!
        assert!(21_052 + pre_refund_inner > gas_used);
    }

    #[test]
    fn phase1_binary_slot_incremental_witness_and_frame_diff_parity() {
        use crate::wire_codec::*;

        let eng_bin = InProcessRevmEngine::new(Some(3), Some(1024));
        let eng_leg = InProcessRevmEngine::new(Some(3), Some(1024));
        assert!(eng_bin.supports_binary_wire());

        // Contract reads slot 0 and returns 32B word: PUSH0 SLOAD PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
        let sload0_bytes = hex::decode("5f545f5260205ff3").unwrap();
        let owner_addr = parse_address(OWNER).unwrap();
        let cb_addr = parse_address(COINBASE_BOMBORA).unwrap();
        let parent_a = parse_b256(PARENT_A).unwrap();
        let c1 = Address::from_slice(&[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xd0, 0x01]);
        let c2 = Address::from_slice(&[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xd0, 0x02]);
        let c3 = Address::from_slice(&[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xd0, 0x03]);

        let wire_env = WireTargetEnv {
            number: 26_676_200,
            timestamp: 1_797_825_182,
            gas_limit: 36_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: cb_addr,
            prevrandao: Some(B256::repeat_byte(0x11)),
            excess_blob_gas: 0,
        };

        // Init binary engine via binary `apply_base_block_bin`.
        let base_req = WireApplyBaseBlockReq {
            is_reorg: false,
            chain_id: 1,
            parent_hash: parent_a,
            target_env: wire_env.clone(),
            code_bundles: vec![],
            base_accounts: vec![
                WireBaseAccount {
                    address: owner_addr,
                    exists: None,
                    balance: Some(U256::from(10_000_000_000_000_000_000_000u128)),
                    nonce: Some(1),
                    code: None,
                    reuse_cached_code: false,
                },
                WireBaseAccount {
                    address: cb_addr,
                    exists: Some(true),
                    balance: Some(U256::ZERO),
                    nonce: Some(0),
                    code: None,
                    reuse_cached_code: false,
                },
                WireBaseAccount {
                    address: c1,
                    exists: None,
                    balance: Some(U256::ZERO),
                    nonce: Some(1),
                    code: Some(sload0_bytes.clone()),
                    reuse_cached_code: false,
                },
                WireBaseAccount {
                    address: c2,
                    exists: None,
                    balance: Some(U256::ZERO),
                    nonce: Some(1),
                    code: Some(sload0_bytes.clone()),
                    reuse_cached_code: false,
                },
                WireBaseAccount {
                    address: c3,
                    exists: None,
                    balance: Some(U256::ZERO),
                    nonce: Some(1),
                    code: Some(sload0_bytes.clone()),
                    reuse_cached_code: false,
                },
            ],
            base_storage: vec![
                (c1, U256::ZERO, U256::from(10)),
                (c2, U256::ZERO, U256::from(20)),
                (c3, U256::ZERO, U256::from(30)),
            ],
            base_block_hashes: vec![],
        };
        let base_resp_bytes = eng_bin
            .core
            .apply_base_block_bin(&encode_apply_base_block_req(&base_req))
            .unwrap();
        let base_resp = decode_apply_base_block_resp(&base_resp_bytes).unwrap();
        assert_eq!(base_resp.applied_accounts, 5);
        assert_eq!(base_resp.applied_storage, 3);

        // Init legacy engine identically via JSON.
        eng_leg
            .apply_base_block(
                json!({
                    "chainId": 1,
                    "parentHash": PARENT_A,
                    "targetEnv": base_env_json(COINBASE_BOMBORA),
                    "baseAccounts": [
                        { "address": OWNER, "balance": "0x21e19e0c9bab2400000", "nonce": 1 },
                        { "address": COINBASE_BOMBORA, "balance": "0x0", "nonce": 0, "exists": true },
                        { "address": format!("{c1:#x}"), "balance": "0x0", "nonce": 1, "code": "0x5f545f5260205ff3" },
                        { "address": format!("{c2:#x}"), "balance": "0x0", "nonce": 1, "code": "0x5f545f5260205ff3" },
                        { "address": format!("{c3:#x}"), "balance": "0x0", "nonce": 1, "code": "0x5f545f5260205ff3" }
                    ],
                    "baseStorage": [
                        { "address": format!("{c1:#x}"), "slot": slot_hex(0), "value": slot_hex(10) },
                        { "address": format!("{c2:#x}"), "slot": slot_hex(0), "value": slot_hex(20) },
                        { "address": format!("{c3:#x}"), "slot": slot_hex(0), "value": slot_hex(30) }
                    ]
                })
                .to_string(),
            )
            .unwrap();

        // Pre-register probe templates for c1, c2, c3!
        let tmpl_ids_raw = eng_bin
            .core
            .register_probe_templates_bin(&encode_register_probe_templates_req(&[
                WireProbeTemplateDef {
                    from: owner_addr,
                    to: c1,
                    value: U256::ZERO,
                    default_gas_limit: 100_000,
                    data: Bytes::from_static(&[0x01]),
                },
                WireProbeTemplateDef {
                    from: owner_addr,
                    to: c2,
                    value: U256::ZERO,
                    default_gas_limit: 100_000,
                    data: Bytes::from_static(&[0x02]),
                },
                WireProbeTemplateDef {
                    from: owner_addr,
                    to: c3,
                    value: U256::ZERO,
                    default_gas_limit: 100_000,
                    data: Bytes::from_static(&[0x03]),
                },
            ]))
            .unwrap();
        let tid1 = u32::from_le_bytes(tmpl_ids_raw[0..4].try_into().unwrap());
        let tid2 = u32::from_le_bytes(tmpl_ids_raw[4..8].try_into().unwrap());
        let tid3 = u32::from_le_bytes(tmpl_ids_raw[8..12].try_into().unwrap());
        assert_eq!((tid1, tid2, tid3), (1, 2, 3));

        let make_tmpl_envelopes = || {
            vec![
                WireEnvelope {
                    id: None,
                    local_overrides: vec![],
                    calls: vec![WireCall::Template {
                        template_id: tid1,
                        value_override: None,
                        gas_limit_override: None,
                        gas_price: None,
                    }],
                },
                WireEnvelope {
                    id: None,
                    local_overrides: vec![],
                    calls: vec![WireCall::Template {
                        template_id: tid2,
                        value_override: None,
                        gas_limit_override: None,
                        gas_price: None,
                    }],
                },
                WireEnvelope {
                    id: None,
                    local_overrides: vec![],
                    calls: vec![WireCall::Template {
                        template_id: tid3,
                        value_override: None,
                        gas_limit_override: None,
                        gas_price: None,
                    }],
                },
            ]
        };

        // Diff before session initialization MUST return `NEED_FULL_FRAME` fail-closed!
        let cold_diff_resp = decode_run_r2_resp(
            &eng_bin
                .core
                .execute_envelopes_bin(&encode_run_r2_req(&WireRunR2Req {
                    flags: R2_FLAG_HAS_SESSION | R2_FLAG_FRAME_DIFF,
                    chain_id: 1,
                    parent_hash: parent_a,
                    target_env: wire_env.clone(),
                    session_id: 1,
                    frame_seq: 1,
                    max_threads: Some(3),
                    deadline_ms_from_now: None,
                    required_code_bundle_ids: vec![],
                    shared_overrides: WireSharedOverrides::Diff(WireFrameDiff {
                        removed_addrs: vec![],
                        removed_slots: vec![],
                        upserted_overrides: vec![],
                    }),
                    envelopes: make_tmpl_envelopes(),
                }))
                .unwrap(),
        )
        .unwrap();
        assert_ne!(cold_diff_resp.flags & R2_RESP_FLAG_NEED_FULL_FRAME, 0);

        // Frame 1 (Full): override c1=100, c2=200 (c3 stays canonical 30). All 3 miss and populate witnesses.
        let f1_resp = decode_run_r2_resp(
            &eng_bin
                .core
                .execute_envelopes_bin(&encode_run_r2_req(&WireRunR2Req {
                    flags: R2_FLAG_HAS_SESSION | R2_FLAG_RESET_SESSION,
                    chain_id: 1,
                    parent_hash: parent_a,
                    target_env: wire_env.clone(),
                    session_id: 1,
                    frame_seq: 1,
                    max_threads: Some(3),
                    deadline_ms_from_now: None,
                    required_code_bundle_ids: vec![],
                    shared_overrides: WireSharedOverrides::Full(vec![
                        WireAccountOverride {
                            address: c1,
                            balance: None,
                            nonce: None,
                            inline_code: None,
                            code_bundle_id: None,
                            state_diff: vec![(U256::ZERO, U256::from(100))],
                        },
                        WireAccountOverride {
                            address: c2,
                            balance: None,
                            nonce: None,
                            inline_code: None,
                            code_bundle_id: None,
                            state_diff: vec![(U256::ZERO, U256::from(200))],
                        },
                    ]),
                    envelopes: make_tmpl_envelopes(),
                }))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(f1_resp.witness_hits, 0);
        assert_eq!(f1_resp.witness_misses, 3);
        assert_eq!(U256::from_be_slice(&f1_resp.outcomes[0].calls[0].return_data), U256::from(100));
        assert_eq!(U256::from_be_slice(&f1_resp.outcomes[1].calls[0].return_data), U256::from(200));
        assert_eq!(U256::from_be_slice(&f1_resp.outcomes[2].calls[0].return_data), U256::from(30));

        // Frame 2 (Incremental Diff): ONLY c1 slot 0 changes 100 -> 111!
        // c2 and c3 MUST hit Tier-1 O(1) `slot_incremental_hits` without re-executing REVM!
        let f2_resp = decode_run_r2_resp(
            &eng_bin
                .core
                .execute_envelopes_bin(&encode_run_r2_req(&WireRunR2Req {
                    flags: R2_FLAG_HAS_SESSION | R2_FLAG_FRAME_DIFF,
                    chain_id: 1,
                    parent_hash: parent_a,
                    target_env: wire_env.clone(),
                    session_id: 1,
                    frame_seq: 2,
                    max_threads: Some(3),
                    deadline_ms_from_now: None,
                    required_code_bundle_ids: vec![],
                    shared_overrides: WireSharedOverrides::Diff(WireFrameDiff {
                        removed_addrs: vec![],
                        removed_slots: vec![],
                        upserted_overrides: vec![WireAccountOverride {
                            address: c1,
                            balance: None,
                            nonce: None,
                            inline_code: None,
                            code_bundle_id: None,
                            state_diff: vec![(U256::ZERO, U256::from(111))],
                        }],
                    }),
                    envelopes: make_tmpl_envelopes(),
                }))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(f2_resp.witness_hits, 2);
        assert_eq!(f2_resp.witness_misses, 1);
        assert_eq!(U256::from_be_slice(&f2_resp.outcomes[0].calls[0].return_data), U256::from(111));
        assert_eq!(U256::from_be_slice(&f2_resp.outcomes[1].calls[0].return_data), U256::from(200));
        assert_eq!(U256::from_be_slice(&f2_resp.outcomes[2].calls[0].return_data), U256::from(30));
        let st2 = parse_stats(&eng_bin);
        assert_eq!(st2["slotIncrementalHits"], 2);
        assert_eq!(st2["slotInvalidations"], 1);

        // Frame 3 (Incremental Diff): remove c2 slot 0 override -> MUST revert to canonical base 20!
        let f3_resp = decode_run_r2_resp(
            &eng_bin
                .core
                .execute_envelopes_bin(&encode_run_r2_req(&WireRunR2Req {
                    flags: R2_FLAG_HAS_SESSION | R2_FLAG_FRAME_DIFF,
                    chain_id: 1,
                    parent_hash: parent_a,
                    target_env: wire_env.clone(),
                    session_id: 1,
                    frame_seq: 3,
                    max_threads: Some(3),
                    deadline_ms_from_now: None,
                    required_code_bundle_ids: vec![],
                    shared_overrides: WireSharedOverrides::Diff(WireFrameDiff {
                        removed_addrs: vec![],
                        removed_slots: vec![(c2, U256::ZERO)],
                        upserted_overrides: vec![],
                    }),
                    envelopes: make_tmpl_envelopes(),
                }))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(f3_resp.witness_hits, 2);
        assert_eq!(f3_resp.witness_misses, 1);
        assert_eq!(U256::from_be_slice(&f3_resp.outcomes[0].calls[0].return_data), U256::from(111));
        assert_eq!(U256::from_be_slice(&f3_resp.outcomes[1].calls[0].return_data), U256::from(20));
        assert_eq!(U256::from_be_slice(&f3_resp.outcomes[2].calls[0].return_data), U256::from(30));

        // Compare Frame 3 bit-for-bit against legacy JSON full-snapshot engine!
        let leg3 = run_r2_sync(
            &eng_leg,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "sharedStateOverrides": [
                    { "address": format!("{c1:#x}"), "stateDiff": [[slot_hex(0), slot_hex(111)]] }
                ],
                "envelopes": [
                    { "id": "e0", "stateOverrides": [], "calls": [{ "from": OWNER, "to": format!("{c1:#x}"), "data": "0x01", "gasLimit": 100_000 }] },
                    { "id": "e1", "stateOverrides": [], "calls": [{ "from": OWNER, "to": format!("{c2:#x}"), "data": "0x02", "gasLimit": 100_000 }] },
                    { "id": "e2", "stateOverrides": [], "calls": [{ "from": OWNER, "to": format!("{c3:#x}"), "data": "0x03", "gasLimit": 100_000 }] }
                ]
            }),
        );
        for i in 0..3 {
            let b = &f3_resp.outcomes[i].calls[0];
            let l = &leg3["outcomes"][i]["calls"][0];
            assert_eq!(if b.status_ok { "0x1" } else { "0x0" }, l["status"]);
            assert_eq!(format!("{:#x}", b.gas_used), l["gasUsed"]);
            assert_eq!(format!("0x{}", hex::encode(b.return_data.as_ref())), l["returnData"]);
        }

        // Frame 4: merge_learned_patch_bin bumps base_version and preserves exactness.
        let patch_bytes = eng_bin
            .core
            .merge_learned_patch_bin(&encode_merge_learned_patch_req(&WireMergeLearnedPatchReq {
                parent_hash: parent_a,
                accounts: vec![],
                storage: vec![(c3, U256::ZERO, U256::from(33))],
                block_hashes: vec![],
            }))
            .unwrap();
        let patch_resp = decode_merge_learned_patch_resp(&patch_bytes).unwrap();
        assert!(!patch_resp.stale_parent);
        assert_eq!(patch_resp.applied_storage, 1);

        let f4_resp = decode_run_r2_resp(
            &eng_bin
                .core
                .execute_envelopes_bin(&encode_run_r2_req(&WireRunR2Req {
                    flags: R2_FLAG_HAS_SESSION | R2_FLAG_FRAME_DIFF,
                    chain_id: 1,
                    parent_hash: parent_a,
                    target_env: wire_env,
                    session_id: 1,
                    frame_seq: 4,
                    max_threads: Some(3),
                    deadline_ms_from_now: None,
                    required_code_bundle_ids: vec![],
                    shared_overrides: WireSharedOverrides::Diff(WireFrameDiff {
                        removed_addrs: vec![],
                        removed_slots: vec![],
                        upserted_overrides: vec![],
                    }),
                    envelopes: make_tmpl_envelopes(),
                }))
                .unwrap(),
        )
        .unwrap();
        // c3 changed in canonical base_cache -> MUST see 33 (NOT stale 30)!
        assert_eq!(U256::from_be_slice(&f4_resp.outcomes[2].calls[0].return_data), U256::from(33));
    }

    #[test]
    fn phase1_binary_r3a_template_and_hoisted_prebalance_parity_with_legacy() {
        use crate::wire_codec::*;

        let eng_bin = InProcessRevmEngine::new(Some(3), Some(256));
        let eng_leg = InProcessRevmEngine::new(Some(3), Some(256));

        // Executor contract: reads uint256 at calldata[4..36] (= amount), adds (amount / 10) to slot 0
        // (representing profit token balance of executor), and returns new slot 0!
        // PUSH1 4 CALLDATALOAD PUSH1 10 SWAP1 DIV PUSH0 SLOAD ADD DUP1 PUSH0 SSTORE PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
        let exec_code_hex = "0x600435600a90045f5401805f555f5260205ff3";
        let exec_code = hex::decode(&exec_code_hex[2..]).unwrap();
        let owner_addr = parse_address(OWNER).unwrap();
        let cb_addr = parse_address(COINBASE_BOMBORA).unwrap();
        let exec_addr = parse_address(TARGET).unwrap();
        let parent_a = parse_b256(PARENT_A).unwrap();
        let wire_env = WireTargetEnv {
            number: 26_676_200,
            timestamp: 1_797_825_182,
            gas_limit: 36_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: cb_addr,
            prevrandao: Some(B256::repeat_byte(0x11)),
            excess_blob_gas: 0,
        };

        let base_json = json!({
            "chainId": 1,
            "parentHash": PARENT_A,
            "targetEnv": base_env_json(COINBASE_BOMBORA),
            "baseAccounts": [
                { "address": OWNER, "balance": "0x21e19e0c9bab2400000", "nonce": 1 },
                { "address": COINBASE_BOMBORA, "balance": "0x0", "nonce": 0, "exists": true },
                { "address": TARGET, "balance": "0x0", "nonce": 1, "code": exec_code_hex }
            ],
            "baseStorage": [
                { "address": TARGET, "slot": slot_hex(0), "value": slot_hex(500) }
            ]
        })
        .to_string();
        eng_leg.apply_base_block(base_json.clone()).unwrap();
        eng_bin.apply_base_block(base_json).unwrap();

        let mut tmpl = vec![0xaa, 0xbb, 0xcc, 0xdd];
        tmpl.extend_from_slice(&[0u8; 32]);
        let tmpl_hex = format!("0x{}", hex::encode(&tmpl));

        let tid_raw = eng_bin
            .core
            .register_r3a_templates_bin(&encode_register_r3a_templates_req(&[WireR3aTemplateDef {
                patch_offsets16: vec![],
                patch_offsets32: vec![4],
                template_calldata: tmpl,
            }]))
            .unwrap();
        let tid = u32::from_le_bytes(tid_raw[0..4].try_into().unwrap());
        assert_eq!(tid, 1);

        let amounts = vec![U256::from(100u64), U256::from(500u64), U256::from(1000u64), U256::from(2500u64)];
        let bin_resp = decode_run_r3a_resp(
            &eng_bin
                .core
                .execute_r3a_batch_bin(&encode_run_r3a_req(&WireRunR3aReq {
                    flags: R3A_FLAG_HAS_SESSION | R3A_FLAG_RESET_SESSION,
                    chain_id: 1,
                    parent_hash: parent_a,
                    target_env: wire_env,
                    session_id: 2,
                    frame_seq: 1,
                    max_threads: Some(3),
                    deadline_ms_from_now: None,
                    required_code_bundle_ids: vec![],
                    shared_overrides: WireSharedOverrides::Full(vec![]),
                    cycles: vec![WireR3aCycleInput {
                        id: "c0".to_string(),
                        profit_token: exec_addr,
                        executor: exec_addr,
                        owner: owner_addr,
                        pre_balance_slot: Some(U256::ZERO),
                        gas_limit: 500_000,
                        gas_price: None,
                        value: U256::ZERO,
                        local_overrides: vec![],
                        body: WireR3aCycleBody::TemplateId {
                            template_id: tid,
                            amounts: amounts.clone(),
                        },
                    }],
                }))
                .unwrap(),
        )
        .unwrap();

        let leg_resp = run_r3a_sync(
            &eng_leg,
            json!({
                "parentHash": PARENT_A,
                "targetEnv": base_env_json(COINBASE_BOMBORA),
                "cycles": [{
                    "id": "c0",
                    "profitToken": TARGET,
                    "executor": TARGET,
                    "owner": OWNER,
                    "preBalanceSlot": slot_hex(0),
                    "gasLimit": 500_000,
                    "templateCalldataHex": tmpl_hex,
                    "patchOffsets32": [4],
                    "amountsHex": amounts.iter().map(|a| format!("{a:#x}")).collect::<Vec<_>>()
                }]
            }),
        );

        assert_eq!(bin_resp.cycles.len(), 1);
        assert!(bin_resp.cycles[0].ok);
        for i in 0..amounts.len() {
            let bt = &bin_resp.cycles[0].trials[i];
            let lt = &leg_resp["cycles"][0]["trials"][i];
            let ex = bt.exec.as_ref().unwrap();
            assert!(bt.ok);
            assert_eq!(ex.pre_balance, U256::from(500));
            assert_eq!(ex.gross_profit_abs, amounts[i] / U256::from(10));
            assert_eq!(format!("{:#x}", ex.gas_used), lt["gasUsed"]);
            assert_eq!(
                format!("{:#x}", ex.pre_refund_inner_gas_used.unwrap()),
                lt["preRefundInnerGasUsed"]
            );
            assert_eq!(format!("{:#x}", ex.pre_balance), lt["preBalance"]);
            assert_eq!(format!("{:#x}", ex.post_balance), lt["postBalance"]);
            assert_eq!(
                format_signed_profit_parts(ex.gross_profit_negative, ex.gross_profit_abs),
                lt["grossProfit"]
            );
            assert_eq!(
                format!("0x{}", hex::encode(ex.return_data.as_ref())),
                lt["returnData"]
            );
        }
        let _ = exec_code;
    }

    #[test]
    fn probe_witness_lru_entry_id_prevents_concurrent_and_shift_aliasing() {
        let parent = parse_b256(PARENT_A).unwrap();
        let target_addr = parse_address(TARGET).unwrap();
        let coinbase_a = parse_address(COINBASE_BOMBORA).unwrap();
        let coinbase_b = parse_address(COINBASE_TITAN).unwrap();
        let key = WitnessKey {
            parent_hash: parent,
            probe_calls_hash: B256::repeat_byte(0x42),
        };
        let mk_entry = |ret: u8, beneficiary: Address, env_mask: u8, sload_val: u64| ProbeWitnessEntry {
            entry_id: 0,
            sloads: vec![(target_addr, U256::ZERO, U256::from(sload_val))],
            accounts: vec![],
            block_hashes: vec![],
            env_mask,
            env_values: RecordedEnvValues {
                spec: SpecId::OSAKA,
                beneficiary,
                timestamp: U256::from(1_777_000_000u64),
                number: U256::from(26_685_000u64),
                prevrandao: Some(B256::ZERO),
                gas_limit: 30_000_000,
                basefee: 1_000_000_000,
                blob_excess_gas_and_price: Some(BlobExcessGasAndPrice::new(0, 3_338_477)),
            },
            outcome: WireEnvelopeOutcome {
                id: None,
                ok: true,
                timed_out: false,
                miss: None,
                evm_error: None,
                calls: vec![WireCallOutcome {
                    status_ok: true,
                    gas_used: 25_000,
                    pre_refund_inner_gas_used: None,
                    return_data: Bytes::from(vec![ret]),
                    error: None,
                }],
            },
        };

        let mut base = StreamBaseCache::default();
        base.accounts.insert(
            coinbase_a,
            Some(AccountInfo {
                balance: U256::from(1),
                nonce: 0,
                code_hash: KECCAK_EMPTY,
                code: None,
                ..AccountInfo::default()
            }),
        );
        base.accounts.insert(
            coinbase_b,
            Some(AccountInfo {
                balance: U256::from(1),
                nonce: 0,
                code_hash: KECCAK_EMPTY,
                code: None,
                ..AccountInfo::default()
            }),
        );
        base.accounts.insert(
            target_addr,
            Some(AccountInfo {
                balance: U256::ZERO,
                nonce: 1,
                code_hash: KECCAK_EMPTY,
                code: None,
                ..AccountInfo::default()
            }),
        );
        base.storage.insert((target_addr, U256::ZERO), U256::from(100));
        let base_arc = Arc::new(base);
        let overlay_100 = OverlayStreamDb::new(Arc::clone(&base_arc), &[]).unwrap();

        let (block_env_a, profile) = build_stream_block_env(&StreamTargetEnv {
            number: 26_685_000,
            timestamp: 1_777_000_000,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: COINBASE_BOMBORA.to_string(),
            prevrandao: Some(format!("{:#x}", B256::ZERO)),
            excess_blob_gas: 0,
        })
        .unwrap();

        // Case A: Concurrent cross-stream Miss replaces pure entry while Bombora queued Hit with old entry_id.
        let mut lru = ProbeWitnessLru::new(64);
        lru.clear_for_block(parent);
        lru.advance_session_delta(1, parent, 1, 1, false, &[], &[]);
        let id_100 = lru
            .insert(key.clone(), mk_entry(0x11, coinbase_a, 0, 100))
            .unwrap();
        // Concurrent stateless stream overwrites `key` with new state V_999 (pure -> replaces variants[0]).
        let id_999 = lru
            .insert(key.clone(), mk_entry(0x99, coinbase_b, 0, 999))
            .unwrap();
        assert_ne!(id_100, id_999);
        // Bombora now commits its stale `Hit { entry_id: id_100 }`: MUST NOT alias `id_999` into session_clean!
        lru.commit_batch(
            Some((1, parent, 1, 1)),
            vec![WitnessBatchUpdate::Hit {
                key: key.clone(),
                entry_id: id_100,
                local_overrides_hash: B256::ZERO,
                was_clean_hit: false,
            }],
        );
        let lookup = lru.lookup_read_only(
            &key,
            Some(SessionLookupCtx {
                session_id: 1,
                parent_hash: parent,
                base_version: 1,
                epoch: 1,
                local_overrides_hash: B256::ZERO,
            }),
            &overlay_100,
            &block_env_a,
            profile,
            &[],
        );
        assert!(
            matches!(lookup, WitnessReadLookup::Miss { .. }),
            "stale entry_id must never alias replacement variant in Tier-1 clean_keys"
        );

        // Case B: Sequential variant prepend when variants.len() == 1 < 2 must NOT shift Tier-1 onto wrong variant.
        lru.clear_for_block(parent);
        lru.advance_session_delta(2, parent, 1, 1, false, &[], &[]);
        let id_v0 = lru
            .insert(key.clone(), mk_entry(0xaa, coinbase_a, ENV_BIT_COINBASE, 100))
            .unwrap();
        lru.commit_batch(
            Some((2, parent, 1, 1)),
            vec![WitnessBatchUpdate::Hit {
                key: key.clone(),
                entry_id: id_v0,
                local_overrides_hash: B256::ZERO,
                was_clean_hit: false,
            }],
        );
        // Second variant prepends at index 0 with `old_variants` empty (shifting V0 to index 1).
        let _id_v1 = lru
            .insert(key.clone(), mk_entry(0xbb, coinbase_b, ENV_BIT_COINBASE, 999))
            .unwrap();
        // Lookup for coinbase_a must return V0 (0xaa), NEVER V1 (0xbb)!
        let res_a = lru.lookup_read_only(
            &key,
            Some(SessionLookupCtx {
                session_id: 2,
                parent_hash: parent,
                base_version: 1,
                epoch: 1,
                local_overrides_hash: B256::ZERO,
            }),
            &overlay_100,
            &block_env_a,
            profile,
            &[],
        );
        match res_a {
            WitnessReadLookup::VerifiedHit { outcome, entry_id }
            | WitnessReadLookup::CleanHit { outcome, entry_id } => {
                assert_eq!(entry_id, id_v0);
                assert_eq!(outcome.calls[0].return_data.as_ref(), &[0xaa]);
            }
            WitnessReadLookup::Miss { .. } => panic!("expected V0 hit"),
        }
    }

    #[test]
    fn probe_template_single_call_hash_distinguishes_value_override() {
        let tmpl = RegisteredProbeTemplate {
            from: parse_address(OWNER).unwrap(),
            to: parse_address(TARGET).unwrap(),
            value: U256::ZERO,
            default_gas_limit: 200_000,
            data: Bytes::from_static(&[0x12, 0x34, 0x56, 0x78]),
            cached_single_hash: RwLock::new(None),
        };
        let c0 = ParsedCall {
            from: tmpl.from,
            to: tmpl.to,
            data: tmpl.data.clone(),
            value: U256::ZERO,
            gas_limit: 200_000,
            gas_price: 1_000_000_000,
        };
        let c1 = ParsedCall {
            value: U256::from(1_000_000_000_000_000u64),
            ..c0.clone()
        };
        let h0 = tmpl.single_call_hash(MAINNET_CHAIN_ID, &c0);
        let h1 = tmpl.single_call_hash(MAINNET_CHAIN_ID, &c1);
        assert_ne!(h0, h1, "different value_override must produce distinct probe_calls_hash");
        assert_eq!(h0, compute_probe_calls_hash(MAINNET_CHAIN_ID, std::slice::from_ref(&c0)));
        assert_eq!(h1, compute_probe_calls_hash(MAINNET_CHAIN_ID, std::slice::from_ref(&c1)));
    }
}
