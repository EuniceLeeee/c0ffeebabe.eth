//! Complete 4-channel `LiveMultiChannelWaveSink` (`BuilderBundle | MevShare | MevBlocker | Servo`)
//! and `DryRunWaveSink`, with pluggable `< 1 µs` `QuoteDependencyValidator`, real `fast_sign`
//! post-sign timestamping, Stage 6.5 safety guards, Day-1 `revoke_or_replace()`, and R-15
//! `remoteOrderUnknown` preservation (`#![forbid(unsafe_code)]`).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`, 0 `SystemTime::now()`, 0 runtime `.unwrap()`/`.expect()`.
//! - Pure-Rust HTTP/TLS via `reqwest` + `rustls (ring)` (ZERO `openssl`).
//! - Pre-sign, post-sign, and pre-send quote freshness validation via pluggable `< 1 µs`
//!   [`QuoteDependencyValidator`] (R-07/R-08/R-09).
//! - Real `fast_sign` EIP-1559 signing stamping `first_wave_ready_at_ms` strictly POST-SIGN
//!   using the injected `RuntimeClock` (even in `DryRunWaveSink`!).
//! - Dedicated internal Tokio I/O runtime executor so sync `WaveSink` calls NEVER panic when
//!   invoked from either sync threads or Tokio async contexts (R-26).
//! - R-15 `remoteOrderUnknown`: HTTP/transport timeout after dispatch ALWAYS sets
//!   `remote_order_unknown = true` and NEVER rolls back `active_submitted` state!

#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use alloy_primitives::{B256, U256};
use mev_contracts::{
    LiveSafetyConfig, QuoteDependencyCheckRequest, QuoteDependencyCheckResult,
    RevokeOrReplaceOutcome, RevokeOrReplaceRequest, RuntimeClock, SignedWavePayload, WaveCandidate,
    WaveChannelKind, WaveDisposition, WaveDispositionKind, WaveSink,
};

use crate::fast_sign::{
    derive_signer_address, fast_sign_eip1559_tx_impl, fast_sign_flashbots_auth_header_value,
    FastSignEip1559Input,
};
use crate::followup::{SubmissionFollowup, TrackedSubmission};
use crate::nonce::{ActiveSubmittedOrder, SubmitterOrderState};
use crate::safety::{
    validate_live_submission_guards, LiveSafetyRuntimeState,
};
use crate::wire_core::{
    assert_channel_endpoint_allowed, build_safe_state_stream_bundle_json_rpc,
    classify_submission_receipt, encode_builder_cancel_json_rpc,
    encode_builder_wire_replacement_uuid, encode_mev_blocker_send_bundle_json_rpc,
    encode_mev_blocker_send_raw_tx_json_rpc, encode_mev_share_send_bundle_json_rpc,
    encode_mev_share_wire_replacement_uuid, encode_servo_send_bundle_json_rpc,
    encode_servo_wire_replacement_uuid, shape_builder_bundle_json_rpc, PrivateChannelEndpointKind,
};

/// Default per-request HTTP timeout for live channel calls (milliseconds).
pub const DEFAULT_LIVE_HTTP_TIMEOUT_MS: u64 = 5_000;

/// Default PropAMM / State-Stream per-request HTTP timeout (milliseconds, matching `builder-bundle-channel.ts`).
pub const DEFAULT_STATE_STREAM_HTTP_TIMEOUT_MS: u64 = 350;

#[inline]
fn lock_unpoisoned<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

static SUBMITTER_IO_RT: OnceLock<Result<tokio::runtime::Runtime, String>> = OnceLock::new();

fn submitter_io_handle() -> Result<tokio::runtime::Handle, String> {
    let res = SUBMITTER_IO_RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("mev-submitter-io")
            .enable_all()
            .build()
            .map_err(|e| format!("failed to build mev-submitter Tokio runtime: {e}"))
    });
    res.as_ref()
        .map(|rt| rt.handle().clone())
        .map_err(Clone::clone)
}

/// Runs an async HTTP future on the dedicated `mev-submitter-io` Tokio runtime without ever
/// nesting `block_on` inside a caller's Tokio runtime (R-26 safe from sync AND Tokio contexts).
fn run_on_submitter_io<F, T>(fut: F) -> Result<T, String>
where
    F: std::future::Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    let handle = submitter_io_handle()?;
    let (tx, rx) = std::sync::mpsc::sync_channel::<T>(1);
    handle.spawn(async move {
        let out = fut.await;
        let _ = tx.send(out);
    });
    rx.recv()
        .map_err(|_| "mev-submitter I/O worker channel closed".to_string())
}

// ─── Pluggable < 1 µs QuoteDependencyValidator ──────────────────────────────────

/// Pluggable `< 1 µs` quote dependency freshness validator (R-07/R-08/R-09) connecting live
/// `QuoteVersionTracker` / `GuardedOverlayStore` into both `DryRunWaveSink` and
/// `LiveMultiChannelWaveSink` at pre-sign, post-sign, and pre-send boundaries.
pub trait QuoteDependencyValidator: Send + Sync {
    fn validate(&self, req: &QuoteDependencyCheckRequest) -> QuoteDependencyCheckResult;
}

/// Closure adapter implementing [`QuoteDependencyValidator`].
pub struct FnQuoteDependencyValidator<F>(pub F);

impl<F> QuoteDependencyValidator for FnQuoteDependencyValidator<F>
where
    F: Fn(&QuoteDependencyCheckRequest) -> QuoteDependencyCheckResult + Send + Sync,
{
    #[inline]
    fn validate(&self, req: &QuoteDependencyCheckRequest) -> QuoteDependencyCheckResult {
        (self.0)(req)
    }
}

/// Default time-bounds freshness validator checking `quote_expiry_ms` and `frame_deadline_ms`.
#[derive(Debug, Default, Clone, Copy)]
pub struct TimeBoundsQuoteValidator;

impl QuoteDependencyValidator for TimeBoundsQuoteValidator {
    #[inline]
    fn validate(&self, req: &QuoteDependencyCheckRequest) -> QuoteDependencyCheckResult {
        if let Some(now_ms) = req.now_ms {
            if req.quote_expiry_ms > 0 && now_ms >= req.quote_expiry_ms {
                return QuoteDependencyCheckResult::invalid("quote_expired", Vec::new(), Vec::new());
            }
            if req.frame_deadline_ms > 0 && now_ms >= req.frame_deadline_ms {
                return QuoteDependencyCheckResult::invalid(
                    "frame_deadline_exceeded",
                    Vec::new(),
                    Vec::new(),
                );
            }
        }
        QuoteDependencyCheckResult::ok()
    }
}

#[inline]
fn build_dep_check_request(candidate: &WaveCandidate, now_ms: u64) -> QuoteDependencyCheckRequest {
    QuoteDependencyCheckRequest {
        stream_name: candidate.stream_name.clone(),
        target_block: candidate.target_block,
        head_hash: format!("{:#x}", candidate.head_hash),
        graph_generation: candidate.graph_generation,
        connection_epoch: candidate.connection_epoch,
        pinned_venue_versions: candidate.pinned_venue_versions.clone(),
        shared_state_versions: candidate.shared_state_versions.clone(),
        quote_expiry_ms: candidate.quote_expiry_ms,
        frame_deadline_ms: candidate.frame_deadline_ms,
        now_ms: Some(now_ms),
    }
}

fn sign_candidate_with_fast_sign(
    chain_id: u64,
    private_key_hex: &str,
    candidate: &WaveCandidate,
    nonce: u64,
    clock: &dyn RuntimeClock,
) -> Result<SignedWavePayload, String> {
    let input = FastSignEip1559Input {
        private_key_hex: private_key_hex.to_string(),
        chain_id: chain_id.to_string(),
        nonce: nonce.to_string(),
        max_priority_fee_per_gas: candidate.max_priority_fee_per_gas_wei.to_string(),
        max_fee_per_gas: candidate.max_fee_per_gas_wei.to_string(),
        gas_limit: candidate.gas_limit.to_string(),
        to: format!("{:#x}", candidate.executor_address),
        value: "0".to_string(),
        data_hex: format!("0x{}", hex::encode(&candidate.calldata)),
        access_list: None,
    };
    let signed = fast_sign_eip1559_tx_impl(input)?;
    let raw_bytes = hex::decode(signed.signed_tx_hex.trim_start_matches("0x"))
        .map_err(|e| format!("invalid signed_tx_hex: {e}"))?;
    let tx_hash_bytes = hex::decode(signed.tx_hash_hex.trim_start_matches("0x"))
        .map_err(|e| format!("invalid tx_hash_hex: {e}"))?;
    if tx_hash_bytes.len() != 32 {
        return Err("signed tx_hash must be 32 bytes".to_string());
    }
    let tx_hash = B256::from_slice(&tx_hash_bytes);
    // Honest post-sign timestamping: stamped strictly AFTER fast_sign completes.
    let post_sign_ms = clock.now_unix_ms();
    Ok(SignedWavePayload {
        raw_tx: raw_bytes.into(),
        tx_hash,
        nonce,
        signed_at_ms: post_sign_ms,
        first_wave_ready_at_ms: post_sign_ms,
    })
}

