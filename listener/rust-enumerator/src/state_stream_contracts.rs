//! Frozen Phase 1.5 v1.5 Rust<->TS contracts for Wave C clean rebuild.
//!
//! Single source of truth consumed by Phase 2 workers (`wc-1-hot-engine`, `wc-2-runtime-ws`,
//! `wc-3a-ts-stream`, `wc-3b-ts-runtime`, `wc-4-gates-e2e`).
//!
//! Hard invariants enforced here:
//! - Pure Rust core: zero Node bindings, zero dynamic JSON tree values, zero raw double-quote
//!   char/byte literals, `#![forbid(unsafe_code)]`.
//! - Unified `RuntimeClock` trait (`SystemClock`, `RebasedWall1xClock` with 12s max gap clamp,
//!   `VirtualClock`) shared by live runtime, 1x Bid Dominance replay, and deterministic tests.
//! - Strictly 1-way `StateStreamEventSink` (`on_profit_or_rfq_handoff`, `on_compile_cold_routes`,
//!   `on_revoke`): zero in-frame round-trips back into Rust.
//! - `StateStreamRuntimeConfig` makes every critical economic/safety switch required non-`Option`.
//! - Unified cut-block lifecycle (`P0-01`): `invalidateExecutionContext` -> pre-pricing
//!   `getForceRefreshEdgeIds` -> atomic `commitBlockState` (+ intra-block `swapJointSession`).
//! - Authoritative quote dependency freshness gate (`P0-02`): `QuoteDependencyCheckRequest` /
//!   `QuoteDependencyCheckResult`.
//! - Strict `FlightRecorder` write ownership boundary (`WsStreamOutOfFrame` vs `HotPipelineInFrame`).

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::exec_facts::{FeeRecipientSpec, ProbeProtocol};
use crate::state_stream_journal::core::RecordedEvaluationFacts;

fn is_false(v: &bool) -> bool {
    !*v
}

fn de_u64_default_on_null<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    Ok(Option::<u64>::deserialize(d)?.unwrap_or(0))
}

/// Maximum per-frame inter-arrival gap honored by `RebasedWall1xClock` (12 seconds = 1 slot).
pub const REBASED_WALL_1X_MAX_GAP_MS: u64 = 12_000;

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

// ============================================================================
// 1. Unified `RuntimeClock` Trait (Live / 1x Bid Dominance / Virtual Tests)
// ============================================================================

/// Single injected clock abstraction for `StateStreamRuntimeCore` and `HotPipelineEngine` (`ARCH-06`).
/// Hot path & replay MUST never call bare wall-clock time directly when a `RuntimeClock` is available.
pub trait RuntimeClock: Send + Sync {
    /// Current UNIX timestamp in milliseconds.
    fn now_unix_ms(&self) -> u64;
}

/// Production live wall clock backed by `SystemTime::now()`.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl RuntimeClock for SystemClock {
    #[inline]
    fn now_unix_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or(0)
    }
}

/// Deterministic test clock driven explicitly via `set_ms` / `advance_ms`.
#[derive(Debug, Default)]
pub struct VirtualClock {
    now_ms: AtomicU64,
}

impl VirtualClock {
    pub fn new(initial_unix_ms: u64) -> Self {
        Self {
            now_ms: AtomicU64::new(initial_unix_ms),
        }
    }

    pub fn set_ms(&self, unix_ms: u64) {
        self.now_ms.store(unix_ms, Ordering::SeqCst);
    }

    pub fn advance_ms(&self, delta_ms: u64) -> u64 {
        self.now_ms
            .fetch_add(delta_ms, Ordering::SeqCst)
            .saturating_add(delta_ms)
    }
}

impl RuntimeClock for VirtualClock {
    #[inline]
    fn now_unix_ms(&self) -> u64 {
        self.now_ms.load(Ordering::SeqCst)
    }
}

