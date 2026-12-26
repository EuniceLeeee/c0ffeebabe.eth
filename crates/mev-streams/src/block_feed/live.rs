//! `LiveBlockFeed`: Concurrent Beacon SSE + Reth WebSocket `newHeads` race block feed.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - Pure-Rust `rustls` + `ring` TLS stack (ZERO OpenSSL!)
//! - Strict Tokio I/O isolation (R-26 / R-29): ZERO blocking CPU work, ZERO MDBX calls
//! - Immediate RFC 6455 `Ping -> Pong` flush (`< 5 ms`) that NEVER resets the business
//!   head watchdog (`ws_head_watchdog_ms == 0` disables watchdog, R-16!)
//! - ZERO raw `SystemTime::now()` — all timestamps & watchdogs driven by injected `Arc<dyn RuntimeClock>`
//! - Immediate atomic `execution_epoch` increment on every accepted `NewHead` / `Reorg` (R-10)
//! - Exponential backoff reconnect on both Beacon SSE and WS `newHeads` + clean cancellation

#![forbid(unsafe_code)]

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use alloy_primitives::B256;
use futures_util::{SinkExt, StreamExt};
use mev_contracts::{
    BlockEvent, BlockFeed, BlockFeedSource, BlockHeaderSummary, BoxFuture, RuntimeClock, SystemClock,
};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use serde_json::{json, Value};
use tokio::sync::{mpsc, watch, Semaphore};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::Message;
use tokio_tungstenite::{connect_async_tls_with_config, Connector};

use crate::block_feed::dedup::{CanonicalHeadTracker, HeadIngestDecision, HeadTrackerMetrics};
use crate::block_feed::header_parse::{
    fetch_eth_header_by_hash, fetch_eth_header_by_number, parse_beacon_head_sse_event,
    parse_eth_header_value, BlockFeedError, SseFrameParser,
};
use crate::ws_stream::ensure_rustls_crypto_provider;

const DEFAULT_RECONNECT_BASE_MS: u64 = 200;
const DEFAULT_RECONNECT_MAX_MS: u64 = 30_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_EL_RPC_TIMEOUT_MS: u64 = 2_000;
const DEFAULT_CHANNEL_CAPACITY: usize = 256;
const MAX_CONCURRENT_BEACON_EL_FETCHES: usize = 8;
const MAX_SEEN_BEACON_KEYS: usize = 256;

#[inline]
fn lock_ok<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Configuration for [`LiveBlockFeed`].
#[derive(Debug, Clone)]
pub struct LiveBlockFeedConfig {
    /// Base Beacon REST URL (e.g. `http://127.0.0.1:5052`) or full SSE URL (`/eth/v1/events?topics=head`).
    pub beacon_sse_url: Option<String>,
    /// Reth WebSocket URL (`ws://127.0.0.1:8546` or `wss://...`) for `eth_subscribe(["newHeads"])`.
    pub reth_ws_url: Option<String>,
    /// Optional Execution-Layer HTTP JSON-RPC URL (`http://127.0.0.1:8545`) used when Beacon SSE
    /// arrives first and requires `eth_getBlockByHash` / `eth_getBlockByNumber("latest")`.
    pub el_rpc_url: Option<String>,
    /// Initial exponential backoff delay in milliseconds on transport disconnect.
    pub reconnect_base_ms: u64,
    /// Maximum exponential backoff delay cap in milliseconds.
    pub reconnect_max_ms: u64,
    /// Connect + subscription handshake timeout in milliseconds.
    pub handshake_timeout_ms: u64,
    /// HTTP timeout for EL header resolution RPCs triggered by Beacon SSE.
    pub el_rpc_timeout_ms: u64,
    /// Business head watchdog timeout on Reth WS `newHeads` in milliseconds.
    /// `0` disables the watchdog (R-16). RFC 6455 `Ping` frames NEVER reset this watchdog!
    pub ws_head_watchdog_ms: u64,
    /// Optional custom TLS CA PEM (pure `rustls` + `ring`) for private/test TLS servers.
    pub custom_tls_ca_pem: Option<String>,
    /// Bounded event channel capacity between ingress tasks and `BlockFeed::next_event`.
    pub channel_capacity: usize,
}

impl Default for LiveBlockFeedConfig {
    fn default() -> Self {
        Self {
            beacon_sse_url: None,
            reth_ws_url: None,
            el_rpc_url: None,
            reconnect_base_ms: DEFAULT_RECONNECT_BASE_MS,
            reconnect_max_ms: DEFAULT_RECONNECT_MAX_MS,
            handshake_timeout_ms: DEFAULT_HANDSHAKE_TIMEOUT_MS,
            el_rpc_timeout_ms: DEFAULT_EL_RPC_TIMEOUT_MS,
            ws_head_watchdog_ms: 0,
            custom_tls_ca_pem: None,
            channel_capacity: DEFAULT_CHANNEL_CAPACITY,
        }
    }
}

