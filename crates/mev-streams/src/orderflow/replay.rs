//! `ReplayOrderflowFeed`: Offline Stage 0 `state-stream-frames*.jsonl` & `orderflow-journal/*.bin`
//! orderflow feed supporting `Sequential`, `EventOverlap`, and `Wall1x` (via injected
//! `RebasedWall1xClock` with real-speed Latest-Wins coalescing & `< 1 ms` `cancel_token` preemption).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`, pure codec replay, ZERO raw `SystemTime::now()`.
//! - Streams rotated `state-stream-frames*.jsonl` line-by-line (never loading multi-GB archives
//!   blindly into RAM) and decodes 48-byte `orderflow-journal/segment-*.bin` segments.
//! - 100% cancel-safe `OrderflowFeed::next_event` (peeks before `.await`, pops only on ready).

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use alloy_primitives::{keccak256, Address, Bytes, B256, U256};
use mev_contracts::{
    BoxFuture, CanonicalOrderflowPayloadRecord, CanonicalStateDiff, HotPoolTier, OrderflowEvent,
    OrderflowFeed, OrderflowPayload, OrderflowStreamKind, RebasedWall1xClock, ReplayTimingMode,
    RuntimeClock, SimulatedCallPayload, StreamFrameSnapshot, StreamVenueSnapshot,
    REBASED_WALL_1X_MAX_GAP_MS,
};
use mev_core::state_stream_journal::disk_writer::discover_journal_segments;
use mev_core::telemetry::orderflow_journal::{
    decode_orderflow_buffer_with_stats, read_orderflow_journal_dir, OrderflowJournalRecord,
    OrderflowTxSource,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{watch, Notify};
use tokio::task::JoinHandle;

use crate::block_feed::header_parse::{
    parse_address_opt, parse_b256, parse_u128_quantity, parse_u64_quantity,
};
use crate::ws_stream::normalize_stream_label;

const LINE_READER_BUF_BYTES: usize = 256 * 1024;

#[inline]
fn lock_ok<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Configuration for [`ReplayOrderflowFeed`].
#[derive(Debug, Clone)]
pub struct ReplayOrderflowOptions {
    /// Path to a single `state-stream-frames*.jsonl` segment, base `state-stream-frames.jsonl`,
    /// or run directory containing `state-stream-frames.jsonl`.
    pub state_stream_frames_path: Option<PathBuf>,
    /// Path to an `orderflow-journal/` directory or single `segment-*.bin` file.
    pub orderflow_journal_path: Option<PathBuf>,
    /// Optional explicit path to companion lossless payload JSONL sidecar
    /// (`orderflow-payloads.jsonl` or `orderflow-journal/payloads.jsonl`) (`G-03`).
    /// When `None`, auto-discovers sibling `payloads.jsonl` / `orderflow-payloads.jsonl` next to
    /// `orderflow_journal_path` if present.
    pub orderflow_payloads_path: Option<PathBuf>,
    /// When `true`, drops non-StateStream journal records lacking sidecar payload provenance
    /// instead of emitting empty placeholder payloads (`G-03`). Even when `false`,
    /// `metrics().payload_provenance_incomplete` is ALWAYS set to `true` if any record lacked
    /// verified payload provenance.
    pub require_complete_payload_provenance: bool,
    pub timing_mode: ReplayTimingMode,
    /// Maximum inter-event sleep clamp in `Wall1x` mode (default `12_000` ms).
    pub max_gap_ms: u64,
    /// Optional externally injected `RebasedWall1xClock` shared across replay components.
    pub rebased_clock: Option<Arc<RebasedWall1xClock>>,
    /// Optional stream name filter (e.g., `"bombora"` or `"titan-eu"`).
    pub stream_filter: Option<String>,
    /// Optional inclusive lower `target_block` filter.
    pub from_block: Option<u64>,
    /// Optional inclusive upper `target_block` filter.
    pub to_block: Option<u64>,
    /// Optional inclusive lower `seq` filter for state-stream frames.
    pub start_seq: Option<u64>,
    /// Optional inclusive upper `seq` filter for state-stream frames.
    pub end_seq: Option<u64>,
    /// Optional cap on total loaded events (prevents multi-GB full reads in bounded windows).
    pub max_events: Option<usize>,
    /// Optional yield/delay spacing in milliseconds for `ReplayTimingMode::EventOverlap`.
    pub event_overlap_delay_ms: u64,
    /// Enables real-speed Latest-Wins coalescing & `< 1 ms` `cancel_token` preemption in `Wall1x` mode.
    pub wall1x_latest_wins_preemption: bool,
}

impl Default for ReplayOrderflowOptions {
    fn default() -> Self {
        Self {
            state_stream_frames_path: None,
            orderflow_journal_path: None,
            orderflow_payloads_path: None,
            require_complete_payload_provenance: false,
            timing_mode: ReplayTimingMode::Sequential,
            max_gap_ms: REBASED_WALL_1X_MAX_GAP_MS,
            rebased_clock: None,
            stream_filter: None,
            from_block: None,
            to_block: None,
            start_seq: None,
            end_seq: None,
            max_events: None,
            event_overlap_delay_ms: 0,
            wall1x_latest_wins_preemption: true,
        }
    }
}

/// Telemetry counters for [`ReplayOrderflowFeed`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReplayOrderflowMetrics {
    pub loaded_state_stream_frames: u64,
    pub loaded_orderflow_journal_events: u64,
    pub segments_read: usize,
    pub emitted_events: u64,
    pub coalesced_drops: u64,
    pub preempted_frames: u64,
    /// `true` whenever one or more non-StateStream journal events lacked verified sidecar victim
    /// payload provenance (`G-03`) — NEVER silently hides empty placeholder payloads!
    pub payload_provenance_incomplete: bool,
    pub reconstructed_sidecar_payloads: u64,
    pub reconstructed_simulated_calls: u64,
    pub incomplete_payload_provenance_events: u64,
    pub dropped_incomplete_payload_events: u64,
    pub finished: bool,
}

/// Companion lossless orderflow payload sidecar record (`orderflow-payloads.jsonl` /
/// `orderflow-journal/payloads.jsonl`) (`G-03`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderflowPayloadSidecarRecord {
    pub source: String,
    #[serde(alias = "tx_hash", alias = "hash", alias = "hintHash", alias = "hint_hash")]
    pub tx_hash: String,
    #[serde(default, alias = "head_block")]
    pub head_block: Option<u64>,
    #[serde(default, alias = "target_block")]
    pub target_block: Option<u64>,
    #[serde(default, alias = "seen_at_ms")]
    pub seen_at_ms: Option<u64>,
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default, alias = "raw_tx", alias = "rawTxHex", alias = "raw_tx_hex")]
    pub raw_tx: Option<String>,
    #[serde(default, alias = "simulated_call", alias = "callInput", alias = "call_input")]
    pub simulated_call: Option<SimulatedCallPayload>,
    #[serde(default, alias = "hint_json")]
    pub hint_json: Option<String>,
    #[serde(default, alias = "order_id")]
    pub order_id: Option<String>,
    #[serde(default, alias = "raw_payload")]
    pub raw_payload: Option<String>,
    #[serde(default, alias = "logs_json", alias = "mevShareHint", alias = "mev_share_hint")]
    pub logs_json: Option<String>,
}

