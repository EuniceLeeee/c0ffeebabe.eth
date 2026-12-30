//! `ReplayBlockFeed`: InputJournal-backed Block Feeder for `mev-searcher replay`.
//!
//! Reads canonical `HeadArrival` records `(block_number, block_hash, mono_ns, wall_ms)` from
//! `input-journal.zst`, fetches canonical header bodies from local Reth (or an injected fetcher
//! for unit tests), preserves recorded arrival timestamps (`wall_ms` / `mono_ns`), validates
//! parent-hash chaining fail-closed by default, and supports `Sequential`, `EventOverlap`, and
//! `Wall1x` pacing via injected `RuntimeClock` (advancing `VirtualClock` in deterministic mode).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO legacy `headers.jsonl` or SQLite replay loaders (`rusqlite` removed!)
//! - Fail-closed parent-hash chaining validation by default (unless synthetic reorg injection is enabled)
//! - ZERO raw `SystemTime::now()`, ZERO MDBX calls, ZERO runtime `.unwrap()` / `.expect()`

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use alloy_primitives::B256;
use mev_contracts::{
    BlockEvent, BlockFeed, BlockFeedSource, BlockHeaderSummary, BoxFuture, InputJournalReader,
    InputJournalRecordKind, ReplayTimingMode, RuntimeClock, VirtualClock,
};

use crate::block_feed::dedup::{CanonicalHeadTracker, HeadIngestDecision};
use crate::block_feed::header_parse::{
    fetch_eth_header_by_hash, fetch_eth_header_by_number, is_loopback_url, scrub_endpoint_url,
    BlockFeedError,
};
use crate::block_feed::live::build_http_client;

const DEFAULT_RETH_HEADER_RPC_TIMEOUT_MS: u64 = 5_000;
/// Default inter-block gap clamp for `ReplayBlockFeed` in `Wall1x` mode (60s = 5 slots).
/// Normal mainnet Ethereum slots are 12.0s nominal (commonly 12.1–13s, or 24s on a missed slot),
/// whereas `REBASED_WALL_1X_MAX_GAP_MS` (12s) would clamp half of all live slots early and drift
/// `ReplayBlockFeed` ahead of `Wall1xAnchorPacer` (whose orderflow arrives every ~100ms).
const DEFAULT_BLOCK_WALL1X_MAX_GAP_MS: u64 = 60_000;

/// Configuration controlling InputJournal head loading, chain validation, and timing pacing.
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
    /// Optional expected `parent_hash` of the very first loaded header.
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
            max_gap_ms: DEFAULT_BLOCK_WALL1X_MAX_GAP_MS,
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
/// [`ReplayBlockFeed`] and [`crate::orderflow::ReplayOrderflowFeed`] in `ReplayTimingMode::Wall1x`
/// share ONE drift-free monotonic `tokio::time::Instant` anchor strictly AFTER first-block
/// readiness — immune to `RebasedWall1xClock::rebase_now` jumps (`C12.3A`).
#[derive(Debug, Default)]
pub struct Wall1xFirstBlockReadyGate {
    ready: AtomicBool,
    ready_clock_ms: AtomicU64,
    ready_instant: OnceLock<tokio::time::Instant>,
    notify: tokio::sync::Notify,
}

impl Wall1xFirstBlockReadyGate {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Marks Block 1 ready at `clock.now_unix_ms()` and captures the monotonic `Instant::now()`
    /// anchor (idempotent: only the first call records the anchor and wakes waiters).
    pub fn mark_ready(&self, clock: &dyn RuntimeClock) {
        self.mark_ready_at_ms(clock.now_unix_ms());
    }

