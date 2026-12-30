//! Live `MevBlockerOrderflowFeed`: MEV-Blocker WS (`eth_subscribe`) / SSE hint stream.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`, ZERO OpenSSL (`rustls` + `ring` only), ZERO `SystemTime::now()`.
//! - Physical domain allowlist (`searchers.mevblocker.io`, `rpc.mevblocker.io`, plus loopback when
//!   `allow_localhost_for_tests == true`).
//! - API key NEVER appears in URLs, errors, or logs.
//! - Immediate RFC 6455 `Ping -> Pong < 5 ms`, bounded dedup & high-watermark queue, clean `stop_ingress()`.

#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use alloy_primitives::B256;
use futures_util::{SinkExt, StreamExt};
use mev_contracts::{
    AsyncInputJournalWriter, BoxFuture, HotPoolTier, InputJournalRecordKind, InputJournalSource,
    OrderflowEvent, OrderflowFeed, OrderflowPayload, OrderflowStreamKind, RuntimeClock,
};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::Message;
use tokio_tungstenite::connect_async_tls_with_config;
use url::Url;

use crate::block_feed::header_parse::{
    is_loopback_url, parse_b256, parse_u64_quantity, SseFrameParser,
};
use crate::ws_stream::{
    build_http_rustls_client, build_tls_connector, ensure_rustls_crypto_provider,
    wait_or_shutdown, DEFAULT_HANDSHAKE_TIMEOUT_MS, DEFAULT_RECONNECT_BASE_MS,
    DEFAULT_RECONNECT_MAX_MS,
};

pub const DEFAULT_MEV_BLOCKER_WS_URL: &str = "wss://searchers.mevblocker.io";
const ALLOWED_MEV_BLOCKER_HOSTS: &[&str] = &["searchers.mevblocker.io", "rpc.mevblocker.io"];
const DEFAULT_HIGH_WATERMARK: usize = 256;
const DEFAULT_MAX_SEEN_HASHES: usize = 16_384;
const OUTBOUND_RPC_CHANNEL_CAPACITY: usize = 256;
const MAX_PENDING_RPC_MAP_SIZE: usize = 1024;
const DEFAULT_WS_RPC_TIMEOUT_MS: u64 = 5_000;

fn scrub_api_key(text: &str, api_key: &str) -> String {
    let trimmed = api_key.trim();
    if trimmed.len() < 8 {
        return text.to_string();
    }
    let bare = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    let mut out = text.replace(trimmed, "[REDACTED]");
    if bare.len() >= 8 {
        out = out.replace(bare, "[REDACTED]");
    }
    out
}

/// Typed error returned by [`MevBlockerWsSender`] when sending JSON-RPC requests over the
/// authenticated MEV-Blocker WebSocket connection.
///
/// Preserves R-15 / P1-05 separation between definite pre-send failures (never written to socket)
/// and post-send ambiguous failures (timeout or disconnect after write).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MevBlockerWsSendError {
    /// Request was never written to the WebSocket (disconnected, stopped, SSE-only, or queue full).
    PreSend(String),
    /// Request timed out waiting for a correlated JSON-RPC response on the WebSocket.
    Timeout(String),
    /// Connection dropped or shut down after writing the request, before a response arrived.
    PostSendUnknown(String),
}

impl MevBlockerWsSendError {
    fn scrub(self, api_key: &str) -> Self {
        match self {
            Self::PreSend(msg) => Self::PreSend(scrub_api_key(&msg, api_key)),
            Self::Timeout(msg) => Self::Timeout(scrub_api_key(&msg, api_key)),
            Self::PostSendUnknown(msg) => Self::PostSendUnknown(scrub_api_key(&msg, api_key)),
        }
    }
}

impl fmt::Display for MevBlockerWsSendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PreSend(msg) | Self::Timeout(msg) | Self::PostSendUnknown(msg) => {
                f.write_str(msg)
            }
        }
    }
}

impl std::error::Error for MevBlockerWsSendError {}

struct OutboundWsRpcCommand {
    rpc_id: u64,
    payload_json: String,
    reply_tx: oneshot::Sender<Result<String, MevBlockerWsSendError>>,
}

/// Cloneable handle for sending bidirectional JSON-RPC bundle frames (`eth_sendBundle` and
/// `eth_cancelBundle`) over the authenticated [`MevBlockerOrderflowFeed`] WebSocket connection.
#[derive(Clone)]
pub struct MevBlockerWsSender {
    endpoint_url: String,
    api_key: String,
    is_sse: bool,
    shared: Arc<MevBlockerShared>,
    cmd_tx: mpsc::Sender<OutboundWsRpcCommand>,
    next_rpc_id: Arc<AtomicU64>,
}

impl fmt::Debug for MevBlockerWsSender {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MevBlockerWsSender")
            .field("endpoint_url", &self.endpoint_url)
            .field("is_sse", &self.is_sse)
            .field("connected", &self.is_connected())
            .finish()
    }
}

