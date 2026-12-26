//! Live `ClaimOrderflowFeed`: Head & `ClaimTouchBindings`-driven Claim event emitter preserving
//! payload `target_block` (`N03` invariant) with optional live WS log/head trigger subscription.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`, ZERO OpenSSL, ZERO `SystemTime::now()`, ZERO sync CPU/MDBX on Tokio (`R-26`).
//! - Quarantined claims (`row.quarantined == true`) are strictly skipped fail-closed.
//! - Both `OrderflowEvent.target_block = Some(tb)` AND `OrderflowPayload::Claim { target_block: tb, .. }`
//!   ALWAYS carry the exact same `target_block` (`N03` invariant).
//! - Cancels stale prior-block claim `cancel_token`s on head advancement.

#![forbid(unsafe_code)]

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use alloy_primitives::Address;
use futures_util::{SinkExt, StreamExt};
use mev_contracts::{
    BoxFuture, HotPoolTier, OrderflowEvent, OrderflowFeed, OrderflowPayload, OrderflowStreamKind,
    RuntimeClock,
};
use mev_core::touch::ClaimTouchBindingsTable;
use serde_json::{json, Value};
use tokio::sync::{watch, Notify};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::Message;
use tokio_tungstenite::connect_async_tls_with_config;

use crate::block_feed::header_parse::{parse_address_opt, parse_u64_quantity};
use crate::ws_stream::{
    build_tls_connector, ensure_rustls_crypto_provider, wait_or_shutdown,
    DEFAULT_HANDSHAKE_TIMEOUT_MS, DEFAULT_RECONNECT_BASE_MS, DEFAULT_RECONNECT_MAX_MS,
};

const DEFAULT_HIGH_WATERMARK: usize = 256;

#[inline]
fn lock_ok<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Single claim target registration derived from `ClaimTouchBindingsTable` or explicit config.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimTargetRegistration {
    pub claim_id: String,
    pub target_contract: Address,
    /// Additional watched touch addresses (e.g., `ClaimTouchBindingRow::touches` pool addresses).
    pub watched_addresses: Vec<Address>,
    pub quarantined: bool,
}

/// Configuration for [`ClaimOrderflowFeed`].
#[derive(Debug, Clone)]
pub struct ClaimFeedConfig {
    pub registrations: Vec<ClaimTargetRegistration>,
    /// Optional WS endpoint (`ws://`/`wss://`) for live log/head-driven claim triggers.
    pub ws_url: Option<String>,
    /// When true and a head notification arrives with an empty touched-address list, emit all
    /// registered non-quarantined claim targets for `target_block`.
    pub emit_all_on_empty_touches: bool,
    pub high_watermark: usize,
    pub reconnect_base_ms: u64,
    pub reconnect_max_ms: u64,
    pub handshake_timeout_ms: u64,
    pub custom_tls_ca_pem: Option<String>,
}

impl Default for ClaimFeedConfig {
    fn default() -> Self {
        Self {
            registrations: Vec::new(),
            ws_url: None,
            emit_all_on_empty_touches: false,
            high_watermark: DEFAULT_HIGH_WATERMARK,
            reconnect_base_ms: DEFAULT_RECONNECT_BASE_MS,
            reconnect_max_ms: DEFAULT_RECONNECT_MAX_MS,
            handshake_timeout_ms: DEFAULT_HANDSHAKE_TIMEOUT_MS,
            custom_tls_ca_pem: None,
        }
    }
}

/// Telemetry counters for [`ClaimOrderflowFeed`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClaimFeedMetrics {
    pub ws_connected: bool,
    pub registered_claims: usize,
    pub quarantined_skipped: usize,
    pub watched_address_count: usize,
    pub triggers_received: u64,
    pub claims_queued: u64,
    pub duplicates_dropped: u64,
    pub stale_cancelled: u64,
    pub emitted: u64,
}

struct ClaimIndex {
    claims: Vec<(String, Address)>,
    quarantined_skipped: usize,
    by_watched_address: HashMap<Address, Vec<usize>>,
}