    /// Marks Block 1 ready at an explicit UNIX millisecond timestamp and captures the monotonic
    /// `Instant::now()` anchor (idempotent).
    pub fn mark_ready_at_ms(&self, clock_ms: u64) {
        if !self.ready.swap(true, Ordering::AcqRel) {
            let _ = self.ready_instant.set(tokio::time::Instant::now());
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

    /// Returns the monotonic `tokio::time::Instant` captured when [`Self::mark_ready`] fired.
    #[inline]
    pub fn ready_instant(&self) -> Option<tokio::time::Instant> {
        self.ready_instant.get().copied()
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

/// Cancel-safe committed-head gate synchronizing deterministic `ReplayOrderflowFeed` with
/// `ProductionBlockPricer` / `ReplayBlockFeed` without adding replay-only branches inside
/// `SearcherCore`.
///
/// - `ProductionBlockPricer` calls [`Self::notify_committed`] as each block snapshot commits.
/// - `ReplayBlockFeed` calls [`Self::close`] when its block stream reaches EOF (or drops).
/// - `ReplayOrderflowFeed` (when `timing_mode != Wall1x`) waits on [`Self::wait_for_head`]
///   before advancing past a canonical `HeadArrival(H)` record in the journal, naturally pacing
///   deterministic orderflow at exact recorded block boundaries without mutating any decoded
///   event fields.
pub struct ReplayCommittedHeadGate {
    tx: tokio::sync::watch::Sender<u64>,
    closed: AtomicBool,
}

impl std::fmt::Debug for ReplayCommittedHeadGate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReplayCommittedHeadGate")
            .field("committed_head", &self.committed_head())
            .field("closed", &self.is_closed())
            .finish()
    }
}

impl Default for ReplayCommittedHeadGate {
    fn default() -> Self {
        let (tx, _rx) = tokio::sync::watch::channel(0u64);
        Self {
            tx,
            closed: AtomicBool::new(false),
        }
    }
}

impl ReplayCommittedHeadGate {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Monotonically advances the committed block height and wakes all waiting orderflow tasks.
    pub fn notify_committed(&self, block_number: u64) {
        self.tx.send_if_modified(|cur| {
            if block_number > *cur {
                *cur = block_number;
                true
            } else {
                false
            }
        });
    }

    /// Closes the gate (e.g. when `ReplayBlockFeed` exhausts or shuts down) so any orderflow
    /// task waiting for a future head wakes immediately and terminates cleanly instead of hanging.
    pub fn close(&self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            self.tx.send_modify(|_| {});
        }
    }

    #[inline]
    pub fn committed_head(&self) -> u64 {
        *self.tx.borrow()
    }

    #[inline]
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    /// Cancel-safely waits until `committed_head >= target_block` (returning `true`), or until
    /// [`Self::close`] has been called while still below `target_block` (returning `false`).
    pub async fn wait_for_head(&self, target_block: u64) -> bool {
        let mut rx = self.tx.subscribe();
        loop {
            if *rx.borrow_and_update() >= target_block {
                return true;
            }
            if self.closed.load(Ordering::Acquire) {
                return *rx.borrow_and_update() >= target_block;
            }
            if rx.changed().await.is_err() {
                return *rx.borrow() >= target_block;
            }
        }
    }
}

/// Recorded head arrival entry paired with its full canonical [`BlockHeaderSummary`].
#[derive(Debug, Clone, PartialEq, Eq)]
struct ScheduledReplayBlock {
    header: BlockHeaderSummary,
    /// Journal wall-clock arrival time (`wall_ms`), or `None` for legacy header-only tests.
    arrival_wall_ms: Option<u64>,
    /// Journal monotonic arrival time (`mono_ns`), or `None` for legacy header-only tests.
    arrival_mono_ns: Option<u64>,
}

/// Deduplicated `HeadArrival` metadata extracted from `input-journal.zst`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JournalHeadArrival {
    pub block_number: u64,
    pub block_hash: B256,
    pub parent_hash: B256,
    pub timestamp: u64,
    pub mono_ns: u64,
    pub wall_ms: u64,
}

/// Offline `InputJournal`-backed block feed for `mev-searcher replay` implementing `BlockFeed`.
pub struct ReplayBlockFeed {
    execution_epoch: AtomicU64,
    headers: VecDeque<ScheduledReplayBlock>,
    timing_mode: ReplayTimingMode,
    max_gap_ms: u64,
    allow_synthetic_reorgs: bool,
    event_overlap_delay_ms: u64,
    last_emitted_header: Option<BlockHeaderSummary>,
    last_emitted_arrival_wall_ms: Option<u64>,
    last_emitted_arrival_mono_ns: Option<u64>,
    /// Drift-free monotonic `Wall1x` anchor `(anchor_instant, anchor_mono_ns, anchor_wall_ms, anchor_ts_sec)`.
    /// Anchored to `Wall1xFirstBlockReadyGate::ready_instant()` (or lazy entry into Block 2) so
    /// `RebasedWall1xClock::rebase_now` can NEVER cause backward-jump sleep explosions!
    wall1x_anchor: Option<(tokio::time::Instant, Option<u64>, Option<u64>, u64)>,
    /// Persisted cancel-safe `Wall1x` deadline `(block_number, block_hash, deadline, reanchor_after)`
    /// for the front header so repeated `tokio::select!` cancellations NEVER reset a clamped
    /// `Instant::now() + max_gap_ms` timer!
    pending_wall1x_deadline: Option<(u64, B256, tokio::time::Instant, bool)>,
    emitted_count: u64,
    wall1x_first_block_anchored: bool,
    first_block_ready_gate: Option<Arc<Wall1xFirstBlockReadyGate>>,
    committed_head_gate: Option<Arc<ReplayCommittedHeadGate>>,
    deterministic_clock: Option<Arc<VirtualClock>>,
    last_invalidation_at_ms: AtomicU64,
    finished: bool,
}

