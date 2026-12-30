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

use alloy_primitives::{Address, B256};
use futures_util::{SinkExt, StreamExt};
use mev_contracts::{
    AsyncInputJournalWriter, BoxFuture, HotPoolTier, InputJournalRecordKind, InputJournalSource,
    OrderflowEvent, OrderflowFeed, OrderflowPayload, OrderflowStreamKind, RuntimeClock,
};
use mev_core::touch::ClaimTouchBindingsTable;
use serde_json::{json, Value};
use tokio::sync::{watch, Notify};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::Message;
use tokio_tungstenite::connect_async_tls_with_config;

use crate::block_feed::header_parse::{parse_address_opt, parse_b256, parse_u64_quantity};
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
#[derive(Clone)]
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
    /// Optional non-blocking raw-wire `InputJournal` writer tapped BEFORE decoding.
    pub input_journal: Option<Arc<AsyncInputJournalWriter>>,
}

impl std::fmt::Debug for ClaimFeedConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClaimFeedConfig")
            .field("registrations_len", &self.registrations.len())
            .field("ws_url", &self.ws_url)
            .field("emit_all_on_empty_touches", &self.emit_all_on_empty_touches)
            .field("high_watermark", &self.high_watermark)
            .field("reconnect_base_ms", &self.reconnect_base_ms)
            .field("reconnect_max_ms", &self.reconnect_max_ms)
            .field("handshake_timeout_ms", &self.handshake_timeout_ms)
            .field("has_custom_tls_ca_pem", &self.custom_tls_ca_pem.is_some())
            .field("has_input_journal", &self.input_journal.is_some())
            .finish()
    }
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
            input_journal: None,
        }
    }
}

impl ClaimFeedConfig {
    pub fn with_input_journal(mut self, writer: Arc<AsyncInputJournalWriter>) -> Self {
        self.input_journal = Some(writer);
        self
    }
}

/// Canonical Ethereum log identity used for fork-safe Claim deduplication & reorg revocation (`P1-06`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ClaimLogIdentity {
    pub block_number: u64,
    pub block_hash: B256,
    pub tx_hash: B256,
    pub log_index: u64,
}

/// Structured Ethereum log trigger event (including `block_hash`, `tx_hash`, `log_index`, and
/// `removed: true` reorg revocation flag) feeding [`ClaimOrderflowFeed`] (`P1-06`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimLogTriggerEvent {
    pub block_number: u64,
    pub block_hash: B256,
    pub tx_hash: B256,
    pub log_index: u64,
    pub target_block: u64,
    pub addresses: Vec<Address>,
    pub removed: bool,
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
    pub removed_logs_processed: u64,
    pub reorg_revocations: u64,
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

struct QueuedClaimEvent {
    event: OrderflowEvent,
    block_hash: B256,
    log_id: Option<ClaimLogIdentity>,
}

struct ActiveClaimToken {
    block_hash: B256,
    log_id: Option<ClaimLogIdentity>,
    token: Arc<AtomicBool>,
}

struct ClaimShared {
    clock: Arc<dyn RuntimeClock>,
    input_journal: Option<Arc<AsyncInputJournalWriter>>,
    index: ClaimIndex,
    emit_all_on_empty_touches: bool,
    high_watermark: usize,
    queue: Mutex<VecDeque<QueuedClaimEvent>>,
    /// Log-level deduplication keyed by `(block_number, block_hash, tx_hash, log_index)` (`P1-06`).
    seen_logs: Mutex<HashSet<ClaimLogIdentity>>,
    /// Per-`(target_block, block_hash)` emitted claim IDs so alternate forks at the same height
    /// are NEVER mis-deduped against a reorged fork (`P1-06`).
    emitted_by_block_and_hash: Mutex<HashMap<(u64, B256), HashSet<String>>>,
    active_tokens_by_block: Mutex<HashMap<u64, Vec<ActiveClaimToken>>>,
    event_notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    ws_connected: AtomicBool,
    connection_epoch: AtomicU64,
    seq: AtomicU64,
    triggers_received: AtomicU64,
    claims_queued: AtomicU64,
    duplicates_dropped: AtomicU64,
    stale_cancelled: AtomicU64,
    removed_logs_processed: AtomicU64,
    reorg_revocations: AtomicU64,
    emitted: AtomicU64,
}

