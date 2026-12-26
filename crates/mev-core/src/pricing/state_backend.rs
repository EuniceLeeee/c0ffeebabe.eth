//! Pinned block state backends for L0 incremental pricing (`#![forbid(unsafe_code)]`):
//! - [`OfflineSqliteStateFixture`] & [`OfflineSqliteStateBackend`]: zero-CU point-in-time state
//!   reader over R0-A+ rescued SQLite fixtures (`state-snapshot-26708683-26708787.sqlite` and
//!   `state-snapshot-26711799-26711899.sqlite`), supporting ANY block `B` in the fixture range
//!   via `block_account_deltas` + `block_storage_deltas` + `headers` (`BLOCKHASH`).
//! - [`OverlayStateDb`]: composable in-memory storage/account overlay on any [`PinnedStateProvider`]
//!   (used for synthetic reorgs, R-25 zero-log storage drift verification, and state overrides).
//! - [`PinnedRevmExecutor`]: demand-fetched in-process REVM + `mev-selector-vm` single-leg BotVM
//!   quoter executing over any [`PinnedStateProvider`] via `mev_revm::inproc_revm::InProcessRevmEngine`
//!   and `mev_selector_vm::runtime::quote_single_leg_botvm_revm`.
//! - [`LiveMdbxStateBackend`]: pinned Reth MDBX backend wrapping `mev_revm::StateDb` and
//!   strictly enforcing **R-29** (MDBX RO transactions ONLY inside fixed `HOT_POOL`/`BULK_POOL`
//!   worker threads; Tokio/Journal/SQLite threads are rejected) and **R-03** (`BULK_POOL` yields
//!   when `HOT_IN_FLIGHT > 0`).
//! - [`PoolStateCache`]: bounded block-scoped `eth_call`, slot, and ERC-20 balance-slot cache
//!   replacing `pool-state-cache.ts` & `pinned-reth-quote-backend.ts` pass-scoped memoization.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use alloy_primitives::{Address, B256, Bytes, KECCAK256_EMPTY, U256, keccak256};
use mev_contracts::{BlockHeaderSummary, RuntimeClock};
use mev_revm::exec_facts::{DEFAULT_STARTUP_BATCH_ITEM_GAS_CAP, ExecFact};
use mev_revm::inproc_revm::InProcessRevmEngine;
use mev_revm::revm_types::{
    MISS_KIND_ACCOUNT, MISS_KIND_BLOCK_HASH, MISS_KIND_CODE, MISS_KIND_STORAGE,
    R2_FLAG_SKIP_WITNESS, WireAccountOverride, WireApplyBaseBlockReq, WireBaseAccount, WireCall,
    WireEnvelope, WireMergeLearnedPatchReq, WireRunR2Req, WireSharedOverrides, WireTargetEnv,
};
use mev_revm::state_db::{
    L0Overlay, RethAccount, StateDbConfig, decode_compact_bytecode, encode_compact_bytecode,
};
use mev_revm::{
    MdbxThreadPolicy, StateDb, StateDbError, assert_mdbx_ro_thread_allowed, is_hot_in_flight,
    shared_bulk_pool, shared_hot_pool, yield_if_hot_in_flight,
};
use mev_selector_vm::declarative_execution::{fast_balance_of_calldata, hex_to_bytes_strict};
use mev_selector_vm::runtime::{
    RevmBlockContext, SingleLegQuoteOutcome, quote_single_leg_botvm_revm,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};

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

/// Pure-Rust pinned account record (decoupled from direct `revm` crate types).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinnedAccountState {
    pub nonce: u64,
    pub balance: U256,
    pub code_hash: B256,
    pub code: Option<Vec<u8>>,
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

// ─── Offline SQLite State Fixture Backend (0 Alchemy CU) ───────────────────

/// Read-only handle to a rescued R0-A+ SQLite state fixture database.
/// Create per-block pinned views via [`OfflineSqliteStateFixture::pin_block`].
pub struct OfflineSqliteStateFixture {
    path: PathBuf,
    base_block: u64,
    conn: Mutex<Connection>,
}