impl ReplayBlockFeed {
    /// Backwards-compatible infallible constructor preserved for harness/unit tests.
    pub fn from_headers(headers: Vec<BlockHeaderSummary>) -> Self {
        let scheduled = headers
            .into_iter()
            .map(|header| ScheduledReplayBlock {
                header,
                arrival_wall_ms: None,
                arrival_mono_ns: None,
            })
            .collect();
        Self {
            execution_epoch: AtomicU64::new(0),
            headers: scheduled,
            timing_mode: ReplayTimingMode::Sequential,
            max_gap_ms: DEFAULT_BLOCK_WALL1X_MAX_GAP_MS,
            allow_synthetic_reorgs: false,
            event_overlap_delay_ms: 0,
            last_emitted_header: None,
            last_emitted_arrival_wall_ms: None,
            last_emitted_arrival_mono_ns: None,
            wall1x_anchor: None,
            pending_wall1x_deadline: None,
            emitted_count: 0,
            wall1x_first_block_anchored: false,
            first_block_ready_gate: None,
            committed_head_gate: None,
            deterministic_clock: None,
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
        let scheduled = filtered
            .into_iter()
            .map(|header| ScheduledReplayBlock {
                header,
                arrival_wall_ms: None,
                arrival_mono_ns: None,
            })
            .collect();
        Ok(Self::from_scheduled(scheduled, options))
    }

    fn from_scheduled(
        scheduled: Vec<ScheduledReplayBlock>,
        options: ReplayBlockFeedOptions,
    ) -> Self {
        Self {
            execution_epoch: AtomicU64::new(0),
            headers: scheduled.into(),
            timing_mode: options.timing_mode,
            max_gap_ms: if options.max_gap_ms == 0 {
                DEFAULT_BLOCK_WALL1X_MAX_GAP_MS
            } else {
                options.max_gap_ms
            },
            allow_synthetic_reorgs: options.allow_synthetic_reorgs,
            event_overlap_delay_ms: options.event_overlap_delay_ms,
            last_emitted_header: None,
            last_emitted_arrival_wall_ms: None,
            last_emitted_arrival_mono_ns: None,
            wall1x_anchor: None,
            pending_wall1x_deadline: None,
            emitted_count: 0,
            wall1x_first_block_anchored: false,
            first_block_ready_gate: None,
            committed_head_gate: None,
            deterministic_clock: None,
            last_invalidation_at_ms: AtomicU64::new(0),
            finished: false,
        }
    }

    /// Loads `HeadArrival` events from `input-journal.zst`, fetches each canonical block header
    /// body from local loopback Reth JSON-RPC (`0 Alchemy CU`), validates parent chaining, and
    /// preserves the exact recorded journal arrival `(mono_ns, wall_ms)` timestamps.
    pub async fn from_input_journal(
        journal_path: impl AsRef<Path>,
        reth_rpc_url: &str,
        options: ReplayBlockFeedOptions,
    ) -> Result<Self, BlockFeedError> {
        if !is_loopback_url(reth_rpc_url) {
            return Err(BlockFeedError::NonLoopbackRpcRejected(scrub_endpoint_url(
                reth_rpc_url,
            )));
        }
        let arrivals = read_journal_head_arrivals(journal_path.as_ref(), &options)?;
        if arrivals.is_empty() {
            return Ok(Self::from_scheduled(Vec::new(), options));
        }
        let client = build_http_client(
            None,
            DEFAULT_RETH_HEADER_RPC_TIMEOUT_MS,
            Some(DEFAULT_RETH_HEADER_RPC_TIMEOUT_MS),
        )?;

        let mut fetched_headers = Vec::with_capacity(arrivals.len());
        let mut scheduled = Vec::with_capacity(arrivals.len());
        let mut cache_by_hash: BTreeMap<B256, BlockHeaderSummary> = BTreeMap::new();

        for arr in arrivals {
            let header = if let Some(cached) = cache_by_hash.get(&arr.block_hash) {
                cached.clone()
            } else {
                // Try hash first (preserves exact fork/reorg header if recorded), fall back to number.
                let fetched = match fetch_eth_header_by_hash(&client, reth_rpc_url, arr.block_hash, None).await {
                    Ok(Some(h)) => h,
                    Ok(None) => fetch_eth_header_by_number(
                        &client,
                        reth_rpc_url,
                        Some(arr.block_number),
                        None,
                    )
                    .await?
                    .ok_or(BlockFeedError::MissingBlock {
                        block_number: arr.block_number,
                    })?,
                    Err(err) => return Err(err),
                };
                if fetched.number != arr.block_number || fetched.hash != arr.block_hash {
                    return Err(BlockFeedError::InvalidHeaderField {
                        field: "hash",
                        detail: format!(
                            "Reth header mismatch for journal HeadArrival ({}, {:#x}): got ({}, {:#x})",
                            arr.block_number, arr.block_hash, fetched.number, fetched.hash
                        ),
                    });
                }
                cache_by_hash.insert(arr.block_hash, fetched.clone());
                fetched
            };
            fetched_headers.push(header.clone());
            scheduled.push(ScheduledReplayBlock {
                header,
                arrival_wall_ms: Some(arr.wall_ms),
                arrival_mono_ns: Some(arr.mono_ns),
            });
        }

        if options.validate_parent_chain {
            validate_parent_chain(&fetched_headers, options.expected_first_parent_hash)?;
        }

        Ok(Self::from_scheduled(scheduled, options))
    }

    /// Synchronous / offline-testable variant of [`Self::from_input_journal`] that resolves each
    /// journal `HeadArrival` through an injected header fetcher `(block_number, block_hash) -> Result<BlockHeaderSummary, BlockFeedError>`.
    pub fn from_input_journal_with_fetcher<F>(
        journal_path: impl AsRef<Path>,
        options: ReplayBlockFeedOptions,
        mut fetch_header: F,
    ) -> Result<Self, BlockFeedError>
    where
        F: FnMut(u64, B256) -> Result<BlockHeaderSummary, BlockFeedError>,
    {
        let arrivals = read_journal_head_arrivals(journal_path.as_ref(), &options)?;
        if arrivals.is_empty() {
            return Ok(Self::from_scheduled(Vec::new(), options));
        }

        let mut fetched_headers = Vec::with_capacity(arrivals.len());
        let mut scheduled = Vec::with_capacity(arrivals.len());
        for arr in arrivals {
            let header = fetch_header(arr.block_number, arr.block_hash)?;
            if header.number != arr.block_number || header.hash != arr.block_hash {
                return Err(BlockFeedError::InvalidHeaderField {
                    field: "hash",
                    detail: format!(
                        "fetcher returned header ({}, {:#x}) for journal HeadArrival ({}, {:#x})",
                        header.number, header.hash, arr.block_number, arr.block_hash
                    ),
                });
            }
            fetched_headers.push(header.clone());
            scheduled.push(ScheduledReplayBlock {
                header,
                arrival_wall_ms: Some(arr.wall_ms),
                arrival_mono_ns: Some(arr.mono_ns),
            });
        }

        if options.validate_parent_chain {
            validate_parent_chain(&fetched_headers, options.expected_first_parent_hash)?;
        }

        Ok(Self::from_scheduled(scheduled, options))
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

    /// Attaches a shared [`VirtualClock`] that is monotonically advanced (`advance_to_ms`) to each
    /// block's recorded journal `wall_ms` in deterministic (`Sequential` / `EventOverlap`) modes.
    pub fn with_deterministic_clock(mut self, clock: Arc<VirtualClock>) -> Self {
        self.deterministic_clock = Some(clock);
        self
    }

    /// Attaches a cancel-safe [`Wall1xFirstBlockReadyGate`] so concurrent `Wall1x` consumers
    /// (e.g. `tokio::select!` polling Block 2 while Block 1's first-block cutover warmup is still
    /// running) anchor Block 1 -> Block 2 pacing strictly AFTER Block 1 readiness (`C12.3A`).
    pub fn with_first_block_ready_gate(mut self, gate: Arc<Wall1xFirstBlockReadyGate>) -> Self {
        self.first_block_ready_gate = Some(gate);
        self
    }

    /// Attaches a shared [`ReplayCommittedHeadGate`] that is automatically closed when this
    /// block feed reaches EOF or drops so deterministic `ReplayOrderflowFeed` never hangs.
    pub fn with_committed_head_gate(mut self, gate: Arc<ReplayCommittedHeadGate>) -> Self {
        self.committed_head_gate = Some(gate);
        self
    }

    /// Explicitly rebases the `Wall1x` inter-block monotonic anchor to `Instant::now()` (e.g.
    /// immediately after first-block warmup completes) so the current block receives its full
    /// inter-block window.
    pub fn rebase_wall1x_anchor(&mut self, _clock_ms: u64) {
        if let Some(ref prev_hdr) = self.last_emitted_header {
            self.wall1x_anchor = Some((
                tokio::time::Instant::now(),
                self.last_emitted_arrival_mono_ns,
                self.last_emitted_arrival_wall_ms,
                prev_hdr.timestamp_sec,
            ));
            self.pending_wall1x_deadline = None;
            self.wall1x_first_block_anchored = true;
        }
    }

    pub fn timing_mode(&self) -> ReplayTimingMode {
        self.timing_mode
    }

    pub fn remaining_headers(&self) -> usize {
        self.headers.len()
    }

    /// Peeks the first scheduled block header (e.g. for anchoring replay L0 cold start at `first.number - 1`).
    pub fn first_header(&self) -> Option<&BlockHeaderSummary> {
        self.headers.front().map(|item| &item.header)
    }

    pub fn last_invalidation_at_ms(&self) -> u64 {
        self.last_invalidation_at_ms.load(Ordering::Relaxed)
    }
}

impl Drop for ReplayBlockFeed {
    fn drop(&mut self) {
        if let Some(ref gate) = self.committed_head_gate {
            gate.close();
        }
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
            let Some(item_peek) = self.headers.front().cloned() else {
                if let Some(ref gate) = self.committed_head_gate {
                    gate.close();
                }
                if !self.finished {
                    self.finished = true;
                    return Some(BlockEvent::EndOfStream {
                        reason: "replay_blocks_exhausted".to_string(),
                    });
                }
                return None;
            };

            // Apply ReplayTimingMode pacing strictly against injected RuntimeClock + journal timing.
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
                        // C12.3A + monotonic Wall1x pacing:
                        // Block 1 emission leaves `wall1x_anchor = None` until Block 1 finishes
                        // warmup (`first_block_ready_gate.wait_ready()`). We then anchor strictly
                        // on monotonic `tokio::time::Instant` (`ready_instant`), NEVER mixing
                        // `RebasedWall1xClock::now_unix_ms()` across `rebase_now(...)` calls!
                        let (anchor_inst, anchor_mono_ns, anchor_wall_ms, anchor_ts_sec) =
                            if let Some(existing) = self.wall1x_anchor {
                                existing
                            } else {
                                if let Some(ref gate) = self.first_block_ready_gate {
                                    gate.wait_ready().await;
                                }
                                let ready_inst = self
                                    .first_block_ready_gate
                                    .as_ref()
                                    .and_then(|g| g.ready_instant())
                                    .unwrap_or_else(tokio::time::Instant::now);
                                let anchor = (
                                    ready_inst,
                                    self.last_emitted_arrival_mono_ns,
                                    self.last_emitted_arrival_wall_ms,
                                    prev_hdr.timestamp_sec,
                                );
                                self.wall1x_anchor = Some(anchor);
                                self.wall1x_first_block_anchored = true;
                                anchor
                            };

                        // Persist the computed deadline across `tokio::select!` cancellations so
                        // high-frequency orderflow events NEVER reset a clamped block timer!
                        let (deadline, reanchor_after) = match self.pending_wall1x_deadline {
                            Some((bn, bh, dl, ra))
                                if bn == item_peek.header.number && bh == item_peek.header.hash =>
                            {
                                (dl, ra)
                            }
                            _ => {
                                let step_delta_ns: u128 = match (
                                    self.last_emitted_arrival_mono_ns,
                                    item_peek.arrival_mono_ns,
                                    self.last_emitted_arrival_wall_ms,
                                    item_peek.arrival_wall_ms,
                                ) {
                                    (Some(prev_ns), Some(curr_ns), _, _) if curr_ns >= prev_ns => {
                                        u128::from(curr_ns - prev_ns)
                                    }
                                    (Some(_), Some(_), _, _) => 0,
                                    (_, _, Some(prev_ms), Some(curr_ms)) => {
                                        u128::from(curr_ms.saturating_sub(prev_ms)) * 1_000_000
                                    }
                                    _ => {
                                        u128::from(
                                            item_peek
                                                .header
                                                .timestamp_sec
                                                .saturating_sub(prev_hdr.timestamp_sec),
                                        ) * 1_000_000_000
                                    }
                                };
                                let max_gap_ns = u128::from(self.max_gap_ms) * 1_000_000;

                                let (dl, ra) = if step_delta_ns > max_gap_ns {
                                    // Inter-block gap exceeds `max_gap_ms`: clamp sleep ONCE to
                                    // `max_gap_ms` from now and re-anchor AFTER sleeping.
                                    (
                                        tokio::time::Instant::now()
                                            + Duration::from_millis(self.max_gap_ms),
                                        true,
                                    )
                                } else {
                                    // Drift-free absolute monotonic deadline anchored to Block 1's ready Instant!
                                    let offset = match (
                                        anchor_mono_ns,
                                        item_peek.arrival_mono_ns,
                                        anchor_wall_ms,
                                        item_peek.arrival_wall_ms,
                                    ) {
                                        (Some(a_ns), Some(c_ns), _, _) if c_ns >= a_ns => {
                                            Duration::from_nanos(c_ns - a_ns)
                                        }
                                        (Some(_), Some(_), _, _) => Duration::ZERO,
                                        (_, _, Some(a_ms), Some(c_ms)) => {
                                            Duration::from_millis(c_ms.saturating_sub(a_ms))
                                        }
                                        _ => Duration::from_secs(
                                            item_peek
                                                .header
                                                .timestamp_sec
                                                .saturating_sub(anchor_ts_sec),
                                        ),
                                    };
                                    (anchor_inst + offset, false)
                                };
                                self.pending_wall1x_deadline = Some((
                                    item_peek.header.number,
                                    item_peek.header.hash,
                                    dl,
                                    ra,
                                ));
                                (dl, ra)
                            }
                        };

                        if deadline > tokio::time::Instant::now() {
                            tokio::time::sleep_until(deadline).await;
                        }
                        if reanchor_after {
                            self.wall1x_anchor = Some((
                                tokio::time::Instant::now(),
                                item_peek.arrival_mono_ns,
                                item_peek.arrival_wall_ms,
                                item_peek.header.timestamp_sec,
                            ));
                        }
                    }
                }
            }

