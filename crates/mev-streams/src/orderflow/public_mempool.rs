//! Live `PublicMempoolOrderflowFeed`: Reth WS `eth_subscribe("newPendingTransactions")`
//! with R-29 bounded `BestEffortMempool` concurrency semaphore and high-watermark drop of stale
//! pending transactions so garbage mempool bursts NEVER starve `StateStream`/`MevShare`/`Servo`.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`, ZERO OpenSSL, ZERO `SystemTime::now()`, ZERO sync CPU/MDBX on Tokio (`R-26`).
//! - Immediate RFC 6455 `Ping -> Pong` flush (`< 5 ms`).
//! - Bounded FIFO dedup (`seen_hashes`) + bounded high-watermark delivery queue + `Arc<Semaphore>`
//!   R-29 concurrency permit guard (`BestEffortMempool`).

#![forbid(unsafe_code)]

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use alloy_primitives::{keccak256, Address, Bytes, B256, U256};
use alloy_rlp::{Encodable, Header};
use futures_util::{SinkExt, StreamExt};
use mev_contracts::{
    AsyncInputJournalWriter, BoxFuture, HotPoolAdmissionConfig, HotPoolTier,
    InputJournalRecordKind, InputJournalSource, OrderflowEvent, OrderflowFeed, OrderflowPayload,
    OrderflowStreamKind, PublicMempoolTxPayload, RuntimeClock, SimulatedCallPayload,
};
use serde_json::{json, Value};
use tokio::sync::{watch, Notify, OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::Message;
use tokio_tungstenite::connect_async_tls_with_config;

use crate::block_feed::header_parse::{
    is_loopback_url, parse_address_opt, parse_b256, parse_u128_quantity, parse_u64_quantity,
};
use crate::ws_stream::{
    build_http_rustls_client, build_tls_connector, ensure_rustls_crypto_provider,
    wait_or_shutdown, DEFAULT_HANDSHAKE_TIMEOUT_MS, DEFAULT_RECONNECT_BASE_MS,
    DEFAULT_RECONNECT_MAX_MS,
};

const DEFAULT_HIGH_WATERMARK: usize = 128;
const DEFAULT_MAX_SEEN_HASHES: usize = 32_768;
const DEFAULT_RPC_TIMEOUT_MS: u64 = 2_000;

#[inline]
fn lock_ok<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Configuration for [`PublicMempoolOrderflowFeed`].
#[derive(Clone)]
pub struct PublicMempoolFeedConfig {
    /// Local Reth WebSocket endpoint (`ws://127.0.0.1:8546` or `wss://...`).
    pub ws_url: String,
    /// Request full transaction objects (`["newPendingTransactions", true]`) to avoid per-tx RPCs.
    pub full_transactions: bool,
    /// Optional loopback EL HTTP RPC URL for resolving hash-only notifications (`0 Alchemy CU`).
    pub el_rpc_url: Option<String>,
    /// R-29 `BestEffortMempool` admission & concurrency semaphore budget.
    pub admission: HotPoolAdmissionConfig,
    /// High-watermark cap on queued pending txs; oldest stale txs drop when exceeded (R-29).
    pub high_watermark: usize,
    /// Bounded FIFO seen-hash deduplication capacity.
    pub max_seen_hashes: usize,
    /// Optional address allowlist filter on `tx.to` (drops unmatched noise before queueing).
    pub watched_to_addresses: Option<HashSet<Address>>,
    pub reconnect_base_ms: u64,
    pub reconnect_max_ms: u64,
    pub handshake_timeout_ms: u64,
    pub el_rpc_timeout_ms: u64,
    pub custom_tls_ca_pem: Option<String>,
    /// Optional shared counter of active `HighPriority` frames (for R-29 immediate shedding).
    pub high_priority_active: Option<Arc<AtomicUsize>>,
    /// Optional non-blocking raw-wire `InputJournal` writer tapped BEFORE decoding.
    pub input_journal: Option<Arc<AsyncInputJournalWriter>>,
}

impl std::fmt::Debug for PublicMempoolFeedConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PublicMempoolFeedConfig")
            .field("ws_url", &self.ws_url)
            .field("full_transactions", &self.full_transactions)
            .field("el_rpc_url", &self.el_rpc_url)
            .field("admission", &self.admission)
            .field("high_watermark", &self.high_watermark)
            .field("max_seen_hashes", &self.max_seen_hashes)
            .field("watched_to_addresses", &self.watched_to_addresses)
            .field("reconnect_base_ms", &self.reconnect_base_ms)
            .field("reconnect_max_ms", &self.reconnect_max_ms)
            .field("handshake_timeout_ms", &self.handshake_timeout_ms)
            .field("el_rpc_timeout_ms", &self.el_rpc_timeout_ms)
            .field("has_custom_tls_ca_pem", &self.custom_tls_ca_pem.is_some())
            .field("has_high_priority_active", &self.high_priority_active.is_some())
            .field("has_input_journal", &self.input_journal.is_some())
            .finish()
    }
}

impl Default for PublicMempoolFeedConfig {
    fn default() -> Self {
        Self {
            ws_url: String::new(),
            full_transactions: true,
            el_rpc_url: None,
            admission: HotPoolAdmissionConfig {
                best_effort_max_in_flight: 2,
                drop_best_effort_when_high_priority_active: true,
            },
            high_watermark: DEFAULT_HIGH_WATERMARK,
            max_seen_hashes: DEFAULT_MAX_SEEN_HASHES,
            watched_to_addresses: None,
            reconnect_base_ms: DEFAULT_RECONNECT_BASE_MS,
            reconnect_max_ms: DEFAULT_RECONNECT_MAX_MS,
            handshake_timeout_ms: DEFAULT_HANDSHAKE_TIMEOUT_MS,
            el_rpc_timeout_ms: DEFAULT_RPC_TIMEOUT_MS,
            custom_tls_ca_pem: None,
            high_priority_active: None,
            input_journal: None,
        }
    }
}

impl PublicMempoolFeedConfig {
    pub fn with_input_journal(mut self, writer: Arc<AsyncInputJournalWriter>) -> Self {
        self.input_journal = Some(writer);
        self
    }
}

/// Telemetry counters for [`PublicMempoolOrderflowFeed`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PublicMempoolFeedMetrics {
    pub connected: bool,
    pub connection_epoch: u64,
    pub reconnects: u64,
    pub pings_received: u64,
    pub pongs_sent: u64,
    pub max_pong_latency_us: u64,
    pub raw_received: u64,
    pub duplicates_dropped: u64,
    pub filtered_dropped: u64,
    pub admitted: u64,
    pub emitted: u64,
    pub raw_tx_reconstructed: u64,
    pub simulated_calls_captured: u64,
    pub invalid_payloads_dropped: u64,
    pub dropped_high_watermark: u64,
    pub dropped_semaphore_saturated: u64,
    pub dropped_high_priority_active: u64,
    pub current_queue_len: usize,
}

type SimulatedCallSink = Arc<dyn Fn(SimulatedCallPayload) + Send + Sync>;

struct MempoolSharedState {
    clock: Arc<dyn RuntimeClock>,
    input_journal: Option<Arc<AsyncInputJournalWriter>>,
    best_effort_semaphore: Arc<Semaphore>,
    admission: HotPoolAdmissionConfig,
    high_watermark: usize,
    max_seen_hashes: usize,
    watched_to: Option<HashSet<Address>>,
    high_priority_active: Option<Arc<AtomicUsize>>,
    queue: Mutex<VecDeque<OrderflowEvent>>,
    simulated_calls: Mutex<VecDeque<SimulatedCallPayload>>,
    simulated_call_sink: Mutex<Option<SimulatedCallSink>>,
    seen_ring: Mutex<(VecDeque<B256>, HashSet<B256>)>,
    event_notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    connected: AtomicBool,
    connection_epoch: AtomicU64,
    seq: AtomicU64,
    reconnects: AtomicU64,
    pings_received: AtomicU64,
    pongs_sent: AtomicU64,
    max_pong_latency_us: AtomicU64,
    raw_received: AtomicU64,
    duplicates_dropped: AtomicU64,
    filtered_dropped: AtomicU64,
    admitted: AtomicU64,
    emitted: AtomicU64,
    raw_tx_reconstructed: AtomicU64,
    simulated_calls_captured: AtomicU64,
    invalid_payloads_dropped: AtomicU64,
    dropped_high_watermark: AtomicU64,
    dropped_semaphore_saturated: AtomicU64,
    dropped_high_priority_active: AtomicU64,
}

impl MempoolSharedState {
    fn record_pong_us(&self, us: u64) {
        let mut cur = self.max_pong_latency_us.load(Ordering::Relaxed);
        while us > cur {
            match self.max_pong_latency_us.compare_exchange_weak(
                cur,
                us,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(actual) => cur = actual,
            }
        }
    }

    fn is_high_priority_active(&self) -> bool {
        self.admission.drop_best_effort_when_high_priority_active
            && self
                .high_priority_active
                .as_ref()
                .is_some_and(|c| c.load(Ordering::Acquire) > 0)
    }

    fn try_admit_payload(&self, payload: PublicMempoolTxPayload, received_at_ms: u64) -> bool {
        self.try_admit_payload_with_origin(payload, received_at_ms, false)
    }

