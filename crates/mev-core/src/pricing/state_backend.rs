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
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use alloy_primitives::{Address, B256, Bytes, KECCAK256_EMPTY, U256};
use mev_contracts::{
    BlockHeaderSummary, ComputePoolKind, ComputePriorityTier, ComputeStage, RuntimeClock,
};
use mev_revm::exec_facts::{DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP, ExecFact};
use mev_revm::revm_types::{
    MISS_KIND_ACCOUNT, MISS_KIND_BLOCK_HASH, MISS_KIND_CODE, MISS_KIND_STORAGE,
    WireMdbxAccountOverride, WireMdbxR2CallInput, WireTargetEnv,
};
use mev_revm::state_db::{
    L0Overlay, RethAccount, StateDbView, decode_compact_bytecode, encode_compact_bytecode,
};
use mev_revm::{
    DelayedRetryQueue, FlatComputePool, FlatJobSpec, MdbxThreadPolicy,
    OfflineSqliteStateFixture as CanonicalOfflineSqliteStateFixture, RevmCoreInner,
    SqliteFixtureAccount, SqliteFixtureError, StateDb, StateDbError,
    assert_mdbx_ro_thread_allowed, is_current_thread_in_any_flat_pool,
    is_current_thread_in_flat_pool_kind, is_hot_in_flight, shared_delayed_retry_queue,
    shared_flat_bulk_pool, shared_flat_hot_pool, yield_if_hot_in_flight,
};
use mev_selector_vm::declarative_execution::{fast_balance_of_calldata, hex_to_bytes_strict};
use mev_selector_vm::runtime::{
    RevmBlockContext, SingleLegQuoteOutcome, discover_erc20_balance_slot,
    quote_single_leg_botvm_revm, quote_single_leg_botvm_revm_with_slot, read_erc20_balance_revm,
};

// ─── Unified Backend Error & State Provider Trait ──────────────────────────

/// Explicit 3-way classification for L0 pricing / state backend errors (`C12.0`):
/// separates transient retryable infrastructure failures from fatal infrastructure failures
/// (never retry) and confirmed per-edge business / EVM execution failures.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PricingErrorClass {
    /// Transient infrastructure failure (`StaleTip`, `StateMaskingActive`, `ConcurrentMutation`):
    /// NEVER disable individual edges; abort & roll back the batch so callers can re-resolve tip
    /// and retry cleanly.
    RetryableInfra,
    /// Fatal infrastructure failure (`ThreadDisciplineViolation`, `DecodeError`, `InvalidEncoding`,
    /// `MdbxUnavailable`, fatal DB read / I/O errors): NEVER retry and NEVER disable edges.
    FatalInfra,
    /// Confirmed per-edge business failure (EVM revert, calldata build failure, non-standard
    /// token `balanceOf` slot discovery miss): affects ONLY that individual edge.
    EdgeBusiness,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PricingStateError {
    Sqlite(String),
    Mdbx(String),
    StaleTip {
        requested_hash: B256,
        mdbx_persisted_block: u64,
        tip_delta_head: Option<B256>,
    },
    StateMaskingActive {
        finish_block: u64,
        unmasked_block: u64,
    },
    ConcurrentMutation(String),
    MdbxUnavailable(String),
    DecodeError(String),
    ThreadDisciplineViolation(String),
    MissingBlockHeader(u64),
    InvalidEncoding(String),
    RevmExecution(String),
}

impl PricingStateError {
    /// Classifies this error strictly into [`PricingErrorClass`] without string flattening.
    pub fn classify(&self) -> PricingErrorClass {
        match self {
            Self::StaleTip { .. }
            | Self::StateMaskingActive { .. }
            | Self::ConcurrentMutation(_) => PricingErrorClass::RetryableInfra,
            Self::ThreadDisciplineViolation(_)
            | Self::DecodeError(_)
            | Self::InvalidEncoding(_)
            | Self::MdbxUnavailable(_)
            | Self::MissingBlockHeader(_)
            | Self::Sqlite(_) => PricingErrorClass::FatalInfra,
            Self::Mdbx(msg) => classify_pricing_error_message(msg, true),
            Self::RevmExecution(msg) => classify_pricing_error_message(msg, false),
        }
    }

    #[inline]
    pub fn is_retryable_infra(&self) -> bool {
        self.classify() == PricingErrorClass::RetryableInfra
    }

    #[inline]
    pub fn is_fatal_infra(&self) -> bool {
        self.classify() == PricingErrorClass::FatalInfra
    }

    #[inline]
    pub fn is_infra_error(&self) -> bool {
        self.classify() != PricingErrorClass::EdgeBusiness
    }
}

/// Defense-in-depth classifier for error strings originating inside REVM (`EVMError::Database(...)`)
/// or legacy test mocks. Preserves fatal-over-retryable precedence and keeps per-token
/// non-standard ERC-20 slot-miss / contract-revert errors classified as [`PricingErrorClass::EdgeBusiness`].
pub fn classify_pricing_error_message(msg: &str, default_fatal_if_mdbx: bool) -> PricingErrorClass {
    let lower = msg.to_ascii_lowercase();
    let has_fatal_marker = lower.contains("threaddisciplineviolation")
        || lower.contains("thread_discipline")
        || lower.contains("mdbxthreadpolicy")
        || lower.contains("thread_policy")
        || lower.contains("thread policy")
        || lower.contains("strictpoolonly")
        || lower.contains("decodeerror")
        || lower.contains("mdbx_decode_error")
        || lower.contains("decode_error")
        || lower.contains("invalid revm bytecode")
        || lower.contains("invalidencoding")
        || lower.contains("state encoding error")
        || lower.contains("mdbxunavailable")
        || lower.contains("mdbx unavailable")
        || lower.contains("mdbx_read_txn_error")
        || lower.contains("mdbx_infra_error")
        || lower.contains("libmdbx")
        || lower.contains("reader unavailable")
        || lower.contains("missingblockhash")
        || lower.contains("missing block header")
        || lower.contains("missingseededstate")
        || lower.contains("mdbx io error")
        || lower.contains("revm_infra_error:")
        || lower.contains("sqlite");
    if has_fatal_marker {
        return PricingErrorClass::FatalInfra;
    }

    let has_retryable_marker = lower.contains("staletip")
        || lower.contains("stale_tip")
        || lower.contains("stale tip")
        || lower.contains("stale mdbx tip")
        || lower.contains("statemaskingactive")
        || lower.contains("state_masking")
        || lower.contains("state masking")
        || lower.contains("concurrentmutation")
        || lower.contains("concurrent_mutation")
        || lower.contains("concurrent mutation")
        || lower.contains("seqlock")
        || lower.contains("mdbx txnid advanced")
        || lower.contains("no steady mdbx meta page");
    if has_retryable_marker {
        return PricingErrorClass::RetryableInfra;
    }

    // Per-token non-standard ERC-20 slot discovery misses fail only that single edge.
    if lower.contains("slot_not_found") || lower.contains("balance_slot_discovery") {
        return PricingErrorClass::EdgeBusiness;
    }

    if default_fatal_if_mdbx {
        return PricingErrorClass::FatalInfra;
    }

    // Per-token `IndeterminateBalanceRead` caused by contract `VerifiedRevert`/`Halt`/short
    // return data (without any hard DB/MDBX/InfraError marker) is a per-edge business failure.
    let has_generic_db_infra_marker = lower.contains("mdbx")
        || lower.contains("state_db")
        || lower.contains("statedb")
        || lower.contains("read_txn")
        || lower.contains("database(")
        || lower.contains("tip_status")
        || lower.contains("parent_state_unavailable")
        || lower.contains("fatal");
    if has_generic_db_infra_marker {
        return PricingErrorClass::FatalInfra;
    }
    if lower.contains("indeterminatebalanceread")
        && !lower.contains("infraerror")
        && !lower.contains("infra_error")
    {
        return PricingErrorClass::EdgeBusiness;
    }
    if lower.contains("infra_error")
        || lower.contains("infra error")
        || lower.contains("infraerror")
        || lower.contains("infra")
    {
        return PricingErrorClass::FatalInfra;
    }
    PricingErrorClass::EdgeBusiness
}

