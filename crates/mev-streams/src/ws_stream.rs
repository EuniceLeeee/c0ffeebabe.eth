//! Pure-Rust Tokio WebSocket/TLS (`rustls` + `ring`) State-Stream Transport, Authoritative
//! `QuoteVersionTracker` (`P0-02`/`P0-11`), Latest-Wins Coalescing & `< 1 ms` Preemption Core.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`, pure Tokio/rustls transport (no legacy hot-pipeline coupling), ZERO OpenSSL, ZERO N-API.
//! - Strict Tokio I/O isolation (`R-26`): ZERO sync CPU/MDBX/REVM execution on Tokio threads;
//!   socket frames parse in microseconds via `state_stream_codec` into per-stream Latest-Wins slots.
//! - `rustls` + `ring` default `CryptoProvider` via `Once`, optional custom CA PEM, handshake
//!   timeout, scrubbed error logging, immediate RFC 6455 `Ping -> Pong` flush (`< 5 ms`, never
//!   resetting business quote watchdog), and `watchdog_timeout_ms == 0` disabling the watchdog (`R-16`).
//! - Authoritative monotonic `venueQuoteVersion` + `sharedStateVersions` (`P0-02`/`P0-11`) backed
//!   by `state_stream_codec::QuoteVersionTracker`: stale/disconnected/out-of-order snapshots are
//!   rejected BEFORE mutating pending slots, cancel tokens, edge ownership, or observed addresses!
//! - ZERO raw `SystemTime::now()` — all timestamps come from injected `RuntimeClock`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Once, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{Duration, Instant};

use alloy_primitives::{keccak256, Address, B256};
use futures_util::{SinkExt, StreamExt};
use mev_contracts::{
    AsyncInputJournalWriter, FeeRecipientSpec, HotPoolTier, InputJournalRecordKind,
    InputJournalSource, ObservedAddressRecord, ObservedAddressRole, OrderflowEvent,
    OrderflowPayload, OrderflowStreamKind, QuoteDependencyCheckRequest,
    QuoteDependencyCheckResult, RuntimeClock, StateStreamEndpointConfig, StreamFrameSnapshot,
    StreamKeepaliveEvent,
};
use mev_core::r2_overlay::GuardedOverlayStore;
use mev_core::state_stream_journal::core as journal_core;
use mev_revm::exec_facts::{parse_b256_strict, PropAmmKeepaliveEvent};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use serde::{Deserialize, Serialize};
use tokio::sync::{watch, Notify};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::Message;
use tokio_tungstenite::{connect_async_tls_with_config, Connector};
use url::Url;

use crate::state_stream_codec::{
    parse_address_bytes, parse_word_bytes, EdgeOwnershipTracker, FeeRecipientInput, IngestResult,
    QuoteDependencyInvalidReason, QuoteDependencySet, QuoteDependencyValidationRequest,
    QuoteSnapshotRejectReason, QuoteVersionTracker, SourceConfigInput, StateStreamAccumulator,
    DEFAULT_BOMBORA_FEE_RECIPIENT, DEFAULT_TITAN_FEE_RECIPIENT,
};

pub use crate::state_stream_contracts::{
    RecordSubmittedSnapshotRequest, RestoreActiveSubmittedRequest,
};
pub use mev_contracts::{QuoteVersionSyncSink, QuoteVersionSyncSnapshot};
pub use mev_core::state_stream_journal::disk_writer::JournalMetricsOut;

/// Authoritative [`QuoteVersionSyncSink`] adapter forwarding every State-Stream connect,
/// disconnect, reconnect epoch bump, frame quote update, withdrawal, and keepalive synchronously
/// into `R2OverlayCoordinator`'s single [`GuardedOverlayStore`] (`P0-09`).
pub struct GuardedOverlayQuoteVersionSyncSink {
    overlay_store: Arc<GuardedOverlayStore>,
}

impl GuardedOverlayQuoteVersionSyncSink {
    pub fn new(overlay_store: Arc<GuardedOverlayStore>) -> Self {
        Self { overlay_store }
    }

    pub fn overlay_store(&self) -> &Arc<GuardedOverlayStore> {
        &self.overlay_store
    }
}

impl QuoteVersionSyncSink for GuardedOverlayQuoteVersionSyncSink {
    fn on_stream_connected(&self, stream: &str, epoch: u64) {
        self.overlay_store.on_stream_connect(stream, epoch);
    }

    fn on_stream_disconnected(&self, stream: &str, epoch: u64) {
        let _ = self.overlay_store.on_stream_disconnect(stream, epoch);
    }

    fn on_frame_quote_versions(
        &self,
        stream: &str,
        _epoch: u64,
        _seq: u64,
        snapshot: &StreamFrameSnapshot,
        quote_versions: &QuoteVersionSyncSnapshot,
    ) {
        let _ = self.overlay_store.apply_snapshot(snapshot);
        for vk in &quote_versions.withdrawn_venues {
            let _ = self.overlay_store.withdraw_venue(stream, vk);
        }
    }

    fn on_stream_keepalive(&self, stream: &str, epoch: u64, keepalive: &StreamKeepaliveEvent) {
        let state_diff_digest = keepalive
            .state_diff_digest
            .as_deref()
            .and_then(parse_b256_strict)
            .unwrap_or(B256::ZERO);
        let venue_input_digests = (!keepalive.venue_input_digests.is_empty()).then(|| {
            keepalive
                .venue_input_digests
                .iter()
                .map(|(vk, d)| (vk.clone(), keccak256(d.as_bytes())))
                .collect()
        });
        let venue_expires_at_ms: BTreeMap<String, u64> = keepalive
            .venue_expires_at_ms
            .iter()
            .map(|(vk, exp)| (vk.clone(), (*exp).max(0.0) as u64))
            .collect();
        let overlay_ev = PropAmmKeepaliveEvent {
            stream_name: stream.to_string(),
            connection_epoch: epoch,
            target_block: keepalive.target_block,
            target_slot: keepalive.target_slot,
            state_diff_digest,
            venue_input_digests,
            active_venue_count: venue_expires_at_ms.len(),
            earliest_expires_at_ms: keepalive.earliest_expires_at_ms.max(0.0) as u64,
            venue_expires_at_ms,
        };
        let _ = self.overlay_store.apply_keepalive(keepalive, &overlay_ev);
    }

    fn on_execution_context(
        &self,
        _stream: &str,
        _head_number: u64,
        head_hash: B256,
        graph_generation: u64,
        execution_epoch: u64,
    ) {
        if !head_hash.is_zero() && execution_epoch > 0 {
            self.overlay_store
                .set_execution_context_all(head_hash, graph_generation, execution_epoch);
        }
    }
}

pub const DEFAULT_HANDSHAKE_TIMEOUT_MS: u64 = 10_000;
pub const DEFAULT_RECONNECT_BASE_MS: u64 = 200;
pub const DEFAULT_RECONNECT_MAX_MS: u64 = 15_000;

static RUSTLS_PROVIDER_ONCE: Once = Once::new();

#[inline]
pub(crate) fn read_ok<T>(rw: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    rw.read().unwrap_or_else(|e| e.into_inner())
}

#[inline]
pub(crate) fn write_ok<T>(rw: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    rw.write().unwrap_or_else(|e| e.into_inner())
}

/// Installs `rustls::crypto::ring::default_provider()` once before any TLS handshake (`P0-A1`).
#[allow(deprecated)]
pub fn ensure_rustls_crypto_provider() {
    RUSTLS_PROVIDER_ONCE.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// Redacts a WebSocket URL strictly to `scheme://host[:port]` (strips userinfo, path, query, fragment).
pub fn scrub_ws_url(raw: &str) -> String {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return "wss://invalid-url".into();
    };
    let scheme = match parsed.scheme() {
        "ws" => "ws",
        "http" => "http",
        "https" => "https",
        _ => "wss",
    };
    let host = parsed.host_str().unwrap_or("unknown").to_ascii_lowercase();
    match parsed.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    }
}

/// Scrubs secret tokens, headers, `Bearer` credentials, or raw query strings from an error.
pub fn scrub_error_message(raw: &str, secrets: &[String]) -> String {
    let mut out = raw.to_string();
    for s in secrets {
        if s.len() >= 4 {
            out = out.replace(s, "[REDACTED]");
        }
    }
    let lower = out.to_ascii_lowercase();
    if [
        "bearer ",
        "token=",
        "api_key=",
        "access_token=",
        "key=",
        "ws://",
        "wss://",
        "http://",
        "https://",
    ]
    .iter()
    .any(|p| lower.contains(p))
    {
        let (mut toks, mut redact_next) = (Vec::new(), false);
        for tok in out.split_whitespace() {
            if redact_next {
                toks.push("[REDACTED]".into());
                redact_next = false;
                continue;
            }
            let tl = tok.to_ascii_lowercase();
            if tl == "bearer" {
                toks.push("Bearer".into());
                redact_next = true;
            } else if tl.starts_with("ws://")
                || tl.starts_with("wss://")
                || tl.starts_with("http://")
                || tl.starts_with("https://")
            {
                toks.push(scrub_ws_url(tok));
            } else if ["token=", "api_key=", "access_token=", "key="]
                .iter()
                .any(|p| tl.contains(p))
            {
                let pfx = tok.split(['?', '&']).next().unwrap_or("");
                toks.push(
                    if pfx.starts_with("ws://")
                        || pfx.starts_with("wss://")
                        || pfx.starts_with("http://")
                        || pfx.starts_with("https://")
                    {
                        scrub_ws_url(pfx)
                    } else {
                        "[REDACTED]".into()
                    },
                );
            } else {
                toks.push(tok.to_string());
            }
        }
        out = toks.join(" ");
    }
    if out.len() > 256 {
        let mut cut = 256;
        while cut > 0 && !out.is_char_boundary(cut) {
            cut -= 1;
        }
        out.truncate(cut);
    }
    out
}

