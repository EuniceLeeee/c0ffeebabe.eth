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

use alloy_primitives::{Address, Bytes, B256, U256};
use futures_util::{SinkExt, StreamExt};
use mev_contracts::{
    BoxFuture, HotPoolAdmissionConfig, HotPoolTier, OrderflowEvent, OrderflowFeed,
    OrderflowPayload, OrderflowStreamKind, PublicMempoolTxPayload, RuntimeClock,
    SimulatedCallPayload,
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
#[derive(Debug, Clone)]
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
        }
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

    /// Parses a raw RPC pending transaction JSON object using [`parse_pending_tx_payload`] and admits it (`P0-07`).
    /// Returns the parsed discriminated payload on valid `RawTx` or `SimulatedCall`, or `None` if rejected.
    pub fn ingest_rpc_tx_object(
        &self,
        obj: &serde_json::Map<String, Value>,
        received_at_ms: u64,
    ) -> Option<PublicMempoolTxPayload> {
        let Some(payload) = parse_pending_tx_payload(obj) else {
            self.shared
                .invalid_payloads_dropped
                .fetch_add(1, Ordering::Relaxed);
            return None;
        };
        let admitted = self
            .shared
            .try_admit_payload(payload.clone(), received_at_ms);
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

        loop {
            tokio::select! {
                biased;
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        let _ = write.send(Message::Close(None)).await;
                        let _ = write.flush().await;
                        shared.connected.store(false, Ordering::Release);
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
                        handle_mempool_message(&shared, txt.as_str(), &active_sub, el_rpc.as_ref());
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Ok(txt) = std::str::from_utf8(bin.as_ref()) {
                            handle_mempool_message(&shared, txt, &active_sub, el_rpc.as_ref());
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                }
            }
        }

        shared.connected.store(false, Ordering::Release);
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
    el_rpc: Option<&(String, reqwest::Client)>,
) {
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return;
    };
    let Some(obj) = parsed.as_object() else {
        return;
    };
    if obj.get("method").and_then(Value::as_str) != Some("eth_subscription") {
        return;
    }
    let Some(params) = obj.get("params").and_then(Value::as_object) else {
        return;
    };
    if params.get("subscription").and_then(Value::as_str) != Some(expected_sub) {
        return;
    }
    let Some(result) = params.get("result") else {
        return;
    };
    let now_ms = shared.clock.now_unix_ms();

    if let Some(tx_obj) = result.as_object() {
        if let Some(payload) = parse_pending_tx_payload(tx_obj) {
            shared.try_admit_payload(payload, now_ms);
        } else {
            shared
                .invalid_payloads_dropped
                .fetch_add(1, Ordering::Relaxed);
        }
        return;
    }

    if let Some(hash_str) = result.as_str() {
        let Ok(tx_hash) = parse_b256(hash_str) else {
            return;
        };
        if let Some((rpc_url, client)) = el_rpc {
            // R-29 bounded concurrency semaphore for hash -> tx resolution!
            if shared.is_high_priority_active() {
                shared
                    .dropped_high_priority_active
                    .fetch_add(1, Ordering::Relaxed);
                return;
            }
            let Ok(permit) = Arc::clone(&shared.best_effort_semaphore).try_acquire_owned() else {
                shared
                    .dropped_semaphore_saturated
                    .fetch_add(1, Ordering::Relaxed);
                return;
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
                let Ok(val) = resp.json::<Value>().await else {
                    return;
                };
                if let Some(tx_obj) = val.get("result").and_then(Value::as_object) {
                    if let Some(payload) = parse_pending_tx_payload(tx_obj) {
                        let ts = shared_c.clock.now_unix_ms();
                        shared_c.try_admit_payload(payload, ts);
                    } else {
                        shared_c
                            .invalid_payloads_dropped
                            .fetch_add(1, Ordering::Relaxed);
                    }
                }
            });
        } else {
            // P0-07 fail-closed: hash-only notification without loopback EL RPC cannot yield
            // either signed RLP `RawTx` or a valid `SimulatedCall`; drop instead of emitting empty `raw_tx`!
            shared
                .invalid_payloads_dropped
                .fetch_add(1, Ordering::Relaxed);
        }
    }
}

/// Strictly classifies an Ethereum RPC pending transaction object (`P0-07`):
///
/// 1. Emits [`PublicMempoolTxPayload::RawTx`] ONLY when real non-empty signed RLP bytes exist
///    in `"raw"` or `"rawTx"` — NEVER shoving plain RPC `"input"` / `"data"` calldata into `raw_tx`!
/// 2. When `"raw"`/`"rawTx"` is absent or empty, emits [`PublicMempoolTxPayload::SimulatedCall`]
///    if valid RPC call fields (`from`, `gas`/`gasLimit`, optional `to`/`input`/`value`/`nonce`) exist.
/// 3. Rejects (`None`) malformed or hollow objects where neither is valid.
pub fn parse_pending_tx_payload(
    obj: &serde_json::Map<String, Value>,
) -> Option<PublicMempoolTxPayload> {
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
                    return Some(PublicMempoolTxPayload::RawTx {
                        tx_hash,
                        from: from_opt.unwrap_or(Address::ZERO),
                        to,
                        raw_tx,
                    });
                }
            }
        }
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

    Some(PublicMempoolTxPayload::SimulatedCall(SimulatedCallPayload {
        tx_hash,
        from,
        to,
        data,
        value,
        gas_limit,
        max_fee_per_gas_wei,
        nonce,
        target_block,
    }))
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
