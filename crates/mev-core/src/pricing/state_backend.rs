//! Pinned block state backends for L0 incremental pricing (`#![forbid(unsafe_code)]`):
//! - [`OfflineSqliteStateFixture`] & [`OfflineSqliteStateBackend`]: zero-CU point-in-time state
//!   reader over R0-A+ rescued SQLite fixtures (`state-snapshot-26708683-26708787.sqlite` and
//!   `state-snapshot-26711799-26711899.sqlite`), supporting ANY block `B` in the fixture range
//!   via `block_account_deltas` + `block_storage_deltas` + `headers` (`BLOCKHASH`).
//! - [`OverlayStateDb`]: composable in-memory storage/account overlay on any [`PinnedStateProvider`]
//!   (used for synthetic reorgs, R-25 zero-log storage drift verification, and state overrides).
//! - [`PinnedRevmExecutor`]: demand-fetched in-process REVM + `mev-selector-vm` single-leg BotVM
//!   quoter executing over any [`PinnedStateProvider`] via unified `mev_revm::RevmCoreInner`
//!   demand-fetch miss-learning and `mev_selector_vm::runtime::quote_single_leg_botvm_revm`.
//! - [`LiveMdbxStateBackend`]: pinned Reth MDBX backend wrapping `mev_revm::StateDb` and
//!   strictly enforcing **R-29** (MDBX RO transactions ONLY inside fixed `HOT_POOL`/`BULK_POOL`
//!   worker threads; Tokio/Journal/SQLite threads are rejected) and **R-03** (`BULK_POOL` yields
//!   when `HOT_IN_FLIGHT > 0`).
//! - [`PoolStateCache`]: bounded block-scoped `eth_call`, slot, and ERC-20 balance-slot cache
//!   replacing `pool-state-cache.ts` & `pinned-reth-quote-backend.ts` pass-scoped memoization.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::path::Path;
use std::sync::{Arc, RwLock};

use alloy_primitives::{Address, B256, Bytes, KECCAK256_EMPTY, U256};
use mev_contracts::{BlockHeaderSummary, RuntimeClock};
use mev_revm::exec_facts::{DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP, ExecFact};
use mev_revm::revm_types::{
    MISS_KIND_ACCOUNT, MISS_KIND_BLOCK_HASH, MISS_KIND_CODE, MISS_KIND_STORAGE,
    WireMdbxAccountOverride, WireMdbxR2CallInput, WireTargetEnv,
};
use mev_revm::state_db::{
    L0Overlay, RethAccount, StateDbView, decode_compact_bytecode, encode_compact_bytecode,
};
use mev_revm::{
    MdbxThreadPolicy, OfflineSqliteStateFixture as CanonicalOfflineSqliteStateFixture,
    RevmCoreInner, SqliteFixtureAccount, SqliteFixtureError, StateDb, StateDbError,
    assert_mdbx_ro_thread_allowed, is_hot_in_flight, shared_bulk_pool, shared_hot_pool,
    yield_if_hot_in_flight,
};
use mev_selector_vm::declarative_execution::{fast_balance_of_calldata, hex_to_bytes_strict};
use mev_selector_vm::runtime::{
    RevmBlockContext, SingleLegQuoteOutcome, discover_erc20_balance_slot,
    quote_single_leg_botvm_revm, quote_single_leg_botvm_revm_with_slot, read_erc20_balance_revm,
};

// ─── Unified Backend Error & State Provider Trait ──────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PricingStateError {
    Sqlite(String),
    Mdbx(String),
    ThreadDisciplineViolation(String),
    MissingBlockHeader(u64),
    InvalidEncoding(String),
    RevmExecution(String),
}

impl fmt::Display for PricingStateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Sqlite(m) => write!(f, "sqlite state error: {m}"),
            Self::Mdbx(m) => write!(f, "mdbx state error: {m}"),
            Self::ThreadDisciplineViolation(m) => write!(f, "{m}"),
            Self::MissingBlockHeader(n) => write!(f, "missing block header {n}"),
            Self::InvalidEncoding(m) => write!(f, "state encoding error: {m}"),
            Self::RevmExecution(m) => write!(f, "revm execution error: {m}"),
        }
    }
}

impl std::error::Error for PricingStateError {}

impl From<StateDbError> for PricingStateError {
    fn from(err: StateDbError) -> Self {
        match err {
            StateDbError::ThreadDisciplineViolation(m) => Self::ThreadDisciplineViolation(m),
            other => Self::Mdbx(other.to_string()),
        }
    }
}

impl From<SqliteFixtureError> for PricingStateError {
    fn from(err: SqliteFixtureError) -> Self {
        match err {
            SqliteFixtureError::Sqlite(m) => Self::Sqlite(m),
            SqliteFixtureError::MissingBlockHeader(n) => Self::MissingBlockHeader(n),
            SqliteFixtureError::InvalidEncoding(m) => Self::InvalidEncoding(m),
        }
    }
}

/// Pure-Rust pinned account record (decoupled from direct `revm` crate types).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinnedAccountState {
    pub nonce: u64,
    pub balance: U256,
    pub code_hash: B256,
    pub code: Option<Vec<u8>>,
}

impl From<SqliteFixtureAccount> for PinnedAccountState {
    fn from(acct: SqliteFixtureAccount) -> Self {
        Self {
            nonce: acct.nonce,
            balance: acct.balance,
            code_hash: acct.code_hash,
            code: acct.code,
        }
    }
}

/// Pure-Rust point-in-time Ethereum state reader at a pinned block height/hash.
pub trait PinnedStateProvider: Send + Sync {
    fn block_number(&self) -> u64;
    fn block_header(&self) -> Result<BlockHeaderSummary, PricingStateError>;
    fn revm_block_context(&self) -> Result<RevmBlockContext, PricingStateError>;
    /// Returns the canonical next-block simulation environment (`number = B + 1`,
    /// `timestamp = ts(B) + 12`) over state pinned at block `B`, matching `node-simulate-v1.ts:41`
    /// and `r2-local.ts:2064` for time-dependent vaults (e.g. ERC-4626 sUSDe vesting).
    fn revm_next_target_block_context(&self) -> Result<RevmBlockContext, PricingStateError> {
        let mut ctx = self.revm_block_context()?;
        ctx.number = ctx.number.saturating_add(1);
        ctx.timestamp = ctx.timestamp.saturating_add(12);
        ctx.spec_id = RevmBlockContext::mainnet_spec_for_timestamp(ctx.timestamp);
        Ok(ctx)
    }
    fn read_account(&self, address: Address) -> Result<Option<PinnedAccountState>, PricingStateError>;
    fn read_bytecode(&self, code_hash: B256) -> Result<Option<Vec<u8>>, PricingStateError>;
    fn read_storage(&self, address: Address, slot: U256) -> Result<U256, PricingStateError>;
    fn read_block_hash(&self, number: u64) -> Result<B256, PricingStateError>;
}

impl<P: PinnedStateProvider + ?Sized> PinnedStateProvider for Arc<P> {
    fn block_number(&self) -> u64 {
        (**self).block_number()
    }

    fn block_header(&self) -> Result<BlockHeaderSummary, PricingStateError> {
        (**self).block_header()
    }

