//! Live-First `WaveSink`, single-owner `WaveDisposition`, and Day-1 `revoke_or_replace`.
//!
//! Hard invariants:
//! - Pre-sign `validate_quote_dependencies()` runs before signing (`< 1 us`).
//! - Real `fast_sign` EIP-1559 signing runs EVEN in `DryRunWaveSink`, stamping
//!   `first_wave_ready_at_ms` strictly POST-SIGN for honest `wall-1x` latency parity.
//! - `WaveDisposition` is the SOLE owner/writer of terminal `frame_lifecycle` records.
//! - Day-1 `revoke_or_replace(RevokeOrReplaceRequest)` supports withdrawal/TTL/disconnect
//!   revocation and Wave 2 replacement with `cancel_gen` & `remote_order_unknown` preservation.

#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use alloy_primitives::{Address, B256, Bytes, U256};
use serde::{Deserialize, Serialize};

use crate::clock::RuntimeClock;
use crate::state_stream::{QuoteDependencyCheckRequest, QuoteDependencyCheckResult};

/// Submission channel target for a settled wave.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaveChannelKind {
    BuilderBundle,
    MevShare,
    MevBlocker,
    Servo,
    DryRun,
}

/// Type alias matching submission routing terminology (`P0-14`).
pub type SubmissionChannelKind = WaveChannelKind;

/// Immutable per-wave victim provenance and multi-channel routing context (`P0-14`).
///
/// Additive alongside [`WaveCandidate`] so existing struct literals compile unchanged while
/// private backrun channels (`MevShare`, `MevBlocker`, `Servo`, and 2-tx `BuilderBundle`)
/// receive explicit victim raw txs, victim tx hashes, and authorized target channels.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmissionContext {
    /// Real signed EIP-2718 victim raw transactions for `BuilderBundle` / `MevBlocker` / `Servo`.
    #[serde(default)]
    pub victim_raw_txs: Vec<Bytes>,
    /// Victim transaction hashes for `MevShare` / `MevBlocker` / `Servo`.
    #[serde(default)]
    pub victim_tx_hashes: Vec<B256>,
    /// Explicit authorized channels for this wave; empty routes to all configured live channels.
    #[serde(default)]
    pub target_channels: Vec<SubmissionChannelKind>,
    /// When `true`, explicitly marks this wave as a private backrun requiring victim provenance
    /// (fail-closed if victim raw txs / hashes are absent).
    #[serde(default)]
    pub requires_victim_context: bool,
    /// When `Some(stream)`, this wave depends on private builder PropAMM state from `stream`
    /// (e.g. `"titan-eu"` or `"bombora"`) and MUST fail-closed route EXCLUSIVELY to matching
    /// origin builder endpoint(s) even when `requires_victim_context == true` (`C13.3`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overlay_builder_stream: Option<String>,
    /// Explicit authorization for dispatching a builder-scoped PropAMM overlay wave
    /// (`overlay_builder_stream.is_some()`) through an OFA relay that cannot target a single
    /// builder (e.g. `MevBlocker`). Defaults to `false` (fail-closed last line of defense in
    /// `LiveMultiChannelWaveSink`); only set by [`plan_overlay_dispatch`] when explicitly enabled
    /// and the A/B landing-rate circuit breaker is not tripped (`Wave 2`).
    #[serde(default)]
    pub ofa_fanout_authorized: bool,
    /// C15.2: Optional black-box multi-chunk count (`N >= 2`) stamped onto `CP-5` submit/receipt
    /// checkpoints in `mev-submitter::wave_sink` (`None` for unchunked waves).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_count: Option<u8>,
    /// C15.1: Optional same-nonce scale-down basis points (e.g. `3500` for 35%) stamped onto
    /// `CP-5` submit/receipt checkpoints in `mev-submitter::wave_sink` (`None` for primary waves).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale_down_bps: Option<u16>,
}

/// Default minimum profit boost (`+20%` = `2_000 bps`, i.e. `Pass B >= 1.20 * Pass A`) enforced
/// ONLY when dispatching a builder-scoped overlay wave through a non-targetable OFA relay
/// (`MevBlocker` when explicitly authorized). Zero-leak channels (`BuilderBundle`, `MevShare`)
/// enforce `0 bps` (any strict `Pass B > Pass A`).
pub const DEFAULT_MEV_BLOCKER_MIN_BOOST_BPS: u64 = 2_000;