/// Real `1x` wall-clock replay clock anchored to historical recorded timestamps (`ARCH-06`, `P0-2`).
///
/// Rebases physical wall-clock elapsed time onto the historical corpus timeline so `receivedAtMs`,
/// `quoteExpiry`, and `slotDeadline` remain faithful to real mainnet timing, while clamping any
/// inter-event recording gap exceeding `max_gap_ms` (default `REBASED_WALL_1X_MAX_GAP_MS = 12_000` ms)
/// so dead/missing-block gaps never stall replay.
#[derive(Debug)]
pub struct RebasedWall1xClock {
    /// Virtual historical anchor timestamp (ms) for the current contiguous segment.
    base_historical_ms: AtomicU64,
    /// Real wall-clock timestamp (ms) when `base_historical_ms` was anchored.
    base_wall_ms: AtomicU64,
    /// Maximum real-time sleep gap allowed between two consecutive historical timestamps.
    max_gap_ms: u64,
}

impl RebasedWall1xClock {
    pub fn new(initial_historical_ms: u64, max_gap_ms: u64) -> Self {
        let clamped_gap = if max_gap_ms == 0 {
            REBASED_WALL_1X_MAX_GAP_MS
        } else {
            max_gap_ms
        };
        let wall_now = SystemClock.now_unix_ms();
        Self {
            base_historical_ms: AtomicU64::new(initial_historical_ms),
            base_wall_ms: AtomicU64::new(wall_now),
            max_gap_ms: clamped_gap,
        }
    }

    pub fn with_default_clamp(initial_historical_ms: u64) -> Self {
        Self::new(initial_historical_ms, REBASED_WALL_1X_MAX_GAP_MS)
    }

    pub fn max_gap_ms(&self) -> u64 {
        self.max_gap_ms
    }

    /// Computes how many real milliseconds should be slept before releasing `target_historical_ms`,
    /// rebasing the clock if the jump exceeds `max_gap_ms` (or moves backward across segments).
    pub fn compute_sleep_and_rebase(&self, target_historical_ms: u64) -> u64 {
        let current_rebased = self.now_unix_ms();
        if target_historical_ms <= current_rebased {
            return 0;
        }
        let delta = target_historical_ms.saturating_sub(current_rebased);
        if delta > self.max_gap_ms {
            let wall_now = SystemClock.now_unix_ms();
            let shifted_base = target_historical_ms.saturating_sub(self.max_gap_ms);
            self.base_historical_ms
                .store(shifted_base, Ordering::SeqCst);
            self.base_wall_ms.store(wall_now, Ordering::SeqCst);
            return self.max_gap_ms;
        }
        delta
    }

    /// Directly snaps the clock anchor to `historical_ms` at the current wall time.
    pub fn rebase_now(&self, historical_ms: u64) {
        let wall_now = SystemClock.now_unix_ms();
        self.base_historical_ms
            .store(historical_ms, Ordering::SeqCst);
        self.base_wall_ms.store(wall_now, Ordering::SeqCst);
    }
}

impl RuntimeClock for RebasedWall1xClock {
    #[inline]
    fn now_unix_ms(&self) -> u64 {
        let wall_now = SystemClock.now_unix_ms();
        let wall_base = self.base_wall_ms.load(Ordering::SeqCst);
        let hist_base = self.base_historical_ms.load(Ordering::SeqCst);
        hist_base.saturating_add(wall_now.saturating_sub(wall_base))
    }
}

// ============================================================================
// 2. Strict `FlightRecorder` Write Ownership Boundary (`ARCH-06`, `P0-D4`)
// ============================================================================

/// Physical ownership partition for `FlightRecorderCore` writes.
///
/// - `WsStreamOutOfFrame`: exclusively owned by `ws_stream.rs` at packet ingress/lifecycle
///   (connection open/close, coalesced drops, preemptions, `no_parent_head`, and per-block
///   `state_stream_priced_addresses` recording).
/// - `HotPipelineInFrame`: exclusively owned by `hot_pipeline.rs` for in-frame execution
///   stages (`S0` through `S7`, evaluation payload, diagnostics). MUST NEVER duplicate
///   `state_stream_priced_addresses`.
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

/// In-frame `FlightRecorder` stage kinds exclusively allowed from `hot_pipeline.rs`.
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

// ============================================================================
// 3. Strictly 1-Way `StateStreamEventSink` (`ARCH-03`, `ARCH-04`, `P0-02`)
// ============================================================================