/// Collects secret substrings from endpoint headers and URL query/password for error redaction.
pub fn collect_endpoint_secrets(ep: &StateStreamEndpointConfig) -> Vec<String> {
    let mut out = Vec::new();
    for v in ep.ws_headers.values().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        out.push(v.to_string());
        if let Some(r) = v
            .strip_prefix("Bearer ")
            .or_else(|| v.strip_prefix("bearer "))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.push(r.to_string());
        }
    }
    if let Ok(parsed) = Url::parse(ep.ws_url.trim()) {
        for (_, v) in parsed.query_pairs() {
            if !v.trim().is_empty() {
                out.push(v.trim().to_string());
            }
        }
        if let Some(pw) = parsed.password().filter(|s| !s.is_empty()) {
            out.push(pw.to_string());
        }
    }
    out
}

/// Parses one or more X.509 certificates from a PEM bundle into a `rustls::RootCertStore`.
pub fn parse_pem_root_store(pem: &str) -> Result<rustls::RootCertStore, String> {
    let (mut store, mut added) = (rustls::RootCertStore::empty(), 0usize);
    for cert_res in CertificateDer::pem_slice_iter(pem.as_bytes()) {
        store
            .add(cert_res.map_err(|e| format!("invalid custom TLS CA PEM: {e}"))?)
            .map_err(|e| format!("add custom TLS CA cert failed: {e}"))?;
        added += 1;
    }
    if added == 0 {
        return Err("custom TLS CA PEM contained zero certificates".into());
    }
    Ok(store)
}

fn read_text_file_bounded(path: &Path, max_bytes: usize) -> Result<String, String> {
    let mut reader = BufReader::new(
        File::open(path).map_err(|e| format!("open {} failed: {e}", path.display()))?,
    );
    let (mut out, mut line) = (String::new(), String::new());
    while reader
        .read_line(&mut line)
        .map_err(|e| format!("read {} failed: {e}", path.display()))?
        > 0
    {
        if out.len().saturating_add(line.len()) > max_bytes {
            return Err(format!("file {} exceeds {max_bytes} bytes", path.display()));
        }
        out.push_str(&line);
        line.clear();
    }
    Ok(out)
}

/// Builds a pure-Rust `rustls` + `ring` WebSocket TLS connector with optional custom CA PEM.
#[allow(deprecated)]
pub fn build_tls_connector(custom_ca_pem: Option<&str>) -> Result<Option<Connector>, String> {
    ensure_rustls_crypto_provider();
    let env_pem = if custom_ca_pem.is_none() {
        std::env::var("SEARCHER_STATE_STREAM_EXTRA_CA_CERT_PATH")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(|p| read_text_file_bounded(Path::new(p.trim()), 1024 * 1024))
            .transpose()?
    } else {
        None
    };
    let Some(pem) = custom_ca_pem.or(env_pem.as_deref()) else {
        return Ok(None);
    };
    let cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|e| format!("rustls protocol versions error: {e}"))?
    .with_root_certificates(parse_pem_root_store(pem)?)
    .with_no_client_auth();
    Ok(Some(Connector::Rustls(Arc::new(cfg))))
}

/// Builds a pure-Rust `rustls` + `ring` HTTP/SSE `reqwest::Client` (ZERO OpenSSL, no proxy).
pub fn build_http_rustls_client(
    custom_ca_pem: Option<&str>,
    connect_timeout_ms: u64,
    request_timeout_ms: Option<u64>,
) -> Result<reqwest::Client, String> {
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
            .map_err(|e| format!("invalid custom HTTP CA PEM: {e}"))?;
        builder = builder.add_root_certificate(cert);
    }
    builder
        .build()
        .map_err(|e| format!("reqwest rustls client build failed: {e}"))
}

pub fn normalize_stream_label(name: &str) -> String {
    let t = name.trim();
    if t.is_empty() {
        "bombora".into()
    } else {
        t.to_ascii_lowercase()
    }
}

pub fn fee_spec_to_codec_input(spec: &FeeRecipientSpec) -> FeeRecipientInput {
    match spec {
        FeeRecipientSpec::DefaultCoinbase => FeeRecipientInput::Omitted,
        FeeRecipientSpec::Disabled => FeeRecipientInput::DisabledNull,
        FeeRecipientSpec::Address(addr) => FeeRecipientInput::Explicit(format!("{addr:#x}")),
    }
}

/// Resolves `DefaultCoinbase` into the stream's canonical Builder address (`P0-04`).
pub fn resolve_effective_fee_recipient(
    stream_name: &str,
    spec: FeeRecipientSpec,
    snap_fee: Option<&str>,
) -> FeeRecipientSpec {
    match spec {
        FeeRecipientSpec::Disabled | FeeRecipientSpec::Address(_) => spec,
        FeeRecipientSpec::DefaultCoinbase => {
            if let Some(a) = snap_fee
                .and_then(parse_address_bytes)
                .map(Address::from)
                .filter(|a| !a.is_zero())
            {
                return FeeRecipientSpec::Address(a);
            }
            let key = normalize_stream_label(stream_name);
            let raw = if key == "bombora" {
                Some(DEFAULT_BOMBORA_FEE_RECIPIENT)
            } else if key == "titan" || key.starts_with("titan-") {
                Some(DEFAULT_TITAN_FEE_RECIPIENT)
            } else {
                None
            };
            raw.and_then(parse_address_bytes)
                .map(Address::from)
                .map_or(FeeRecipientSpec::DefaultCoinbase, FeeRecipientSpec::Address)
        }
    }
}

