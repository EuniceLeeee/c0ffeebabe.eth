//! Canonical read-only offline SQLite state fixture reader (`D7`).
//!
//! Unifies point-in-time account, bytecode, storage, header, lookback block-hash, and storage
//! delta queries over rescued Stage 0 SQLite fixtures (`state-snapshot-*.sqlite`, 0 Alchemy CU),
//! serving both L0 pricing (`mev-core::pricing`) and R2 overlay probing (`mev-core::r2_overlay`)
//! from a single `#![forbid(unsafe_code)]` implementation.

#![forbid(unsafe_code)]

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use alloy_primitives::{keccak256, Address, B256, KECCAK256_EMPTY, U256};
use mev_contracts::BlockHeaderSummary;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};

use crate::state_db::RethAccount;

/// Structured error returned by [`OfflineSqliteStateFixture`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SqliteFixtureError {
    Sqlite(String),
    MissingBlockHeader(u64),
    InvalidEncoding(String),
}

impl fmt::Display for SqliteFixtureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Sqlite(msg) => write!(f, "sqlite fixture error: {msg}"),
            Self::MissingBlockHeader(n) => write!(f, "missing block header {n}"),
            Self::InvalidEncoding(msg) => write!(f, "sqlite fixture encoding error: {msg}"),
        }
    }
}

impl std::error::Error for SqliteFixtureError {}

impl From<SqliteFixtureError> for String {
    fn from(err: SqliteFixtureError) -> Self {
        err.to_string()
    }
}

/// Point-in-time Ethereum account state plus optional raw contract bytecode.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SqliteFixtureAccount {
    pub nonce: u64,
    pub balance: U256,
    pub code_hash: B256,
    pub code: Option<Vec<u8>>,
}

impl SqliteFixtureAccount {
    #[inline]
    pub fn to_reth_account(&self) -> RethAccount {
        RethAccount {
            nonce: self.nonce,
            balance: self.balance,
            code_hash: self.code_hash,
        }
    }
}

/// Read-only point-in-time Ethereum state reader backed by a rescued Stage 0 SQLite fixture
/// (`state-snapshot-*.sqlite`, zero Alchemy CU).
pub struct OfflineSqliteStateFixture {
    path: PathBuf,
    base_block: u64,
    conn: Mutex<Connection>,
}

impl OfflineSqliteStateFixture {
    /// Opens a read-only SQLite state fixture and infers `base_block` from `metadata`
    /// (falling back to `MIN(block_number) - 1` in `block_storage_deltas`).
    pub fn open_readonly(path: impl AsRef<Path>) -> Result<Self, SqliteFixtureError> {
        let path_buf = path.as_ref().to_path_buf();
        let conn = Connection::open_with_flags(
            &path_buf,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| SqliteFixtureError::Sqlite(format!("open {}: {e}", path_buf.display())))?;

        let base_block_str: Option<String> = conn
            .query_row(
                "SELECT value FROM metadata WHERE key = 'base_block'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| SqliteFixtureError::Sqlite(format!("read base_block metadata: {e}")))?;

        let base_block = match base_block_str {
            Some(s) => s.trim().parse::<u64>().map_err(|e| {
                SqliteFixtureError::InvalidEncoding(format!("invalid base_block `{s}`: {e}"))
            })?,
            None => conn
                .query_row(
                    "SELECT MIN(block_number) FROM block_storage_deltas",
                    [],
                    |r| r.get::<_, Option<i64>>(0),
                )
                .map_err(|e| SqliteFixtureError::Sqlite(format!("infer base_block: {e}")))?
                .map(|min_d| min_d.saturating_sub(1).max(0) as u64)
                .unwrap_or(0),
        };

        Ok(Self {
            path: path_buf,
            base_block,
            conn: Mutex::new(conn),
        })
    }

    /// Opens a read-only SQLite state fixture with an explicitly specified `base_block`.
    pub fn open_readonly_with_base_block(
        path: impl AsRef<Path>,
        base_block: u64,
    ) -> Result<Self, SqliteFixtureError> {
        let path_buf = path.as_ref().to_path_buf();
        let conn = Connection::open_with_flags(
            &path_buf,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| SqliteFixtureError::Sqlite(format!("open {}: {e}", path_buf.display())))?;

        Ok(Self {
            path: path_buf,
            base_block,
            conn: Mutex::new(conn),
        })
    }

    #[inline]
    pub fn path(&self) -> &Path {
        &self.path
    }

    #[inline]
    pub fn base_block(&self) -> u64 {
        self.base_block
    }

    /// Reads the canonical [`BlockHeaderSummary`] for `block_number` from `headers`.
    pub fn block_header(&self, block_number: u64) -> Result<BlockHeaderSummary, SqliteFixtureError> {
        self.block_header_with_env(block_number)
            .map(|(header, _, _)| header)
    }

    /// Reads `(BlockHeaderSummary, coinbase, prevrandao)` for `block_number` from `headers`.
    pub fn block_header_with_env(
        &self,
        block_number: u64,
    ) -> Result<(BlockHeaderSummary, Address, B256), SqliteFixtureError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| SqliteFixtureError::Sqlite(format!("sqlite mutex poisoned: {e}")))?;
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
            .map_err(|e| SqliteFixtureError::Sqlite(format!("headers query {block_number}: {e}")))?;