    fn revm_block_context(&self) -> Result<RevmBlockContext, PricingStateError> {
        (**self).revm_block_context()
    }

    fn read_account(&self, address: Address) -> Result<Option<PinnedAccountState>, PricingStateError> {
        (**self).read_account(address)
    }

    fn read_bytecode(&self, code_hash: B256) -> Result<Option<Vec<u8>>, PricingStateError> {
        (**self).read_bytecode(code_hash)
    }

    fn read_storage(&self, address: Address, slot: U256) -> Result<U256, PricingStateError> {
        (**self).read_storage(address, slot)
    }

    fn read_block_hash(&self, number: u64) -> Result<B256, PricingStateError> {
        (**self).read_block_hash(number)
    }
}

// ─── Offline SQLite State Fixture Backend (0 Alchemy CU, D7 Canonical Delegation) ──

/// Read-only handle to a rescued R0-A+ SQLite state fixture database (`D7`), delegating all
/// SQLite connections and queries directly to canonical `mev_revm::OfflineSqliteStateFixture`.
/// Create per-block pinned views via [`OfflineSqliteStateFixture::pin_block`].
pub struct OfflineSqliteStateFixture {
    inner: CanonicalOfflineSqliteStateFixture,
}

impl OfflineSqliteStateFixture {
    /// Opens a read-only SQLite state fixture (`state-snapshot-*.sqlite`).
    pub fn open_readonly(path: impl AsRef<Path>) -> Result<Arc<Self>, PricingStateError> {
        let inner = CanonicalOfflineSqliteStateFixture::open_readonly(path)
            .map_err(PricingStateError::from)?;
        Ok(Arc::new(Self { inner }))
    }

    /// Wraps an already-opened canonical `mev_revm::OfflineSqliteStateFixture`.
    pub fn from_inner(inner: CanonicalOfflineSqliteStateFixture) -> Arc<Self> {
        Arc::new(Self { inner })
    }

    /// Returns the underlying canonical `mev_revm::OfflineSqliteStateFixture`.
    #[inline]
    pub fn inner(&self) -> &CanonicalOfflineSqliteStateFixture {
        &self.inner
    }

    pub fn path(&self) -> &Path {
        self.inner.path()
    }

    pub fn base_block(&self) -> u64 {
        self.inner.base_block()
    }

    /// Reads the canonical header summary for `block_number` from the SQLite `headers` table.
    pub fn block_header(&self, block_number: u64) -> Result<BlockHeaderSummary, PricingStateError> {
        self.inner
            .block_header(block_number)
            .map_err(PricingStateError::from)
    }

    /// Reads the `RevmBlockContext` (including coinbase & prevrandao when present in `header_json`).
    pub fn revm_block_context(
        &self,
        block_number: u64,
    ) -> Result<RevmBlockContext, PricingStateError> {
        let (header, coinbase, prevrandao) = self
            .inner
            .block_header_with_env(block_number)
            .map_err(PricingStateError::from)?;
        Ok(RevmBlockContext {
            number: header.number,
            timestamp: header.timestamp_sec,
            gas_limit: header.gas_limit,
            basefee: header.base_fee_per_gas_wei as u64,
            coinbase,
            prevrandao,
            spec_id: RevmBlockContext::mainnet_spec_for_timestamp(header.timestamp_sec),
        })
    }

    /// Lists all `(address, slot, value)` storage mutations recorded in `block_storage_deltas`
    /// for `block_number`.
    pub fn storage_deltas_at_block(
        &self,
        block_number: u64,
    ) -> Result<Vec<(Address, B256, U256)>, PricingStateError> {
        self.inner
            .storage_deltas_at_block(block_number)
            .map_err(PricingStateError::from)
    }

    /// Creates a point-in-time pinned state reader view at `block_number`.
    pub fn pin_block(self: &Arc<Self>, block_number: u64) -> OfflineSqliteStateBackend {
        OfflineSqliteStateBackend {
            fixture: Arc::clone(self),
            block_number,
        }
    }

    fn read_account_at(
        &self,
        address: Address,
        block_number: u64,
    ) -> Result<Option<PinnedAccountState>, PricingStateError> {
        self.inner
            .read_account_at_block(address, block_number)
            .map(|opt| opt.map(PinnedAccountState::from))
            .map_err(PricingStateError::from)
    }

    fn read_code_by_hash(&self, code_hash: B256) -> Result<Option<Vec<u8>>, PricingStateError> {
        self.inner
            .read_bytecode(code_hash)
            .map_err(PricingStateError::from)
    }

    fn read_storage_at(
        &self,
        address: Address,
        index: U256,
        block_number: u64,
    ) -> Result<U256, PricingStateError> {
        self.inner
            .read_storage_at_block(address, index, block_number)
            .map_err(PricingStateError::from)
    }

    fn read_block_hash(&self, number: u64) -> Result<B256, PricingStateError> {
        self.inner
            .read_block_hash(number)
            .map_err(PricingStateError::from)
    }
}

/// Point-in-time pinned [`PinnedStateProvider`] view backed by [`OfflineSqliteStateFixture`].
#[derive(Clone)]
pub struct OfflineSqliteStateBackend {
    fixture: Arc<OfflineSqliteStateFixture>,
    block_number: u64,
}

impl OfflineSqliteStateBackend {
    pub fn fixture(&self) -> &Arc<OfflineSqliteStateFixture> {
        &self.fixture
    }
}

impl PinnedStateProvider for OfflineSqliteStateBackend {
    fn block_number(&self) -> u64 {
        self.block_number
    }

    fn block_header(&self) -> Result<BlockHeaderSummary, PricingStateError> {
        self.fixture.block_header(self.block_number)
    }

    fn revm_block_context(&self) -> Result<RevmBlockContext, PricingStateError> {
        self.fixture.revm_block_context(self.block_number)
    }

    fn read_account(&self, address: Address) -> Result<Option<PinnedAccountState>, PricingStateError> {
        self.fixture.read_account_at(address, self.block_number)
    }

    fn read_bytecode(&self, code_hash: B256) -> Result<Option<Vec<u8>>, PricingStateError> {
        self.fixture.read_code_by_hash(code_hash)
    }

    fn read_storage(&self, address: Address, slot: U256) -> Result<U256, PricingStateError> {
        self.fixture.read_storage_at(address, slot, self.block_number)
    }

    fn read_block_hash(&self, number: u64) -> Result<B256, PricingStateError> {
        self.fixture.read_block_hash(number)
    }
}

// ─── Composable Overlay StateDb (R-25 & Reorg Simulation) ──────────────────

/// In-memory account & storage overlay atop any [`PinnedStateProvider`].
#[derive(Clone)]
pub struct OverlayStateDb<P> {
    base: P,
    accounts: BTreeMap<Address, PinnedAccountState>,
    storage: BTreeMap<(Address, U256), U256>,
    block_hashes: BTreeMap<u64, B256>,
    header_override: Option<BlockHeaderSummary>,
}

impl<P> OverlayStateDb<P> {
    pub fn new(base: P) -> Self {
        Self {
            base,
            accounts: BTreeMap::new(),
            storage: BTreeMap::new(),
            block_hashes: BTreeMap::new(),
            header_override: None,
        }
    }

