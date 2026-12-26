//! Live `MevBlockerOrderflowFeed`: MEV-Blocker WS (`eth_subscribe`) / SSE hint stream.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`, ZERO OpenSSL (`rustls` + `ring` only), ZERO `SystemTime::now()`.
//! - Physical domain allowlist (`searchers.mevblocker.io`, `rpc.mevblocker.io`, plus loopback when
//!   `allow_localhost_for_tests == true`).
//! - API key NEVER appears in URLs, errors, or logs.
//! - Immediate RFC 6455 `Ping -> Pong < 5 ms`, bounded dedup & high-watermark queue, clean `stop_ingress()`.

#![forbid(unsafe_code)]

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use alloy_primitives::B256;
use futures_util::{SinkExt, StreamExt};
use mev_contracts::{
    BoxFuture, HotPoolTier, OrderflowEvent, OrderflowFeed, OrderflowPayload, OrderflowStreamKind,
    RuntimeClock,
};
use serde_json::{json, Value};
use tokio::sync::{watch, Notify};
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
#[derive(Debug, Clone)]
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
        }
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
    fn admit_hint_value(&self, val: &Value) {
        if self.stopped.load(Ordering::Acquire) {
            return;
        }
        let Some(obj) = val.as_object() else {
            return;
        };
        let hash_str = obj
            .get("hash")
            .or_else(|| obj.get("txHash"))
            .or_else(|| obj.get("tx_hash"))
            .and_then(Value::as_str);
        let Some(tx_hash) = hash_str.and_then(|s| parse_b256(s).ok()) else {
            return;
        };

        {
            let mut seen = lock_ok(&self.seen);
            if !seen.1.insert(tx_hash) {
                self.duplicates_dropped.fetch_add(1, Ordering::Relaxed);
                return;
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
        let received_at_ms = self.clock.now_unix_ms();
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
pub struct MevBlockerOrderflowFeed {
    config: MevBlockerFeedConfig,
    is_sse: bool,
    shared: Arc<MevBlockerShared>,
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
        let shared = Arc::new(MevBlockerShared {
            clock,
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
        Ok(Self {
            config,
            is_sse,
            shared,
            shutdown_tx,
            shutdown_rx,
            task: None,
            started: false,
        })
    }

    pub fn metrics(&self) -> MevBlockerFeedMetrics {
        self.shared.metrics()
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
        let _ = self.shutdown_tx.send(true);
        self.shared.clear_and_cancel();
        self.shared.event_notify.notify_waiters();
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
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut backoff_ms = base_backoff_ms;
    while !*shutdown_rx.borrow() && !shared.stopped.load(Ordering::Acquire) {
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
                        let _t0 = Instant::now();
                        shared.pings_received.fetch_add(1, Ordering::Relaxed);
                        if write.send(Message::Pong(payload)).await.is_err() || write.flush().await.is_err() {
                            break;
                        }
                        shared.pongs_sent.fetch_add(1, Ordering::Relaxed);
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {}
                    Some(Ok(Message::Text(txt))) => {
                        handle_mev_blocker_ws_text(&shared, txt.as_str(), &active_sub);
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Ok(txt) = std::str::from_utf8(bin.as_ref()) {
                            handle_mev_blocker_ws_text(&shared, txt, &active_sub);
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
        let mut parser = SseFrameParser::new();
        let mut byte_stream = resp.bytes_stream();

        loop {
            let chunk_opt = tokio::select! {
                biased;
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        shared.connected.store(false, Ordering::Release);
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
                if let Ok(val) = serde_json::from_str::<Value>(&raw_ev.data) {
                    shared.admit_hint_value(&val);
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

fn handle_mev_blocker_ws_text(shared: &MevBlockerShared, raw: &str, expected_sub: &str) {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return;
    };
    let Some(obj) = val.as_object() else {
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
    if let Some(result) = params.get("result") {
        shared.admit_hint_value(result);
    }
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
