use anyhow::{Context as _, Result, anyhow};
use reqwest::blocking::Client;
use revm::{
    Context, DatabaseCommit, ExecuteEvm, MainBuilder, MainContext,
    bytecode::Bytecode,
    context::{BlockEnv, TxEnv},
    database::{AccountState, CacheDB, DatabaseRef},
    primitives::{Address, B256, Bytes, KECCAK_EMPTY, U256, keccak256},
    state::AccountInfo,
};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
        mpsc::{self, Receiver, SyncSender, TrySendError},
    },
    thread,
    time::Duration,
};

use crate::{MainnetProfile, parse_address, parse_b256, parse_hex_bytes, parse_u64, parse_u256};

use crate::r2_stream::{
    ParsedCall, ParsedOverride, StreamBaseCache, is_cacheable_contract_code,
};

const MAX_LEARNER_QUEUE: usize = 4;
const MAX_LEARNER_FETCHES_PER_JOB: usize = 512;
const MAX_LEARNER_ATTEMPTS_PER_FINGERPRINT: u8 = 2;
const LEARNER_ACCOUNT_BATCH_SIZE: usize = 24;
const LEARNER_STORAGE_BATCH_SIZE: usize = 64;
const MAX_LEARNER_ANCESTOR_WALK: u64 = 8;
const LEARNER_RPC_TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone)]
pub(crate) struct LearnedBasePatch {
    pub(crate) parent_hash: B256,
    pub(crate) generation: u64,
    pub(crate) accounts: Vec<(Address, Option<AccountInfo>)>,
    pub(crate) storage: Vec<((Address, U256), U256)>,
    pub(crate) block_hashes: Vec<(u64, B256)>,
    #[allow(dead_code)]
    pub(crate) fetches: usize,
}

#[derive(Debug)]
pub(crate) struct LearnJob {
    pub(crate) parent_hash: B256,
    pub(crate) parent_number: u64,
    pub(crate) generation: u64,
    pub(crate) rpc_url: String,
    pub(crate) chain_id: u64,
    pub(crate) block_env: BlockEnv,
    pub(crate) profile: MainnetProfile,
    pub(crate) base_snapshot: Arc<StreamBaseCache>,
    pub(crate) persistent_codes: Arc<HashMap<Address, Bytecode>>,
    pub(crate) overrides: Vec<ParsedOverride>,
    pub(crate) calls: Vec<ParsedCall>,
}

#[derive(Debug)]
enum LearnerDbError {
    Cancelled,
    BudgetExceeded,
    Rpc(String),
}

impl std::fmt::Display for LearnerDbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Cancelled => write!(f, "learner cancelled due to head advance"),
            Self::BudgetExceeded => write!(f, "learner RPC fetch budget exceeded"),
            Self::Rpc(msg) => write!(f, "learner RPC error: {msg}"),
        }
    }
}

impl std::error::Error for LearnerDbError {}
impl revm::database_interface::DBErrorMarker for LearnerDbError {}

struct LearnerInner {
    fetched_accounts: HashMap<Address, Option<AccountInfo>>,
    fetched_codes_by_hash: HashMap<B256, Bytecode>,
    fetched_storage: HashMap<(Address, U256), U256>,
    fetched_block_hashes: HashMap<u64, B256>,
    fetches: usize,
}

/// Strictly canonical base-state read-through DB used ONLY by the bounded
/// single-concurrency background learner thread. Never uses `debug_traceCall`.
/// All frame `stateOverrides` / `mergedStateDiff` / EVM writes live strictly in
/// the outer `CacheDB` layer and NEVER enter `LearnerRemoteDb::inner`.
struct LearnerRemoteDb<'a> {
    http: Client,
    rpc_url: String,
    parent_hash: B256,
    parent_number: u64,
    block_tag: Value,
    generation: u64,
    current_generation: Arc<AtomicU64>,
    base_snapshot: Arc<StreamBaseCache>,
    thread_learned: &'a StreamBaseCache,
    persistent_codes: Arc<HashMap<Address, Bytecode>>,
    inner: RefCell<LearnerInner>,
}

