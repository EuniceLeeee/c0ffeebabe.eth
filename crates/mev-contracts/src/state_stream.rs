//! Pure-Rust state-stream contracts shared between `mev-core` and `mev-streams`.
//!
//! Note: The transitional cross-bridge cold-compile callback on `StateStreamEventSink`
//! has been PHYSICALLY REMOVED as part of Wave R0-B (pure-Rust in-process compilation replaces
//! all Node/N-API round-trips).

#![forbid(unsafe_code)]

use std::collections::BTreeMap;

use alloy_primitives::B256;
use serde::{Deserialize, Serialize};

use crate::exec_types::{FeeRecipientSpec, ProbeProtocol};
use crate::recording_facts::RecordedEvaluationFacts;
use crate::stream_snapshot::{StreamFrameSnapshot, StreamKeepaliveEvent};

fn is_false(v: &bool) -> bool {
    !*v
}

fn de_u64_default_on_null<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    Ok(Option::<u64>::deserialize(d)?.unwrap_or(0))
}

/// Single-authority Rust `SingleLegSelfHealer` hard cap (`ARCH-01`, `P0-01`).
pub const SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP: usize = 2_048;

/// Deterministic logical `replacementUuid` prefix (`ARCH-02`).
pub const STATE_STREAM_REPLACEMENT_UUID_PREFIX: &str = "state-stream";

/// Builds the canonical deterministic logical `replacementUuid` (`ARCH-02`):
/// `state-stream:{stream_name}:{target_block}` for `cancel_gen == 0`, or
/// `state-stream:{stream_name}:{target_block}#c{cancel_gen}` after an explicit cancel.
pub fn format_logical_replacement_uuid(
    stream_name: &str,
    target_block: u64,
    cancel_gen: u32,
) -> String {
    if cancel_gen == 0 {
        format!("{STATE_STREAM_REPLACEMENT_UUID_PREFIX}:{stream_name}:{target_block}")
    } else {
        format!("{STATE_STREAM_REPLACEMENT_UUID_PREFIX}:{stream_name}:{target_block}#c{cancel_gen}")
    }
}

/// Builds the deterministic logical `replacementUuid` for an independent PropAMM maker slot
/// (`C14.1 ②b`):
/// - `maker_slot == 0`: returns the EXACT same string as [`format_logical_replacement_uuid`]
///   (100% backward compatible).
/// - `maker_slot >= 1`: returns deterministic
///   `state-stream:{norm}:slot{maker_slot}:{target_block}` (with `#c{cancel_gen}` when
///   `cancel_gen > 0`), where `norm = stream_name.trim().to_ascii_lowercase()`.
pub fn format_logical_replacement_uuid_for_maker_slot(
    stream_name: &str,
    target_block: u64,
    cancel_gen: u64,
    maker_slot: usize,
) -> String {
    if maker_slot == 0 {
        if cancel_gen == 0 {
            format!("{STATE_STREAM_REPLACEMENT_UUID_PREFIX}:{stream_name}:{target_block}")
        } else {
            format!(
                "{STATE_STREAM_REPLACEMENT_UUID_PREFIX}:{stream_name}:{target_block}#c{cancel_gen}"
            )
        }
    } else {
        let norm = stream_name.trim().to_ascii_lowercase();
        if cancel_gen == 0 {
            format!(
                "{STATE_STREAM_REPLACEMENT_UUID_PREFIX}:{norm}:slot{maker_slot}:{target_block}"
            )
        } else {
            format!(
                "{STATE_STREAM_REPLACEMENT_UUID_PREFIX}:{norm}:slot{maker_slot}:{target_block}#c{cancel_gen}"
            )
        }
    }
}