/// Point-in-time telemetry snapshot for [`LiveBlockFeed`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LiveBlockFeedMetrics {
    pub beacon_connected: bool,
    pub ws_connected: bool,
    pub beacon_connects: u64,
    pub beacon_reconnects: u64,
    pub beacon_events_received: u64,
    pub beacon_el_fetches: u64,
    pub beacon_el_fetch_errors: u64,
    pub ws_connects: u64,
    pub ws_reconnects: u64,
    pub ws_heads_received: u64,
    pub ws_pings_received: u64,
    pub ws_pongs_sent: u64,
    pub ws_watchdog_trips: u64,
    pub last_ws_pong_latency_us: u64,
    pub max_ws_pong_latency_us: u64,
    pub last_beacon_backoff_ms: u64,
    pub last_ws_backoff_ms: u64,
    pub last_invalidation_at_ms: u64,
    pub tracker: HeadTrackerMetrics,
}

/// Cloneable cancellation handle allowing any task to cleanly stop [`LiveBlockFeed`].
#[derive(Clone)]
pub struct LiveBlockFeedShutdown {
    tx: watch::Sender<bool>,
    flag: Arc<AtomicBool>,
}

impl LiveBlockFeedShutdown {
    /// Signals clean cancellation to Beacon SSE, Reth WS `newHeads`, and `next_event`.
    pub fn shutdown(&self) {
        self.flag.store(true, Ordering::Release);
        let _ = self.tx.send(true);
    }

    pub fn is_shutdown(&self) -> bool {
        self.flag.load(Ordering::Acquire)
    }
}

struct LiveSharedCounters {
    beacon_connected: AtomicBool,
    ws_connected: AtomicBool,
    beacon_connects: AtomicU64,
    beacon_reconnects: AtomicU64,
    beacon_events_received: AtomicU64,
    beacon_el_fetches: AtomicU64,
    beacon_el_fetch_errors: AtomicU64,
    ws_connects: AtomicU64,
    ws_reconnects: AtomicU64,
    ws_heads_received: AtomicU64,
    ws_pings_received: AtomicU64,
    ws_pongs_sent: AtomicU64,
    ws_watchdog_trips: AtomicU64,
    last_ws_pong_latency_us: AtomicU64,
    max_ws_pong_latency_us: AtomicU64,
    last_beacon_backoff_ms: AtomicU64,
    last_ws_backoff_ms: AtomicU64,
    last_invalidation_at_ms: AtomicU64,
}

impl Default for LiveSharedCounters {
    fn default() -> Self {
        Self {
            beacon_connected: AtomicBool::new(false),
            ws_connected: AtomicBool::new(false),
            beacon_connects: AtomicU64::new(0),
            beacon_reconnects: AtomicU64::new(0),
            beacon_events_received: AtomicU64::new(0),
            beacon_el_fetches: AtomicU64::new(0),
            beacon_el_fetch_errors: AtomicU64::new(0),
            ws_connects: AtomicU64::new(0),
            ws_reconnects: AtomicU64::new(0),
            ws_heads_received: AtomicU64::new(0),
            ws_pings_received: AtomicU64::new(0),
            ws_pongs_sent: AtomicU64::new(0),
            ws_watchdog_trips: AtomicU64::new(0),
            last_ws_pong_latency_us: AtomicU64::new(0),
            max_ws_pong_latency_us: AtomicU64::new(0),
            last_beacon_backoff_ms: AtomicU64::new(0),
            last_ws_backoff_ms: AtomicU64::new(0),
            last_invalidation_at_ms: AtomicU64::new(0),
        }
    }
}

struct LiveSharedState {
    clock: Arc<dyn RuntimeClock>,
    execution_epoch: Arc<AtomicU64>,
    tracker: Mutex<CanonicalHeadTracker>,
    counters: LiveSharedCounters,
    event_tx: mpsc::Sender<BlockEvent>,
    shutdown_flag: Arc<AtomicBool>,
}

impl LiveSharedState {
    fn publish_header(&self, header: BlockHeaderSummary, source: BlockFeedSource) {
        if self.shutdown_flag.load(Ordering::Acquire) {
            return;
        }
        let received_at_ms = self.clock.now_unix_ms();
        let decision = {
            let mut tracker = lock_ok(&self.tracker);
            tracker.ingest(header, source, received_at_ms, || {
                self.execution_epoch.fetch_add(1, Ordering::AcqRel) + 1
            })
        };
        if let HeadIngestDecision::Emit(ev) = decision {
            // Non-blocking send; channel capacity (default 256) comfortably absorbs bursty races.
            let _ = self.event_tx.try_send(ev);
        }
    }