// ============================================================================
// Public Strongly-Typed Status, Projection & Observed-Address Types
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadSnapshot {
    pub head_number: u64,
    pub head_hash: String,
    pub head_hash_bytes: Option<[u8; 32]>,
    pub head_timestamp_sec: u64,
    pub graph_generation: u64,
    pub execution_epoch: u64,
    pub is_block_committed: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamConnectionStatus {
    pub stream_name: String,
    pub connected: bool,
    pub connection_epoch: u64,
    pub seq: u64,
    pub active_venues: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_block: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_slot: Option<u64>,
    pub reconnect_count: u64,
    pub ping_received_count: u64,
    pub pong_sent_count: u64,
    pub last_pong_latency_us: u64,
    pub max_pong_latency_us: u64,
    pub watchdog_trips: u64,
    pub coalesced_drops: u64,
    pub preempted_count: u64,
    pub stale_rejected_count: u64,
    pub emitted_count: u64,
    pub keepalive_renewals: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsFrameProjection {
    pub active_venue_count: usize,
    pub priced_addresses: Vec<String>,
    pub withdrawn_addresses: Vec<String>,
    pub target_block: Option<u64>,
    pub merged_state_diff: BTreeMap<String, BTreeMap<String, String>>,
    pub has_trusted_metadata: bool,
    pub earliest_expires_at_ms: u64,
}

impl WsFrameProjection {
    pub fn from_snapshot(s: &StreamFrameSnapshot) -> Self {
        Self {
            active_venue_count: s.active_venue_count,
            priced_addresses: s.priced_addresses.clone(),
            withdrawn_addresses: s.withdrawn_addresses.clone(),
            target_block: s.target_block,
            merged_state_diff: s.merged_state_diff.clone(),
            has_trusted_metadata: s.has_trusted_metadata,
            earliest_expires_at_ms: s.earliest_expires_at_ms.max(0.0) as u64,
        }
    }
}

/// 3-role observed address accumulator (`Priced`, `StateDiff`, `Withdrawn`) for `orderflow-journal`.
#[derive(Debug, Default)]
pub struct ObservedAddressAccumulator {
    first_seen: BTreeMap<(u64, String, ObservedAddressRole, String), u64>,
}

impl ObservedAddressAccumulator {
    pub fn record_snapshot(&mut self, snap: &StreamFrameSnapshot, received_at_ms: u64) {
        let Some(tb) = snap.target_block.filter(|&b| b >= 1) else {
            return;
        };
        let (stream, mut active) = (normalize_stream_label(&snap.stream_name), HashSet::new());
        for (role, list) in [
            (ObservedAddressRole::Priced, &snap.priced_addresses),
            (ObservedAddressRole::StateDiff, &snap.state_diff_addresses),
        ] {
            for a in list {
                let lower = a.to_ascii_lowercase();
                active.insert(lower.clone());
                self.first_seen
                    .entry((tb, stream.clone(), role, lower))
                    .and_modify(|c| *c = (*c).min(received_at_ms))
                    .or_insert(received_at_ms);
            }
        }
        for a in &snap.withdrawn_addresses {
            let lower = a.to_ascii_lowercase();
            if !active.contains(&lower) {
                self.first_seen
                    .entry((tb, stream.clone(), ObservedAddressRole::Withdrawn, lower))
                    .and_modify(|c| *c = (*c).min(received_at_ms))
                    .or_insert(received_at_ms);
            }
        }
    }

    pub fn drain_up_to(&mut self, max_tb: u64) -> Vec<ObservedAddressRecord> {
        let (mut out, mut keep) = (Vec::new(), BTreeMap::new());
        for (k, v) in std::mem::take(&mut self.first_seen) {
            if k.0 <= max_tb {
                out.push(ObservedAddressRecord {
                    target_block: k.0,
                    stream: k.1,
                    role: k.2,
                    address: k.3,
                    first_seen_at_ms: v,
                });
            } else {
                keep.insert(k, v);
            }
        }
        self.first_seen = keep;
        out
    }

    pub fn drain_all(&mut self) -> Vec<ObservedAddressRecord> {
        std::mem::take(&mut self.first_seen)
            .into_iter()
            .map(|(k, v)| ObservedAddressRecord {
                target_block: k.0,
                stream: k.1,
                role: k.2,
                address: k.3,
                first_seen_at_ms: v,
            })
            .collect()
    }
}

/// Outcome of ingesting one raw wire text frame or snapshot into [`StateStreamIngressSlot`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StateStreamIngestOutcome {
    NoChange,
    Keepalive {
        connection_epoch: u64,
        earliest_expires_at_ms: u64,
    },
    Queued {
        connection_epoch: u64,
        seq: u64,
        target_block: Option<u64>,
        coalesced_prior: bool,
        preempted_active: bool,
    },
    Withdrawn {
        connection_epoch: u64,
        seq: u64,
        cancelled_active: bool,
    },
    StaleRejected {
        reason: QuoteSnapshotRejectReason,
    },
}

#[derive(Default)]
struct SlotCounters {
    reconnects: u64,
    ping_received: u64,
    pong_sent: u64,
    last_pong_latency_us: u64,
    max_pong_latency_us: u64,
    watchdog_trips: u64,
    coalesced_drops: u64,
    preempted: u64,
    stale_rejected: u64,
    emitted: u64,
}

/// Pure-Rust per-stream State-Stream ingress state (decoupled from legacy hot-pipeline).
///
/// Combines:
/// - `StateStreamAccumulator` (lossless wire JSON codec + venue TTL + conflict quarantine)
/// - `QuoteVersionTracker` (`P0-02` / `P0-11` strict connection-epoch & monotonic seq guard)
/// - `EdgeOwnershipTracker` (`P0-06` / `P0-A3`)
/// - Single Latest-Wins pending `OrderflowEvent` slot + active `cancel_token` (`< 1 ms` preemption)
pub struct StateStreamIngressSlot {
    pub endpoint: StateStreamEndpointConfig,
    pub stream_key: String,
    pub scrubbed_url: String,
    pub secrets: Vec<String>,
    pub resolved_fee_recipient: FeeRecipientSpec,
    accumulator: StateStreamAccumulator,
    quote_versions: QuoteVersionTracker,
    version_sync_sink: Option<Arc<dyn QuoteVersionSyncSink>>,
    edge_ownership: EdgeOwnershipTracker,
    last_edge_owners: BTreeMap<String, BTreeSet<String>>,
    observed: ObservedAddressAccumulator,
    logical_epoch: u64,
    last_business_activity_ms: u64,
    latest_wins_pending: Option<OrderflowEvent>,
    active_cancel_token: Option<Arc<AtomicBool>>,
    counters: SlotCounters,
}

impl StateStreamIngressSlot {
    pub fn new(
        endpoint: StateStreamEndpointConfig,
        protected_addresses: &[String],
    ) -> Result<Self, String> {
        let stream_key = normalize_stream_label(&endpoint.stream_name);
        let scrubbed_url = scrub_ws_url(&endpoint.ws_url);
        let secrets = collect_endpoint_secrets(&endpoint);
        let resolved_fee_recipient =
            resolve_effective_fee_recipient(&stream_key, endpoint.fee_recipient_spec, None);
        let accumulator = StateStreamAccumulator::new(&SourceConfigInput {
            ws_url: Some(endpoint.ws_url.clone()),
            stream_name: Some(stream_key.clone()),
            venue_ttl_ms: Some(endpoint.venue_ttl_ms as f64),
            fee_recipient: fee_spec_to_codec_input(&resolved_fee_recipient),
            strict_wire_protocol: Some(endpoint.strict_wire_protocol),
            protected_addresses: protected_addresses.to_vec(),
        })
        .map_err(|e| format!("invalid stream endpoint {}: {e}", endpoint.stream_name))?;
        Ok(Self {
            endpoint,
            stream_key,
            scrubbed_url,
            secrets,
            resolved_fee_recipient,
            accumulator,
            quote_versions: QuoteVersionTracker::default(),
            version_sync_sink: None,
            edge_ownership: EdgeOwnershipTracker::default(),
            last_edge_owners: BTreeMap::new(),
            observed: ObservedAddressAccumulator::default(),
            logical_epoch: 0,
            last_business_activity_ms: 0,
            latest_wins_pending: None,
            active_cancel_token: None,
            counters: SlotCounters::default(),
        })
    }

    /// Attaches the authoritative [`QuoteVersionSyncSink`] updated synchronously on every
    /// connect, disconnect, reconnect epoch bump, quote update, and withdrawal (`P0-09`).
    pub fn with_version_sync_sink(mut self, sink: Arc<dyn QuoteVersionSyncSink>) -> Self {
        self.version_sync_sink = Some(sink);
        self
    }

    /// Replaces or clears the authoritative [`QuoteVersionSyncSink`] (`P0-09`).
    pub fn set_version_sync_sink(&mut self, sink: Option<Arc<dyn QuoteVersionSyncSink>>) {
        self.version_sync_sink = sink;
    }

    fn build_quote_version_sync_snapshot(
        &self,
        prev_active_venues: &BTreeSet<String>,
        active_venue_count: usize,
    ) -> QuoteVersionSyncSnapshot {
        let venue_versions = self.quote_versions.active_venue_versions_map();
        let shared_state_versions: BTreeMap<String, u64> = self
            .quote_versions
            .active_shared_versions_map()
            .into_iter()
            .map(|(addr, ver)| (format!("{addr:#x}"), ver))
            .collect();
        let withdrawn_venues: Vec<String> = prev_active_venues
            .iter()
            .filter(|vk| !venue_versions.contains_key(vk.as_str()))
            .cloned()
            .collect();
        QuoteVersionSyncSnapshot {
            venue_versions,
            shared_state_versions,
            withdrawn_venues,
            active_venue_count,
        }
    }

    pub fn on_connect(&mut self, now_ms: u64) -> u64 {
        if !self.accumulator.is_connected() {
            self.logical_epoch = self.logical_epoch.saturating_add(1);
            if self.logical_epoch > 1 {
                self.accumulator.stop();
                self.counters.reconnects += 1;
            }
            self.accumulator.start();
            self.accumulator.on_ws_open();
        }
        let ep = self.logical_epoch.max(1);
        self.quote_versions.on_connect(ep);
        if let Some(ref sink) = self.version_sync_sink {
            sink.on_stream_connected(&self.stream_key, ep);
        }
        self.last_business_activity_ms = now_ms;
        ep
    }

    pub fn on_disconnect(&mut self, now_ms: u64) -> u64 {
        let ep = self.logical_epoch.max(1);
        if let Some(mut empty) = self.accumulator.on_ws_close(now_ms as f64) {
            empty.connection_epoch = ep;
            self.observed.record_snapshot(&empty, now_ms);
        }
        // P0-11: advance tracker epoch on disconnect so late frames from old epoch fail closed!
        let next_ep = ep.saturating_add(1);
        self.quote_versions.on_disconnect(next_ep);
        if let Some(ref sink) = self.version_sync_sink {
            sink.on_stream_disconnected(&self.stream_key, next_ep);
        }
        self.edge_ownership.clear();
        self.last_edge_owners.clear();
        if let Some(pending) = self.latest_wins_pending.take() {
            pending.cancel_token.store(true, Ordering::Release);
        }
        if let Some(active) = self.active_cancel_token.take() {
            active.store(true, Ordering::Release);
        }
        ep
    }

    pub fn set_execution_context(
        &mut self,
        head_number: u64,
        head_hash: B256,
        graph_generation: u64,
        execution_epoch: u64,
        now_ms: u64,
    ) -> Vec<ObservedAddressRecord> {
        self.quote_versions
            .set_execution_context(head_hash, graph_generation, execution_epoch);
        if let Some(ref sink) = self.version_sync_sink {
            sink.on_execution_context(
                &self.stream_key,
                head_number,
                head_hash,
                graph_generation,
                execution_epoch,
            );
        }
        self.last_edge_owners.clear();
        if let Some(mut empty) = self
            .accumulator
            .on_canonical_head_advanced(head_number as f64, now_ms as f64)
        {
            empty.connection_epoch = self.logical_epoch.max(1);
            self.observed.record_snapshot(&empty, now_ms);
            let prev_venues: BTreeSet<String> = self
                .quote_versions
                .active_venue_versions_map()
                .into_keys()
                .collect();
            if self.quote_versions.apply_snapshot(&empty).is_ok() {
                let sync_snap =
                    self.build_quote_version_sync_snapshot(&prev_venues, empty.active_venue_count);
                if let Some(ref sink) = self.version_sync_sink {
                    sink.on_frame_quote_versions(
                        &self.stream_key,
                        empty.connection_epoch,
                        empty.seq,
                        &empty,
                        &sync_snap,
                    );
                }
            }
        }
        if let Some(ref pending) = self.latest_wins_pending {
            if pending
                .target_block
                .is_some_and(|tb| tb <= head_number)
            {
                if let Some(stale) = self.latest_wins_pending.take() {
                    stale.cancel_token.store(true, Ordering::Release);
                }
            }
        }
        if let Some(active) = self.active_cancel_token.take() {
            active.store(true, Ordering::Release);
        }
        self.observed.drain_up_to(head_number)
    }

    /// Cancels all active/pending work and returns all accumulated 3-role observed addresses.
    pub fn stop_and_drain_observed(&mut self) -> Vec<ObservedAddressRecord> {
        let ep = self.logical_epoch.max(1);
        let next_ep = ep.saturating_add(1);
        self.accumulator.stop();
        self.quote_versions.on_disconnect(next_ep);
        if let Some(ref sink) = self.version_sync_sink {
            sink.on_stream_disconnected(&self.stream_key, next_ep);
        }
        if let Some(pending) = self.latest_wins_pending.take() {
            pending.cancel_token.store(true, Ordering::Release);
        }
        if let Some(active) = self.active_cancel_token.take() {
            active.store(true, Ordering::Release);
        }
        self.observed.drain_all()
    }

    pub fn record_ping_pong(&mut self, latency_us: u64) {
        self.counters.ping_received += 1;
        self.counters.pong_sent += 1;
        self.counters.last_pong_latency_us = latency_us;
        if latency_us > self.counters.max_pong_latency_us {
            self.counters.max_pong_latency_us = latency_us;
        }
    }

    pub fn record_ping_only(&mut self) {
        self.counters.ping_received += 1;
    }

    pub fn record_watchdog_trip(&mut self) {
        self.counters.watchdog_trips += 1;
    }

    pub fn last_business_activity_ms(&self) -> u64 {
        self.last_business_activity_ms
    }

    pub fn quote_versions(&self) -> &QuoteVersionTracker {
        &self.quote_versions
    }

    pub fn has_pending_event(&self) -> bool {
        self.latest_wins_pending.is_some()
    }

    pub fn pending_seq(&self) -> Option<u64> {
        self.latest_wins_pending.as_ref().map(|ev| ev.seq)
    }

    pub fn ingest_raw_text(&mut self, raw_json: &str, now_ms: u64) -> StateStreamIngestOutcome {
        if self.logical_epoch == 0 {
            self.on_connect(now_ms);
        }
        self.last_business_activity_ms = now_ms;
        let ep = self.logical_epoch.max(1);
        match self.accumulator.ingest_raw_text(raw_json, now_ms as f64) {
            IngestResult::NoChange => StateStreamIngestOutcome::NoChange,
            IngestResult::Keepalive(mut ka) => {
                ka.connection_epoch = ep;
                if self.quote_versions.apply_keepalive(&ka) {
                    if let Some(ref sink) = self.version_sync_sink {
                        sink.on_stream_keepalive(&self.stream_key, ep, &ka);
                    }
                }
                StateStreamIngestOutcome::Keepalive {
                    connection_epoch: ep,
                    earliest_expires_at_ms: ka.earliest_expires_at_ms.max(0.0) as u64,
                }
            }
            IngestResult::Snapshot(mut snap) => {
                snap.connection_epoch = ep;
                self.apply_snapshot_checked(snap, now_ms, None)
            }
        }
    }

    /// Strict `P0-11` validated snapshot application + synchronous `P0-09` authoritative sync:
    /// Calls `QuoteVersionTracker::apply_snapshot(&snap)` FIRST; any rejection
    /// (`StreamDisconnected`, `StaleConnectionEpoch`, `StaleSnapshotSeq`) returns immediately
    /// with ZERO mutations to pending events, active `cancel_token`, edge ownership, observed
    /// addresses, or `version_sync_sink`!
    /// On acceptance, synchronously notifies `version_sync_sink` BEFORE queuing/emitting the frame!
    pub fn apply_snapshot_checked(
        &mut self,
        snap: StreamFrameSnapshot,
        now_ms: u64,
        edge_map: Option<&HashMap<String, Vec<String>>>,
    ) -> StateStreamIngestOutcome {
        let prev_venues: BTreeSet<String> = self
            .quote_versions
            .active_venue_versions_map()
            .into_keys()
            .collect();
        if let Err(reason) = self.quote_versions.apply_snapshot(&snap) {
            self.counters.stale_rejected += 1;
            return StateStreamIngestOutcome::StaleRejected { reason };
        }
        let sync_snap = self.build_quote_version_sync_snapshot(&prev_venues, snap.active_venue_count);
        if let Some(ref sink) = self.version_sync_sink {
            sink.on_frame_quote_versions(
                &self.stream_key,
                snap.connection_epoch,
                snap.seq,
                &snap,
                &sync_snap,
            );
        }

        self.observed.record_snapshot(&snap, now_ms);
        if snap.active_venue_count > 0 {
            if let Some(em) = edge_map {
                let own = self.edge_ownership.assign_frame_owners(&snap, |a| {
                    em.get(&a.to_ascii_lowercase()).cloned().unwrap_or_default()
                });
                self.last_edge_owners = own.venue_keys_by_edge;
            }
        } else {
            self.last_edge_owners.clear();
            let mut cancelled_active = false;
            if let Some(pending) = self.latest_wins_pending.take() {
                pending.cancel_token.store(true, Ordering::Release);
            }
            if let Some(active) = self.active_cancel_token.take() {
                if !active.swap(true, Ordering::AcqRel) {
                    self.counters.preempted += 1;
                    cancelled_active = true;
                }
            }
            return StateStreamIngestOutcome::Withdrawn {
                connection_epoch: snap.connection_epoch,
                seq: snap.seq,
                cancelled_active,
            };
        }

        let seq = snap.seq;
        let connection_epoch = snap.connection_epoch;
        let target_block = snap.target_block;

        // Preempt any active in-flight frame in < 1 ms via atomic Release store!
        let mut preempted_active = false;
        if let Some(ref active) = self.active_cancel_token {
            if !active.swap(true, Ordering::AcqRel) {
                self.counters.preempted += 1;
                preempted_active = true;
            }
        }

        let event = OrderflowEvent {
            stream_kind: OrderflowStreamKind::StateStream,
            stream_name: self.stream_key.clone(),
            tier: HotPoolTier::HighPriority,
            connection_epoch,
            seq,
            target_block,
            received_at_ms: now_ms,
            payload: OrderflowPayload::StateStream(Box::new(snap)),
            cancel_token: Arc::new(AtomicBool::new(false)),
        };

        // Latest-Wins coalescing: replace any unconsumed pending frame and cancel its token.
        let coalesced_prior = if let Some(old) = self.latest_wins_pending.replace(event) {
            old.cancel_token.store(true, Ordering::Release);
            self.counters.coalesced_drops += 1;
            true
        } else {
            false
        };

        StateStreamIngestOutcome::Queued {
            connection_epoch,
            seq,
            target_block,
            coalesced_prior,
            preempted_active,
        }
    }

    /// Pops the latest-wins event for dispatch and arms its `cancel_token` as the active
    /// in-flight token so the next arriving frame preempts it in `< 1 ms`.
    pub fn pop_latest_event(&mut self) -> Option<OrderflowEvent> {
        let ev = self.latest_wins_pending.take()?;
        self.active_cancel_token = Some(Arc::clone(&ev.cancel_token));
        self.counters.emitted += 1;
        Some(ev)
    }

    /// `< 1 us` read-only quote dependency validation against this slot's authoritative `QuoteVersionTracker`.
    pub fn validate_quote_dependencies(
        &self,
        req: &QuoteDependencyCheckRequest,
        now_ms: u64,
        require_trusted_metadata: bool,
    ) -> QuoteDependencyCheckResult {
        if req.frame_deadline_ms > 0 && now_ms >= req.frame_deadline_ms {
            return QuoteDependencyCheckResult::invalid(
                "frame_deadline_expired",
                Vec::new(),
                Vec::new(),
            );
        }
        if req.quote_expiry_ms > 0 && now_ms >= req.quote_expiry_ms {
            return QuoteDependencyCheckResult::invalid("quote_expired", Vec::new(), Vec::new());
        }
        let (mut deps, mut stale_v, mut stale_s) =
            (QuoteDependencySet::default(), Vec::new(), Vec::new());
        for (vk, ev) in &req.pinned_venue_versions {
            deps.pinned_venue_versions.insert(vk.clone(), *ev);
            if self.quote_versions.venue_version(vk) != Some(*ev) {
                stale_v.push(vk.clone());
            }
        }
        for (a, ev) in &req.shared_state_versions {
            match parse_address_bytes(a) {
                Some(ab) => {
                    let addr = Address::from(ab);
                    let cur_ver = self.quote_versions.shared_state_version_or_sentinel(addr);
                    deps.shared_state_versions.insert(addr, *ev);
                    if cur_ver != *ev {
                        stale_s.push(a.to_ascii_lowercase());
                    }
                }
                None => stale_s.push(a.to_ascii_lowercase()),
            }
        }
        let check = QuoteDependencyValidationRequest {
            connection_epoch: req.connection_epoch,
            execution_epoch: self.quote_versions.execution_epoch(),
            head_hash: parse_word_bytes(&req.head_hash).map(B256::from),
            graph_generation: Some(req.graph_generation),
            target_block: Some(req.target_block),
            target_slot: None,
            deadline_ms: (req.frame_deadline_ms > 0).then_some(req.frame_deadline_ms),
            quote_expiry_ms: (req.quote_expiry_ms > 0).then_some(req.quote_expiry_ms),
            require_trusted_metadata,
            deps,
        };
        match self.quote_versions.validate_quote_dependencies(&check, now_ms) {
            Ok(()) if stale_v.is_empty() && stale_s.is_empty() => QuoteDependencyCheckResult::ok(),
            Ok(()) => {
                QuoteDependencyCheckResult::invalid("shared_state_version_changed", stale_v, stale_s)
            }
            Err(r) => QuoteDependencyCheckResult::invalid(
                match r {
                    QuoteDependencyInvalidReason::StreamDisconnected => "stream_disconnected",
                    QuoteDependencyInvalidReason::StaleConnectionEpoch => "stale_connection_epoch",
                    QuoteDependencyInvalidReason::StaleExecutionEpoch => "stale_execution_epoch",
                    QuoteDependencyInvalidReason::StaleHeadHash => "stale_head_hash",
                    QuoteDependencyInvalidReason::StaleGraphGeneration => "stale_graph_generation",
                    QuoteDependencyInvalidReason::StaleTargetBlock => "stale_target_block",
                    QuoteDependencyInvalidReason::StaleTargetSlot => "stale_target_slot",
                    QuoteDependencyInvalidReason::DeadlineExpired => "frame_deadline_expired",
                    QuoteDependencyInvalidReason::QuoteExpired => "quote_expired",
                    QuoteDependencyInvalidReason::VenueWithdrawn => "venue_withdrawn",
                    QuoteDependencyInvalidReason::VenueVersionChanged => "venue_version_changed",
                    QuoteDependencyInvalidReason::UntrustedMetadata => "untrusted_metadata",
                    QuoteDependencyInvalidReason::SharedStateFirstWriteMutation => {
                        "shared_state_version_changed"
                    }
                    QuoteDependencyInvalidReason::SharedStateWithdrawn => "shared_state_withdrawn",
                    QuoteDependencyInvalidReason::SharedStateVersionChanged => {
                        "shared_state_version_changed"
                    }
                },
                stale_v,
                stale_s,
            ),
        }
    }

    pub fn resolve_venue_keys_for_edges(&self, edge_ids: &[String]) -> Vec<String> {
        let mut out = BTreeSet::new();
        for eid in edge_ids {
            if let Some(vks) = self.last_edge_owners.get(eid) {
                out.extend(vks.iter().cloned());
            }
        }
        out.into_iter().collect()
    }

    pub fn connection_status(&self) -> StreamConnectionStatus {
        let m = self.accumulator.metrics();
        StreamConnectionStatus {
            stream_name: self.endpoint.stream_name.clone(),
            connected: m.connected,
            connection_epoch: self.logical_epoch,
            seq: self
                .accumulator
                .latest_snapshot()
                .map_or(m.snapshots_emitted, |s| s.seq),
            active_venues: m.active_venues,
            target_block: m.target_block,
            target_slot: m.target_slot,
            reconnect_count: self.counters.reconnects.max(m.reconnect_count),
            ping_received_count: self.counters.ping_received,
            pong_sent_count: self.counters.pong_sent,
            last_pong_latency_us: self.counters.last_pong_latency_us,
            max_pong_latency_us: self.counters.max_pong_latency_us,
            watchdog_trips: self.counters.watchdog_trips,
            coalesced_drops: self.counters.coalesced_drops,
            preempted_count: self.counters.preempted,
            stale_rejected_count: self.counters.stale_rejected,
            emitted_count: self.counters.emitted,
            keepalive_renewals: m.keepalive_frames_renewed,
        }
    }
}

// ============================================================================
// Pure Non-Blocking Tokio WebSocket Loop (R-16, R-26, P0-A1, P0-A2)
// ============================================================================

/// Transport parameters shared across pure Tokio WebSocket stream loops.
#[derive(Clone)]
pub struct WsTransportOptions {
    pub reconnect_base_ms: u64,
    pub reconnect_max_ms: u64,
    pub handshake_timeout_ms: u64,
    pub watchdog_timeout_ms: u64,
    pub custom_tls_ca_pem: Option<String>,
    /// Optional authoritative quote-version sync sink wired into the slot before WS connect (`P0-09`).
    pub version_sync_sink: Option<Arc<dyn QuoteVersionSyncSink>>,
    /// Optional non-blocking raw-wire `InputJournal` writer tapped BEFORE decoding.
    pub input_journal: Option<Arc<AsyncInputJournalWriter>>,
}

impl std::fmt::Debug for WsTransportOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WsTransportOptions")
            .field("reconnect_base_ms", &self.reconnect_base_ms)
            .field("reconnect_max_ms", &self.reconnect_max_ms)
            .field("handshake_timeout_ms", &self.handshake_timeout_ms)
            .field("watchdog_timeout_ms", &self.watchdog_timeout_ms)
            .field("has_custom_tls_ca_pem", &self.custom_tls_ca_pem.is_some())
            .field("has_version_sync_sink", &self.version_sync_sink.is_some())
            .field("has_input_journal", &self.input_journal.is_some())
            .finish()
    }
}