impl OfflineSqliteStateFixture {
    /// Opens a read-only SQLite state fixture (`state-snapshot-*.sqlite`).
    pub fn open_readonly(path: impl AsRef<Path>) -> Result<Arc<Self>, PricingStateError> {
        let path_buf = path.as_ref().to_path_buf();
        let conn = Connection::open_with_flags(
            &path_buf,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| PricingStateError::Sqlite(format!("open {}: {e}", path_buf.display())))?;
        let base_block_str: Option<String> = conn
            .query_row(
                "SELECT value FROM metadata WHERE key = 'base_block'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| PricingStateError::Sqlite(format!("read base_block metadata: {e}")))?;
        let base_block = match base_block_str {
            Some(s) => s.parse::<u64>().map_err(|e| {
                PricingStateError::InvalidEncoding(format!("invalid base_block `{s}`: {e}"))
            })?,
            None => conn
                .query_row(
                    "SELECT MIN(block_number) FROM block_storage_deltas",
                    [],
                    |r| r.get::<_, Option<i64>>(0),
                )
                .map_err(|e| PricingStateError::Sqlite(format!("infer base_block: {e}")))?
                .map(|min_d| min_d.saturating_sub(1) as u64)
                .unwrap_or(0),
        };
        Ok(Arc::new(Self {
            path: path_buf,
            base_block,
            conn: Mutex::new(conn),
        }))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn base_block(&self) -> u64 {
        self.base_block
    }

    /// Reads the canonical header summary for `block_number` from the SQLite `headers` table.
    pub fn block_header(&self, block_number: u64) -> Result<BlockHeaderSummary, PricingStateError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| PricingStateError::Sqlite(format!("sqlite mutex poisoned: {e}")))?;
        let row: Option<(String, String, i64, String, i64, String)> = conn
            .query_row(
                "SELECT block_hash, parent_hash, timestamp, COALESCE(base_fee_per_gas, '0x0'), \
                 gas_limit, header_json FROM headers WHERE block_number = ?1",
                [block_number as i64],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .optional()
            .map_err(|e| PricingStateError::Sqlite(format!("headers query {block_number}: {e}")))?;
        let Some((bh_s, ph_s, ts, bf_s, gas_limit, header_json)) = row else {
            return Err(PricingStateError::MissingBlockHeader(block_number));
        };
        let block_hash: B256 = bh_s.parse().map_err(|e| {
            PricingStateError::InvalidEncoding(format!("block_hash `{bh_s}`: {e}"))
        })?;
        let parent_hash: B256 = ph_s.parse().map_err(|e| {
            PricingStateError::InvalidEncoding(format!("parent_hash `{ph_s}`: {e}"))
        })?;
        let base_fee = parse_hex_u128(&bf_s)?;
        let gas_used = serde_json::from_str::<serde_json::Value>(&header_json)
            .ok()
            .and_then(|v| v.get("gasUsed").and_then(|x| x.as_str()).map(str::to_string))
            .and_then(|s| u64::from_str_radix(s.trim_start_matches("0x"), 16).ok())
            .unwrap_or(0);
        Ok(BlockHeaderSummary {
            number: block_number,
            hash: block_hash,
            parent_hash,
            timestamp_sec: ts.max(0) as u64,
            base_fee_per_gas_wei: base_fee,
            gas_limit: gas_limit.max(0) as u64,
            gas_used,
            slot: None,
        })
    }

    /// Reads the `RevmBlockContext` (including coinbase & prevrandao when present in `header_json`).
    pub fn revm_block_context(
        &self,
        block_number: u64,
    ) -> Result<RevmBlockContext, PricingStateError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| PricingStateError::Sqlite(format!("sqlite mutex poisoned: {e}")))?;
        let row: Option<(i64, String, i64, String)> = conn
            .query_row(
                "SELECT timestamp, COALESCE(base_fee_per_gas, '0x0'), gas_limit, header_json \
                 FROM headers WHERE block_number = ?1",
                [block_number as i64],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(|e| PricingStateError::Sqlite(format!("headers query {block_number}: {e}")))?;
        let Some((ts, bf_s, gas_limit, header_json)) = row else {
            return Err(PricingStateError::MissingBlockHeader(block_number));
        };
        let ts_u64 = ts.max(0) as u64;
        let basefee = parse_hex_u128(&bf_s)? as u64;
        let parsed = serde_json::from_str::<serde_json::Value>(&header_json).ok();
        let coinbase = parsed
            .as_ref()
            .and_then(|v| v.get("miner").and_then(|x| x.as_str()))
            .and_then(|s| s.parse::<Address>().ok())
            .unwrap_or(Address::ZERO);
        let prevrandao = parsed
            .as_ref()
            .and_then(|v| v.get("mixHash").and_then(|x| x.as_str()))
            .and_then(|s| s.parse::<B256>().ok())
            .unwrap_or(B256::ZERO);
        Ok(RevmBlockContext {
            number: block_number,
            timestamp: ts_u64,
            gas_limit: gas_limit.max(0) as u64,
            basefee,
            coinbase,
            prevrandao,
            spec_id: RevmBlockContext::mainnet_spec_for_timestamp(ts_u64),
        })
    }