impl MevBlockerWsSender {
    /// Returns `true` iff the underlying MEV-Blocker WSS stream is actively subscribed & connected.
    pub fn is_connected(&self) -> bool {
        !self.is_sse
            && !self.shared.stopped.load(Ordering::Acquire)
            && self.shared.connected.load(Ordering::Acquire)
    }

    /// Configured MEV-Blocker endpoint URL (never contains API key).
    pub fn endpoint_url(&self) -> &str {
        &self.endpoint_url
    }

    /// Allocates a monotonically increasing JSON-RPC correlation ID (`>= 2`, never colliding with
    /// `eth_subscribe`'s `id: 1`).
    pub fn next_rpc_id(&self) -> u64 {
        self.next_rpc_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Sends a serialized JSON-RPC 2.0 request frame (`eth_sendBundle`, `eth_cancelBundle`, etc.)
    /// over the authenticated MEV-Blocker WebSocket and awaits the correlated raw response JSON.
    pub async fn send_json_rpc(
        &self,
        rpc_id: u64,
        payload_json: String,
        timeout: Duration,
    ) -> Result<String, MevBlockerWsSendError> {
        if self.is_sse {
            return Err(MevBlockerWsSendError::PreSend(
                "mev_blocker_ws_unsupported_in_sse_mode".to_string(),
            ));
        }
        if self.shared.stopped.load(Ordering::Acquire) {
            return Err(MevBlockerWsSendError::PreSend(
                "mev_blocker_ws_stopped".to_string(),
            ));
        }
        if !self.shared.connected.load(Ordering::Acquire) {
            return Err(MevBlockerWsSendError::PreSend(
                "mev_blocker_ws_disconnected".to_string(),
            ));
        }
        let (reply_tx, reply_rx) = oneshot::channel();
        match self.cmd_tx.try_send(OutboundWsRpcCommand {
            rpc_id,
            payload_json,
            reply_tx,
        }) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => {
                return Err(MevBlockerWsSendError::PreSend(
                    "mev_blocker_ws_outbound_queue_full".to_string(),
                ));
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                return Err(MevBlockerWsSendError::PreSend(
                    "mev_blocker_ws_loop_closed".to_string(),
                ));
            }
        }
        let eff_timeout = if timeout.is_zero() {
            Duration::from_millis(DEFAULT_WS_RPC_TIMEOUT_MS)
        } else {
            timeout
        };
        match tokio::time::timeout(eff_timeout, reply_rx).await {
            Ok(Ok(Ok(raw_resp))) => Ok(scrub_api_key(&raw_resp, &self.api_key)),
            Ok(Ok(Err(err))) => Err(err.scrub(&self.api_key)),
            Ok(Err(_)) => Err(MevBlockerWsSendError::PostSendUnknown(
                "mev_blocker_ws_response_channel_closed".to_string(),
            )),
            Err(_) => Err(MevBlockerWsSendError::Timeout(format!(
                "mev_blocker_ws_rpc_timeout:{}ms",
                eff_timeout.as_millis()
            ))),
        }
    }

    /// Sends an `eth_sendBundle` JSON-RPC request over the authenticated MEV-Blocker WebSocket.
    pub async fn send_bundle(
        &self,
        txs: &[String],
        target_block: u64,
        replacement_uuid: Option<&str>,
        timeout: Duration,
    ) -> Result<String, MevBlockerWsSendError> {
        if target_block == 0 {
            return Err(MevBlockerWsSendError::PreSend(
                "mev_blocker_ws_invalid_target_block:0".to_string(),
            ));
        }
        let rpc_id = self.next_rpc_id();
        let mut param = serde_json::Map::new();
        param.insert("txs".to_string(), json!(txs));
        param.insert(
            "blockNumber".to_string(),
            json!(format!("0x{target_block:x}")),
        );
        if let Some(uuid) = replacement_uuid.map(str::trim).filter(|s| !s.is_empty()) {
            param.insert("replacementUuid".to_string(), json!(uuid));
        }
        let req = json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": "eth_sendBundle",
            "params": [Value::Object(param)],
        });
        self.send_json_rpc(rpc_id, req.to_string(), timeout).await
    }

    /// Sends an `eth_cancelBundle` JSON-RPC request over the authenticated MEV-Blocker WebSocket.
    pub async fn cancel_bundle(
        &self,
        replacement_uuid: &str,
        timeout: Duration,
    ) -> Result<String, MevBlockerWsSendError> {
        let trimmed = replacement_uuid.trim();
        if trimmed.is_empty() {
            return Err(MevBlockerWsSendError::PreSend(
                "mev_blocker_ws_empty_replacement_uuid".to_string(),
            ));
        }
        let rpc_id = self.next_rpc_id();
        let req = json!({
            "jsonrpc": "2.0",
            "id": rpc_id,
            "method": "eth_cancelBundle",
            "params": [{"replacementUuid": trimmed}],
        });
        self.send_json_rpc(rpc_id, req.to_string(), timeout).await
    }
}

