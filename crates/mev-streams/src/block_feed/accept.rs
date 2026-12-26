//! `AcceptBlockFeed`: Single-Anchor Block Feeder for `mev-searcher accept`.
//!
//! Emits exact single anchor block (`BlockEvent::NewHead` + `BlockEvent::EndOfStream`), loaded from:
//! - Stage 0 `package-a-sealed-acceptance/` metadata (`acceptance/protocol-acceptance-receipt.json`,
//!   cross-checked against `release.json` / `runtime-input/sql-live-input.json`)
//! - Standalone header JSON file (e.g. `recent-100b-logs-fixture/parent-header.json`)
//! - Offline Stage 0 SQLite fixture `headers` table via read-only `rusqlite`
//! - Local Reth JSON-RPC (`http://127.0.0.1:8545`, loopback-enforced, **0 Alchemy CU**)
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO OpenSSL (`rustls-tls` only), ZERO raw `SystemTime::now()`, ZERO runtime `.unwrap()`/`.expect()`

#![forbid(unsafe_code)]

use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use alloy_primitives::B256;
use mev_contracts::{
    BlockEvent, BlockFeed, BlockFeedSource, BlockHeaderSummary, BoxFuture, RuntimeClock,
};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::Value;

use crate::block_feed::header_parse::{
    fetch_eth_header_by_number, is_loopback_url, parse_b256, parse_eth_header_value,
    scrub_endpoint_url, BlockFeedError,
};
use crate::block_feed::live::build_http_client;
use crate::block_feed::replay::decode_sqlite_header_row;

const DEFAULT_RETH_RPC_TIMEOUT_MS: u64 = 5_000;

/// Anchor-block feed for `mev-searcher accept` implementing the exact `mev_contracts::BlockFeed` trait.
pub struct AcceptBlockFeed {
    execution_epoch: AtomicU64,
    anchor: Option<BlockHeaderSummary>,
    last_invalidation_at_ms: AtomicU64,
    finished: bool,
}

impl AcceptBlockFeed {
    /// Constructs an `AcceptBlockFeed` from an already-resolved canonical anchor header.
    pub fn new(anchor: BlockHeaderSummary) -> Self {
        Self {
            execution_epoch: AtomicU64::new(0),
            anchor: Some(anchor),
            last_invalidation_at_ms: AtomicU64::new(0),
            finished: false,
        }
    }