    fn try_admit_payload_with_origin(
        &self,
        payload: PublicMempoolTxPayload,
        received_at_ms: u64,
        reconstructed: bool,
    ) -> bool {
        if self.stopped.load(Ordering::Acquire) {
            return false;
        }
        self.raw_received.fetch_add(1, Ordering::Relaxed);

        let tx_hash = payload.tx_hash();
        let to = payload.to_address();

        // P0-07 fail-closed: NEVER admit an empty raw_tx into OrderflowPayload::PublicMempool!
        if matches!(&payload, PublicMempoolTxPayload::RawTx { raw_tx, .. } if raw_tx.is_empty()) {
            self.invalid_payloads_dropped
                .fetch_add(1, Ordering::Relaxed);
            return false;
        }

        // Deduplicate by tx_hash in bounded FIFO set.
        {
            let mut seen = lock_ok(&self.seen_ring);
            if !seen.1.insert(tx_hash) {
                self.duplicates_dropped.fetch_add(1, Ordering::Relaxed);
                return false;
            }
            seen.0.push_back(tx_hash);
            while seen.0.len() > self.max_seen_hashes {
                if let Some(old) = seen.0.pop_front() {
                    seen.1.remove(&old);
                }
            }
        }

        // Optional watched address filter.
        if let Some(ref watched) = self.watched_to {
            let matched = to.is_some_and(|addr| watched.contains(&addr));
            if !matched {
                self.filtered_dropped.fetch_add(1, Ordering::Relaxed);
                return false;
            }
        }

        // R-29: Immediately shed best-effort mempool when HighPriority is actively executing!
        if self.is_high_priority_active() {
            self.dropped_high_priority_active
                .fetch_add(1, Ordering::Relaxed);
            return false;
        }

        match payload {
            PublicMempoolTxPayload::RawTx {
                tx_hash,
                from,
                to,
                raw_tx,
            } => {
                let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
                let epoch = self.connection_epoch.load(Ordering::Acquire).max(1);
                let ev = OrderflowEvent {
                    stream_kind: OrderflowStreamKind::PublicMempool,
                    stream_name: "public-mempool".into(),
                    tier: HotPoolTier::BestEffortMempool,
                    connection_epoch: epoch,
                    seq,
                    target_block: None,
                    received_at_ms,
                    payload: OrderflowPayload::PublicMempool {
                        tx_hash,
                        from,
                        to,
                        raw_tx,
                    },
                    cancel_token: Arc::new(AtomicBool::new(false)),
                };

                {
                    let mut q = lock_ok(&self.queue);
                    // High-watermark drop of oldest stale pending txs so mempool bursts stay bounded!
                    while q.len() >= self.high_watermark {
                        if let Some(stale) = q.pop_front() {
                            stale.cancel_token.store(true, Ordering::Release);
                            self.dropped_high_watermark.fetch_add(1, Ordering::Relaxed);
                        } else {
                            break;
                        }
                    }
                    q.push_back(ev);
                }
                if reconstructed {
                    self.raw_tx_reconstructed.fetch_add(1, Ordering::Relaxed);
                }
                self.admitted.fetch_add(1, Ordering::Relaxed);
                self.event_notify.notify_one();
                true
            }
            PublicMempoolTxPayload::SimulatedCall(call) => {
                // P0-07: Unsigned RPC tx objects are strictly separated from RawTx and NEVER
                // shoved into `OrderflowPayload::PublicMempool { raw_tx }`; emit directly as
                // `OrderflowPayload::SimulatedCall` while also feeding the simulated_calls buffer
                // and optional sink for callers/metrics.
                {
                    let mut calls = lock_ok(&self.simulated_calls);
                    while calls.len() >= self.high_watermark {
                        let _ = calls.pop_front();
                        self.dropped_high_watermark.fetch_add(1, Ordering::Relaxed);
                    }
                    calls.push_back(call.clone());
                }
                let sink_opt = lock_ok(&self.simulated_call_sink).clone();
                if let Some(sink) = sink_opt {
                    sink(call.clone());
                }
                self.simulated_calls_captured
                    .fetch_add(1, Ordering::Relaxed);

                let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
                let epoch = self.connection_epoch.load(Ordering::Acquire).max(1);
                let target_block = call.target_block;
                let ev = OrderflowEvent {
                    stream_kind: OrderflowStreamKind::PublicMempool,
                    stream_name: "public-mempool".into(),
                    tier: HotPoolTier::BestEffortMempool,
                    connection_epoch: epoch,
                    seq,
                    target_block,
                    received_at_ms,
                    payload: OrderflowPayload::SimulatedCall(call),
                    cancel_token: Arc::new(AtomicBool::new(false)),
                };
                {
                    let mut q = lock_ok(&self.queue);
                    while q.len() >= self.high_watermark {
                        if let Some(stale) = q.pop_front() {
                            stale.cancel_token.store(true, Ordering::Release);
                            self.dropped_high_watermark.fetch_add(1, Ordering::Relaxed);
                        } else {
                            break;
                        }
                    }
                    q.push_back(ev);
                }
                self.admitted.fetch_add(1, Ordering::Relaxed);
                self.event_notify.notify_one();
                true
            }
        }
    }

    fn try_admit_tx(
        &self,
        tx_hash: B256,
        from: Address,
        to: Option<Address>,
        raw_tx: Bytes,
        received_at_ms: u64,
    ) -> bool {
        self.try_admit_payload(
            PublicMempoolTxPayload::RawTx {
                tx_hash,
                from,
                to,
                raw_tx,
            },
            received_at_ms,
        )
    }

    fn try_pop(&self) -> Option<OrderflowEvent> {
        let mut q = lock_ok(&self.queue);
        let ev = q.pop_front()?;
        self.emitted.fetch_add(1, Ordering::Relaxed);
        Some(ev)
    }

    fn clear_and_cancel_queue(&self) {
        let mut q = lock_ok(&self.queue);
        while let Some(ev) = q.pop_front() {
            ev.cancel_token.store(true, Ordering::Release);
        }
    }

    fn metrics(&self) -> PublicMempoolFeedMetrics {
        PublicMempoolFeedMetrics {
            connected: self.connected.load(Ordering::Acquire),
            connection_epoch: self.connection_epoch.load(Ordering::Acquire),
            reconnects: self.reconnects.load(Ordering::Relaxed),
            pings_received: self.pings_received.load(Ordering::Relaxed),
            pongs_sent: self.pongs_sent.load(Ordering::Relaxed),
            max_pong_latency_us: self.max_pong_latency_us.load(Ordering::Relaxed),
            raw_received: self.raw_received.load(Ordering::Relaxed),
            duplicates_dropped: self.duplicates_dropped.load(Ordering::Relaxed),
            filtered_dropped: self.filtered_dropped.load(Ordering::Relaxed),
            admitted: self.admitted.load(Ordering::Relaxed),
            emitted: self.emitted.load(Ordering::Relaxed),
            raw_tx_reconstructed: self.raw_tx_reconstructed.load(Ordering::Relaxed),
            simulated_calls_captured: self.simulated_calls_captured.load(Ordering::Relaxed),
            invalid_payloads_dropped: self.invalid_payloads_dropped.load(Ordering::Relaxed),
            dropped_high_watermark: self.dropped_high_watermark.load(Ordering::Relaxed),
            dropped_semaphore_saturated: self.dropped_semaphore_saturated.load(Ordering::Relaxed),
            dropped_high_priority_active: self
                .dropped_high_priority_active
                .load(Ordering::Relaxed),
            current_queue_len: lock_ok(&self.queue).len(),
        }
    }
}

/// Live Reth WS `eth_subscribe("newPendingTransactions")` `OrderflowFeed` with R-29 bounded
/// `BestEffortMempool` concurrency semaphore and high-watermark drop.
pub struct PublicMempoolOrderflowFeed {
    config: PublicMempoolFeedConfig,
    shared: Arc<MempoolSharedState>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    task: Option<JoinHandle<()>>,
    started: bool,
}

impl PublicMempoolOrderflowFeed {
    pub fn new(
        config: PublicMempoolFeedConfig,
        clock: Arc<dyn RuntimeClock>,
    ) -> Result<Self, String> {
        ensure_rustls_crypto_provider();
        if let Some(ref rpc) = config.el_rpc_url {
            if !rpc.trim().is_empty() && !is_loopback_url(rpc) {
                return Err(
                    "non-loopback EL RPC rejected for public mempool (0 Alchemy CU invariant)"
                        .to_string(),
                );
            }
        }
        let permits = config.admission.best_effort_max_in_flight.max(1);
        let high_watermark = config.high_watermark.max(1);
        let max_seen = config.max_seen_hashes.max(64);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let shared = Arc::new(MempoolSharedState {
            clock,
            input_journal: config.input_journal.clone(),
            best_effort_semaphore: Arc::new(Semaphore::new(permits)),
            admission: config.admission,
            high_watermark,
            max_seen_hashes: max_seen,
            watched_to: config.watched_to_addresses.clone(),
            high_priority_active: config.high_priority_active.clone(),
            queue: Mutex::new(VecDeque::with_capacity(high_watermark.min(256))),
            simulated_calls: Mutex::new(VecDeque::with_capacity(high_watermark.min(256))),
            simulated_call_sink: Mutex::new(None),
            seen_ring: Mutex::new((VecDeque::new(), HashSet::new())),
            event_notify: Arc::new(Notify::new()),
            stopped: Arc::new(AtomicBool::new(false)),
            connected: AtomicBool::new(false),
            connection_epoch: AtomicU64::new(0),
            seq: AtomicU64::new(0),
            reconnects: AtomicU64::new(0),
            pings_received: AtomicU64::new(0),
            pongs_sent: AtomicU64::new(0),
            max_pong_latency_us: AtomicU64::new(0),
            raw_received: AtomicU64::new(0),
            duplicates_dropped: AtomicU64::new(0),
            filtered_dropped: AtomicU64::new(0),
            admitted: AtomicU64::new(0),
            emitted: AtomicU64::new(0),
            raw_tx_reconstructed: AtomicU64::new(0),
            simulated_calls_captured: AtomicU64::new(0),
            invalid_payloads_dropped: AtomicU64::new(0),
            dropped_high_watermark: AtomicU64::new(0),
            dropped_semaphore_saturated: AtomicU64::new(0),
            dropped_high_priority_active: AtomicU64::new(0),
        });
        Ok(Self {
            config,
            shared,
            shutdown_tx,
            shutdown_rx,
            task: None,
            started: false,
        })
    }

    /// Non-blocking R-29 `BestEffortMempool` concurrency permit acquisition for downstream `HOT_POOL` tasks.
    pub fn try_acquire_best_effort_permit(&self) -> Option<OwnedSemaphorePermit> {
        if self.shared.is_high_priority_active() {
            self.shared
                .dropped_high_priority_active
                .fetch_add(1, Ordering::Relaxed);
            return None;
        }
        match Arc::clone(&self.shared.best_effort_semaphore).try_acquire_owned() {
            Ok(permit) => Some(permit),
            Err(_) => {
                self.shared
                    .dropped_semaphore_saturated
                    .fetch_add(1, Ordering::Relaxed);
                None
            }
        }
    }

    /// Exposes the R-29 bounded `BestEffortMempool` semaphore directly for shared scheduling checks.
    pub fn best_effort_semaphore(&self) -> Arc<Semaphore> {
        Arc::clone(&self.shared.best_effort_semaphore)
    }

    pub fn metrics(&self) -> PublicMempoolFeedMetrics {
        self.shared.metrics()
    }

    /// Directly pushes a signed pending transaction through R-29 admission (useful for local/stress tests).
    /// Fails closed (returns `false`) if `raw_tx` is empty (`P0-07`).
    pub fn ingest_pending_tx(
        &self,
        tx_hash: B256,
        from: Address,
        to: Option<Address>,
        raw_tx: Bytes,
        received_at_ms: u64,
    ) -> bool {
        self.shared
            .try_admit_tx(tx_hash, from, to, raw_tx, received_at_ms)
    }

    /// Directly pushes a strictly discriminated [`PublicMempoolTxPayload`] (`RawTx` or `SimulatedCall`) (`P0-07`).
    pub fn ingest_pending_payload(
        &self,
        payload: PublicMempoolTxPayload,
        received_at_ms: u64,
    ) -> bool {
        self.shared.try_admit_payload(payload, received_at_ms)
    }

    /// Records a connection/reconnection lifecycle transition (shared by live WS & replay).
    pub fn on_connect(&self) -> u64 {
        let epoch = self.shared.connection_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        self.shared.connected.store(true, Ordering::Release);
        epoch
    }

    /// Records a disconnection lifecycle transition (shared by live WS & replay).
    pub fn on_disconnect(&self) {
        self.shared.connected.store(false, Ordering::Release);
    }

    /// Directly ingests a raw Reth WS `eth_subscription` text frame through the exact live decoder
    /// with an explicit `received_at_ms` timestamp (no wall-clock reads, no live RPC calls).
    ///
    /// Note: hash-only notifications without an inline tx object are ignored here because their
    /// resolved `eth_getTransactionByHash` JSON-RPC response body is recorded separately and fed
    /// via [`Self::ingest_raw_tx_rpc_response`].
    pub fn ingest_raw_ws_text(&self, text: &str, received_at_ms: u64) -> bool {
        decode_mempool_ws_text(&self.shared, text, None, received_at_ms, None)
    }

    /// Directly ingests a raw HTTP JSON-RPC response body from `eth_getTransactionByHash`
    /// through the exact live decoder with an explicit `received_at_ms` timestamp.
    pub fn ingest_raw_tx_rpc_response(&self, raw_json: &str, received_at_ms: u64) -> bool {
        decode_tx_by_hash_rpc_response(&self.shared, raw_json, received_at_ms)
    }

