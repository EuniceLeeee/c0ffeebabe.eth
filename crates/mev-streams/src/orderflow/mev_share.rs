//! Live `MevShareOrderflowFeed`: Flashbots MEV-Share SSE hint stream (`HotPoolTier::HighPriority`).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`, ZERO OpenSSL (`rustls` + `ring` only), ZERO `SystemTime::now()`.
//! - Physical domain allowlist (`mev-share.flashbots.net`, plus loopback when
//!   `allow_localhost_for_tests == true`).
//! - Incremental bounded SSE parsing via `SseFrameParser`, bounded FIFO dedup, exponential
//!   backoff reconnect, and clean `stop_ingress()`.

#![forbid(unsafe_code)]

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use alloy_primitives::B256;
use futures_util::StreamExt;
use mev_contracts::{
    AsyncInputJournalWriter, BoxFuture, HotPoolTier, InputJournalRecordKind, InputJournalSource,
    OrderflowEvent, OrderflowFeed, OrderflowPayload, OrderflowStreamKind, RuntimeClock,
};
use serde_json::Value;
use tokio::sync::{watch, Notify};
use tokio::task::JoinHandle;
use url::Url;

use crate::block_feed::header_parse::{
    is_loopback_url, parse_b256, parse_u64_quantity, SseFrameParser,
};
use crate::ws_stream::{
    build_http_rustls_client, ensure_rustls_crypto_provider, wait_or_shutdown,
    DEFAULT_HANDSHAKE_TIMEOUT_MS, DEFAULT_RECONNECT_BASE_MS, DEFAULT_RECONNECT_MAX_MS,
};

pub const DEFAULT_MEV_SHARE_SSE_URL: &str = "https://mev-share.flashbots.net";
const ALLOWED_MEV_SHARE_HOSTS: &[&str] = &["mev-share.flashbots.net"];
const DEFAULT_HIGH_WATERMARK: usize = 256;
const DEFAULT_MAX_SEEN_HASHES: usize = 16_384;
/// Short-window deduplication TTL (`200 ms`): suppresses immediate burst duplicates within the
/// same slot while allowing legitimate cross-block hint re-submissions (`>= 200 ms`) to pass.
pub const MEV_SHARE_DEDUP_TTL_MS: u64 = 200;

#[inline]
fn lock_ok<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Physical domain allowlist guard for Flashbots MEV-Share SSE hint endpoints.
pub fn assert_mev_share_endpoint_allowed(
    endpoint_url: &str,
    allow_localhost_for_tests: bool,
) -> Result<Url, String> {
    let parsed = Url::parse(endpoint_url.trim())
        .map_err(|_| "invalid MEV-Share SSE endpoint URL".to_string())?;
    let host = parsed
        .host_str()
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let local = is_loopback_url(endpoint_url);
    let scheme_ok = parsed.scheme() == "https"
        || (allow_localhost_for_tests && local && matches!(parsed.scheme(), "http" | "https"));
    let host_ok =
        ALLOWED_MEV_SHARE_HOSTS.contains(&host.as_str()) || (allow_localhost_for_tests && local);
    if !scheme_ok || !host_ok {
        return Err(format!(
            "MEV-Share SSE isolation violation: refused host={host} scheme={}",
            parsed.scheme()
        ));
    }
    Ok(parsed)
}