#[derive(Debug, Default)]
struct OrderflowJournalLoadResult {
    events: Vec<OrderflowEvent>,
    segments_read: usize,
    simulated_calls: Vec<SimulatedCallPayload>,
    reconstructed_sidecar_payloads: u64,
    incomplete_payload_provenance_events: u64,
    dropped_incomplete_payload_events: u64,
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
    fn deliver_event(&self, ev: OrderflowEvent) {
        if self.stopped.load(Ordering::Acquire) {
            return;
        }
        {
            let mut st = lock_ok(&self.delivery);
            if ev.stream_kind == OrderflowStreamKind::StateStream {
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

/// Offline replay `OrderflowFeed` reading Stage 0 `state-stream-frames*.jsonl` &
/// `orderflow-journal/*.bin` across `Sequential`, `EventOverlap`, and `Wall1x`.
pub struct ReplayOrderflowFeed {
    timing_mode: ReplayTimingMode,
    max_gap_ms: u64,
    event_overlap_delay_ms: u64,
    wall1x_latest_wins_preemption: bool,
    rebased_clock: Arc<RebasedWall1xClock>,
    subscribed: Vec<OrderflowStreamKind>,
    events: VecDeque<OrderflowEvent>,
    loaded_ss_frames: u64,
    loaded_journal_events: u64,
    segments_read: usize,
    payload_provenance_incomplete: bool,
    reconstructed_sidecar_payloads: u64,
    reconstructed_simulated_calls: Vec<SimulatedCallPayload>,
    incomplete_payload_provenance_events: u64,
    dropped_incomplete_payload_events: u64,
    emitted_seq_overlap: AtomicU64,
    last_emitted_event: bool,
    stopped: Arc<AtomicBool>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    wall1x_shared: Arc<Wall1xShared>,
    pacer_task: Option<JoinHandle<()>>,
    pacer_started: bool,
    finished: bool,
}

impl ReplayOrderflowFeed {
    /// Loads events from Stage 0 `state-stream-frames*.jsonl` and/or `orderflow-journal/*.bin`.
    pub fn from_options(options: ReplayOrderflowOptions) -> Result<Self, String> {
        let mut combined: Vec<(u64, u64, OrderflowEvent)> = Vec::new();
        let mut ord = 0u64;
        let mut loaded_ss_frames = 0u64;
        let mut loaded_journal_events = 0u64;
        let mut segments_read = 0usize;
        let mut reconstructed_simulated_calls = Vec::new();
        let mut reconstructed_sidecar_payloads = 0u64;
        let mut incomplete_payload_provenance_events = 0u64;
        let mut dropped_incomplete_payload_events = 0u64;

        if let Some(ref ss_path) = options.state_stream_frames_path {
            let (frames, segs) = load_state_stream_frames_bounded(ss_path, &options)?;
            segments_read += segs;
            for ev in frames {
                ord += 1;
                loaded_ss_frames += 1;
                combined.push((ev.received_at_ms, ord, ev));
            }
        }

        if let Some(ref oj_path) = options.orderflow_journal_path {
            let remaining_cap = options
                .max_events
                .map(|m| m.saturating_sub(combined.len()));
            if remaining_cap != Some(0) {
                let loaded =
                    load_orderflow_journal_events(oj_path, &options, remaining_cap)?;
                segments_read += loaded.segments_read;
                reconstructed_simulated_calls.extend(loaded.simulated_calls);
                reconstructed_sidecar_payloads += loaded.reconstructed_sidecar_payloads;
                incomplete_payload_provenance_events += loaded.incomplete_payload_provenance_events;
                dropped_incomplete_payload_events += loaded.dropped_incomplete_payload_events;
                for ev in loaded.events {
                    ord += 1;
                    loaded_journal_events += 1;
                    combined.push((ev.received_at_ms, ord, ev));
                }
            }
        } else if let Some(ref sidecar_path) = options.orderflow_payloads_path {
            let remaining_cap = options
                .max_events
                .map(|m| m.saturating_sub(combined.len()));
            if remaining_cap != Some(0) {
                let loaded =
                    load_standalone_sidecar_events(sidecar_path, &options, remaining_cap)?;
                segments_read += loaded.segments_read;
                reconstructed_simulated_calls.extend(loaded.simulated_calls);
                reconstructed_sidecar_payloads += loaded.reconstructed_sidecar_payloads;
                incomplete_payload_provenance_events += loaded.incomplete_payload_provenance_events;
                dropped_incomplete_payload_events += loaded.dropped_incomplete_payload_events;
                for ev in loaded.events {
                    ord += 1;
                    loaded_journal_events += 1;
                    combined.push((ev.received_at_ms, ord, ev));
                }
            }
        }

        combined.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        if let Some(cap) = options.max_events {
            combined.truncate(cap);
        }

        let events: Vec<OrderflowEvent> = combined.into_iter().map(|(_, _, e)| e).collect();
        let mut feed = Self::build_from_loaded(
            events,
            options,
            loaded_ss_frames,
            loaded_journal_events,
            segments_read,
        );
        feed.payload_provenance_incomplete = incomplete_payload_provenance_events > 0;
        feed.reconstructed_sidecar_payloads = reconstructed_sidecar_payloads;
        feed.reconstructed_simulated_calls = reconstructed_simulated_calls;
        feed.incomplete_payload_provenance_events = incomplete_payload_provenance_events;
        feed.dropped_incomplete_payload_events = dropped_incomplete_payload_events;
        Ok(feed)
    }

    /// Constructs a [`ReplayOrderflowFeed`] directly from pre-built events (e.g. deterministic tests).
    pub fn from_events(events: Vec<OrderflowEvent>, options: ReplayOrderflowOptions) -> Self {
        let ss_cnt = events
            .iter()
            .filter(|e| e.stream_kind == OrderflowStreamKind::StateStream)
            .count() as u64;
        let oj_cnt = (events.len() as u64).saturating_sub(ss_cnt);
        Self::build_from_loaded(events, options, ss_cnt, oj_cnt, 0)
    }

    fn build_from_loaded(
        events: Vec<OrderflowEvent>,
        options: ReplayOrderflowOptions,
        loaded_ss_frames: u64,
        loaded_journal_events: u64,
        segments_read: usize,
    ) -> Self {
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

        Self {
            timing_mode: options.timing_mode,
            max_gap_ms,
            event_overlap_delay_ms: options.event_overlap_delay_ms,
            wall1x_latest_wins_preemption: options.wall1x_latest_wins_preemption,
            rebased_clock,
            subscribed: streams_set.into_iter().collect(),
            events: events.into(),
            loaded_ss_frames,
            loaded_journal_events,
            segments_read,
            payload_provenance_incomplete: false,
            reconstructed_sidecar_payloads: 0,
            reconstructed_simulated_calls: Vec::new(),
            incomplete_payload_provenance_events: 0,
            dropped_incomplete_payload_events: 0,
            emitted_seq_overlap: AtomicU64::new(0),
            last_emitted_event: false,
            stopped,
            shutdown_tx,
            shutdown_rx,
            wall1x_shared,
            pacer_task: None,
            pacer_started: false,
            finished: false,
        }
    }

    pub fn rebased_clock(&self) -> Arc<RebasedWall1xClock> {
        Arc::clone(&self.rebased_clock)
    }

    pub fn timing_mode(&self) -> ReplayTimingMode {
        self.timing_mode
    }

    pub fn remaining_events(&self) -> usize {
        self.events.len()
    }

    /// Returns `true` if any replayed non-StateStream journal record lacked full sidecar payload
    /// provenance (`G-03`).
    pub fn payload_provenance_incomplete(&self) -> bool {
        self.payload_provenance_incomplete
    }

    /// Returns unsigned RPC [`SimulatedCallPayload`]s reconstructed from the companion payload
    /// sidecar without polluting `OrderflowPayload::PublicMempool { raw_tx }` (`G-03` / `P0-07`).
    pub fn reconstructed_simulated_calls(&self) -> &[SimulatedCallPayload] {
        &self.reconstructed_simulated_calls
    }

    pub fn metrics(&self) -> ReplayOrderflowMetrics {
        let emitted = if self.timing_mode == ReplayTimingMode::Wall1x && self.wall1x_latest_wins_preemption {
            self.wall1x_shared.emitted.load(Ordering::Relaxed)
        } else {
            self.emitted_seq_overlap.load(Ordering::Relaxed)
        };
        ReplayOrderflowMetrics {
            loaded_state_stream_frames: self.loaded_ss_frames,
            loaded_orderflow_journal_events: self.loaded_journal_events,
            segments_read: self.segments_read,
            emitted_events: emitted,
            coalesced_drops: self.wall1x_shared.coalesced_drops.load(Ordering::Relaxed),
            preempted_frames: self.wall1x_shared.preempted_frames.load(Ordering::Relaxed),
            payload_provenance_incomplete: self.payload_provenance_incomplete,
            reconstructed_sidecar_payloads: self.reconstructed_sidecar_payloads,
            reconstructed_simulated_calls: self.reconstructed_simulated_calls.len() as u64,
            incomplete_payload_provenance_events: self.incomplete_payload_provenance_events,
            dropped_incomplete_payload_events: self.dropped_incomplete_payload_events,
            finished: self.finished,
        }
    }

    fn ensure_wall1x_pacer_started(&mut self) {
        if self.pacer_started || self.stopped.load(Ordering::Acquire) {
            return;
        }
        self.pacer_started = true;
        let pending = std::mem::take(&mut self.events);
        let shared = Arc::clone(&self.wall1x_shared);
        let clock = Arc::clone(&self.rebased_clock);
        let mut shutdown_rx = self.shutdown_rx.clone();

        if let Some(first) = pending.front() {
            clock.rebase_now(first.received_at_ms);
        }

        self.pacer_task = Some(tokio::spawn(async move {
            for ev in pending {
                if *shutdown_rx.borrow() || shared.stopped.load(Ordering::Acquire) {
                    break;
                }
                let sleep_ms = clock.compute_sleep_and_rebase(ev.received_at_ms);
                if sleep_ms > 0 {
                    tokio::select! {
                        biased;
                        res = shutdown_rx.changed() => {
                            if res.is_err() || *shutdown_rx.borrow() {
                                break;
                            }
                        }
                        _ = tokio::time::sleep(Duration::from_millis(sleep_ms)) => {}
                    }
                }
                if *shutdown_rx.borrow() || shared.stopped.load(Ordering::Acquire) {
                    break;
                }
                shared.deliver_event(ev);
            }
            {
                let mut st = lock_ok(&shared.delivery);
                st.pacer_done = true;
            }
            shared.notify.notify_waiters();
        }));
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
            // Peek BEFORE any `.await`, pop ONLY after `.await` completes!
            let Some(peek_ts) = self.events.front().map(|e| e.received_at_ms) else {
                self.finished = true;
                return None;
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
                    let sleep_ms = self
                        .rebased_clock
                        .compute_sleep_and_rebase(peek_ts)
                        .min(self.max_gap_ms);
                    if sleep_ms > 0 {
                        tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
                    }
                }
            }

            if self.stopped.load(Ordering::Acquire) {
                self.finished = true;
                return None;
            }
            let ev = self.events.pop_front()?;
            self.last_emitted_event = true;
            self.emitted_seq_overlap.fetch_add(1, Ordering::Relaxed);
            Some(ev)
        })
    }

    fn stop_ingress(&self) {
        self.stopped.store(true, Ordering::Release);
        let _ = self.shutdown_tx.send(true);
        self.wall1x_shared.cancel_all();
        self.wall1x_shared.notify.notify_waiters();
    }
}

// ============================================================================
// Stage 0 `state-stream-frames*.jsonl` & `orderflow-journal/*.bin` Loaders
// ============================================================================

#[derive(Deserialize)]
#[serde(untagged)]
enum VenueInputDigestsWire {
    Map(BTreeMap<String, String>),
    Pairs(Vec<(String, String)>),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordedFrameInner {
    stream_name: String,
    #[serde(default)]
    ws_url: String,
    #[serde(default)]
    connection_epoch: u64,
    #[serde(default)]
    seq: u64,
    #[serde(default)]
    target_block: Option<u64>,
    #[serde(default)]
    target_slot: Option<u64>,
    #[serde(default)]
    fee_recipient: Option<String>,
    #[serde(default)]
    has_trusted_metadata: bool,
    #[serde(default)]
    received_at_ms: f64,
    #[serde(default)]
    earliest_expires_at_ms: f64,
    #[serde(default)]
    active_venue_count: usize,
    #[serde(default)]
    venues: Vec<StreamVenueSnapshot>,
    #[serde(default)]
    priced_addresses: Vec<String>,
    #[serde(default)]
    state_diff_addresses: Vec<String>,
    #[serde(default)]
    withdrawn_addresses: Vec<String>,
    #[serde(default)]
    conflicting_addresses: Vec<String>,
    #[serde(default)]
    merged_state_diff: CanonicalStateDiff,
    #[serde(default)]
    state_diff_digest: String,
    #[serde(default)]
    slot_count: usize,
    #[serde(default)]
    venue_input_digests: Option<VenueInputDigestsWire>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordedLineEnvelope {
    #[serde(rename = "type")]
    record_type: String,
    #[serde(default)]
    stream_name: Option<String>,
    #[serde(default)]
    connection_epoch: Option<u64>,
    #[serde(default)]
    seq: Option<u64>,
    #[serde(default)]
    parent_block: Option<u64>,
    #[serde(default)]
    frame: Option<RecordedFrameInner>,
}

fn resolve_state_stream_segment_paths(path: &Path) -> Result<Vec<PathBuf>, String> {
    if path.is_dir() {
        let base = path.join("state-stream-frames.jsonl");
        if base.exists() {
            let segs = discover_journal_segments(&base)
                .map_err(|e| format!("discover state-stream segments in {}: {e}", path.display()))?;
            return Ok(segs.into_iter().map(|(_, p)| p).collect());
        }
        return Err(format!(
            "state-stream-frames.jsonl not found in directory {}",
            path.display()
        ));
    }
    if !path.exists() {
        return Err(format!("state-stream frames path does not exist: {}", path.display()));
    }
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    // If a specific numbered segment like `state-stream-frames.0021.jsonl` was explicitly passed,
    // read strictly that segment; if the base file `state-stream-frames.jsonl` was passed,
    // discover all rotated segments in index order!
    let is_numbered = name
        .strip_suffix(".jsonl")
        .and_then(|stem| stem.rsplit_once('.'))
        .is_some_and(|(_, suffix)| {
            suffix.len() >= 4 && suffix.bytes().all(|b| b.is_ascii_digit())
        });
    if is_numbered {
        Ok(vec![path.to_path_buf()])
    } else {
        let segs = discover_journal_segments(path)
            .map_err(|e| format!("discover state-stream segments for {}: {e}", path.display()))?;
        Ok(segs.into_iter().map(|(_, p)| p).collect())
    }
}

fn load_state_stream_frames_bounded(
    path: &Path,
    options: &ReplayOrderflowOptions,
) -> Result<(Vec<OrderflowEvent>, usize), String> {
    let seg_paths = resolve_state_stream_segment_paths(path)?;
    let filter_stream = options.stream_filter.as_deref().map(normalize_stream_label);
    let mut out = Vec::new();
    let mut segments_read = 0usize;

    for seg_path in seg_paths {
        if options.max_events.is_some_and(|m| out.len() >= m) {
            break;
        }
        let file = File::open(&seg_path)
            .map_err(|e| format!("open {} failed: {e}", seg_path.display()))?;
        let mut reader = BufReader::with_capacity(LINE_READER_BUF_BYTES, file);
        let mut line = String::new();
        segments_read += 1;

        loop {
            line.clear();
            let n = reader
                .read_line(&mut line)
                .map_err(|e| format!("read {} failed: {e}", seg_path.display()))?;
            if n == 0 {
                break;
            }
            let trimmed = line.trim();
            if trimmed.is_empty()
                || !trimmed.contains("\"type\"")
                || !trimmed.contains("\"frame\"")
            {
                continue;
            }
            let Ok(env) = serde_json::from_str::<RecordedLineEnvelope>(trimmed) else {
                continue;
            };
            if env.record_type != "frame" {
                continue;
            }
            let Some(inner) = env.frame else {
                continue;
            };

            let stream_name = normalize_stream_label(
                if inner.stream_name.trim().is_empty() {
                    env.stream_name.as_deref().unwrap_or("bombora")
                } else {
                    inner.stream_name.as_str()
                },
            );
            if filter_stream.as_ref().is_some_and(|f| f != &stream_name) {
                continue;
            }

            let seq = if inner.seq > 0 {
                inner.seq
            } else {
                env.seq.unwrap_or(0)
            };
            if options.start_seq.is_some_and(|s| seq < s)
                || options.end_seq.is_some_and(|e| seq > e)
            {
                continue;
            }

            let target_block = inner
                .target_block
                .or_else(|| env.parent_block.map(|pb| pb.saturating_add(1)));
            if let Some(min_b) = options.from_block {
                if target_block.is_none_or(|tb| tb < min_b) {
                    continue;
                }
            }
            if let Some(max_b) = options.to_block {
                if target_block.is_none_or(|tb| tb > max_b) {
                    continue;
                }
            }

            let connection_epoch = if inner.connection_epoch > 0 {
                inner.connection_epoch
            } else {
                env.connection_epoch.unwrap_or(1).max(1)
            };
            let received_at_ms = inner.received_at_ms.max(0.0) as u64;
            let venue_input_digests = inner.venue_input_digests.map(|w| match w {
                VenueInputDigestsWire::Map(m) => m.into_iter().collect(),
                VenueInputDigestsWire::Pairs(v) => v,
            });
            let snapshot = StreamFrameSnapshot {
                stream_name: stream_name.clone(),
                ws_url: inner.ws_url,
                connection_epoch,
                seq,
                target_block,
                target_slot: inner.target_slot,
                fee_recipient: inner.fee_recipient,
                has_trusted_metadata: inner.has_trusted_metadata,
                received_at_ms: inner.received_at_ms,
                earliest_expires_at_ms: inner.earliest_expires_at_ms,
                active_venue_count: inner.active_venue_count,
                venues: inner.venues,
                priced_addresses: inner.priced_addresses,
                state_diff_addresses: inner.state_diff_addresses,
                withdrawn_addresses: inner.withdrawn_addresses,
                conflicting_addresses: inner.conflicting_addresses,
                merged_state_diff: inner.merged_state_diff,
                state_diff_digest: inner.state_diff_digest,
                slot_count: inner.slot_count,
                venue_input_digests,
            };

            out.push(OrderflowEvent {
                stream_kind: OrderflowStreamKind::StateStream,
                stream_name,
                tier: HotPoolTier::HighPriority,
                connection_epoch,
                seq,
                target_block,
                received_at_ms,
                payload: OrderflowPayload::StateStream(Box::new(snapshot)),
                cancel_token: Arc::new(AtomicBool::new(false)),
            });

            if options.max_events.is_some_and(|m| out.len() >= m) {
                break;
            }
        }
    }

    Ok((out, segments_read))
}

fn parse_sidecar_source(raw: &str) -> Option<OrderflowTxSource> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "public-mempool" | "public_mempool" | "mempool" | "simulated-call" | "simulated_call" => {
            Some(OrderflowTxSource::PublicMempool)
        }
        "mev-blocker" | "mev_blocker" => Some(OrderflowTxSource::MevBlocker),
        "servo" => Some(OrderflowTxSource::Servo),
        "mev-share" | "mev_share" => Some(OrderflowTxSource::MevShare),
        _ => None,
    }
}

fn extract_order_id_from_json_str(raw: &str) -> Option<String> {
    let val = serde_json::from_str::<Value>(raw).ok()?;
    val.as_object()?
        .get("orderId")
        .or_else(|| val.as_object()?.get("order_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn extract_tx_hash_from_json_str(raw: &str) -> Option<B256> {
    let val = serde_json::from_str::<Value>(raw).ok()?;
    let obj = val.as_object()?;
    if let Some(h) = obj
        .get("txHash")
        .or_else(|| obj.get("tx_hash"))
        .or_else(|| obj.get("hash"))
        .or_else(|| obj.get("hintHash"))
        .or_else(|| obj.get("hint_hash"))
        .and_then(Value::as_str)
        .and_then(|s| parse_b256(s).ok())
    {
        return Some(h);
    }
    if let Some(oid) = obj
        .get("orderId")
        .or_else(|| obj.get("order_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(keccak256(oid.as_bytes()));
    }
    None
}

fn decode_hex_bytes_nonempty(raw: &str) -> Option<Bytes> {
    let trimmed = raw.trim();
    let body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))?;
    if body.is_empty() || !body.len().is_multiple_of(2) {
        return None;
    }
    hex::decode(body).ok().map(Bytes::from)
}

fn is_meaningful_json_payload(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty() && trimmed != "{}" && trimmed != "[]" && trimmed != "null"
}

fn parse_sidecar_simulated_call(
    val: &Value,
    default_hash: B256,
    default_target_block: Option<u64>,
) -> Option<SimulatedCallPayload> {
    if let Ok(parsed) = serde_json::from_value::<SimulatedCallPayload>(val.clone()) {
        if !parsed.from.is_zero() && parsed.gas_limit > 0 {
            return Some(parsed);
        }
    }
    let obj = val.as_object()?;
    let tx_hash = obj
        .get("txHash")
        .or_else(|| obj.get("tx_hash"))
        .or_else(|| obj.get("hash"))
        .and_then(Value::as_str)
        .and_then(|s| parse_b256(s).ok())
        .unwrap_or(default_hash);
    let from = obj
        .get("from")
        .and_then(Value::as_str)
        .and_then(parse_address_opt)
        .filter(|a| !a.is_zero())?;
    let to = obj
        .get("to")
        .and_then(Value::as_str)
        .and_then(parse_address_opt);
    let data = match obj.get("data").or_else(|| obj.get("input")) {
        None | Some(Value::Null) => Bytes::new(),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            let body = trimmed
                .strip_prefix("0x")
                .or_else(|| trimmed.strip_prefix("0X"))?;
            if body.is_empty() {
                Bytes::new()
            } else if body.len().is_multiple_of(2) {
                Bytes::from(hex::decode(body).ok()?)
            } else {
                return None;
            }
        }
        Some(_) => return None,
    };
    let value = match obj.get("value") {
        None | Some(Value::Null) => U256::ZERO,
        Some(Value::Number(n)) => U256::from(n.as_u64()?),
        Some(Value::String(s)) => {
            let t = s.trim();
            if let Some(h) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
                if h.is_empty() {
                    U256::ZERO
                } else {
                    U256::from_str_radix(h, 16).ok()?
                }
            } else {
                U256::from_str_radix(t, 10).ok()?
            }
        }
        Some(_) => return None,
    };
    let gas_limit = obj
        .get("gasLimit")
        .or_else(|| obj.get("gas_limit"))
        .or_else(|| obj.get("gas"))
        .and_then(|v| match v {
            Value::Number(n) => n.as_u64(),
            Value::String(s) => parse_u64_quantity(s).ok(),
            _ => None,
        })
        .filter(|&g| g > 0)?;
    let max_fee_per_gas_wei = obj
        .get("maxFeePerGasWei")
        .or_else(|| obj.get("max_fee_per_gas_wei"))
        .or_else(|| obj.get("maxFeePerGas"))
        .or_else(|| obj.get("gasPrice"))
        .and_then(|v| match v {
            Value::Number(n) => n.as_u64().map(u128::from),
            Value::String(s) => parse_u128_quantity(s).ok(),
            _ => None,
        })
        .unwrap_or(0);
    let nonce = obj
        .get("nonce")
        .and_then(|v| match v {
            Value::Number(n) => n.as_u64(),
            Value::String(s) => parse_u64_quantity(s).ok(),
            _ => None,
        })
        .unwrap_or(0);
    let target_block = obj
        .get("targetBlock")
        .or_else(|| obj.get("target_block"))
        .and_then(|v| match v {
            Value::Number(n) => n.as_u64(),
            Value::String(s) => parse_u64_quantity(s).ok(),
            _ => None,
        })
        .or(default_target_block);
    Some(SimulatedCallPayload {
        tx_hash,
        from,
        to,
        data,
        value,
        gas_limit,
        max_fee_per_gas_wei,
        nonce,
        target_block,
    })
}