impl ClaimIndex {
    fn build(registrations: &[ClaimTargetRegistration]) -> Self {
        let mut claims = Vec::new();
        let mut quarantined_skipped = 0usize;
        let mut by_watched_address: HashMap<Address, Vec<usize>> = HashMap::new();
        for reg in registrations {
            if reg.quarantined || reg.claim_id.trim().is_empty() || reg.target_contract.is_zero() {
                if reg.quarantined {
                    quarantined_skipped += 1;
                }
                continue;
            }
            let idx = claims.len();
            claims.push((reg.claim_id.clone(), reg.target_contract));
            let mut addrs = BTreeSet::new();
            addrs.insert(reg.target_contract);
            for &a in &reg.watched_addresses {
                if !a.is_zero() {
                    addrs.insert(a);
                }
            }
            for addr in addrs {
                by_watched_address.entry(addr).or_default().push(idx);
            }
        }
        Self {
            claims,
            quarantined_skipped,
            by_watched_address,
        }
    }

    fn all_watched_addresses(&self) -> Vec<Address> {
        let mut out: Vec<Address> = self.by_watched_address.keys().copied().collect();
        out.sort();
        out
    }
}

struct ClaimShared {
    clock: Arc<dyn RuntimeClock>,
    index: ClaimIndex,
    emit_all_on_empty_touches: bool,
    high_watermark: usize,
    queue: Mutex<VecDeque<OrderflowEvent>>,
    emitted_by_block: Mutex<HashMap<u64, HashSet<String>>>,
    active_tokens_by_block: Mutex<HashMap<u64, Vec<Arc<AtomicBool>>>>,
    event_notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    ws_connected: AtomicBool,
    connection_epoch: AtomicU64,
    seq: AtomicU64,
    triggers_received: AtomicU64,
    claims_queued: AtomicU64,
    duplicates_dropped: AtomicU64,
    stale_cancelled: AtomicU64,
    emitted: AtomicU64,
}

