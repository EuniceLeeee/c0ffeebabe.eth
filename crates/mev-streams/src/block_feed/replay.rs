//! `ReplayBlockFeed`: Offline Stage 0 Fixture Block Feeder + Replay Recovery Classifier.
//!
//! Reads hash-chained headers from:
//! - Stage 0 `headers.jsonl` (`package-b-state-fixture/headers.jsonl` 105 blocks `26708683..26708787`,
//!   `recent-100b-logs-fixture/headers.jsonl` 100 blocks `26711800..26711899`)
//! - Stage 0 SQLite fixture `headers` table via read-only `rusqlite`
//! - Pre-constructed `Vec<BlockHeaderSummary>`
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - Fail-closed parent-hash chaining validation by default (unless synthetic reorg injection is enabled)
//! - Pacing across `ReplayTimingMode::{Sequential, EventOverlap, Wall1x}` via injected `RuntimeClock`
//! - ZERO raw `SystemTime::now()`, ZERO MDBX calls, ZERO runtime `.unwrap()` / `.expect()`

#![forbid(unsafe_code)]

use std::collections::VecDeque;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use alloy_primitives::B256;
use mev_contracts::{
    BlockEvent, BlockFeed, BlockFeedSource, BlockHeaderSummary, BoxFuture, ReplayTimingMode,
    RuntimeClock, REBASED_WALL_1X_MAX_GAP_MS,
};
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::block_feed::header_parse::{
    parse_b256, parse_eth_header_value, parse_u128_quantity, parse_u64_quantity, BlockFeedError,
};

/// Configuration controlling Stage 0 header loading, chain validation, and timing pacing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayBlockFeedOptions {
    pub timing_mode: ReplayTimingMode,
    /// Maximum inter-block wall sleep in `ReplayTimingMode::Wall1x` (default 12,000 ms).
    pub max_gap_ms: u64,
    /// Enforces strict consecutive `number == prev + 1 && parent_hash == prev.hash` chaining.
    /// Defaults to `true` (fail-closed).
    pub validate_parent_chain: bool,
    /// When `true` (with `validate_parent_chain = false`), same-height replacements and
    /// parent-hash discontinuities emit `BlockEvent::Reorg` instead of failing closed.
    pub allow_synthetic_reorgs: bool,
    /// Optional expected `parent_hash` of the very first loaded header (e.g. `fixture-meta.json`).
    pub expected_first_parent_hash: Option<B256>,
    /// Optional inclusive lower block height filter.
    pub from_block: Option<u64>,
    /// Optional inclusive upper block height filter.
    pub to_block: Option<u64>,
    /// Optional yield/overlap spacing in milliseconds for `ReplayTimingMode::EventOverlap`.
    pub event_overlap_delay_ms: u64,
}

impl Default for ReplayBlockFeedOptions {
    fn default() -> Self {
        Self {
            timing_mode: ReplayTimingMode::Sequential,
            max_gap_ms: REBASED_WALL_1X_MAX_GAP_MS,
            validate_parent_chain: true,
            allow_synthetic_reorgs: false,
            expected_first_parent_hash: None,
            from_block: None,
            to_block: None,
            event_overlap_delay_ms: 0,
        }
    }
}

/// Offline disk / SQLite fixture block feed for `mev-searcher replay` implementing `BlockFeed`.
pub struct ReplayBlockFeed {
    execution_epoch: AtomicU64,
    headers: VecDeque<BlockHeaderSummary>,
    timing_mode: ReplayTimingMode,
    max_gap_ms: u64,
    allow_synthetic_reorgs: bool,
    event_overlap_delay_ms: u64,
    last_emitted_header: Option<BlockHeaderSummary>,
    last_emitted_clock_ms: Option<u64>,
    last_invalidation_at_ms: AtomicU64,
    finished: bool,
}

