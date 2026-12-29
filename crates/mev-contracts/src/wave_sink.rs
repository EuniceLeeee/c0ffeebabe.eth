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