impl<'a> LearnerRemoteDb<'a> {
    fn check_active_and_budget(&self) -> Result<(), LearnerDbError> {
        if self.current_generation.load(Ordering::Acquire) != self.generation {
            return Err(LearnerDbError::Cancelled);
        }
        let mut inner = self.inner.borrow_mut();
        if inner.fetches >= MAX_LEARNER_FETCHES_PER_JOB {
            return Err(LearnerDbError::BudgetExceeded);
        }
        inner.fetches += 1;
        Ok(())
    }

    fn rpc_batch(&self, calls: &[(&str, Value)]) -> Result<Vec<Value>, LearnerDbError> {
        self.check_active_and_budget()?;
        let payload: Vec<Value> = calls
            .iter()
            .enumerate()
            .map(|(i, (method, params))| {
                json!({
                    "jsonrpc": "2.0",
                    "id": i + 1,
                    "method": method,
                    "params": params,
                })
            })
            .collect();
        let resp = self
            .http
            .post(&self.rpc_url)
            .json(&payload)
            .timeout(LEARNER_RPC_TIMEOUT)
            .send()
            .map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
        if !resp.status().is_success() {
            return Err(LearnerDbError::Rpc(format!("HTTP {}", resp.status())));
        }
        let raw: Value = resp
            .json()
            .map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
        let arr = raw
            .as_array()
            .ok_or_else(|| LearnerDbError::Rpc("batch response not array".to_string()))?;
        let mut by_id: HashMap<usize, Value> = HashMap::with_capacity(arr.len());
        for item in arr {
            let id = item
                .get("id")
                .and_then(Value::as_u64)
                .ok_or_else(|| LearnerDbError::Rpc("missing batch item id".to_string()))?
                as usize;
            if let Some(err) = item.get("error") {
                return Err(LearnerDbError::Rpc(format!("RPC error: {err}")));
            }
            let res = item
                .get("result")
                .cloned()
                .ok_or_else(|| LearnerDbError::Rpc("missing batch result".to_string()))?;
            by_id.insert(id, res);
        }
        let mut out = Vec::with_capacity(calls.len());
        for i in 0..calls.len() {
            out.push(
                by_id
                    .remove(&(i + 1))
                    .ok_or_else(|| LearnerDbError::Rpc(format!("missing response for id {}", i + 1)))?,
            );
        }
        Ok(out)
    }