/// Central dispatch policy controlling which victim channels may emit builder-scoped PropAMM
/// overlay Pass B waves (`Wave 2`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayDispatchPolicy {
    /// Explicit opt-in switch permitting builder-scoped PropAMM Pass B waves to be sent over
    /// `MevBlocker` (which cannot target a single builder). MUST default to `false` until the
    /// operator verifies Titan terms of service.
    #[serde(default)]
    pub allow_ofa_fanout_for_mev_blocker: bool,
    /// Minimum net-profit boost in basis points over Pass A required ONLY for `MevBlocker`
    /// fan-out Pass B emissions (default `2_000 bps` = `1.20x`).
    #[serde(default = "default_mev_blocker_min_boost_bps")]
    pub mev_blocker_min_boost_bps: u64,
}

fn default_mev_blocker_min_boost_bps() -> u64 {
    DEFAULT_MEV_BLOCKER_MIN_BOOST_BPS
}

impl Default for OverlayDispatchPolicy {
    fn default() -> Self {
        Self {
            allow_ofa_fanout_for_mev_blocker: false,
            mev_blocker_min_boost_bps: DEFAULT_MEV_BLOCKER_MIN_BOOST_BPS,
        }
    }
}

/// Concrete downstream dispatch instruction returned by [`plan_overlay_dispatch`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedOverlayDispatch {
    /// Fully populated [`SubmissionContext`] ready for downstream channel execution.
    pub sub_ctx: SubmissionContext,
    /// Minimum profit boost in basis points over Pass A (`0` for zero-leak `BuilderBundle` and
    /// `MevShare`, `policy.mev_blocker_min_boost_bps` for `MevBlocker` OFA fan-out).
    pub min_boost_bps: u64,
    /// `true` when this wave fans out builder-scoped strategy info over a non-targetable OFA
    /// relay and MUST emit an explicit audit log entry.
    pub audit_ofa_fanout_leak: bool,
}

/// Single authoritative capability-table dispatcher mapping
/// `(source SubmissionContext, overlay_builder_stream, policy, breaker_tripped)` into a concrete
/// [`PlannedOverlayDispatch`] (or `None` to skip computing/emitting Pass B completely).
///
/// Capability table:
/// - `overlay_builder_stream == None` (Pass A): returns clean pure-public-pool context with
///   `overlay_builder_stream = None`, `ofa_fanout_authorized = false`, `min_boost_bps = 0`.
/// - `overlay_builder_stream == Some(b)` (Pass B):
///   - `[BuilderBundle]` + non-empty `victim_raw_txs`: allowed (direct to origin builder `b`,
///     `min_boost_bps = 0`, `ofa_fanout_authorized = false`).
///   - `[MevShare]` + non-empty `victim_tx_hashes`: allowed (targeted via `privacy.builders=[b]`,
///     `min_boost_bps = 0`, `ofa_fanout_authorized = false`).
///   - `[MevBlocker]` + victim hash/raw: allowed ONLY when
///     `policy.allow_ofa_fanout_for_mev_blocker && !mev_blocker_breaker_tripped`
///     (`ofa_fanout_authorized = true`, `min_boost_bps = policy.mev_blocker_min_boost_bps`,
///     `audit_ofa_fanout_leak = true`).
///   - `[Servo]` or any other/mixed channel: `None` (fail-closed).
pub fn plan_overlay_dispatch(
    base_ctx: &SubmissionContext,
    overlay_builder_stream: Option<&str>,
    policy: &OverlayDispatchPolicy,
    mev_blocker_breaker_tripped: bool,
) -> Option<PlannedOverlayDispatch> {
    let Some(raw_stream) = overlay_builder_stream else {
        let mut sub_ctx = base_ctx.clone();
        sub_ctx.overlay_builder_stream = None;
        sub_ctx.ofa_fanout_authorized = false;
        return Some(PlannedOverlayDispatch {
            sub_ctx,
            min_boost_bps: 0,
            audit_ofa_fanout_leak: false,
        });
    };

    let stream = raw_stream.trim();
    if stream.is_empty() {
        return None;
    }

    match base_ctx.target_channels.as_slice() {
        [WaveChannelKind::BuilderBundle] if !base_ctx.victim_raw_txs.is_empty() => {
            let mut sub_ctx = base_ctx.clone();
            sub_ctx.overlay_builder_stream = Some(stream.to_string());
            sub_ctx.ofa_fanout_authorized = false;
            Some(PlannedOverlayDispatch {
                sub_ctx,
                min_boost_bps: 0,
                audit_ofa_fanout_leak: false,
            })
        }
        [WaveChannelKind::MevShare] if !base_ctx.victim_tx_hashes.is_empty() => {
            let mut sub_ctx = base_ctx.clone();
            sub_ctx.overlay_builder_stream = Some(stream.to_string());
            sub_ctx.ofa_fanout_authorized = false;
            Some(PlannedOverlayDispatch {
                sub_ctx,
                min_boost_bps: 0,
                audit_ofa_fanout_leak: false,
            })
        }
        [WaveChannelKind::MevBlocker]
            if (!base_ctx.victim_tx_hashes.is_empty() || !base_ctx.victim_raw_txs.is_empty())
                && policy.allow_ofa_fanout_for_mev_blocker
                && !mev_blocker_breaker_tripped =>
        {
            let mut sub_ctx = base_ctx.clone();
            sub_ctx.overlay_builder_stream = Some(stream.to_string());
            sub_ctx.ofa_fanout_authorized = true;
            Some(PlannedOverlayDispatch {
                sub_ctx,
                min_boost_bps: policy.mev_blocker_min_boost_bps,
                audit_ofa_fanout_leak: true,
            })
        }
        _ => None,
    }
}