fn scrub_secret(text: &str, secret: Option<&str>) -> String {
    let Some(sec) = secret.map(str::trim).filter(|s| s.len() >= 8) else {
        return text.to_string();
    };
    let bare = sec.strip_prefix("0x").or_else(|| sec.strip_prefix("0X")).unwrap_or(sec);
    let mut out = text.replace(sec, "[REDACTED]");
    if bare.len() >= 8 {
        out = out.replace(bare, "[REDACTED]");
    }
    out
}

// ─── DryRunWaveSink ─────────────────────────────────────────────────────────────

/// Deterministic dry-run `WaveSink` used by `replay`, `accept`, and `live --dry-run`.
///
/// Runs pre-sign & post-sign pluggable `< 1 µs` quote dependency validation, Stage 6.5 safety
/// guards, real `fast_sign_eip1559` EIP-1559 signing (stamping `first_wave_ready_at_ms` strictly
/// POST-SIGN), never broadcasts to the network, and records revocations / replacements with full
/// `cancel_gen` & active-order accounting.
pub struct DryRunWaveSink {
    pub chain_id: u64,
    pub dry_run_private_key_hex: String,
    pub safety_config: LiveSafetyConfig,
    quote_validator: Arc<dyn QuoteDependencyValidator>,
    safety_state: Mutex<LiveSafetyRuntimeState>,
    followup: Option<Arc<SubmissionFollowup>>,
    order_state: Mutex<SubmitterOrderState>,
    revocations: Mutex<Vec<RevokeOrReplaceRequest>>,
}

impl DryRunWaveSink {
    pub fn new(
        chain_id: u64,
        dry_run_private_key_hex: impl Into<String>,
        safety_config: LiveSafetyConfig,
    ) -> Self {
        let initial_state = LiveSafetyRuntimeState::for_dry_run(&safety_config);
        Self {
            chain_id,
            dry_run_private_key_hex: dry_run_private_key_hex.into(),
            safety_config,
            quote_validator: Arc::new(TimeBoundsQuoteValidator),
            safety_state: Mutex::new(initial_state),
            followup: None,
            order_state: Mutex::new(SubmitterOrderState::new()),
            revocations: Mutex::new(Vec::new()),
        }
    }

    pub fn with_quote_validator(mut self, validator: Arc<dyn QuoteDependencyValidator>) -> Self {
        self.quote_validator = validator;
        self
    }

    pub fn with_quote_validator_fn<F>(self, f: F) -> Self
    where
        F: Fn(&QuoteDependencyCheckRequest) -> QuoteDependencyCheckResult + Send + Sync + 'static,
    {
        self.with_quote_validator(Arc::new(FnQuoteDependencyValidator(f)))
    }

    pub fn with_safety_state(self, state: LiveSafetyRuntimeState) -> Self {
        *lock_unpoisoned(&self.safety_state) = state;
        self
    }

    pub fn with_followup(mut self, followup: Arc<SubmissionFollowup>) -> Self {
        self.followup = Some(followup);
        self
    }

    pub fn update_safety_state(&self, state: LiveSafetyRuntimeState) {
        *lock_unpoisoned(&self.safety_state) = state;
    }

    pub fn recorded_revocations(&self) -> Vec<RevokeOrReplaceRequest> {
        lock_unpoisoned(&self.revocations).clone()
    }

    pub fn active_orders(&self) -> Vec<ActiveSubmittedOrder> {
        lock_unpoisoned(&self.order_state).active_orders()
    }
}

impl WaveSink for DryRunWaveSink {
    fn channel_kind(&self) -> WaveChannelKind {
        WaveChannelKind::DryRun
    }

    fn validate_quote_dependencies(
        &self,
        req: &QuoteDependencyCheckRequest,
    ) -> QuoteDependencyCheckResult {
        self.quote_validator.validate(req)
    }

    fn sign_wave(
        &self,
        candidate: &WaveCandidate,
        clock: &dyn RuntimeClock,
    ) -> Result<SignedWavePayload, String> {
        sign_candidate_with_fast_sign(
            self.chain_id,
            &self.dry_run_private_key_hex,
            candidate,
            candidate.nonce,
            clock,
        )
    }

    fn submit_wave(&self, candidate: &WaveCandidate, clock: &dyn RuntimeClock) -> WaveDisposition {
        let pre_sign_ms = clock.now_unix_ms();
        let pre_check = self.validate_quote_dependencies(&build_dep_check_request(candidate, pre_sign_ms));
        if !pre_check.valid {
            return WaveDisposition {
                stream_name: candidate.stream_name.clone(),
                connection_epoch: candidate.connection_epoch,
                seq: candidate.seq,
                target_block: candidate.target_block,
                logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                cancel_gen: candidate.cancel_gen,
                revision: candidate.revision,
                wave_index: candidate.wave_index,
                channel: WaveChannelKind::DryRun,
                kind: WaveDispositionKind::RejectedStaleQuote,
                first_wave_ready_at_ms: None,
                signed_tx_hash: None,
                submission_id: None,
                reason: pre_check.reason,
                remote_order_unknown: false,
            };
        }

        let safety_snapshot = lock_unpoisoned(&self.safety_state).clone();
        if let Err(err) = validate_live_submission_guards(
            &self.safety_config,
            &safety_snapshot,
            candidate,
            self.followup.as_deref(),
            pre_sign_ms,
        ) {
            return WaveDisposition {
                stream_name: candidate.stream_name.clone(),
                connection_epoch: candidate.connection_epoch,
                seq: candidate.seq,
                target_block: candidate.target_block,
                logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                cancel_gen: candidate.cancel_gen,
                revision: candidate.revision,
                wave_index: candidate.wave_index,
                channel: WaveChannelKind::DryRun,
                kind: WaveDispositionKind::RejectedSafetyGuard,
                first_wave_ready_at_ms: None,
                signed_tx_hash: None,
                submission_id: None,
                reason: Some(err.to_string()),
                remote_order_unknown: false,
            };
        }

        let signed = match self.sign_wave(candidate, clock) {
            Ok(s) => s,
            Err(err) => {
                return WaveDisposition {
                    stream_name: candidate.stream_name.clone(),
                    connection_epoch: candidate.connection_epoch,
                    seq: candidate.seq,
                    target_block: candidate.target_block,
                    logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                    cancel_gen: candidate.cancel_gen,
                    revision: candidate.revision,
                    wave_index: candidate.wave_index,
                    channel: WaveChannelKind::DryRun,
                    kind: WaveDispositionKind::ChannelError,
                    first_wave_ready_at_ms: None,
                    signed_tx_hash: None,
                    submission_id: None,
                    reason: Some(scrub_secret(&err, Some(&self.dry_run_private_key_hex))),
                    remote_order_unknown: false,
                };
            }
        };

        // Post-sign freshness re-check (R-07/R-08/R-09)
        let post_check = self.validate_quote_dependencies(&build_dep_check_request(
            candidate,
            signed.first_wave_ready_at_ms,
        ));
        if !post_check.valid {
            return WaveDisposition {
                stream_name: candidate.stream_name.clone(),
                connection_epoch: candidate.connection_epoch,
                seq: candidate.seq,
                target_block: candidate.target_block,
                logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                cancel_gen: candidate.cancel_gen,
                revision: candidate.revision,
                wave_index: candidate.wave_index,
                channel: WaveChannelKind::DryRun,
                kind: WaveDispositionKind::RejectedStaleQuote,
                first_wave_ready_at_ms: Some(signed.first_wave_ready_at_ms),
                signed_tx_hash: Some(signed.tx_hash),
                submission_id: None,
                reason: post_check.reason,
                remote_order_unknown: false,
            };
        }

        let (eff_cancel_gen, eff_rev) = {
            let mut st = lock_unpoisoned(&self.order_state);
            let gen = st
                .current_cancel_gen(&candidate.logical_replacement_uuid)
                .max(candidate.cancel_gen);
            let rev = st.next_revision(candidate.revision);
            let wire_uuid = encode_builder_wire_replacement_uuid(
                &SubmitterOrderState::scoped_logical_key(&candidate.logical_replacement_uuid, gen),
                "dry-run",
            );
            st.record_confirmed_submission(
                candidate,
                wire_uuid,
                gen,
                rev,
                signed.nonce,
                signed.tx_hash,
                WaveChannelKind::DryRun,
            );
            (gen, rev)
        };

        WaveDisposition {
            stream_name: candidate.stream_name.clone(),
            connection_epoch: candidate.connection_epoch,
            seq: candidate.seq,
            target_block: candidate.target_block,
            logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
            cancel_gen: eff_cancel_gen,
            revision: eff_rev,
            wave_index: candidate.wave_index,
            channel: WaveChannelKind::DryRun,
            kind: WaveDispositionKind::DryRunSignedReady,
            first_wave_ready_at_ms: Some(signed.first_wave_ready_at_ms),
            signed_tx_hash: Some(signed.tx_hash),
            submission_id: Some(format!("dryrun:{}:w{}", candidate.seq, candidate.wave_index)),
            reason: None,
            remote_order_unknown: false,
        }
    }