impl ReplayBlockFeed {
    /// Backwards-compatible infallible constructor preserved for `mev-bin` and harness tests.
    pub fn from_headers(headers: Vec<BlockHeaderSummary>) -> Self {
        Self {
            execution_epoch: AtomicU64::new(0),
            headers: headers.into(),
            timing_mode: ReplayTimingMode::Sequential,
            max_gap_ms: REBASED_WALL_1X_MAX_GAP_MS,
            allow_synthetic_reorgs: false,
            event_overlap_delay_ms: 0,
            last_emitted_header: None,
            last_emitted_clock_ms: None,
            last_invalidation_at_ms: AtomicU64::new(0),
            finished: false,
        }
    }

    /// Constructs a `ReplayBlockFeed` from in-memory headers with explicit validation & timing options.
    pub fn from_headers_with_options(
        headers: Vec<BlockHeaderSummary>,
        options: ReplayBlockFeedOptions,
    ) -> Result<Self, BlockFeedError> {
        let filtered = filter_and_validate_headers(headers, &options)?;
        Ok(Self {
            execution_epoch: AtomicU64::new(0),
            headers: filtered.into(),
            timing_mode: options.timing_mode,
            max_gap_ms: if options.max_gap_ms == 0 {
                REBASED_WALL_1X_MAX_GAP_MS
            } else {
                options.max_gap_ms
            },
            allow_synthetic_reorgs: options.allow_synthetic_reorgs,
            event_overlap_delay_ms: options.event_overlap_delay_ms,
            last_emitted_header: None,
            last_emitted_clock_ms: None,
            last_invalidation_at_ms: AtomicU64::new(0),
            finished: false,
        })
    }

    /// Loads hash-chained Ethereum headers from a Stage 0 `headers.jsonl` file.
    pub fn from_headers_jsonl(
        path: impl AsRef<Path>,
        options: ReplayBlockFeedOptions,
    ) -> Result<Self, BlockFeedError> {
        let headers = load_headers_from_jsonl(path.as_ref())?;
        Self::from_headers_with_options(headers, options)
    }

    /// Loads hash-chained Ethereum headers read-only from a Stage 0 SQLite fixture's `headers` table.
    pub fn from_sqlite(
        db_path: impl AsRef<Path>,
        options: ReplayBlockFeedOptions,
    ) -> Result<Self, BlockFeedError> {
        let headers =
            load_headers_from_sqlite(db_path.as_ref(), options.from_block, options.to_block)?;
        Self::from_headers_with_options(headers, options)
    }

    pub fn with_timing_mode(mut self, timing_mode: ReplayTimingMode) -> Self {
        self.timing_mode = timing_mode;
        self
    }

    pub fn with_max_gap_ms(mut self, max_gap_ms: u64) -> Self {
        if max_gap_ms > 0 {
            self.max_gap_ms = max_gap_ms;
        }
        self
    }

    pub fn with_synthetic_reorgs(mut self, enabled: bool) -> Self {
        self.allow_synthetic_reorgs = enabled;
        self
    }

    pub fn timing_mode(&self) -> ReplayTimingMode {
        self.timing_mode
    }

    pub fn remaining_headers(&self) -> usize {
        self.headers.len()
    }

    pub fn last_invalidation_at_ms(&self) -> u64 {
        self.last_invalidation_at_ms.load(Ordering::Relaxed)
    }
}