/// Snapshot of `MEV-Blocker` A/B paired landing-rate telemetry on non-target-builder blocks.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MevBlockerAbTelemetrySnapshot {
    pub a_only_blocks: u64,
    pub a_only_landed: u64,
    pub ab_paired_blocks: u64,
    pub ab_paired_a_landed: u64,
    pub tripped: bool,
}

#[derive(Debug, Default)]
struct MevBlockerAbCounters {
    a_only_blocks: u64,
    a_only_landed: u64,
    ab_paired_blocks: u64,
    ab_paired_a_landed: u64,
}

/// Lock-free-readable circuit breaker guarding `MEV-Blocker` A/B coexistence on non-target-builder
/// blocks (`Wave 2`).
///
/// If MEV-Blocker silently overwrites Pass A with Pass B instead of keeping both UUIDs alive,
/// Pass A's landing rate on non-target-builder blocks (e.g. non-Titan blocks) drops sharply when
/// paired with Pass B compared to A-only blocks. Once `ab_paired_blocks >= min_paired_samples`
/// and paired A landing rate drops to `< 50%` of the A-only baseline (with meaningful baseline
/// landings), this breaker trips automatically and [`plan_overlay_dispatch`] stops emitting
/// `MEV-Blocker` Pass B immediately.
#[derive(Debug)]
pub struct MevBlockerAbCircuitBreaker {
    min_paired_samples: u64,
    min_baseline_samples: u64,
    tripped: AtomicBool,
    counters: Mutex<MevBlockerAbCounters>,
}

impl Default for MevBlockerAbCircuitBreaker {
    fn default() -> Self {
        Self::new(10, 10)
    }
}

impl MevBlockerAbCircuitBreaker {
    pub fn new(min_paired_samples: u64, min_baseline_samples: u64) -> Self {
        Self {
            min_paired_samples: min_paired_samples.max(1),
            min_baseline_samples: min_baseline_samples.max(1),
            tripped: AtomicBool::new(false),
            counters: Mutex::new(MevBlockerAbCounters::default()),
        }
    }

    /// Lock-free check consulted by [`plan_overlay_dispatch`] on the hot path.
    #[inline]
    pub fn is_tripped(&self) -> bool {
        self.tripped.load(Ordering::Acquire)
    }

    /// Manually trips the breaker (fail-closed).
    pub fn trip(&self) {
        self.tripped.store(true, Ordering::Release);
    }

    /// Resets trip state and counters (for explicit operator re-arm or tests).
    pub fn reset(&self) {
        let mut g = self.counters.lock().unwrap_or_else(|e| e.into_inner());
        *g = MevBlockerAbCounters::default();
        self.tripped.store(false, Ordering::Release);
    }