    fn revoke_or_replace(
        &self,
        req: &RevokeOrReplaceRequest,
        _clock: &dyn RuntimeClock,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        lock_unpoisoned(&self.revocations).push(req.clone());
        let mut st = lock_unpoisoned(&self.order_state);
        if let Some(ref repl) = req.replacement {
            let gen = st
                .current_cancel_gen(&req.logical_replacement_uuid)
                .max(req.cancel_gen);
            let wire_uuid = encode_builder_wire_replacement_uuid(
                &SubmitterOrderState::scoped_logical_key(&req.logical_replacement_uuid, gen),
                "dry-run",
            );
            st.record_replacement_outcome(crate::nonce::ReplacementOutcomeInput {
                logical_replacement_uuid: &req.logical_replacement_uuid,
                wire_replacement_uuid: wire_uuid,
                target_block: req.target_block,
                stream_name: &req.stream_name,
                cancel_gen: gen,
                tx_hash: repl.tx_hash,
                nonce: repl.nonce,
                channel: WaveChannelKind::DryRun,
                remote_unknown: false,
            });
        } else {
            st.mark_revoked(&req.logical_replacement_uuid, req.cancel_gen, false);
        }
        Ok(RevokeOrReplaceOutcome::DryRunRecorded)
    }
}

// ─── 4-Channel LiveMultiChannelWaveSink ─────────────────────────────────────────

/// Per-builder endpoint configuration for [`WaveChannelKind::BuilderBundle`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuilderEndpointConfig {
    pub name: String,
    pub url: String,
    pub auth_signer: bool,
    pub supports_cancel: bool,
    pub supports_replacement_uuid: bool,
    pub supports_reverting_tx_hashes: bool,
    pub is_titan: bool,
}

impl BuilderEndpointConfig {
    pub fn flashbots(url: impl Into<String>) -> Self {
        Self {
            name: "flashbots".to_string(),
            url: url.into(),
            auth_signer: true,
            supports_cancel: true,
            supports_replacement_uuid: true,
            supports_reverting_tx_hashes: true,
            is_titan: false,
        }
    }

    pub fn titan(url: impl Into<String>) -> Self {
        Self {
            name: "titan".to_string(),
            url: url.into(),
            auth_signer: false,
            supports_cancel: true,
            supports_replacement_uuid: true,
            supports_reverting_tx_hashes: true,
            is_titan: true,
        }
    }

    pub fn beaverbuild(url: impl Into<String>) -> Self {
        Self {
            name: "beaverbuild".to_string(),
            url: url.into(),
            auth_signer: false,
            supports_cancel: true,
            supports_replacement_uuid: true,
            supports_reverting_tx_hashes: true,
            is_titan: false,
        }
    }

    pub fn rsync(url: impl Into<String>) -> Self {
        Self {
            name: "rsync".to_string(),
            url: url.into(),
            auth_signer: false,
            supports_cancel: true,
            supports_replacement_uuid: true,
            supports_reverting_tx_hashes: true,
            is_titan: false,
        }
    }

    pub fn bombora(url: impl Into<String>) -> Self {
        Self {
            name: "bombora".to_string(),
            url: url.into(),
            auth_signer: false,
            supports_cancel: true,
            supports_replacement_uuid: true,
            supports_reverting_tx_hashes: true,
            is_titan: false,
        }
    }
}

/// Wire method used by [`WaveChannelKind::MevBlocker`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MevBlockerWireMode {
    /// `eth_sendBundle` (backrun bundle `[victimHash, signedBackrunTx]` + `eth_cancelBundle`).
    SendBundle,
    /// `eth_sendRawTransaction` (private RPC single-tx submission).
    SendRawTransaction,
}

/// Per-attempt HTTP endpoint result collected by [`LiveMultiChannelWaveSink`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndpointDispatchOutcome {
    pub endpoint_name: String,
    pub accepted: bool,
    pub timed_out: bool,
    pub bundle_hash: Option<String>,
    pub error: Option<String>,
}

/// Production 4-channel live `WaveSink` (`BuilderBundle`, `MevShare`, `MevBlocker`, `Servo`)
/// backed by pure-Rust `reqwest` + `rustls (ring)` (ZERO `openssl`).
pub struct LiveMultiChannelWaveSink {
    pub channel: WaveChannelKind,
    pub endpoint_url: String,
    pub safety_config: LiveSafetyConfig,
    http_client: reqwest::Client,
    signer_private_key_hex: Option<String>,
    builder_endpoints: Vec<BuilderEndpointConfig>,
    replacement_domain: String,
    api_key: Option<String>,
    allow_localhost_for_tests: bool,
    http_timeout_ms: u64,
    mev_blocker_wire_mode: MevBlockerWireMode,
    state_stream_atomic_mode: bool,
    victim_tx_hashes: Mutex<Vec<String>>,
    victim_raw_tx: Mutex<Option<String>>,
    quote_validator: Arc<dyn QuoteDependencyValidator>,
    safety_state: Mutex<LiveSafetyRuntimeState>,
    followup: Option<Arc<SubmissionFollowup>>,
    order_state: Mutex<SubmitterOrderState>,
    next_rpc_id: AtomicU64,
}

impl LiveMultiChannelWaveSink {
    /// Constructs a 4-channel live submitter using pure `rustls (ring)` TLS.
    pub fn new(
        channel: WaveChannelKind,
        endpoint_url: impl Into<String>,
        safety_config: LiveSafetyConfig,
    ) -> Result<Self, String> {
        let http_timeout_ms = DEFAULT_LIVE_HTTP_TIMEOUT_MS;
        let http_client = reqwest::Client::builder()
            .use_rustls_tls()
            .timeout(Duration::from_millis(http_timeout_ms))
            .build()
            .map_err(|e| format!("failed to build rustls reqwest client: {e}"))?;
        let endpoint_url = endpoint_url.into();
        let initial_state = LiveSafetyRuntimeState::for_dry_run(&safety_config);
        Ok(Self {
            channel,
            endpoint_url,
            safety_config,
            http_client,
            signer_private_key_hex: None,
            builder_endpoints: Vec::new(),
            replacement_domain: "state-stream".to_string(),
            api_key: None,
            allow_localhost_for_tests: false,
            http_timeout_ms,
            mev_blocker_wire_mode: MevBlockerWireMode::SendBundle,
            state_stream_atomic_mode: true,
            victim_tx_hashes: Mutex::new(Vec::new()),
            victim_raw_tx: Mutex::new(None),
            quote_validator: Arc::new(TimeBoundsQuoteValidator),
            safety_state: Mutex::new(initial_state),
            followup: None,
            order_state: Mutex::new(SubmitterOrderState::new()),
            next_rpc_id: AtomicU64::new(1),
        })
    }

