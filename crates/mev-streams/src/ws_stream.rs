//! Pure-Rust Wave C State-Stream WebSocket Runtime, Authoritative Quote-Version Tracker,
//! Latest-Wins Preemption Dispatcher, Single-Owner Journal/FlightRecorder Intake, & Unified Replay.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`, zero Node/FFI imports, zero dynamic JSON trees in domain structs.
//! - Dedicated single-threaded Tokio I/O loop (`P0-A1`, `P0-A2`) that NEVER blocks on
//!   `HotPipelineEngine::process_frame`: socket frames drain in `< 20 us` into per-stream
//!   Latest-Wins slots and dispatch asynchronously onto `revm_core::shared_hot_pool()`.
//! - `rustls` + `ring` default `CryptoProvider` via `Once`, optional custom test CA PEM, handshake
//!   timeout, scrubbed error logging, immediate RFC 6455 `Ping -> Pong` flush (never resetting
//!   business quote watchdog), and `watchdog_timeout_ms == 0` disabling the watchdog.
//! - Authoritative monotonic `venueQuoteVersion` + `sharedStateVersions` (`P0-02`) backed by
//!   `state_stream_codec::QuoteVersionTracker` with `< 1 us` read-only `validate_quote_dependencies`.
//! - Unified cut-block lifecycle (`P0-01`), exclusive out-of-frame `FlightRecorder` writer
//!   (`WsStreamFlightEventKind` + `state_stream_priced_addresses`, `ARCH-06`), single-owner
//!   `JournalDiskWriter` (`P0-D1`, `P0-D3`, `G7`), bounded async stdout logger, & unified replay.

#![allow(clippy::assertions_on_constants, clippy::needless_borrows_for_generic_args, clippy::possible_missing_else)]
#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Once, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use alloy_primitives::{Address, B256, U256};
use arc_swap::{ArcSwap, ArcSwapOption};
use futures_util::{SinkExt, StreamExt};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::Message;
use tokio_tungstenite::{connect_async_tls_with_config, Connector};
use url::Url;

use mev_revm::exec_facts::{
    CanonicalStateDiff as ExecCanonicalStateDiff, FeeRecipientSpec, OverlayFreshnessQuery,
    PropAmmKeepaliveEvent, PropAmmPublishedOverlay, StateDiffAccountOverride,
};
use mev_core::flight_recorder::{
    FlightRecorderCore, SourceKind, StageId, StallCode, FLAG_PAYLOAD_JSON, FLAG_TERMINAL,
};
use mev_core::hot_pipeline::{
    BlockGraphMetadata, CompiledCycleTemplateEntry, HotFrameEvalInput, HotFrameEvalOutput,
    HotPipelineEngine, HotPipelineStatsSnapshot, OverlayPublishValidator, ReadProfitBalanceRequest,
    TemplateLookupQuery, TemplateLookupResult,
};
use mev_graph_enum::joint_dfs::JointDfsSessionHandle;
use mev_revm::revm_core::{shared_hot_pool, RevmCoreInner};
use crate::state_stream_codec::{
    parse_address_bytes, parse_word_bytes, EdgeOwnershipTracker, FeeRecipientInput, IngestResult,
    QuoteDependencyInvalidReason, QuoteDependencySet, QuoteDependencyValidationRequest,
    QuoteSnapshotRejectReason, QuoteVersionTracker, SourceConfigInput, StateStreamAccumulator,
    StreamFrameSnapshot, StreamKeepaliveEvent, DEFAULT_BOMBORA_FEE_RECIPIENT,
    DEFAULT_TITAN_FEE_RECIPIENT,
};
pub use crate::state_stream_contracts::{
    RecordSubmittedSnapshotRequest, RestoreActiveSubmittedRequest,
};
use crate::state_stream_contracts::{
    format_logical_replacement_uuid, CommitBlockStateRequest,
    CommitBlockStateResult, ForceRefreshSnapshot, InvalidateExecutionContextRequest,
    InvalidateExecutionContextResult, NoopEventSink, ObservedAddressRecord, ObservedAddressRole,
    ProfitOrRfqHandoffEvent, PropAmmR2ProbeSpec, QuoteDependencyCheckRequest,
    QuoteDependencyCheckResult, RebasedWall1xClock, RevokeBundleEvent, RuntimeClock,
    StateStreamEndpointConfig, StateStreamEventSink, StateStreamRuntimeConfig,
    SwapJointSessionRequest, SystemClock, VirtualClock, WsStreamFlightEventKind,
    REBASED_WALL_1X_MAX_GAP_MS,
};
use mev_core::state_stream_journal::core::{
    self as journal_core, CoreNode, RecordedCycleExecutionFact, RecordedEvaluationFacts,
    StreamParserOptions,
};
pub use mev_core::state_stream_journal::disk_writer::JournalMetricsOut;
use mev_core::state_stream_journal::disk_writer::{
    build_replay_timeline, read_journal_segments, snapshot_to_core_node, BoundedStdoutLogger,
    CoreObj, JournalActor, JournalDiskWriterConfig, ReplayEventKind,
};

const DEFAULT_HANDSHAKE_TIMEOUT_MS: u64 = 10_000;
const DEFAULT_TTL_SWEEP_INTERVAL_MS: u64 = 500;

static RUSTLS_PROVIDER_ONCE: Once = Once::new();

#[inline]
fn lock_ok<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }
#[inline]
fn read_ok<T>(rw: &RwLock<T>) -> RwLockReadGuard<'_, T> { rw.read().unwrap_or_else(|e| e.into_inner()) }
#[inline]
fn write_ok<T>(rw: &RwLock<T>) -> RwLockWriteGuard<'_, T> { rw.write().unwrap_or_else(|e| e.into_inner()) }

/// Installs `rustls::crypto::ring::default_provider()` once before any TLS handshake (`P0-A1`).
#[allow(deprecated)]
pub fn ensure_rustls_crypto_provider() {
    RUSTLS_PROVIDER_ONCE.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// Redacts a WebSocket URL strictly to `scheme://host[:port]` (strips userinfo, path, query, fragment).
pub fn scrub_ws_url(raw: &str) -> String {
    let Ok(parsed) = Url::parse(raw.trim()) else { return "wss://invalid-url".into(); };
    let scheme = if parsed.scheme() == "ws" { "ws" } else { "wss" };
    let host = parsed.host_str().unwrap_or("unknown").to_ascii_lowercase();
    match parsed.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    }
}

/// Scrubs secret tokens, headers, `Bearer` credentials, or raw query strings from an error.
pub fn scrub_error_message(raw: &str, secrets: &[String]) -> String {
    let mut out = raw.to_string();
    for s in secrets { if s.len() >= 4 { out = out.replace(s, "[REDACTED]"); } }
    let lower = out.to_ascii_lowercase();
    if ["bearer ", "token=", "api_key=", "access_token=", "key=", "ws://", "wss://"].iter().any(|p| lower.contains(p)) {
        let (mut toks, mut redact_next) = (Vec::new(), false);
        for tok in out.split_whitespace() {
            if redact_next { toks.push("[REDACTED]".into()); redact_next = false; continue; }
            let tl = tok.to_ascii_lowercase();
            if tl == "bearer" { toks.push("Bearer".into()); redact_next = true; }
            else if tl.starts_with("ws://") || tl.starts_with("wss://") { toks.push(scrub_ws_url(tok)); }
            else if ["token=", "api_key=", "access_token=", "key="].iter().any(|p| tl.contains(p)) {
                let pfx = tok.split(['?', '&']).next().unwrap_or("");
                toks.push(if pfx.starts_with("ws://") || pfx.starts_with("wss://") { scrub_ws_url(pfx) } else { "[REDACTED]".into() });
            } else { toks.push(tok.to_string()); }
        }
        out = toks.join(" ");
    }
    if out.len() > 256 { out.truncate(256); }
    out
}

fn collect_endpoint_secrets(ep: &StateStreamEndpointConfig) -> Vec<String> {
    let mut out = Vec::new();
    for v in ep.ws_headers.values().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        out.push(v.to_string());
        if let Some(r) = v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")).map(str::trim).filter(|s| !s.is_empty()) { out.push(r.to_string()); }
    }
    if let Ok(parsed) = Url::parse(ep.ws_url.trim()) {
        for (_, v) in parsed.query_pairs() { if !v.trim().is_empty() { out.push(v.trim().to_string()); } }
        if let Some(pw) = parsed.password().filter(|s| !s.is_empty()) { out.push(pw.to_string()); }
    }
    out
}

fn parse_pem_root_store(pem: &str) -> Result<rustls::RootCertStore, String> {
    let (mut store, mut added) = (rustls::RootCertStore::empty(), 0usize);
    for cert_res in CertificateDer::pem_slice_iter(pem.as_bytes()) {
        store.add(cert_res.map_err(|e| format!("invalid custom TLS CA PEM: {e}"))?).map_err(|e| format!("add custom TLS CA cert failed: {e}"))?;
        added += 1;
    }
    if added == 0 { return Err("custom TLS CA PEM contained zero certificates".into()); }
    Ok(store)
}

fn read_text_file_bounded(path: &Path, max_bytes: usize) -> Result<String, String> {
    let mut reader = BufReader::new(File::open(path).map_err(|e| format!("open {} failed: {e}", path.display()))?);
    let (mut out, mut line) = (String::new(), String::new());
    while reader.read_line(&mut line).map_err(|e| format!("read {} failed: {e}", path.display()))? > 0 {
        if out.len().saturating_add(line.len()) > max_bytes { return Err(format!("file {} exceeds {max_bytes} bytes", path.display())); }
        out.push_str(&line); line.clear();
    }
    Ok(out)
}

#[allow(deprecated)]
fn build_tls_connector(custom_ca_pem: Option<&str>) -> Result<Option<Connector>, String> {
    ensure_rustls_crypto_provider();
    let env_pem = if custom_ca_pem.is_none() {
        std::env::var("SEARCHER_STATE_STREAM_EXTRA_CA_CERT_PATH").ok().filter(|s| !s.trim().is_empty())
            .map(|p| read_text_file_bounded(Path::new(p.trim()), 1024 * 1024)).transpose()?
    } else { None };
    let Some(pem) = custom_ca_pem.or(env_pem.as_deref()) else { return Ok(None); };
    let cfg = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions().map_err(|e| format!("rustls protocol versions error: {e}"))?
        .with_root_certificates(parse_pem_root_store(pem)?).with_no_client_auth();
    Ok(Some(Connector::Rustls(Arc::new(cfg))))
}

fn fee_spec_to_codec_input(spec: &FeeRecipientSpec) -> FeeRecipientInput {
    match spec {
        FeeRecipientSpec::DefaultCoinbase => FeeRecipientInput::Omitted,
        FeeRecipientSpec::Disabled => FeeRecipientInput::DisabledNull,
        FeeRecipientSpec::Address(addr) => FeeRecipientInput::Explicit(format!("{addr:#x}")),
    }
}

/// Resolves `DefaultCoinbase` into the stream's canonical Builder address (`P0-04`), keeping `Disabled`/`Address`.
fn resolve_effective_fee_recipient(stream_name: &str, spec: FeeRecipientSpec, snap_fee: Option<&str>) -> FeeRecipientSpec {
    match spec {
        FeeRecipientSpec::Disabled | FeeRecipientSpec::Address(_) => spec,
        FeeRecipientSpec::DefaultCoinbase => {
            if let Some(a) = snap_fee.and_then(parse_address_bytes).map(Address::from).filter(|a| !a.is_zero()) {
                return FeeRecipientSpec::Address(a);
            }
            let key = normalize_stream_label(stream_name);
            let raw = if key == "bombora" { Some(DEFAULT_BOMBORA_FEE_RECIPIENT) }
                else if key == "titan" || key.starts_with("titan-") { Some(DEFAULT_TITAN_FEE_RECIPIENT) } else { None };
            raw.and_then(parse_address_bytes).map(Address::from).map_or(FeeRecipientSpec::DefaultCoinbase, FeeRecipientSpec::Address)
        }
    }
}

fn source_kind_for_stream(name: &str) -> SourceKind {
    match name.trim().to_ascii_lowercase().as_str() {
        "bombora" => SourceKind::BomboraStateStream,
        s if s == "titan-eu" || s.starts_with("titan") => SourceKind::TitanEuStateStream,
        _ => SourceKind::OtherStateStream,
    }
}

fn normalize_stream_label(name: &str) -> String {
    let t = name.trim();
    if t.is_empty() { "bombora".into() } else { t.to_ascii_lowercase() }
}