/// Builds the deterministic logical `replacementUuid` for a C15.1 protocol-agnostic same-nonce
/// scale-down safety rung (`100%` primary + scaled fallback alive simultaneously on the same EOA
/// nonce with strictly disjoint builder `replacementUuid`s):
/// - `maker_slot == 0`: `state-stream:{norm}:scale{scale_bps}:{target_block}` (with
///   `#c{cancel_gen}` when `cancel_gen > 0`),
/// - `maker_slot >= 1`: `state-stream:{norm}:slot{maker_slot}:scale{scale_bps}:{target_block}`
///   (with `#c{cancel_gen}` when `cancel_gen > 0`),
///
/// where `norm = stream_name.trim().to_ascii_lowercase()`.
///
/// Strictly disjoint from `slot0` (`state-stream:{norm}:{tb}`) and `slot{n}`
/// (`state-stream:{norm}:slot{n}:{tb}`) for all `maker_slot`, `scale_bps`, and `cancel_gen`.
pub fn format_logical_replacement_uuid_for_scale_down(
    stream_name: &str,
    target_block: u64,
    cancel_gen: u64,
    maker_slot: usize,
    scale_bps: u16,
) -> String {
    let norm = stream_name.trim().to_ascii_lowercase();
    if maker_slot == 0 {
        if cancel_gen == 0 {
            format!(
                "{STATE_STREAM_REPLACEMENT_UUID_PREFIX}:{norm}:scale{scale_bps}:{target_block}"
            )
        } else {
            format!(
                "{STATE_STREAM_REPLACEMENT_UUID_PREFIX}:{norm}:scale{scale_bps}:{target_block}#c{cancel_gen}"
            )
        }
    } else if cancel_gen == 0 {
        format!(
            "{STATE_STREAM_REPLACEMENT_UUID_PREFIX}:{norm}:slot{maker_slot}:scale{scale_bps}:{target_block}"
        )
    } else {
        format!(
            "{STATE_STREAM_REPLACEMENT_UUID_PREFIX}:{norm}:slot{maker_slot}:scale{scale_bps}:{target_block}#c{cancel_gen}"
        )
    }
}

/// Physical ownership partition for `FlightRecorderCore` writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FlightRecorderWriteOwner {
    WsStreamOutOfFrame,
    HotPipelineInFrame,
}

/// Out-of-frame `FlightRecorder` event kinds exclusively allowed from `ws_stream.rs`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WsStreamFlightEventKind {
    StreamConnected,
    StreamDisconnected,
    FrameCoalescedDrop,
    FramePreempted,
    FrameNoParentHead,
    StateStreamPricedAddresses,
}

/// In-frame `FlightRecorder` stage kinds allowed from the unified opportunity evaluator.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HotPipelineFlightStageKind {
    S0FrameStart,
    S1OverlayApply,
    S2R2ProbeBatch,
    S3EnumerateClosure,
    S4SeatSelection,
    S5R3aSizing,
    S6PackAndSettle,
    S7TerminalLifecycle,
}

impl WsStreamFlightEventKind {
    pub const fn owner(self) -> FlightRecorderWriteOwner {
        FlightRecorderWriteOwner::WsStreamOutOfFrame
    }
}

impl HotPipelineFlightStageKind {
    pub const fn owner(self) -> FlightRecorderWriteOwner {
        FlightRecorderWriteOwner::HotPipelineInFrame
    }
}

/// Warm profitable candidate passed 1-way to settlement (`P0-02`, `P0-B4`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WarmProfitableCandidatePayload {
    pub cycle_index: u32,
    pub edge_ids: Vec<String>,
    pub conflict_resources: Vec<String>,
    pub profit_token: String,
    pub amount_in_weth: String,
    pub amount_in_raw: String,
    pub gross_profit_weth: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gross_profit_raw: Option<String>,
    pub est_net_wei: String,
    pub gas_used: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_refund_inner_gas_used: Option<String>,
    pub standalone_tx_gas_measured: bool,
    pub pre_profit_token_balance: String,
    pub execute_calldata_hex: String,
    pub pinned_venue_versions: Vec<(String, u64)>,
    pub shared_state_versions: Vec<(String, u64)>,
}

/// Dynamic RFQ or cold fallback route handed inside the same frame handoff (`ARCH-03`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RfqOrColdRouteHandoff {
    pub cycle_index: u32,
    pub edge_ids: Vec<String>,
    pub spread_bps: i64,
    pub reason: String,
    pub is_dynamic_rfq: bool,
    pub pinned_venue_versions: Vec<(String, u64)>,
    pub shared_state_versions: Vec<(String, u64)>,
}

/// Measured R2 edge quote passed alongside a frame handoff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameR2QuoteEntry {
    pub edge_id: String,
    pub amount_in: String,
    pub amount_out: String,
}

/// Per-stage wall-clock timing breakdown (ms) for `C08` / `latency.py`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameStageTimingsMs {
    pub round2: f64,
    pub enumerate: f64,
    pub round3a: f64,
    pub total: f64,
}