impl BlockFeed for ReplayBlockFeed {
    fn source_kind(&self) -> BlockFeedSource {
        BlockFeedSource::ReplayDisk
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
            // N01 (cancel-safety): peek ONLY before any `.await` so dropping/cancelling this
            // future mid-sleep or mid-yield NEVER consumes or drops a block header.
            let Some(header_peek) = self.headers.front().cloned() else {
                if !self.finished {
                    self.finished = true;
                    return Some(BlockEvent::EndOfStream {
                        reason: "replay_blocks_exhausted".to_string(),
                    });
                }
                return None;
            };

            // Apply ReplayTimingMode pacing strictly against injected RuntimeClock.
            match self.timing_mode {
                ReplayTimingMode::Sequential => {}
                ReplayTimingMode::EventOverlap => {
                    if self.event_overlap_delay_ms > 0 && self.last_emitted_header.is_some() {
                        tokio::time::sleep(Duration::from_millis(self.event_overlap_delay_ms)).await;
                    } else {
                        tokio::task::yield_now().await;
                    }
                }
                ReplayTimingMode::Wall1x => {
                    if let (Some(prev_hdr), Some(prev_clock_ms)) =
                        (&self.last_emitted_header, self.last_emitted_clock_ms)
                    {
                        let block_delta_ms = header_peek
                            .timestamp_sec
                            .saturating_sub(prev_hdr.timestamp_sec)
                            .saturating_mul(1_000)
                            .min(self.max_gap_ms);
                        let target_clock_ms = prev_clock_ms.saturating_add(block_delta_ms);
                        let now_ms = clock.now_unix_ms();
                        let sleep_ms = target_clock_ms.saturating_sub(now_ms);
                        if sleep_ms > 0 {
                            tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
                        }
                    }
                }
            }

            // Consume the header ONLY AFTER every `.await` completes, right as the event is emitted.
            let header = self.headers.pop_front()?;

            let received_at_ms = clock.now_unix_ms();
            let epoch = self.execution_epoch.fetch_add(1, Ordering::AcqRel) + 1;

            let event = match (&self.last_emitted_header, self.allow_synthetic_reorgs) {
                (Some(prev), true)
                    if (header.number == prev.number && header.hash != prev.hash)
                        || (header.number > prev.number && header.parent_hash != prev.hash) =>
                {
                    BlockEvent::Reorg {
                        old_head_hash: prev.hash,
                        new_head: header.clone(),
                        source: BlockFeedSource::ReplayDisk,
                        execution_epoch: epoch,
                        received_at_ms,
                    }
                }
                _ => BlockEvent::NewHead {
                    header: header.clone(),
                    source: BlockFeedSource::ReplayDisk,
                    execution_epoch: epoch,
                    received_at_ms,
                },
            };

            self.last_emitted_header = Some(header);
            self.last_emitted_clock_ms = Some(received_at_ms);
            Some(event)
        })
    }
}

/// Reads and parses every non-empty JSON line from a `headers.jsonl` fixture file.
pub fn load_headers_from_jsonl(path: &Path) -> Result<Vec<BlockHeaderSummary>, BlockFeedError> {
    let file = File::open(path)
        .map_err(|e| BlockFeedError::IoError(format!("open {} failed: {e}", path.display())))?;
    let reader = BufReader::new(file);
    let mut headers = Vec::new();
    for (idx, line_res) in reader.lines().enumerate() {
        let line = line_res.map_err(|e| {
            BlockFeedError::IoError(format!(
                "read {} line {} failed: {e}",
                path.display(),
                idx + 1
            ))
        })?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let val: Value = serde_json::from_str(trimmed).map_err(|e| {
            BlockFeedError::JsonParseError(format!(
                "{} line {}: {e}",
                path.display(),
                idx + 1
            ))
        })?;
        headers.push(parse_eth_header_value(&val)?);
    }
    Ok(headers)
}

/// Reads headers strictly read-only from a Stage 0 SQLite fixture's `headers` table,
/// verifying column-to-`header_json` consistency so JSONL and SQLite stay 100% bit-exact.
pub fn load_headers_from_sqlite(
    db_path: &Path,
    from_block: Option<u64>,
    to_block: Option<u64>,
) -> Result<Vec<BlockHeaderSummary>, BlockFeedError> {
    let conn = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| {
        BlockFeedError::SqliteError(format!("open {} read-only failed: {e}", db_path.display()))
    })?;

    let mut stmt = conn
        .prepare(
            "SELECT block_number, block_hash, parent_hash, timestamp, base_fee_per_gas, gas_limit, header_json \
             FROM headers \
             WHERE (?1 IS NULL OR block_number >= ?1) \
               AND (?2 IS NULL OR block_number <= ?2) \
             ORDER BY block_number ASC",
        )
        .map_err(|e| BlockFeedError::SqliteError(format!("prepare headers query failed: {e}")))?;

    let from_i64 = from_block.map(|b| i64::try_from(b).unwrap_or(i64::MAX));
    let to_i64 = to_block.map(|b| i64::try_from(b).unwrap_or(i64::MAX));

    let rows = stmt
        .query_map(params![from_i64, to_i64], |row| {
            let block_number: i64 = row.get(0)?;
            let block_hash: String = row.get(1)?;
            let parent_hash: String = row.get(2)?;
            let timestamp: i64 = row.get(3)?;
            let base_fee_opt: Option<String> = row.get(4)?;
            let gas_limit: i64 = row.get(5)?;
            let header_json: String = row.get(6)?;
            Ok((
                block_number,
                block_hash,
                parent_hash,
                timestamp,
                base_fee_opt,
                gas_limit,
                header_json,
            ))
        })
        .map_err(|e| BlockFeedError::SqliteError(format!("query headers failed: {e}")))?;

    let mut out = Vec::new();
    for row_res in rows {
        let (bn_i64, hash_str, parent_str, ts_i64, base_fee_opt, gas_limit_i64, header_json) =
            row_res.map_err(|e| BlockFeedError::SqliteError(format!("read header row failed: {e}")))?;
        let header = decode_sqlite_header_row(
            bn_i64,
            &hash_str,
            &parent_str,
            ts_i64,
            base_fee_opt.as_deref(),
            gas_limit_i64,
            &header_json,
        )?;
        out.push(header);
    }
    Ok(out)
}