    fn rpc_single(&self, method: &str, params: Value) -> Result<Value, LearnerDbError> {
        self.check_active_and_budget()?;
        let payload = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": params,
        });
        let resp = self
            .http
            .post(&self.rpc_url)
            .json(&payload)
            .timeout(LEARNER_RPC_TIMEOUT)
            .send()
            .map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
        if !resp.status().is_success() {
            return Err(LearnerDbError::Rpc(format!("HTTP {}", resp.status())));
        }
        let raw: Value = resp
            .json()
            .map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
        if let Some(err) = raw.get("error") {
            return Err(LearnerDbError::Rpc(format!("RPC error: {err}")));
        }
        raw.get("result")
            .cloned()
            .ok_or_else(|| LearnerDbError::Rpc("missing RPC result".to_string()))
    }

    /// Fetch multiple missing canonical account basics in bounded JSON-RPC batches (1 HTTP RTT per chunk)
    /// instead of 1 serial HTTP call per override address.
    fn prefetch_accounts_batch(&self, addresses: &[Address]) -> Result<(), LearnerDbError> {
        let mut missing: Vec<Address> = Vec::new();
        {
            let inner = self.inner.borrow();
            let mut seen = HashSet::new();
            for &addr in addresses {
                if !seen.insert(addr) {
                    continue;
                }
                if self.base_snapshot.accounts.contains_key(&addr)
                    || self.thread_learned.accounts.contains_key(&addr)
                    || inner.fetched_accounts.contains_key(&addr)
                {
                    continue;
                }
                missing.push(addr);
            }
        }
        for chunk in missing.chunks(LEARNER_ACCOUNT_BATCH_SIZE) {
            let mut calls: Vec<(&str, Value)> = Vec::with_capacity(chunk.len() * 3);
            let mut cached_codes: Vec<Option<Bytecode>> = Vec::with_capacity(chunk.len());
            for &addr in chunk {
                let addr_hex = format!("{addr:#x}");
                let cached = self.persistent_codes.get(&addr).cloned();
                calls.push(("eth_getBalance", json!([addr_hex, self.block_tag])));
                calls.push(("eth_getTransactionCount", json!([addr_hex, self.block_tag])));
                if cached.is_none() {
                    calls.push(("eth_getCode", json!([addr_hex, self.block_tag])));
                }
                cached_codes.push(cached);
            }
            let results = self.rpc_batch(&calls)?;
            let mut cursor = 0usize;
            let mut inner = self.inner.borrow_mut();
            for (idx, &addr) in chunk.iter().enumerate() {
                let bal_str = results[cursor]
                    .as_str()
                    .ok_or_else(|| LearnerDbError::Rpc("invalid balance hex".to_string()))?;
                cursor += 1;
                let nonce_str = results[cursor]
                    .as_str()
                    .ok_or_else(|| LearnerDbError::Rpc("invalid nonce hex".to_string()))?;
                cursor += 1;
                let balance = parse_u256(bal_str).map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
                let nonce = parse_u64(nonce_str).map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
                let bytecode = match cached_codes[idx].clone() {
                    Some(bc) => Some(bc),
                    None => {
                        let code_str = results[cursor]
                            .as_str()
                            .ok_or_else(|| LearnerDbError::Rpc("invalid code hex".to_string()))?;
                        cursor += 1;
                        let bytes = parse_hex_bytes(code_str)
                            .map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
                        if bytes.is_empty() {
                            None
                        } else {
                            Some(Bytecode::new_raw(Bytes::from(bytes)))
                        }
                    }
                };
                let account = if balance.is_zero() && nonce == 0 && bytecode.is_none() {
                    None
                } else {
                    let mut info = AccountInfo::default().with_balance(balance).with_nonce(nonce);
                    if let Some(bc) = bytecode {
                        let hash = keccak256(bc.original_byte_slice());
                        info = info.with_code(bc.clone());
                        inner.fetched_codes_by_hash.insert(hash, bc);
                    }
                    Some(info)
                };
                inner.fetched_accounts.insert(addr, account);
            }
        }
        Ok(())
    }

    /// Batch-fetch canonical base values for storage slots in chunks of 64 (1 HTTP RTT per chunk).
    fn prefetch_storage_batch(&self, pairs: &[(Address, U256)]) -> Result<(), LearnerDbError> {
        let mut missing: Vec<(Address, U256)> = Vec::new();
        {
            let inner = self.inner.borrow();
            let mut seen = HashSet::new();
            for &pair in pairs {
                if !seen.insert(pair) {
                    continue;
                }
                if self.base_snapshot.storage.contains_key(&pair)
                    || self.thread_learned.storage.contains_key(&pair)
                    || inner.fetched_storage.contains_key(&pair)
                {
                    continue;
                }
                missing.push(pair);
            }
        }
        for chunk in missing.chunks(LEARNER_STORAGE_BATCH_SIZE) {
            let calls: Vec<(&str, Value)> = chunk
                .iter()
                .map(|&(addr, slot)| {
                    (
                        "eth_getStorageAt",
                        json!([format!("{addr:#x}"), format!("{slot:#066x}"), self.block_tag]),
                    )
                })
                .collect();
            let results = self.rpc_batch(&calls)?;
            let mut inner = self.inner.borrow_mut();
            for (idx, &pair) in chunk.iter().enumerate() {
                let val_str = results[idx]
                    .as_str()
                    .ok_or_else(|| LearnerDbError::Rpc("invalid storage hex".to_string()))?;
                let val = parse_u256(val_str).map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
                inner.fetched_storage.insert(pair, val);
            }
        }
        Ok(())
    }
}