/// Converts an embedded REVM/MDBX infrastructure error message (such as `EVMError::Database(...)`)
/// back into a typed [`PricingStateError`] variant, returning `None` for confirmed per-edge
/// business failures.
pub fn parse_typed_infra_error(
    msg: &str,
    pinned_block: u64,
    pinned_hash: B256,
) -> Option<PricingStateError> {
    let lower = msg.to_ascii_lowercase();
    if lower.contains("threaddisciplineviolation")
        || lower.contains("thread_discipline")
        || lower.contains("mdbxthreadpolicy")
        || lower.contains("thread_policy")
        || lower.contains("thread policy")
        || lower.contains("strictpoolonly")
    {
        return Some(PricingStateError::ThreadDisciplineViolation(msg.to_string()));
    }
    if lower.contains("decodeerror")
        || lower.contains("mdbx_decode_error")
        || lower.contains("decode_error")
        || lower.contains("invalid revm bytecode")
    {
        return Some(PricingStateError::DecodeError(msg.to_string()));
    }
    if lower.contains("invalidencoding") || lower.contains("state encoding error") {
        return Some(PricingStateError::InvalidEncoding(msg.to_string()));
    }
    if lower.contains("mdbxunavailable")
        || lower.contains("mdbx unavailable")
        || lower.contains("reader unavailable")
        || lower.contains("libmdbx")
        || lower.contains("mdbx_read_txn_error")
    {
        return Some(PricingStateError::MdbxUnavailable(msg.to_string()));
    }
    if lower.contains("sqlite") {
        return Some(PricingStateError::Sqlite(msg.to_string()));
    }
    if lower.contains("concurrentmutation")
        || lower.contains("concurrent_mutation")
        || lower.contains("concurrent mutation")
        || lower.contains("seqlock")
        || lower.contains("mdbx txnid advanced")
        || lower.contains("no steady mdbx meta page")
    {
        return Some(PricingStateError::ConcurrentMutation(msg.to_string()));
    }
    if lower.contains("statemaskingactive")
        || lower.contains("state_masking")
        || lower.contains("state masking")
    {
        return Some(PricingStateError::StateMaskingActive {
            finish_block: pinned_block,
            unmasked_block: pinned_block,
        });
    }
    if lower.contains("staletip")
        || lower.contains("stale_tip")
        || lower.contains("stale tip")
        || lower.contains("stale mdbx tip")
    {
        return Some(PricingStateError::StaleTip {
            requested_hash: pinned_hash,
            mdbx_persisted_block: pinned_block,
            tip_delta_head: None,
        });
    }
    match classify_pricing_error_message(msg, false) {
        PricingErrorClass::RetryableInfra => Some(PricingStateError::ConcurrentMutation(msg.to_string())),
        PricingErrorClass::FatalInfra => Some(PricingStateError::Mdbx(msg.to_string())),
        PricingErrorClass::EdgeBusiness => None,
    }
}

impl fmt::Display for PricingStateError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Sqlite(m) => write!(f, "sqlite state error: {m}"),
            Self::Mdbx(m) => write!(f, "mdbx state error: {m}"),
            Self::StaleTip {
                requested_hash,
                mdbx_persisted_block,
                tip_delta_head,
            } => write!(
                f,
                "mdbx stale tip (StaleTip) for parent={requested_hash:#x} (mdbx_persisted_block={mdbx_persisted_block}, tip_delta_head={tip_delta_head:?})"
            ),
            Self::StateMaskingActive {
                finish_block,
                unmasked_block,
            } => write!(
                f,
                "mdbx state masking active (StateMaskingActive finish_block={finish_block}, unmasked_block={unmasked_block}); start reth with --engine.persistence-threshold 0"
            ),
            Self::ConcurrentMutation(m) => {
                write!(f, "mdbx concurrent mutation (ConcurrentMutation): {m}")
            }
            Self::MdbxUnavailable(m) => {
                write!(f, "mdbx unavailable (MdbxUnavailable): {m}")
            }
            Self::DecodeError(m) => write!(f, "mdbx_decode_error (DecodeError): {m}"),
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
            StateDbError::StaleTip {
                requested_hash,
                mdbx_persisted_block,
                tip_delta_head,
            } => Self::StaleTip {
                requested_hash,
                mdbx_persisted_block,
                tip_delta_head,
            },
            StateDbError::StateMaskingActive {
                finish_block,
                unmasked_block,
            } => Self::StateMaskingActive {
                finish_block,
                unmasked_block,
            },
            StateDbError::ConcurrentMutation(m) => Self::ConcurrentMutation(m),
            StateDbError::ThreadDisciplineViolation(m) => Self::ThreadDisciplineViolation(m),
            StateDbError::DecodeError(m) => Self::DecodeError(m),
            StateDbError::MdbxUnavailable(m) => Self::MdbxUnavailable(m),
            StateDbError::MissingBlockHash(n) => Self::MissingBlockHeader(n),
            StateDbError::Io(m) => Self::Mdbx(format!("mdbx io error: {m}")),
            other @ StateDbError::MissingSeededState { .. } => Self::Mdbx(other.to_string()),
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