    pub fn with_storage_override(mut self, address: Address, slot: U256, value: U256) -> Self {
        self.storage.insert((address, slot), value);
        self
    }

    pub fn with_header_override(mut self, header: BlockHeaderSummary) -> Self {
        self.block_hashes.insert(header.number, header.hash);
        self.header_override = Some(header);
        self
    }

    pub fn set_storage(&mut self, address: Address, slot: U256, value: U256) {
        self.storage.insert((address, slot), value);
    }

    pub fn set_account(&mut self, address: Address, info: PinnedAccountState) {
        self.accounts.insert(address, info);
    }

    pub fn set_block_hash(&mut self, number: u64, hash: B256) {
        self.block_hashes.insert(number, hash);
    }
}

impl<P: PinnedStateProvider> PinnedStateProvider for OverlayStateDb<P> {
    fn block_number(&self) -> u64 {
        self.header_override
            .as_ref()
            .map(|h| h.number)
            .unwrap_or_else(|| self.base.block_number())
    }

    fn block_header(&self) -> Result<BlockHeaderSummary, PricingStateError> {
        if let Some(h) = &self.header_override {
            return Ok(h.clone());
        }
        self.base.block_header()
    }

    fn revm_block_context(&self) -> Result<RevmBlockContext, PricingStateError> {
        self.base.revm_block_context()
    }

    fn read_account(&self, address: Address) -> Result<Option<PinnedAccountState>, PricingStateError> {
        if let Some(info) = self.accounts.get(&address) {
            return Ok(Some(info.clone()));
        }
        self.base.read_account(address)
    }

    fn read_bytecode(&self, code_hash: B256) -> Result<Option<Vec<u8>>, PricingStateError> {
        for acct in self.accounts.values() {
            if acct.code_hash == code_hash {
                if let Some(code) = &acct.code {
                    return Ok(Some(code.clone()));
                }
            }
        }
        self.base.read_bytecode(code_hash)
    }

    fn read_storage(&self, address: Address, slot: U256) -> Result<U256, PricingStateError> {
        if let Some(val) = self.storage.get(&(address, slot)) {
            return Ok(*val);
        }
        self.base.read_storage(address, slot)
    }

    fn read_block_hash(&self, number: u64) -> Result<B256, PricingStateError> {
        if let Some(h) = self.block_hashes.get(&number) {
            return Ok(*h);
        }
        self.base.read_block_hash(number)
    }
}

// ─── Demand-Fetched Pinned REVM Single-Leg BotVM Executor ──────────────────

/// Result of one demand-fetched single-leg BotVM `execSubscript` quote on a [`PinnedStateProvider`].
#[derive(Debug, Clone)]
pub struct PinnedSingleLegQuote {
    pub amount_in: U256,
    pub amount_out: Option<U256>,
    pub amount_spent: Option<U256>,
    pub gas_used: u64,
    pub exec_fact: ExecFact,
    pub executed_at_ms: u64,
    pub demand_fetch_rounds: usize,
}

fn target_env_from_context(block: &RevmBlockContext) -> WireTargetEnv {
    WireTargetEnv {
        number: block.number,
        timestamp: block.timestamp,
        gas_limit: block.gas_limit.max(30_000_000),
        base_fee_per_gas: block.basefee,
        fee_recipient: block.coinbase,
        prevrandao: Some(block.prevrandao),
        excess_blob_gas: 0,
    }
}

fn seed_pinned_account_into_state_db(
    state_db: &StateDb,
    parent_hash: B256,
    addr: Address,
    acct: Option<&PinnedAccountState>,
) -> Result<(), PricingStateError> {
    let (info_opt, bc_opt) = match acct {
        Some(a) => {
            let bc_opt = match a.code.as_deref() {
                Some(raw) if !raw.is_empty() => {
                    let compact = encode_compact_bytecode(raw);
                    Some(decode_compact_bytecode(&compact).map_err(PricingStateError::from)?)
                }
                _ => None,
            };
            let code_hash = if a.code_hash != B256::ZERO && a.code_hash != KECCAK256_EMPTY {
                a.code_hash
            } else if let Some(ref bc) = bc_opt {
                bc.hash_slow()
            } else {
                KECCAK256_EMPTY
            };
            let reth = RethAccount {
                nonce: a.nonce,
                balance: a.balance,
                code_hash,
            };
            (Some(reth.to_account_info()), bc_opt)
        }
        None => (None, None),
    };
    state_db
        .insert_memory_account(parent_hash, addr, info_opt, bc_opt)
        .map_err(PricingStateError::from)
}

fn parse_trailing_u64(msg: &str) -> Option<u64> {
    msg.split_whitespace().last()?.parse::<u64>().ok()
}

fn init_demand_fetch_revm_core<P: PinnedStateProvider>(
    provider: &P,
    block_ctx: &RevmBlockContext,
    parent_hash: B256,
) -> Result<(RevmCoreInner, WireTargetEnv), PricingStateError> {
    let engine = RevmCoreInner::new_memory_only_inproc(1)
        .map_err(PricingStateError::RevmExecution)?;
    let target_env = target_env_from_context(block_ctx);
    let mut base_block_hashes = Vec::new();
    let max_h = provider.block_number();
    let start_h = block_ctx.number.saturating_sub(256);
    for bn in start_h..=max_h {
        if let Ok(bh) = provider.read_block_hash(bn) {
            if bh != B256::ZERO {
                base_block_hashes.push((bn, bh));
            }
        }
    }
    engine.state_db().init_memory_block_state(
        provider.block_number(),
        parent_hash,
        &base_block_hashes,
    );
    Ok((engine, target_env))
}

