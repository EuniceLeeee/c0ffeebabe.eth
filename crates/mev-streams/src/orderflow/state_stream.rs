//! Live `StateStreamOrderflowFeed`: pure Tokio TLS `wss://` State-Stream feed built directly on
//! top of `ws_stream.rs` + `state_stream_codec.rs` + `QuoteVersionTracker` (`P0-11`) with
//! Latest-Wins coalescing, `< 1 ms` `cancel_token` preemption, and RFC 6455 `Ping -> Pong < 5 ms`.
//!
//! Pure Tokio/rustls transport without legacy hot-pipeline coupling or sync CPU/MDBX calls on Tokio threads (`R-26`).

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

use alloy_primitives::B256;
use mev_contracts::{
    AsyncInputJournalWriter, BoxFuture, ObservedAddressRecord, OrderflowEvent, OrderflowFeed,
    OrderflowStreamKind, QuoteDependencyCheckRequest, QuoteDependencyCheckResult,
    QuoteVersionSyncSink, RuntimeClock, StateStreamEndpointConfig, StreamFrameSnapshot,
};
use tokio::sync::{watch, Notify};
use tokio::task::JoinHandle;

use crate::ws_stream::{
    ensure_rustls_crypto_provider, normalize_stream_label, read_ok, run_state_stream_ws_loop,
    write_ok, StateStreamIngestOutcome, StateStreamIngressSlot, StreamConnectionStatus,
    WsTransportOptions, DEFAULT_HANDSHAKE_TIMEOUT_MS, DEFAULT_RECONNECT_BASE_MS,
    DEFAULT_RECONNECT_MAX_MS,
};

/// Configuration for [`StateStreamOrderflowFeed`].
#[derive(Clone)]
pub struct StateStreamFeedConfig {
    pub endpoints: Vec<StateStreamEndpointConfig>,
    pub protected_addresses: Vec<String>,
    pub reconnect_base_ms: u64,
    pub reconnect_max_ms: u64,
    pub handshake_timeout_ms: u64,
    /// Business frame watchdog in milliseconds (`0` disables watchdog; RFC 6455 Ping never resets it).
    pub watchdog_timeout_ms: u64,
    /// Optional custom TLS CA PEM (`rustls` + `ring`, ZERO OpenSSL).
    pub custom_tls_ca_pem: Option<String>,
    pub require_trusted_metadata_for_wave: bool,
    /// Authoritative synchronous quote-version observer sink bridged to `R2OverlayCoordinator`'s
    /// `GuardedOverlayStore` (`P0-09`).
    pub version_sync_sink: Option<Arc<dyn QuoteVersionSyncSink>>,
    /// Optional non-blocking raw-wire `InputJournal` writer tapped BEFORE decoding.
    pub input_journal: Option<Arc<AsyncInputJournalWriter>>,
}

impl std::fmt::Debug for StateStreamFeedConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StateStreamFeedConfig")
            .field("endpoints", &self.endpoints)
            .field("protected_addresses", &self.protected_addresses)
            .field("reconnect_base_ms", &self.reconnect_base_ms)
            .field("reconnect_max_ms", &self.reconnect_max_ms)
            .field("handshake_timeout_ms", &self.handshake_timeout_ms)
            .field("watchdog_timeout_ms", &self.watchdog_timeout_ms)
            .field("has_custom_tls_ca_pem", &self.custom_tls_ca_pem.is_some())
            .field(
                "require_trusted_metadata_for_wave",
                &self.require_trusted_metadata_for_wave,
            )
            .field("has_version_sync_sink", &self.version_sync_sink.is_some())
            .field("has_input_journal", &self.input_journal.is_some())
            .finish()
    }
}

impl Default for StateStreamFeedConfig {
    fn default() -> Self {
        Self {
            endpoints: Vec::new(),
            protected_addresses: Vec::new(),
            reconnect_base_ms: DEFAULT_RECONNECT_BASE_MS,
            reconnect_max_ms: DEFAULT_RECONNECT_MAX_MS,
            handshake_timeout_ms: DEFAULT_HANDSHAKE_TIMEOUT_MS,
            watchdog_timeout_ms: 0,
            custom_tls_ca_pem: None,
            require_trusted_metadata_for_wave: false,
            version_sync_sink: None,
            input_journal: None,
        }
    }
}