impl ClaimShared {
    fn cancel_blocks_below(&self, min_target_block: u64) {
        {
            let mut q = lock_ok(&self.queue);
            let mut kept = VecDeque::with_capacity(q.len());
            while let Some(item) = q.pop_front() {
                if item.event.target_block.is_some_and(|tb| tb < min_target_block) {
                    item.event.cancel_token.store(true, Ordering::Release);
                    self.stale_cancelled.fetch_add(1, Ordering::Relaxed);
                } else {
                    kept.push_back(item);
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
                    for entry in list {
                        if !entry.token.swap(true, Ordering::AcqRel) {
                            self.stale_cancelled.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
            }
        }
        {
            let mut seen = lock_ok(&self.emitted_by_block_and_hash);
            seen.retain(|&(tb, _), _| tb >= min_target_block);
        }
        {
            let min_log_block = min_target_block.saturating_sub(1);
            let mut seen_logs = lock_ok(&self.seen_logs);
            seen_logs.retain(|id| id.block_number >= min_log_block);
        }
    }

    /// Explicitly handles `removed: true` logs or block-hash reorg revocation (`P1-06`):
    /// evicts prior dedup state and cancels queued/active claim triggers associated with
    /// `block_hash` / `log_id` WITHOUT affecting an alternate fork at the same height!
    fn revoke_by_log_or_block_hash(
        &self,
        block_hash: B256,
        log_id: Option<ClaimLogIdentity>,
        target_block_opt: Option<u64>,
    ) -> usize {
        self.removed_logs_processed.fetch_add(1, Ordering::Relaxed);
        let mut revoked_tokens = 0usize;

        let matches_target = |item_hash: B256, item_log: Option<ClaimLogIdentity>| -> bool {
            if !block_hash.is_zero() {
                item_hash == block_hash
            } else if let (Some(expected), Some(actual)) = (log_id, item_log) {
                expected == actual
            } else {
                false
            }
        };

        // 1. Evict & cancel queued (not yet popped) claim events from the removed fork/log.
        {
            let mut q = lock_ok(&self.queue);
            let mut kept = VecDeque::with_capacity(q.len());
            while let Some(item) = q.pop_front() {
                let block_matches = target_block_opt
                    .is_none_or(|tb| item.event.target_block == Some(tb));
                if block_matches && matches_target(item.block_hash, item.log_id) {
                    if !item.event.cancel_token.swap(true, Ordering::AcqRel) {
                        self.stale_cancelled.fetch_add(1, Ordering::Relaxed);
                        revoked_tokens += 1;
                    }
                } else {
                    kept.push_back(item);
                }
            }
            *q = kept;
        }

        // 2. Cancel already-emitted in-flight claim tokens from the removed fork/log.
        {
            let mut tokens = lock_ok(&self.active_tokens_by_block);
            for (&tb, list) in tokens.iter_mut() {
                if target_block_opt.is_some_and(|expected_tb| tb != expected_tb) {
                    continue;
                }
                list.retain(|entry| {
                    if matches_target(entry.block_hash, entry.log_id) {
                        if !entry.token.swap(true, Ordering::AcqRel) {
                            self.stale_cancelled.fetch_add(1, Ordering::Relaxed);
                            revoked_tokens += 1;
                        }
                        false
                    } else {
                        true
                    }
                });
            }
            tokens.retain(|_, list| !list.is_empty());
        }

        // 3. Evict dedup records for the removed block_hash / log_id so re-orged forks never collide!
        {
            let mut seen_logs = lock_ok(&self.seen_logs);
            if let Some(id) = log_id {
                seen_logs.remove(&id);
            }
            if !block_hash.is_zero() {
                seen_logs.retain(|id| id.block_hash != block_hash);
            }
        }
        {
            let mut emitted = lock_ok(&self.emitted_by_block_and_hash);
            if !block_hash.is_zero() {
                emitted.retain(|&(tb, bh), _| {
                    !(bh == block_hash && target_block_opt.is_none_or(|t| t == tb))
                });
            } else if let Some(tb) = target_block_opt {
                emitted.remove(&(tb, B256::ZERO));
            }
        }

        if revoked_tokens > 0 {
            self.reorg_revocations
                .fetch_add(revoked_tokens as u64, Ordering::Relaxed);
        }
        revoked_tokens
    }

    fn trigger_for_target_block_with_identity(
        &self,
        target_block: u64,
        block_hash: B256,
        log_id: Option<ClaimLogIdentity>,
        touched_addresses: &[Address],
        now_ms: u64,
    ) -> usize {
        if self.stopped.load(Ordering::Acquire) || target_block == 0 {
            return 0;
        }
        self.triggers_received.fetch_add(1, Ordering::Relaxed);

        // Log-level dedup including `block_hash`, `block_number`, `tx_hash`, `log_index` (`P1-06`).
        if let Some(id) = log_id {
            let mut seen_logs = lock_ok(&self.seen_logs);
            if !seen_logs.insert(id) {
                self.duplicates_dropped.fetch_add(1, Ordering::Relaxed);
                return 0;
            }
        }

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
            // Key claim emission dedup by `(target_block, block_hash, claim_id)` so an alternate
            // fork at the same height (`block_hash_b != block_hash_a`) is NEVER mis-deduped (`P1-06`).
            let is_new = {
                let mut seen = lock_ok(&self.emitted_by_block_and_hash);
                seen.entry((target_block, block_hash))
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
                .push(ActiveClaimToken {
                    block_hash,
                    log_id,
                    token: cancel_token,
                });
            {
                let mut q = lock_ok(&self.queue);
                while q.len() >= self.high_watermark {
                    if let Some(stale) = q.pop_front() {
                        stale.event.cancel_token.store(true, Ordering::Release);
                    } else {
                        break;
                    }
                }
                q.push_back(QueuedClaimEvent {
                    event: ev,
                    block_hash,
                    log_id,
                });
            }
            self.claims_queued.fetch_add(1, Ordering::Relaxed);
            added += 1;
        }
        if added > 0 {
            self.event_notify.notify_one();
        }
        added
    }

    fn trigger_for_target_block(
        &self,
        target_block: u64,
        touched_addresses: &[Address],
        now_ms: u64,
    ) -> usize {
        self.trigger_for_target_block_with_identity(
            target_block,
            B256::ZERO,
            None,
            touched_addresses,
            now_ms,
        )
    }

    fn trigger_log_event(&self, event: &ClaimLogTriggerEvent, now_ms: u64) -> usize {
        let log_id = (!event.block_hash.is_zero() || !event.tx_hash.is_zero()).then_some(
            ClaimLogIdentity {
                block_number: event.block_number,
                block_hash: event.block_hash,
                tx_hash: event.tx_hash,
                log_index: event.log_index,
            },
        );
        if event.removed {
            let target_opt = (event.target_block > 0).then_some(event.target_block);
            self.revoke_by_log_or_block_hash(event.block_hash, log_id, target_opt);
            return 0;
        }
        let target_block = if event.target_block > 0 {
            event.target_block
        } else {
            event.block_number.saturating_add(1)
        };
        self.trigger_for_target_block_with_identity(
            target_block,
            event.block_hash,
            log_id,
            &event.addresses,
            now_ms,
        )
    }

    fn try_pop(&self) -> Option<OrderflowEvent> {
        let mut q = lock_ok(&self.queue);
        let item = q.pop_front()?;
        self.emitted.fetch_add(1, Ordering::Relaxed);
        Some(item.event)
    }

    fn clear_and_cancel(&self) {
        let mut q = lock_ok(&self.queue);
        while let Some(item) = q.pop_front() {
            item.event.cancel_token.store(true, Ordering::Release);
        }
        let mut tokens = lock_ok(&self.active_tokens_by_block);
        for list in tokens.values() {
            for entry in list {
                entry.token.store(true, Ordering::Release);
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
            removed_logs_processed: self.removed_logs_processed.load(Ordering::Relaxed),
            reorg_revocations: self.reorg_revocations.load(Ordering::Relaxed),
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

    /// Processes a fork-aware Ethereum log event (with `block_hash`, `tx_hash`, `log_index`, and
    /// `removed: true` reorg revocation) (`P1-06`).
    pub fn notify_log_event(&self, event: &ClaimLogTriggerEvent) -> usize {
        let now_ms = self.shared.clock.now_unix_ms();
        self.shared.trigger_log_event(event, now_ms)
    }

    /// Explicitly revokes/cancels all queued & active claim triggers originating from `block_hash`
    /// and evicts its deduplication entries (`P1-06`).
    pub fn revoke_block_hash(&self, block_hash: B256) -> usize {
        if block_hash.is_zero() {
            return 0;
        }
        self.shared.revoke_by_log_or_block_hash(block_hash, None, None)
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
            input_journal: config.input_journal.clone(),
            index,
            emit_all_on_empty_touches: config.emit_all_on_empty_touches,
            high_watermark,
            queue: Mutex::new(VecDeque::with_capacity(high_watermark.min(256))),
            seen_logs: Mutex::new(HashSet::new()),
            emitted_by_block_and_hash: Mutex::new(HashMap::new()),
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
            removed_logs_processed: AtomicU64::new(0),
            reorg_revocations: AtomicU64::new(0),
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

    /// Records a WS connection/reconnection lifecycle transition (shared by live WS & replay).
    pub fn on_connect(&self) -> u64 {
        let epoch = self.shared.connection_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        self.shared.ws_connected.store(true, Ordering::Release);
        epoch
    }

    /// Records a WS disconnection lifecycle transition (shared by live WS & replay).
    pub fn on_disconnect(&self) {
        self.shared.ws_connected.store(false, Ordering::Release);
    }

    /// Directly ingests a raw Claim WS logs message through the exact live decoder
    /// with an explicit `received_at_ms` timestamp (no wall-clock reads).
    pub fn ingest_raw_ws_text(&self, text: &str, received_at_ms: u64) -> usize {
        decode_claim_ws_message(&self.shared, text, None, received_at_ms)
    }

    /// Non-blockingly pops the next queued Claim `OrderflowEvent` without starting background tasks.
    pub fn try_pop_event(&self) -> Option<OrderflowEvent> {
        self.shared.try_pop()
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
        if let Some(ref j) = shared.input_journal {
            let _ = j.record_now(
                shared.clock.now_unix_ms(),
                InputJournalSource::Claim,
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
                        shared.ws_connected.store(false, Ordering::Release);
                        if let Some(ref j) = shared.input_journal {
                            let _ = j.record_now(
                                shared.clock.now_unix_ms(),
                                InputJournalSource::Claim,
                                InputJournalRecordKind::Disconnect,
                                Vec::new(),
                            );
                        }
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
                        let now_ms = shared.clock.now_unix_ms();
                        if let Some(ref j) = shared.input_journal {
                            let _ = j.record_now(
                                now_ms,
                                InputJournalSource::Claim,
                                InputJournalRecordKind::WsText,
                                txt.as_bytes().to_vec(),
                            );
                        }
                        handle_claim_ws_message(&shared, txt.as_str(), &active_sub, now_ms);
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        let now_ms = shared.clock.now_unix_ms();
                        if let Some(ref j) = shared.input_journal {
                            let _ = j.record_now(
                                now_ms,
                                InputJournalSource::Claim,
                                InputJournalRecordKind::WsBinary,
                                bin.as_ref().to_vec(),
                            );
                        }
                        if let Ok(txt) = std::str::from_utf8(bin.as_ref()) {
                            handle_claim_ws_message(&shared, txt, &active_sub, now_ms);
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    _ => {}
                }
            }
        }

        shared.ws_connected.store(false, Ordering::Release);
        if let Some(ref j) = shared.input_journal {
            let _ = j.record_now(
                shared.clock.now_unix_ms(),
                InputJournalSource::Claim,
                InputJournalRecordKind::Disconnect,
                Vec::new(),
            );
        }
        if *shutdown_rx.borrow() || shared.stopped.load(Ordering::Acquire) {
            return;
        }
        if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
            return;
        }
        backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff_ms);
    }
}

fn handle_claim_ws_message(
    shared: &ClaimShared,
    raw: &str,
    expected_sub: &str,
    received_at_ms: u64,
) {
    let _ = decode_claim_ws_message(shared, raw, Some(expected_sub), received_at_ms);
}

fn decode_claim_ws_message(
    shared: &ClaimShared,
    raw: &str,
    expected_sub: Option<&str>,
    received_at_ms: u64,
) -> usize {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return 0;
    };
    let Some(obj) = val.as_object() else {
        return 0;
    };
    let result = if obj.get("method").and_then(Value::as_str) == Some("eth_subscription") {
        let Some(params) = obj.get("params").and_then(Value::as_object) else {
            return 0;
        };
        if let Some(expected) = expected_sub {
            if params.get("subscription").and_then(Value::as_str) != Some(expected) {
                return 0;
            }
        }
        match params.get("result") {
            Some(r) => r,
            None => return 0,
        }
    } else {
        &val
    };
    let Some(res_obj) = result.as_object() else {
        return 0;
    };

    let block_number = res_obj
        .get("blockNumber")
        .or_else(|| res_obj.get("block_number"))
        .and_then(value_to_pos_u64)
        .unwrap_or(0);
    // Preserve explicit `targetBlock` / `target_block`, or derive `blockNumber + 1` from an eth_subscribe log!
    let target_block = res_obj
        .get("targetBlock")
        .or_else(|| res_obj.get("target_block"))
        .and_then(value_to_pos_u64)
        .or_else(|| (block_number > 0).then(|| block_number.saturating_add(1)));

    let block_hash = res_obj
        .get("blockHash")
        .or_else(|| res_obj.get("block_hash"))
        .and_then(Value::as_str)
        .and_then(|s| parse_b256(s).ok())
        .unwrap_or(B256::ZERO);
    let tx_hash = res_obj
        .get("transactionHash")
        .or_else(|| res_obj.get("transaction_hash"))
        .or_else(|| res_obj.get("txHash"))
        .or_else(|| res_obj.get("tx_hash"))
        .and_then(Value::as_str)
        .and_then(|s| parse_b256(s).ok())
        .unwrap_or(B256::ZERO);
    let log_index = res_obj
        .get("logIndex")
        .or_else(|| res_obj.get("log_index"))
        .and_then(value_to_u64_any)
        .unwrap_or(0);
    let removed = res_obj
        .get("removed")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if removed {
        let log_id = (!block_hash.is_zero() || !tx_hash.is_zero()).then_some(ClaimLogIdentity {
            block_number,
            block_hash,
            tx_hash,
            log_index,
        });
        let _ = shared.revoke_by_log_or_block_hash(block_hash, log_id, target_block);
        return 0;
    }

    let Some(tb) = target_block else {
        return 0;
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
    let event = ClaimLogTriggerEvent {
        block_number: if block_number > 0 {
            block_number
        } else {
            tb.saturating_sub(1)
        },
        block_hash,
        tx_hash,
        log_index,
        target_block: tb,
        addresses: addrs,
        removed: false,
    };
    shared.trigger_log_event(&event, received_at_ms)
}

fn value_to_u64_any(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => parse_u64_quantity(s).ok(),
        _ => None,
    }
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