    /// Records the observed Pass A outcome on a **non-target-builder** block (e.g. non-Titan).
    /// Returns `true` if this observation tripped (or kept tripped) the circuit breaker.
    pub fn record_non_target_builder_outcome(&self, paired_with_pass_b: bool, pass_a_landed: bool) -> bool {
        let mut g = self.counters.lock().unwrap_or_else(|e| e.into_inner());
        if paired_with_pass_b {
            g.ab_paired_blocks = g.ab_paired_blocks.saturating_add(1);
            if pass_a_landed {
                g.ab_paired_a_landed = g.ab_paired_a_landed.saturating_add(1);
            }
        } else {
            g.a_only_blocks = g.a_only_blocks.saturating_add(1);
            if pass_a_landed {
                g.a_only_landed = g.a_only_landed.saturating_add(1);
            }
        }

        // Trip when paired Pass A landing rate falls strictly below 50% of an established A-only
        // baseline (`a_only_landed >= 3` and `a_only_rate >= 20%`):
        //   (ab_paired_a_landed / ab_paired_blocks) * 2 < (a_only_landed / a_only_blocks)
        // Cross-multiplied using `u128` to avoid floating-point rounding.
        if g.ab_paired_blocks >= self.min_paired_samples
            && g.a_only_blocks >= self.min_baseline_samples
            && g.a_only_landed >= 3
            && u128::from(g.a_only_landed).saturating_mul(5) >= u128::from(g.a_only_blocks)
        {
            let lhs = u128::from(g.ab_paired_a_landed)
                .saturating_mul(2)
                .saturating_mul(u128::from(g.a_only_blocks));
            let rhs = u128::from(g.a_only_landed).saturating_mul(u128::from(g.ab_paired_blocks));
            if lhs < rhs {
                self.tripped.store(true, Ordering::Release);
            }
        }
        self.is_tripped()
    }

    pub fn snapshot(&self) -> MevBlockerAbTelemetrySnapshot {
        let g = self.counters.lock().unwrap_or_else(|e| e.into_inner());
        MevBlockerAbTelemetrySnapshot {
            a_only_blocks: g.a_only_blocks,
            a_only_landed: g.a_only_landed,
            ab_paired_blocks: g.ab_paired_blocks,
            ab_paired_a_landed: g.ab_paired_a_landed,
            tripped: self.is_tripped(),
        }
    }
}

/// Settled profitable wave candidate entering [`WaveSink`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaveCandidate {
    pub stream_name: String,
    pub connection_epoch: u64,
    pub seq: u64,
    pub target_block: u64,
    pub parent_block: u64,
    pub head_hash: B256,
    pub graph_generation: u64,
    pub execution_epoch: u64,
    pub logical_replacement_uuid: String,
    pub cancel_gen: u32,
    pub revision: u64,
    pub wave_index: u32,
    pub edge_ids: Vec<String>,
    pub executor_address: Address,
    pub profit_token: Address,
    pub gross_profit_wei: U256,
    pub net_profit_wei: U256,
    pub coinbase_bid_wei: U256,
    pub gas_limit: u64,
    pub max_fee_per_gas_wei: u128,
    pub max_priority_fee_per_gas_wei: u128,
    pub nonce: u64,
    pub calldata: Bytes,
    pub pinned_venue_versions: Vec<(String, u64)>,
    pub shared_state_versions: Vec<(String, u64)>,
    pub quote_expiry_ms: u64,
    pub frame_deadline_ms: u64,
    pub received_at_ms: u64,
    pub eval_started_at_ms: u64,
}

/// Output of real `fast_sign` EIP-1559 signing with honest post-sign timestamping.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedWavePayload {
    pub raw_tx: Bytes,
    pub tx_hash: B256,
    pub nonce: u64,
    pub signed_at_ms: u64,
    /// Stamped strictly AFTER `fast_sign` completes (even in `DryRunWaveSink`).
    pub first_wave_ready_at_ms: u64,
}

/// Terminal disposition category returned by [`WaveSink::submit_wave`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaveDispositionKind {
    Submitted,
    DryRunSignedReady,
    RejectedStaleQuote,
    RejectedSafetyGuard,
    RejectedExpired,
    RemoteOrderUnknown,
    ChannelError,
}