/// Single 1-way profit and/or RFQ handoff payload (`ARCH-03`, `ARCH-04`, `P0-02`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfitOrRfqHandoffEvent {
    pub stream_name: String,
    pub connection_epoch: u64,
    pub snapshot_seq: u64,
    pub target_block: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_slot: Option<u64>,
    pub parent_block: u64,
    pub head_hash: String,
    pub graph_generation: u64,
    pub logical_replacement_uuid: String,
    pub fee_recipient: FeeRecipientSpec,
    pub has_trusted_metadata: bool,
    pub frame_deadline_ms: u64,
    pub quote_expiry_ms: u64,
    pub received_at_ms: u64,
    pub eval_started_at_ms: u64,
    pub callback_emitted_at_ms: u64,
    pub eval_ms: f64,
    pub is_hot_frame: bool,
    pub timings_ms: FrameStageTimingsMs,
    pub owner_eth_balance_wei: String,
    pub next_base_fee_wei: String,
    pub state_diff_digest: String,
    pub active_venue_count: u32,
    pub slot_count: u32,
    pub probed_edges_count: u32,
    pub overlay_candidates_count: u32,
    pub warm_profitable_candidates: Vec<WarmProfitableCandidatePayload>,
    pub rfq_or_cold_routes: Vec<RfqOrColdRouteHandoff>,
    pub frame_r2_quotes: Vec<FrameR2QuoteEntry>,
    pub merged_state_diff: BTreeMap<String, BTreeMap<String, String>>,
    pub recording_facts: RecordedEvaluationFacts,
}

/// Internal in-process cold-compile queue payload consumed by Rust `mev-botvm` (never bridged to JS).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColdCompileEvent {
    pub stream_name: String,
    pub connection_epoch: u64,
    pub snapshot_seq: u64,
    pub target_block: u64,
    pub head_hash: String,
    pub graph_generation: u64,
    pub callback_emitted_at_ms: u64,
    pub routes: Vec<RfqOrColdRouteHandoff>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing_probe_edge_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing_static_self_heal_edge_ids: Vec<String>,
}

/// 1-way bundle revocation event emitted on withdrawal, TTL expiry, disconnect, or block advance (`P0-B8`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokeBundleEvent {
    pub stream_name: String,
    pub target_block: u64,
    pub connection_epoch: u64,
    pub snapshot_seq: u64,
    pub logical_replacement_uuid: String,
    pub cancel_gen: u32,
    pub reason: String,
    pub revoked_venue_keys: Vec<String>,
    pub callback_emitted_at_ms: u64,
}

/// Point-in-time snapshot of authoritative quote versions delivered to [`QuoteVersionSyncSink`] (`P0-09`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuoteVersionSyncSnapshot {
    pub venue_versions: BTreeMap<String, u64>,
    pub shared_state_versions: BTreeMap<String, u64>,
    pub withdrawn_venues: Vec<String>,
    pub active_venue_count: usize,
}

/// Synchronous observer trait bridging State-Stream WebSocket ingress (`ws_stream.rs` /
/// `StateStreamOrderflowFeed`) to the single authoritative `R2OverlayCoordinator`
/// `GuardedOverlayStore` quote-version tracker (`P0-09`).
///
/// Every connect, disconnect, reconnect epoch bump, quote update, and withdrawal MUST invoke
/// this sink synchronously BEFORE the frame is emitted downstream.
pub trait QuoteVersionSyncSink: Send + Sync {
    /// Invoked synchronously on WebSocket connect / reconnect after bumping `connection_epoch`.
    fn on_stream_connected(&self, stream: &str, epoch: u64);

    /// Invoked synchronously on WebSocket disconnect (passing the invalidated/bumped epoch).
    fn on_stream_disconnected(&self, stream: &str, epoch: u64);

    /// Invoked synchronously on every validated State-Stream snapshot (including full withdrawals
    /// where `snapshot.active_venue_count == 0`) BEFORE emitting the frame downstream.
    fn on_frame_quote_versions(
        &self,
        stream: &str,
        epoch: u64,
        seq: u64,
        snapshot: &StreamFrameSnapshot,
        quote_versions: &QuoteVersionSyncSnapshot,
    );

    /// Optional keepalive TTL-renewal callback (default no-op).
    fn on_stream_keepalive(&self, _stream: &str, _epoch: u64, _keepalive: &StreamKeepaliveEvent) {}

    /// Optional block execution context update callback (default no-op).
    fn on_execution_context(
        &self,
        _stream: &str,
        _head_number: u64,
        _head_hash: B256,
        _graph_generation: u64,
        _execution_epoch: u64,
    ) {
    }
}