/// Decodes a single row from the Stage 0 SQLite `headers` table, cross-checking SQL columns
/// against `header_json` when present.
pub(crate) fn decode_sqlite_header_row(
    block_number_i64: i64,
    block_hash_str: &str,
    parent_hash_str: &str,
    timestamp_i64: i64,
    base_fee_opt: Option<&str>,
    gas_limit_i64: i64,
    header_json: &str,
) -> Result<BlockHeaderSummary, BlockFeedError> {
    let number = u64::try_from(block_number_i64).map_err(|_| BlockFeedError::InvalidHeaderField {
        field: "block_number",
        detail: format!("negative sqlite block_number: {block_number_i64}"),
    })?;
    let hash = parse_b256(block_hash_str).map_err(|detail| BlockFeedError::InvalidHeaderField {
        field: "block_hash",
        detail,
    })?;
    let parent_hash =
        parse_b256(parent_hash_str).map_err(|detail| BlockFeedError::InvalidHeaderField {
            field: "parent_hash",
            detail,
        })?;
    let timestamp_sec =
        u64::try_from(timestamp_i64).map_err(|_| BlockFeedError::InvalidHeaderField {
            field: "timestamp",
            detail: format!("negative sqlite timestamp: {timestamp_i64}"),
        })?;
    let gas_limit =
        u64::try_from(gas_limit_i64).map_err(|_| BlockFeedError::InvalidHeaderField {
            field: "gas_limit",
            detail: format!("negative sqlite gas_limit: {gas_limit_i64}"),
        })?;
    let base_fee_col = match base_fee_opt {
        None => 0u128,
        Some(raw) if raw.trim().is_empty() => 0u128,
        Some(raw) => parse_u128_quantity(raw).map_err(|detail| {
            BlockFeedError::InvalidHeaderField {
                field: "base_fee_per_gas",
                detail,
            }
        })?,
    };

    if header_json.trim().is_empty() {
        return Ok(BlockHeaderSummary {
            number,
            hash,
            parent_hash,
            timestamp_sec,
            base_fee_per_gas_wei: base_fee_col,
            gas_limit,
            gas_used: 0,
            slot: None,
        });
    }

    let val: Value = serde_json::from_str(header_json).map_err(|e| {
        BlockFeedError::JsonParseError(format!("sqlite header_json for block {number}: {e}"))
    })?;
    // C12.1.1: Support both full RPC `header_json` (validated strictly against SQL columns) and
    // partial `header_json` (e.g., `{"gasUsed":"0x...","miner":"...","mixHash":"..."}` emitted by
    // early C12.1 tapes) by populating core header fields from the SQL columns when absent in JSON.
    let has_full_rpc_fields = val.get("number").is_some()
        && val.get("hash").is_some()
        && val.get("parentHash").is_some();
    if !has_full_rpc_fields {
        let gas_used = match val.get("gasUsed").and_then(|v| v.as_str()) {
            Some(raw) if !raw.trim().is_empty() => parse_u64_quantity(raw).map_err(|detail| {
                BlockFeedError::InvalidHeaderField {
                    field: "gasUsed",
                    detail,
                }
            })?,
            _ => 0u64,
        };
        return Ok(BlockHeaderSummary {
            number,
            hash,
            parent_hash,
            timestamp_sec,
            base_fee_per_gas_wei: base_fee_col,
            gas_limit,
            gas_used,
            slot: None,
        });
    }

    let parsed = parse_eth_header_value(&val)?;
    if parsed.number != number
        || parsed.hash != hash
        || parsed.parent_hash != parent_hash
        || parsed.timestamp_sec != timestamp_sec
        || parsed.gas_limit != gas_limit
        || parsed.base_fee_per_gas_wei != base_fee_col
    {
        return Err(BlockFeedError::InvalidHeaderField {
            field: "header_json",
            detail: format!("sqlite columns disagree with header_json at block {number}"),
        });
    }
    Ok(parsed)
}