/// Single-owner terminal wave disposition — the SOLE authority permitted to finalize
/// profitable `frame_lifecycle` emission (eliminates `onWaveDisposition` steal races).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaveDisposition {
    pub stream_name: String,
    pub connection_epoch: u64,
    pub seq: u64,
    pub target_block: u64,
    pub logical_replacement_uuid: String,
    pub cancel_gen: u32,
    pub revision: u64,
    pub wave_index: u32,
    pub channel: WaveChannelKind,
    pub kind: WaveDispositionKind,
    /// Present whenever signing succeeded (`Submitted` or `DryRunSignedReady`).
    pub first_wave_ready_at_ms: Option<u64>,
    pub signed_tx_hash: Option<B256>,
    pub submission_id: Option<String>,
    pub reason: Option<String>,
    /// Preserves R-15 invariant: HTTP/transport timeout after dispatch MUST NOT roll back active state.
    pub remote_order_unknown: bool,
}

/// Day-1 revocation or Wave 2 replacement request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevokeOrReplaceRequest {
    pub stream_name: String,
    pub target_block: u64,
    pub logical_replacement_uuid: String,
    pub cancel_gen: u32,
    pub reason: String,
    pub revoked_venue_keys: Vec<String>,
    /// `None` => pure revocation; `Some(payload)` => atomic Wave 2 replacement.
    pub replacement: Option<SignedWavePayload>,
    pub requested_at_ms: u64,
}

/// Result of [`WaveSink::revoke_or_replace`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RevokeOrReplaceOutcome {
    Revoked,
    Replaced,
    AlreadyFinalized,
    RemoteOrderUnknown,
    DryRunRecorded,
}

/// Live-First wave submission, signing, freshness-validation, and revocation sink.
///
/// Both `LiveWaveSink` (4 channels) and `DryRunWaveSink` implement this exact trait.
pub trait WaveSink: Send + Sync {
    /// Identifies which channel (or `DryRun`) this sink targets.
    fn channel_kind(&self) -> WaveChannelKind;

    /// Authoritative `< 1 us` pre-sign / post-sign / pre-send quote freshness check.
    fn validate_quote_dependencies(
        &self,
        req: &QuoteDependencyCheckRequest,
    ) -> QuoteDependencyCheckResult;

    /// Real EIP-1559 `fast_sign` signing stamping `first_wave_ready_at_ms` post-sign.
    fn sign_wave(
        &self,
        candidate: &WaveCandidate,
        clock: &dyn RuntimeClock,
    ) -> Result<SignedWavePayload, String>;

    /// Full single-owner wave submission path:
    /// 1) pre-sign `validate_quote_dependencies`
    /// 2) `sign_wave` (stamping `first_wave_ready_at_ms` post-sign even in `DryRunWaveSink`)
    /// 3) safety guards + dispatch (or dry-run record)
    /// 4) returns single-owner [`WaveDisposition`] for sole `frame_lifecycle` writing.
    fn submit_wave(&self, candidate: &WaveCandidate, clock: &dyn RuntimeClock) -> WaveDisposition;

    /// Day-1 revocation / Wave 2 replacement handler preserving `cancel_gen` & `remote_order_unknown`.
    fn revoke_or_replace(
        &self,
        req: &RevokeOrReplaceRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<RevokeOrReplaceOutcome, String>;

    /// Synchronizes the authoritative on-chain pending nonce into the sink's internal
    /// `NonceManager` (`P0-13`). Required before live broadcast.
    fn sync_onchain_nonce(&self, _onchain_pending_nonce: u64) -> Result<(), String> {
        Ok(())
    }

    /// Allocates or reuses the authoritative nonce for `candidate` (supporting `candidate.nonce == 0`
    /// auto-assignment and replacement-slot reuse by `logical_replacement_uuid`) (`P0-13`).
    fn allocate_nonce_for_candidate(&self, candidate: &WaveCandidate) -> Result<u64, String> {
        Ok(candidate.nonce)
    }

    /// Notifies the sink's `NonceManager` that a transaction with `nonce` was confirmed on-chain (`P0-13`).
    fn on_tx_confirmed(&self, _nonce: u64) {}

    /// Notifies the sink's `NonceManager` that a transaction with `nonce` was definitively dropped (`P0-13`).
    fn on_tx_dropped(&self, _nonce: u64) {}

    /// Submits a wave with explicit immutable [`SubmissionContext`] (victim raw txs, victim hashes,
    /// and target channels) (`P0-14` / `P0-6`). Required trait method so wrapper sinks can never
    /// silently drop `SubmissionContext` via a default implementation.
    fn submit_wave_with_context(
        &self,
        candidate: &WaveCandidate,
        ctx: &SubmissionContext,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition;
}