#[allow(clippy::too_many_arguments)]
fn execute_envelope_demand_fetch<P: PinnedStateProvider>(
    engine: &RevmCoreInner,
    provider: &P,
    parent_hash: B256,
    target_env: &WireTargetEnv,
    local_overrides: &[WireMdbxAccountOverride],
    calls: &[WireMdbxR2CallInput],
    observed_storage_misses: Option<&mut Vec<(Address, U256)>>,
) -> Result<(mev_revm::revm_types::WireEnvelopeOutcome, usize), PricingStateError> {
    let mut provider_err: Option<PricingStateError> = None;
    let res = engine.execute_envelope_demand_fetch(
        1,
        parent_hash,
        target_env,
        None,
        local_overrides,
        calls,
        256,
        |miss, state_db| match miss.kind {
            MISS_KIND_ACCOUNT => {
                let Some(addr) = miss.address else {
                    return Err(format!("account miss without address: {}", miss.message));
                };
                let acct = match provider.read_account(addr) {
                    Ok(a) => a,
                    Err(e) => {
                        let msg = e.to_string();
                        provider_err = Some(e);
                        return Err(msg);
                    }
                };
                if let Err(e) =
                    seed_pinned_account_into_state_db(state_db, parent_hash, addr, acct.as_ref())
                {
                    let msg = e.to_string();
                    provider_err = Some(e);
                    return Err(msg);
                }
                Ok(true)
            }
            MISS_KIND_STORAGE => {
                let (Some(addr), Some(slot)) = (miss.address, miss.slot) else {
                    return Err(format!(
                        "storage miss without (addr, slot): {}",
                        miss.message
                    ));
                };
                let val = match provider.read_storage(addr, slot) {
                    Ok(v) => v,
                    Err(e) => {
                        let msg = e.to_string();
                        provider_err = Some(e);
                        return Err(msg);
                    }
                };
                state_db
                    .insert_memory_storage(parent_hash, addr, slot, val)
                    .map_err(|e| e.to_string())?;
                Ok(true)
            }
            MISS_KIND_BLOCK_HASH => {
                let bn = miss
                    .slot
                    .and_then(|s| u64::try_from(s).ok())
                    .or_else(|| parse_trailing_u64(&miss.message))
                    .ok_or_else(|| format!("unparseable blockhash miss: {}", miss.message))?;
                let bh = match provider.read_block_hash(bn) {
                    Ok(h) => h,
                    Err(e) => {
                        let msg = e.to_string();
                        provider_err = Some(e);
                        return Err(msg);
                    }
                };
                state_db
                    .insert_memory_block_hash(parent_hash, bn, bh)
                    .map_err(|e| e.to_string())?;
                Ok(true)
            }
            MISS_KIND_CODE => {
                let Some(code_slot) = miss.slot else {
                    return Err(format!("unexpected standalone code miss: {}", miss.message));
                };
                let code_hash = B256::from(code_slot.to_be_bytes::<32>());
                let raw_opt = match provider.read_bytecode(code_hash) {
                    Ok(b) => b,
                    Err(e) => {
                        let msg = e.to_string();
                        provider_err = Some(e);
                        return Err(msg);
                    }
                };
                let Some(raw) = raw_opt else {
                    return Err(format!("unexpected standalone code miss: {}", miss.message));
                };
                let compact = encode_compact_bytecode(&raw);
                let bc = decode_compact_bytecode(&compact).map_err(|e| e.to_string())?;
                state_db.cache_bytecode(bc);
                Ok(true)
            }
            other => Err(format!("unknown miss kind {other}: {}", miss.message)),
        },
    );
    match res {
        Ok((outcome, rounds, missed_slots)) => {
            if let Some(out_slots) = observed_storage_misses {
                out_slots.extend(missed_slots);
            }
            Ok((outcome, rounds))
        }
        Err(msg) => {
            if let Some(err) = provider_err {
                Err(err)
            } else {
                Err(PricingStateError::RevmExecution(msg))
            }
        }
    }
}

/// Demand-fetched single-leg BotVM `execSubscript(bytes)` executor over any [`PinnedStateProvider`]
/// (including [`OfflineSqliteStateBackend`] and [`OverlayStateDb`]), measuring BOTH exact
/// `amount_out` (`0 wei`) AND exact `amount_spent` (`<99%` partial-fill detection) and validating
/// via `mev_selector_vm::runtime::quote_single_leg_botvm_revm`.
pub struct PinnedRevmExecutor {
    cache: Arc<PoolStateCache>,
}

impl Default for PinnedRevmExecutor {
    fn default() -> Self {
        Self::new(Arc::new(PoolStateCache::new(B256::ZERO, 65_536)))
    }
}

impl PinnedRevmExecutor {
    pub fn new(cache: Arc<PoolStateCache>) -> Self {
        Self { cache }
    }

    pub fn cache(&self) -> &Arc<PoolStateCache> {
        &self.cache
    }

    /// Discovers the exact storage `(contract_addr, slot_key)` backing `token.balanceOf(holder)`
    /// via demand-fetched `MISS_KIND_STORAGE` tracing + sentinel verification (cached across calls).
    pub fn discover_erc20_balance_slot<P: PinnedStateProvider>(
        &self,
        provider: &P,
        token: Address,
        holder: Address,
    ) -> Result<Option<(Address, U256)>, PricingStateError> {
        if token == Address::ZERO {
            return Ok(None);
        }
        if let Some(cached) = self.cache.get_balance_slot(token, holder) {
            return Ok(Some(cached));
        }
        let header = provider.block_header()?;
        let block_ctx = provider.revm_block_context()?;
        let (engine, target_env) = init_demand_fetch_revm_core(provider, &block_ctx, header.hash)?;

        let cd = hex_to_bytes_strict(
            &fast_balance_of_calldata(&format!("{holder:#x}"))
                .map_err(PricingStateError::InvalidEncoding)?,
        )
        .map_err(PricingStateError::InvalidEncoding)?;
        let call = WireMdbxR2CallInput {
            from: Address::ZERO,
            to: token,
            value: U256::ZERO,
            gas_limit: 250_000,
            gas_price: Some(block_ctx.basefee),
            data: Bytes::from(cd),
        };
        let mut observed_slots = Vec::new();
        let gas_donor_ov = WireMdbxAccountOverride {
            address: Address::ZERO,
            balance: Some(U256::from(100_000_000_000_000_000_000_u128)),
            nonce: None,
            inline_code: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
        };
        let (probe, _) = execute_envelope_demand_fetch(
            &engine,
            provider,
            header.hash,
            &target_env,
            std::slice::from_ref(&gas_donor_ov),
            std::slice::from_ref(&call),
            Some(&mut observed_slots),
        )?;
        let Some(first) = probe.calls.first() else {
            return Ok(None);
        };
        if !first.status_ok || first.return_data.len() < 32 {
            return Ok(None);
        }

        let sentinel = U256::from(0x1234_5678_9abc_def0_u64);
        for (slot_addr, slot_key) in observed_slots {
            let ovs = vec![
                gas_donor_ov.clone(),
                WireMdbxAccountOverride {
                    address: slot_addr,
                    balance: None,
                    nonce: None,
                    inline_code: None,
                    code_bundle_id: None,
                    state_clear: false,
                    state_diff: vec![(slot_key, sentinel)],
                },
            ];
            let (check, _) = execute_envelope_demand_fetch(
                &engine,
                provider,
                header.hash,
                &target_env,
                &ovs,
                std::slice::from_ref(&call),
                None,
            )?;
            if let Some(c0) = check.calls.first() {
                if c0.status_ok
                    && c0.return_data.len() >= 32
                    && U256::from_be_slice(&c0.return_data[..32]) == sentinel
                {
                    self.cache.insert_balance_slot(token, holder, (slot_addr, slot_key));
                    return Ok(Some((slot_addr, slot_key)));
                }
            }
        }
        Ok(None)
    }

