//! `ReplayOrderflowFeed`: Single-pipeline `InputJournal` (`input-journal.zst`) replay feed.
//!
//! Reads raw wire records `(mono_ns, wall_ms, source, kind, payload)` from `InputJournalReader`
//! and feeds them into the **EXACT SAME live decoders** (`StateStreamOrderflowFeed`,
//! `PublicMempoolOrderflowFeed`, `MevShareOrderflowFeed`, `MevBlockerOrderflowFeed`,
//! `ServoOrderflowFeed`, `ClaimOrderflowFeed`) with `GuardedOverlayQuoteVersionSyncSink` wired
//! identically to Live!
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`, ZERO legacy `state-stream-frames*.jsonl` / `orderflow-journal/*.bin`
//!   / `payloads.jsonl` / `TapeManifest` replay loaders!
//! - ZERO raw `SystemTime::now()`; deterministic modes advance the injected `VirtualClock` to each
//!   record's `wall_ms`, while `Wall1x` paces by recorded `mono_ns` / `wall_ms` with real-speed
//!   Latest-Wins coalescing & `< 1 ms` `cancel_token` preemption.
//! - 100% cancel-safe `OrderflowFeed::next_event`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use mev_contracts::{
    BlockFeedSource, BlockHeaderSummary, BoxFuture, HotPoolTier, InputJournalHeader,
    InputJournalReader, InputJournalRecord, InputJournalRecordKind, InputJournalSource,
    OrderflowEvent, OrderflowFeed, OrderflowStreamKind, QuoteVersionSyncSink, RebasedWall1xClock,
    ReplayTimingMode, RuntimeClock, StateStreamEndpointConfig, VirtualClock,
    REBASED_WALL_1X_MAX_GAP_MS,
};
use mev_core::touch::ClaimTouchBindingsTable;
use tokio::sync::{watch, Notify};
use tokio::task::JoinHandle;

use crate::block_feed::dedup::{CanonicalHeadTracker, HeadClassification, HeadIngestDecision};
use crate::block_feed::header_parse::SseFrameParser;
use crate::block_feed::replay::{ReplayCommittedHeadGate, Wall1xFirstBlockReadyGate};
use crate::orderflow::{
    ClaimFeedConfig, ClaimOrderflowFeed, MevBlockerFeedConfig, MevBlockerOrderflowFeed,
    MevShareFeedConfig, MevShareOrderflowFeed, PublicMempoolFeedConfig,
    PublicMempoolOrderflowFeed, ServoFeedConfig, ServoOrderflowFeed, StateStreamFeedConfig,
    StateStreamOrderflowFeed,
};
use crate::ws_stream::{normalize_stream_label, StateStreamIngestOutcome};

#[inline]
fn lock_ok<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Configuration for [`ReplayOrderflowFeed::from_input_journal`].
#[derive(Clone)]
pub struct ReplayOrderflowOptions {
    pub timing_mode: ReplayTimingMode,
    /// Maximum inter-event sleep clamp in `Wall1x` mode (default `12_000` ms).
    pub max_gap_ms: u64,
    /// Optional externally injected `RebasedWall1xClock` shared across replay components.
    pub rebased_clock: Option<Arc<RebasedWall1xClock>>,
    /// Optional deterministic `VirtualClock` updated monotonically (`advance_to_ms(wall_ms)`)
    /// as records are decoded and emitted in `Sequential` / `EventOverlap` modes.
    pub deterministic_clock: Option<Arc<VirtualClock>>,
    /// Authoritative synchronous quote-version observer sink (`GuardedOverlayQuoteVersionSyncSink`)
    /// wired into the live `StateStreamOrderflowFeed` decoder identically to Live (`P0-09`).
    pub version_sync_sink: Option<Arc<dyn QuoteVersionSyncSink>>,
    /// Optional shared head block counter used by `ServoOrderflowFeed` when a SERVO wire payload
    /// omits `targetBlock` (also updated automatically from `HeadArrival` records in the journal!).
    pub shared_head_block: Option<Arc<AtomicU64>>,
    /// Optional `ClaimTouchBindingsTable` so replayed `Claim` WS log messages match the exact
    /// same non-quarantined claim registrations as Live.
    pub claim_touch_bindings: Option<Arc<ClaimTouchBindingsTable>>,
    /// Optional override for protected addresses; if empty, uses `header.protected_addresses`.
    pub protected_addresses: Vec<String>,
    /// Passed through to `StateStreamFeedConfig`.
    pub require_trusted_metadata_for_wave: bool,
    /// Optional stream name filter (e.g., `"bombora"`, `"titan-eu"`, `"mev-share"`).
    pub stream_filter: Option<String>,
    /// Optional inclusive lower `target_block` filter.
    pub from_block: Option<u64>,
    /// Optional inclusive upper `target_block` filter.
    pub to_block: Option<u64>,
    /// Optional cap on emitted events (bounds test/diagnostic replay windows).
    pub max_events: Option<usize>,
    /// Optional yield/delay spacing in milliseconds for `ReplayTimingMode::EventOverlap`.
    pub event_overlap_delay_ms: u64,
    /// Enables real-speed Latest-Wins coalescing & `< 1 ms` `cancel_token` preemption in `Wall1x`.
    pub wall1x_latest_wins_preemption: bool,
    /// Optional cancel-safe readiness gate shared with `ReplayBlockFeed` in `Wall1x` mode so
    /// Block 1's first-block cutover warmup does NOT advance orderflow ahead of Block 1 -> Block 2.
    pub first_block_ready_gate: Option<Arc<Wall1xFirstBlockReadyGate>>,
    /// Optional committed-head gate used in deterministic (`Sequential` / `EventOverlap`) modes so
    /// `ReplayOrderflowFeed` pauses naturally at each canonical `HeadArrival(H)` boundary until
    /// block `H` commits — keeping `SearcherCore` 100% identical to Live with zero event mutation.
    pub committed_head_gate: Option<Arc<ReplayCommittedHeadGate>>,
}

impl std::fmt::Debug for ReplayOrderflowOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReplayOrderflowOptions")
            .field("timing_mode", &self.timing_mode)
            .field("max_gap_ms", &self.max_gap_ms)
            .field("has_rebased_clock", &self.rebased_clock.is_some())
            .field("has_deterministic_clock", &self.deterministic_clock.is_some())
            .field("has_version_sync_sink", &self.version_sync_sink.is_some())
            .field("has_shared_head_block", &self.shared_head_block.is_some())
            .field("has_claim_touch_bindings", &self.claim_touch_bindings.is_some())
            .field("protected_addresses_len", &self.protected_addresses.len())
            .field(
                "require_trusted_metadata_for_wave",
                &self.require_trusted_metadata_for_wave,
            )
            .field("stream_filter", &self.stream_filter)
            .field("from_block", &self.from_block)
            .field("to_block", &self.to_block)
            .field("max_events", &self.max_events)
            .field("event_overlap_delay_ms", &self.event_overlap_delay_ms)
            .field(
                "wall1x_latest_wins_preemption",
                &self.wall1x_latest_wins_preemption,
            )
            .field(
                "has_first_block_ready_gate",
                &self.first_block_ready_gate.is_some(),
            )
            .field(
                "has_committed_head_gate",
                &self.committed_head_gate.is_some(),
            )
            .finish()
    }
}

impl Default for ReplayOrderflowOptions {
    fn default() -> Self {
        Self {
            timing_mode: ReplayTimingMode::Sequential,
            max_gap_ms: REBASED_WALL_1X_MAX_GAP_MS,
            rebased_clock: None,
            deterministic_clock: None,
            version_sync_sink: None,
            shared_head_block: None,
            claim_touch_bindings: None,
            protected_addresses: Vec::new(),
            require_trusted_metadata_for_wave: false,
            stream_filter: None,
            from_block: None,
            to_block: None,
            max_events: None,
            event_overlap_delay_ms: 0,
            wall1x_latest_wins_preemption: true,
            first_block_ready_gate: None,
            committed_head_gate: None,
        }
    }
}

impl ReplayOrderflowOptions {
    pub fn with_version_sync_sink(mut self, sink: Arc<dyn QuoteVersionSyncSink>) -> Self {
        self.version_sync_sink = Some(sink);
        self
    }

    pub fn with_deterministic_clock(mut self, clock: Arc<VirtualClock>) -> Self {
        self.deterministic_clock = Some(clock);
        self
    }

    pub fn with_rebased_clock(mut self, clock: Arc<RebasedWall1xClock>) -> Self {
        self.rebased_clock = Some(clock);
        self
    }

    pub fn with_shared_head_block(mut self, head: Arc<AtomicU64>) -> Self {
        self.shared_head_block = Some(head);
        self
    }

    pub fn with_claim_touch_bindings(mut self, table: Arc<ClaimTouchBindingsTable>) -> Self {
        self.claim_touch_bindings = Some(table);
        self
    }

    pub fn with_first_block_ready_gate(mut self, gate: Arc<Wall1xFirstBlockReadyGate>) -> Self {
        self.first_block_ready_gate = Some(gate);
        self
    }

    pub fn with_committed_head_gate(mut self, gate: Arc<ReplayCommittedHeadGate>) -> Self {
        self.committed_head_gate = Some(gate);
        self
    }
}

/// Telemetry counters for [`ReplayOrderflowFeed`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReplayOrderflowMetrics {
    pub journal_records_read: u64,
    pub state_stream_events_decoded: u64,
    pub public_mempool_events_decoded: u64,
    pub mev_share_events_decoded: u64,
    pub mev_blocker_events_decoded: u64,
    pub servo_events_decoded: u64,
    pub claim_events_decoded: u64,
    pub emitted_events: u64,
    pub coalesced_drops: u64,
    pub preempted_frames: u64,
    pub saw_truncated_tail: bool,
    pub finished: bool,
}

#[derive(Default)]
struct Wall1xDeliveryState {
    /// Per-stream Latest-Wins pending StateStream slot.
    ss_latest_by_stream: BTreeMap<String, OrderflowEvent>,
    /// Active dispatched StateStream cancel token per stream (preempted in `< 1 ms` on newer arrival!).
    ss_active_cancel_by_stream: HashMap<String, Arc<AtomicBool>>,
    /// High-priority non-StateStream events (`MevShare`, `Servo`).
    high_priority_queue: VecDeque<OrderflowEvent>,
    /// Best-effort events (`PublicMempool`, `MevBlocker`, `Claim`).
    best_effort_queue: VecDeque<OrderflowEvent>,
    pacer_done: bool,
}

struct Wall1xShared {
    delivery: Mutex<Wall1xDeliveryState>,
    notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    emitted: AtomicU64,
    coalesced_drops: AtomicU64,
    preempted_frames: AtomicU64,
}

impl Wall1xShared {
    fn deliver_event(&self, mut ev: OrderflowEvent) {
        if self.stopped.load(Ordering::Acquire) {
            return;
        }
        {
            let mut st = lock_ok(&self.delivery);
            if ev.stream_kind == OrderflowStreamKind::StateStream {
                // Wall1xShared manages real-speed preemption & Latest-Wins coalescing directly;
                // detach from `StateStreamIngressSlot`'s internal active token so a newer frame
                // decoded on the pacer thread does NOT pre-cancel `ev` before `deliver_event` runs!
                ev.cancel_token = Arc::new(AtomicBool::new(false));
                let key = normalize_stream_label(&ev.stream_name);
                // Real-speed `< 1 ms` preemption of active in-flight frame for this stream!
                if let Some(active) = st.ss_active_cancel_by_stream.get(&key) {
                    if !active.swap(true, Ordering::AcqRel) {
                        self.preempted_frames.fetch_add(1, Ordering::Relaxed);
                    }
                }
                // Latest-Wins coalescing if previous frame was not yet consumed!
                if let Some(old) = st.ss_latest_by_stream.insert(key, ev) {
                    old.cancel_token.store(true, Ordering::Release);
                    self.coalesced_drops.fetch_add(1, Ordering::Relaxed);
                }
            } else if ev.tier == HotPoolTier::HighPriority {
                st.high_priority_queue.push_back(ev);
            } else {
                st.best_effort_queue.push_back(ev);
            }
        }
        self.notify.notify_one();
    }

    fn try_pop(&self) -> Option<OrderflowEvent> {
        let mut st = lock_ok(&self.delivery);
        // R-29 priority: StateStream Latest-Wins -> HighPriority -> BestEffort.
        if let Some(first_key) = st.ss_latest_by_stream.keys().next().cloned() {
            if let Some(ev) = st.ss_latest_by_stream.remove(&first_key) {
                st.ss_active_cancel_by_stream
                    .insert(first_key, Arc::clone(&ev.cancel_token));
                self.emitted.fetch_add(1, Ordering::Relaxed);
                return Some(ev);
            }
        }
        if let Some(ev) = st.high_priority_queue.pop_front() {
            self.emitted.fetch_add(1, Ordering::Relaxed);
            return Some(ev);
        }
        if let Some(ev) = st.best_effort_queue.pop_front() {
            self.emitted.fetch_add(1, Ordering::Relaxed);
            return Some(ev);
        }
        None
    }

    fn is_drained_and_done(&self) -> bool {
        let st = lock_ok(&self.delivery);
        st.pacer_done
            && st.ss_latest_by_stream.is_empty()
            && st.high_priority_queue.is_empty()
            && st.best_effort_queue.is_empty()
    }

    fn cancel_all(&self) {
        let mut st = lock_ok(&self.delivery);
        for (_, ev) in std::mem::take(&mut st.ss_latest_by_stream) {
            ev.cancel_token.store(true, Ordering::Release);
        }
        for (_, tok) in std::mem::take(&mut st.ss_active_cancel_by_stream) {
            tok.store(true, Ordering::Release);
        }
        while let Some(ev) = st.high_priority_queue.pop_front() {
            ev.cancel_token.store(true, Ordering::Release);
        }
        while let Some(ev) = st.best_effort_queue.pop_front() {
            ev.cancel_token.store(true, Ordering::Release);
        }
        st.pacer_done = true;
    }
}

/// Shared counter block updated by either streaming deterministic decoding or the Wall1x pacer.
#[derive(Default)]
struct ReplayDecodeCounters {
    journal_records_read: AtomicU64,
    state_stream_events_decoded: AtomicU64,
    public_mempool_events_decoded: AtomicU64,
    mev_share_events_decoded: AtomicU64,
    mev_blocker_events_decoded: AtomicU64,
    servo_events_decoded: AtomicU64,
    claim_events_decoded: AtomicU64,
    saw_truncated_tail: AtomicBool,
}

/// Live-decoder pipeline driven by raw `InputJournalRecord`s (NEVER calls `.start()` on any
/// network task; feeds raw wire bytes directly into the exact live decoders!).
struct LiveDecoderPipeline {
    timing_mode: ReplayTimingMode,
    state_stream: StateStreamOrderflowFeed,
    public_mempool: PublicMempoolOrderflowFeed,
    mev_share: MevShareOrderflowFeed,
    mev_share_sse: SseFrameParser,
    mev_blocker: MevBlockerOrderflowFeed,
    mev_blocker_sse: SseFrameParser,
    servo: ServoOrderflowFeed,
    claim: ClaimOrderflowFeed,
    head_tracker: CanonicalHeadTracker,
    head_tracker_epoch: u64,
    head_block: Arc<AtomicU64>,
    stream_filter: Option<String>,
    from_block: Option<u64>,
    to_block: Option<u64>,
    counters: Arc<ReplayDecodeCounters>,
}

impl LiveDecoderPipeline {
    fn new(
        header: &InputJournalHeader,
        options: &ReplayOrderflowOptions,
        clock: Arc<dyn RuntimeClock>,
        counters: Arc<ReplayDecodeCounters>,
    ) -> Result<Self, String> {
        let endpoints: Vec<StateStreamEndpointConfig> = header
            .state_stream_endpoints
            .iter()
            .map(|sc| sc.to_replay_endpoint_config())
            .collect();
        let protected_addresses = if options.protected_addresses.is_empty() {
            header.protected_addresses.clone()
        } else {
            options.protected_addresses.clone()
        };

        let mut ss_cfg = StateStreamFeedConfig {
            endpoints,
            protected_addresses,
            require_trusted_metadata_for_wave: options.require_trusted_metadata_for_wave,
            ..StateStreamFeedConfig::default()
        };
        if let Some(ref sink) = options.version_sync_sink {
            ss_cfg = ss_cfg.with_version_sync_sink(Arc::clone(sink));
        }
        let state_stream = StateStreamOrderflowFeed::new(ss_cfg, Arc::clone(&clock))?;
        let public_mempool = PublicMempoolOrderflowFeed::new(
            PublicMempoolFeedConfig {
                ws_url: String::new(),
                el_rpc_url: None,
                // Replay must never shed mempool records because of live semaphore contention.
                admission: mev_contracts::HotPoolAdmissionConfig {
                    best_effort_max_in_flight: 64,
                    drop_best_effort_when_high_priority_active: false,
                },
                high_watermark: 4_096,
                ..PublicMempoolFeedConfig::default()
            },
            Arc::clone(&clock),
        )?;

        let mev_share = MevShareOrderflowFeed::new(
            MevShareFeedConfig {
                high_watermark: 4_096,
                ..MevShareFeedConfig::default()
            },
            Arc::clone(&clock),
        )?;

        let mev_blocker = MevBlockerOrderflowFeed::new(
            MevBlockerFeedConfig {
                high_watermark: 4_096,
                ..MevBlockerFeedConfig::default()
            },
            Arc::clone(&clock),
        )?;

        let head_block = options
            .shared_head_block
            .clone()
            .unwrap_or_else(|| Arc::new(AtomicU64::new(0)));

        let servo = ServoOrderflowFeed::new(
            ServoFeedConfig {
                fallback_head_block: Some(Arc::clone(&head_block)),
                high_watermark: 4_096,
                ..ServoFeedConfig::default()
            },
            Arc::clone(&clock),
        )?;

        let claim = if let Some(ref table) = options.claim_touch_bindings {
            ClaimOrderflowFeed::from_claim_touch_bindings(
                table,
                ClaimFeedConfig {
                    ws_url: None,
                    high_watermark: 4_096,
                    ..ClaimFeedConfig::default()
                },
                Arc::clone(&clock),
            )
        } else {
            ClaimOrderflowFeed::new(
                ClaimFeedConfig {
                    ws_url: None,
                    high_watermark: 4_096,
                    ..ClaimFeedConfig::default()
                },
                Arc::clone(&clock),
            )
        };

        Ok(Self {
            timing_mode: options.timing_mode,
            state_stream,
            public_mempool,
            mev_share,
            mev_share_sse: SseFrameParser::new(),
            mev_blocker,
            mev_blocker_sse: SseFrameParser::new(),
            servo,
            claim,
            head_tracker: CanonicalHeadTracker::new(),
            head_tracker_epoch: 0,
            head_block,
            stream_filter: options.stream_filter.as_deref().map(normalize_stream_label),
            from_block: options.from_block,
            to_block: options.to_block,
            counters,
        })
    }

    /// Keeps decoded event fields 100% identical to Live (ZERO mutation of `target_block` or
    /// payload fields). In non-`Wall1x` sequential mode, detaches `StateStream` `cancel_token`
    /// from `StateStreamIngressSlot`'s internal active token so decoding frame `seq+1` never
    /// pre-cancels an unconsumed frame `seq`.
    fn normalize_decoded_event(&self, mut ev: OrderflowEvent) -> OrderflowEvent {
        if self.timing_mode != ReplayTimingMode::Wall1x
            && ev.stream_kind == OrderflowStreamKind::StateStream
        {
            ev.cancel_token = Arc::new(AtomicBool::new(false));
        }
        ev
    }

    /// Pure read-only check: returns `Some(block_number)` iff `rec` is a canonical `HeadArrival`
    /// that `CanonicalHeadTracker` will accept (emitting `NewHead` or `Reorg`), without mutating
    /// any decoder or tracker state.
    fn canonical_head_arrival_block(&self, rec: &InputJournalRecord) -> Option<u64> {
        if rec.source != InputJournalSource::BlockHeadArrival {
            return None;
        }
        let InputJournalRecordKind::HeadArrival {
            block_number,
            block_hash,
            parent_hash,
            timestamp,
        } = rec.kind
        else {
            return None;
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
        match self.head_tracker.classify(&synthetic_summary) {
            HeadClassification::Duplicate | HeadClassification::StaleLowerHeight => None,
            HeadClassification::NewHead
            | HeadClassification::SameHeightReorg { .. }
            | HeadClassification::ForkReorg { .. } => Some(block_number),
        }
    }

    fn passes_filters(&self, ev: &OrderflowEvent) -> bool {
        if let Some(ref f) = self.stream_filter {
            if normalize_stream_label(&ev.stream_name) != *f {
                return false;
            }
        }
        if let Some(min_b) = self.from_block {
            if ev.target_block.is_some_and(|tb| tb < min_b) {
                return false;
            }
        }
        if let Some(max_b) = self.to_block {
            if ev.target_block.is_some_and(|tb| tb > max_b) {
                return false;
            }
        }
        true
    }

    /// Feeds one raw `InputJournalRecord` into the exact matching live decoder and returns
    /// every `OrderflowEvent` produced by that record.
    fn decode_record(&mut self, rec: &InputJournalRecord, out: &mut VecDeque<OrderflowEvent>) {
        self.counters
            .journal_records_read
            .fetch_add(1, Ordering::Relaxed);
        let wall_ms = rec.wall_ms;

        match &rec.source {
            InputJournalSource::StateStream(stream_name) => match &rec.kind {
                InputJournalRecordKind::Connect => {
                    let _ = self.state_stream.on_stream_connect(stream_name, wall_ms);
                }
                InputJournalRecordKind::Disconnect => {
                    let _ = self.state_stream.on_stream_disconnect(stream_name, wall_ms);
                }
                InputJournalRecordKind::WsText | InputJournalRecordKind::WsBinary => {
                    if let Ok(raw_text) = std::str::from_utf8(&rec.payload) {
                        if let Ok(StateStreamIngestOutcome::Queued { .. }) = self
                            .state_stream
                            .ingest_raw_payload(stream_name, raw_text, wall_ms)
                        {
                            while let Some(ev) = self.state_stream.try_pop_event() {
                                let ev = self.normalize_decoded_event(ev);
                                if self.passes_filters(&ev) {
                                    self.counters
                                        .state_stream_events_decoded
                                        .fetch_add(1, Ordering::Relaxed);
                                    out.push_back(ev);
                                }
                            }
                        }
                    }
                }
                _ => {}
            },
            InputJournalSource::PublicMempool => match &rec.kind {
                InputJournalRecordKind::Connect => {
                    let _ = self.public_mempool.on_connect();
                }
                InputJournalRecordKind::Disconnect => {
                    self.public_mempool.on_disconnect();
                }
                InputJournalRecordKind::WsText | InputJournalRecordKind::WsBinary => {
                    if let Ok(raw_text) = std::str::from_utf8(&rec.payload) {
                        let _ = self.public_mempool.ingest_raw_ws_text(raw_text, wall_ms);
                        while let Some(ev) = self.public_mempool.try_pop_event() {
                            let ev = self.normalize_decoded_event(ev);
                            if self.passes_filters(&ev) {
                                self.counters
                                    .public_mempool_events_decoded
                                    .fetch_add(1, Ordering::Relaxed);
                                out.push_back(ev);
                            }
                        }
                    }
                }
                InputJournalRecordKind::RpcTxByHashJson => {
                    if let Ok(raw_text) = std::str::from_utf8(&rec.payload) {
                        let _ = self
                            .public_mempool
                            .ingest_raw_tx_rpc_response(raw_text, wall_ms);
                        while let Some(ev) = self.public_mempool.try_pop_event() {
                            let ev = self.normalize_decoded_event(ev);
                            if self.passes_filters(&ev) {
                                self.counters
                                    .public_mempool_events_decoded
                                    .fetch_add(1, Ordering::Relaxed);
                                out.push_back(ev);
                            }
                        }
                    }
                }
                _ => {}
            },
            InputJournalSource::MevShare => match &rec.kind {
                InputJournalRecordKind::Connect => {
                    let _ = self.mev_share.on_connect();
                    self.mev_share_sse = SseFrameParser::new();
                }
                InputJournalRecordKind::Disconnect => {
                    self.mev_share.on_disconnect();
                    self.mev_share_sse = SseFrameParser::new();
                }
                InputJournalRecordKind::SseChunk => {
                    let _ = self.mev_share.ingest_raw_sse_chunk(
                        &mut self.mev_share_sse,
                        &rec.payload,
                        wall_ms,
                    );
                    while let Some(ev) = self.mev_share.try_pop_event() {
                        let ev = self.normalize_decoded_event(ev);
                        if self.passes_filters(&ev) {
                            self.counters
                                .mev_share_events_decoded
                                .fetch_add(1, Ordering::Relaxed);
                            out.push_back(ev);
                        }
                    }
                }
                InputJournalRecordKind::WsText => {
                    if let Ok(raw_text) = std::str::from_utf8(&rec.payload) {
                        let _ = self.mev_share.ingest_raw_sse_data(raw_text, wall_ms);
                        while let Some(ev) = self.mev_share.try_pop_event() {
                            let ev = self.normalize_decoded_event(ev);
                            if self.passes_filters(&ev) {
                                self.counters
                                    .mev_share_events_decoded
                                    .fetch_add(1, Ordering::Relaxed);
                                out.push_back(ev);
                            }
                        }
                    }
                }
                _ => {}
            },
            InputJournalSource::MevBlocker => match &rec.kind {
                InputJournalRecordKind::Connect => {
                    let _ = self.mev_blocker.on_connect();
                    self.mev_blocker_sse = SseFrameParser::new();
                }
                InputJournalRecordKind::Disconnect => {
                    self.mev_blocker.on_disconnect();
                    self.mev_blocker_sse = SseFrameParser::new();
                }
                InputJournalRecordKind::WsText | InputJournalRecordKind::WsBinary => {
                    if let Ok(raw_text) = std::str::from_utf8(&rec.payload) {
                        let _ = self.mev_blocker.ingest_raw_ws_text(raw_text, wall_ms);
                        while let Some(ev) = self.mev_blocker.try_pop_event() {
                            let ev = self.normalize_decoded_event(ev);
                            if self.passes_filters(&ev) {
                                self.counters
                                    .mev_blocker_events_decoded
                                    .fetch_add(1, Ordering::Relaxed);
                                out.push_back(ev);
                            }
                        }
                    }
                }
                InputJournalRecordKind::SseChunk => {
                    let _ = self.mev_blocker.ingest_raw_sse_chunk(
                        &mut self.mev_blocker_sse,
                        &rec.payload,
                        wall_ms,
                    );
                    while let Some(ev) = self.mev_blocker.try_pop_event() {
                        let ev = self.normalize_decoded_event(ev);
                        if self.passes_filters(&ev) {
                            self.counters
                                .mev_blocker_events_decoded
                                .fetch_add(1, Ordering::Relaxed);
                            out.push_back(ev);
                        }
                    }
                }
                _ => {}
            },
            InputJournalSource::Servo => match &rec.kind {
                InputJournalRecordKind::Connect => {
                    let _ = self.servo.on_connect();
                }
                InputJournalRecordKind::Disconnect => {
                    self.servo.on_disconnect();
                }
                InputJournalRecordKind::WsText | InputJournalRecordKind::WsBinary => {
                    if let Ok(raw_text) = std::str::from_utf8(&rec.payload) {
                        let _ = self.servo.ingest_raw_ws_text(raw_text, wall_ms);
                        while let Some(ev) = self.servo.try_pop_event() {
                            let ev = self.normalize_decoded_event(ev);
                            if self.passes_filters(&ev) {
                                self.counters
                                    .servo_events_decoded
                                    .fetch_add(1, Ordering::Relaxed);
                                out.push_back(ev);
                            }
                        }
                    }
                }
                _ => {}
            },
            InputJournalSource::Claim => match &rec.kind {
                InputJournalRecordKind::Connect => {
                    let _ = self.claim.on_connect();
                }
                InputJournalRecordKind::Disconnect => {
                    self.claim.on_disconnect();
                }
                InputJournalRecordKind::WsText | InputJournalRecordKind::WsBinary => {
                    if let Ok(raw_text) = std::str::from_utf8(&rec.payload) {
                        let _ = self.claim.ingest_raw_ws_text(raw_text, wall_ms);
                        while let Some(ev) = self.claim.try_pop_event() {
                            let ev = self.normalize_decoded_event(ev);
                            if self.passes_filters(&ev) {
                                self.counters
                                    .claim_events_decoded
                                    .fetch_add(1, Ordering::Relaxed);
                                out.push_back(ev);
                            }
                        }
                    }
                }
                _ => {}
            },
            InputJournalSource::BlockHeadArrival => {
                if let InputJournalRecordKind::HeadArrival {
                    block_number,
                    block_hash,
                    parent_hash,
                    timestamp,
                } = rec.kind
                {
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
                    let mut next_ep = self.head_tracker_epoch;
                    let decision = self.head_tracker.ingest(
                        synthetic_summary,
                        BlockFeedSource::ReplayDisk,
                        wall_ms,
                        || {
                            next_ep = next_ep.saturating_add(1);
                            next_ep
                        },
                    );
                    self.head_tracker_epoch = next_ep;
                    if matches!(decision, HeadIngestDecision::Emit(_)) {
                        self.head_block.store(block_number, Ordering::Release);
                        let _ = self.state_stream.on_new_head_at_ms(
                            block_number,
                            block_hash,
                            0,
                            0,
                            wall_ms,
                        );
                    }
                }
            }
            InputJournalSource::BlockFeedNewHeads | InputJournalSource::BlockFeedBeaconSse => {}
        }
    }
}

/// Event paired with optional `mono_ns` for high-resolution Wall1x pacing.
struct QueuedReplayItem {
    mono_ns: Option<u64>,
    wall_ms: u64,
    event: OrderflowEvent,
}

enum ReplayBackend {
    /// Streaming single-pipeline `InputJournalReader` -> live decoders (zero full-file RAM buffer).
    JournalStream {
        reader: Box<InputJournalReader<File>>,
        pipeline: Box<LiveDecoderPipeline>,
        buffered: VecDeque<QueuedReplayItem>,
        /// Unconsumed canonical `HeadArrival(block_number)` paused waiting for
        /// `ReplayCommittedHeadGate::wait_for_head(block_number)` (100% cancel-safe).
        pending_gated_head: Option<(u64, InputJournalRecord)>,
        eof: bool,
    },
    /// Static in-memory events (for unit tests).
    StaticEvents {
        events: VecDeque<QueuedReplayItem>,
    },
    /// Consumed by background Wall1x pacer task.
    PacedInBackground,
}

enum NextBufferState {
    Ready(Option<u64>, u64),
    WaitCommittedHead(u64),
    Eof,
}

/// Single-pipeline replay `OrderflowFeed` reading raw bytes from `InputJournalReader` and decoding
/// through the exact live decoders (`StateStreamOrderflowFeed`, `PublicMempoolOrderflowFeed`,
/// `MevShareOrderflowFeed`, `MevBlockerOrderflowFeed`, `ServoOrderflowFeed`, `ClaimOrderflowFeed`).
pub struct ReplayOrderflowFeed {
    journal_path: Option<PathBuf>,
    header: Option<InputJournalHeader>,
    timing_mode: ReplayTimingMode,
    max_gap_ms: u64,
    max_events: Option<usize>,
    event_overlap_delay_ms: u64,
    wall1x_latest_wins_preemption: bool,
    rebased_clock: Arc<RebasedWall1xClock>,
    deterministic_clock: Option<Arc<VirtualClock>>,
    first_block_ready_gate: Option<Arc<Wall1xFirstBlockReadyGate>>,
    committed_head_gate: Option<Arc<ReplayCommittedHeadGate>>,
    first_journal_block: Option<u64>,
    first_journal_block_anchor: Option<(u64, u64)>,
    first_block_committed_waited: bool,
    subscribed: Vec<OrderflowStreamKind>,
    backend: ReplayBackend,
    decode_counters: Arc<ReplayDecodeCounters>,
    emitted_seq_overlap: AtomicU64,
    last_emitted_event: bool,
    non_preempt_pacer: Wall1xAnchorPacer,
    stopped: Arc<AtomicBool>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    wall1x_shared: Arc<Wall1xShared>,
    pacer_task: Option<JoinHandle<()>>,
    pacer_started: bool,
    finished: bool,
}

/// Alias emphasizing the single raw-wire `InputJournal` -> live-decoder replay pipeline.
pub type InputJournalOrderflowFeed = ReplayOrderflowFeed;

impl ReplayOrderflowFeed {
    /// Opens an `input-journal.zst` file and wires the live decoders (including optional
    /// `GuardedOverlayQuoteVersionSyncSink` and shared deterministic `VirtualClock`).
    pub fn from_input_journal(
        journal_path: impl AsRef<Path>,
        options: ReplayOrderflowOptions,
    ) -> Result<Self, String> {
        let path_buf = journal_path.as_ref().to_path_buf();
        let peek = InputJournalReader::peek_metadata(&path_buf)?;
        let reader = InputJournalReader::open(&path_buf)?;
        let header = reader.header().clone();

        let max_gap_ms = if options.max_gap_ms == 0 {
            REBASED_WALL_1X_MAX_GAP_MS
        } else {
            options.max_gap_ms
        };
        let rebased_clock = options
            .rebased_clock
            .clone()
            .unwrap_or_else(|| Arc::new(RebasedWall1xClock::new(peek.start_wall_ms, max_gap_ms)));

        let decoder_clock: Arc<dyn RuntimeClock> = match options.timing_mode {
            ReplayTimingMode::Wall1x => Arc::clone(&rebased_clock) as Arc<dyn RuntimeClock>,
            ReplayTimingMode::Sequential | ReplayTimingMode::EventOverlap => options
                .deterministic_clock
                .clone()
                .map(|c| c as Arc<dyn RuntimeClock>)
                .unwrap_or_else(|| Arc::new(VirtualClock::new(peek.start_wall_ms))),
        };

        let decode_counters = Arc::new(ReplayDecodeCounters::default());
        let pipeline = LiveDecoderPipeline::new(
            &header,
            &options,
            decoder_clock,
            Arc::clone(&decode_counters),
        )?;

        let subscribed = vec![
            OrderflowStreamKind::StateStream,
            OrderflowStreamKind::PublicMempool,
            OrderflowStreamKind::MevBlocker,
            OrderflowStreamKind::Servo,
            OrderflowStreamKind::MevShare,
            OrderflowStreamKind::Claim,
        ];

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let stopped = Arc::new(AtomicBool::new(false));
        let wall1x_shared = Arc::new(Wall1xShared {
            delivery: Mutex::new(Wall1xDeliveryState::default()),
            notify: Arc::new(Notify::new()),
            stopped: Arc::clone(&stopped),
            emitted: AtomicU64::new(0),
            coalesced_drops: AtomicU64::new(0),
            preempted_frames: AtomicU64::new(0),
        });

        Ok(Self {
            journal_path: Some(path_buf),
            header: Some(header),
            timing_mode: options.timing_mode,
            max_gap_ms,
            max_events: options.max_events,
            event_overlap_delay_ms: options.event_overlap_delay_ms,
            wall1x_latest_wins_preemption: options.wall1x_latest_wins_preemption,
            rebased_clock,
            deterministic_clock: options.deterministic_clock,
            first_block_ready_gate: options.first_block_ready_gate,
            committed_head_gate: options.committed_head_gate,
            first_journal_block: peek.first_block.as_ref().map(|b| b.block_number),
            first_journal_block_anchor: peek
                .first_block
                .as_ref()
                .map(|b| (b.arrival_mono_ns, b.arrival_wall_ms)),
            first_block_committed_waited: false,
            subscribed,
            backend: ReplayBackend::JournalStream {
                reader: Box::new(reader),
                pipeline: Box::new(pipeline),
                buffered: VecDeque::new(),
                pending_gated_head: None,
                eof: false,
            },
            decode_counters,
            emitted_seq_overlap: AtomicU64::new(0),
            last_emitted_event: false,
            non_preempt_pacer: Wall1xAnchorPacer::new(max_gap_ms),
            stopped,
            shutdown_tx,
            shutdown_rx,
            wall1x_shared,
            pacer_task: None,
            pacer_started: false,
            finished: false,
        })
    }

    /// Constructs a [`ReplayOrderflowFeed`] directly from pre-built events (unit tests only).
    pub fn from_events(events: Vec<OrderflowEvent>, options: ReplayOrderflowOptions) -> Self {
        let mut streams_set = BTreeSet::new();
        for ev in &events {
            streams_set.insert(ev.stream_kind);
        }
        if streams_set.is_empty() {
            streams_set.insert(OrderflowStreamKind::StateStream);
        }
        let max_gap_ms = if options.max_gap_ms == 0 {
            REBASED_WALL_1X_MAX_GAP_MS
        } else {
            options.max_gap_ms
        };
        let first_ts = events.first().map_or(0, |e| e.received_at_ms);
        let rebased_clock = options
            .rebased_clock
            .unwrap_or_else(|| Arc::new(RebasedWall1xClock::new(first_ts, max_gap_ms)));
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let stopped = Arc::new(AtomicBool::new(false));
        let wall1x_shared = Arc::new(Wall1xShared {
            delivery: Mutex::new(Wall1xDeliveryState::default()),
            notify: Arc::new(Notify::new()),
            stopped: Arc::clone(&stopped),
            emitted: AtomicU64::new(0),
            coalesced_drops: AtomicU64::new(0),
            preempted_frames: AtomicU64::new(0),
        });
        let queued: VecDeque<QueuedReplayItem> = events
            .into_iter()
            .map(|ev| QueuedReplayItem {
                mono_ns: None,
                wall_ms: ev.received_at_ms,
                event: ev,
            })
            .collect();

        Self {
            journal_path: None,
            header: None,
            timing_mode: options.timing_mode,
            max_gap_ms,
            max_events: options.max_events,
            event_overlap_delay_ms: options.event_overlap_delay_ms,
            wall1x_latest_wins_preemption: options.wall1x_latest_wins_preemption,
            rebased_clock,
            deterministic_clock: options.deterministic_clock,
            first_block_ready_gate: options.first_block_ready_gate,
            committed_head_gate: options.committed_head_gate,
            first_journal_block: None,
            first_journal_block_anchor: None,
            first_block_committed_waited: false,
            subscribed: streams_set.into_iter().collect(),
            backend: ReplayBackend::StaticEvents { events: queued },
            decode_counters: Arc::new(ReplayDecodeCounters::default()),
            emitted_seq_overlap: AtomicU64::new(0),
            last_emitted_event: false,
            non_preempt_pacer: Wall1xAnchorPacer::new(max_gap_ms),
            stopped,
            shutdown_tx,
            shutdown_rx,
            wall1x_shared,
            pacer_task: None,
            pacer_started: false,
            finished: false,
        }
    }

    /// Attaches a cancel-safe [`Wall1xFirstBlockReadyGate`] shared with [`crate::block_feed::ReplayBlockFeed`]
    /// so `Wall1x` orderflow waits for Block 1 readiness before anchoring its drift-free timeline.
    pub fn with_first_block_ready_gate(mut self, gate: Arc<Wall1xFirstBlockReadyGate>) -> Self {
        self.first_block_ready_gate = Some(gate);
        self
    }

    /// Attaches a cancel-safe [`ReplayCommittedHeadGate`] shared with `ProductionBlockPricer`
    /// and `ReplayBlockFeed` for deterministic block-boundary pacing.
    pub fn with_committed_head_gate(mut self, gate: Arc<ReplayCommittedHeadGate>) -> Self {
        self.committed_head_gate = Some(gate);
        self
    }

    pub fn journal_path(&self) -> Option<&Path> {
        self.journal_path.as_deref()
    }

    pub fn journal_header(&self) -> Option<&InputJournalHeader> {
        self.header.as_ref()
    }

    pub fn rebased_clock(&self) -> Arc<RebasedWall1xClock> {
        Arc::clone(&self.rebased_clock)
    }

    pub fn timing_mode(&self) -> ReplayTimingMode {
        self.timing_mode
    }

    pub fn metrics(&self) -> ReplayOrderflowMetrics {
        let emitted =
            if self.timing_mode == ReplayTimingMode::Wall1x && self.wall1x_latest_wins_preemption {
                self.wall1x_shared.emitted.load(Ordering::Relaxed)
            } else {
                self.emitted_seq_overlap.load(Ordering::Relaxed)
            };
        ReplayOrderflowMetrics {
            journal_records_read: self
                .decode_counters
                .journal_records_read
                .load(Ordering::Relaxed),
            state_stream_events_decoded: self
                .decode_counters
                .state_stream_events_decoded
                .load(Ordering::Relaxed),
            public_mempool_events_decoded: self
                .decode_counters
                .public_mempool_events_decoded
                .load(Ordering::Relaxed),
            mev_share_events_decoded: self
                .decode_counters
                .mev_share_events_decoded
                .load(Ordering::Relaxed),
            mev_blocker_events_decoded: self
                .decode_counters
                .mev_blocker_events_decoded
                .load(Ordering::Relaxed),
            servo_events_decoded: self
                .decode_counters
                .servo_events_decoded
                .load(Ordering::Relaxed),
            claim_events_decoded: self
                .decode_counters
                .claim_events_decoded
                .load(Ordering::Relaxed),
            emitted_events: emitted,
            coalesced_drops: self.wall1x_shared.coalesced_drops.load(Ordering::Relaxed),
            preempted_frames: self.wall1x_shared.preempted_frames.load(Ordering::Relaxed),
            saw_truncated_tail: self
                .decode_counters
                .saw_truncated_tail
                .load(Ordering::Acquire),
            finished: self.finished,
        }
    }

    /// Pulls records from `InputJournalReader` until at least one decoded `OrderflowEvent`
    /// is buffered, a gated canonical `HeadArrival(H)` is encountered (when `committed_head_gate`
    /// is attached in non-`Wall1x` mode), or EOF is reached.
    ///
    /// When paused on `HeadArrival(H)`, `rec` is stored in `pending_gated_head` BEFORE advancing
    /// `VirtualClock` or mutating live decoders so cancellation is 100% lossless.
    fn ensure_next_buffered(&mut self) -> NextBufferState {
        if let Some(cap) = self.max_events {
            if self.emitted_seq_overlap.load(Ordering::Relaxed) as usize >= cap {
                return NextBufferState::Eof;
            }
        }
        let gate_ref = (self.timing_mode != ReplayTimingMode::Wall1x)
            .then_some(self.committed_head_gate.as_deref())
            .flatten();

        match &mut self.backend {
            ReplayBackend::StaticEvents { events } => match events.front() {
                Some(it) => NextBufferState::Ready(it.mono_ns, it.wall_ms),
                None => NextBufferState::Eof,
            },
            ReplayBackend::PacedInBackground => NextBufferState::Eof,
            ReplayBackend::JournalStream {
                reader,
                pipeline,
                buffered,
                pending_gated_head,
                eof,
            } => {
                if let Some(it) = buffered.front() {
                    return NextBufferState::Ready(it.mono_ns, it.wall_ms);
                }

                let mut decoded_scratch = VecDeque::new();
                while buffered.is_empty() {
                    if let Some((target_block, _)) = pending_gated_head.as_ref() {
                        let target_block = *target_block;
                        if let Some(gate) = gate_ref {
                            if gate.committed_head() < target_block {
                                return NextBufferState::WaitCommittedHead(target_block);
                            }
                        }
                        if let Some((_, rec)) = pending_gated_head.take() {
                            if self.timing_mode != ReplayTimingMode::Wall1x {
                                if let Some(ref vclock) = self.deterministic_clock {
                                    vclock.advance_to_ms(rec.wall_ms);
                                }
                            }
                            pipeline.decode_record(&rec, &mut decoded_scratch);
                            while let Some(ev) = decoded_scratch.pop_front() {
                                buffered.push_back(QueuedReplayItem {
                                    mono_ns: Some(rec.mono_ns),
                                    wall_ms: rec.wall_ms,
                                    event: ev,
                                });
                            }
                            continue;
                        }
                    }

                    if *eof {
                        break;
                    }
                    match reader.next_record() {
                        Ok(Some(rec)) => {
                            if let Some(gate) = gate_ref {
                                if let Some(target_block) =
                                    pipeline.canonical_head_arrival_block(&rec)
                                {
                                    if gate.committed_head() < target_block {
                                        *pending_gated_head = Some((target_block, rec));
                                        return NextBufferState::WaitCommittedHead(target_block);
                                    }
                                }
                            }
                            if self.timing_mode != ReplayTimingMode::Wall1x {
                                if let Some(ref vclock) = self.deterministic_clock {
                                    vclock.advance_to_ms(rec.wall_ms);
                                }
                            }
                            pipeline.decode_record(&rec, &mut decoded_scratch);
                            while let Some(ev) = decoded_scratch.pop_front() {
                                buffered.push_back(QueuedReplayItem {
                                    mono_ns: Some(rec.mono_ns),
                                    wall_ms: rec.wall_ms,
                                    event: ev,
                                });
                            }
                        }
                        Ok(None) | Err(_) => {
                            *eof = true;
                            if reader.saw_truncated_tail() {
                                self.decode_counters
                                    .saw_truncated_tail
                                    .store(true, Ordering::Release);
                            }
                        }
                    }
                }
                match buffered.front() {
                    Some(it) => NextBufferState::Ready(it.mono_ns, it.wall_ms),
                    None => NextBufferState::Eof,
                }
            }
        }
    }

    fn pop_buffered(&mut self) -> Option<QueuedReplayItem> {
        match &mut self.backend {
            ReplayBackend::StaticEvents { events } => events.pop_front(),
            ReplayBackend::JournalStream { buffered, .. } => buffered.pop_front(),
            ReplayBackend::PacedInBackground => None,
        }
    }

    fn ensure_wall1x_pacer_started(&mut self) {
        if self.pacer_started || self.stopped.load(Ordering::Acquire) {
            return;
        }
        self.pacer_started = true;
        let backend = std::mem::replace(&mut self.backend, ReplayBackend::PacedInBackground);
        let shared = Arc::clone(&self.wall1x_shared);
        let clock = Arc::clone(&self.rebased_clock);
        let max_gap_ms = self.max_gap_ms;
        let max_events = self.max_events;
        let decode_counters = Arc::clone(&self.decode_counters);
        let first_block_ready_gate = self.first_block_ready_gate.clone();
        let first_journal_block_anchor = self.first_journal_block_anchor;
        let mut shutdown_rx = self.shutdown_rx.clone();

        self.pacer_task = Some(tokio::spawn(async move {
            let mut delivered = 0usize;
            let mut pacer = Wall1xAnchorPacer::new(max_gap_ms);

            // Wait for Block 1 readiness before anchoring the Wall1x orderflow timeline so
            // multi-second first-block cutover warmup never shifts orderflow ahead of Block 1 -> Block 2!
            if let Some(ref gate) = first_block_ready_gate {
                if wait_gate_or_shutdown(gate, &mut shutdown_rx).await {
                    let mut st = lock_ok(&shared.delivery);
                    st.pacer_done = true;
                    drop(st);
                    shared.notify.notify_waiters();
                    return;
                }
                if let (Some(ready_inst), Some((b1_mono_ns, b1_wall_ms))) =
                    (gate.ready_instant(), first_journal_block_anchor)
                {
                    // Lock Wall1xAnchorPacer to the EXACT SAME `(ready_instant, first_block_mono_ns,
                    // first_block_wall_ms)` origin as `ReplayBlockFeed` so blocks and orderflow stay
                    // exact-millisecond phase-locked across the entire replay!
                    pacer.seed_anchor(&clock, ready_inst, Some(b1_mono_ns), b1_wall_ms);
                }
            }

            match backend {
                ReplayBackend::StaticEvents { events } => {
                    for item in events {
                        if max_events.is_some_and(|m| delivered >= m)
                            || *shutdown_rx.borrow()
                            || shared.stopped.load(Ordering::Acquire)
                        {
                            break;
                        }
                        if pacer
                            .pace_until(&clock, item.mono_ns, item.wall_ms, &mut shutdown_rx)
                            .await
                        {
                            break;
                        }
                        if *shutdown_rx.borrow() || shared.stopped.load(Ordering::Acquire) {
                            break;
                        }
                        shared.deliver_event(item.event);
                        delivered += 1;
                    }
                }
                ReplayBackend::JournalStream {
                    mut reader,
                    mut pipeline,
                    buffered,
                    pending_gated_head: _,
                    mut eof,
                } => {
                    let mut pending = buffered;
                    let mut decoded_scratch = VecDeque::new();
                    loop {
                        if max_events.is_some_and(|m| delivered >= m)
                            || *shutdown_rx.borrow()
                            || shared.stopped.load(Ordering::Acquire)
                        {
                            break;
                        }
                        if let Some(item) = pending.pop_front() {
                            if pacer
                                .pace_until(&clock, item.mono_ns, item.wall_ms, &mut shutdown_rx)
                                .await
                            {
                                break;
                            }
                            if *shutdown_rx.borrow() || shared.stopped.load(Ordering::Acquire) {
                                break;
                            }
                            shared.deliver_event(item.event);
                            delivered += 1;
                            continue;
                        }
                        if eof {
                            break;
                        }
                        match reader.next_record() {
                            Ok(Some(rec)) => {
                                // Pace by drift-free monotonic anchor BEFORE running live decoders
                                // (including Connect/Disconnect/HeadArrival lifecycle events!).
                                if pacer
                                    .pace_until(
                                        &clock,
                                        Some(rec.mono_ns),
                                        rec.wall_ms,
                                        &mut shutdown_rx,
                                    )
                                    .await
                                {
                                    break;
                                }
                                if *shutdown_rx.borrow() || shared.stopped.load(Ordering::Acquire) {
                                    break;
                                }
                                pipeline.decode_record(&rec, &mut decoded_scratch);
                                while let Some(ev) = decoded_scratch.pop_front() {
                                    if max_events.is_some_and(|m| delivered >= m) {
                                        break;
                                    }
                                    shared.deliver_event(ev);
                                    delivered += 1;
                                }
                            }
                            Ok(None) | Err(_) => {
                                eof = true;
                                if reader.saw_truncated_tail() {
                                    decode_counters
                                        .saw_truncated_tail
                                        .store(true, Ordering::Release);
                                }
                            }
                        }
                    }
                }
                ReplayBackend::PacedInBackground => {}
            }

            {
                let mut st = lock_ok(&shared.delivery);
                st.pacer_done = true;
            }
            shared.notify.notify_waiters();
        }));
    }
}

/// Drift-free `Wall1x` pacer anchored to a single `(anchor_instant, anchor_mono_ns, anchor_wall_ms)`
/// tuple and sleeping via `tokio::time::sleep_until(...)`.
///
/// Re-anchors ONLY on the first record or when an individual inter-record gap exceeds `max_gap_ms`
/// (never calling `compute_sleep_and_rebase` ahead of sleeping!), preventing cumulative +1-2 ms
/// per-record drift across thousands of journal records.
struct Wall1xAnchorPacer {
    max_gap_ms: u64,
    anchor: Option<(tokio::time::Instant, Option<u64>, u64)>,
    prev_mono_ns: Option<u64>,
    prev_wall_ms: Option<u64>,
}

impl Wall1xAnchorPacer {
    fn new(max_gap_ms: u64) -> Self {
        Self {
            max_gap_ms: if max_gap_ms == 0 {
                REBASED_WALL_1X_MAX_GAP_MS
            } else {
                max_gap_ms
            },
            anchor: None,
            prev_mono_ns: None,
            prev_wall_ms: None,
        }
    }

    /// Pre-seeds the drift-free anchor to a shared `(ready_instant, anchor_mono_ns, anchor_wall_ms)`
    /// origin (matching `ReplayBlockFeed`'s Block 1 readiness anchor) and rebases `RebasedWall1xClock`
    /// once to `anchor_wall_ms`.
    fn seed_anchor(
        &mut self,
        clock: &RebasedWall1xClock,
        anchor_inst: tokio::time::Instant,
        anchor_mono_ns: Option<u64>,
        anchor_wall_ms: u64,
    ) {
        self.anchor = Some((anchor_inst, anchor_mono_ns, anchor_wall_ms));
        self.prev_mono_ns = anchor_mono_ns;
        self.prev_wall_ms = Some(anchor_wall_ms);
        clock.rebase_now(anchor_wall_ms);
    }

    /// Computes the exact sleep deadline without mutating the anchor until the sleep finishes
    /// (so a cancelled `next_event` future never shifts the anchor prematurely).
    fn compute_step(
        &self,
        curr_mono_ns: Option<u64>,
        curr_wall_ms: u64,
    ) -> (Option<tokio::time::Instant>, bool) {
        let Some((anchor_inst, anchor_mono_ns, anchor_wall_ms)) = self.anchor else {
            return (None, true);
        };

        let max_gap_ns = u128::from(self.max_gap_ms) * 1_000_000;
        let step_gap_ns: Option<u128> = match (self.prev_mono_ns, curr_mono_ns) {
            (Some(p), Some(c)) if c >= p => Some(u128::from(c - p)),
            (Some(_), Some(_)) => Some(0),
            _ => self
                .prev_wall_ms
                .map(|p| u128::from(curr_wall_ms.saturating_sub(p)) * 1_000_000),
        };

        if let Some(gap_ns) = step_gap_ns {
            if gap_ns > max_gap_ns {
                let target = tokio::time::Instant::now() + Duration::from_millis(self.max_gap_ms);
                return (Some(target), true);
            }
        }

        let offset = match (anchor_mono_ns, curr_mono_ns) {
            (Some(a_ns), Some(c_ns)) if c_ns >= a_ns => Duration::from_nanos(c_ns - a_ns),
            (Some(_), Some(_)) => Duration::ZERO,
            _ => Duration::from_millis(curr_wall_ms.saturating_sub(anchor_wall_ms)),
        };
        let target = anchor_inst + offset;
        let now = tokio::time::Instant::now();
        if target > now {
            (Some(target), false)
        } else {
            (None, false)
        }
    }

    fn commit_step(
        &mut self,
        clock: &RebasedWall1xClock,
        curr_mono_ns: Option<u64>,
        curr_wall_ms: u64,
        reanchor: bool,
    ) {
        if reanchor {
            let now_inst = tokio::time::Instant::now();
            self.anchor = Some((now_inst, curr_mono_ns, curr_wall_ms));
            clock.rebase_now(curr_wall_ms);
        }
        self.prev_mono_ns = curr_mono_ns;
        self.prev_wall_ms = Some(curr_wall_ms);
    }

    /// Waits until this record's exact drift-free wall deadline (cancellable on `shutdown_rx`).
    /// Returns `true` if shutdown was triggered before delivery.
    async fn pace_until(
        &mut self,
        clock: &RebasedWall1xClock,
        curr_mono_ns: Option<u64>,
        curr_wall_ms: u64,
        shutdown_rx: &mut watch::Receiver<bool>,
    ) -> bool {
        let (deadline_opt, reanchor) = self.compute_step(curr_mono_ns, curr_wall_ms);
        if let Some(deadline) = deadline_opt {
            if sleep_until_or_shutdown(shutdown_rx, deadline).await {
                return true;
            }
        }
        self.commit_step(clock, curr_mono_ns, curr_wall_ms, reanchor);
        false
    }
}

async fn sleep_until_or_shutdown(
    shutdown_rx: &mut watch::Receiver<bool>,
    deadline: tokio::time::Instant,
) -> bool {
    tokio::select! {
        biased;
        res = shutdown_rx.changed() => res.is_err() || *shutdown_rx.borrow(),
        _ = tokio::time::sleep_until(deadline) => *shutdown_rx.borrow(),
    }
}

async fn wait_gate_or_shutdown(
    gate: &Wall1xFirstBlockReadyGate,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> bool {
    if *shutdown_rx.borrow() {
        return true;
    }
    tokio::select! {
        biased;
        res = shutdown_rx.changed() => res.is_err() || *shutdown_rx.borrow(),
        () = gate.wait_ready() => *shutdown_rx.borrow(),
    }
}

impl Drop for ReplayOrderflowFeed {
    fn drop(&mut self) {
        self.stop_ingress();
        if let Some(h) = self.pacer_task.take() {
            h.abort();
        }
    }
}

impl OrderflowFeed for ReplayOrderflowFeed {
    fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
        self.subscribed.clone()
    }

    fn next_event<'a>(
        &'a mut self,
        _clock: &'a dyn RuntimeClock,
    ) -> BoxFuture<'a, Option<OrderflowEvent>> {
        Box::pin(async move {
            if self.stopped.load(Ordering::Acquire) || self.finished {
                return None;
            }

            // Wall1x with real-speed Latest-Wins preemption & `< 1 ms` cancellation!
            if self.timing_mode == ReplayTimingMode::Wall1x && self.wall1x_latest_wins_preemption {
                self.ensure_wall1x_pacer_started();
                let mut shutdown_rx = self.shutdown_rx.clone();
                loop {
                    let notified = self.wall1x_shared.notify.notified();
                    tokio::pin!(notified);
                    notified.as_mut().enable();

                    if self.stopped.load(Ordering::Acquire) || *shutdown_rx.borrow() {
                        self.finished = true;
                        return None;
                    }
                    if let Some(ev) = self.wall1x_shared.try_pop() {
                        return Some(ev);
                    }
                    if self.wall1x_shared.is_drained_and_done() {
                        self.finished = true;
                        return None;
                    }

                    tokio::select! {
                        biased;
                        res = shutdown_rx.changed() => {
                            if res.is_err() || *shutdown_rx.borrow() {
                                self.finished = true;
                                return None;
                            }
                        }
                        () = &mut notified => {}
                    }
                }
            }

            // Cancel-safe Sequential / EventOverlap / Non-preempting Wall1x:
            // When `committed_head_gate` is attached in non-Wall1x mode:
            // 1. Wait for the first canonical journal block to commit BEFORE emitting any events.
            // 2. Pause cleanly at every subsequent canonical `HeadArrival(H_next)` until `H_next`
            //    commits (or `gate.close()` / `stop_ingress()` -> clean `None`).
            if self.timing_mode != ReplayTimingMode::Wall1x && !self.first_block_committed_waited {
                if let (Some(gate), Some(first_block)) =
                    (self.committed_head_gate.clone(), self.first_journal_block)
                {
                    let mut shutdown_rx = self.shutdown_rx.clone();
                    let committed = tokio::select! {
                        biased;
                        res = shutdown_rx.changed() => {
                            let _ = res;
                            false
                        }
                        ok = gate.wait_for_head(first_block) => ok,
                    };
                    if !committed || self.stopped.load(Ordering::Acquire) {
                        self.finished = true;
                        return None;
                    }
                }
                self.first_block_committed_waited = true;
            }

            // Peek BEFORE any `.await`, pop ONLY after `.await` completes!
            let (peek_mono_ns, peek_wall_ms) = loop {
                if self.stopped.load(Ordering::Acquire) {
                    self.finished = true;
                    return None;
                }
                match self.ensure_next_buffered() {
                    NextBufferState::Ready(mono_ns, wall_ms) => break (mono_ns, wall_ms),
                    NextBufferState::Eof => {
                        self.finished = true;
                        return None;
                    }
                    NextBufferState::WaitCommittedHead(target_block) => {
                        let Some(gate) = self.committed_head_gate.clone() else {
                            self.finished = true;
                            return None;
                        };
                        let mut shutdown_rx = self.shutdown_rx.clone();
                        let committed = tokio::select! {
                            biased;
                            res = shutdown_rx.changed() => {
                                let _ = res;
                                false
                            }
                            ok = gate.wait_for_head(target_block) => ok,
                        };
                        if !committed || self.stopped.load(Ordering::Acquire) {
                            self.finished = true;
                            return None;
                        }
                    }
                }
            };

            match self.timing_mode {
                ReplayTimingMode::Sequential => {}
                ReplayTimingMode::EventOverlap => {
                    if self.event_overlap_delay_ms > 0 && self.last_emitted_event {
                        tokio::time::sleep(Duration::from_millis(self.event_overlap_delay_ms)).await;
                    } else {
                        tokio::task::yield_now().await;
                    }
                }
                ReplayTimingMode::Wall1x => {
                    if !self.last_emitted_event {
                        if let Some(ref gate) = self.first_block_ready_gate {
                            gate.wait_ready().await;
                            if let (Some(ready_inst), Some((b1_mono_ns, b1_wall_ms))) =
                                (gate.ready_instant(), self.first_journal_block_anchor)
                            {
                                self.non_preempt_pacer.seed_anchor(
                                    &self.rebased_clock,
                                    ready_inst,
                                    Some(b1_mono_ns),
                                    b1_wall_ms,
                                );
                            }
                        }
                    }
                    let (deadline_opt, reanchor) =
                        self.non_preempt_pacer.compute_step(peek_mono_ns, peek_wall_ms);
                    if let Some(deadline) = deadline_opt {
                        tokio::time::sleep_until(deadline).await;
                    }
                    self.non_preempt_pacer.commit_step(
                        &self.rebased_clock,
                        peek_mono_ns,
                        peek_wall_ms,
                        reanchor,
                    );
                }
            }

            if self.stopped.load(Ordering::Acquire) {
                self.finished = true;
                return None;
            }
            let item = self.pop_buffered()?;
            if self.timing_mode != ReplayTimingMode::Wall1x {
                if let Some(ref vclock) = self.deterministic_clock {
                    vclock.advance_to_ms(item.wall_ms);
                }
            }
            self.last_emitted_event = true;
            self.emitted_seq_overlap.fetch_add(1, Ordering::Relaxed);
            Some(item.event)
        })
    }

    fn stop_ingress(&self) {
        self.stopped.store(true, Ordering::Release);
        let _ = self.shutdown_tx.send(true);
        self.wall1x_shared.cancel_all();
        self.wall1x_shared.notify.notify_waiters();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::{address, B256};
    use mev_contracts::{
        AsyncInputJournalWriter, FeeRecipientSpec, InputJournalHeader, InputJournalRecord,
        OrderflowPayload,
    };
    use mev_core::r2_overlay::GuardedOverlayStore;
    use mev_core::touch::{
        ClaimTouchBindingRow, ClaimTouchBindingsHeader, ClaimTouchBindingsTable, SqlExtraPoolTouch,
    };
    use std::time::Instant;

    use crate::ws_stream::GuardedOverlayQuoteVersionSyncSink;

    fn make_state_stream_wire(
        block_num: u64,
        ts_ms: u64,
        qa: &str,
        maker: &str,
        oracle: &str,
        val: u64,
    ) -> String {
        format!(
            "{{\"venues\":[{{\"maker\":\"{maker}\",\"quoteAddress\":\"{qa}\",\"blockNumber\":{block_num},\"slot\":{},\"timestamp\":{ts_ms},\"pricedAddresses\":[\"{qa}\"],\"stateOverride\":{{\"{oracle}\":{{\"stateDiff\":{{\"0x0000000000000000000000000000000000000000000000000000000000000001\":\"0x{val:064x}\"}}}}}}}}]}}",
            100_000 + block_num
        )
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn input_journal_raw_bytes_roundtrip_all_six_live_decoders_and_deterministic_clock() {
        let dir = std::env::temp_dir().join(format!(
            "mev_input_journal_all6_replay_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let journal_path = dir.join("input-journal.zst");

        let ep = StateStreamEndpointConfig {
            stream_name: "bombora".into(),
            ws_url: "wss://bombora.example/ws?token=TOP_SECRET".into(),
            ws_headers: BTreeMap::from([("Authorization".into(), "Bearer SECRET".into())]),
            fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
            venue_ttl_ms: 5_000,
            strict_wire_protocol: false,
        };
        let header = InputJournalHeader::new(
            "run-all6",
            1,
            "abc123",
            "rel-sha256",
            "cfg-sha256",
            "ready-sha256",
            1_798_600_000_000,
            &[ep],
            Vec::new(),
        );
        // Verify secrets were scrubbed in header.
        assert!(!header.state_stream_endpoints[0]
            .scrubbed_ws_url
            .contains("TOP_SECRET"));

        let writer = AsyncInputJournalWriter::open_default(&journal_path, header)
            .expect("open input journal");

        let qa = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
        let oracle = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
        let h_mp_ws = B256::repeat_byte(0x11);
        let h_mp_rpc = B256::repeat_byte(0x12);
        let h_ms = B256::repeat_byte(0x22);
        let h_mb = B256::repeat_byte(0x33);
        let claim_target = address!("5555555555555555555555555555555555555555");
        let claim_pool = address!("6666666666666666666666666666666666666666");

        // 1. StateStream Connect + raw WS JSON frame
        writer.try_record(InputJournalRecord {
            mono_ns: 1_000_000,
            wall_ms: 1_798_600_000_100,
            source: InputJournalSource::StateStream("bombora".into()),
            kind: InputJournalRecordKind::Connect,
            payload: Vec::new(),
        });
        writer.try_record(InputJournalRecord {
            mono_ns: 2_000_000,
            wall_ms: 1_798_600_000_110,
            source: InputJournalSource::StateStream("bombora".into()),
            kind: InputJournalRecordKind::WsText,
            payload: make_state_stream_wire(26_800_001, 1_798_600_000_110, qa, "M1", oracle, 7)
                .into_bytes(),
        });

        // 2. PublicMempool raw WS text + hash-only eth_getTransactionByHash JSON response
        let mp_ws_msg = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "eth_subscription",
            "params": {
                "subscription": "0xsub1",
                "result": {
                    "hash": format!("{h_mp_ws:#x}"),
                    "from": "0x1111111111111111111111111111111111111111",
                    "to": "0x2222222222222222222222222222222222222222",
                    "raw": "0x02f804deadbeef"
                }
            }
        })
        .to_string();
        writer.try_record(InputJournalRecord {
            mono_ns: 3_000_000,
            wall_ms: 1_798_600_000_120,
            source: InputJournalSource::PublicMempool,
            kind: InputJournalRecordKind::WsText,
            payload: mp_ws_msg.into_bytes(),
        });
        let mp_rpc_resp = serde_json::json!({
            "jsonrpc": "2.0",
            "id": 1,
            "result": {
                "hash": format!("{h_mp_rpc:#x}"),
                "from": "0x3333333333333333333333333333333333333333",
                "to": "0x4444444444444444444444444444444444444444",
                "input": "0x38ed1739deadbeef",
                "value": "0x0",
                "gas": "0x5208",
                "maxFeePerGas": "0x4a817c800",
                "nonce": "0x1"
            }
        })
        .to_string();
        writer.try_record(InputJournalRecord {
            mono_ns: 4_000_000,
            wall_ms: 1_798_600_000_130,
            source: InputJournalSource::PublicMempool,
            kind: InputJournalRecordKind::RpcTxByHashJson,
            payload: mp_rpc_resp.into_bytes(),
        });

        // 3. MEV-Share split across TWO raw SSE byte chunks!
        let ms_sse = format!(
            "data: {{\"hash\":\"{h_ms:#x}\",\"logs\":[{{\"address\":\"0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640\",\"topics\":[],\"data\":\"0x01\"}}]}}\n\n"
        );
        let split_at = ms_sse.len() / 2;
        writer.try_record(InputJournalRecord {
            mono_ns: 5_000_000,
            wall_ms: 1_798_600_000_140,
            source: InputJournalSource::MevShare,
            kind: InputJournalRecordKind::SseChunk,
            payload: ms_sse.as_bytes()[..split_at].to_vec(),
        });
        writer.try_record(InputJournalRecord {
            mono_ns: 6_000_000,
            wall_ms: 1_798_600_000_150,
            source: InputJournalSource::MevShare,
            kind: InputJournalRecordKind::SseChunk,
            payload: ms_sse.as_bytes()[split_at..].to_vec(),
        });

        // 4. MEV-Blocker WS: own bundle RPC reply (must be ignored!) + real hint notification
        writer.try_record(InputJournalRecord {
            mono_ns: 7_000_000,
            wall_ms: 1_798_600_000_155,
            source: InputJournalSource::MevBlocker,
            kind: InputJournalRecordKind::WsText,
            payload: br#"{"jsonrpc":"2.0","id":42,"result":"0xdeadbeef"}"#.to_vec(),
        });
        let mb_ws_msg = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "eth_subscription",
            "params": {
                "subscription": "0xsub_mb",
                "result": {
                    "hash": format!("{h_mb:#x}"),
                    "targetBlock": 26_800_001,
                    "gas": "0x30d40"
                }
            }
        })
        .to_string();
        writer.try_record(InputJournalRecord {
            mono_ns: 8_000_000,
            wall_ms: 1_798_600_000_160,
            source: InputJournalSource::MevBlocker,
            kind: InputJournalRecordKind::WsText,
            payload: mb_ws_msg.into_bytes(),
        });

        // 5. Servo WS message
        let sv_ws_msg = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "eth_subscription",
            "params": {
                "subscription": "0xsub_sv",
                "result": {
                    "orderId": "servo-order-77",
                    "targetBlock": 26_800_001
                }
            }
        })
        .to_string();
        writer.try_record(InputJournalRecord {
            mono_ns: 9_000_000,
            wall_ms: 1_798_600_000_170,
            source: InputJournalSource::Servo,
            kind: InputJournalRecordKind::WsText,
            payload: sv_ws_msg.into_bytes(),
        });

        // 6. Claim WS logs message
        let cl_ws_msg = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "eth_subscription",
            "params": {
                "subscription": "0xsub_cl",
                "result": {
                    "address": format!("{claim_pool:#x}"),
                    "blockNumber": format!("0x{:x}", 26_800_000u64),
                    "blockHash": format!("{:#x}", B256::repeat_byte(0xaa)),
                    "transactionHash": format!("{:#x}", B256::repeat_byte(0xbb)),
                    "logIndex": "0x0",
                    "removed": false
                }
            }
        })
        .to_string();
        writer.try_record(InputJournalRecord {
            mono_ns: 10_000_000,
            wall_ms: 1_798_600_000_180,
            source: InputJournalSource::Claim,
            kind: InputJournalRecordKind::WsText,
            payload: cl_ws_msg.into_bytes(),
        });
        writer.flush_and_close().expect("flush journal");

        // Build GuardedOverlayStore + ClaimTouchBindingsTable identically to Live!
        let overlay_store = Arc::new(GuardedOverlayStore::new());
        let sync_sink: Arc<dyn QuoteVersionSyncSink> = Arc::new(
            GuardedOverlayQuoteVersionSyncSink::new(Arc::clone(&overlay_store)),
        );
        let claim_table = Arc::new(ClaimTouchBindingsTable {
            header: ClaimTouchBindingsHeader {
                format: "claim-touch-bindings/v2".into(),
                schema_version: 2,
                binding_semantics: "v2".into(),
                engine_fingerprint: "0x11".into(),
                touched_digest_by_selector: BTreeMap::new(),
                chain_id: Some(1),
                anchor_block_hash: None,
                source_claims_sha256: "0x22".into(),
                source_claim_bindings_sha256: "0x33".into(),
                from_block: 1,
                to_block: 26_800_000,
                row_count: 1,
                bound_claim_count: 1,
                quarantined_claim_count: 0,
                total_extra_touches: 1,
                total_extra_resource_keys: 0,
            },
            sha256: "0x44".into(),
            rows_by_key: BTreeMap::from([(
                "claim-replay-1".to_string(),
                ClaimTouchBindingRow {
                    claim_instance_key: "claim-replay-1".to_string(),
                    selector: "0x12345678".to_string(),
                    target: claim_target,
                    token_out: address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"),
                    action_group_key: "grp-1".to_string(),
                    touches: vec![SqlExtraPoolTouch {
                        pool_address: claim_pool,
                        pool_id: None,
                        pool_namespace: None,
                        activity: None,
                    }],
                    resource_keys: Vec::new(),
                    quarantined: false,
                },
            )]),
            quarantined_keys: BTreeSet::new(),
        });

        let det_clock = Arc::new(VirtualClock::new(1_798_600_000_000));
        let mut feed = ReplayOrderflowFeed::from_input_journal(
            &journal_path,
            ReplayOrderflowOptions {
                timing_mode: ReplayTimingMode::Sequential,
                deterministic_clock: Some(Arc::clone(&det_clock)),
                version_sync_sink: Some(sync_sink),
                claim_touch_bindings: Some(claim_table),
                ..ReplayOrderflowOptions::default()
            },
        )
        .expect("open replay orderflow feed");

        let mut events = Vec::new();
        while let Some(ev) = feed.next_event(det_clock.as_ref()).await {
            // Deterministic clock must match every decoded event's recorded wall_ms!
            assert_eq!(det_clock.now_unix_ms(), ev.received_at_ms);
            events.push(ev);
        }

        assert_eq!(events.len(), 7, "expected 7 events across all 6 streams");
        assert!(matches!(
            &events[0].payload,
            OrderflowPayload::StateStream(s) if s.stream_name == "bombora" && s.active_venue_count == 1
        ));
        // Verify GuardedOverlayQuoteVersionSyncSink updated GuardedOverlayStore directly during replay!
        let synced_state = overlay_store
            .with_tracker("bombora", |t| (t.is_connected(), t.last_applied_seq()))
            .expect("GuardedOverlayQuoteVersionSyncSink must populate GuardedOverlayStore identically to Live!");
        assert!(synced_state.0 && synced_state.1.unwrap_or(0) >= 1);
        assert!(matches!(
            &events[1].payload,
            OrderflowPayload::PublicMempool { tx_hash, raw_tx, .. }
                if *tx_hash == h_mp_ws && raw_tx.as_ref() == [0x02, 0xf8, 0x04, 0xde, 0xad, 0xbe, 0xef]
        ));
        assert!(matches!(
            &events[2].payload,
            OrderflowPayload::SimulatedCall(sim) if sim.tx_hash == h_mp_rpc
        ));
        assert!(matches!(
            &events[3].payload,
            OrderflowPayload::MevShare { hint_hash, .. } if *hint_hash == h_ms
        ));
        assert!(matches!(
            &events[4].payload,
            OrderflowPayload::MevBlocker { tx_hash, .. } if *tx_hash == h_mb
        ));
        assert!(matches!(
            &events[5].payload,
            OrderflowPayload::Servo { order_id, target_block: 26_800_001, .. } if order_id == "servo-order-77"
        ));
        assert!(matches!(
            &events[6].payload,
            OrderflowPayload::Claim { claim_id, target_contract, target_block: 26_800_001 }
                if claim_id == "claim-replay-1" && *target_contract == claim_target
        ));

        let m = feed.metrics();
        assert_eq!(m.state_stream_events_decoded, 1);
        assert_eq!(m.public_mempool_events_decoded, 2);
        assert_eq!(m.mev_share_events_decoded, 1);
        assert_eq!(m.mev_blocker_events_decoded, 1);
        assert_eq!(m.servo_events_decoded, 1);
        assert_eq!(m.claim_events_decoded, 1);
        assert_eq!(m.emitted_events, 7);
        assert!(m.finished);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn input_journal_wall1x_latest_wins_preemption_and_pacing() {
        let dir = std::env::temp_dir().join(format!(
            "mev_input_journal_wall1x_preempt_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let journal_path = dir.join("input-journal.zst");

        let ep = StateStreamEndpointConfig {
            stream_name: "bombora".into(),
            ws_url: "wss://bombora.example/ws".into(),
            ws_headers: BTreeMap::new(),
            fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
            venue_ttl_ms: 5_000,
            strict_wire_protocol: false,
        };
        let header = InputJournalHeader::new(
            "run-wall1x",
            1,
            "sha",
            "rel",
            "cfg",
            "ready",
            1_798_700_000_000,
            &[ep],
            Vec::new(),
        );
        let writer = AsyncInputJournalWriter::open_default(&journal_path, header)
            .expect("open journal");
        let qa = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
        let oracle = "0xda7afeed021eafc1c1af9c362de477dad0396b81";

        writer.try_record(InputJournalRecord {
            mono_ns: 0,
            wall_ms: 1_798_700_000_000,
            source: InputJournalSource::StateStream("bombora".into()),
            kind: InputJournalRecordKind::Connect,
            payload: Vec::new(),
        });
        for i in 1..=10u64 {
            let wall_ms = 1_798_700_000_000 + i * 10;
            writer.try_record(InputJournalRecord {
                mono_ns: i * 10_000_000,
                wall_ms,
                source: InputJournalSource::StateStream("bombora".into()),
                kind: InputJournalRecordKind::WsText,
                payload: make_state_stream_wire(26_800_001, wall_ms, qa, "M1", oracle, i)
                    .into_bytes(),
            });
        }
        writer.flush_and_close().expect("flush");

        let wall_clock = Arc::new(RebasedWall1xClock::new(1_798_700_000_000, 15));
        let mut feed = ReplayOrderflowFeed::from_input_journal(
            &journal_path,
            ReplayOrderflowOptions {
                timing_mode: ReplayTimingMode::Wall1x,
                max_gap_ms: 15,
                rebased_clock: Some(Arc::clone(&wall_clock)),
                wall1x_latest_wins_preemption: true,
                ..ReplayOrderflowOptions::default()
            },
        )
        .expect("wall1x journal feed");

        let t0 = Instant::now();
        let first_ev = tokio::time::timeout(
            Duration::from_secs(3),
            feed.next_event(wall_clock.as_ref()),
        )
        .await
        .expect("first timeout")
        .expect("first event");
        let first_tok = Arc::clone(&first_ev.cancel_token);
        let mut seqs = vec![first_ev.seq];

        // Slow consumer triggers real-speed Wall1x preemption & Latest-Wins coalescing.
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(
            first_tok.load(Ordering::Acquire),
            "Wall1x pacer must preempt active StateStream cancel_token"
        );

        while let Some(ev) = tokio::time::timeout(
            Duration::from_secs(3),
            feed.next_event(wall_clock.as_ref()),
        )
        .await
        .expect("drain timeout")
        {
            seqs.push(ev.seq);
        }
        assert!(t0.elapsed() < Duration::from_secs(2));
        let m = feed.metrics();
        assert!(m.preempted_frames >= 1);
        assert!(m.coalesced_drops >= 1 && seqs.len() < 10);
        assert!(seqs.windows(2).all(|w| w[0] < w[1]));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cut1_wall1x_zero_cumulative_drift_and_first_block_ready_gate() {
        let dir = std::env::temp_dir().join(format!(
            "mev_input_journal_wall1x_drift_gate_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let journal_path = dir.join("input-journal.zst");

        let base_wall_ms = 1_798_800_000_000u64;
        let writer = AsyncInputJournalWriter::open_default(
            &journal_path,
            InputJournalHeader::new(
                "run-drift-gate",
                1,
                "sha",
                "rel",
                "cfg",
                "ready",
                base_wall_ms,
                &[],
                Vec::new(),
            ),
        )
        .expect("open journal");

        // 100 rapid MEV-Share SSE hints spaced exactly 1ms apart (total span = 99ms).
        // Old relative-sleep pacer accumulated +1-2ms per record (+100..200ms drift);
        // drift-free `sleep_until` anchor MUST stay tightly aligned to `rec.wall_ms`!
        for i in 0..100u64 {
            let mut hash_bytes = [0u8; 32];
            hash_bytes[0] = 0x55;
            hash_bytes[24..32].copy_from_slice(&i.to_be_bytes());
            let h = B256::from(hash_bytes);
            let wall_ms = base_wall_ms + i;
            writer.try_record(InputJournalRecord {
                mono_ns: i * 1_000_000,
                wall_ms,
                source: InputJournalSource::MevShare,
                kind: InputJournalRecordKind::SseChunk,
                payload: format!("data: {{\"hash\":\"{h:#x}\",\"logs\":[]}}\n\n").into_bytes(),
            });
        }
        writer.flush_and_close().expect("flush");

        let gate = Wall1xFirstBlockReadyGate::new();
        let wall_clock = Arc::new(RebasedWall1xClock::new(base_wall_ms, 500));
        let mut feed = ReplayOrderflowFeed::from_input_journal(
            &journal_path,
            ReplayOrderflowOptions {
                timing_mode: ReplayTimingMode::Wall1x,
                max_gap_ms: 500,
                rebased_clock: Some(Arc::clone(&wall_clock)),
                wall1x_latest_wins_preemption: true,
                ..ReplayOrderflowOptions::default()
            }
            .with_first_block_ready_gate(Arc::clone(&gate)),
        )
        .expect("open gated wall1x feed");

        // Must NOT release any events before `first_block_ready_gate` opens!
        let early = tokio::time::timeout(
            Duration::from_millis(40),
            feed.next_event(wall_clock.as_ref()),
        )
        .await;
        assert!(
            early.is_err(),
            "Wall1x orderflow must wait for first_block_ready_gate before anchoring"
        );

        // Open gate after simulated Block 1 warmup; all 100 events should stream with bounded drift.
        gate.mark_ready(wall_clock.as_ref());
        let mut max_abs_drift_ms = 0i64;
        let mut count = 0usize;
        while let Some(ev) = tokio::time::timeout(
            Duration::from_secs(2),
            feed.next_event(wall_clock.as_ref()),
        )
        .await
        .expect("event timeout")
        {
            let clock_now = wall_clock.now_unix_ms() as i64;
            let rec_wall = ev.received_at_ms as i64;
            let drift = (clock_now - rec_wall).abs();
            if drift > max_abs_drift_ms {
                max_abs_drift_ms = drift;
            }
            count += 1;
        }
        assert_eq!(count, 100);
        assert!(
            max_abs_drift_ms < 40,
            "Wall1x cumulative clock drift too high across 100 1ms-spaced records: max_abs_drift_ms={max_abs_drift_ms}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cut1_sequential_detaches_cancel_tokens_and_stamps_canonical_head_target_block() {
        let dir = std::env::temp_dir().join(format!(
            "mev_input_journal_seq_boundary_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let journal_path = dir.join("input-journal.zst");

        let ep = StateStreamEndpointConfig {
            stream_name: "bombora".into(),
            ws_url: "wss://bombora.example/ws".into(),
            ws_headers: BTreeMap::new(),
            fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
            venue_ttl_ms: 5_000,
            strict_wire_protocol: false,
        };
        let writer = AsyncInputJournalWriter::open_default(
            &journal_path,
            InputJournalHeader::new(
                "run-seq-boundary",
                1,
                "sha",
                "rel",
                "cfg",
                "ready",
                1_798_900_000_000,
                &[ep],
                Vec::new(),
            ),
        )
        .expect("open journal");

        let qa = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
        let oracle = "0xda7afeed021eafc1c1af9c362de477dad0396b81";

        // Record:
        // - HeadArrival(100)
        // - stale HeadArrival(99) (ignored by CanonicalHeadTracker)
        // - untargeted MEV-Share hint #1 (must keep `target_block == None` identically to Live!)
        // - StateStream Connect + frames seq 1 & seq 2 (seq 2 must NOT pre-cancel seq 1!)
        // - HeadArrival(101) (MUST pause `next_event` until `gate.notify_committed(101)`!)
        // - untargeted MEV-Share hint #2 (yielded ONLY after block 101 commits!)
        // - HeadArrival(102) (will receive `gate.close()` instead -> clean `None` EOF!)
        // - untargeted MEV-Share hint #3 (never emitted after gate closes)
        writer.try_record(InputJournalRecord {
            mono_ns: 1_000_000,
            wall_ms: 1_798_900_000_100,
            source: InputJournalSource::BlockHeadArrival,
            kind: InputJournalRecordKind::HeadArrival {
                block_number: 100,
                block_hash: B256::repeat_byte(0x10),
                parent_hash: B256::repeat_byte(0x0f),
                timestamp: 1_798_900_000,
            },
            payload: Vec::new(),
        });
        writer.try_record(InputJournalRecord {
            mono_ns: 2_000_000,
            wall_ms: 1_798_900_000_105,
            source: InputJournalSource::BlockHeadArrival,
            kind: InputJournalRecordKind::HeadArrival {
                block_number: 99,
                block_hash: B256::repeat_byte(0x0f),
                parent_hash: B256::repeat_byte(0x0e),
                timestamp: 1_798_899_988,
            },
            payload: Vec::new(),
        });
        writer.try_record(InputJournalRecord {
            mono_ns: 3_000_000,
            wall_ms: 1_798_900_000_110,
            source: InputJournalSource::MevShare,
            kind: InputJournalRecordKind::SseChunk,
            payload: format!(
                "data: {{\"hash\":\"{:#x}\",\"logs\":[]}}\n\n",
                B256::repeat_byte(0x77)
            )
            .into_bytes(),
        });
        writer.try_record(InputJournalRecord {
            mono_ns: 4_000_000,
            wall_ms: 1_798_900_000_120,
            source: InputJournalSource::StateStream("bombora".into()),
            kind: InputJournalRecordKind::Connect,
            payload: Vec::new(),
        });
        writer.try_record(InputJournalRecord {
            mono_ns: 5_000_000,
            wall_ms: 1_798_900_000_130,
            source: InputJournalSource::StateStream("bombora".into()),
            kind: InputJournalRecordKind::WsText,
            payload: make_state_stream_wire(101, 1_798_900_000_130, qa, "M1", oracle, 1).into_bytes(),
        });
        writer.try_record(InputJournalRecord {
            mono_ns: 6_000_000,
            wall_ms: 1_798_900_000_140,
            source: InputJournalSource::StateStream("bombora".into()),
            kind: InputJournalRecordKind::WsText,
            payload: make_state_stream_wire(101, 1_798_900_000_140, qa, "M1", oracle, 2).into_bytes(),
        });
        writer.try_record(InputJournalRecord {
            mono_ns: 7_000_000,
            wall_ms: 1_798_900_012_100,
            source: InputJournalSource::BlockHeadArrival,
            kind: InputJournalRecordKind::HeadArrival {
                block_number: 101,
                block_hash: B256::repeat_byte(0x11),
                parent_hash: B256::repeat_byte(0x10),
                timestamp: 1_798_900_012,
            },
            payload: Vec::new(),
        });
        writer.try_record(InputJournalRecord {
            mono_ns: 8_000_000,
            wall_ms: 1_798_900_012_150,
            source: InputJournalSource::MevShare,
            kind: InputJournalRecordKind::SseChunk,
            payload: format!(
                "data: {{\"hash\":\"{:#x}\",\"logs\":[]}}\n\n",
                B256::repeat_byte(0x78)
            )
            .into_bytes(),
        });
        writer.try_record(InputJournalRecord {
            mono_ns: 9_000_000,
            wall_ms: 1_798_900_024_100,
            source: InputJournalSource::BlockHeadArrival,
            kind: InputJournalRecordKind::HeadArrival {
                block_number: 102,
                block_hash: B256::repeat_byte(0x12),
                parent_hash: B256::repeat_byte(0x11),
                timestamp: 1_798_900_024,
            },
            payload: Vec::new(),
        });
        writer.try_record(InputJournalRecord {
            mono_ns: 10_000_000,
            wall_ms: 1_798_900_024_150,
            source: InputJournalSource::MevShare,
            kind: InputJournalRecordKind::SseChunk,
            payload: format!(
                "data: {{\"hash\":\"{:#x}\",\"logs\":[]}}\n\n",
                B256::repeat_byte(0x79)
            )
            .into_bytes(),
        });
        writer.flush_and_close().expect("flush");

        let shared_head = Arc::new(AtomicU64::new(0));
        let det_clock = Arc::new(VirtualClock::new(1_798_900_000_000));
        let gate = ReplayCommittedHeadGate::new();
        let mut feed = ReplayOrderflowFeed::from_input_journal(
            &journal_path,
            ReplayOrderflowOptions {
                timing_mode: ReplayTimingMode::Sequential,
                deterministic_clock: Some(Arc::clone(&det_clock)),
                shared_head_block: Some(Arc::clone(&shared_head)),
                ..ReplayOrderflowOptions::default()
            }
            .with_committed_head_gate(Arc::clone(&gate)),
        )
        .expect("open seq feed");

        // 1. Before Block 100 commits, orderflow MUST remain pending (does not advance VirtualClock).
        assert!(
            tokio::time::timeout(Duration::from_millis(30), feed.next_event(det_clock.as_ref()))
                .await
                .is_err(),
            "orderflow must wait for first canonical head 100 to commit"
        );
        assert_eq!(det_clock.now_unix_ms(), 1_798_900_000_000);

        // 2. Commit Block 100 -> yields the 3 block-100 events with unmodified fields, then pauses
        //    at HeadArrival(101) BEFORE advancing VirtualClock to block 101!
        gate.notify_committed(100);
        let ev0 = feed.next_event(det_clock.as_ref()).await.expect("ev0");
        let ev1 = feed.next_event(det_clock.as_ref()).await.expect("ev1");
        let ev2 = feed.next_event(det_clock.as_ref()).await.expect("ev2");
        assert_eq!(shared_head.load(Ordering::Acquire), 100);

        // Untargeted MEV-Share event MUST preserve `target_block == None` identically to Live!
        assert_eq!(ev0.stream_kind, OrderflowStreamKind::MevShare);
        assert_eq!(ev0.target_block, None);
        // Neither StateStream frame may be pre-cancelled by decoding the subsequent frame!
        assert_eq!(ev1.stream_kind, OrderflowStreamKind::StateStream);
        assert_eq!(ev2.stream_kind, OrderflowStreamKind::StateStream);
        assert!(
            !ev1.cancel_token.load(Ordering::Acquire),
            "Sequential frame seq 1 must NOT be pre-cancelled by decoding seq 2"
        );
        assert!(!ev2.cancel_token.load(Ordering::Acquire));

        // 3. Next call MUST pause at HeadArrival(101) without advancing clock to 1_798_900_012_100!
        assert!(
            tokio::time::timeout(Duration::from_millis(30), feed.next_event(det_clock.as_ref()))
                .await
                .is_err(),
            "orderflow must pause at HeadArrival(101) until block 101 commits"
        );
        assert_eq!(det_clock.now_unix_ms(), 1_798_900_000_140);

        // 4. Commit Block 101 -> advances VirtualClock and yields MEV-Share hint #2 (target_block == None).
        gate.notify_committed(101);
        let ev3 = feed.next_event(det_clock.as_ref()).await.expect("ev3");
        assert_eq!(ev3.stream_kind, OrderflowStreamKind::MevShare);
        assert_eq!(ev3.target_block, None);
        assert_eq!(det_clock.now_unix_ms(), 1_798_900_012_150);
        assert_eq!(shared_head.load(Ordering::Acquire), 101);

        // 5. Close gate before Block 102 commits -> terminates cleanly with `None` (no hang!).
        gate.close();
        let eos = tokio::time::timeout(
            Duration::from_millis(200),
            feed.next_event(det_clock.as_ref()),
        )
        .await
        .expect("gate.close() must wake and finish cleanly");
        assert!(eos.is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