/// Warm profitable candidate passed 1-way from Rust to TS settlement (`P0-02`, `P0-B4`).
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
    /// Exact pre-tx profit-token balance on executor (`P0-B4`) preserving `0x12` fast-sweep.
    pub pre_profit_token_balance: String,
    pub execute_calldata_hex: String,
    /// Exact per-venue monotonic versions depended on by this cycle's edges (`P0-02`).
    pub pinned_venue_versions: Vec<(String, u64)>,
    /// Exact shared-contract state versions depended on by this cycle (`P0-02`).
    pub shared_state_versions: Vec<(String, u64)>,
}

/// Dynamic RFQ or cold fallback route handed 1-way to TS inside the same frame handoff (`ARCH-03`).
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

/// Measured R2 edge quote passed alongside a frame handoff so TS RFQ/cold fallback uses exact R2 state.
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

/// Single 1-way Rust -> TS profit and/or RFQ handoff payload (`ARCH-03`, `ARCH-04`, `P0-02`).
///
/// TS settles `warm_profitable_candidates` immediately as Wave 1 (0 wait), then optionally
/// evaluates `rfq_or_cold_routes` and packs combined `0x16` Wave 2 using the same deterministic
/// logical `replacement_uuid` without ever bouncing back into Rust's frame state machine.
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
    /// MDBX `< 1 us` owner ETH balance wei (`P0-B5`).
    pub owner_eth_balance_wei: String,
    /// EIP-1559 `nextBlockBaseFee` wei (`P0-B6`).
    pub next_base_fee_wei: String,
    pub state_diff_digest: String,
    pub active_venue_count: u32,
    pub slot_count: u32,
    pub probed_edges_count: u32,
    pub overlay_candidates_count: u32,
    pub warm_profitable_candidates: Vec<WarmProfitableCandidatePayload>,
    pub rfq_or_cold_routes: Vec<RfqOrColdRouteHandoff>,
    pub frame_r2_quotes: Vec<FrameR2QuoteEntry>,
    /// Canonical external state diff (`address -> slot -> value`) for TS R3b/simulation parity.
    pub merged_state_diff: BTreeMap<String, BTreeMap<String, String>>,
    /// Complete structured `recordingFacts` aligned with `state_stream_journal::core` (`P0-D2`).
    pub recording_facts: RecordedEvaluationFacts,
}

/// 1-way async cold-compile notification (`ARCH-03`): TS compiles static templates off the hot path
/// and pushes them into Rust's `CycleTemplateCache` for subsequent frames (~10ms later).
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
    /// Static edges lacking pre-registered single-leg self-heal probes (`P0-03C`).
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

/// Pure-Rust 1-way event sink decoupling `ws_stream.rs` and `hot_pipeline.rs` from Node/TSFN (`ARCH-03`).
/// `lib.rs` provides the thin `#[cfg(feature = "napi")] NapiEventSink` implementation.
pub trait StateStreamEventSink: Send + Sync {
    fn on_profit_or_rfq_handoff(&self, event: ProfitOrRfqHandoffEvent);
    fn on_compile_cold_routes(&self, event: ColdCompileEvent);
    fn on_revoke(&self, event: RevokeBundleEvent);
}

/// No-op sink for standalone pure-Rust unit tests / benchmarks.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopEventSink;

impl StateStreamEventSink for NoopEventSink {
    fn on_profit_or_rfq_handoff(&self, _event: ProfitOrRfqHandoffEvent) {}
    fn on_compile_cold_routes(&self, _event: ColdCompileEvent) {}
    fn on_revoke(&self, _event: RevokeBundleEvent) {}
}

// ============================================================================
// 4. Required Non-`Option` `StateStreamRuntimeConfig` (`P0-A4`, `P0-B2`, `P0-B3`)
// ============================================================================

/// Per-stream connection endpoint configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateStreamEndpointConfig {
    pub stream_name: String,
    pub ws_url: String,
    /// Scrubbed HTTP headers (e.g. `Authorization`) kept strictly in memory and never logged.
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

/// Frozen v1.5 runtime configuration — ALL critical economic, safety, and path-lock switches
/// are REQUIRED non-`Option` fields (Phase 2 workers MUST NOT downgrade these to `Option`).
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