    /// Quotes a single-leg BotVM `execSubscript(bytes)` swap at `provider`'s pinned block,
    /// demand-fetching only the exact touched accounts & storage slots from `provider` (0 CU),
    /// measuring exact `amount_spent` and verifying exact `amount_out` + `ExecFact` through
    /// `mev_selector_vm::runtime::quote_single_leg_botvm_revm`.
    #[allow(clippy::too_many_arguments)]
    pub fn quote_single_leg_botvm<P: PinnedStateProvider>(
        &self,
        provider: &P,
        executor: Address,
        caller: Option<Address>,
        token_in: Address,
        token_out: Address,
        amount_in: U256,
        subscript_calldata: &[u8],
        gas_limit: Option<u64>,
        clock: &dyn RuntimeClock,
    ) -> Result<PinnedSingleLegQuote, PricingStateError> {
        let header = provider.block_header()?;
        let block_ctx = provider.revm_next_target_block_context()?;
        let gas_cap = gas_limit.unwrap_or(DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP);
        let effective_caller = caller.unwrap_or(executor);

        let (engine, target_env) = init_demand_fetch_revm_core(provider, &block_ctx, header.hash)?;

        // Preload executor (and caller) account so seeded StateDb always has it.
        let exec_acct = provider.read_account(executor)?;
        seed_pinned_account_into_state_db(
            engine.state_db(),
            header.hash,
            executor,
            exec_acct.as_ref(),
        )?;
        if effective_caller != executor {
            let caller_acct = provider.read_account(effective_caller)?;
            seed_pinned_account_into_state_db(
                engine.state_db(),
                header.hash,
                effective_caller,
                caller_acct.as_ref(),
            )?;
        }

        // Step 1: Discover & seed token_in balance slot (or native ETH balance).
        let mut local_overrides = Vec::new();
        let gas_cushion = U256::from(100_000_000_000_000_000_000_u128);
        let cur_exec_eth = exec_acct.as_ref().map(|a| a.balance).unwrap_or(U256::ZERO);

        if token_in == Address::ZERO {
            local_overrides.push(WireMdbxAccountOverride {
                address: executor,
                balance: Some(cur_exec_eth.saturating_add(amount_in).saturating_add(gas_cushion)),
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            });
            if effective_caller != executor {
                local_overrides.push(WireMdbxAccountOverride {
                    address: effective_caller,
                    balance: Some(gas_cushion),
                    nonce: None,
                    inline_code: None,
                    code_bundle_id: None,
                    state_clear: false,
                    state_diff: Vec::new(),
                });
            }
        } else {
            let Some((slot_addr, slot_key)) =
                self.discover_erc20_balance_slot(provider, token_in, executor)?
            else {
                return Ok(PinnedSingleLegQuote {
                    amount_in,
                    amount_out: None,
                    amount_spent: None,
                    gas_used: 0,
                    exec_fact: ExecFact::InfraError {
                        stage: "balance_slot_discovery".to_string(),
                        code: "SLOT_NOT_FOUND".to_string(),
                        message: format!("could not discover balanceOf slot for {token_in:#x}"),
                    },
                    executed_at_ms: clock.now_unix_ms(),
                    demand_fetch_rounds: 0,
                });
            };
            let cur_slot_val = provider.read_storage(slot_addr, slot_key)?;
            engine
                .state_db()
                .insert_memory_storage(header.hash, slot_addr, slot_key, cur_slot_val)
                .map_err(PricingStateError::from)?;
            if let Ok(slot_acct) = provider.read_account(slot_addr) {
                seed_pinned_account_into_state_db(
                    engine.state_db(),
                    header.hash,
                    slot_addr,
                    slot_acct.as_ref(),
                )?;
            }
            local_overrides.push(WireMdbxAccountOverride {
                address: slot_addr,
                balance: None,
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_clear: false,
                state_diff: vec![(slot_key, cur_slot_val.saturating_add(amount_in))],
            });
            local_overrides.push(WireMdbxAccountOverride {
                address: effective_caller,
                balance: Some(gas_cushion),
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            });
        }
        // Ensure Address::ZERO has gas cushion for balanceOf calls.
        local_overrides.push(WireMdbxAccountOverride {
            address: Address::ZERO,
            balance: Some(gas_cushion),
            nonce: None,
            inline_code: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: Vec::new(),
        });

        let bal_cd = hex_to_bytes_strict(
            &fast_balance_of_calldata(&format!("{executor:#x}"))
                .map_err(PricingStateError::InvalidEncoding)?,
        )
        .map_err(PricingStateError::InvalidEncoding)?;
        let bal_bytes = Bytes::from(bal_cd);

        let mut calls = Vec::new();
        let idx_pre_in = if token_in != Address::ZERO {
            let idx = calls.len();
            calls.push(WireMdbxR2CallInput {
                from: Address::ZERO,
                to: token_in,
                value: U256::ZERO,
                gas_limit: 250_000,
                gas_price: Some(block_ctx.basefee),
                data: bal_bytes.clone(),
            });
            Some(idx)
        } else {
            None
        };
        let idx_pre_out = if token_out != Address::ZERO {
            let idx = calls.len();
            calls.push(WireMdbxR2CallInput {
                from: Address::ZERO,
                to: token_out,
                value: U256::ZERO,
                gas_limit: 250_000,
                gas_price: Some(block_ctx.basefee),
                data: bal_bytes.clone(),
            });
            Some(idx)
        } else {
            None
        };
        let idx_exec = calls.len();
        calls.push(WireMdbxR2CallInput {
            from: effective_caller,
            to: executor,
            value: U256::ZERO,
            gas_limit: gas_cap,
            gas_price: Some(block_ctx.basefee),
            data: Bytes::copy_from_slice(subscript_calldata),
        });
        let idx_post_in = if token_in != Address::ZERO {
            let idx = calls.len();
            calls.push(WireMdbxR2CallInput {
                from: Address::ZERO,
                to: token_in,
                value: U256::ZERO,
                gas_limit: 250_000,
                gas_price: Some(block_ctx.basefee),
                data: bal_bytes.clone(),
            });
            Some(idx)
        } else {
            None
        };
        let idx_post_out = if token_out != Address::ZERO {
            let idx = calls.len();
            calls.push(WireMdbxR2CallInput {
                from: Address::ZERO,
                to: token_out,
                value: U256::ZERO,
                gas_limit: 250_000,
                gas_price: Some(block_ctx.basefee),
                data: bal_bytes,
            });
            Some(idx)
        } else {
            None
        };

        let (envelope_out, rounds) = execute_envelope_demand_fetch(
            &engine,
            provider,
            header.hash,
            &target_env,
            &local_overrides,
            &calls,
            None,
        )?;

        // Compute exact `amount_spent` from ERC-20 pre/post balanceOf delta when available.
        let inproc_amount_spent = match (idx_pre_in, idx_post_in) {
            (Some(i_pre), Some(i_post)) => {
                match (envelope_out.calls.get(i_pre), envelope_out.calls.get(i_post)) {
                    (Some(c_pre), Some(c_post))
                        if c_pre.status_ok
                            && c_post.status_ok
                            && c_pre.return_data.len() >= 32
                            && c_post.return_data.len() >= 32 =>
                    {
                        let pre = U256::from_be_slice(&c_pre.return_data[..32]);
                        let post = U256::from_be_slice(&c_post.return_data[..32]);
                        Some(pre.saturating_sub(post))
                    }
                    _ => None,
                }
            }
            _ => None,
        };

        let inproc_amount_out = match (idx_pre_out, idx_post_out) {
            (Some(i_pre), Some(i_post)) => {
                match (envelope_out.calls.get(i_pre), envelope_out.calls.get(i_post)) {
                    (Some(c_pre), Some(c_post))
                        if c_pre.status_ok
                            && c_post.status_ok
                            && c_pre.return_data.len() >= 32
                            && c_post.return_data.len() >= 32 =>
                    {
                        let pre = U256::from_be_slice(&c_pre.return_data[..32]);
                        let post = U256::from_be_slice(&c_post.return_data[..32]);
                        Some(post.saturating_sub(pre))
                    }
                    _ => None,
                }
            }
            _ => None,
        };

        let exec_call_ok = envelope_out
            .calls
            .get(idx_exec)
            .is_some_and(|c| c.status_ok);

        // P1-01: NEVER silently replace failed ERC-20 `balanceOf` reads with `0` or prior balance.
        // If execution succeeded, both pre- and post-execution balance reads must be valid.
        if exec_call_ok {
            if token_in != Address::ZERO && inproc_amount_spent.is_none() {
                return Err(PricingStateError::RevmExecution(format!(
                    "indeterminate quote: ERC-20 token_in ({token_in:#x}) balanceOf read failed"
                )));
            }
            if token_out != Address::ZERO && inproc_amount_out.is_none() {
                return Err(PricingStateError::RevmExecution(format!(
                    "indeterminate quote: ERC-20 token_out ({token_out:#x}) balanceOf read failed"
                )));
            }
        }

        // Run canonical `mev_selector_vm::runtime::quote_single_leg_botvm_revm` directly over the
        // demand-fetched `RevmCoreInner::state_db()` (exact ExecFact + native ETH!).
        let l0 = L0Overlay::new();
        let view = engine
            .state_db()
            .view(header.hash, &l0)
            .map_err(PricingStateError::from)?;
        let svm_out: SingleLegQuoteOutcome = quote_single_leg_botvm_revm(
            &view,
            &block_ctx,
            executor,
            token_in,
            token_out,
            amount_in,
            subscript_calldata,
            gas_limit,
            clock,
        )
        .map_err(PricingStateError::RevmExecution)?;

        if matches!(svm_out.exec_fact, ExecFact::InfraError { .. }) {
            return Err(PricingStateError::RevmExecution(format!(
                "indeterminate quote infra error: {:?}",
                svm_out.exec_fact
            )));
        }

        let amount_out = if svm_out.amount_out.is_some() {
            svm_out.amount_out
        } else if exec_call_ok {
            inproc_amount_out.filter(|v| *v > U256::ZERO)
        } else {
            None
        };
        let amount_spent = svm_out.amount_spent.or(inproc_amount_spent);
        if exec_call_ok && amount_out.is_some() && amount_spent.is_none() {
            return Err(PricingStateError::RevmExecution(
                "indeterminate quote: missing amount_spent balance evidence".to_string(),
            ));
        }

        Ok(PinnedSingleLegQuote {
            amount_in: svm_out.amount_in,
            amount_out,
            amount_spent,
            gas_used: svm_out.gas_used,
            exec_fact: svm_out.exec_fact,
            executed_at_ms: svm_out.executed_at_ms,
            demand_fetch_rounds: rounds,
        })
    }
}

