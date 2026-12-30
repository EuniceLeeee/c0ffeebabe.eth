//! Live `ServoOrderflowFeed`: SERVO 2.0 WebSocket/RPC private orderflow stream preserving
//! payload `target_block` (`N03` invariant) with `HighPriority` tier (`R-29`).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`, ZERO OpenSSL (`rustls` + `ring` only), ZERO `SystemTime::now()`.
//! - Physical domain allowlist (`ethereum-rpc.servo.auction`, plus loopback when
//!   `allow_localhost_for_tests == true`).
//! - `X-API-Key` header NEVER logged or leaked into error strings.
//! - Immediate RFC 6455 `Ping -> Pong < 5 ms`, exponential backoff reconnect, clean `stop_ingress()`.

#![forbid(unsafe_code)]

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use mev_contracts::{
    AsyncInputJournalWriter, BoxFuture, HotPoolTier, InputJournalRecordKind, InputJournalSource,
    OrderflowEvent, OrderflowFeed, OrderflowPayload, OrderflowStreamKind, RuntimeClock,
};
use serde_json::{json, Value};
use tokio::sync::{watch, Notify};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::Message;
use tokio_tungstenite::connect_async_tls_with_config;
use url::Url;

use crate::block_feed::header_parse::{is_loopback_url, parse_u64_quantity};
use crate::ws_stream::{
    build_tls_connector, ensure_rustls_crypto_provider, wait_or_shutdown,
    DEFAULT_HANDSHAKE_TIMEOUT_MS, DEFAULT_RECONNECT_BASE_MS, DEFAULT_RECONNECT_MAX_MS,
};

pub const DEFAULT_SERVO_WS_URL: &str = "wss://ethereum-rpc.servo.auction/ws";
const ALLOWED_SERVO_HOSTS: &[&str] = &["ethereum-rpc.servo.auction"];
const DEFAULT_HIGH_WATERMARK: usize = 256;
const DEFAULT_MAX_SEEN_KEYS: usize = 16_384;

#[inline]
fn lock_ok<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Physical domain allowlist guard for SERVO 2.0 endpoints.
pub fn assert_servo_endpoint_allowed(
    endpoint_url: &str,
    allow_localhost_for_tests: bool,
) -> Result<Url, String> {
    let parsed = Url::parse(endpoint_url.trim())
        .map_err(|_| "invalid SERVO endpoint URL".to_string())?;
    let host = parsed
        .host_str()
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let local = is_loopback_url(endpoint_url);
    let scheme_ok = matches!(parsed.scheme(), "wss" | "https")
        || (allow_localhost_for_tests && local && matches!(parsed.scheme(), "ws" | "http"));
    let host_ok =
        ALLOWED_SERVO_HOSTS.contains(&host.as_str()) || (allow_localhost_for_tests && local);
    if !scheme_ok || !host_ok {
        return Err(format!(
            "SERVO isolation violation: refused host={host} scheme={}",
            parsed.scheme()
        ));
    }
    Ok(parsed)
}

/// Configuration for [`ServoOrderflowFeed`].
#[derive(Clone)]
pub struct ServoFeedConfig {
    pub ws_url: String,
    pub api_key: String,
    pub channels: Vec<String>,
    pub allow_localhost_for_tests: bool,
    /// Optional fallback head block hint used ONLY when an incoming SERVO payload omits `targetBlock`.
    pub fallback_head_block: Option<Arc<AtomicU64>>,
    pub high_watermark: usize,
    pub max_seen_keys: usize,
    pub reconnect_base_ms: u64,
    pub reconnect_max_ms: u64,
    pub handshake_timeout_ms: u64,
    pub custom_tls_ca_pem: Option<String>,
    /// Optional non-blocking raw-wire `InputJournal` writer tapped BEFORE decoding.
    pub input_journal: Option<Arc<AsyncInputJournalWriter>>,
}

impl std::fmt::Debug for ServoFeedConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ServoFeedConfig")
            .field("ws_url", &self.ws_url)
            .field("has_api_key", &!self.api_key.trim().is_empty())
            .field("channels", &self.channels)
            .field("allow_localhost_for_tests", &self.allow_localhost_for_tests)
            .field("has_fallback_head_block", &self.fallback_head_block.is_some())
            .field("high_watermark", &self.high_watermark)
            .field("max_seen_keys", &self.max_seen_keys)
            .field("reconnect_base_ms", &self.reconnect_base_ms)
            .field("reconnect_max_ms", &self.reconnect_max_ms)
            .field("handshake_timeout_ms", &self.handshake_timeout_ms)
            .field("has_custom_tls_ca_pem", &self.custom_tls_ca_pem.is_some())
            .field("has_input_journal", &self.input_journal.is_some())
            .finish()
    }
}

