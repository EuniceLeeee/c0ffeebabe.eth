use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::rc::Rc;
use std::str::FromStr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Error, Result, Task};
use napi_derive::napi;
use revm::bytecode::Bytecode;
use revm::context::result::{EVMError, ExecutionResult};
use revm::context::{BlockEnv, TxEnv};
use revm::context_interface::block::BlobExcessGasAndPrice;
use revm::database::{CacheDB, Database, DatabaseRef};
use revm::interpreter::interpreter_types::Jumps;
use revm::interpreter::{Interpreter, InterpreterTypes};
use revm::primitives::hardfork::SpecId;
use revm::primitives::{keccak256, Address, Bytes, B256, KECCAK_EMPTY, U256};
use revm::state::AccountInfo;
use revm::{Context, DatabaseCommit, ExecuteEvm, MainBuilder, MainContext};
use revm_inspector::{InspectEvm, Inspector};
use serde::{Deserialize, Serialize};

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

fn err_msg(msg: impl Into<String>) -> Error {
    Error::from_reason(msg.into())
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
    fn execute_parallel<T, F>(&self, count: usize, max_workers: usize, f: Arc<F>) -> Vec<T>
    where
        T: Send + 'static,
        F: Fn(usize) -> T + Send + Sync + 'static,
    {
        if count == 0 {
            return Vec::new();
        }
        let workers = count.min(max_workers.max(1)).min(self.max_threads).max(1);
        let slots: Arc<Vec<Mutex<Option<T>>>> = Arc::new(
            (0..count)
                .map(|_| Mutex::new(None))
                .collect(),
        );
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

        {
            let (lock, cv) = &*self.shared;
            let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
            for _ in 0..workers {
                let f = Arc::clone(&f);
                let slots = Arc::clone(&slots);
                let next_idx = Arc::clone(&next_idx);
                let latch = Arc::clone(&latch);
                guard.jobs.push_back(Box::new(move || {
                    let _guard = LatchGuard(latch);
                    loop {
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        if idx >= count {
                            break;
                        }
                        let val = f(idx);
                        *slots[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(val);
                    }
                }));
            }
            if workers == 1 {
                cv.notify_one();
            } else {
                cv.notify_all();
            }
        }

        {
            let (lock, cv) = &*latch;
            let mut rem = lock.lock().unwrap_or_else(|e| e.into_inner());
            while *rem > 0 {
                rem = cv.wait(rem).unwrap_or_else(|e| e.into_inner());
            }
        }

        let mut out = Vec::with_capacity(count);
        for slot in slots.iter() {
            let item = slot
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
                .expect("inproc-revm compute task missing output slot");
            out.push(item);
        }
        out
    }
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
    fn kind(&self) -> &'static str {
        match self {
            Self::AccountMiss(_) => "account",
            Self::CodeMiss(_) => "code",
            Self::StorageMiss(_, _) => "storage",
            Self::BlockHashMiss(_) => "block_hash",
        }
    }

    fn address(&self) -> Option<String> {
        match self {
            Self::AccountMiss(a) | Self::StorageMiss(a, _) => Some(format!("{a:#x}")),
            _ => None,
        }
    }

    fn slot(&self) -> Option<String> {
        match self {
            Self::StorageMiss(_, s) => Some(format!("{s:#066x}")),
            _ => None,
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

struct TrackingStreamDb<'a> {
    overlay: &'a OverlayStreamDb,
    beneficiary: Address,
    in_evm_exec: Rc<Cell<bool>>,
    recorded: RefCell<RecordedReads>,
}

impl<'a> TrackingStreamDb<'a> {
    fn new(overlay: &'a OverlayStreamDb, beneficiary: Address, in_evm_exec: Rc<Cell<bool>>) -> Self {
        Self {
            overlay,
            beneficiary,
            in_evm_exec,
            recorded: RefCell::new(RecordedReads::default()),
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
    sloads: Vec<(Address, U256, U256)>,
    accounts: Vec<(Address, Option<(U256, u64, B256)>)>,
    block_hashes: Vec<(u64, B256)>,
    env_mask: u8,
    env_values: RecordedEnvValues,
    outcome: StreamEnvelopeOutcome,
}

enum WitnessCheckResult {
    Hit,
    EnvMismatch,
    StateMismatch,
}

impl ProbeWitnessEntry {
    fn verify(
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

struct ProbeWitnessLru {
    max_entries: usize,
    seq: u64,
    parent_hash: Option<B256>,
    map: HashMap<WitnessKey, (u64, Vec<ProbeWitnessEntry>)>,
    order: BTreeMap<u64, WitnessKey>,
    witness_hits: u64,
    witness_misses: u64,
    witness_evictions: u64,
    env_mismatches: u64,
}

impl ProbeWitnessLru {
    fn new(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.min(HARD_MAX_WITNESS_ENTRIES),
            seq: 0,
            parent_hash: None,
            map: HashMap::new(),
            order: BTreeMap::new(),
            witness_hits: 0,
            witness_misses: 0,
            witness_evictions: 0,
            env_mismatches: 0,
        }
    }

    fn clear_for_block(&mut self, parent_hash: B256) {
        self.parent_hash = Some(parent_hash);
        self.map.clear();
        self.order.clear();
    }

    fn next_seq(&mut self) -> u64 {
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    fn lookup_verified(
        &mut self,
        key: &WitnessKey,
        overlay: &OverlayStreamDb,
        block_env: &BlockEnv,
        profile: MainnetProfile,
        calls: &[ParsedCall],
    ) -> Option<StreamEnvelopeOutcome> {
        if self.max_entries == 0 {
            self.witness_misses += 1;
            return None;
        }
        let mut saw_env_mismatch = false;
        let matched = match self.map.get(key) {
            None => {
                self.witness_misses += 1;
                return None;
            }
            Some((_, variants)) => {
                let mut hit: Option<StreamEnvelopeOutcome> = None;
                for entry in variants {
                    match entry.verify(overlay, block_env, profile, calls) {
                        WitnessCheckResult::Hit => {
                            hit = Some(entry.outcome.clone());
                            break;
                        }
                        WitnessCheckResult::EnvMismatch => {
                            saw_env_mismatch = true;
                        }
                        WitnessCheckResult::StateMismatch => {}
                    }
                }
                hit
            }
        };
        if let Some(outcome) = matched {
            let new_seq = self.next_seq();
            if let Some((old_seq, _)) = self.map.get_mut(key) {
                self.order.remove(old_seq);
                *old_seq = new_seq;
                self.order.insert(new_seq, key.clone());
                self.witness_hits += 1;
                return Some(outcome);
            }
            self.witness_misses += 1;
            return None;
        }
        if saw_env_mismatch {
            self.env_mismatches += 1;
        }
        self.witness_misses += 1;
        None
    }

    fn insert(&mut self, key: WitnessKey, entry: ProbeWitnessEntry) {
        if self.max_entries == 0 {
            return;
        }
        // Only retain entries belonging to the currently active parentHash.
        if self.parent_hash != Some(key.parent_hash) {
            return;
        }
        let new_seq = self.next_seq();
        if let Some((old_seq, variants)) = self.map.get_mut(&key) {
            self.order.remove(old_seq);
            *old_seq = new_seq;
            let is_pure = (entry.env_mask & ENV_BIT_COINBASE) == 0
                && variants.iter().all(|v| (v.env_mask & ENV_BIT_COINBASE) == 0);
            if is_pure {
                variants.clear();
                variants.push(entry);
            } else if let Some(pos) = variants
                .iter()
                .position(|v| v.env_values.beneficiary == entry.env_values.beneficiary)
            {
                variants.remove(pos);
                variants.insert(0, entry);
            } else {
                if variants.len() >= MAX_WITNESS_VARIANTS_PER_KEY {
                    variants.pop();
                }
                variants.insert(0, entry);
            }
            self.order.insert(new_seq, key);
            return;
        }
        while self.map.len() >= self.max_entries {
            if let Some((_, oldest_key)) = self.order.pop_first() {
                if self.map.remove(&oldest_key).is_some() {
                    self.witness_evictions += 1;
                }
            } else {
                break;
            }
        }
        self.order.insert(new_seq, key.clone());
        self.map.insert(key, (new_seq, vec![entry]));
    }

    fn stats_snapshot(&self) -> WitnessStatsResponse {
        WitnessStatsResponse {
            witness_hits: self.witness_hits,
            witness_misses: self.witness_misses,
            witness_entries: self.map.len() as u64,
            witness_evictions: self.witness_evictions,
            env_mismatches: self.env_mismatches,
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
    parent_hash: Option<String>,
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
        parsed.push(ParsedEnvelope {
            id: env.id.clone().unwrap_or_else(|| format!("env-{idx}")),
            probe_calls_hash,
            overrides: local_overrides,
            calls,
        });
    }

    let mut missing: Vec<String> = missing_bundles.into_iter().collect();
    missing.sort();
    Ok((shared_parsed, parsed, missing))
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
// Envelope Execution with ProbeWitness Cross-Stream LRU Cache
// ---------------------------------------------------------------------------

fn run_envelope_with_witness(
    base: &Arc<StreamBaseCache>,
    shared_overlay: Option<&Arc<OverlayStreamDb>>,
    shared_fallback: &[ParsedOverride],
    witness_cache: &Arc<Mutex<ProbeWitnessLru>>,
    parent_hash: B256,
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    env: &ParsedEnvelope,
    deadline: Option<Instant>,
) -> (StreamEnvelopeOutcome, bool /* witness_hit */) {
    if deadline.is_some_and(|d| Instant::now() >= d) {
        return (
            StreamEnvelopeOutcome {
                id: env.id.clone(),
                ok: false,
                timed_out: Some(true),
                cache_miss: None,
                miss_kind: None,
                miss_address: None,
                miss_slot: None,
                evm_error: None,
                calls: Vec::new(),
            },
            false,
        );
    }

    let overlay =
        match build_envelope_overlay(base, shared_overlay, shared_fallback, &env.overrides) {
            Ok(ov) => ov,
            Err(miss) => {
            return (
                StreamEnvelopeOutcome {
                    id: env.id.clone(),
                    ok: false,
                    timed_out: None,
                    cache_miss: Some(miss.to_string()),
                    miss_kind: Some(miss.kind().to_string()),
                    miss_address: miss.address(),
                    miss_slot: miss.slot(),
                    evm_error: None,
                    calls: Vec::new(),
                },
                false,
            );
        }
    };

    let witness_key = WitnessKey {
        parent_hash,
        probe_calls_hash: env.probe_calls_hash,
    };

    // Fast path (~0.02ms): verify ProbeWitness under brief lock (zero EVM invocation on hit).
    {
        let mut guard = witness_cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut cached) =
            guard.lookup_verified(&witness_key, &overlay, block_env, profile, &env.calls)
        {
            cached.id = env.id.clone();
            return (cached, true);
        }
    }

    // Witness miss: execute envelope in revm with TrackingStreamDb + ProbeWitnessInspector.
    let in_evm_exec = Rc::new(Cell::new(true));
    let tracking = TrackingStreamDb::new(&overlay, block_env.beneficiary, Rc::clone(&in_evm_exec));
    let mut db = CacheDB::new(tracking);
    let mut inspector = ProbeWitnessInspector::new(Rc::clone(&in_evm_exec));

    let mut outcomes = Vec::with_capacity(env.calls.len());
    let mut any_call_has_tip = false;

    for call in &env.calls {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            return (
                StreamEnvelopeOutcome {
                    id: env.id.clone(),
                    ok: false,
                    timed_out: Some(true),
                    cache_miss: None,
                    miss_kind: None,
                    miss_address: None,
                    miss_slot: None,
                    evm_error: None,
                    calls: outcomes,
                },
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
                    ExecutionResult::Success { output, .. } => StreamCallOutcome {
                        status: "0x1".to_string(),
                        gas_used: format!("{gas_used:#x}"),
                        pre_refund_inner_gas_used: None,
                        return_data: format!("0x{}", hex::encode(output.data().as_ref())),
                        error: None,
                    },
                    ExecutionResult::Revert { output, .. } => StreamCallOutcome {
                        status: "0x0".to_string(),
                        gas_used: format!("{gas_used:#x}"),
                        pre_refund_inner_gas_used: None,
                        return_data: format!("0x{}", hex::encode(output.as_ref())),
                        error: Some("revert".to_string()),
                    },
                    ExecutionResult::Halt { reason, .. } => StreamCallOutcome {
                        status: "0x0".to_string(),
                        gas_used: format!("{gas_used:#x}"),
                        pre_refund_inner_gas_used: None,
                        return_data: "0x".to_string(),
                        error: Some(format!("halt: {reason:?}")),
                    },
                };
                db.commit(res_and_state.state);
                if env.calls.len() > 1 {
                    if call.gas_price == u128::from(block_env.basefee)
                        && !db.db.recorded.borrow().exec_touched_beneficiary
                    {
                        // Post-exec `reward_beneficiary` (with 0 tip) loads `beneficiary` into
                        // `CacheDB::cache.accounts` while `in_evm_exec == false`. Evict it so any
                        // subsequent call reading `beneficiary` goes through `TrackingStreamDb`
                        // with `in_evm_exec == true` and records both `exec_touched_beneficiary`
                        // and `witness.accounts`.
                        db.cache.accounts.remove(&block_env.beneficiary);
                    } else if call.gas_price > u128::from(block_env.basefee) {
                        // Multi-call non-zero tip credits `beneficiary` before Call 1+; record its
                        // pre-envelope account snapshot so same-coinbase `stateOverrides` cannot
                        // poison the witness cache.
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
                return (
                    StreamEnvelopeOutcome {
                        id: env.id.clone(),
                        ok: false,
                        timed_out: None,
                        cache_miss: Some(miss.to_string()),
                        miss_kind: Some(miss.kind().to_string()),
                        miss_address: miss.address(),
                        miss_slot: miss.slot(),
                        evm_error: None,
                        calls: outcomes,
                    },
                    false,
                );
            }
            Err(err) => {
                // Do not cache EVM/tx validation errors.
                return (
                    StreamEnvelopeOutcome {
                        id: env.id.clone(),
                        ok: false,
                        timed_out: None,
                        cache_miss: None,
                        miss_kind: None,
                        miss_address: None,
                        miss_slot: None,
                        evm_error: Some(format!("evm-error: {err}")),
                        calls: outcomes,
                    },
                    false,
                );
            }
        }
    }

    let final_outcome = StreamEnvelopeOutcome {
        id: env.id.clone(),
        ok: true,
        timed_out: None,
        cache_miss: None,
        miss_kind: None,
        miss_address: None,
        miss_slot: None,
        evm_error: None,
        calls: outcomes,
    };

    // Build and insert complete ProbeWitness into bounded LRU.
    let recorded = db.db.recorded.into_inner();
    let mut env_mask = inspector.env_mask;
    if recorded.exec_touched_beneficiary {
        env_mask |= ENV_BIT_COINBASE;
    }
    if !recorded.block_hashes.is_empty() {
        env_mask |= ENV_BIT_BLOCKHASH;
    }
    // In multi-call envelopes with non-zero priority tip, Call 0 credits coinbase which
    // depends on both coinbase and basefee.
    if env.calls.len() > 1 && any_call_has_tip {
        env_mask |= ENV_BIT_COINBASE | ENV_BIT_BASEFEE;
    }

    let entry = ProbeWitnessEntry {
        sloads: recorded
            .sloads
            .into_iter()
            .map(|((a, s), v)| (a, s, v))
            .collect(),
        accounts: recorded.accounts.into_iter().collect(),
        block_hashes: recorded.block_hashes.into_iter().collect(),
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
    {
        let mut guard = witness_cache.lock().unwrap_or_else(|e| e.into_inner());
        guard.insert(witness_key, entry);
    }

    (final_outcome, false)
}

/// Direct zero-witness envelope execution (`skipWitness == true`):
/// bypasses `ProbeWitnessLru`, `TrackingStreamDb`, and `ProbeWitnessInspector` completely
/// (zero witness evictions, zero per-opcode inspector overhead) while running directly on
/// `CacheDB<OverlayStreamDb>` and reporting `pre_refund_inner_gas_used` alongside `gas_used`.
fn run_envelope_direct(
    base: &Arc<StreamBaseCache>,
    shared_overlay: Option<&Arc<OverlayStreamDb>>,
    shared_fallback: &[ParsedOverride],
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    env: &ParsedEnvelope,
    deadline: Option<Instant>,
) -> StreamEnvelopeOutcome {
    if deadline.is_some_and(|d| Instant::now() >= d) {
        return StreamEnvelopeOutcome {
            id: env.id.clone(),
            ok: false,
            timed_out: Some(true),
            cache_miss: None,
            miss_kind: None,
            miss_address: None,
            miss_slot: None,
            evm_error: None,
            calls: Vec::new(),
        };
    }

    let overlay =
        match build_envelope_overlay(base, shared_overlay, shared_fallback, &env.overrides) {
            Ok(ov) => ov,
            Err(miss) => {
            return StreamEnvelopeOutcome {
                id: env.id.clone(),
                ok: false,
                timed_out: None,
                cache_miss: Some(miss.to_string()),
                miss_kind: Some(miss.kind().to_string()),
                miss_address: miss.address(),
                miss_slot: miss.slot(),
                evm_error: None,
                calls: Vec::new(),
            };
        }
    };

    let mut db = CacheDB::new(overlay);
    let mut outcomes = Vec::with_capacity(env.calls.len());

    for call in &env.calls {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            return StreamEnvelopeOutcome {
                id: env.id.clone(),
                ok: false,
                timed_out: Some(true),
                cache_miss: None,
                miss_kind: None,
                miss_address: None,
                miss_slot: None,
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
                    ExecutionResult::Success { output, .. } => StreamCallOutcome {
                        status: "0x1".to_string(),
                        gas_used: format!("{gas_used:#x}"),
                        pre_refund_inner_gas_used: Some(format!("{pre_refund_inner:#x}")),
                        return_data: format!("0x{}", hex::encode(output.data().as_ref())),
                        error: None,
                    },
                    ExecutionResult::Revert { output, .. } => StreamCallOutcome {
                        status: "0x0".to_string(),
                        gas_used: format!("{gas_used:#x}"),
                        pre_refund_inner_gas_used: Some(format!("{pre_refund_inner:#x}")),
                        return_data: format!("0x{}", hex::encode(output.as_ref())),
                        error: Some("revert".to_string()),
                    },
                    ExecutionResult::Halt { reason, .. } => StreamCallOutcome {
                        status: "0x0".to_string(),
                        gas_used: format!("{gas_used:#x}"),
                        pre_refund_inner_gas_used: Some(format!("{pre_refund_inner:#x}")),
                        return_data: "0x".to_string(),
                        error: Some(format!("halt: {reason:?}")),
                    },
                };
                db.commit(res_and_state.state);
                outcomes.push(outcome);
            }
            Err(EVMError::Database(miss)) => {
                return StreamEnvelopeOutcome {
                    id: env.id.clone(),
                    ok: false,
                    timed_out: None,
                    cache_miss: Some(miss.to_string()),
                    miss_kind: Some(miss.kind().to_string()),
                    miss_address: miss.address(),
                    miss_slot: miss.slot(),
                    evm_error: None,
                    calls: outcomes,
                };
            }
            Err(err) => {
                return StreamEnvelopeOutcome {
                    id: env.id.clone(),
                    ok: false,
                    timed_out: None,
                    cache_miss: None,
                    miss_kind: None,
                    miss_address: None,
                    miss_slot: None,
                    evm_error: Some(format!("evm-error: {err}")),
                    calls: outcomes,
                };
            }
        }
    }

    StreamEnvelopeOutcome {
        id: env.id.clone(),
        ok: true,
        timed_out: None,
        cache_miss: None,
        miss_kind: None,
        miss_address: None,
        miss_slot: None,
        evm_error: None,
        calls: outcomes,
    }
}

// ---------------------------------------------------------------------------
// R3a Trial Execution (In-Memory Amount Patching + Strict Fail-Closed)
// ---------------------------------------------------------------------------

struct PreparedR3aTrial {
    cycle_idx: usize,
    trial_idx: usize,
    amount_hex: String,
    profit_token: Address,
    executor: Address,
    owner: Address,
    pre_balance_slot: Option<U256>,
    calldata: Bytes,
    value: U256,
    gas_limit: u64,
    gas_price: u128,
}

fn format_signed_profit(post: U256, pre: U256) -> String {
    if post >= pre {
        format!("{:#x}", post - pre)
    } else {
        // Decimal negative string so JavaScript `BigInt(grossProfit)` parses cleanly without throwing!
        format!("-{}", pre - post)
    }
}

fn read_profit_token_balance(
    db: &mut CacheDB<OverlayStreamDb>,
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

fn r3a_miss_outcome(amount_hex: String, miss: StreamDbError) -> R3aTrialOutcome {
    R3aTrialOutcome {
        amount_hex,
        ok: false,
        timed_out: None,
        cache_miss: Some(miss.to_string()),
        miss_kind: Some(miss.kind().to_string()),
        miss_address: miss.address(),
        miss_slot: miss.slot(),
        evm_error: None,
        status: None,
        gas_used: None,
        pre_refund_inner_gas_used: None,
        pre_balance: None,
        post_balance: None,
        gross_profit: None,
        return_data: None,
        error: None,
    }
}

fn r3a_evm_error_outcome(amount_hex: String, msg: String) -> R3aTrialOutcome {
    R3aTrialOutcome {
        amount_hex,
        ok: false,
        timed_out: None,
        cache_miss: None,
        miss_kind: None,
        miss_address: None,
        miss_slot: None,
        evm_error: Some(msg),
        status: None,
        gas_used: None,
        pre_refund_inner_gas_used: None,
        pre_balance: None,
        post_balance: None,
        gross_profit: None,
        return_data: None,
        error: None,
    }
}

fn run_single_r3a_trial(
    base: &Arc<StreamBaseCache>,
    cycle_overrides: &[ParsedOverride],
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    trial: &PreparedR3aTrial,
    deadline: Option<Instant>,
) -> R3aTrialOutcome {
    if deadline.is_some_and(|d| Instant::now() >= d) {
        return R3aTrialOutcome {
            amount_hex: trial.amount_hex.clone(),
            ok: false,
            timed_out: Some(true),
            cache_miss: None,
            miss_kind: None,
            miss_address: None,
            miss_slot: None,
            evm_error: None,
            status: None,
            gas_used: None,
            pre_refund_inner_gas_used: None,
            pre_balance: None,
            post_balance: None,
            gross_profit: None,
            return_data: None,
            error: None,
        };
    }

    let overlay = match OverlayStreamDb::new(Arc::clone(base), cycle_overrides) {
        Ok(ov) => ov,
        Err(miss) => return r3a_miss_outcome(trial.amount_hex.clone(), miss),
    };
    let mut db = CacheDB::new(overlay);

    // 1. Read pre-execution profit token balance (strictly fail-closed on cache miss).
    let pre_balance = match read_profit_token_balance(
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
        Err(Ok(miss)) => return r3a_miss_outcome(trial.amount_hex.clone(), miss),
        Err(Err(msg)) => return r3a_evm_error_outcome(trial.amount_hex.clone(), msg),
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

    match evm.transact(tx) {
        Ok(res_and_state) => {
            let gas_used = res_and_state.result.tx_gas_used();
            let pre_refund_inner = res_and_state
                .result
                .gas()
                .total_gas_spent()
                .saturating_sub(intrinsic_gas);

            match &res_and_state.result {
                ExecutionResult::Success { output, .. } => {
                    let ret_hex = format!("0x{}", hex::encode(output.data().as_ref()));
                    db.commit(res_and_state.state);
                    let post_balance = match read_profit_token_balance(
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
                        Err(Ok(miss)) => return r3a_miss_outcome(trial.amount_hex.clone(), miss),
                        Err(Err(msg)) => {
                            return r3a_evm_error_outcome(trial.amount_hex.clone(), msg)
                        }
                    };
                    let gross_profit = format_signed_profit(post_balance, pre_balance);
                    R3aTrialOutcome {
                        amount_hex: trial.amount_hex.clone(),
                        ok: true,
                        timed_out: None,
                        cache_miss: None,
                        miss_kind: None,
                        miss_address: None,
                        miss_slot: None,
                        evm_error: None,
                        status: Some("0x1".to_string()),
                        gas_used: Some(format!("{gas_used:#x}")),
                        pre_refund_inner_gas_used: Some(format!("{pre_refund_inner:#x}")),
                        pre_balance: Some(format!("{pre_balance:#x}")),
                        post_balance: Some(format!("{post_balance:#x}")),
                        gross_profit: Some(gross_profit),
                        return_data: Some(ret_hex),
                        error: None,
                    }
                }
                ExecutionResult::Revert { output, .. } => R3aTrialOutcome {
                    amount_hex: trial.amount_hex.clone(),
                    ok: true,
                    timed_out: None,
                    cache_miss: None,
                    miss_kind: None,
                    miss_address: None,
                    miss_slot: None,
                    evm_error: None,
                    status: Some("0x0".to_string()),
                    gas_used: Some(format!("{gas_used:#x}")),
                    pre_refund_inner_gas_used: Some(format!("{pre_refund_inner:#x}")),
                    pre_balance: Some(format!("{pre_balance:#x}")),
                    post_balance: Some(format!("{pre_balance:#x}")),
                    gross_profit: Some("0x0".to_string()),
                    return_data: Some(format!("0x{}", hex::encode(output.as_ref()))),
                    error: Some("revert".to_string()),
                },
                ExecutionResult::Halt { reason, .. } => R3aTrialOutcome {
                    amount_hex: trial.amount_hex.clone(),
                    ok: true,
                    timed_out: None,
                    cache_miss: None,
                    miss_kind: None,
                    miss_address: None,
                    miss_slot: None,
                    evm_error: None,
                    status: Some("0x0".to_string()),
                    gas_used: Some(format!("{gas_used:#x}")),
                    pre_refund_inner_gas_used: Some(format!("{pre_refund_inner:#x}")),
                    pre_balance: Some(format!("{pre_balance:#x}")),
                    post_balance: Some(format!("{pre_balance:#x}")),
                    gross_profit: Some("0x0".to_string()),
                    return_data: Some("0x".to_string()),
                    error: Some(format!("halt: {reason:?}")),
                },
            }
        }
        Err(EVMError::Database(miss)) => r3a_miss_outcome(trial.amount_hex.clone(), miss),
        Err(err) => r3a_evm_error_outcome(trial.amount_hex.clone(), format!("evm-error: {err}")),
    }
}

// ---------------------------------------------------------------------------
// Engine Inner State + N-API AsyncTasks + Exported `InProcessRevmEngine`
// ---------------------------------------------------------------------------

struct ActiveStreamBlock {
    chain_id: u64,
    parent_hash: B256,
    target_number: u64,
    base_cache: StreamBaseCache,
    snapshot: Arc<StreamBaseCache>,
}

#[derive(Default)]
struct EngineState {
    code_bundles: HashMap<String, (B256, Bytecode)>,
    persistent_codes: BoundedPersistentCodes,
    active: Option<ActiveStreamBlock>,
}

struct EngineCore {
    state: RwLock<EngineState>,
    witness_cache: Arc<Mutex<ProbeWitnessLru>>,
    pool: ComputePool,
    max_threads: usize,
}

impl EngineCore {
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
        let (snapshot, active_ok, shared_parsed, parsed_envelopes, missing_required) = {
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
            (snap, true, shared_ovs, parsed, missing_required)
        };
        let _ = active_ok;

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
        let shared_fallback_arc = Arc::new(if shared_overlay_opt.is_some() {
            Vec::new()
        } else {
            shared_parsed
        });

        let parsed_arc = Arc::new(parsed_envelopes);
        let snap_arc = snapshot;
        let benv_arc = Arc::new(block_env);
        let chain_id = req.chain_id;

        let mut witness_hits = 0usize;
        let mut witness_misses = 0usize;
        let outcomes = if req.skip_witness {
            self.pool.execute_parallel(
                parsed_arc.len(),
                workers,
                Arc::new(move |idx| {
                    let env = &parsed_arc[idx];
                    run_envelope_direct(
                        &snap_arc,
                        shared_overlay_opt.as_ref(),
                        &shared_fallback_arc,
                        chain_id,
                        &benv_arc,
                        profile,
                        env,
                        deadline,
                    )
                }),
            )
        } else {
            let witness_arc = Arc::clone(&self.witness_cache);
            let pairs = self.pool.execute_parallel(
                parsed_arc.len(),
                workers,
                Arc::new(move |idx| {
                    let env = &parsed_arc[idx];
                    run_envelope_with_witness(
                        &snap_arc,
                        shared_overlay_opt.as_ref(),
                        &shared_fallback_arc,
                        &witness_arc,
                        parent_hash,
                        chain_id,
                        &benv_arc,
                        profile,
                        env,
                        deadline,
                    )
                }),
            );
            let mut out_vec = Vec::with_capacity(pairs.len());
            for (out, was_hit) in pairs {
                if was_hit {
                    witness_hits += 1;
                } else {
                    witness_misses += 1;
                }
                out_vec.push(out);
            }
            out_vec
        };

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
        let (snapshot, cycle_overrides_vec, missing_required) = {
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
            let batch_overrides =
                parse_overrides(&req.state_overrides, &guard.code_bundles, &mut missing_set)?;

            let mut per_cycle_overrides = Vec::with_capacity(req.cycles.len());
            for cyc in &req.cycles {
                if cyc.state_overrides.is_empty() {
                    per_cycle_overrides.push(batch_overrides.clone());
                } else {
                    let mut merged = batch_overrides.clone();
                    let extra = parse_overrides(
                        &cyc.state_overrides,
                        &guard.code_bundles,
                        &mut missing_set,
                    )?;
                    merged.extend(extra);
                    per_cycle_overrides.push(merged);
                }
            }

            let mut missing_vec: Vec<String> = missing_set.into_iter().collect();
            missing_vec.sort();
            (snap, per_cycle_overrides, missing_vec)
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

        // Flatten all cycle trials, patching `amountIn` directly in Rust memory!
        let mut prepared_trials: Vec<PreparedR3aTrial> = Vec::new();
        let mut cycle_trial_counts: Vec<usize> = Vec::with_capacity(req.cycles.len());

        for (cycle_idx, cyc) in req.cycles.iter().enumerate() {
            let profit_token = parse_address(&cyc.profit_token)?;
            let executor = parse_address(&cyc.executor)?;
            let owner = parse_address(&cyc.owner)?;
            let pre_balance_slot = cyc.pre_balance_slot.as_deref().map(parse_u256).transpose()?;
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
                    let amount_hex = call
                        .amount_hex
                        .clone()
                        .unwrap_or_else(|| format!("0x{trial_idx:x}"));
                    prepared_trials.push(PreparedR3aTrial {
                        cycle_idx,
                        trial_idx,
                        amount_hex,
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
                        amount_hex: format!("{amt:#x}"),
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

        let trials_arc = Arc::new(prepared_trials);
        let overrides_arc = Arc::new(cycle_overrides_vec);
        let snap_arc = snapshot;
        let benv_arc = Arc::new(block_env);
        let chain_id = req.chain_id;

        let flat_results = self.pool.execute_parallel(
            trials_arc.len(),
            workers,
            Arc::new(move |idx| {
                let trial: &PreparedR3aTrial = &trials_arc[idx];
                let ovs: &Vec<ParsedOverride> = &overrides_arc[trial.cycle_idx];
                let out = run_single_r3a_trial(
                    &snap_arc, ovs, chain_id, &benv_arc, profile, trial, deadline,
                );
                (trial.cycle_idx, trial.trial_idx, out)
            }),
        );

        let mut grouped: Vec<Vec<Option<R3aTrialOutcome>>> = cycle_trial_counts
            .iter()
            .map(|&n| vec![None; n])
            .collect();
        for (c_idx, t_idx, out) in flat_results {
            grouped[c_idx][t_idx] = Some(out);
        }

        let mut batch_ok = true;
        let mut first_miss: Option<(String, Option<String>, Option<String>, Option<String>)> = None;
        let mut cycle_outcomes = Vec::with_capacity(req.cycles.len());

        for (c_idx, cyc) in req.cycles.iter().enumerate() {
            let trials: Vec<R3aTrialOutcome> = grouped[c_idx]
                .drain(..)
                .map(|t| t.expect("missing r3a trial outcome"))
                .collect();
            let mut cyc_ok = true;
            let mut cyc_miss: Option<(String, Option<String>, Option<String>, Option<String>)> =
                None;
            for t in &trials {
                if !t.ok {
                    cyc_ok = false;
                    batch_ok = false;
                    if cyc_miss.is_none() {
                        if let Some(cm) = &t.cache_miss {
                            cyc_miss = Some((
                                cm.clone(),
                                t.miss_kind.clone(),
                                t.miss_address.clone(),
                                t.miss_slot.clone(),
                            ));
                        }
                    }
                    if first_miss.is_none() {
                        if let Some(cm) = &t.cache_miss {
                            first_miss = Some((
                                cm.clone(),
                                t.miss_kind.clone(),
                                t.miss_address.clone(),
                                t.miss_slot.clone(),
                            ));
                        }
                    }
                }
            }
            let (cm, mk, ma, ms) = match cyc_miss {
                Some((a, b, c, d)) => (Some(a), b, c, d),
                None => (None, None, None, None),
            };
            cycle_outcomes.push(R3aCycleOutcome {
                id: cyc.id.clone(),
                ok: cyc_ok,
                cache_miss: cm,
                miss_kind: mk,
                miss_address: ma,
                miss_slot: ms,
                trials,
            });
        }

        let (top_cm, top_mk, top_ma, top_ms) = match first_miss {
            Some((a, b, c, d)) => (Some(a), b, c, d),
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
}

pub struct ExecuteEnvelopesTask {
    core: Arc<EngineCore>,
    payload_json: String,
}

#[napi]
impl Task for ExecuteEnvelopesTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        self.core.execute_envelopes(&self.payload_json)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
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

    fn compute(&mut self) -> Result<Self::Output> {
        self.core.execute_r3a_batch(&self.payload_json)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub struct InProcessRevmEngine {
    core: Arc<EngineCore>,
}

#[napi]
impl InProcessRevmEngine {
    #[napi(constructor)]
    pub fn new(max_threads: Option<u32>, max_witness_entries: Option<u32>) -> Self {
        let clamped_threads = max_threads
            .map(|t| t as usize)
            .unwrap_or(DEFAULT_INPROC_COMPUTE_THREADS)
            .clamp(1, MAX_INPROC_COMPUTE_THREADS);
        let clamped_witness = max_witness_entries
            .map(|w| (w as usize).min(HARD_MAX_WITNESS_ENTRIES))
            .unwrap_or(DEFAULT_MAX_WITNESS_ENTRIES);
        Self {
            core: Arc::new(EngineCore {
                state: RwLock::new(EngineState::default()),
                witness_cache: Arc::new(Mutex::new(ProbeWitnessLru::new(clamped_witness))),
                pool: ComputePool::new(clamped_threads),
                max_threads: clamped_threads,
            }),
        }
    }

    #[napi]
    pub fn register_code_bundle(&self, bundle_id: String, code_hex: String) -> Result<bool> {
        let norm_id = bundle_id.trim().to_ascii_lowercase();
        if norm_id.is_empty() {
            return Err(err_msg("registerCodeBundle: empty bundle_id"));
        }
        let bytes = parse_hex_bytes(&code_hex)?;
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
            .core
            .state
            .write()
            .map_err(|_| err_msg("inproc revm state lock poisoned"))?;
        guard.code_bundles.insert(norm_id, (actual, bc));
        Ok(true)
    }

    #[napi]
    pub fn apply_base_block(&self, payload_json: String) -> Result<String> {
        let req: StreamSetBlockRequest = serde_json::from_str(&payload_json)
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
            .core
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
                base_cache,
                snapshot,
            });
            // Reset per-block ProbeWitness LRU whenever parentHash changes or on reorg!
            let mut w = self
                .core
                .witness_cache
                .lock()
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

    #[napi]
    pub fn merge_learned_patch(&self, payload_json: String) -> Result<String> {
        let req: StreamPatchBaseRequest = serde_json::from_str(&payload_json)
            .map_err(|e| err_msg(format!("invalid mergeLearnedPatch payload: {e}")))?;
        let parent_hash = parse_b256(&req.parent_hash)?;

        let mut guard = self
            .core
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

    #[napi]
    pub fn execute_envelopes(&self, payload_json: String) -> Result<String> {
        self.core.execute_envelopes(&payload_json)
    }

    #[napi]
    pub fn execute_envelopes_async(&self, payload_json: String) -> AsyncTask<ExecuteEnvelopesTask> {
        AsyncTask::new(ExecuteEnvelopesTask {
            core: Arc::clone(&self.core),
            payload_json,
        })
    }

    #[napi]
    pub fn execute_r3a_batch_async(&self, payload_json: String) -> AsyncTask<ExecuteR3aBatchTask> {
        AsyncTask::new(ExecuteR3aBatchTask {
            core: Arc::clone(&self.core),
            payload_json,
        })
    }

    #[napi]
    pub fn witness_stats(&self) -> String {
        let stats = self
            .core
            .witness_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .stats_snapshot();
        serde_json::to_string(&stats).unwrap_or_else(|_| "{}".to_string())
    }

    #[napi]
    pub fn supports_skip_witness(&self) -> bool {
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
            eng.core.witness_cache.lock().unwrap().max_entries,
            HARD_MAX_WITNESS_ENTRIES
        );

        let eng_default = InProcessRevmEngine::new(None, None);
        assert_eq!(eng_default.core.max_threads, DEFAULT_INPROC_COMPUTE_THREADS);
        assert_eq!(
            eng_default.core.witness_cache.lock().unwrap().max_entries,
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
}