// ─── Live Pinned Reth MDBX Backend (R-29 + R-03 Enforced) ──────────────────

/// Returns `true` when an MDBX/REVM error reflects a transient `ReadOnlyMmap` seqlock
/// collision during a live concurrent Reth block commit (safe to retry cleanly on a fresh view).
pub fn is_transient_mdbx_seqlock_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("concurrentmutation")
        || lower.contains("concurrent_mutation")
        || lower.contains("seqlock")
        || lower.contains("mdbx txnid advanced")
        || lower.contains("no steady mdbx meta page")
}

/// Borrowed single-leg BotVM quote parameters for [`LiveMdbxStateBackend::quote_single_leg_botvm_batch`].
#[derive(Debug, Clone, Copy)]
pub struct BatchSingleLegQuoteInput<'a> {
    pub token_in: Address,
    pub token_out: Address,
    pub amount_in: U256,
    pub subscript_calldata: &'a [u8],
}

#[allow(clippy::large_enum_variant)]
enum ViewQuoteAttempt {
    Done(SingleLegQuoteOutcome),
    SeqlockRetry(PricingStateError),
    Fatal(PricingStateError),
}

/// Live pinned Reth MDBX state backend strictly enforcing R-29 fixed-thread-slot discipline:
/// MDBX RO transactions are permitted ONLY inside `mev-hot-*` (`HOT_POOL`) and `mev-bulk-*`
/// (`BULK_POOL`) worker threads; Tokio/Journal/SQLite threads are rejected fail-closed!
#[derive(Clone)]
pub struct LiveMdbxStateBackend {
    state_db: Arc<StateDb>,
    pinned_block_number: u64,
    pinned_block_hash: B256,
    thread_policy: MdbxThreadPolicy,
    cold_start_tip_following: bool,
    pool_state_cache: Option<Arc<PoolStateCache>>,
}

impl LiveMdbxStateBackend {
    pub fn new(
        state_db: Arc<StateDb>,
        pinned_block_number: u64,
        pinned_block_hash: B256,
    ) -> Self {
        Self {
            state_db,
            pinned_block_number,
            pinned_block_hash,
            thread_policy: MdbxThreadPolicy::StrictPoolOnly,
            cold_start_tip_following: false,
            pool_state_cache: None,
        }
    }

    /// Opts into reading the latest persisted MDBX tip `meta_txnid` strictly for multi-second
    /// initial cold-start L0 pricing (`--fresh-prices`) across ~178k edges so a live 12s slot
    /// rollover mid-scan does not abort with `StaleTip`.
    pub fn with_cold_start_tip_following(mut self) -> Self {
        self.cold_start_tip_following = true;
        self
    }

    /// Attaches a shared [`PoolStateCache`] so immutable `(token, executor)` ERC-20 balance slots
    /// are discovered once and reused across cold-start and per-block quoting.
    pub fn with_pool_state_cache(mut self, cache: Arc<PoolStateCache>) -> Self {
        self.pool_state_cache = Some(cache);
        self
    }

    pub fn pinned_block_number(&self) -> u64 {
        self.pinned_block_number
    }

    pub fn pinned_block_hash(&self) -> B256 {
        self.pinned_block_hash
    }

    /// Executes an MDBX read batch strictly inside `shared_bulk_pool()` (R-29), yielding before
    /// execution whenever `HOT_IN_FLIGHT > 0` (R-03) and dropping RO txns between chunks.
    pub fn run_on_bulk_pool<R, F>(&self, work: F) -> Result<R, PricingStateError>
    where
        R: Send,
        F: FnOnce(&Self) -> Result<R, PricingStateError> + Send,
    {
        // Fast path when already executing on an allowed `mev-bulk-*` / `mev-hot-*` Rayon worker
        // (avoids 178k redundant `shared_bulk_pool().install` bounces during parallel cold-start!).
        if assert_mdbx_ro_thread_allowed(self.thread_policy).is_ok() {
            if is_hot_in_flight() {
                yield_if_hot_in_flight();
            }
            return work(self);
        }
        let backend = self.clone();
        shared_bulk_pool().install(move || {
            if is_hot_in_flight() {
                yield_if_hot_in_flight();
            }
            assert_mdbx_ro_thread_allowed(backend.thread_policy)?;
            work(&backend)
        })
    }