    fn record_pong_latency_us(&self, us: u64) {
        self.counters
            .last_ws_pong_latency_us
            .store(us, Ordering::Relaxed);
        let mut cur = self.counters.max_ws_pong_latency_us.load(Ordering::Relaxed);
        while us > cur {
            match self.counters.max_ws_pong_latency_us.compare_exchange_weak(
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

    fn snapshot_metrics(&self) -> LiveBlockFeedMetrics {
        let tracker = lock_ok(&self.tracker).metrics();
        LiveBlockFeedMetrics {
            beacon_connected: self.counters.beacon_connected.load(Ordering::Acquire),
            ws_connected: self.counters.ws_connected.load(Ordering::Acquire),
            beacon_connects: self.counters.beacon_connects.load(Ordering::Relaxed),
            beacon_reconnects: self.counters.beacon_reconnects.load(Ordering::Relaxed),
            beacon_events_received: self.counters.beacon_events_received.load(Ordering::Relaxed),
            beacon_el_fetches: self.counters.beacon_el_fetches.load(Ordering::Relaxed),
            beacon_el_fetch_errors: self.counters.beacon_el_fetch_errors.load(Ordering::Relaxed),
            ws_connects: self.counters.ws_connects.load(Ordering::Relaxed),
            ws_reconnects: self.counters.ws_reconnects.load(Ordering::Relaxed),
            ws_heads_received: self.counters.ws_heads_received.load(Ordering::Relaxed),
            ws_pings_received: self.counters.ws_pings_received.load(Ordering::Relaxed),
            ws_pongs_sent: self.counters.ws_pongs_sent.load(Ordering::Relaxed),
            ws_watchdog_trips: self.counters.ws_watchdog_trips.load(Ordering::Relaxed),
            last_ws_pong_latency_us: self
                .counters
                .last_ws_pong_latency_us
                .load(Ordering::Relaxed),
            max_ws_pong_latency_us: self
                .counters
                .max_ws_pong_latency_us
                .load(Ordering::Relaxed),
            last_beacon_backoff_ms: self
                .counters
                .last_beacon_backoff_ms
                .load(Ordering::Relaxed),
            last_ws_backoff_ms: self.counters.last_ws_backoff_ms.load(Ordering::Relaxed),
            last_invalidation_at_ms: self
                .counters
                .last_invalidation_at_ms
                .load(Ordering::Relaxed),
            tracker,
        }
    }
}

/// Live Beacon SSE + Reth WS `newHeads` race block feed implementing `mev_contracts::BlockFeed`.
pub struct LiveBlockFeed {
    pub beacon_sse_url: String,
    pub reth_ws_url: String,
    config: LiveBlockFeedConfig,
    execution_epoch: Arc<AtomicU64>,
    shared: Arc<LiveSharedState>,
    event_rx: mpsc::Receiver<BlockEvent>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    shutdown_flag: Arc<AtomicBool>,
    pending: VecDeque<BlockEvent>,
    tasks: Vec<JoinHandle<()>>,
    started: bool,
    finished: bool,
}

impl LiveBlockFeed {
    /// Backwards-compatible constructor preserved for `mev-bin` (`SystemClock` + default live config).
    pub fn new(beacon_sse_url: impl Into<String>, reth_ws_url: impl Into<String>) -> Self {
        let beacon = beacon_sse_url.into();
        let reth = reth_ws_url.into();
        let cfg = LiveBlockFeedConfig {
            beacon_sse_url: non_empty_opt(&beacon),
            reth_ws_url: non_empty_opt(&reth),
            ..LiveBlockFeedConfig::default()
        };
        Self::with_config(cfg, Arc::new(SystemClock))
    }

    /// Constructs a fully configured [`LiveBlockFeed`] with mandatory injected [`RuntimeClock`].
    ///
    /// Does not spawn Tokio tasks until [`Self::start`] or the first [`BlockFeed::next_event`] call,
    /// so construction is safe outside an async runtime.
    pub fn with_config(config: LiveBlockFeedConfig, clock: Arc<dyn RuntimeClock>) -> Self {
        let beacon_sse_url = config.beacon_sse_url.clone().unwrap_or_default();
        let reth_ws_url = config.reth_ws_url.clone().unwrap_or_default();
        let cap = config.channel_capacity.max(16);
        let (event_tx, event_rx) = mpsc::channel(cap);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let shutdown_flag = Arc::new(AtomicBool::new(false));
        let execution_epoch = Arc::new(AtomicU64::new(0));

        let shared = Arc::new(LiveSharedState {
            clock,
            execution_epoch: Arc::clone(&execution_epoch),
            tracker: Mutex::new(CanonicalHeadTracker::new()),
            counters: LiveSharedCounters::default(),
            event_tx,
            shutdown_flag: Arc::clone(&shutdown_flag),
        });

        Self {
            beacon_sse_url,
            reth_ws_url,
            config,
            execution_epoch,
            shared,
            event_rx,
            shutdown_tx,
            shutdown_rx,
            shutdown_flag,
            pending: VecDeque::new(),
            tasks: Vec::new(),
            started: false,
            finished: false,
        }
    }

    /// Enqueues a manual event ahead of network ingress (retained for deterministic harness tests).
    pub fn push_event(&mut self, event: BlockEvent) {
        self.pending.push_back(event);
    }

    /// Builds the pure-Rust `rustls` + `ring` HTTP/SSE streaming client (ZERO OpenSSL, no global timeout).
    pub fn build_beacon_sse_client() -> Result<reqwest::Client, String> {
        build_http_client(None, DEFAULT_HANDSHAKE_TIMEOUT_MS, None)
            .map_err(|e| format!("failed to construct Beacon SSE rustls client: {e}"))
    }

    /// Returns a cloneable shutdown handle to cancel live ingress tasks cleanly from any task.
    pub fn shutdown_handle(&self) -> LiveBlockFeedShutdown {
        LiveBlockFeedShutdown {
            tx: self.shutdown_tx.clone(),
            flag: Arc::clone(&self.shutdown_flag),
        }
    }

    /// Triggers graceful cancellation of both Beacon SSE and Reth WS `newHeads` tasks.
    pub fn shutdown(&self) {
        self.shutdown_flag.store(true, Ordering::Release);
        let _ = self.shutdown_tx.send(true);
    }

    /// Returns a snapshot of live transport, Ping/Pong, watchdog, and dedup/reorg metrics.
    pub fn metrics(&self) -> LiveBlockFeedMetrics {
        self.shared.snapshot_metrics()
    }

    /// Returns the latest canonical head tracked across Beacon SSE and WS `newHeads`.
    pub fn canonical_head(&self) -> Option<BlockHeaderSummary> {
        lock_ok(&self.shared.tracker).canonical_head().cloned()
    }

    fn has_network_endpoints(&self) -> bool {
        self.config
            .beacon_sse_url
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
            || self
                .config
                .reth_ws_url
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
    }

    /// Spawns concurrent Beacon SSE and Reth WS `newHeads` Tokio I/O tasks (idempotent).
    ///
    /// Must be called from within a Tokio runtime.
    pub fn start(&mut self) -> Result<(), BlockFeedError> {
        if self.started || self.shutdown_flag.load(Ordering::Acquire) {
            return Ok(());
        }
        ensure_rustls_crypto_provider();
        self.started = true;

        let base_backoff = self.config.reconnect_base_ms.max(10);
        let max_backoff = self.config.reconnect_max_ms.max(base_backoff);
        let handshake_ms = self.config.handshake_timeout_ms.max(50);
        let el_rpc_timeout_ms = self.config.el_rpc_timeout_ms.max(50);

        if let Some(beacon_url) = self
            .config
            .beacon_sse_url
            .as_deref()
            .and_then(non_empty_opt)
        {
            let sse_url = normalize_beacon_sse_url(&beacon_url)?;
            let sse_client = build_http_client(
                self.config.custom_tls_ca_pem.as_deref(),
                handshake_ms,
                None,
            )?;
            let el_client = build_http_client(
                self.config.custom_tls_ca_pem.as_deref(),
                handshake_ms,
                Some(el_rpc_timeout_ms),
            )?;
            let shared = Arc::clone(&self.shared);
            let shutdown_rx = self.shutdown_rx.clone();
            let el_rpc_url = self
                .config
                .el_rpc_url
                .as_deref()
                .and_then(non_empty_opt);

            let handle = tokio::spawn(async move {
                run_beacon_sse_loop(
                    shared,
                    sse_url,
                    sse_client,
                    el_rpc_url,
                    el_client,
                    base_backoff,
                    max_backoff,
                    shutdown_rx,
                )
                .await;
            });
            self.tasks.push(handle);
        }

        if let Some(ws_url) = self.config.reth_ws_url.as_deref().and_then(non_empty_opt) {
            let connector = build_ws_tls_connector(self.config.custom_tls_ca_pem.as_deref())?;
            let shared = Arc::clone(&self.shared);
            let shutdown_rx = self.shutdown_rx.clone();
            let watchdog_ms = self.config.ws_head_watchdog_ms;

            let handle = tokio::spawn(async move {
                run_reth_ws_loop(
                    shared,
                    ws_url,
                    connector,
                    base_backoff,
                    max_backoff,
                    handshake_ms,
                    watchdog_ms,
                    shutdown_rx,
                )
                .await;
            });
            self.tasks.push(handle);
        }

        Ok(())
    }
}

impl Drop for LiveBlockFeed {
    fn drop(&mut self) {
        self.shutdown();
        for handle in self.tasks.drain(..) {
            handle.abort();
        }
    }
}

impl BlockFeed for LiveBlockFeed {
    fn source_kind(&self) -> BlockFeedSource {
        if self
            .config
            .beacon_sse_url
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        {
            BlockFeedSource::BeaconSse
        } else {
            BlockFeedSource::RethNewHeads
        }
    }

    fn current_execution_epoch(&self) -> u64 {
        self.execution_epoch.load(Ordering::Acquire)
    }

    fn invalidate_context(&self, _reason: &str, clock: &dyn RuntimeClock) -> u64 {
        self.shared
            .counters
            .last_invalidation_at_ms
            .store(clock.now_unix_ms(), Ordering::Relaxed);
        self.execution_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    fn next_event<'a>(&'a mut self, _clock: &'a dyn RuntimeClock) -> BoxFuture<'a, Option<BlockEvent>> {
        Box::pin(async move {
            if let Some(ev) = self.pending.pop_front() {
                return Some(ev);
            }
            if self.finished {
                return None;
            }
            if self.shutdown_flag.load(Ordering::Acquire) {
                self.finished = true;
                return Some(BlockEvent::EndOfStream {
                    reason: "live_feed_shutdown".to_string(),
                });
            }
            if !self.started {
                if !self.has_network_endpoints() {
                    return None;
                }
                if let Err(err) = self.start() {
                    self.finished = true;
                    return Some(BlockEvent::EndOfStream {
                        reason: format!("live_feed_start_failed:{err}"),
                    });
                }
            }

            let mut shutdown_rx = self.shutdown_rx.clone();
            if *shutdown_rx.borrow() {
                self.finished = true;
                return Some(BlockEvent::EndOfStream {
                    reason: "live_feed_shutdown".to_string(),
                });
            }

            tokio::select! {
                biased;
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        self.finished = true;
                        Some(BlockEvent::EndOfStream {
                            reason: "live_feed_shutdown".to_string(),
                        })
                    } else {
                        self.event_rx.recv().await
                    }
                }
                maybe_ev = self.event_rx.recv() => {
                    match maybe_ev {
                        Some(ev) => Some(ev),
                        None => {
                            self.finished = true;
                            Some(BlockEvent::EndOfStream {
                                reason: "live_feed_closed".to_string(),
                            })
                        }
                    }
                }
            }
        })
    }
}

fn non_empty_opt(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn normalize_beacon_sse_url(raw: &str) -> Result<String, BlockFeedError> {
    let trimmed = raw.trim();
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| BlockFeedError::InvalidUrl("invalid beacon sse url".to_string()))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(BlockFeedError::InvalidUrl(format!(
            "unsupported beacon sse scheme: {}",
            parsed.scheme()
        )));
    }
    if parsed.path().contains("/eth/v1/events") {
        Ok(trimmed.to_string())
    } else {
        let base = trimmed.trim_end_matches('/');
        Ok(format!("{base}/eth/v1/events?topics=head"))
    }
}

pub(crate) fn build_http_client(
    custom_ca_pem: Option<&str>,
    connect_timeout_ms: u64,
    request_timeout_ms: Option<u64>,
) -> Result<reqwest::Client, BlockFeedError> {
    ensure_rustls_crypto_provider();
    let mut builder = reqwest::Client::builder()
        .use_rustls_tls()
        .no_proxy()
        .connect_timeout(Duration::from_millis(connect_timeout_ms.max(50)));
    if let Some(req_ms) = request_timeout_ms {
        builder = builder.timeout(Duration::from_millis(req_ms.max(50)));
    }
    if let Some(pem) = custom_ca_pem {
        let cert = reqwest::Certificate::from_pem(pem.as_bytes())
            .map_err(|e| BlockFeedError::TlsConfigError(format!("invalid custom CA PEM: {e}")))?;
        builder = builder.add_root_certificate(cert);
    }
    builder
        .build()
        .map_err(|e| BlockFeedError::TlsConfigError(format!("reqwest rustls build failed: {e}")))
}

#[allow(deprecated)]
fn build_ws_tls_connector(custom_ca_pem: Option<&str>) -> Result<Option<Connector>, BlockFeedError> {
    ensure_rustls_crypto_provider();
    let Some(pem) = custom_ca_pem else {
        return Ok(None);
    };
    let mut store = rustls::RootCertStore::empty();
    let mut count = 0usize;
    for cert_res in CertificateDer::pem_slice_iter(pem.as_bytes()) {
        let cert = cert_res
            .map_err(|e| BlockFeedError::TlsConfigError(format!("invalid WS CA PEM: {e}")))?;
        store
            .add(cert)
            .map_err(|e| BlockFeedError::TlsConfigError(format!("add WS CA cert failed: {e}")))?;
        count += 1;
    }
    if count == 0 {
        return Err(BlockFeedError::TlsConfigError(
            "custom WS TLS CA PEM contained zero certificates".to_string(),
        ));
    }
    let cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|e| BlockFeedError::TlsConfigError(format!("rustls versions failed: {e}")))?
    .with_root_certificates(store)
    .with_no_client_auth();
    Ok(Some(Connector::Rustls(Arc::new(cfg))))
}