/// Pure-Rust 1-way event sink (transitional cross-bridge cold-compile callback removed).
pub trait StateStreamEventSink: Send + Sync {
    fn on_profit_or_rfq_handoff(&self, event: ProfitOrRfqHandoffEvent);
    fn on_revoke(&self, event: RevokeBundleEvent);
}

/// No-op sink for standalone pure-Rust unit tests / benchmarks.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopEventSink;

impl StateStreamEventSink for NoopEventSink {
    fn on_profit_or_rfq_handoff(&self, _event: ProfitOrRfqHandoffEvent) {}
    fn on_revoke(&self, _event: RevokeBundleEvent) {}
}

/// Per-stream connection endpoint configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateStreamEndpointConfig {
    pub stream_name: String,
    pub ws_url: String,
    #[serde(default)]
    pub ws_headers: BTreeMap<String, String>,
    pub fee_recipient_spec: FeeRecipientSpec,
    pub venue_ttl_ms: u64,
    pub strict_wire_protocol: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalRunIdentity {
    pub release_commit: String,
    pub l0_pricing_kernel_id: String,
    pub l1_family_fingerprint: String,
    pub runtime_input_edge_sha256: String,
    pub botvm_address: String,
    pub botvm_code_hash: String,
}

/// Frozen runtime configuration — ALL critical economic, safety, and path-lock switches
/// are REQUIRED non-`Option` fields.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateStreamRuntimeConfig {
    pub run_id: String,
    pub chain_id: u64,
    pub enable_network: bool,
    pub streams: Vec<StateStreamEndpointConfig>,
    pub multi_cycle_packing_enabled: bool,
    pub coarse_grid_weth: Vec<String>,
    pub require_trusted_metadata_for_wave: bool,
    pub slot_cutoff_grace_ms: u64,
    pub eval_timeout_ms: u64,
    pub min_net_profit_wei: String,
    pub authorized_run_dir: String,
    pub max_probe_edges: u32,
    pub fine_top_k: u32,
    pub watchdog_timeout_ms: u64,
    pub emit_live_candidate_logs: bool,
    pub reconnect_base_ms: u64,
    pub reconnect_max_ms: u64,
    pub handshake_timeout_ms: u64,
    pub ttl_sweep_interval_ms: u64,
    pub protected_addresses: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub journal_base_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flight_recorder_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub journal_identity: Option<JournalRunIdentity>,
}