    /// Non-blockingly pops the next admitted `OrderflowEvent` without starting background WS tasks.
    pub fn try_pop_event(&self) -> Option<OrderflowEvent> {
        self.shared.try_pop()
    }

    /// Parses a raw RPC pending transaction JSON object using [`parse_pending_tx_payload`] and admits it (`P0-07`).
    /// Returns the parsed discriminated payload on valid `RawTx` or `SimulatedCall`, or `None` if rejected.
    pub fn ingest_rpc_tx_object(
        &self,
        obj: &serde_json::Map<String, Value>,
        received_at_ms: u64,
    ) -> Option<PublicMempoolTxPayload> {
        let Some((payload, reconstructed)) = parse_pending_tx_payload_with_origin(obj) else {
            self.shared
                .invalid_payloads_dropped
                .fetch_add(1, Ordering::Relaxed);
            return None;
        };
        let admitted = self.shared.try_admit_payload_with_origin(
            payload.clone(),
            received_at_ms,
            reconstructed,
        );
        admitted.then_some(payload)
    }

    /// Registers an optional observer callback invoked whenever an unsigned RPC tx object is
    /// classified as [`SimulatedCallPayload`] (`P0-07`).
    pub fn with_simulated_call_sink<F>(self, sink: F) -> Self
    where
        F: Fn(SimulatedCallPayload) + Send + Sync + 'static,
    {
        *lock_ok(&self.shared.simulated_call_sink) = Some(Arc::new(sink));
        self
    }

    /// Drains all buffered unsigned RPC [`SimulatedCallPayload`]s captured by this feed (`P0-07`).
    pub fn drain_simulated_calls(&self) -> Vec<SimulatedCallPayload> {
        lock_ok(&self.shared.simulated_calls).drain(..).collect()
    }

    pub fn start(&mut self) -> Result<(), String> {
        if self.started || self.shared.stopped.load(Ordering::Acquire) {
            return Ok(());
        }
        if self.config.ws_url.trim().is_empty() {
            return Ok(());
        }
        ensure_rustls_crypto_provider();
        let connector = build_tls_connector(self.config.custom_tls_ca_pem.as_deref())?;
        let el_client = match self
            .config
            .el_rpc_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(url) => Some((
                url.to_string(),
                build_http_rustls_client(
                    self.config.custom_tls_ca_pem.as_deref(),
                    self.config.handshake_timeout_ms,
                    Some(self.config.el_rpc_timeout_ms),
                )?,
            )),
            None => None,
        };
        self.started = true;
        let shared = Arc::clone(&self.shared);
        let ws_url = self.config.ws_url.clone();
        let full_txs = self.config.full_transactions;
        let base_backoff = self.config.reconnect_base_ms.max(20);
        let max_backoff = self.config.reconnect_max_ms.max(base_backoff);
        let handshake_ms = self.config.handshake_timeout_ms.max(100);
        let shutdown_rx = self.shutdown_rx.clone();

        self.task = Some(tokio::spawn(async move {
            run_public_mempool_ws_loop(
                shared,
                ws_url,
                full_txs,
                el_client,
                connector,
                base_backoff,
                max_backoff,
                handshake_ms,
                shutdown_rx,
            )
            .await;
        }));
        Ok(())
    }
}

impl Drop for PublicMempoolOrderflowFeed {
    fn drop(&mut self) {
        self.stop_ingress();
        if let Some(h) = self.task.take() {
            h.abort();
        }
    }
}

impl OrderflowFeed for PublicMempoolOrderflowFeed {
    fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
        vec![OrderflowStreamKind::PublicMempool]
    }

    fn next_event<'a>(
        &'a mut self,
        _clock: &'a dyn RuntimeClock,
    ) -> BoxFuture<'a, Option<OrderflowEvent>> {
        Box::pin(async move {
            if self.shared.stopped.load(Ordering::Acquire) {
                return None;
            }
            if !self.started && !self.config.ws_url.trim().is_empty() && self.start().is_err() {
                return None;
            }
            let mut shutdown_rx = self.shutdown_rx.clone();
            loop {
                let notified = self.shared.event_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();

                if self.shared.stopped.load(Ordering::Acquire) || *shutdown_rx.borrow() {
                    return None;
                }
                if let Some(ev) = self.shared.try_pop() {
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
        self.shared.stopped.store(true, Ordering::Release);
        let _ = self.shutdown_tx.send(true);
        self.shared.clear_and_cancel_queue();
        self.shared.event_notify.notify_waiters();
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_public_mempool_ws_loop(
    shared: Arc<MempoolSharedState>,
    ws_url: String,
    full_transactions: bool,
    el_rpc: Option<(String, reqwest::Client)>,
    connector: Option<tokio_tungstenite::Connector>,
    base_backoff_ms: u64,
    max_backoff_ms: u64,
    handshake_ms: u64,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut backoff_ms = base_backoff_ms;
    while !*shutdown_rx.borrow() && !shared.stopped.load(Ordering::Acquire) {
        let connect_fut = async {
            let req = ws_url
                .as_str()
                .into_client_request()
                .map_err(|_| "invalid mempool ws url")?;
            match tokio::time::timeout(
                Duration::from_millis(handshake_ms),
                connect_async_tls_with_config(req, None, true, connector.clone()),
            )
            .await
            {
                Ok(Ok((ws, _))) => Ok(ws),
                Ok(Err(_)) | Err(_) => Err("mempool ws handshake failed"),
            }
        };

        let ws_stream = tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    return;
                }
                continue;
            }
            out = connect_fut => match out {
                Ok(ws) => ws,
                Err(_) => {
                    shared.connected.store(false, Ordering::Release);
                    shared.reconnects.fetch_add(1, Ordering::Relaxed);
                    if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
                        return;
                    }
                    backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
                    continue;
                }
            }
        };

        let (mut write, mut read) = ws_stream.split();
        let sub_req = if full_transactions {
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "eth_subscribe",
                "params": ["newPendingTransactions", true],
            })
        } else {
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "eth_subscribe",
                "params": ["newPendingTransactions"],
            })
        };
        if write
            .send(Message::Text(sub_req.to_string().into()))
            .await
            .is_err()
            || write.flush().await.is_err()
        {
            shared.reconnects.fetch_add(1, Ordering::Relaxed);
            if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
                return;
            }
            backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
            continue;
        }

        let sub_deadline = tokio::time::sleep(Duration::from_millis(handshake_ms));
        tokio::pin!(sub_deadline);
        let mut sub_id: Option<String> = None;

        while sub_id.is_none() {
            tokio::select! {
                biased;
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        let _ = write.send(Message::Close(None)).await;
                        let _ = write.flush().await;
                        return;
                    }
                }
                _ = &mut sub_deadline => break,
                msg = read.next() => match msg {
                    Some(Ok(Message::Ping(payload))) => {
                        let t0 = Instant::now();
                        shared.pings_received.fetch_add(1, Ordering::Relaxed);
                        if write.send(Message::Pong(payload)).await.is_err() || write.flush().await.is_err() {
                            break;
                        }
                        shared.pongs_sent.fetch_add(1, Ordering::Relaxed);
                        shared.record_pong_us(u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX));
                    }
                    Some(Ok(Message::Text(txt))) => {
                        if let Some(id) = parse_sub_ack(txt.as_str()) {
                            sub_id = Some(id);
                        } else if has_rpc_error(txt.as_str()) {
                            break;
                        }
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Ok(txt) = std::str::from_utf8(bin.as_ref()) {
                            if let Some(id) = parse_sub_ack(txt) {
                                sub_id = Some(id);
                            } else if has_rpc_error(txt) {
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {}
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                }
            }
        }

        let Some(active_sub) = sub_id else {
            shared.connected.store(false, Ordering::Release);
            shared.reconnects.fetch_add(1, Ordering::Relaxed);
            if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
                return;
            }
            backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
            continue;
        };

        backoff_ms = base_backoff_ms;
        shared.connection_epoch.fetch_add(1, Ordering::AcqRel);
        shared.connected.store(true, Ordering::Release);
        if let Some(ref j) = shared.input_journal {
            let _ = j.record_now(
                shared.clock.now_unix_ms(),
                InputJournalSource::PublicMempool,
                InputJournalRecordKind::Connect,
                Vec::new(),
            );
        }

        loop {
            tokio::select! {
                biased;
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        let _ = write.send(Message::Close(None)).await;
                        let _ = write.flush().await;
                        shared.connected.store(false, Ordering::Release);
                        if let Some(ref j) = shared.input_journal {
                            let _ = j.record_now(
                                shared.clock.now_unix_ms(),
                                InputJournalSource::PublicMempool,
                                InputJournalRecordKind::Disconnect,
                                Vec::new(),
                            );
                        }
                        return;
                    }
                }
                msg = read.next() => match msg {
                    Some(Ok(Message::Ping(payload))) => {
                        let t0 = Instant::now();
                        shared.pings_received.fetch_add(1, Ordering::Relaxed);
                        if write.send(Message::Pong(payload)).await.is_err() || write.flush().await.is_err() {
                            break;
                        }
                        shared.pongs_sent.fetch_add(1, Ordering::Relaxed);
                        shared.record_pong_us(u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX));
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {}
                    Some(Ok(Message::Text(txt))) => {
                        let now_ms = shared.clock.now_unix_ms();
                        if let Some(ref j) = shared.input_journal {
                            let _ = j.record_now(
                                now_ms,
                                InputJournalSource::PublicMempool,
                                InputJournalRecordKind::WsText,
                                txt.as_bytes().to_vec(),
                            );
                        }
                        handle_mempool_message(
                            &shared,
                            txt.as_str(),
                            &active_sub,
                            now_ms,
                            el_rpc.as_ref(),
                        );
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        let now_ms = shared.clock.now_unix_ms();
                        if let Some(ref j) = shared.input_journal {
                            let _ = j.record_now(
                                now_ms,
                                InputJournalSource::PublicMempool,
                                InputJournalRecordKind::WsBinary,
                                bin.as_ref().to_vec(),
                            );
                        }
                        if let Ok(txt) = std::str::from_utf8(bin.as_ref()) {
                            handle_mempool_message(
                                &shared,
                                txt,
                                &active_sub,
                                now_ms,
                                el_rpc.as_ref(),
                            );
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                }
            }
        }

        shared.connected.store(false, Ordering::Release);
        if let Some(ref j) = shared.input_journal {
            let _ = j.record_now(
                shared.clock.now_unix_ms(),
                InputJournalSource::PublicMempool,
                InputJournalRecordKind::Disconnect,
                Vec::new(),
            );
        }
        if *shutdown_rx.borrow() || shared.stopped.load(Ordering::Acquire) {
            return;
        }
        shared.reconnects.fetch_add(1, Ordering::Relaxed);
        if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
            return;
        }
        backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
    }
}

fn handle_mempool_message(
    shared: &Arc<MempoolSharedState>,
    raw: &str,
    expected_sub: &str,
    received_at_ms: u64,
    el_rpc: Option<&(String, reqwest::Client)>,
) {
    let _ = decode_mempool_ws_text(shared, raw, Some(expected_sub), received_at_ms, el_rpc);
}

fn decode_tx_by_hash_rpc_response(
    shared: &MempoolSharedState,
    raw_body: &str,
    received_at_ms: u64,
) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(raw_body) else {
        return false;
    };
    let Some(tx_obj) = val.get("result").and_then(Value::as_object) else {
        return false;
    };
    if let Some((payload, reconstructed)) = parse_pending_tx_payload_with_origin(tx_obj) {
        shared.try_admit_payload_with_origin(payload, received_at_ms, reconstructed)
    } else {
        shared
            .invalid_payloads_dropped
            .fetch_add(1, Ordering::Relaxed);
        false
    }
}