    pub fn with_signer_private_key(mut self, pk_hex: impl Into<String>) -> Self {
        let pk = pk_hex.into();
        if let Ok(addr) = derive_signer_address(&pk) {
            let mut st = lock_unpoisoned(&self.safety_state);
            st.signer_address = Some(addr);
        }
        self.signer_private_key_hex = Some(pk);
        self
    }

    pub fn with_builder_endpoints(mut self, endpoints: Vec<BuilderEndpointConfig>) -> Self {
        self.builder_endpoints = endpoints;
        self
    }

    pub fn with_replacement_domain(mut self, domain: impl Into<String>) -> Self {
        self.replacement_domain = domain.into();
        self
    }

    pub fn with_api_key(mut self, api_key: impl Into<String>) -> Self {
        self.api_key = Some(api_key.into());
        self
    }

    pub fn with_allow_localhost_for_tests(mut self, allow: bool) -> Self {
        self.allow_localhost_for_tests = allow;
        self
    }

    pub fn with_http_timeout_ms(mut self, timeout_ms: u64) -> Result<Self, String> {
        let clamped = timeout_ms.max(1);
        self.http_client = reqwest::Client::builder()
            .use_rustls_tls()
            .timeout(Duration::from_millis(clamped))
            .build()
            .map_err(|e| format!("failed to rebuild rustls reqwest client: {e}"))?;
        self.http_timeout_ms = clamped;
        Ok(self)
    }

    pub fn with_mev_blocker_wire_mode(mut self, mode: MevBlockerWireMode) -> Self {
        self.mev_blocker_wire_mode = mode;
        self
    }

    pub fn with_state_stream_atomic_mode(mut self, atomic: bool) -> Self {
        self.state_stream_atomic_mode = atomic;
        self
    }

    pub fn with_quote_validator(mut self, validator: Arc<dyn QuoteDependencyValidator>) -> Self {
        self.quote_validator = validator;
        self
    }

    pub fn with_quote_validator_fn<F>(self, f: F) -> Self
    where
        F: Fn(&QuoteDependencyCheckRequest) -> QuoteDependencyCheckResult + Send + Sync + 'static,
    {
        self.with_quote_validator(Arc::new(FnQuoteDependencyValidator(f)))
    }

    pub fn with_safety_state(self, mut state: LiveSafetyRuntimeState) -> Self {
        if state.signer_address.is_none() {
            if let Some(ref pk) = self.signer_private_key_hex {
                state.signer_address = derive_signer_address(pk).ok();
            }
        }
        *lock_unpoisoned(&self.safety_state) = state;
        self
    }

    pub fn with_followup(mut self, followup: Arc<SubmissionFollowup>) -> Self {
        self.followup = Some(followup);
        self
    }

    pub fn update_safety_state(&self, mut state: LiveSafetyRuntimeState) {
        if state.signer_address.is_none() {
            if let Some(ref pk) = self.signer_private_key_hex {
                state.signer_address = derive_signer_address(pk).ok();
            }
        }
        *lock_unpoisoned(&self.safety_state) = state;
    }

    /// Sets victim tx hash(es) for backrun channels (`MevShare`, `MevBlocker`, `Servo`).
    pub fn set_victim_tx_hashes(&self, hashes: Vec<String>) {
        *lock_unpoisoned(&self.victim_tx_hashes) = hashes;
    }

    /// Sets signed victim raw tx for 2-tx `[victimRawTx, ourBackrunTx]` `BuilderBundle` mode.
    pub fn set_victim_raw_tx(&self, raw_tx: Option<String>) {
        *lock_unpoisoned(&self.victim_raw_tx) = raw_tx;
    }

    /// Synchronizes the signer's on-chain pending nonce baseline into the nonce allocator.
    pub fn sync_onchain_nonce(&self, onchain_pending_nonce: u64) -> Result<(), String> {
        let pk = self
            .signer_private_key_hex
            .as_deref()
            .ok_or_else(|| "signer_private_key_hex not configured".to_string())?;
        let signer = derive_signer_address(pk)?;
        lock_unpoisoned(&self.order_state).sync_onchain_nonce(signer, onchain_pending_nonce);
        Ok(())
    }

    /// Returns a snapshot of active submitted orders (including R-15 `remote_order_unknown` orders).
    pub fn active_orders(&self) -> Vec<ActiveSubmittedOrder> {
        lock_unpoisoned(&self.order_state).active_orders()
    }

    pub fn active_order(&self, logical_replacement_uuid: &str) -> Option<ActiveSubmittedOrder> {
        lock_unpoisoned(&self.order_state)
            .active_order(logical_replacement_uuid)
            .cloned()
    }

    pub fn current_cancel_gen(&self, logical_replacement_uuid: &str) -> u32 {
        lock_unpoisoned(&self.order_state).current_cancel_gen(logical_replacement_uuid)
    }

    pub fn http_client(&self) -> &reqwest::Client {
        &self.http_client
    }

    /// Generates a unique per-attempt submission correlation ID (`uuid::Uuid::new_v4()`).
    pub fn next_submission_uuid() -> String {
        uuid::Uuid::new_v4().to_string()
    }

    fn effective_builder_endpoints(&self) -> Vec<BuilderEndpointConfig> {
        if !self.builder_endpoints.is_empty() {
            return self.builder_endpoints.clone();
        }
        vec![BuilderEndpointConfig {
            name: "builder-default".to_string(),
            url: self.endpoint_url.clone(),
            auth_signer: true,
            supports_cancel: true,
            supports_replacement_uuid: true,
            supports_reverting_tx_hashes: false,
            is_titan: false,
        }]
    }

    fn derive_wire_uuid(&self, logical_replacement_uuid: &str, cancel_gen: u32) -> String {
        let scoped = SubmitterOrderState::scoped_logical_key(logical_replacement_uuid, cancel_gen);
        match self.channel {
            WaveChannelKind::BuilderBundle | WaveChannelKind::DryRun => {
                encode_builder_wire_replacement_uuid(&scoped, &self.replacement_domain)
            }
            WaveChannelKind::MevShare => encode_mev_share_wire_replacement_uuid(&scoped),
            WaveChannelKind::MevBlocker => {
                encode_builder_wire_replacement_uuid(&scoped, "mev-blocker")
            }
            WaveChannelKind::Servo => encode_servo_wire_replacement_uuid(&scoped),
        }
    }

    fn validate_private_channel_endpoint(&self) -> Result<(), String> {
        match self.channel {
            WaveChannelKind::MevShare => {
                assert_channel_endpoint_allowed(
                    PrivateChannelEndpointKind::MevShare,
                    &self.endpoint_url,
                    self.allow_localhost_for_tests,
                )?;
            }
            WaveChannelKind::MevBlocker => {
                assert_channel_endpoint_allowed(
                    PrivateChannelEndpointKind::MevBlocker,
                    &self.endpoint_url,
                    self.allow_localhost_for_tests,
                )?;
            }
            WaveChannelKind::Servo => {
                assert_channel_endpoint_allowed(
                    PrivateChannelEndpointKind::Servo,
                    &self.endpoint_url,
                    self.allow_localhost_for_tests,
                )?;
            }
            WaveChannelKind::BuilderBundle | WaveChannelKind::DryRun => {}
        }
        Ok(())
    }