/// Exact 3-role classification for per-block observed state-stream addresses (`D08`, `P0-01`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ObservedAddressRole {
    Priced,
    StateDiff,
    Withdrawn,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedAddressRecord {
    pub target_block: u64,
    pub stream: String,
    pub role: ObservedAddressRole,
    pub address: String,
    pub first_seen_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvalidateExecutionContextRequest {
    pub new_head_number: u64,
    pub new_head_hash: String,
    pub new_head_timestamp_sec: u64,
    pub now_ms: u64,
    #[serde(default)]
    pub execution_epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvalidateExecutionContextResult {
    pub invalidated_head_number: u64,
    pub invalidated_head_hash: String,
    pub observed_addresses: Vec<ObservedAddressRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceRefreshSnapshot {
    pub edge_ids: Vec<String>,
    pub cap: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PropAmmR2ProbeSpec {
    pub edge_id: String,
    pub protocol: ProbeProtocol,
    pub from: String,
    pub to: String,
    pub data_hex: String,
    pub gas_limit: u64,
    pub amount_in_raw: String,
    pub pool_address: String,
    pub instance_key: String,
    pub token_in: String,
    pub token_out: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recorder_address: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic_key_hex: Option<String>,
    #[serde(default)]
    pub diagnostic_flow_hashes: Vec<String>,
    #[serde(default)]
    pub is_standby: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conflict_resources: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R2ProbeRegistrationAudit {
    pub target_edges: u32,
    pub succeeded_edges: u32,
    pub failed_edges: u32,
    pub failed_reasons: Vec<(String, String)>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PriorBlockSelfHealSummary {
    pub prior_block_number: u64,
    pub silent_drift_edges_checked: u32,
    pub silent_drift_edges_flagged: u32,
    pub bulk_probes_scheduled: u32,
    pub bulk_probes_confirmed_revert: u32,
    pub bulk_probes_inconclusive: u32,
    pub active_force_refresh_count: u32,
    pub evicted_oldest_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshedBaseQuoteEntry {
    pub edge_id: String,
    pub pool_address: String,
    pub amount_in_raw: String,
    pub amount_out_raw: String,
    pub state_resource_keys: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HotInternalAccountOverrideWire {
    pub address: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nonce: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_hex: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_bundle_id: Option<String>,
    #[serde(default)]
    pub state_clear: bool,
    #[serde(default)]
    pub state_diff: Vec<(String, String)>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_r2_probe_only: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitBlockStateRequest {
    pub chain_id: u64,
    pub head_number: u64,
    pub head_hash: String,
    pub parent_hash: String,
    pub head_timestamp_sec: u64,
    pub base_fee_per_gas_wei: String,
    pub next_base_fee_wei: String,
    pub gas_limit: u64,
    pub gas_used: u64,
    pub target_block: u64,
    pub graph_generation: u64,
    #[serde(default)]
    pub execution_epoch: u64,
    #[serde(default)]
    pub is_authority_refresh: bool,
    pub weth_address: String,
    pub executor_address: String,
    pub owner_address: String,
    pub execution_adapter_tag: String,
    pub prop_amm_r2_probes: Vec<PropAmmR2ProbeSpec>,
    pub prop_amm_priced_edges_by_address: BTreeMap<String, Vec<String>>,
    pub prop_amm_state_diff_edges_by_address: BTreeMap<String, Vec<String>>,
    pub active_leg_versions: BTreeMap<String, String>,
    pub token_to_weth_ratios: BTreeMap<String, (String, String)>,
    pub refreshed_quotes: Vec<RefreshedBaseQuoteEntry>,
    pub block_touched_state_keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r2_default_recorder_code_bundle_id: Option<String>,
    #[serde(default)]
    pub r2_harness_addresses: Vec<String>,
    #[serde(default)]
    pub base_probe_required_code_bundle_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub r2_only_probe_overrides: Vec<HotInternalAccountOverrideWire>,
    #[serde(default)]
    pub pre_commit_failed_probes: Vec<(String, String)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitBlockStateResult {
    pub active_head_number: u64,
    pub active_head_hash: String,
    pub graph_generation: u64,
    pub prior_block_self_heal_summary: PriorBlockSelfHealSummary,
    pub probe_audit: R2ProbeRegistrationAudit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwapJointSessionRequest {
    pub head_number: u64,
    pub head_hash: String,
    pub graph_generation: u64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordSubmittedSnapshotRequest {
    pub stream_name: String,
    pub connection_epoch: u64,
    pub seq: u64,
    pub target_block: u64,
    pub parent_block: u64,
    pub parent_block_hash: String,
    pub logical_replacement_uuid: String,
    #[serde(default)]
    pub cancel_gen: u32,
    #[serde(default, deserialize_with = "de_u64_default_on_null")]
    pub revision: u64,
    pub quote_expiry_ms: u64,
    #[serde(default)]
    pub pinned_venue_keys: Vec<String>,
    #[serde(default)]
    pub pinned_venue_versions: Vec<(String, u64)>,
    #[serde(default)]
    pub shared_state_versions: Vec<(String, u64)>,
    #[serde(default)]
    pub edge_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submission_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wave: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreActiveSubmittedRequest {
    pub stream_name: String,
    pub target_block: u64,
    #[serde(default)]
    pub active: Option<RecordSubmittedSnapshotRequest>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuoteDependencyCheckRequest {
    pub stream_name: String,
    pub target_block: u64,
    pub head_hash: String,
    pub graph_generation: u64,
    pub connection_epoch: u64,
    pub pinned_venue_versions: Vec<(String, u64)>,
    pub shared_state_versions: Vec<(String, u64)>,
    pub quote_expiry_ms: u64,
    pub frame_deadline_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub now_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuoteDependencyCheckResult {
    pub valid: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub stale_venues: Vec<String>,
    pub stale_shared_addresses: Vec<String>,
}

impl QuoteDependencyCheckResult {
    pub fn ok() -> Self {
        Self {
            valid: true,
            reason: None,
            stale_venues: Vec::new(),
            stale_shared_addresses: Vec::new(),
        }
    }

    pub fn invalid(
        reason: impl Into<String>,
        stale_venues: Vec<String>,
        stale_shared_addresses: Vec<String>,
    ) -> Self {
        Self {
            valid: false,
            reason: Some(reason.into()),
            stale_venues,
            stale_shared_addresses,
        }
    }
}