async fn wait_for_shutdown_true(shutdown_rx: &mut watch::Receiver<bool>) {
    if *shutdown_rx.borrow() {
        return;
    }
    while shutdown_rx.changed().await.is_ok() {
        if *shutdown_rx.borrow() {
            return;
        }
    }
}

async fn wait_backoff_or_shutdown(shutdown_rx: &mut watch::Receiver<bool>, delay_ms: u64) -> bool {
    if *shutdown_rx.borrow() {
        return true;
    }
    tokio::select! {
        biased;
        _ = wait_for_shutdown_true(shutdown_rx) => true,
        _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => *shutdown_rx.borrow(),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_beacon_sse_loop(
    shared: Arc<LiveSharedState>,
    sse_url: String,
    sse_client: reqwest::Client,
    el_rpc_url: Option<String>,
    el_client: reqwest::Client,
    base_backoff_ms: u64,
    max_backoff_ms: u64,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut backoff_ms = base_backoff_ms;
    let el_fetch_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_BEACON_EL_FETCHES));
    let mut seen_beacon_ring: VecDeque<(u64, B256)> = VecDeque::new();
    let mut seen_beacon_set: HashSet<(u64, B256)> = HashSet::new();

    while !*shutdown_rx.borrow() && !shared.shutdown_flag.load(Ordering::Acquire) {
        let req_fut = sse_client
            .get(&sse_url)
            .header("accept", "text/event-stream")
            .header("cache-control", "no-cache")
            .send();

        let resp = tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    break;
                }
                continue;
            }
            out = req_fut => match out {
                Ok(r) if r.status().is_success() => r,
                Ok(_) | Err(_) => {
                    shared.counters.beacon_connected.store(false, Ordering::Release);
                    shared.counters.beacon_reconnects.fetch_add(1, Ordering::Relaxed);
                    shared.counters.last_beacon_backoff_ms.store(backoff_ms, Ordering::Relaxed);
                    if wait_backoff_or_shutdown(&mut shutdown_rx, backoff_ms).await {
                        break;
                    }
                    backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
                    continue;
                }
            }
        };

        backoff_ms = base_backoff_ms;
        seen_beacon_ring.clear();
        seen_beacon_set.clear();
        shared.counters.beacon_connected.store(true, Ordering::Release);
        shared.counters.beacon_connects.fetch_add(1, Ordering::Relaxed);

        let mut parser = SseFrameParser::new();
        let mut byte_stream = resp.bytes_stream();

        loop {
            let chunk_opt = tokio::select! {
                biased;
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        shared.counters.beacon_connected.store(false, Ordering::Release);
                        return;
                    }
                    continue;
                }
                item = byte_stream.next() => item,
            };

            let Some(Ok(bytes)) = chunk_opt else {
                break;
            };

            let Ok(raw_events) = parser.push_bytes(&bytes) else {
                break;
            };

            for raw_ev in raw_events {
                let Some(beacon_ev) = parse_beacon_head_sse_event(&raw_ev) else {
                    continue;
                };
                shared
                    .counters
                    .beacon_events_received
                    .fetch_add(1, Ordering::Relaxed);

                let key = (beacon_ev.slot, beacon_ev.block_root);
                if !seen_beacon_set.insert(key) {
                    continue;
                }
                seen_beacon_ring.push_back(key);
                while seen_beacon_ring.len() > MAX_SEEN_BEACON_KEYS {
                    if let Some(old) = seen_beacon_ring.pop_front() {
                        seen_beacon_set.remove(&old);
                    }
                }

                if let Some(inline_header) = beacon_ev.inline_header {
                    shared.publish_header(inline_header, BlockFeedSource::BeaconSse);
                    continue;
                }

                if let Some(ref rpc_url) = el_rpc_url {
                    let Ok(permit) = Arc::clone(&el_fetch_sem).try_acquire_owned() else {
                        continue;
                    };
                    let shared_clone = Arc::clone(&shared);
                    let client_clone = el_client.clone();
                    let rpc_clone = rpc_url.clone();
                    let lookup_hash = beacon_ev
                        .execution_block_hash
                        .unwrap_or(beacon_ev.block_root);
                    let slot = beacon_ev.slot;
                    let mut task_shutdown = shutdown_rx.clone();

                    tokio::spawn(async move {
                        let _permit = permit;
                        shared_clone
                            .counters
                            .beacon_el_fetches
                            .fetch_add(1, Ordering::Relaxed);

                        let fetch_fut = async {
                            match fetch_eth_header_by_hash(
                                &client_clone,
                                &rpc_clone,
                                lookup_hash,
                                Some(slot),
                            )
                            .await
                            {
                                Ok(Some(hdr)) => Ok(Some(hdr)),
                                Ok(None) => {
                                    // CL beacon block root was not indexed as an EL hash;
                                    // fall back to canonical local EL `latest` head.
                                    fetch_eth_header_by_number(
                                        &client_clone,
                                        &rpc_clone,
                                        None,
                                        Some(slot),
                                    )
                                    .await
                                }
                                Err(err) => Err(err),
                            }
                        };

                        let outcome = tokio::select! {
                            biased;
                            _ = wait_for_shutdown_true(&mut task_shutdown) => return,
                            out = fetch_fut => out,
                        };

                        match outcome {
                            Ok(Some(hdr)) => {
                                shared_clone.publish_header(hdr, BlockFeedSource::BeaconSse);
                            }
                            Ok(None) => {}
                            Err(_) => {
                                shared_clone
                                    .counters
                                    .beacon_el_fetch_errors
                                    .fetch_add(1, Ordering::Relaxed);
                            }
                        }
                    });
                }
            }
        }

        shared.counters.beacon_connected.store(false, Ordering::Release);
        if *shutdown_rx.borrow() || shared.shutdown_flag.load(Ordering::Acquire) {
            break;
        }
        shared
            .counters
            .beacon_reconnects
            .fetch_add(1, Ordering::Relaxed);
        shared
            .counters
            .last_beacon_backoff_ms
            .store(backoff_ms, Ordering::Relaxed);
        if wait_backoff_or_shutdown(&mut shutdown_rx, backoff_ms).await {
            break;
        }
        backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
    }

    shared.counters.beacon_connected.store(false, Ordering::Release);
}