fn decode_mempool_ws_text(
    shared: &Arc<MempoolSharedState>,
    raw: &str,
    expected_sub: Option<&str>,
    received_at_ms: u64,
    el_rpc: Option<&(String, reqwest::Client)>,
) -> bool {
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    let Some(obj) = parsed.as_object() else {
        return false;
    };
    if obj.get("method").and_then(Value::as_str) != Some("eth_subscription") {
        return false;
    }
    let Some(params) = obj.get("params").and_then(Value::as_object) else {
        return false;
    };
    if let Some(sub) = expected_sub {
        if params.get("subscription").and_then(Value::as_str) != Some(sub) {
            return false;
        }
    }
    let Some(result) = params.get("result") else {
        return false;
    };

    if let Some(tx_obj) = result.as_object() {
        if let Some((payload, reconstructed)) = parse_pending_tx_payload_with_origin(tx_obj) {
            return shared.try_admit_payload_with_origin(payload, received_at_ms, reconstructed);
        } else {
            shared
                .invalid_payloads_dropped
                .fetch_add(1, Ordering::Relaxed);
            return false;
        }
    }

    if let Some(hash_str) = result.as_str() {
        let Ok(tx_hash) = parse_b256(hash_str) else {
            return false;
        };
        if let Some((rpc_url, client)) = el_rpc {
            // R-29 bounded concurrency semaphore for hash -> tx resolution!
            if shared.is_high_priority_active() {
                shared
                    .dropped_high_priority_active
                    .fetch_add(1, Ordering::Relaxed);
                return false;
            }
            let Ok(permit) = Arc::clone(&shared.best_effort_semaphore).try_acquire_owned() else {
                shared
                    .dropped_semaphore_saturated
                    .fetch_add(1, Ordering::Relaxed);
                return false;
            };
            let shared_c = Arc::clone(shared);
            let url_c = rpc_url.clone();
            let client_c = client.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let body = json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "eth_getTransactionByHash",
                    "params": [format!("{tx_hash:#x}")],
                });
                let Ok(resp) = client_c.post(&url_c).json(&body).send().await else {
                    return;
                };
                if !resp.status().is_success() {
                    return;
                }
                let Ok(raw_body) = resp.text().await else {
                    return;
                };
                let ts = shared_c.clock.now_unix_ms();
                if let Some(ref j) = shared_c.input_journal {
                    let _ = j.record_now(
                        ts,
                        InputJournalSource::PublicMempool,
                        InputJournalRecordKind::RpcTxByHashJson,
                        raw_body.as_bytes().to_vec(),
                    );
                }
                let _ = decode_tx_by_hash_rpc_response(&shared_c, &raw_body, ts);
            });
        } else if expected_sub.is_some() {
            // P0-07 fail-closed: live hash-only notification without loopback EL RPC cannot yield
            // either signed RLP `RawTx` or a valid `SimulatedCall`; drop instead of emitting empty `raw_tx`!
            shared
                .invalid_payloads_dropped
                .fetch_add(1, Ordering::Relaxed);
        }
    }
    false
}

/// Strictly classifies an Ethereum RPC pending transaction object (`P0-07`):
///
/// 1. Emits [`PublicMempoolTxPayload::RawTx`] when real non-empty signed RLP bytes exist
///    in `"raw"` or `"rawTx"` — NEVER shoving plain RPC `"input"` / `"data"` calldata into `raw_tx`!
/// 2. When `"raw"`/`"rawTx"` is absent or empty, attempts 0-RPC local signed EIP-2718 RLP
///    reconstruction (`Legacy`, `EIP-2930`, `EIP-1559`, `EIP-7702`) gated strictly by
///    `keccak256(&encoded) == tx_hash`.
/// 3. When neither explicit raw bytes nor a hash-verified signed RLP reconstruction is available
///    (e.g., unsigned RPC tx objects, EIP-4844 blob txs, missing/corrupted signature fields),
///    emits [`PublicMempoolTxPayload::SimulatedCall`] if valid RPC call fields exist.
/// 4. Rejects (`None`) malformed or hollow objects where neither is valid.
pub fn parse_pending_tx_payload(
    obj: &serde_json::Map<String, Value>,
) -> Option<PublicMempoolTxPayload> {
    parse_pending_tx_payload_with_origin(obj).map(|(payload, _)| payload)
}

fn parse_pending_tx_payload_with_origin(
    obj: &serde_json::Map<String, Value>,
) -> Option<(PublicMempoolTxPayload, bool)> {
    let tx_hash = obj
        .get("hash")
        .and_then(Value::as_str)
        .and_then(|s| parse_b256(s).ok())?;
    let from_opt = obj
        .get("from")
        .and_then(Value::as_str)
        .and_then(parse_address_opt);
    let to = obj
        .get("to")
        .and_then(Value::as_str)
        .and_then(parse_address_opt);

    // 1. Check ONLY real signed RLP bytes (`raw` / `rawTx`), NEVER `input` / `data`!
    if let Some(raw_val) = obj.get("raw").or_else(|| obj.get("rawTx")) {
        if let Some(raw_str) = raw_val.as_str() {
            if let Some(raw_tx) = decode_hex_bytes_strict(raw_str) {
                if !raw_tx.is_empty() {
                    return Some((
                        PublicMempoolTxPayload::RawTx {
                            tx_hash,
                            from: from_opt.unwrap_or(Address::ZERO),
                            to,
                            raw_tx,
                        },
                        false,
                    ));
                }
            }
        }
    }

    // 1b. Pure 0-RPC local signed EIP-2718 RLP reconstruction, strictly gated by
    //     `keccak256(&encoded) == tx_hash`. Any missing/unsupported/mismatched field
    //     returns `None` and falls through seamlessly to Step 2 (`SimulatedCall`).
    if let Some(raw_tx) = reconstruct_signed_raw_tx_from_rpc_object(obj, tx_hash) {
        return Some((
            PublicMempoolTxPayload::RawTx {
                tx_hash,
                from: from_opt.unwrap_or(Address::ZERO),
                to,
                raw_tx,
            },
            true,
        ));
    }

    // 2. Fallback to explicit `SimulatedCall` ONLY when a valid unsigned RPC tx object is present.
    let from = from_opt.filter(|a| !a.is_zero())?;
    let data = match obj.get("input").or_else(|| obj.get("data")) {
        None | Some(Value::Null) => Bytes::new(),
        Some(Value::String(s)) => decode_hex_bytes_strict(s)?,
        Some(_) => return None,
    };
    let value = match obj.get("value") {
        None | Some(Value::Null) => U256::ZERO,
        Some(v) => parse_u256_value(v)?,
    };
    let gas_limit = obj
        .get("gas")
        .or_else(|| obj.get("gasLimit"))
        .and_then(parse_u64_value)
        .filter(|&g| g > 0)?;
    let max_fee_per_gas_wei = match obj.get("maxFeePerGas").or_else(|| obj.get("gasPrice")) {
        None | Some(Value::Null) => 0u128,
        Some(v) => parse_u128_value(v)?,
    };
    let nonce = match obj.get("nonce") {
        None | Some(Value::Null) => 0u64,
        Some(v) => parse_u64_value(v)?,
    };
    let target_block = obj
        .get("targetBlock")
        .or_else(|| obj.get("target_block"))
        .and_then(parse_u64_value)
        .filter(|&b| b > 0);

    // Reject hollow objects that have neither recipient, calldata, nor value.
    if to.is_none() && data.is_empty() && value.is_zero() {
        return None;
    }

    Some((
        PublicMempoolTxPayload::SimulatedCall(SimulatedCallPayload {
            tx_hash,
            from,
            to,
            data,
            value,
            gas_limit,
            max_fee_per_gas_wei,
            nonce,
            target_block,
        }),
        false,
    ))
}

struct RpcAuthorizationItem {
    chain_id: U256,
    address: Address,
    nonce: u64,
    y_parity: U256,
    r: U256,
    s: U256,
}