    fn prepare_wave_for_dispatch(
        &self,
        candidate: &WaveCandidate,
        clock: &dyn RuntimeClock,
    ) -> Result<PreparedLiveWave, Box<WaveDisposition>> {
        let pre_sign_ms = clock.now_unix_ms();

        // 1. Pre-sign `< 1 µs` quote dependency freshness check (R-07/R-08/R-09)
        let pre_check = self.validate_quote_dependencies(&build_dep_check_request(candidate, pre_sign_ms));
        if !pre_check.valid {
            return Err(Box::new(self.make_disposition(
                candidate,
                candidate.cancel_gen,
                candidate.revision,
                WaveDispositionKind::RejectedStaleQuote,
                None,
                None,
                None,
                pre_check.reason,
                false,
            )));
        }

        // 2. Stage 6.5 fail-closed safety guards (envelope, bounded session, tipper, standing pos, circuit breaker)
        if !self.safety_config.broadcast_enabled || self.safety_config.dry_run {
            return Err(Box::new(self.make_disposition(
                candidate,
                candidate.cancel_gen,
                candidate.revision,
                WaveDispositionKind::RejectedSafetyGuard,
                None,
                None,
                None,
                Some(
                    "live channel refuses broadcast unless dry_run=false and broadcast_enabled=true"
                        .to_string(),
                ),
                false,
            )));
        }
        let safety_snapshot = lock_unpoisoned(&self.safety_state).clone();
        if let Err(err) = validate_live_submission_guards(
            &self.safety_config,
            &safety_snapshot,
            candidate,
            self.followup.as_deref(),
            pre_sign_ms,
        ) {
            return Err(Box::new(self.make_disposition(
                candidate,
                candidate.cancel_gen,
                candidate.revision,
                WaveDispositionKind::RejectedSafetyGuard,
                None,
                None,
                None,
                Some(err.to_string()),
                false,
            )));
        }

        // 3. Enforce private channel host allowlist BEFORE signing/dispatch
        if let Err(err) = self.validate_private_channel_endpoint() {
            return Err(Box::new(self.make_disposition(
                candidate,
                candidate.cancel_gen,
                candidate.revision,
                WaveDispositionKind::RejectedSafetyGuard,
                None,
                None,
                None,
                Some(err),
                false,
            )));
        }

        // 4. Require signer key & allocate/reuse nonce + monotonic revision/cancel_gen
        let Some(pk) = self.signer_private_key_hex.clone() else {
            return Err(Box::new(self.make_disposition(
                candidate,
                candidate.cancel_gen,
                candidate.revision,
                WaveDispositionKind::RejectedSafetyGuard,
                None,
                None,
                None,
                Some("live channel requires signer_private_key_hex".to_string()),
                false,
            )));
        };
        let signer_addr = match derive_signer_address(&pk) {
            Ok(a) => a,
            Err(err) => {
                return Err(Box::new(self.make_disposition(
                    candidate,
                    candidate.cancel_gen,
                    candidate.revision,
                    WaveDispositionKind::ChannelError,
                    None,
                    None,
                    None,
                    Some(scrub_secret(&err, Some(&pk))),
                    false,
                )));
            }
        };

        let (nonce, cancel_gen, revision) = {
            let mut st = lock_unpoisoned(&self.order_state);
            let nonce = st.allocate_nonce(signer_addr, candidate);
            let gen = st
                .current_cancel_gen(&candidate.logical_replacement_uuid)
                .max(candidate.cancel_gen);
            let rev = st.next_revision(candidate.revision);
            (nonce, gen, rev)
        };

        // 5. Real EIP-1559 fast_sign stamping `first_wave_ready_at_ms` strictly POST-SIGN
        let signed = match sign_candidate_with_fast_sign(
            self.safety_config.chain_id,
            &pk,
            candidate,
            nonce,
            clock,
        ) {
            Ok(s) => s,
            Err(err) => {
                return Err(Box::new(self.make_disposition(
                    candidate,
                    cancel_gen,
                    revision,
                    WaveDispositionKind::ChannelError,
                    None,
                    None,
                    None,
                    Some(scrub_secret(&err, Some(&pk))),
                    false,
                )));
            }
        };

        // 6. Post-sign `< 1 µs` quote dependency freshness re-check (R-07/R-08/R-09)
        let post_check = self.validate_quote_dependencies(&build_dep_check_request(
            candidate,
            signed.first_wave_ready_at_ms,
        ));
        if !post_check.valid {
            return Err(Box::new(self.make_disposition(
                candidate,
                cancel_gen,
                revision,
                WaveDispositionKind::RejectedStaleQuote,
                Some(signed.first_wave_ready_at_ms),
                Some(signed.tx_hash),
                None,
                post_check.reason,
                false,
            )));
        }

        // 7. Pre-send freshness & cancellation floor check immediately before HTTP wire dispatch!
        let pre_send_ms = clock.now_unix_ms();
        let pre_send_check =
            self.validate_quote_dependencies(&build_dep_check_request(candidate, pre_send_ms));
        if !pre_send_check.valid {
            return Err(Box::new(self.make_disposition(
                candidate,
                cancel_gen,
                revision,
                WaveDispositionKind::RejectedStaleQuote,
                Some(signed.first_wave_ready_at_ms),
                Some(signed.tx_hash),
                None,
                pre_send_check.reason,
                false,
            )));
        }
        if lock_unpoisoned(&self.order_state)
            .is_revision_cancelled(&candidate.logical_replacement_uuid, revision)
        {
            return Err(Box::new(self.make_disposition(
                candidate,
                cancel_gen,
                revision,
                WaveDispositionKind::RejectedStaleQuote,
                Some(signed.first_wave_ready_at_ms),
                Some(signed.tx_hash),
                None,
                Some("cancelled_before_wire_send".to_string()),
                false,
            )));
        }

        let wire_uuid = self.derive_wire_uuid(&candidate.logical_replacement_uuid, cancel_gen);
        Ok(PreparedLiveWave {
            signed,
            private_key_hex: pk,
            cancel_gen,
            revision,
            wire_uuid,
            submission_id: Self::next_submission_uuid(),
        })
    }

    fn build_channel_requests(
        &self,
        signed_raw_tx_hex: &str,
        target_block: u64,
        wire_uuid: &str,
        pk_hex: &str,
    ) -> Result<Vec<ChannelHttpRequest>, String> {
        match self.channel {
            WaveChannelKind::BuilderBundle => {
                let endpoints = self.effective_builder_endpoints();
                let victim_raw = lock_unpoisoned(&self.victim_raw_tx).clone();
                let mut reqs = Vec::with_capacity(endpoints.len());
                for ep in endpoints {
                    let body = if self.state_stream_atomic_mode && victim_raw.is_none() {
                        if ep.supports_replacement_uuid {
                            build_safe_state_stream_bundle_json_rpc(
                                signed_raw_tx_hex,
                                target_block,
                                Some(wire_uuid),
                            )?
                        } else {
                            build_safe_state_stream_bundle_json_rpc(
                                signed_raw_tx_hex,
                                target_block,
                                None,
                            )?
                        }
                    } else {
                        let txs = match victim_raw {
                            Some(ref v) => vec![v.clone(), signed_raw_tx_hex.to_string()],
                            None => vec![signed_raw_tx_hex.to_string()],
                        };
                        let block_hex = format!("0x{target_block:x}");
                        match shape_builder_bundle_json_rpc(
                            &txs,
                            &block_hex,
                            Some(wire_uuid),
                            None,
                            ep.supports_replacement_uuid,
                            ep.supports_reverting_tx_hashes,
                        )? {
                            Some(b) => b,
                            None => continue,
                        }
                    };
                    let flashbots_sig = if ep.auth_signer {
                        Some(fast_sign_flashbots_auth_header_value(pk_hex, &body)?)
                    } else {
                        None
                    };
                    reqs.push(ChannelHttpRequest {
                        endpoint_name: ep.name,
                        url: ep.url,
                        body,
                        expected_rpc_id: 1,
                        is_titan: ep.is_titan,
                        flashbots_signature: flashbots_sig,
                        api_key: None,
                    });
                }
                Ok(reqs)
            }
            WaveChannelKind::MevShare => {
                let victims = lock_unpoisoned(&self.victim_tx_hashes).clone();
                let body = encode_mev_share_send_bundle_json_rpc(
                    &victims,
                    signed_raw_tx_hex,
                    target_block,
                )?;
                let flashbots_sig = fast_sign_flashbots_auth_header_value(pk_hex, &body)?;
                Ok(vec![ChannelHttpRequest {
                    endpoint_name: "flashbots-mev-share".to_string(),
                    url: self.endpoint_url.clone(),
                    body,
                    expected_rpc_id: 1,
                    is_titan: false,
                    flashbots_signature: Some(flashbots_sig),
                    api_key: None,
                }])
            }
            WaveChannelKind::MevBlocker => {
                let rpc_id = self.next_rpc_id.fetch_add(1, Ordering::Relaxed);
                let body = match self.mev_blocker_wire_mode {
                    MevBlockerWireMode::SendRawTransaction => {
                        encode_mev_blocker_send_raw_tx_json_rpc(rpc_id, signed_raw_tx_hex)?
                    }
                    MevBlockerWireMode::SendBundle => {
                        let victims = lock_unpoisoned(&self.victim_tx_hashes).clone();
                        let mut txs = victims;
                        txs.push(signed_raw_tx_hex.to_string());
                        encode_mev_blocker_send_bundle_json_rpc(
                            rpc_id,
                            &txs,
                            target_block,
                            Some(wire_uuid),
                        )?
                    }
                };
                Ok(vec![ChannelHttpRequest {
                    endpoint_name: "mev-blocker".to_string(),
                    url: self.endpoint_url.clone(),
                    body,
                    expected_rpc_id: rpc_id as i64,
                    is_titan: false,
                    flashbots_signature: None,
                    api_key: self.api_key.clone(),
                }])
            }
            WaveChannelKind::Servo => {
                let rpc_id = self.next_rpc_id.fetch_add(1, Ordering::Relaxed);
                let victims = lock_unpoisoned(&self.victim_tx_hashes).clone();
                let body = encode_servo_send_bundle_json_rpc(
                    rpc_id,
                    &victims,
                    signed_raw_tx_hex,
                    target_block,
                    Some(wire_uuid),
                )?;
                Ok(vec![ChannelHttpRequest {
                    endpoint_name: "servo".to_string(),
                    url: self.endpoint_url.clone(),
                    body,
                    expected_rpc_id: rpc_id as i64,
                    is_titan: false,
                    flashbots_signature: None,
                    api_key: self.api_key.clone(),
                }])
            }
            WaveChannelKind::DryRun => {
                Err("LiveMultiChannelWaveSink cannot dispatch DryRun channel".to_string())
            }
        }
    }