    /// Executes an MDBX read batch strictly inside `shared_hot_pool()` (R-29).
    pub fn run_on_hot_pool<R, F>(&self, work: F) -> Result<R, PricingStateError>
    where
        R: Send,
        F: FnOnce(&Self) -> Result<R, PricingStateError> + Send,
    {
        let backend = self.clone();
        shared_hot_pool().install(move || {
            assert_mdbx_ro_thread_allowed(backend.thread_policy)?;
            work(&backend)
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn quote_one_on_view(
        &self,
        view: &StateDbView<'_>,
        block: &RevmBlockContext,
        executor: Address,
        token_in: Address,
        token_out: Address,
        amount_in: U256,
        calldata: &[u8],
        gas_limit: Option<u64>,
        clock: &(dyn RuntimeClock + Sync),
    ) -> ViewQuoteAttempt {
        // Look up or discover immutable `(token_in, executor)` balance slot without
        // ever caching a negative result (protects against transient seqlock races).
        let known_slot = if token_in == Address::ZERO {
            None
        } else if let Some(cached) = self
            .pool_state_cache
            .as_ref()
            .and_then(|c| c.get_balance_slot(token_in, executor))
        {
            Some(cached)
        } else if let Some(discovered) =
            discover_erc20_balance_slot(view, block, token_in, executor, clock)
        {
            if let Some(ref cache) = self.pool_state_cache {
                cache.insert_balance_slot(token_in, executor, discovered);
            }
            Some(discovered)
        } else {
            // Distinguish transient seqlock collision from genuine non-standard token:
            // if reading `balanceOf` itself fails with ConcurrentMutation, retry cleanly!
            if let Err(bal_err) = read_erc20_balance_revm(view, block, token_in, executor, clock) {
                if is_transient_mdbx_seqlock_error(&bal_err) {
                    return ViewQuoteAttempt::SeqlockRetry(PricingStateError::RevmExecution(
                        bal_err,
                    ));
                }
            }
            None
        };

        match quote_single_leg_botvm_revm_with_slot(
            view, block, executor, token_in, token_out, amount_in, calldata, gas_limit, clock,
            known_slot,
        ) {
            Ok(outcome) => {
                let is_seqlock_infra = matches!(
                    &outcome.exec_fact,
                    ExecFact::InfraError { message, .. }
                        if is_transient_mdbx_seqlock_error(message)
                );
                if is_seqlock_infra {
                    return ViewQuoteAttempt::SeqlockRetry(PricingStateError::Mdbx(
                        "seqlock collision during BotVM single-leg quote".to_string(),
                    ));
                }
                ViewQuoteAttempt::Done(outcome)
            }
            Err(err_msg) => {
                if is_transient_mdbx_seqlock_error(&err_msg) {
                    ViewQuoteAttempt::SeqlockRetry(PricingStateError::RevmExecution(err_msg))
                } else {
                    ViewQuoteAttempt::Fatal(PricingStateError::RevmExecution(err_msg))
                }
            }
        }
    }

    /// Executes a single-leg BotVM `execSubscript` quote directly against pinned `StateDbView`
    /// with a scoped per-quote `MdbxBatchTx` strictly inside an allowed `mev-bulk-*` / `mev-hot-*`
    /// pool thread (R-29 + R-03), cleanly retrying transient lock-free `ReadOnlyMmap` seqlock
    /// collisions during live concurrent Reth block commits.
    #[allow(clippy::too_many_arguments)]
    pub fn quote_single_leg_botvm(
        &self,
        block_ctx: &RevmBlockContext,
        executor: Address,
        token_in: Address,
        token_out: Address,
        amount_in: U256,
        subscript_calldata: &[u8],
        gas_limit: Option<u64>,
        clock: &(dyn RuntimeClock + Sync),
    ) -> Result<SingleLegQuoteOutcome, PricingStateError> {
        const MAX_SEQLOCK_QUOTE_ATTEMPTS: usize = 8;
        let block = block_ctx.clone();
        let calldata = subscript_calldata.to_vec();
        self.run_on_bulk_pool(|be| {
            let mut last_err: Option<PricingStateError> = None;
            for attempt in 0..MAX_SEQLOCK_QUOTE_ATTEMPTS {
                let l0 = L0Overlay::new();
                let outcome = if be.cold_start_tip_following {
                    let (tip_hash, mode, batch_tx) = match be
                        .state_db
                        .open_verified_batch_tx_for_latest_tip()
                        .map_err(PricingStateError::from)
                    {
                        Ok(triple) => triple,
                        Err(e) => {
                            if attempt + 1 < MAX_SEQLOCK_QUOTE_ATTEMPTS
                                && is_transient_mdbx_seqlock_error(&e.to_string())
                            {
                                last_err = Some(e);
                                std::thread::sleep(std::time::Duration::from_millis(
                                    15 * (attempt as u64 + 1),
                                ));
                                continue;
                            }
                            return Err(e);
                        }
                    };
                    let block_cache = be
                        .state_db
                        .block_cache_for_verified_mode(tip_hash, &mode);
                    let view = be.state_db.view_with_verified_mode_tx_and_cache(
                        tip_hash,
                        mode,
                        &l0,
                        batch_tx.as_ref(),
                        block_cache,
                    );
                    be.quote_one_on_view(
                        &view, &block, executor, token_in, token_out, amount_in, &calldata,
                        gas_limit, clock,
                    )
                } else {
                    let (mode, batch_tx) = match be
                        .state_db
                        .open_verified_batch_tx_for_parent(be.pinned_block_hash)
                        .map_err(PricingStateError::from)
                    {
                        Ok(pair) => pair,
                        Err(e) => {
                            if attempt + 1 < MAX_SEQLOCK_QUOTE_ATTEMPTS
                                && is_transient_mdbx_seqlock_error(&e.to_string())
                            {
                                last_err = Some(e);
                                std::thread::sleep(std::time::Duration::from_millis(
                                    15 * (attempt as u64 + 1),
                                ));
                                continue;
                            }
                            return Err(e);
                        }
                    };
                    let block_cache = be
                        .state_db
                        .block_cache_for_verified_mode(be.pinned_block_hash, &mode);
                    let view = be.state_db.view_with_verified_mode_tx_and_cache(
                        be.pinned_block_hash,
                        mode,
                        &l0,
                        batch_tx.as_ref(),
                        block_cache,
                    );
                    be.quote_one_on_view(
                        &view, &block, executor, token_in, token_out, amount_in, &calldata,
                        gas_limit, clock,
                    )
                };

                match outcome {
                    ViewQuoteAttempt::Done(out) => return Ok(out),
                    ViewQuoteAttempt::Fatal(e) => return Err(e),
                    ViewQuoteAttempt::SeqlockRetry(e) => {
                        last_err = Some(e);
                        if attempt + 1 < MAX_SEQLOCK_QUOTE_ATTEMPTS {
                            std::thread::sleep(std::time::Duration::from_millis(
                                15 * (attempt as u64 + 1),
                            ));
                            continue;
                        }
                    }
                }
            }
            Err(last_err.unwrap_or_else(|| {
                PricingStateError::Mdbx(
                    "seqlock retries exhausted during concurrent Reth MDBX write".to_string(),
                )
            }))
        })
    }

    /// Executes a worker-local chunk of single-leg BotVM `execSubscript` quotes sharing ONE
    /// verified `VerifiedReadMode` + ONE `MdbxBatchTx` + ONE `StateDbView` across the chunk and
    /// dropping the RO txn at chunk end (R-03 + R-29, eliminating 40k–60k per-SLOAD MDBX RO txn
    /// open/closes per block cutover!).
    ///
    /// Any transient `ReadOnlyMmap` seqlock collision transparently falls back to
    /// [`Self::quote_single_leg_botvm`] (with bounded backoff retries) for that edge and re-opens
    /// a fresh `MdbxBatchTx` for remaining edges in the chunk.
    #[allow(clippy::too_many_arguments)]
    pub fn quote_single_leg_botvm_batch(
        &self,
        block_ctx: &RevmBlockContext,
        executor: Address,
        items: &[BatchSingleLegQuoteInput<'_>],
        gas_limit: Option<u64>,
        clock: &(dyn RuntimeClock + Sync),
    ) -> Vec<Result<SingleLegQuoteOutcome, PricingStateError>> {
        if items.is_empty() {
            return Vec::new();
        }
        let block = block_ctx.clone();
        match self.run_on_bulk_pool(|be| {
            let mut results = Vec::with_capacity(items.len());
            if be.cold_start_tip_following {
                for item in items {
                    results.push(be.quote_single_leg_botvm(
                        &block,
                        executor,
                        item.token_in,
                        item.token_out,
                        item.amount_in,
                        item.subscript_calldata,
                        gas_limit,
                        clock,
                    ));
                }
                return Ok(results);
            }

            let mut idx = 0usize;
            while idx < items.len() {
                let l0 = L0Overlay::new();
                let open_res = be
                    .state_db
                    .open_verified_batch_tx_for_parent(be.pinned_block_hash)
                    .map_err(PricingStateError::from);

                let (mode, batch_tx) = match open_res {
                    Ok(pair) => pair,
                    Err(e) => {
                        if is_transient_mdbx_seqlock_error(&e.to_string()) {
                            let item = &items[idx];
                            results.push(be.quote_single_leg_botvm(
                                &block,
                                executor,
                                item.token_in,
                                item.token_out,
                                item.amount_in,
                                item.subscript_calldata,
                                gas_limit,
                                clock,
                            ));
                            idx += 1;
                            continue;
                        }
                        while idx < items.len() {
                            results.push(Err(e.clone()));
                            idx += 1;
                        }
                        break;
                    }
                };

                let block_cache = be
                    .state_db
                    .block_cache_for_verified_mode(be.pinned_block_hash, &mode);
                let view = be.state_db.view_with_verified_mode_tx_and_cache(
                    be.pinned_block_hash,
                    mode,
                    &l0,
                    batch_tx.as_ref(),
                    block_cache,
                );

                let mut hit_seqlock = false;
                while idx < items.len() {
                    let item = &items[idx];
                    match be.quote_one_on_view(
                        &view,
                        &block,
                        executor,
                        item.token_in,
                        item.token_out,
                        item.amount_in,
                        item.subscript_calldata,
                        gas_limit,
                        clock,
                    ) {
                        ViewQuoteAttempt::Done(out) => {
                            results.push(Ok(out));
                            idx += 1;
                        }
                        ViewQuoteAttempt::Fatal(e) => {
                            results.push(Err(e));
                            idx += 1;
                        }
                        ViewQuoteAttempt::SeqlockRetry(_) => {
                            hit_seqlock = true;
                            break;
                        }
                    }
                }
                drop(view);
                drop(batch_tx);

                if hit_seqlock && idx < items.len() {
                    let item = &items[idx];
                    results.push(be.quote_single_leg_botvm(
                        &block,
                        executor,
                        item.token_in,
                        item.token_out,
                        item.amount_in,
                        item.subscript_calldata,
                        gas_limit,
                        clock,
                    ));
                    idx += 1;
                }
            }
            Ok(results)
        }) {
            Ok(results) => results,
            Err(pool_err) => vec![Err(pool_err); items.len()],
        }
    }

    /// Verifies R-29 thread discipline before touching `MdbxEnv`.
    pub fn assert_thread_allowed(&self) -> Result<(), PricingStateError> {
        assert_mdbx_ro_thread_allowed(self.thread_policy).map_err(PricingStateError::from)
    }

    pub fn state_db(&self) -> &Arc<StateDb> {
        &self.state_db
    }
}

// ─── Block-Scoped Pool & Call Memoization Cache (`pool-state-cache.ts`) ────

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PinnedCallCacheKey {
    pub block_hash: B256,
    pub caller: Address,
    pub to: Address,
    pub calldata_hash: B256,
}

/// Bounded pass/block-scoped memoization cache for deterministic pinned `eth_call`, storage slots,
/// and immutable ERC-20 `balanceOf` storage slot coordinates.
pub struct PoolStateCache {
    max_entries: usize,
    pinned_hash: RwLock<B256>,
    calls: RwLock<HashMap<PinnedCallCacheKey, Bytes>>,
    slots: RwLock<HashMap<(B256, Address, U256), U256>>,
    balance_slots: RwLock<HashMap<(Address, Address), (Address, U256)>>,
}

impl PoolStateCache {
    pub fn new(initial_block_hash: B256, max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1024),
            pinned_hash: RwLock::new(initial_block_hash),
            calls: RwLock::new(HashMap::new()),
            slots: RwLock::new(HashMap::new()),
            balance_slots: RwLock::new(HashMap::new()),
        }
    }

    /// Resets block-scoped entries when transitioning to a new canonical block hash or reorg branch.
    /// Immutable ERC-20 `balanceOf` slot mappings are retained across blocks.
    pub fn reset_for_block(&self, block_hash: B256) {
        if let Ok(mut h) = self.pinned_hash.write() {
            if *h == block_hash {
                return;
            }
            *h = block_hash;
        }
        if let Ok(mut c) = self.calls.write() {
            c.clear();
        }
        if let Ok(mut s) = self.slots.write() {
            s.clear();
        }
    }

    pub fn get_call(&self, key: &PinnedCallCacheKey) -> Option<Bytes> {
        self.calls.read().ok()?.get(key).cloned()
    }

    pub fn insert_call(&self, key: PinnedCallCacheKey, output: Bytes) {
        if let Ok(mut guard) = self.calls.write() {
            if guard.len() >= self.max_entries {
                guard.clear();
            }
            guard.insert(key, output);
        }
    }

    pub fn get_slot(&self, block_hash: B256, addr: Address, slot: U256) -> Option<U256> {
        self.slots.read().ok()?.get(&(block_hash, addr, slot)).copied()
    }

    pub fn insert_slot(&self, block_hash: B256, addr: Address, slot: U256, value: U256) {
        if let Ok(mut guard) = self.slots.write() {
            if guard.len() >= self.max_entries {
                guard.clear();
            }
            guard.insert((block_hash, addr, slot), value);
        }
    }

    pub fn get_balance_slot(&self, token: Address, holder: Address) -> Option<(Address, U256)> {
        self.balance_slots.read().ok()?.get(&(token, holder)).copied()
    }

    pub fn insert_balance_slot(
        &self,
        token: Address,
        holder: Address,
        slot: (Address, U256),
    ) {
        if let Ok(mut guard) = self.balance_slots.write() {
            if guard.len() >= self.max_entries {
                guard.clear();
            }
            guard.insert((token, holder), slot);
        }
    }

    pub fn pinned_block_hash(&self) -> B256 {
        self.pinned_hash.read().map(|g| *g).unwrap_or(B256::ZERO)
    }
}