impl<'a> DatabaseRef for LearnerRemoteDb<'a> {
    type Error = LearnerDbError;

    fn basic_ref(&self, address: Address) -> Result<Option<AccountInfo>, Self::Error> {
        if let Some(hit) = self.base_snapshot.accounts.get(&address) {
            return Ok(hit.clone());
        }
        if let Some(hit) = self.thread_learned.accounts.get(&address) {
            return Ok(hit.clone());
        }
        if let Some(hit) = self.inner.borrow().fetched_accounts.get(&address) {
            return Ok(hit.clone());
        }

        let addr_hex = format!("{address:#x}");
        let cached_code = self.persistent_codes.get(&address).cloned();
        let mut calls: Vec<(&str, Value)> = vec![
            ("eth_getBalance", json!([addr_hex, self.block_tag])),
            ("eth_getTransactionCount", json!([addr_hex, self.block_tag])),
        ];
        if cached_code.is_none() {
            calls.push(("eth_getCode", json!([addr_hex, self.block_tag])));
        }
        let results = self.rpc_batch(&calls)?;
        let bal_str = results[0]
            .as_str()
            .ok_or_else(|| LearnerDbError::Rpc("invalid balance hex".to_string()))?;
        let nonce_str = results[1]
            .as_str()
            .ok_or_else(|| LearnerDbError::Rpc("invalid nonce hex".to_string()))?;
        let balance = parse_u256(bal_str).map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
        let nonce = parse_u64(nonce_str).map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
        let bytecode = match cached_code {
            Some(bc) => Some(bc),
            None => {
                let code_str = results[2]
                    .as_str()
                    .ok_or_else(|| LearnerDbError::Rpc("invalid code hex".to_string()))?;
                let bytes =
                    parse_hex_bytes(code_str).map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
                if bytes.is_empty() {
                    None
                } else {
                    Some(Bytecode::new_raw(Bytes::from(bytes)))
                }
            }
        };

        let account = if balance.is_zero() && nonce == 0 && bytecode.is_none() {
            None
        } else {
            let mut info = AccountInfo::default().with_balance(balance).with_nonce(nonce);
            if let Some(bc) = bytecode {
                let hash = keccak256(bc.original_byte_slice());
                info = info.with_code(bc.clone());
                self.inner.borrow_mut().fetched_codes_by_hash.insert(hash, bc);
            }
            Some(info)
        };
        self.inner
            .borrow_mut()
            .fetched_accounts
            .insert(address, account.clone());
        Ok(account)
    }

    fn code_by_hash_ref(&self, code_hash: B256) -> Result<Bytecode, Self::Error> {
        if code_hash == KECCAK_EMPTY {
            return Ok(Bytecode::default());
        }
        if let Some(bc) = self.base_snapshot.codes_by_hash.get(&code_hash) {
            return Ok(bc.clone());
        }
        if let Some(bc) = self.thread_learned.codes_by_hash.get(&code_hash) {
            return Ok(bc.clone());
        }
        if let Some(bc) = self.inner.borrow().fetched_codes_by_hash.get(&code_hash) {
            return Ok(bc.clone());
        }
        Err(LearnerDbError::Rpc(format!(
            "code hash {code_hash:#x} missing from learner cache"
        )))
    }