#[derive(Debug, Clone)]
struct ParsedSidecarPayload {
    source: OrderflowTxSource,
    tx_hash: B256,
    target_block: Option<u64>,
    seen_at_ms: u64,
    from: Address,
    to: Option<Address>,
    raw_tx: Option<Bytes>,
    simulated_call: Option<SimulatedCallPayload>,
    hint_json: Option<String>,
    order_id: Option<String>,
    raw_payload: Option<String>,
    logs_json: Option<String>,
}

#[derive(Debug, Default)]
struct SidecarPayloadIndex {
    by_source_and_hash: HashMap<(OrderflowTxSource, B256), ParsedSidecarPayload>,
    by_hash: HashMap<B256, ParsedSidecarPayload>,
    ordered: Vec<ParsedSidecarPayload>,
}

impl SidecarPayloadIndex {
    fn get(&self, source: OrderflowTxSource, tx_hash: B256) -> Option<&ParsedSidecarPayload> {
        self.by_source_and_hash
            .get(&(source, tx_hash))
            .or_else(|| self.by_hash.get(&tx_hash).filter(|p| p.source == source))
    }
}

fn discover_sidecar_path(
    journal_path: &Path,
    explicit: Option<&PathBuf>,
) -> Result<Option<PathBuf>, String> {
    if let Some(p) = explicit {
        if !p.exists() {
            return Err(format!(
                "orderflow payloads sidecar path does not exist: {}",
                p.display()
            ));
        }
        return Ok(Some(p.clone()));
    }
    let mut candidates = Vec::new();
    if journal_path.is_dir() {
        candidates.push(journal_path.join("payloads.jsonl"));
        candidates.push(journal_path.join("orderflow-payloads.jsonl"));
        if let Some(parent) = journal_path.parent() {
            candidates.push(parent.join("orderflow-payloads.jsonl"));
        }
    } else if let Some(parent) = journal_path.parent() {
        candidates.push(parent.join("payloads.jsonl"));
        candidates.push(parent.join("orderflow-payloads.jsonl"));
        if let Some(grandparent) = parent.parent() {
            candidates.push(grandparent.join("orderflow-payloads.jsonl"));
        }
    }
    Ok(candidates.into_iter().find(|p| p.is_file()))
}