/// Pure, 0-RPC local signed EIP-2718 RLP reconstruction from an Ethereum JSON-RPC transaction
/// object (`eth_subscribe("newPendingTransactions", true)` / `eth_getTransactionByHash`).
///
/// Supports:
/// - Type `0x00` Legacy (pre-EIP-155 `v ∈ {27, 28}`, EIP-155 `v >= 35`, normalized `0/1`)
/// - Type `0x01` EIP-2930 (access list)
/// - Type `0x02` EIP-1559 (dynamic fee)
/// - Type `0x04` EIP-7702 (set-code authorization list)
///
/// Type `0x03` (EIP-4844 blob) and unknown types cleanly return `None`.
/// Enforces the mandatory cryptographic gate `keccak256(&encoded) == tx_hash` before returning.
fn reconstruct_signed_raw_tx_from_rpc_object(
    obj: &serde_json::Map<String, Value>,
    tx_hash: B256,
) -> Option<Bytes> {
    let r = parse_u256_strict(obj.get("r").filter(|v| !v.is_null())?)?;
    let s = parse_u256_strict(obj.get("s").filter(|v| !v.is_null())?)?;
    if r.is_zero() || s.is_zero() {
        return None;
    }

    let tx_type = detect_rpc_tx_type(obj)?;
    let nonce = parse_u64_value(obj.get("nonce").filter(|v| !v.is_null())?)?;
    let gas_limit = obj
        .get("gas")
        .filter(|v| !v.is_null())
        .or_else(|| obj.get("gasLimit").filter(|v| !v.is_null()))
        .and_then(parse_u64_value)?;
    let to = parse_optional_to_strict(obj)?;
    let value = match obj.get("value") {
        None | Some(Value::Null) => U256::ZERO,
        Some(v) => parse_u256_strict(v)?,
    };
    let input = parse_tx_input_bytes(obj)?;

    match tx_type {
        0 => {
            let gas_price = parse_u256_strict(obj.get("gasPrice").filter(|v| !v.is_null())?)?;
            let (v_primary, v_fallback) = resolve_legacy_v_candidates(obj)?;

            let mut unsigned_fields = Vec::with_capacity(96 + input.len());
            nonce.encode(&mut unsigned_fields);
            encode_u256_canonical(&gas_price, &mut unsigned_fields);
            gas_limit.encode(&mut unsigned_fields);
            encode_optional_to(to, &mut unsigned_fields);
            encode_u256_canonical(&value, &mut unsigned_fields);
            input.as_ref().encode(&mut unsigned_fields);

            for v in std::iter::once(v_primary).chain(v_fallback) {
                let mut fields = Vec::with_capacity(unsigned_fields.len() + 72);
                fields.extend_from_slice(&unsigned_fields);
                encode_u256_canonical(&v, &mut fields);
                encode_u256_canonical(&r, &mut fields);
                encode_u256_canonical(&s, &mut fields);

                let encoded = wrap_rlp_list(None, &fields);
                if keccak256(&encoded) == tx_hash {
                    return Some(Bytes::from(encoded));
                }
            }
            None
        }
        1 => {
            let chain_id = parse_u256_strict(obj.get("chainId").filter(|v| !v.is_null())?)?;
            let gas_price = parse_u256_strict(obj.get("gasPrice").filter(|v| !v.is_null())?)?;
            let access_list = parse_access_list(obj)?;
            let y_parity = parse_typed_y_parity(obj)?;

            let mut fields = Vec::with_capacity(160 + input.len());
            encode_u256_canonical(&chain_id, &mut fields);
            nonce.encode(&mut fields);
            encode_u256_canonical(&gas_price, &mut fields);
            gas_limit.encode(&mut fields);
            encode_optional_to(to, &mut fields);
            encode_u256_canonical(&value, &mut fields);
            input.as_ref().encode(&mut fields);
            encode_access_list(&access_list, &mut fields);
            y_parity.encode(&mut fields);
            encode_u256_canonical(&r, &mut fields);
            encode_u256_canonical(&s, &mut fields);

            let encoded = wrap_rlp_list(Some(0x01), &fields);
            (keccak256(&encoded) == tx_hash).then(|| Bytes::from(encoded))
        }
        2 => {
            let chain_id = parse_u256_strict(obj.get("chainId").filter(|v| !v.is_null())?)?;
            let max_priority_fee =
                parse_u256_strict(obj.get("maxPriorityFeePerGas").filter(|v| !v.is_null())?)?;
            let max_fee = parse_u256_strict(obj.get("maxFeePerGas").filter(|v| !v.is_null())?)?;
            let access_list = parse_access_list(obj)?;
            let y_parity = parse_typed_y_parity(obj)?;

            let mut fields = Vec::with_capacity(160 + input.len());
            encode_u256_canonical(&chain_id, &mut fields);
            nonce.encode(&mut fields);
            encode_u256_canonical(&max_priority_fee, &mut fields);
            encode_u256_canonical(&max_fee, &mut fields);
            gas_limit.encode(&mut fields);
            encode_optional_to(to, &mut fields);
            encode_u256_canonical(&value, &mut fields);
            input.as_ref().encode(&mut fields);
            encode_access_list(&access_list, &mut fields);
            y_parity.encode(&mut fields);
            encode_u256_canonical(&r, &mut fields);
            encode_u256_canonical(&s, &mut fields);

            let encoded = wrap_rlp_list(Some(0x02), &fields);
            (keccak256(&encoded) == tx_hash).then(|| Bytes::from(encoded))
        }
        4 => {
            let chain_id = parse_u256_strict(obj.get("chainId").filter(|v| !v.is_null())?)?;
            let max_priority_fee =
                parse_u256_strict(obj.get("maxPriorityFeePerGas").filter(|v| !v.is_null())?)?;
            let max_fee = parse_u256_strict(obj.get("maxFeePerGas").filter(|v| !v.is_null())?)?;
            let to_addr = to?;
            let access_list = parse_access_list(obj)?;
            let auth_list = parse_authorization_list(obj)?;
            let y_parity = parse_typed_y_parity(obj)?;

            let mut fields = Vec::with_capacity(256 + input.len());
            encode_u256_canonical(&chain_id, &mut fields);
            nonce.encode(&mut fields);
            encode_u256_canonical(&max_priority_fee, &mut fields);
            encode_u256_canonical(&max_fee, &mut fields);
            gas_limit.encode(&mut fields);
            to_addr.as_slice().encode(&mut fields);
            encode_u256_canonical(&value, &mut fields);
            input.as_ref().encode(&mut fields);
            encode_access_list(&access_list, &mut fields);
            encode_authorization_list(&auth_list, &mut fields);
            y_parity.encode(&mut fields);
            encode_u256_canonical(&r, &mut fields);
            encode_u256_canonical(&s, &mut fields);

            let encoded = wrap_rlp_list(Some(0x04), &fields);
            (keccak256(&encoded) == tx_hash).then(|| Bytes::from(encoded))
        }
        _ => None,
    }
}

#[inline]
fn has_non_null(obj: &serde_json::Map<String, Value>, key: &str) -> bool {
    obj.get(key).is_some_and(|v| !v.is_null())
}

fn detect_rpc_tx_type(obj: &serde_json::Map<String, Value>) -> Option<u8> {
    if let Some(type_val) = obj.get("type").filter(|v| !v.is_null()) {
        let raw = parse_u64_value(type_val)?;
        return u8::try_from(raw).ok();
    }
    if has_non_null(obj, "blobVersionedHashes") || has_non_null(obj, "maxFeePerBlobGas") {
        return Some(3);
    }
    if has_non_null(obj, "authorizationList") {
        return Some(4);
    }
    if has_non_null(obj, "maxFeePerGas") {
        return Some(2);
    }
    if has_non_null(obj, "gasPrice") {
        if has_non_null(obj, "accessList") {
            return Some(1);
        }
        return Some(0);
    }
    None
}

fn parse_optional_to_strict(obj: &serde_json::Map<String, Value>) -> Option<Option<Address>> {
    match obj.get("to") {
        None | Some(Value::Null) => Some(None),
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("0x") {
                Some(None)
            } else {
                parse_address_opt(trimmed).map(Some)
            }
        }
        Some(_) => None,
    }
}

fn parse_tx_input_bytes(obj: &serde_json::Map<String, Value>) -> Option<Bytes> {
    let field = obj
        .get("input")
        .filter(|v| !v.is_null())
        .or_else(|| obj.get("data").filter(|v| !v.is_null()));
    match field {
        None => Some(Bytes::new()),
        Some(Value::String(s)) => decode_hex_bytes_strict(s),
        Some(_) => None,
    }
}

fn resolve_legacy_v_candidates(obj: &serde_json::Map<String, Value>) -> Option<(U256, Option<U256>)> {
    if let Some(v_val) = obj.get("v").filter(|v| !v.is_null()) {
        let v_raw = parse_u256_strict(v_val)?;
        if v_raw == U256::from(27u64) || v_raw == U256::from(28u64) || v_raw >= U256::from(35u64) {
            return Some((v_raw, None));
        }
        if v_raw == U256::ZERO || v_raw == U256::from(1u64) {
            let pre155 = U256::from(27u64) + v_raw;
            if let Some(cid_val) = obj.get("chainId").filter(|v| !v.is_null()) {
                let cid = parse_u256_strict(cid_val)?;
                let eip155 = cid
                    .checked_mul(U256::from(2u64))?
                    .checked_add(U256::from(35u64))?
                    .checked_add(v_raw)?;
                return Some((eip155, Some(pre155)));
            }
            return Some((pre155, None));
        }
        return None;
    }

    if let Some(yp_val) = obj.get("yParity").filter(|v| !v.is_null()) {
        let yp = parse_u64_value(yp_val)?;
        if yp > 1 {
            return None;
        }
        let yp_u256 = U256::from(yp);
        let pre155 = U256::from(27u64) + yp_u256;
        if let Some(cid_val) = obj.get("chainId").filter(|v| !v.is_null()) {
            let cid = parse_u256_strict(cid_val)?;
            let eip155 = cid
                .checked_mul(U256::from(2u64))?
                .checked_add(U256::from(35u64))?
                .checked_add(yp_u256)?;
            return Some((eip155, Some(pre155)));
        }
        return Some((pre155, None));
    }

    None
}

fn parse_typed_y_parity(obj: &serde_json::Map<String, Value>) -> Option<u8> {
    let raw_val = obj
        .get("yParity")
        .filter(|v| !v.is_null())
        .or_else(|| obj.get("v").filter(|v| !v.is_null()))?;
    let raw = parse_u64_value(raw_val)?;
    match raw {
        0 | 27 => Some(0),
        1 | 28 => Some(1),
        _ => None,
    }
}

fn parse_access_list(obj: &serde_json::Map<String, Value>) -> Option<Vec<(Address, Vec<B256>)>> {
    let Some(val) = obj.get("accessList").filter(|v| !v.is_null()) else {
        return Some(Vec::new());
    };
    let arr = val.as_array()?;
    let mut items = Vec::with_capacity(arr.len());
    for entry in arr {
        let entry_obj = entry.as_object()?;
        let addr = entry_obj
            .get("address")
            .and_then(Value::as_str)
            .and_then(parse_address_opt)?;
        let keys_val = entry_obj
            .get("storageKeys")
            .filter(|v| !v.is_null())
            .or_else(|| entry_obj.get("storage_keys").filter(|v| !v.is_null()));
        let mut storage_keys = Vec::new();
        if let Some(kv) = keys_val {
            let karr = kv.as_array()?;
            storage_keys.reserve(karr.len());
            for k in karr {
                let k_str = k.as_str()?;
                storage_keys.push(parse_b256(k_str).ok()?);
            }
        }
        items.push((addr, storage_keys));
    }
    Some(items)
}

fn parse_authorization_list(
    obj: &serde_json::Map<String, Value>,
) -> Option<Vec<RpcAuthorizationItem>> {
    let arr = obj.get("authorizationList")?.as_array()?;
    if arr.is_empty() {
        return None;
    }
    let mut items = Vec::with_capacity(arr.len());
    for entry in arr {
        let e = entry.as_object()?;
        let chain_id = parse_u256_strict(e.get("chainId").filter(|v| !v.is_null())?)?;
        let address = e
            .get("address")
            .and_then(Value::as_str)
            .and_then(parse_address_opt)?;
        let nonce = parse_u64_value(e.get("nonce").filter(|v| !v.is_null())?)?;
        let y_parity = if let Some(yp) = e.get("yParity").filter(|v| !v.is_null()) {
            parse_u256_strict(yp)?
        } else {
            let v_val = e.get("v").filter(|v| !v.is_null())?;
            let raw = parse_u256_strict(v_val)?;
            if raw == U256::from(27u64) {
                U256::ZERO
            } else if raw == U256::from(28u64) {
                U256::from(1u64)
            } else {
                raw
            }
        };
        let r = parse_u256_strict(e.get("r").filter(|v| !v.is_null())?)?;
        let s = parse_u256_strict(e.get("s").filter(|v| !v.is_null())?)?;
        items.push(RpcAuthorizationItem {
            chain_id,
            address,
            nonce,
            y_parity,
            r,
            s,
        });
    }
    Some(items)
}

#[inline]
fn encode_u256_canonical(val: &U256, out: &mut Vec<u8>) {
    if val.is_zero() {
        [0u8; 0].as_slice().encode(out);
        return;
    }
    let be = val.to_be_bytes::<32>();
    let first_nz = be.iter().position(|&b| b != 0).unwrap_or(32);
    be[first_nz..].encode(out);
}

#[inline]
fn encode_optional_to(to: Option<Address>, out: &mut Vec<u8>) {
    match to {
        Some(addr) => addr.as_slice().encode(out),
        None => [0u8; 0].as_slice().encode(out),
    }
}

fn encode_access_list(access_list: &[(Address, Vec<B256>)], out: &mut Vec<u8>) {
    if access_list.is_empty() {
        Header {
            list: true,
            payload_length: 0,
        }
        .encode(out);
        return;
    }
    let mut items_buf = Vec::new();
    for (addr, keys) in access_list {
        let mut keys_buf = Vec::with_capacity(keys.len() * 33);
        for k in keys {
            k.as_slice().encode(&mut keys_buf);
        }
        let keys_hdr = Header {
            list: true,
            payload_length: keys_buf.len(),
        };
        let item_payload_len = addr.as_slice().length() + keys_hdr.length() + keys_buf.len();
        Header {
            list: true,
            payload_length: item_payload_len,
        }
        .encode(&mut items_buf);
        addr.as_slice().encode(&mut items_buf);
        keys_hdr.encode(&mut items_buf);
        items_buf.extend_from_slice(&keys_buf);
    }
    Header {
        list: true,
        payload_length: items_buf.len(),
    }
    .encode(out);
    out.extend_from_slice(&items_buf);
}