impl Default for WsTransportOptions {
    fn default() -> Self {
        Self {
            reconnect_base_ms: DEFAULT_RECONNECT_BASE_MS,
            reconnect_max_ms: DEFAULT_RECONNECT_MAX_MS,
            handshake_timeout_ms: DEFAULT_HANDSHAKE_TIMEOUT_MS,
            watchdog_timeout_ms: 0,
            custom_tls_ca_pem: None,
            version_sync_sink: None,
            input_journal: None,
        }
    }
}

impl WsTransportOptions {
    pub fn with_version_sync_sink(mut self, sink: Arc<dyn QuoteVersionSyncSink>) -> Self {
        self.version_sync_sink = Some(sink);
        self
    }

    pub fn with_input_journal(mut self, writer: Arc<AsyncInputJournalWriter>) -> Self {
        self.input_journal = Some(writer);
        self
    }
}

pub(crate) async fn wait_or_shutdown(rx: &mut watch::Receiver<bool>, delay_ms: u64) -> bool {
    if *rx.borrow() {
        return true;
    }
    tokio::select! {
        biased;
        res = rx.changed() => res.is_err() || *rx.borrow(),
        _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => *rx.borrow(),
    }
}

/// Pure non-blocking Tokio WebSocket client task for one State-Stream endpoint.
///
/// - Connects over TLS `wss://` (or `ws://` for local test mocks) using `rustls` + `ring`.
/// - Answers RFC 6455 `Message::Ping` with immediate `Pong` + `flush()` (`< 5 ms` under load),
///   NEVER resetting `last_business_activity_ms` (`R-16`).
/// - Parses incoming text/binary frames into `StateStreamIngressSlot` (microseconds, zero sync
///   CPU/MDBX blocking — `R-26`), applies `P0-11` strict `QuoteVersionTracker` checks, Latest-Wins
///   coalescing, and `< 1 ms` `cancel_token` preemption, then notifies `event_notify`.
pub async fn run_state_stream_ws_loop(
    slot_arc: Arc<RwLock<StateStreamIngressSlot>>,
    clock: Arc<dyn RuntimeClock>,
    event_notify: Arc<Notify>,
    stopped: Arc<AtomicBool>,
    opts: WsTransportOptions,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let base_backoff = opts.reconnect_base_ms.max(20);
    let max_backoff = opts.reconnect_max_ms.max(base_backoff);
    let handshake_ms = if opts.handshake_timeout_ms == 0 {
        DEFAULT_HANDSHAKE_TIMEOUT_MS
    } else {
        opts.handshake_timeout_ms
    };
    let watchdog_ms = opts.watchdog_timeout_ms;
    let input_journal = opts.input_journal.clone();
    let stream_key = read_ok(&slot_arc).stream_key.clone();
    if let Some(ref sink) = opts.version_sync_sink {
        write_ok(&slot_arc).set_version_sync_sink(Some(Arc::clone(sink)));
    }
    let mut backoff_ms = base_backoff;

    while !*shutdown_rx.borrow() && !stopped.load(Ordering::Acquire) {
        let (ws_url, headers, secrets) = {
            let s = read_ok(&slot_arc);
            (
                s.endpoint.ws_url.clone(),
                s.endpoint.ws_headers.clone(),
                s.secrets.clone(),
            )
        };

        let connect_outcome = async {
            let mut req = ws_url.as_str().into_client_request().map_err(|e| {
                format!(
                    "ws_request_build_failed:{}",
                    scrub_error_message(&e.to_string(), &secrets)
                )
            })?;
            for (hk, hv) in &headers {
                if let (Ok(n), Ok(v)) = (
                    HeaderName::from_bytes(hk.as_bytes()),
                    HeaderValue::from_str(hv),
                ) {
                    req.headers_mut().insert(n, v);
                }
            }
            let connector = build_tls_connector(opts.custom_tls_ca_pem.as_deref()).map_err(|e| {
                format!("tls_config_failed:{}", scrub_error_message(&e, &secrets))
            })?;
            match tokio::time::timeout(
                Duration::from_millis(handshake_ms),
                connect_async_tls_with_config(req, None, true, connector),
            )
            .await
            {
                Ok(Ok((ws, _))) => Ok(ws),
                Ok(Err(e)) => Err(format!(
                    "ws_handshake_error:{}",
                    scrub_error_message(&e.to_string(), &secrets)
                )),
                Err(_) => Err("ws_handshake_timeout".to_string()),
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
            res = connect_outcome => match res {
                Ok(ws) => ws,
                Err(_) => {
                    let now_ms = clock.now_unix_ms();
                    if let Some(ref j) = input_journal {
                        let _ = j.record_now(
                            now_ms,
                            InputJournalSource::StateStream(stream_key.clone()),
                            InputJournalRecordKind::Disconnect,
                            Vec::new(),
                        );
                    }
                    write_ok(&slot_arc).on_disconnect(now_ms);
                    if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
                        return;
                    }
                    backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff);
                    continue;
                }
            }
        };

        backoff_ms = base_backoff;
        {
            let now_ms = clock.now_unix_ms();
            if let Some(ref j) = input_journal {
                let _ = j.record_now(
                    now_ms,
                    InputJournalSource::StateStream(stream_key.clone()),
                    InputJournalRecordKind::Connect,
                    Vec::new(),
                );
            }
            write_ok(&slot_arc).on_connect(now_ms);
        }

        let (mut write, mut read) = ws_stream.split();
        let tick_ms = if watchdog_ms > 0 {
            (watchdog_ms / 4).clamp(10, 250)
        } else {
            1_000
        };
        let mut wd_interval = tokio::time::interval(Duration::from_millis(tick_ms));
        wd_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        wd_interval.tick().await;

        loop {
            tokio::select! {
                biased;
                res = shutdown_rx.changed() => {
                    if res.is_err() || *shutdown_rx.borrow() {
                        let _ = write.send(Message::Close(None)).await;
                        let _ = write.flush().await;
                        return;
                    }
                }
                msg = read.next() => match msg {
                    Some(Ok(Message::Ping(payload))) => {
                        // R-16 / R-26: Flush Pong immediately (< 5 ms) and NEVER reset business watchdog!
                        let t0 = Instant::now();
                        if write.send(Message::Pong(payload)).await.is_err()
                            || write.flush().await.is_err()
                        {
                            write_ok(&slot_arc).record_ping_only();
                            break;
                        }
                        let us = u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX);
                        write_ok(&slot_arc).record_ping_pong(us);
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {}
                    Some(Ok(Message::Text(txt))) => {
                        let now_ms = clock.now_unix_ms();
                        if let Some(ref j) = input_journal {
                            let _ = j.record_now(
                                now_ms,
                                InputJournalSource::StateStream(stream_key.clone()),
                                InputJournalRecordKind::WsText,
                                txt.as_bytes().to_vec(),
                            );
                        }
                        let outcome = write_ok(&slot_arc).ingest_raw_text(txt.as_str(), now_ms);
                        if matches!(outcome, StateStreamIngestOutcome::Queued { .. }) {
                            event_notify.notify_one();
                        }
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        let now_ms = clock.now_unix_ms();
                        if let Some(ref j) = input_journal {
                            let _ = j.record_now(
                                now_ms,
                                InputJournalSource::StateStream(stream_key.clone()),
                                InputJournalRecordKind::WsBinary,
                                bin.as_ref().to_vec(),
                            );
                        }
                        if let Ok(txt) = std::str::from_utf8(bin.as_ref()) {
                            let outcome = write_ok(&slot_arc).ingest_raw_text(txt, now_ms);
                            if matches!(outcome, StateStreamIngestOutcome::Queued { .. }) {
                                event_notify.notify_one();
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                },
                _ = async {
                    if watchdog_ms > 0 {
                        wd_interval.tick().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    let last_ms = read_ok(&slot_arc).last_business_activity_ms();
                    if clock.now_unix_ms().saturating_sub(last_ms) >= watchdog_ms {
                        write_ok(&slot_arc).record_watchdog_trip();
                        let _ = write.send(Message::Close(None)).await;
                        let _ = write.flush().await;
                        break;
                    }
                }
            }
        }

        let now_ms = clock.now_unix_ms();
        if let Some(ref j) = input_journal {
            let _ = j.record_now(
                now_ms,
                InputJournalSource::StateStream(stream_key.clone()),
                InputJournalRecordKind::Disconnect,
                Vec::new(),
            );
        }
        write_ok(&slot_arc).on_disconnect(now_ms);
        if *shutdown_rx.borrow() || stopped.load(Ordering::Acquire) {
            return;
        }
        if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await {
            return;
        }
        backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff);
    }
}

// ============================================================================
// Pure-Codec Offline `SSFB` Binary Replay Helper (Pure `state_stream_codec`)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SsfbReplaySummary {
    pub stream_name: String,
    pub replayed_frames: u64,
    pub keepalives: u64,
    pub frames: Vec<Option<WsFrameProjection>>,
    pub renewals: Vec<u64>,
    pub stale: u64,
    pub conflicts: u64,
}

/// Pure-codec replay of an `SSFB` binary block-frames buffer via `state_stream_codec`.
pub fn replay_block_frames_bin(payload: &[u8]) -> Result<SsfbReplaySummary, String> {
    let decoded = journal_core::decode_binary_block_frames_payload(payload)?;
    let stream_key = normalize_stream_label(&decoded.stream_name);
    let ttl_ms = decoded
        .venue_ttl_ms
        .filter(|&v| v > 0)
        .unwrap_or(crate::state_stream_codec::DEFAULT_STATE_STREAM_VENUE_TTL_MS);
    let mut acc = StateStreamAccumulator::new(&SourceConfigInput {
        ws_url: Some(format!("wss://{stream_key}.local/ws")),
        stream_name: Some(stream_key.clone()),
        venue_ttl_ms: Some(ttl_ms as f64),
        fee_recipient: FeeRecipientInput::Omitted,
        strict_wire_protocol: Some(decoded.strict_wire_protocol),
        protected_addresses: Vec::new(),
    })
    .map_err(|e| format!("invalid ssfb stream config: {e}"))?;
    acc.start();
    acc.on_ws_open();

    let mut frames_proj = Vec::with_capacity(decoded.events.len());
    let mut renewals = Vec::new();
    let mut keepalives = 0u64;
    for (ts_ms, raw_json) in &decoded.events {
        match acc.ingest_raw_text(raw_json, *ts_ms as f64) {
            IngestResult::Snapshot(snap) => {
                frames_proj.push(Some(WsFrameProjection::from_snapshot(&snap)));
            }
            IngestResult::Keepalive(ka) => {
                keepalives += 1;
                renewals.push(ka.earliest_expires_at_ms.max(0.0) as u64);
                frames_proj.push(None);
            }
            IngestResult::NoChange => {
                frames_proj.push(None);
            }
        }
    }
    let m = acc.metrics();
    Ok(SsfbReplaySummary {
        stream_name: stream_key,
        replayed_frames: decoded.events.len() as u64,
        keepalives,
        frames: frames_proj,
        renewals,
        stale: m.stale_venues_dropped + m.out_of_order_venues_dropped,
        conflicts: m.slot_conflicts_quarantined,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use mev_contracts::{SystemClock, VirtualClock};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::AtomicU64;
    use std::thread;

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempDir {
        path: PathBuf,
    }
    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "mev-ws-pure-{tag}-{}-{}",
                std::process::id(),
                TEST_SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = std::fs::remove_dir_all(&path);
            let _ = std::fs::create_dir_all(&path);
            Self { path }
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn make_venue_frame(bn: u64, ts: u64, qa: &str, mk: &str, oracle: &str, val: &str) -> String {
        format!(
            "{{\"venues\":[{{\"maker\":\"{mk}\",\"quoteAddress\":\"{qa}\",\"blockNumber\":{bn},\"timestamp\":{ts},\"pricedAddresses\":[\"{qa}\"],\"stateOverride\":{{\"{oracle}\":{{\"stateDiff\":{{\"0x01\":\"{val}\"}}}}}}}}]}}"
        )
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[allow(deprecated)]
    async fn p0_a1_a2_self_signed_tls_wss_ping_pong_under_5ms_and_watchdog() {
        ensure_rustls_crypto_provider();
        let td = TempDir::new("tls-wss");
        let (ca_c, ca_k, s_c, s_k, csr, ext) = (
            td.path.join("ca.pem"),
            td.path.join("ca.k"),
            td.path.join("s.pem"),
            td.path.join("s.k"),
            td.path.join("s.csr"),
            td.path.join("ext.cnf"),
        );
        let _ = std::fs::write(
            &ext,
            "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n",
        );
        let run_tool = |args: &[&str]| {
            Command::new("openssl")
                .args(args)
                .output()
                .is_ok_and(|o| o.status.success())
        };
        assert!(run_tool(&[
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-keyout",
            &ca_k.to_string_lossy(),
            "-out",
            &ca_c.to_string_lossy(),
            "-days",
            "1",
            "-nodes",
            "-subj",
            "/CN=TestCA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-addext",
            "keyUsage=critical,keyCertSign",
        ]));
        assert!(run_tool(&[
            "req",
            "-new",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:prime256v1",
            "-keyout",
            &s_k.to_string_lossy(),
            "-out",
            &csr.to_string_lossy(),
            "-nodes",
            "-subj",
            "/CN=127.0.0.1",
        ]));
        assert!(run_tool(&[
            "x509",
            "-req",
            "-in",
            &csr.to_string_lossy(),
            "-CA",
            &ca_c.to_string_lossy(),
            "-CAkey",
            &ca_k.to_string_lossy(),
            "-CAcreateserial",
            "-out",
            &s_c.to_string_lossy(),
            "-days",
            "1",
            "-extfile",
            &ext.to_string_lossy(),
        ]));
        let ca_pem = read_text_file_bounded(&ca_c, 65_536).expect("ca pem");
        let srv_pem = read_text_file_bounded(&s_c, 65_536).expect("srv pem");
        let key_pem = read_text_file_bounded(&s_k, 65_536).expect("key pem");
        let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(srv_pem.as_bytes())
            .filter_map(Result::ok)
            .collect();
        let pkey = rustls::pki_types::PrivateKeyDer::from_pem_slice(key_pem.as_bytes())
            .expect("private key");
        let scfg = Arc::new(
            rustls::ServerConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .expect("tls versions")
            .with_no_client_auth()
            .with_single_cert(certs, pkey)
            .expect("server cert"),
        );

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind tls listener");
        let addr = listener.local_addr().expect("local addr");
        let pong_rtt_us = Arc::new(AtomicU64::new(u64::MAX));
        let pong_ok = Arc::new(AtomicBool::new(false));
        let pong_srv = Arc::clone(&pong_ok);
        let rtt_srv = Arc::clone(&pong_rtt_us);
        let srv = thread::spawn(move || {
            for idx in 0..2 {
                if let Ok((tcp, _)) = listener.accept() {
                    let _ = tcp.set_nodelay(true);
                    let _ = tcp.set_read_timeout(Some(Duration::from_secs(5)));
                    let _ = tcp.set_write_timeout(Some(Duration::from_secs(5)));
                    if let Ok(conn) = rustls::ServerConnection::new(Arc::clone(&scfg)) {
                        if let Ok(mut ws) =
                            tokio_tungstenite::tungstenite::accept(rustls::StreamOwned::new(
                                conn, tcp,
                            ))
                        {
                            let ping = vec![0xde, 0xad, 0xbe, 0xef];
                            let t0 = Instant::now();
                            let _ = ws.send(Message::Ping(ping.clone().into()));
                            let _ = ws.flush();
                            if let Ok(Message::Pong(resp)) = ws.read() {
                                if resp.as_ref() == ping.as_slice() {
                                    rtt_srv.store(
                                        u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX),
                                        Ordering::Release,
                                    );
                                    pong_srv.store(true, Ordering::Release);
                                }
                            }
                            thread::sleep(Duration::from_millis(if idx == 0 { 400 } else { 220 }));
                            let _ = ws.close(None);
                        }
                    }
                }
            }
        });

        let ws_url = format!("wss://127.0.0.1:{}/ws?token=DO_NOT_LEAK_TOKEN", addr.port());
        assert_eq!(scrub_ws_url(&ws_url), format!("wss://127.0.0.1:{}", addr.port()));
        let ep = StateStreamEndpointConfig {
            stream_name: "bombora".into(),
            ws_url,
            ws_headers: BTreeMap::from([(
                "Authorization".into(),
                "Bearer SECRET_HEADER_12345".into(),
            )]),
            fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
            venue_ttl_ms: 1_500,
            strict_wire_protocol: false,
        };

        // Connection 1: watchdog = 160ms MUST trip even though server sent RFC 6455 Ping!
        let slot1 = Arc::new(RwLock::new(
            StateStreamIngressSlot::new(ep.clone(), &[]).expect("slot1"),
        ));
        let (sd1_tx, sd1_rx) = watch::channel(false);
        let stopped1 = Arc::new(AtomicBool::new(false));
        let notify1 = Arc::new(Notify::new());
        let h1 = tokio::spawn(run_state_stream_ws_loop(
            Arc::clone(&slot1),
            Arc::new(SystemClock),
            notify1,
            Arc::clone(&stopped1),
            WsTransportOptions {
                reconnect_base_ms: 50,
                reconnect_max_ms: 200,
                handshake_timeout_ms: 5_000,
                watchdog_timeout_ms: 160,
                custom_tls_ca_pem: Some(ca_pem.clone()),
                ..WsTransportOptions::default()
            },
            sd1_rx,
        ));
        let dl = Instant::now() + Duration::from_secs(4);
        while Instant::now() < dl {
            let st = read_ok(&slot1).connection_status();
            if pong_ok.load(Ordering::Acquire) && st.pong_sent_count >= 1 && st.watchdog_trips >= 1
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        stopped1.store(true, Ordering::Release);
        let _ = sd1_tx.send(true);
        let _ = h1.await;
        let st1 = read_ok(&slot1).connection_status();
        assert!(pong_ok.load(Ordering::Acquire));
        assert!(st1.ping_received_count >= 1 && st1.pong_sent_count >= 1);
        assert!(st1.watchdog_trips >= 1, "watchdog must trip on ping-only silence");
        assert!(
            pong_rtt_us.load(Ordering::Acquire) < 5_000,
            "TLS wss Ping->Pong RTT exceeded 5 ms: {} us",
            pong_rtt_us.load(Ordering::Acquire)
        );

        // Connection 2: watchdog_timeout_ms == 0 disables watchdog!
        let slot2 = Arc::new(RwLock::new(
            StateStreamIngressSlot::new(ep, &[]).expect("slot2"),
        ));
        let (sd2_tx, sd2_rx) = watch::channel(false);
        let stopped2 = Arc::new(AtomicBool::new(false));
        let notify2 = Arc::new(Notify::new());
        let h2 = tokio::spawn(run_state_stream_ws_loop(
            Arc::clone(&slot2),
            Arc::new(SystemClock),
            notify2,
            Arc::clone(&stopped2),
            WsTransportOptions {
                reconnect_base_ms: 50,
                reconnect_max_ms: 200,
                handshake_timeout_ms: 5_000,
                watchdog_timeout_ms: 0,
                custom_tls_ca_pem: Some(ca_pem),
                ..WsTransportOptions::default()
            },
            sd2_rx,
        ));
        let dl2 = Instant::now() + Duration::from_secs(3);
        while Instant::now() < dl2 && read_ok(&slot2).connection_status().pong_sent_count == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(160)).await;
        stopped2.store(true, Ordering::Release);
        let _ = sd2_tx.send(true);
        let _ = h2.await;
        let st2 = read_ok(&slot2).connection_status();
        assert!(st2.pong_sent_count >= 1 && st2.watchdog_trips == 0);
        let _ = srv.join();

        let scrubbed_err = scrub_error_message(
            "err wss://h.io/ws?token=DO_NOT_LEAK_TOKEN Bearer MY_SECRET",
            &["MY_SECRET".into()],
        );
        assert!(!scrubbed_err.contains("DO_NOT_LEAK_TOKEN") && !scrubbed_err.contains("MY_SECRET"));
    }

    #[test]
    fn p0_11_strict_rejection_preserves_seq11_and_latest_wins_preemption() {
        let clock = VirtualClock::new(1_797_000_000_000);
        let ep = StateStreamEndpointConfig {
            stream_name: "bombora".into(),
            ws_url: "wss://bombora.local/ws".into(),
            ws_headers: BTreeMap::new(),
            fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
            venue_ttl_ms: 5_000,
            strict_wire_protocol: false,
        };
        let mut slot = StateStreamIngressSlot::new(ep, &[]).expect("slot");
        let ts = clock.now_unix_ms();
        assert_eq!(slot.on_connect(ts), 1);
        let hh99 = B256::repeat_byte(0xaa);
        slot.set_execution_context(99, hh99, 1, 1, ts);

        let qa = "0x00000003f1ec2379e79f58e12ec6c4f51ee92149";
        let edge_map = HashMap::from([(qa.to_string(), vec!["edge-live-11".to_string()])]);

        // Apply seq=11 snapshot directly and pop it so its cancel_token is active in-flight.
        let snap_11 = StreamFrameSnapshot {
            stream_name: "bombora".into(),
            ws_url: "wss://bombora.local/ws".into(),
            connection_epoch: 1,
            seq: 11,
            target_block: Some(100),
            target_slot: Some(50_100),
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: ts as f64,
            earliest_expires_at_ms: (ts + 5_000) as f64,
            active_venue_count: 1,
            venues: vec![mev_contracts::StreamVenueSnapshot {
                venue_key: format!("quote:{qa}"),
                quote_address: Some(qa.into()),
                maker: Some("M1".into()),
                priced_addresses: vec![qa.into()],
                state_diff_addresses: vec![qa.into()],
                state_diff: BTreeMap::new(),
                input_digest: "d11".into(),
                updated_at_ms: ts as f64,
                expires_at_ms: (ts + 5_000) as f64,
            }],
            priced_addresses: vec![qa.into()],
            state_diff_addresses: vec![qa.into()],
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::new(),
            state_diff_digest: format!("0x{:064x}", 11u64),
            slot_count: 1,
            venue_input_digests: None,
        };
        assert!(matches!(
            slot.apply_snapshot_checked(snap_11.clone(), ts, Some(&edge_map)),
            StateStreamIngestOutcome::Queued { seq: 11, .. }
        ));
        let ev11 = slot.pop_latest_event().expect("ev11");
        assert!(!ev11.cancel_token.load(Ordering::Acquire));

        // Delayed EMPTY seq=10 arrives on same epoch=1 -> MUST be rejected with ZERO side effects!
        let mut stale_empty_10 = snap_11.clone();
        stale_empty_10.seq = 10;
        stale_empty_10.active_venue_count = 0;
        stale_empty_10.venues.clear();
        stale_empty_10.priced_addresses.clear();
        stale_empty_10.withdrawn_addresses = vec![qa.into()];
        assert_eq!(
            slot.apply_snapshot_checked(stale_empty_10, ts + 10, Some(&edge_map)),
            StateStreamIngestOutcome::StaleRejected {
                reason: QuoteSnapshotRejectReason::StaleSnapshotSeq {
                    last_seq: 11,
                    snapshot_seq: 10,
                }
            }
        );
        // Active seq=11 cancel_token and edge owners are 100% UNTOUCHED!
        assert!(!ev11.cancel_token.load(Ordering::Acquire));
        assert_eq!(
            slot.resolve_venue_keys_for_edges(&["edge-live-11".into()]),
            vec![format!("quote:{qa}")]
        );

        // Newer seq=12 arrives -> IMMEDIATELY preempts ev11 cancel_token!
        let mut snap_12 = snap_11.clone();
        snap_12.seq = 12;
        snap_12.venues[0].input_digest = "d12".into();
        let out_12 = slot.apply_snapshot_checked(snap_12, ts + 20, Some(&edge_map));
        assert!(matches!(
            out_12,
            StateStreamIngestOutcome::Queued {
                seq: 12,
                preempted_active: true,
                coalesced_prior: false,
                ..
            }
        ));
        assert!(ev11.cancel_token.load(Ordering::Acquire));

        // Even newer seq=13 arrives BEFORE seq=12 is popped -> Latest-Wins coalesces seq=12!
        let mut snap_13 = snap_11;
        snap_13.seq = 13;
        snap_13.venues[0].input_digest = "d13".into();
        let out_13 = slot.apply_snapshot_checked(snap_13, ts + 25, Some(&edge_map));
        assert!(matches!(
            out_13,
            StateStreamIngestOutcome::Queued {
                seq: 13,
                coalesced_prior: true,
                ..
            }
        ));
        let ev13 = slot.pop_latest_event().expect("ev13");
        assert_eq!(ev13.seq, 13);
        assert_eq!(slot.connection_status().coalesced_drops, 1);
        assert_eq!(slot.connection_status().stale_rejected_count, 1);

        // Disconnect rejects late epoch=1 snapshots and cancels ev13!
        slot.on_disconnect(ts + 30);
        assert!(ev13.cancel_token.load(Ordering::Acquire));
        let mut late_14 = StreamFrameSnapshot {
            stream_name: "bombora".into(),
            ws_url: "wss://bombora.local/ws".into(),
            connection_epoch: 1,
            seq: 14,
            target_block: Some(100),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: (ts + 35) as f64,
            earliest_expires_at_ms: (ts + 5_000) as f64,
            active_venue_count: 1,
            venues: Vec::new(),
            priced_addresses: Vec::new(),
            state_diff_addresses: Vec::new(),
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::new(),
            state_diff_digest: "0x01".into(),
            slot_count: 0,
            venue_input_digests: None,
        };
        assert_eq!(
            slot.apply_snapshot_checked(late_14.clone(), ts + 35, None),
            StateStreamIngestOutcome::StaleRejected {
                reason: QuoteSnapshotRejectReason::StreamDisconnected
            }
        );
        let new_ep = slot.on_connect(ts + 40);
        assert_eq!(new_ep, 2);
        late_14.seq = 15;
        assert_eq!(
            slot.apply_snapshot_checked(late_14, ts + 45, None),
            StateStreamIngestOutcome::StaleRejected {
                reason: QuoteSnapshotRejectReason::StaleConnectionEpoch {
                    expected_epoch: 2,
                    snapshot_epoch: 1,
                }
            }
        );
    }

    #[test]
    fn pure_codec_ssfb_replay_and_3role_address_drain() {
        let (ts, qa, sl) = (
            1_797_217_000_000u64,
            "0x00000003f1ec2379e79f58e12ec6c4f51ee92149",
            format!("0x{}", "11".repeat(32)),
        );
        let f0 = format!(
            "{{\"venues\":[{{\"maker\":\"T\",\"quoteAddress\":\"{qa}\",\"blockNumber\":200,\"slot\":1000,\"timestamp\":{},\"pricedAddresses\":[\"{qa}\"],\"stateOverride\":{{\"{qa}\":{{\"stateDiff\":{{\"{sl}\":\"0x10\"}}}}}}}}]}}",
            ts * 1_000_000
        );
        let f1 = format!(
            "{{\"venues\":[{{\"maker\":\"T\",\"quoteAddress\":\"{qa}\",\"blockNumber\":200,\"slot\":1000,\"timestamp\":{},\"pricedAddresses\":[\"{qa}\"],\"stateOverride\":{{\"{qa}\":{{\"stateDiff\":{{\"{sl}\":\"0x10\"}}}}}}}}]}}",
            (ts + 500) * 1_000_000
        );
        let mut buf = Vec::new();
        buf.extend_from_slice(b"SSFB");
        buf.extend_from_slice(&1u16.to_le_bytes());
        buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&ts.to_le_bytes());
        buf.extend_from_slice(&1_500u64.to_le_bytes());
        buf.extend_from_slice(&7u16.to_le_bytes());
        buf.extend_from_slice(b"bombora");
        buf.extend_from_slice(&2u32.to_le_bytes());
        for (off, raw) in [(0u64, &f0), (500u64, &f1)] {
            buf.extend_from_slice(&(ts + off).to_le_bytes());
            buf.extend_from_slice(&(raw.len() as u32).to_le_bytes());
            buf.extend_from_slice(raw.as_bytes());
        }
        let out = replay_block_frames_bin(&buf).expect("ssfb replay");
        assert_eq!(out.frames.len(), 2);
        assert!(out.frames[0].is_some());
        assert!(out.frames[1].is_none());
        assert_eq!(out.renewals, vec![ts + 2_000]);

        // Verify 3-role drain via StateStreamIngressSlot
        let ep = StateStreamEndpointConfig {
            stream_name: "bombora".into(),
            ws_url: "wss://bombora.local/ws".into(),
            ws_headers: BTreeMap::new(),
            fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
            venue_ttl_ms: 5_000,
            strict_wire_protocol: false,
        };
        let mut slot = StateStreamIngressSlot::new(ep, &[]).expect("slot");
        let orc = "0xda7afeed021eafc1c1af9c362de477dad0396b81";
        assert!(matches!(
            slot.ingest_raw_text(&make_venue_frame(100, ts, qa, "A", orc, "0x10"), ts),
            StateStreamIngestOutcome::Queued { .. }
        ));
        assert!(matches!(
            slot.ingest_raw_text(
                &format!("{{\"venues\":[{{\"maker\":null,\"quoteAddress\":\"{qa}\",\"blockNumber\":100}}]}}"),
                ts + 100
            ),
            StateStreamIngestOutcome::Withdrawn { .. }
        ));
        let drained = slot.set_execution_context(100, B256::repeat_byte(0xbb), 2, 2, ts + 200);
        assert!(drained
            .iter()
            .any(|r| r.target_block == 100 && r.role == ObservedAddressRole::Priced && r.address == qa));
        assert!(drained
            .iter()
            .any(|r| r.target_block == 100 && r.role == ObservedAddressRole::StateDiff && r.address == orc));
        assert!(drained
            .iter()
            .any(|r| r.target_block == 100 && r.role == ObservedAddressRole::Withdrawn && r.address == qa));
    }

    /// Stage 7A / R-20 Mandatory No-Rayon-Pinning Contract (exercised directly on
    /// canonical `StateStreamOrderflowFeed` + `mev_revm::shared_hot_pool()`):
    /// Continuous dual-stream frame flood across `bombora` & `titan-eu` MUST NEVER pin
    /// `shared_hot_pool()` or spike tail ingress latency.
    #[test]
    fn r20_dual_stream_continuous_flood_never_pins_rayon_tail_latency() {
        use crate::orderflow::{StateStreamFeedConfig, StateStreamOrderflowFeed};
        use mev_revm::revm_core::shared_hot_pool;

        let clock = Arc::new(VirtualClock::new(1_798_300_000_000));
        let feed = Arc::new(
            StateStreamOrderflowFeed::new(
                StateStreamFeedConfig {
                    endpoints: vec![
                        StateStreamEndpointConfig {
                            stream_name: "bombora".into(),
                            ws_url: "wss://bombora.local/ws".into(),
                            ws_headers: BTreeMap::new(),
                            fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
                            venue_ttl_ms: 5_000,
                            strict_wire_protocol: false,
                        },
                        StateStreamEndpointConfig {
                            stream_name: "titan-eu".into(),
                            ws_url: "wss://titan.local/ws".into(),
                            ws_headers: BTreeMap::new(),
                            fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
                            venue_ttl_ms: 5_000,
                            strict_wire_protocol: false,
                        },
                    ],
                    protected_addresses: Vec::new(),
                    reconnect_base_ms: 50,
                    reconnect_max_ms: 200,
                    handshake_timeout_ms: 5_000,
                    watchdog_timeout_ms: 0,
                    custom_tls_ca_pem: None,
                    require_trusted_metadata_for_wave: false,
                    ..StateStreamFeedConfig::default()
                },
                Arc::clone(&clock) as Arc<dyn RuntimeClock>,
            )
            .expect("construct StateStreamOrderflowFeed"),
        );
        let _ = feed.on_new_head(26_708_684, B256::repeat_byte(0xaa), 1, 1);

        let frames_per_stream = 40usize;
        let mut handles = Vec::new();
        for stream_name in ["bombora", "titan-eu"] {
            let f = Arc::clone(&feed);
            let clk = Arc::clone(&clock);
            let sname = stream_name.to_string();
            handles.push(std::thread::spawn(move || {
                let mut latencies_us = Vec::with_capacity(frames_per_stream);
                for seq in 1..=(frames_per_stream as u64) {
                    let t0 = Instant::now();
                    let raw = format!(
                        r#"{{"type":"quote","targetBlock":26708685,"venues":[{{"quoteAddress":"0x1111111111111111111111111111111111111111","stateDiff":{{"0x1111111111111111111111111111111111111111":{{"0x0000000000000000000000000000000000000000000000000000000000000001":"0x{:064x}"}}}}}}]}}"#,
                        seq
                    );
                    let _ = f.ingest_raw_payload(&sname, &raw, clk.now_unix_ms());
                    latencies_us.push(u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX));
                    std::thread::sleep(Duration::from_micros(200));
                }
                latencies_us
            }));
        }

        let mut all_latencies_us = Vec::new();
        for h in handles {
            all_latencies_us.extend(h.join().expect("flood worker"));
        }

        let probe_t0 = Instant::now();
        let probe_val = shared_hot_pool().install(|| 42u32);
        let probe_ms = probe_t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(probe_val, 42);
        assert!(
            probe_ms < 50.0,
            "R-20 violation: shared_hot_pool() stalled during dual-stream flood: {probe_ms:.2}ms"
        );

        all_latencies_us.sort_unstable();
        let p50_us = all_latencies_us[all_latencies_us.len() / 2].max(100);
        let max_us = all_latencies_us.last().copied().unwrap_or(0);
        assert!(
            max_us < 50_000 && max_us <= p50_us.saturating_mul(50).max(20_000),
            "R-20 violation: dual-stream ingest tail latency spiked (p50={p50_us}us, max={max_us}us)"
        );
    }
}