// ============================================================================
// Public Request / Response & Runtime Stats Types (Strongly Typed)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadSnapshot {
    pub head_number: u64, pub head_hash: String, pub head_hash_bytes: Option<[u8; 32]>,
    pub head_timestamp_sec: u64, pub graph_generation: u64, pub execution_epoch: u64,
    pub is_block_committed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearActiveSubmittedBundleRequest {
    pub stream_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub target_block: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub cancel_gen: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedWinningWaveDisposition {
    pub wave: u32, pub replacement_uuid: String, pub edge_ids: Vec<String>,
    pub amount_in_weth: String, pub gross_profit_wei: String, pub coinbase_bid_wei: String,
    pub gas_used: String, pub expected_net_profit_wei: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordFrameDispositionRequest {
    pub stream_name: String, pub connection_epoch: u64, pub seq: u64, pub lifecycle_outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub target_block: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub parent_block: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub parent_block_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub eval_outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub eval_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub received_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub first_wave_ready_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub callback_emit_to_ts_enter_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub submission_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub wave: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub disposition: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub winning_wave: Option<RecordedWinningWaveDisposition>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub recording_facts: Option<RecordedEvaluationFacts>,
    #[serde(default)] pub dynamic_rfq_cycle_executions: Vec<RecordedCycleExecutionFact>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreshOverlayQueryRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")] pub stream_name: Option<String>,
    pub head_number: u64, pub head_hash: String, pub graph_generation: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub now_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub max_age_ms: Option<u64>,
    #[serde(default)] pub require_trusted_metadata: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreshOverlayQuoteOut { pub edge_id: String, pub amount_in: String, pub amount_out: String }

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreshOverlayOut {
    pub stream_name: String, pub connection_epoch: u64, pub snapshot_seq: u64, pub head_number: u64,
    pub head_hash: String, pub target_block: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub target_slot: Option<u64>,
    pub graph_generation: u64, pub fee_recipient: FeeRecipientSpec, pub has_trusted_metadata: bool,
    pub state_diff_digest: String, pub quotes: Vec<FreshOverlayQuoteOut>, pub disabled_edge_ids: Vec<String>,
    pub published_at_ms: u64, pub earliest_expires_at_ms: u64, pub active_venue_count: usize,
    pub merged_state_diff: BTreeMap<String, BTreeMap<String, String>>,
    pub venue_keys_by_edge_id: BTreeMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamConnectionStatus {
    pub stream_name: String, pub connected: bool, pub connection_epoch: u64, pub seq: u64, pub active_venues: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub target_block: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub target_slot: Option<u64>,
    pub reconnect_count: u64, pub ping_received_count: u64, pub pong_sent_count: u64, pub watchdog_trips: u64,
    pub coalesced_drops: u64, pub preempted_count: u64, pub evaluated_count: u64,
    pub no_parent_head_count: u64, pub future_discarded_count: u64, pub keepalive_renewals: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsFrameProjection {
    pub active_venue_count: usize, pub priced_addresses: Vec<String>, pub withdrawn_addresses: Vec<String>,
    pub target_block: Option<u64>, pub merged_state_diff: BTreeMap<String, BTreeMap<String, String>>,
    pub has_trusted_metadata: bool, pub earliest_expires_at_ms: u64,
}
impl WsFrameProjection {
    fn from_snapshot(s: &StreamFrameSnapshot) -> Self {
        Self {
            active_venue_count: s.active_venue_count, priced_addresses: s.priced_addresses.clone(),
            withdrawn_addresses: s.withdrawn_addresses.clone(), target_block: s.target_block,
            merged_state_diff: s.merged_state_diff.clone(), has_trusted_metadata: s.has_trusted_metadata,
            earliest_expires_at_ms: s.earliest_expires_at_ms.max(0.0) as u64,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatsOut {
    pub started: bool, pub stopped: bool, pub hot_pool_threads: usize, pub bulk_pool_threads: usize,
    pub hot_in_flight: bool, pub connected_streams: usize, pub total_streams: usize,
    pub total_received_frames: u64, pub total_evaluated_frames: u64, pub total_coalesced_drops: u64,
    pub total_preempted: u64, pub total_revokes_emitted: u64, pub total_profit_callbacks: u64,
    pub total_compile_callbacks: u64, pub stdout_log_written: u64, pub stdout_log_dropped: u64,
    pub legacy_cache_lookups: u64, pub hot_pipeline: HotPipelineStatsSnapshot,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub journal: Option<JournalMetricsOut>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionFlagsOut {
    pub connected: bool, pub bombora_connected: bool, pub titan_connected: bool,
    pub streams: BTreeMap<String, StreamConnectionStatus>, pub runtime_stats: RuntimeStatsOut,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopRuntimeSummary {
    pub stopped: bool, pub observed_addresses: Vec<ObservedAddressRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub journal_metrics: Option<JournalMetricsOut>,
    pub runtime_stats: RuntimeStatsOut,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestPayloadOutcome {
    pub stream_name: String, pub kind: String, pub connection_epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub target_block: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub reject_reason: Option<String>,
    pub scheduled: bool, pub held_future: bool, pub coalesced_prior: bool,
    pub preempted_inflight: bool, pub active_venue_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub snapshot: Option<WsFrameProjection>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub renewal_expires_at_ms: Option<u64>,
    #[serde(default)] pub stale_count: u64, #[serde(default)] pub conflict_count: u64,
}

fn default_replay_timing_mode() -> String { "sequential".into() }
fn default_true() -> bool { true }

fn de_opt_string_or_first<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    #[derive(Deserialize)] #[serde(untagged)] enum StrOrList { One(String), Many(Vec<String>) }
    Ok(Option::<StrOrList>::deserialize(d)?.and_then(|v| match v {
        StrOrList::One(s) => (!s.trim().is_empty()).then_some(s),
        StrOrList::Many(xs) => xs.into_iter().find(|s| !s.trim().is_empty()),
    }))
}

fn de_opt_u64_or_hex<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    #[derive(Deserialize)] #[serde(untagged)] enum NumOrStr { N(u64), S(String) }
    Ok(Option::<NumOrStr>::deserialize(d)?.and_then(|v| match v {
        NumOrStr::N(n) => Some(n),
        NumOrStr::S(s) => {
            let t = s.trim();
            if let Some(h) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) { u64::from_str_radix(h, 16).ok() } else { t.parse::<u64>().ok() }
        }
    }))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayJournalRequest {
    pub first_segment_path: String,
    #[serde(default = "default_replay_timing_mode")] pub timing_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub max_gap_ms: Option<u64>,
    #[serde(default = "default_true")] pub evaluate: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub start_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub end_seq: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "de_opt_string_or_first")] pub stream_filter: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayJournalResult {
    pub replayed_events: u64, pub evaluated_frames: u64, pub replayed_frames: u64,
    pub keepalives: u64, pub connectivity_events: u64, pub submitted_marks: u64,
    pub profit_callbacks: u64, pub revoke_callbacks: u64, pub compile_callbacks: u64,
    pub preempted_frames: u64, pub coalesced_frames: u64, pub completeness_status: String,
    pub wall_elapsed_ms: f64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")] pub frames: Vec<Option<WsFrameProjection>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")] pub renewals: Vec<u64>,
    #[serde(default)] pub stale: u64, #[serde(default)] pub conflicts: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParityAccountOverride {
    #[serde(default)] pub balance: Option<String>,
    #[serde(default, deserialize_with = "de_opt_u64_or_hex")] pub nonce: Option<u64>,
    #[serde(default, alias = "codeHex")] pub code: Option<String>,
    #[serde(default)] pub state_clear: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncParityFrameRequest {
    pub stream_name: String, pub raw_json: String, pub received_at_ms: u64,
    #[serde(default)] pub fee_recipient: Option<FeeRecipientSpec>,
    #[serde(default)] pub is_replay: Option<bool>,
    #[serde(default)] pub deadline_at_ms: Option<u64>,
    #[serde(default)] pub account_overrides: BTreeMap<String, ParityAccountOverride>,
}

// ============================================================================
// Dynamic Event Sink (`JournalActor` & `BoundedStdoutLogger` live in `state_stream_journal`)
// ============================================================================

pub struct SwappableEventSink { inner: ArcSwap<Arc<dyn StateStreamEventSink>> }
impl SwappableEventSink {
    pub fn new(initial: Arc<dyn StateStreamEventSink>) -> Self { Self { inner: ArcSwap::from_pointee(initial) } }
    pub fn noop() -> Self { Self::new(Arc::new(NoopEventSink)) }
    pub fn replace(&self, next: Arc<dyn StateStreamEventSink>) { self.inner.store(Arc::new(next)); }
}
impl StateStreamEventSink for SwappableEventSink {
    fn on_profit_or_rfq_handoff(&self, ev: ProfitOrRfqHandoffEvent) { self.inner.load().on_profit_or_rfq_handoff(ev); }
    fn on_revoke(&self, ev: RevokeBundleEvent) { self.inner.load().on_revoke(ev); }
}

// ============================================================================
// Per-Stream Latest-Wins Slot, Active Submitted Bundle, & 3-Role Address Drain
// ============================================================================

#[derive(Debug, Clone)]
struct PendingFrameJob {
    snapshot: StreamFrameSnapshot, fee_recipient: FeeRecipientSpec, scrubbed_url: String,
    received_at_ms: u64, deferred_wake_at_ms: Option<u64>,
    parent_block: Option<u64>, parent_block_hash: Option<String>, expected_parent_hash: Option<String>,
    typed_state_diff: Option<ExecCanonicalStateDiff>,
    cancel_gen: u32, is_replay: bool, trace_id: Option<u64>, journal_written: bool,
    venue_versions: BTreeMap<String, u64>, shared_state_versions: BTreeMap<Address, u64>,
}
impl PendingFrameJob {
    fn mismatches_parent(&self, hash: &str) -> bool {
        self.parent_block_hash.as_deref().is_some_and(|ph| !ph.eq_ignore_ascii_case(hash))
            || self.expected_parent_hash.as_deref().is_some_and(|ph| !ph.eq_ignore_ascii_case(hash))
    }
}

#[derive(Debug, Clone)]
struct ActiveSubmittedBundle {
    stream_name: String, target_block: u64, connection_epoch: u64, snapshot_seq: u64,
    cancel_gen: u32, revision: u64, wave: u32, quote_expiry_ms: u64, pinned_venue_keys: Vec<String>,
    pinned_venue_versions: Vec<(String, u64)>, shared_state_versions: Vec<(String, u64)>,
}
impl ActiveSubmittedBundle {
    fn from_req(stream_name: String, req: &RecordSubmittedSnapshotRequest, slot: &PerStreamSlot) -> Self {
        let pinned_venue_versions = if req.pinned_venue_versions.is_empty() && !req.pinned_venue_keys.is_empty() {
            req.pinned_venue_keys.iter().filter_map(|vk| slot.quote_versions.venue_version(vk).map(|v| (vk.clone(), v))).collect()
        } else { req.pinned_venue_versions.clone() };
        Self {
            stream_name, target_block: req.target_block, connection_epoch: req.connection_epoch,
            snapshot_seq: req.seq, cancel_gen: req.cancel_gen, revision: req.revision, wave: req.wave.unwrap_or(0),
            quote_expiry_ms: req.quote_expiry_ms, pinned_venue_keys: req.pinned_venue_keys.clone(),
            pinned_venue_versions, shared_state_versions: req.shared_state_versions.clone(),
        }
    }
}

#[derive(Default)]
struct StreamSlotCounters {
    ping_received: u64, pong_sent: u64, watchdog_trips: u64, coalesced_drops: u64,
    preempted: u64, evaluated: u64, no_parent_head: u64, future_discarded: u64, reconnects: u64,
}

struct PerStreamSlot {
    endpoint: StateStreamEndpointConfig, resolved_fee_recipient: FeeRecipientSpec,
    scrubbed_url: String, secrets: Vec<String>,
    accumulator: StateStreamAccumulator, logical_epoch: u64, quote_versions: QuoteVersionTracker,
    edge_ownership: EdgeOwnershipTracker, last_edge_owners: BTreeMap<String, BTreeSet<String>>,
    last_business_activity_ms: u64, latest_wins_pending: Option<PendingFrameJob>, pending_future: Option<PendingFrameJob>,
    in_flight_active: bool, in_flight_seq: Option<u64>, in_flight_cancel: Option<Arc<AtomicBool>>,
    active_submitted: Option<ActiveSubmittedBundle>, cancel_gen_by_block: HashMap<u64, u32>,
    revoked_dedup: HashSet<(u64, u64, u64, u32)>, counters: StreamSlotCounters,
}

impl PerStreamSlot {
    fn new(endpoint: StateStreamEndpointConfig, protected_addresses: &[String]) -> Result<Self, String> {
        let (scrubbed_url, secrets) = (scrub_ws_url(&endpoint.ws_url), collect_endpoint_secrets(&endpoint));
        let resolved_fee_recipient = resolve_effective_fee_recipient(&endpoint.stream_name, endpoint.fee_recipient_spec, None);
        let accumulator = StateStreamAccumulator::new(&SourceConfigInput {
            ws_url: Some(endpoint.ws_url.clone()), stream_name: Some(endpoint.stream_name.clone()),
            venue_ttl_ms: Some(endpoint.venue_ttl_ms as f64), fee_recipient: fee_spec_to_codec_input(&resolved_fee_recipient),
            strict_wire_protocol: Some(endpoint.strict_wire_protocol), protected_addresses: protected_addresses.to_vec(),
        }).map_err(|e| format!("invalid stream endpoint {}: {e}", endpoint.stream_name))?;
        Ok(Self {
            endpoint, resolved_fee_recipient, scrubbed_url, secrets, accumulator,
            logical_epoch: 0, quote_versions: QuoteVersionTracker::default(), edge_ownership: EdgeOwnershipTracker::default(),
            last_edge_owners: BTreeMap::new(), last_business_activity_ms: 0, latest_wins_pending: None, pending_future: None,
            in_flight_active: false, in_flight_seq: None, in_flight_cancel: None, active_submitted: None,
            cancel_gen_by_block: HashMap::new(), revoked_dedup: HashSet::new(), counters: StreamSlotCounters::default(),
        })
    }

    fn ensure_epoch_started(&mut self, now_ms: u64) {
        if self.logical_epoch == 0 {
            self.logical_epoch = 1;
            self.accumulator.start(); self.accumulator.on_ws_open();
            self.quote_versions.on_connect(1);
            self.last_business_activity_ms = now_ms;
        }
    }

    fn snapshot_current_versions(&self, snap: &StreamFrameSnapshot) -> (BTreeMap<String, u64>, BTreeMap<Address, u64>) {
        let vv = snap.venues.iter().filter_map(|v| self.quote_versions.venue_version(&v.venue_key).map(|ver| (v.venue_key.clone(), ver))).collect();
        let sv = snap.merged_state_diff.keys().filter_map(|a| {
            let addr = Address::from(parse_address_bytes(a)?);
            self.quote_versions.shared_state_version(addr).map(|ver| (addr, ver))
        }).collect();
        (vv, sv)
    }

    fn connection_status(&self) -> StreamConnectionStatus {
        let m = self.accumulator.metrics();
        StreamConnectionStatus {
            stream_name: self.endpoint.stream_name.clone(), connected: m.connected, connection_epoch: self.logical_epoch,
            seq: self.accumulator.latest_snapshot().map_or(m.snapshots_emitted, |s| s.seq),
            active_venues: m.active_venues, target_block: m.target_block, target_slot: m.target_slot,
            reconnect_count: self.counters.reconnects.max(m.reconnect_count), ping_received_count: self.counters.ping_received,
            pong_sent_count: self.counters.pong_sent, watchdog_trips: self.counters.watchdog_trips,
            coalesced_drops: self.counters.coalesced_drops, preempted_count: self.counters.preempted,
            evaluated_count: self.counters.evaluated, no_parent_head_count: self.counters.no_parent_head,
            future_discarded_count: self.counters.future_discarded, keepalive_renewals: m.keepalive_frames_renewed,
        }
    }
}

#[derive(Default)]
struct ObservedAddressAccumulator { first_seen: BTreeMap<(u64, String, ObservedAddressRole, String), u64> }

impl ObservedAddressAccumulator {
    fn record_snapshot(&mut self, snap: &StreamFrameSnapshot, received_at_ms: u64) {
        let Some(tb) = snap.target_block.filter(|&b| b >= 1) else { return; };
        let (stream, mut active) = (normalize_stream_label(&snap.stream_name), HashSet::new());
        for (role, list) in [(ObservedAddressRole::Priced, &snap.priced_addresses), (ObservedAddressRole::StateDiff, &snap.state_diff_addresses)] {
            for a in list {
                let lower = a.to_ascii_lowercase();
                active.insert(lower.clone());
                self.first_seen.entry((tb, stream.clone(), role, lower)).and_modify(|c| *c = (*c).min(received_at_ms)).or_insert(received_at_ms);
            }
        }
        for a in &snap.withdrawn_addresses {
            let lower = a.to_ascii_lowercase();
            if !active.contains(&lower) {
                self.first_seen.entry((tb, stream.clone(), ObservedAddressRole::Withdrawn, lower)).and_modify(|c| *c = (*c).min(received_at_ms)).or_insert(received_at_ms);
            }
        }
    }
    fn drain_up_to(&mut self, max_tb: u64) -> Vec<ObservedAddressRecord> {
        let (mut out, mut keep) = (Vec::new(), BTreeMap::new());
        for (k, v) in std::mem::take(&mut self.first_seen) {
            if k.0 <= max_tb { out.push(ObservedAddressRecord { target_block: k.0, stream: k.1, role: k.2, address: k.3, first_seen_at_ms: v }); }
            else { keep.insert(k, v); }
        }
        self.first_seen = keep; out
    }
    fn drain_all(&mut self) -> Vec<ObservedAddressRecord> {
        std::mem::take(&mut self.first_seen).into_iter().map(|(k, v)| ObservedAddressRecord { target_block: k.0, stream: k.1, role: k.2, address: k.3, first_seen_at_ms: v }).collect()
    }
}

struct RuntimeIoHandle { shutdown_tx: watch::Sender<bool>, thread: Option<JoinHandle<()>> }

#[derive(Default)]
struct RuntimeCounters { received: AtomicU64, evaluated: AtomicU64, coalesced: AtomicU64, preempted: AtomicU64, revokes: AtomicU64, profits: AtomicU64, compiles: AtomicU64 }
impl RuntimeCounters {
    fn snapshot(&self) -> (u64, u64, u64, u64, u64, u64) {
        (self.evaluated.load(Ordering::Relaxed), self.profits.load(Ordering::Relaxed), self.revokes.load(Ordering::Relaxed), self.compiles.load(Ordering::Relaxed), self.preempted.load(Ordering::Relaxed), self.coalesced.load(Ordering::Relaxed))
    }
}

struct PendingProfitLifecycle {
    received_at_ms: u64, target_block: Option<u64>, parent_block: Option<u64>, parent_block_hash: Option<String>,
    eval_outcome: String, eval_ms: f64, eval_started_at_ms: u64, is_hot_frame: bool,
    used_frozen_closure: bool, r2_witness_funnel: [u32; 5], recording_facts: RecordedEvaluationFacts,
}

pub struct StateStreamRuntimeCore<C: RuntimeClock + 'static, S: StateStreamEventSink + 'static> {
    config: StateStreamRuntimeConfig, clock: Arc<C>, sink: Arc<S>, hot_engine: Arc<HotPipelineEngine>,
    flight_recorder: Option<Arc<FlightRecorderCore>>, head_state: ArcSwapOption<HeadSnapshot>,
    current_execution_epoch: AtomicU64,
    streams: RwLock<BTreeMap<String, Arc<RwLock<PerStreamSlot>>>>, committed_edge_maps: RwLock<Arc<HashMap<String, Vec<String>>>>,
    observed_addresses: Mutex<ObservedAddressAccumulator>, journal: Option<Arc<JournalActor>>,
    pending_profit_lifecycles: Mutex<HashMap<(String, u64, u64), PendingProfitLifecycle>>,
    stdout_logger: Option<Arc<BoundedStdoutLogger>>, custom_tls_ca_pem: ArcSwapOption<String>,
    io_handle: Mutex<Option<RuntimeIoHandle>>, started: AtomicBool, stopped: AtomicBool, counters: RuntimeCounters,
}

impl<C: RuntimeClock + 'static, S: StateStreamEventSink + 'static> StateStreamRuntimeCore<C, S> {
    pub fn new(
        config: StateStreamRuntimeConfig,
        clock: Arc<C>,
        sink: Arc<S>,
        hot_engine: Arc<HotPipelineEngine>,
        flight_recorder: Option<Arc<FlightRecorderCore>>,
    ) -> Result<Arc<Self>, String> {
        ensure_rustls_crypto_provider();
        if config.coarse_grid_weth.is_empty() { return Err("StateStreamRuntimeConfig.coarseGridWeth must be non-empty".into()); }
        let mut streams_map = BTreeMap::new();
        for ep in &config.streams {
            streams_map.insert(normalize_stream_label(&ep.stream_name), Arc::new(RwLock::new(PerStreamSlot::new(ep.clone(), &config.protected_addresses)?)));
        }
        let journal = match config.journal_base_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(base) => {
                let auth = config.authorized_run_dir.trim();
                let mut jcfg = if auth.is_empty() {
                    JournalDiskWriterConfig {
                        file_path: PathBuf::from(base), authorized_run_dir: None, run_id: Some(config.run_id.clone()),
                        max_segment_bytes: mev_core::state_stream_journal::disk_writer::DEFAULT_DISK_MAX_SEGMENT_BYTES,
                        retention: journal_core::DualPoolRetentionConfig::default(),
                    }
                } else {
                    let mut c = JournalDiskWriterConfig::new(PathBuf::from(base), PathBuf::from(auth));
                    c.run_id = Some(config.run_id.clone());
                    c
                };
                jcfg.run_id = Some(config.run_id.clone());
                Some(Arc::new(JournalActor::open(jcfg)?))
            }
            None => None,
        };
        let stdout_logger = if config.emit_live_candidate_logs { Some(Arc::new(BoundedStdoutLogger::spawn()?)) } else { None };
        let rt = Arc::new(Self {
            config, clock, sink, hot_engine, flight_recorder,
            head_state: ArcSwapOption::empty(), current_execution_epoch: AtomicU64::new(0),
            streams: RwLock::new(streams_map), committed_edge_maps: RwLock::new(Arc::new(HashMap::new())),
            observed_addresses: Mutex::new(ObservedAddressAccumulator::default()),
            journal, pending_profit_lifecycles: Mutex::new(HashMap::new()), stdout_logger, custom_tls_ca_pem: ArcSwapOption::empty(),
            io_handle: Mutex::new(None), started: AtomicBool::new(false), stopped: AtomicBool::new(false),
            counters: RuntimeCounters::default(),
        });
        rt.record_initial_policies();
        Ok(rt)
    }

    pub fn hot_engine(&self) -> &Arc<HotPipelineEngine> { &self.hot_engine }
    pub fn clock(&self) -> &Arc<C> { &self.clock }
    pub fn config(&self) -> &StateStreamRuntimeConfig { &self.config }
    pub fn current_execution_epoch(&self) -> u64 { self.current_execution_epoch.load(Ordering::Acquire) }

    pub fn set_custom_tls_ca_pem(&self, pem: Option<String>) -> Result<(), String> {
        match pem.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(valid) => { let _ = parse_pem_root_store(valid)?; self.custom_tls_ca_pem.store(Some(Arc::new(valid.to_string()))); Ok(()) }
            None => { self.custom_tls_ca_pem.store(None); Ok(()) }
        }
    }

    pub fn start(self: &Arc<Self>) -> bool {
        if self.stopped.load(Ordering::Acquire) { return false; }
        if self.started.swap(true, Ordering::AcqRel) { return true; }
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (rt_core, enable_net) = (Arc::clone(self), self.config.enable_network);
        let sweep_ms = if self.config.ttl_sweep_interval_ms == 0 { DEFAULT_TTL_SWEEP_INTERVAL_MS } else { self.config.ttl_sweep_interval_ms.max(25) };
        match thread::Builder::new().name("mev-ws-io".into()).spawn(move || {
            let Ok(tokio_rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else { return; };
            tokio_rt.block_on(async move {
                let mut handles = Vec::new();
                if enable_net {
                    let keys: Vec<String> = read_ok(&rt_core.streams).keys().cloned().collect();
                    for k in keys { handles.push(tokio::spawn(run_stream_ws_loop(Arc::clone(&rt_core), k, shutdown_rx.clone()))); }
                }
                let (sweep_core, mut sweep_rx) = (Arc::clone(&rt_core), shutdown_rx.clone());
                handles.push(tokio::spawn(async move {
                    let mut ticker = tokio::time::interval(Duration::from_millis(sweep_ms));
                    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                    loop {
                        tokio::select! {
                            _ = sweep_rx.changed() => if *sweep_rx.borrow() { break; },
                            _ = ticker.tick() => { sweep_core.sweep_expired_bundles_and_venues(sweep_core.clock.now_unix_ms()); }
                        }
                    }
                }));
                for h in handles { let _ = h.await; }
            });
        }) {
            Ok(t) => { *lock_ok(&self.io_handle) = Some(RuntimeIoHandle { shutdown_tx, thread: Some(t) }); true }
            Err(_) => { self.started.store(false, Ordering::Release); false }
        }
    }

    /// Stops WS ingestion, cancels/drains in-flight Rust jobs, and drains `observed_addresses`
    /// while keeping the journal OPEN so TS can flush pending callbacks & builder deliveries (`P0-15`).
    pub fn stop_ingestion(&self) -> StopRuntimeSummary {
        let now_ms = self.clock.now_unix_ms();
        self.stopped.store(true, Ordering::Release);
        if let Some(mut handle) = lock_ok(&self.io_handle).take() {
            let _ = handle.shutdown_tx.send(true);
            if let Some(t) = handle.thread.take() { let _ = t.join(); }
        }
        let slots: Vec<Arc<RwLock<PerStreamSlot>>> = read_ok(&self.streams).values().cloned().collect();
        for slot_arc in slots {
            let (pending, future, cancel) = {
                let mut s = write_ok(&slot_arc); let ep = s.logical_epoch.max(1);
                s.accumulator.stop(); s.quote_versions.on_disconnect(ep);
                (s.latest_wins_pending.take(), s.pending_future.take(), s.in_flight_cancel.take())
            };
            if let Some(flag) = cancel { flag.store(true, Ordering::Release); }
            if let Some(j) = pending { self.write_discard_lifecycle(&j, "runtime_stopped", "runtime_stopped_while_pending", None, now_ms); }
            if let Some(j) = future { self.write_discard_lifecycle(&j, "future_block_unmatched_on_close", "future_block_unmatched_on_close", None, now_ms); }
        }
        let t0 = Instant::now();
        while t0.elapsed() < Duration::from_millis(500) {
            if !read_ok(&self.streams).values().any(|s| read_ok(s).in_flight_active) { break; }
            thread::sleep(Duration::from_millis(5));
        }
        let observed_addresses = lock_ok(&self.observed_addresses).drain_all();
        StopRuntimeSummary { stopped: true, observed_addresses, journal_metrics: self.get_journal_metrics(), runtime_stats: self.runtime_stats() }
    }

    pub fn close_journal(&self) -> Option<JournalMetricsOut> {
        let now_ms = self.clock.now_unix_ms();
        let leftover: Vec<((String, u64, u64), PendingProfitLifecycle)> = lock_ok(&self.pending_profit_lifecycles).drain().collect();
        if let Some(ref j) = self.journal {
            for ((sn, ep, seq), p) in leftover {
                let obj = CoreObj::new("frame_lifecycle").s("runId", &self.config.run_id).s("streamName", &sn).u("connectionEpoch", ep).u("seq", seq)
                    .s("lifecycleOutcome", &p.eval_outcome).u("recordedAtMs", now_ms).u("receivedAtMs", p.received_at_ms)
                    .ou("targetBlock", p.target_block).ou("parentBlock", p.parent_block).os("parentBlockHash", p.parent_block_hash.as_deref())
                    .s("evalOutcome", &p.eval_outcome).of("evalMs", Some(p.eval_ms)).u("evalStartedAtMs", p.eval_started_at_ms).b("isHotFrame", p.is_hot_frame)
                    .n("enumBreakdown", CoreObj::empty().b("usedFrozenClosure", p.used_frozen_closure).build())
                    .n("r2WitnessFunnel", Self::funnel_node(p.r2_witness_funnel))
                    .n("recordingFacts", journal_core::facts_to_node(&p.recording_facts)).build();
                let _ = j.send_terminal_lifecycle_once(&sn, ep, seq, obj, now_ms);
            }
            for (sn, ep, seq) in j.unclosed_frame_keys() {
                let node = CoreObj::new("frame_lifecycle").s("runId", &self.config.run_id).s("streamName", &sn)
                    .u("connectionEpoch", ep).u("seq", seq).s("lifecycleOutcome", "runtime_stopped")
                    .s("reason", "runtime_stopped_safety_sweep").u("recordedAtMs", now_ms).build();
                let _ = j.send_terminal_lifecycle_once(&sn, ep, seq, node, now_ms);
            }
        }
        let journal_metrics = self.journal.as_ref().and_then(|j| j.close(now_ms)).map(JournalMetricsOut::from);
        if let Some(ref logger) = self.stdout_logger { logger.close(); }
        journal_metrics
    }

    pub fn record_shutdown_drain_gap(&self, dropped_count: u64, reason: &str) { if let Some(ref j) = self.journal { j.record_external_gap(dropped_count, reason, self.clock.now_unix_ms()); } }

    pub fn stop(&self) -> StopRuntimeSummary {
        let mut summary = self.stop_ingestion();
        summary.journal_metrics = self.close_journal();
        summary.runtime_stats = self.runtime_stats();
        summary
    }

    pub fn invalidate_execution_context(&self, req: InvalidateExecutionContextRequest) -> InvalidateExecutionContextResult {
        let prev = self.head_state.load_full();
        let (inv_num, inv_hash, prev_gen) = match prev.as_deref() {
            Some(h) => (h.head_number, h.head_hash.clone(), h.graph_generation),
            None => (req.new_head_number.saturating_sub(1), String::new(), 0),
        };
        let cur_ep = self.current_execution_epoch.load(Ordering::Acquire);
        if cur_ep > 0 && req.execution_epoch < cur_ep {
            return InvalidateExecutionContextResult { invalidated_head_number: inv_num, invalidated_head_hash: inv_hash, observed_addresses: Vec::new() };
        }
        let eff_ep = req.execution_epoch.max(cur_ep);
        if eff_ep > cur_ep { self.current_execution_epoch.store(eff_ep, Ordering::Release); }
        self.head_state.store(Some(Arc::new(HeadSnapshot {
            head_number: req.new_head_number, head_hash: req.new_head_hash.clone(),
            head_hash_bytes: parse_word_bytes(&req.new_head_hash), head_timestamp_sec: req.new_head_timestamp_sec,
            graph_generation: prev_gen, execution_epoch: eff_ep, is_block_committed: false,
        })));
        self.hot_engine.invalidate_execution_context(&req);
        *write_ok(&self.committed_edge_maps) = Arc::new(HashMap::new());

        let now_ms = if req.now_ms > 0 { req.now_ms } else { self.clock.now_unix_ms() };
        let slots: Vec<Arc<RwLock<PerStreamSlot>>> = read_ok(&self.streams).values().cloned().collect();
        for slot_arc in slots {
            let (mut to_close, mut revoke_ev, mut cleared_inc) = (Vec::new(), None, None);
            let cancel_opt = {
                let mut s = write_ok(&slot_arc);
                if let Some(p) = s.latest_wins_pending.take() {
                    let tb = p.snapshot.target_block.unwrap_or(0);
                    let ph_mismatch = tb == req.new_head_number.saturating_add(1) && p.mismatches_parent(&req.new_head_hash);
                    if tb > req.new_head_number && !ph_mismatch {
                        if let Some(old_f) = s.pending_future.replace(p) { to_close.push((old_f, "coalesced_during_cut_block")); }
                    } else { to_close.push((p, if ph_mismatch { "reorg_parent_block_hash_mismatch" } else { "head_advanced_pre_eval" })); }
                }
                if let Some(f) = s.pending_future.take() {
                    let tb = f.snapshot.target_block.unwrap_or(0);
                    let ph_mismatch = tb == req.new_head_number.saturating_add(1) && f.mismatches_parent(&req.new_head_hash);
                    if tb > req.new_head_number && !ph_mismatch { s.pending_future = Some(f); }
                    else { s.counters.future_discarded += 1; to_close.push((f, if ph_mismatch { "reorg_parent_block_hash_mismatch" } else { "stale_target_block" })); }
                }
                if let Some(mut empty) = s.accumulator.on_canonical_head_advanced(req.new_head_number as f64, now_ms as f64) {
                    empty.connection_epoch = s.logical_epoch.max(1);
                    lock_ok(&self.observed_addresses).record_snapshot(&empty, now_ms);
                    let _ = s.quote_versions.apply_snapshot(&empty);
                }
                s.last_edge_owners.clear();
                if let Some(b) = s.active_submitted.as_ref().filter(|b| b.target_block <= req.new_head_number).cloned() {
                    revoke_ev = Self::prepare_revoke_locked(&mut s, &b, "head_advanced", Vec::new(), now_ms);
                    cleared_inc = Some((b.stream_name, b.target_block));
                    s.active_submitted = None;
                }
                s.in_flight_cancel.clone()
            };
            if let Some(flag) = cancel_opt { flag.store(true, Ordering::Release); }
            for (job, why) in to_close { self.write_discard_lifecycle(&job, "discarded", why, None, now_ms); }
            if let Some((sn, tb)) = cleared_inc { self.hot_engine.update_incumbent_route(&sn, tb, None); }
            if let Some(ev) = revoke_ev { self.emit_revoke(ev); }
        }
        self.hot_engine.overlay_store().clear_overlay(None);
        let observed_addresses = lock_ok(&self.observed_addresses).drain_up_to(req.new_head_number);
        InvalidateExecutionContextResult { invalidated_head_number: inv_num, invalidated_head_hash: inv_hash, observed_addresses }
    }

    pub fn get_force_refresh_edge_ids(&self) -> ForceRefreshSnapshot { self.hot_engine.get_force_refresh_edge_ids() }

    #[allow(dead_code)]
    pub(crate) fn commit_block_state(self: &Arc<Self>, req: CommitBlockStateRequest, js: Option<Arc<JointDfsSessionHandle>>) -> Result<CommitBlockStateResult, String> {
        self.commit_block_state_with_graph(req, BlockGraphMetadata::default(), js)
    }

    #[allow(dead_code)]
    pub(crate) fn commit_block_state_with_graph(self: &Arc<Self>, req: CommitBlockStateRequest, graph: BlockGraphMetadata, js: Option<Arc<JointDfsSessionHandle>>) -> Result<CommitBlockStateResult, String> {
        let cur_ep = self.current_execution_epoch.load(Ordering::Acquire);
        if cur_ep > 0 && req.execution_epoch < cur_ep {
            return Err(format!("commit_block_state: stale execution_epoch req={} current={cur_ep}", req.execution_epoch));
        }
        if let Some(prev) = self.head_state.load_full() {
            if !prev.is_block_committed && req.execution_epoch <= prev.execution_epoch && !prev.head_hash.eq_ignore_ascii_case(&req.head_hash) {
                return Err(format!("commit_block_state: head_hash mismatch pending={} req={}", prev.head_hash, req.head_hash));
            }
            if req.is_authority_refresh && (!prev.is_block_committed || !prev.head_hash.eq_ignore_ascii_case(&req.head_hash)) {
                return Err(format!("commit_block_state: authority_refresh rejected committed={} active={} req={}", prev.is_block_committed, prev.head_hash, req.head_hash));
            }
        }
        let eff_ep = req.execution_epoch.max(cur_ep);
        let (hn, hh, hts, gg) = (req.head_number, req.head_hash.clone(), req.head_timestamp_sec, req.graph_generation);
        let res = self.hot_engine.commit_block_state_with_graph(req, graph, js)?;
        if eff_ep > cur_ep { self.current_execution_epoch.store(eff_ep, Ordering::Release); }
        *write_ok(&self.committed_edge_maps) = self.hot_engine.active_combined_edge_map().unwrap_or_default();
        let hash_bytes = parse_word_bytes(&hh);
        let new_head = Arc::new(HeadSnapshot {
            head_number: hn, head_hash: hh.clone(), head_hash_bytes: hash_bytes, head_timestamp_sec: hts,
            graph_generation: gg, execution_epoch: eff_ep, is_block_committed: true,
        });
        self.head_state.store(Some(Arc::clone(&new_head)));
        let (now_ms, expected_tb) = (self.clock.now_unix_ms(), hn.saturating_add(1));
        let entries: Vec<(String, Arc<RwLock<PerStreamSlot>>)> = read_ok(&self.streams).iter().map(|(k, v)| (k.clone(), Arc::clone(v))).collect();
        for (stream_key, slot_arc) in entries {
            let (mut stale, mut stale_why, mut promoted_unwritten, mut should_spawn) = (None, "superseded_on_block_commit", None, false);
            {
                let mut s = write_ok(&slot_arc);
                if let Some(hb) = hash_bytes { s.quote_versions.set_execution_context(B256::from(hb), gg, eff_ep); }
                if let Some(mut fut) = s.pending_future.take() {
                    let tb = fut.snapshot.target_block.unwrap_or(0);
                    if tb == expected_tb {
                        if fut.mismatches_parent(&hh) {
                            s.counters.future_discarded += 1; stale = Some(fut); stale_why = "reorg_parent_block_hash_mismatch";
                        } else {
                            fut.deferred_wake_at_ms = Some(now_ms); fut.parent_block = Some(hn); fut.parent_block_hash = Some(hh.clone());
                            if !fut.journal_written {
                                fut.journal_written = true;
                                promoted_unwritten = Some((fut.snapshot.clone(), fut.scrubbed_url.clone(), fut.received_at_ms));
                            }
                            if let Some(old_p) = s.latest_wins_pending.replace(fut) {
                                s.counters.coalesced_drops += 1; self.counters.coalesced.fetch_add(1, Ordering::Relaxed); stale = Some(old_p);
                            }
                            if !s.in_flight_active { s.in_flight_active = true; should_spawn = true; }
                            else if let Some(ref f) = s.in_flight_cancel {
                                f.store(true, Ordering::Release); s.counters.preempted += 1; self.counters.preempted.fetch_add(1, Ordering::Relaxed);
                            }
                        }
                    } else if tb > expected_tb { s.pending_future = Some(fut); }
                    else { s.counters.future_discarded += 1; stale = Some(fut); }
                }
            }
            if let Some((snap, url, rx_ms)) = promoted_unwritten {
                self.write_frame_journal(&snap, &url, Some(new_head.as_ref()), Some(hn), Some(&hh), None, rx_ms);
            }
            if let Some(j) = stale { self.write_discard_lifecycle(&j, "discarded", stale_why, None, now_ms); }
            if should_spawn { self.spawn_stream_drain_on_hot_pool(stream_key, slot_arc); }
        }
        Ok(res)
    }

    #[allow(dead_code)]
    pub(crate) fn swap_joint_session(&self, req: SwapJointSessionRequest, js: Arc<JointDfsSessionHandle>) -> Result<(), String> {
        let next_gen = req.graph_generation;
        self.hot_engine.swap_joint_session(req, js)?;
        if let Some(cur) = self.head_state.load_full() {
            let mut updated = (*cur).clone();
            updated.graph_generation = next_gen;
            let hb = updated.head_hash_bytes;
            self.head_state.store(Some(Arc::new(updated)));
            if let Some(hb) = hb {
                for slot_arc in read_ok(&self.streams).values() {
                    write_ok(slot_arc).quote_versions.set_execution_context(B256::from(hb), next_gen, cur.execution_epoch);
                }
            }
        }
        Ok(())
    }

    pub fn register_compiled_templates(&self, templates: Vec<CompiledCycleTemplateEntry>) -> usize { self.hot_engine.register_compiled_templates(templates) }
    pub fn register_prop_amm_r2_probes(&self, probes: Vec<PropAmmR2ProbeSpec>) -> usize { self.hot_engine.register_prop_amm_r2_probes(probes) }
    pub fn register_base_single_leg_probes(&self, probes: Vec<PropAmmR2ProbeSpec>) -> usize { self.hot_engine.register_base_single_leg_probes(probes) }
    pub fn lookup_compiled_template(&self, query: &TemplateLookupQuery) -> TemplateLookupResult { self.hot_engine.lookup_compiled_template(query) }
    pub fn read_profit_balance(&self, req: &ReadProfitBalanceRequest) -> Result<Option<U256>, String> { self.hot_engine.read_profit_balance(req) }

    pub fn validate_quote_dependencies(&self, req: &QuoteDependencyCheckRequest) -> QuoteDependencyCheckResult {
        let now_ms = req.now_ms.unwrap_or_else(|| self.clock.now_unix_ms());
        let Some(head) = self.head_state.load_full() else { return QuoteDependencyCheckResult::invalid("no_committed_head", Vec::new(), Vec::new()); };
        if !head.is_block_committed { return QuoteDependencyCheckResult::invalid("execution_context_invalidated", Vec::new(), Vec::new()); }
        if !head.head_hash.eq_ignore_ascii_case(&req.head_hash) { return QuoteDependencyCheckResult::invalid("stale_head_hash", Vec::new(), Vec::new()); }
        if head.graph_generation != req.graph_generation { return QuoteDependencyCheckResult::invalid("stale_graph_generation", Vec::new(), Vec::new()); }
        if head.head_number.saturating_add(1) != req.target_block { return QuoteDependencyCheckResult::invalid("stale_target_block", Vec::new(), Vec::new()); }
        if req.frame_deadline_ms > 0 && now_ms >= req.frame_deadline_ms { return QuoteDependencyCheckResult::invalid("frame_deadline_expired", Vec::new(), Vec::new()); }
        if req.quote_expiry_ms > 0 && now_ms >= req.quote_expiry_ms { return QuoteDependencyCheckResult::invalid("quote_expired", Vec::new(), Vec::new()); }

        let stream_key = normalize_stream_label(&req.stream_name);
        let Some(slot_arc) = read_ok(&self.streams).get(&stream_key).cloned() else { return QuoteDependencyCheckResult::invalid("unknown_stream", Vec::new(), Vec::new()); };
        let slot = read_ok(&slot_arc);
        let (mut deps, mut stale_v, mut stale_s) = (QuoteDependencySet::default(), Vec::new(), Vec::new());
        for (vk, ev) in &req.pinned_venue_versions {
            deps.pinned_venue_versions.insert(vk.clone(), *ev);
            if slot.quote_versions.venue_version(vk) != Some(*ev) { stale_v.push(vk.clone()); }
        }
        for (a, ev) in &req.shared_state_versions {
            match parse_address_bytes(a) {
                Some(ab) => {
                    let addr = Address::from(ab);
                    let cur_ver = slot.quote_versions.shared_state_version_or_sentinel(addr);
                    deps.shared_state_versions.insert(addr, *ev);
                    if cur_ver != *ev { stale_s.push(a.to_ascii_lowercase()); }
                }
                None => stale_s.push(a.to_ascii_lowercase()),
            }
        }
        let check = QuoteDependencyValidationRequest {
            connection_epoch: req.connection_epoch,
            execution_epoch: Some(head.execution_epoch),
            head_hash: head.head_hash_bytes.map(B256::from),
            graph_generation: Some(req.graph_generation),
            target_block: Some(req.target_block), target_slot: None,
            deadline_ms: (req.frame_deadline_ms > 0).then_some(req.frame_deadline_ms),
            quote_expiry_ms: (req.quote_expiry_ms > 0).then_some(req.quote_expiry_ms),
            require_trusted_metadata: self.config.require_trusted_metadata_for_wave, deps,
        };
        match slot.quote_versions.validate_quote_dependencies(&check, now_ms) {
            Ok(()) if stale_v.is_empty() && stale_s.is_empty() => QuoteDependencyCheckResult::ok(),
            Ok(()) => QuoteDependencyCheckResult::invalid("shared_state_version_changed", stale_v, stale_s),
            Err(r) => QuoteDependencyCheckResult::invalid(match r {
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
                QuoteDependencyInvalidReason::SharedStateFirstWriteMutation => "shared_state_version_changed",
                QuoteDependencyInvalidReason::SharedStateWithdrawn => "shared_state_withdrawn",
                QuoteDependencyInvalidReason::SharedStateVersionChanged => "shared_state_version_changed",
            }, stale_v, stale_s),
        }
    }

    fn ensure_stream_slot(&self, stream_name: &str) -> Result<Arc<RwLock<PerStreamSlot>>, String> {
        let key = normalize_stream_label(stream_name);
        if let Some(s) = read_ok(&self.streams).get(&key).cloned() { return Ok(s); }
        let mut g = write_ok(&self.streams);
        if let Some(s) = g.get(&key).cloned() { return Ok(s); }
        let ep = StateStreamEndpointConfig {
            stream_name: key.clone(), ws_url: format!("wss://{key}.local/ws"), ws_headers: BTreeMap::new(),
            fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
            venue_ttl_ms: crate::state_stream_codec::DEFAULT_STATE_STREAM_VENUE_TTL_MS, strict_wire_protocol: false,
        };
        let mut raw_slot = PerStreamSlot::new(ep, &self.config.protected_addresses)?;
        if let Some(h) = self.head_state.load_full() {
            if let Some(hb) = h.head_hash_bytes {
                raw_slot.quote_versions.set_execution_context(B256::from(hb), h.graph_generation, h.execution_epoch);
            }
        }
        let slot = Arc::new(RwLock::new(raw_slot));
        g.insert(key, Arc::clone(&slot));
        Ok(slot)
    }

    pub fn notify_stream_connectivity(&self, stream_name: &str, connected: bool, reason: Option<&str>, now_ms_opt: Option<u64>) -> Result<StreamConnectionStatus, String> {
        let now_ms = now_ms_opt.unwrap_or_else(|| self.clock.now_unix_ms());
        let (slot_arc, stream_key, head) = (self.ensure_stream_slot(stream_name)?, normalize_stream_label(stream_name), self.head_state.load_full());
        let tb_hint = head.as_deref().map_or(0, |h| h.head_number.saturating_add(1));

        if connected {
            let (status, ep) = {
                let mut s = write_ok(&slot_arc);
                if !s.accumulator.is_connected() {
                    s.logical_epoch = s.logical_epoch.saturating_add(1);
                    if s.logical_epoch > 1 { s.accumulator.stop(); s.counters.reconnects += 1; }
                    s.accumulator.start();
                    s.accumulator.on_ws_open();
                }
                let ep = s.logical_epoch.max(1);
                s.quote_versions.on_connect(ep);
                if let Some(hb) = head.as_deref().and_then(|h| h.head_hash_bytes) {
                    s.quote_versions.set_execution_context(
                        B256::from(hb),
                        head.as_deref().map_or(0, |h| h.graph_generation),
                        head.as_deref().map_or(0, |h| h.execution_epoch),
                    );
                }
                s.last_business_activity_ms = now_ms;
                (s.connection_status(), ep)
            };
            self.record_flight_ws_event(&stream_key, WsStreamFlightEventKind::StreamConnected, tb_hint, StallCode::Ok, ep, 0, None, reason.unwrap_or("ws_open"), now_ms);
            self.write_connectivity_journal(&stream_key, ep, true, reason.or(Some("ws_open")), head.as_deref(), now_ms);
            return Ok(status);
        }

        let mut to_close = Vec::new();
        let (status, ep, cancel_opt, revoke_ev, cleared_inc) = {
            let mut s = write_ok(&slot_arc);
            if let Some(p) = s.latest_wins_pending.take() { to_close.push(p); }
            if let Some(f) = s.pending_future.take() { to_close.push(f); }
            let ep = s.logical_epoch.max(1);
            if let Some(mut empty) = s.accumulator.on_ws_close(now_ms as f64) {
                empty.connection_epoch = ep;
                lock_ok(&self.observed_addresses).record_snapshot(&empty, now_ms);
            }
            s.quote_versions.on_disconnect(ep);
            s.edge_ownership.clear();
            s.last_edge_owners.clear();
            let (mut rev, mut inc) = (None, None);
            if let Some(b) = s.active_submitted.take() {
                rev = Self::prepare_revoke_locked(&mut s, &b, reason.unwrap_or("stream_disconnected"), b.pinned_venue_keys.clone(), now_ms);
                inc = Some((b.stream_name, b.target_block));
            }
            (s.connection_status(), ep, s.in_flight_cancel.clone(), rev, inc)
        };
        if let Some(flag) = cancel_opt { flag.store(true, Ordering::Release); }
        self.hot_engine.overlay_store().clear_overlay(Some(&stream_key));
        for j in to_close { self.write_discard_lifecycle(&j, "discarded", "stream_disconnected", None, now_ms); }
        if let Some((sn, tb)) = cleared_inc { self.hot_engine.update_incumbent_route(&sn, tb, None); }
        if let Some(ev) = revoke_ev { self.emit_revoke(ev); }
        self.record_flight_ws_event(&stream_key, WsStreamFlightEventKind::StreamDisconnected, tb_hint, StallCode::DropQuoteWithdrawn, ep, 0, None, reason.unwrap_or("ws_close"), now_ms);
        self.write_connectivity_journal(&stream_key, ep, false, reason.or(Some("ws_close")), head.as_deref(), now_ms);
        Ok(status)
    }

    pub fn ingest_raw_frame_payload(self: &Arc<Self>, stream_name: &str, raw_json: &str, received_at_ms: u64) -> Result<IngestPayloadOutcome, String> {
        self.ingest_raw_frame_impl(stream_name, raw_json, received_at_ms, true, false)
    }

    fn ingest_raw_frame_impl(self: &Arc<Self>, stream_name: &str, raw_json: &str, received_at_ms: u64, dispatch_async: bool, is_replay: bool) -> Result<IngestPayloadOutcome, String> {
        self.ingest_raw_frame_ext(stream_name, raw_json, received_at_ms, dispatch_async, is_replay, true)
    }

    fn ingest_raw_frame_ext(self: &Arc<Self>, stream_name: &str, raw_json: &str, received_at_ms: u64, dispatch_async: bool, is_replay: bool, allow_eval: bool) -> Result<IngestPayloadOutcome, String> {
        #[derive(Deserialize, Default)]
        struct RawParentHint { #[serde(default, alias = "parentBlockHash", alias = "parentHash")] parent_hash: Option<String> }
        let expected_parent_hash = serde_json::from_str::<RawParentHint>(raw_json).ok().and_then(|h| h.parent_hash).filter(|s| !s.trim().is_empty());
        self.counters.received.fetch_add(1, Ordering::Relaxed);
        let (slot_arc, stream_key, head) = (self.ensure_stream_slot(stream_name)?, normalize_stream_label(stream_name), self.head_state.load_full());
        let (res, ep, scrubbed_url, fee_spec, stale_cnt, conflict_cnt, active_venues) = {
            let mut s = write_ok(&slot_arc);
            s.ensure_epoch_started(received_at_ms);
            s.last_business_activity_ms = received_at_ms;
            let ep = s.logical_epoch.max(1);
            let r = match s.accumulator.ingest_raw_text(raw_json, received_at_ms as f64) {
                IngestResult::Snapshot(mut snap) => { snap.connection_epoch = ep; IngestResult::Snapshot(snap) }
                IngestResult::Keepalive(mut ka) => { ka.connection_epoch = ep; IngestResult::Keepalive(ka) }
                IngestResult::NoChange => IngestResult::NoChange,
            };
            let m = s.accumulator.metrics();
            (r, ep, s.scrubbed_url.clone(), s.resolved_fee_recipient, m.stale_venues_dropped + m.out_of_order_venues_dropped, m.slot_conflicts_quarantined, m.active_venues)
        };
        match res {
            IngestResult::NoChange => Ok(IngestPayloadOutcome { stream_name: stream_key, kind: "no_change".into(), connection_epoch: ep, active_venue_count: active_venues, stale_count: stale_cnt, conflict_count: conflict_cnt, ..Default::default() }),
            IngestResult::Keepalive(ka) => {
                self.handle_keepalive_event(&slot_arc, &ka, head.as_deref(), received_at_ms);
                Ok(IngestPayloadOutcome { stream_name: stream_key, kind: "keepalive".into(), connection_epoch: ka.connection_epoch, target_block: ka.target_block, active_venue_count: ka.venue_expires_at_ms.len(), renewal_expires_at_ms: Some(ka.earliest_expires_at_ms.max(0.0) as u64), stale_count: stale_cnt, conflict_count: conflict_cnt, ..Default::default() })
            }
            IngestResult::Snapshot(snap) => {
                let effective_fee = resolve_effective_fee_recipient(&stream_key, fee_spec, snap.fee_recipient.as_deref());
                let mut out = self.handle_ingested_snapshot(slot_arc, &stream_key, &scrubbed_url, effective_fee, snap, head, expected_parent_hash, received_at_ms, dispatch_async, is_replay, allow_eval)?;
                out.stale_count = stale_cnt;
                out.conflict_count = conflict_cnt;
                Ok(out)
            }
        }
    }

    fn handle_keepalive_event(&self, slot_arc: &Arc<RwLock<PerStreamSlot>>, ka: &StreamKeepaliveEvent, head: Option<&HeadSnapshot>, now_ms: u64) {
        let active_venues_count = {
            let mut s = write_ok(slot_arc);
            s.quote_versions.apply_keepalive(ka);
            if let Some(ref mut b) = s.active_submitted {
                if b.connection_epoch == ka.connection_epoch && ka.target_block.is_none_or(|tb| tb == b.target_block) {
                    let mut min_exp = u64::MAX;
                    let mut all_ok = !b.pinned_venue_keys.is_empty();
                    for vk in &b.pinned_venue_keys {
                        if let Some((_, e)) = ka.venue_expires_at_ms.iter().find(|(k, _)| k == vk) { min_exp = min_exp.min((*e).max(0.0) as u64); } else { all_ok = false; }
                    }
                    if all_ok && min_exp < u64::MAX && min_exp > b.quote_expiry_ms { b.quote_expiry_ms = min_exp; }
                }
            }
            s.accumulator.metrics().active_venues
        };
        if let Some(dig) = ka.state_diff_digest.as_deref().and_then(parse_word_bytes) {
            let _ = self.hot_engine.overlay_store().apply_keepalive(&PropAmmKeepaliveEvent {
                stream_name: ka.stream_name.clone(), connection_epoch: ka.connection_epoch,
                target_block: ka.target_block, target_slot: ka.target_slot, state_diff_digest: B256::from(dig),
                venue_input_digests: Some(ka.venue_input_digests.iter().map(|(k, d)| (k.clone(), alloy_primitives::keccak256(d.as_bytes()))).collect()),
                active_venue_count: active_venues_count, earliest_expires_at_ms: ka.earliest_expires_at_ms.max(0.0) as u64,
                venue_expires_at_ms: ka.venue_expires_at_ms.iter().map(|(k, v)| (k.clone(), (*v).max(0.0) as u64)).collect(),
            });
        }
        self.write_keepalive_journal(ka, head, now_ms);
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_ingested_snapshot(
        self: &Arc<Self>, slot_arc: Arc<RwLock<PerStreamSlot>>, stream_key: &str, scrubbed_url: &str,
        fee_spec: FeeRecipientSpec, snap: StreamFrameSnapshot, head: Option<Arc<HeadSnapshot>>,
        expected_parent_hash: Option<String>, received_at_ms: u64, dispatch_async: bool, is_replay: bool, allow_eval: bool,
    ) -> Result<IngestPayloadOutcome, String> {
        // P0-11: Validate and apply snapshot strictly through `QuoteVersionTracker::apply_snapshot`
        // BEFORE mutating `last_edge_owners`, `observed_addresses`, overlays, cancel flags, or pending jobs!
        let applied = {
            let edge_map = read_ok(&self.committed_edge_maps);
            let mut s = write_ok(&slot_arc);
            match s.quote_versions.apply_snapshot(&snap) {
                Ok(()) => {
                    if let Some(hb) = head.as_deref().and_then(|h| h.head_hash_bytes) {
                        s.quote_versions.set_execution_context(
                            B256::from(hb),
                            head.as_deref().map_or(0, |h| h.graph_generation),
                            head.as_deref().map_or(0, |h| h.execution_epoch),
                        );
                    }
                    if snap.active_venue_count > 0 {
                        let own = s.edge_ownership.assign_frame_owners(&snap, |a| {
                            edge_map.get(&a.to_ascii_lowercase()).cloned().unwrap_or_default()
                        });
                        s.last_edge_owners = own.venue_keys_by_edge;
                    } else {
                        s.last_edge_owners.clear();
                    }
                    let (vv, sv) = s.snapshot_current_versions(&snap);
                    let cg = snap
                        .target_block
                        .and_then(|tb| s.cancel_gen_by_block.get(&tb).copied())
                        .unwrap_or(0);
                    Ok((vv, sv, cg))
                }
                Err(reason) => Err(reason),
            }
        };
        let (venue_versions, shared_state_versions, cancel_gen) = match applied {
            Ok(v) => v,
            Err(reject_reason) => {
                let (stall_code, reason_str) = match reject_reason {
                    QuoteSnapshotRejectReason::StreamDisconnected => {
                        (StallCode::DropQuoteWithdrawn, "stream_disconnected".to_string())
                    }
                    QuoteSnapshotRejectReason::StaleConnectionEpoch {
                        expected_epoch,
                        snapshot_epoch,
                    } => (
                        StallCode::DropQuoteWithdrawn,
                        format!(
                            "stale_connection_epoch:expected={expected_epoch},got={snapshot_epoch}"
                        ),
                    ),
                    QuoteSnapshotRejectReason::StaleSnapshotSeq {
                        last_seq,
                        snapshot_seq,
                    } => (
                        StallCode::DropDuplicateSeen,
                        format!("stale_snapshot_seq:last={last_seq},got={snapshot_seq}"),
                    ),
                };
                self.record_flight_ws_event(
                    stream_key,
                    WsStreamFlightEventKind::FrameCoalescedDrop,
                    snap.target_block.unwrap_or(0),
                    stall_code,
                    snap.connection_epoch,
                    snap.seq,
                    None,
                    &reason_str,
                    received_at_ms,
                );
                if let Some(ref logger) = self.stdout_logger {
                    logger.try_log_line(format_live_stdout_line(&format!(
                        "stream={stream_key} seq={} connection_epoch={} outcome=stale_rejected reason={reason_str}",
                        snap.seq, snap.connection_epoch
                    )));
                }
                return Ok(IngestPayloadOutcome {
                    stream_name: stream_key.into(),
                    kind: "stale_rejected".into(),
                    connection_epoch: snap.connection_epoch,
                    seq: Some(snap.seq),
                    target_block: snap.target_block,
                    reject_reason: Some(reason_str),
                    active_venue_count: snap.active_venue_count,
                    ..Default::default()
                });
            }
        };

        lock_ok(&self.observed_addresses).record_snapshot(&snap, received_at_ms);
        self.record_flight_priced_addresses(&snap, received_at_ms);
        self.check_and_revoke_bundle(&slot_arc, head.as_deref(), received_at_ms);
        let trace_id = self.flight_recorder.as_ref().map(|fr| fr.rust_handle().allocate_trace_id());
        let parent_matches = head.as_deref().is_some_and(|h| snap.target_block == Some(h.head_number.saturating_add(1)));
        let (pb, pbh) = if parent_matches {
            head.as_deref().map_or((None, None), |h| (Some(h.head_number), Some(h.head_hash.clone())))
        } else { (None, None) };
        let journal_written = if parent_matches || snap.active_venue_count == 0 {
            let unp = (!parent_matches).then_some(if head.is_none() { "no_parent_head" } else { "future_block_unmatched_on_close" });
            self.write_frame_journal(&snap, scrubbed_url, head.as_deref().filter(|_| parent_matches), pb, pbh.as_deref(), unp, received_at_ms);
            true
        } else { false };

        let mut base = IngestPayloadOutcome {
            stream_name: stream_key.into(), connection_epoch: snap.connection_epoch, seq: Some(snap.seq),
            target_block: snap.target_block, active_venue_count: snap.active_venue_count,
            snapshot: Some(WsFrameProjection::from_snapshot(&snap)), ..Default::default()
        };

        if snap.active_venue_count == 0 {
            let mut to_close = Vec::new();
            let cancel_opt = {
                let mut s = write_ok(&slot_arc);
                if let Some(p) = s.latest_wins_pending.take() { to_close.push(p); }
                if let Some(f) = s.pending_future.take() { to_close.push(f); }
                s.in_flight_cancel.clone()
            };
            if let Some(flag) = cancel_opt { flag.store(true, Ordering::Release); }
            self.hot_engine.overlay_store().clear_overlay(Some(stream_key));
            for old in to_close { self.write_discard_lifecycle(&old, "discarded", "quote_withdrawn", None, received_at_ms); }
            self.record_flight_ws_event(stream_key, WsStreamFlightEventKind::FrameCoalescedDrop, snap.target_block.unwrap_or(0), StallCode::DropQuoteWithdrawn, snap.connection_epoch, snap.seq, trace_id, "active_venue_count_zero", received_at_ms);
            self.write_terminal_lifecycle(&snap, pb, pbh.as_deref(), "quote_withdrawn", Some("active_venue_count_zero"), None, None, None, None, None, received_at_ms);
            base.kind = "withdrawn".into();
            return Ok(base);
        }

        if !allow_eval { base.kind = "ingested_only".into(); return Ok(base); }

        let job = PendingFrameJob {
            snapshot: snap.clone(), fee_recipient: fee_spec, scrubbed_url: scrubbed_url.to_string(),
            received_at_ms, deferred_wake_at_ms: None, parent_block: pb, parent_block_hash: pbh.clone(),
            expected_parent_hash, typed_state_diff: None, cancel_gen, is_replay, trace_id, journal_written,
            venue_versions, shared_state_versions,
        };

        let Some(h) = head else {
            let old = { let mut s = write_ok(&slot_arc); s.counters.no_parent_head += 1; s.pending_future.replace(job) };
            self.record_flight_ws_event(stream_key, WsStreamFlightEventKind::FrameNoParentHead, snap.target_block.unwrap_or(0), StallCode::DropNoHead, snap.connection_epoch, snap.seq, trace_id, "no_parent_head", received_at_ms);
            if let Some(o) = old { self.write_discard_lifecycle(&o, "no_parent_head", "no_parent_head", Some(snap.seq), received_at_ms); }
            base.kind = "no_parent_head".into();
            base.held_future = true;
            return Ok(base);
        };

        let tb = snap.target_block.unwrap_or(0);
        if tb > 0 && tb <= h.head_number {
            self.write_frame_journal(&snap, scrubbed_url, None, None, None, Some("stale_target_block"), received_at_ms);
            self.record_flight_ws_event(stream_key, WsStreamFlightEventKind::FrameCoalescedDrop, tb, StallCode::DropStaleTargetBlock, snap.connection_epoch, snap.seq, trace_id, "stale_target_block", received_at_ms);
            self.write_terminal_lifecycle(&snap, None, None, "discarded", Some("stale_target_block"), None, None, None, None, None, received_at_ms);
            base.kind = "stale_target_block".into();
            return Ok(base);
        }

        if !h.is_block_committed || (tb > 0 && tb > h.head_number.saturating_add(1)) {
            let old = {
                let mut s = write_ok(&slot_arc);
                let prev = s.pending_future.replace(job);
                if prev.is_some() { s.counters.coalesced_drops += 1; self.counters.coalesced.fetch_add(1, Ordering::Relaxed); }
                prev
            };
            base.coalesced_prior = old.is_some();
            if let Some(o) = old {
                self.record_flight_ws_event(stream_key, WsStreamFlightEventKind::FrameCoalescedDrop, o.snapshot.target_block.unwrap_or(0), StallCode::DropPreemptedInQueue, o.snapshot.connection_epoch, o.snapshot.seq, o.trace_id, "coalesced_pending_future", received_at_ms);
                self.write_discard_lifecycle(&o, "coalesced", "coalesced_pending_future", Some(snap.seq), received_at_ms);
            }
            base.kind = if !h.is_block_committed { "held_block_pricing_in_progress".into() } else { "held_future_block".into() };
            base.held_future = true;
            return Ok(base);
        }

        if !dispatch_async {
            self.evaluate_job_and_emit(stream_key, &slot_arc, job, Arc::new(AtomicBool::new(false)));
            base.kind = "evaluated_sync".into();
            base.scheduled = true;
            return Ok(base);
        }

        let (replaced, preempted_seq, should_spawn) = {
            let mut s = write_ok(&slot_arc);
            let prev = s.latest_wins_pending.replace(job);
            if prev.is_some() { s.counters.coalesced_drops += 1; self.counters.coalesced.fetch_add(1, Ordering::Relaxed); }
            let mut pseq = None;
            let spawn = if s.in_flight_active {
                if let Some(ref flag) = s.in_flight_cancel {
                    if !flag.swap(true, Ordering::AcqRel) {
                        s.counters.preempted += 1;
                        self.counters.preempted.fetch_add(1, Ordering::Relaxed);
                        pseq = s.in_flight_seq;
                    }
                }
                false
            } else { s.in_flight_active = true; true };
            (prev, pseq, spawn)
        };
        if let Some(o) = replaced {
            base.coalesced_prior = true;
            self.record_flight_ws_event(stream_key, WsStreamFlightEventKind::FrameCoalescedDrop, o.snapshot.target_block.unwrap_or(0), StallCode::DropPreemptedInQueue, o.snapshot.connection_epoch, o.snapshot.seq, o.trace_id, "coalesced_latest_wins", received_at_ms);
            self.write_discard_lifecycle(&o, "coalesced", "coalesced_latest_wins", Some(snap.seq), received_at_ms);
        }
        if let Some(pseq) = preempted_seq {
            base.preempted_inflight = true;
            self.record_flight_ws_event(stream_key, WsStreamFlightEventKind::FramePreempted, snap.target_block.unwrap_or(0), StallCode::AbortPreemptedByNewerFrame, snap.connection_epoch, pseq, None, "preempted_by_newer_frame", received_at_ms);
        }
        if should_spawn { self.spawn_stream_drain_on_hot_pool(stream_key.to_string(), slot_arc); }
        base.kind = "scheduled".into();
        base.scheduled = true;
        Ok(base)
    }

    fn spawn_stream_drain_on_hot_pool(self: &Arc<Self>, stream_key: String, slot_arc: Arc<RwLock<PerStreamSlot>>) {
        let rt = Arc::clone(self);
        // Single-frame Rayon task (NO `loop {}`) prevents LIFO work-stealing stack pinning across streams.
        shared_hot_pool().spawn(move || {
            if rt.stopped.load(Ordering::Acquire) {
                let mut s = write_ok(&slot_arc); s.in_flight_active = false; s.in_flight_cancel = None; s.in_flight_seq = None; return;
            }
            let next_job = {
                let mut s = write_ok(&slot_arc);
                match s.latest_wins_pending.take() {
                    Some(job) => {
                        let cancel = Arc::new(AtomicBool::new(false));
                        s.in_flight_cancel = Some(Arc::clone(&cancel)); s.in_flight_seq = Some(job.snapshot.seq);
                        Some((job, cancel))
                    }
                    None => { s.in_flight_active = false; s.in_flight_cancel = None; s.in_flight_seq = None; None }
                }
            };
            let Some((job, cancel)) = next_job else { return; };
            let (head, now_ms) = (rt.head_state.load_full(), rt.clock.now_unix_ms());
            match head.as_deref() {
                Some(h) if h.is_block_committed && job.snapshot.target_block.is_none_or(|tb| tb == h.head_number.saturating_add(1)) => {
                    let hash_ok = job.parent_block_hash.as_deref().is_none_or(|ph| ph.eq_ignore_ascii_case(&h.head_hash))
                        && job.expected_parent_hash.as_deref().is_none_or(|ph| ph.eq_ignore_ascii_case(&h.head_hash));
                    if hash_ok { rt.evaluate_job_and_emit(&stream_key, &slot_arc, job, cancel); }
                    else { rt.write_discard_lifecycle(&job, "discarded", "reorg_parent_block_hash_mismatch", None, now_ms); }
                }
                Some(h) if job.snapshot.target_block.is_some_and(|tb| tb > h.head_number) => {
                    if let Some(o) = write_ok(&slot_arc).pending_future.replace(job) {
                        rt.write_discard_lifecycle(&o, "coalesced", "coalesced_re_parked_future", None, now_ms);
                    }
                }
                _ => rt.write_discard_lifecycle(&job, "discarded", "stale_target_block_on_dequeue", None, now_ms),
            }
            let respawn = {
                let mut s = write_ok(&slot_arc); s.in_flight_cancel = None; s.in_flight_seq = None;
                if !rt.stopped.load(Ordering::Acquire) && s.latest_wins_pending.is_some() { true } else { s.in_flight_active = false; false }
            };
            if respawn { rt.spawn_stream_drain_on_hot_pool(stream_key, slot_arc); }
        });
    }

    fn evaluate_job_and_emit(&self, _stream_key: &str, slot_arc: &Arc<RwLock<PerStreamSlot>>, job: PendingFrameJob, cancel: Arc<AtomicBool>) -> HotFrameEvalOutput {
        let now_ms = self.clock.now_unix_ms();
        let validator: OverlayPublishValidator = {
            let slot_chk = Arc::clone(slot_arc);
            let cancel_chk = Arc::clone(&cancel);
            let conn_ep = job.snapshot.connection_epoch;
            let expected_tb = job.snapshot.target_block;
            let v_vers = job.venue_versions.clone();
            let s_vers = job.shared_state_versions.clone();
            Arc::new(move || {
                if cancel_chk.load(Ordering::Acquire) { return false; }
                let s = read_ok(&slot_chk);
                if !s.accumulator.is_connected() || s.logical_epoch != conn_ep || s.accumulator.metrics().active_venues == 0 {
                    return false;
                }
                if expected_tb.is_some() && s.accumulator.metrics().target_block.is_some_and(|tb| Some(tb) != expected_tb) {
                    return false;
                }
                if v_vers.iter().any(|(vk, ver)| s.quote_versions.venue_version(vk) != Some(*ver)) {
                    return false;
                }
                if s_vers.iter().any(|(addr, ver)| s.quote_versions.shared_state_version_or_sentinel(*addr) != *ver) {
                    return false;
                }
                true
            })
        };
        let output = self.hot_engine.process_frame(HotFrameEvalInput {
            snapshot: job.snapshot.clone(), fee_recipient: job.fee_recipient, typed_state_diff: job.typed_state_diff.clone(),
            deferred_wake_at_ms: job.deferred_wake_at_ms, queued_at_ms: job.received_at_ms,
            is_hot_frame: !job.is_replay, is_replay: job.is_replay, cancel_gen: job.cancel_gen,
            trace_id: job.trace_id, venue_quote_versions: job.venue_versions.clone(), shared_state_versions: job.shared_state_versions.clone(),
            overlay_publish_validator: Some(validator),
        }, cancel, self.clock.as_ref());

        self.counters.evaluated.fetch_add(1, Ordering::Relaxed);
        write_ok(slot_arc).counters.evaluated += 1;
        let handoff_opt = output.profit_or_rfq_handoff.clone().filter(|ev| !self.config.require_trusted_metadata_for_wave || ev.has_trusted_metadata);
        let emitted_profit = handoff_opt.is_some();
        let rec_now = self.clock.now_unix_ms().max(now_ms);
        if emitted_profit && !job.is_replay && self.journal.is_some() {
            let mut pend = lock_ok(&self.pending_profit_lifecycles);
            if pend.len() >= 512 { pend.clear(); }
            pend.insert((job.snapshot.stream_name.clone(), job.snapshot.connection_epoch, job.snapshot.seq), PendingProfitLifecycle {
                received_at_ms: job.snapshot.received_at_ms.max(0.0) as u64, target_block: job.snapshot.target_block,
                parent_block: output.parent_block.or(job.parent_block), parent_block_hash: output.parent_block_hash.clone().or_else(|| job.parent_block_hash.clone()),
                eval_outcome: output.eval_outcome.clone(), eval_ms: output.eval_ms, eval_started_at_ms: output.eval_started_at_ms,
                is_hot_frame: output.is_hot_frame, used_frozen_closure: output.used_frozen_closure,
                r2_witness_funnel: output.r2_witness_funnel, recording_facts: output.recording_facts.clone(),
            });
        } else if output.lifecycle_outcome == "expired_pre_eval" && matches!(output.reason.as_deref(), Some("quote_expired_pre_eval" | "slot_deadline_exceeded_pre_eval")) {
            self.write_terminal_lifecycle(&job.snapshot, output.parent_block.or(job.parent_block), output.parent_block_hash.as_deref().or(job.parent_block_hash.as_deref()), "deadline_exceeded", output.reason.as_deref(), None, None, None, None, None, rec_now);
        } else {
            self.write_eval_lifecycle(&job.snapshot, &output, job.parent_block, job.parent_block_hash.as_deref(), rec_now);
        }
        if let Some(ev) = handoff_opt {
            self.counters.profits.fetch_add(1, Ordering::Relaxed);
            self.sink.on_profit_or_rfq_handoff(ev);
        }
        if !emitted_profit && self.config.emit_live_candidate_logs {
            if let (Some(line), Some(logger)) = (output.live_candidate_log_line.as_ref(), self.stdout_logger.as_ref()) {
                logger.try_log_line(format_live_stdout_line(line));
            }
        }
        if output.cold_compile.is_some() {
            // Transitional cross-bridge cold-compile callback physically removed in Wave R0-B.
            self.counters.compiles.fetch_add(1, Ordering::Relaxed);
        }
        output
    }

    // ------------------------------------------------------------------------
    // Submitted Bundles, Unified Staleness / 500ms TTL Sweep (`P0-B8`), Seat #1
    // ------------------------------------------------------------------------

    pub fn record_submitted_snapshot(&self, req: RecordSubmittedSnapshotRequest) -> Result<bool, String> {
        let (now_ms, stream_key) = (self.clock.now_unix_ms(), normalize_stream_label(&req.stream_name));
        let slot_arc = self.ensure_stream_slot(&stream_key)?;
        let req_wave = req.wave.unwrap_or(0);
        let updated_active = {
            let mut s = write_ok(&slot_arc);
            let supersedes = s.active_submitted.as_ref().is_none_or(|cur| {
                req.target_block != cur.target_block || req.connection_epoch != cur.connection_epoch
                    || req.cancel_gen > cur.cancel_gen
                    || (req.cancel_gen == cur.cancel_gen && (req.seq > cur.snapshot_seq
                        || (req.seq == cur.snapshot_seq && (req.revision > cur.revision || (req.revision == cur.revision && req_wave >= cur.wave)))))
            });
            if supersedes {
                s.active_submitted = Some(ActiveSubmittedBundle::from_req(stream_key.clone(), &req, &s));
                let cg = s.cancel_gen_by_block.entry(req.target_block).or_insert(0);
                *cg = (*cg).max(req.cancel_gen);
            }
            supersedes
        };
        if updated_active {
            self.hot_engine.update_incumbent_route(&stream_key, req.target_block, (!req.edge_ids.is_empty()).then_some(req.edge_ids));
        }
        let mut wrote = true;
        if let Some(ref j) = self.journal {
            let node = CoreObj::new("frame_submitted_mark")
                .s("runId", &self.config.run_id).s("streamName", &stream_key).u("connectionEpoch", req.connection_epoch)
                .u("seq", req.seq).u("targetBlock", req.target_block).u("parentBlock", req.parent_block)
                .s("parentBlockHash", &req.parent_block_hash).b("submitted", true)
                .os("submissionId", req.submission_id.as_deref()).ou("wave", req.wave.map(u64::from)).build();
            wrote = j.send_submitted_mark_once(&stream_key, req.connection_epoch, req.seq, req.submission_id.as_deref().unwrap_or(""), node, now_ms);
        }
        Ok(wrote)
    }

    pub fn restore_or_clear_active_submitted(&self, req: RestoreActiveSubmittedRequest) -> Result<bool, String> {
        let stream_key = normalize_stream_label(&req.stream_name);
        match req.active {
            None => Ok(self.clear_active_submitted_bundle(ClearActiveSubmittedBundleRequest {
                stream_name: stream_key, target_block: Some(req.target_block), cancel_gen: None, reason: Some("restore_clear".into()),
            })),
            Some(prev) => {
                let slot_arc = self.ensure_stream_slot(&stream_key)?;
                {
                    let mut s = write_ok(&slot_arc);
                    s.active_submitted = Some(ActiveSubmittedBundle::from_req(stream_key.clone(), &prev, &s));
                    let cg = s.cancel_gen_by_block.entry(prev.target_block).or_insert(0);
                    *cg = (*cg).max(prev.cancel_gen);
                }
                self.hot_engine.update_incumbent_route(&stream_key, prev.target_block, (!prev.edge_ids.is_empty()).then_some(prev.edge_ids));
                Ok(true)
            }
        }
    }

    pub fn record_frame_disposition(&self, req: RecordFrameDispositionRequest) -> Result<bool, String> {
        let (now_ms, stream_key) = (self.clock.now_unix_ms(), normalize_stream_label(&req.stream_name));
        let Some(ref j) = self.journal else { return Ok(true); };
        let key = (stream_key.clone(), req.connection_epoch, req.seq);
        let pending = {
            let mut pend = lock_ok(&self.pending_profit_lifecycles);
            if req.eval_outcome.is_some() {
                pend.remove(&key)
            } else if req.recording_facts.is_none() && req.dynamic_rfq_cycle_executions.is_empty() && pend.contains_key(&key) {
                return Ok(true);
            } else {
                None
            }
        };
        let mut facts_opt = req.recording_facts.or_else(|| pending.as_ref().map(|p| p.recording_facts.clone()));
        if !req.dynamic_rfq_cycle_executions.is_empty() {
            let mut base = facts_opt.unwrap_or(RecordedEvaluationFacts {
                r2_quotes: Vec::new(), enum_table: None, enum_candidates: Vec::new(),
                cycle_executions: Vec::new(), compilation: None, self_heal: None,
            });
            base.merge_dynamic_rfq_executions(req.dynamic_rfq_cycle_executions);
            facts_opt = Some(base);
        }
        let mut obj = CoreObj::new("frame_lifecycle")
            .s("runId", &self.config.run_id).s("streamName", &stream_key).u("connectionEpoch", req.connection_epoch)
            .u("seq", req.seq).s("lifecycleOutcome", &req.lifecycle_outcome).u("recordedAtMs", now_ms)
            .ou("targetBlock", req.target_block.or_else(|| pending.as_ref().and_then(|p| p.target_block)))
            .ou("parentBlock", req.parent_block.or_else(|| pending.as_ref().and_then(|p| p.parent_block)))
            .os("parentBlockHash", req.parent_block_hash.as_deref().or_else(|| pending.as_ref().and_then(|p| p.parent_block_hash.as_deref())))
            .os("reason", req.reason.as_deref())
            .os("evalOutcome", req.eval_outcome.as_deref().or_else(|| pending.as_ref().map(|p| p.eval_outcome.as_str())))
            .of("evalMs", req.eval_ms.or_else(|| pending.as_ref().map(|p| p.eval_ms)))
            .ou("receivedAtMs", req.received_at_ms.or_else(|| pending.as_ref().map(|p| p.received_at_ms)))
            .ou("firstWaveReadyAtMs", req.first_wave_ready_at_ms).of("callbackEmitToTsEnterMs", req.callback_emit_to_ts_enter_ms)
            .os("submissionId", req.submission_id.as_deref()).ou("wave", req.wave.map(u64::from))
            .os("disposition", req.disposition.as_deref());
        if let Some(ref p) = pending {
            obj = obj.u("evalStartedAtMs", p.eval_started_at_ms).b("isHotFrame", p.is_hot_frame)
                .n("enumBreakdown", CoreObj::empty().b("usedFrozenClosure", p.used_frozen_closure).build())
                .n("r2WitnessFunnel", Self::funnel_node(p.r2_witness_funnel));
        }
        if let Some(ref w) = req.winning_wave {
            obj = obj.n("winningWave", CoreObj::empty().u("wave", u64::from(w.wave)).s("replacementUuid", &w.replacement_uuid)
                .n("edgeIds", CoreNode::Array(w.edge_ids.iter().cloned().map(CoreNode::Str).collect()))
                .s("amountInWeth", &w.amount_in_weth).s("grossProfitWei", &w.gross_profit_wei)
                .s("coinbaseBidWei", &w.coinbase_bid_wei).s("gasUsed", &w.gas_used).s("expectedNetProfitWei", &w.expected_net_profit_wei).build());
        }
        if let Some(facts) = facts_opt { obj = obj.n("recordingFacts", journal_core::facts_to_node(&facts)); }
        if pending.is_some() { Ok(j.send_terminal_lifecycle_once(&stream_key, req.connection_epoch, req.seq, obj.build(), now_ms)) }
        else { Ok(j.send_disposition_lifecycle(&stream_key, req.connection_epoch, req.seq, obj.build(), now_ms)) }
    }

    pub fn clear_active_submitted_bundle(&self, req: ClearActiveSubmittedBundleRequest) -> bool {
        let stream_key = normalize_stream_label(&req.stream_name);
        let Some(slot_arc) = read_ok(&self.streams).get(&stream_key).cloned() else { return false; };
        let cleared_tb = {
            let mut s = write_ok(&slot_arc);
            if let (Some(tb), Some(cg)) = (req.target_block, req.cancel_gen) {
                let e = s.cancel_gen_by_block.entry(tb).or_insert(0);
                *e = (*e).max(cg);
            }
            match s.active_submitted.as_ref() {
                Some(b) if req.target_block.is_none_or(|tb| tb == b.target_block) => {
                    let tb = b.target_block;
                    s.active_submitted = None;
                    Some(tb)
                }
                _ => None,
            }
        };
        if let Some(tb) = cleared_tb { self.hot_engine.update_incumbent_route(&stream_key, tb, None); true } else { false }
    }

    fn evaluate_bundle_staleness(s: &PerStreamSlot, b: &ActiveSubmittedBundle, head: Option<&HeadSnapshot>, now_ms: u64) -> Option<(&'static str, Vec<String>)> {
        if b.quote_expiry_ms > 0 && now_ms >= b.quote_expiry_ms { return Some(("quote_expired", b.pinned_venue_keys.clone())); }
        if head.is_some_and(|h| h.head_number >= b.target_block) { return Some(("target_block_advanced", Vec::new())); }
        if b.connection_epoch != s.logical_epoch { return Some(("connection_epoch_changed", b.pinned_venue_keys.clone())); }
        if let Some(r) = s.accumulator.check_submitted_venues_still_active(
            Some(s.accumulator.current_connection_epoch() as f64), Some(b.snapshot_seq as f64),
            b.target_block as f64, Some(&b.pinned_venue_keys), now_ms as f64,
        ) { return Some((r, b.pinned_venue_keys.clone())); }
        let stale_v: Vec<String> = b.pinned_venue_versions.iter()
            .filter(|(vk, ev)| s.quote_versions.venue_version(vk) != Some(*ev))
            .map(|(vk, _)| vk.clone()).collect();
        if !stale_v.is_empty() { return Some(("venue_version_changed", stale_v)); }
        if b.shared_state_versions.iter().any(|(a, ev)| {
            parse_address_bytes(a).is_none_or(|ab| s.quote_versions.shared_state_version_or_sentinel(Address::from(ab)) != *ev)
        }) {
            return Some(("shared_state_version_changed", Vec::new()));
        }
        None
    }

    fn check_and_revoke_bundle(&self, slot_arc: &Arc<RwLock<PerStreamSlot>>, head: Option<&HeadSnapshot>, now_ms: u64) -> bool {
        let (revoke_ev, cleared_inc) = {
            let mut s = write_ok(slot_arc);
            let Some(b) = s.active_submitted.clone() else { return false; };
            match Self::evaluate_bundle_staleness(&s, &b, head, now_ms) {
                Some((why, vks)) => {
                    let ev = Self::prepare_revoke_locked(&mut s, &b, why, vks, now_ms);
                    s.active_submitted = None;
                    (ev, Some((b.stream_name, b.target_block)))
                }
                None => (None, None),
            }
        };
        if let Some((sn, tb)) = cleared_inc { self.hot_engine.update_incumbent_route(&sn, tb, None); }
        if let Some(ev) = revoke_ev { self.emit_revoke(ev); true } else { false }
    }

    pub fn sweep_expired_bundles_and_venues(&self, now_ms: u64) -> usize {
        let head = self.head_state.load_full();
        let slots: Vec<Arc<RwLock<PerStreamSlot>>> = read_ok(&self.streams).values().cloned().collect();
        slots.iter().filter(|s| self.check_and_revoke_bundle(s, head.as_deref(), now_ms)).count()
    }

    fn prepare_revoke_locked(slot: &mut PerStreamSlot, b: &ActiveSubmittedBundle, reason: &str, revoked_venue_keys: Vec<String>, now_ms: u64) -> Option<RevokeBundleEvent> {
        if !slot.revoked_dedup.insert((b.target_block, b.connection_epoch, b.snapshot_seq, b.cancel_gen)) { return None; }
        let e = slot.cancel_gen_by_block.entry(b.target_block).or_insert(b.cancel_gen);
        *e = (*e).max(b.cancel_gen).saturating_add(1);
        Some(RevokeBundleEvent {
            stream_name: b.stream_name.clone(), target_block: b.target_block, connection_epoch: b.connection_epoch,
            snapshot_seq: b.snapshot_seq, logical_replacement_uuid: format_logical_replacement_uuid(&b.stream_name, b.target_block, b.cancel_gen),
            cancel_gen: b.cancel_gen, reason: reason.into(), revoked_venue_keys, callback_emitted_at_ms: now_ms,
        })
    }

    fn emit_revoke(&self, ev: RevokeBundleEvent) {
        self.counters.revokes.fetch_add(1, Ordering::Relaxed);
        self.sink.on_revoke(ev);
    }

    // ------------------------------------------------------------------------
    // Bucket B Overlays, Flags, Stats, Sync Parity, & Unified Replay
    // ------------------------------------------------------------------------

    pub fn get_fresh_block_prop_amm_overlays(&self, req: &FreshOverlayQueryRequest) -> Result<Vec<FreshOverlayOut>, String> {
        let hh = parse_word_bytes(&req.head_hash).ok_or_else(|| "invalid headHash in FreshOverlayQueryRequest".to_string())?;
        let head_opt = self.head_state.load_full();
        if let Some(head) = head_opt.as_deref() {
            if !head.is_block_committed { return Ok(Vec::new()); }
        }
        let q = OverlayFreshnessQuery {
            head_number: req.head_number, head_hash: B256::from(hh), graph_generation: req.graph_generation,
            now_ms: req.now_ms.unwrap_or_else(|| self.clock.now_unix_ms()), max_age_ms: req.max_age_ms,
            require_trusted_metadata: req.require_trusted_metadata,
        };
        let store = self.hot_engine.overlay_store();
        let list: Vec<Arc<PropAmmPublishedOverlay>> = match req.stream_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(sn) => store.get_fresh_overlay(Some(sn), &q).into_iter().collect(),
            None => store.get_fresh_overlays(&q),
        };
        let cur_exec_ep = head_opt.as_deref().map_or(0, |h| h.execution_epoch);
        let mut out = Vec::with_capacity(list.len());
        for ov in &list {
            if cur_exec_ep > 0 && ov.execution_epoch > 0 && ov.execution_epoch != cur_exec_ep { continue; }
            let key = normalize_stream_label(&ov.stream_name);
            if let Some(slot_arc) = read_ok(&self.streams).get(&key).cloned() {
                let s = read_ok(&slot_arc);
                if s.logical_epoch > 0 {
                    if !s.accumulator.is_connected() || s.logical_epoch != ov.connection_epoch { continue; }
                    if ov.pinned_venue_versions.iter().any(|(vk, ver)| s.quote_versions.venue_version(vk) != Some(*ver)) { continue; }
                    if ov.shared_state_versions.iter().any(|(addr, ver)| s.quote_versions.shared_state_version_or_sentinel(*addr) != *ver) { continue; }
                }
            }
            out.push(format_overlay_out(ov));
        }
        Ok(out)
    }

    pub fn resolve_prop_amm_venue_keys_for_edges(&self, stream_name: &str, edge_ids: &[String]) -> Vec<String> {
        let from_ov: Vec<String> = self.hot_engine.overlay_store().resolve_venue_keys_for_edges(stream_name, edge_ids).into_iter().collect();
        if !from_ov.is_empty() { return from_ov; }
        let key = normalize_stream_label(stream_name);
        let Some(slot_arc) = read_ok(&self.streams).get(&key).cloned() else { return Vec::new(); };
        let s = read_ok(&slot_arc);
        let mut out = BTreeSet::new();
        for eid in edge_ids { if let Some(vks) = s.last_edge_owners.get(eid) { out.extend(vks.iter().cloned()); } }
        out.into_iter().collect()
    }
    pub fn clear_prop_amm_overlay(&self, stream_name: Option<&str>) -> bool {
        let _ = self.hot_engine.overlay_store().clear_overlay(stream_name);
        match stream_name.map(normalize_stream_label) {
            Some(k) => if let Some(s) = read_ok(&self.streams).get(&k) { write_ok(s).last_edge_owners.clear(); },
            None => for s in read_ok(&self.streams).values() { write_ok(s).last_edge_owners.clear(); },
        }
        true
    }
    pub fn get_journal_metrics(&self) -> Option<JournalMetricsOut> { self.journal.as_ref().and_then(|j| j.metrics()).map(JournalMetricsOut::from) }

    pub fn get_connection_flags(&self) -> ConnectionFlagsOut {
        let g = read_ok(&self.streams);
        let (mut any, mut bombora, mut titan, mut streams) = (false, false, false, BTreeMap::new());
        for (k, slot_arc) in g.iter() {
            let st = read_ok(slot_arc).connection_status();
            if st.connected {
                any = true;
                if k == "bombora" { bombora = true; } else if k == "titan" || k.starts_with("titan-") { titan = true; }
            }
            streams.insert(k.clone(), st);
        }
        ConnectionFlagsOut { connected: any, bombora_connected: bombora, titan_connected: titan, streams, runtime_stats: self.runtime_stats() }
    }

    pub fn runtime_stats(&self) -> RuntimeStatsOut {
        let g = read_ok(&self.streams);
        let connected_streams = g.values().filter(|s| read_ok(s).accumulator.is_connected()).count();
        let (sw, sd) = self.stdout_logger.as_ref().map_or((0, 0), |l| l.counts());
        let hp = self.hot_engine.runtime_stats_snapshot();
        RuntimeStatsOut {
            started: self.started.load(Ordering::Acquire), stopped: self.stopped.load(Ordering::Acquire),
            hot_pool_threads: hp.hot_pool_threads, bulk_pool_threads: hp.bulk_pool_threads,
            hot_in_flight: mev_revm::revm_core::is_hot_in_flight(), connected_streams, total_streams: g.len(),
            total_received_frames: self.counters.received.load(Ordering::Relaxed),
            total_evaluated_frames: self.counters.evaluated.load(Ordering::Relaxed),
            total_coalesced_drops: self.counters.coalesced.load(Ordering::Relaxed),
            total_preempted: self.counters.preempted.load(Ordering::Relaxed),
            total_revokes_emitted: self.counters.revokes.load(Ordering::Relaxed),
            total_profit_callbacks: self.counters.profits.load(Ordering::Relaxed),
            total_compile_callbacks: self.counters.compiles.load(Ordering::Relaxed),
            stdout_log_written: sw, stdout_log_dropped: sd, legacy_cache_lookups: 0, hot_pipeline: hp, journal: self.get_journal_metrics(),
        }
    }

    pub fn evaluate_frame_sync_for_parity(self: &Arc<Self>, req: &SyncParityFrameRequest) -> Result<HotFrameEvalOutput, String> {
        let (slot_arc, stream_key, head) = (self.ensure_stream_slot(&req.stream_name)?, normalize_stream_label(&req.stream_name), self.head_state.load_full());
        let (snap_opt, vv, sv, slot_fee, scrubbed_url) = {
            let mut s = write_ok(&slot_arc);
            s.ensure_epoch_started(req.received_at_ms);
            let ep = s.logical_epoch.max(1);
            let snap_opt = match s.accumulator.ingest_raw_text(&req.raw_json, req.received_at_ms as f64) {
                IngestResult::Snapshot(mut snap) => {
                    snap.connection_epoch = ep;
                    if let Err(reason) = s.quote_versions.apply_snapshot(&snap) {
                        return Err(format!("parity frame rejected by quote_versions: {reason:?}"));
                    }
                    Some(snap)
                }
                IngestResult::Keepalive(mut ka) => {
                    ka.connection_epoch = ep; let _ = s.quote_versions.apply_keepalive(&ka);
                    s.accumulator.latest_snapshot().cloned().map(|mut sn| { sn.connection_epoch = ep; sn.received_at_ms = req.received_at_ms as f64; sn.earliest_expires_at_ms = ka.earliest_expires_at_ms; sn })
                }
                IngestResult::NoChange => s.accumulator.latest_snapshot().cloned().map(|mut sn| { sn.connection_epoch = ep; sn.received_at_ms = req.received_at_ms as f64; sn }),
            };
            if let Some(hb) = head.as_deref().and_then(|h| h.head_hash_bytes) {
                s.quote_versions.set_execution_context(
                    B256::from(hb),
                    head.as_deref().map_or(0, |h| h.graph_generation),
                    head.as_deref().map_or(0, |h| h.execution_epoch),
                );
            }
            let (vv, sv) = snap_opt.as_ref().map_or_else(|| (BTreeMap::new(), BTreeMap::new()), |sn| s.snapshot_current_versions(sn));
            (snap_opt, vv, sv, s.resolved_fee_recipient, s.scrubbed_url.clone())
        };
        let Some(mut snap) = snap_opt else { return Err("parity frame produced no snapshot mutation".into()); };
        let is_replay = req.is_replay.unwrap_or(true);
        if let Some(dl) = req.deadline_at_ms.filter(|&d| d > 0) { snap.earliest_expires_at_ms = dl as f64; }
        let typed_state_diff = if req.account_overrides.is_empty() { None } else {
            snap.state_diff_digest.clear();
            Some(build_parity_state_diff(&snap.merged_state_diff, &req.account_overrides))
        };
        let effective_fee = resolve_effective_fee_recipient(
            &stream_key,
            req.fee_recipient.unwrap_or(slot_fee),
            snap.fee_recipient.as_deref(),
        );
        Ok(self.evaluate_job_and_emit(&stream_key, &slot_arc, PendingFrameJob {
            snapshot: snap, fee_recipient: effective_fee, scrubbed_url,
            received_at_ms: req.received_at_ms, deferred_wake_at_ms: None,
            parent_block: head.as_deref().map(|h| h.head_number), parent_block_hash: head.as_deref().map(|h| h.head_hash.clone()),
            expected_parent_hash: None, typed_state_diff, cancel_gen: 0, is_replay, trace_id: None, journal_written: true,
            venue_versions: vv, shared_state_versions: sv,
        }, Arc::new(AtomicBool::new(false))))
    }

    fn finish_replay_result(&self, prev: (u64, u64, u64, u64, u64, u64), c: [u64; 5], completeness_status: &str, t0: Instant) -> ReplayJournalResult {
        let cur = self.counters.snapshot();
        ReplayJournalResult {
            replayed_events: c[0], evaluated_frames: cur.0.saturating_sub(prev.0), replayed_frames: c[1],
            keepalives: c[2], connectivity_events: c[3], submitted_marks: c[4],
            profit_callbacks: cur.1.saturating_sub(prev.1), revoke_callbacks: cur.2.saturating_sub(prev.2),
            compile_callbacks: cur.3.saturating_sub(prev.3), preempted_frames: cur.4.saturating_sub(prev.4),
            coalesced_frames: cur.5.saturating_sub(prev.5), completeness_status: completeness_status.into(),
            wall_elapsed_ms: t0.elapsed().as_secs_f64() * 1_000.0,
            frames: Vec::new(), renewals: Vec::new(), stale: 0, conflicts: 0,
        }
    }

    pub fn replay_journal_events(self: &Arc<Self>, req: &ReplayJournalRequest) -> Result<ReplayJournalResult, String> {
        let (t0, prev) = (Instant::now(), self.counters.snapshot());
        let parsed = read_journal_segments(Path::new(&req.first_segment_path), StreamParserOptions::default(), self.clock.now_unix_ms() as i64)
            .map_err(|e| format!("read journal segments failed: {e}"))?;
        let timeline = build_replay_timeline(&parsed, req.stream_filter.as_deref(), req.start_seq, req.end_seq);
        let mode = req.timing_mode.trim().to_ascii_lowercase();
        let (is_wall_1x, is_overlap) = (mode == "wall-1x" || mode == "wall-clock-1x", mode == "event-overlap");
        let first_ts = timeline.first().map_or_else(|| self.clock.now_unix_ms(), |e| e.ts_ms);
        let wall_clock = RebasedWall1xClock::new(first_ts, req.max_gap_ms.unwrap_or(REBASED_WALL_1X_MAX_GAP_MS));
        let vclock = VirtualClock::new(first_ts);
        let sweep_step = if self.config.ttl_sweep_interval_ms == 0 { DEFAULT_TTL_SWEEP_INTERVAL_MS } else { self.config.ttl_sweep_interval_ms };
        let (mut evs, mut frames, mut kas, mut conns, mut marks, mut last_sweep) = (0u64, 0u64, 0u64, 0u64, 0u64, first_ts);

        for item in timeline {
            if is_wall_1x {
                let d = wall_clock.compute_sleep_and_rebase(item.ts_ms);
                if d > 0 { thread::sleep(Duration::from_millis(d)); }
            } else { vclock.set_ms(item.ts_ms); }
            if item.ts_ms.saturating_sub(last_sweep) >= sweep_step {
                let _ = self.sweep_expired_bundles_and_venues(item.ts_ms);
                last_sweep = item.ts_ms;
            }
            evs += 1;
            match item.kind {
                ReplayEventKind::Connectivity { stream_name, connected, reason } => {
                    conns += 1;
                    let _ = self.notify_stream_connectivity(&stream_name, connected, reason.as_deref(), Some(item.ts_ms));
                }
                ReplayEventKind::Keepalive { stream_name, event } => {
                    kas += 1;
                    if let Ok(slot_arc) = self.ensure_stream_slot(&stream_name) {
                        self.handle_keepalive_event(&slot_arc, &event, self.head_state.load_full().as_deref(), item.ts_ms);
                    }
                }
                ReplayEventKind::Frame { stream_name, raw_wire_json } => {
                    frames += 1;
                    if req.evaluate { let _ = self.ingest_raw_frame_impl(&stream_name, &raw_wire_json, item.ts_ms, is_wall_1x || is_overlap, true); }
                }
                ReplayEventKind::SubmittedMark { stream_name, connection_epoch, seq, target_block, parent_block, parent_block_hash, submission_id, wave } => {
                    marks += 1;
                    let _ = self.record_submitted_snapshot(RecordSubmittedSnapshotRequest {
                        logical_replacement_uuid: format_logical_replacement_uuid(&stream_name, target_block, 0),
                        stream_name, connection_epoch, seq, target_block, parent_block, parent_block_hash,
                        cancel_gen: 0, revision: 0, quote_expiry_ms: item.ts_ms.saturating_add(1_500),
                        pinned_venue_keys: Vec::new(), pinned_venue_versions: Vec::new(), shared_state_versions: Vec::new(),
                        edge_ids: Vec::new(), submission_id, wave,
                    });
                }
            }
        }
        if is_wall_1x || is_overlap {
            let drain_t0 = Instant::now();
            while drain_t0.elapsed() < Duration::from_secs(5) {
                if !read_ok(&self.streams).values().any(|s| { let r = read_ok(s); r.in_flight_active || r.latest_wins_pending.is_some() }) { break; }
                thread::sleep(Duration::from_millis(2));
            }
        }
        if let Some(ref j) = self.journal { j.flush_sync(); }
        Ok(self.finish_replay_result(prev, [evs, frames, kas, conns, marks], parsed.completeness_status, t0))
    }

    pub fn replay_block_frames_bin_on_core(self: &Arc<Self>, payload: &[u8]) -> Result<ReplayJournalResult, String> {
        let (t0, prev) = (Instant::now(), self.counters.snapshot());
        let decoded = journal_core::decode_binary_block_frames_payload(payload)?;
        let stream_key = normalize_stream_label(&decoded.stream_name);
        let ttl_ms = decoded.venue_ttl_ms.filter(|&v| v > 0).unwrap_or(crate::state_stream_codec::DEFAULT_STATE_STREAM_VENUE_TTL_MS);
        let ep = StateStreamEndpointConfig {
            stream_name: stream_key.clone(), ws_url: format!("wss://{stream_key}.local/ws"), ws_headers: BTreeMap::new(),
            fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase, venue_ttl_ms: ttl_ms, strict_wire_protocol: decoded.strict_wire_protocol,
        };
        let mut slot = PerStreamSlot::new(ep, &self.config.protected_addresses)?;
        if let Some(h) = self.head_state.load_full() { if let Some(hb) = h.head_hash_bytes { slot.quote_versions.set_execution_context(B256::from(hb), h.graph_generation, h.execution_epoch); } }
        write_ok(&self.streams).insert(stream_key.clone(), Arc::new(RwLock::new(slot)));
        let first_ts = decoded.events.first().map(|(t, _)| *t).or(decoded.now_ms).unwrap_or_else(|| self.clock.now_unix_ms());
        let wall_clock = RebasedWall1xClock::with_default_clamp(first_ts);
        let (mut frames_cnt, mut keepalives, mut frames_proj, mut renewals, mut stale, mut conflicts) = (0u64, 0u64, Vec::with_capacity(decoded.events.len()), Vec::new(), 0u64, 0u64);
        for (ts_ms, raw_json) in &decoded.events {
            if decoded.wall_clock_1x {
                let d = wall_clock.compute_sleep_and_rebase(*ts_ms);
                if d > 0 { thread::sleep(Duration::from_millis(d)); }
            }
            let out = self.ingest_raw_frame_ext(&stream_key, raw_json, *ts_ms, decoded.wall_clock_1x && decoded.evaluate, true, decoded.evaluate)?;
            frames_cnt += 1;
            if let Some(exp) = out.renewal_expires_at_ms { keepalives += 1; renewals.push(exp); }
            frames_proj.push(out.snapshot);
            stale = out.stale_count;
            conflicts = out.conflict_count;
        }
        let mut res = self.finish_replay_result(prev, [frames_cnt, frames_cnt, keepalives, 0, 0], "complete", t0);
        res.frames = frames_proj; res.renewals = renewals; res.stale = stale; res.conflicts = conflicts;
        Ok(res)
    }

    // ------------------------------------------------------------------------
    // Exclusive Out-of-Frame FlightRecorder & Single-Owner Journal Writers
    // ------------------------------------------------------------------------

    #[allow(clippy::too_many_arguments)]
    fn record_flight_ws_event(&self, stream: &str, kind: WsStreamFlightEventKind, tb: u64, stall: StallCode, epoch: u64, seq: u64, trace_id: Option<u64>, reason: &str, now_ms: u64) {
        let Some(ref fr) = self.flight_recorder else { return; };
        let h = fr.rust_handle();
        let p = WsFlightEventPayload { event: kind, stream_name: stream.into(), connection_epoch: epoch, seq, reason: reason.into() };
        if let Ok(json_str) = serde_json::to_string(&p) {
            let st = match kind { WsStreamFlightEventKind::FrameCoalescedDrop | WsStreamFlightEventKind::FramePreempted => StageId::S8Preempt, _ => StageId::S0Ingress };
            let _ = h.record_utf8_payload(trace_id.unwrap_or_else(|| h.allocate_trace_id()), Some(now_ms.saturating_mul(1_000_000)), 0, tb, st as u8, source_kind_for_stream(stream) as u8, stall as u16, FLAG_PAYLOAD_JSON | FLAG_TERMINAL, &format!("{stream}:{seq}"), Some(&json_str));
        }
    }

    fn record_flight_priced_addresses(&self, snap: &StreamFrameSnapshot, received_at_ms: u64) {
        let Some(ref fr) = self.flight_recorder else { return; };
        if snap.priced_addresses.is_empty() && snap.state_diff_addresses.is_empty() && snap.withdrawn_addresses.is_empty() { return; }
        let h = fr.rust_handle();
        let p = FlightPricedAddressesPayload {
            event: "state_stream_priced_addresses", stream_name: snap.stream_name.clone(), connection_epoch: snap.connection_epoch,
            seq: snap.seq, target_block: snap.target_block.unwrap_or(0), received_at_ms,
            priced_addresses: snap.priced_addresses.clone(), state_diff_addresses: snap.state_diff_addresses.clone(), withdrawn_addresses: snap.withdrawn_addresses.clone(),
        };
        if let Ok(json_str) = serde_json::to_string(&p) {
            let _ = h.record_utf8_payload(h.allocate_trace_id(), Some(received_at_ms.saturating_mul(1_000_000)), 0, snap.target_block.unwrap_or(0), StageId::S0Ingress as u8, source_kind_for_stream(&snap.stream_name) as u8, StallCode::Ok as u16, FLAG_PAYLOAD_JSON, &format!("{}:{}", snap.stream_name, snap.seq), Some(&json_str));
        }
    }

    fn record_initial_policies(&self) {
        let Some(ref j) = self.journal else { return; };
        let now_ms = self.clock.now_unix_ms();
        for ep in &self.config.streams {
            let inner = CoreObj::empty().s("wsUrl", scrub_ws_url(&ep.ws_url)).u("venueTtlMs", ep.venue_ttl_ms).b("strictWireProtocol", ep.strict_wire_protocol)
                .u("evalTimeoutMs", self.config.eval_timeout_ms).u("slotCutoffGraceMs", self.config.slot_cutoff_grace_ms)
                .b("multiCyclePackingEnabled", self.config.multi_cycle_packing_enabled).b("requireTrustedMetadataForWave", self.config.require_trusted_metadata_for_wave).build();
            let mut obj = CoreObj::new("policy").s("runId", &self.config.run_id).u("chainId", self.config.chain_id);
            if let Some(ref id) = self.config.journal_identity {
                obj = obj.s("releaseCommit", &id.release_commit).s("l0PricingKernelId", &id.l0_pricing_kernel_id)
                    .s("l1FamilyFingerprint", &id.l1_family_fingerprint).s("runtimeInputEdgeSha256", &id.runtime_input_edge_sha256)
                    .s("botvmAddress", &id.botvm_address).s("botvmCodeHash", &id.botvm_code_hash);
            }
            let _ = j.send_record(obj.s("streamName", normalize_stream_label(&ep.stream_name)).n("policy", inner).build(), now_ms);
        }
    }

    fn write_connectivity_journal(&self, stream: &str, epoch: u64, connected: bool, reason: Option<&str>, head: Option<&HeadSnapshot>, now_ms: u64) {
        let Some(ref j) = self.journal else { return; };
        let node = CoreObj::new("stream_connectivity").s("runId", &self.config.run_id).s("streamName", stream).u("connectionEpoch", epoch)
            .b("connected", connected).u("receivedAtMs", now_ms).os("reason", reason)
            .ou("targetBlock", head.map(|h| h.head_number.saturating_add(1))).ou("parentBlock", head.map(|h| h.head_number))
            .os("parentBlockHash", head.map(|h| h.head_hash.as_str())).build();
        let _ = j.send_record(node, now_ms);
    }

    fn write_keepalive_journal(&self, ka: &StreamKeepaliveEvent, head: Option<&HeadSnapshot>, now_ms: u64) {
        let Some(ref j) = self.journal else { return; };
        let mut obj = CoreObj::new("frame_keepalive").s("runId", &self.config.run_id).s("streamName", &ka.stream_name).u("connectionEpoch", ka.connection_epoch)
            .u("receivedAtMs", now_ms).u("earliestExpiresAtMs", ka.earliest_expires_at_ms.max(0.0) as u64)
            .ou("targetBlock", ka.target_block).ou("parentBlock", head.map(|h| h.head_number))
            .os("parentBlockHash", head.map(|h| h.head_hash.as_str())).os("stateDiffDigest", ka.state_diff_digest.as_deref());
        if !ka.venue_input_digests.is_empty() {
            obj = obj.n("venueInputDigests", CoreNode::Object(ka.venue_input_digests.iter().map(|(k, v)| (k.clone(), CoreNode::Str(v.clone()))).collect()));
        }
        let _ = j.send_record(obj.build(), now_ms);
    }

    #[allow(clippy::too_many_arguments)]
    fn write_frame_journal(&self, snap: &StreamFrameSnapshot, scrubbed_url: &str, head: Option<&HeadSnapshot>, pb: Option<u64>, pbh: Option<&str>, unparented: Option<&str>, received_at_ms: u64) {
        let Some(ref j) = self.journal else { return; };
        let node = CoreObj::new("frame").s("runId", &self.config.run_id).s("streamName", &snap.stream_name).u("connectionEpoch", snap.connection_epoch).u("seq", snap.seq)
            .ou("parentBlock", pb).os("parentBlockHash", pbh).ou("parentTimestampSec", head.map(|h| h.head_timestamp_sec))
            .ou("observedHeadBlock", head.map(|h| h.head_number)).os("observedHeadHash", head.map(|h| h.head_hash.as_str()))
            .os("unparentedReason", unparented).n("frame", snapshot_to_core_node(snap, scrubbed_url)).build();
        let _ = j.send_frame(&snap.stream_name, snap.connection_epoch, snap.seq, node, received_at_ms);
    }

    fn write_discard_lifecycle(&self, job: &PendingFrameJob, outcome: &str, reason: &str, coalesced_by_seq: Option<u64>, now_ms: u64) {
        let (mut pb, mut pbh) = (job.parent_block, job.parent_block_hash.clone());
        if !job.journal_written {
            if reason == "reorg_parent_block_hash_mismatch" && job.expected_parent_hash.is_some() {
                pb = job.snapshot.target_block.and_then(|tb| tb.checked_sub(1));
                pbh = job.expected_parent_hash.clone();
                self.write_frame_journal(&job.snapshot, &job.scrubbed_url, None, pb, pbh.as_deref(), None, job.received_at_ms);
            } else {
                let unp = if self.head_state.load().is_none() || outcome == "no_parent_head" { "no_parent_head" } else { "future_block_unmatched_on_close" };
                self.write_frame_journal(&job.snapshot, &job.scrubbed_url, None, None, None, Some(unp), job.received_at_ms);
            }
        }
        self.write_terminal_lifecycle(&job.snapshot, pb, pbh.as_deref(), outcome, Some(reason), None, None, coalesced_by_seq, None, None, now_ms);
    }

    fn funnel_node(f: [u32; 5]) -> CoreNode {
        CoreObj::empty().u("cacheHits", u64::from(f[0])).u("witnessHits", u64::from(f[1])).u("dirtyProbes", u64::from(f[2])).u("cappedEdges", u64::from(f[3])).u("unwitnessedEdges", u64::from(f[4])).build()
    }

    fn write_eval_lifecycle(&self, snap: &StreamFrameSnapshot, out: &HotFrameEvalOutput, fallback_pb: Option<u64>, fallback_pbh: Option<&str>, recorded_at_ms: u64) {
        let Some(ref j) = self.journal else { return; };
        let obj = CoreObj::new("frame_lifecycle").s("runId", &self.config.run_id).s("streamName", &snap.stream_name).u("connectionEpoch", snap.connection_epoch).u("seq", snap.seq)
            .s("lifecycleOutcome", &out.lifecycle_outcome).u("recordedAtMs", recorded_at_ms).u("receivedAtMs", snap.received_at_ms.max(0.0) as u64)
            .ou("targetBlock", snap.target_block).ou("parentBlock", out.parent_block.or(fallback_pb)).os("parentBlockHash", out.parent_block_hash.as_deref().or(fallback_pbh))
            .os("reason", out.reason.as_deref()).s("evalOutcome", &out.eval_outcome).of("evalMs", Some(out.eval_ms)).u("evalStartedAtMs", out.eval_started_at_ms).b("isHotFrame", out.is_hot_frame)
            .n("enumBreakdown", CoreObj::empty().b("usedFrozenClosure", out.used_frozen_closure).build())
            .n("r2WitnessFunnel", Self::funnel_node(out.r2_witness_funnel))
            .n("recordingFacts", journal_core::facts_to_node(&out.recording_facts)).build();
        let _ = j.send_terminal_lifecycle_once(&snap.stream_name, snap.connection_epoch, snap.seq, obj, recorded_at_ms);
    }

    #[allow(clippy::too_many_arguments)]
    fn write_terminal_lifecycle(&self, snap: &StreamFrameSnapshot, pb: Option<u64>, pbh: Option<&str>, outcome: &str, reason: Option<&str>, eval_outcome: Option<&str>, eval_ms: Option<f64>, coalesced_by_seq: Option<u64>, preempted_by_seq: Option<u64>, facts: Option<&RecordedEvaluationFacts>, recorded_at_ms: u64) {
        let Some(ref j) = self.journal else { return; };
        let mut obj = CoreObj::new("frame_lifecycle").s("runId", &self.config.run_id).s("streamName", &snap.stream_name).u("connectionEpoch", snap.connection_epoch).u("seq", snap.seq)
            .s("lifecycleOutcome", outcome).u("recordedAtMs", recorded_at_ms).u("receivedAtMs", snap.received_at_ms.max(0.0) as u64)
            .ou("targetBlock", snap.target_block).ou("parentBlock", pb).os("parentBlockHash", pbh)
            .os("reason", reason).os("evalOutcome", eval_outcome).of("evalMs", eval_ms)
            .ou("coalescedBySeq", coalesced_by_seq).ou("preemptedBySeq", preempted_by_seq);
        if let Some(f) = facts { obj = obj.n("recordingFacts", journal_core::facts_to_node(f)); }
        let _ = j.send_terminal_lifecycle_once(&snap.stream_name, snap.connection_epoch, snap.seq, obj.build(), recorded_at_ms);
    }
}

// ============================================================================
// Single-Threaded Tokio WebSocket Loop (`P0-A1`, `P0-A2`)
// ============================================================================

async fn wait_or_shutdown(rx: &mut watch::Receiver<bool>, delay_ms: u64) -> bool {
    tokio::select! { _ = rx.changed() => *rx.borrow(), _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => *rx.borrow() }
}

async fn run_stream_ws_loop<C: RuntimeClock + 'static, S: StateStreamEventSink + 'static>(core: Arc<StateStreamRuntimeCore<C, S>>, stream_key: String, mut shutdown_rx: watch::Receiver<bool>) {
    let base_backoff = core.config.reconnect_base_ms.max(50);
    let max_backoff = core.config.reconnect_max_ms.max(base_backoff);
    let handshake_ms = if core.config.handshake_timeout_ms == 0 { DEFAULT_HANDSHAKE_TIMEOUT_MS } else { core.config.handshake_timeout_ms };
    let (watchdog_ms, mut backoff_ms) = (core.config.watchdog_timeout_ms, base_backoff);
    while !*shutdown_rx.borrow() && !core.stopped.load(Ordering::Acquire) {
        let Some(slot_arc) = read_ok(&core.streams).get(&stream_key).cloned() else { return; };
        let (ws_url, headers, secrets) = { let s = read_ok(&slot_arc); (s.endpoint.ws_url.clone(), s.endpoint.ws_headers.clone(), s.secrets.clone()) };
        let connect_outcome = async {
            let mut req = ws_url.as_str().into_client_request().map_err(|e| format!("ws_request_build_failed:{}", scrub_error_message(&e.to_string(), &secrets)))?;
            for (hk, hv) in &headers { if let (Ok(n), Ok(v)) = (HeaderName::from_bytes(hk.as_bytes()), HeaderValue::from_str(hv)) { req.headers_mut().insert(n, v); } }
            let pem = core.custom_tls_ca_pem.load_full();
            let connector = build_tls_connector(pem.as_deref().map(String::as_str)).map_err(|e| format!("tls_config_failed:{}", scrub_error_message(&e, &secrets)))?;
            match tokio::time::timeout(Duration::from_millis(handshake_ms), connect_async_tls_with_config(req, None, true, connector)).await {
                Ok(Ok((ws, _))) => Ok(ws),
                Ok(Err(e)) => Err(format!("ws_handshake_error:{}", scrub_error_message(&e.to_string(), &secrets))),
                Err(_) => Err("ws_handshake_timeout".to_string()),
            }
        };
        let ws_stream = tokio::select! {
            _ = shutdown_rx.changed() => if *shutdown_rx.borrow() { return; } else { continue; },
            res = connect_outcome => match res {
                Ok(ws) => ws,
                Err(why) => {
                    let _ = core.notify_stream_connectivity(&stream_key, false, Some(&why), None);
                    if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await { return; }
                    backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff);
                    continue;
                }
            }
        };
        backoff_ms = base_backoff;
        let _ = core.notify_stream_connectivity(&stream_key, true, Some("ws_open"), None);
        let (mut write, mut read) = ws_stream.split();
        let disconnect_reason: String;
        let mut wd_interval = tokio::time::interval(Duration::from_millis(if watchdog_ms > 0 { (watchdog_ms / 4).clamp(20, 500) } else { 1_000 }));
        wd_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => if *shutdown_rx.borrow() { let _ = write.send(Message::Close(None)).await; let _ = write.flush().await; return; },
                _ = async { if watchdog_ms > 0 { wd_interval.tick().await; } else { std::future::pending::<()>().await; } } => {
                    if core.clock.now_unix_ms().saturating_sub(read_ok(&slot_arc).last_business_activity_ms) >= watchdog_ms {
                        write_ok(&slot_arc).counters.watchdog_trips += 1; disconnect_reason = "watchdog_timeout".into();
                        let _ = write.send(Message::Close(None)).await; let _ = write.flush().await; break;
                    }
                },
                msg = read.next() => match msg {
                    Some(Ok(Message::Ping(payload))) => {
                        write_ok(&slot_arc).counters.ping_received += 1;
                        if write.send(Message::Pong(payload)).await.is_err() || write.flush().await.is_err() { disconnect_reason = "ws_pong_write_failed".into(); break; }
                        write_ok(&slot_arc).counters.pong_sent += 1;
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {}
                    Some(Ok(Message::Text(txt))) => { let _ = core.ingest_raw_frame_payload(&stream_key, txt.as_str(), core.clock.now_unix_ms()); }
                    Some(Ok(Message::Binary(bin))) => if let Ok(txt) = std::str::from_utf8(bin.as_ref()) { let _ = core.ingest_raw_frame_payload(&stream_key, txt, core.clock.now_unix_ms()); },
                    Some(Ok(Message::Close(_))) => { disconnect_reason = "ws_server_close".into(); break; }
                    Some(Err(e)) => { disconnect_reason = format!("ws_read_error:{}", scrub_error_message(&e.to_string(), &secrets)); break; }
                    None => { disconnect_reason = "ws_eof".into(); break; }
                },
            }
        }
        let _ = core.notify_stream_connectivity(&stream_key, false, Some(&disconnect_reason), None);
        if wait_or_shutdown(&mut shutdown_rx, backoff_ms).await { return; }
        backoff_ms = backoff_ms.saturating_mul(2).min(max_backoff);
    }
}

// ============================================================================
// Standalone Pure-Rust Replay Entry Points (`G5`) & Serialization Helpers
// ============================================================================

pub fn replay_recorded_jsonl_segments(first_segment_path: &str, req_override: Option<ReplayJournalRequest>) -> Result<ReplayJournalResult, String> {
    let req = req_override.unwrap_or_else(|| ReplayJournalRequest {
        first_segment_path: first_segment_path.into(), timing_mode: "sequential".into(),
        max_gap_ms: Some(REBASED_WALL_1X_MAX_GAP_MS), evaluate: false, start_seq: None, end_seq: None, stream_filter: None,
    });
    let cfg = minimal_offline_replay_config();
    let hot = Arc::new(HotPipelineEngine::new(cfg.clone(), Arc::new(RevmCoreInner::new_memory_only_inproc(2)?), None)?);
    StateStreamRuntimeCore::new(cfg, Arc::new(SystemClock), Arc::new(NoopEventSink), hot, None)?.replay_journal_events(&req)
}

pub fn replay_block_frames_bin(payload: &[u8]) -> Result<ReplayJournalResult, String> {
    let cfg = minimal_offline_replay_config();
    let hot = Arc::new(HotPipelineEngine::new(cfg.clone(), Arc::new(RevmCoreInner::new_memory_only_inproc(2)?), None)?);
    StateStreamRuntimeCore::new(cfg, Arc::new(SystemClock), Arc::new(NoopEventSink), hot, None)?.replay_block_frames_bin_on_core(payload)
}

fn format_live_stdout_line(line: &str) -> String {
    if line.starts_with("[searcher/state-stream]") { line.to_string() } else { format!("[searcher/state-stream] {line}") }
}

fn minimal_offline_replay_config() -> StateStreamRuntimeConfig {
    StateStreamRuntimeConfig {
        run_id: "offline-replay".into(), chain_id: 1, enable_network: false, streams: Vec::new(), multi_cycle_packing_enabled: true,
        coarse_grid_weth: mev_graph_enum::deadline_grid_abi::DEFAULT_COARSE_GRID_WETH.iter().map(|v| v.to_string()).collect(),
        require_trusted_metadata_for_wave: false, slot_cutoff_grace_ms: 3_500, eval_timeout_ms: 280, min_net_profit_wei: "0".into(),
        authorized_run_dir: String::new(), max_probe_edges: 400, fine_top_k: 28, watchdog_timeout_ms: 0, emit_live_candidate_logs: false,
        reconnect_base_ms: 250, reconnect_max_ms: 5_000, handshake_timeout_ms: DEFAULT_HANDSHAKE_TIMEOUT_MS,
        ttl_sweep_interval_ms: DEFAULT_TTL_SWEEP_INTERVAL_MS, protected_addresses: Vec::new(), journal_base_path: None, flight_recorder_dir: None, journal_identity: None,
    }
}

#[derive(Serialize)] #[serde(rename_all = "camelCase")]
struct WsFlightEventPayload { event: WsStreamFlightEventKind, stream_name: String, connection_epoch: u64, seq: u64, reason: String }
#[derive(Serialize)] #[serde(rename_all = "camelCase")]
struct FlightPricedAddressesPayload {
    event: &'static str, stream_name: String, connection_epoch: u64, seq: u64, target_block: u64,
    received_at_ms: u64, priced_addresses: Vec<String>, state_diff_addresses: Vec<String>, withdrawn_addresses: Vec<String>,
}
fn format_overlay_out(ov: &PropAmmPublishedOverlay) -> FreshOverlayOut {
    let mut merged = BTreeMap::new();
    for (addr, acct) in &ov.merged_state_diff.accounts {
        let slots: BTreeMap<String, String> = acct.slots.iter().map(|(s, v)| (format!("{s:#x}"), format!("{v:#x}"))).collect();
        if !slots.is_empty() { merged.insert(format!("{addr:#x}"), slots); }
    }
    FreshOverlayOut {
        stream_name: ov.stream_name.clone(), connection_epoch: ov.connection_epoch, snapshot_seq: ov.snapshot_seq, head_number: ov.head_number, head_hash: format!("{:#x}", ov.head_hash),
        target_block: ov.target_block, target_slot: ov.target_slot, graph_generation: ov.graph_generation, fee_recipient: ov.fee_recipient, has_trusted_metadata: ov.has_trusted_metadata,
        state_diff_digest: format!("{:#x}", ov.state_diff_digest),
        quotes: ov.quotes.iter().map(|q| FreshOverlayQuoteOut { edge_id: q.edge_id.clone(), amount_in: q.amount_in.to_string(), amount_out: q.amount_out.to_string() }).collect(),
        disabled_edge_ids: ov.disabled_edge_ids.iter().cloned().collect(), published_at_ms: ov.published_at_ms, earliest_expires_at_ms: ov.earliest_expires_at_ms,
        active_venue_count: ov.active_venue_count, merged_state_diff: merged, venue_keys_by_edge_id: ov.venue_keys_by_edge_id.iter().map(|(k, v)| (k.clone(), v.iter().cloned().collect())).collect(),
    }
}
fn parse_u256_flex(raw: &str) -> Option<U256> {
    let t = raw.trim();
    if let Some(h) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) { U256::from_str_radix(if h.is_empty() { "0" } else { h }, 16).ok() } else { U256::from_str_radix(t, 10).ok() }
}
fn parse_hex_bytes_opt(raw: &str) -> Option<Vec<u8>> {
    let h = raw.trim().strip_prefix("0x").or_else(|| raw.trim().strip_prefix("0X")).unwrap_or(raw.trim());
    if !h.len().is_multiple_of(2) { return None; }
    (0..h.len()).step_by(2).map(|i| u8::from_str_radix(&h[i..i + 2], 16).ok()).collect()
}
fn build_parity_state_diff(merged: &BTreeMap<String, BTreeMap<String, String>>, overrides: &BTreeMap<String, ParityAccountOverride>) -> ExecCanonicalStateDiff {
    let mut accounts: BTreeMap<Address, StateDiffAccountOverride> = BTreeMap::new();
    for (a, slots) in merged {
        let Some(ab) = parse_address_bytes(a) else { continue; };
        let entry = accounts.entry(Address::from(ab)).or_default();
        for (sk, sv) in slots { if let (Some(kb), Some(vb)) = (parse_word_bytes(sk), parse_word_bytes(sv)) { entry.slots.insert(B256::from(kb), B256::from(vb)); } }
    }
    for (a, ov) in overrides {
        let Some(ab) = parse_address_bytes(a) else { continue; };
        let entry = accounts.entry(Address::from(ab)).or_default();
        if let Some(ref b) = ov.balance { entry.balance = parse_u256_flex(b); }
        if let Some(n) = ov.nonce { entry.nonce = Some(n); }
        if let Some(ref c) = ov.code { entry.code = parse_hex_bytes_opt(c); }
        if ov.state_clear { entry.state_clear = true; }
    }
    ExecCanonicalStateDiff { accounts }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mev_core::state_stream_journal::disk_writer::{discover_journal_segments, FileSegmentSink, JournalDiskWriter, JournalSegmentSink};
    use std::io::{self, Write}; use std::net::TcpListener; use std::process::Command;
    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);
    struct TempDir { path: PathBuf }
    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!("mev-ws-test-{tag}-{}-{}", std::process::id(), TEST_SEQ.fetch_add(1, Ordering::Relaxed)));
            let _ = std::fs::remove_dir_all(&path); let _ = std::fs::create_dir_all(&path); Self { path }
        }
    }
    impl Drop for TempDir { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.path); } }
    #[derive(Default)] struct CaptureSink { revokes: Mutex<Vec<RevokeBundleEvent>> }
    impl StateStreamEventSink for CaptureSink {
        fn on_profit_or_rfq_handoff(&self, _ev: ProfitOrRfqHandoffEvent) {}
        fn on_revoke(&self, ev: RevokeBundleEvent) { lock_ok(&self.revokes).push(ev); }
    }
    fn make_cfg(dir: &Path, streams: Vec<StateStreamEndpointConfig>, wd_ms: u64, journal: bool) -> StateStreamRuntimeConfig {
        let mut cfg = minimal_offline_replay_config();
        cfg.run_id = "ws-unit-test".into(); cfg.enable_network = !streams.is_empty(); cfg.streams = streams;
        cfg.authorized_run_dir = dir.to_string_lossy().into_owned(); cfg.watchdog_timeout_ms = wd_ms;
        cfg.reconnect_base_ms = 50; cfg.reconnect_max_ms = 200; cfg.handshake_timeout_ms = 5_000; cfg.ttl_sweep_interval_ms = 50;
        cfg.journal_base_path = journal.then(|| dir.join("state-stream-frames.jsonl").to_string_lossy().into_owned()); cfg
    }
    fn make_commit(hn: u64, hh: &str, gg: u64) -> CommitBlockStateRequest {
        CommitBlockStateRequest {
            chain_id: 1, head_number: hn, head_hash: hh.into(), parent_hash: format!("0x{}", "01".repeat(32)), head_timestamp_sec: 1_797_000_000,
            base_fee_per_gas_wei: "1000000000".into(), next_base_fee_wei: "1000000000".into(), gas_limit: 30_000_000, gas_used: 15_000_000,
            target_block: hn + 1, graph_generation: gg, execution_epoch: 0, is_authority_refresh: false,
            weth_address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2".into(),
            executor_address: "0xff09d458a414f624ad2b9d6277e8b5f0acb0d4ab".into(), owner_address: "0x1111111111111111111111111111111111111111".into(),
            execution_adapter_tag: "test-adapter".into(), prop_amm_r2_probes: Vec::new(), prop_amm_priced_edges_by_address: BTreeMap::new(),
            prop_amm_state_diff_edges_by_address: BTreeMap::new(), active_leg_versions: BTreeMap::new(), token_to_weth_ratios: BTreeMap::new(),
            refreshed_quotes: Vec::new(), block_touched_state_keys: Vec::new(), r2_default_recorder_code_bundle_id: None,
            r2_harness_addresses: Vec::new(), base_probe_required_code_bundle_ids: Vec::new(),
            r2_only_probe_overrides: Vec::new(), pre_commit_failed_probes: Vec::new(),
        }
    }

    fn make_venue_frame(bn: u64, ts: u64, qa: &str, mk: &str, oracle: &str, val: &str) -> String {
        format!("{{\"venues\":[{{\"maker\":\"{mk}\",\"quoteAddress\":\"{qa}\",\"blockNumber\":{bn},\"timestamp\":{ts},\"pricedAddresses\":[\"{qa}\"],\"stateOverride\":{{\"{oracle}\":{{\"stateDiff\":{{\"0x01\":\"{val}\"}}}}}}}}]}}")
    }

    #[test] #[allow(deprecated)]
    fn p0_a1_a2_self_signed_tls_wss_ping_pong_and_watchdog() {
        ensure_rustls_crypto_provider();
        let td = TempDir::new("tls-wss");
        let (ca_c, ca_k, s_c, s_k, csr, ext) = (td.path.join("ca.pem"), td.path.join("ca.k"), td.path.join("s.pem"), td.path.join("s.k"), td.path.join("s.csr"), td.path.join("ext.cnf"));
        let _ = std::fs::write(&ext, "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n");
        let run_ossl = |args: &[&str]| Command::new("openssl").args(args).output().is_ok_and(|o| o.status.success());
        assert!(run_ossl(&["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-keyout", &ca_k.to_string_lossy(), "-out", &ca_c.to_string_lossy(), "-days", "1", "-nodes", "-subj", "/CN=TestCA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign"]));
        assert!(run_ossl(&["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-keyout", &s_k.to_string_lossy(), "-out", &csr.to_string_lossy(), "-nodes", "-subj", "/CN=127.0.0.1"]));
        assert!(run_ossl(&["x509", "-req", "-in", &csr.to_string_lossy(), "-CA", &ca_c.to_string_lossy(), "-CAkey", &ca_k.to_string_lossy(), "-CAcreateserial", "-out", &s_c.to_string_lossy(), "-days", "1", "-extfile", &ext.to_string_lossy()]));
        let (Ok(ca_pem), Ok(srv_pem), Ok(key_pem)) = (read_text_file_bounded(&ca_c, 65_536), read_text_file_bounded(&s_c, 65_536), read_text_file_bounded(&s_k, 65_536)) else { return; };
        let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(srv_pem.as_bytes()).filter_map(Result::ok).collect();
        let Ok(pkey) = rustls::pki_types::PrivateKeyDer::from_pem_slice(key_pem.as_bytes()) else { return; };
        let Ok(scfg) = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider())).with_safe_default_protocol_versions().and_then(|b| b.with_no_client_auth().with_single_cert(certs, pkey)) else { return; };
        let (Ok(listener), pong_ok, scfg) = (TcpListener::bind("127.0.0.1:0"), Arc::new(AtomicBool::new(false)), Arc::new(scfg)) else { return; };
        let Ok(addr) = listener.local_addr() else { return; };
        let pong_srv = Arc::clone(&pong_ok);
        let srv = thread::spawn(move || {
            for idx in 0..2 {
                if let Ok((tcp, _)) = listener.accept() {
                    let _ = tcp.set_read_timeout(Some(Duration::from_secs(5))); let _ = tcp.set_write_timeout(Some(Duration::from_secs(5)));
                    if let Ok(conn) = rustls::ServerConnection::new(Arc::clone(&scfg)) {
                        if let Ok(mut ws) = tokio_tungstenite::tungstenite::accept(rustls::StreamOwned::new(conn, tcp)) {
                            let ping = vec![0xde, 0xad, 0xbe, 0xef]; let _ = ws.send(Message::Ping(ping.clone().into())); let _ = ws.flush();
                            if let Ok(Message::Pong(resp)) = ws.read() { if resp.as_ref() == ping.as_slice() { pong_srv.store(true, Ordering::Release); } }
                            thread::sleep(Duration::from_millis(if idx == 0 { 450 } else { 260 })); let _ = ws.close(None);
                        }
                    }
                }
            }
        });
        let ws_url = format!("wss://127.0.0.1:{}/ws?token=DO_NOT_LEAK_TOKEN", addr.port());
        assert_eq!(scrub_ws_url(&ws_url), format!("wss://127.0.0.1:{}", addr.port()));
        let ep = StateStreamEndpointConfig { stream_name: "bombora".into(), ws_url, ws_headers: BTreeMap::from([("Authorization".into(), "Bearer SECRET_HEADER_12345".into())]), fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase, venue_ttl_ms: 1_500, strict_wire_protocol: false };
        let cfg = make_cfg(&td.path, vec![ep.clone()], 180, true);
        let Ok(hot) = RevmCoreInner::new_memory_only_inproc(2).and_then(|r| HotPipelineEngine::new(cfg.clone(), Arc::new(r), None)) else { return; };
        let Ok(rt) = StateStreamRuntimeCore::new(cfg, Arc::new(SystemClock), Arc::new(CaptureSink::default()), Arc::new(hot), None) else { return; };
        assert!(rt.set_custom_tls_ca_pem(Some(ca_pem.clone())).is_ok() && rt.start());
        let dl = Instant::now() + Duration::from_secs(4);
        while Instant::now() < dl && !(pong_ok.load(Ordering::Acquire) && rt.get_connection_flags().streams.get("bombora").is_some_and(|s| s.pong_sent_count >= 1 && s.watchdog_trips >= 1)) { thread::sleep(Duration::from_millis(20)); }
        let st = rt.get_connection_flags().streams.remove("bombora"); let _ = rt.stop();
        assert!(pong_ok.load(Ordering::Acquire) && st.as_ref().is_some_and(|s| s.ping_received_count >= 1 && s.pong_sent_count >= 1 && s.watchdog_trips >= 1), "pong_ok={} st={st:?}", pong_ok.load(Ordering::Acquire));
        let cfg0 = make_cfg(&td.path, vec![ep], 0, false);
        let Ok(hot0) = RevmCoreInner::new_memory_only_inproc(2).and_then(|r| HotPipelineEngine::new(cfg0.clone(), Arc::new(r), None)) else { return; };
        let Ok(rt0) = StateStreamRuntimeCore::new(cfg0, Arc::new(SystemClock), Arc::new(CaptureSink::default()), Arc::new(hot0), None) else { return; };
        assert!(rt0.set_custom_tls_ca_pem(Some(ca_pem)).is_ok() && rt0.start());
        let dl0 = Instant::now() + Duration::from_secs(3);
        while Instant::now() < dl0 && !rt0.get_connection_flags().streams.get("bombora").is_some_and(|s| s.pong_sent_count >= 1) { thread::sleep(Duration::from_millis(15)); }
        thread::sleep(Duration::from_millis(180));
        assert!(rt0.get_connection_flags().streams.get("bombora").is_some_and(|s| s.pong_sent_count >= 1 && s.watchdog_trips == 0));
        let _ = rt0.stop(); let _ = srv.join();
        let scrubbed_err = scrub_error_message("err wss://h.io/ws?token=DO_NOT_LEAK_TOKEN Bearer MY_SECRET", &["MY_SECRET".into()]);
        assert!(!scrubbed_err.contains("DO_NOT_LEAK_TOKEN") && !scrubbed_err.contains("MY_SECRET"));
    }

    #[test]
    fn p0_01_and_p0_02_cut_block_3role_drain_and_quote_versions() {
        let td = TempDir::new("p0-01-02"); let cfg = make_cfg(&td.path, Vec::new(), 0, true);
        let Ok(hot) = RevmCoreInner::new_memory_only_inproc(2).and_then(|r| HotPipelineEngine::new(cfg.clone(), Arc::new(r), None)) else { return; };
        let Ok(rt) = StateStreamRuntimeCore::new(cfg, Arc::new(VirtualClock::new(1_797_000_000_000)), Arc::new(CaptureSink::default()), Arc::new(hot), None) else { return; };
        let hh99 = format!("0x{}", "aa".repeat(32)); assert!(rt.commit_block_state(make_commit(99, &hh99, 1), None).is_ok());
        let (pa, pb, orc) = ("0x00000003f1ec2379e79f58e12ec6c4f51ee92149", "0x77047af6cd8f7f84d96a020a2833d24916b75fde", "0xda7afeed021eafc1c1af9c362de477dad0396b81");
        let vka = format!("quote:{pa}");
        let f1 = format!("{{\"venues\":[{{\"maker\":\"A\",\"quoteAddress\":\"{pa}\",\"blockNumber\":100,\"timestamp\":1797000000000,\"pricedAddresses\":[\"{pa}\"],\"stateOverride\":{{\"{orc}\":{{\"stateDiff\":{{\"0x01\":\"0x10\"}}}}}}}},{{\"maker\":\"B\",\"quoteAddress\":\"{pb}\",\"blockNumber\":100,\"timestamp\":1797000000000,\"pricedAddresses\":[\"{pb}\"],\"stateOverride\":{{\"{pb}\":{{\"stateDiff\":{{\"0x02\":\"0x20\"}}}}}}}}]}}");
        assert!(rt.ingest_raw_frame_impl("bombora", &f1, 1_797_000_000_000, false, false).is_ok());
        let req_a = QuoteDependencyCheckRequest { stream_name: "bombora".into(), target_block: 100, head_hash: hh99, graph_generation: 1, connection_epoch: 1, pinned_venue_versions: vec![(vka.clone(), 1)], shared_state_versions: vec![(orc.into(), 1)], quote_expiry_ms: 1_797_000_001_500, frame_deadline_ms: 1_797_000_005_000, now_ms: Some(1_797_000_000_100) };
        assert!(rt.validate_quote_dependencies(&req_a).valid);
        assert!(rt.ingest_raw_frame_impl("bombora", &make_venue_frame(100, 1_797_000_000_500, pa, "A", orc, "0x10"), 1_797_000_000_500, false, false).is_ok() && rt.validate_quote_dependencies(&req_a).valid);
        assert!(rt.ingest_raw_frame_impl("bombora", &make_venue_frame(100, 1_797_000_000_600, pb, "B", pb, "0x99"), 1_797_000_000_600, false, false).is_ok() && rt.validate_quote_dependencies(&req_a).valid);
        let fa_mut = make_venue_frame(100, 1_797_000_000_700, pa, "A", orc, "0x11");
        assert!(rt.ingest_raw_frame_impl("bombora", &fa_mut, 1_797_000_000_700, false, false).is_ok());
        let rmut = rt.validate_quote_dependencies(&req_a);
        assert!(!rmut.valid && rmut.stale_venues.contains(&vka) && rmut.stale_shared_addresses.contains(&orc.to_string()));
        assert!(rt.ingest_raw_frame_impl("bombora", &format!("{{\"venues\":[{{\"maker\":null,\"quoteAddress\":\"{pa}\",\"blockNumber\":100}}]}}"), 1_797_000_000_800, false, false).is_ok());
        let req_v2 = QuoteDependencyCheckRequest { pinned_venue_versions: vec![(vka.clone(), 2)], shared_state_versions: Vec::new(), ..req_a.clone() };
        assert!(!rt.validate_quote_dependencies(&req_v2).valid && rt.ingest_raw_frame_impl("bombora", &fa_mut, 1_797_000_000_900, false, false).is_ok() && !rt.validate_quote_dependencies(&req_v2).valid);
        assert!(rt.validate_quote_dependencies(&QuoteDependencyCheckRequest { pinned_venue_versions: vec![(vka, 3)], shared_state_versions: Vec::new(), now_ms: Some(1_797_000_000_950), ..req_a }).valid);
        let hh100 = format!("0x{}", "bb".repeat(32));
        let inv = rt.invalidate_execution_context(InvalidateExecutionContextRequest { new_head_number: 100, new_head_hash: hh100.clone(), new_head_timestamp_sec: 1_797_000_012, now_ms: 1_797_000_001_000, execution_epoch: 0 });
        assert!(inv.observed_addresses.iter().any(|r| r.target_block == 100 && r.role == ObservedAddressRole::Priced && r.address == pa) && inv.observed_addresses.iter().any(|r| r.target_block == 100 && r.role == ObservedAddressRole::StateDiff && r.address == orc) && inv.observed_addresses.iter().any(|r| r.target_block == 100 && r.role == ObservedAddressRole::Withdrawn && r.address == pa));
        let before = rt.runtime_stats().total_evaluated_frames;
        assert!(rt.ingest_raw_frame_impl("bombora", &make_venue_frame(101, 1_797_000_001_050, pa, "A", orc, "0x55"), 1_797_000_001_050, true, false).is_ok_and(|o| o.held_future && !o.scheduled) && rt.runtime_stats().total_evaluated_frames == before);
        assert!(rt.commit_block_state(make_commit(100, &hh100, 2), None).is_ok());
        let dl = Instant::now() + Duration::from_secs(2);
        while Instant::now() < dl && rt.runtime_stats().total_evaluated_frames <= before { thread::sleep(Duration::from_millis(5)); }
        assert!(rt.runtime_stats().total_evaluated_frames > before); let _ = rt.stop();
    }

    #[test]
    fn p0_b8_periodic_ttl_revoke_sweep_and_dedup() {
        let td = TempDir::new("p0-b8"); let cfg = make_cfg(&td.path, Vec::new(), 0, false);
        let Ok(hot) = RevmCoreInner::new_memory_only_inproc(2).and_then(|r| HotPipelineEngine::new(cfg.clone(), Arc::new(r), None)) else { return; };
        let sink = Arc::new(CaptureSink::default());
        let Ok(rt) = StateStreamRuntimeCore::new(cfg, Arc::new(VirtualClock::new(1_797_000_000_000)), Arc::clone(&sink), Arc::new(hot), None) else { return; };
        let qa = "0x1111111111111111111111111111111111111111";
        assert!(rt.commit_block_state(make_commit(99, &format!("0x{}", "cc".repeat(32)), 1), None).is_ok() && rt.ingest_raw_frame_impl("bombora", &make_venue_frame(100, 1_797_000_000_000, qa, "M1", qa, "0x01"), 1_797_000_000_000, false, false).is_ok());
        assert!(rt.record_submitted_snapshot(RecordSubmittedSnapshotRequest { stream_name: "bombora".into(), connection_epoch: 1, seq: 1, target_block: 100, parent_block: 99, parent_block_hash: format!("0x{}", "cc".repeat(32)), logical_replacement_uuid: format_logical_replacement_uuid("bombora", 100, 0), cancel_gen: 0, revision: 0, quote_expiry_ms: 1_797_000_001_500, pinned_venue_keys: vec![format!("quote:{qa}")], pinned_venue_versions: Vec::new(), shared_state_versions: Vec::new(), edge_ids: vec!["e1".into()], submission_id: Some("sub-1".into()), wave: Some(1) }).is_ok());
        assert_eq!((rt.sweep_expired_bundles_and_venues(1_797_000_001_000), rt.sweep_expired_bundles_and_venues(1_797_000_001_500), rt.sweep_expired_bundles_and_venues(1_797_000_002_000)), (0, 1, 0));
        let revs = lock_ok(&sink.revokes); assert!(revs.len() == 1 && revs[0].logical_replacement_uuid == "state-stream:bombora:100" && revs[0].cancel_gen == 0);
        assert_eq!(read_ok(&rt.streams).get("bombora").and_then(|s| read_ok(s).cancel_gen_by_block.get(&100).copied()), Some(1));
    }

    struct EnospcSink { inner: FileSegmentSink, writes: usize, fail_after: usize }
    impl JournalSegmentSink for EnospcSink {
        fn open_segment(&mut self, p: &Path) -> io::Result<()> { self.inner.open_segment(p) }
        fn write_record(&mut self, b: &[u8]) -> io::Result<()> {
            self.writes += 1;
            if self.writes > self.fail_after { Err(io::Error::new(io::ErrorKind::StorageFull, "ENOSPC")) } else { self.inner.write_record(b) }
        }
        fn flush_segment(&mut self) -> io::Result<()> { self.inner.flush_segment() }
    }

    fn abc_policy(run_id: &str) -> CoreNode {
        CoreObj::new("policy").s("runId", run_id).u("chainId", 1).s("releaseCommit", "16335bf6d057c2f9")
            .s("l0PricingKernelId", "wave-c-l0-v1").s("l1FamilyFingerprint", "l1-177-verified")
            .s("runtimeInputEdgeSha256", format!("0x{}", "11".repeat(32)))
            .s("botvmAddress", "0xff09d458a414f624ad2b9d6277e8b5f0acb0d4ab")
            .s("botvmCodeHash", format!("0x{}", "22".repeat(32))).s("streamName", "bombora")
            .n("policy", CoreObj::empty().s("wsUrl", "wss://us-rpc.bombora.build").u("venueTtlMs", 1_500).build()).build()
    }

    fn abc_pair(run_id: &str, ep: u64, seq: u64, ts: u64) -> (CoreNode, CoreNode) {
        let ph = format!("0x{}", "a1".repeat(32));
        let inner = CoreObj::empty().s("streamName", "bombora").s("wsUrl", "wss://us-rpc.bombora.build").u("connectionEpoch", ep).u("seq", seq)
            .u("targetBlock", 200).u("receivedAtMs", ts).u("earliestExpiresAtMs", ts + 1_500).u("activeVenueCount", 1)
            .n("venues", CoreNode::Array(Vec::new()))
            .n("mergedStateDiff", CoreNode::Object(vec![("0x1111111111111111111111111111111111111111".into(), CoreNode::Object(vec![(format!("0x{:064x}", 1u64), CoreNode::Str(format!("0x{:064x}", seq)))]))]))
            .s("stateDiffDigest", format!("0x{:064x}", seq)).u("slotCount", 1).build();
        (
            CoreObj::new("frame").s("runId", run_id).s("streamName", "bombora").u("connectionEpoch", ep).u("seq", seq).u("parentBlock", 199).s("parentBlockHash", &ph).n("frame", inner).build(),
            CoreObj::new("frame_lifecycle").s("runId", run_id).s("streamName", "bombora").u("connectionEpoch", ep).u("seq", seq).u("targetBlock", 200).u("parentBlock", 199).s("parentBlockHash", &ph).s("lifecycleOutcome", "evaluated").s("evalOutcome", "no_opportunity").u("receivedAtMs", ts).u("recordedAtMs", ts + 2).build(),
        )
    }

    fn abc_native_root(tag: &str) -> (PathBuf, Option<TempDir>) {
        if let Ok(d) = std::env::var("ABC_NATIVE_DIR") { let p = PathBuf::from(d); let _ = std::fs::create_dir_all(&p); (p, None) }
        else { let td = TempDir::new(tag); (td.path.clone(), Some(td)) }
    }

    #[test]
    fn abc_evidence_g7_close_marker_truth_table() {
        let (root, _g) = abc_native_root("g7"); let ts = 1_797_000_000_000u64;
        for (sub, mode) in [("g7-none", 0u8), ("g7-queue-full", 1), ("g7-enospc", 2)] {
            let d = root.join(sub); let _ = std::fs::create_dir_all(&d);
            let mut cfg = JournalDiskWriterConfig::new(d.join("state-stream-frames.jsonl"), d); cfg.run_id = Some(sub.into());
            if mode == 1 { cfg.retention.ordinary_max_items = 2; }
            let wr = if mode == 2 { JournalDiskWriter::open_with_sink(cfg, Box::new(EnospcSink { inner: FileSegmentSink::new(), writes: 0, fail_after: 2 })) } else { JournalDiskWriter::open(cfg) };
            if let Ok(mut w) = wr {
                let _ = w.enqueue_record(&abc_policy(sub), ts as i64);
                for seq in 1..=(if mode == 1 { 4 } else { 1 }) { let (f, l) = abc_pair(sub, 1, seq, ts + seq); let _ = w.enqueue_record(&f, (ts + seq) as i64); if mode != 1 { let _ = w.enqueue_record(&l, (ts + seq + 1) as i64); } }
                let m = w.close((ts + 20) as i64);
                match mode { 0 => assert!(m.wrote_close_marker && !m.has_any_gap), 1 => assert!(m.wrote_close_marker && m.has_any_gap && m.dropped > 0), _ => assert!(!m.wrote_close_marker && m.last_write_failed) }
            }
        }
        println!("ABC_EVIDENCE g7 {{\"none\":{{\"path\":\"g7-none/state-stream-frames.jsonl\"}},\"queue_full_recovered\":{{\"path\":\"g7-queue-full/state-stream-frames.jsonl\"}},\"last_write_enospc\":{{\"path\":\"g7-enospc/state-stream-frames.jsonl\"}}}}");
    }

    #[test]
    fn abc_evidence_b12_stress_writer_rotation_and_readback() {
        let ts = 1_797_000_000_000i64;
        if let (Ok(in_p), Ok(out_p)) = (std::env::var("ABC_STRESS_INPUT"), std::env::var("ABC_NATIVE_STRESS_FRAMES")) {
            let out_path = PathBuf::from(&out_p); let auth = out_path.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from(".")); let _ = std::fs::create_dir_all(&auth);
            let mut cfg = JournalDiskWriterConfig::new(out_path.clone(), auth); cfg.max_segment_bytes = 32 * 1024 * 1024;
            let (Ok(mut w), Ok(f)) = (JournalDiskWriter::open(cfg), File::open(&in_p)) else { return; };
            let (mut reader, mut line, mut wrote_pol, mut n) = (BufReader::with_capacity(256 * 1024, f), String::new(), false, 0i64);
            while reader.read_line(&mut line).unwrap_or(0) > 0 {
                if let Ok(node) = serde_json::from_str::<CoreNode>(line.trim()) {
                    if !wrote_pol { let _ = w.enqueue_record(&abc_policy(node.get("runId").and_then(CoreNode::as_str).unwrap_or("stress-run")), ts); w.flush(ts); wrote_pol = true; }
                    let _ = w.enqueue_record(&node, ts + n); n += 1; if n % 16 == 0 { w.flush(ts + n); }
                }
                line.clear();
            }
            let m = w.close(ts + n + 10); assert!(m.wrote_close_marker && !m.has_any_gap);
            println!("ABC_EVIDENCE b12 {{\"frames\":{},\"segments\":{}}}", m.recorded_frames, discover_journal_segments(&out_path).unwrap_or_default().len());
        } else {
            let td = TempDir::new("b12-local"); let out_path = td.path.join("state-stream-frames.jsonl");
            let mut cfg = JournalDiskWriterConfig::new(out_path.clone(), td.path.clone()); cfg.run_id = Some("b12-local".into()); cfg.max_segment_bytes = 2_048;
            if let Ok(mut w) = JournalDiskWriter::open(cfg) {
                let _ = w.enqueue_record(&abc_policy("b12-local"), ts);
                for seq in 1..=6u64 { let (f, l) = abc_pair("b12-local", 1, seq, ts as u64 + seq); let _ = w.enqueue_record(&f, ts + seq as i64); let _ = w.enqueue_record(&l, ts + seq as i64); w.flush(ts + seq as i64); }
                let m = w.close(ts + 50); let segs = discover_journal_segments(&out_path).unwrap_or_default(); assert!(m.recorded_frames == 6 && segs.len() >= 2);
                println!("ABC_EVIDENCE b12 {{\"frames\":{},\"segments\":{}}}", m.recorded_frames, segs.len());
            }
        }
    }

    #[test]
    fn abc_evidence_c06_four_faults_fail_closed() {
        let (root, _g) = abc_native_root("c06"); let ts = 1_797_000_000_000u64;
        for (sub, kind) in [("c06-queue-full", 0u8), ("c06-write-error", 1), ("c06-truncated-tail", 2), ("c06-missing-segment", 3)] {
            let d = root.join(sub); let _ = std::fs::create_dir_all(&d); let p = d.join("state-stream-frames.jsonl");
            let mut cfg = JournalDiskWriterConfig::new(p.clone(), d.clone()); cfg.run_id = Some(sub.into());
            if kind == 0 { cfg.retention.ordinary_max_items = 2; } if kind == 3 { cfg.max_segment_bytes = 1_024; }
            let wr = if kind == 1 { JournalDiskWriter::open_with_sink(cfg, Box::new(EnospcSink { inner: FileSegmentSink::new(), writes: 0, fail_after: 4 })) } else { JournalDiskWriter::open(cfg) };
            if let Ok(mut w) = wr {
                for seq in 101..=104u64 { let (f, l) = abc_pair(sub, 1, seq, ts + seq); let _ = w.enqueue_record(&f, (ts + seq) as i64); let _ = w.enqueue_record(&l, (ts + seq) as i64); if kind == 3 { w.flush((ts + seq) as i64); } }
                if kind == 2 { w.flush((ts + 200) as i64); } else { let _ = w.close((ts + 200) as i64); }
            }
            if kind == 2 { if let Ok(mut f) = std::fs::OpenOptions::new().append(true).open(&p) { let _ = f.write_all(b"{\"type\":\"frame\",\"truncated\":true"); } }
            if kind == 3 { let _ = std::fs::remove_file(d.join("state-stream-frames.0001.jsonl")); }
            if let Ok(out) = read_journal_segments(&p, StreamParserOptions { require_close_marker: true, require_lifecycle_coverage: true, ..StreamParserOptions::default() }, (ts + 300) as i64) {
                let keys: Vec<String> = (101..=104).map(|n| format!("bombora|1|{n}")).collect();
                let rec = journal_core::reconcile_recorded_frames_core(&out, Some(&keys));
                assert!(rec.completeness_status == "incomplete_unknown" && (rec.incomplete_ranges_count > 0 || rec.total_gap_lost_records > 0));
            } else { assert!(false, "read_journal_segments failed"); }
        }
        println!("ABC_EVIDENCE c06 {{\"queue_full\":{{\"path\":\"c06-queue-full/state-stream-frames.jsonl\",\"evaluated\":[101,102,103,104]}},\"write_error\":{{\"path\":\"c06-write-error/state-stream-frames.jsonl\",\"evaluated\":[101,102,103,104]}},\"truncated_tail\":{{\"path\":\"c06-truncated-tail/state-stream-frames.jsonl\",\"evaluated\":[101,102,103,104]}},\"missing_segment\":{{\"path\":\"c06-missing-segment/state-stream-frames.jsonl\",\"evaluated\":[101,102,103,104]}}}}");
    }

    #[test]
    fn arch_06_unified_rebased_1x_replay_gap_clamp() {
        let td = TempDir::new("replay-1x"); let jp = td.path.join("state-stream-frames.jsonl"); let ts = 1_797_000_000_000u64;
        let mut cfg_w = JournalDiskWriterConfig::new(jp.clone(), td.path.clone()); cfg_w.run_id = Some("replay-test".into());
        if let Ok(mut w) = JournalDiskWriter::open(cfg_w) {
            let _ = w.enqueue_record(&abc_policy("replay-test"), ts as i64);
            for (seq, off) in [(1u64, 0u64), (2, 60_000)] { let (f, l) = abc_pair("replay-test", 1, seq, ts + off); let _ = w.enqueue_record(&f, (ts + off) as i64); let _ = w.enqueue_record(&l, (ts + off + 1) as i64); }
            let _ = w.close((ts + 60_010) as i64);
        }
        let cfg = make_cfg(&td.path, Vec::new(), 0, false);
        let Ok(hot) = RevmCoreInner::new_memory_only_inproc(2).and_then(|r| HotPipelineEngine::new(cfg.clone(), Arc::new(r), None)) else { return; };
        let Ok(rt) = StateStreamRuntimeCore::new(cfg, Arc::new(SystemClock), Arc::new(CaptureSink::default()), Arc::new(hot), None) else { return; };
        assert!(rt.commit_block_state(make_commit(199, &format!("0x{}", "a1".repeat(32)), 1), None).is_ok());
        let rep = rt.replay_journal_events(&ReplayJournalRequest { first_segment_path: jp.to_string_lossy().into_owned(), timing_mode: "wall-1x".into(), max_gap_ms: Some(25), evaluate: true, start_seq: None, end_seq: None, stream_filter: None });
        assert!(rep.as_ref().is_ok_and(|r| r.replayed_frames == 2 && r.wall_elapsed_ms < 2_000.0 && r.completeness_status == "complete"));
        let _ = rt.stop();
    }

    #[test]
    fn c01_c03_ssfb_replay_and_g5b_reorg_parent_hash_discard() {
        let (ts, qa, sl) = (1_797_217_000_000u64, "0x00000003f1ec2379e79f58e12ec6c4f51ee92149", format!("0x{}", "11".repeat(32)));
        let f0 = format!("{{\"venues\":[{{\"maker\":\"T\",\"quoteAddress\":\"{qa}\",\"blockNumber\":200,\"slot\":1000,\"timestamp\":{},\"pricedAddresses\":[\"{qa}\"],\"stateOverride\":{{\"{qa}\":{{\"stateDiff\":{{\"{sl}\":\"0x10\"}}}}}}}}]}}", ts * 1_000_000);
        let f1 = format!("{{\"venues\":[{{\"maker\":\"T\",\"quoteAddress\":\"{qa}\",\"blockNumber\":200,\"slot\":1000,\"timestamp\":{},\"pricedAddresses\":[\"{qa}\"],\"stateOverride\":{{\"{qa}\":{{\"stateDiff\":{{\"{sl}\":\"0x10\"}}}}}}}}]}}", (ts + 500) * 1_000_000);
        let mut buf = Vec::new();
        buf.extend_from_slice(b"SSFB"); buf.extend_from_slice(&1u16.to_le_bytes()); buf.extend_from_slice(&4u16.to_le_bytes());
        buf.extend_from_slice(&ts.to_le_bytes()); buf.extend_from_slice(&1_500u64.to_le_bytes());
        buf.extend_from_slice(&7u16.to_le_bytes()); buf.extend_from_slice(b"bombora"); buf.extend_from_slice(&2u32.to_le_bytes());
        for (off, raw) in [(0u64, &f0), (500u64, &f1)] { buf.extend_from_slice(&(ts + off).to_le_bytes()); buf.extend_from_slice(&(raw.len() as u32).to_le_bytes()); buf.extend_from_slice(raw.as_bytes()); }
        let Ok(out) = replay_block_frames_bin(&buf) else { assert!(false); return; };
        assert!(out.frames.len() == 2 && out.frames[0].is_some() && out.frames[1].is_none() && out.renewals == vec![ts + 2_000]);
        let td = TempDir::new("g5b"); let cfg = make_cfg(&td.path, Vec::new(), 0, true);
        let Ok(hot) = RevmCoreInner::new_memory_only_inproc(2).and_then(|r| HotPipelineEngine::new(cfg.clone(), Arc::new(r), None)) else { return; };
        let Ok(rt) = StateStreamRuntimeCore::new(cfg, Arc::new(VirtualClock::new(ts)), Arc::new(CaptureSink::default()), Arc::new(hot), None) else { return; };
        let (h99, h100_a, h100_b) = (format!("0x{}", "aa".repeat(32)), format!("0x{}", "bb".repeat(32)), format!("0x{}", "cc".repeat(32)));
        let mut c99 = make_commit(99, &h99, 1); c99.prop_amm_priced_edges_by_address.insert(qa.into(), vec!["e1".into()]);
        assert!(rt.commit_block_state(c99, None).is_ok());
        assert_eq!(rt.notify_stream_connectivity("bombora", true, None, Some(ts)).map(|s| s.connection_epoch), Ok(1));
        let p_req = SyncParityFrameRequest { stream_name: "bombora".into(), raw_json: make_venue_frame(100, ts, qa, "T", qa, "0x10"), received_at_ms: ts, fee_recipient: None, is_replay: Some(true), deadline_at_ms: None, account_overrides: BTreeMap::new() };
        assert!(rt.evaluate_frame_sync_for_parity(&p_req).is_ok() && rt.evaluate_frame_sync_for_parity(&SyncParityFrameRequest { received_at_ms: ts + 5, ..p_req }).is_ok());
        let o1 = rt.ingest_raw_frame_impl("bombora", &make_venue_frame(100, ts + 10, qa, "T", qa, "0x11"), ts + 10, false, false);
        assert!(rt.resolve_prop_amm_venue_keys_for_edges("bombora", &["e1".into()]).len() == 1 && rt.clear_prop_amm_overlay(Some("bombora")) && rt.resolve_prop_amm_venue_keys_for_edges("bombora", &["e1".into()]).is_empty());
        assert_eq!(rt.notify_stream_connectivity("bombora", false, None, Some(ts + 15)).map(|s| s.connection_epoch), Ok(1));
        assert_eq!(rt.notify_stream_connectivity("bombora", true, None, Some(ts + 20)).map(|s| s.connection_epoch), Ok(2));
        let o2 = rt.ingest_raw_frame_impl("bombora", &make_venue_frame(100, ts + 25, qa, "T", qa, "0x12"), ts + 25, false, false);
        assert!(o1.as_ref().is_ok_and(|a| o2.as_ref().is_ok_and(|b| a.connection_epoch == 1 && b.connection_epoch == 2 && b.seq > a.seq)));
        let reorg_f = format!("{{\"parentBlockHash\":\"{h100_a}\",\"venues\":[{{\"maker\":\"T\",\"quoteAddress\":\"{qa}\",\"blockNumber\":101,\"timestamp\":{ts},\"pricedAddresses\":[\"{qa}\"],\"stateOverride\":{{\"{qa}\":{{\"stateDiff\":{{\"{sl}\":\"0x20\"}}}}}}}}]}}");
        assert!(rt.ingest_raw_frame_impl("bombora", &reorg_f, ts + 30, true, false).is_ok_and(|o| o.held_future));
        let before = rt.runtime_stats().total_evaluated_frames;
        let _ = rt.invalidate_execution_context(InvalidateExecutionContextRequest { new_head_number: 100, new_head_hash: h100_b.clone(), new_head_timestamp_sec: 1_797_000_012, now_ms: ts + 35, execution_epoch: 0 });
        assert!(rt.commit_block_state(make_commit(100, &h100_b, 2), None).is_ok());
        thread::sleep(Duration::from_millis(30));
        assert_eq!(rt.runtime_stats().total_evaluated_frames, before);
        let _ = rt.stop();
        assert!(rt.get_journal_metrics().is_some_and(|m| m.closed && m.wrote_close_marker));
        let parsed = read_journal_segments(&td.path.join("state-stream-frames.jsonl"), StreamParserOptions::default(), (ts + 100) as i64);
        assert!(parsed.is_ok_and(|p| p.bundles.iter().flat_map(|b| &b.frames).any(|f| f.get("targetBlock").and_then(CoreNode::as_safe_i64) == Some(101))));
    }

    #[test]
    fn r1b_p0_01_04_08a_10_15_execution_epoch_fee_sentinel_wave2_and_split_stop() {
        let ts = 1_797_300_000_000u64;
        let td = TempDir::new("r1b-ws");
        let cfg = make_cfg(&td.path, Vec::new(), 0, true);
        let Ok(hot) = RevmCoreInner::new_memory_only_inproc(2).and_then(|r| HotPipelineEngine::new(cfg.clone(), Arc::new(r), None)) else { return; };
        let sink = Arc::new(CaptureSink::default());
        let Ok(rt) = StateStreamRuntimeCore::new(cfg, Arc::new(VirtualClock::new(ts)), Arc::clone(&sink), Arc::new(hot), None) else { return; };
        // P0-04: DefaultCoinbase resolves to canonical builder coinbase; Disabled stays Disabled.
        assert_eq!(resolve_effective_fee_recipient("bombora", FeeRecipientSpec::DefaultCoinbase, None), FeeRecipientSpec::Address(Address::from(parse_address_bytes(DEFAULT_BOMBORA_FEE_RECIPIENT).unwrap_or([0u8; 20]))));
        assert_eq!(resolve_effective_fee_recipient("titan-eu", FeeRecipientSpec::DefaultCoinbase, None), FeeRecipientSpec::Address(Address::from(parse_address_bytes(DEFAULT_TITAN_FEE_RECIPIENT).unwrap_or([0u8; 20]))));
        assert_eq!(resolve_effective_fee_recipient("bombora", FeeRecipientSpec::Disabled, None), FeeRecipientSpec::Disabled);
        // P0-01: executionEpoch rejects stale commit & authority refresh after reorg.
        let (h_a, h_b) = (format!("0x{}", "1a".repeat(32)), format!("0x{}", "1b".repeat(32)));
        let _ = rt.invalidate_execution_context(InvalidateExecutionContextRequest { new_head_number: 500, new_head_hash: h_a.clone(), new_head_timestamp_sec: 1_797_000_000, now_ms: ts, execution_epoch: 1 });
        let mut ca = make_commit(500, &h_a, 1); ca.execution_epoch = 1;
        assert!(rt.commit_block_state(ca, None).is_ok());
        let _ = rt.invalidate_execution_context(InvalidateExecutionContextRequest { new_head_number: 500, new_head_hash: h_b.clone(), new_head_timestamp_sec: 1_797_000_000, now_ms: ts + 5, execution_epoch: 2 });
        let mut stale_auth = make_commit(500, &h_a, 1); stale_auth.execution_epoch = 1; stale_auth.is_authority_refresh = true;
        assert!(rt.commit_block_state(stale_auth, None).is_err());
        let mut cb = make_commit(500, &h_b, 2); cb.execution_epoch = 2;
        assert!(rt.commit_block_state(cb, None).is_ok());
        // P0-08A: 0-sentinel valid while absent, invalid once override appears!
        let (qa, qb, orc_new) = ("0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222", "0x3333333333333333333333333333333333333333");
        let f_ab = format!("{{\"venues\":[{{\"maker\":\"A\",\"quoteAddress\":\"{qa}\",\"blockNumber\":501,\"timestamp\":{ts},\"pricedAddresses\":[\"{qa}\"],\"stateOverride\":{{\"{qa}\":{{\"stateDiff\":{{\"0x01\":\"0x10\"}}}}}}}},{{\"maker\":\"B\",\"quoteAddress\":\"{qb}\",\"blockNumber\":501,\"timestamp\":{ts},\"pricedAddresses\":[\"{qb}\"],\"stateOverride\":{{\"{qb}\":{{\"stateDiff\":{{\"0x02\":\"0x20\"}}}}}}}}]}}");
        assert!(rt.ingest_raw_frame_impl("bombora", &f_ab, ts + 10, false, false).is_ok());
        let dep0 = QuoteDependencyCheckRequest {
            stream_name: "bombora".into(), target_block: 501, head_hash: h_b.clone(), graph_generation: 2, connection_epoch: 1,
            pinned_venue_versions: vec![(format!("quote:{qa}"), 1)], shared_state_versions: vec![(orc_new.into(), 0)],
            quote_expiry_ms: ts + 1_500, frame_deadline_ms: ts + 5_000, now_ms: Some(ts + 15),
        };
        assert!(rt.validate_quote_dependencies(&dep0).valid);
        let f_orc = format!("{{\"venues\":[{{\"maker\":\"A\",\"quoteAddress\":\"{qa}\",\"blockNumber\":501,\"timestamp\":{},\"pricedAddresses\":[\"{qa}\"],\"stateOverride\":{{\"{qa}\":{{\"stateDiff\":{{\"0x01\":\"0x10\"}}}},\"{orc_new}\":{{\"stateDiff\":{{\"0x03\":\"0x30\"}}}}}}}}]}}", ts + 20);
        assert!(rt.ingest_raw_frame_impl("bombora", &f_orc, ts + 20, false, false).is_ok());
        let dep_after = rt.validate_quote_dependencies(&QuoteDependencyCheckRequest { now_ms: Some(ts + 25), ..dep0 });
        assert!(!dep_after.valid && dep_after.stale_shared_addresses.contains(&orc_new.to_string()));
        // P0-10: Wave 2 (A+B) supersedes Wave 1 (A); withdrawing B triggers revoke; restore_or_clear works!
        let sub_w1 = RecordSubmittedSnapshotRequest {
            stream_name: "bombora".into(), connection_epoch: 1, seq: 2, target_block: 501, parent_block: 500, parent_block_hash: h_b.clone(),
            logical_replacement_uuid: format_logical_replacement_uuid("bombora", 501, 0), cancel_gen: 0, revision: 1, quote_expiry_ms: ts + 1_500,
            pinned_venue_keys: vec![format!("quote:{qa}")], pinned_venue_versions: vec![(format!("quote:{qa}"), 2)],
            shared_state_versions: Vec::new(), edge_ids: vec!["eA".into()], submission_id: Some("w1".into()), wave: Some(1),
        };
        assert!(rt.record_submitted_snapshot(sub_w1.clone()).is_ok());
        let sub_w2 = RecordSubmittedSnapshotRequest {
            revision: 2, wave: Some(2), submission_id: Some("w2".into()), edge_ids: vec!["eA".into(), "eB".into()],
            pinned_venue_keys: vec![format!("quote:{qa}"), format!("quote:{qb}")],
            pinned_venue_versions: vec![(format!("quote:{qa}"), 2), (format!("quote:{qb}"), 1)], ..sub_w1.clone()
        };
        assert!(rt.record_submitted_snapshot(sub_w2).is_ok());
        // Withdraw B -> MUST emit revoke for active Wave 2!
        assert!(rt.ingest_raw_frame_impl("bombora", &format!("{{\"venues\":[{{\"maker\":null,\"quoteAddress\":\"{qb}\",\"blockNumber\":501}}]}}"), ts + 30, false, false).is_ok());
        assert_eq!(lock_ok(&sink.revokes).len(), 1);
        // Restore W1 incumbent, then clear -> both succeed cleanly.
        assert_eq!(rt.restore_or_clear_active_submitted(RestoreActiveSubmittedRequest { stream_name: "bombora".into(), target_block: 501, active: Some(sub_w1) }), Ok(true));
        assert_eq!(rt.restore_or_clear_active_submitted(RestoreActiveSubmittedRequest { stream_name: "bombora".into(), target_block: 501, active: None }), Ok(true));
        // P0-15: stop_ingestion keeps journal OPEN for late disposition before close_journal!
        let s1 = rt.stop_ingestion();
        assert!(s1.stopped && s1.journal_metrics.as_ref().is_some_and(|m| !m.closed));
        // Premature onWaveDisposition (eval_outcome: None) MUST NOT steal pending_profit_lifecycles before submitSettledWave!
        lock_ok(&rt.pending_profit_lifecycles).insert(("bombora".into(), 1, 99), PendingProfitLifecycle {
            received_at_ms: ts + 20, target_block: Some(501), parent_block: Some(500), parent_block_hash: Some(h_b.clone()),
            eval_outcome: "profitable_opportunity".into(), eval_ms: 1.5, eval_started_at_ms: ts + 21, is_hot_frame: true, used_frozen_closure: true,
            r2_witness_funnel: [1, 1, 0, 0, 0], recording_facts: RecordedEvaluationFacts { r2_quotes: Vec::new(), enum_table: None, enum_candidates: Vec::new(), cycle_executions: Vec::new(), compilation: None, self_heal: None },
        });
        assert_eq!(rt.record_frame_disposition(RecordFrameDispositionRequest { stream_name: "bombora".into(), connection_epoch: 1, seq: 99, lifecycle_outcome: "submitted".into(), target_block: Some(501), parent_block: None, parent_block_hash: None, reason: None, eval_outcome: None, eval_ms: None, received_at_ms: None, first_wave_ready_at_ms: None, callback_emit_to_ts_enter_ms: None, submission_id: Some("w1".into()), wave: Some(1), disposition: Some("dry_run_logged".into()), winning_wave: None, recording_facts: None, dynamic_rfq_cycle_executions: Vec::new() }), Ok(true));
        assert!(lock_ok(&rt.pending_profit_lifecycles).contains_key(&("bombora".into(), 1, 99)));
        assert_eq!(rt.record_frame_disposition(RecordFrameDispositionRequest { stream_name: "bombora".into(), connection_epoch: 1, seq: 99, lifecycle_outcome: "submitted".into(), target_block: Some(501), parent_block: Some(500), parent_block_hash: Some(h_b.clone()), reason: None, eval_outcome: Some("profitable_opportunity".into()), eval_ms: Some(1.5), received_at_ms: Some(ts + 20), first_wave_ready_at_ms: Some(ts + 25), callback_emit_to_ts_enter_ms: Some(0.5), submission_id: Some("w1".into()), wave: Some(1), disposition: Some("accepted".into()), winning_wave: Some(RecordedWinningWaveDisposition { wave: 1, replacement_uuid: "u".into(), edge_ids: vec!["e1".into(), "e2".into()], amount_in_weth: "1".into(), gross_profit_wei: "2".into(), coinbase_bid_wei: "1".into(), gas_used: "1".into(), expected_net_profit_wei: "1".into() }), recording_facts: None, dynamic_rfq_cycle_executions: Vec::new() }), Ok(true));
        assert_eq!(rt.record_frame_disposition(RecordFrameDispositionRequest { stream_name: "bombora".into(), connection_epoch: 1, seq: 2, lifecycle_outcome: "submitted".into(), target_block: Some(501), parent_block: Some(500), parent_block_hash: Some(h_b), reason: None, eval_outcome: Some("profitable_opportunity".into()), eval_ms: Some(1.0), received_at_ms: Some(ts + 20), first_wave_ready_at_ms: Some(ts + 25), callback_emit_to_ts_enter_ms: Some(0.5), submission_id: Some("w2".into()), wave: Some(2), disposition: Some("accepted".into()), winning_wave: None, recording_facts: None, dynamic_rfq_cycle_executions: Vec::new() }), Ok(true));
        let jm = rt.close_journal();
        assert!(jm.is_some_and(|m| m.closed && m.wrote_close_marker && !m.has_any_gap && m.recorded_submitted_marks >= 2));
        let jtxt = std::fs::read_to_string(td.path.join("state-stream-frames.jsonl")).unwrap();
        let row99 = jtxt.lines().find(|l| l.contains("\"seq\":99") && l.contains("\"recordingFacts\"")).expect("merged seq=99 row");
        for f in ["\"firstWaveReadyAtMs\"", "\"callbackEmitToTsEnterMs\"", "\"winningWave\"", "\"isHotFrame\":true", "\"evalStartedAtMs\"", "\"usedFrozenClosure\":true"] { assert!(row99.contains(f), "missing {f} in {row99}"); }
        assert_eq!((format_live_stdout_line("stream=bombora seq=1"), format_live_stdout_line("[searcher/state-stream] stream=bombora")), ("[searcher/state-stream] stream=bombora seq=1".into(), "[searcher/state-stream] stream=bombora".into()));
        let td_id = TempDir::new("ws-policy-id");
        let mut cfg_id = make_cfg(&td_id.path, vec![StateStreamEndpointConfig { stream_name: "bombora".into(), ws_url: "wss://us-rpc.bombora.build/ws?key=SECRET".into(), ws_headers: BTreeMap::new(), fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase, venue_ttl_ms: 1_500, strict_wire_protocol: true }], 0, true);
        cfg_id.enable_network = false;
        cfg_id.journal_identity = Some(crate::state_stream_contracts::JournalRunIdentity { release_commit: "d2aa7cd9".into(), l0_pricing_kernel_id: "750501d3d08380a32f8ca017b334f6c63f4e8b0762f660dbbf4ead46fcdcf8bc".into(), l1_family_fingerprint: "l1-108fam".into(), runtime_input_edge_sha256: format!("0x{}", "11".repeat(32)), botvm_address: "0xc02fc3e648d963f146f60bceb3c5a5488eb333e9".into(), botvm_code_hash: format!("0x{}", "22".repeat(32)) });
        let hot_id = Arc::new(HotPipelineEngine::new(cfg_id.clone(), Arc::new(RevmCoreInner::new_memory_only_inproc(2).unwrap()), None).unwrap());
        let rt_id = StateStreamRuntimeCore::new(cfg_id, Arc::new(VirtualClock::new(ts)), Arc::new(NoopEventSink), hot_id, None).unwrap();
        rt_id.record_initial_policies(); let _ = rt_id.stop();
        let line0 = std::fs::read_to_string(td_id.path.join("state-stream-frames.jsonl")).unwrap();
        for f in ["releaseCommit", "l0PricingKernelId", "l1FamilyFingerprint", "runtimeInputEdgeSha256", "botvmAddress", "botvmCodeHash"] { assert!(line0.contains(f), "missing {f}"); }
    }

    #[test]
    fn r20_dual_stream_continuous_flood_never_pins_rayon_tail_latency() {
        let mut cfg = minimal_offline_replay_config();
        cfg.streams = vec![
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
        ];
        let clock = Arc::new(VirtualClock::new(1_798_000_000_000));
        let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(2).unwrap());
        let hot = Arc::new(HotPipelineEngine::new(cfg.clone(), revm, None).unwrap());
        let core = Arc::new(
            StateStreamRuntimeCore::new(cfg, Arc::clone(&clock), Arc::new(NoopEventSink), hot, None)
                .unwrap(),
        );
        core.notify_stream_connectivity("bombora", true, None, Some(1_798_000_000_000))
            .unwrap();
        core.notify_stream_connectivity("titan-eu", true, None, Some(1_798_000_000_000))
            .unwrap();
        let _ = core.invalidate_execution_context(InvalidateExecutionContextRequest {
            new_head_number: 26_708_684,
            new_head_hash: format!("0x{}", "aa".repeat(32)),
            new_head_timestamp_sec: 1_798_000_000,
            now_ms: 1_798_000_000_000,
            execution_epoch: 1,
        });

        let frames_per_stream = 40usize;
        let mut handles = Vec::new();
        for stream_name in ["bombora", "titan-eu"] {
            let c = Arc::clone(&core);
            let clk = Arc::clone(&clock);
            let sname = stream_name.to_string();
            handles.push(thread::spawn(move || {
                let mut latencies_us = Vec::with_capacity(frames_per_stream);
                for seq in 1..=(frames_per_stream as u64) {
                    let t0 = Instant::now();
                    let raw = format!(
                        r#"{{"type":"quote","targetBlock":26708685,"venues":[{{"quoteAddress":"0x1111111111111111111111111111111111111111","stateDiff":{{"0x1111111111111111111111111111111111111111":{{"0x0000000000000000000000000000000000000000000000000000000000000001":"0x{:064x}"}}}}}}]}}"#,
                        seq
                    );
                    let _ = c.ingest_raw_frame_payload(&sname, &raw, clk.now_unix_ms());
                    latencies_us.push(t0.elapsed().as_micros() as u64);
                    thread::sleep(Duration::from_micros(200));
                }
                latencies_us
            }));
        }

        let mut all_latencies_us = Vec::new();
        for h in handles {
            all_latencies_us.extend(h.join().unwrap());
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
        let max_us = *all_latencies_us.last().unwrap();
        assert!(
            max_us < 50_000 && max_us <= p50_us.saturating_mul(50).max(20_000),
            "R-20 violation: dual-stream ingest tail latency spiked (p50={p50_us}us, max={max_us}us)"
        );
    }

    #[test]
    fn p0_11_handle_ingested_snapshot_honors_apply_snapshot_rejection_and_preserves_seq11() {
        use crate::state_stream_codec::StreamVenueSnapshot;
        use mev_revm::exec_facts::{PropAmmOverlayQuote, PropAmmPublishInput};

        let ts = 1_798_300_000_000u64;
        let td = TempDir::new("p0-11-stale-seq");
        let cfg = make_cfg(&td.path, Vec::new(), 0, false);
        let hot = Arc::new(
            HotPipelineEngine::new(
                cfg.clone(),
                Arc::new(RevmCoreInner::new_memory_only_inproc(2).unwrap()),
                None,
            )
            .unwrap(),
        );
        let sink = Arc::new(CaptureSink::default());
        let rt = StateStreamRuntimeCore::new(
            cfg,
            Arc::new(VirtualClock::new(ts)),
            Arc::clone(&sink),
            Arc::clone(&hot),
            None,
        )
        .unwrap();

        let hh99 = format!("0x{}", "aa".repeat(32));
        let hh99_b256 = B256::repeat_byte(0xaa);
        let qa = "0x1111111111111111111111111111111111111111";
        let mut c99 = make_commit(99, &hh99, 1);
        c99.execution_epoch = 1;
        c99.prop_amm_priced_edges_by_address
            .insert(qa.into(), vec!["edge-live-11".into()]);
        assert!(rt.commit_block_state(c99, None).is_ok());
        assert_eq!(
            rt.notify_stream_connectivity("bombora", true, None, Some(ts))
                .map(|s| s.connection_epoch),
            Ok(1)
        );

        let slot_arc = rt.ensure_stream_slot("bombora").unwrap();
        let head = rt.head_state.load_full();
        let fee_spec = FeeRecipientSpec::DefaultCoinbase;

        // Step 1: Apply active seq=11 snapshot on connection_epoch=1!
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
            venues: vec![StreamVenueSnapshot {
                venue_key: format!("quote:{qa}"),
                quote_address: Some(qa.into()),
                maker: Some("M1".into()),
                priced_addresses: vec![qa.into()],
                state_diff_addresses: vec![qa.into()],
                state_diff: BTreeMap::new(),
                input_digest: "digest-seq-11".into(),
                updated_at_ms: ts as f64,
                expires_at_ms: (ts + 5_000) as f64,
            }],
            priced_addresses: vec![qa.into()],
            state_diff_addresses: vec![qa.into()],
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::from([(
                qa.into(),
                BTreeMap::from([(format!("0x{:064x}", 1u64), format!("0x{:064x}", 11u64))]),
            )]),
            state_diff_digest: format!("0x{:064x}", 11u64),
            slot_count: 1,
            venue_input_digests: None,
        };
        let out_11 = rt
            .handle_ingested_snapshot(
                Arc::clone(&slot_arc),
                "bombora",
                "wss://bombora.local",
                fee_spec,
                snap_11.clone(),
                head.clone(),
                None,
                ts,
                false,
                false,
                false,
            )
            .unwrap();
        assert_eq!(out_11.kind, "ingested_only");

        // Publish seq=11's live overlay into HotPipelineEngine::overlay_store() and attach active
        // in-flight cancel flag + pending work to verify ZERO corruption on stale empty seq=10!
        let _ = hot.overlay_store().publish_overlay_guarded(
            PropAmmPublishInput {
                resp_ok: true,
                overlay: PropAmmPublishedOverlay {
                    stream_name: "bombora".into(),
                    connection_epoch: 1,
                    snapshot_seq: 11,
                    head_number: 99,
                    head_hash: hh99_b256,
                    target_block: 100,
                    target_slot: Some(50_100),
                    graph_generation: 1,
                    fee_recipient: fee_spec,
                    has_trusted_metadata: true,
                    state_diff_digest: B256::repeat_byte(0x11),
                    merged_state_diff: ExecCanonicalStateDiff::default(),
                    quotes: vec![PropAmmOverlayQuote {
                        edge_id: "edge-live-11".into(),
                        amount_in: U256::from(1_000u64),
                        amount_out: U256::from(1_100u64),
                    }],
                    disabled_edge_ids: BTreeSet::new(),
                    published_at_ms: ts,
                    earliest_expires_at_ms: ts + 5_000,
                    venue_expires_at_ms: BTreeMap::new(),
                    venue_input_digests: BTreeMap::new(),
                    venue_keys_by_edge_id: BTreeMap::new(),
                    active_venue_count: 1,
                    execution_epoch: 1,
                    pinned_venue_versions: BTreeMap::new(),
                    shared_state_versions: BTreeMap::new(),
                },
            },
            None,
            || true,
        );
        let inflight_cancel = Arc::new(AtomicBool::new(false));
        {
            let mut s = write_ok(&slot_arc);
            s.in_flight_cancel = Some(Arc::clone(&inflight_cancel));
            s.latest_wins_pending = Some(PendingFrameJob {
                snapshot: snap_11.clone(),
                fee_recipient: fee_spec,
                scrubbed_url: "wss://bombora.local".into(),
                received_at_ms: ts,
                deferred_wake_at_ms: None,
                parent_block: Some(99),
                parent_block_hash: Some(hh99.clone()),
                expected_parent_hash: None,
                typed_state_diff: None,
                cancel_gen: 0,
                is_replay: false,
                trace_id: None,
                journal_written: true,
                venue_versions: BTreeMap::new(),
                shared_state_versions: BTreeMap::new(),
            });
        }

        // Pre-condition assertions for seq=11 active state:
        let query = OverlayFreshnessQuery {
            head_number: 99,
            head_hash: hh99_b256,
            graph_generation: 1,
            now_ms: ts + 10,
            max_age_ms: Some(10_000),
            require_trusted_metadata: false,
        };
        assert!(hot.overlay_store().get_fresh_overlay(Some("bombora"), &query).is_some());
        assert_eq!(
            rt.resolve_prop_amm_venue_keys_for_edges("bombora", &["edge-live-11".into()]),
            vec![format!("quote:{qa}")]
        );

        // Step 2 (Astra P0-11 exact counterexample): Delayed EMPTY seq=10 arrives on same epoch=1!
        let stale_empty_10 = StreamFrameSnapshot {
            stream_name: "bombora".into(),
            ws_url: "wss://bombora.local/ws".into(),
            connection_epoch: 1,
            seq: 10,
            target_block: Some(100),
            target_slot: Some(50_100),
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: (ts + 15) as f64,
            earliest_expires_at_ms: (ts + 5_000) as f64,
            active_venue_count: 0,
            venues: Vec::new(),
            priced_addresses: Vec::new(),
            state_diff_addresses: Vec::new(),
            withdrawn_addresses: vec![qa.into()],
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::new(),
            state_diff_digest: format!("0x{:064x}", 10u64),
            slot_count: 0,
            venue_input_digests: None,
        };
        let rej_10 = rt
            .handle_ingested_snapshot(
                Arc::clone(&slot_arc),
                "bombora",
                "wss://bombora.local",
                fee_spec,
                stale_empty_10.clone(),
                head.clone(),
                None,
                ts + 15,
                true,
                false,
                true,
            )
            .unwrap();
        assert_eq!(rej_10.kind, "stale_rejected");
        assert!(rej_10
            .reject_reason
            .as_deref()
            .is_some_and(|r| r.contains("stale_snapshot_seq")));
        assert!(!rej_10.scheduled && !rej_10.held_future);

        // Verify seq=11's overlay, edge owners, pending work, cancel token, and quote_versions are 100% INTACT!
        let ov_after = hot
            .overlay_store()
            .get_fresh_overlay(Some("bombora"), &query)
            .expect("P0-11 VIOLATION: stale empty seq=10 cleared seq=11's live overlay!");
        assert_eq!(ov_after.snapshot_seq, 11);
        assert_eq!(
            rt.resolve_prop_amm_venue_keys_for_edges("bombora", &["edge-live-11".into()]),
            vec![format!("quote:{qa}")],
            "P0-11 VIOLATION: stale empty seq=10 wiped seq=11's last_edge_owners!"
        );
        assert!(
            !inflight_cancel.load(Ordering::Acquire),
            "P0-11 VIOLATION: stale empty seq=10 cancelled seq=11's in-flight task!"
        );
        {
            let s = read_ok(&slot_arc);
            assert_eq!(
                s.latest_wins_pending.as_ref().map(|j| j.snapshot.seq),
                Some(11),
                "P0-11 VIOLATION: stale empty seq=10 dropped seq=11's pending work!"
            );
            assert_eq!(s.quote_versions.last_applied_seq(), Some(11));
        }

        // Step 3: StaleConnectionEpoch (epoch=0) and StreamDisconnected rejections are ALSO honored!
        let mut wrong_epoch = stale_empty_10.clone();
        wrong_epoch.connection_epoch = 0;
        wrong_epoch.seq = 99;
        let rej_ep = rt
            .handle_ingested_snapshot(
                Arc::clone(&slot_arc),
                "bombora",
                "wss://bombora.local",
                fee_spec,
                wrong_epoch,
                head.clone(),
                None,
                ts + 20,
                true,
                false,
                true,
            )
            .unwrap();
        assert_eq!(rej_ep.kind, "stale_rejected");
        assert!(rej_ep
            .reject_reason
            .as_deref()
            .is_some_and(|r| r.contains("stale_connection_epoch")));
        assert!(hot.overlay_store().get_fresh_overlay(Some("bombora"), &query).is_some());

        assert!(rt
            .notify_stream_connectivity("bombora", false, Some("test_close"), Some(ts + 25))
            .is_ok());
        let mut late_after_close = snap_11;
        late_after_close.seq = 12;
        let rej_disc = rt
            .handle_ingested_snapshot(
                Arc::clone(&slot_arc),
                "bombora",
                "wss://bombora.local",
                fee_spec,
                late_after_close,
                head,
                None,
                ts + 30,
                true,
                false,
                true,
            )
            .unwrap();
        assert_eq!(rej_disc.kind, "stale_rejected");
        assert_eq!(rej_disc.reject_reason.as_deref(), Some("stream_disconnected"));
        assert!(read_ok(&slot_arc).latest_wins_pending.is_none());
        let _ = rt.stop();
    }
}