fn filter_and_validate_headers(
    headers: Vec<BlockHeaderSummary>,
    options: &ReplayBlockFeedOptions,
) -> Result<Vec<BlockHeaderSummary>, BlockFeedError> {
    let filtered: Vec<BlockHeaderSummary> = headers
        .into_iter()
        .filter(|h| options.from_block.is_none_or(|min_b| h.number >= min_b))
        .filter(|h| options.to_block.is_none_or(|max_b| h.number <= max_b))
        .collect();

    if options.validate_parent_chain {
        validate_parent_chain(&filtered, options.expected_first_parent_hash)?;
    }

    Ok(filtered)
}

/// Fail-closed parent-hash chain validator for sequential replay windows.
pub fn validate_parent_chain(
    headers: &[BlockHeaderSummary],
    expected_first_parent_hash: Option<B256>,
) -> Result<(), BlockFeedError> {
    let Some(first) = headers.first() else {
        return Ok(());
    };
    if let Some(expected_parent) = expected_first_parent_hash {
        if first.parent_hash != expected_parent {
            return Err(BlockFeedError::BrokenParentChain {
                prev_number: first.number.saturating_sub(1),
                prev_hash: expected_parent,
                curr_number: first.number,
                curr_parent_hash: first.parent_hash,
            });
        }
    }
    for pair in headers.windows(2) {
        let prev = &pair[0];
        let curr = &pair[1];
        if curr.number != prev.number.saturating_add(1) || curr.parent_hash != prev.hash {
            return Err(BlockFeedError::BrokenParentChain {
                prev_number: prev.number,
                prev_hash: prev.hash,
                curr_number: curr.number,
                curr_parent_hash: curr.parent_hash,
            });
        }
    }
    Ok(())
}

/// Replay recovery provenance ported from `listener/src/searcher/runtime/replay-recovery-orchestrator.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReplayRecoverySource {
    LiveSnapshot,
    Ready7200Fallback,
    Ready7200Cold,
    ExplicitPinned,
}

/// Structured replay recovery summary (`replay-recovery-orchestrator.ts` parity).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayRecoverySummary {
    pub recovery_source: ReplayRecoverySource,
    pub snapshot_fallback_reason: Option<String>,
    pub anchor_block: u64,
    pub attempted_live_snapshot: bool,
    pub rebuilt_isolated_ready: bool,
    pub is_exact_pinned: bool,
}