impl Default for ServoFeedConfig {
    fn default() -> Self {
        Self {
            ws_url: DEFAULT_SERVO_WS_URL.to_string(),
            api_key: String::new(),
            channels: vec![
                "newPendingBundles".to_string(),
                "newPendingTransactions".to_string(),
            ],
            allow_localhost_for_tests: false,
            fallback_head_block: None,
            high_watermark: DEFAULT_HIGH_WATERMARK,
            max_seen_keys: DEFAULT_MAX_SEEN_KEYS,
            reconnect_base_ms: DEFAULT_RECONNECT_BASE_MS,
            reconnect_max_ms: DEFAULT_RECONNECT_MAX_MS,
            handshake_timeout_ms: DEFAULT_HANDSHAKE_TIMEOUT_MS,
            custom_tls_ca_pem: None,
            input_journal: None,
        }
    }
}

impl ServoFeedConfig {
    pub fn with_input_journal(mut self, writer: Arc<AsyncInputJournalWriter>) -> Self {
        self.input_journal = Some(writer);
        self
    }
}

/// Telemetry counters for [`ServoOrderflowFeed`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ServoFeedMetrics {
    pub connected: bool,
    pub connection_epoch: u64,
    pub reconnects: u64,
    pub pings_received: u64,
    pub pongs_sent: u64,
    pub orders_received: u64,
    pub bundles_received: u64,
    pub duplicates_dropped: u64,
    pub missing_target_block_dropped: u64,
    pub dropped_high_watermark: u64,
    pub emitted: u64,
}

struct ServoShared {
    clock: Arc<dyn RuntimeClock>,
    input_journal: Option<Arc<AsyncInputJournalWriter>>,
    fallback_head_block: Option<Arc<AtomicU64>>,
    high_watermark: usize,
    max_seen_keys: usize,
    queue: Mutex<VecDeque<OrderflowEvent>>,
    seen: Mutex<(VecDeque<String>, HashSet<String>)>,
    event_notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    connected: AtomicBool,
    connection_epoch: AtomicU64,
    seq: AtomicU64,
    reconnects: AtomicU64,
    pings_received: AtomicU64,
    pongs_sent: AtomicU64,
    orders_received: AtomicU64,
    bundles_received: AtomicU64,
    duplicates_dropped: AtomicU64,
    missing_target_block_dropped: AtomicU64,
    dropped_high_watermark: AtomicU64,
    emitted: AtomicU64,
}

impl ServoShared {
    fn resolve_target_block(&self, val: &Value) -> Option<u64> {
        if let Some(tb) = extract_target_block_from_value(val) {
            return Some(tb);
        }
        self.fallback_head_block
            .as_ref()
            .map(|h| h.load(Ordering::Acquire))
            .filter(|&h| h > 0)
            .map(|h| h.saturating_add(1))
    }