/// Configuration for [`MevShareOrderflowFeed`].
#[derive(Clone)]
pub struct MevShareFeedConfig {
    pub sse_url: String,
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

impl std::fmt::Debug for MevShareFeedConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MevShareFeedConfig")
            .field("sse_url", &self.sse_url)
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

impl Default for MevShareFeedConfig {
    fn default() -> Self {
        Self {
            sse_url: DEFAULT_MEV_SHARE_SSE_URL.to_string(),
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

impl MevShareFeedConfig {
    pub fn with_input_journal(mut self, writer: Arc<AsyncInputJournalWriter>) -> Self {
        self.input_journal = Some(writer);
        self
    }
}

/// Telemetry counters for [`MevShareOrderflowFeed`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MevShareFeedMetrics {
    pub connected: bool,
    pub connection_epoch: u64,
    pub reconnects: u64,
    pub hints_received: u64,
    pub duplicates_dropped: u64,
    pub dropped_high_watermark: u64,
    pub emitted: u64,
}

type SeenHintWindow = (VecDeque<(B256, u64)>, HashMap<B256, u64>);

struct MevShareShared {
    clock: Arc<dyn RuntimeClock>,
    input_journal: Option<Arc<AsyncInputJournalWriter>>,
    high_watermark: usize,
    max_seen_hashes: usize,
    queue: Mutex<VecDeque<OrderflowEvent>>,
    seen: Mutex<SeenHintWindow>,
    event_notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    connected: AtomicBool,
    connection_epoch: AtomicU64,
    seq: AtomicU64,
    reconnects: AtomicU64,
    hints_received: AtomicU64,
    duplicates_dropped: AtomicU64,
    dropped_high_watermark: AtomicU64,
    emitted: AtomicU64,
}

impl MevShareShared {
    fn admit_sse_payload(&self, data: &str, received_at_ms: u64) -> bool {
        if self.stopped.load(Ordering::Acquire) {
            return false;
        }
        let Ok(val) = serde_json::from_str::<Value>(data) else {
            return false;
        };
        let Some(obj) = val.as_object() else {
            return false;
        };
        let Some(hint_hash) = obj
            .get("hash")
            .and_then(Value::as_str)
            .and_then(|s| parse_b256(s).ok())
        else {
            return false;
        };

        {
            let mut seen = lock_ok(&self.seen);
            while let Some(&(old_hash, old_ts)) = seen.0.front() {
                if received_at_ms.saturating_sub(old_ts) >= MEV_SHARE_DEDUP_TTL_MS {
                    seen.0.pop_front();
                    if seen.1.get(&old_hash).copied() == Some(old_ts) {
                        seen.1.remove(&old_hash);
                    }
                } else {
                    break;
                }
            }
            if let Some(&prev_ms) = seen.1.get(&hint_hash) {
                if received_at_ms.saturating_sub(prev_ms) < MEV_SHARE_DEDUP_TTL_MS {
                    self.duplicates_dropped.fetch_add(1, Ordering::Relaxed);
                    return false;
                }
            }
            seen.1.insert(hint_hash, received_at_ms);
            seen.0.push_back((hint_hash, received_at_ms));
            while seen.0.len() > self.max_seen_hashes {
                if let Some((old_hash, old_ts)) = seen.0.pop_front() {
                    if seen.1.get(&old_hash).copied() == Some(old_ts) {
                        seen.1.remove(&old_hash);
                    }
                }
            }
        }

        // R1-P0-2: Preserve the full MEV-Share SSE JSON object whenever `txs` is non-empty or
        // top-level `callData`/`to` fields are present so downstream R1 victim execution receives
        // full calldata/target details; keep `logs` array serialization when `txs` is absent/empty.
        let has_non_empty_txs = obj
            .get("txs")
            .and_then(Value::as_array)
            .is_some_and(|arr| !arr.is_empty());
        let has_top_level_call_fields = obj
            .get("callData")
            .or_else(|| obj.get("calldata"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
            || obj
                .get("to")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty());
        let logs_json = if has_non_empty_txs || has_top_level_call_fields {
            serde_json::to_string(&val).unwrap_or_else(|_| "{}".to_string())
        } else {
            obj.get("logs")
                .and_then(|l| serde_json::to_string(l).ok())
                .unwrap_or_else(|| "[]".to_string())
        };
        let target_block = obj
            .get("targetBlock")
            .or_else(|| obj.get("target_block"))
            .and_then(|v| match v {
                Value::Number(n) => n.as_u64().filter(|&b| b > 0),
                Value::String(s) => parse_u64_quantity(s).ok().filter(|&b| b > 0),
                _ => None,
            });
        let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
        let epoch = self.connection_epoch.load(Ordering::Acquire).max(1);

        let ev = OrderflowEvent {
            stream_kind: OrderflowStreamKind::MevShare,
            stream_name: "mev-share".into(),
            tier: HotPoolTier::HighPriority,
            connection_epoch: epoch,
            seq,
            target_block,
            received_at_ms,
            payload: OrderflowPayload::MevShare {
                hint_hash,
                logs_json,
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

    fn metrics(&self) -> MevShareFeedMetrics {
        MevShareFeedMetrics {
            connected: self.connected.load(Ordering::Acquire),
            connection_epoch: self.connection_epoch.load(Ordering::Acquire),
            reconnects: self.reconnects.load(Ordering::Relaxed),
            hints_received: self.hints_received.load(Ordering::Relaxed),
            duplicates_dropped: self.duplicates_dropped.load(Ordering::Relaxed),
            dropped_high_watermark: self.dropped_high_watermark.load(Ordering::Relaxed),
            emitted: self.emitted.load(Ordering::Relaxed),
        }
    }
}

/// Live Flashbots MEV-Share SSE hint stream (`HotPoolTier::HighPriority`).
pub struct MevShareOrderflowFeed {
    config: MevShareFeedConfig,
    shared: Arc<MevShareShared>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    task: Option<JoinHandle<()>>,
    started: bool,
}

impl MevShareOrderflowFeed {
    pub fn new(config: MevShareFeedConfig, clock: Arc<dyn RuntimeClock>) -> Result<Self, String> {
        ensure_rustls_crypto_provider();
        let _ = assert_mev_share_endpoint_allowed(&config.sse_url, config.allow_localhost_for_tests)?;
        let high_watermark = config.high_watermark.max(1);
        let max_seen = config.max_seen_hashes.max(64);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let shared = Arc::new(MevShareShared {
            clock,
            input_journal: config.input_journal.clone(),
            high_watermark,
            max_seen_hashes: max_seen,
            queue: Mutex::new(VecDeque::with_capacity(high_watermark.min(256))),
            seen: Mutex::new((VecDeque::new(), HashMap::new())),
            event_notify: Arc::new(Notify::new()),
            stopped: Arc::new(AtomicBool::new(false)),
            connected: AtomicBool::new(false),
            connection_epoch: AtomicU64::new(0),
            seq: AtomicU64::new(0),
            reconnects: AtomicU64::new(0),
            hints_received: AtomicU64::new(0),
            duplicates_dropped: AtomicU64::new(0),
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

    pub fn metrics(&self) -> MevShareFeedMetrics {
        self.shared.metrics()
    }

    /// Records a connection/reconnection lifecycle transition (shared by live SSE & replay).
    pub fn on_connect(&self) -> u64 {
        let epoch = self.shared.connection_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        self.shared.connected.store(true, Ordering::Release);
        epoch
    }

    /// Records a disconnection lifecycle transition (shared by live SSE & replay).
    pub fn on_disconnect(&self) {
        self.shared.connected.store(false, Ordering::Release);
    }

    /// Directly ingests one decoded MEV-Share SSE `data:` JSON string through the exact live decoder
    /// with an explicit `received_at_ms` timestamp (no wall-clock reads).
    pub fn ingest_raw_sse_data(&self, data: &str, received_at_ms: u64) -> bool {
        self.shared.admit_sse_payload(data, received_at_ms)
    }

    /// Feeds raw SSE wire bytes through the provided incremental [`SseFrameParser`] and admits
    /// every completed MEV-Share frame with an explicit `received_at_ms` timestamp.
    pub fn ingest_raw_sse_chunk(
        &self,
        parser: &mut SseFrameParser,
        chunk: &[u8],
        received_at_ms: u64,
    ) -> Result<usize, String> {
        let raw_events = parser.push_bytes(chunk).map_err(|e| e.to_string())?;
        let mut admitted = 0usize;
        for raw_ev in raw_events {
            if self.shared.admit_sse_payload(&raw_ev.data, received_at_ms) {
                admitted += 1;
            }
        }
        Ok(admitted)
    }

    /// Non-blockingly pops the next admitted `OrderflowEvent` without starting background SSE tasks.
    pub fn try_pop_event(&self) -> Option<OrderflowEvent> {
        self.shared.try_pop()
    }

    pub fn start(&mut self) -> Result<(), String> {
        if self.started || self.shared.stopped.load(Ordering::Acquire) {
            return Ok(());
        }
        ensure_rustls_crypto_provider();
        let client = build_http_rustls_client(
            self.config.custom_tls_ca_pem.as_deref(),
            self.config.handshake_timeout_ms,
            None,
        )?;
        self.started = true;
        let shared = Arc::clone(&self.shared);
        let url = self.config.sse_url.clone();
        let base_backoff = self.config.reconnect_base_ms.max(20);
        let max_backoff = self.config.reconnect_max_ms.max(base_backoff);
        let shutdown_rx = self.shutdown_rx.clone();

        self.task = Some(tokio::spawn(async move {
            run_mev_share_sse_loop(shared, url, client, base_backoff, max_backoff, shutdown_rx)
                .await;
        }));
        Ok(())
    }
}

impl Drop for MevShareOrderflowFeed {
    fn drop(&mut self) {
        self.stop_ingress();
        if let Some(h) = self.task.take() {
            h.abort();
        }
    }
}

impl OrderflowFeed for MevShareOrderflowFeed {
    fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
        vec![OrderflowStreamKind::MevShare]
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

async fn run_mev_share_sse_loop(
    shared: Arc<MevShareShared>,
    sse_url: String,
    client: reqwest::Client,
    base_backoff_ms: u64,
    max_backoff_ms: u64,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut backoff_ms = base_backoff_ms;
    while !*shutdown_rx.borrow() && !shared.stopped.load(Ordering::Acquire) {
        let req_fut = client
            .get(&sse_url)
            .header("accept", "text/event-stream")
            .header("cache-control", "no-cache")
            .send();

        let resp = tokio::select! {
            biased;
            res = shutdown_rx.changed() => {
                if res.is_err() || *shutdown_rx.borrow() {
                    return;
                }
                continue;
            }
            out = req_fut => match out {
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
                InputJournalSource::MevShare,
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
                                InputJournalSource::MevShare,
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
                    InputJournalSource::MevShare,
                    InputJournalRecordKind::SseChunk,
                    bytes.as_ref().to_vec(),
                );
            }
            let Ok(raw_events) = parser.push_bytes(&bytes) else {
                break;
            };
            for raw_ev in raw_events {
                shared.admit_sse_payload(&raw_ev.data, received_at_ms);
            }
        }

        shared.connected.store(false, Ordering::Release);
        if let Some(ref j) = shared.input_journal {
            let _ = j.record_now(
                shared.clock.now_unix_ms(),
                InputJournalSource::MevShare,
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

#[cfg(test)]
mod tests {
    use super::*;
    use mev_contracts::VirtualClock;

    #[test]
    fn r001_v2d_mev_share_dedup_drops_within_200ms_and_admits_after_ttl() {
        let clock = Arc::new(VirtualClock::new(1_799_000_000_000));
        let feed = MevShareOrderflowFeed::new(
            MevShareFeedConfig {
                sse_url: "http://127.0.0.1:9999/mev-share".to_string(),
                allow_localhost_for_tests: true,
                ..MevShareFeedConfig::default()
            },
            clock,
        )
        .expect("feed init");
        let payload = r#"{"hash":"0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","logs":[]}"#;

        // First submission at t=1000 -> admitted
        assert!(feed.ingest_raw_sse_data(payload, 1_000));
        // Duplicate within < 200 ms (t=1100, t=1199) -> dropped
        assert!(!feed.ingest_raw_sse_data(payload, 1_100));
        assert!(!feed.ingest_raw_sse_data(payload, 1_199));
        assert_eq!(feed.metrics().duplicates_dropped, 2);
        assert_eq!(feed.metrics().hints_received, 1);

        // Re-submission at >= 200 ms (t=1200) -> admitted and refreshes TTL window!
        assert!(feed.ingest_raw_sse_data(payload, 1_200));
        assert_eq!(feed.metrics().hints_received, 2);
        // Immediate duplicate after refresh (t=1350 < 1200+200) -> dropped
        assert!(!feed.ingest_raw_sse_data(payload, 1_350));
        assert_eq!(feed.metrics().duplicates_dropped, 3);
        // Next re-submission after refreshed window (t=1400 >= 1200+200) -> admitted
        assert!(feed.ingest_raw_sse_data(payload, 1_400));
        assert_eq!(feed.metrics().hints_received, 3);
    }
}