fn encode_authorization_list(items: &[RpcAuthorizationItem], out: &mut Vec<u8>) {
    let mut list_buf = Vec::new();
    for item in items {
        let mut item_buf = Vec::with_capacity(128);
        encode_u256_canonical(&item.chain_id, &mut item_buf);
        item.address.as_slice().encode(&mut item_buf);
        item.nonce.encode(&mut item_buf);
        encode_u256_canonical(&item.y_parity, &mut item_buf);
        encode_u256_canonical(&item.r, &mut item_buf);
        encode_u256_canonical(&item.s, &mut item_buf);

        Header {
            list: true,
            payload_length: item_buf.len(),
        }
        .encode(&mut list_buf);
        list_buf.extend_from_slice(&item_buf);
    }
    Header {
        list: true,
        payload_length: list_buf.len(),
    }
    .encode(out);
    out.extend_from_slice(&list_buf);
}

fn wrap_rlp_list(tx_type: Option<u8>, fields: &[u8]) -> Vec<u8> {
    let prefix_len = usize::from(tx_type.is_some());
    let mut out = Vec::with_capacity(prefix_len + 9 + fields.len());
    if let Some(ty) = tx_type {
        out.push(ty);
    }
    Header {
        list: true,
        payload_length: fields.len(),
    }
    .encode(&mut out);
    out.extend_from_slice(fields);
    out
}

fn parse_u256_strict(v: &Value) -> Option<U256> {
    match v {
        Value::Number(n) => n.as_u64().map(U256::from),
        Value::String(s) => {
            let trimmed = s.trim();
            if let Some(hex_body) = trimmed
                .strip_prefix("0x")
                .or_else(|| trimmed.strip_prefix("0X"))
            {
                if hex_body.is_empty() || !hex_body.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return None;
                }
                U256::from_str_radix(hex_body, 16).ok()
            } else {
                if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                U256::from_str_radix(trimmed, 10).ok()
            }
        }
        _ => None,
    }
}

fn decode_hex_bytes_strict(raw: &str) -> Option<Bytes> {
    let trimmed = raw.trim();
    let body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))?;
    if body.is_empty() {
        return Some(Bytes::new());
    }
    if !body.len().is_multiple_of(2) {
        return None;
    }
    hex::decode(body).ok().map(Bytes::from)
}

fn parse_u64_value(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => parse_u64_quantity(s).ok(),
        _ => None,
    }
}

fn parse_u128_value(v: &Value) -> Option<u128> {
    match v {
        Value::Number(n) => n.as_u64().map(u128::from),
        Value::String(s) => parse_u128_quantity(s).ok(),
        _ => None,
    }
}

fn parse_u256_value(v: &Value) -> Option<U256> {
    match v {
        Value::Number(n) => n.as_u64().map(U256::from),
        Value::String(s) => {
            let trimmed = s.trim();
            if let Some(hex_body) = trimmed
                .strip_prefix("0x")
                .or_else(|| trimmed.strip_prefix("0X"))
            {
                if hex_body.is_empty() {
                    return Some(U256::ZERO);
                }
                U256::from_str_radix(hex_body, 16).ok()
            } else {
                U256::from_str_radix(trimmed, 10).ok()
            }
        }
        _ => None,
    }
}