impl StateStreamFeedConfig {
    /// Attaches the authoritative [`QuoteVersionSyncSink`] (`P0-09`).
    pub fn with_version_sync_sink(mut self, sink: Arc<dyn QuoteVersionSyncSink>) -> Self {
        self.version_sync_sink = Some(sink);
        self
    }

    /// Attaches the non-blocking [`AsyncInputJournalWriter`] tapped at WS ingress before decode.
    pub fn with_input_journal(mut self, writer: Arc<AsyncInputJournalWriter>) -> Self {
        self.input_journal = Some(writer);
        self
    }
}

/// Cloneable stop handle allowing any task to trigger Step 1 `stop_ingress()` on [`StateStreamOrderflowFeed`].
#[derive(Clone)]
pub struct StateStreamStopHandle {
    stopped: Arc<AtomicBool>,
    shutdown_tx: watch::Sender<bool>,
    event_notify: Arc<Notify>,
}

impl StateStreamStopHandle {
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        let _ = self.shutdown_tx.send(true);
        self.event_notify.notify_waiters();
    }
}

/// Pure-Rust non-blocking `OrderflowFeed` for Builder PropAMM State-Streams (`bombora`, `titan-eu`, etc.).
pub struct StateStreamOrderflowFeed {
    config: StateStreamFeedConfig,
    clock: Arc<dyn RuntimeClock>,
    slots: Vec<Arc<RwLock<StateStreamIngressSlot>>>,
    slot_index_by_key: BTreeMap<String, usize>,
    rr_cursor: usize,
    event_notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    tasks: Vec<JoinHandle<()>>,
    started: bool,
}

impl StateStreamOrderflowFeed {
    pub fn new(
        config: StateStreamFeedConfig,
        clock: Arc<dyn RuntimeClock>,
    ) -> Result<Self, String> {
        ensure_rustls_crypto_provider();
        let mut slots = Vec::with_capacity(config.endpoints.len());
        let mut slot_index_by_key = BTreeMap::new();
        for ep in &config.endpoints {
            let mut slot = StateStreamIngressSlot::new(ep.clone(), &config.protected_addresses)?;
            if let Some(ref sink) = config.version_sync_sink {
                slot = slot.with_version_sync_sink(Arc::clone(sink));
            }
            let idx = slots.len();
            slot_index_by_key.insert(slot.stream_key.clone(), idx);
            slots.push(Arc::new(RwLock::new(slot)));
        }
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        Ok(Self {
            config,
            clock,
            slots,
            slot_index_by_key,
            rr_cursor: 0,
            event_notify: Arc::new(Notify::new()),
            stopped: Arc::new(AtomicBool::new(false)),
            shutdown_tx,
            shutdown_rx,
            tasks: Vec::new(),
            started: false,
        })
    }

    /// Attaches an authoritative [`QuoteVersionSyncSink`] across all stream slots (`P0-09`).
    pub fn with_version_sync_sink(mut self, sink: Arc<dyn QuoteVersionSyncSink>) -> Self {
        self.set_version_sync_sink(Some(Arc::clone(&sink)));
        self.config.version_sync_sink = Some(sink);
        self
    }

    /// Updates or clears the authoritative [`QuoteVersionSyncSink`] across all stream slots (`P0-09`).
    pub fn set_version_sync_sink(&self, sink: Option<Arc<dyn QuoteVersionSyncSink>>) {
        for slot_arc in &self.slots {
            write_ok(slot_arc).set_version_sync_sink(sink.clone());
        }
    }