/// Classifies whether a replay startup / warm failure is a recoverable snapshot incompatibility
/// vs a business/strategy simulation failure or fatal RPC transport/auth error that MUST NOT
/// silently trigger a Ready 7200 rebuild.
pub fn is_recoverable_snapshot_incompatibility_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    const NON_RECOVERABLE: &[&str] = &[
        "victim_reverted",
        "victim_failed",
        "no_profitable_amount",
        "final_verification_failed",
        "no_candidates",
        "simulation_reverted",
        "execution_reverted",
        "insufficient_profit",
        "below_ev_gate",
        "econnrefused",
        "enotfound",
        "etimedout",
        "http 401",
        "http 403",
        "http 429",
        "unauthorized",
        "forbidden",
        "rate limit",
    ];
    if NON_RECOVERABLE.iter().any(|needle| lower.contains(needle)) {
        return false;
    }

    const RECOVERABLE: &[&str] = &[
        "continuationmismatcherror",
        "no matching continuation for these sql tables",
        "live continuation is incompatible",
        "live continuation anchor reorged",
        "seed continuation baseline block",
        "missing ready/",
        "sql discovery window",
        "sql discovery hash differs",
        "replay executor incompatible with deployed code",
        "sourceedgessha256",
        "required ready tables",
    ];
    if RECOVERABLE.iter().any(|needle| lower.contains(needle)) {
        return true;
    }

    let mentions_snapshot_or_cont = lower.contains("continuation")
        || lower.contains("snapshot")
        || lower.contains("ready package");
    let mentions_corruption = [
        "mismatch",
        "corrupt",
        "invalid",
        "checksum",
        "truncated",
        "incompatible",
        "missing",
    ]
    .iter()
    .any(|k| lower.contains(k));

    mentions_snapshot_or_cont && mentions_corruption
}

#[cfg(test)]
mod c12_1_1_tests {
    use super::*;

    #[test]
    fn c12_1_1_sqlite_partial_header_json_fallback_and_full_roundtrip() {
        let dir = std::env::temp_dir().join(format!(
            "mev_c12_1_1_sqlite_hdr_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let h99 = B256::repeat_byte(0x99);
        let h100 = B256::repeat_byte(0xa0);
        let h101 = B256::repeat_byte(0xa1);

        let sqlite_path = dir.join("headers.sqlite");
        let conn = Connection::open(&sqlite_path).expect("open sqlite");
        conn.execute_batch(
            "CREATE TABLE headers (
                block_number INTEGER PRIMARY KEY,
                block_hash TEXT NOT NULL,
                parent_hash TEXT NOT NULL,
                timestamp INTEGER NOT NULL,
                base_fee_per_gas TEXT NOT NULL,
                gas_limit INTEGER NOT NULL,
                header_json TEXT NOT NULL
            );",
        )
        .expect("create headers");
        // Row 1: partial legacy C12.1 `header_json` (only gasUsed/miner/mixHash)
        conn.execute(
            "INSERT INTO headers VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                100i64,
                format!("{h100:#x}"),
                format!("{h99:#x}"),
                1_798_437_000i64,
                "0x2dfd1c04c",
                36_000_000i64,
                r#"{"gasUsed":"0x114567","miner":"0x1111111111111111111111111111111111111111","mixHash":"0x2222222222222222222222222222222222222222222222222222222222222222"}"#,
            ],
        )
        .expect("insert partial header");
        // Row 2: full 9-field RPC `header_json` (C12.1.1)
        let full_json = serde_json::json!({
            "number": "0x65",
            "hash": format!("{h101:#x}"),
            "parentHash": format!("{h100:#x}"),
            "timestamp": "0x6b32964c",
            "gasLimit": "0x2255100",
            "baseFeePerGas": "0x2e90edd00",
            "gasUsed": "0x123456",
            "miner": "0x1111111111111111111111111111111111111111",
            "mixHash": "0x3333333333333333333333333333333333333333333333333333333333333333"
        })
        .to_string();
        conn.execute(
            "INSERT INTO headers VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                101i64,
                format!("{h101:#x}"),
                format!("{h100:#x}"),
                1_798_477_388i64,
                "0x2e90edd00",
                36_000_000i64,
                full_json,
            ],
        )
        .expect("insert full header");
        drop(conn);

        let feed = ReplayBlockFeed::from_sqlite(&sqlite_path, ReplayBlockFeedOptions::default())
            .expect("decode mixed partial + full sqlite headers");
        assert_eq!(feed.headers.len(), 2);
        assert_eq!(feed.headers[0].number, 100);
        assert_eq!(feed.headers[0].hash, h100);
        assert_eq!(feed.headers[0].parent_hash, h99);
        assert_eq!(feed.headers[0].gas_used, 0x114567);
        assert_eq!(feed.headers[1].number, 101);
        assert_eq!(feed.headers[1].hash, h101);
        assert_eq!(feed.headers[1].parent_hash, h100);
        assert_eq!(feed.headers[1].gas_used, 0x123456);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