// ============================================================================
// 5. Unified Cut-Block Lifecycle (`ARCH-05`, `P0-01`)
// ============================================================================

/// Exact 3-role classification for per-block observed state-stream addresses (`D08`, `P0-01`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ObservedAddressRole {
    Priced,
    StateDiff,
    Withdrawn,
}

/// First-seen observed address entry synchronously drained during `invalidateExecutionContext(H)`
/// BEFORE TS calls `orderflowJournal.recordHeadObserved(H)` (eliminates `record_integrity_mismatch`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedAddressRecord {
    pub target_block: u64,
    pub stream: String,
    pub role: ObservedAddressRole,
    pub address: String,
    pub first_seen_at_ms: u64,
}

/// Step 1 of `P0-01`: lightweight head invalidation input when canonical head `H` arrives.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvalidateExecutionContextRequest {
    pub new_head_number: u64,
    pub new_head_hash: String,
    pub new_head_timestamp_sec: u64,
    pub now_ms: u64,
    /// Monotonic execution epoch incremented on every observed head/reorg (`P0-01`).
    #[serde(default)]
    pub execution_epoch: u64,
}

/// Step 1 result: old `H-1` execution context is immediately invalidated and its accumulated
/// 3-role address records are synchronously returned for `orderflow-journal` sealing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvalidateExecutionContextResult {
    pub invalidated_head_number: u64,
    pub invalidated_head_hash: String,
    pub observed_addresses: Vec<ObservedAddressRecord>,
}

/// Step 2 of `P0-01`: read-only snapshot of Rust `SingleLegSelfHealer` force-refresh edges
/// queried BEFORE BlockScan incremental pricing (zero TS mutable mirror, hard cap `2_048`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForceRefreshSnapshot {
    pub edge_ids: Vec<String>,
    pub cap: usize,
}

/// Precompiled startup-table PropAMM R2 probe spec registered atomically in `commitBlockState` (`ARCH-03`).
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

/// Mandatory registration audit for `prop_amm_r2_probes` in `commitBlockState` (`ARCH-05`).
/// Forbids silent probe compile drops.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R2ProbeRegistrationAudit {
    pub target_edges: u32,
    pub succeeded_edges: u32,
    pub failed_edges: u32,
    pub failed_reasons: Vec<(String, String)>,
}

/// Prior-block single-leg self-heal telemetry synchronously returned by `commitBlockState` (`ARCH-01`).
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

/// Compact refreshed quote observation fed one-way from TS BlockScan pricing into Rust `SingleLegSelfHealer`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshedBaseQuoteEntry {
    pub edge_id: String,
    pub pool_address: String,
    pub amount_in_raw: String,
    pub amount_out_raw: String,
    pub state_resource_keys: Vec<String>,
}

/// Internal REVM account override wire entry (`P0-05`), supporting explicit separation of
/// R2-only probe overrides (e.g. BatchProbe owner code, hop-diagnostic slots) from R3a overrides.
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
    /// Marks this override as strictly R2/probe-only so it is NEVER injected into R3a (`P0-05`).
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_r2_probe_only: bool,
}