            // Consume the header ONLY AFTER every `.await` completes, right as the event is emitted.
            self.pending_wall1x_deadline = None;
            let item = self.headers.pop_front()?;
            let header = item.header;

            let received_at_ms = match item.arrival_wall_ms {
                Some(journal_wall_ms) => {
                    if self.timing_mode != ReplayTimingMode::Wall1x {
                        if let Some(ref vclock) = self.deterministic_clock {
                            vclock.advance_to_ms(journal_wall_ms);
                        }
                    }
                    journal_wall_ms
                }
                None => clock.now_unix_ms(),
            };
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
            self.last_emitted_arrival_wall_ms = item.arrival_wall_ms;
            self.last_emitted_arrival_mono_ns = item.arrival_mono_ns;
            if is_first_block && self.timing_mode == ReplayTimingMode::Wall1x {
                // Defer anchoring Block 1's Wall1x Instant until after first-block readiness/warmup.
                self.wall1x_anchor = None;
                self.pending_wall1x_deadline = None;
                self.wall1x_first_block_anchored = false;
            }
            Some(event)
        })
    }
}

/// Streams canonical `HeadArrival` events from an `input-journal.zst` file through the exact
/// same [`CanonicalHeadTracker`] state machine used by `LiveBlockFeed`.
///
/// Running `CanonicalHeadTracker::ingest` over the raw `HeadArrival` stream guarantees replay
/// suppresses both exact `(block_number, block_hash)` duplicates AND out-of-order stale
/// lower-height arrivals (e.g. Beacon SSE + Reth `newHeads` racing at startup so `N` arrives
/// before stale `N-1`) identically to `LiveBlockFeed`, preserving the earliest arrival
/// `(mono_ns, wall_ms)` of each accepted canonical head.
pub fn read_journal_head_arrivals(
    journal_path: &Path,
    options: &ReplayBlockFeedOptions,
) -> Result<Vec<JournalHeadArrival>, BlockFeedError> {
    let mut reader = InputJournalReader::open(journal_path).map_err(BlockFeedError::IoError)?;
    let mut out = Vec::new();
    let mut tracker = CanonicalHeadTracker::new();
    let mut epoch = 0u64;

    while let Some(rec) = reader.next_record().map_err(BlockFeedError::IoError)? {
        let InputJournalRecordKind::HeadArrival {
            block_number,
            block_hash,
            parent_hash,
            timestamp,
        } = rec.kind
        else {
            continue;
        };

        let synthetic_summary = BlockHeaderSummary {
            number: block_number,
            hash: block_hash,
            parent_hash,
            timestamp_sec: timestamp,
            base_fee_per_gas_wei: 0,
            gas_limit: 0,
            gas_used: 0,
            slot: None,
        };
        let decision = tracker.ingest(
            synthetic_summary,
            BlockFeedSource::ReplayDisk,
            rec.wall_ms,
            || {
                epoch = epoch.saturating_add(1);
                epoch
            },
        );
        let HeadIngestDecision::Emit(_) = decision else {
            continue;
        };

        if options.from_block.is_some_and(|min_b| block_number < min_b)
            || options.to_block.is_some_and(|max_b| block_number > max_b)
        {
            continue;
        }

        out.push(JournalHeadArrival {
            block_number,
            block_hash,
            parent_hash,
            timestamp,
            mono_ns: rec.mono_ns,
            wall_ms: rec.wall_ms,
        });
    }

    Ok(out)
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

#[cfg(test)]
mod tests {
    use super::*;
    use mev_contracts::{
        AsyncInputJournalWriter, InputJournalHeader, RebasedWall1xClock, VirtualClock,
    };
    use std::collections::HashMap;
    use std::time::Instant;

    fn mk_hdr(num: u64, h: u8, ph: u8, ts: u64) -> BlockHeaderSummary {
        BlockHeaderSummary {
            number: num,
            hash: B256::repeat_byte(h),
            parent_hash: B256::repeat_byte(ph),
            timestamp_sec: ts,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(num),
        }
    }

    #[tokio::test]
    async fn input_journal_block_feed_dedup_deterministic_clock_and_wall1x_pacing() {
        let dir = std::env::temp_dir().join(format!(
            "mev_input_journal_block_feed_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let journal_path = dir.join("input-journal.zst");

        let h100 = mk_hdr(100, 0x10, 0x0f, 1_798_500_000);
        let h101 = mk_hdr(101, 0x11, 0x10, 1_798_500_012);
        let h102 = mk_hdr(102, 0x12, 0x11, 1_798_500_024);

        let header = InputJournalHeader::new(
            "run-blk-test",
            1,
            "deadbeef",
            "rel-sha",
            "cfg-hash",
            "ready-hash",
            1_798_500_000_100,
            &[],
            Vec::new(),
        );
        let writer = AsyncInputJournalWriter::open_default(&journal_path, header)
            .expect("open input journal");

        // Record h100 twice (racing Beacon SSE + Reth WS) with different arrival times; earliest wins!
        writer.try_record(mev_contracts::InputJournalRecord {
            mono_ns: 1_000_000,
            wall_ms: 1_798_500_000_250,
            source: mev_contracts::InputJournalSource::BlockHeadArrival,
            kind: InputJournalRecordKind::HeadArrival {
                block_number: h100.number,
                block_hash: h100.hash,
                parent_hash: h100.parent_hash,
                timestamp: h100.timestamp_sec,
            },
            payload: Vec::new(),
        });
        writer.try_record(mev_contracts::InputJournalRecord {
            mono_ns: 2_000_000,
            wall_ms: 1_798_500_000_310,
            source: mev_contracts::InputJournalSource::BlockHeadArrival,
            kind: InputJournalRecordKind::HeadArrival {
                block_number: h100.number,
                block_hash: h100.hash,
                parent_hash: h100.parent_hash,
                timestamp: h100.timestamp_sec,
            },
            payload: Vec::new(),
        });
        writer.try_record(mev_contracts::InputJournalRecord {
            mono_ns: 41_000_000, // +40ms mono delta
            wall_ms: 1_798_500_000_290,
            source: mev_contracts::InputJournalSource::BlockHeadArrival,
            kind: InputJournalRecordKind::HeadArrival {
                block_number: h101.number,
                block_hash: h101.hash,
                parent_hash: h101.parent_hash,
                timestamp: h101.timestamp_sec,
            },
            payload: Vec::new(),
        });
        writer.try_record(mev_contracts::InputJournalRecord {
            mono_ns: 81_000_000, // +40ms mono delta
            wall_ms: 1_798_500_000_330,
            source: mev_contracts::InputJournalSource::BlockHeadArrival,
            kind: InputJournalRecordKind::HeadArrival {
                block_number: h102.number,
                block_hash: h102.hash,
                parent_hash: h102.parent_hash,
                timestamp: h102.timestamp_sec,
            },
            payload: Vec::new(),
        });
        writer.flush_and_close().expect("flush input journal");

        let store = HashMap::from([
            ((h100.number, h100.hash), h100.clone()),
            ((h101.number, h101.hash), h101.clone()),
            ((h102.number, h102.hash), h102.clone()),
        ]);

        // 1. Sequential mode advances deterministic VirtualClock cleanly to each journal wall_ms.
        let vclock = Arc::new(VirtualClock::new(1_798_500_000_100));
        let mut seq_feed = ReplayBlockFeed::from_input_journal_with_fetcher(
            &journal_path,
            ReplayBlockFeedOptions::default(),
            |num, hash| {
                store
                    .get(&(num, hash))
                    .cloned()
                    .ok_or(BlockFeedError::MissingBlock { block_number: num })
            },
        )
        .expect("load journal block feed")
        .with_deterministic_clock(Arc::clone(&vclock));
        assert_eq!(seq_feed.remaining_headers(), 3);

        let mut observed = Vec::new();
        while let Some(ev) = seq_feed.next_event(vclock.as_ref()).await {
            if let BlockEvent::NewHead {
                header,
                received_at_ms,
                ..
            } = ev
            {
                assert_eq!(vclock.now_unix_ms(), received_at_ms);
                observed.push((header.number, received_at_ms));
            }
        }
        assert_eq!(
            observed,
            vec![
                (100, 1_798_500_000_250),
                (101, 1_798_500_000_290),
                (102, 1_798_500_000_330),
            ]
        );

        // 2. Wall1x mode paces by recorded mono_ns deltas (~40ms x 2 = ~80ms).
        let wall_clock = RebasedWall1xClock::new(1_798_500_000_250, 500);
        let mut wall_feed = ReplayBlockFeed::from_input_journal_with_fetcher(
            &journal_path,
            ReplayBlockFeedOptions {
                timing_mode: ReplayTimingMode::Wall1x,
                max_gap_ms: 500,
                ..ReplayBlockFeedOptions::default()
            },
            |num, hash| {
                store
                    .get(&(num, hash))
                    .cloned()
                    .ok_or(BlockFeedError::MissingBlock { block_number: num })
            },
        )
        .expect("load wall1x journal block feed");

        let t0 = Instant::now();
        let mut wall_blocks = Vec::new();
        while let Some(ev) = wall_feed.next_event(&wall_clock).await {
            if let BlockEvent::NewHead { header, .. } = ev {
                wall_blocks.push(header.number);
            }
        }
        let elapsed = t0.elapsed();
        assert_eq!(wall_blocks, vec![100, 101, 102]);
        assert!(
            elapsed >= Duration::from_millis(65),
            "expected Wall1x mono_ns pacing >= 65ms (~80ms), got {elapsed:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn read_journal_head_arrivals_drops_stale_lower_height_like_live_canonical_head_tracker() {
        let dir = std::env::temp_dir().join(format!(
            "mev_input_journal_stale_lower_head_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let journal_path = dir.join("input-journal.zst");

        // Exact mainnet startup race scenario:
        // 26741132 arrives first (e.g. Reth newHeads), then delayed stale 26741131 (Beacon SSE),
        // then duplicate 26741132, then canonical 26741133!
        let h_prev = mk_hdr(26_741_131, 0x31, 0x30, 1_798_500_000);
        let h_curr = mk_hdr(26_741_132, 0x32, 0x31, 1_798_500_012);
        let h_next = mk_hdr(26_741_133, 0x33, 0x32, 1_798_500_024);

        let header = InputJournalHeader::new(
            "run-stale-lower",
            1,
            "deadbeef",
            "rel-sha",
            "cfg-hash",
            "ready-hash",
            1_798_500_012_100,
            &[],
            Vec::new(),
        );
        let writer = AsyncInputJournalWriter::open_default(&journal_path, header)
            .expect("open input journal");

        for (mono_ns, wall_ms, hdr) in [
            (1_000_000u64, 1_798_500_012_200u64, &h_curr),
            (1_500_000, 1_798_500_012_205, &h_prev), // stale lower height!
            (2_000_000, 1_798_500_012_210, &h_curr), // exact duplicate!
            (12_000_000, 1_798_500_024_200, &h_next),
        ] {
            writer.try_record(mev_contracts::InputJournalRecord {
                mono_ns,
                wall_ms,
                source: mev_contracts::InputJournalSource::BlockHeadArrival,
                kind: InputJournalRecordKind::HeadArrival {
                    block_number: hdr.number,
                    block_hash: hdr.hash,
                    parent_hash: hdr.parent_hash,
                    timestamp: hdr.timestamp_sec,
                },
                payload: Vec::new(),
            });
        }
        writer.flush_and_close().expect("flush");

        let store = HashMap::from([
            ((h_prev.number, h_prev.hash), h_prev.clone()),
            ((h_curr.number, h_curr.hash), h_curr.clone()),
            ((h_next.number, h_next.hash), h_next.clone()),
        ]);

        // Must pass strict default `validate_parent_chain: true` and emit ONLY [26741132, 26741133]
        // with their earliest arrival wall_ms timestamps!
        let vclock = Arc::new(VirtualClock::new(1_798_500_012_100));
        let mut feed = ReplayBlockFeed::from_input_journal_with_fetcher(
            &journal_path,
            ReplayBlockFeedOptions::default(),
            |num, hash| {
                store
                    .get(&(num, hash))
                    .cloned()
                    .ok_or(BlockFeedError::MissingBlock { block_number: num })
            },
        )
        .expect("stale lower-height HeadArrival must be dropped before validate_parent_chain")
        .with_deterministic_clock(Arc::clone(&vclock));

        let mut observed = Vec::new();
        while let Some(ev) = feed.next_event(vclock.as_ref()).await {
            if let BlockEvent::NewHead {
                header,
                received_at_ms,
                ..
            } = ev
            {
                observed.push((header.number, received_at_ms));
            }
        }
        assert_eq!(
            observed,
            vec![
                (26_741_132, 1_798_500_012_200),
                (26_741_133, 1_798_500_024_200),
            ]
        );

        // Close gate when `ReplayBlockFeed` reaches EOF (or drops) even if only EndOfStream is read.
        let gate = ReplayCommittedHeadGate::new();
        let mut eos_feed = ReplayBlockFeed::from_headers(vec![h_curr.clone()])
            .with_committed_head_gate(Arc::clone(&gate));
        assert!(!gate.is_closed());
        let _ = eos_feed.next_event(vclock.as_ref()).await.expect("h_curr");
        assert!(!gate.is_closed());
        let eos = eos_feed.next_event(vclock.as_ref()).await.expect("eos");
        assert!(matches!(eos, BlockEvent::EndOfStream { .. }));
        assert!(
            gate.is_closed(),
            "ReplayBlockFeed EOF must close ReplayCommittedHeadGate immediately"
        );
        assert!(!gate.wait_for_head(h_curr.number + 1).await);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn c12_3a_replay_block_feed_wall1x_does_not_truncate_first_block_during_warmup() {
        let headers = vec![
            mk_hdr(100, 0x10, 0x0f, 1_798_200_000),
            mk_hdr(101, 0x11, 0x10, 1_798_200_012),
            mk_hdr(102, 0x12, 0x11, 1_798_200_024),
        ];

        // 1. Default Wall1x (lazy first-block anchor): simulate a 65ms first-block cutover warmup
        //    with `max_gap_ms = 80ms`.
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

        // 2. Concurrent `tokio::select!` + `Wall1xFirstBlockReadyGate` + N01 cancel-safety.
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

        // 2b. Regression test for #88: `RebasedWall1xClock` rebased BACKWARDS by 600s between
        //     `gate.mark_ready(clock)` and Block 2 MUST NOT cause a 600s sleep explosion!
        //     Because `ReplayBlockFeed` anchors strictly on monotonic `gate.ready_instant()`,
        //     Block 2 MUST fire after the real ~50ms block delta!
        let gate_rb = Wall1xFirstBlockReadyGate::new();
        let clock_rb = Arc::new(RebasedWall1xClock::new(1_798_200_600_000, 50));
        let mut rb_feed = ReplayBlockFeed::from_headers_with_options(
            headers.clone(),
            ReplayBlockFeedOptions {
                timing_mode: ReplayTimingMode::Wall1x,
                max_gap_ms: 50,
                ..ReplayBlockFeedOptions::default()
            },
        )
        .expect("rebase regression feed")
        .with_first_block_ready_gate(Arc::clone(&gate_rb));

        let rb_ev1 = rb_feed.next_event(clock_rb.as_ref()).await.expect("rb block 1");
        assert!(matches!(rb_ev1, BlockEvent::NewHead { ref header, .. } if header.number == 100));

        // Simulate 600s cold-start drift recorded into `ready_clock_ms`, immediately followed by
        // `Wall1xAnchorPacer` rebasing `RebasedWall1xClock` backwards by 600,000 ms!
        gate_rb.mark_ready(clock_rb.as_ref());
        let rb_ready_at = Instant::now();
        clock_rb.rebase_now(1_798_200_000_000);

        let rb_ev2 = tokio::time::timeout(
            Duration::from_millis(400),
            rb_feed.next_event(clock_rb.as_ref()),
        )
        .await
        .expect("Block 2 MUST NOT hang for 600s after backward RebasedWall1xClock::rebase_now")
        .expect("rb block 2");
        let rb_elapsed = rb_ready_at.elapsed();
        assert!(matches!(rb_ev2, BlockEvent::NewHead { ref header, .. } if header.number == 101));
        assert!(
            rb_elapsed >= Duration::from_millis(40) && rb_elapsed < Duration::from_millis(300),
            "Block 2 must fire near the 50ms block delta (got {rb_elapsed:?})"
        );

        // 2c. Regression test for #94: clamped gap (`step_delta = 12s > max_gap_ms = 60ms`)
        //     under repeated 5ms `tokio::select!` cancellations MUST complete in ~60ms without
        //     resetting its timer or livelocking!
        let mut cancel_feed = ReplayBlockFeed::from_headers_with_options(
            headers.clone(),
            ReplayBlockFeedOptions {
                timing_mode: ReplayTimingMode::Wall1x,
                max_gap_ms: 60,
                ..ReplayBlockFeedOptions::default()
            },
        )
        .expect("clamped cancel-safety feed");
        let clock_c = RebasedWall1xClock::new(1_798_200_000_000, 60);
        let c_ev1 = cancel_feed.next_event(&clock_c).await.expect("c block 1");
        assert!(matches!(c_ev1, BlockEvent::NewHead { ref header, .. } if header.number == 100));

        let c_t0 = Instant::now();
        let mut cancel_rounds = 0usize;
        let c_ev2 = loop {
            assert!(
                c_t0.elapsed() < Duration::from_millis(400),
                "clamped Wall1x block timer livelocked under repeated 5ms cancellations (rounds={cancel_rounds})"
            );
            tokio::select! {
                ev = cancel_feed.next_event(&clock_c) => break ev.expect("c block 2"),
                _ = tokio::time::sleep(Duration::from_millis(5)) => {
                    cancel_rounds += 1;
                }
            }
        };
        let c_elapsed = c_t0.elapsed();
        assert!(matches!(c_ev2, BlockEvent::NewHead { ref header, .. } if header.number == 101));
        assert!(
            cancel_rounds >= 3,
            "expected >= 3 cancellations during 60ms clamped sleep, got {cancel_rounds}"
        );
        assert!(
            c_elapsed >= Duration::from_millis(50) && c_elapsed < Duration::from_millis(250),
            "clamped Wall1x block must fire near max_gap_ms=60ms despite cancellations (got {c_elapsed:?})"
        );

        // 3. `Sequential` and `EventOverlap` remain immediate.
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
