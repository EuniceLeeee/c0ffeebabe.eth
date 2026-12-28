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
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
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

/// Cancel-safe one-shot readiness gate allowing an async consumer (such as `ProductionBlockPricer`
/// `on_snapshot_committed`) to signal when Block 1 cutover warmup has completed so
/// [`ReplayBlockFeed`] in `ReplayTimingMode::Wall1x` anchors the Block 1 -> Block 2 timer strictly
/// AFTER first-block readiness instead of truncating Block 1's replay window (`C12.3A`).
#[derive(Debug, Default)]
pub struct Wall1xFirstBlockReadyGate {
    ready: AtomicBool,
    ready_clock_ms: AtomicU64,
    notify: tokio::sync::Notify,
}

impl Wall1xFirstBlockReadyGate {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Marks Block 1 ready at `clock.now_unix_ms()` (idempotent: only the first call records the
    /// anchor timestamp and wakes any waiting `ReplayBlockFeed::next_event` future).
    pub fn mark_ready(&self, clock: &dyn RuntimeClock) {
        self.mark_ready_at_ms(clock.now_unix_ms());
    }

    /// Marks Block 1 ready at an explicit UNIX millisecond timestamp (idempotent).
    pub fn mark_ready_at_ms(&self, clock_ms: u64) {
        if !self.ready.swap(true, Ordering::AcqRel) {
            self.ready_clock_ms.store(clock_ms, Ordering::Release);
            self.notify.notify_waiters();
        }
    }

    #[inline]
    pub fn is_ready(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }

    #[inline]
    pub fn ready_clock_ms(&self) -> Option<u64> {
        self.ready
            .load(Ordering::Acquire)
            .then(|| self.ready_clock_ms.load(Ordering::Acquire))
    }

    /// Cancel-safely waits until [`Self::mark_ready`] has been invoked.
    pub async fn wait_ready(&self) {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.ready.load(Ordering::Acquire) {
                return;
            }
            notified.await;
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
    emitted_count: u64,
    wall1x_first_block_anchored: bool,
    first_block_ready_gate: Option<Arc<Wall1xFirstBlockReadyGate>>,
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
            emitted_count: 0,
            wall1x_first_block_anchored: false,
            first_block_ready_gate: None,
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
            emitted_count: 0,
            wall1x_first_block_anchored: false,
            first_block_ready_gate: None,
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

    /// Attaches a cancel-safe [`Wall1xFirstBlockReadyGate`] so concurrent `Wall1x` consumers
    /// (e.g. `tokio::select!` polling Block 2 while Block 1's first-block cutover warmup is still
    /// running) anchor Block 1 -> Block 2 pacing strictly AFTER Block 1 readiness (`C12.3A`).
    pub fn with_first_block_ready_gate(mut self, gate: Arc<Wall1xFirstBlockReadyGate>) -> Self {
        self.first_block_ready_gate = Some(gate);
        self
    }

    /// Explicitly rebases the `Wall1x` inter-block anchor timestamp (e.g. immediately after
    /// first-block warmup completes) so the current block receives its full `block_delta_ms` window.
    pub fn rebase_wall1x_anchor(&mut self, clock_ms: u64) {
        if self.last_emitted_header.is_some() {
            self.last_emitted_clock_ms = Some(clock_ms);
            self.wall1x_first_block_anchored = true;
        }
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
                    if let Some(prev_hdr) = self.last_emitted_header.as_ref() {
                        // C12.3A first-block warmup fix: Block 1 emission intentionally leaves
                        // `last_emitted_clock_ms = None` (`wall1x_first_block_anchored = false`) so
                        // multi-second first-block cutover warmup does NOT eat into Block 1's
                        // `block_delta_ms` window! If an async `Wall1xFirstBlockReadyGate` is
                        // attached, wait cancel-safely for Block 1 readiness first; otherwise anchor
                        // cleanly on the first entry into Block 2's wait (preserving exact N01
                        // cancel-safety on subsequent re-polls during the sleep).
                        let prev_clock_ms = if let Some(existing_ms) = self.last_emitted_clock_ms {
                            existing_ms
                        } else {
                            if let Some(ref gate) = self.first_block_ready_gate {
                                gate.wait_ready().await;
                            }
                            let anchor_ms = self
                                .first_block_ready_gate
                                .as_ref()
                                .and_then(|g| g.ready_clock_ms())
                                .unwrap_or_else(|| clock.now_unix_ms());
                            self.last_emitted_clock_ms = Some(anchor_ms);
                            self.wall1x_first_block_anchored = true;
                            anchor_ms
                        };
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

            let is_first_block = self.emitted_count == 0;
            self.emitted_count = self.emitted_count.saturating_add(1);
            self.last_emitted_header = Some(header);
            if is_first_block && self.timing_mode == ReplayTimingMode::Wall1x {
                // Defer anchoring Block 1's Wall1x clock until after first-block readiness/warmup.
                self.last_emitted_clock_ms = None;
                self.wall1x_first_block_anchored = false;
            } else {
                self.last_emitted_clock_ms = Some(received_at_ms);
            }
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

    #[tokio::test]
    async fn c12_3a_replay_block_feed_wall1x_does_not_truncate_first_block_during_warmup() {
        use mev_contracts::{RebasedWall1xClock, VirtualClock};
        use std::time::Instant;

        let mk_hdr = |num: u64, h: u8, ph: u8, ts: u64| BlockHeaderSummary {
            number: num,
            hash: B256::repeat_byte(h),
            parent_hash: B256::repeat_byte(ph),
            timestamp_sec: ts,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(num),
        };
        let headers = vec![
            mk_hdr(100, 0x10, 0x0f, 1_798_200_000),
            mk_hdr(101, 0x11, 0x10, 1_798_200_012),
            mk_hdr(102, 0x12, 0x11, 1_798_200_024),
        ];

        // 1. Default Wall1x (lazy first-block anchor): simulate a 65ms first-block cutover warmup
        //    with `max_gap_ms = 80ms` (analogous to 10.5s warmup inside a 12s slot!).
        //    Before C12.3A, Block 2 fired after only ~15ms (80 - 65ms); after C12.3A, Block 2
        //    honors the FULL 80ms `block_delta_ms` window after warmup AND Block 3 honors 80ms!
        let mut feed = ReplayBlockFeed::from_headers_with_options(
            headers.clone(),
            ReplayBlockFeedOptions {
                timing_mode: ReplayTimingMode::Wall1x,
                max_gap_ms: 80,
                ..ReplayBlockFeedOptions::default()
            },
        )
        .expect("wall1x feed");
        let clock = RebasedWall1xClock::new(1_798_200_000_000, 80);

        let ev1 = feed.next_event(&clock).await.expect("block 1");
        assert!(matches!(ev1, BlockEvent::NewHead { ref header, .. } if header.number == 100));

        // Simulate first-block cutover warmup consuming > 80% of a slot (65ms of 80ms).
        tokio::time::sleep(Duration::from_millis(65)).await;
        let after_warmup = Instant::now();

        let ev2 = feed.next_event(&clock).await.expect("block 2");
        let blk1_window = after_warmup.elapsed();
        assert!(matches!(ev2, BlockEvent::NewHead { ref header, .. } if header.number == 101));
        assert!(
            blk1_window >= Duration::from_millis(70),
            "Block 1 window MUST NOT be truncated by warmup (expected >=70ms of 80ms, got {blk1_window:?})"
        );

        let after_b2 = Instant::now();
        let ev3 = feed.next_event(&clock).await.expect("block 3");
        let blk2_window = after_b2.elapsed();
        assert!(matches!(ev3, BlockEvent::NewHead { ref header, .. } if header.number == 102));
        assert!(
            blk2_window >= Duration::from_millis(70),
            "Block 2 -> Block 3 Wall1x pacing must remain intact (expected >=70ms of 80ms, got {blk2_window:?})"
        );

        // 2. Concurrent `tokio::select!` + `Wall1xFirstBlockReadyGate` (polling Block 2 immediately
        //    while Block 1 warmup runs in background AND testing cancel-safety mid-sleep):
        let gate = Wall1xFirstBlockReadyGate::new();
        let mut gated_feed = ReplayBlockFeed::from_headers_with_options(
            headers.clone(),
            ReplayBlockFeedOptions {
                timing_mode: ReplayTimingMode::Wall1x,
                max_gap_ms: 80,
                ..ReplayBlockFeedOptions::default()
            },
        )
        .expect("gated wall1x feed")
        .with_first_block_ready_gate(Arc::clone(&gate));
        let clock2 = Arc::new(RebasedWall1xClock::new(1_798_200_000_000, 80));

        let g_ev1 = gated_feed.next_event(clock2.as_ref()).await.expect("gated block 1");
        assert!(matches!(g_ev1, BlockEvent::NewHead { ref header, .. } if header.number == 100));

        let gate_bg = Arc::clone(&gate);
        let clock2_bg = Arc::clone(&clock2);
        let warmup_task = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(65)).await;
            let ready_at = Instant::now();
            gate_bg.mark_ready(clock2_bg.as_ref());
            ready_at
        });

        // Cancel `next_event` once mid-warmup to prove N01 cancel-safety never drops Block 2.
        tokio::select! {
            _ = gated_feed.next_event(clock2.as_ref()) => {
                panic!("Block 2 MUST NOT fire before Wall1xFirstBlockReadyGate marks Block 1 ready");
            }
            _ = tokio::time::sleep(Duration::from_millis(20)) => {}
        }
        assert_eq!(gated_feed.remaining_headers(), 2, "Block 2 must not be consumed on cancel");

        let g_ev2 = gated_feed.next_event(clock2.as_ref()).await.expect("gated block 2");
        let b2_emitted_at = Instant::now();
        let ready_at = warmup_task.await.expect("warmup task");
        assert!(matches!(g_ev2, BlockEvent::NewHead { ref header, .. } if header.number == 101));
        let post_ready_window = b2_emitted_at.saturating_duration_since(ready_at);
        assert!(
            post_ready_window >= Duration::from_millis(70),
            "gated Wall1x Block 1 window after readiness must be >=70ms of 80ms, got {post_ready_window:?}"
        );

        // 3. `Sequential` and `EventOverlap` remain 100% unchanged and immediate.
        let vclock = VirtualClock::new(1_798_200_000_000);
        for mode in [ReplayTimingMode::Sequential, ReplayTimingMode::EventOverlap] {
            let mut f = ReplayBlockFeed::from_headers_with_options(
                headers.clone(),
                ReplayBlockFeedOptions {
                    timing_mode: mode,
                    ..ReplayBlockFeedOptions::default()
                },
            )
            .expect("seq/overlap feed");
            let t0 = Instant::now();
            let mut count = 0usize;
            while let Some(ev) = f.next_event(&vclock).await {
                if matches!(ev, BlockEvent::NewHead { .. }) {
                    count += 1;
                }
            }
            assert_eq!(count, 3);
            assert!(
                t0.elapsed() < Duration::from_millis(50),
                "{mode:?} must remain immediate without Wall1x delay"
            );
        }
    }
}