/// Step 4 of `P0-01`: single atomic commit publishing the complete block `H` execution context
/// and unlocking `H+1` frame evaluation.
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
    /// Monotonic execution epoch captured when block `H` pricing started (`P0-01`).
    #[serde(default)]
    pub execution_epoch: u64,
    /// True when refreshing compiler authority on the SAME committed head hash (`P0-03B`).
    #[serde(default)]
    pub is_authority_refresh: bool,
    pub weth_address: String,
    pub executor_address: String,
    pub owner_address: String,
    pub execution_adapter_tag: String,
    /// Full active + standby startup-table PropAMM R2 probes compiled for block `H`.
    pub prop_amm_r2_probes: Vec<PropAmmR2ProbeSpec>,
    /// Active + standby PropAMM edge IDs wakeable by `pricedAddresses`.
    pub prop_amm_priced_edges_by_address: BTreeMap<String, Vec<String>>,
    /// Active-only PropAMM edge IDs wakeable by `stateDiffAddresses` (NEVER wakes standby edges).
    pub prop_amm_state_diff_edges_by_address: BTreeMap<String, Vec<String>>,
    /// Active per-edge compiler leg versions (`P0-03`, `B04` 6D template validation).
    pub active_leg_versions: BTreeMap<String, String>,
    /// Non-WETH token -> WETH `(num, den)` rational rates refreshed for block `H`.
    pub token_to_weth_ratios: BTreeMap<String, (String, String)>,
    /// Refreshed BlockScan base quotes for `SingleLegSelfHealer` silent-drift comparison (`ARCH-01`).
    pub refreshed_quotes: Vec<RefreshedBaseQuoteEntry>,
    /// On-chain touched pool/state keys observed in block `H` (pools with logs are excluded from 10bps silent drift).
    pub block_touched_state_keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r2_default_recorder_code_bundle_id: Option<String>,
    #[serde(default)]
    pub r2_harness_addresses: Vec<String>,
    #[serde(default)]
    pub base_probe_required_code_bundle_ids: Vec<String>,
    /// Dedicated R2-only probe overrides (BatchProbe owner code, diagnostic slots) never leaked into R3a (`P0-05`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub r2_only_probe_overrides: Vec<HotInternalAccountOverrideWire>,
    /// Pre-commit TS probe compilation failures so Rust audits `target = succeeded + failed` honestly.
    #[serde(default)]
    pub pre_commit_failed_probes: Vec<(String, String)>,
}

/// Atomic block commit acknowledgement + synchronous prior-block self-heal summary + probe audit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitBlockStateResult {
    pub active_head_number: u64,
    pub active_head_hash: String,
    pub graph_generation: u64,
    pub prior_block_self_heal_summary: PriorBlockSelfHealSummary,
    pub probe_audit: R2ProbeRegistrationAudit,
}

/// Intra-block `replacePublicQuotes` joint-session swap (`ARCH-05`, `P0-D6`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwapJointSessionRequest {
    pub head_number: u64,
    pub head_hash: String,
    pub graph_generation: u64,
    pub reason: String,
}

// ============================================================================
// 5b. Active Submission State (`P0-10`)
// ============================================================================

/// Active submitted bundle snapshot synced from TS into Rust revocation & Seat #1 tracking (`P0-10`).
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
    /// Monotonic builder replacement revision (`P0-10`).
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

/// Restores or clears Rust's active submitted bundle when a replacement fails asynchronously (`P0-10`).
/// `active = None` clears active submitted; `active = Some(prev)` restores the prior incumbent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreActiveSubmittedRequest {
    pub stream_name: String,
    pub target_block: u64,
    #[serde(default)]
    pub active: Option<RecordSubmittedSnapshotRequest>,
}

// ============================================================================
// 6. Authoritative Quote Dependency Freshness Gate (`ARCH-04`, `P0-02`)
// ============================================================================

/// Read-only `< 1 us` pre-sign / post-sign / dequeue / pre-send quote freshness check input (`P0-02`).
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