    /// Lists all `(address, slot, value)` storage mutations recorded in `block_storage_deltas`
    /// for `block_number`.
    pub fn storage_deltas_at_block(
        &self,
        block_number: u64,
    ) -> Result<Vec<(Address, B256, U256)>, PricingStateError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| PricingStateError::Sqlite(format!("sqlite mutex poisoned: {e}")))?;
        let mut stmt = conn
            .prepare(
                "SELECT address, slot, value FROM block_storage_deltas WHERE block_number = ?1",
            )
            .map_err(|e| PricingStateError::Sqlite(format!("prepare delta query: {e}")))?;
        let rows = stmt
            .query_map([block_number as i64], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Vec<u8>>(2)?,
                ))
            })
            .map_err(|e| PricingStateError::Sqlite(format!("query deltas: {e}")))?;
        let mut out = Vec::new();
        for item in rows {
            let (addr_s, slot_s, val_bytes) =
                item.map_err(|e| PricingStateError::Sqlite(format!("read delta row: {e}")))?;
            if let (Ok(addr), Ok(slot)) = (addr_s.parse::<Address>(), slot_s.parse::<B256>()) {
                let val = if val_bytes.is_empty() {
                    U256::ZERO
                } else {
                    U256::from_be_slice(&val_bytes)
                };
                out.push((addr, slot, val));
            }
        }
        Ok(out)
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
        let addr_str = format!("{address:#x}");
        let conn = self
            .conn
            .lock()
            .map_err(|e| PricingStateError::Sqlite(format!("sqlite mutex: {e}")))?;
        let delta_row: Option<(i64, i64, String, String)> = if block_number > self.base_block {
            conn.query_row(
                "SELECT exists_flag, nonce, balance_hex, code_hash FROM block_account_deltas \
                 WHERE address = ?1 AND block_number <= ?2 ORDER BY block_number DESC LIMIT 1",
                params![&addr_str, block_number as i64],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(|e| PricingStateError::Sqlite(format!("account delta query: {e}")))?
        } else {
            None
        };
        let row = match delta_row {
            Some(r) => Some(r),
            None => conn
                .query_row(
                    "SELECT exists_at_base, nonce, balance_hex, code_hash FROM accounts \
                     WHERE address = ?1",
                    [&addr_str],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()
                .map_err(|e| PricingStateError::Sqlite(format!("accounts query: {e}")))?,
        };
        let Some((exists, nonce, balance_hex, code_hash_hex)) = row else {
            return Ok(None);
        };
        if exists == 0 {
            return Ok(None);
        }
        let balance = U256::from_str_radix(balance_hex.trim_start_matches("0x"), 16)
            .map_err(|e| PricingStateError::InvalidEncoding(format!("balance {balance_hex}: {e}")))?;
        let code_hash: B256 = code_hash_hex.parse().map_err(|e| {
            PricingStateError::InvalidEncoding(format!("code_hash {code_hash_hex}: {e}"))
        })?;
        let code = if code_hash == KECCAK256_EMPTY || code_hash == B256::ZERO {
            None
        } else {
            conn.query_row(
                "SELECT bytecode FROM bytecodes WHERE code_hash = ?1",
                [&code_hash_hex],
                |r| r.get::<_, Vec<u8>>(0),
            )
            .optional()
            .map_err(|e| PricingStateError::Sqlite(format!("bytecodes query: {e}")))?
        };
        Ok(Some(PinnedAccountState {
            nonce: nonce.max(0) as u64,
            balance,
            code_hash,
            code,
        }))
    }

    fn read_code_by_hash(&self, code_hash: B256) -> Result<Option<Vec<u8>>, PricingStateError> {
        if code_hash == KECCAK256_EMPTY || code_hash == B256::ZERO {
            return Ok(Some(Vec::new()));
        }
        let hash_str = format!("{code_hash:#x}");
        let conn = self
            .conn
            .lock()
            .map_err(|e| PricingStateError::Sqlite(format!("sqlite mutex: {e}")))?;
        conn.query_row(
            "SELECT bytecode FROM bytecodes WHERE code_hash = ?1",
            [&hash_str],
            |r| r.get::<_, Vec<u8>>(0),
        )
        .optional()
        .map_err(|e| PricingStateError::Sqlite(format!("code_by_hash query: {e}")))
    }

    fn read_storage_at(
        &self,
        address: Address,
        index: U256,
        block_number: u64,
    ) -> Result<U256, PricingStateError> {
        let addr_hash = keccak256(address.as_slice());
        let slot_be = index.to_be_bytes::<32>();
        let slot_hash = keccak256(slot_be);
        let conn = self
            .conn
            .lock()
            .map_err(|e| PricingStateError::Sqlite(format!("sqlite mutex: {e}")))?;
        if block_number > self.base_block {
            let delta: Option<Vec<u8>> = conn
                .query_row(
                    "SELECT value FROM block_storage_deltas \
                     WHERE addr_hash = ?1 AND slot_hash = ?2 AND block_number <= ?3 \
                     ORDER BY block_number DESC LIMIT 1",
                    params![addr_hash.as_slice(), slot_hash.as_slice(), block_number as i64],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| PricingStateError::Sqlite(format!("storage delta query: {e}")))?;
            if let Some(bytes) = delta {
                return Ok(if bytes.is_empty() {
                    U256::ZERO
                } else {
                    U256::from_be_slice(&bytes)
                });
            }
        }
        let base_hashed: Option<Vec<u8>> = conn
            .query_row(
                "SELECT value FROM storage_hashed WHERE addr_hash = ?1 AND slot_hash = ?2",
                params![addr_hash.as_slice(), slot_hash.as_slice()],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| PricingStateError::Sqlite(format!("storage_hashed query: {e}")))?;
        if let Some(bytes) = base_hashed {
            return Ok(if bytes.is_empty() {
                U256::ZERO
            } else {
                U256::from_be_slice(&bytes)
            });
        }
        let addr_str = format!("{address:#x}");
        let slot_str = format!("0x{}", hex::encode(slot_be));
        let base_plain: Option<String> = conn
            .query_row(
                "SELECT value_hex FROM storage_plain WHERE address = ?1 AND slot = ?2",
                params![&addr_str, &slot_str],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| PricingStateError::Sqlite(format!("storage_plain query: {e}")))?;
        if let Some(vh) = base_plain {
            return U256::from_str_radix(vh.trim_start_matches("0x"), 16)
                .map_err(|e| PricingStateError::InvalidEncoding(format!("storage_plain {vh}: {e}")));
        }
        Ok(U256::ZERO)
    }

    fn read_block_hash(&self, number: u64) -> Result<B256, PricingStateError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| PricingStateError::Sqlite(format!("sqlite mutex: {e}")))?;
        let hash_hex: Option<String> = conn
            .query_row(
                "SELECT block_hash FROM headers WHERE block_number = ?1",
                [number as i64],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| PricingStateError::Sqlite(format!("headers block_hash query: {e}")))?;
        match hash_hex {
            Some(h) => h
                .parse()
                .map_err(|e| PricingStateError::InvalidEncoding(format!("block_hash {h}: {e}"))),
            None => Ok(B256::ZERO),
        }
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