        let Some((bh_s, ph_s, ts, bf_s, gas_limit, header_json)) = row else {
            return Err(SqliteFixtureError::MissingBlockHeader(block_number));
        };

        let block_hash: B256 = bh_s.parse().map_err(|e| {
            SqliteFixtureError::InvalidEncoding(format!("block_hash `{bh_s}`: {e}"))
        })?;
        let parent_hash: B256 = ph_s.parse().map_err(|e| {
            SqliteFixtureError::InvalidEncoding(format!("parent_hash `{ph_s}`: {e}"))
        })?;
        let base_fee = parse_u128_hex_or_dec(&bf_s)?;

        let parsed = serde_json::from_str::<serde_json::Value>(&header_json).ok();
        let gas_used = parsed
            .as_ref()
            .and_then(|v| v.get("gasUsed").and_then(|x| x.as_str()))
            .and_then(|s| parse_u64_hex_or_dec(s).ok())
            .unwrap_or(0);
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

        let header = BlockHeaderSummary {
            number: block_number,
            hash: block_hash,
            parent_hash,
            timestamp_sec: ts.max(0) as u64,
            base_fee_per_gas_wei: base_fee,
            gas_limit: gas_limit.max(0) as u64,
            gas_used,
            slot: None,
        };
        Ok((header, coinbase, prevrandao))
    }

    /// Reads point-in-time account state (plus raw bytecode when present) at `block_number`.
    pub fn read_account_at_block(
        &self,
        address: Address,
        block_number: u64,
    ) -> Result<Option<SqliteFixtureAccount>, SqliteFixtureError> {
        let addr_str = format!("{address:#x}");
        let conn = self
            .conn
            .lock()
            .map_err(|e| SqliteFixtureError::Sqlite(format!("sqlite mutex poisoned: {e}")))?;

        let delta_row: Option<(i64, i64, String, String)> = if block_number > self.base_block {
            conn.query_row(
                "SELECT exists_flag, nonce, balance_hex, code_hash FROM block_account_deltas \
                 WHERE address = ?1 AND block_number <= ?2 ORDER BY block_number DESC LIMIT 1",
                params![&addr_str, block_number as i64],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(|e| SqliteFixtureError::Sqlite(format!("account delta query: {e}")))?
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
                .map_err(|e| SqliteFixtureError::Sqlite(format!("accounts query: {e}")))?,
        };

        let Some((exists, nonce, balance_hex, code_hash_hex)) = row else {
            return Ok(None);
        };
        if exists == 0 {
            return Ok(None);
        }

        let balance = parse_u256_hex_or_dec(&balance_hex)?;
        let code_hash: B256 = code_hash_hex.parse().map_err(|e| {
            SqliteFixtureError::InvalidEncoding(format!("code_hash `{code_hash_hex}`: {e}"))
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
            .map_err(|e| SqliteFixtureError::Sqlite(format!("bytecodes query: {e}")))?
        };

        Ok(Some(SqliteFixtureAccount {
            nonce: nonce.max(0) as u64,
            balance,
            code_hash,
            code,
        }))
    }

    /// Reads raw contract bytecode by `code_hash` from `bytecodes`.
    pub fn read_bytecode(&self, code_hash: B256) -> Result<Option<Vec<u8>>, SqliteFixtureError> {
        if code_hash == KECCAK256_EMPTY || code_hash == B256::ZERO {
            return Ok(Some(Vec::new()));
        }
        let hash_str = format!("{code_hash:#x}");
        let conn = self
            .conn
            .lock()
            .map_err(|e| SqliteFixtureError::Sqlite(format!("sqlite mutex poisoned: {e}")))?;
        conn.query_row(
            "SELECT bytecode FROM bytecodes WHERE code_hash = ?1",
            [&hash_str],
            |r| r.get::<_, Vec<u8>>(0),
        )
        .optional()
        .map_err(|e| SqliteFixtureError::Sqlite(format!("read_bytecode query: {e}")))
    }

    /// Reads a point-in-time storage slot value for `(address, slot)` at `block_number`.
    pub fn read_storage_at_block(
        &self,
        address: Address,
        slot: U256,
        block_number: u64,
    ) -> Result<U256, SqliteFixtureError> {
        let addr_hash = keccak256(address.as_slice());
        let slot_be = slot.to_be_bytes::<32>();
        let slot_hash = keccak256(slot_be);
        let conn = self
            .conn
            .lock()
            .map_err(|e| SqliteFixtureError::Sqlite(format!("sqlite mutex poisoned: {e}")))?;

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
                .map_err(|e| SqliteFixtureError::Sqlite(format!("storage delta query: {e}")))?;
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
            .map_err(|e| SqliteFixtureError::Sqlite(format!("storage_hashed query: {e}")))?;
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
            .map_err(|e| SqliteFixtureError::Sqlite(format!("storage_plain query: {e}")))?;
        if let Some(vh) = base_plain {
            return parse_u256_hex_or_dec(&vh);
        }

        Ok(U256::ZERO)
    }

    /// Reads a single block hash from `headers`, returning `B256::ZERO` if not recorded.
    pub fn read_block_hash(&self, number: u64) -> Result<B256, SqliteFixtureError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| SqliteFixtureError::Sqlite(format!("sqlite mutex poisoned: {e}")))?;
        let hash_hex: Option<String> = conn
            .query_row(
                "SELECT block_hash FROM headers WHERE block_number = ?1",
                [number as i64],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| SqliteFixtureError::Sqlite(format!("headers block_hash query: {e}")))?;
        match hash_hex {
            Some(h) => h.parse().map_err(|e| {
                SqliteFixtureError::InvalidEncoding(format!("block_hash `{h}`: {e}"))
            }),
            None => Ok(B256::ZERO),
        }
    }

    /// Reads up to 256 lookback block hashes (`block_number.saturating_sub(256) ..= block_number`).
    pub fn read_lookback_block_hashes(
        &self,
        block_number: u64,
    ) -> Result<Vec<(u64, B256)>, SqliteFixtureError> {
        let lo = block_number.saturating_sub(256);
        let conn = self
            .conn
            .lock()
            .map_err(|e| SqliteFixtureError::Sqlite(format!("sqlite mutex poisoned: {e}")))?;
        let mut stmt = conn
            .prepare(
                "SELECT block_number, block_hash FROM headers \
                 WHERE block_number >= ?1 AND block_number <= ?2 ORDER BY block_number ASC",
            )
            .map_err(|e| SqliteFixtureError::Sqlite(format!("prepare lookback headers: {e}")))?;
        let rows = stmt
            .query_map(params![lo as i64, block_number as i64], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(|e| SqliteFixtureError::Sqlite(format!("query lookback headers: {e}")))?;

        let mut out = Vec::new();
        for item in rows {
            let (bn, bh_hex) = item
                .map_err(|e| SqliteFixtureError::Sqlite(format!("row lookback headers: {e}")))?;
            let bh: B256 = bh_hex.parse().map_err(|e| {
                SqliteFixtureError::InvalidEncoding(format!("lookback block_hash `{bh_hex}`: {e}"))
            })?;
            out.push((bn.max(0) as u64, bh));
        }
        Ok(out)
    }

    /// Lists all `(address, slot, value)` storage mutations recorded in `block_storage_deltas`
    /// for `block_number`.
    pub fn storage_deltas_at_block(
        &self,
        block_number: u64,
    ) -> Result<Vec<(Address, B256, U256)>, SqliteFixtureError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| SqliteFixtureError::Sqlite(format!("sqlite mutex poisoned: {e}")))?;
        let mut stmt = conn
            .prepare(
                "SELECT address, slot, value FROM block_storage_deltas WHERE block_number = ?1",
            )
            .map_err(|e| SqliteFixtureError::Sqlite(format!("prepare delta query: {e}")))?;
        let rows = stmt
            .query_map([block_number as i64], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Vec<u8>>(2)?,
                ))
            })
            .map_err(|e| SqliteFixtureError::Sqlite(format!("query deltas: {e}")))?;

        let mut out = Vec::new();
        for item in rows {
            let (addr_s, slot_s, val_bytes) =
                item.map_err(|e| SqliteFixtureError::Sqlite(format!("read delta row: {e}")))?;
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
}