    fn finalize_dispatch_outcomes(
        &self,
        candidate: &WaveCandidate,
        prep: &PreparedLiveWave,
        outcomes: &[EndpointDispatchOutcome],
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        let any_accepted = outcomes.iter().any(|o| o.accepted);
        let any_timed_out = outcomes.iter().any(|o| o.timed_out);
        let first_bundle_hash = outcomes
            .iter()
            .find_map(|o| o.bundle_hash.clone());
        let first_error = outcomes
            .iter()
            .find_map(|o| o.error.clone());

        if any_accepted {
            {
                let mut st = lock_unpoisoned(&self.order_state);
                st.record_confirmed_submission(
                    candidate,
                    prep.wire_uuid.clone(),
                    prep.cancel_gen,
                    prep.revision,
                    prep.signed.nonce,
                    prep.signed.tx_hash,
                    self.channel,
                );
                if any_timed_out {
                    // R-15: Preserve remote_order_unknown when another builder lane timed out!
                    st.record_remote_order_unknown(
                        candidate,
                        prep.wire_uuid.clone(),
                        prep.cancel_gen,
                        prep.revision,
                        prep.signed.nonce,
                        prep.signed.tx_hash,
                        self.channel,
                    );
                }
            }
            if let Some(ref f) = self.followup {
                let worst_gas = U256::from(candidate.gas_limit)
                    .saturating_mul(U256::from(candidate.max_fee_per_gas_wei));
                f.register_submission(TrackedSubmission {
                    tx_hash: prep.signed.tx_hash,
                    target_block: candidate.target_block,
                    logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                    channel: self.channel,
                    expected_net_profit_wei: candidate.net_profit_wei,
                    worst_gas_cost_wei: worst_gas,
                    submitted_at_ms: clock.now_unix_ms(),
                    settled: false,
                });
            }
            return self.make_disposition(
                candidate,
                prep.cancel_gen,
                prep.revision,
                WaveDispositionKind::Submitted,
                Some(prep.signed.first_wave_ready_at_ms),
                Some(prep.signed.tx_hash),
                Some(first_bundle_hash.unwrap_or_else(|| prep.submission_id.clone())),
                if any_timed_out {
                    Some("partial_endpoint_timeout_remote_order_unknown".to_string())
                } else {
                    None
                },
                any_timed_out,
            );
        }

        if any_timed_out {
            // R-15 CRITICAL INVARIANT:
            // HTTP/transport timeout after dispatch MUST set `remote_order_unknown = true`
            // and MUST NOT roll back `active_submitted` state!
            {
                let mut st = lock_unpoisoned(&self.order_state);
                st.record_remote_order_unknown(
                    candidate,
                    prep.wire_uuid.clone(),
                    prep.cancel_gen,
                    prep.revision,
                    prep.signed.nonce,
                    prep.signed.tx_hash,
                    self.channel,
                );
            }
            if let Some(ref f) = self.followup {
                let worst_gas = U256::from(candidate.gas_limit)
                    .saturating_mul(U256::from(candidate.max_fee_per_gas_wei));
                f.register_submission(TrackedSubmission {
                    tx_hash: prep.signed.tx_hash,
                    target_block: candidate.target_block,
                    logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                    channel: self.channel,
                    expected_net_profit_wei: candidate.net_profit_wei,
                    worst_gas_cost_wei: worst_gas,
                    submitted_at_ms: clock.now_unix_ms(),
                    settled: false,
                });
            }
            return self.make_disposition(
                candidate,
                prep.cancel_gen,
                prep.revision,
                WaveDispositionKind::RemoteOrderUnknown,
                Some(prep.signed.first_wave_ready_at_ms),
                Some(prep.signed.tx_hash),
                Some(prep.submission_id.clone()),
                first_error.or_else(|| Some("http_timeout_remote_order_unknown".to_string())),
                true,
            );
        }

        // Definite non-timeout rejection: `remote_order_unknown = false`; preserve any prior
        // confirmed active Wave 1 order untouched!
        self.make_disposition(
            candidate,
            prep.cancel_gen,
            prep.revision,
            WaveDispositionKind::ChannelError,
            Some(prep.signed.first_wave_ready_at_ms),
            Some(prep.signed.tx_hash),
            Some(prep.submission_id.clone()),
            first_error.or_else(|| Some("all_channel_endpoints_rejected".to_string())),
            false,
        )
    }

    #[expect(clippy::too_many_arguments, reason = "constructs WaveDisposition fields explicitly")]
    fn make_disposition(
        &self,
        candidate: &WaveCandidate,
        cancel_gen: u32,
        revision: u64,
        kind: WaveDispositionKind,
        first_wave_ready_at_ms: Option<u64>,
        signed_tx_hash: Option<B256>,
        submission_id: Option<String>,
        reason: Option<String>,
        remote_order_unknown: bool,
    ) -> WaveDisposition {
        WaveDisposition {
            stream_name: candidate.stream_name.clone(),
            connection_epoch: candidate.connection_epoch,
            seq: candidate.seq,
            target_block: candidate.target_block,
            logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
            cancel_gen,
            revision,
            wave_index: candidate.wave_index,
            channel: self.channel,
            kind,
            first_wave_ready_at_ms,
            signed_tx_hash,
            submission_id,
            reason,
            remote_order_unknown,
        }
    }

    /// Async wave submission entry point for native Tokio callers (zero thread blocking).
    pub async fn submit_wave_async(
        &self,
        candidate: &WaveCandidate,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        let prep = match self.prepare_wave_for_dispatch(candidate, clock) {
            Ok(p) => p,
            Err(disp) => return *disp,
        };
        let signed_raw_hex = format!("0x{}", hex::encode(&prep.signed.raw_tx));
        let reqs = match self.build_channel_requests(
            &signed_raw_hex,
            candidate.target_block,
            &prep.wire_uuid,
            &prep.private_key_hex,
        ) {
            Ok(r) => r,
            Err(err) => {
                return self.make_disposition(
                    candidate,
                    prep.cancel_gen,
                    prep.revision,
                    WaveDispositionKind::ChannelError,
                    Some(prep.signed.first_wave_ready_at_ms),
                    Some(prep.signed.tx_hash),
                    Some(prep.submission_id),
                    Some(scrub_secret(&err, Some(&prep.private_key_hex))),
                    false,
                );
            }
        };
        let outcomes = dispatch_http_requests(
            self.http_client.clone(),
            reqs,
            self.api_key.clone(),
            Some(prep.private_key_hex.clone()),
        )
        .await;
        self.finalize_dispatch_outcomes(candidate, &prep, &outcomes, clock)
    }

