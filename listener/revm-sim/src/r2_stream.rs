use anyhow::{Context as _, Result, anyhow, bail};
use revm::{
    Context, DatabaseCommit, ExecuteEvm, MainBuilder, MainContext,
    bytecode::Bytecode,
    context::{BlockEnv, TxEnv, result::ExecutionResult},
    context_interface::block::BlobExcessGasAndPrice,
    database::{AccountState, CacheDB, DatabaseRef},
    primitives::{Address, B256, Bytes, KECCAK_EMPTY, U256, hardfork::SpecId, keccak256},
    state::AccountInfo,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    hash::{Hash, Hasher},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use crate::{
    MainnetProfile, mainnet_profile, parse_address, parse_b256, parse_hex_bytes, parse_u256,
    pinned_blob_price,
    r2_learner::{BackgroundLearner, LearnJob, apply_canonical_patch},
};

const HARD_MAX_STREAM_THREADS: usize = 2;
const MAINNET_CHAIN_ID: u64 = 1;
const MAX_PERSISTENT_CODE_ACCOUNTS: usize = 2048;
const MAX_PERSISTENT_CODE_BYTES: usize = 32 * 1024 * 1024;

/// Bounded EIP-6780 cross-block contract code cache with O(1) immutable snapshot sharing
/// for background learner jobs (P0-07). Evicts oldest entries in FIFO order when either
/// account count or total bytecode bytes exceed hard caps.
#[derive(Debug, Default)]
pub(crate) struct BoundedPersistentCodes {
    map: HashMap<Address, Bytecode>,
    order: VecDeque<Address>,
    total_bytes: usize,
    snapshot: Arc<HashMap<Address, Bytecode>>,
    dirty: bool,
}

impl BoundedPersistentCodes {
    pub(crate) fn clear(&mut self) {
        if !self.map.is_empty() {
            self.map.clear();
            self.order.clear();
            self.total_bytes = 0;
            self.dirty = true;
        }
    }

    pub(crate) fn get(&self, addr: &Address) -> Option<&Bytecode> {
        self.map.get(addr)
    }

    pub(crate) fn remove(&mut self, addr: &Address) {
        if let Some(prev) = self.map.remove(addr) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.original_byte_slice().len());
            self.dirty = true;
        }
    }

    pub(crate) fn insert(&mut self, addr: Address, code: Bytecode) {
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
        while self.map.len() > MAX_PERSISTENT_CODE_ACCOUNTS || self.total_bytes > MAX_PERSISTENT_CODE_BYTES {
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
        // Compact stale tombstones from `order` occasionally.
        if self.order.len() > self.map.len().saturating_mul(2) + 64 {
            let map = &self.map;
            self.order.retain(|a| map.contains_key(a));
        }
        self.dirty = true;
    }

    pub(crate) fn snapshot(&mut self) -> Arc<HashMap<Address, Bytecode>> {
        if self.dirty {
            self.snapshot = Arc::new(self.map.clone());
            self.dirty = false;
        }
        Arc::clone(&self.snapshot)
    }

    pub(crate) fn sorted_addresses(&self) -> Vec<String> {
        let mut addrs: Vec<String> = self.map.keys().map(|a| format!("{a:#x}")).collect();
        addrs.sort();
        addrs
    }
}

/// EIP-7702 delegation designator is exactly 23 bytes prefixed with `0xef0100`.
pub(crate) fn is_eip7702_delegation(bytes: &[u8]) -> bool {
    bytes.len() == 23 && bytes[0] == 0xef && bytes[1] == 0x01 && bytes[2] == 0x00
}

/// EIP-6780 allows cross-block caching ONLY for verified non-empty non-EIP-7702 contract bytecode.
/// EOAs, empty accounts, and EIP-7702 delegated EOAs are never cached cross-block.
pub(crate) fn is_cacheable_contract_code(bytes: &[u8]) -> bool {
    !bytes.is_empty() && !is_eip7702_delegation(bytes)
}

#[derive(Debug, Clone)]
pub(crate) enum StreamDbError {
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

/// Immutable per-block canonical base state snapshot. Shared lock-free via `Arc`
/// across worker threads during `StreamRunR2`. Contains ZERO RPC handles.
#[derive(Debug, Default, Clone)]
pub(crate) struct StreamBaseCache {
    pub(crate) accounts: HashMap<Address, Option<AccountInfo>>,
    pub(crate) codes_by_hash: HashMap<B256, Bytecode>,
    pub(crate) storage: HashMap<(Address, U256), U256>,
    pub(crate) block_hashes: HashMap<u64, B256>,
}

/// Strictly cache-only read-only DB for hot-path `StreamRunR2`.
/// Compile-time impossible to issue any synchronous RPC call.
struct CacheOnlyStreamDb {
    base: Arc<StreamBaseCache>,
}

impl DatabaseRef for CacheOnlyStreamDb {
    type Error = StreamDbError;