fn load_sidecar_payload_index(path: &Path) -> Result<SidecarPayloadIndex, String> {
    let file = File::open(path)
        .map_err(|e| format!("open orderflow payload sidecar {} failed: {e}", path.display()))?;
    let mut reader = BufReader::with_capacity(LINE_READER_BUF_BYTES, file);
    let mut line = String::new();
    let mut index = SidecarPayloadIndex::default();

    loop {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("read orderflow payload sidecar {} failed: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(obj) = val.as_object() else {
            continue;
        };

        // G-03: Primary deserialization path via ONE canonical `CanonicalOrderflowPayloadRecord`
        // schema (supporting both camelCase and snake_case + legacy field aliases), with fallback
        // to unstructured JSON object parsing for older pre-canonical records (e.g. non-string
        // `mevShareHintJson` / `callInputJson` objects).
        let parsed = if let Ok(canon) =
            serde_json::from_value::<CanonicalOrderflowPayloadRecord>(val.clone())
        {
            let Some(source) = parse_sidecar_source(&canon.stream_source) else {
                continue;
            };
            let head_block = (canon.head_block > 0).then_some(canon.head_block);
            let raw_tx = canon
                .raw_tx_hex
                .as_deref()
                .and_then(decode_hex_bytes_nonempty);
            let raw_json = canon
                .raw_json
                .filter(|s| is_meaningful_json_payload(s));
            let mev_share_hint_json = canon
                .mev_share_hint_json
                .filter(|s| is_meaningful_json_payload(s));
            let order_id = obj
                .get("orderId")
                .or_else(|| obj.get("order_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| raw_json.as_deref().and_then(extract_order_id_from_json_str));
            let simulated_call = canon.simulated_call.or_else(|| {
                obj.get("callInputJson")
                    .or_else(|| obj.get("call_input_json"))
                    .and_then(|v| {
                        let fallback_h = canon
                            .tx_hash
                            .as_deref()
                            .and_then(|s| parse_b256(s).ok())
                            .unwrap_or(B256::ZERO);
                        parse_sidecar_simulated_call(v, fallback_h, canon.target_block)
                    })
            });
            let target_block = canon
                .target_block
                .or_else(|| simulated_call.as_ref().and_then(|s| s.target_block))
                .or_else(|| head_block.map(|hb| hb.saturating_add(1)));
            let tx_hash = canon
                .tx_hash
                .as_deref()
                .and_then(|s| parse_b256(s).ok())
                .or_else(|| simulated_call.as_ref().map(|s| s.tx_hash))
                .or_else(|| raw_tx.as_ref().map(|b| keccak256(b.as_ref())))
                .or_else(|| raw_json.as_deref().and_then(extract_tx_hash_from_json_str))
                .or_else(|| {
                    mev_share_hint_json
                        .as_deref()
                        .and_then(extract_tx_hash_from_json_str)
                })
                .or_else(|| raw_json.as_deref().map(|s| keccak256(s.as_bytes())))
                .or_else(|| {
                    mev_share_hint_json
                        .as_deref()
                        .map(|s| keccak256(s.as_bytes()))
                });
            let Some(tx_hash) = tx_hash else {
                continue;
            };
            let explicit_from = obj
                .get("from")
                .and_then(Value::as_str)
                .and_then(parse_address_opt);
            let explicit_to = obj
                .get("to")
                .and_then(Value::as_str)
                .and_then(parse_address_opt);
            let (from, to) = match (explicit_from, explicit_to, raw_tx.as_ref()) {
                (Some(f), t, _) => (f, t),
                (None, t, Some(raw)) => {
                    if let Ok(decoded) = mev_revm::victim_tx::decode_signed_raw_tx(raw.as_ref(), 0) {
                        (decoded.sender, t.or_else(|| decoded.to()))
                    } else {
                        (Address::ZERO, t)
                    }
                }
                (None, t, None) => (Address::ZERO, t),
            };
            let hint_json = match source {
                OrderflowTxSource::MevBlocker => raw_json.clone(),
                _ => obj
                    .get("hintJson")
                    .or_else(|| obj.get("hint_json"))
                    .or_else(|| obj.get("hint"))
                    .and_then(|v| match v {
                        Value::String(s) => Some(s.clone()),
                        other if !other.is_null() => serde_json::to_string(other).ok(),
                        _ => None,
                    })
                    .filter(|s| is_meaningful_json_payload(s)),
            };
            let raw_payload = match source {
                OrderflowTxSource::Servo => raw_json.clone(),
                _ => obj
                    .get("rawPayload")
                    .or_else(|| obj.get("raw_payload"))
                    .or_else(|| obj.get("rawPayloadJson"))
                    .or_else(|| obj.get("raw_payload_json"))
                    .or_else(|| obj.get("payload"))
                    .and_then(|v| match v {
                        Value::String(s) => Some(s.clone()),
                        other if !other.is_null() => serde_json::to_string(other).ok(),
                        _ => None,
                    })
                    .filter(|s| is_meaningful_json_payload(s)),
            };
            let logs_json = mev_share_hint_json.or_else(|| {
                if source == OrderflowTxSource::MevShare {
                    raw_json
                } else {
                    None
                }
            });
            ParsedSidecarPayload {
                source,
                tx_hash,
                target_block,
                seen_at_ms: canon.observed_at_ms,
                from,
                to,
                raw_tx,
                simulated_call,
                hint_json,
                order_id,
                raw_payload,
                logs_json,
            }
        } else {
            let Some(source) = obj
                .get("streamSource")
                .or_else(|| obj.get("stream_source"))
                .or_else(|| obj.get("source"))
                .or_else(|| obj.get("stream"))
                .or_else(|| obj.get("streamName"))
                .and_then(Value::as_str)
                .and_then(parse_sidecar_source)
            else {
                continue;
            };
            let head_block = obj
                .get("headBlock")
                .or_else(|| obj.get("head_block"))
                .and_then(|v| v.as_u64());
            let target_block = obj
                .get("targetBlock")
                .or_else(|| obj.get("target_block"))
                .and_then(|v| v.as_u64())
                .or_else(|| head_block.map(|hb| hb.saturating_add(1)));
            let seen_at_ms = obj
                .get("observedAtMs")
                .or_else(|| obj.get("observed_at_ms"))
                .or_else(|| obj.get("seenAtMs"))
                .or_else(|| obj.get("seen_at_ms"))
                .or_else(|| obj.get("receivedAtMs"))
                .or_else(|| obj.get("received_at_ms"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            let raw_tx = obj
                .get("rawTxHex")
                .or_else(|| obj.get("raw_tx_hex"))
                .or_else(|| obj.get("rawTx"))
                .or_else(|| obj.get("raw_tx"))
                .and_then(Value::as_str)
                .and_then(decode_hex_bytes_nonempty);
            let raw_json_field = obj
                .get("rawJson")
                .or_else(|| obj.get("raw_json"))
                .or_else(|| obj.get("rawPayloadJson"))
                .or_else(|| obj.get("raw_payload_json"))
                .and_then(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    other if !other.is_null() => serde_json::to_string(other).ok(),
                    _ => None,
                })
                .filter(|s| is_meaningful_json_payload(s));
            let fallback_hash = obj
                .get("txHash")
                .or_else(|| obj.get("tx_hash"))
                .or_else(|| obj.get("hash"))
                .or_else(|| obj.get("hintHash"))
                .or_else(|| obj.get("hint_hash"))
                .and_then(Value::as_str)
                .and_then(|s| parse_b256(s).ok())
                .or_else(|| raw_tx.as_ref().map(|b| keccak256(b.as_ref())))
                .or_else(|| raw_json_field.as_deref().and_then(extract_tx_hash_from_json_str));
            let simulated_call = obj
                .get("simulatedCall")
                .or_else(|| obj.get("simulated_call"))
                .or_else(|| obj.get("callInputJson"))
                .or_else(|| obj.get("call_input_json"))
                .or_else(|| obj.get("callInput"))
                .or_else(|| obj.get("call_input"))
                .and_then(|v| {
                    parse_sidecar_simulated_call(
                        v,
                        fallback_hash.unwrap_or(B256::ZERO),
                        target_block,
                    )
                });
            let Some(tx_hash) =
                fallback_hash.or_else(|| simulated_call.as_ref().map(|s| s.tx_hash))
            else {
                continue;
            };
            let explicit_from = obj
                .get("from")
                .and_then(Value::as_str)
                .and_then(parse_address_opt);
            let explicit_to = obj
                .get("to")
                .and_then(Value::as_str)
                .and_then(parse_address_opt);
            let (from, to) = match (explicit_from, explicit_to, raw_tx.as_ref()) {
                (Some(f), t, _) => (f, t),
                (None, t, Some(raw)) => {
                    if let Ok(decoded) = mev_revm::victim_tx::decode_signed_raw_tx(raw.as_ref(), 0) {
                        (decoded.sender, t.or_else(|| decoded.to()))
                    } else {
                        (Address::ZERO, t)
                    }
                }
                (None, t, None) => (Address::ZERO, t),
            };
            let hint_json = obj
                .get("hintJson")
                .or_else(|| obj.get("hint_json"))
                .or_else(|| obj.get("hint"))
                .and_then(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    other if !other.is_null() => serde_json::to_string(other).ok(),
                    _ => None,
                })
                .filter(|s| is_meaningful_json_payload(s))
                .or_else(|| {
                    if source == OrderflowTxSource::MevBlocker {
                        raw_json_field.clone()
                    } else {
                        None
                    }
                });
            let raw_payload = obj
                .get("rawPayload")
                .or_else(|| obj.get("raw_payload"))
                .or_else(|| obj.get("payload"))
                .and_then(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    other if !other.is_null() => serde_json::to_string(other).ok(),
                    _ => None,
                })
                .filter(|s| is_meaningful_json_payload(s))
                .or_else(|| {
                    if source == OrderflowTxSource::Servo {
                        raw_json_field.clone()
                    } else {
                        None
                    }
                });
            let order_id = obj
                .get("orderId")
                .or_else(|| obj.get("order_id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| raw_payload.as_deref().and_then(extract_order_id_from_json_str));
            let logs_json = obj
                .get("mevShareHintJson")
                .or_else(|| obj.get("mev_share_hint_json"))
                .or_else(|| obj.get("logsJson"))
                .or_else(|| obj.get("logs_json"))
                .or_else(|| obj.get("mevShareHint"))
                .or_else(|| obj.get("mev_share_hint"))
                .or_else(|| obj.get("logs"))
                .and_then(|v| match v {
                    Value::String(s) => Some(s.clone()),
                    other if !other.is_null() => serde_json::to_string(other).ok(),
                    _ => None,
                })
                .filter(|s| is_meaningful_json_payload(s));
            ParsedSidecarPayload {
                source,
                tx_hash,
                target_block,
                seen_at_ms,
                from,
                to,
                raw_tx,
                simulated_call,
                hint_json,
                order_id,
                raw_payload,
                logs_json,
            }
        };

        index
            .by_source_and_hash
            .insert((parsed.source, parsed.tx_hash), parsed.clone());
        index.by_hash.insert(parsed.tx_hash, parsed.clone());
        // For SERVO records, also index by keccak256(order_id) so binary journals keyed by either
        // nested victim txHash OR order_id hash match seamlessly!
        if parsed.source == OrderflowTxSource::Servo {
            if let Some(ref oid) = parsed.order_id {
                let oid_hash = keccak256(oid.as_bytes());
                index
                    .by_source_and_hash
                    .entry((parsed.source, oid_hash))
                    .or_insert_with(|| parsed.clone());
                index.by_hash.entry(oid_hash).or_insert_with(|| parsed.clone());
            }
        }
        index.ordered.push(parsed);
    }

    Ok(index)
}

enum ReconstructedJournalPayload {
    CompleteEvent(OrderflowStreamKind, OrderflowPayload),
    IncompletePlaceholder(OrderflowStreamKind, OrderflowPayload),
}

fn reconstruct_journal_payload(
    source: OrderflowTxSource,
    tx_hash: B256,
    target_block: u64,
    sidecar: Option<&ParsedSidecarPayload>,
) -> ReconstructedJournalPayload {
    match source {
        OrderflowTxSource::PublicMempool => {
            if let Some(sc) = sidecar {
                if let Some(ref raw_tx) = sc.raw_tx {
                    return ReconstructedJournalPayload::CompleteEvent(
                        OrderflowStreamKind::PublicMempool,
                        OrderflowPayload::PublicMempool {
                            tx_hash,
                            from: sc.from,
                            to: sc.to,
                            raw_tx: raw_tx.clone(),
                        },
                    );
                }
                if let Some(ref sim) = sc.simulated_call {
                    // G-03: Emit `OrderflowPayload::SimulatedCall` DIRECTLY into the replay
                    // `OrderflowEvent` stream (NOT into a disconnected side list!).
                    return ReconstructedJournalPayload::CompleteEvent(
                        OrderflowStreamKind::PublicMempool,
                        OrderflowPayload::SimulatedCall(sim.clone()),
                    );
                }
            }
            ReconstructedJournalPayload::IncompletePlaceholder(
                OrderflowStreamKind::PublicMempool,
                OrderflowPayload::PublicMempool {
                    tx_hash,
                    from: Address::ZERO,
                    to: None,
                    raw_tx: Bytes::new(),
                },
            )
        }
        OrderflowTxSource::MevBlocker => {
            if let Some(hint_json) = sidecar.and_then(|sc| sc.hint_json.clone()) {
                return ReconstructedJournalPayload::CompleteEvent(
                    OrderflowStreamKind::MevBlocker,
                    OrderflowPayload::MevBlocker { tx_hash, hint_json },
                );
            }
            ReconstructedJournalPayload::IncompletePlaceholder(
                OrderflowStreamKind::MevBlocker,
                OrderflowPayload::MevBlocker {
                    tx_hash,
                    hint_json: "{}".to_string(),
                },
            )
        }
        OrderflowTxSource::Servo => {
            if let Some(sc) = sidecar {
                if let Some(ref raw_payload) = sc.raw_payload {
                    let order_id = sc
                        .order_id
                        .clone()
                        .unwrap_or_else(|| format!("{tx_hash:#x}"));
                    return ReconstructedJournalPayload::CompleteEvent(
                        OrderflowStreamKind::Servo,
                        OrderflowPayload::Servo {
                            order_id,
                            target_block: sc.target_block.unwrap_or(target_block),
                            raw_payload: raw_payload.clone(),
                        },
                    );
                }
            }
            ReconstructedJournalPayload::IncompletePlaceholder(
                OrderflowStreamKind::Servo,
                OrderflowPayload::Servo {
                    order_id: format!("{tx_hash:#x}"),
                    target_block,
                    raw_payload: "{}".to_string(),
                },
            )
        }
        OrderflowTxSource::MevShare => {
            if let Some(logs_json) = sidecar.and_then(|sc| sc.logs_json.clone()) {
                return ReconstructedJournalPayload::CompleteEvent(
                    OrderflowStreamKind::MevShare,
                    OrderflowPayload::MevShare {
                        hint_hash: tx_hash,
                        logs_json,
                    },
                );
            }
            ReconstructedJournalPayload::IncompletePlaceholder(
                OrderflowStreamKind::MevShare,
                OrderflowPayload::MevShare {
                    hint_hash: tx_hash,
                    logs_json: "[]".to_string(),
                },
            )
        }
    }
}

fn load_orderflow_journal_events(
    path: &Path,
    options: &ReplayOrderflowOptions,
    max_events: Option<usize>,
) -> Result<OrderflowJournalLoadResult, String> {
    let (records, segs) = if path.is_dir() {
        let stats = read_orderflow_journal_dir(path)?;
        let seg_count = std::fs::read_dir(path)
            .map(|rd| {
                rd.flatten()
                    .filter(|e| {
                        e.file_name()
                            .to_string_lossy()
                            .ends_with(".bin")
                    })
                    .count()
            })
            .unwrap_or(0);
        (stats.records, seg_count)
    } else {
        let raw = std::fs::read(path)
            .map_err(|e| format!("read orderflow journal {} failed: {e}", path.display()))?;
        let stats = decode_orderflow_buffer_with_stats(&raw);
        (stats.records, 1)
    };

    let sidecar_index = match discover_sidecar_path(path, options.orderflow_payloads_path.as_ref())? {
        Some(sc_path) => Some(load_sidecar_payload_index(&sc_path)?),
        None => None,
    };

    let filter_stream = options.stream_filter.as_deref().map(normalize_stream_label);
    let mut res = OrderflowJournalLoadResult {
        segments_read: segs,
        ..OrderflowJournalLoadResult::default()
    };
    let mut seq = 0u64;

    for rec in records {
        if max_events.is_some_and(|m| res.events.len() >= m) {
            break;
        }
        let OrderflowJournalRecord::TxAdmitted {
            source,
            head_block,
            seen_at_ms,
            hash,
        } = rec
        else {
            continue;
        };

        let target_block = u64::from(head_block).saturating_add(1);
        if options.from_block.is_some_and(|min_b| target_block < min_b)
            || options.to_block.is_some_and(|max_b| target_block > max_b)
        {
            continue;
        }

        let stream_name = source.as_str().to_string();
        if filter_stream.as_ref().is_some_and(|f| f != &stream_name) {
            continue;
        }

        let tx_hash = B256::from(hash);
        let sidecar = sidecar_index.as_ref().and_then(|idx| idx.get(source, tx_hash));
        match reconstruct_journal_payload(source, tx_hash, target_block, sidecar) {
            ReconstructedJournalPayload::CompleteEvent(stream_kind, payload) => {
                seq += 1;
                res.reconstructed_sidecar_payloads += 1;
                if let OrderflowPayload::SimulatedCall(ref sim) = payload {
                    res.simulated_calls.push(sim.clone());
                }
                res.events.push(OrderflowEvent {
                    stream_kind,
                    stream_name,
                    tier: stream_kind.hot_pool_tier(),
                    connection_epoch: 1,
                    seq,
                    target_block: Some(target_block),
                    received_at_ms: seen_at_ms,
                    payload,
                    cancel_token: Arc::new(AtomicBool::new(false)),
                });
            }
            ReconstructedJournalPayload::IncompletePlaceholder(stream_kind, payload) => {
                res.incomplete_payload_provenance_events += 1;
                if options.require_complete_payload_provenance {
                    res.dropped_incomplete_payload_events += 1;
                    continue;
                }
                seq += 1;
                res.events.push(OrderflowEvent {
                    stream_kind,
                    stream_name,
                    tier: stream_kind.hot_pool_tier(),
                    connection_epoch: 1,
                    seq,
                    target_block: Some(target_block),
                    received_at_ms: seen_at_ms,
                    payload,
                    cancel_token: Arc::new(AtomicBool::new(false)),
                });
            }
        }
    }

    Ok(res)
}

fn load_standalone_sidecar_events(
    path: &Path,
    options: &ReplayOrderflowOptions,
    max_events: Option<usize>,
) -> Result<OrderflowJournalLoadResult, String> {
    let index = load_sidecar_payload_index(path)?;
    let filter_stream = options.stream_filter.as_deref().map(normalize_stream_label);
    let mut res = OrderflowJournalLoadResult {
        segments_read: 1,
        ..OrderflowJournalLoadResult::default()
    };
    let mut seq = 0u64;

    for sc in &index.ordered {
        if max_events.is_some_and(|m| res.events.len() >= m) {
            break;
        }
        let target_block = sc.target_block.unwrap_or(0);
        if options.from_block.is_some_and(|min_b| target_block < min_b)
            || options.to_block.is_some_and(|max_b| target_block > max_b)
        {
            continue;
        }
        let stream_name = sc.source.as_str().to_string();
        if filter_stream.as_ref().is_some_and(|f| f != &stream_name) {
            continue;
        }
        match reconstruct_journal_payload(sc.source, sc.tx_hash, target_block, Some(sc)) {
            ReconstructedJournalPayload::CompleteEvent(stream_kind, payload) => {
                seq += 1;
                res.reconstructed_sidecar_payloads += 1;
                if let OrderflowPayload::SimulatedCall(ref sim) = payload {
                    res.simulated_calls.push(sim.clone());
                }
                res.events.push(OrderflowEvent {
                    stream_kind,
                    stream_name,
                    tier: stream_kind.hot_pool_tier(),
                    connection_epoch: 1,
                    seq,
                    target_block: (target_block > 0).then_some(target_block),
                    received_at_ms: sc.seen_at_ms,
                    payload,
                    cancel_token: Arc::new(AtomicBool::new(false)),
                });
            }
            ReconstructedJournalPayload::IncompletePlaceholder(_, _) => {
                res.incomplete_payload_provenance_events += 1;
                res.dropped_incomplete_payload_events += 1;
            }
        }
    }
    Ok(res)
}

// ============================================================================
// Standardized Persistent Tape Manifest (`C12.1`)
// ============================================================================

/// Default persistent NVMe tape directory (`eunice`-owned under `/opt/mev-cloud/golden-stage0/`,
/// NEVER ephemeral `/mnt/reth`), overridable via `MEV_TEST_TAPE_DIR` or `--tape-dir`.
pub const DEFAULT_PERSISTENT_TAPE_DIR: &str = "/opt/mev-cloud/golden-stage0/tapes/latest";

/// Canonical schema version string for C12.1 persistent tape manifests.
pub const TAPE_MANIFEST_SCHEMA_V1: &str = "c12.tape.manifest.v1";

/// Self-contained persistent tape metadata (`<tape_dir>/manifest.json`).
///
/// Deserializes both camelCase and snake_case keys and strictly ignores any unknown future fields
/// added in later live runs so older replay harnesses and tests never break on new log/manifest
/// telemetry fields.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TapeManifest {
    #[serde(alias = "schema_version")]
    pub schema: String,
    #[serde(alias = "created_at_utc")]
    pub created_at_utc: String,
    #[serde(alias = "binary_git_sha")]
    pub binary_git_sha: String,
    #[serde(alias = "ready_manifest_commit")]
    pub ready_manifest_commit: Option<String>,
    #[serde(alias = "block_min")]
    pub block_min: u64,
    #[serde(alias = "block_max")]
    pub block_max: u64,
    #[serde(alias = "blocks_count")]
    pub blocks_count: u64,
    #[serde(alias = "frames_count")]
    pub frames_count: u64,
    #[serde(alias = "sqlite_path")]
    pub sqlite_path: Option<String>,
    #[serde(alias = "frames_path")]
    pub frames_path: Option<String>,
    #[serde(alias = "orderflow_dir")]
    pub orderflow_dir: Option<String>,
    #[serde(alias = "ready_dir")]
    pub ready_dir: Option<String>,
    #[serde(alias = "release_dir")]
    pub release_dir: Option<String>,
    #[serde(default, alias = "initial_quote_overlay_path")]
    pub initial_quote_overlay_path: Option<String>,
    #[serde(default, alias = "logs_path")]
    pub logs_path: Option<String>,
}

impl TapeManifest {
    fn resolve_member_path(tape_dir: &Path, raw: Option<&str>, fallback: &str) -> Option<PathBuf> {
        if let Some(p) = raw.map(str::trim).filter(|s| !s.is_empty()) {
            let pb = PathBuf::from(p);
            let resolved = if pb.is_absolute() {
                pb
            } else {
                tape_dir.join(pb)
            };
            if resolved.exists() {
                return Some(resolved);
            }
        }
        let default_candidate = tape_dir.join(fallback);
        default_candidate.exists().then_some(default_candidate)
    }

    pub fn resolve_sqlite_path(&self, tape_dir: &Path) -> Option<PathBuf> {
        Self::resolve_member_path(
            tape_dir,
            self.sqlite_path.as_deref(),
            "state-snapshot.sqlite",
        )
    }

    pub fn resolve_frames_path(&self, tape_dir: &Path) -> Option<PathBuf> {
        Self::resolve_member_path(
            tape_dir,
            self.frames_path.as_deref(),
            "state-stream-frames.jsonl",
        )
    }

    pub fn resolve_orderflow_dir(&self, tape_dir: &Path) -> Option<PathBuf> {
        Self::resolve_member_path(
            tape_dir,
            self.orderflow_dir.as_deref(),
            "orderflow-journal",
        )
    }

    pub fn resolve_ready_dir(&self, tape_dir: &Path) -> Option<PathBuf> {
        Self::resolve_member_path(tape_dir, self.ready_dir.as_deref(), "ready")
    }

    pub fn resolve_release_dir(&self, tape_dir: &Path) -> Option<PathBuf> {
        Self::resolve_member_path(tape_dir, self.release_dir.as_deref(), "release")
    }

    pub fn resolve_initial_quote_overlay_path(&self, tape_dir: &Path) -> Option<PathBuf> {
        Self::resolve_member_path(
            tape_dir,
            self.initial_quote_overlay_path.as_deref(),
            "initial-quote-overlay.json",
        )
    }

    pub fn resolve_logs_path(&self, tape_dir: &Path) -> Option<PathBuf> {
        Self::resolve_member_path(tape_dir, self.logs_path.as_deref(), "logs.jsonl")
    }
}

/// Resolves the active tape directory honoring `--tape-dir` > `MEV_TEST_TAPE_DIR` >
/// [`DEFAULT_PERSISTENT_TAPE_DIR`].
pub fn resolve_default_tape_dir(cli_tape_dir: Option<&Path>, env_tape_dir: Option<&str>) -> PathBuf {
    if let Some(p) = cli_tape_dir {
        return p.to_path_buf();
    }
    if let Some(raw) = env_tape_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(raw);
    }
    PathBuf::from(DEFAULT_PERSISTENT_TAPE_DIR)
}

/// Loads `<tape_dir>/manifest.json` (or a direct manifest file path), strictly ignoring any
/// unknown newly-added fields for forward compatibility across live iterations.
pub fn load_tape_manifest(tape_dir: &Path) -> Result<TapeManifest, String> {
    let manifest_path = if tape_dir.is_file() {
        tape_dir.to_path_buf()
    } else {
        tape_dir.join("manifest.json")
    };
    let text = std::fs::read_to_string(&manifest_path)
        .map_err(|e| format!("read tape manifest '{}': {e}", manifest_path.display()))?;
    serde_json::from_str::<TapeManifest>(&text)
        .map_err(|e| format!("parse tape manifest '{}': {e}", manifest_path.display()))
}

/// Atomically writes `<tape_dir>/manifest.json`.
pub fn write_tape_manifest(tape_dir: &Path, manifest: &TapeManifest) -> Result<PathBuf, String> {
    std::fs::create_dir_all(tape_dir)
        .map_err(|e| format!("create tape dir '{}': {e}", tape_dir.display()))?;
    let manifest_path = tape_dir.join("manifest.json");
    let tmp_path = tape_dir.join(format!(".manifest.json.tmp.{}", std::process::id()));
    let json = serde_json::to_string_pretty(manifest)
        .map_err(|e| format!("serialize tape manifest: {e}"))?;
    std::fs::write(&tmp_path, format!("{json}\n"))
        .map_err(|e| format!("write temp manifest '{}': {e}", tmp_path.display()))?;
    std::fs::rename(&tmp_path, &manifest_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        format!("rename tape manifest '{}': {e}", manifest_path.display())
    })?;
    Ok(manifest_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c12_1_tape_loader_ignores_unknown_live_fields() {
        let dir = std::env::temp_dir().join(format!(
            "mev_c12_1_tape_unknown_fields_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("mkdir temp tape dir");

        // 1. Feed `manifest.json` containing arbitrary future unknown fields (nested objects,
        //    arrays, booleans, numbers) + mixed camelCase/snake_case keys.
        let manifest_json = r#"{
            "schema": "c12.tape.manifest.v1",
            "createdAtUtc": "2026-12-28T05:00:00Z",
            "binaryGitSha": "1aa7b9c257ec",
            "readyManifestCommit": "729c7db18cdd",
            "blockMin": 26800100,
            "blockMax": 26800124,
            "blocksCount": 25,
            "framesCount": 5842,
            "sqlitePath": "state-snapshot.sqlite",
            "framesPath": "state-stream-frames.jsonl",
            "orderflowDir": "orderflow-journal",
            "readyDir": "ready",
            "releaseDir": "release",
            "futureLiveMetricV99": { "nested": [1, 2, 3], "cpuBudget": 16 },
            "experimentalSchedulerMode": "c13-ultra"
        }"#;
        std::fs::write(dir.join("manifest.json"), manifest_json).expect("write manifest");
        let manifest = load_tape_manifest(&dir).expect("load_tape_manifest must ignore unknown fields");
        assert_eq!(manifest.schema, "c12.tape.manifest.v1");
        assert_eq!(manifest.binary_git_sha, "1aa7b9c257ec");
        assert_eq!(manifest.ready_manifest_commit.as_deref(), Some("729c7db18cdd"));
        assert_eq!(manifest.block_min, 26_800_100);
        assert_eq!(manifest.block_max, 26_800_124);
        assert_eq!(manifest.blocks_count, 25);
        assert_eq!(manifest.frames_count, 5_842);

        // 2. Feed `state-stream-frames.jsonl` with arbitrary unknown top-level & nested fields
        //    (including spaced `"type": "frame"` formatting!).
        let frames_path = dir.join("state-stream-frames.jsonl");
        let frames_jsonl = concat!(
            r#"{"type": "frame", "streamName": "bombora", "connectionEpoch": 3, "seq": 42, "parentBlock": 26800100, "unknownEnvelopeTelemetry": {"cpuUs": 999, "rssKb": 420000}, "frame": {"streamName": "bombora", "wsUrl": "wss://bombora.example", "connectionEpoch": 3, "seq": 42, "targetBlock": 26800101, "receivedAtMs": 1798500000123.0, "earliestExpiresAtMs": 1798500005123.0, "activeVenueCount": 1, "venues": [], "pricedAddresses": ["0x0000000000000000000000000000000000001111"], "stateDiffAddresses": [], "withdrawnAddresses": [], "conflictingAddresses": [], "mergedStateDiff": {}, "stateDiffDigest": "0x0000000000000000000000000000000000000000000000000000000000000001", "slotCount": 0, "futureCausalV2": {"admWaitUs": 12, "wkWaitUs": 4}, "extraFlags": ["a", "b"]}}"#,
            "\n",
            r#"{"type":"policy","futurePolicyField":true}"#,
            "\n"
        );
        std::fs::write(&frames_path, frames_jsonl).expect("write frames");

        // 3. Feed `orderflow-payloads.jsonl` with arbitrary unknown live sidecar fields!
        let payloads_path = dir.join("orderflow-payloads.jsonl");
        let payloads_jsonl = concat!(
            r#"{"streamSource":"mev-blocker","txHash":"0x1111111111111111111111111111111111111111111111111111111111111111","headBlock":26800100,"targetBlock":26800101,"observedAtMs":1798500000200,"rawJson":"{\"hint\":\"ok\"}","futureSidecarTelemetry":{"decodeUs":17},"unknownTags":["x"]}"#,
            "\n"
        );
        std::fs::write(&payloads_path, payloads_jsonl).expect("write payloads");

        let feed = ReplayOrderflowFeed::from_options(ReplayOrderflowOptions {
            state_stream_frames_path: Some(frames_path),
            orderflow_payloads_path: Some(payloads_path),
            timing_mode: ReplayTimingMode::Sequential,
            ..ReplayOrderflowOptions::default()
        })
        .expect("ReplayOrderflowFeed must ignore unknown live fields losslessly");

        let m = feed.metrics();
        assert_eq!(m.loaded_state_stream_frames, 1);
        assert_eq!(m.loaded_orderflow_journal_events, 1);
        assert_eq!(m.reconstructed_sidecar_payloads, 1);
        assert!(!m.payload_provenance_incomplete);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