#[derive(Default)]
struct LearnedStateCollector {
    accounts: HashMap<Address, Option<PinnedAccountState>>,
    storages: HashMap<(Address, U256), U256>,
    bytecodes: HashMap<B256, Vec<u8>>,
    block_hashes: BTreeMap<u64, B256>,
}

impl LearnedStateCollector {
    fn record_account(&mut self, addr: Address, state: Option<PinnedAccountState>) {
        if let Some(ref acct) = state {
            if let Some(ref code) = acct.code {
                if !code.is_empty() && acct.code_hash != KECCAK256_EMPTY {
                    self.bytecodes.entry(acct.code_hash).or_insert_with(|| code.clone());
                }
            }
        }
        self.accounts.insert(addr, state);
    }

    fn build_seeded_state_db(
        &self,
        block_number: u64,
        block_hash: B256,
    ) -> Result<StateDb, PricingStateError> {
        let state_db = StateDb::new_memory_only(StateDbConfig::default());
        let mut accounts = Vec::with_capacity(self.accounts.len());
        for (&addr, maybe_acct) in &self.accounts {
            let info_opt = maybe_acct.as_ref().map(|a| {
                let reth = RethAccount {
                    nonce: a.nonce,
                    balance: a.balance,
                    code_hash: if a.code_hash == B256::ZERO {
                        KECCAK256_EMPTY
                    } else {
                        a.code_hash
                    },
                };
                reth.to_account_info()
            });
            accounts.push((addr, info_opt));
        }
        let mut bytecodes = Vec::with_capacity(self.bytecodes.len());
        for (&code_hash, raw) in &self.bytecodes {
            let compact = encode_compact_bytecode(raw);
            let bc = decode_compact_bytecode(&compact).map_err(PricingStateError::from)?;
            bytecodes.push((code_hash, bc));
        }
        let storages: Vec<((Address, U256), U256)> =
            self.storages.iter().map(|(&k, &v)| (k, v)).collect();
        let block_hashes: Vec<(u64, B256)> =
            self.block_hashes.iter().map(|(&n, &h)| (n, h)).collect();
        state_db.seed_verified_block_state(
            block_number,
            block_hash,
            accounts,
            storages,
            bytecodes,
            &block_hashes,
        );
        Ok(state_db)
    }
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

fn wire_base_account(addr: Address, acct: Option<&PinnedAccountState>) -> WireBaseAccount {
    match acct {
        Some(a) => WireBaseAccount {
            address: addr,
            exists: Some(true),
            balance: Some(a.balance),
            nonce: Some(a.nonce),
            code: Some(a.code.clone().unwrap_or_default()),
            reuse_cached_code: false,
        },
        None => WireBaseAccount {
            address: addr,
            exists: Some(false),
            balance: None,
            nonce: None,
            code: None,
            reuse_cached_code: false,
        },
    }
}

fn parse_trailing_u64(msg: &str) -> Option<u64> {
    msg.split_whitespace().last()?.parse::<u64>().ok()
}

fn init_inproc_engine<P: PinnedStateProvider>(
    provider: &P,
    block_ctx: &RevmBlockContext,
    parent_hash: B256,
    collector: &mut LearnedStateCollector,
) -> Result<(InProcessRevmEngine, WireTargetEnv), PricingStateError> {
    let engine = InProcessRevmEngine::new(Some(1), Some(4096));
    let target_env = target_env_from_context(block_ctx);
    let mut base_block_hashes = Vec::new();
    let max_h = provider.block_number();
    let start_h = block_ctx.number.saturating_sub(256);
    for bn in start_h..=max_h {
        if let Ok(bh) = provider.read_block_hash(bn) {
            if bh != B256::ZERO {
                collector.block_hashes.insert(bn, bh);
                base_block_hashes.push((bn, bh));
            }
        }
    }
    engine
        .apply_base_block_typed(WireApplyBaseBlockReq {
            is_reorg: false,
            chain_id: 1,
            parent_hash,
            target_env: target_env.clone(),
            code_bundles: Vec::new(),
            base_accounts: Vec::new(),
            base_storage: Vec::new(),
            base_block_hashes,
        })
        .map_err(PricingStateError::RevmExecution)?;
    Ok((engine, target_env))
}

#[allow(clippy::too_many_arguments)]
fn execute_envelope_demand_fetch<P: PinnedStateProvider>(
    engine: &InProcessRevmEngine,
    provider: &P,
    parent_hash: B256,
    target_env: &WireTargetEnv,
    local_overrides: &[WireAccountOverride],
    calls: &[WireCall],
    collector: &mut LearnedStateCollector,
    observed_storage_misses: Option<&mut Vec<(Address, U256)>>,
) -> Result<(mev_revm::revm_types::WireEnvelopeOutcome, usize), PricingStateError> {
    let mut observed_slots = observed_storage_misses;
    let max_rounds = 256usize;
    for round in 1..=max_rounds {
        let resp = engine
            .execute_envelopes_typed(&WireRunR2Req {
                flags: R2_FLAG_SKIP_WITNESS,
                chain_id: 1,
                parent_hash,
                target_env: target_env.clone(),
                session_id: 0,
                frame_seq: round as u64,
                max_threads: Some(1),
                deadline_ms_from_now: None,
                required_code_bundle_ids: Vec::new(),
                shared_overrides: WireSharedOverrides::Full(Vec::new()),
                envelopes: vec![WireEnvelope {
                    id: Some("l0-probe".to_string()),
                    local_overrides: local_overrides.to_vec(),
                    calls: calls.to_vec(),
                }],
            })
            .map_err(PricingStateError::RevmExecution)?;

        let Some(outcome) = resp.outcomes.into_iter().next() else {
            return Err(PricingStateError::RevmExecution(
                "inproc revm returned empty outcomes".to_string(),
            ));
        };
        let Some(miss) = outcome.miss.as_ref() else {
            return Ok((outcome, round));
        };

        let mut patch_accounts = Vec::new();
        let mut patch_storage = Vec::new();
        let mut patch_hashes = Vec::new();
        match miss.kind {
            MISS_KIND_ACCOUNT => {
                let Some(addr) = miss.address else {
                    return Err(PricingStateError::RevmExecution(format!(
                        "account miss without address: {}",
                        miss.message
                    )));
                };
                let acct = provider.read_account(addr)?;
                patch_accounts.push(wire_base_account(addr, acct.as_ref()));
                collector.record_account(addr, acct);
            }
            MISS_KIND_STORAGE => {
                let (Some(addr), Some(slot)) = (miss.address, miss.slot) else {
                    return Err(PricingStateError::RevmExecution(format!(
                        "storage miss without (addr, slot): {}",
                        miss.message
                    )));
                };
                let val = provider.read_storage(addr, slot)?;
                if let Some(ref mut list) = observed_slots {
                    list.push((addr, slot));
                }
                collector.storages.insert((addr, slot), val);
                patch_storage.push((addr, slot, val));
            }
            MISS_KIND_BLOCK_HASH => {
                let bn = parse_trailing_u64(&miss.message).ok_or_else(|| {
                    PricingStateError::RevmExecution(format!(
                        "unparseable blockhash miss: {}",
                        miss.message
                    ))
                })?;
                let bh = provider.read_block_hash(bn)?;
                collector.block_hashes.insert(bn, bh);
                patch_hashes.push((bn, bh));
            }
            MISS_KIND_CODE => {
                return Err(PricingStateError::RevmExecution(format!(
                    "unexpected standalone code miss: {}",
                    miss.message
                )));
            }
            other => {
                return Err(PricingStateError::RevmExecution(format!(
                    "unknown miss kind {other}: {}",
                    miss.message
                )));
            }
        }
        engine
            .merge_learned_patch_typed(WireMergeLearnedPatchReq {
                parent_hash,
                accounts: patch_accounts,
                storage: patch_storage,
                block_hashes: patch_hashes,
            })
            .map_err(PricingStateError::RevmExecution)?;
    }
    Err(PricingStateError::RevmExecution(
        "exceeded max demand-fetch rounds (256)".to_string(),
    ))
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
        let mut collector = LearnedStateCollector::default();
        let (engine, target_env) =
            init_inproc_engine(provider, &block_ctx, header.hash, &mut collector)?;

        let cd = hex_to_bytes_strict(
            &fast_balance_of_calldata(&format!("{holder:#x}"))
                .map_err(PricingStateError::InvalidEncoding)?,
        )
        .map_err(PricingStateError::InvalidEncoding)?;
        let call = WireCall::Inline {
            from: Address::ZERO,
            to: token,
            value: U256::ZERO,
            gas_limit: 250_000,
            gas_price: Some(block_ctx.basefee),
            data: Bytes::from(cd),
        };
        let mut observed_slots = Vec::new();
        let gas_donor_ov = WireAccountOverride {
            address: Address::ZERO,
            balance: Some(U256::from(100_000_000_000_000_000_000_u128)),
            nonce: None,
            inline_code: None,
            code_bundle_id: None,
            state_diff: Vec::new(),
        };
        let (probe, _) = execute_envelope_demand_fetch(
            &engine,
            provider,
            header.hash,
            &target_env,
            std::slice::from_ref(&gas_donor_ov),
            std::slice::from_ref(&call),
            &mut collector,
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
            let mut ovs = vec![gas_donor_ov.clone()];
            ovs.push(WireAccountOverride {
                address: slot_addr,
                balance: None,
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_diff: vec![(slot_key, sentinel)],
            });
            let (check, _) = execute_envelope_demand_fetch(
                &engine,
                provider,
                header.hash,
                &target_env,
                &ovs,
                std::slice::from_ref(&call),
                &mut collector,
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

        let mut collector = LearnedStateCollector::default();
        let (engine, target_env) =
            init_inproc_engine(provider, &block_ctx, header.hash, &mut collector)?;

        // Preload executor account so seeded StateDb always has it.
        let exec_acct = provider.read_account(executor)?;
        collector.record_account(executor, exec_acct.clone());
        let mut init_accounts = vec![wire_base_account(executor, exec_acct.as_ref())];
        if effective_caller != executor {
            let caller_acct = provider.read_account(effective_caller)?;
            collector.record_account(effective_caller, caller_acct.clone());
            init_accounts.push(wire_base_account(effective_caller, caller_acct.as_ref()));
        }
        engine
            .merge_learned_patch_typed(WireMergeLearnedPatchReq {
                parent_hash: header.hash,
                accounts: init_accounts,
                storage: Vec::new(),
                block_hashes: Vec::new(),
            })
            .map_err(PricingStateError::RevmExecution)?;

        // Step 1: Discover & seed token_in balance slot (or native ETH balance).
        let mut local_overrides = Vec::new();
        let gas_cushion = U256::from(100_000_000_000_000_000_000_u128);
        let cur_exec_eth = exec_acct.as_ref().map(|a| a.balance).unwrap_or(U256::ZERO);

        if token_in == Address::ZERO {
            local_overrides.push(WireAccountOverride {
                address: executor,
                balance: Some(cur_exec_eth.saturating_add(amount_in).saturating_add(gas_cushion)),
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_diff: Vec::new(),
            });
            if effective_caller != executor {
                local_overrides.push(WireAccountOverride {
                    address: effective_caller,
                    balance: Some(gas_cushion),
                    nonce: None,
                    inline_code: None,
                    code_bundle_id: None,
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
            collector.storages.insert((slot_addr, slot_key), cur_slot_val);
            if let Ok(slot_acct) = provider.read_account(slot_addr) {
                collector.record_account(slot_addr, slot_acct);
            }
            local_overrides.push(WireAccountOverride {
                address: slot_addr,
                balance: None,
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_diff: vec![(slot_key, cur_slot_val.saturating_add(amount_in))],
            });
            local_overrides.push(WireAccountOverride {
                address: effective_caller,
                balance: Some(gas_cushion),
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_diff: Vec::new(),
            });
        }
        // Ensure Address::ZERO has gas cushion for balanceOf calls.
        local_overrides.push(WireAccountOverride {
            address: Address::ZERO,
            balance: Some(gas_cushion),
            nonce: None,
            inline_code: None,
            code_bundle_id: None,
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
            calls.push(WireCall::Inline {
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
            calls.push(WireCall::Inline {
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
        calls.push(WireCall::Inline {
            from: effective_caller,
            to: executor,
            value: U256::ZERO,
            gas_limit: gas_cap,
            gas_price: Some(block_ctx.basefee),
            data: Bytes::copy_from_slice(subscript_calldata),
        });
        let idx_post_in = if token_in != Address::ZERO {
            let idx = calls.len();
            calls.push(WireCall::Inline {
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
            calls.push(WireCall::Inline {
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
            &mut collector,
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

        // Run canonical `mev_selector_vm::runtime::quote_single_leg_botvm_revm` over a memory-only
        // `StateDb` seeded with the exact demand-fetched state subset (exact ExecFact + native ETH!).
        let seeded_db = collector.build_seeded_state_db(provider.block_number(), header.hash)?;
        let l0 = L0Overlay::new();
        let view = seeded_db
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

        let exec_call_ok = envelope_out
            .calls
            .get(idx_exec)
            .is_some_and(|c| c.status_ok);
        let amount_out = if svm_out.amount_out.is_some() {
            svm_out.amount_out
        } else if exec_call_ok {
            inproc_amount_out.filter(|v| *v > U256::ZERO)
        } else {
            None
        };
        let amount_spent = if amount_out.is_some() {
            inproc_amount_spent.or(Some(amount_in))
        } else {
            inproc_amount_spent
        };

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

/// Live pinned Reth MDBX state backend strictly enforcing R-29 fixed-thread-slot discipline:
/// MDBX RO transactions are permitted ONLY inside `mev-hot-*` (`HOT_POOL`) and `mev-bulk-*`
/// (`BULK_POOL`) worker threads; Tokio/Journal/SQLite threads are rejected fail-closed!
#[derive(Clone)]
pub struct LiveMdbxStateBackend {
    state_db: Arc<StateDb>,
    pinned_block_number: u64,
    pinned_block_hash: B256,
    thread_policy: MdbxThreadPolicy,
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
        }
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

    /// Executes a single-leg BotVM `execSubscript` quote directly against pinned `StateDbView`
    /// strictly inside `shared_bulk_pool()` (R-29 + R-03).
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
        let block = block_ctx.clone();
        let calldata = subscript_calldata.to_vec();
        self.run_on_bulk_pool(|be| {
            let l0 = L0Overlay::new();
            let view = be
                .state_db
                .view(be.pinned_block_hash, &l0)
                .map_err(PricingStateError::from)?;
            quote_single_leg_botvm_revm(
                &view, &block, executor, token_in, token_out, amount_in, &calldata, gas_limit,
                clock,
            )
            .map_err(PricingStateError::RevmExecution)
        })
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

fn parse_hex_u128(s: &str) -> Result<u128, PricingStateError> {
    let trimmed = s.trim();
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if hex.is_empty() {
            return Ok(0);
        }
        u128::from_str_radix(hex, 16)
            .map_err(|e| PricingStateError::InvalidEncoding(format!("hex u128 `{s}`: {e}")))
    } else {
        trimmed
            .parse::<u128>()
            .map_err(|e| PricingStateError::InvalidEncoding(format!("dec u128 `{s}`: {e}")))
    }
}