    /// Async Day-1 revocation / Wave 2 replacement entry point.
    pub async fn revoke_or_replace_async(
        &self,
        req: &RevokeOrReplaceRequest,
        _clock: &dyn RuntimeClock,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        self.validate_private_channel_endpoint()?;
        let pk = self
            .signer_private_key_hex
            .clone()
            .ok_or_else(|| "live revoke_or_replace requires signer_private_key_hex".to_string())?;

        // Wave 2 atomic replacement branch
        if let Some(ref repl) = req.replacement {
            let cur_gen = {
                let st = lock_unpoisoned(&self.order_state);
                st.current_cancel_gen(&req.logical_replacement_uuid)
                    .max(req.cancel_gen)
            };
            let wire_uuid = self.derive_wire_uuid(&req.logical_replacement_uuid, cur_gen);
            let raw_hex = format!("0x{}", hex::encode(&repl.raw_tx));
            let http_reqs =
                self.build_channel_requests(&raw_hex, req.target_block, &wire_uuid, &pk)?;
            let outcomes = dispatch_http_requests(
                self.http_client.clone(),
                http_reqs,
                self.api_key.clone(),
                Some(pk),
            )
            .await;
            let any_accepted = outcomes.iter().any(|o| o.accepted);
            let any_timed_out = outcomes.iter().any(|o| o.timed_out);
            if any_accepted || any_timed_out {
                lock_unpoisoned(&self.order_state).record_replacement_outcome(
                    crate::nonce::ReplacementOutcomeInput {
                        logical_replacement_uuid: &req.logical_replacement_uuid,
                        wire_replacement_uuid: wire_uuid,
                        target_block: req.target_block,
                        stream_name: &req.stream_name,
                        cancel_gen: cur_gen,
                        tx_hash: repl.tx_hash,
                        nonce: repl.nonce,
                        channel: self.channel,
                        remote_unknown: any_timed_out,
                    },
                );
                return Ok(if any_accepted {
                    RevokeOrReplaceOutcome::Replaced
                } else {
                    RevokeOrReplaceOutcome::RemoteOrderUnknown
                });
            }
            let err_msg = outcomes
                .iter()
                .find_map(|o| o.error.clone())
                .unwrap_or_else(|| "replacement rejected by channel".to_string());
            return Err(err_msg);
        }

        // Pure revocation branch (withdrawal / TTL / disconnect)
        let active_opt = lock_unpoisoned(&self.order_state)
            .active_order(&req.logical_replacement_uuid)
            .cloned();
        let Some(active) = active_opt else {
            // Still advance cancel_gen to fence late in-flight frames
            lock_unpoisoned(&self.order_state).mark_revoked(
                &req.logical_replacement_uuid,
                req.cancel_gen,
                false,
            );
            return Ok(RevokeOrReplaceOutcome::AlreadyFinalized);
        };

        let cancel_reqs = match self.channel {
            WaveChannelKind::BuilderBundle => {
                let body = encode_builder_cancel_json_rpc(&active.wire_replacement_uuid)?;
                let mut list = Vec::new();
                for ep in self.effective_builder_endpoints() {
                    if !ep.supports_cancel {
                        continue;
                    }
                    let flashbots_sig = if ep.auth_signer {
                        Some(fast_sign_flashbots_auth_header_value(&pk, &body)?)
                    } else {
                        None
                    };
                    list.push(ChannelHttpRequest {
                        endpoint_name: ep.name,
                        url: ep.url,
                        body: body.clone(),
                        expected_rpc_id: 1,
                        is_titan: false,
                        flashbots_signature: flashbots_sig,
                        api_key: None,
                    });
                }
                list
            }
            WaveChannelKind::MevBlocker => {
                let body = encode_builder_cancel_json_rpc(&active.wire_replacement_uuid)?;
                vec![ChannelHttpRequest {
                    endpoint_name: "mev-blocker".to_string(),
                    url: self.endpoint_url.clone(),
                    body,
                    expected_rpc_id: 1,
                    is_titan: false,
                    flashbots_signature: None,
                    api_key: self.api_key.clone(),
                }]
            }
            // MEV-Share & SERVO 2.0 do not support eth_cancelBundle; evict local tracking & bump cancel_gen.
            WaveChannelKind::MevShare | WaveChannelKind::Servo | WaveChannelKind::DryRun => {
                Vec::new()
            }
        };

        if cancel_reqs.is_empty() {
            lock_unpoisoned(&self.order_state).mark_revoked(
                &req.logical_replacement_uuid,
                req.cancel_gen,
                false,
            );
            return Ok(RevokeOrReplaceOutcome::Revoked);
        }

        let outcomes = dispatch_http_requests(
            self.http_client.clone(),
            cancel_reqs,
            self.api_key.clone(),
            Some(pk),
        )
        .await;
        let any_timed_out = outcomes.iter().any(|o| o.timed_out);
        lock_unpoisoned(&self.order_state).mark_revoked(
            &req.logical_replacement_uuid,
            req.cancel_gen,
            any_timed_out,
        );
        if any_timed_out {
            Ok(RevokeOrReplaceOutcome::RemoteOrderUnknown)
        } else {
            Ok(RevokeOrReplaceOutcome::Revoked)
        }
    }
}

impl WaveSink for LiveMultiChannelWaveSink {
    fn channel_kind(&self) -> WaveChannelKind {
        self.channel
    }

    fn validate_quote_dependencies(
        &self,
        req: &QuoteDependencyCheckRequest,
    ) -> QuoteDependencyCheckResult {
        self.quote_validator.validate(req)
    }

    fn sign_wave(
        &self,
        candidate: &WaveCandidate,
        clock: &dyn RuntimeClock,
    ) -> Result<SignedWavePayload, String> {
        let pk = self
            .signer_private_key_hex
            .as_deref()
            .ok_or_else(|| "live sign_wave requires signer_private_key_hex".to_string())?;
        sign_candidate_with_fast_sign(self.safety_config.chain_id, pk, candidate, candidate.nonce, clock)
    }

    fn submit_wave(&self, candidate: &WaveCandidate, clock: &dyn RuntimeClock) -> WaveDisposition {
        let prep = match self.prepare_wave_for_dispatch(candidate, clock) {
            Ok(p) => p,
            Err(disp) => return *disp,
        };
        let signed_raw_hex = format!("0x{}", hex::encode(&prep.signed.raw_tx));
        let reqs = match self.build_channel_requests(
            &signed_raw_hex,
            candidate.target_block,
            &prep.wire_uuid,
            &prep.private_key_hex,
        ) {
            Ok(r) => r,
            Err(err) => {
                return self.make_disposition(
                    candidate,
                    prep.cancel_gen,
                    prep.revision,
                    WaveDispositionKind::ChannelError,
                    Some(prep.signed.first_wave_ready_at_ms),
                    Some(prep.signed.tx_hash),
                    Some(prep.submission_id),
                    Some(scrub_secret(&err, Some(&prep.private_key_hex))),
                    false,
                );
            }
        };

        let client = self.http_client.clone();
        let api_key = self.api_key.clone();
        let pk_for_scrub = Some(prep.private_key_hex.clone());
        let outcomes = match run_on_submitter_io(async move {
            dispatch_http_requests(client, reqs, api_key, pk_for_scrub).await
        }) {
            Ok(o) => o,
            Err(err) => {
                return self.make_disposition(
                    candidate,
                    prep.cancel_gen,
                    prep.revision,
                    WaveDispositionKind::ChannelError,
                    Some(prep.signed.first_wave_ready_at_ms),
                    Some(prep.signed.tx_hash),
                    Some(prep.submission_id),
                    Some(err),
                    false,
                );
            }
        };
        self.finalize_dispatch_outcomes(candidate, &prep, &outcomes, clock)
    }