impl ClaimShared {
    fn cancel_blocks_below(&self, min_target_block: u64) {
        {
            let mut q = lock_ok(&self.queue);
            let mut kept = VecDeque::with_capacity(q.len());
            while let Some(ev) = q.pop_front() {
                if ev.target_block.is_some_and(|tb| tb < min_target_block) {
                    ev.cancel_token.store(true, Ordering::Release);
                    self.stale_cancelled.fetch_add(1, Ordering::Relaxed);
                } else {
                    kept.push_back(ev);
                }
            }
            *q = kept;
        }
        {
            let mut tokens = lock_ok(&self.active_tokens_by_block);
            let old_keys: Vec<u64> = tokens
                .keys()
                .copied()
                .filter(|&tb| tb < min_target_block)
                .collect();
            for k in old_keys {
                if let Some(list) = tokens.remove(&k) {
                    for tok in list {
                        if !tok.swap(true, Ordering::AcqRel) {
                            self.stale_cancelled.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
            }
        }
        {
            let mut seen = lock_ok(&self.emitted_by_block);
            seen.retain(|&tb, _| tb >= min_target_block);
        }
    }

    fn trigger_for_target_block(
        &self,
        target_block: u64,
        touched_addresses: &[Address],
        now_ms: u64,
    ) -> usize {
        if self.stopped.load(Ordering::Acquire) || target_block == 0 {
            return 0;
        }
        self.triggers_received.fetch_add(1, Ordering::Relaxed);
        self.cancel_blocks_below(target_block);

        let mut matched_indices = BTreeSet::new();
        if touched_addresses.is_empty() && self.emit_all_on_empty_touches {
            for idx in 0..self.index.claims.len() {
                matched_indices.insert(idx);
            }
        } else {
            for addr in touched_addresses {
                if let Some(indices) = self.index.by_watched_address.get(addr) {
                    for &idx in indices {
                        matched_indices.insert(idx);
                    }
                }
            }
        }

        if matched_indices.is_empty() {
            return 0;
        }

        let epoch = self.connection_epoch.load(Ordering::Acquire).max(1);
        let mut added = 0usize;
        for idx in matched_indices {
            let (claim_id, target_contract) = &self.index.claims[idx];
            let is_new = {
                let mut seen = lock_ok(&self.emitted_by_block);
                seen.entry(target_block)
                    .or_default()
                    .insert(claim_id.clone())
            };
            if !is_new {
                self.duplicates_dropped.fetch_add(1, Ordering::Relaxed);
                continue;
            }
            let seq = self.seq.fetch_add(1, Ordering::Relaxed) + 1;
            let cancel_token = Arc::new(AtomicBool::new(false));
            // N03 invariant: outer `target_block` and payload `target_block` strictly match!
            let ev = OrderflowEvent {
                stream_kind: OrderflowStreamKind::Claim,
                stream_name: "claim".into(),
                tier: HotPoolTier::BestEffortMempool,
                connection_epoch: epoch,
                seq,
                target_block: Some(target_block),
                received_at_ms: now_ms,
                payload: OrderflowPayload::Claim {
                    claim_id: claim_id.clone(),
                    target_contract: *target_contract,
                    target_block,
                },
                cancel_token: Arc::clone(&cancel_token),
            };
            lock_ok(&self.active_tokens_by_block)
                .entry(target_block)
                .or_default()
                .push(cancel_token);
            {
                let mut q = lock_ok(&self.queue);
                while q.len() >= self.high_watermark {
                    if let Some(stale) = q.pop_front() {
                        stale.cancel_token.store(true, Ordering::Release);
                    } else {
                        break;
                    }
                }
                q.push_back(ev);
            }
            self.claims_queued.fetch_add(1, Ordering::Relaxed);
            added += 1;
        }
        if added > 0 {
            self.event_notify.notify_one();
        }
        added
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
        let mut tokens = lock_ok(&self.active_tokens_by_block);
        for list in tokens.values() {
            for tok in list {
                tok.store(true, Ordering::Release);
            }
        }
        tokens.clear();
    }

    fn metrics(&self) -> ClaimFeedMetrics {
        ClaimFeedMetrics {
            ws_connected: self.ws_connected.load(Ordering::Acquire),
            registered_claims: self.index.claims.len(),
            quarantined_skipped: self.index.quarantined_skipped,
            watched_address_count: self.index.by_watched_address.len(),
            triggers_received: self.triggers_received.load(Ordering::Relaxed),
            claims_queued: self.claims_queued.load(Ordering::Relaxed),
            duplicates_dropped: self.duplicates_dropped.load(Ordering::Relaxed),
            stale_cancelled: self.stale_cancelled.load(Ordering::Relaxed),
            emitted: self.emitted.load(Ordering::Relaxed),
        }
    }
}

/// Cloneable trigger handle allowing head observers / `TouchIndex` evaluators to emit
/// `Claim` events into [`ClaimOrderflowFeed`] non-blockingly.
#[derive(Clone)]
pub struct ClaimTriggerHandle {
    shared: Arc<ClaimShared>,
}

impl ClaimTriggerHandle {
    /// Emits matching Claim events targeting `parent_block + 1` for `touched_addresses`.
    pub fn notify_head_touches(&self, parent_block: u64, touched_addresses: &[Address]) -> usize {
        let now_ms = self.shared.clock.now_unix_ms();
        self.shared.trigger_for_target_block(
            parent_block.saturating_add(1),
            touched_addresses,
            now_ms,
        )
    }

    /// Emits matching Claim events preserving explicit `target_block` (`N03`).
    pub fn notify_target_block_touches(
        &self,
        target_block: u64,
        touched_addresses: &[Address],
    ) -> usize {
        let now_ms = self.shared.clock.now_unix_ms();
        self.shared
            .trigger_for_target_block(target_block, touched_addresses, now_ms)
    }
}

/// Head / `ClaimTouchBindings`-driven Claim `OrderflowFeed` preserving payload `target_block`.
pub struct ClaimOrderflowFeed {
    config: ClaimFeedConfig,
    shared: Arc<ClaimShared>,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    task: Option<JoinHandle<()>>,
    started: bool,
}

impl ClaimOrderflowFeed {
    pub fn new(config: ClaimFeedConfig, clock: Arc<dyn RuntimeClock>) -> Self {
        ensure_rustls_crypto_provider();
        let index = ClaimIndex::build(&config.registrations);
        let high_watermark = config.high_watermark.max(1);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let shared = Arc::new(ClaimShared {
            clock,
            index,
            emit_all_on_empty_touches: config.emit_all_on_empty_touches,
            high_watermark,
            queue: Mutex::new(VecDeque::with_capacity(high_watermark.min(256))),
            emitted_by_block: Mutex::new(HashMap::new()),
            active_tokens_by_block: Mutex::new(HashMap::new()),
            event_notify: Arc::new(Notify::new()),
            stopped: Arc::new(AtomicBool::new(false)),
            ws_connected: AtomicBool::new(false),
            connection_epoch: AtomicU64::new(1),
            seq: AtomicU64::new(0),
            triggers_received: AtomicU64::new(0),
            claims_queued: AtomicU64::new(0),
            duplicates_dropped: AtomicU64::new(0),
            stale_cancelled: AtomicU64::new(0),
            emitted: AtomicU64::new(0),
        });
        Self {
            config,
            shared,
            shutdown_tx,
            shutdown_rx,
            task: None,
            started: false,
        }
    }

    /// Builds a [`ClaimOrderflowFeed`] directly from a verified [`ClaimTouchBindingsTable`],
    /// indexing both each claim's `target` contract AND all extra `touches` pool addresses
    /// while skipping quarantined claims fail-closed.
    pub fn from_claim_touch_bindings(
        table: &ClaimTouchBindingsTable,
        mut config: ClaimFeedConfig,
        clock: Arc<dyn RuntimeClock>,
    ) -> Self {
        let mut regs = Vec::with_capacity(table.rows_by_key.len());
        for row in table.rows_by_key.values() {
            let watched_addresses: Vec<Address> = row
                .touches
                .iter()
                .map(|t| t.pool_address)
                .filter(|a| !a.is_zero())
                .collect();
            regs.push(ClaimTargetRegistration {
                claim_id: row.claim_instance_key.clone(),
                target_contract: row.target,
                watched_addresses,
                quarantined: row.quarantined
                    || table.quarantined_keys.contains(&row.claim_instance_key),
            });
        }
        config.registrations.extend(regs);
        Self::new(config, clock)
    }

    pub fn trigger_handle(&self) -> ClaimTriggerHandle {
        ClaimTriggerHandle {
            shared: Arc::clone(&self.shared),
        }
    }

    pub fn metrics(&self) -> ClaimFeedMetrics {
        self.shared.metrics()
    }

    /// Spawns optional WS log/head trigger subscription task if `ws_url` is configured.
    pub fn start(&mut self) -> Result<(), String> {
        if self.started || self.shared.stopped.load(Ordering::Acquire) {
            return Ok(());
        }
        let Some(ws_url) = self
            .config
            .ws_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        else {
            self.started = true;
            return Ok(());
        };
        ensure_rustls_crypto_provider();
        let connector = build_tls_connector(self.config.custom_tls_ca_pem.as_deref())?;
        self.started = true;
        let shared = Arc::clone(&self.shared);
        let base_backoff = self.config.reconnect_base_ms.max(20);
        let max_backoff = self.config.reconnect_max_ms.max(base_backoff);
        let handshake_ms = self.config.handshake_timeout_ms.max(100);
        let shutdown_rx = self.shutdown_rx.clone();

        self.task = Some(tokio::spawn(async move {
            run_claim_ws_loop(
                shared,
                ws_url,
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

impl Drop for ClaimOrderflowFeed {
    fn drop(&mut self) {
        self.stop_ingress();
        if let Some(h) = self.task.take() {
            h.abort();
        }
    }
}

impl OrderflowFeed for ClaimOrderflowFeed {
    fn subscribed_streams(&self) -> Vec<OrderflowStreamKind> {
        vec![OrderflowStreamKind::Claim]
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
async fn run_claim_ws_loop(
    shared: Arc<ClaimShared>,
    ws_url: String,
    connector: Option<tokio_tungstenite::Connector>,
    base_backoff_ms: u64,
    max_backoff_ms: u64,
    handshake_ms: u64,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut backoff_ms = base_backoff_ms;
    let watched_hex: Vec<String> = shared
        .index
        .all_watched_addresses()
        .into_iter()
        .map(|a| format!("{a:#x}"))
        .collect();

    while !*shutdown_rx.borrow() && !shared.stopped.load(Ordering::Acquire) {
        let connect_fut = async {
            let req = ws_url
                .as_str()
                .into_client_request()
                .map_err(|_| "invalid claim ws url")?;
            match tokio::time::timeout(
                Duration::from_millis(handshake_ms),
                connect_async_tls_with_config(req, None, true, connector.clone()),
            )
            .await
            {
                Ok(Ok((ws, _))) => Ok(ws),
                Ok(Err(_)) | Err(_) => Err("claim ws handshake failed"),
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
                    shared.ws_connected.store(false, Ordering::Release);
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
            "params": ["logs", { "address": watched_hex }],
        });
        if write
            .send(Message::Text(sub_req.to_string().into()))
            .await
            .is_err()
            || write.flush().await.is_err()
        {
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
                        if write.send(Message::Pong(payload)).await.is_err() || write.flush().await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Text(txt))) => {
                        if let Some(id) = parse_sub_ack(txt.as_str()) {
                            sub_id = Some(id);
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    _ => {}
                }
            }
        }

        let Some(active_sub) = sub_id else {
            shared.ws_connected.store(false, Ordering::Release);
            if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
                return;
            }
            backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
            continue;
        };

        backoff_ms = base_backoff_ms;
        shared.connection_epoch.fetch_add(1, Ordering::AcqRel);
        shared.ws_connected.store(true, Ordering::Release);

        loop {
            tokio::select! {
                biased;
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        let _ = write.send(Message::Close(None)).await;
                        let _ = write.flush().await;
                        shared.ws_connected.store(false, Ordering::Release);
                        return;
                    }
                }
                msg = read.next() => match msg {
                    Some(Ok(Message::Ping(payload))) => {
                        if write.send(Message::Pong(payload)).await.is_err() || write.flush().await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Text(txt))) => {
                        handle_claim_ws_message(&shared, txt.as_str(), &active_sub);
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        if let Ok(txt) = std::str::from_utf8(bin.as_ref()) {
                            handle_claim_ws_message(&shared, txt, &active_sub);
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    _ => {}
                }
            }
        }

        shared.ws_connected.store(false, Ordering::Release);
        if *shutdown_rx.borrow() || shared.stopped.load(Ordering::Acquire) {
            return;
        }
        if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
            return;
        }
        backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
    }
}

fn handle_claim_ws_message(shared: &ClaimShared, raw: &str, expected_sub: &str) {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return;
    };
    let Some(obj) = val.as_object() else {
        return;
    };
    let result = if obj.get("method").and_then(Value::as_str) == Some("eth_subscription") {
        let Some(params) = obj.get("params").and_then(Value::as_object) else {
            return;
        };
        if params.get("subscription").and_then(Value::as_str) != Some(expected_sub) {
            return;
        }
        match params.get("result") {
            Some(r) => r,
            None => return,
        }
    } else {
        &val
    };
    let Some(res_obj) = result.as_object() else {
        return;
    };

    // Preserve explicit `targetBlock` / `target_block`, or derive `blockNumber + 1` from an eth_subscribe log!
    let target_block = res_obj
        .get("targetBlock")
        .or_else(|| res_obj.get("target_block"))
        .and_then(value_to_pos_u64)
        .or_else(|| {
            res_obj
                .get("blockNumber")
                .or_else(|| res_obj.get("block_number"))
                .and_then(value_to_pos_u64)
                .map(|b| b.saturating_add(1))
        });
    let Some(tb) = target_block else {
        return;
    };

    let mut addrs = Vec::new();
    if let Some(a) = res_obj
        .get("address")
        .and_then(Value::as_str)
        .and_then(parse_address_opt)
    {
        addrs.push(a);
    }
    for key in ["addresses", "touchedAddresses", "touched_addresses"] {
        if let Some(arr) = res_obj.get(key).and_then(Value::as_array) {
            for item in arr {
                if let Some(a) = item.as_str().and_then(parse_address_opt) {
                    addrs.push(a);
                }
            }
        }
    }
    let now_ms = shared.clock.now_unix_ms();
    let _ = shared.trigger_for_target_block(tb, &addrs, now_ms);
}

fn value_to_pos_u64(v: &Value) -> Option<u64> {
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