    /// Loads the sealed anchor header from a Stage 0 `package-a-sealed-acceptance/` directory
    /// (or `package-a-accept-protocols/` directory containing `protocol-acceptance-receipt.json`).
    ///
    /// Cross-checks `acceptance/protocol-acceptance-receipt.json` against `release.json` and
    /// `runtime-input/sql-live-input.json` when present (fail-closed on anchor mismatch).
    pub fn from_sealed_acceptance_dir(package_dir: impl AsRef<Path>) -> Result<Self, BlockFeedError> {
        let dir = package_dir.as_ref();
        let receipt_candidates = [
            dir.join("acceptance").join("protocol-acceptance-receipt.json"),
            dir.join("protocol-acceptance-receipt.json"),
        ];

        let mut anchor_number: Option<u64> = None;
        let mut anchor_hash: Option<B256> = None;
        let mut timestamp_sec: u64 = 0;

        for candidate in &receipt_candidates {
            if candidate.is_file() {
                let text = fs::read_to_string(candidate).map_err(|e| {
                    BlockFeedError::IoError(format!("read {} failed: {e}", candidate.display()))
                })?;
                let val: Value = serde_json::from_str(&text).map_err(|e| {
                    BlockFeedError::JsonParseError(format!(
                        "parse {} failed: {e}",
                        candidate.display()
                    ))
                })?;
                let num = val
                    .get("tableAnchorBlock")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| {
                        BlockFeedError::InvalidAcceptanceMetadata(format!(
                            "missing tableAnchorBlock in {}",
                            candidate.display()
                        ))
                    })?;
                let hash_str = val
                    .get("tableAnchorBlockHash")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        BlockFeedError::InvalidAcceptanceMetadata(format!(
                            "missing tableAnchorBlockHash in {}",
                            candidate.display()
                        ))
                    })?;
                let hash = parse_b256(hash_str).map_err(|detail| {
                    BlockFeedError::InvalidHeaderField {
                        field: "tableAnchorBlockHash",
                        detail,
                    }
                })?;
                let updated_ms = val
                    .get("tableUpdatedAtMs")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                anchor_number = Some(num);
                anchor_hash = Some(hash);
                timestamp_sec = updated_ms / 1_000;
                break;
            }
        }

        // Cross-check (or fallback load) from `release.json` (`ready24.{toBlock, cutoffHash}`).
        let release_path = dir.join("release.json");
        if release_path.is_file() {
            let text = fs::read_to_string(&release_path).map_err(|e| {
                BlockFeedError::IoError(format!("read {} failed: {e}", release_path.display()))
            })?;
            let val: Value = serde_json::from_str(&text).map_err(|e| {
                BlockFeedError::JsonParseError(format!(
                    "parse {} failed: {e}",
                    release_path.display()
                ))
            })?;
            if let Some(ready24) = val.get("ready24").and_then(Value::as_object) {
                let rel_num = ready24.get("toBlock").and_then(Value::as_u64);
                let rel_hash = ready24
                    .get("cutoffHash")
                    .and_then(Value::as_str)
                    .and_then(|s| parse_b256(s).ok());
                if let (Some(rn), Some(rh)) = (rel_num, rel_hash) {
                    if let (Some(an), Some(ah)) = (anchor_number, anchor_hash) {
                        if an != rn || ah != rh {
                            return Err(BlockFeedError::InvalidAcceptanceMetadata(format!(
                                "anchor mismatch between receipt ({an}, {ah:#x}) and release.json ({rn}, {rh:#x})"
                            )));
                        }
                    } else {
                        anchor_number = Some(rn);
                        anchor_hash = Some(rh);
                    }
                }
            }
        }

        // Cross-check (or fallback load) from `runtime-input/sql-live-input.json`.
        let sql_input_path = dir.join("runtime-input").join("sql-live-input.json");
        if sql_input_path.is_file() {
            let text = fs::read_to_string(&sql_input_path).map_err(|e| {
                BlockFeedError::IoError(format!("read {} failed: {e}", sql_input_path.display()))
            })?;
            let val: Value = serde_json::from_str(&text).map_err(|e| {
                BlockFeedError::JsonParseError(format!(
                    "parse {} failed: {e}",
                    sql_input_path.display()
                ))
            })?;
            if let Some(swaps) = val.get("swaps").and_then(Value::as_object) {
                let sw_num = swaps.get("toBlock").and_then(Value::as_u64);
                let sw_hash = swaps
                    .get("cutoffHash")
                    .and_then(Value::as_str)
                    .and_then(|s| parse_b256(s).ok());
                if let (Some(sn), Some(sh)) = (sw_num, sw_hash) {
                    if let (Some(an), Some(ah)) = (anchor_number, anchor_hash) {
                        if an != sn || ah != sh {
                            return Err(BlockFeedError::InvalidAcceptanceMetadata(format!(
                                "anchor mismatch between metadata ({an}, {ah:#x}) and sql-live-input.json ({sn}, {sh:#x})"
                            )));
                        }
                    } else {
                        anchor_number = Some(sn);
                        anchor_hash = Some(sh);
                    }
                }
            }
        }

        let (Some(number), Some(hash)) = (anchor_number, anchor_hash) else {
            return Err(BlockFeedError::InvalidAcceptanceMetadata(format!(
                "no sealed acceptance anchor metadata found under {}",
                dir.display()
            )));
        };

        Ok(Self::new(BlockHeaderSummary {
            number,
            hash,
            parent_hash: B256::ZERO,
            timestamp_sec,
            base_fee_per_gas_wei: 0,
            gas_limit: 0,
            gas_used: 0,
            slot: None,
        }))
    }

    /// Loads a single anchor block header from a standalone Ethereum header JSON file
    /// (e.g. `recent-100b-logs-fixture/parent-header.json`).
    pub fn from_header_json_file(path: impl AsRef<Path>) -> Result<Self, BlockFeedError> {
        let p = path.as_ref();
        let text = fs::read_to_string(p)
            .map_err(|e| BlockFeedError::IoError(format!("read {} failed: {e}", p.display())))?;
        let val: Value = serde_json::from_str(&text)
            .map_err(|e| BlockFeedError::JsonParseError(format!("parse {} failed: {e}", p.display())))?;
        let header = parse_eth_header_value(&val)?;
        Ok(Self::new(header))
    }

    /// Loads a specific anchor block header strictly read-only from an offline Stage 0 SQLite fixture.
    pub fn from_sqlite_block(
        db_path: impl AsRef<Path>,
        block_number: u64,
    ) -> Result<Self, BlockFeedError> {
        let conn = Connection::open_with_flags(
            db_path.as_ref(),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| {
            BlockFeedError::SqliteError(format!(
                "open {} read-only failed: {e}",
                db_path.as_ref().display()
            ))
        })?;

        let bn_i64 = i64::try_from(block_number).map_err(|_| BlockFeedError::MissingBlock {
            block_number,
        })?;
        let mut stmt = conn
            .prepare(
                "SELECT block_number, block_hash, parent_hash, timestamp, base_fee_per_gas, gas_limit, header_json \
                 FROM headers WHERE block_number = ?1 LIMIT 1",
            )
            .map_err(|e| BlockFeedError::SqliteError(format!("prepare sqlite anchor query: {e}")))?;

        let row_opt = stmt
            .query_row(params![bn_i64], |row| {
                let bn: i64 = row.get(0)?;
                let hash: String = row.get(1)?;
                let parent: String = row.get(2)?;
                let ts: i64 = row.get(3)?;
                let base_fee: Option<String> = row.get(4)?;
                let gas_limit: i64 = row.get(5)?;
                let json_str: String = row.get(6)?;
                Ok((bn, hash, parent, ts, base_fee, gas_limit, json_str))
            });

        let (bn, hash, parent, ts, base_fee, gas_limit, json_str) = match row_opt {
            Ok(tuple) => tuple,
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                return Err(BlockFeedError::MissingBlock { block_number });
            }
            Err(e) => {
                return Err(BlockFeedError::SqliteError(format!(
                    "query sqlite anchor block {block_number} failed: {e}"
                )));
            }
        };

        let header = decode_sqlite_header_row(
            bn,
            &hash,
            &parent,
            ts,
            base_fee.as_deref(),
            gas_limit,
            &json_str,
        )?;
        Ok(Self::new(header))
    }

    /// Loads the latest (highest `block_number`) anchor header read-only from an offline Stage 0 SQLite fixture.
    pub fn from_sqlite_latest(db_path: impl AsRef<Path>) -> Result<Self, BlockFeedError> {
        let conn = Connection::open_with_flags(
            db_path.as_ref(),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| {
            BlockFeedError::SqliteError(format!(
                "open {} read-only failed: {e}",
                db_path.as_ref().display()
            ))
        })?;

        let mut stmt = conn
            .prepare(
                "SELECT block_number, block_hash, parent_hash, timestamp, base_fee_per_gas, gas_limit, header_json \
                 FROM headers ORDER BY block_number DESC LIMIT 1",
            )
            .map_err(|e| BlockFeedError::SqliteError(format!("prepare latest anchor query: {e}")))?;

        let row_opt = stmt.query_row([], |row| {
            let bn: i64 = row.get(0)?;
            let hash: String = row.get(1)?;
            let parent: String = row.get(2)?;
            let ts: i64 = row.get(3)?;
            let base_fee: Option<String> = row.get(4)?;
            let gas_limit: i64 = row.get(5)?;
            let json_str: String = row.get(6)?;
            Ok((bn, hash, parent, ts, base_fee, gas_limit, json_str))
        });

        let (bn, hash, parent, ts, base_fee, gas_limit, json_str) = match row_opt {
            Ok(tuple) => tuple,
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                return Err(BlockFeedError::MissingBlock { block_number: 0 });
            }
            Err(e) => {
                return Err(BlockFeedError::SqliteError(format!(
                    "query latest sqlite header failed: {e}"
                )));
            }
        };

        let header = decode_sqlite_header_row(
            bn,
            &hash,
            &parent,
            ts,
            base_fee.as_deref(),
            gas_limit,
            &json_str,
        )?;
        Ok(Self::new(header))
    }

    /// Loads an exact anchor block header from local Reth JSON-RPC (`http://127.0.0.1:8545`, 0 Alchemy CU).
    ///
    /// Fail-closed: rejects any non-loopback endpoint so remote/Alchemy RPCs can never be billed.
    pub async fn from_local_reth_rpc(
        rpc_url: &str,
        block_number: Option<u64>,
    ) -> Result<Self, BlockFeedError> {
        if !is_loopback_url(rpc_url) {
            return Err(BlockFeedError::NonLoopbackRpcRejected(scrub_endpoint_url(
                rpc_url,
            )));
        }
        let client = build_http_client(
            None,
            DEFAULT_RETH_RPC_TIMEOUT_MS,
            Some(DEFAULT_RETH_RPC_TIMEOUT_MS),
        )?;
        let header = fetch_eth_header_by_number(&client, rpc_url, block_number, None)
            .await?
            .ok_or(BlockFeedError::MissingBlock {
                block_number: block_number.unwrap_or(0),
            })?;
        Ok(Self::new(header))
    }

    /// Inspects the pending anchor header before it is consumed by `next_event`.
    pub fn anchor(&self) -> Option<&BlockHeaderSummary> {
        self.anchor.as_ref()
    }

    pub fn last_invalidation_at_ms(&self) -> u64 {
        self.last_invalidation_at_ms.load(Ordering::Relaxed)
    }
}

impl BlockFeed for AcceptBlockFeed {
    fn source_kind(&self) -> BlockFeedSource {
        BlockFeedSource::AcceptAnchor
    }

    fn current_execution_epoch(&self) -> u64 {
        self.execution_epoch.load(Ordering::Acquire)
    }

    fn invalidate_context(&self, _reason: &str, clock: &dyn RuntimeClock) -> u64 {
        self.last_invalidation_at_ms
            .store(clock.now_unix_ms(), Ordering::Relaxed);
        self.execution_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    fn next_event<'a>(&'a mut self, clock: &'a dyn RuntimeClock) -> BoxFuture<'a, Option<BlockEvent>> {
        Box::pin(async move {
            if let Some(header) = self.anchor.take() {
                let epoch = self.execution_epoch.fetch_add(1, Ordering::AcqRel) + 1;
                Some(BlockEvent::NewHead {
                    header,
                    source: BlockFeedSource::AcceptAnchor,
                    execution_epoch: epoch,
                    received_at_ms: clock.now_unix_ms(),
                })
            } else if !self.finished {
                self.finished = true;
                Some(BlockEvent::EndOfStream {
                    reason: "accept_anchor_completed".to_string(),
                })
            } else {
                None
            }
        })
    }
}