#[inline]
fn lock_ok<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Physical domain allowlist guard for MEV-Blocker endpoints (MEV Blocker Searcher Terms §4).
pub fn assert_mev_blocker_endpoint_allowed(
    endpoint_url: &str,
    allow_localhost_for_tests: bool,
) -> Result<Url, String> {
    let parsed = Url::parse(endpoint_url.trim())
        .map_err(|_| "invalid MEV-Blocker endpoint URL".to_string())?;
    let host = parsed
        .host_str()
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let local = is_loopback_url(endpoint_url);
    let scheme_ok = matches!(parsed.scheme(), "wss" | "https")
        || (allow_localhost_for_tests && local && matches!(parsed.scheme(), "ws" | "http"));
    let host_ok = ALLOWED_MEV_BLOCKER_HOSTS.contains(&host.as_str())
        || (allow_localhost_for_tests && local);
    if !scheme_ok || !host_ok {
        return Err(format!(
            "MEV-Blocker isolation violation: refused host={host} scheme={}",
            parsed.scheme()
        ));
    }
    Ok(parsed)
}

/// Configuration for [`MevBlockerOrderflowFeed`].
#[derive(Clone)]
pub struct MevBlockerFeedConfig {
    /// WebSocket (`ws://`/`wss://`) or SSE (`http://`/`https://`) endpoint URL.
    pub endpoint_url: String,
    /// MEV-Blocker API key (used in `eth_subscribe([api_key])` or `Authorization: Bearer` for SSE).
    pub api_key: String,
    pub allow_localhost_for_tests: bool,
    pub high_watermark: usize,
    pub max_seen_hashes: usize,
    pub reconnect_base_ms: u64,
    pub reconnect_max_ms: u64,
    pub handshake_timeout_ms: u64,
    pub custom_tls_ca_pem: Option<String>,
    /// Optional non-blocking raw-wire `InputJournal` writer tapped BEFORE decoding.
    pub input_journal: Option<Arc<AsyncInputJournalWriter>>,
}

impl fmt::Debug for MevBlockerFeedConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MevBlockerFeedConfig")
            .field("endpoint_url", &self.endpoint_url)
            .field("has_api_key", &!self.api_key.trim().is_empty())
            .field("allow_localhost_for_tests", &self.allow_localhost_for_tests)
            .field("high_watermark", &self.high_watermark)
            .field("max_seen_hashes", &self.max_seen_hashes)
            .field("reconnect_base_ms", &self.reconnect_base_ms)
            .field("reconnect_max_ms", &self.reconnect_max_ms)
            .field("handshake_timeout_ms", &self.handshake_timeout_ms)
            .field("has_custom_tls_ca_pem", &self.custom_tls_ca_pem.is_some())
            .field("has_input_journal", &self.input_journal.is_some())
            .finish()
    }
}

impl Default for MevBlockerFeedConfig {
    fn default() -> Self {
        Self {
            endpoint_url: DEFAULT_MEV_BLOCKER_WS_URL.to_string(),
            api_key: String::new(),
            allow_localhost_for_tests: false,
            high_watermark: DEFAULT_HIGH_WATERMARK,
            max_seen_hashes: DEFAULT_MAX_SEEN_HASHES,
            reconnect_base_ms: DEFAULT_RECONNECT_BASE_MS,
            reconnect_max_ms: DEFAULT_RECONNECT_MAX_MS,
            handshake_timeout_ms: DEFAULT_HANDSHAKE_TIMEOUT_MS,
            custom_tls_ca_pem: None,
            input_journal: None,
        }
    }
}

impl MevBlockerFeedConfig {
    pub fn with_input_journal(mut self, writer: Arc<AsyncInputJournalWriter>) -> Self {
        self.input_journal = Some(writer);
        self
    }
}

/// Telemetry counters for [`MevBlockerOrderflowFeed`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MevBlockerFeedMetrics {
    pub connected: bool,
    pub connection_epoch: u64,
    pub reconnects: u64,
    pub pings_received: u64,
    pub pongs_sent: u64,
    pub hints_received: u64,
    pub duplicates_dropped: u64,
    pub dropped_high_watermark: u64,
    pub emitted: u64,
}

struct MevBlockerShared {
    clock: Arc<dyn RuntimeClock>,
    input_journal: Option<Arc<AsyncInputJournalWriter>>,
    high_watermark: usize,
    max_seen_hashes: usize,
    queue: Mutex<VecDeque<OrderflowEvent>>,
    seen: Mutex<(VecDeque<B256>, HashSet<B256>)>,
    event_notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    connected: AtomicBool,
    connection_epoch: AtomicU64,
    seq: AtomicU64,
    reconnects: AtomicU64,
    pings_received: AtomicU64,
    pongs_sent: AtomicU64,
    hints_received: AtomicU64,
    duplicates_dropped: AtomicU64,
    dropped_high_watermark: AtomicU64,
    emitted: AtomicU64,
}