    fn basic_ref(&self, address: Address) -> Result<Option<AccountInfo>, Self::Error> {
        self.base
            .accounts
            .get(&address)
            .cloned()
            .ok_or(StreamDbError::AccountMiss(address))
    }

    fn code_by_hash_ref(&self, code_hash: B256) -> Result<Bytecode, Self::Error> {
        if code_hash == KECCAK_EMPTY {
            return Ok(Bytecode::default());
        }
        self.base
            .codes_by_hash
            .get(&code_hash)
            .cloned()
            .ok_or(StreamDbError::CodeMiss(code_hash))
    }

    fn storage_ref(&self, address: Address, index: U256) -> Result<U256, Self::Error> {
        self.base
            .storage
            .get(&(address, index))
            .copied()
            .ok_or(StreamDbError::StorageMiss(address, index))
    }

    fn block_hash_ref(&self, number: u64) -> Result<B256, Self::Error> {
        self.base
            .block_hashes
            .get(&number)
            .copied()
            .ok_or(StreamDbError::BlockHashMiss(number))
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StreamTargetEnv {
    pub(crate) number: u64,
    pub(crate) timestamp: u64,
    pub(crate) gas_limit: u64,
    pub(crate) base_fee_per_gas: u64,
    pub(crate) fee_recipient: String,
    #[serde(default)]
    pub(crate) prevrandao: Option<String>,
    #[serde(default)]
    pub(crate) excess_blob_gas: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StreamCodeBundle {
    pub(crate) id: String,
    pub(crate) code: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StreamBaseAccount {
    pub(crate) address: String,
    #[serde(default)]
    pub(crate) exists: Option<bool>,
    #[serde(default)]
    pub(crate) balance: Option<String>,
    #[serde(default)]
    pub(crate) nonce: Option<u64>,
    #[serde(default)]
    pub(crate) code: Option<String>,
    /// When true and `code` is omitted, reuse the verified EIP-6780 cross-block
    /// contract bytecode if present in `persistent_codes`. Never falls back to empty
    /// if absent (fails closed instead).
    #[serde(default)]
    pub(crate) reuse_cached_code: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StreamStorageEntry {
    pub(crate) address: String,
    pub(crate) slot: String,
    pub(crate) value: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StreamAccountOverride {
    pub(crate) address: String,
    #[serde(default)]
    pub(crate) balance: Option<String>,
    #[serde(default)]
    pub(crate) nonce: Option<u64>,
    #[serde(default)]
    pub(crate) code: Option<String>,
    #[serde(default)]
    pub(crate) code_bundle_id: Option<String>,
    #[serde(default)]
    pub(crate) state_diff: Vec<(String, String)>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StreamCall {
    pub(crate) from: String,
    pub(crate) to: String,
    pub(crate) data: String,
    #[serde(default)]
    pub(crate) value: Option<String>,
    pub(crate) gas_limit: u64,
    #[serde(default)]
    pub(crate) gas_price: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StreamEnvelope {
    #[serde(default)]
    pub(crate) id: Option<String>,
    #[serde(default)]
    pub(crate) state_overrides: Vec<StreamAccountOverride>,
    pub(crate) calls: Vec<StreamCall>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StreamSetBlockRequest {
    pub(crate) chain_id: u64,
    pub(crate) parent_hash: String,
    pub(crate) target_env: StreamTargetEnv,
    #[serde(default)]
    pub(crate) code_bundles: Vec<StreamCodeBundle>,
    #[serde(default)]
    pub(crate) base_accounts: Vec<StreamBaseAccount>,
    #[serde(default)]
    pub(crate) base_storage: Vec<StreamStorageEntry>,
    #[serde(default)]
    pub(crate) base_block_hashes: HashMap<String, String>,
    #[serde(default)]
    pub(crate) is_reorg: bool,
    #[serde(default)]
    pub(crate) rpc_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StreamPatchBaseRequest {
    pub(crate) parent_hash: String,
    #[serde(default)]
    pub(crate) accounts: Vec<StreamBaseAccount>,
    #[serde(default)]
    pub(crate) storage: Vec<StreamStorageEntry>,
    #[serde(default)]
    pub(crate) block_hashes: HashMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StreamRunR2Request {
    pub(crate) chain_id: u64,
    pub(crate) parent_hash: String,
    pub(crate) target_env: StreamTargetEnv,
    #[serde(default)]
    pub(crate) required_code_bundle_ids: Vec<String>,
    #[serde(default)]
    pub(crate) max_threads: Option<usize>,
    #[serde(default)]
    pub(crate) deadline_ms_from_now: Option<u64>,
    #[serde(default)]
    pub(crate) learn_on_miss: Option<bool>,
    pub(crate) envelopes: Vec<StreamEnvelope>,
}

#[derive(Debug, Clone)]
pub(crate) struct ParsedOverride {
    pub(crate) address: Address,
    pub(crate) balance: Option<U256>,
    pub(crate) nonce: Option<u64>,
    pub(crate) code: Option<Bytecode>,
    pub(crate) state_diff: Vec<(U256, U256)>,
}

#[derive(Debug, Clone)]
pub(crate) struct ParsedCall {
    pub(crate) from: Address,
    pub(crate) to: Address,
    pub(crate) data: Bytes,
    pub(crate) value: U256,
    pub(crate) gas_limit: u64,
    pub(crate) gas_price: u128,
}

#[derive(Debug, Clone)]
struct ParsedEnvelope {
    id: String,
    fingerprint: u64,
    overrides: Vec<ParsedOverride>,
    calls: Vec<ParsedCall>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StreamCallOutcome {
    pub(crate) status: String,
    pub(crate) gas_used: String,
    pub(crate) return_data: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StreamEnvelopeOutcome {
    pub(crate) id: String,
    pub(crate) ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) timed_out: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) cache_miss: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) miss_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) miss_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) miss_slot: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) evm_error: Option<String>,
    pub(crate) calls: Vec<StreamCallOutcome>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StreamR2Response {
    pub(crate) op: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) spec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) parent_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) stale_parent: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) missing_code_bundle_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) known_code_bundle_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) cached_code_addresses: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) applied_accounts: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) applied_storage: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) learned_patches_applied: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) learner_enqueued: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) learned_accounts: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) learned_storage: Option<Vec<[String; 2]>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) exec_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) outcomes: Option<Vec<StreamEnvelopeOutcome>>,
}