fn parse_u128_hex_or_dec(raw: &str) -> Result<u128, SqliteFixtureError> {
    let trimmed = raw.trim();
    if let Some(hex_body) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if hex_body.is_empty() {
            return Ok(0);
        }
        u128::from_str_radix(hex_body, 16)
            .map_err(|e| SqliteFixtureError::InvalidEncoding(format!("hex u128 `{raw}`: {e}")))
    } else {
        trimmed
            .parse::<u128>()
            .map_err(|e| SqliteFixtureError::InvalidEncoding(format!("dec u128 `{raw}`: {e}")))
    }
}

fn parse_u64_hex_or_dec(raw: &str) -> Result<u64, SqliteFixtureError> {
    let trimmed = raw.trim();
    if let Some(hex_body) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if hex_body.is_empty() {
            return Ok(0);
        }
        u64::from_str_radix(hex_body, 16)
            .map_err(|e| SqliteFixtureError::InvalidEncoding(format!("hex u64 `{raw}`: {e}")))
    } else {
        trimmed
            .parse::<u64>()
            .map_err(|e| SqliteFixtureError::InvalidEncoding(format!("dec u64 `{raw}`: {e}")))
    }
}

fn parse_u256_hex_or_dec(raw: &str) -> Result<U256, SqliteFixtureError> {
    let trimmed = raw.trim();
    if let Some(hex_body) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        if hex_body.is_empty() {
            return Ok(U256::ZERO);
        }
        U256::from_str_radix(hex_body, 16)
            .map_err(|e| SqliteFixtureError::InvalidEncoding(format!("hex U256 `{raw}`: {e}")))
    } else {
        U256::from_str_radix(trimmed, 10)
            .map_err(|e| SqliteFixtureError::InvalidEncoding(format!("dec U256 `{raw}`: {e}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::address;
    use std::fs;

    fn build_temp_sqlite_fixture(path: &Path) {
        let _ = fs::remove_file(path);
        let conn = Connection::open(path).expect("create temp sqlite");
        conn.execute_batch(
            "CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE headers (
                 block_number INTEGER PRIMARY KEY,
                 block_hash TEXT NOT NULL,
                 parent_hash TEXT NOT NULL,
                 timestamp INTEGER NOT NULL,
                 base_fee_per_gas TEXT,
                 gas_limit INTEGER NOT NULL,
                 header_json TEXT NOT NULL
             );
             CREATE TABLE accounts (
                 address TEXT PRIMARY KEY,
                 exists_at_base INTEGER NOT NULL,
                 nonce INTEGER NOT NULL,
                 balance_hex TEXT NOT NULL,
                 code_hash TEXT NOT NULL
             );
             CREATE TABLE block_account_deltas (
                 block_number INTEGER NOT NULL,
                 address TEXT NOT NULL,
                 exists_flag INTEGER NOT NULL,
                 nonce INTEGER NOT NULL,
                 balance_hex TEXT NOT NULL,
                 code_hash TEXT NOT NULL
             );
             CREATE TABLE bytecodes (
                 code_hash TEXT PRIMARY KEY,
                 bytecode BLOB NOT NULL
             );
             CREATE TABLE storage_hashed (
                 addr_hash BLOB NOT NULL,
                 slot_hash BLOB NOT NULL,
                 value BLOB NOT NULL
             );
             CREATE TABLE storage_plain (
                 address TEXT NOT NULL,
                 slot TEXT NOT NULL,
                 value_hex TEXT NOT NULL
             );
             CREATE TABLE block_storage_deltas (
                 block_number INTEGER NOT NULL,
                 address TEXT NOT NULL,
                 slot TEXT NOT NULL,
                 addr_hash BLOB NOT NULL,
                 slot_hash BLOB NOT NULL,
                 value BLOB NOT NULL
             );",
        )
        .expect("create schema");

        conn.execute(
            "INSERT INTO metadata (key, value) VALUES ('base_block', '100')",
            [],
        )
        .expect("insert metadata");

        let bh100 = B256::repeat_byte(0x10);
        let bh101 = B256::repeat_byte(0x11);
        let coinbase = address!("4838b106fce9647bdf1e7877bf73ce8b0bad5f97");
        let prevrandao = B256::repeat_byte(0xab);
        let hdr_json = format!(
            r#"{{"gasUsed":"0x1234","miner":"{coinbase:#x}","mixHash":"{prevrandao:#x}"}}"#
        );

        conn.execute(
            "INSERT INTO headers VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                100i64,
                format!("{bh100:#x}"),
                format!("{:#x}", B256::ZERO),
                1_798_000_000i64,
                "0x3b9aca00",
                36_000_000i64,
                &hdr_json,
            ],
        )
        .expect("insert header 100");
        conn.execute(
            "INSERT INTO headers VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                101i64,
                format!("{bh101:#x}"),
                format!("{bh100:#x}"),
                1_798_000_012i64,
                "0x77359400",
                36_000_000i64,
                &hdr_json,
            ],
        )
        .expect("insert header 101");

        let contract = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let code = vec![0x60, 0x00, 0x60, 0x00, 0xf3];
        let code_hash = keccak256(&code);
        conn.execute(
            "INSERT INTO bytecodes VALUES (?1, ?2)",
            params![format!("{code_hash:#x}"), &code],
        )
        .expect("insert bytecode");
        conn.execute(
            "INSERT INTO accounts VALUES (?1, 1, 5, '0x100', ?2)",
            params![format!("{contract:#x}"), format!("{code_hash:#x}")],
        )
        .expect("insert base account");
        conn.execute(
            "INSERT INTO block_account_deltas VALUES (101, ?1, 1, 6, '0x200', ?2)",
            params![format!("{contract:#x}"), format!("{code_hash:#x}")],
        )
        .expect("insert delta account");

        let slot0 = U256::from(0u64);
        let slot1 = U256::from(1u64);
        let addr_hash = keccak256(contract.as_slice());
        let slot0_hash = keccak256(slot0.to_be_bytes::<32>());
        let slot1_be = slot1.to_be_bytes::<32>();
        let slot1_hash = keccak256(slot1_be);

        conn.execute(
            "INSERT INTO storage_hashed VALUES (?1, ?2, ?3)",
            params![
                addr_hash.as_slice(),
                slot0_hash.as_slice(),
                &U256::from(42u64).to_be_bytes::<32>()[..]
            ],
        )
        .expect("insert storage_hashed");
        conn.execute(
            "INSERT INTO storage_plain VALUES (?1, ?2, '0x7b')",
            params![
                format!("{contract:#x}"),
                format!("0x{}", hex::encode(slot1_be))
            ],
        )
        .expect("insert storage_plain");
        conn.execute(
            "INSERT INTO block_storage_deltas VALUES (101, ?1, ?2, ?3, ?4, ?5)",
            params![
                format!("{contract:#x}"),
                format!("0x{}", hex::encode(slot0.to_be_bytes::<32>())),
                addr_hash.as_slice(),
                slot0_hash.as_slice(),
                &U256::from(99u64).to_be_bytes::<32>()[..],
            ],
        )
        .expect("insert storage delta");
        let _ = slot1_hash;
    }

    #[test]
    fn d7_canonical_offline_sqlite_state_fixture_reads_all_tables() {
        let mut tmp = std::env::temp_dir();
        tmp.push(format!(
            "mev_revm_sqlite_fixture_test_{}.sqlite",
            std::process::id()
        ));
        build_temp_sqlite_fixture(&tmp);

        let fixture = OfflineSqliteStateFixture::open_readonly(&tmp).expect("open readonly");
        assert_eq!(fixture.path(), tmp.as_path());
        assert_eq!(fixture.base_block(), 100);

        let (hdr101, coinbase, prevrandao) = fixture
            .block_header_with_env(101)
            .expect("header 101 with env");
        assert_eq!(hdr101.number, 101);
        assert_eq!(hdr101.hash, B256::repeat_byte(0x11));
        assert_eq!(hdr101.parent_hash, B256::repeat_byte(0x10));
        assert_eq!(hdr101.base_fee_per_gas_wei, 0x7735_9400);
        assert_eq!(hdr101.gas_used, 0x1234);
        assert_eq!(
            coinbase,
            address!("4838b106fce9647bdf1e7877bf73ce8b0bad5f97")
        );
        assert_eq!(prevrandao, B256::repeat_byte(0xab));
        assert_eq!(fixture.block_header(101).expect("block_header"), hdr101);
        assert_eq!(
            fixture.block_header(999),
            Err(SqliteFixtureError::MissingBlockHeader(999))
        );

        let contract = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
        let acct100 = fixture
            .read_account_at_block(contract, 100)
            .expect("acct 100")
            .expect("exists at 100");
        assert_eq!(acct100.nonce, 5);
        assert_eq!(acct100.balance, U256::from(0x100u64));
        assert_eq!(acct100.code.as_deref(), Some(&[0x60, 0x00, 0x60, 0x00, 0xf3][..]));

        let acct101 = fixture
            .read_account_at_block(contract, 101)
            .expect("acct 101")
            .expect("exists at 101");
        assert_eq!(acct101.nonce, 6);
        assert_eq!(acct101.balance, U256::from(0x200u64));
        assert_eq!(
            fixture.read_bytecode(acct101.code_hash).expect("bytecode"),
            Some(vec![0x60, 0x00, 0x60, 0x00, 0xf3])
        );
        assert_eq!(
            fixture.read_bytecode(KECCAK256_EMPTY).expect("empty code"),
            Some(Vec::new())
        );

        assert_eq!(
            fixture
                .read_storage_at_block(contract, U256::from(0u64), 100)
                .expect("slot0@100"),
            U256::from(42u64)
        );
        assert_eq!(
            fixture
                .read_storage_at_block(contract, U256::from(0u64), 101)
                .expect("slot0@101"),
            U256::from(99u64)
        );
        assert_eq!(
            fixture
                .read_storage_at_block(contract, U256::from(1u64), 101)
                .expect("slot1@101"),
            U256::from(0x7bu64)
        );

        assert_eq!(
            fixture.read_block_hash(100).expect("bh 100"),
            B256::repeat_byte(0x10)
        );
        assert_eq!(fixture.read_block_hash(999).expect("bh 999"), B256::ZERO);
        assert_eq!(
            fixture.read_lookback_block_hashes(101).expect("lookback"),
            vec![
                (100, B256::repeat_byte(0x10)),
                (101, B256::repeat_byte(0x11)),
            ]
        );

        let deltas = fixture.storage_deltas_at_block(101).expect("deltas 101");
        assert_eq!(deltas.len(), 1);
        assert_eq!(deltas[0], (contract, B256::ZERO, U256::from(99u64)));

        // Explicit base_block constructor parity.
        let explicit =
            OfflineSqliteStateFixture::open_readonly_with_base_block(&tmp, 100).expect("explicit");
        assert_eq!(explicit.base_block(), 100);
        assert_eq!(explicit.block_header(100).expect("hdr 100").number, 100);

        let _ = fs::remove_file(&tmp);
    }
}