impl MevBlockerShared {
    fn admit_hint_value(&self, val: &Value, received_at_ms: u64) -> bool {
        if self.stopped.load(Ordering::Acquire) {
            return false;
        }
        let Some(obj) = val.as_object() else {
            return false;
        };
        let hash_str = obj
            .get("hash")
            .or_else(|| obj.get("txHash"))
            .or_else(|| obj.get("tx_hash"))
            .and_then(Value::as_str);
        let Some(tx_hash) = hash_str.and_then(|s| parse_b256(s).ok()) else {
            return false;
        };

        {
            let mut seen = lock_ok(&self.seen);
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

        let target_block = obj
            .get("targetBlock")
            .or_else(|| obj.get("target_block"))
            .and_then(value_to_opt_u64);
        let hint_json = serde_json::to_string(val).unwrap_or_else(|_| "{}".to_string());
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let epoch = self.connection_epoch.load(Ordering::Acquire).max(1);

        let ev = OrderflowEvent {
            stream_kind: OrderflowStreamKind::MevBlocker,
            stream_name: "mev-blocker".into(),
            tier: HotPoolTier::BestEffortMempool,
            connection_epoch: epoch,
            seq,
            target_block,
            received_at_ms,
            payload: OrderflowPayload::MevBlocker { tx_hash, hint_json },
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
        self.hints_received.fetch_add(1, Ordering::Relaxed);
        self.event_notify.notify_one();
        true
    }

    fn try_pop(&self) -> Option<OrderflowEvent> {
        let mut q = lock_ok(&self.queue);
        let ev = q.pop_front()?;
        self.emitted.fetch_add(1, Ordering::Relaxed);
        Some(ev)
    }

    fn clear_and_cancel(&self) {
        let mut q = lock_ok(&self.queue);
        while let Some(ev) = q.pop_front() {
            ev.cancel_token.store(true, Ordering::Release);
        }
    }

    fn metrics(&self) -> MevBlockerFeedMetrics {
        MevBlockerFeedMetrics {
            connected: self.connected.load(Ordering::Acquire),
            connection_epoch: self.connection_epoch.load(Ordering::Acquire),
            reconnects: self.reconnects.load(Ordering::Relaxed),
            pings_received: self.pings_received.load(Ordering::Relaxed),
            pongs_sent: self.pongs_sent.load(Ordering::Relaxed),
            hints_received: self.hints_received.load(Ordering::Relaxed),
            duplicates_dropped: self.duplicates_dropped.load(Ordering::Relaxed),
            dropped_high_watermark: self.dropped_high_watermark.load(Ordering::Relaxed),
            emitted: self.emitted.load(Ordering::Relaxed),
        }
    }
}

/// Live MEV-Blocker WS/SSE hint stream implementing `mev_contracts::OrderflowFeed`.
///
/// In WebSocket mode (`ws://`/`wss://`), the stream is bidirectional: [`Self::bundle_sender`]
/// returns a cloneable [`MevBlockerWsSender`] that sends `eth_sendBundle` and `eth_cancelBundle`
/// JSON-RPC frames over the exact same `eth_subscribe`-authenticated WSS connection.
pub struct MevBlockerOrderflowFeed {
    config: MevBlockerFeedConfig,
    is_sse: bool,
    shared: Arc<MevBlockerShared>,
    bundle_sender: MevBlockerWsSender,
    outbound_rx: Option<mpsc::Receiver<OutboundWsRpcCommand>>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    task: Option<JoinHandle<()>>,
    started: bool,
}

impl MevBlockerOrderflowFeed {
    pub fn new(
        config: MevBlockerFeedConfig,
        clock: Arc<dyn RuntimeClock>,
    ) -> Result<Self, String> {
        ensure_rustls_crypto_provider();
        let parsed = assert_mev_blocker_endpoint_allowed(
            &config.endpoint_url,
            config.allow_localhost_for_tests,
        )?;
        let is_sse = matches!(parsed.scheme(), "http" | "https");
        let high_watermark = config.high_watermark.max(1);
        let max_seen = config.max_seen_hashes.max(64);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (outbound_tx, outbound_rx) =
            mpsc::channel::<OutboundWsRpcCommand>(OUTBOUND_RPC_CHANNEL_CAPACITY);
        let shared = Arc::new(MevBlockerShared {
            clock,
            input_journal: config.input_journal.clone(),
            high_watermark,
            max_seen_hashes: max_seen,
            queue: Mutex::new(VecDeque::with_capacity(high_watermark.min(256))),
            seen: Mutex::new((VecDeque::new(), HashSet::new())),
            event_notify: Arc::new(Notify::new()),
            stopped: Arc::new(AtomicBool::new(false)),
            connected: AtomicBool::new(false),
            connection_epoch: AtomicU64::new(0),
            seq: AtomicU64::new(0),
            reconnects: AtomicU64::new(0),
            pings_received: AtomicU64::new(0),
            pongs_sent: AtomicU64::new(0),
            hints_received: AtomicU64::new(0),
            duplicates_dropped: AtomicU64::new(0),
            dropped_high_watermark: AtomicU64::new(0),
            emitted: AtomicU64::new(0),
        });
        let bundle_sender = MevBlockerWsSender {
            endpoint_url: config.endpoint_url.clone(),
            api_key: config.api_key.trim().to_string(),
            is_sse,
            shared: Arc::clone(&shared),
            cmd_tx: outbound_tx,
            next_rpc_id: Arc::new(AtomicU64::new(2)),
        };
        Ok(Self {
            config,
            is_sse,
            shared,
            bundle_sender,
            outbound_rx: Some(outbound_rx),
            shutdown_tx,
            shutdown_rx,
            task: None,
            started: false,
        })
    }

    /// Returns a cloneable bidirectional [`MevBlockerWsSender`] handle bound to this feed's
    /// authenticated WebSocket connection (`eth_sendBundle` & `eth_cancelBundle`).
    pub fn bundle_sender(&self) -> MevBlockerWsSender {
        self.bundle_sender.clone()
    }

    pub fn metrics(&self) -> MevBlockerFeedMetrics {
        self.shared.metrics()
    }

    /// Records a connection/reconnection lifecycle transition (shared by live WS/SSE & replay).
    pub fn on_connect(&self) -> u64 {
        let epoch = self.shared.connection_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        self.shared.connected.store(true, Ordering::Release);
        epoch
    }

    /// Records a disconnection lifecycle transition (shared by live WS/SSE & replay).
    pub fn on_disconnect(&self) {
        self.shared.connected.store(false, Ordering::Release);
    }

    /// Directly ingests a raw MEV-Blocker WS JSON-RPC text message through the exact live decoder
    /// with an explicit `received_at_ms` timestamp (ignores own bundle RPC replies identically to live).
    pub fn ingest_raw_ws_text(&self, text: &str, received_at_ms: u64) -> bool {
        decode_mev_blocker_ws_text(&self.shared, text, None, received_at_ms, None)
    }

    /// Directly ingests one decoded MEV-Blocker SSE `data:` JSON string with an explicit `received_at_ms`.
    pub fn ingest_raw_sse_data(&self, data: &str, received_at_ms: u64) -> bool {
        let Ok(val) = serde_json::from_str::<Value>(data) else {
            return false;
        };
        self.shared.admit_hint_value(&val, received_at_ms)
    }

    /// Feeds raw MEV-Blocker SSE wire bytes through the provided [`SseFrameParser`] and admits
    /// every completed hint with an explicit `received_at_ms` timestamp.
    pub fn ingest_raw_sse_chunk(
        &self,
        parser: &mut SseFrameParser,
        chunk: &[u8],
        received_at_ms: u64,
    ) -> Result<usize, String> {
        let raw_events = parser.push_bytes(chunk).map_err(|e| e.to_string())?;
        let mut admitted = 0usize;
        for raw_ev in raw_events {
            if let Ok(val) = serde_json::from_str::<Value>(&raw_ev.data) {
                if self.shared.admit_hint_value(&val, received_at_ms) {
                    admitted += 1;
                }
            }
        }
        Ok(admitted)
    }

    /// Non-blockingly pops the next admitted `OrderflowEvent` without starting background tasks.
    pub fn try_pop_event(&self) -> Option<OrderflowEvent> {
        self.shared.try_pop()
    }

    pub fn start(&mut self) -> Result<(), String> {
        if self.started || self.shared.stopped.load(Ordering::Acquire) {
            return Ok(());
        }
        ensure_rustls_crypto_provider();
        let base_backoff = self.config.reconnect_base_ms.max(20);
        let max_backoff = self.config.reconnect_max_ms.max(base_backoff);
        let handshake_ms = self.config.handshake_timeout_ms.max(100);
        let shared = Arc::clone(&self.shared);
        let url = self.config.endpoint_url.clone();
        let api_key = self.config.api_key.trim().to_string();
        let shutdown_rx = self.shutdown_rx.clone();

        if self.is_sse {
            let client = build_http_rustls_client(
                self.config.custom_tls_ca_pem.as_deref(),
                handshake_ms,
                None,
            )?;
            self.started = true;
            self.task = Some(tokio::spawn(async move {
                run_mev_blocker_sse_loop(
                    shared,
                    url,
                    api_key,
                    client,
                    base_backoff,
                    max_backoff,
                    shutdown_rx,
                )
                .await;
            }));
        } else {
            let connector = build_tls_connector(self.config.custom_tls_ca_pem.as_deref())?;
            let outbound_rx = self.outbound_rx.take().ok_or_else(|| {
                "mev-blocker outbound command receiver already moved".to_string()
            })?;
            self.started = true;
            self.task = Some(tokio::spawn(async move {
                run_mev_blocker_ws_loop(
                    shared,
                    url,
                    api_key,
                    connector,
                    base_backoff,
                    max_backoff,
                    handshake_ms,
                    outbound_rx,
                    shutdown_rx,
                )
                .await;
            }));
        }
        Ok(())
    }
}

impl Drop for MevBlockerOrderflowFeed {
    fn drop(&mut self) {
        self.stop_ingress();
        if let Some(h) = self.task.take() {
            h.abort();
        }
    }
}

impl OrderflowFeed for MevBlockerOrderflowFeed {
    fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
        vec![OrderflowStreamKind::MevBlocker]
    }

    fn next_event<'a>(
        &'a mut self,
        _clock: &'a dyn RuntimeClock,
    ) -> BoxFuture<'a, Option<OrderflowEvent>> {
        Box::pin(async move {
            if self.shared.stopped.load(Ordering::Acquire) {
                return None;
            }
            if !self.started && self.start().is_err() {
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
        self.shared.connected.store(false, Ordering::Release);
        let _ = self.shutdown_tx.send(true);
        self.shared.clear_and_cancel();
        self.shared.event_notify.notify_waiters();
    }
}

fn drain_outbound_disconnected(
    outbound_rx: &mut mpsc::Receiver<OutboundWsRpcCommand>,
    outbound_closed: &mut bool,
    reason: &str,
) {
    while !*outbound_closed {
        match outbound_rx.try_recv() {
            Ok(cmd) => {
                let _ = cmd
                    .reply_tx
                    .send(Err(MevBlockerWsSendError::PreSend(reason.to_string())));
            }
            Err(mpsc::error::TryRecvError::Empty) => break,
            Err(mpsc::error::TryRecvError::Disconnected) => {
                *outbound_closed = true;
                break;
            }
        }
    }
}

fn fail_all_pending_rpc(
    pending_rpc: &mut HashMap<u64, oneshot::Sender<Result<String, MevBlockerWsSendError>>>,
    reason: &str,
) {
    for (_, reply_tx) in pending_rpc.drain() {
        let _ = reply_tx.send(Err(MevBlockerWsSendError::PostSendUnknown(
            reason.to_string(),
        )));
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_mev_blocker_ws_loop(
    shared: Arc<MevBlockerShared>,
    ws_url: String,
    api_key: String,
    connector: Option<tokio_tungstenite::Connector>,
    base_backoff_ms: u64,
    max_backoff_ms: u64,
    handshake_ms: u64,
    mut outbound_rx: mpsc::Receiver<OutboundWsRpcCommand>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut backoff_ms = base_backoff_ms;
    let mut outbound_closed = false;
    while !*shutdown_rx.borrow() && !shared.stopped.load(Ordering::Acquire) {
        drain_outbound_disconnected(
            &mut outbound_rx,
            &mut outbound_closed,
            "mev_blocker_ws_disconnected",
        );

        let connect_fut = async {
            let req = ws_url
                .as_str()
                .into_client_request()
                .map_err(|_| "invalid mev-blocker ws url")?;
            match tokio::time::timeout(
                Duration::from_millis(handshake_ms),
                connect_async_tls_with_config(req, None, true, connector.clone()),
            )
            .await
            {
                Ok(Ok((ws, _))) => Ok(ws),
                Ok(Err(_)) | Err(_) => Err("mev-blocker ws handshake failed"),
            }
        };

        let ws_stream = tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    drain_outbound_disconnected(&mut outbound_rx, &mut outbound_closed, "mev_blocker_ws_stopped");
                    return;
                }
                continue;
            }
            out = connect_fut => match out {
                Ok(ws) => ws,
                Err(_) => {
                    shared.connected.store(false, Ordering::Release);
                    shared.reconnects.fetch_add(1, Ordering::Relaxed);
                    drain_outbound_disconnected(&mut outbound_rx, &mut outbound_closed, "mev_blocker_ws_disconnected");
                    if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
                        drain_outbound_disconnected(&mut outbound_rx, &mut outbound_closed, "mev_blocker_ws_stopped");
                        return;
                    }
                    backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
                    continue;
                }
            }
        };

        let (mut write, mut read) = ws_stream.split();
        let sub_param = if api_key.is_empty() {
            "mevBlocker_partialPendingTransactions"
        } else {
            api_key.as_str()
        };
        let sub_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_subscribe",
            "params": [sub_param],
        });
        if write
            .send(Message::Text(sub_req.to_string().into()))
            .await
            .is_err()
            || write.flush().await.is_err()
        {
            shared.reconnects.fetch_add(1, Ordering::Relaxed);
            drain_outbound_disconnected(
                &mut outbound_rx,
                &mut outbound_closed,
                "mev_blocker_ws_disconnected",
            );
            if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
                drain_outbound_disconnected(
                    &mut outbound_rx,
                    &mut outbound_closed,
                    "mev_blocker_ws_stopped",
                );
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
                        drain_outbound_disconnected(&mut outbound_rx, &mut outbound_closed, "mev_blocker_ws_stopped");
                        let _ = write.send(Message::Close(None)).await;
                        let _ = write.flush().await;
                        return;
                    }
                }
                _ = &mut sub_deadline => break,
                msg = read.next() => match msg {
                    Some(Ok(Message::Ping(payload))) => {
                        shared.pings_received.fetch_add(1, Ordering::Relaxed);
                        if write.send(Message::Pong(payload)).await.is_err() || write.flush().await.is_err() {
                            break;
                        }
                        shared.pongs_sent.fetch_add(1, Ordering::Relaxed);
                    }
                    Some(Ok(Message::Text(txt))) => {
                        if let Some(id) = parse_sub_ack(txt.as_str()) {
                            sub_id = Some(id);
                        } else if has_rpc_error(txt.as_str()) {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {}
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    _ => {}
                }
            }
        }

        let Some(active_sub) = sub_id else {
            shared.connected.store(false, Ordering::Release);
            shared.reconnects.fetch_add(1, Ordering::Relaxed);
            drain_outbound_disconnected(
                &mut outbound_rx,
                &mut outbound_closed,
                "mev_blocker_ws_disconnected",
            );
            if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
                drain_outbound_disconnected(
                    &mut outbound_rx,
                    &mut outbound_closed,
                    "mev_blocker_ws_stopped",
                );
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
                InputJournalSource::MevBlocker,
                InputJournalRecordKind::Connect,
                Vec::new(),
            );
        }
        let mut pending_rpc: HashMap<u64, oneshot::Sender<Result<String, MevBlockerWsSendError>>> =
            HashMap::new();

        loop {
            tokio::select! {
                biased;
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        shared.connected.store(false, Ordering::Release);
                        if let Some(ref j) = shared.input_journal {
                            let _ = j.record_now(
                                shared.clock.now_unix_ms(),
                                InputJournalSource::MevBlocker,
                                InputJournalRecordKind::Disconnect,
                                Vec::new(),
                            );
                        }
                        fail_all_pending_rpc(&mut pending_rpc, "mev_blocker_ws_stopped");
                        drain_outbound_disconnected(&mut outbound_rx, &mut outbound_closed, "mev_blocker_ws_stopped");
                        let _ = write.send(Message::Close(None)).await;
                        let _ = write.flush().await;
                        return;
                    }
                }
                msg = read.next() => match msg {
                    Some(Ok(Message::Ping(payload))) => {
                        let _t0 = Instant::now();
                        shared.pings_received.fetch_add(1, Ordering::Relaxed);
                        if write.send(Message::Pong(payload)).await.is_err() || write.flush().await.is_err() {
                            break;
                        }
                        shared.pongs_sent.fetch_add(1, Ordering::Relaxed);
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {}
                    Some(Ok(Message::Text(txt))) => {
                        let now_ms = shared.clock.now_unix_ms();
                        if let Some(ref j) = shared.input_journal {
                            let _ = j.record_now(
                                now_ms,
                                InputJournalSource::MevBlocker,
                                InputJournalRecordKind::WsText,
                                txt.as_bytes().to_vec(),
                            );
                        }
                        handle_mev_blocker_ws_text(
                            &shared,
                            txt.as_str(),
                            &active_sub,
                            now_ms,
                            &mut pending_rpc,
                        );
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        let now_ms = shared.clock.now_unix_ms();
                        if let Some(ref j) = shared.input_journal {
                            let _ = j.record_now(
                                now_ms,
                                InputJournalSource::MevBlocker,
                                InputJournalRecordKind::WsBinary,
                                bin.as_ref().to_vec(),
                            );
                        }
                        if let Ok(txt) = std::str::from_utf8(bin.as_ref()) {
                            handle_mev_blocker_ws_text(
                                &shared,
                                txt,
                                &active_sub,
                                now_ms,
                                &mut pending_rpc,
                            );
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                },
                cmd_opt = outbound_rx.recv(), if !outbound_closed => match cmd_opt {
                    Some(cmd) => {
                        if pending_rpc.len() >= MAX_PENDING_RPC_MAP_SIZE {
                            pending_rpc.retain(|_, tx| !tx.is_closed());
                        }
                        if let Some(prev) = pending_rpc.insert(cmd.rpc_id, cmd.reply_tx) {
                            let _ = prev.send(Err(MevBlockerWsSendError::PostSendUnknown(
                                "mev_blocker_ws_duplicate_rpc_id".to_string(),
                            )));
                        }
                        if write.send(Message::Text(cmd.payload_json.into())).await.is_err()
                            || write.flush().await.is_err()
                        {
                            break;
                        }
                    }
                    None => {
                        outbound_closed = true;
                    }
                }
            }
        }

        shared.connected.store(false, Ordering::Release);
        if let Some(ref j) = shared.input_journal {
            let _ = j.record_now(
                shared.clock.now_unix_ms(),
                InputJournalSource::MevBlocker,
                InputJournalRecordKind::Disconnect,
                Vec::new(),
            );
        }
        fail_all_pending_rpc(&mut pending_rpc, "mev_blocker_ws_disconnected");
        drain_outbound_disconnected(
            &mut outbound_rx,
            &mut outbound_closed,
            "mev_blocker_ws_disconnected",
        );
        if *shutdown_rx.borrow() || shared.stopped.load(Ordering::Acquire) {
            return;
        }
        shared.reconnects.fetch_add(1, Ordering::Relaxed);
        if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
            drain_outbound_disconnected(
                &mut outbound_rx,
                &mut outbound_closed,
                "mev_blocker_ws_stopped",
            );
            return;
        }
        backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
    }
    drain_outbound_disconnected(
        &mut outbound_rx,
        &mut outbound_closed,
        "mev_blocker_ws_stopped",
    );
}