    /// Spawns pure-Tokio async WebSocket/TLS loops for every configured endpoint (idempotent).
    pub fn start(&mut self) -> Result<(), String> {
        if self.started || self.stopped.load(Ordering::Acquire) {
            return Ok(());
        }
        ensure_rustls_crypto_provider();
        self.started = true;
        let transport_opts = WsTransportOptions {
            reconnect_base_ms: self.config.reconnect_base_ms,
            reconnect_max_ms: self.config.reconnect_max_ms,
            handshake_timeout_ms: self.config.handshake_timeout_ms,
            watchdog_timeout_ms: self.config.watchdog_timeout_ms,
            custom_tls_ca_pem: self.config.custom_tls_ca_pem.clone(),
            version_sync_sink: self.config.version_sync_sink.clone(),
            input_journal: self.config.input_journal.clone(),
        };
        for slot_arc in &self.slots {
            let handle = tokio::spawn(run_state_stream_ws_loop(
                Arc::clone(slot_arc),
                Arc::clone(&self.clock),
                Arc::clone(&self.event_notify),
                Arc::clone(&self.stopped),
                transport_opts.clone(),
                self.shutdown_rx.clone(),
            ));
            self.tasks.push(handle);
        }
        Ok(())
    }

    pub fn stop_handle(&self) -> StateStreamStopHandle {
        StateStreamStopHandle {
            stopped: Arc::clone(&self.stopped),
            shutdown_tx: self.shutdown_tx.clone(),
            event_notify: Arc::clone(&self.event_notify),
        }
    }

    pub fn stream_status(&self, stream_name: &str) -> Option<StreamConnectionStatus> {
        let key = normalize_stream_label(stream_name);
        let idx = *self.slot_index_by_key.get(&key)?;
        Some(read_ok(&self.slots[idx]).connection_status())
    }

    pub fn all_stream_statuses(&self) -> BTreeMap<String, StreamConnectionStatus> {
        let mut out = BTreeMap::new();
        for (k, &idx) in &self.slot_index_by_key {
            out.insert(k.clone(), read_ok(&self.slots[idx]).connection_status());
        }
        out
    }

    /// Directly invokes `on_connect` on a named stream slot (for replay / deterministic lifecycle).
    pub fn on_stream_connect(&self, stream_name: &str, now_ms: u64) -> Result<u64, String> {
        let key = normalize_stream_label(stream_name);
        let &idx = self
            .slot_index_by_key
            .get(&key)
            .ok_or_else(|| format!("unknown state-stream: {stream_name}"))?;
        Ok(write_ok(&self.slots[idx]).on_connect(now_ms))
    }

    /// Directly invokes `on_disconnect` on a named stream slot (for replay / deterministic lifecycle).
    pub fn on_stream_disconnect(&self, stream_name: &str, now_ms: u64) -> Result<u64, String> {
        let key = normalize_stream_label(stream_name);
        let &idx = self
            .slot_index_by_key
            .get(&key)
            .ok_or_else(|| format!("unknown state-stream: {stream_name}"))?;
        Ok(write_ok(&self.slots[idx]).on_disconnect(now_ms))
    }

    /// Propagates canonical head cutover across all State-Stream slots with an explicit timestamp,
    /// cancelling stale frames and draining 3-role observed addresses up to `head_number`.
    pub fn on_new_head_at_ms(
        &self,
        head_number: u64,
        head_hash: B256,
        graph_generation: u64,
        execution_epoch: u64,
        now_ms: u64,
    ) -> Vec<ObservedAddressRecord> {
        let mut drained = Vec::new();
        for slot_arc in &self.slots {
            drained.extend(write_ok(slot_arc).set_execution_context(
                head_number,
                head_hash,
                graph_generation,
                execution_epoch,
                now_ms,
            ));
        }
        drained
    }

    /// Propagates canonical head cutover across all State-Stream slots, cancelling stale frames
    /// and draining 3-role observed addresses up to `head_number`.
    pub fn on_new_head(
        &self,
        head_number: u64,
        head_hash: B256,
        graph_generation: u64,
        execution_epoch: u64,
    ) -> Vec<ObservedAddressRecord> {
        let now_ms = self.clock.now_unix_ms();
        self.on_new_head_at_ms(
            head_number,
            head_hash,
            graph_generation,
            execution_epoch,
            now_ms,
        )
    }

    /// `< 1 us` read-only quote dependency validation against the authoritative per-stream `QuoteVersionTracker`.
    pub fn validate_quote_dependencies(
        &self,
        req: &QuoteDependencyCheckRequest,
    ) -> QuoteDependencyCheckResult {
        let key = normalize_stream_label(&req.stream_name);
        let Some(&idx) = self.slot_index_by_key.get(&key) else {
            return QuoteDependencyCheckResult::invalid("unknown_stream", Vec::new(), Vec::new());
        };
        let now_ms = req.now_ms.unwrap_or_else(|| self.clock.now_unix_ms());
        read_ok(&self.slots[idx]).validate_quote_dependencies(
            req,
            now_ms,
            self.config.require_trusted_metadata_for_wave,
        )
    }