    fn storage_ref(&self, address: Address, index: U256) -> Result<U256, Self::Error> {
        if let Some(&val) = self.base_snapshot.storage.get(&(address, index)) {
            return Ok(val);
        }
        if let Some(&val) = self.thread_learned.storage.get(&(address, index)) {
            return Ok(val);
        }
        if let Some(&val) = self.inner.borrow().fetched_storage.get(&(address, index)) {
            return Ok(val);
        }
        let addr_hex = format!("{address:#x}");
        let slot_hex = format!("{index:#066x}");
        let res = self.rpc_single("eth_getStorageAt", json!([addr_hex, slot_hex, self.block_tag]))?;
        let val_str = res
            .as_str()
            .ok_or_else(|| LearnerDbError::Rpc("invalid storage hex".to_string()))?;
        let val = parse_u256(val_str).map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
        self.inner
            .borrow_mut()
            .fetched_storage
            .insert((address, index), val);
        Ok(val)
    }

    fn block_hash_ref(&self, number: u64) -> Result<B256, Self::Error> {
        if let Some(&h) = self.base_snapshot.block_hashes.get(&number) {
            return Ok(h);
        }
        if let Some(&h) = self.thread_learned.block_hashes.get(&number) {
            return Ok(h);
        }
        if let Some(&h) = self.inner.borrow().fetched_block_hashes.get(&number) {
            return Ok(h);
        }
        // P0-02: NEVER call unpinned `eth_getBlockByNumber` (which can return another fork).
        // Anchor directly to `self.parent_hash` at `self.parent_number` and walk verified
        // `parentHash` links backward via `eth_getBlockByHash` up to `MAX_LEARNER_ANCESTOR_WALK`.
        if number == self.parent_number {
            self.inner
                .borrow_mut()
                .fetched_block_hashes
                .insert(number, self.parent_hash);
            return Ok(self.parent_hash);
        }
        if number > self.parent_number || self.parent_number.saturating_sub(number) > MAX_LEARNER_ANCESTOR_WALK {
            return Err(LearnerDbError::Rpc(format!(
                "blockhash {number} outside verified ancestor window of parent {}",
                self.parent_number
            )));
        }
        let mut cur_num = self.parent_number;
        let mut cur_hash = self.parent_hash;
        self.inner
            .borrow_mut()
            .fetched_block_hashes
            .insert(cur_num, cur_hash);
        while cur_num > number {
            let res = self.rpc_single("eth_getBlockByHash", json!([format!("{cur_hash:#x}"), false]))?;
            let returned_hash_str = res
                .get("hash")
                .and_then(Value::as_str)
                .ok_or_else(|| LearnerDbError::Rpc(format!("missing hash for {cur_hash:#x}")))?;
            let returned_hash =
                parse_b256(returned_hash_str).map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
            if returned_hash != cur_hash {
                return Err(LearnerDbError::Rpc(format!(
                    "mismatched hash for block {cur_num}: expected {cur_hash:#x} got {returned_hash:#x}"
                )));
            }
            let num_str = res
                .get("number")
                .and_then(Value::as_str)
                .ok_or_else(|| LearnerDbError::Rpc(format!("missing number for {cur_hash:#x}")))?;
            let returned_num = parse_u64(num_str).map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
            if returned_num != cur_num {
                return Err(LearnerDbError::Rpc(format!(
                    "mismatched block number for {cur_hash:#x}: expected {cur_num} got {returned_num}"
                )));
            }
            let parent_str = res
                .get("parentHash")
                .and_then(Value::as_str)
                .ok_or_else(|| LearnerDbError::Rpc(format!("missing parentHash for {cur_hash:#x}")))?;
            cur_hash = parse_b256(parent_str).map_err(|e| LearnerDbError::Rpc(e.to_string()))?;
            cur_num -= 1;
            self.inner
                .borrow_mut()
                .fetched_block_hashes
                .insert(cur_num, cur_hash);
        }
        Ok(cur_hash)
    }
}