/// Legacy demand-fetched single-leg BotVM `execSubscript(bytes)` executor over any
/// [`PinnedStateProvider`] (retired from production L0/cutover in `C12.3A`, where
/// `ProductionL0EdgeQuoter` executes exclusively on `mev_revm::RevmCoreInner` `DirtyEvm` +
/// `StateDb::BlockReadCache`; retained strictly for offline `accept/{rule2_funnel,rule3_witness}`
/// and `tests/stage2a_l0_pricing.rs` backward compatibility).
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
        let discovered = self.discover_erc20_balance_slot_uncached(provider, token, holder)?;
        if let Some(slot) = discovered {
            self.cache.insert_balance_slot(token, holder, slot);
        }
        Ok(discovered)
    }

    fn discover_erc20_balance_slot_uncached<P: PinnedStateProvider>(
        &self,
        provider: &P,
        token: Address,
        holder: Address,
    ) -> Result<Option<(Address, U256)>, PricingStateError> {
        if token == Address::ZERO {
            return Ok(None);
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
        // C12.0: Never pre-populate `PoolStateCache` before quote execution succeeds!
        let mut local_overrides = Vec::new();
        let gas_cushion = U256::from(100_000_000_000_000_000_000_u128);
        let cur_exec_eth = exec_acct.as_ref().map(|a| a.balance).unwrap_or(U256::ZERO);
        let mut newly_discovered_slot: Option<(Address, U256)> = None;
        let mut used_cached_slot = false;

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
            let slot_opt = if let Some(cached) = self.cache.get_balance_slot(token_in, executor) {
                used_cached_slot = true;
                Some(cached)
            } else {
                let discovered =
                    self.discover_erc20_balance_slot_uncached(provider, token_in, executor)?;
                newly_discovered_slot = discovered;
                discovered
            };
            let Some((slot_addr, slot_key)) = slot_opt else {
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
            let cur_slot_val = match provider.read_storage(slot_addr, slot_key) {
                Ok(v) => v,
                Err(err) if used_cached_slot && !err.is_infra_error() => {
                    self.cache.remove_balance_slot(token_in, executor);
                    return Err(err);
                }
                Err(err) => return Err(err),
            };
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

        // C12.0: Insert newly discovered balance slot ONLY after quote execution succeeds!
        if exec_call_ok
            && matches!(svm_out.exec_fact, ExecFact::PositiveGross { .. })
            && amount_out.is_some_and(|v| !v.is_zero())
            && amount_spent.is_some_and(|v| !v.is_zero())
        {
            if let Some(slot) = newly_discovered_slot {
                self.cache.insert_balance_slot(token_in, executor, slot);
            }
        }

        let exec_call_gas_used = envelope_out
            .calls
            .get(idx_exec)
            .map(|c| c.gas_used)
            .unwrap_or(0);
        let measured_gas_used = if svm_out.gas_used > 0 {
            svm_out.gas_used
        } else {
            exec_call_gas_used
        };

        Ok(PinnedSingleLegQuote {
            amount_in: svm_out.amount_in,
            amount_out,
            amount_spent,
            gas_used: measured_gas_used,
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

/// Legacy pinned Reth MDBX state backend strictly enforcing R-29 fixed-thread-slot discipline
/// (retired from production L0/cutover in `C12.3A`, where `ProductionL0EdgeQuoter` routes directly
/// through `mev_revm::RevmCoreInner` `DirtyEvm` + `StateDb::BlockReadCache`; retained strictly for
/// `tests/stage2a_l0_pricing.rs` and `C12.2C` unit tests).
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

    /// Executes an MDBX read batch strictly inside `shared_flat_bulk_pool()` (`mev-bulk-*`, R-29),
    /// using an inline fast-path when ALREADY executing inside a `FlatComputePool` worker (zero
    /// nesting!) and yielding on `Bulk` workers whenever `HOT_IN_FLIGHT > 0` (R-03).
    pub fn run_on_bulk_pool<R, F>(&self, work: F) -> Result<R, PricingStateError>
    where
        R: Send + 'static,
        F: FnOnce(&Self) -> Result<R, PricingStateError> + Send + 'static,
    {
        // Zero-nesting inline fast path when already inside an allowed `FlatComputePool` worker
        // (`mev-bulk-*` / `mev-hot-*`, avoids redundant pool bounces during parallel cutover/cold-start).
        if is_current_thread_in_any_flat_pool()
            && assert_mdbx_ro_thread_allowed(self.thread_policy).is_ok()
        {
            if is_current_thread_in_flat_pool_kind(ComputePoolKind::Bulk) && is_hot_in_flight() {
                yield_if_hot_in_flight();
            }
            return work(self);
        }
        let backend = self.clone();
        let spec = FlatJobSpec::new(
            "l0-state-bulk-op",
            ComputePriorityTier::BackgroundBulk,
            ComputeStage::Cutover,
        );
        shared_flat_bulk_pool()
            .run_single(spec, Arc::new(AtomicBool::new(false)), move || {
                if is_hot_in_flight() {
                    yield_if_hot_in_flight();
                }
                assert_mdbx_ro_thread_allowed(backend.thread_policy)?;
                work(&backend)
            })
            .map_err(|e| PricingStateError::Mdbx(format!("flat_bulk_pool_error: {e}")))?
    }

    /// Executes an MDBX read batch strictly inside `shared_flat_hot_pool()` (`mev-hot-*`, R-29),
    /// using an inline fast-path when ALREADY executing inside a `FlatComputePool::Hot` worker.
    pub fn run_on_hot_pool<R, F>(&self, work: F) -> Result<R, PricingStateError>
    where
        R: Send + 'static,
        F: FnOnce(&Self) -> Result<R, PricingStateError> + Send + 'static,
    {
        if is_current_thread_in_flat_pool_kind(ComputePoolKind::Hot)
            && assert_mdbx_ro_thread_allowed(self.thread_policy).is_ok()
        {
            return work(self);
        }
        let backend = self.clone();
        let spec = FlatJobSpec::new(
            "l0-state-hot-op",
            ComputePriorityTier::CriticalCutover,
            ComputeStage::Cutover,
        );
        shared_flat_hot_pool()
            .run_single(spec, Arc::new(AtomicBool::new(false)), move || {
                assert_mdbx_ro_thread_allowed(backend.thread_policy)?;
                work(&backend)
            })
            .map_err(|e| PricingStateError::Mdbx(format!("flat_hot_pool_error: {e}")))?
    }

    #[inline]
    fn quote_outcome_succeeded(outcome: &SingleLegQuoteOutcome) -> bool {
        matches!(outcome.exec_fact, ExecFact::PositiveGross { .. })
            && outcome.amount_out.is_some_and(|v| !v.is_zero())
            && outcome.amount_spent.is_some_and(|v| !v.is_zero())
    }

    fn classify_single_leg_attempt(
        &self,
        res: Result<SingleLegQuoteOutcome, String>,
    ) -> ViewQuoteAttempt {
        match res {
            Ok(outcome) => {
                if let ExecFact::InfraError {
                    ref stage,
                    ref code,
                    ref message,
                } = outcome.exec_fact
                {
                    if !(stage == "balance_slot_discovery" && code == "SLOT_NOT_FOUND") {
                        if is_transient_mdbx_seqlock_error(message) {
                            return ViewQuoteAttempt::SeqlockRetry(
                                PricingStateError::ConcurrentMutation(message.clone()),
                            );
                        }
                        if let Some(typed_err) = parse_typed_infra_error(
                            message,
                            self.pinned_block_number,
                            self.pinned_block_hash,
                        ) {
                            return ViewQuoteAttempt::Fatal(typed_err);
                        }
                    }
                }
                ViewQuoteAttempt::Done(outcome)
            }
            Err(err_msg) => {
                if is_transient_mdbx_seqlock_error(&err_msg) {
                    ViewQuoteAttempt::SeqlockRetry(PricingStateError::ConcurrentMutation(err_msg))
                } else if let Some(typed_err) = parse_typed_infra_error(
                    &err_msg,
                    self.pinned_block_number,
                    self.pinned_block_hash,
                ) {
                    ViewQuoteAttempt::Fatal(typed_err)
                } else {
                    ViewQuoteAttempt::Fatal(PricingStateError::RevmExecution(err_msg))
                }
            }
        }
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
        // C12.0: Look up or discover `(token_in, executor)` balance slot WITHOUT ever inserting
        // into `PoolStateCache` before quote execution succeeds! If a cached slot coordinate fails
        // to verify/read, evict and allow rediscovery instead of sticking on a broken slot.
        let cached_slot = if token_in == Address::ZERO {
            None
        } else {
            self.pool_state_cache
                .as_ref()
                .and_then(|c| c.get_balance_slot(token_in, executor))
        };

        let (initial_slot, newly_discovered_slot) = if token_in == Address::ZERO {
            (None, None)
        } else if let Some(cached) = cached_slot {
            (Some(cached), None)
        } else if let Some(discovered) =
            discover_erc20_balance_slot(view, block, token_in, executor, clock)
        {
            (Some(discovered), Some(discovered))
        } else {
            // Distinguish transient seqlock / MDBX infra failure from genuine non-standard token:
            if let Err(bal_err) = read_erc20_balance_revm(view, block, token_in, executor, clock) {
                if is_transient_mdbx_seqlock_error(&bal_err) {
                    return ViewQuoteAttempt::SeqlockRetry(PricingStateError::ConcurrentMutation(
                        bal_err,
                    ));
                }
                if let Some(typed_err) = parse_typed_infra_error(
                    &bal_err,
                    self.pinned_block_number,
                    self.pinned_block_hash,
                ) {
                    return ViewQuoteAttempt::Fatal(typed_err);
                }
            }
            (None, None)
        };

        let first_attempt = self.classify_single_leg_attempt(
            quote_single_leg_botvm_revm_with_slot(
                view,
                block,
                executor,
                token_in,
                token_out,
                amount_in,
                calldata,
                gas_limit,
                clock,
                initial_slot,
            ),
        );

        match first_attempt {
            ViewQuoteAttempt::Done(outcome) => {
                if Self::quote_outcome_succeeded(&outcome) {
                    if let Some(slot) = newly_discovered_slot {
                        if let Some(ref cache) = self.pool_state_cache {
                            cache.insert_balance_slot(token_in, executor, slot);
                        }
                    }
                    return ViewQuoteAttempt::Done(outcome);
                }
                // Quote failed while using a cached slot coordinate: verify via rediscovery so a
                // stale/broken cached slot can never permanently poison subsequent quotes!
                if let Some(cached) = cached_slot {
                    if let Some(rediscovered) =
                        discover_erc20_balance_slot(view, block, token_in, executor, clock)
                    {
                        if rediscovered != cached {
                            if let Some(ref cache) = self.pool_state_cache {
                                cache.remove_balance_slot(token_in, executor);
                            }
                            let retry_attempt = self.classify_single_leg_attempt(
                                quote_single_leg_botvm_revm_with_slot(
                                    view,
                                    block,
                                    executor,
                                    token_in,
                                    token_out,
                                    amount_in,
                                    calldata,
                                    gas_limit,
                                    clock,
                                    Some(rediscovered),
                                ),
                            );
                            if let ViewQuoteAttempt::Done(ref retry_out) = retry_attempt {
                                if Self::quote_outcome_succeeded(retry_out) {
                                    if let Some(ref cache) = self.pool_state_cache {
                                        cache.insert_balance_slot(token_in, executor, rediscovered);
                                    }
                                }
                            }
                            return retry_attempt;
                        }
                    } else {
                        if let Err(bal_err) =
                            read_erc20_balance_revm(view, block, token_in, executor, clock)
                        {
                            if is_transient_mdbx_seqlock_error(&bal_err) {
                                return ViewQuoteAttempt::SeqlockRetry(
                                    PricingStateError::ConcurrentMutation(bal_err),
                                );
                            }
                            if let Some(typed_err) = parse_typed_infra_error(
                                &bal_err,
                                self.pinned_block_number,
                                self.pinned_block_hash,
                            ) {
                                return ViewQuoteAttempt::Fatal(typed_err);
                            }
                        }
                        if let Some(ref cache) = self.pool_state_cache {
                            cache.remove_balance_slot(token_in, executor);
                        }
                    }
                }
                ViewQuoteAttempt::Done(outcome)
            }
            ViewQuoteAttempt::SeqlockRetry(e) => ViewQuoteAttempt::SeqlockRetry(e),
            ViewQuoteAttempt::Fatal(e) => {
                // If a cached slot coordinate caused a non-infra execution/storage read error,
                // evict it and retry discovery once instead of sticking on a broken slot!
                if !e.is_infra_error() {
                    if let Some(cached) = cached_slot {
                        if let Some(rediscovered) =
                            discover_erc20_balance_slot(view, block, token_in, executor, clock)
                        {
                            if rediscovered != cached {
                                if let Some(ref cache) = self.pool_state_cache {
                                    cache.remove_balance_slot(token_in, executor);
                                }
                                let retry_attempt = self.classify_single_leg_attempt(
                                    quote_single_leg_botvm_revm_with_slot(
                                        view,
                                        block,
                                        executor,
                                        token_in,
                                        token_out,
                                        amount_in,
                                        calldata,
                                        gas_limit,
                                        clock,
                                        Some(rediscovered),
                                    ),
                                );
                                if let ViewQuoteAttempt::Done(ref retry_out) = retry_attempt {
                                    if Self::quote_outcome_succeeded(retry_out) {
                                        if let Some(ref cache) = self.pool_state_cache {
                                            cache.insert_balance_slot(
                                                token_in,
                                                executor,
                                                rediscovered,
                                            );
                                        }
                                    }
                                }
                                return retry_attempt;
                            }
                        } else {
                            if let Err(bal_err) =
                                read_erc20_balance_revm(view, block, token_in, executor, clock)
                            {
                                if is_transient_mdbx_seqlock_error(&bal_err) {
                                    return ViewQuoteAttempt::SeqlockRetry(
                                        PricingStateError::ConcurrentMutation(bal_err),
                                    );
                                }
                                if let Some(typed_err) = parse_typed_infra_error(
                                    &bal_err,
                                    self.pinned_block_number,
                                    self.pinned_block_hash,
                                ) {
                                    return ViewQuoteAttempt::Fatal(typed_err);
                                }
                            }
                            if let Some(ref cache) = self.pool_state_cache {
                                cache.remove_balance_slot(token_in, executor);
                            }
                        }
                    }
                }
                ViewQuoteAttempt::Fatal(e)
            }
        }
    }

    /// Executes ONE non-sleeping single-leg BotVM quote attempt on the current allowed pool
    /// worker thread, dropping its `MdbxBatchTx` immediately before returning.
    #[allow(clippy::too_many_arguments)]
    fn attempt_quote_single_leg_once(
        &self,
        block: &RevmBlockContext,
        executor: Address,
        token_in: Address,
        token_out: Address,
        amount_in: U256,
        calldata: &[u8],
        gas_limit: Option<u64>,
        clock: &(dyn RuntimeClock + Sync),
    ) -> SingleAttemptOutcome<SingleLegQuoteOutcome> {
        if let Err(policy_err) = assert_mdbx_ro_thread_allowed(self.thread_policy) {
            return SingleAttemptOutcome::Fatal(PricingStateError::from(policy_err));
        }
        if is_current_thread_in_flat_pool_kind(ComputePoolKind::Bulk) && is_hot_in_flight() {
            yield_if_hot_in_flight();
        }
        let l0 = L0Overlay::new();
        let outcome = if self.cold_start_tip_following {
            let (tip_hash, mode, batch_tx) = match self
                .state_db
                .open_verified_batch_tx_for_latest_tip()
                .map_err(PricingStateError::from)
            {
                Ok(triple) => triple,
                Err(e) => {
                    let is_seqlock = matches!(e, PricingStateError::ConcurrentMutation(_))
                        || is_transient_mdbx_seqlock_error(&e.to_string());
                    return if is_seqlock {
                        SingleAttemptOutcome::SeqlockRetry(e)
                    } else {
                        SingleAttemptOutcome::Fatal(e)
                    };
                }
            };
            let block_cache = self.state_db.block_cache_for_verified_mode(tip_hash, &mode);
            let view = self.state_db.view_with_verified_mode_tx_and_cache(
                tip_hash,
                mode,
                &l0,
                batch_tx.as_ref(),
                block_cache,
            );
            self.quote_one_on_view(
                &view, block, executor, token_in, token_out, amount_in, calldata, gas_limit, clock,
            )
        } else {
            let (mode, batch_tx) = match self
                .state_db
                .open_verified_batch_tx_for_parent(self.pinned_block_hash)
                .map_err(PricingStateError::from)
            {
                Ok(pair) => pair,
                Err(e) => {
                    let is_seqlock = matches!(e, PricingStateError::ConcurrentMutation(_))
                        || is_transient_mdbx_seqlock_error(&e.to_string());
                    return if is_seqlock {
                        SingleAttemptOutcome::SeqlockRetry(e)
                    } else {
                        SingleAttemptOutcome::Fatal(e)
                    };
                }
            };
            let block_cache = self
                .state_db
                .block_cache_for_verified_mode(self.pinned_block_hash, &mode);
            let view = self.state_db.view_with_verified_mode_tx_and_cache(
                self.pinned_block_hash,
                mode,
                &l0,
                batch_tx.as_ref(),
                block_cache,
            );
            self.quote_one_on_view(
                &view, block, executor, token_in, token_out, amount_in, calldata, gas_limit, clock,
            )
        };

        match outcome {
            ViewQuoteAttempt::Done(out) => SingleAttemptOutcome::Done(out),
            ViewQuoteAttempt::Fatal(e) => SingleAttemptOutcome::Fatal(e),
            ViewQuoteAttempt::SeqlockRetry(e) => SingleAttemptOutcome::SeqlockRetry(e),
        }
    }

    /// Executes a single-leg BotVM `execSubscript` quote directly against pinned `StateDbView`
    /// with a scoped per-quote `MdbxBatchTx` strictly inside an allowed `mev-bulk-*` / `mev-hot-*`
    /// `FlatComputePool` worker (R-29 + R-03).
    ///
    /// **C12.2C Zero Compute-Worker Sleep**:
    /// - The retry loop lives strictly OUTSIDE compute worker threads!
    /// - Each single attempt executes on a worker leaf and immediately releases the worker thread.
    /// - On transient `ReadOnlyMmap` seqlock collision, backoff retries (`15ms * attempt`) are
    ///   scheduled through `mev_revm::shared_delayed_retry_queue()` so ZERO compute worker ever
    ///   calls `std::thread::sleep`!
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
        const SEQLOCK_BASE_BACKOFF_MS: u64 = 15;

        // If ALREADY executing inside a `FlatComputePool` worker, run without nesting and
        // NEVER sleep the compute worker (at most one immediate zero-sleep fresh-tx retry;
        // any persistent seqlock collision returns `ConcurrentMutation` so the outer coordinator
        // schedules delayed backoff via `DelayedRetryQueue` after releasing the worker!).
        if is_current_thread_in_any_flat_pool()
            && assert_mdbx_ro_thread_allowed(self.thread_policy).is_ok()
        {
            let mut last_err = None;
            for attempt in 0..2usize {
                match self.attempt_quote_single_leg_once(
                    block_ctx,
                    executor,
                    token_in,
                    token_out,
                    amount_in,
                    subscript_calldata,
                    gas_limit,
                    clock,
                ) {
                    SingleAttemptOutcome::Done(out) => return Ok(out),
                    SingleAttemptOutcome::Fatal(e) => return Err(e),
                    SingleAttemptOutcome::SeqlockRetry(e) => {
                        last_err = Some(e);
                        if attempt == 0 {
                            std::thread::yield_now();
                        }
                    }
                }
            }
            return Err(last_err.unwrap_or_else(|| {
                PricingStateError::ConcurrentMutation(
                    "seqlock retry deferred to outer DelayedRetryQueue".to_string(),
                )
            }));
        }

        let block = block_ctx.clone();
        let calldata = Arc::new(subscript_calldata.to_vec());
        let spec = FlatJobSpec::new(
            "l0-quote-single-leg",
            ComputePriorityTier::BackgroundBulk,
            ComputeStage::Cutover,
        );
        run_with_delayed_seqlock_retry(
            shared_flat_bulk_pool(),
            shared_delayed_retry_queue(),
            spec,
            MAX_SEQLOCK_QUOTE_ATTEMPTS,
            Duration::from_millis(SEQLOCK_BASE_BACKOFF_MS),
            |_attempt| {
                let be = self.clone();
                let blk = block.clone();
                let cd = Arc::clone(&calldata);
                let clock_ms = clock.now_unix_ms();
                Box::new(move || {
                    let fixed_clock = mev_contracts::VirtualClock::new(clock_ms);
                    be.attempt_quote_single_leg_once(
                        &blk,
                        executor,
                        token_in,
                        token_out,
                        amount_in,
                        cd.as_slice(),
                        gas_limit,
                        &fixed_clock,
                    )
                })
            },
        )
    }

    /// Executes a non-sleeping single-pass worker batch over `items`, collecting any edges that
    /// hit transient `ReadOnlyMmap` seqlock collisions into `seqlock_retry_indices` instead of
    /// sleeping inside a compute worker thread (`C12.2C`).
    #[allow(clippy::too_many_arguments)]
    fn quote_batch_pass_no_sleep(
        &self,
        block: &RevmBlockContext,
        executor: Address,
        items: &[BatchSingleLegQuoteInput<'_>],
        gas_limit: Option<u64>,
        clock: &(dyn RuntimeClock + Sync),
    ) -> (
        Vec<Result<SingleLegQuoteOutcome, PricingStateError>>,
        Vec<usize>,
    ) {
        if let Err(policy_err) = assert_mdbx_ro_thread_allowed(self.thread_policy) {
            let err = PricingStateError::from(policy_err);
            return (vec![Err(err); items.len()], Vec::new());
        }
        if is_current_thread_in_flat_pool_kind(ComputePoolKind::Bulk) && is_hot_in_flight() {
            yield_if_hot_in_flight();
        }
        let mut results: Vec<Result<SingleLegQuoteOutcome, PricingStateError>> =
            Vec::with_capacity(items.len());
        let mut seqlock_retry_indices: Vec<usize> = Vec::new();

        if self.cold_start_tip_following {
            for (idx, item) in items.iter().enumerate() {
                let outcome = match self.attempt_quote_single_leg_once(
                    block,
                    executor,
                    item.token_in,
                    item.token_out,
                    item.amount_in,
                    item.subscript_calldata,
                    gas_limit,
                    clock,
                ) {
                    SingleAttemptOutcome::Done(out) => Ok(out),
                    SingleAttemptOutcome::Fatal(e) => Err(e),
                    SingleAttemptOutcome::SeqlockRetry(_e) => {
                        // One immediate zero-sleep fresh-tx retry before deferring outside worker.
                        std::thread::yield_now();
                        match self.attempt_quote_single_leg_once(
                            block,
                            executor,
                            item.token_in,
                            item.token_out,
                            item.amount_in,
                            item.subscript_calldata,
                            gas_limit,
                            clock,
                        ) {
                            SingleAttemptOutcome::Done(out) => Ok(out),
                            SingleAttemptOutcome::Fatal(fe) => Err(fe),
                            SingleAttemptOutcome::SeqlockRetry(se) => {
                                seqlock_retry_indices.push(idx);
                                Err(se)
                            }
                        }
                    }
                };
                if let Err(ref err) = outcome {
                    if err.is_infra_error() && !seqlock_retry_indices.last().is_some_and(|&i| i == idx)
                    {
                        let err_clone = err.clone();
                        results.push(outcome);
                        while results.len() < items.len() {
                            results.push(Err(err_clone.clone()));
                        }
                        break;
                    }
                }
                results.push(outcome);
            }
            return (results, seqlock_retry_indices);
        }

        let mut idx = 0usize;
        while idx < items.len() {
            let l0 = L0Overlay::new();
            let open_res = self
                .state_db
                .open_verified_batch_tx_for_parent(self.pinned_block_hash)
                .map_err(PricingStateError::from);

            let (mode, batch_tx) = match open_res {
                Ok(pair) => pair,
                Err(e) => {
                    let is_seqlock = matches!(e, PricingStateError::ConcurrentMutation(_))
                        || is_transient_mdbx_seqlock_error(&e.to_string());
                    if is_seqlock {
                        // Zero-sleep fresh-tx retry for item `idx`; if still seqlock, defer
                        // cleanly to the outer coordinator / DelayedRetryQueue!
                        let item = &items[idx];
                        std::thread::yield_now();
                        match self.attempt_quote_single_leg_once(
                            block,
                            executor,
                            item.token_in,
                            item.token_out,
                            item.amount_in,
                            item.subscript_calldata,
                            gas_limit,
                            clock,
                        ) {
                            SingleAttemptOutcome::Done(out) => {
                                results.push(Ok(out));
                                idx += 1;
                                continue;
                            }
                            SingleAttemptOutcome::Fatal(fe) => {
                                if fe.is_infra_error() {
                                    while idx < items.len() {
                                        results.push(Err(fe.clone()));
                                        idx += 1;
                                    }
                                    break;
                                }
                                results.push(Err(fe));
                                idx += 1;
                                continue;
                            }
                            SingleAttemptOutcome::SeqlockRetry(se) => {
                                seqlock_retry_indices.push(idx);
                                results.push(Err(se));
                                idx += 1;
                                continue;
                            }
                        }
                    }
                    while idx < items.len() {
                        results.push(Err(e.clone()));
                        idx += 1;
                    }
                    break;
                }
            };

            let block_cache = self
                .state_db
                .block_cache_for_verified_mode(self.pinned_block_hash, &mode);
            let view = self.state_db.view_with_verified_mode_tx_and_cache(
                self.pinned_block_hash,
                mode,
                &l0,
                batch_tx.as_ref(),
                block_cache,
            );

            let mut hit_seqlock_err: Option<PricingStateError> = None;
            let mut abort_batch_err: Option<PricingStateError> = None;
            while idx < items.len() {
                let item = &items[idx];
                match self.quote_one_on_view(
                    &view,
                    block,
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
                        if e.is_infra_error() {
                            abort_batch_err = Some(e);
                            break;
                        }
                        results.push(Err(e));
                        idx += 1;
                    }
                    ViewQuoteAttempt::SeqlockRetry(se) => {
                        hit_seqlock_err = Some(se);
                        break;
                    }
                }
            }
            drop(view);
            drop(batch_tx);

            if let Some(batch_err) = abort_batch_err {
                while idx < items.len() {
                    results.push(Err(batch_err.clone()));
                    idx += 1;
                }
                break;
            }

            if let Some(_seqlock_err) = hit_seqlock_err {
                if idx < items.len() {
                    // Drop the old tx and try ONE immediate zero-sleep fresh-tx retry; if still
                    // colliding, record for outer DelayedRetryQueue without sleeping the worker!
                    let item = &items[idx];
                    std::thread::yield_now();
                    match self.attempt_quote_single_leg_once(
                        block,
                        executor,
                        item.token_in,
                        item.token_out,
                        item.amount_in,
                        item.subscript_calldata,
                        gas_limit,
                        clock,
                    ) {
                        SingleAttemptOutcome::Done(out) => {
                            results.push(Ok(out));
                        }
                        SingleAttemptOutcome::Fatal(fe) => {
                            if fe.is_infra_error() {
                                while idx < items.len() {
                                    results.push(Err(fe.clone()));
                                    idx += 1;
                                }
                                break;
                            }
                            results.push(Err(fe));
                        }
                        SingleAttemptOutcome::SeqlockRetry(se) => {
                            seqlock_retry_indices.push(idx);
                            results.push(Err(se));
                        }
                    }
                    idx += 1;
                }
            }
        }

        (results, seqlock_retry_indices)
    }

    /// Executes a worker-local chunk of single-leg BotVM `execSubscript` quotes sharing ONE
    /// verified `VerifiedReadMode` + ONE `MdbxBatchTx` + ONE `StateDbView` across the chunk and
    /// dropping the RO txn at chunk end (R-03 + R-29, eliminating 40k–60k per-SLOAD MDBX RO txn
    /// open/closes per block cutover!).
    ///
    /// **C12.2C Zero Compute-Worker Sleep**:
    /// - When called from inside a compute worker chunk (`is_current_thread_in_any_flat_pool()`),
    ///   executes inline WITHOUT sleeping and returns any unresolved `SeqlockRetry` as
    ///   `Err(PricingStateError::ConcurrentMutation(_))` so the outer coordinator releases the
    ///   worker and retries strictly through `DelayedRetryQueue`!
    /// - When called from outside a compute worker, submits the batch pass onto
    ///   `shared_flat_bulk_pool()`, immediately releases the worker, and retries any
    ///   `seqlock_retry_indices` outside the worker via [`Self::quote_single_leg_botvm`]
    ///   (`DelayedRetryQueue`).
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
        // Inline zero-sleep fast-path when ALREADY on a `FlatComputePool` worker thread
        // (e.g., invoked per-chunk by `L0PricingEngine::execute_probe_requests`).
        if is_current_thread_in_any_flat_pool()
            && assert_mdbx_ro_thread_allowed(self.thread_policy).is_ok()
        {
            let (results, _deferred) =
                self.quote_batch_pass_no_sleep(block_ctx, executor, items, gas_limit, clock);
            return results;
        }

        // External caller path: run the shared-tx pass on `shared_flat_bulk_pool()`, release the
        // worker immediately, then retry any seqlock-failed edges strictly OUTSIDE the worker via
        // `quote_single_leg_botvm` (`DelayedRetryQueue`).
        struct OwnedBatchQuoteItem {
            token_in: Address,
            token_out: Address,
            amount_in: U256,
            subscript_calldata: Vec<u8>,
        }
        let owned_items: Vec<OwnedBatchQuoteItem> = items
            .iter()
            .map(|it| OwnedBatchQuoteItem {
                token_in: it.token_in,
                token_out: it.token_out,
                amount_in: it.amount_in,
                subscript_calldata: it.subscript_calldata.to_vec(),
            })
            .collect();
        let block = block_ctx.clone();
        let clock_ms = clock.now_unix_ms();

        let (mut results, seqlock_retry_indices) = match self.run_on_bulk_pool(move |be| {
            let borrowed: Vec<BatchSingleLegQuoteInput<'_>> = owned_items
                .iter()
                .map(|it| BatchSingleLegQuoteInput {
                    token_in: it.token_in,
                    token_out: it.token_out,
                    amount_in: it.amount_in,
                    subscript_calldata: it.subscript_calldata.as_slice(),
                })
                .collect();
            let fixed_clock = mev_contracts::VirtualClock::new(clock_ms);
            Ok(be.quote_batch_pass_no_sleep(&block, executor, &borrowed, gas_limit, &fixed_clock))
        }) {
            Ok(pair) => pair,
            Err(pool_err) => return vec![Err(pool_err); items.len()],
        };

        for retry_idx in seqlock_retry_indices {
            let item = &items[retry_idx];
            let retry_res = self.quote_single_leg_botvm(
                block_ctx,
                executor,
                item.token_in,
                item.token_out,
                item.amount_in,
                item.subscript_calldata,
                gas_limit,
                clock,
            );
            if let Err(ref retry_err) = retry_res {
                if retry_err.is_infra_error() {
                    let err_clone = retry_err.clone();
                    results[retry_idx] = retry_res;
                    for slot in results.iter_mut().skip(retry_idx + 1) {
                        *slot = Err(err_clone.clone());
                    }
                    break;
                }
            }
            results[retry_idx] = retry_res;
        }

        results
    }

    /// Verifies R-29 thread discipline before touching `MdbxEnv`.
    pub fn assert_thread_allowed(&self) -> Result<(), PricingStateError> {
        assert_mdbx_ro_thread_allowed(self.thread_policy).map_err(PricingStateError::from)
    }

    pub fn state_db(&self) -> &Arc<StateDb> {
        &self.state_db
    }
}

/// Outcome of a single non-sleeping compute worker quote attempt (`C12.2C`).
///
/// The worker executes ONE attempt, drops its `MdbxBatchTx`, and immediately returns this
/// outcome so backoff delays NEVER sleep inside a `mev-bulk-*` or `mev-hot-*` compute thread!
#[derive(Debug)]
pub(crate) enum SingleAttemptOutcome<T> {
    Done(T),
    Fatal(PricingStateError),
    SeqlockRetry(PricingStateError),
}

/// Executes a bounded seqlock retry loop strictly OUTSIDE compute worker threads via
/// [`DelayedRetryQueue`] (`C12.2C`):
/// - Attempt `0` runs via `target_pool.run_single(...)`.
/// - On `SingleAttemptOutcome::SeqlockRetry`, attempts `1..max_attempts` are scheduled via
///   `retry_queue.schedule_delayed_retry(target_pool, spec, base_delay * attempt, ...)` so the
///   compute worker thread is immediately released and NEVER sleeps during backoff!
/// - Fatal errors return immediately without retrying.
pub(crate) fn run_with_delayed_seqlock_retry<T, F>(
    target_pool: &Arc<FlatComputePool>,
    retry_queue: &Arc<DelayedRetryQueue>,
    spec: FlatJobSpec,
    max_attempts: usize,
    base_delay: Duration,
    mut make_attempt: F,
) -> Result<T, PricingStateError>
where
    T: Send + 'static,
    F: FnMut(usize) -> Box<dyn FnOnce() -> SingleAttemptOutcome<T> + Send + 'static>,
{
    let attempts = max_attempts.max(1);
    let mut last_err: Option<PricingStateError> = None;

    // Defensive no-nesting guard: if ever invoked from inside `target_pool`, run attempt 0 inline
    // without sleeping or nesting.
    if target_pool.is_current_thread_in_pool() {
        return match (make_attempt(0))() {
            SingleAttemptOutcome::Done(v) => Ok(v),
            SingleAttemptOutcome::Fatal(e) | SingleAttemptOutcome::SeqlockRetry(e) => Err(e),
        };
    }

    for attempt in 0..attempts {
        let work = make_attempt(attempt);
        let outcome = if attempt == 0 {
            target_pool
                .run_single(spec.clone(), Arc::new(AtomicBool::new(false)), work)
                .map_err(|e| PricingStateError::Mdbx(format!("flat_pool_error: {e}")))?
        } else {
            let delay = base_delay.saturating_mul(u32::try_from(attempt).unwrap_or(u32::MAX));
            retry_queue
                .schedule_delayed_retry(
                    Arc::clone(target_pool),
                    spec.clone(),
                    delay,
                    Arc::new(AtomicBool::new(false)),
                    work,
                )
                .wait()
                .map_err(|e| PricingStateError::Mdbx(format!("delayed_retry_error: {e}")))?
        };

        match outcome {
            SingleAttemptOutcome::Done(val) => return Ok(val),
            SingleAttemptOutcome::Fatal(e) => return Err(e),
            SingleAttemptOutcome::SeqlockRetry(e) => {
                last_err = Some(e);
            }
        }
    }

    Err(last_err.unwrap_or_else(|| {
        PricingStateError::ConcurrentMutation(
            "seqlock retries exhausted during concurrent Reth MDBX write".to_string(),
        )
    }))
}

// ─── Block-Scoped Pool & Call Memoization Cache (`pool-state-cache.ts`) ────

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PinnedCallCacheKey {
    pub block_hash: B256,
    pub caller: Address,
    pub to: Address,
    pub calldata_hash: B256,
}

/// Legacy bounded pass/block-scoped memoization cache for deterministic pinned `eth_call`,
/// storage slots, and ERC-20 `balanceOf` storage slot coordinates (retired from production
/// L0/cutover in `C12.3A` in favor of `StateDb::BlockReadCache`; retained strictly for offline
/// `accept/{rule2_funnel,rule3_witness}` and `tests/stage2a_l0_pricing.rs` backward compatibility).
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

    /// Removes a broken or stale cached ERC-20 `balanceOf` slot coordinate so subsequent quotes
    /// can cleanly rediscover the valid storage slot (`C12.0`).
    pub fn remove_balance_slot(
        &self,
        token: Address,
        holder: Address,
    ) -> Option<(Address, U256)> {
        self.balance_slots.write().ok()?.remove(&(token, holder))
    }

    pub fn pinned_block_hash(&self) -> B256 {
        self.pinned_hash.read().map(|g| *g).unwrap_or(B256::ZERO)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c12_0_pricing_state_error_preserves_typed_classification_and_balance_slot_eviction() {
        let stale = PricingStateError::from(StateDbError::StaleTip {
            requested_hash: B256::repeat_byte(0x11),
            mdbx_persisted_block: 100,
            tip_delta_head: Some(B256::repeat_byte(0x22)),
        });
        assert!(matches!(stale, PricingStateError::StaleTip { .. }));
        assert_eq!(stale.classify(), PricingErrorClass::RetryableInfra);
        assert!(stale.is_retryable_infra());
        assert!(!stale.is_fatal_infra());

        let masking = PricingStateError::from(StateDbError::StateMaskingActive {
            finish_block: 100,
            unmasked_block: 96,
        });
        assert!(matches!(masking, PricingStateError::StateMaskingActive { .. }));
        assert_eq!(masking.classify(), PricingErrorClass::RetryableInfra);

        let concurrent = PricingStateError::from(StateDbError::ConcurrentMutation(
            "seqlock txnid advanced".to_string(),
        ));
        assert!(matches!(concurrent, PricingStateError::ConcurrentMutation(_)));
        assert_eq!(concurrent.classify(), PricingErrorClass::RetryableInfra);

        let thread_err = PricingStateError::from(StateDbError::ThreadDisciplineViolation(
            "MdbxThreadPolicy::StrictPoolOnly".to_string(),
        ));
        assert!(matches!(
            thread_err,
            PricingStateError::ThreadDisciplineViolation(_)
        ));
        assert_eq!(thread_err.classify(), PricingErrorClass::FatalInfra);
        assert!(thread_err.is_fatal_infra());
        assert!(!thread_err.is_retryable_infra());

        let decode_err =
            PricingStateError::from(StateDbError::DecodeError("corrupt leaf".to_string()));
        assert!(matches!(decode_err, PricingStateError::DecodeError(_)));
        assert_eq!(decode_err.classify(), PricingErrorClass::FatalInfra);

        let unavail = PricingStateError::from(StateDbError::MdbxUnavailable("closed".to_string()));
        assert!(matches!(unavail, PricingStateError::MdbxUnavailable(_)));
        assert_eq!(unavail.classify(), PricingErrorClass::FatalInfra);

        let revert_err = PricingStateError::RevmExecution(
            "IndeterminateBalanceRead(pre_out): VerifiedRevert { reason: \"\" }".to_string(),
        );
        assert_eq!(revert_err.classify(), PricingErrorClass::EdgeBusiness);
        assert!(!revert_err.is_infra_error());

        // PoolStateCache eviction allows broken slot rediscovery.
        let cache = PoolStateCache::new(B256::repeat_byte(0x01), 1024);
        let tok = Address::repeat_byte(0xaa);
        let holder = Address::repeat_byte(0xbb);
        let broken = (tok, U256::from(999u64));
        let real = (tok, U256::from(3u64));
        cache.insert_balance_slot(tok, holder, broken);
        assert_eq!(cache.get_balance_slot(tok, holder), Some(broken));
        assert_eq!(cache.remove_balance_slot(tok, holder), Some(broken));
        assert_eq!(cache.get_balance_slot(tok, holder), None);
        cache.insert_balance_slot(tok, holder, real);
        assert_eq!(cache.get_balance_slot(tok, holder), Some(real));
    }

    /// `C12.2C` mandatory regression test:
    /// 1. Proves seqlock backoff retries execute strictly through [`DelayedRetryQueue`] OUTSIDE
    ///    compute worker threads on a **1-thread (`BULK=1`)** [`FlatComputePool`]: while attempt 0
    ///    hits `SeqlockRetry` and backs off for `45ms` in `DelayedRetryQueue`, an independent
    ///    probe job submitted to the SAME `BULK=1` pool completes immediately (`< 25ms`) BEFORE
    ///    attempt 1 fires — causally proving the sole compute worker NEVER slept!
    /// 2. Proves `retry_queue.scheduled_count() == 2` and `executed_count() == 2` across 2
    ///    seqlock collisions followed by success on attempt 2, with all attempts running strictly
    ///    on `mev-bulk-0` (`MdbxThreadPolicy::StrictPoolOnly` allowed) and `nested_reject_count == 0`.
    /// 3. Proves fatal errors abort immediately on attempt 0 without scheduling any delayed retry.
    /// 4. Proves `LiveMdbxStateBackend::run_on_bulk_pool` & `run_on_hot_pool` execute on flat
    ///    `mev-bulk-*` / `mev-hot-*` workers (with zero-nesting inline fast-path!).
    /// 5. Source-level guard: ZERO `std::thread::sleep` / `shared_bulk_pool()` / `shared_hot_pool()`
    ///    in production code of `pricing/state_backend.rs`!
    #[test]
    fn c12_2c_seqlock_retry_uses_delayed_queue_never_sleeps_compute_worker() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Condvar, Mutex};
        use std::time::Instant;

        let bulk1 = FlatComputePool::new_custom("mev-bulk-", ComputePoolKind::Bulk, 1);
        let retry_q = DelayedRetryQueue::new("mev-retry-c12-2c-test");

        let attempt_threads = Arc::new(Mutex::new(Vec::<String>::new()));
        let attempt0_done = Arc::new((Mutex::new(false), Condvar::new()));
        let attempt_counter = Arc::new(AtomicUsize::new(0));

        let bulk_for_retry = Arc::clone(&bulk1);
        let rq_for_retry = Arc::clone(&retry_q);
        let threads_for_retry = Arc::clone(&attempt_threads);
        let a0_done_for_retry = Arc::clone(&attempt0_done);
        let cnt_for_retry = Arc::clone(&attempt_counter);

        // Run the retry coordinator on an external non-worker thread (`mev-coord-seqlock-test`).
        let coord_handle = std::thread::Builder::new()
            .name("mev-coord-seqlock-test".to_string())
            .spawn(move || {
                run_with_delayed_seqlock_retry(
                    &bulk_for_retry,
                    &rq_for_retry,
                    FlatJobSpec::new(
                        "c12-2c-seqlock-test",
                        ComputePriorityTier::BackgroundBulk,
                        ComputeStage::Cutover,
                    ),
                    5,
                    Duration::from_millis(45),
                    move |attempt| {
                        let th = Arc::clone(&threads_for_retry);
                        let a0 = Arc::clone(&a0_done_for_retry);
                        let cnt = Arc::clone(&cnt_for_retry);
                        Box::new(move || {
                            let name = std::thread::current()
                                .name()
                                .unwrap_or("unnamed")
                                .to_string();
                            assert!(
                                assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly)
                                    .is_ok(),
                                "seqlock attempt must run on StrictPoolOnly worker, got {name}"
                            );
                            th.lock().unwrap().push(name);
                            let idx = cnt.fetch_add(1, Ordering::AcqRel);
                            assert_eq!(idx, attempt);
                            if attempt == 0 {
                                {
                                    let (m, cv) = &*a0;
                                    *m.lock().unwrap() = true;
                                    cv.notify_all();
                                }
                                SingleAttemptOutcome::SeqlockRetry(
                                    PricingStateError::ConcurrentMutation(
                                        "simulated seqlock collision #0".into(),
                                    ),
                                )
                            } else if attempt == 1 {
                                SingleAttemptOutcome::SeqlockRetry(
                                    PricingStateError::ConcurrentMutation(
                                        "simulated seqlock collision #1".into(),
                                    ),
                                )
                            } else {
                                SingleAttemptOutcome::Done(42_000u64)
                            }
                        })
                    },
                )
            })
            .expect("spawn coordinator thread");

        // Wait until attempt 0 finishes and enters the 45ms DelayedRetryQueue backoff.
        {
            let (m, cv) = &*attempt0_done;
            let mut g = m.lock().unwrap();
            while !*g {
                g = cv.wait(g).unwrap();
            }
        }

        // IMMEDIATELY submit an independent job onto the SAME 1-thread `BULK=1` pool!
        // If attempt 0 had slept inside the worker, this probe would block for >= 45ms!
        let probe_t0 = Instant::now();
        let probe_res = bulk1
            .run_single(
                FlatJobSpec::new(
                    "c12-2c-worker-not-sleeping-probe",
                    ComputePriorityTier::BackgroundBulk,
                    ComputeStage::Cutover,
                ),
                Arc::new(AtomicBool::new(false)),
                || {
                    assert!(is_current_thread_in_flat_pool_kind(ComputePoolKind::Bulk));
                    std::thread::current().name().unwrap_or("").to_string()
                },
            )
            .expect("independent probe on BULK=1 must succeed without blocking on seqlock backoff");
        let probe_elapsed = probe_t0.elapsed();
        assert!(
            probe_res.starts_with("mev-bulk-"),
            "probe must run on mev-bulk-*, got {probe_res}"
        );
        assert!(
            probe_elapsed < Duration::from_millis(35),
            "BULK=1 worker MUST be immediately free during 45ms DelayedRetryQueue backoff (probe took {probe_elapsed:?})!"
        );

        let final_val = coord_handle
            .join()
            .expect("join coordinator")
            .expect("attempt 2 must succeed after 2 delayed retries");
        assert_eq!(final_val, 42_000u64);
        assert_eq!(attempt_counter.load(Ordering::Acquire), 3);
        assert_eq!(
            retry_q.scheduled_count(),
            2,
            "exactly 2 retries (attempts 1 & 2) must be scheduled in DelayedRetryQueue"
        );
        assert_eq!(
            retry_q.executed_count(),
            2,
            "both delayed retries must execute via DelayedRetryQueue"
        );
        assert_eq!(bulk1.nested_reject_count(), 0);
        let ran_threads = attempt_threads.lock().unwrap().clone();
        assert_eq!(ran_threads.len(), 3);
        assert!(
            ran_threads.iter().all(|n| n.starts_with("mev-bulk-")),
            "all attempts must run on mev-bulk-* workers, got {ran_threads:?}"
        );

        // Fatal infra errors MUST abort on attempt 0 with ZERO delayed retries scheduled.
        let sched_before_fatal = retry_q.scheduled_count();
        let fatal_res: Result<u64, PricingStateError> = run_with_delayed_seqlock_retry(
            &bulk1,
            &retry_q,
            FlatJobSpec::new(
                "c12-2c-fatal-no-retry",
                ComputePriorityTier::BackgroundBulk,
                ComputeStage::Cutover,
            ),
            5,
            Duration::from_millis(20),
            |attempt| {
                assert_eq!(attempt, 0, "fatal error must never schedule retry attempt");
                Box::new(|| {
                    SingleAttemptOutcome::Fatal(PricingStateError::DecodeError(
                        "fatal decode".into(),
                    ))
                })
            },
        );
        assert!(matches!(fatal_res, Err(PricingStateError::DecodeError(_))));
        assert_eq!(retry_q.scheduled_count(), sched_before_fatal);

        // Verify `LiveMdbxStateBackend::run_on_bulk_pool` & `run_on_hot_pool` run on flat pools
        // and execute inline without nesting when already on a flat worker!
        let _hot_test_guard = crate::HOT_POOL_TEST_LOCK.blocking_lock();
        let mem_db = Arc::new(StateDb::new_memory_only(
            mev_revm::StateDbConfig::production_strict(),
        ));
        let backend = LiveMdbxStateBackend::new(mem_db, 100, B256::repeat_byte(0x11));
        let (bulk_name, bulk_in_flat, bulk_nested_ok) = backend
            .run_on_bulk_pool(|be| {
                let inner = be.run_on_bulk_pool(|_| Ok(true))?;
                Ok((
                    std::thread::current().name().unwrap_or("").to_string(),
                    is_current_thread_in_flat_pool_kind(ComputePoolKind::Bulk),
                    inner,
                ))
            })
            .expect("run_on_bulk_pool");
        assert!(bulk_name.starts_with("mev-bulk-"));
        assert!(bulk_in_flat);
        assert!(bulk_nested_ok);

        let (hot_name, hot_in_flat, hot_nested_ok) = backend
            .run_on_hot_pool(|be| {
                let inner = be.run_on_hot_pool(|_| Ok(true))?;
                Ok((
                    std::thread::current().name().unwrap_or("").to_string(),
                    is_current_thread_in_flat_pool_kind(ComputePoolKind::Hot),
                    inner,
                ))
            })
            .expect("run_on_hot_pool");
        assert!(hot_name.starts_with("mev-hot-"));
        assert!(hot_in_flat);
        assert!(hot_nested_ok);
        assert_eq!(shared_flat_bulk_pool().nested_reject_count(), 0);
        assert_eq!(shared_flat_hot_pool().nested_reject_count(), 0);

        // Source-level guard: ZERO `std::thread::sleep`, `shared_bulk_pool()`, or `shared_hot_pool()`
        // in production code of `pricing/state_backend.rs`!
        let src = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("src/pricing/state_backend.rs"),
        )
        .expect("read state_backend.rs");
        for (idx, line) in src.lines().enumerate() {
            let trimmed = line.trim();
            if trimmed.starts_with("#[cfg(test)]") && trimmed.contains("mod ") {
                break;
            }
            if trimmed == "#[cfg(test)]" {
                let next_mod = src
                    .lines()
                    .skip(idx + 1)
                    .map(str::trim)
                    .find(|l| !l.is_empty() && !l.starts_with("//") && !l.starts_with("#["))
                    .is_some_and(|l| l.starts_with("mod "));
                if next_mod {
                    break;
                }
                continue;
            }
            if trimmed.starts_with("//") {
                continue;
            }
            assert!(
                !trimmed.contains("thread::sleep"),
                "forbidden thread::sleep in production state_backend.rs:{}: {trimmed}",
                idx + 1
            );
            assert!(
                !trimmed.contains("shared_bulk_pool()") && !trimmed.contains("shared_hot_pool()"),
                "forbidden Rayon pool call in production state_backend.rs:{}: {trimmed}",
                idx + 1
            );
        }
    }
}