async fn run_mev_blocker_sse_loop(
    shared: Arc<MevBlockerShared>,
    sse_url: String,
    api_key: String,
    client: reqwest::Client,
    base_backoff_ms: u64,
    max_backoff_ms: u64,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut backoff_ms = base_backoff_ms;
    while !*shutdown_rx.borrow() && !shared.stopped.load(Ordering::Acquire) {
        let mut req = client
            .get(&sse_url)
            .header("accept", "text/event-stream")
            .header("cache-control", "no-cache");
        if !api_key.is_empty() {
            req = req.header("authorization", format!("Bearer {api_key}"));
        }

        let resp = tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    return;
                }
                continue;
            }
            out = req.send() => match out {
                Ok(r) if r.status().is_success() => r,
                Ok(_) | Err(_) => {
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

        backoff_ms = base_backoff_ms;
        shared.connection_epoch.fetch_add(1, Ordering::AcqRel);
        shared.connected.store(true, Ordering::Release);
        if let Some(ref j) = shared.input_journal {
            let _ = j.record_now(
                shared.clock.now_unix_ms(),
                InputJournalSource::MevBlocker,
                InputJournalRecordKind::Connect,
                Vec::new(),
            );
        }
        let mut parser = SseFrameParser::new();
        let mut byte_stream = resp.bytes_stream();

        loop {
            let chunk_opt = tokio::select! {
                biased;
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        shared.connected.store(false, Ordering::Release);
                        if let Some(ref j) = shared.input_journal {
                            let _ = j.record_now(
                                shared.clock.now_unix_ms(),
                                InputJournalSource::MevBlocker,
                                InputJournalRecordKind::Disconnect,
                                Vec::new(),
                            );
                        }
                        return;
                    }
                    continue;
                }
                item = byte_stream.next() => item,
            };
            let Some(Ok(bytes)) = chunk_opt else {
                break;
            };
            let received_at_ms = shared.clock.now_unix_ms();
            if let Some(ref j) = shared.input_journal {
                let _ = j.record_now(
                    received_at_ms,
                    InputJournalSource::MevBlocker,
                    InputJournalRecordKind::SseChunk,
                    bytes.as_ref().to_vec(),
                );
            }
            let Ok(raw_events) = parser.push_bytes(&bytes) else {
                break;
            };
            for raw_ev in raw_events {
                if let Ok(val) = serde_json::from_str::<Value>(&raw_ev.data) {
                    shared.admit_hint_value(&val, received_at_ms);
                }
            }
        }

        shared.connected.store(false, Ordering::Release);
        if let Some(ref j) = shared.input_journal {
            let _ = j.record_now(
                shared.clock.now_unix_ms(),
                InputJournalSource::MevBlocker,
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

fn handle_mev_blocker_ws_text(
    shared: &MevBlockerShared,
    raw: &str,
    expected_sub: &str,
    received_at_ms: u64,
    pending_rpc: &mut HashMap<u64, oneshot::Sender<Result<String, MevBlockerWsSendError>>>,
) {
    let _ = decode_mev_blocker_ws_text(
        shared,
        raw,
        Some(expected_sub),
        received_at_ms,
        Some(pending_rpc),
    );
}

fn decode_mev_blocker_ws_text(
    shared: &MevBlockerShared,
    raw: &str,
    expected_sub: Option<&str>,
    received_at_ms: u64,
    pending_rpc: Option<&mut HashMap<u64, oneshot::Sender<Result<String, MevBlockerWsSendError>>>>,
) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    let method = obj.get("method").and_then(Value::as_str);
    if method != Some("eth_subscription") {
        if let Some(pending) = pending_rpc {
            if let Some(rpc_id) = obj.get("id").and_then(|v| match v {
                Value::Number(n) => n.as_u64(),
                Value::String(s) => s.trim().parse::<u64>().ok(),
                _ => None,
            }) {
                if let Some(reply_tx) = pending.remove(&rpc_id) {
                    let _ = reply_tx.send(Ok(raw.to_string()));
                    return false;
                }
            }
        }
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
    if let Some(result) = params.get("result") {
        return shared.admit_hint_value(result, received_at_ms);
    }
    false
}

fn value_to_opt_u64(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => n.as_u64().filter(|&b| b > 0),
        Value::String(s) => parse_u64_quantity(s).ok().filter(|&b| b > 0),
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