fn parse_sub_ack(raw: &str) -> Option<String> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let obj = val.as_object()?;
    if obj.get("id").and_then(Value::as_u64) != Some(1) || obj.contains_key("error") {
        return None;
    }
    obj.get("result")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn has_rpc_error(raw: &str) -> bool {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|v| v.as_object().map(|o| o.contains_key("error")))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::address;
    use mev_contracts::VirtualClock;

    const GOLDEN_SENDER: Address = address!("f39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    const GOLDEN_TO: Address = Address::repeat_byte(0x22);

    const LEGACY_EIP155_GOLDEN_HEX: &str = "f889058505d21dba00830249f094222222222222222222222222222222222222222280a411111111000000000000000000000000000000000000000000000000000000000012345626a0cd7e9387a6da351beafbe96b9a76451269b8f781120a8e26e78d309925d6122ca070256d4f4e718b13c7b03c743de6674e87690bc24227be36a3baca507d78c76a";
    const EIP2930_GOLDEN_HEX: &str = "01f8c401068505d21dba00830249f094222222222222222222222222222222222222222280a4111111110000000000000000000000000000000000000000000000000000000000123456f838f7942222222222222222222222222222222222222222e1a0000000000000000000000000000000000000000000000000000000000000000080a06125f2859ad816bc1d0d1ceb6d642d462ce702b681ea2678df77f92803d23161a07eb5bca351d5a619dbb45505fb2e46daad4d05704bbbcc6f3ca5f79ccd7565ea";
    const EIP1559_AL_GOLDEN_HEX: &str = "02f8c9010784773594008506fc23ac0083030d4094222222222222222222222222222222222222222280a4111111110000000000000000000000000000000000000000000000000000000000123456f838f7942222222222222222222222222222222222222222e1a0000000000000000000000000000000000000000000000000000000000000000001a092135b29beeabb8f354e78167f2172569bfd00f054b531c101b026e0d7ca50c7a01f4f169498a8712ebd8292f87a21f3dad56946e93b900a2af62dee9a3b25ad99";
    const EIP1559_EMPTY_AL_GOLDEN_HEX: &str = "02f87001078459682f008506fc23ac008303d090944af9495c4ac24c5cd3b0c90611550a1996415bce8084deadbeefc080a0d0781dc6b997f403f85a5eb7895484aae3054e60e164552670f71616aeff1b32a010ddb3618892174a036855d0301beaaddee40bb221ae26b7b8b93ae311013401";
    const EIP7702_GOLDEN_HEX: &str = "04f8ed010a84773594008506fc23ac008303d09094222222222222222222222222222222222222222280a4111111110000000000000000000000000000000000000000000000000000000000123456c0f85bf859019444444444444444444444444444444444444444448001a0ed22d3965cdb20249c61fdc5e8c5573b3c432de6dcd6362ee5c18e0e998fcc839fbde6a0ec5f7d16cbd16eb2089ce5333037622e7dda9e737e3ebe49cbca6b5001a0a5f4bd389981e509daded6b08d9907257b25458eec2abbea9f1e7c49cfb79c15a06e14575c82a9a26621ddf3d221c7b23cf3987154124eba4ccb1444cd2d877d0d";

    fn rlp_bytes_from_hex(h: &str) -> Bytes {
        Bytes::from(hex::decode(h).expect("valid hex"))
    }

    #[allow(clippy::too_many_arguments)]
    fn build_legacy_rlp_manual(
        nonce: u64,
        gas_price: U256,
        gas_limit: u64,
        to: Option<Address>,
        value: U256,
        input: &[u8],
        v: U256,
        r: U256,
        s: U256,
    ) -> Bytes {
        let mut fields = Vec::new();
        nonce.encode(&mut fields);
        encode_u256_canonical(&gas_price, &mut fields);
        gas_limit.encode(&mut fields);
        encode_optional_to(to, &mut fields);
        encode_u256_canonical(&value, &mut fields);
        input.encode(&mut fields);
        encode_u256_canonical(&v, &mut fields);
        encode_u256_canonical(&r, &mut fields);
        encode_u256_canonical(&s, &mut fields);
        Bytes::from(wrap_rlp_list(None, &fields))
    }

    #[test]
    fn reconstruct_legacy_pre_eip155_eip155_and_contract_creation() {
        // 1. Golden Legacy EIP-155 (v = 38 = 0x26 for chain_id = 1)
        let expected_eip155 = rlp_bytes_from_hex(LEGACY_EIP155_GOLDEN_HEX);
        let expected_hash = keccak256(&expected_eip155);
        let obj = json!({
            "type": "0x0",
            "chainId": "0x1",
            "hash": format!("{expected_hash:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{GOLDEN_TO:#x}"),
            "nonce": "0x5",
            "gasPrice": "0x5d21dba00",
            "gas": "0x249f0",
            "value": "0x0",
            "input": "0x111111110000000000000000000000000000000000000000000000000000000000123456",
            "v": "0x26",
            "r": "0xcd7e9387a6da351beafbe96b9a76451269b8f781120a8e26e78d309925d6122c",
            "s": "0x70256d4f4e718b13c7b03c743de6674e87690bc24227be36a3baca507d78c76a"
        });
        assert_eq!(
            parse_pending_tx_payload(obj.as_object().expect("obj")),
            Some(PublicMempoolTxPayload::RawTx {
                tx_hash: expected_hash,
                from: GOLDEN_SENDER,
                to: Some(GOLDEN_TO),
                raw_tx: expected_eip155.clone(),
            })
        );

        // 1b. Normalized v = "0x1" with chainId = "0x1" + omitted "type" (inferred Legacy)
        let mut norm_obj = obj.as_object().expect("obj").clone();
        norm_obj.remove("type");
        norm_obj.insert("v".into(), json!("0x1"));
        assert_eq!(
            parse_pending_tx_payload(&norm_obj),
            Some(PublicMempoolTxPayload::RawTx {
                tx_hash: expected_hash,
                from: GOLDEN_SENDER,
                to: Some(GOLDEN_TO),
                raw_tx: expected_eip155,
            })
        );

        // 2. Legacy pre-EIP-155 (v = 27 and v = 28) with leading-zero-stripped r (63 hex chars)
        let r_short = U256::from_str_radix(
            "a568f261bf5ea1a4bd4b34e702ec93699e1260dececaabe3e409b9c07e37fbc3",
            16,
        )
        .expect("r");
        let s_val = U256::from_str_radix(
            "60c3b7b099b52e9cbcbbd5cac8c46da00eefceda240839b0d697407d9924937f",
            16,
        )
        .expect("s");
        for v_num in [27u64, 28u64] {
            let expected_pre = build_legacy_rlp_manual(
                42,
                U256::from(15_000_000_000u64),
                21_000,
                Some(GOLDEN_TO),
                U256::from(1_000_000_000_000_000u64),
                &[],
                U256::from(v_num),
                r_short,
                s_val,
            );
            let h = keccak256(&expected_pre);
            let pre_obj = json!({
                "type": "0x0",
                "hash": format!("{h:#x}"),
                "from": format!("{GOLDEN_SENDER:#x}"),
                "to": format!("{GOLDEN_TO:#x}"),
                "nonce": "0x2a",
                "gasPrice": "0x37e11d600",
                "gas": "0x5208",
                "value": "0x38d7ea4c68000",
                "input": "0x",
                "v": format!("0x{v_num:x}"),
                "r": "0xa568f261bf5ea1a4bd4b34e702ec93699e1260dececaabe3e409b9c07e37fbc3",
                "s": "0x60c3b7b099b52e9cbcbbd5cac8c46da00eefceda240839b0d697407d9924937f"
            });
            assert_eq!(
                parse_pending_tx_payload(pre_obj.as_object().expect("obj")),
                Some(PublicMempoolTxPayload::RawTx {
                    tx_hash: h,
                    from: GOLDEN_SENDER,
                    to: Some(GOLDEN_TO),
                    raw_tx: expected_pre,
                })
            );
        }

        // 3. Legacy contract creation (to: null, v = 37 = 0x25)
        let initcode = [0x60u8, 0x80, 0x60, 0x40, 0x52];
        let expected_create = build_legacy_rlp_manual(
            0,
            U256::from(10_000_000_000u64),
            500_000,
            None,
            U256::ZERO,
            &initcode,
            U256::from(37u64),
            r_short,
            s_val,
        );
        let create_hash = keccak256(&expected_create);
        let create_obj = json!({
            "type": "0x0",
            "chainId": "0x1",
            "hash": format!("{create_hash:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": null,
            "nonce": "0x0",
            "gasPrice": "0x2540be400",
            "gas": "0x7a120",
            "value": "0x0",
            "input": "0x6080604052",
            "v": "0x25",
            "r": "0x0a568f261bf5ea1a4bd4b34e702ec93699e1260dececaabe3e409b9c07e37fbc3",
            "s": "0x60c3b7b099b52e9cbcbbd5cac8c46da00eefceda240839b0d697407d9924937f"
        });
        assert_eq!(
            parse_pending_tx_payload(create_obj.as_object().expect("obj")),
            Some(PublicMempoolTxPayload::RawTx {
                tx_hash: create_hash,
                from: GOLDEN_SENDER,
                to: None,
                raw_tx: expected_create,
            })
        );
    }

    #[test]
    fn reconstruct_eip2930_single_and_multi_access_list() {
        // 1. Golden EIP-2930 tx
        let expected_2930 = rlp_bytes_from_hex(EIP2930_GOLDEN_HEX);
        let expected_hash = keccak256(&expected_2930);
        let obj = json!({
            "type": "0x1",
            "chainId": "0x1",
            "hash": format!("{expected_hash:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{GOLDEN_TO:#x}"),
            "nonce": "0x6",
            "gasPrice": "0x5d21dba00",
            "gas": "0x249f0",
            "value": "0x0",
            "input": "0x111111110000000000000000000000000000000000000000000000000000000000123456",
            "accessList": [
                {
                    "address": format!("{GOLDEN_TO:#x}"),
                    "storageKeys": [
                        "0x0000000000000000000000000000000000000000000000000000000000000000"
                    ]
                }
            ],
            "yParity": "0x0",
            "r": "0x6125f2859ad816bc1d0d1ceb6d642d462ce702b681ea2678df77f92803d23161",
            "s": "0x7eb5bca351d5a619dbb45505fb2e46daad4d05704bbbcc6f3ca5f79ccd7565ea"
        });
        assert_eq!(
            parse_pending_tx_payload(obj.as_object().expect("obj")),
            Some(PublicMempoolTxPayload::RawTx {
                tx_hash: expected_hash,
                from: GOLDEN_SENDER,
                to: Some(GOLDEN_TO),
                raw_tx: expected_2930,
            })
        );

        // 2. Multi-address, multi-storageKey EIP-2930 with fallback `v: "0x1c"` (28 -> yParity 1)
        let addr_a = Address::repeat_byte(0xaa);
        let addr_b = Address::repeat_byte(0xbb);
        let k1 = B256::repeat_byte(0x01);
        let k2 = B256::repeat_byte(0x02);
        let r = U256::from(0x1234_5678_9abc_def0u64);
        let s = U256::from(0x0fed_cba9_8765_4321u64);

        let mut fields = Vec::new();
        encode_u256_canonical(&U256::from(1u64), &mut fields);
        11u64.encode(&mut fields);
        encode_u256_canonical(&U256::from(20_000_000_000u64), &mut fields);
        100_000u64.encode(&mut fields);
        encode_optional_to(Some(GOLDEN_TO), &mut fields);
        encode_u256_canonical(&U256::from(5u64), &mut fields);
        [0xabu8, 0xcd].as_slice().encode(&mut fields);
        encode_access_list(&[(addr_a, vec![]), (addr_b, vec![k1, k2])], &mut fields);
        1u8.encode(&mut fields);
        encode_u256_canonical(&r, &mut fields);
        encode_u256_canonical(&s, &mut fields);
        let expected_multi = Bytes::from(wrap_rlp_list(Some(0x01), &fields));
        let multi_hash = keccak256(&expected_multi);

        let multi_obj = json!({
            "type": "0x1",
            "chainId": "0x1",
            "hash": format!("{multi_hash:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{GOLDEN_TO:#x}"),
            "nonce": "0xb",
            "gasPrice": "0x4a817c800",
            "gas": "0x186a0",
            "value": "0x5",
            "input": "0xabcd",
            "accessList": [
                { "address": format!("{addr_a:#x}"), "storageKeys": [] },
                { "address": format!("{addr_b:#x}"), "storageKeys": [format!("{k1:#x}"), format!("{k2:#x}")] }
            ],
            "v": "0x1c",
            "r": format!("{r:#x}"),
            "s": format!("{s:#x}")
        });
        assert_eq!(
            parse_pending_tx_payload(multi_obj.as_object().expect("obj")),
            Some(PublicMempoolTxPayload::RawTx {
                tx_hash: multi_hash,
                from: GOLDEN_SENDER,
                to: Some(GOLDEN_TO),
                raw_tx: expected_multi,
            })
        );
    }

    #[test]
    fn reconstruct_eip1559_empty_and_non_empty_access_list_and_json_aliases() {
        // 1. Golden EIP-1559 with non-empty accessList (`yParity` style, `input` field)
        let expected_al = rlp_bytes_from_hex(EIP1559_AL_GOLDEN_HEX);
        let hash_al = keccak256(&expected_al);
        assert_eq!(
            format!("{hash_al:#x}"),
            "0xea886ebf57a61ae04ef61526ccf31ce459c7f93685f3c4698a4f04a647e21e71"
        );
        let obj_al = json!({
            "type": "0x2",
            "chainId": "0x1",
            "hash": format!("{hash_al:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{GOLDEN_TO:#x}"),
            "nonce": "0x7",
            "maxPriorityFeePerGas": "0x77359400",
            "maxFeePerGas": "0x6fc23ac00",
            "gasPrice": "0x6fc23ac00",
            "gas": "0x30d40",
            "value": "0x0",
            "input": "0x111111110000000000000000000000000000000000000000000000000000000000123456",
            "accessList": [
                {
                    "address": format!("{GOLDEN_TO:#x}"),
                    "storageKeys": [
                        "0x0000000000000000000000000000000000000000000000000000000000000000"
                    ]
                }
            ],
            "yParity": "0x1",
            "r": "0x92135b29beeabb8f354e78167f2172569bfd00f054b531c101b026e0d7ca50c7",
            "s": "0x1f4f169498a8712ebd8292f87a21f3dad56946e93b900a2af62dee9a3b25ad99"
        });
        assert_eq!(
            parse_pending_tx_payload(obj_al.as_object().expect("obj")),
            Some(PublicMempoolTxPayload::RawTx {
                tx_hash: hash_al,
                from: GOLDEN_SENDER,
                to: Some(GOLDEN_TO),
                raw_tx: expected_al.clone(),
            })
        );

        // 1b. Same tx using `"v": "0x1c"` (28 -> 1), `"data"` alias, and omitted `"type"`
        //     (still inferred as EIP-1559 even though effective `"gasPrice"` is present!)
        let mut obj_al_alias = obj_al.as_object().expect("obj").clone();
        obj_al_alias.remove("type");
        obj_al_alias.remove("yParity");
        obj_al_alias.insert("v".into(), json!("0x1c"));
        let input_val = obj_al_alias.remove("input").expect("input");
        obj_al_alias.insert("data".into(), input_val);
        assert_eq!(
            parse_pending_tx_payload(&obj_al_alias),
            Some(PublicMempoolTxPayload::RawTx {
                tx_hash: hash_al,
                from: GOLDEN_SENDER,
                to: Some(GOLDEN_TO),
                raw_tx: expected_al,
            })
        );

        // 2. Golden EIP-1559 with empty accessList (`v: "0x0"` style, ethers v6 parity vector)
        let expected_empty = rlp_bytes_from_hex(EIP1559_EMPTY_AL_GOLDEN_HEX);
        let hash_empty = keccak256(&expected_empty);
        assert_eq!(
            format!("{hash_empty:#x}"),
            "0xf0d416d9296ba10f5f83e99cb76a1cfb249be51b07619d1bdb3ce13b17d5f1fa"
        );
        let to_empty = address!("4aF9495C4aC24c5CD3b0C90611550a1996415BCe");
        let obj_empty = json!({
            "type": "0x2",
            "chainId": "0x1",
            "hash": format!("{hash_empty:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{to_empty:#x}"),
            "nonce": "0x7",
            "maxPriorityFeePerGas": "0x59682f00",
            "maxFeePerGas": "0x6fc23ac00",
            "gas": "0x3d090",
            "value": "0x0",
            "data": "0xdeadbeef",
            "accessList": [],
            "v": "0x0",
            "r": "0xd0781dc6b997f403f85a5eb7895484aae3054e60e164552670f71616aeff1b32",
            "s": "0x10ddb3618892174a036855d0301beaaddee40bb221ae26b7b8b93ae311013401"
        });
        assert_eq!(
            parse_pending_tx_payload(obj_empty.as_object().expect("obj")),
            Some(PublicMempoolTxPayload::RawTx {
                tx_hash: hash_empty,
                from: GOLDEN_SENDER,
                to: Some(to_empty),
                raw_tx: expected_empty,
            })
        );
    }

    #[test]
    fn reconstruct_eip7702_with_authorization_list() {
        // 1. Golden EIP-7702 tx (includes 31-byte leading-zero-stripped auth.s)
        let expected_7702 = rlp_bytes_from_hex(EIP7702_GOLDEN_HEX);
        let hash_7702 = keccak256(&expected_7702);
        let obj = json!({
            "type": "0x4",
            "chainId": "0x1",
            "hash": format!("{hash_7702:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{GOLDEN_TO:#x}"),
            "nonce": "0xa",
            "maxPriorityFeePerGas": "0x77359400",
            "maxFeePerGas": "0x6fc23ac00",
            "gas": "0x3d090",
            "value": "0x0",
            "input": "0x111111110000000000000000000000000000000000000000000000000000000000123456",
            "accessList": [],
            "authorizationList": [
                {
                    "chainId": "0x1",
                    "address": "0x4444444444444444444444444444444444444444",
                    "nonce": "0x0",
                    "yParity": "0x1",
                    "r": "0xed22d3965cdb20249c61fdc5e8c5573b3c432de6dcd6362ee5c18e0e998fcc83",
                    "s": "0x00bde6a0ec5f7d16cbd16eb2089ce5333037622e7dda9e737e3ebe49cbca6b50"
                }
            ],
            "yParity": "0x1",
            "r": "0xa5f4bd389981e509daded6b08d9907257b25458eec2abbea9f1e7c49cfb79c15",
            "s": "0x6e14575c82a9a26621ddf3d221c7b23cf3987154124eba4ccb1444cd2d877d0d"
        });
        assert_eq!(
            parse_pending_tx_payload(obj.as_object().expect("obj")),
            Some(PublicMempoolTxPayload::RawTx {
                tx_hash: hash_7702,
                from: GOLDEN_SENDER,
                to: Some(GOLDEN_TO),
                raw_tx: expected_7702.clone(),
            })
        );

        // 1b. Authorization entry using `"v": "0x1c"` (28 -> yParity 1) fallback
        let mut obj_v = obj.as_object().expect("obj").clone();
        obj_v.insert(
            "authorizationList".into(),
            json!([
                {
                    "chainId": "0x1",
                    "address": "0x4444444444444444444444444444444444444444",
                    "nonce": "0x0",
                    "v": "0x1c",
                    "r": "0xed22d3965cdb20249c61fdc5e8c5573b3c432de6dcd6362ee5c18e0e998fcc83",
                    "s": "0xbde6a0ec5f7d16cbd16eb2089ce5333037622e7dda9e737e3ebe49cbca6b50"
                }
            ]),
        );
        assert_eq!(
            parse_pending_tx_payload(&obj_v),
            Some(PublicMempoolTxPayload::RawTx {
                tx_hash: hash_7702,
                from: GOLDEN_SENDER,
                to: Some(GOLDEN_TO),
                raw_tx: expected_7702,
            })
        );
    }

    #[test]
    fn eip4844_and_unknown_types_fall_back_cleanly_to_simulated_call() {
        let blob_hash = B256::repeat_byte(0x48);
        let eip4844_obj = json!({
            "type": "0x3",
            "chainId": "0x1",
            "hash": format!("{blob_hash:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{GOLDEN_TO:#x}"),
            "nonce": "0x9",
            "maxPriorityFeePerGas": "0x77359400",
            "maxFeePerGas": "0x6fc23ac00",
            "maxFeePerBlobGas": "0x3b9aca00",
            "blobVersionedHashes": [
                "0x01ababababababababababababababababababababababababababababababab"
            ],
            "gas": "0x30d40",
            "value": "0x0",
            "input": "0x11111111",
            "accessList": [],
            "yParity": "0x1",
            "v": "0x1",
            "r": "0x74feaf07d3c7c32a1adb41c2e2fcac36731c1fc3bbcc4bb35ab255ecd885f624",
            "s": "0x43824168e0bf158aab0eaec818aa92788f05c44843f6929493e00d946bb9d70c"
        });
        match parse_pending_tx_payload(eip4844_obj.as_object().expect("obj")) {
            Some(PublicMempoolTxPayload::SimulatedCall(call)) => {
                assert_eq!(call.tx_hash, blob_hash);
                assert_eq!(call.from, GOLDEN_SENDER);
                assert_eq!(call.to, Some(GOLDEN_TO));
                assert_eq!(call.gas_limit, 0x30d40);
            }
            other => panic!("EIP-4844 must fall back to SimulatedCall, got {other:?}"),
        }

        // Unknown type 0x7f must also fall back cleanly to SimulatedCall.
        let mut unknown_obj = eip4844_obj.as_object().expect("obj").clone();
        unknown_obj.insert("type".into(), json!("0x7f"));
        assert!(matches!(
            parse_pending_tx_payload(&unknown_obj),
            Some(PublicMempoolTxPayload::SimulatedCall(_))
        ));
    }

    #[test]
    fn corrupted_signature_zero_rs_tampered_fields_and_unsigned_fall_back_to_simulated_call() {
        let valid_raw = rlp_bytes_from_hex(EIP1559_AL_GOLDEN_HEX);
        let valid_hash = keccak256(&valid_raw);
        let base_obj = json!({
            "type": "0x2",
            "chainId": "0x1",
            "hash": format!("{valid_hash:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{GOLDEN_TO:#x}"),
            "nonce": "0x7",
            "maxPriorityFeePerGas": "0x77359400",
            "maxFeePerGas": "0x6fc23ac00",
            "gas": "0x30d40",
            "value": "0x0",
            "input": "0x111111110000000000000000000000000000000000000000000000000000000000123456",
            "accessList": [
                {
                    "address": format!("{GOLDEN_TO:#x}"),
                    "storageKeys": [
                        "0x0000000000000000000000000000000000000000000000000000000000000000"
                    ]
                }
            ],
            "yParity": "0x1",
            "r": "0x92135b29beeabb8f354e78167f2172569bfd00f054b531c101b026e0d7ca50c7",
            "s": "0x1f4f169498a8712ebd8292f87a21f3dad56946e93b900a2af62dee9a3b25ad99"
        });

        let assert_sim_fallback = |mutated: &serde_json::Map<String, Value>, label: &str| {
            let parsed = parse_pending_tx_payload(mutated);
            assert!(
                matches!(parsed, Some(PublicMempoolTxPayload::SimulatedCall(_))),
                "{label} must fall back to SimulatedCall (never emit invalid RawTx), got {parsed:?}"
            );
        };

        // Corrupted r
        let mut bad_r = base_obj.as_object().expect("obj").clone();
        bad_r.insert(
            "r".into(),
            json!("0x92135b29beeabb8f354e78167f2172569bfd00f054b531c101b026e0d7ca50c8"),
        );
        assert_sim_fallback(&bad_r, "corrupted r");

        // Corrupted s
        let mut bad_s = base_obj.as_object().expect("obj").clone();
        bad_s.insert(
            "s".into(),
            json!("0x1f4f169498a8712ebd8292f87a21f3dad56946e93b900a2af62dee9a3b25ad98"),
        );
        assert_sim_fallback(&bad_s, "corrupted s");

        // Corrupted yParity (flipped) and out-of-range yParity ("0x2")
        let mut bad_yp = base_obj.as_object().expect("obj").clone();
        bad_yp.insert("yParity".into(), json!("0x0"));
        assert_sim_fallback(&bad_yp, "flipped yParity");
        bad_yp.insert("yParity".into(), json!("0x2"));
        assert_sim_fallback(&bad_yp, "out-of-range yParity");

        // Tampered value, nonce, input -> hash mismatch
        let mut bad_val = base_obj.as_object().expect("obj").clone();
        bad_val.insert("value".into(), json!("0x1"));
        assert_sim_fallback(&bad_val, "tampered value");

        let mut bad_nonce = base_obj.as_object().expect("obj").clone();
        bad_nonce.insert("nonce".into(), json!("0x8"));
        assert_sim_fallback(&bad_nonce, "tampered nonce");

        let mut bad_input = base_obj.as_object().expect("obj").clone();
        bad_input.insert("input".into(), json!("0xdeadbeef"));
        assert_sim_fallback(&bad_input, "tampered input");

        // Zero r or zero s MUST be rejected EVEN IF tx_hash matches the zero-r/zero-s RLP!
        let zero_r_rlp = build_legacy_rlp_manual(
            1,
            U256::from(10_000_000_000u64),
            21_000,
            Some(GOLDEN_TO),
            U256::from(1u64),
            &[],
            U256::from(27u64),
            U256::ZERO,
            U256::from(12345u64),
        );
        let zero_r_hash = keccak256(&zero_r_rlp);
        let zero_r_obj = json!({
            "type": "0x0",
            "hash": format!("{zero_r_hash:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{GOLDEN_TO:#x}"),
            "nonce": "0x1",
            "gasPrice": "0x2540be400",
            "gas": "0x5208",
            "value": "0x1",
            "input": "0x",
            "v": "0x1b",
            "r": "0x0",
            "s": "0x3039"
        });
        assert_sim_fallback(zero_r_obj.as_object().expect("obj"), "zero r");

        let zero_s_rlp = build_legacy_rlp_manual(
            1,
            U256::from(10_000_000_000u64),
            21_000,
            Some(GOLDEN_TO),
            U256::from(1u64),
            &[],
            U256::from(27u64),
            U256::from(12345u64),
            U256::ZERO,
        );
        let zero_s_hash = keccak256(&zero_s_rlp);
        let zero_s_obj = json!({
            "type": "0x0",
            "hash": format!("{zero_s_hash:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{GOLDEN_TO:#x}"),
            "nonce": "0x1",
            "gasPrice": "0x2540be400",
            "gas": "0x5208",
            "value": "0x1",
            "input": "0x",
            "v": "0x1b",
            "r": "0x3039",
            "s": "0x0"
        });
        assert_sim_fallback(zero_s_obj.as_object().expect("obj"), "zero s");

        // Unsigned RPC tx object (no r/s/v/yParity) continues to emit SimulatedCall (P0-07)
        let mut unsigned = base_obj.as_object().expect("obj").clone();
        unsigned.remove("r");
        unsigned.remove("s");
        unsigned.remove("yParity");
        assert_sim_fallback(&unsigned, "unsigned rpc tx");
    }

    #[test]
    fn explicit_raw_takes_precedence_empty_raw_reconstructs_and_metrics_track_reconstructed() {
        let clock: Arc<dyn RuntimeClock> = Arc::new(VirtualClock::new(1_798_800_000_000));
        let feed = PublicMempoolOrderflowFeed::new(PublicMempoolFeedConfig::default(), clock)
            .expect("feed");

        // 1. Explicit non-empty `"raw"` -> RawTx, does NOT increment raw_tx_reconstructed
        let explicit_hash = B256::repeat_byte(0x91);
        let explicit_obj = json!({
            "hash": format!("{explicit_hash:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{GOLDEN_TO:#x}"),
            "raw": "0x02f802aa"
        });
        let p1 = feed
            .ingest_rpc_tx_object(explicit_obj.as_object().expect("obj"), 1_000)
            .expect("admitted explicit raw");
        assert!(matches!(p1, PublicMempoolTxPayload::RawTx { .. }));
        assert_eq!(feed.metrics().raw_tx_reconstructed, 0);
        assert_eq!(feed.metrics().admitted, 1);

        // 2. Empty `"raw": "0x"` with full signed EIP-1559 fields -> falls into Step 1b reconstruction!
        let expected_empty = rlp_bytes_from_hex(EIP1559_EMPTY_AL_GOLDEN_HEX);
        let hash_empty = keccak256(&expected_empty);
        let to_empty = address!("4aF9495C4aC24c5CD3b0C90611550a1996415BCe");
        let recon_obj = json!({
            "type": "0x2",
            "chainId": "0x1",
            "hash": format!("{hash_empty:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{to_empty:#x}"),
            "nonce": "0x7",
            "maxPriorityFeePerGas": "0x59682f00",
            "maxFeePerGas": "0x6fc23ac00",
            "gas": "0x3d090",
            "value": "0x0",
            "input": "0xdeadbeef",
            "accessList": [],
            "yParity": "0x0",
            "r": "0xd0781dc6b997f403f85a5eb7895484aae3054e60e164552670f71616aeff1b32",
            "s": "0x10ddb3618892174a036855d0301beaaddee40bb221ae26b7b8b93ae311013401",
            "raw": "0x"
        });
        let p2 = feed
            .ingest_rpc_tx_object(recon_obj.as_object().expect("obj"), 1_001)
            .expect("admitted reconstructed raw");
        assert_eq!(
            p2,
            PublicMempoolTxPayload::RawTx {
                tx_hash: hash_empty,
                from: GOLDEN_SENDER,
                to: Some(to_empty),
                raw_tx: expected_empty,
            }
        );
        assert_eq!(feed.metrics().raw_tx_reconstructed, 1);
        assert_eq!(feed.metrics().admitted, 2);
        assert_eq!(feed.metrics().simulated_calls_captured, 0);

        // 3. Unsigned RPC tx -> SimulatedCall, increments simulated_calls_captured only
        let sim_hash = B256::repeat_byte(0x92);
        let sim_obj = json!({
            "hash": format!("{sim_hash:#x}"),
            "from": format!("{GOLDEN_SENDER:#x}"),
            "to": format!("{GOLDEN_TO:#x}"),
            "gas": "0x5208",
            "value": "0x1"
        });
        let p3 = feed
            .ingest_rpc_tx_object(sim_obj.as_object().expect("obj"), 1_002)
            .expect("admitted simulated call");
        assert!(matches!(p3, PublicMempoolTxPayload::SimulatedCall(_)));
        assert_eq!(feed.metrics().raw_tx_reconstructed, 1);
        assert_eq!(feed.metrics().simulated_calls_captured, 1);
        assert_eq!(feed.metrics().admitted, 3);
    }
}