    fn revoke_or_replace(
        &self,
        req: &RevokeOrReplaceRequest,
        _clock: &dyn RuntimeClock,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        self.validate_private_channel_endpoint()?;
        let pk = self
            .signer_private_key_hex
            .clone()
            .ok_or_else(|| "live revoke_or_replace requires signer_private_key_hex".to_string())?;

        if let Some(ref repl) = req.replacement {
            let cur_gen = {
                let st = lock_unpoisoned(&self.order_state);
                st.current_cancel_gen(&req.logical_replacement_uuid)
                    .max(req.cancel_gen)
            };
            let wire_uuid = self.derive_wire_uuid(&req.logical_replacement_uuid, cur_gen);
            let raw_hex = format!("0x{}", hex::encode(&repl.raw_tx));
            let http_reqs =
                self.build_channel_requests(&raw_hex, req.target_block, &wire_uuid, &pk)?;
            let client = self.http_client.clone();
            let api_key = self.api_key.clone();
            let outcomes = run_on_submitter_io(async move {
                dispatch_http_requests(client, http_reqs, api_key, Some(pk)).await
            })?;
            let any_accepted = outcomes.iter().any(|o| o.accepted);
            let any_timed_out = outcomes.iter().any(|o| o.timed_out);
            if any_accepted || any_timed_out {
                lock_unpoisoned(&self.order_state).record_replacement_outcome(
                    crate::nonce::ReplacementOutcomeInput {
                        logical_replacement_uuid: &req.logical_replacement_uuid,
                        wire_replacement_uuid: wire_uuid,
                        target_block: req.target_block,
                        stream_name: &req.stream_name,
                        cancel_gen: cur_gen,
                        tx_hash: repl.tx_hash,
                        nonce: repl.nonce,
                        channel: self.channel,
                        remote_unknown: any_timed_out,
                    },
                );
                return Ok(if any_accepted {
                    RevokeOrReplaceOutcome::Replaced
                } else {
                    RevokeOrReplaceOutcome::RemoteOrderUnknown
                });
            }
            let err_msg = outcomes
                .iter()
                .find_map(|o| o.error.clone())
                .unwrap_or_else(|| "replacement rejected by channel".to_string());
            return Err(err_msg);
        }

        let active_opt = lock_unpoisoned(&self.order_state)
            .active_order(&req.logical_replacement_uuid)
            .cloned();
        let Some(active) = active_opt else {
            lock_unpoisoned(&self.order_state).mark_revoked(
                &req.logical_replacement_uuid,
                req.cancel_gen,
                false,
            );
            return Ok(RevokeOrReplaceOutcome::AlreadyFinalized);
        };

        let cancel_reqs = match self.channel {
            WaveChannelKind::BuilderBundle => {
                let body = encode_builder_cancel_json_rpc(&active.wire_replacement_uuid)?;
                let mut list = Vec::new();
                for ep in self.effective_builder_endpoints() {
                    if !ep.supports_cancel {
                        continue;
                    }
                    let flashbots_sig = if ep.auth_signer {
                        Some(fast_sign_flashbots_auth_header_value(&pk, &body)?)
                    } else {
                        None
                    };
                    list.push(ChannelHttpRequest {
                        endpoint_name: ep.name,
                        url: ep.url,
                        body: body.clone(),
                        expected_rpc_id: 1,
                        is_titan: false,
                        flashbots_signature: flashbots_sig,
                        api_key: None,
                    });
                }
                list
            }
            WaveChannelKind::MevBlocker => {
                let body = encode_builder_cancel_json_rpc(&active.wire_replacement_uuid)?;
                vec![ChannelHttpRequest {
                    endpoint_name: "mev-blocker".to_string(),
                    url: self.endpoint_url.clone(),
                    body,
                    expected_rpc_id: 1,
                    is_titan: false,
                    flashbots_signature: None,
                    api_key: self.api_key.clone(),
                }]
            }
            WaveChannelKind::MevShare | WaveChannelKind::Servo | WaveChannelKind::DryRun => {
                Vec::new()
            }
        };

        if cancel_reqs.is_empty() {
            lock_unpoisoned(&self.order_state).mark_revoked(
                &req.logical_replacement_uuid,
                req.cancel_gen,
                false,
            );
            return Ok(RevokeOrReplaceOutcome::Revoked);
        }

        let client = self.http_client.clone();
        let api_key = self.api_key.clone();
        let outcomes = run_on_submitter_io(async move {
            dispatch_http_requests(client, cancel_reqs, api_key, Some(pk)).await
        })?;
        let any_timed_out = outcomes.iter().any(|o| o.timed_out);
        lock_unpoisoned(&self.order_state).mark_revoked(
            &req.logical_replacement_uuid,
            req.cancel_gen,
            any_timed_out,
        );
        if any_timed_out {
            Ok(RevokeOrReplaceOutcome::RemoteOrderUnknown)
        } else {
            Ok(RevokeOrReplaceOutcome::Revoked)
        }
    }
}

struct PreparedLiveWave {
    signed: SignedWavePayload,
    private_key_hex: String,
    cancel_gen: u32,
    revision: u64,
    wire_uuid: String,
    submission_id: String,
}

struct ChannelHttpRequest {
    endpoint_name: String,
    url: String,
    body: String,
    expected_rpc_id: i64,
    is_titan: bool,
    flashbots_signature: Option<String>,
    api_key: Option<String>,
}

async fn dispatch_single_http_request(
    client: reqwest::Client,
    req: ChannelHttpRequest,
    api_key_secret: Option<String>,
    pk_secret: Option<String>,
) -> EndpointDispatchOutcome {
    let mut builder = client
        .post(&req.url)
        .header(reqwest::header::CONTENT_TYPE, "application/json");
    if let Some(ref sig) = req.flashbots_signature {
        builder = builder.header("X-Flashbots-Signature", sig);
    }
    if let Some(ref key) = req.api_key {
        builder = builder.header("X-API-Key", key);
    }
    let send_res = builder.body(req.body).send().await;
    match send_res {
        Ok(resp) => {
            let status = resp.status();
            let ok = status.is_success();
            let status_code = status.as_u16();
            match resp.text().await {
                Ok(body_text) => {
                    let classified = classify_submission_receipt(
                        req.is_titan,
                        ok,
                        status_code,
                        &body_text,
                        req.expected_rpc_id,
                    );
                    EndpointDispatchOutcome {
                        endpoint_name: req.endpoint_name,
                        accepted: classified.accepted,
                        timed_out: false,
                        bundle_hash: classified.bundle_hash,
                        error: classified.error.map(|e| {
                            let s1 = scrub_secret(&e, api_key_secret.as_deref());
                            scrub_secret(&s1, pk_secret.as_deref())
                        }),
                    }
                }
                Err(err) => {
                    let timed_out = err.is_timeout();
                    let clean = scrub_secret(
                        &scrub_secret(&err.to_string(), api_key_secret.as_deref()),
                        pk_secret.as_deref(),
                    );
                    EndpointDispatchOutcome {
                        endpoint_name: req.endpoint_name,
                        accepted: false,
                        timed_out,
                        bundle_hash: None,
                        error: Some(clean),
                    }
                }
            }
        }
        Err(err) => {
            let timed_out = err.is_timeout();
            let clean = scrub_secret(
                &scrub_secret(&err.to_string(), api_key_secret.as_deref()),
                pk_secret.as_deref(),
            );
            EndpointDispatchOutcome {
                endpoint_name: req.endpoint_name,
                accepted: false,
                timed_out,
                bundle_hash: None,
                error: Some(clean),
            }
        }
    }
}

async fn dispatch_http_requests(
    client: reqwest::Client,
    reqs: Vec<ChannelHttpRequest>,
    api_key_secret: Option<String>,
    pk_secret: Option<String>,
) -> Vec<EndpointDispatchOutcome> {
    if reqs.len() <= 1 {
        let mut out = Vec::with_capacity(reqs.len());
        for r in reqs {
            out.push(
                dispatch_single_http_request(
                    client.clone(),
                    r,
                    api_key_secret.clone(),
                    pk_secret.clone(),
                )
                .await,
            );
        }
        return out;
    }
    let mut set = tokio::task::JoinSet::new();
    for r in reqs {
        let c = client.clone();
        let ak = api_key_secret.clone();
        let pk = pk_secret.clone();
        set.spawn(async move { dispatch_single_http_request(c, r, ak, pk).await });
    }
    let mut outcomes = Vec::new();
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok(outcome) => outcomes.push(outcome),
            Err(join_err) => outcomes.push(EndpointDispatchOutcome {
                endpoint_name: "unknown".to_string(),
                accepted: false,
                timed_out: false,
                bundle_hash: None,
                error: Some(format!("dispatch task join error: {join_err}")),
            }),
        }
    }
    outcomes
}