fn execute_learn_job(
    http: &Client,
    current_generation: &Arc<AtomicU64>,
    thread_learned: &mut (u64, StreamBaseCache),
    job: LearnJob,
) -> Option<LearnedBasePatch> {
    if current_generation.load(Ordering::Acquire) != job.generation {
        return None;
    }
    if thread_learned.0 != job.generation {
        thread_learned.0 = job.generation;
        thread_learned.1 = StreamBaseCache::default();
    }
    let block_tag = json!({
        "blockHash": format!("{:#x}", job.parent_hash),
        "requireCanonical": true,
    });
    let remote = LearnerRemoteDb {
        http: http.clone(),
        rpc_url: job.rpc_url,
        parent_hash: job.parent_hash,
        parent_number: job.parent_number,
        block_tag,
        generation: job.generation,
        current_generation: Arc::clone(current_generation),
        base_snapshot: job.base_snapshot,
        thread_learned: &thread_learned.1,
        persistent_codes: job.persistent_codes,
        inner: RefCell::new(LearnerInner {
            fetched_accounts: HashMap::new(),
            fetched_codes_by_hash: HashMap::new(),
            fetched_storage: HashMap::new(),
            fetched_block_hashes: HashMap::new(),
            fetches: 0,
        }),
    };

    // Batch-prefetch all missing override base accounts in 1 HTTP batch before executing `job.calls`.
    let override_base_addrs: Vec<Address> = job
        .overrides
        .iter()
        .filter(|ov| ov.balance.is_none() || ov.nonce.is_none() || ov.code.is_none())
        .map(|ov| ov.address)
        .collect();
    let mut overrides_ok = remote.prefetch_accounts_batch(&override_base_addrs).is_ok();

    let mut db = CacheDB::new(&remote);
    let mut external_state_diff_slots: Vec<(Address, U256)> = Vec::new();
    // Apply exact frame overrides into CacheDB ONLY (never into `remote.inner`).
    if overrides_ok {
        for ov in &job.overrides {
            let needs_base = ov.balance.is_none() || ov.nonce.is_none() || ov.code.is_none();
            let mut info = if needs_base {
                match db.db.basic_ref(ov.address) {
                    Ok(existing) => existing.unwrap_or_default(),
                    Err(_) => {
                        overrides_ok = false;
                        break;
                    }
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
            if let Some(code) = &ov.code {
                info = info.with_code(code.clone());
            }
            if ov.code.is_none() && ov.balance.is_none() && ov.nonce.is_none() {
                // Record external `mergedStateDiff` slots to batch-fetch AFTER `job.calls` completes,
                // so `job.calls` is NEVER starved by 100+ external diff slots and withdrawals still stay warm!
                for &(slot, _) in &ov.state_diff {
                    external_state_diff_slots.push((ov.address, slot));
                }
            }
            db.insert_account_info(ov.address, info);
            if let Some(acc) = db.cache.accounts.get_mut(&ov.address) {
                acc.account_state = AccountState::Touched;
                for &(slot, val) in &ov.state_diff {
                    acc.storage.insert(slot, val);
                }
            }
        }
    }

    let mut calls_completed = overrides_ok;
    if overrides_ok {
        for call in &job.calls {
            if current_generation.load(Ordering::Acquire) != job.generation {
                return None;
            }
            let tx = TxEnv::builder()
                .tx_type(Some(0))
                .caller(call.from)
                .to(call.to)
                .gas_limit(call.gas_limit)
                .gas_price(call.gas_price)
                .gas_priority_fee(None)
                .value(call.value)
                .data(call.data.clone())
                .chain_id(Some(job.chain_id))
                .build_fill();

            let ctx = Context::mainnet()
                .modify_cfg_chained(|cfg| {
                    cfg.chain_id = job.chain_id;
                    cfg.set_spec_and_mainnet_gas_params(job.profile.spec);
                    cfg.blob_base_fee_update_fraction = Some(job.profile.blob_fraction);
                    cfg.max_blobs_per_tx = Some(if job.profile.spec == revm::primitives::hardfork::SpecId::OSAKA { 6 } else { 9 });
                    cfg.disable_eip3607 = true;
                    cfg.disable_nonce_check = true;
                    cfg.tx_chain_id_check = false;
                })
                .with_block(job.block_env.clone())
                .with_db(&mut db);
            let mut evm = ctx.build_mainnet();
            match evm.transact(tx) {
                Ok(res_and_state) => {
                    db.commit(res_and_state.state);
                }
                Err(_) => {
                    // Stop on error/cancel/budget; still export whatever canonical base state we already learned!
                    calls_completed = false;
                    break;
                }
            }
        }
    }

    // Drop `db` borrow so we can batch-prefetch canonical base values for external `mergedStateDiff`
    // slots (in fast 64-slot JSON-RPC batches) without delaying or starving `job.calls`.
    drop(db);
    if calls_completed && !external_state_diff_slots.is_empty() {
        let _ = remote.prefetch_storage_batch(&external_state_diff_slots);
    }

    if current_generation.load(Ordering::Acquire) != job.generation {
        return None;
    }

    let inner = remote.inner.into_inner();
    if inner.fetched_accounts.is_empty()
        && inner.fetched_storage.is_empty()
        && inner.fetched_block_hashes.is_empty()
    {
        return None;
    }
    // Remember canonical reads inside this learner generation so subsequent queued jobs
    // on the same parentHash never redundantly re-fetch the same account or slot.
    for (addr, acc) in &inner.fetched_accounts {
        thread_learned.1.accounts.insert(*addr, acc.clone());
    }
    for (h, bc) in &inner.fetched_codes_by_hash {
        thread_learned.1.codes_by_hash.insert(*h, bc.clone());
    }
    for (k, v) in &inner.fetched_storage {
        thread_learned.1.storage.insert(*k, *v);
    }
    for (n, h) in &inner.fetched_block_hashes {
        thread_learned.1.block_hashes.insert(*n, *h);
    }
    Some(LearnedBasePatch {
        parent_hash: job.parent_hash,
        generation: job.generation,
        accounts: inner.fetched_accounts.into_iter().collect(),
        storage: inner.fetched_storage.into_iter().collect(),
        block_hashes: inner.fetched_block_hashes.into_iter().collect(),
        fetches: inner.fetches,
    })
}

/// Handle to the single bounded background learner thread.
/// Hot path NEVER blocks on `enqueue` (uses `try_send`) and drains finished
/// canonical patches non-blockingly via `drain_patches`.
pub(crate) struct BackgroundLearner {
    tx: SyncSender<LearnJob>,
    rx: Receiver<LearnedBasePatch>,
    generation: Arc<AtomicU64>,
    seen_attempts: HashMap<(u64, u64), u8>,
}

impl BackgroundLearner {
    pub(crate) fn spawn(generation: Arc<AtomicU64>) -> Result<Self> {
        let (job_tx, job_rx) = mpsc::sync_channel::<LearnJob>(MAX_LEARNER_QUEUE);
        let (patch_tx, patch_rx) = mpsc::channel::<LearnedBasePatch>();
        let worker_gen = Arc::clone(&generation);
        let http = Client::builder()
            .pool_max_idle_per_host(2)
            .tcp_nodelay(true)
            .build()
            .context("failed to build background learner HTTP client")?;

        thread::Builder::new()
            .name("r2-learner".to_string())
            .spawn(move || {
                let mut thread_learned = (0u64, StreamBaseCache::default());
                while let Ok(job) = job_rx.recv() {
                    if let Some(patch) = execute_learn_job(&http, &worker_gen, &mut thread_learned, job) {
                        let _ = patch_tx.send(patch);
                    }
                }
            })
            .context("failed to spawn r2-learner thread")?;

        Ok(Self {
            tx: job_tx,
            rx: patch_rx,
            generation,
            seen_attempts: HashMap::new(),
        })
    }

    /// Advance generation for a new block/reorg and return ONLY the key names (addresses & slots,
    /// NEVER old-block values!) from any completed prior-block patches still sitting in `rx` so
    /// next-block prewarm can immediately batch-refresh them at the new `parentHash`.
    pub(crate) fn advance_generation_and_harvest_keys(&mut self) -> (u64, Vec<String>, Vec<[String; 2]>) {
        let next = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
        self.seen_attempts.clear();
        let mut addrs: HashSet<Address> = HashSet::new();
        let mut slots: HashSet<(Address, U256)> = HashSet::new();
        while let Ok(patch) = self.rx.try_recv() {
            for (addr, _) in patch.accounts {
                addrs.insert(addr);
            }
            for ((addr, slot), _) in patch.storage {
                addrs.insert(addr);
                slots.insert((addr, slot));
            }
        }
        let mut out_addrs: Vec<String> = addrs.into_iter().map(|a| format!("{a:#x}")).collect();
        out_addrs.sort();
        let mut out_slots: Vec<[String; 2]> = slots
            .into_iter()
            .map(|(a, s)| [format!("{a:#x}"), format!("{s:#066x}")])
            .collect();
        out_slots.sort();
        (next, out_addrs, out_slots)
    }

    pub(crate) fn current_generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    pub(crate) fn can_enqueue(&self, generation: u64, fingerprint: u64) -> bool {
        self.seen_attempts
            .get(&(generation, fingerprint))
            .copied()
            .unwrap_or(0)
            < MAX_LEARNER_ATTEMPTS_PER_FINGERPRINT
    }

    pub(crate) fn try_enqueue(&mut self, fingerprint: u64, job: LearnJob) -> bool {
        let key = (job.generation, fingerprint);
        let attempts = self.seen_attempts.get(&key).copied().unwrap_or(0);
        if attempts >= MAX_LEARNER_ATTEMPTS_PER_FINGERPRINT {
            return false;
        }
        match self.tx.try_send(job) {
            Ok(()) => {
                self.seen_attempts.insert(key, attempts + 1);
                true
            }
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => false,
        }
    }

    pub(crate) fn drain_patches(&self, expected_parent: B256, expected_gen: u64) -> Vec<LearnedBasePatch> {
        let mut out = Vec::new();
        while let Ok(patch) = self.rx.try_recv() {
            if patch.parent_hash == expected_parent && patch.generation == expected_gen {
                out.push(patch);
            }
        }
        out
    }
}

/// Apply a canonical base patch into `base` and update the bounded `persistent_codes`
/// strictly according to the EIP-6780 / EIP-7702 contract-code caching rule.
pub(crate) fn apply_canonical_patch(
    base: &mut StreamBaseCache,
    persistent_codes: &mut crate::r2_stream::BoundedPersistentCodes,
    patch: LearnedBasePatch,
) -> (usize, usize) {
    let mut applied_accounts = 0usize;
    let mut applied_storage = 0usize;
    for (addr, maybe_info) in patch.accounts {
        match &maybe_info {
            Some(info) => {
                if let Some(code) = &info.code {
                    let raw = code.original_byte_slice();
                    let hash = keccak256(raw);
                    base.codes_by_hash.insert(hash, code.clone());
                    if is_cacheable_contract_code(raw) {
                        persistent_codes.insert(addr, code.clone());
                    } else {
                        persistent_codes.remove(&addr);
                    }
                } else {
                    persistent_codes.remove(&addr);
                }
            }
            None => {
                persistent_codes.remove(&addr);
            }
        }
        base.accounts.insert(addr, maybe_info);
        applied_accounts += 1;
    }
    for ((addr, slot), val) in patch.storage {
        base.storage.insert((addr, slot), val);
        applied_storage += 1;
    }
    for (num, hash) in patch.block_hashes {
        base.block_hashes.insert(num, hash);
    }
    (applied_accounts, applied_storage)
}

#[allow(dead_code)]
fn _keep_imports(_a: &str) -> Result<Address> {
    parse_address(_a).map_err(|e| anyhow!(e.to_string()))
}