#[allow(clippy::too_many_arguments)]
async fn run_reth_ws_loop(
    shared: Arc<LiveSharedState>,
    ws_url: String,
    connector: Option<Connector>,
    base_backoff_ms: u64,
    max_backoff_ms: u64,
    handshake_ms: u64,
    watchdog_ms: u64,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut backoff_ms = base_backoff_ms;

    while !*shutdown_rx.borrow() && !shared.shutdown_flag.load(Ordering::Acquire) {
        let connect_fut = async {
            let req = ws_url
                .as_str()
                .into_client_request()
                .map_err(|_| "invalid ws request")?;
            match tokio::time::timeout(
                Duration::from_millis(handshake_ms),
                connect_async_tls_with_config(req, None, true, connector.clone()),
            )
            .await
            {
                Ok(Ok((ws, _))) => Ok(ws),
                Ok(Err(_)) | Err(_) => Err("ws handshake failed"),
            }
        };

        let ws_stream = tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    break;
                }
                continue;
            }
            out = connect_fut => match out {
                Ok(ws) => ws,
                Err(_) => {
                    shared.counters.ws_connected.store(false, Ordering::Release);
                    shared.counters.ws_reconnects.fetch_add(1, Ordering::Relaxed);
                    shared.counters.last_ws_backoff_ms.store(backoff_ms, Ordering::Relaxed);
                    if wait_backoff_or_shutdown(&mut shutdown_rx, backoff_ms).await {
                        break;
                    }
                    backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
                    continue;
                }
            }
        };

        let (mut write, mut read) = ws_stream.split();
        let sub_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_subscribe",
            "params": ["newHeads"],
        });

        let send_ok = write.send(Message::Text(sub_req.to_string().into())).await.is_ok()
            && write.flush().await.is_ok();
        if !send_ok {
            shared.counters.ws_reconnects.fetch_add(1, Ordering::Relaxed);
            shared
                .counters
                .last_ws_backoff_ms
                .store(backoff_ms, Ordering::Relaxed);
            if wait_backoff_or_shutdown(&mut shutdown_rx, backoff_ms).await {
                break;
            }
            backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
            continue;
        }

        // Wait for `eth_subscribe` acknowledgement while still servicing any RFC 6455 Ping immediately.
        let sub_deadline = tokio::time::sleep(Duration::from_millis(handshake_ms));
        tokio::pin!(sub_deadline);
        let mut subscription_id: Option<String> = None;

        while subscription_id.is_none() {
            tokio::select! {
                biased;
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        let _ = write.send(Message::Close(None)).await;
                        let _ = write.flush().await;
                        return;
                    }
                }
                _ = &mut sub_deadline => {
                    break;
                }
                msg = read.next() => match msg {
                    Some(Ok(Message::Ping(payload))) => {
                        let t0 = Instant::now();
                        shared.counters.ws_pings_received.fetch_add(1, Ordering::Relaxed);
                        if write.send(Message::Pong(payload)).await.is_err() || write.flush().await.is_err() {
                            break;
                        }
                        shared.counters.ws_pongs_sent.fetch_add(1, Ordering::Relaxed);
                        shared.record_pong_latency_us(u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX));
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {}
                    Some(Ok(Message::Text(txt))) => {
                        if let Some(sub_id) = parse_subscribe_ack(txt.as_str()) {
                            subscription_id = Some(sub_id);
                        } else if is_subscribe_error(txt.as_str()) {
                            break;
                        }
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Ok(txt) = std::str::from_utf8(bin.as_ref()) {
                            if let Some(sub_id) = parse_subscribe_ack(txt) {
                                subscription_id = Some(sub_id);
                            } else if is_subscribe_error(txt) {
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                }
            }
        }

        let Some(sub_id) = subscription_id else {
            shared.counters.ws_connected.store(false, Ordering::Release);
            shared.counters.ws_reconnects.fetch_add(1, Ordering::Relaxed);
            shared
                .counters
                .last_ws_backoff_ms
                .store(backoff_ms, Ordering::Relaxed);
            if wait_backoff_or_shutdown(&mut shutdown_rx, backoff_ms).await {
                break;
            }
            backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
            continue;
        };

        // Subscribed successfully — reset backoff and start business head watchdog.
        backoff_ms = base_backoff_ms;
        shared.counters.ws_connected.store(true, Ordering::Release);
        shared.counters.ws_connects.fetch_add(1, Ordering::Relaxed);

        let mut last_business_head_ms = shared.clock.now_unix_ms();
        let tick_ms = if watchdog_ms > 0 {
            (watchdog_ms / 4).clamp(5, 250)
        } else {
            1_000
        };
        let mut wd_interval = tokio::time::interval(Duration::from_millis(tick_ms));
        wd_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Consume immediate first tick so watchdog measures from subscription time.
        wd_interval.tick().await;

        loop {
            tokio::select! {
                biased;
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        let _ = write.send(Message::Close(None)).await;
                        let _ = write.flush().await;
                        shared.counters.ws_connected.store(false, Ordering::Release);
                        return;
                    }
                }
                _ = async {
                    if watchdog_ms > 0 {
                        wd_interval.tick().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    let elapsed = shared.clock.now_unix_ms().saturating_sub(last_business_head_ms);
                    if elapsed >= watchdog_ms {
                        shared.counters.ws_watchdog_trips.fetch_add(1, Ordering::Relaxed);
                        let _ = write.send(Message::Close(None)).await;
                        let _ = write.flush().await;
                        break;
                    }
                }
                msg = read.next() => match msg {
                    Some(Ok(Message::Ping(payload))) => {
                        // R-16 / R-26: Flush Pong immediately (< 5 ms) and NEVER reset business watchdog!
                        let t0 = Instant::now();
                        shared.counters.ws_pings_received.fetch_add(1, Ordering::Relaxed);
                        if write.send(Message::Pong(payload)).await.is_err() || write.flush().await.is_err() {
                            break;
                        }
                        shared.counters.ws_pongs_sent.fetch_add(1, Ordering::Relaxed);
                        shared.record_pong_latency_us(u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX));
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {
                        // Control frames NEVER reset business head watchdog.
                    }
                    Some(Ok(Message::Text(txt))) => {
                        if let Some(header) = parse_new_heads_notification(txt.as_str(), &sub_id) {
                            last_business_head_ms = shared.clock.now_unix_ms();
                            shared.counters.ws_heads_received.fetch_add(1, Ordering::Relaxed);
                            shared.publish_header(header, BlockFeedSource::RethNewHeads);
                        }
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Ok(txt) = std::str::from_utf8(bin.as_ref()) {
                            if let Some(header) = parse_new_heads_notification(txt, &sub_id) {
                                last_business_head_ms = shared.clock.now_unix_ms();
                                shared.counters.ws_heads_received.fetch_add(1, Ordering::Relaxed);
                                shared.publish_header(header, BlockFeedSource::RethNewHeads);
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                },
            }
        }

        shared.counters.ws_connected.store(false, Ordering::Release);
        if *shutdown_rx.borrow() || shared.shutdown_flag.load(Ordering::Acquire) {
            break;
        }
        shared.counters.ws_reconnects.fetch_add(1, Ordering::Relaxed);
        shared
            .counters
            .last_ws_backoff_ms
            .store(backoff_ms, Ordering::Relaxed);
        if wait_backoff_or_shutdown(&mut shutdown_rx, backoff_ms).await {
            break;
        }
        backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
    }

    shared.counters.ws_connected.store(false, Ordering::Release);
}

fn parse_subscribe_ack(raw: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let obj = parsed.as_object()?;
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return None;
    }
    if obj.get("id").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    if obj.contains_key("error") {
        return None;
    }
    let res = obj.get("result").and_then(Value::as_str)?;
    if res.is_empty() {
        return None;
    }
    Some(res.to_string())
}

fn is_subscribe_error(raw: &str) -> bool {
    let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    let Some(obj) = parsed.as_object() else {
        return false;
    };
    obj.get("id").and_then(Value::as_u64) == Some(1) && obj.contains_key("error")
}

fn parse_new_heads_notification(raw: &str, expected_sub_id: &str) -> Option<BlockHeaderSummary> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let obj = parsed.as_object()?;
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return None;
    }
    if obj.get("method").and_then(Value::as_str) != Some("eth_subscription") {
        return None;
    }
    let params = obj.get("params")?.as_object()?;
    if params.get("subscription").and_then(Value::as_str) != Some(expected_sub_id) {
        return None;
    }
    let result = params.get("result")?;
    parse_eth_header_value(result).ok()
}