    fn admit_result_value(&self, result: &Value, received_at_ms: u64) -> bool {
        if self.stopped.load(Ordering::Acquire) {
            return false;
        }
        let is_bundle = result.is_array();
        let Some(target_block) = self.resolve_target_block(result) else {
            self.missing_target_block_dropped
                .fetch_add(1, Ordering::Relaxed);
            return false;
        };
        let order_id = extract_order_id(result).unwrap_or_else(|| {
            let n = self.seq.load(Ordering::Relaxed) + 1;
            format!("servo-{target_block}-{n}")
        });
        let dedup_key = format!("{target_block}:{order_id}");

        {
            let mut seen = lock_ok(&self.seen);
            if !seen.1.insert(dedup_key.clone()) {
                self.duplicates_dropped.fetch_add(1, Ordering::Relaxed);
                return false;
            }
            seen.0.push_back(dedup_key);
            while seen.0.len() > self.max_seen_keys {
                if let Some(old) = seen.0.pop_front() {
                    seen.1.remove(&old);
                }
            }
        }

        let raw_payload = serde_json::to_string(result).unwrap_or_else(|_| "{}".to_string());
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let epoch = self.connection_epoch.load(Ordering::Acquire).max(1);

        // N03 invariant: outer `target_block` and payload `target_block` are ALWAYS identical!
        let ev = OrderflowEvent {
            stream_kind: OrderflowStreamKind::Servo,
            stream_name: "servo".into(),
            tier: HotPoolTier::HighPriority,
            connection_epoch: epoch,
            seq,
            target_block: Some(target_block),
            received_at_ms,
            payload: OrderflowPayload::Servo {
                order_id,
                target_block,
                raw_payload,
            },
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
        self.orders_received.fetch_add(1, Ordering::Relaxed);
        if is_bundle {
            self.bundles_received.fetch_add(1, Ordering::Relaxed);
        }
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

    fn metrics(&self) -> ServoFeedMetrics {
        ServoFeedMetrics {
            connected: self.connected.load(Ordering::Acquire),
            connection_epoch: self.connection_epoch.load(Ordering::Acquire),
            reconnects: self.reconnects.load(Ordering::Relaxed),
            pings_received: self.pings_received.load(Ordering::Relaxed),
            pongs_sent: self.pongs_sent.load(Ordering::Relaxed),
            orders_received: self.orders_received.load(Ordering::Relaxed),
            bundles_received: self.bundles_received.load(Ordering::Relaxed),
            duplicates_dropped: self.duplicates_dropped.load(Ordering::Relaxed),
            missing_target_block_dropped: self.missing_target_block_dropped.load(Ordering::Relaxed),
            dropped_high_watermark: self.dropped_high_watermark.load(Ordering::Relaxed),
            emitted: self.emitted.load(Ordering::Relaxed),
        }
    }
}

/// Live SERVO 2.0 WebSocket/RPC `OrderflowFeed` (`HotPoolTier::HighPriority`, preserves `target_block`).
pub struct ServoOrderflowFeed {
    config: ServoFeedConfig,
    shared: Arc<ServoShared>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    task: Option<JoinHandle<()>>,
    started: bool,
}

impl ServoOrderflowFeed {
    pub fn new(config: ServoFeedConfig, clock: Arc<dyn RuntimeClock>) -> Result<Self, String> {
        ensure_rustls_crypto_provider();
        let _ = assert_servo_endpoint_allowed(&config.ws_url, config.allow_localhost_for_tests)?;
        let high_watermark = config.high_watermark.max(1);
        let max_seen = config.max_seen_keys.max(64);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let shared = Arc::new(ServoShared {
            clock,
            input_journal: config.input_journal.clone(),
            fallback_head_block: config.fallback_head_block.clone(),
            high_watermark,
            max_seen_keys: max_seen,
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
            orders_received: AtomicU64::new(0),
            bundles_received: AtomicU64::new(0),
            duplicates_dropped: AtomicU64::new(0),
            missing_target_block_dropped: AtomicU64::new(0),
            dropped_high_watermark: AtomicU64::new(0),
            emitted: AtomicU64::new(0),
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

    pub fn metrics(&self) -> ServoFeedMetrics {
        self.shared.metrics()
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

    /// Directly ingests a raw SERVO WS JSON-RPC text message through the exact live decoder
    /// with an explicit `received_at_ms` timestamp (no wall-clock reads).
    pub fn ingest_raw_ws_text(&self, text: &str, received_at_ms: u64) -> bool {
        decode_servo_message(&self.shared, text, None, received_at_ms)
    }

    /// Non-blockingly pops the next admitted `OrderflowEvent` without starting background WS tasks.
    pub fn try_pop_event(&self) -> Option<OrderflowEvent> {
        self.shared.try_pop()
    }

    pub fn start(&mut self) -> Result<(), String> {
        if self.started || self.shared.stopped.load(Ordering::Acquire) {
            return Ok(());
        }
        ensure_rustls_crypto_provider();
        let connector = build_tls_connector(self.config.custom_tls_ca_pem.as_deref())?;
        self.started = true;
        let shared = Arc::clone(&self.shared);
        let ws_url = self.config.ws_url.clone();
        let api_key = self.config.api_key.trim().to_string();
        let channels = if self.config.channels.is_empty() {
            vec![
                "newPendingBundles".to_string(),
                "newPendingTransactions".to_string(),
            ]
        } else {
            self.config.channels.clone()
        };
        let base_backoff = self.config.reconnect_base_ms.max(20);
        let max_backoff = self.config.reconnect_max_ms.max(base_backoff);
        let handshake_ms = self.config.handshake_timeout_ms.max(100);
        let shutdown_rx = self.shutdown_rx.clone();

        self.task = Some(tokio::spawn(async move {
            run_servo_ws_loop(
                shared,
                ws_url,
                api_key,
                channels,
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

impl Drop for ServoOrderflowFeed {
    fn drop(&mut self) {
        self.stop_ingress();
        if let Some(h) = self.task.take() {
            h.abort();
        }
    }
}

impl OrderflowFeed for ServoOrderflowFeed {
    fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
        vec![OrderflowStreamKind::Servo]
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
        let _ = self.shutdown_tx.send(true);
        self.shared.clear_and_cancel();
        self.shared.event_notify.notify_waiters();
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_servo_ws_loop(
    shared: Arc<ServoShared>,
    ws_url: String,
    api_key: String,
    channels: Vec<String>,
    connector: Option<tokio_tungstenite::Connector>,
    base_backoff_ms: u64,
    max_backoff_ms: u64,
    handshake_ms: u64,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut backoff_ms = base_backoff_ms;
    while !*shutdown_rx.borrow() && !shared.stopped.load(Ordering::Acquire) {
        let connect_fut = async {
            let mut req = ws_url
                .as_str()
                .into_client_request()
                .map_err(|_| "invalid servo ws url")?;
            if !api_key.is_empty() {
                if let (Ok(name), Ok(val)) = (
                    HeaderName::from_bytes(b"x-api-key"),
                    HeaderValue::from_str(&api_key),
                ) {
                    req.headers_mut().insert(name, val);
                }
            }
            match tokio::time::timeout(
                Duration::from_millis(handshake_ms),
                connect_async_tls_with_config(req, None, true, connector.clone()),
            )
            .await
            {
                Ok(Ok((ws, _))) => Ok(ws),
                Ok(Err(_)) | Err(_) => Err("servo ws handshake failed"),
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
        let sub_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "eth_subscribe",
            "params": channels,
        });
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
                        shared.pings_received.fetch_add(1, Ordering::Relaxed);
                        if write.send(Message::Pong(payload)).await.is_err() || write.flush().await.is_err() {
                            break;
                        }
                        shared.pongs_sent.fetch_add(1, Ordering::Relaxed);
                    }
                    Some(Ok(Message::Text(txt))) => {
                        if let Some(id) = parse_servo_subscribe_ack(txt.as_str()) {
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
                InputJournalSource::Servo,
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
                                InputJournalSource::Servo,
                                InputJournalRecordKind::Disconnect,
                                Vec::new(),
                            );
                        }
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
                                InputJournalSource::Servo,
                                InputJournalRecordKind::WsText,
                                txt.as_bytes().to_vec(),
                            );
                        }
                        handle_servo_message(&shared, txt.as_str(), &active_sub, now_ms);
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        let now_ms = shared.clock.now_unix_ms();
                        if let Some(ref j) = shared.input_journal {
                            let _ = j.record_now(
                                now_ms,
                                InputJournalSource::Servo,
                                InputJournalRecordKind::WsBinary,
                                bin.as_ref().to_vec(),
                            );
                        }
                        if let Ok(txt) = std::str::from_utf8(bin.as_ref()) {
                            handle_servo_message(&shared, txt, &active_sub, now_ms);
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
                InputJournalSource::Servo,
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

fn handle_servo_message(
    shared: &ServoShared,
    raw: &str,
    expected_sub: &str,
    received_at_ms: u64,
) {
    let _ = decode_servo_message(shared, raw, Some(expected_sub), received_at_ms);
}

fn decode_servo_message(
    shared: &ServoShared,
    raw: &str,
    expected_sub: Option<&str>,
    received_at_ms: u64,
) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };
    if obj.get("method").and_then(Value::as_str) != Some("eth_subscription") {
        return false;
    }
    let Some(params) = obj.get("params").and_then(Value::as_object) else {
        return false;
    };
    if let Some(expected) = expected_sub {
        if let Some(sub) = params.get("subscription").and_then(Value::as_str) {
            if sub != expected {
                return false;
            }
        }
    }
    if let Some(result) = params.get("result") {
        return shared.admit_result_value(result, received_at_ms);
    }
    false
}

fn parse_servo_subscribe_ack(raw: &str) -> Option<String> {
    let val: Value = serde_json::from_str(raw).ok()?;
    let obj = val.as_object()?;
    if obj.contains_key("error") {
        return None;
    }
    let id_ok = obj.get("id").and_then(Value::as_u64) == Some(1);
    let method_ok = obj.get("method").and_then(Value::as_str) == Some("eth_subscribe");
    if !id_ok && !method_ok {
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

fn value_to_pos_u64(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => n.as_u64().filter(|&b| b > 0),
        Value::String(s) => parse_u64_quantity(s).ok().filter(|&b| b > 0),
        _ => None,
    }
}

fn extract_target_block_from_value(val: &Value) -> Option<u64> {
    if let Some(obj) = val.as_object() {
        for key in ["targetBlock", "target_block", "blockNumber", "block_number"] {
            if let Some(tb) = obj.get(key).and_then(value_to_pos_u64) {
                return Some(tb);
            }
        }
    } else if let Some(arr) = val.as_array() {
        for item in arr {
            if let Some(tb) = extract_target_block_from_value(item) {
                return Some(tb);
            }
        }
    }
    None
}

fn extract_order_id(val: &Value) -> Option<String> {
    if let Some(obj) = val.as_object() {
        for key in ["orderId", "order_id", "bundleHash", "bundle_hash", "hash", "id"] {
            if let Some(s) = obj
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                return Some(s.to_ascii_lowercase());
            }
        }
    } else if let Some(arr) = val.as_array() {
        let hashes: Vec<String> = arr.iter().filter_map(extract_order_id).collect();
        if !hashes.is_empty() {
            return Some(format!("bundle:{}", hashes.join(",")));
        }
    }
    None
}