/// Authoritative quote freshness decision returned by `StateStreamRuntimeCore::validate_quote_dependencies`.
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clocks_virtual_system_and_rebased_1x_gap_clamp() {
        assert!(SystemClock.now_unix_ms() > 1_700_000_000_000);

        let v = VirtualClock::new(1_797_000_000_000);
        assert_eq!(v.now_unix_ms(), 1_797_000_000_000);
        assert_eq!(v.advance_ms(250), 1_797_000_000_250);
        v.set_ms(1_797_000_005_000);
        assert_eq!(v.now_unix_ms(), 1_797_000_005_000);

        let r = RebasedWall1xClock::with_default_clamp(1_797_000_000_000);
        assert_eq!(r.max_gap_ms(), REBASED_WALL_1X_MAX_GAP_MS);
        // Sub-12s jump returns exact delta (<= 500ms)
        let d_small = r.compute_sleep_and_rebase(1_797_000_000_500);
        assert!(d_small <= 500);
        // 60s jump clamps strictly to 12_000ms and rebases anchor
        let d_clamped = r.compute_sleep_and_rebase(1_797_000_060_000);
        assert_eq!(d_clamped, REBASED_WALL_1X_MAX_GAP_MS);
        // Past timestamp returns 0
        assert_eq!(r.compute_sleep_and_rebase(1_796_000_000_000), 0);
    }

    #[test]
    fn logical_replacement_uuid_and_flight_recorder_ownership() {
        assert_eq!(
            format_logical_replacement_uuid("bombora", 26_700_001, 0),
            "state-stream:bombora:26700001"
        );
        assert_eq!(
            format_logical_replacement_uuid("bombora", 26_700_001, 2),
            "state-stream:bombora:26700001#c2"
        );
        assert_eq!(
            WsStreamFlightEventKind::StateStreamPricedAddresses.owner(),
            FlightRecorderWriteOwner::WsStreamOutOfFrame
        );
        assert_eq!(
            HotPipelineFlightStageKind::S2R2ProbeBatch.owner(),
            FlightRecorderWriteOwner::HotPipelineInFrame
        );
    }

    #[test]
    fn quote_dependency_result_helpers_and_serde_roundtrip() {
        let ok = QuoteDependencyCheckResult::ok();
        assert!(ok.valid);
        assert!(ok.reason.is_none());

        let bad = QuoteDependencyCheckResult::invalid(
            "venue_version_changed",
            vec!["quote:0x1111".to_string()],
            vec!["0xda7afeed".to_string()],
        );
        assert!(!bad.valid);
        let json = serde_json::to_string(&bad).ok();
        assert!(json.is_some());
        if let Some(j) = json {
            let decoded: Option<QuoteDependencyCheckResult> = serde_json::from_str(&j).ok();
            assert_eq!(decoded, Some(bad));
        }
    }

    #[test]
    fn r1a_contract_extensions_roundtrip_and_backwards_compat() {
        // P0-01 / P0-03B / P0-05: InvalidateExecutionContextRequest + HotInternalAccountOverrideWire
        let inv: InvalidateExecutionContextRequest = serde_json::from_str(
            r#"{"newHeadNumber":100,"newHeadHash":"0xaa","newHeadTimestampSec":1700000000,"nowMs":1700000000000,"executionEpoch":9}"#,
        )
        .expect("decode invalidate");
        assert_eq!(inv.execution_epoch, 9);
        let ov: HotInternalAccountOverrideWire = serde_json::from_str(
            r#"{"address":"0x1111111111111111111111111111111111111111","isR2ProbeOnly":true}"#,
        )
        .expect("decode r2-only override");
        assert!(ov.is_r2_probe_only);

        // P0-03C: ColdCompileEvent.missingStaticSelfHealEdgeIds
        let cold: ColdCompileEvent = serde_json::from_str(
            r#"{"streamName":"bombora","connectionEpoch":1,"snapshotSeq":2,"targetBlock":101,"headHash":"0xaa","graphGeneration":1,"callbackEmittedAtMs":1000,"routes":[],"missingStaticSelfHealEdgeIds":["e-static"]}"#,
        )
        .expect("decode cold compile");
        assert_eq!(cold.missing_static_self_heal_edge_ids, vec!["e-static".to_string()]);

        // P0-10: RecordSubmittedSnapshotRequest (null revision -> 0) + RestoreActiveSubmittedRequest
        let sub_null_rev: RecordSubmittedSnapshotRequest = serde_json::from_str(
            r#"{"streamName":"bombora","connectionEpoch":1,"seq":5,"targetBlock":101,"parentBlock":100,"parentBlockHash":"0xaa","logicalReplacementUuid":"state-stream:bombora:101","cancelGen":1,"revision":null,"quoteExpiryMs":2000}"#,
        )
        .expect("decode null revision");
        assert_eq!(sub_null_rev.revision, 0);
        let restore_clear = RestoreActiveSubmittedRequest {
            stream_name: "bombora".to_string(),
            target_block: 101,
            active: None,
        };
        let restore_rt: RestoreActiveSubmittedRequest =
            serde_json::from_str(&serde_json::to_string(&restore_clear).expect("encode"))
                .expect("decode");
        assert_eq!(restore_rt, restore_clear);
    }
}