    /// Directly ingests a raw JSON wire payload into a named stream slot (deterministic local/test ingress).
    pub fn ingest_raw_payload(
        &self,
        stream_name: &str,
        raw_json: &str,
        now_ms: u64,
    ) -> Result<StateStreamIngestOutcome, String> {
        let key = normalize_stream_label(stream_name);
        let &idx = self
            .slot_index_by_key
            .get(&key)
            .ok_or_else(|| format!("unknown state-stream: {stream_name}"))?;
        let outcome = write_ok(&self.slots[idx]).ingest_raw_text(raw_json, now_ms);
        if matches!(outcome, StateStreamIngestOutcome::Queued { .. }) {
            self.event_notify.notify_one();
        }
        Ok(outcome)
    }

    /// Directly applies a pre-parsed snapshot through strict `P0-11` validation.
    pub fn apply_snapshot_checked(
        &self,
        stream_name: &str,
        snap: StreamFrameSnapshot,
        now_ms: u64,
    ) -> Result<StateStreamIngestOutcome, String> {
        let key = normalize_stream_label(stream_name);
        let &idx = self
            .slot_index_by_key
            .get(&key)
            .ok_or_else(|| format!("unknown state-stream: {stream_name}"))?;
        let outcome = write_ok(&self.slots[idx]).apply_snapshot_checked(snap, now_ms, None);
        if matches!(outcome, StateStreamIngestOutcome::Queued { .. }) {
            self.event_notify.notify_one();
        }
        Ok(outcome)
    }

    /// Non-blockingly drains the next queued Latest-Wins `OrderflowEvent` without starting WS tasks.
    pub fn try_pop_event(&mut self) -> Option<OrderflowEvent> {
        self.try_pop_next_event()
    }

    fn try_pop_next_event(&mut self) -> Option<OrderflowEvent> {
        let n = self.slots.len();
        if n == 0 {
            return None;
        }
        for offset in 0..n {
            let idx = (self.rr_cursor + offset) % n;
            if let Some(ev) = write_ok(&self.slots[idx]).pop_latest_event() {
                self.rr_cursor = (idx + 1) % n;
                return Some(ev);
            }
        }
        None
    }
}

impl Drop for StateStreamOrderflowFeed {
    fn drop(&mut self) {
        self.stop_ingress();
        for handle in self.tasks.drain(..) {
            handle.abort();
        }
    }
}

impl OrderflowFeed for StateStreamOrderflowFeed {
    fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
        vec![OrderflowStreamKind::StateStream]
    }

    fn next_event<'a>(
        &'a mut self,
        _clock: &'a dyn RuntimeClock,
    ) -> BoxFuture<'a, Option<OrderflowEvent>> {
        Box::pin(async move {
            if self.stopped.load(Ordering::Acquire) {
                return None;
            }
            if !self.started && !self.slots.is_empty() && self.start().is_err() {
                return None;
            }
            let mut shutdown_rx = self.shutdown_rx.clone();
            let event_notify = Arc::clone(&self.event_notify);
            loop {
                let notified = event_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();

                if self.stopped.load(Ordering::Acquire) || *shutdown_rx.borrow() {
                    return None;
                }
                if let Some(ev) = self.try_pop_next_event() {
                    return Some(ev);
                }

                tokio::select! {
                    biased;
                    res = shutdown_rx.changed() => {
                        if res.is_err() || *shutdown_rx.borrow() {
                            return None;
                        }
                    }
                    () = &mut notified => {}
                }
            }
        })
    }

    fn stop_ingress(&self) {
        self.stopped.store(true, Ordering::Release);
        let _ = self.shutdown_tx.send(true);
        for slot_arc in &self.slots {
            let _ = write_ok(slot_arc).stop_and_drain_observed();
        }
        self.event_notify.notify_waiters();
    }
}