struct ActiveStreamBlock {
    chain_id: u64,
    parent_hash: B256,
    target_number: u64,
    rpc_url: Option<String>,
    base_cache: StreamBaseCache,
    snapshot: Arc<StreamBaseCache>,
}

#[derive(Default)]
pub(crate) struct StreamR2State {
    code_bundles: HashMap<String, Bytecode>,
    /// Verified EIP-6780 non-empty non-EIP-7702 contract bytecode cached across blocks (bounded).
    /// Cleared immediately on any reorg (`isReorg: true`).
    persistent_codes: BoundedPersistentCodes,
    active: Option<ActiveStreamBlock>,
    learner: Option<BackgroundLearner>,
    generation: Option<Arc<AtomicU64>>,
}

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

/// Staged, 100%-validated changeset so failed patches NEVER partially mutate `base_cache`
/// or `persistent_codes` (P0-11 atomicity guarantee).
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
    // Track in-request code updates so a later `reuseCachedCode` in the same patch sees them accurately.
    let mut local_code_overlay: HashMap<Address, Option<Bytecode>> = HashMap::new();

    for acc in accounts {
        let addr = parse_address(&acc.address)?;
        if acc.exists == Some(false) {
            local_code_overlay.insert(addr, None);
            staged_accounts.push((addr, None, CodeCacheAction::Remove));
            continue;
        }
        let balance = match &acc.balance {
            Some(v) => parse_u256(v).map_err(|e| anyhow!(e.to_string()))?,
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
                    let bc = Bytecode::new_raw(Bytes::from(bytes));
                    let raw = bc.original_byte_slice();
                    if is_cacheable_contract_code(raw) {
                        local_code_overlay.insert(addr, Some(bc.clone()));
                        (Some(bc.clone()), CodeCacheAction::Insert(bc))
                    } else {
                        // EIP-7702 delegation designator: NEVER cache cross-block.
                        local_code_overlay.insert(addr, None);
                        (Some(bc), CodeCacheAction::Remove)
                    }
                }
            }
            None if acc.reuse_cached_code == Some(true) => {
                let cached = match local_code_overlay.get(&addr) {
                    Some(Some(bc)) => bc.clone(),
                    Some(None) => bail!("reuseCachedCode requested for evicted/non-cacheable contract {addr:#x}"),
                    None if clear_persistent_first => {
                        bail!("reuseCachedCode requested during reorg clear for {addr:#x}")
                    }
                    None => persistent_codes
                        .get(&addr)
                        .cloned()
                        .ok_or_else(|| anyhow!("reuseCachedCode requested for uncached contract {addr:#x}"))?,
                };
                (Some(cached), CodeCacheAction::Keep)
            }
            None => {
                local_code_overlay.insert(addr, None);
                (None, CodeCacheAction::Remove)
            }
        };

        let info_opt = if balance.is_zero() && nonce == 0 && code.is_none() && acc.exists != Some(true) {
            None
        } else {
            let mut info = AccountInfo::default().with_balance(balance).with_nonce(nonce);
            if let Some(bc) = code {
                let hash = keccak256(bc.original_byte_slice());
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
        let slot = parse_u256(&entry.slot).map_err(|e| anyhow!(e.to_string()))?;
        let value = parse_u256(&entry.value).map_err(|e| anyhow!(e.to_string()))?;
        staged_storage.push(((addr, slot), value));
    }

    let mut staged_block_hashes = Vec::with_capacity(block_hashes.len());
    for (num_str, hash_str) in block_hashes {
        let num = num_str
            .parse::<u64>()
            .with_context(|| format!("invalid baseBlockHashes key {num_str}"))?;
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

fn envelope_fingerprint(env: &StreamEnvelope) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    for ov in &env.state_overrides {
        ov.address.hash(&mut h);
        ov.code_bundle_id.hash(&mut h);
    }
    for c in &env.calls {
        c.from.hash(&mut h);
        c.to.hash(&mut h);
        c.data.hash(&mut h);
    }
    h.finish()
}

fn parse_envelopes(
    envelopes: &[StreamEnvelope],
    code_bundles: &HashMap<String, Bytecode>,
    default_base_fee: u64,
) -> Result<(Vec<ParsedEnvelope>, Vec<String>)> {
    let mut missing_bundles: HashSet<String> = HashSet::new();
    let mut parsed = Vec::with_capacity(envelopes.len());

    for (idx, env) in envelopes.iter().enumerate() {
        let mut overrides = Vec::with_capacity(env.state_overrides.len());
        for ov in &env.state_overrides {
            let address = parse_address(&ov.address)?;
            let balance = ov
                .balance
                .as_deref()
                .map(|v| parse_u256(v).map_err(|e| anyhow!(e.to_string())))
                .transpose()?;
            let code = match (&ov.code, &ov.code_bundle_id) {
                (Some(_), Some(_)) => {
                    bail!("override for {address:#x} sets both code and codeBundleId")
                }
                (Some(hex_code), None) => {
                    let bytes = parse_hex_bytes(hex_code)?;
                    Some(Bytecode::new_raw(Bytes::from(bytes)))
                }
                (None, Some(bid)) => {
                    let norm_id = bid.to_ascii_lowercase();
                    match code_bundles.get(&norm_id) {
                        Some(bc) => Some(bc.clone()),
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
                let slot = parse_u256(slot_hex).map_err(|e| anyhow!(e.to_string()))?;
                let val = parse_u256(val_hex).map_err(|e| anyhow!(e.to_string()))?;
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

        let mut calls = Vec::with_capacity(env.calls.len());
        for call in &env.calls {
            let value = match call.value.as_deref() {
                Some(v) => parse_u256(v).map_err(|e| anyhow!(e.to_string()))?,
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

        parsed.push(ParsedEnvelope {
            id: env.id.clone().unwrap_or_else(|| format!("env-{idx}")),
            fingerprint: envelope_fingerprint(env),
            overrides,
            calls,
        });
    }

    let mut missing: Vec<String> = missing_bundles.into_iter().collect();
    missing.sort();
    Ok((parsed, missing))
}

fn apply_stream_overrides(
    db: &mut CacheDB<CacheOnlyStreamDb>,
    overrides: &[ParsedOverride],
) -> Result<(), StreamDbError> {
    for ov in overrides {
        let needs_base_account = ov.balance.is_none() || ov.nonce.is_none() || ov.code.is_none();
        let mut info = if needs_base_account {
            // Strictly fail closed on missing base account even when `ov.code` is set.
            // Synthetic accounts (e.g. recorder) must supply all three fields or `exists: false`.
            db.db.basic_ref(ov.address)?.unwrap_or_default()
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
        db.insert_account_info(ov.address, info);
        if let Some(acc) = db.cache.accounts.get_mut(&ov.address) {
            acc.account_state = AccountState::Touched;
            for &(slot, val) in &ov.state_diff {
                acc.storage.insert(slot, val);
            }
        }
    }
    Ok(())
}

fn run_stream_envelope_cache_only(
    base: &Arc<StreamBaseCache>,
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

    let mut db = CacheDB::new(CacheOnlyStreamDb {
        base: Arc::clone(base),
    });
    if let Err(miss) = apply_stream_overrides(&mut db, &env.overrides) {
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
                let outcome = match &res_and_state.result {
                    ExecutionResult::Success { output, .. } => StreamCallOutcome {
                        status: "0x1".to_string(),
                        gas_used: format!("{gas_used:#x}"),
                        return_data: format!("0x{}", hex::encode(output.data().as_ref())),
                        error: None,
                    },
                    ExecutionResult::Revert { output, .. } => StreamCallOutcome {
                        status: "0x0".to_string(),
                        gas_used: format!("{gas_used:#x}"),
                        return_data: format!("0x{}", hex::encode(output.as_ref())),
                        error: Some("revert".to_string()),
                    },
                    ExecutionResult::Halt { reason, .. } => StreamCallOutcome {
                        status: "0x0".to_string(),
                        gas_used: format!("{gas_used:#x}"),
                        return_data: "0x".to_string(),
                        error: Some(format!("halt: {reason:?}")),
                    },
                };
                db.commit(res_and_state.state);
                outcomes.push(outcome);
            }
            Err(revm::context::result::EVMError::Database(miss)) => {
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

impl StreamR2State {
    fn drain_learned_patches(&mut self) -> (usize, Vec<String>, Vec<[String; 2]>) {
        let Some(active) = self.active.as_mut() else {
            return (0, Vec::new(), Vec::new());
        };
        let Some(learner) = self.learner.as_ref() else {
            return (0, Vec::new(), Vec::new());
        };
        let current_gen = learner.current_generation();
        let patches = learner.drain_patches(active.parent_hash, current_gen);
        if patches.is_empty() {
            return (0, Vec::new(), Vec::new());
        }
        let count = patches.len();
        let mut addrs: HashSet<Address> = HashSet::new();
        let mut slots: HashSet<(Address, U256)> = HashSet::new();
        for patch in patches {
            for (addr, _) in &patch.accounts {
                addrs.insert(*addr);
            }
            for ((addr, slot), _) in &patch.storage {
                addrs.insert(*addr);
                slots.insert((*addr, *slot));
            }
            apply_canonical_patch(&mut active.base_cache, &mut self.persistent_codes, patch);
        }
        active.snapshot = Arc::new(active.base_cache.clone());
        let mut out_addrs: Vec<String> = addrs.into_iter().map(|a| format!("{a:#x}")).collect();
        out_addrs.sort();
        let mut out_slots: Vec<[String; 2]> = slots
            .into_iter()
            .map(|(a, s)| [format!("{a:#x}"), format!("{s:#066x}")])
            .collect();
        out_slots.sort();
        (count, out_addrs, out_slots)
    }

    pub(crate) fn set_block(&mut self, req: StreamSetBlockRequest) -> Result<StreamR2Response> {
        // P0-09: `mainnet_profile` hardfork schedule is strictly Ethereum mainnet (chainId = 1).
        if req.chain_id != MAINNET_CHAIN_ID {
            bail!(
                "streamSetBlock only supports Ethereum mainnet chainId={}, got {}",
                MAINNET_CHAIN_ID,
                req.chain_id
            );
        }
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (_block_env, profile) = build_stream_block_env(&req.target_env)?;

        // P0-10 & P0-11: Validate ALL codeBundles (strict keccak256 content-hash match) and ALL
        // base entries BEFORE mutating any daemon state so failed requests leave state untouched.
        let mut validated_bundles: Vec<(String, Bytecode)> = Vec::with_capacity(req.code_bundles.len());
        for bundle in &req.code_bundles {
            let declared_id = parse_b256(&bundle.id)
                .with_context(|| format!("invalid codeBundleId hex {}", bundle.id))?;
            let bytes = parse_hex_bytes(&bundle.code)?;
            let actual_hash = keccak256(&bytes);
            if actual_hash != declared_id {
                bail!(
                    "codeBundleId mismatch: declared {declared_id:#x} != keccak256(code) {actual_hash:#x}"
                );
            }
            validated_bundles.push((
                format!("{declared_id:#x}"),
                Bytecode::new_raw(Bytes::from(bytes)),
            ));
        }

        let changeset = validate_base_entries(
            &self.persistent_codes,
            req.is_reorg,
            &req.base_accounts,
            &req.base_storage,
            &req.base_block_hashes,
        )?;
        let has_block_hashes = !changeset.block_hashes.is_empty();

        // Validation succeeded 100% — commit atomically.
        if req.is_reorg {
            self.persistent_codes.clear();
        }
        for (id, bc) in validated_bundles {
            self.code_bundles.insert(id, bc);
        }

        let same_block = self.active.as_ref().is_some_and(|a| {
            a.chain_id == req.chain_id
                && a.parent_hash == parent_hash
                && a.target_number == req.target_env.number
        });

        let mut harvested_addrs: Vec<String> = Vec::new();
        let mut harvested_slots: Vec<[String; 2]> = Vec::new();
        let (applied_accounts, applied_storage) = if same_block && !req.is_reorg {
            let active = self.active.as_mut().expect("checked same_block");
            if let Some(url) = req.rpc_url {
                active.rpc_url = Some(url);
            }
            let counts = commit_base_changeset(
                &mut active.base_cache,
                &mut self.persistent_codes,
                changeset,
            );
            if counts.0 > 0 || counts.1 > 0 || has_block_hashes {
                active.snapshot = Arc::new(active.base_cache.clone());
            }
            counts
        } else {
            // Advance generation immediately so any in-flight background learner work
            // for an old parentHash is cancelled/dropped before its next RPC call.
            // Harvest ONLY key names (never old-block values!) so next-block prewarm refreshes them.
            if let Some(learner) = self.learner.as_mut() {
                let (_next_gen, addrs, slots) = learner.advance_generation_and_harvest_keys();
                harvested_addrs = addrs;
                harvested_slots = slots;
            } else if let Some(current_gen) = self.generation.as_ref() {
                current_gen.fetch_add(1, Ordering::AcqRel);
            }

            let mut base_cache = StreamBaseCache::default();
            let counts = commit_base_changeset(
                &mut base_cache,
                &mut self.persistent_codes,
                changeset,
            );
            let snapshot = Arc::new(base_cache.clone());
            self.active = Some(ActiveStreamBlock {
                chain_id: req.chain_id,
                parent_hash,
                target_number: req.target_env.number,
                rpc_url: req.rpc_url,
                base_cache,
                snapshot,
            });
            counts
        };

        // Lazily spawn the single bounded background learner if rpc_url is configured.
        if self.learner.is_none()
            && self
                .active
                .as_ref()
                .and_then(|a| a.rpc_url.as_deref())
                .is_some_and(|u| !u.trim().is_empty())
        {
            let shared_gen = Arc::clone(
                self.generation
                    .get_or_insert_with(|| Arc::new(AtomicU64::new(1))),
            );
            self.learner = Some(BackgroundLearner::spawn(shared_gen)?);
        }

        let mut known_bundle_ids: Vec<String> = self.code_bundles.keys().cloned().collect();
        known_bundle_ids.sort();
        let cached_code_addresses = self.persistent_codes.sorted_addresses();

        Ok(StreamR2Response {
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
            learned_accounts: if harvested_addrs.is_empty() { None } else { Some(harvested_addrs) },
            learned_storage: if harvested_slots.is_empty() { None } else { Some(harvested_slots) },
            exec_ms: None,
            outcomes: None,
        })
    }

    pub(crate) fn patch_base(&mut self, req: StreamPatchBaseRequest) -> Result<StreamR2Response> {
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (learned, learned_addrs, learned_slots) = self.drain_learned_patches();
        let active_matches = self
            .active
            .as_ref()
            .is_some_and(|a| a.parent_hash == parent_hash);
        if !active_matches {
            let active_parent = self
                .active
                .as_ref()
                .map(|a| format!("{:#x}", a.parent_hash))
                .unwrap_or_else(|| format!("{parent_hash:#x}"));
            return Ok(StreamR2Response {
                op: "streamPatchBase".to_string(),
                spec: None,
                parent_hash: Some(active_parent),
                stale_parent: Some(true),
                missing_code_bundle_ids: Vec::new(),
                known_code_bundle_ids: None,
                cached_code_addresses: None,
                applied_accounts: Some(0),
                applied_storage: Some(0),
                learned_patches_applied: Some(learned),
                learner_enqueued: None,
                learned_accounts: if learned_addrs.is_empty() { None } else { Some(learned_addrs) },
                learned_storage: if learned_slots.is_empty() { None } else { Some(learned_slots) },
                exec_ms: None,
                outcomes: None,
            });
        }
        // P0-11: Validate entire patch into staged changeset BEFORE mutating `active.base_cache`.
        let changeset = validate_base_entries(
            &self.persistent_codes,
            false,
            &req.accounts,
            &req.storage,
            &req.block_hashes,
        )?;
        let has_block_hashes = !changeset.block_hashes.is_empty();
        let active = self.active.as_mut().expect("checked active_matches");
        let (applied_accounts, applied_storage) = commit_base_changeset(
            &mut active.base_cache,
            &mut self.persistent_codes,
            changeset,
        );
        if applied_accounts > 0 || applied_storage > 0 || has_block_hashes {
            active.snapshot = Arc::new(active.base_cache.clone());
        }
        let cached_code_addresses = self.persistent_codes.sorted_addresses();
        Ok(StreamR2Response {
            op: "streamPatchBase".to_string(),
            spec: None,
            parent_hash: Some(format!("{parent_hash:#x}")),
            stale_parent: Some(false),
            missing_code_bundle_ids: Vec::new(),
            known_code_bundle_ids: None,
            cached_code_addresses: Some(cached_code_addresses),
            applied_accounts: Some(applied_accounts),
            applied_storage: Some(applied_storage),
            learned_patches_applied: Some(learned),
            learner_enqueued: None,
            learned_accounts: if learned_addrs.is_empty() { None } else { Some(learned_addrs) },
            learned_storage: if learned_slots.is_empty() { None } else { Some(learned_slots) },
            exec_ms: None,
            outcomes: None,
        })
    }

    pub(crate) fn run_r2(&mut self, req: StreamRunR2Request) -> Result<StreamR2Response> {
        let started = Instant::now();
        // P0-09: Strictly Ethereum mainnet chainId = 1.
        if req.chain_id != MAINNET_CHAIN_ID {
            bail!(
                "streamRunR2 only supports Ethereum mainnet chainId={}, got {}",
                MAINNET_CHAIN_ID,
                req.chain_id
            );
        }
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (block_env, profile) = build_stream_block_env(&req.target_env)?;
        let (learned, learned_addrs, learned_slots) = self.drain_learned_patches();

        let (snapshot, rpc_url, active_ok) = match &self.active {
            Some(a)
                if a.chain_id == req.chain_id
                    && a.parent_hash == parent_hash
                    && a.target_number == req.target_env.number =>
            {
                (Arc::clone(&a.snapshot), a.rpc_url.clone(), true)
            }
            _ => (Arc::new(StreamBaseCache::default()), None, false),
        };

        if !active_ok {
            return Ok(StreamR2Response {
                op: "streamRunR2".to_string(),
                spec: Some(format!("{:?}", profile.spec)),
                parent_hash: Some(format!("{parent_hash:#x}")),
                stale_parent: Some(true),
                missing_code_bundle_ids: Vec::new(),
                known_code_bundle_ids: None,
                cached_code_addresses: None,
                applied_accounts: None,
                applied_storage: None,
                learned_patches_applied: Some(learned),
                learner_enqueued: Some(0),
                learned_accounts: if learned_addrs.is_empty() { None } else { Some(learned_addrs) },
                learned_storage: if learned_slots.is_empty() { None } else { Some(learned_slots) },
                exec_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
                outcomes: Some(Vec::new()),
            });
        }

        let mut missing_required: Vec<String> = req
            .required_code_bundle_ids
            .iter()
            .map(|id| id.to_ascii_lowercase())
            .filter(|id| !self.code_bundles.contains_key(id.as_str()))
            .collect();
        let (parsed_envelopes, mut missing_inline) =
            parse_envelopes(&req.envelopes, &self.code_bundles, block_env.basefee)?;
        missing_required.append(&mut missing_inline);
        missing_required.sort();
        missing_required.dedup();
        if !missing_required.is_empty() {
            return Ok(StreamR2Response {
                op: "streamRunR2".to_string(),
                spec: Some(format!("{:?}", profile.spec)),
                parent_hash: Some(format!("{parent_hash:#x}")),
                stale_parent: Some(false),
                missing_code_bundle_ids: missing_required,
                known_code_bundle_ids: None,
                cached_code_addresses: None,
                applied_accounts: None,
                applied_storage: None,
                learned_patches_applied: Some(learned),
                learner_enqueued: Some(0),
                learned_accounts: if learned_addrs.is_empty() { None } else { Some(learned_addrs) },
                learned_storage: if learned_slots.is_empty() { None } else { Some(learned_slots) },
                exec_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
                outcomes: Some(Vec::new()),
            });
        }

        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms));
        // Hard-capped at 2 execution threads on 4 vCPU so Rust DFS and Node event loop are never starved.
        let threads = req
            .max_threads
            .unwrap_or(HARD_MAX_STREAM_THREADS)
            .clamp(1, HARD_MAX_STREAM_THREADS)
            .min(parsed_envelopes.len().max(1));

        let outcomes: Vec<StreamEnvelopeOutcome> = if threads <= 1 || parsed_envelopes.len() <= 1 {
            parsed_envelopes
                .iter()
                .map(|e| {
                    run_stream_envelope_cache_only(
                        &snapshot,
                        req.chain_id,
                        &block_env,
                        profile,
                        e,
                        deadline,
                    )
                })
                .collect()
        } else {
            let chunk_size = parsed_envelopes.len().div_ceil(threads);
            let mut chunks_out: Vec<Vec<StreamEnvelopeOutcome>> = Vec::with_capacity(threads);
            std::thread::scope(|scope| {
                let mut handles = Vec::new();
                for chunk in parsed_envelopes.chunks(chunk_size) {
                    let snap = Arc::clone(&snapshot);
                    let benv = block_env.clone();
                    let cid = req.chain_id;
                    handles.push(scope.spawn(move || {
                        chunk
                            .iter()
                            .map(|e| {
                                run_stream_envelope_cache_only(
                                    &snap, cid, &benv, profile, e, deadline,
                                )
                            })
                            .collect::<Vec<_>>()
                    }));
                }
                for h in handles {
                    chunks_out.push(h.join().expect("stream r2 worker panicked"));
                }
            });
            chunks_out.into_iter().flatten().collect()
        };

        // Enqueue missed envelopes non-blockingly to the single bounded background learner.
        // P0-07: Share immutable `Arc<HashMap<Address, Bytecode>>` (O(1) clone) and check dedup BEFORE building jobs.
        let mut learner_enqueued = 0usize;
        if req.learn_on_miss.unwrap_or(true) {
            if let (Some(url), Some(learner)) = (rpc_url.as_ref(), self.learner.as_mut()) {
                let current_gen = learner.current_generation();
                let parent_number = req.target_env.number.saturating_sub(1);
                let mut codes_snap: Option<Arc<HashMap<Address, Bytecode>>> = None;
                for (env, out) in parsed_envelopes.iter().zip(outcomes.iter()) {
                    if out.cache_miss.is_some() && learner.can_enqueue(current_gen, env.fingerprint) {
                        let persistent_codes = Arc::clone(
                            codes_snap.get_or_insert_with(|| self.persistent_codes.snapshot()),
                        );
                        let job = LearnJob {
                            parent_hash,
                            parent_number,
                            generation: current_gen,
                            rpc_url: url.clone(),
                            chain_id: req.chain_id,
                            block_env: block_env.clone(),
                            profile,
                            base_snapshot: Arc::clone(&snapshot),
                            persistent_codes,
                            overrides: env.overrides.clone(),
                            calls: env.calls.clone(),
                        };
                        if learner.try_enqueue(env.fingerprint, job) {
                            learner_enqueued += 1;
                        }
                    }
                }
            }
        }

        Ok(StreamR2Response {
            op: "streamRunR2".to_string(),
            spec: Some(format!("{:?}", profile.spec)),
            parent_hash: Some(format!("{parent_hash:#x}")),
            stale_parent: Some(false),
            missing_code_bundle_ids: Vec::new(),
            known_code_bundle_ids: None,
            cached_code_addresses: None,
            applied_accounts: None,
            applied_storage: None,
            learned_patches_applied: Some(learned),
            learner_enqueued: Some(learner_enqueued),
            learned_accounts: if learned_addrs.is_empty() { None } else { Some(learned_addrs) },
            learned_storage: if learned_slots.is_empty() { None } else { Some(learned_slots) },
            exec_ms: Some(started.elapsed().as_secs_f64() * 1000.0),
            outcomes: Some(outcomes),
        })
    }
}
