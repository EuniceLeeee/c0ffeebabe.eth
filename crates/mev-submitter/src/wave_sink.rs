//! Complete 4-channel `LiveMultiChannelWaveSink` (`BuilderBundle | MevShare | MevBlocker | Servo`)
//! and `DryRunWaveSink`, with pluggable `< 1 µs` `QuoteDependencyValidator`, real `fast_sign`
//! post-sign timestamping, Stage 6.5 fail-closed safety guards + atomic spend reservation (`P0-12`),
//! single-authority `NonceManager` (`P0-13`), multi-channel `SubmissionContext` routing (`P0-14`),
//! non-blocking `mev-submitter-io` dispatch (`P1-03`), Day-1 `revoke_or_replace()`, and strict
//! post-send `RemoteOrderUnknown` classification (`P1-05` / `R-15`) (`#![forbid(unsafe_code)]`).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`, 0 `SystemTime::now()`, 0 runtime `.unwrap()`/`.expect()`.
//! - Pure-Rust HTTP/TLS via `reqwest` + `rustls (ring)` (ZERO `openssl`).
//! - Pre-sign, post-sign, and pre-send quote freshness validation via pluggable `< 1 µs`
//!   [`QuoteDependencyValidator`] (R-07/R-08/R-09).
//! - Real `fast_sign` EIP-1559 signing stamping `first_wave_ready_at_ms` strictly POST-SIGN
//!   using the injected `RuntimeClock` (even in `DryRunWaveSink`!).
//! - Dedicated internal Tokio I/O runtime executor (`mev-submitter-io`) with bounded non-blocking
//!   dispatch so HTTP network latency NEVER stalls `SearcherCore` head/cancel processing (`P1-03`, `R-26`).
//! - `P1-05` / `R-15` `remoteOrderUnknown`: ALL post-send ambiguous errors (timeout, body read
//!   error, connection reset after request sent, partial read, HTTP 5xx, HTTP 408, unconfirmed 2xx)
//!   ALWAYS classify as `WaveDispositionKind::RemoteOrderUnknown` preserving active order, nonce,
//!   followup tracking, and committed budget reservation!

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use alloy_primitives::{Address, B256, U256};
use mev_contracts::{
    CheckpointAuditEmitter, CheckpointRecordV1, CheckpointSource, LiveSafetyConfig,
    QuoteDependencyCheckRequest, QuoteDependencyCheckResult, RevokeOrReplaceOutcome,
    RevokeOrReplaceRequest, RuntimeClock, SignedWavePayload, SubmissionContext, WaveCandidate,
    WaveChannelKind, WaveDisposition, WaveDispositionKind, WaveSink,
};
use tokio::sync::{Notify, Semaphore};

use crate::fast_sign::{
    derive_signer_address, fast_sign_eip1559_tx_impl, fast_sign_eip1559_tx_typed,
    fast_sign_flashbots_auth_header_cached, CachedSigner, FastSignEip1559Input,
};
use crate::fees_core::{effective_max_fee_for_span, BRIBE_WALLET_RESERVE_WEI};
use crate::followup::{SubmissionFollowup, TrackedSubmission};
use crate::nonce::{ActiveSubmittedOrder, SubmitterOrderState};
use crate::safety::{
    validate_live_envelope, validate_live_submission_guards, LiveSafetyRuntimeState,
    NonceSpendSlotKey, SessionSpendBudget, SpendReservationGuard,
};
use crate::wire_core::{
    assert_channel_endpoint_allowed, build_safe_state_stream_bundle_json_rpc,
    build_safe_state_stream_bundle_json_rpc_with_seq, clamp_ofa_target_block_span,
    classify_http_response_ambiguity, classify_submission_receipt,
    default_mev_share_privacy_builders, default_mev_share_stream_builder_map,
    encode_builder_cancel_json_rpc, encode_builder_cancel_json_rpc_with_id,
    encode_builder_wire_replacement_uuid, encode_mev_blocker_send_bundle_json_rpc,
    encode_mev_blocker_send_raw_tx_json_rpc,
    encode_mev_share_send_bundle_json_rpc_with_privacy_and_span,
    encode_mev_share_wire_replacement_uuid, encode_servo_send_bundle_json_rpc,
    encode_servo_wire_replacement_uuid, format_http_error_with_body_snippet,
    resolve_mev_share_privacy_builders, shape_builder_bundle_json_rpc_with_seq,
    HttpResponseAmbiguityKind, PrivateChannelEndpointKind,
};

/// Default per-request HTTP timeout for live channel calls (milliseconds).
pub const DEFAULT_LIVE_HTTP_TIMEOUT_MS: u64 = 5_000;

/// Default PropAMM / State-Stream per-request HTTP timeout (milliseconds, matching `builder-bundle-channel.ts`).
pub const DEFAULT_STATE_STREAM_HTTP_TIMEOUT_MS: u64 = 350;

/// Default bounded in-flight capacity for non-blocking `mev-submitter-io` wave dispatch (`P1-03`).
pub const DEFAULT_ASYNC_DISPATCH_CAPACITY: usize = 64;

/// Structured error returned by [`MevBlockerBundleTransport`] preserving R-15 / P1-05 separation
/// between definite pre-send errors and post-send unknown errors.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MevBlockerTransportError {
    pub message: String,
    pub timed_out: bool,
    pub post_send_unknown: bool,
}

impl MevBlockerTransportError {
    pub fn pre_send(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            timed_out: false,
            post_send_unknown: false,
        }
    }

    pub fn timeout(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            timed_out: true,
            post_send_unknown: true,
        }
    }

    pub fn post_send_unknown(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            timed_out: false,
            post_send_unknown: true,
        }
    }
}

/// Async bidirectional transport for `WaveChannelKind::MevBlocker` JSON-RPC bundle operations
/// (`eth_sendBundle` & `eth_cancelBundle`) over the authenticated MEV-Blocker WSS stream (`R1-P0-1`).
pub trait MevBlockerBundleTransport: Send + Sync {
    fn send_json_rpc<'a>(
        &'a self,
        rpc_id: u64,
        payload_json: String,
        timeout: Duration,
    ) -> mev_contracts::BoxFuture<'a, Result<String, MevBlockerTransportError>>;
}

type AsyncFinalizeHook = Arc<dyn Fn() + Send + Sync>;
type ReceiptLogger = Arc<dyn Fn(&str) + Send + Sync>;

/// Tracks spawned in-flight HTTP dispatch tasks on `mev-submitter-io` so shutdown can drain
/// cleanly with zero lost-wakeup races.
struct InFlightHttpTracker {
    count: Mutex<usize>,
    cvar: Condvar,
}

impl InFlightHttpTracker {
    fn new() -> Self {
        Self {
            count: Mutex::new(0),
            cvar: Condvar::new(),
        }
    }

    fn enter(self: &Arc<Self>) -> InFlightHttpGuard {
        let mut g = lock_unpoisoned(&self.count);
        *g = g.saturating_add(1);
        drop(g);
        InFlightHttpGuard {
            tracker: Arc::clone(self),
        }
    }

    fn count(&self) -> usize {
        *lock_unpoisoned(&self.count)
    }

    fn drain(&self, timeout: Duration) -> bool {
        let g = lock_unpoisoned(&self.count);
        if *g == 0 {
            return true;
        }
        let (guard, _) = self
            .cvar
            .wait_timeout_while(g, timeout, |c| *c > 0)
            .unwrap_or_else(|e| e.into_inner());
        *guard == 0
    }
}

struct InFlightHttpGuard {
    tracker: Arc<InFlightHttpTracker>,
}

impl Drop for InFlightHttpGuard {
    fn drop(&mut self) {
        let mut g = lock_unpoisoned(&self.tracker.count);
        *g = g.saturating_sub(1);
        let drained = *g == 0;
        drop(g);
        if drained {
            self.tracker.cvar.notify_all();
        }
    }
}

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

// ─── Non-Blocking Submission Dispatch Handle (P1-03) ────────────────────────────

struct PendingSubmissionSlot {
    result: Mutex<Option<Result<WaveDisposition, String>>>,
    cvar: Condvar,
    notify: Notify,
}

impl PendingSubmissionSlot {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            result: Mutex::new(None),
            cvar: Condvar::new(),
            notify: Notify::new(),
        })
    }

    fn complete(&self, value: Result<WaveDisposition, String>) {
        let mut g = lock_unpoisoned(&self.result);
        *g = Some(value);
        drop(g);
        self.cvar.notify_all();
        self.notify.notify_waiters();
    }
}

/// Handle returned immediately (zero HTTP blocking) by
/// [`LiveMultiChannelWaveSink::submit_wave_nonblocking`] /
/// [`LiveMultiChannelWaveSink::submit_wave_with_context_nonblocking`] (`P1-03`).
///
/// Supports non-blocking polling (`try_take`), async `.await` (`await_disposition`), and
/// deterministic sync waiting (`wait` / `wait_timeout`) for unit tests without risking nested
/// Tokio `block_on` panics.
pub struct PendingWaveSubmission {
    slot: Arc<PendingSubmissionSlot>,
}

impl PendingWaveSubmission {
    /// Non-blocking check returning `Some(result)` once the background `mev-submitter-io`
    /// submission finishes.
    pub fn try_take(&self) -> Option<Result<WaveDisposition, String>> {
        lock_unpoisoned(&self.slot.result).clone()
    }

    /// Returns `true` if the background submission has completed.
    pub fn is_ready(&self) -> bool {
        lock_unpoisoned(&self.slot.result).is_some()
    }

    /// Deterministic sync wait for tests and synchronous callers.
    pub fn wait(self) -> Result<WaveDisposition, String> {
        let mut g = lock_unpoisoned(&self.slot.result);
        loop {
            if let Some(ref res) = *g {
                return res.clone();
            }
            g = self
                .slot
                .cvar
                .wait(g)
                .unwrap_or_else(|e| e.into_inner());
        }
    }

    /// Deterministic bounded sync wait for tests and synchronous callers.
    pub fn wait_timeout(self, timeout: Duration) -> Result<WaveDisposition, String> {
        let mut g = lock_unpoisoned(&self.slot.result);
        if let Some(ref res) = *g {
            return res.clone();
        }
        let (guard, _) = self
            .slot
            .cvar
            .wait_timeout_while(g, timeout, |opt| opt.is_none())
            .unwrap_or_else(|e| e.into_inner());
        g = guard;
        match *g {
            Some(ref res) => res.clone(),
            None => Err("pending wave submission wait timed out".to_string()),
        }
    }

    /// Async await for Tokio callers (`SearcherCore` / async harnesses).
    pub async fn await_disposition(self) -> Result<WaveDisposition, String> {
        loop {
            let notified = self.slot.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(res) = lock_unpoisoned(&self.slot.result).clone() {
                return res;
            }
            notified.await;
        }
    }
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
fn build_dep_check_request(
    candidate: &WaveCandidate,
    ctx: &SubmissionContext,
    now_ms: u64,
) -> QuoteDependencyCheckRequest {
    let dep_stream_name = ctx
        .overlay_builder_stream
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&candidate.stream_name);
    QuoteDependencyCheckRequest {
        stream_name: dep_stream_name.to_string(),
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

fn sign_candidate_with_cached_signer(
    chain_id: u64,
    signer: &CachedSigner,
    candidate: &WaveCandidate,
    nonce: u64,
    max_fee_per_gas_wei: u128,
    clock: &dyn RuntimeClock,
) -> Result<SignedWavePayload, String> {
    let signed = fast_sign_eip1559_tx_typed(
        signer,
        chain_id,
        nonce,
        U256::from(candidate.max_priority_fee_per_gas_wei),
        U256::from(max_fee_per_gas_wei),
        candidate.gas_limit,
        Some(candidate.executor_address),
        U256::ZERO,
        &candidate.calldata,
        &[],
    )?;
    // Honest post-sign timestamping: stamped strictly AFTER fast_sign completes.
    let post_sign_ms = clock.now_unix_ms();
    Ok(SignedWavePayload {
        raw_tx: signed.raw_tx.into(),
        tx_hash: signed.tx_hash,
        nonce,
        signed_at_ms: post_sign_ms,
        first_wave_ready_at_ms: post_sign_ms,
    })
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
    let bare = sec
        .strip_prefix("0x")
        .or_else(|| sec.strip_prefix("0X"))
        .unwrap_or(sec);
    let mut out = text.replace(sec, "[REDACTED]");
    if bare.len() >= 8 {
        out = out.replace(bare, "[REDACTED]");
    }
    out
}

fn scrub_secrets(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_string();
    for s in secrets {
        out = scrub_secret(&out, Some(s.as_str()));
    }
    out
}

// ─── DryRunWaveSink ─────────────────────────────────────────────────────────────

/// Deterministic dry-run `WaveSink` used by `replay`, `accept`, and `live --dry-run`.
///
/// Runs pre-sign & post-sign pluggable `< 1 µs` quote dependency validation, Stage 6.5 safety
/// guards, authoritative `NonceManager` allocation (`P0-13`), real `fast_sign_eip1559` EIP-1559
/// signing (stamping `first_wave_ready_at_ms` strictly POST-SIGN), never broadcasts to the
/// network, and records revocations / replacements with full `cancel_gen` & active-order accounting.
pub struct DryRunWaveSink {
    pub chain_id: u64,
    pub dry_run_private_key_hex: String,
    cached_signer: Option<Arc<CachedSigner>>,
    pub safety_config: LiveSafetyConfig,
    quote_validator: Arc<dyn QuoteDependencyValidator>,
    safety_state: Mutex<LiveSafetyRuntimeState>,
    followup: Option<Arc<SubmissionFollowup>>,
    order_state: Mutex<SubmitterOrderState>,
    revocations: Mutex<Vec<RevokeOrReplaceRequest>>,
    last_submission_context: Mutex<Option<SubmissionContext>>,
    submission_contexts: Mutex<BTreeMap<String, SubmissionContext>>,
    checkpoint_emitter: Option<Arc<dyn CheckpointAuditEmitter>>,
}

impl DryRunWaveSink {
    pub fn new(
        chain_id: u64,
        dry_run_private_key_hex: impl Into<String>,
        safety_config: LiveSafetyConfig,
    ) -> Self {
        let initial_state = LiveSafetyRuntimeState::for_dry_run(&safety_config);
        let pk_hex = dry_run_private_key_hex.into();
        let cached_signer = CachedSigner::from_private_key_hex(&pk_hex)
            .ok()
            .map(Arc::new);
        Self {
            chain_id,
            dry_run_private_key_hex: pk_hex,
            cached_signer,
            safety_config,
            quote_validator: Arc::new(TimeBoundsQuoteValidator),
            safety_state: Mutex::new(initial_state),
            followup: None,
            order_state: Mutex::new(SubmitterOrderState::new()),
            revocations: Mutex::new(Vec::new()),
            last_submission_context: Mutex::new(None),
            submission_contexts: Mutex::new(BTreeMap::new()),
            checkpoint_emitter: None,
        }
    }

    /// Attaches an optional non-blocking [`CheckpointAuditEmitter`] (`CP-5` submit/cancel receipts).
    pub fn with_checkpoint_emitter(
        mut self,
        emitter: Arc<dyn CheckpointAuditEmitter>,
    ) -> Self {
        self.checkpoint_emitter = Some(emitter);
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

    pub fn active_order(&self, logical_replacement_uuid: &str) -> Option<ActiveSubmittedOrder> {
        lock_unpoisoned(&self.order_state)
            .active_order(logical_replacement_uuid)
            .cloned()
    }

    /// Returns the most recent [`SubmissionContext`] passed to [`Self::submit_wave_with_context`] (`P0-6`).
    pub fn last_submission_context(&self) -> Option<SubmissionContext> {
        lock_unpoisoned(&self.last_submission_context).clone()
    }

    /// Returns the stored [`SubmissionContext`] for `logical_replacement_uuid`, if recorded (`P0-6`).
    pub fn stored_submission_context(
        &self,
        logical_replacement_uuid: &str,
    ) -> Option<SubmissionContext> {
        lock_unpoisoned(&self.submission_contexts)
            .get(logical_replacement_uuid)
            .cloned()
    }

    fn dry_run_signer_address(&self) -> Address {
        if let Some(ref signer) = self.cached_signer {
            return signer.address();
        }
        derive_signer_address(&self.dry_run_private_key_hex)
            .unwrap_or(self.safety_config.owner_address)
    }

    fn sign_dry_run_candidate(
        &self,
        candidate: &WaveCandidate,
        nonce: u64,
        clock: &dyn RuntimeClock,
    ) -> Result<SignedWavePayload, String> {
        if let Some(ref signer) = self.cached_signer {
            sign_candidate_with_cached_signer(
                self.chain_id,
                signer,
                candidate,
                nonce,
                candidate.max_fee_per_gas_wei,
                clock,
            )
        } else {
            sign_candidate_with_fast_sign(
                self.chain_id,
                &self.dry_run_private_key_hex,
                candidate,
                nonce,
                clock,
            )
        }
    }

    /// Synchronizes on-chain pending nonce baseline into dry-run `NonceManager` (`P0-13`).
    pub fn sync_onchain_nonce(&self, onchain_pending_nonce: u64) -> Result<(), String> {
        let signer = self.dry_run_signer_address();
        lock_unpoisoned(&self.order_state).sync_onchain_nonce(signer, onchain_pending_nonce);
        Ok(())
    }

    /// Allocates or reuses the authoritative nonce for `candidate` (`P0-13`).
    pub fn allocate_nonce_for_candidate(&self, candidate: &WaveCandidate) -> Result<u64, String> {
        let signer = self.dry_run_signer_address();
        lock_unpoisoned(&self.order_state).try_allocate_nonce(signer, candidate, false)
    }

    /// Marks `nonce` confirmed on-chain in the dry-run `NonceManager` (`P0-13`).
    pub fn on_tx_confirmed(&self, nonce: u64) {
        let signer = self.dry_run_signer_address();
        lock_unpoisoned(&self.order_state).on_tx_confirmed(signer, nonce);
    }

    /// Marks `nonce` definitively dropped in the dry-run `NonceManager` (`P0-13`).
    pub fn on_tx_dropped(&self, nonce: u64) {
        let signer = self.dry_run_signer_address();
        lock_unpoisoned(&self.order_state).on_tx_dropped(signer, nonce);
    }

    /// Explicit dry-run submission path preserving [`SubmissionContext`] (`P0-6`).
    pub fn submit_wave_with_context(
        &self,
        candidate: &WaveCandidate,
        ctx: &SubmissionContext,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        *lock_unpoisoned(&self.last_submission_context) = Some(ctx.clone());

        let pre_sign_ms = clock.now_unix_ms();
        let pre_check =
            self.validate_quote_dependencies(&build_dep_check_request(candidate, ctx, pre_sign_ms));
        if !pre_check.valid {
            let disp = WaveDisposition {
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
            emit_cp5_disposition_checkpoint(
                self.checkpoint_emitter.as_deref(),
                candidate,
                ctx,
                &disp,
                pre_sign_ms,
                None,
                Some(planned_target_builders_for_dry_run(candidate, ctx)),
                None,
            );
            return disp;
        }

        let safety_snapshot = lock_unpoisoned(&self.safety_state).clone();
        if let Err(err) = validate_live_submission_guards(
            &self.safety_config,
            &safety_snapshot,
            candidate,
            self.followup.as_deref(),
            pre_sign_ms,
        ) {
            let disp = WaveDisposition {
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
            emit_cp5_disposition_checkpoint(
                self.checkpoint_emitter.as_deref(),
                candidate,
                ctx,
                &disp,
                pre_sign_ms,
                None,
                Some(planned_target_builders_for_dry_run(candidate, ctx)),
                None,
            );
            return disp;
        }

        // P0-13: Allocate/reuse nonce through DryRunWaveSink's internal NonceManager!
        let signer = self.dry_run_signer_address();
        let nonce = match lock_unpoisoned(&self.order_state)
            .try_allocate_nonce(signer, candidate, false)
        {
            Ok(n) => n,
            Err(err) => {
                let disp = WaveDisposition {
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
                    reason: Some(err),
                    remote_order_unknown: false,
                };
                emit_cp5_disposition_checkpoint(
                    self.checkpoint_emitter.as_deref(),
                    candidate,
                    ctx,
                    &disp,
                    pre_sign_ms,
                    None,
                    Some(planned_target_builders_for_dry_run(candidate, ctx)),
                    None,
                );
                return disp;
            }
        };

        let signed = match self.sign_dry_run_candidate(candidate, nonce, clock) {
            Ok(s) => s,
            Err(err) => {
                lock_unpoisoned(&self.order_state).on_order_tx_dropped(
                    signer,
                    candidate.target_block,
                    &candidate.logical_replacement_uuid,
                    nonce,
                );
                let disp = WaveDisposition {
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
                emit_cp5_disposition_checkpoint(
                    self.checkpoint_emitter.as_deref(),
                    candidate,
                    ctx,
                    &disp,
                    clock.now_unix_ms(),
                    Some(nonce),
                    Some(planned_target_builders_for_dry_run(candidate, ctx)),
                    None,
                );
                return disp;
            }
        };

        // Post-sign freshness re-check (R-07/R-08/R-09)
        let post_check = self.validate_quote_dependencies(&build_dep_check_request(
            candidate,
            ctx,
            signed.first_wave_ready_at_ms,
        ));
        if !post_check.valid {
            lock_unpoisoned(&self.order_state).on_order_tx_dropped(
                signer,
                candidate.target_block,
                &candidate.logical_replacement_uuid,
                nonce,
            );
            let disp = WaveDisposition {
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
            emit_cp5_disposition_checkpoint(
                self.checkpoint_emitter.as_deref(),
                candidate,
                ctx,
                &disp,
                signed.first_wave_ready_at_ms,
                Some(signed.nonce),
                Some(planned_target_builders_for_dry_run(candidate, ctx)),
                None,
            );
            return disp;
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

        {
            let mut ctxs = lock_unpoisoned(&self.submission_contexts);
            if ctxs.len() >= 4_096 && !ctxs.contains_key(&candidate.logical_replacement_uuid) {
                let _ = ctxs.pop_first();
            }
            ctxs.insert(candidate.logical_replacement_uuid.clone(), ctx.clone());
        }

        let disp = WaveDisposition {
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
        };
        emit_cp5_disposition_checkpoint(
            self.checkpoint_emitter.as_deref(),
            candidate,
            ctx,
            &disp,
            signed.first_wave_ready_at_ms,
            Some(signed.nonce),
            Some(planned_target_builders_for_dry_run(candidate, ctx)),
            Some(eff_rev),
        );
        disp
    }
}

/// Derives the planned logical target builders for `DryRunWaveSink` `CP-5` checkpoints from
/// `ctx.target_channels` (deduped, preserving order) so offline dry-run replay audits evaluate
/// against real target builders instead of a hardcoded `"dry-run"` placeholder.
pub fn planned_target_builders_for_dry_run(
    candidate: &WaveCandidate,
    ctx: &SubmissionContext,
) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push_unique = |label: &str| {
        if !out.iter().any(|existing| existing == label) {
            out.push(label.to_string());
        }
    };
    let is_bombora = candidate
        .stream_name
        .to_ascii_lowercase()
        .contains("bombora")
        || ctx
            .overlay_builder_stream
            .as_deref()
            .is_some_and(|s| s.to_ascii_lowercase().contains("bombora"));
    for &ch in &ctx.target_channels {
        match ch {
            WaveChannelKind::BuilderBundle => {
                if is_bombora {
                    push_unique("bombora");
                } else {
                    push_unique("titan");
                }
            }
            WaveChannelKind::MevBlocker => push_unique("mev-blocker"),
            WaveChannelKind::Servo => push_unique("servo"),
            WaveChannelKind::MevShare => push_unique("mev-share"),
            WaveChannelKind::DryRun => {}
        }
    }
    if out.is_empty() {
        out.push("dry-run".to_string());
    }
    out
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
        let signer = self.dry_run_signer_address();
        let nonce = lock_unpoisoned(&self.order_state).try_allocate_nonce(signer, candidate, false)?;
        self.sign_dry_run_candidate(candidate, nonce, clock)
    }

    fn submit_wave(&self, candidate: &WaveCandidate, clock: &dyn RuntimeClock) -> WaveDisposition {
        self.submit_wave_with_context(candidate, &SubmissionContext::default(), clock)
    }

    fn submit_wave_with_context(
        &self,
        candidate: &WaveCandidate,
        ctx: &SubmissionContext,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        DryRunWaveSink::submit_wave_with_context(self, candidate, ctx, clock)
    }

    fn revoke_or_replace(
        &self,
        req: &RevokeOrReplaceRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        lock_unpoisoned(&self.revocations).push(req.clone());
        let mut st = lock_unpoisoned(&self.order_state);
        let is_replacement = req.replacement.is_some();
        let repl_nonce = req.replacement.as_ref().map(|r| r.nonce);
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
            lock_unpoisoned(&self.submission_contexts).remove(&req.logical_replacement_uuid);
        }
        emit_cp5_revoke_or_replace_single(
            self.checkpoint_emitter.as_deref(),
            req,
            WaveChannelKind::DryRun,
            if is_replacement {
                "dry_run_replace"
            } else {
                "dry_run_cancel"
            },
            "dry-run",
            clock.now_unix_ms(),
            repl_nonce,
            is_replacement,
            None,
            true,
            None,
        );
        Ok(RevokeOrReplaceOutcome::DryRunRecorded)
    }

    fn sync_onchain_nonce(&self, onchain_pending_nonce: u64) -> Result<(), String> {
        DryRunWaveSink::sync_onchain_nonce(self, onchain_pending_nonce)
    }

    fn allocate_nonce_for_candidate(&self, candidate: &WaveCandidate) -> Result<u64, String> {
        DryRunWaveSink::allocate_nonce_for_candidate(self, candidate)
    }

    fn on_tx_confirmed(&self, nonce: u64) {
        DryRunWaveSink::on_tx_confirmed(self, nonce);
    }

    fn on_tx_dropped(&self, nonce: u64) {
        DryRunWaveSink::on_tx_dropped(self, nonce);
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

    /// BuilderNet (`https://rpc.buildernet.org`) Flashbots-signed `eth_sendBundle` endpoint (`R1-P0-5`).
    pub fn buildernet(url: impl Into<String>) -> Self {
        Self {
            name: "buildernet".to_string(),
            url: url.into(),
            auth_signer: true,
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
    /// `eth_sendBundle` (backrun bundle `[victimTxOrHash, signedBackrunTx]` + `eth_cancelBundle`).
    SendBundle,
    /// `eth_sendRawTransaction` (private RPC single-tx submission).
    SendRawTransaction,
}

/// Per-channel route configuration held by [`LiveMultiChannelWaveSink`] (`P0-14`).
///
/// Enables holding ALL configured `enabled_channels` (`BuilderBundle`, `MevShare`, `MevBlocker`,
/// `Servo`) simultaneously with independent endpoints, auth credentials, and fail-closed victim
/// provenance requirements (NEVER truncating to `.first()`!).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelRouteConfig {
    pub channel: WaveChannelKind,
    pub endpoint_url: String,
    pub builder_endpoints: Vec<BuilderEndpointConfig>,
    pub api_key: Option<String>,
    pub mev_blocker_wire_mode: MevBlockerWireMode,
    pub state_stream_atomic_mode: bool,
    pub require_api_key: bool,
    pub require_victim_context: bool,
    /// Configured Flashbots MEV-Share `privacy.builders` target list for Bundle A
    /// (`overlay_builder_stream == None`). Respects exact Flashbots registered builder casing.
    pub mev_share_privacy_builders: Vec<String>,
    /// Configured stream-name -> canonical Flashbots MEV-Share builder name overrides/extensions
    /// for Bundle B single-builder targeting (`overlay_builder_stream == Some(stream)`).
    pub mev_share_stream_builder_map: BTreeMap<String, String>,
}

impl ChannelRouteConfig {
    pub fn builder_bundle(endpoints: Vec<BuilderEndpointConfig>) -> Self {
        let primary_url = endpoints
            .first()
            .map(|e| e.url.clone())
            .unwrap_or_default();
        Self {
            channel: WaveChannelKind::BuilderBundle,
            endpoint_url: primary_url,
            builder_endpoints: endpoints,
            api_key: None,
            mev_blocker_wire_mode: MevBlockerWireMode::SendBundle,
            state_stream_atomic_mode: true,
            require_api_key: false,
            require_victim_context: false,
            mev_share_privacy_builders: Vec::new(),
            mev_share_stream_builder_map: BTreeMap::new(),
        }
    }

    pub fn mev_share(endpoint_url: impl Into<String>) -> Self {
        Self {
            channel: WaveChannelKind::MevShare,
            endpoint_url: endpoint_url.into(),
            builder_endpoints: Vec::new(),
            api_key: None,
            mev_blocker_wire_mode: MevBlockerWireMode::SendBundle,
            state_stream_atomic_mode: false,
            require_api_key: false,
            require_victim_context: true,
            mev_share_privacy_builders: default_mev_share_privacy_builders(),
            mev_share_stream_builder_map: default_mev_share_stream_builder_map(),
        }
    }

    /// Overrides the Bundle A (`overlay_builder_stream == None`) Flashbots MEV-Share
    /// `privacy.builders` list on this route.
    pub fn with_mev_share_privacy_builders(mut self, builders: Vec<String>) -> Self {
        self.mev_share_privacy_builders = builders;
        self
    }

    /// Replaces the Bundle B stream -> canonical Flashbots MEV-Share builder name map on this route.
    pub fn with_mev_share_stream_builder_map(mut self, map: BTreeMap<String, String>) -> Self {
        self.mev_share_stream_builder_map = map;
        self
    }

    /// Inserts or overrides a single stream -> canonical Flashbots MEV-Share builder mapping
    /// (normalizing the stream key to lowercase so overrides cleanly replace built-in entries).
    pub fn with_mev_share_stream_builder_override(
        mut self,
        stream: impl Into<String>,
        builder: impl Into<String>,
    ) -> Self {
        let key = stream.into().trim().to_ascii_lowercase();
        let val = builder.into().trim().to_string();
        if !key.is_empty() {
            self.mev_share_stream_builder_map
                .retain(|k, _| !k.trim().eq_ignore_ascii_case(&key));
            self.mev_share_stream_builder_map.insert(key, val);
        }
        self
    }

    pub fn mev_blocker(
        endpoint_url: impl Into<String>,
        api_key: Option<String>,
        wire_mode: MevBlockerWireMode,
    ) -> Self {
        Self {
            channel: WaveChannelKind::MevBlocker,
            endpoint_url: endpoint_url.into(),
            builder_endpoints: Vec::new(),
            api_key,
            mev_blocker_wire_mode: wire_mode,
            state_stream_atomic_mode: false,
            require_api_key: false,
            require_victim_context: wire_mode == MevBlockerWireMode::SendBundle,
            mev_share_privacy_builders: Vec::new(),
            mev_share_stream_builder_map: BTreeMap::new(),
        }
    }

    pub fn servo(endpoint_url: impl Into<String>, api_key: Option<String>) -> Self {
        Self {
            channel: WaveChannelKind::Servo,
            endpoint_url: endpoint_url.into(),
            builder_endpoints: Vec::new(),
            api_key,
            mev_blocker_wire_mode: MevBlockerWireMode::SendBundle,
            state_stream_atomic_mode: false,
            require_api_key: true,
            require_victim_context: true,
            mev_share_privacy_builders: Vec::new(),
            mev_share_stream_builder_map: BTreeMap::new(),
        }
    }

    fn from_single_channel(channel: WaveChannelKind, endpoint_url: String) -> Self {
        match channel {
            WaveChannelKind::BuilderBundle => Self {
                channel,
                endpoint_url,
                builder_endpoints: Vec::new(),
                api_key: None,
                mev_blocker_wire_mode: MevBlockerWireMode::SendBundle,
                state_stream_atomic_mode: true,
                require_api_key: false,
                require_victim_context: false,
                mev_share_privacy_builders: Vec::new(),
                mev_share_stream_builder_map: BTreeMap::new(),
            },
            WaveChannelKind::MevShare => Self::mev_share(endpoint_url),
            WaveChannelKind::MevBlocker => {
                Self::mev_blocker(endpoint_url, None, MevBlockerWireMode::SendBundle)
            }
            WaveChannelKind::Servo => Self::servo(endpoint_url, None),
            WaveChannelKind::DryRun => Self {
                channel,
                endpoint_url,
                builder_endpoints: Vec::new(),
                api_key: None,
                mev_blocker_wire_mode: MevBlockerWireMode::SendBundle,
                state_stream_atomic_mode: false,
                require_api_key: false,
                require_victim_context: false,
                mev_share_privacy_builders: Vec::new(),
                mev_share_stream_builder_map: BTreeMap::new(),
            },
        }
    }
}

/// Per-attempt HTTP endpoint result collected by [`LiveMultiChannelWaveSink`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EndpointDispatchOutcome {
    pub channel: WaveChannelKind,
    pub endpoint_name: String,
    pub http_status: Option<u16>,
    pub accepted: bool,
    pub timed_out: bool,
    /// `P1-05` / `R-15`: `true` for ANY post-send ambiguous error (timeout, body read error,
    /// post-send connection reset, partial read, HTTP 5xx, HTTP 408, unconfirmed 2xx).
    pub post_send_unknown: bool,
    pub bundle_hash: Option<String>,
    pub replacement_seq_number: Option<u64>,
    pub elapsed_ms: u64,
    pub error: Option<String>,
}

/// Result of reconciling [`LiveMultiChannelWaveSink`] against a newly observed canonical head
/// block, on-chain pending nonce, and live owner ETH balance (`P0-13`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OnchainReconciliationSummary {
    pub head_block: u64,
    pub synced_onchain_pending_nonce: u64,
    pub next_local_nonce: u64,
    pub confirmed_orders: Vec<ActiveSubmittedOrder>,
    pub dropped_aged_orders: Vec<ActiveSubmittedOrder>,
    pub remaining_active_orders: usize,
    pub owner_eth_balance_wei: U256,
    pub refunded_spend_wei: U256,
    pub circuit_breaker_tripped: bool,
}

fn build_live_http_client(timeout_ms: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .use_rustls_tls()
        .timeout(Duration::from_millis(timeout_ms))
        .tcp_nodelay(true)
        .pool_idle_timeout(Duration::from_secs(90))
        .http2_keep_alive_interval(Some(Duration::from_secs(15)))
        .http2_adaptive_window(true)
        .build()
        .map_err(|e| format!("failed to build rustls reqwest client: {e}"))
}

/// Production 4-channel live `WaveSink` (`BuilderBundle`, `MevShare`, `MevBlocker`, `Servo`)
/// backed by pure-Rust `reqwest` + `rustls (ring)` (ZERO `openssl`).
pub struct LiveMultiChannelWaveSink {
    pub channel: WaveChannelKind,
    pub endpoint_url: String,
    pub safety_config: LiveSafetyConfig,
    http_client: reqwest::Client,
    signer_private_key_hex: Option<String>,
    cached_signer: Option<Arc<CachedSigner>>,
    flashbots_auth_private_key_hex: Option<String>,
    cached_flashbots_auth_signer: Option<Arc<CachedSigner>>,
    configured_channels: Vec<ChannelRouteConfig>,
    builder_endpoints: Vec<BuilderEndpointConfig>,
    replacement_domain: String,
    api_key: Option<String>,
    allow_localhost_for_tests: bool,
    http_timeout_ms: u64,
    mev_blocker_wire_mode: MevBlockerWireMode,
    mev_blocker_transport: Option<Arc<dyn MevBlockerBundleTransport>>,
    ofa_target_block_span: u64,
    state_stream_atomic_mode: bool,
    victim_tx_hashes: Mutex<Vec<String>>,
    victim_raw_tx: Mutex<Option<String>>,
    /// Per-`logical_replacement_uuid` immutable [`SubmissionContext`] preserved from Wave 1 so
    /// Wave 2 replacements and cancellations inherit exact victim txs, victim hashes, and target
    /// channels (`P0-14`).
    submission_contexts: Arc<Mutex<BTreeMap<String, SubmissionContext>>>,
    quote_validator: Arc<dyn QuoteDependencyValidator>,
    safety_state: Mutex<LiveSafetyRuntimeState>,
    spend_budget: Mutex<Option<SessionSpendBudget>>,
    followup: Option<Arc<SubmissionFollowup>>,
    order_state: Arc<Mutex<SubmitterOrderState>>,
    async_dispatch_semaphore: Arc<Semaphore>,
    nonblocking_http_dispatch: bool,
    on_async_finalize: Option<AsyncFinalizeHook>,
    receipt_logger: Option<ReceiptLogger>,
    checkpoint_emitter: Option<Arc<dyn CheckpointAuditEmitter>>,
    in_flight_http: Arc<InFlightHttpTracker>,
    next_rpc_id: AtomicU64,
    next_replacement_seq: AtomicU64,
}

impl LiveMultiChannelWaveSink {
    /// Constructs a live submitter targeting a primary channel using pure `rustls (ring)` TLS.
    /// Additional channels can be attached via [`Self::with_additional_channel`] or constructed
    /// together via [`Self::new_multi_channel`].
    pub fn new(
        channel: WaveChannelKind,
        endpoint_url: impl Into<String>,
        safety_config: LiveSafetyConfig,
    ) -> Result<Self, String> {
        let endpoint_url = endpoint_url.into();
        let primary_route = ChannelRouteConfig::from_single_channel(channel, endpoint_url.clone());
        let http_timeout_ms = DEFAULT_LIVE_HTTP_TIMEOUT_MS;
        let http_client = build_live_http_client(http_timeout_ms)?;
        let initial_state = LiveSafetyRuntimeState::for_dry_run(&safety_config);
        Ok(Self {
            channel,
            endpoint_url,
            safety_config,
            http_client,
            signer_private_key_hex: None,
            cached_signer: None,
            flashbots_auth_private_key_hex: None,
            cached_flashbots_auth_signer: None,
            configured_channels: vec![primary_route],
            builder_endpoints: Vec::new(),
            replacement_domain: "state-stream".to_string(),
            api_key: None,
            allow_localhost_for_tests: false,
            http_timeout_ms,
            mev_blocker_wire_mode: MevBlockerWireMode::SendBundle,
            mev_blocker_transport: None,
            ofa_target_block_span: 1,
            state_stream_atomic_mode: true,
            victim_tx_hashes: Mutex::new(Vec::new()),
            victim_raw_tx: Mutex::new(None),
            submission_contexts: Arc::new(Mutex::new(BTreeMap::new())),
            quote_validator: Arc::new(TimeBoundsQuoteValidator),
            safety_state: Mutex::new(initial_state),
            spend_budget: Mutex::new(None),
            followup: None,
            order_state: Arc::new(Mutex::new(SubmitterOrderState::new())),
            async_dispatch_semaphore: Arc::new(Semaphore::new(DEFAULT_ASYNC_DISPATCH_CAPACITY)),
            nonblocking_http_dispatch: false,
            on_async_finalize: None,
            receipt_logger: None,
            checkpoint_emitter: None,
            in_flight_http: Arc::new(InFlightHttpTracker::new()),
            next_rpc_id: AtomicU64::new(1),
            next_replacement_seq: AtomicU64::new(1),
        })
    }

    /// Constructs a true multi-channel live submitter holding ALL configured `enabled_channels`
    /// (`BuilderBundle`, `MevShare`, `MevBlocker`, `Servo`) with independent endpoints & credentials (`P0-14`).
    pub fn new_multi_channel(
        channels: Vec<ChannelRouteConfig>,
        safety_config: LiveSafetyConfig,
    ) -> Result<Self, String> {
        if channels.is_empty() {
            return Err("new_multi_channel requires at least one live channel route".to_string());
        }
        if channels.iter().any(|c| c.channel == WaveChannelKind::DryRun) {
            return Err("DryRun channel is forbidden in LiveMultiChannelWaveSink".to_string());
        }
        let primary = &channels[0];
        let mut sink = Self::new(primary.channel, primary.endpoint_url.clone(), safety_config)?;
        sink.builder_endpoints = primary.builder_endpoints.clone();
        sink.api_key = primary.api_key.clone();
        sink.mev_blocker_wire_mode = primary.mev_blocker_wire_mode;
        sink.state_stream_atomic_mode = primary.state_stream_atomic_mode;
        sink.configured_channels = channels;
        Ok(sink)
    }

    /// Appends or replaces a channel route in this multi-channel sink (`P0-14`).
    pub fn with_additional_channel(mut self, route: ChannelRouteConfig) -> Result<Self, String> {
        if route.channel == WaveChannelKind::DryRun {
            return Err("DryRun channel is forbidden in LiveMultiChannelWaveSink".to_string());
        }
        if let Some(existing) = self
            .configured_channels
            .iter_mut()
            .find(|c| c.channel == route.channel)
        {
            *existing = route;
        } else {
            self.configured_channels.push(route);
        }
        Ok(self)
    }

    /// Replaces the full list of configured channel routes (`P0-14`).
    pub fn with_channels(mut self, channels: Vec<ChannelRouteConfig>) -> Result<Self, String> {
        if channels.is_empty() {
            return Err("with_channels requires at least one live channel route".to_string());
        }
        if channels.iter().any(|c| c.channel == WaveChannelKind::DryRun) {
            return Err("DryRun channel is forbidden in LiveMultiChannelWaveSink".to_string());
        }
        self.channel = channels[0].channel;
        self.endpoint_url = channels[0].endpoint_url.clone();
        self.configured_channels = channels;
        Ok(self)
    }

    /// Returns all currently configured live channel kinds (`P0-14`).
    pub fn enabled_channels(&self) -> Vec<WaveChannelKind> {
        self.configured_channels
            .iter()
            .map(|c| c.channel)
            .collect()
    }

    pub fn with_async_dispatch_capacity(mut self, capacity: usize) -> Self {
        self.async_dispatch_semaphore = Arc::new(Semaphore::new(capacity.max(1)));
        self
    }

    /// Enables or disables opt-in non-blocking HTTP dispatch inside [`Self::submit_wave_with_context`].
    ///
    /// Default is `false` so existing synchronous callers/tests preserve deterministic blocking
    /// semantics. When `true`, `prepare_wave_for_dispatch` + `build_channel_requests_for_routes`
    /// complete synchronously on the calling thread (`< 100 µs`), while pure network HTTP dispatch,
    /// `finalize_dispatch_outcomes`, and any registered [`Self::with_async_finalize_hook`] execute
    /// off-thread on `mev-submitter-io`.
    pub fn with_nonblocking_http_dispatch(mut self, enabled: bool) -> Self {
        self.nonblocking_http_dispatch = enabled;
        if enabled {
            // Pre-initialize the dedicated `mev-submitter-io` runtime off the hot path.
            let _ = submitter_io_handle();
        }
        self
    }

    /// Returns `true` when [`Self::submit_wave_with_context`] dispatches HTTP off-thread.
    pub fn is_nonblocking_http_dispatch(&self) -> bool {
        self.nonblocking_http_dispatch
    }

    /// Registers a callback invoked on `mev-submitter-io` immediately after async HTTP
    /// `finalize_dispatch_outcomes` settles (e.g., to persist updated bounded-session spend state).
    pub fn with_async_finalize_hook(mut self, hook: Arc<dyn Fn() + Send + Sync>) -> Self {
        self.on_async_finalize = Some(hook);
        self
    }

    /// Registers an optional thread-safe log sink receiving one structured single-line
    /// `[searcher/builder-receipt]` entry per builder endpoint after real HTTP responses arrive.
    pub fn with_receipt_logger(mut self, logger: Arc<dyn Fn(&str) + Send + Sync>) -> Self {
        self.receipt_logger = Some(logger);
        self
    }

    /// Attaches an optional non-blocking [`CheckpointAuditEmitter`] (`CP-5` submit / HTTP / WSS /
    /// cancel receipts written to `<run_dir>/checkpoints.jsonl`).
    pub fn with_checkpoint_emitter(
        mut self,
        emitter: Arc<dyn CheckpointAuditEmitter>,
    ) -> Self {
        self.checkpoint_emitter = Some(emitter);
        self
    }

    /// Returns the number of spawned in-flight HTTP dispatch tasks currently running on
    /// `mev-submitter-io`.
    pub fn in_flight_http_count(&self) -> usize {
        self.in_flight_http.count()
    }

    /// Waits up to `timeout` for all spawned in-flight non-blocking HTTP submissions (including
    /// `finalize_dispatch_outcomes` and any `on_async_finalize` hook) to finish.
    ///
    /// Returns `true` if all in-flight tasks drained before `timeout` elapsed, `false` otherwise.
    pub fn drain_in_flight_submissions(&self, timeout: Duration) -> bool {
        self.in_flight_http.drain(timeout)
    }

    pub fn with_signer_private_key(mut self, pk_hex: impl Into<String>) -> Self {
        let pk = pk_hex.into();
        let cached = CachedSigner::from_private_key_hex(&pk).ok().map(Arc::new);
        if let Some(ref signer) = cached {
            let mut st = lock_unpoisoned(&self.safety_state);
            if st.signer_address.is_none() {
                st.signer_address = Some(signer.address());
            }
        }
        self.cached_signer = cached;
        self.signer_private_key_hex = Some(pk);
        self
    }

    /// Configures and pre-caches an optional dedicated Flashbots authentication signing key
    /// (`X-Flashbots-Signature`). When unset, the cached execution signer is reused.
    pub fn with_flashbots_auth_private_key(mut self, pk_hex: impl Into<String>) -> Self {
        let pk = pk_hex.into();
        self.cached_flashbots_auth_signer =
            CachedSigner::from_private_key_hex(&pk).ok().map(Arc::new);
        self.flashbots_auth_private_key_hex = Some(pk);
        self
    }

    fn resolve_execution_signer(&self, missing_msg: &str) -> Result<Arc<CachedSigner>, String> {
        if let Some(ref signer) = self.cached_signer {
            return Ok(Arc::clone(signer));
        }
        let pk = self
            .signer_private_key_hex
            .as_deref()
            .ok_or_else(|| missing_msg.to_string())?;
        CachedSigner::from_private_key_hex(pk).map(Arc::new)
    }

    fn resolve_flashbots_auth_signer(
        &self,
        exec_signer: &Arc<CachedSigner>,
    ) -> Result<Arc<CachedSigner>, String> {
        if let Some(ref auth_signer) = self.cached_flashbots_auth_signer {
            return Ok(Arc::clone(auth_signer));
        }
        if let Some(ref pk) = self.flashbots_auth_private_key_hex {
            return CachedSigner::from_private_key_hex(pk).map(Arc::new);
        }
        Ok(Arc::clone(exec_signer))
    }

    pub fn with_builder_endpoints(mut self, endpoints: Vec<BuilderEndpointConfig>) -> Self {
        if let Some(route) = self
            .configured_channels
            .iter_mut()
            .find(|c| c.channel == WaveChannelKind::BuilderBundle)
        {
            route.builder_endpoints = endpoints.clone();
        }
        self.builder_endpoints = endpoints;
        self
    }

    pub fn with_replacement_domain(mut self, domain: impl Into<String>) -> Self {
        self.replacement_domain = domain.into();
        self
    }

    pub fn with_api_key(mut self, api_key: impl Into<String>) -> Self {
        let key = api_key.into();
        if let Some(route) = self.configured_channels.first_mut() {
            route.api_key = Some(key.clone());
        }
        self.api_key = Some(key);
        self
    }

    pub fn with_allow_localhost_for_tests(mut self, allow: bool) -> Self {
        self.allow_localhost_for_tests = allow;
        self
    }

    pub fn with_http_timeout_ms(mut self, timeout_ms: u64) -> Result<Self, String> {
        let clamped = timeout_ms.max(1);
        self.http_client = build_live_http_client(clamped)?;
        self.http_timeout_ms = clamped;
        Ok(self)
    }

    pub fn with_mev_share_privacy_builders(mut self, builders: Vec<String>) -> Self {
        if let Some(route) = self
            .configured_channels
            .iter_mut()
            .find(|c| c.channel == WaveChannelKind::MevShare)
        {
            route.mev_share_privacy_builders = builders;
        }
        self
    }

    pub fn with_mev_share_stream_builder_map(mut self, map: BTreeMap<String, String>) -> Self {
        if let Some(route) = self
            .configured_channels
            .iter_mut()
            .find(|c| c.channel == WaveChannelKind::MevShare)
        {
            route.mev_share_stream_builder_map = map;
        }
        self
    }

    pub fn with_mev_blocker_wire_mode(mut self, mode: MevBlockerWireMode) -> Self {
        if let Some(route) = self
            .configured_channels
            .iter_mut()
            .find(|c| c.channel == WaveChannelKind::MevBlocker)
        {
            route.mev_blocker_wire_mode = mode;
            route.require_victim_context = mode == MevBlockerWireMode::SendBundle;
        }
        self.mev_blocker_wire_mode = mode;
        self
    }

    /// Attaches a bidirectional WSS [`MevBlockerBundleTransport`] so `WaveChannelKind::MevBlocker`
    /// `eth_sendBundle` and `eth_cancelBundle` frames dispatch over the authenticated MEV-Blocker
    /// WSS stream instead of HTTP POST (`R1-P0-1`).
    pub fn with_mev_blocker_transport(
        mut self,
        transport: Arc<dyn MevBlockerBundleTransport>,
    ) -> Self {
        self.mev_blocker_transport = Some(transport);
        self
    }

    /// Configures OFA `targetBlockSpan` (`1..=3`, clamped) across OFA channels (`MevShare`,
    /// `MevBlocker`, `Servo`) (`R1-P0-2`). `1` reproduces exact single-block behavior; `2` covers
    /// `B` and `B+1`. PropAMM overlay waves remain strictly single-block (`B`).
    pub fn with_ofa_target_block_span(mut self, span: u64) -> Self {
        self.ofa_target_block_span = clamp_ofa_target_block_span(span);
        self
    }

    /// Returns the configured OFA `targetBlockSpan` (`1..=3`).
    pub fn ofa_target_block_span(&self) -> u64 {
        self.ofa_target_block_span
    }

    pub fn with_state_stream_atomic_mode(mut self, atomic: bool) -> Self {
        if let Some(route) = self
            .configured_channels
            .iter_mut()
            .find(|c| c.channel == WaveChannelKind::BuilderBundle)
        {
            route.state_stream_atomic_mode = atomic;
        }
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

    pub fn with_safety_state(self, state: LiveSafetyRuntimeState) -> Self {
        self.update_safety_state(state);
        self
    }

    pub fn with_followup(mut self, followup: Arc<SubmissionFollowup>) -> Self {
        self.followup = Some(followup);
        self
    }

    pub fn update_safety_state(&self, mut state: LiveSafetyRuntimeState) {
        if state.signer_address.is_none() && !state.dry_run_state_only {
            if let Some(ref signer) = self.cached_signer {
                state.signer_address = Some(signer.address());
            } else if let Some(ref pk) = self.signer_private_key_hex {
                state.signer_address = derive_signer_address(pk).ok();
            }
        }
        let next_budget = state
            .session_remaining_spend_wei
            .map(SessionSpendBudget::new);
        *lock_unpoisoned(&self.spend_budget) = next_budget;
        *lock_unpoisoned(&self.safety_state) = state;
    }

    /// Returns a clone of the active atomic [`SessionSpendBudget`] handle (`P0-12`).
    pub fn spend_budget(&self) -> Option<SessionSpendBudget> {
        lock_unpoisoned(&self.spend_budget).clone()
    }

    /// Sets victim tx hash(es) for backrun channels (`MevShare`, `MevBlocker`, `Servo`).
    pub fn set_victim_tx_hashes(&self, hashes: Vec<String>) {
        *lock_unpoisoned(&self.victim_tx_hashes) = hashes;
    }

    /// Sets signed victim raw tx for 2-tx `[victimRawTx, ourBackrunTx]` `BuilderBundle` mode.
    pub fn set_victim_raw_tx(&self, raw_tx: Option<String>) {
        *lock_unpoisoned(&self.victim_raw_tx) = raw_tx;
    }

    /// Synchronizes the signer's on-chain pending nonce baseline into the authoritative
    /// `NonceManager` (`P0-13`). REQUIRED before live broadcast!
    pub fn sync_onchain_nonce(&self, onchain_pending_nonce: u64) -> Result<(), String> {
        let signer = self
            .resolve_execution_signer("signer_private_key_hex not configured")?
            .address();
        lock_unpoisoned(&self.order_state).sync_onchain_nonce(signer, onchain_pending_nonce);
        Ok(())
    }

    /// Returns `true` iff `sync_onchain_nonce` has been called for the configured signer (`P0-13`).
    pub fn is_nonce_synced(&self) -> bool {
        let Ok(signer) = self.resolve_execution_signer("signer_private_key_hex not configured")
        else {
            return false;
        };
        lock_unpoisoned(&self.order_state).is_nonce_synced(signer.address())
    }

    /// Allocates or reuses the authoritative nonce for `candidate` (`P0-13`).
    pub fn allocate_nonce_for_candidate(&self, candidate: &WaveCandidate) -> Result<u64, String> {
        let signer = self
            .resolve_execution_signer("signer_private_key_hex not configured")?
            .address();
        lock_unpoisoned(&self.order_state).try_allocate_nonce(
            signer,
            candidate,
            self.safety_config.broadcast_enabled,
        )
    }

    /// Notifies the authoritative `NonceManager` that `nonce` was confirmed on-chain (`P0-13`).
    pub fn on_tx_confirmed(&self, nonce: u64) {
        if let Ok(signer) = self.resolve_execution_signer("signer_private_key_hex not configured") {
            lock_unpoisoned(&self.order_state).on_tx_confirmed(signer.address(), nonce);
        }
    }

    /// Notifies the authoritative `NonceManager` that `nonce` was definitively dropped (`P0-13`).
    pub fn on_tx_dropped(&self, nonce: u64) {
        if let Ok(signer) = self.resolve_execution_signer("signer_private_key_hex not configured") {
            lock_unpoisoned(&self.order_state).on_tx_dropped(signer.address(), nonce);
        }
    }

    /// Reconciles local nonce, active order lifecycle, stored submission contexts, live owner ETH
    /// balance, and `SubmissionFollowup` circuit-breaker telemetry against a newly observed
    /// canonical head block (`P0-13`).
    pub fn reconcile_onchain_head(
        &self,
        head_block: u64,
        onchain_pending_nonce: u64,
        owner_eth_balance_wei: U256,
        now_ms: u64,
    ) -> Result<OnchainReconciliationSummary, String> {
        let signer = self
            .resolve_execution_signer("signer_private_key_hex not configured")?
            .address();

        let nonce_outcome = lock_unpoisoned(&self.order_state).reconcile_onchain_head(
            signer,
            head_block,
            onchain_pending_nonce,
        );

        // C13.3: Reconcile marginal-max per-(signer, target_block, nonce) spend slots:
        // - Confirmed slots (`nonce < onchain_pending_nonce`) remain permanently committed.
        // - Missed-block slots (`target_block <= head_block && nonce >= onchain_pending_nonce`)
        //   refund their exact peak committed spend back into `remaining_wei`.
        let budget_opt = lock_unpoisoned(&self.spend_budget).clone();
        let refunded_spend_wei = budget_opt
            .map(|budget| budget.reconcile_nonce_slots(signer, head_block, onchain_pending_nonce))
            .unwrap_or(U256::ZERO);

        {
            let mut ctxs = lock_unpoisoned(&self.submission_contexts);
            for order in &nonce_outcome.confirmed_orders {
                ctxs.remove(&order.logical_replacement_uuid);
            }
            for order in &nonce_outcome.dropped_aged_orders {
                ctxs.remove(&order.logical_replacement_uuid);
            }
        }

        {
            let mut safety = lock_unpoisoned(&self.safety_state);
            safety.owner_eth_balance_wei = owner_eth_balance_wei;
        }

        let circuit_breaker_tripped = if let Some(ref followup) = self.followup {
            let confirmed_hashes: Vec<B256> = nonce_outcome
                .confirmed_orders
                .iter()
                .map(|o| o.signed_tx_hash)
                .collect();
            let dropped_pairs: Vec<(B256, u64)> = nonce_outcome
                .dropped_aged_orders
                .iter()
                .map(|o| (o.signed_tx_hash, o.target_block))
                .collect();
            let _ = followup.record_onchain_head_reconciliation(
                head_block,
                &confirmed_hashes,
                &dropped_pairs,
                owner_eth_balance_wei,
                now_ms,
            );
            followup.is_tripped()
        } else {
            false
        };

        Ok(OnchainReconciliationSummary {
            head_block,
            synced_onchain_pending_nonce: onchain_pending_nonce,
            next_local_nonce: nonce_outcome.next_local_nonce,
            confirmed_orders: nonce_outcome.confirmed_orders,
            dropped_aged_orders: nonce_outcome.dropped_aged_orders,
            remaining_active_orders: nonce_outcome.remaining_active_orders,
            owner_eth_balance_wei,
            refunded_spend_wei,
            circuit_breaker_tripped,
        })
    }

    /// Returns the stored [`SubmissionContext`] for `logical_replacement_uuid`, if active (`P0-14`).
    pub fn stored_submission_context(
        &self,
        logical_replacement_uuid: &str,
    ) -> Option<SubmissionContext> {
        lock_unpoisoned(&self.submission_contexts)
            .get(logical_replacement_uuid)
            .cloned()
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

    fn effective_builder_endpoints_for_route(
        &self,
        route: &ChannelRouteConfig,
    ) -> Vec<BuilderEndpointConfig> {
        if !route.builder_endpoints.is_empty() {
            return route.builder_endpoints.clone();
        }
        if !self.builder_endpoints.is_empty() {
            return self.builder_endpoints.clone();
        }
        vec![BuilderEndpointConfig {
            name: "builder-default".to_string(),
            url: if route.endpoint_url.is_empty() {
                self.endpoint_url.clone()
            } else {
                route.endpoint_url.clone()
            },
            auth_signer: true,
            supports_cancel: true,
            supports_replacement_uuid: true,
            supports_reverting_tx_hashes: false,
            is_titan: false,
        }]
    }

    fn derive_wire_uuid_for_channel(
        &self,
        channel: WaveChannelKind,
        logical_replacement_uuid: &str,
        cancel_gen: u32,
    ) -> String {
        let scoped = SubmitterOrderState::scoped_logical_key(logical_replacement_uuid, cancel_gen);
        match channel {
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

    fn resolve_target_routes(
        &self,
        ctx: &SubmissionContext,
    ) -> Result<Vec<ChannelRouteConfig>, String> {
        if ctx.target_channels.is_empty() {
            if self.configured_channels.is_empty() {
                return Err("no live channels configured".to_string());
            }
            return Ok(self.configured_channels.clone());
        }
        if ctx
            .target_channels
            .contains(&WaveChannelKind::DryRun)
        {
            return Err("DryRun channel forbidden in live target_channels".to_string());
        }
        let mut matched = Vec::new();
        for route in &self.configured_channels {
            if ctx.target_channels.contains(&route.channel) {
                matched.push(route.clone());
            }
        }
        if matched.is_empty() {
            return Err(format!(
                "no configured live channel matches requested target_channels={:?} (configured={:?})",
                ctx.target_channels,
                self.enabled_channels()
            ));
        }
        Ok(matched)
    }

    fn validate_route_endpoint_and_credentials(
        &self,
        route: &ChannelRouteConfig,
        ctx: &SubmissionContext,
    ) -> Result<(), String> {
        match route.channel {
            WaveChannelKind::MevShare => {
                assert_channel_endpoint_allowed(
                    PrivateChannelEndpointKind::MevShare,
                    &route.endpoint_url,
                    self.allow_localhost_for_tests,
                )?;
                let has_hashes = if !ctx.victim_tx_hashes.is_empty() {
                    ctx.victim_tx_hashes.iter().any(|h| !h.is_zero())
                } else {
                    lock_unpoisoned(&self.victim_tx_hashes)
                        .iter()
                        .any(|h| !is_zero_or_empty_hash_hex(h))
                };
                if route.require_victim_context && !has_hashes {
                    return Err(
                        "mev_share_missing_victim_tx_hashes: private MEV-Share backrun requires victim tx hash(es)"
                            .to_string(),
                    );
                }
                // Fail-closed BEFORE signing/nonce/budget/HTTP if Bundle B overlay stream is
                // unmapped (or Bundle A builder list is empty).
                let _ = resolve_mev_share_privacy_builders(
                    ctx.overlay_builder_stream.as_deref(),
                    &route.mev_share_privacy_builders,
                    &route.mev_share_stream_builder_map,
                )?;
            }
            WaveChannelKind::MevBlocker => {
                assert_channel_endpoint_allowed(
                    PrivateChannelEndpointKind::MevBlocker,
                    &route.endpoint_url,
                    self.allow_localhost_for_tests,
                )?;
                if ctx
                    .overlay_builder_stream
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty())
                    && !ctx.ofa_fanout_authorized
                {
                    return Err(
                        "mev_blocker_overlay_fanout_unauthorized: builder-scoped PropAMM overlay requires explicit ofa_fanout_authorized=true"
                            .to_string(),
                    );
                }
                let key = route.api_key.as_deref().or(self.api_key.as_deref());
                if route.require_api_key
                    && key.map(str::trim).filter(|s| !s.is_empty()).is_none()
                {
                    return Err(
                        "mev_blocker_missing_api_key: MEV-Blocker route requires API key"
                            .to_string(),
                    );
                }
                if route.mev_blocker_wire_mode == MevBlockerWireMode::SendBundle
                    && route.require_victim_context
                {
                    let has_victims = !ctx.victim_raw_txs.is_empty()
                        || !ctx.victim_tx_hashes.is_empty()
                        || !lock_unpoisoned(&self.victim_tx_hashes).is_empty();
                    if !has_victims {
                        return Err(
                            "mev_blocker_bundle_missing_victim_tx: MEV-Blocker SendBundle requires victim raw tx or victim tx hash"
                                .to_string(),
                        );
                    }
                }
            }
            WaveChannelKind::Servo => {
                assert_channel_endpoint_allowed(
                    PrivateChannelEndpointKind::Servo,
                    &route.endpoint_url,
                    self.allow_localhost_for_tests,
                )?;
                if ctx
                    .overlay_builder_stream
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty())
                {
                    return Err(
                        "servo_overlay_fanout_forbidden: SERVO does not support builder-scoped PropAMM overlays"
                            .to_string(),
                    );
                }
                let key = route.api_key.as_deref().or(self.api_key.as_deref());
                if route.require_api_key
                    && key.map(str::trim).filter(|s| !s.is_empty()).is_none()
                {
                    return Err(
                        "servo_missing_api_key: SERVO channel requires non-empty X-API-Key credential"
                            .to_string(),
                    );
                }
                let has_victims = !ctx.victim_raw_txs.is_empty()
                    || !ctx.victim_tx_hashes.is_empty()
                    || !lock_unpoisoned(&self.victim_tx_hashes).is_empty();
                if route.require_victim_context && !has_victims {
                    return Err(
                        "servo_missing_victim_tx: SERVO backrun bundle requires victim raw tx or victim tx hash"
                            .to_string(),
                    );
                }
            }
            WaveChannelKind::BuilderBundle => {
                let has_raw = !ctx.victim_raw_txs.is_empty()
                    || lock_unpoisoned(&self.victim_raw_tx).is_some();
                if (ctx.requires_victim_context || route.require_victim_context) && !has_raw {
                    return Err(
                        "builder_bundle_missing_victim_raw_tx: backrun requires signed victim raw tx"
                            .to_string(),
                    );
                }
            }
            WaveChannelKind::DryRun => {
                return Err("DryRun channel forbidden in LiveMultiChannelWaveSink".to_string());
            }
        }
        Ok(())
    }

    fn collect_api_key_secrets(&self, routes: &[ChannelRouteConfig]) -> Vec<String> {
        let mut secrets = Vec::new();
        if let Some(ref k) = self.api_key {
            if !k.trim().is_empty() {
                secrets.push(k.clone());
            }
        }
        if let Some(ref k) = self.flashbots_auth_private_key_hex {
            if !k.trim().is_empty() && !secrets.contains(k) {
                secrets.push(k.clone());
            }
        }
        for r in routes {
            if let Some(ref k) = r.api_key {
                if !k.trim().is_empty() && !secrets.contains(k) {
                    secrets.push(k.clone());
                }
            }
        }
        secrets
    }

    fn prepare_wave_for_dispatch(
        &self,
        candidate: &WaveCandidate,
        ctx: &SubmissionContext,
        clock: &dyn RuntimeClock,
    ) -> Result<PreparedLiveWave, Box<WaveDisposition>> {
        let pre_sign_ms = clock.now_unix_ms();

        // 1. Pre-sign `< 1 µs` quote dependency freshness check (R-07/R-08/R-09)
        let pre_check =
            self.validate_quote_dependencies(&build_dep_check_request(candidate, ctx, pre_sign_ms));
        if !pre_check.valid {
            return Err(Box::new(self.make_disposition(
                candidate,
                self.channel,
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

        // 2. Stage 6.5 fail-closed safety guards (dry_run forbidden, verified owner/cap/tipper/standing, mandatory followup!)
        if !self.safety_config.broadcast_enabled || self.safety_config.dry_run {
            return Err(Box::new(self.make_disposition(
                candidate,
                self.channel,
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
                self.channel,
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

        // 3. Resolve & fail-closed validate ALL target channels, host allowlists, auth credentials, & victim context BEFORE signing!
        let routes = match self.resolve_target_routes(ctx) {
            Ok(r) => r,
            Err(err) => {
                return Err(Box::new(self.make_disposition(
                    candidate,
                    self.channel,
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
        };
        let primary_channel = routes[0].channel;
        for route in &routes {
            if let Err(err) = self.validate_route_endpoint_and_credentials(route, ctx) {
                return Err(Box::new(self.make_disposition(
                    candidate,
                    route.channel,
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
            if route.channel == WaveChannelKind::BuilderBundle {
                let has_victim_raw = !ctx.victim_raw_txs.is_empty()
                    || lock_unpoisoned(&self.victim_raw_tx).is_some();
                let is_victim_backrun = ctx.requires_victim_context || has_victim_raw;
                let overlay_stream = ctx
                    .overlay_builder_stream
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let requires_origin_builder = overlay_stream.is_some()
                    || (!is_victim_backrun && !is_non_state_stream_name(&candidate.stream_name));
                if requires_origin_builder {
                    let matched = select_builder_endpoints_for_stream(
                        self.effective_builder_endpoints_for_route(route),
                        &candidate.stream_name,
                        is_victim_backrun,
                        overlay_stream,
                    );
                    if matched.is_empty() {
                        let origin_label = overlay_stream.unwrap_or(&candidate.stream_name);
                        emit_builder_receipt_logs(
                            self.receipt_logger.as_deref(),
                            candidate.target_block,
                            &candidate.stream_name,
                            candidate.nonce,
                            &[EndpointDispatchOutcome {
                                channel: WaveChannelKind::BuilderBundle,
                                endpoint_name: "none".to_string(),
                                http_status: None,
                                accepted: false,
                                timed_out: false,
                                post_send_unknown: false,
                                bundle_hash: None,
                                replacement_seq_number: None,
                                elapsed_ms: 0,
                                error: Some("missing_origin_builder_endpoint".to_string()),
                            }],
                            None,
                        );
                        return Err(Box::new(self.make_disposition(
                            candidate,
                            route.channel,
                            candidate.cancel_gen,
                            candidate.revision,
                            WaveDispositionKind::RejectedSafetyGuard,
                            None,
                            None,
                            None,
                            Some(format!(
                                "missing_origin_builder_endpoint: no configured builder endpoint matches private state-stream '{origin_label}'"
                            )),
                            false,
                        )));
                    }
                }
            }
        }

        // 3b. Multi-block OFA `maxFeePerGas` EIP-1559 headroom:
        //     When `ofa_target_block_span > 1` sends the same signed tx to `N .. N+span-1`
        //     (MEV-Share / MEV-Blocker SendBundle / SERVO Pass A without PropAMM overlay), lift
        //     `maxFeePerGas` to the EIP-1559 theoretical ceiling across `span` blocks (clamped by
        //     `max_gas_price_wei` and EOA balance minus reserve) so block `N+1` does not reject
        //     the tx with `maxFeePerGas < baseFee`. In CoinbaseTransfer mode (`priority_fee == 0`),
        //     this costs 0 extra wei on block `N`.
        let has_overlay_stream = ctx
            .overlay_builder_stream
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        let has_multi_block_ofa_route = routes.iter().any(|r| {
            matches!(r.channel, WaveChannelKind::MevShare | WaveChannelKind::Servo)
                || (r.channel == WaveChannelKind::MevBlocker
                    && r.mev_blocker_wire_mode == MevBlockerWireMode::SendBundle)
        });
        let effective_ofa_span = if has_multi_block_ofa_route && !has_overlay_stream {
            clamp_ofa_target_block_span(self.ofa_target_block_span)
        } else {
            1
        };
        let safety_max_gas_u128 =
            u128::try_from(self.safety_config.max_gas_price_wei).unwrap_or(u128::MAX);
        let owner_avail_wei = u128::try_from(safety_snapshot.owner_eth_balance_wei)
            .ok()
            .map(|bal| bal.saturating_sub(BRIBE_WALLET_RESERVE_WEI));
        let effective_max_fee_per_gas_wei = effective_max_fee_for_span(
            candidate.max_fee_per_gas_wei,
            candidate.max_priority_fee_per_gas_wei,
            candidate.gas_limit,
            effective_ofa_span,
            safety_max_gas_u128,
            owner_avail_wei,
        );
        if effective_max_fee_per_gas_wei != candidate.max_fee_per_gas_wei {
            if let Err(err) = validate_live_envelope(
                &self.safety_config,
                safety_snapshot.owner_eth_balance_wei,
                U256::ZERO,
                U256::from(effective_max_fee_per_gas_wei),
            ) {
                return Err(Box::new(self.make_disposition(
                    candidate,
                    primary_channel,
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
        }

        // 4. Require signer key & authoritative synced NonceManager allocation (`P0-13` fail-closed!)
        let Some(pk) = self.signer_private_key_hex.clone() else {
            return Err(Box::new(self.make_disposition(
                candidate,
                primary_channel,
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
        let exec_signer = match self.resolve_execution_signer("live channel requires signer_private_key_hex") {
            Ok(s) => s,
            Err(err) => {
                return Err(Box::new(self.make_disposition(
                    candidate,
                    primary_channel,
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
        let flashbots_auth_signer = match self.resolve_flashbots_auth_signer(&exec_signer) {
            Ok(s) => s,
            Err(err) => {
                return Err(Box::new(self.make_disposition(
                    candidate,
                    primary_channel,
                    candidate.cancel_gen,
                    candidate.revision,
                    WaveDispositionKind::ChannelError,
                    None,
                    None,
                    None,
                    Some(scrub_secret(
                        &err,
                        self.flashbots_auth_private_key_hex.as_deref(),
                    )),
                    false,
                )));
            }
        };
        let signer_addr = exec_signer.address();

        let (nonce, cancel_gen) = {
            let mut st = lock_unpoisoned(&self.order_state);
            let nonce = match st.try_allocate_nonce(signer_addr, candidate, true) {
                Ok(n) => n,
                Err(err) => {
                    return Err(Box::new(self.make_disposition(
                        candidate,
                        primary_channel,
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
            };
            let gen = st
                .current_cancel_gen(&candidate.logical_replacement_uuid)
                .max(candidate.cancel_gen);
            (nonce, gen)
        };

        // 5. Real deterministic EIP-1559 fast_sign stamping `first_wave_ready_at_ms` strictly POST-SIGN
        let signed = match sign_candidate_with_cached_signer(
            self.safety_config.chain_id,
            &exec_signer,
            candidate,
            nonce,
            effective_max_fee_per_gas_wei,
            clock,
        ) {
            Ok(s) => s,
            Err(err) => {
                lock_unpoisoned(&self.order_state).on_order_tx_dropped(
                    signer_addr,
                    candidate.target_block,
                    &candidate.logical_replacement_uuid,
                    nonce,
                );
                return Err(Box::new(self.make_disposition(
                    candidate,
                    primary_channel,
                    cancel_gen,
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

        // 6. C13.1 Same-Block Byte-Identical `arbTxHash` Idempotent Skip:
        //    Right AFTER deterministic signing and BEFORE reserving spend, mutating revision /
        //    `replacementSeqNumber`, or spawning HTTP dispatch, skip byte-exact identical signed
        //    transactions already active/in-flight for `(signer, target_block, logical_replacement_uuid)`.
        let idempotent_match = lock_unpoisoned(&self.order_state)
            .matching_active_or_in_flight_tx_hash(
                signer_addr,
                candidate.target_block,
                &candidate.logical_replacement_uuid,
                signed.tx_hash,
            );
        if let Some((active_channel, active_cancel_gen, active_revision, active_remote_unknown)) =
            idempotent_match
        {
            return Err(Box::new(self.make_disposition(
                candidate,
                active_channel,
                active_cancel_gen,
                active_revision,
                WaveDispositionKind::Submitted,
                Some(signed.first_wave_ready_at_ms),
                Some(signed.tx_hash),
                None,
                Some("idempotent_same_tx_hash_skipped".to_string()),
                active_remote_unknown,
            )));
        }

        // 7. Atomic session spend budget reservation BEFORE broadcast (`P0-12`)!
        let worst_gas_cost = U256::from(candidate.gas_limit)
            .saturating_mul(U256::from(effective_max_fee_per_gas_wei));
        let budget_opt = lock_unpoisoned(&self.spend_budget).clone();
        let Some(budget) = budget_opt else {
            lock_unpoisoned(&self.order_state).on_order_tx_dropped(
                signer_addr,
                candidate.target_block,
                &candidate.logical_replacement_uuid,
                nonce,
            );
            return Err(Box::new(self.make_disposition(
                candidate,
                primary_channel,
                cancel_gen,
                candidate.revision,
                WaveDispositionKind::RejectedSafetyGuard,
                None,
                None,
                None,
                Some(
                    "missing atomic SessionSpendBudget for live broadcast (set session_remaining_spend_wei via for_live_broadcast)"
                        .to_string(),
                ),
                false,
            )));
        };
        let spend_slot = NonceSpendSlotKey {
            signer: signer_addr,
            target_block: candidate.target_block,
            nonce,
        };
        let spend_reservation = match budget.try_reserve_for_nonce_slot(spend_slot, worst_gas_cost)
        {
            Ok(guard) => guard,
            Err(err) => {
                lock_unpoisoned(&self.order_state).on_order_tx_dropped(
                    signer_addr,
                    candidate.target_block,
                    &candidate.logical_replacement_uuid,
                    nonce,
                );
                return Err(Box::new(self.make_disposition(
                    candidate,
                    primary_channel,
                    cancel_gen,
                    candidate.revision,
                    WaveDispositionKind::RejectedSafetyGuard,
                    None,
                    None,
                    None,
                    Some(err.to_string()),
                    false,
                )));
            }
        };

        let revision = lock_unpoisoned(&self.order_state).next_revision(candidate.revision);

        // 8. Post-sign `< 1 µs` quote dependency freshness re-check (R-07/R-08/R-09)
        let post_check = self.validate_quote_dependencies(&build_dep_check_request(
            candidate,
            ctx,
            signed.first_wave_ready_at_ms,
        ));
        if !post_check.valid {
            spend_reservation.refund_definite_rejection();
            lock_unpoisoned(&self.order_state).on_order_tx_dropped(
                signer_addr,
                candidate.target_block,
                &candidate.logical_replacement_uuid,
                nonce,
            );
            return Err(Box::new(self.make_disposition(
                candidate,
                primary_channel,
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

        // 9. Pre-send freshness & cancellation floor check immediately before HTTP wire dispatch!
        let pre_send_ms = clock.now_unix_ms();
        let pre_send_check = self.validate_quote_dependencies(&build_dep_check_request(
            candidate,
            ctx,
            pre_send_ms,
        ));
        if !pre_send_check.valid {
            spend_reservation.refund_definite_rejection();
            lock_unpoisoned(&self.order_state).on_order_tx_dropped(
                signer_addr,
                candidate.target_block,
                &candidate.logical_replacement_uuid,
                nonce,
            );
            return Err(Box::new(self.make_disposition(
                candidate,
                primary_channel,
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
        {
            let mut st = lock_unpoisoned(&self.order_state);
            if st.is_revision_cancelled(&candidate.logical_replacement_uuid, revision)
                || st.current_cancel_gen(&candidate.logical_replacement_uuid) > cancel_gen
            {
                spend_reservation.refund_definite_rejection();
                st.on_order_tx_dropped(
                    signer_addr,
                    candidate.target_block,
                    &candidate.logical_replacement_uuid,
                    nonce,
                );
                return Err(Box::new(self.make_disposition(
                    candidate,
                    primary_channel,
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
            st.record_in_flight_dispatch(
                signer_addr,
                candidate.target_block,
                &candidate.logical_replacement_uuid,
                signed.tx_hash,
                signed.nonce,
                revision,
                primary_channel,
                cancel_gen,
            );
        }

        let wire_uuid = self.derive_wire_uuid_for_channel(
            primary_channel,
            &candidate.logical_replacement_uuid,
            cancel_gen,
        );
        let replacement_seq_number = self.next_replacement_seq.fetch_add(1, Ordering::Relaxed);
        Ok(PreparedLiveWave {
            signed,
            effective_max_fee_per_gas_wei,
            signer_addr,
            private_key_hex: pk,
            flashbots_auth_signer,
            routes,
            submission_context: ctx.clone(),
            primary_channel,
            cancel_gen,
            revision,
            wire_uuid,
            replacement_seq_number,
            submission_id: Self::next_submission_uuid(),
            spend_reservation: Some(spend_reservation),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn build_channel_requests_for_routes(
        &self,
        routes: &[ChannelRouteConfig],
        ctx: &SubmissionContext,
        stream_name: &str,
        signed_raw_tx_hex: &str,
        target_block: u64,
        logical_replacement_uuid: &str,
        cancel_gen: u32,
        replacement_seq_number: u64,
        auth_signer: &CachedSigner,
    ) -> Result<Vec<ChannelHttpRequest>, String> {
        let mut reqs = Vec::new();
        let ctx_victim_raw_hexes: Vec<String> = ctx
            .victim_raw_txs
            .iter()
            .filter(|b| !b.is_empty())
            .map(|b| format!("0x{}", hex::encode(b)))
            .collect();
        let ctx_victim_hash_hexes: Vec<String> = ctx
            .victim_tx_hashes
            .iter()
            .map(|h| format!("{h:#x}"))
            .collect();

        let has_overlay_stream = ctx
            .overlay_builder_stream
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        // Finite PropAMM quote overlays are valid strictly for `target_block` (`N+1`).
        let effective_ofa_span = if has_overlay_stream {
            1
        } else {
            clamp_ofa_target_block_span(self.ofa_target_block_span)
        };

        for route in routes {
            let wire_uuid = self.derive_wire_uuid_for_channel(
                route.channel,
                logical_replacement_uuid,
                cancel_gen,
            );
            match route.channel {
                WaveChannelKind::BuilderBundle => {
                    let victim_raws: Vec<String> = if !ctx_victim_raw_hexes.is_empty() {
                        ctx_victim_raw_hexes.clone()
                    } else if let Some(v) = lock_unpoisoned(&self.victim_raw_tx).clone() {
                        vec![v]
                    } else {
                        Vec::new()
                    };
                    let is_victim_backrun =
                        ctx.requires_victim_context || !victim_raws.is_empty();
                    let overlay_stream = ctx
                        .overlay_builder_stream
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let endpoints = select_builder_endpoints_for_stream(
                        self.effective_builder_endpoints_for_route(route),
                        stream_name,
                        is_victim_backrun,
                        overlay_stream,
                    );
                    let requires_origin_builder = overlay_stream.is_some()
                        || (!is_victim_backrun && !is_non_state_stream_name(stream_name));
                    if endpoints.is_empty() && requires_origin_builder {
                        let origin_label = overlay_stream.unwrap_or(stream_name);
                        return Err(format!(
                            "missing_origin_builder_endpoint: no configured builder endpoint matches private state-stream '{origin_label}'"
                        ));
                    }
                    for ep in endpoints {
                        let rep_seq = ep.supports_replacement_uuid.then_some(replacement_seq_number);
                        let body = if route.state_stream_atomic_mode && victim_raws.is_empty() {
                            if ep.supports_replacement_uuid {
                                build_safe_state_stream_bundle_json_rpc_with_seq(
                                    signed_raw_tx_hex,
                                    target_block,
                                    Some(&wire_uuid),
                                    rep_seq,
                                )?
                            } else {
                                build_safe_state_stream_bundle_json_rpc(
                                    signed_raw_tx_hex,
                                    target_block,
                                    None,
                                )?
                            }
                        } else {
                            let mut txs = victim_raws.clone();
                            txs.push(signed_raw_tx_hex.to_string());
                            let block_hex = format!("0x{target_block:x}");
                            match shape_builder_bundle_json_rpc_with_seq(
                                &txs,
                                &block_hex,
                                Some(&wire_uuid),
                                rep_seq,
                                None,
                                ep.supports_replacement_uuid,
                                ep.supports_reverting_tx_hashes,
                            )? {
                                Some(b) => b,
                                None => continue,
                            }
                        };
                        let flashbots_sig = if ep.auth_signer {
                            Some(fast_sign_flashbots_auth_header_cached(auth_signer, &body)?)
                        } else {
                            None
                        };
                        reqs.push(ChannelHttpRequest {
                            channel: WaveChannelKind::BuilderBundle,
                            endpoint_name: ep.name,
                            url: ep.url,
                            body,
                            expected_rpc_id: 1,
                            is_titan: ep.is_titan,
                            is_cancel_rpc: false,
                            replacement_seq_number: rep_seq,
                            flashbots_signature: flashbots_sig,
                            api_key: None,
                        });
                    }
                }
                WaveChannelKind::MevShare => {
                    let deduped_victims = if !ctx_victim_hash_hexes.is_empty() {
                        dedup_non_zero_mev_share_hashes(&ctx_victim_hash_hexes)
                    } else {
                        let guard = lock_unpoisoned(&self.victim_tx_hashes);
                        dedup_non_zero_mev_share_hashes(guard.as_slice())
                    };
                    let Some(kept_hash) = deduped_victims.first() else {
                        return Err(
                            "mev_share_missing_victim_tx_hashes: cannot encode mev_sendBundle without non-zero victim hashes"
                                .to_string(),
                        );
                    };
                    if deduped_victims.len() > 1 {
                        let dropped_count = deduped_victims.len().saturating_sub(1);
                        if let Some(logger) = self.receipt_logger.as_deref() {
                            let warn_line = format!(
                                "[searcher/mev-share-warn] target={target_block} stream={} wave_id={} kept={} dropped_count={dropped_count} reason=dedup_single_hash_enforced",
                                sanitize_log_token(stream_name),
                                sanitize_log_token(logical_replacement_uuid),
                                sanitize_log_token(kept_hash),
                            );
                            logger(&warn_line);
                        }
                    }
                    let privacy_builders = resolve_mev_share_privacy_builders(
                        ctx.overlay_builder_stream.as_deref(),
                        &route.mev_share_privacy_builders,
                        &route.mev_share_stream_builder_map,
                    )?;
                    let body = encode_mev_share_send_bundle_json_rpc_with_privacy_and_span(
                        std::slice::from_ref(kept_hash),
                        signed_raw_tx_hex,
                        target_block,
                        effective_ofa_span,
                        Some(&privacy_builders),
                    )?;
                    let flashbots_sig =
                        fast_sign_flashbots_auth_header_cached(auth_signer, &body)?;
                    reqs.push(ChannelHttpRequest {
                        channel: WaveChannelKind::MevShare,
                        endpoint_name: "flashbots-mev-share".to_string(),
                        url: route.endpoint_url.clone(),
                        body,
                        expected_rpc_id: 1,
                        is_titan: false,
                        is_cancel_rpc: false,
                        replacement_seq_number: None,
                        flashbots_signature: Some(flashbots_sig),
                        api_key: None,
                    });
                }
                WaveChannelKind::MevBlocker => match route.mev_blocker_wire_mode {
                    MevBlockerWireMode::SendRawTransaction => {
                        let rpc_id = self.next_rpc_id.fetch_add(1, Ordering::Relaxed);
                        let body =
                            encode_mev_blocker_send_raw_tx_json_rpc(rpc_id, signed_raw_tx_hex)?;
                        reqs.push(ChannelHttpRequest {
                            channel: WaveChannelKind::MevBlocker,
                            endpoint_name: "mev-blocker".to_string(),
                            url: route.endpoint_url.clone(),
                            body,
                            expected_rpc_id: rpc_id as i64,
                            is_titan: false,
                            is_cancel_rpc: false,
                            replacement_seq_number: None,
                            flashbots_signature: None,
                            api_key: route.api_key.clone().or_else(|| self.api_key.clone()),
                        });
                    }
                    MevBlockerWireMode::SendBundle => {
                        let mut txs = if !ctx_victim_raw_hexes.is_empty() {
                            ctx_victim_raw_hexes.clone()
                        } else if !ctx_victim_hash_hexes.is_empty() {
                            ctx_victim_hash_hexes.clone()
                        } else {
                            lock_unpoisoned(&self.victim_tx_hashes).clone()
                        };
                        if txs.is_empty() && route.require_victim_context {
                            return Err(
                                "mev_blocker_bundle_missing_victim_tx: SendBundle requires victim raw tx or hash"
                                    .to_string(),
                            );
                        }
                        txs.push(signed_raw_tx_hex.to_string());
                        let api_key = route.api_key.clone().or_else(|| self.api_key.clone());
                        for offset in 0..effective_ofa_span {
                            let rpc_id = self.next_rpc_id.fetch_add(1, Ordering::Relaxed);
                            let blk = target_block.saturating_add(offset);
                            let span_wire_uuid = if offset == 0 {
                                wire_uuid.clone()
                            } else {
                                self.derive_wire_uuid_for_channel(
                                    WaveChannelKind::MevBlocker,
                                    &format!("{logical_replacement_uuid}:span+{offset}"),
                                    cancel_gen,
                                )
                            };
                            let body = encode_mev_blocker_send_bundle_json_rpc(
                                rpc_id,
                                &txs,
                                blk,
                                Some(&span_wire_uuid),
                            )?;
                            reqs.push(ChannelHttpRequest {
                                channel: WaveChannelKind::MevBlocker,
                                endpoint_name: "mev-blocker".to_string(),
                                url: route.endpoint_url.clone(),
                                body,
                                expected_rpc_id: rpc_id as i64,
                                is_titan: false,
                                is_cancel_rpc: false,
                                replacement_seq_number: None,
                                flashbots_signature: None,
                                api_key: api_key.clone(),
                            });
                        }
                    }
                },
                WaveChannelKind::Servo => {
                    let victims = if !ctx_victim_raw_hexes.is_empty() {
                        ctx_victim_raw_hexes.clone()
                    } else if !ctx_victim_hash_hexes.is_empty() {
                        ctx_victim_hash_hexes.clone()
                    } else {
                        lock_unpoisoned(&self.victim_tx_hashes).clone()
                    };
                    if victims.is_empty() && route.require_victim_context {
                        return Err(
                            "servo_missing_victim_tx: SERVO backrun requires victim raw tx or hash"
                                .to_string(),
                        );
                    }
                    let api_key = route.api_key.clone().or_else(|| self.api_key.clone());
                    if route.require_api_key
                        && api_key
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .is_none()
                    {
                        return Err(
                            "servo_missing_api_key: SERVO channel requires API key".to_string()
                        );
                    }
                    for offset in 0..effective_ofa_span {
                        let rpc_id = self.next_rpc_id.fetch_add(1, Ordering::Relaxed);
                        let blk = target_block.saturating_add(offset);
                        let span_wire_uuid = if offset == 0 {
                            wire_uuid.clone()
                        } else {
                            self.derive_wire_uuid_for_channel(
                                WaveChannelKind::Servo,
                                &format!("{logical_replacement_uuid}:span+{offset}"),
                                cancel_gen,
                            )
                        };
                        let body = encode_servo_send_bundle_json_rpc(
                            rpc_id,
                            &victims,
                            signed_raw_tx_hex,
                            blk,
                            Some(&span_wire_uuid),
                        )?;
                        reqs.push(ChannelHttpRequest {
                            channel: WaveChannelKind::Servo,
                            endpoint_name: "servo".to_string(),
                            url: route.endpoint_url.clone(),
                            body,
                            expected_rpc_id: rpc_id as i64,
                            is_titan: false,
                            is_cancel_rpc: false,
                            replacement_seq_number: None,
                            flashbots_signature: None,
                            api_key: api_key.clone(),
                        });
                    }
                }
                WaveChannelKind::DryRun => {
                    return Err(
                        "LiveMultiChannelWaveSink cannot dispatch DryRun channel".to_string()
                    );
                }
            }
        }
        Ok(reqs)
    }

    fn finalize_dispatch_outcomes(
        &self,
        candidate: &WaveCandidate,
        prep: PreparedLiveWave,
        outcomes: &[EndpointDispatchOutcome],
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        finalize_dispatch_outcomes_shared(
            &self.order_state,
            &self.submission_contexts,
            self.followup.as_deref(),
            self.receipt_logger.as_deref(),
            self.checkpoint_emitter.as_deref(),
            candidate,
            prep,
            outcomes,
            clock.now_unix_ms(),
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "constructs WaveDisposition fields explicitly"
    )]
    fn make_disposition(
        &self,
        candidate: &WaveCandidate,
        channel: WaveChannelKind,
        cancel_gen: u32,
        revision: u64,
        kind: WaveDispositionKind,
        first_wave_ready_at_ms: Option<u64>,
        signed_tx_hash: Option<B256>,
        submission_id: Option<String>,
        reason: Option<String>,
        remote_order_unknown: bool,
    ) -> WaveDisposition {
        make_wave_disposition(
            candidate,
            channel,
            cancel_gen,
            revision,
            kind,
            first_wave_ready_at_ms,
            signed_tx_hash,
            submission_id,
            reason,
            remote_order_unknown,
        )
    }

    /// Async wave submission entry point with default `SubmissionContext` (zero thread blocking).
    pub async fn submit_wave_async(
        &self,
        candidate: &WaveCandidate,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        self.submit_wave_with_context_async(candidate, &SubmissionContext::default(), clock)
            .await
    }

    /// Async multi-channel wave submission with explicit immutable [`SubmissionContext`] (`P0-14`, `P1-03`).
    pub async fn submit_wave_with_context_async(
        &self,
        candidate: &WaveCandidate,
        ctx: &SubmissionContext,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        let mut prep = match self.prepare_wave_for_dispatch(candidate, ctx, clock) {
            Ok(p) => p,
            Err(disp) => {
                emit_cp5_disposition_checkpoint(
                    self.checkpoint_emitter.as_deref(),
                    candidate,
                    ctx,
                    &disp,
                    clock.now_unix_ms(),
                    (candidate.nonce > 0).then_some(candidate.nonce),
                    None,
                    None,
                );
                return *disp;
            }
        };
        let signed_raw_hex = format!("0x{}", hex::encode(&prep.signed.raw_tx));
        let reqs = match self.build_channel_requests_for_routes(
            &prep.routes,
            ctx,
            &candidate.stream_name,
            &signed_raw_hex,
            candidate.target_block,
            &candidate.logical_replacement_uuid,
            prep.cancel_gen,
            prep.replacement_seq_number,
            &prep.flashbots_auth_signer,
        ) {
            Ok(r) => r,
            Err(err) => {
                if let Some(res) = prep.spend_reservation.take() {
                    res.refund_definite_rejection();
                }
                {
                    let mut st = lock_unpoisoned(&self.order_state);
                    st.clear_in_flight_dispatch(
                        prep.signer_addr,
                        candidate.target_block,
                        &candidate.logical_replacement_uuid,
                        prep.revision,
                    );
                    st.on_order_tx_dropped(
                        prep.signer_addr,
                        candidate.target_block,
                        &candidate.logical_replacement_uuid,
                        prep.signed.nonce,
                    );
                }
                let disp = self.make_disposition(
                    candidate,
                    prep.primary_channel,
                    prep.cancel_gen,
                    prep.revision,
                    WaveDispositionKind::ChannelError,
                    Some(prep.signed.first_wave_ready_at_ms),
                    Some(prep.signed.tx_hash),
                    Some(prep.submission_id),
                    Some(scrub_secret(&err, Some(&prep.private_key_hex))),
                    false,
                );
                emit_cp5_disposition_checkpoint(
                    self.checkpoint_emitter.as_deref(),
                    candidate,
                    ctx,
                    &disp,
                    clock.now_unix_ms(),
                    Some(prep.signed.nonce),
                    None,
                    Some(prep.replacement_seq_number),
                );
                return disp;
            }
        };
        let mut secrets = self.collect_api_key_secrets(&prep.routes);
        secrets.push(prep.private_key_hex.clone());
        let outcomes = dispatch_http_requests(
            self.http_client.clone(),
            self.mev_blocker_transport.clone(),
            self.http_timeout_ms,
            reqs,
            secrets,
        )
        .await;
        self.finalize_dispatch_outcomes(candidate, prep, &outcomes, clock)
    }

    /// Non-blocking bounded wave dispatch onto dedicated `mev-submitter-io` runtime (`P1-03`).
    ///
    /// Returns immediately in microseconds so HTTP latency NEVER stalls `SearcherCore` head/cancel
    /// loops! Fails closed with `Err(WaveDisposition { kind: ChannelError })` if the bounded
    /// in-flight dispatch queue is saturated.
    pub fn submit_wave_nonblocking(
        self: &Arc<Self>,
        candidate: WaveCandidate,
        clock: Arc<dyn RuntimeClock>,
    ) -> Result<PendingWaveSubmission, Box<WaveDisposition>> {
        self.submit_wave_with_context_nonblocking(candidate, SubmissionContext::default(), clock)
    }

    /// Non-blocking bounded multi-channel wave dispatch with explicit [`SubmissionContext`] (`P1-03`, `P0-14`).
    pub fn submit_wave_with_context_nonblocking(
        self: &Arc<Self>,
        candidate: WaveCandidate,
        ctx: SubmissionContext,
        clock: Arc<dyn RuntimeClock>,
    ) -> Result<PendingWaveSubmission, Box<WaveDisposition>> {
        let Ok(permit) = Arc::clone(&self.async_dispatch_semaphore).try_acquire_owned() else {
            let disp = self.make_disposition(
                &candidate,
                self.channel,
                candidate.cancel_gen,
                candidate.revision,
                WaveDispositionKind::ChannelError,
                None,
                None,
                None,
                Some("submitter_io_queue_full".to_string()),
                false,
            );
            emit_cp5_disposition_checkpoint(
                self.checkpoint_emitter.as_deref(),
                &candidate,
                &ctx,
                &disp,
                clock.now_unix_ms(),
                (candidate.nonce > 0).then_some(candidate.nonce),
                None,
                None,
            );
            return Err(Box::new(disp));
        };
        let handle = match submitter_io_handle() {
            Ok(h) => h,
            Err(err) => {
                drop(permit);
                let disp = self.make_disposition(
                    &candidate,
                    self.channel,
                    candidate.cancel_gen,
                    candidate.revision,
                    WaveDispositionKind::ChannelError,
                    None,
                    None,
                    None,
                    Some(err),
                    false,
                );
                emit_cp5_disposition_checkpoint(
                    self.checkpoint_emitter.as_deref(),
                    &candidate,
                    &ctx,
                    &disp,
                    clock.now_unix_ms(),
                    (candidate.nonce > 0).then_some(candidate.nonce),
                    None,
                    None,
                );
                return Err(Box::new(disp));
            }
        };
        let slot = PendingSubmissionSlot::new();
        let slot_bg = Arc::clone(&slot);
        let sink = Arc::clone(self);
        let in_flight_guard = self.in_flight_http.enter();
        handle.spawn(async move {
            let _in_flight_guard = in_flight_guard;
            let _permit = permit;
            let disp = sink
                .submit_wave_with_context_async(&candidate, &ctx, clock.as_ref())
                .await;
            if let Some(ref hook) = sink.on_async_finalize {
                hook();
            }
            slot_bg.complete(Ok(disp));
        });
        Ok(PendingWaveSubmission { slot })
    }

    fn build_cancel_requests(
        &self,
        active: &ActiveSubmittedOrder,
        routes: &[ChannelRouteConfig],
        is_victim_backrun: bool,
        overlay_builder_stream: Option<&str>,
        auth_signer: &CachedSigner,
    ) -> Result<Vec<ChannelHttpRequest>, String> {
        let mut cancel_reqs = Vec::new();
        for route in routes {
            let wire_uuid = if route.channel == active.channel {
                active.wire_replacement_uuid.clone()
            } else {
                self.derive_wire_uuid_for_channel(
                    route.channel,
                    &active.logical_replacement_uuid,
                    active.cancel_gen,
                )
            };
            match route.channel {
                WaveChannelKind::BuilderBundle => {
                    let body = encode_builder_cancel_json_rpc(&wire_uuid)?;
                    let endpoints = select_builder_endpoints_for_stream(
                        self.effective_builder_endpoints_for_route(route),
                        &active.stream_name,
                        is_victim_backrun,
                        overlay_builder_stream,
                    );
                    for ep in endpoints {
                        if !ep.supports_cancel {
                            continue;
                        }
                        let flashbots_sig = if ep.auth_signer {
                            Some(fast_sign_flashbots_auth_header_cached(auth_signer, &body)?)
                        } else {
                            None
                        };
                        cancel_reqs.push(ChannelHttpRequest {
                            channel: WaveChannelKind::BuilderBundle,
                            endpoint_name: ep.name,
                            url: ep.url,
                            body: body.clone(),
                            expected_rpc_id: 1,
                            is_titan: false,
                            is_cancel_rpc: true,
                            replacement_seq_number: None,
                            flashbots_signature: flashbots_sig,
                            api_key: None,
                        });
                    }
                }
                WaveChannelKind::MevBlocker => {
                    assert_channel_endpoint_allowed(
                        PrivateChannelEndpointKind::MevBlocker,
                        &route.endpoint_url,
                        self.allow_localhost_for_tests,
                    )?;
                    let has_overlay = overlay_builder_stream
                        .map(str::trim)
                        .is_some_and(|s| !s.is_empty());
                    let effective_cancel_span = if has_overlay
                        || route.mev_blocker_wire_mode != MevBlockerWireMode::SendBundle
                    {
                        1
                    } else {
                        clamp_ofa_target_block_span(self.ofa_target_block_span)
                    };
                    let use_unique_ws_id =
                        self.mev_blocker_transport.is_some() || is_ws_url(&route.endpoint_url);
                    let api_key = route.api_key.clone().or_else(|| self.api_key.clone());
                    for offset in 0..effective_cancel_span {
                        let cancel_uuid = if offset == 0 {
                            wire_uuid.clone()
                        } else {
                            self.derive_wire_uuid_for_channel(
                                WaveChannelKind::MevBlocker,
                                &format!("{}:span+{offset}", active.logical_replacement_uuid),
                                active.cancel_gen,
                            )
                        };
                        let rpc_id = if use_unique_ws_id {
                            self.next_rpc_id.fetch_add(1, Ordering::Relaxed)
                        } else {
                            1
                        };
                        let body = encode_builder_cancel_json_rpc_with_id(rpc_id, &cancel_uuid)?;
                        cancel_reqs.push(ChannelHttpRequest {
                            channel: WaveChannelKind::MevBlocker,
                            endpoint_name: "mev-blocker".to_string(),
                            url: route.endpoint_url.clone(),
                            body,
                            expected_rpc_id: rpc_id as i64,
                            is_titan: false,
                            is_cancel_rpc: true,
                            replacement_seq_number: None,
                            flashbots_signature: None,
                            api_key: api_key.clone(),
                        });
                    }
                }
                // MEV-Share & SERVO 2.0 do not support eth_cancelBundle; evict local tracking & bump cancel_gen.
                WaveChannelKind::MevShare | WaveChannelKind::Servo | WaveChannelKind::DryRun => {}
            }
        }
        Ok(cancel_reqs)
    }

    fn resolve_inherited_context_and_routes(
        &self,
        logical_replacement_uuid: &str,
    ) -> Result<(SubmissionContext, Vec<ChannelRouteConfig>), String> {
        let inherited_ctx = lock_unpoisoned(&self.submission_contexts)
            .get(logical_replacement_uuid)
            .cloned()
            .unwrap_or_default();
        let routes = self.resolve_target_routes(&inherited_ctx)?;
        Ok((inherited_ctx, routes))
    }

    fn validate_revoke_or_replace_routes(
        &self,
        routes: &[ChannelRouteConfig],
        ctx: &SubmissionContext,
        is_replacement: bool,
    ) -> Result<(), String> {
        for route in routes {
            if is_replacement {
                self.validate_route_endpoint_and_credentials(route, ctx)?;
            } else {
                match route.channel {
                    WaveChannelKind::MevShare => {
                        assert_channel_endpoint_allowed(
                            PrivateChannelEndpointKind::MevShare,
                            &route.endpoint_url,
                            self.allow_localhost_for_tests,
                        )?;
                    }
                    WaveChannelKind::MevBlocker => {
                        assert_channel_endpoint_allowed(
                            PrivateChannelEndpointKind::MevBlocker,
                            &route.endpoint_url,
                            self.allow_localhost_for_tests,
                        )?;
                    }
                    WaveChannelKind::Servo => {
                        assert_channel_endpoint_allowed(
                            PrivateChannelEndpointKind::Servo,
                            &route.endpoint_url,
                            self.allow_localhost_for_tests,
                        )?;
                    }
                    WaveChannelKind::BuilderBundle | WaveChannelKind::DryRun => {}
                }
            }
        }
        Ok(())
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "finalizes Wave 2 replacement outcomes with checkpoint emission"
    )]
    fn finalize_replacement_outcomes(
        &self,
        req: &RevokeOrReplaceRequest,
        repl: &SignedWavePayload,
        primary_channel: WaveChannelKind,
        cur_gen: u32,
        wire_uuid: String,
        outcomes: &[EndpointDispatchOutcome],
        now_ms: u64,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        let raw_tx_hex = (self.receipt_logger.is_some() || self.checkpoint_emitter.is_some())
            .then(|| format!("0x{}", hex::encode(&repl.raw_tx)));
        emit_builder_receipt_logs(
            self.receipt_logger.as_deref(),
            req.target_block,
            &req.stream_name,
            repl.nonce,
            outcomes,
            raw_tx_hex.as_deref(),
        );
        emit_cp5_revoke_or_replace_outcomes(
            self.checkpoint_emitter.as_deref(),
            req,
            primary_channel,
            true,
            Some(repl.nonce),
            outcomes,
            raw_tx_hex.as_deref(),
            now_ms,
        );
        let any_accepted = outcomes.iter().any(|o| o.accepted);
        let any_unknown = outcomes.iter().any(|o| o.post_send_unknown || o.timed_out);
        let reported_channel = outcomes
            .iter()
            .find(|o| o.accepted)
            .map(|o| o.channel)
            .unwrap_or(primary_channel);
        if any_accepted || any_unknown {
            lock_unpoisoned(&self.order_state).record_replacement_outcome(
                crate::nonce::ReplacementOutcomeInput {
                    logical_replacement_uuid: &req.logical_replacement_uuid,
                    wire_replacement_uuid: wire_uuid,
                    target_block: req.target_block,
                    stream_name: &req.stream_name,
                    cancel_gen: cur_gen,
                    tx_hash: repl.tx_hash,
                    nonce: repl.nonce,
                    channel: reported_channel,
                    remote_unknown: any_unknown,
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
        Err(err_msg)
    }

    fn finalize_cancel_outcomes(
        &self,
        req: &RevokeOrReplaceRequest,
        outcomes: &[EndpointDispatchOutcome],
        now_ms: u64,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        emit_cp5_revoke_or_replace_outcomes(
            self.checkpoint_emitter.as_deref(),
            req,
            self.channel,
            false,
            None,
            outcomes,
            None,
            now_ms,
        );
        let any_accepted = outcomes.iter().any(|o| o.accepted);
        let any_unknown = outcomes.iter().any(|o| o.post_send_unknown || o.timed_out);
        if any_unknown {
            lock_unpoisoned(&self.order_state).mark_revoked(
                &req.logical_replacement_uuid,
                req.cancel_gen,
                true,
            );
            return Ok(RevokeOrReplaceOutcome::RemoteOrderUnknown);
        }
        if !any_accepted {
            // P0-13: Explicit JSON-RPC / HTTP rejection across ALL cancel endpoints MUST NOT
            // falsely return `Revoked` or evict the active order/nonce state! Preserve active
            // order, nonce, and stored SubmissionContext until reconciled on-chain.
            let details: Vec<String> = outcomes
                .iter()
                .map(|o| {
                    format!(
                        "{}:{}",
                        o.endpoint_name,
                        o.error.as_deref().unwrap_or("rejected")
                    )
                })
                .collect();
            return Err(format!(
                "cancel_rejected_by_all_channels:{}",
                if details.is_empty() {
                    "no_cancel_ack".to_string()
                } else {
                    details.join(";")
                }
            ));
        }
        lock_unpoisoned(&self.order_state).mark_revoked(
            &req.logical_replacement_uuid,
            req.cancel_gen,
            false,
        );
        lock_unpoisoned(&self.submission_contexts).remove(&req.logical_replacement_uuid);
        Ok(RevokeOrReplaceOutcome::Revoked)
    }

    /// Async Day-1 revocation / Wave 2 replacement entry point (`P0-13` + `P0-14`).
    pub async fn revoke_or_replace_async(
        &self,
        req: &RevokeOrReplaceRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        let pk = self
            .signer_private_key_hex
            .clone()
            .ok_or_else(|| "live revoke_or_replace requires signer_private_key_hex".to_string())?;
        let exec_signer = self
            .resolve_execution_signer("live revoke_or_replace requires signer_private_key_hex")?;
        let auth_signer = self.resolve_flashbots_auth_signer(&exec_signer)?;
        // P0-14: Inherit the original wave's stored SubmissionContext (target channels + victim
        // raw txs + victim tx hashes) instead of constructing `SubmissionContext::default()`.
        let (inherited_ctx, routes) =
            self.resolve_inherited_context_and_routes(&req.logical_replacement_uuid)?;
        self.validate_revoke_or_replace_routes(&routes, &inherited_ctx, req.replacement.is_some())?;

        // Wave 2 atomic replacement branch
        if let Some(ref repl) = req.replacement {
            let primary_channel = routes[0].channel;
            let cur_gen = {
                let st = lock_unpoisoned(&self.order_state);
                st.current_cancel_gen(&req.logical_replacement_uuid)
                    .max(req.cancel_gen)
            };
            let wire_uuid = self.derive_wire_uuid_for_channel(
                primary_channel,
                &req.logical_replacement_uuid,
                cur_gen,
            );
            let raw_hex = format!("0x{}", hex::encode(&repl.raw_tx));
            let rep_seq = self.next_replacement_seq.fetch_add(1, Ordering::Relaxed);
            let http_reqs = self.build_channel_requests_for_routes(
                &routes,
                &inherited_ctx,
                &req.stream_name,
                &raw_hex,
                req.target_block,
                &req.logical_replacement_uuid,
                cur_gen,
                rep_seq,
                &auth_signer,
            )?;
            let mut secrets = self.collect_api_key_secrets(&routes);
            secrets.push(pk);
            let outcomes = dispatch_http_requests(
                self.http_client.clone(),
                self.mev_blocker_transport.clone(),
                self.http_timeout_ms,
                http_reqs,
                secrets,
            )
            .await;
            return self.finalize_replacement_outcomes(
                req,
                repl,
                primary_channel,
                cur_gen,
                wire_uuid,
                &outcomes,
                clock.now_unix_ms(),
            );
        }

        // Pure revocation branch (withdrawal / TTL / disconnect)
        let active_opt = lock_unpoisoned(&self.order_state)
            .active_order(&req.logical_replacement_uuid)
            .cloned();
        let Some(active) = active_opt else {
            lock_unpoisoned(&self.order_state).mark_revoked(
                &req.logical_replacement_uuid,
                req.cancel_gen,
                false,
            );
            lock_unpoisoned(&self.submission_contexts).remove(&req.logical_replacement_uuid);
            emit_cp5_revoke_or_replace_single(
                self.checkpoint_emitter.as_deref(),
                req,
                self.channel,
                "cancel_already_finalized",
                "local",
                clock.now_unix_ms(),
                None,
                false,
                None,
                true,
                None,
            );
            return Ok(RevokeOrReplaceOutcome::AlreadyFinalized);
        };

        let is_victim_backrun =
            inherited_ctx.requires_victim_context || !inherited_ctx.victim_raw_txs.is_empty();
        let cancel_reqs = self.build_cancel_requests(
            &active,
            &routes,
            is_victim_backrun,
            inherited_ctx.overlay_builder_stream.as_deref(),
            &auth_signer,
        )?;
        if cancel_reqs.is_empty() {
            lock_unpoisoned(&self.order_state).mark_revoked(
                &req.logical_replacement_uuid,
                req.cancel_gen,
                false,
            );
            lock_unpoisoned(&self.submission_contexts).remove(&req.logical_replacement_uuid);
            emit_cp5_revoke_or_replace_single(
                self.checkpoint_emitter.as_deref(),
                req,
                active.channel,
                "cancel_local",
                "local",
                clock.now_unix_ms(),
                Some(active.nonce),
                false,
                None,
                true,
                None,
            );
            return Ok(RevokeOrReplaceOutcome::Revoked);
        }

        let mut secrets = self.collect_api_key_secrets(&routes);
        secrets.push(pk);
        let outcomes = dispatch_http_requests(
            self.http_client.clone(),
            self.mev_blocker_transport.clone(),
            self.http_timeout_ms,
            cancel_reqs,
            secrets,
        )
        .await;
        self.finalize_cancel_outcomes(req, &outcomes, clock.now_unix_ms())
    }

    fn submit_wave_with_context_nonblocking_http(
        &self,
        candidate: &WaveCandidate,
        ctx: &SubmissionContext,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        let Ok(permit) = Arc::clone(&self.async_dispatch_semaphore).try_acquire_owned() else {
            let disp = self.make_disposition(
                candidate,
                self.channel,
                candidate.cancel_gen,
                candidate.revision,
                WaveDispositionKind::ChannelError,
                None,
                None,
                None,
                Some("submitter_io_queue_full".to_string()),
                false,
            );
            emit_cp5_disposition_checkpoint(
                self.checkpoint_emitter.as_deref(),
                candidate,
                ctx,
                &disp,
                clock.now_unix_ms(),
                (candidate.nonce > 0).then_some(candidate.nonce),
                None,
                None,
            );
            return disp;
        };
        let handle = match submitter_io_handle() {
            Ok(h) => h,
            Err(err) => {
                drop(permit);
                let disp = self.make_disposition(
                    candidate,
                    self.channel,
                    candidate.cancel_gen,
                    candidate.revision,
                    WaveDispositionKind::ChannelError,
                    None,
                    None,
                    None,
                    Some(err),
                    false,
                );
                emit_cp5_disposition_checkpoint(
                    self.checkpoint_emitter.as_deref(),
                    candidate,
                    ctx,
                    &disp,
                    clock.now_unix_ms(),
                    (candidate.nonce > 0).then_some(candidate.nonce),
                    None,
                    None,
                );
                return disp;
            }
        };

        let mut prep = match self.prepare_wave_for_dispatch(candidate, ctx, clock) {
            Ok(p) => p,
            Err(disp) => {
                drop(permit);
                emit_cp5_disposition_checkpoint(
                    self.checkpoint_emitter.as_deref(),
                    candidate,
                    ctx,
                    &disp,
                    clock.now_unix_ms(),
                    (candidate.nonce > 0).then_some(candidate.nonce),
                    None,
                    None,
                );
                return *disp;
            }
        };
        let signed_raw_hex = format!("0x{}", hex::encode(&prep.signed.raw_tx));
        let reqs = match self.build_channel_requests_for_routes(
            &prep.routes,
            ctx,
            &candidate.stream_name,
            &signed_raw_hex,
            candidate.target_block,
            &candidate.logical_replacement_uuid,
            prep.cancel_gen,
            prep.replacement_seq_number,
            &prep.flashbots_auth_signer,
        ) {
            Ok(r) => r,
            Err(err) => {
                if let Some(res) = prep.spend_reservation.take() {
                    res.refund_definite_rejection();
                }
                {
                    let mut st = lock_unpoisoned(&self.order_state);
                    st.clear_in_flight_dispatch(
                        prep.signer_addr,
                        candidate.target_block,
                        &candidate.logical_replacement_uuid,
                        prep.revision,
                    );
                    st.on_order_tx_dropped(
                        prep.signer_addr,
                        candidate.target_block,
                        &candidate.logical_replacement_uuid,
                        prep.signed.nonce,
                    );
                }
                drop(permit);
                let disp = self.make_disposition(
                    candidate,
                    prep.primary_channel,
                    prep.cancel_gen,
                    prep.revision,
                    WaveDispositionKind::ChannelError,
                    Some(prep.signed.first_wave_ready_at_ms),
                    Some(prep.signed.tx_hash),
                    Some(prep.submission_id),
                    Some(scrub_secret(&err, Some(&prep.private_key_hex))),
                    false,
                );
                emit_cp5_disposition_checkpoint(
                    self.checkpoint_emitter.as_deref(),
                    candidate,
                    ctx,
                    &disp,
                    clock.now_unix_ms(),
                    Some(prep.signed.nonce),
                    None,
                    Some(prep.replacement_seq_number),
                );
                return disp;
            }
        };

        let immediate_disp = self.make_disposition(
            candidate,
            prep.primary_channel,
            prep.cancel_gen,
            prep.revision,
            WaveDispositionKind::Submitted,
            Some(prep.signed.first_wave_ready_at_ms),
            Some(prep.signed.tx_hash),
            Some(prep.submission_id.clone()),
            None,
            false,
        );

        // Preserve SubmissionContext synchronously so concurrent Wave 2 replacements or
        // inspection immediately observe target channels & victim txs while HTTP is in flight.
        // `finalize_dispatch_outcomes_shared` removes it on definite rejection if no active order
        // exists for this `logical_replacement_uuid`.
        lock_unpoisoned(&self.submission_contexts).insert(
            candidate.logical_replacement_uuid.clone(),
            prep.submission_context.clone(),
        );

        let client = self.http_client.clone();
        let mev_blocker_transport = self.mev_blocker_transport.clone();
        let timeout_ms = self.http_timeout_ms;
        let mut secrets = self.collect_api_key_secrets(&prep.routes);
        secrets.push(prep.private_key_hex.clone());
        let order_state = Arc::clone(&self.order_state);
        let submission_contexts = Arc::clone(&self.submission_contexts);
        let followup = self.followup.clone();
        let receipt_logger = self.receipt_logger.clone();
        let checkpoint_emitter = self.checkpoint_emitter.clone();
        let on_async_finalize = self.on_async_finalize.clone();
        let candidate_owned = candidate.clone();
        let dispatch_started_ms = clock.now_unix_ms();
        let in_flight_guard = self.in_flight_http.enter();

        handle.spawn(async move {
            let _in_flight_guard = in_flight_guard;
            let _permit = permit;
            let outcomes =
                dispatch_http_requests(client, mev_blocker_transport, timeout_ms, reqs, secrets)
                    .await;
            let settled_disp = finalize_dispatch_outcomes_shared(
                &order_state,
                &submission_contexts,
                followup.as_deref(),
                receipt_logger.as_deref(),
                checkpoint_emitter.as_deref(),
                &candidate_owned,
                prep,
                &outcomes,
                dispatch_started_ms,
            );
            drop(settled_disp);
            if let Some(hook) = on_async_finalize {
                hook();
            }
        });

        immediate_disp
    }

    /// Multi-channel submission entry point with explicit [`SubmissionContext`] (`P0-14`).
    ///
    /// When [`Self::with_nonblocking_http_dispatch`] is enabled, prepares and signs synchronously
    /// (`< 100 µs`) and spawns ONLY the HTTP relay dispatch + outcome finalization onto
    /// `mev-submitter-io`, returning immediately without blocking the caller thread.
    pub fn submit_wave_with_context(
        &self,
        candidate: &WaveCandidate,
        ctx: &SubmissionContext,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        if self.nonblocking_http_dispatch {
            return self.submit_wave_with_context_nonblocking_http(candidate, ctx, clock);
        }
        let mut prep = match self.prepare_wave_for_dispatch(candidate, ctx, clock) {
            Ok(p) => p,
            Err(disp) => {
                emit_cp5_disposition_checkpoint(
                    self.checkpoint_emitter.as_deref(),
                    candidate,
                    ctx,
                    &disp,
                    clock.now_unix_ms(),
                    (candidate.nonce > 0).then_some(candidate.nonce),
                    None,
                    None,
                );
                return *disp;
            }
        };
        let signed_raw_hex = format!("0x{}", hex::encode(&prep.signed.raw_tx));
        let reqs = match self.build_channel_requests_for_routes(
            &prep.routes,
            ctx,
            &candidate.stream_name,
            &signed_raw_hex,
            candidate.target_block,
            &candidate.logical_replacement_uuid,
            prep.cancel_gen,
            prep.replacement_seq_number,
            &prep.flashbots_auth_signer,
        ) {
            Ok(r) => r,
            Err(err) => {
                if let Some(res) = prep.spend_reservation.take() {
                    res.refund_definite_rejection();
                }
                {
                    let mut st = lock_unpoisoned(&self.order_state);
                    st.clear_in_flight_dispatch(
                        prep.signer_addr,
                        candidate.target_block,
                        &candidate.logical_replacement_uuid,
                        prep.revision,
                    );
                    st.on_order_tx_dropped(
                        prep.signer_addr,
                        candidate.target_block,
                        &candidate.logical_replacement_uuid,
                        prep.signed.nonce,
                    );
                }
                let disp = self.make_disposition(
                    candidate,
                    prep.primary_channel,
                    prep.cancel_gen,
                    prep.revision,
                    WaveDispositionKind::ChannelError,
                    Some(prep.signed.first_wave_ready_at_ms),
                    Some(prep.signed.tx_hash),
                    Some(prep.submission_id),
                    Some(scrub_secret(&err, Some(&prep.private_key_hex))),
                    false,
                );
                emit_cp5_disposition_checkpoint(
                    self.checkpoint_emitter.as_deref(),
                    candidate,
                    ctx,
                    &disp,
                    clock.now_unix_ms(),
                    Some(prep.signed.nonce),
                    None,
                    Some(prep.replacement_seq_number),
                );
                return disp;
            }
        };

        let client = self.http_client.clone();
        let mev_blocker_transport = self.mev_blocker_transport.clone();
        let timeout_ms = self.http_timeout_ms;
        let mut secrets = self.collect_api_key_secrets(&prep.routes);
        secrets.push(prep.private_key_hex.clone());
        let outcomes = match run_on_submitter_io(async move {
            dispatch_http_requests(client, mev_blocker_transport, timeout_ms, reqs, secrets).await
        }) {
            Ok(o) => o,
            Err(err) => {
                // Worker channel dropped AFTER we spawned HTTP dispatch -> treat conservatively as RemoteOrderUnknown!
                let target_expired = {
                    let mut st = lock_unpoisoned(&self.order_state);
                    st.clear_in_flight_dispatch(
                        prep.signer_addr,
                        candidate.target_block,
                        &candidate.logical_replacement_uuid,
                        prep.revision,
                    );
                    let expired = st.is_target_block_expired(candidate.target_block);
                    let nonce_confirmed = st.is_nonce_confirmed(prep.signer_addr, prep.signed.nonce);
                    if expired && !nonce_confirmed {
                        if let Some(res) = prep.spend_reservation.take() {
                            res.refund_definite_rejection();
                        }
                    } else {
                        let committed_wei = prep
                            .spend_reservation
                            .take()
                            .map(SpendReservationGuard::commit_returning_delta)
                            .unwrap_or(U256::ZERO);
                        st.record_remote_order_unknown(
                            candidate,
                            prep.wire_uuid.clone(),
                            prep.cancel_gen,
                            prep.revision,
                            prep.signed.nonce,
                            prep.signed.tx_hash,
                            prep.primary_channel,
                        );
                        if !expired {
                            st.record_order_committed_spend(
                                prep.signer_addr,
                                candidate.target_block,
                                &candidate.logical_replacement_uuid,
                                committed_wei,
                            );
                        }
                    }
                    expired
                };
                if !target_expired {
                    lock_unpoisoned(&self.submission_contexts).insert(
                        candidate.logical_replacement_uuid.clone(),
                        prep.submission_context.clone(),
                    );
                }
                let disp = self.make_disposition(
                    candidate,
                    prep.primary_channel,
                    prep.cancel_gen,
                    prep.revision,
                    WaveDispositionKind::RemoteOrderUnknown,
                    Some(prep.signed.first_wave_ready_at_ms),
                    Some(prep.signed.tx_hash),
                    Some(prep.submission_id),
                    Some(err),
                    true,
                );
                emit_cp5_disposition_checkpoint(
                    self.checkpoint_emitter.as_deref(),
                    candidate,
                    ctx,
                    &disp,
                    clock.now_unix_ms(),
                    Some(prep.signed.nonce),
                    None,
                    Some(prep.replacement_seq_number),
                );
                return disp;
            }
        };
        self.finalize_dispatch_outcomes(candidate, prep, &outcomes, clock)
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
        let signer = self.resolve_execution_signer("live sign_wave requires signer_private_key_hex")?;
        let nonce = lock_unpoisoned(&self.order_state).try_allocate_nonce(
            signer.address(),
            candidate,
            self.safety_config.broadcast_enabled,
        )?;
        sign_candidate_with_cached_signer(
            self.safety_config.chain_id,
            &signer,
            candidate,
            nonce,
            candidate.max_fee_per_gas_wei,
            clock,
        )
    }

    fn submit_wave(&self, candidate: &WaveCandidate, clock: &dyn RuntimeClock) -> WaveDisposition {
        self.submit_wave_with_context(candidate, &SubmissionContext::default(), clock)
    }

    fn submit_wave_with_context(
        &self,
        candidate: &WaveCandidate,
        ctx: &SubmissionContext,
        clock: &dyn RuntimeClock,
    ) -> WaveDisposition {
        LiveMultiChannelWaveSink::submit_wave_with_context(self, candidate, ctx, clock)
    }

    fn revoke_or_replace(
        &self,
        req: &RevokeOrReplaceRequest,
        clock: &dyn RuntimeClock,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        let pk = self
            .signer_private_key_hex
            .clone()
            .ok_or_else(|| "live revoke_or_replace requires signer_private_key_hex".to_string())?;
        let exec_signer = self
            .resolve_execution_signer("live revoke_or_replace requires signer_private_key_hex")?;
        let auth_signer = self.resolve_flashbots_auth_signer(&exec_signer)?;
        // P0-14: Inherit the original wave's stored SubmissionContext (target channels + victim
        // raw txs + victim tx hashes) instead of constructing `SubmissionContext::default()`.
        let (inherited_ctx, routes) =
            self.resolve_inherited_context_and_routes(&req.logical_replacement_uuid)?;
        self.validate_revoke_or_replace_routes(&routes, &inherited_ctx, req.replacement.is_some())?;

        if let Some(ref repl) = req.replacement {
            let primary_channel = routes[0].channel;
            let cur_gen = {
                let st = lock_unpoisoned(&self.order_state);
                st.current_cancel_gen(&req.logical_replacement_uuid)
                    .max(req.cancel_gen)
            };
            let wire_uuid = self.derive_wire_uuid_for_channel(
                primary_channel,
                &req.logical_replacement_uuid,
                cur_gen,
            );
            let raw_hex = format!("0x{}", hex::encode(&repl.raw_tx));
            let rep_seq = self.next_replacement_seq.fetch_add(1, Ordering::Relaxed);
            let http_reqs = self.build_channel_requests_for_routes(
                &routes,
                &inherited_ctx,
                &req.stream_name,
                &raw_hex,
                req.target_block,
                &req.logical_replacement_uuid,
                cur_gen,
                rep_seq,
                &auth_signer,
            )?;
            let client = self.http_client.clone();
            let mev_blocker_transport = self.mev_blocker_transport.clone();
            let timeout_ms = self.http_timeout_ms;
            let mut secrets = self.collect_api_key_secrets(&routes);
            secrets.push(pk);
            let outcomes = run_on_submitter_io(async move {
                dispatch_http_requests(
                    client,
                    mev_blocker_transport,
                    timeout_ms,
                    http_reqs,
                    secrets,
                )
                .await
            })?;
            return self.finalize_replacement_outcomes(
                req,
                repl,
                primary_channel,
                cur_gen,
                wire_uuid,
                &outcomes,
                clock.now_unix_ms(),
            );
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
            lock_unpoisoned(&self.submission_contexts).remove(&req.logical_replacement_uuid);
            emit_cp5_revoke_or_replace_single(
                self.checkpoint_emitter.as_deref(),
                req,
                self.channel,
                "cancel_already_finalized",
                "local",
                clock.now_unix_ms(),
                None,
                false,
                None,
                true,
                None,
            );
            return Ok(RevokeOrReplaceOutcome::AlreadyFinalized);
        };

        let is_victim_backrun =
            inherited_ctx.requires_victim_context || !inherited_ctx.victim_raw_txs.is_empty();
        let cancel_reqs = self.build_cancel_requests(
            &active,
            &routes,
            is_victim_backrun,
            inherited_ctx.overlay_builder_stream.as_deref(),
            &auth_signer,
        )?;
        if cancel_reqs.is_empty() {
            lock_unpoisoned(&self.order_state).mark_revoked(
                &req.logical_replacement_uuid,
                req.cancel_gen,
                false,
            );
            lock_unpoisoned(&self.submission_contexts).remove(&req.logical_replacement_uuid);
            emit_cp5_revoke_or_replace_single(
                self.checkpoint_emitter.as_deref(),
                req,
                active.channel,
                "cancel_local",
                "local",
                clock.now_unix_ms(),
                Some(active.nonce),
                false,
                None,
                true,
                None,
            );
            return Ok(RevokeOrReplaceOutcome::Revoked);
        }

        let client = self.http_client.clone();
        let mev_blocker_transport = self.mev_blocker_transport.clone();
        let timeout_ms = self.http_timeout_ms;
        let mut secrets = self.collect_api_key_secrets(&routes);
        secrets.push(pk);
        let outcomes = run_on_submitter_io(async move {
            dispatch_http_requests(
                client,
                mev_blocker_transport,
                timeout_ms,
                cancel_reqs,
                secrets,
            )
            .await
        })?;
        self.finalize_cancel_outcomes(req, &outcomes, clock.now_unix_ms())
    }

    fn sync_onchain_nonce(&self, onchain_pending_nonce: u64) -> Result<(), String> {
        LiveMultiChannelWaveSink::sync_onchain_nonce(self, onchain_pending_nonce)
    }

    fn allocate_nonce_for_candidate(&self, candidate: &WaveCandidate) -> Result<u64, String> {
        LiveMultiChannelWaveSink::allocate_nonce_for_candidate(self, candidate)
    }

    fn on_tx_confirmed(&self, nonce: u64) {
        LiveMultiChannelWaveSink::on_tx_confirmed(self, nonce);
    }

    fn on_tx_dropped(&self, nonce: u64) {
        LiveMultiChannelWaveSink::on_tx_dropped(self, nonce);
    }
}

struct PreparedLiveWave {
    signed: SignedWavePayload,
    effective_max_fee_per_gas_wei: u128,
    signer_addr: Address,
    private_key_hex: String,
    flashbots_auth_signer: Arc<CachedSigner>,
    routes: Vec<ChannelRouteConfig>,
    submission_context: SubmissionContext,
    primary_channel: WaveChannelKind,
    cancel_gen: u32,
    revision: u64,
    wire_uuid: String,
    replacement_seq_number: u64,
    submission_id: String,
    spend_reservation: Option<SpendReservationGuard>,
}

/// Returns `true` for canonical non-StateStream source stream labels (`BlockScan`,
/// `PublicMempool`, `Claim`, `MevShare`, `MevBlocker`, `Servo`) that MUST preserve full
/// multi-builder fan-out on `WaveChannelKind::BuilderBundle`.
fn is_non_state_stream_name(stream_name: &str) -> bool {
    let norm = stream_name.trim().to_ascii_lowercase();
    norm.is_empty()
        || matches!(
            norm.as_str(),
            "block-scan"
                | "block_scan"
                | "blockscan"
                | "public-mempool"
                | "public_mempool"
                | "publicmempool"
                | "mempool"
                | "claim"
                | "mev-share"
                | "mev_share"
                | "mevshare"
                | "mev-blocker"
                | "mev_blocker"
                | "mevblocker"
                | "servo"
        )
}

fn normalized_builder_token(raw: &str) -> String {
    raw.trim()
        .to_ascii_lowercase()
        .split(['-', '_', ':', '/', ' '])
        .next()
        .unwrap_or("")
        .to_string()
}

/// Routes `StateStream` private orderflow waves AND PropAMM-overlay victim waves
/// (`overlay_builder_stream == Some(ov_stream)`) exclusively to the originating builder endpoint(s)
/// matching that stream (e.g. `"titan-eu"` -> `titan`, `"bombora"` -> `bombora`), while preserving
/// full multi-builder fan-out for pure public-pool victim backruns (`overlay_builder_stream == None`)
/// and non-`StateStream` sources (`BlockScan`, `PublicMempool`, `Claim`).
///
/// C13.1 P0-2 + C13.3 Fail-Closed Invariant: whenever `overlay_builder_stream` is `Some(s)`
/// (non-empty) OR for private `StateStream` waves (`!is_victim_backrun &&
/// !is_non_state_stream_name(stream_name)`), if NO configured builder endpoint matches, returns
/// `Vec::new()` (NEVER leaks private PropAMM state to unrelated builders, even when
/// `is_victim_backrun == true` or `endpoints.len() == 1`!).
fn select_builder_endpoints_for_stream(
    endpoints: Vec<BuilderEndpointConfig>,
    stream_name: &str,
    is_victim_backrun: bool,
    overlay_builder_stream: Option<&str>,
) -> Vec<BuilderEndpointConfig> {
    let explicit_overlay = overlay_builder_stream
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target_stream = match explicit_overlay {
        Some(ov_stream) => ov_stream,
        None => {
            if is_victim_backrun || is_non_state_stream_name(stream_name) {
                return endpoints;
            }
            stream_name
        }
    };
    let stream_norm = target_stream.trim().to_ascii_lowercase();
    let stream_prefix = normalized_builder_token(&stream_norm);
    if stream_prefix.is_empty() {
        return if explicit_overlay.is_some() {
            Vec::new()
        } else {
            endpoints
        };
    }

    let exact: Vec<BuilderEndpointConfig> = endpoints
        .iter()
        .filter(|ep| ep.name.trim().to_ascii_lowercase() == stream_norm)
        .cloned()
        .collect();
    if !exact.is_empty() {
        return exact;
    }

    endpoints
        .into_iter()
        .filter(|ep| {
            let ep_norm = ep.name.trim().to_ascii_lowercase();
            let ep_prefix = normalized_builder_token(&ep_norm);
            ep_prefix == stream_prefix
                || (ep.is_titan && stream_prefix == "titan")
                || (ep_norm.starts_with(&stream_prefix)
                    && ep_norm
                        .as_bytes()
                        .get(stream_prefix.len())
                        .is_some_and(|b| !b.is_ascii_alphanumeric()))
        })
        .collect()
}

fn is_zero_or_empty_hash_hex(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    body.is_empty() || body.bytes().all(|b| b == b'0')
}

/// Deduplicates non-zero MEV-Share victim hashes case-insensitively while preserving order
/// so the outer SSE `hint_hash` (index 0) is always retained first.
fn dedup_non_zero_mev_share_hashes(raw_hashes: &[String]) -> Vec<String> {
    let mut deduped = Vec::with_capacity(raw_hashes.len());
    for raw in raw_hashes {
        let trimmed = raw.trim();
        if is_zero_or_empty_hash_hex(trimmed) {
            continue;
        }
        let normalized = trimmed.to_ascii_lowercase();
        if !deduped.contains(&normalized) {
            deduped.push(normalized);
        }
    }
    deduped
}

fn sanitize_log_token(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '\r' | '\n' | '\t') {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out
}

fn channel_log_label(channel: WaveChannelKind) -> &'static str {
    match channel {
        WaveChannelKind::BuilderBundle => "builder_bundle",
        WaveChannelKind::MevShare => "mev_share",
        WaveChannelKind::MevBlocker => "mev_blocker",
        WaveChannelKind::Servo => "servo",
        WaveChannelKind::DryRun => "dry_run",
    }
}

/// Emits one structured single-line `[searcher/builder-receipt]` record per builder endpoint
/// after real HTTP responses arrive (NEVER logging raw signed tx hex or auth signatures/keys).
fn emit_builder_receipt_logs(
    receipt_logger: Option<&(dyn Fn(&str) + Send + Sync)>,
    target_block: u64,
    stream_name: &str,
    nonce: u64,
    outcomes: &[EndpointDispatchOutcome],
    signed_raw_tx_hex: Option<&str>,
) {
    let Some(logger) = receipt_logger else {
        return;
    };
    let stream = sanitize_log_token(stream_name);
    for outcome in outcomes {
        let builder = sanitize_log_token(&outcome.endpoint_name);
        let channel = channel_log_label(outcome.channel);
        let status_str = outcome
            .http_status
            .map(|s| s.to_string())
            .unwrap_or_else(|| "none".to_string());
        let bundle_hash_str = outcome.bundle_hash.as_deref().unwrap_or("none");
        let rep_seq_str = outcome
            .replacement_seq_number
            .map(|s| s.to_string())
            .unwrap_or_else(|| "none".to_string());
        let err_clean = outcome
            .error
            .as_deref()
            .map(|e| {
                let scrubbed = scrub_secret(e, signed_raw_tx_hex);
                sanitize_log_token(&scrubbed)
            })
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "none".to_string());
        let line = format!(
            "[searcher/builder-receipt] target={target_block} stream={stream} channel={channel} builder={builder} httpStatus={status_str} accepted={} bundleHash={bundle_hash_str} nonce={nonce} repSeq={rep_seq_str} elapsedMs={} error={err_clean}",
            outcome.accepted, outcome.elapsed_ms,
        );
        logger(&line);
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "constructs WaveDisposition fields explicitly"
)]
fn make_wave_disposition(
    candidate: &WaveCandidate,
    channel: WaveChannelKind,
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
        channel,
        kind,
        first_wave_ready_at_ms,
        signed_tx_hash,
        submission_id,
        reason,
        remote_order_unknown,
    }
}

fn infer_checkpoint_source_for_wave(
    stream_name: &str,
    channel: WaveChannelKind,
) -> CheckpointSource {
    if !stream_name.trim().is_empty() {
        return CheckpointSource::from_str_lossy(stream_name);
    }
    match channel {
        WaveChannelKind::MevShare => CheckpointSource::MevShare,
        WaveChannelKind::MevBlocker => CheckpointSource::MevBlocker,
        WaveChannelKind::Servo => CheckpointSource::Servo,
        WaveChannelKind::BuilderBundle | WaveChannelKind::DryRun => CheckpointSource::BlockScan,
    }
}

fn infer_scale_down_bps_from_uuid(logical_replacement_uuid: &str) -> Option<u16> {
    let lower = logical_replacement_uuid.trim().to_ascii_lowercase();
    for seg in lower.split(':') {
        let base = seg.split('#').next().unwrap_or(seg);
        if let Some(rest) = base.strip_prefix("scale") {
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(bps) = rest.parse::<u16>() {
                    if bps > 0 {
                        return Some(bps);
                    }
                }
            }
        }
    }
    None
}

fn infer_maker_slot_from_uuid(
    logical_replacement_uuid: &str,
    source: CheckpointSource,
) -> String {
    let lower = logical_replacement_uuid.trim().to_ascii_lowercase();
    let mut slot_tag: Option<String> = None;
    let mut scale_tag: Option<String> = None;
    for seg in lower.split(':') {
        let base = seg.split('#').next().unwrap_or(seg);
        if let Some(rest) = base.strip_prefix("slot") {
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                slot_tag = Some(if rest == "0" {
                    "slot0".to_string()
                } else {
                    format!("slot{rest}")
                });
            }
        } else if let Some(rest) = base.strip_prefix("scale") {
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                scale_tag = Some(format!("scale{rest}"));
            }
        }
    }
    if let Some(scale) = scale_tag {
        let base_slot = slot_tag.unwrap_or_else(|| "slot0".to_string());
        return format!("{base_slot}-{scale}");
    }
    if let Some(slot) = slot_tag {
        return slot;
    }
    if lower.contains(":overlay:") || lower.contains("passb") {
        return "passB".to_string();
    }
    if lower.contains(":base:") || lower.contains("passa") {
        return "passA".to_string();
    }
    match source {
        CheckpointSource::StateStream => "slot0".to_string(),
        CheckpointSource::PublicMempool
        | CheckpointSource::MevShare
        | CheckpointSource::Servo
        | CheckpointSource::MevBlocker => "passA".to_string(),
        CheckpointSource::BlockScan => "block-scan".to_string(),
        CheckpointSource::Claim => "claim".to_string(),
    }
}

/// Emits one non-blocking `CP-5` checkpoint record for a wave disposition (dry-run, early reject,
/// or runtime channel error).
#[expect(
    clippy::too_many_arguments,
    reason = "emits structured CP-5 wave disposition checkpoint with C15 metadata"
)]
fn emit_cp5_disposition_checkpoint(
    emitter: Option<&dyn CheckpointAuditEmitter>,
    candidate: &WaveCandidate,
    ctx: &SubmissionContext,
    disp: &WaveDisposition,
    ts_ms: u64,
    nonce: Option<u64>,
    target_builders: Option<Vec<String>>,
    replacement_seq: Option<u64>,
) {
    let Some(em) = emitter else {
        return;
    };
    let source = infer_checkpoint_source_for_wave(&candidate.stream_name, disp.channel);
    let maker_slot = infer_maker_slot_from_uuid(&candidate.logical_replacement_uuid, source);
    let accepted = matches!(
        disp.kind,
        WaveDispositionKind::Submitted | WaveDispositionKind::DryRunSignedReady
    );
    let submitted = accepted || matches!(disp.kind, WaveDispositionKind::RemoteOrderUnknown);
    let mut rec = CheckpointRecordV1::cp5_submit_receipt(
        em.checkpoint_run_mode(),
        source,
        ts_ms,
        candidate.target_block,
        em.checkpoint_binary_git_sha(),
        candidate.stream_name.clone(),
    )
    .with_seq(candidate.seq)
    .with_maker_slot(maker_slot);
    rec.chunk_count = ctx.chunk_count;
    rec.scale_down_bps = ctx
        .scale_down_bps
        .or_else(|| infer_scale_down_bps_from_uuid(&candidate.logical_replacement_uuid));
    if !candidate.calldata.is_empty() {
        rec.calldata_hex = Some(format!("0x{}", hex::encode(candidate.calldata.as_ref())));
    }
    rec.submitted = Some(submitted);
    rec.channel = Some(channel_log_label(disp.channel).to_string());
    rec.target_builders = target_builders;
    rec.nonce = nonce;
    rec.replacement_uuid = Some(candidate.logical_replacement_uuid.clone());
    rec.replacement_seq = replacement_seq.or(Some(disp.revision));
    rec.http_status = None;
    rec.builder_accepted = Some(accepted);
    rec.builder_error = disp.reason.clone();
    em.emit_checkpoint(rec);
}

/// Emits one non-blocking `CP-5` checkpoint record per endpoint dispatch receipt (HTTP or WSS).
#[expect(
    clippy::too_many_arguments,
    reason = "emits structured per-endpoint CP-5 receipt records"
)]
fn emit_cp5_endpoint_receipts(
    emitter: Option<&dyn CheckpointAuditEmitter>,
    candidate: &WaveCandidate,
    ctx: &SubmissionContext,
    nonce: u64,
    fallback_channel: WaveChannelKind,
    fallback_rep_seq: u64,
    outcomes: &[EndpointDispatchOutcome],
    signed_raw_tx_hex: Option<&str>,
    ts_ms: u64,
) {
    let Some(em) = emitter else {
        return;
    };
    let resolved_scale_bps = ctx
        .scale_down_bps
        .or_else(|| infer_scale_down_bps_from_uuid(&candidate.logical_replacement_uuid));
    if outcomes.is_empty() {
        let source = infer_checkpoint_source_for_wave(&candidate.stream_name, fallback_channel);
        let maker_slot = infer_maker_slot_from_uuid(&candidate.logical_replacement_uuid, source);
        let mut rec = CheckpointRecordV1::cp5_submit_receipt(
            em.checkpoint_run_mode(),
            source,
            ts_ms,
            candidate.target_block,
            em.checkpoint_binary_git_sha(),
            candidate.stream_name.clone(),
        )
        .with_seq(candidate.seq)
        .with_maker_slot(maker_slot);
        rec.chunk_count = ctx.chunk_count;
        rec.scale_down_bps = resolved_scale_bps;
        rec.submitted = Some(false);
        rec.channel = Some(channel_log_label(fallback_channel).to_string());
        rec.nonce = Some(nonce);
        rec.replacement_uuid = Some(candidate.logical_replacement_uuid.clone());
        rec.replacement_seq = Some(fallback_rep_seq);
        rec.builder_accepted = Some(false);
        rec.builder_error = Some("no_endpoint_outcomes".to_string());
        em.emit_checkpoint(rec);
        return;
    }
    let mode = em.checkpoint_run_mode();
    let sha = em.checkpoint_binary_git_sha();
    for (idx, outcome) in outcomes.iter().enumerate() {
        let source = infer_checkpoint_source_for_wave(&candidate.stream_name, outcome.channel);
        let maker_slot = infer_maker_slot_from_uuid(&candidate.logical_replacement_uuid, source);
        let mut rec = CheckpointRecordV1::cp5_submit_receipt(
            mode,
            source,
            ts_ms,
            candidate.target_block,
            sha.clone(),
            candidate.stream_name.clone(),
        )
        .with_seq(candidate.seq)
        .with_maker_slot(maker_slot);
        rec.chunk_count = ctx.chunk_count;
        rec.scale_down_bps = resolved_scale_bps;
        if idx == 0 && !candidate.calldata.is_empty() {
            rec.calldata_hex = Some(format!("0x{}", hex::encode(candidate.calldata.as_ref())));
        }
        rec.submitted = Some(outcome.accepted || outcome.post_send_unknown || outcome.timed_out);
        rec.channel = Some(channel_log_label(outcome.channel).to_string());
        rec.target_builders = Some(vec![outcome.endpoint_name.clone()]);
        rec.nonce = Some(nonce);
        rec.replacement_uuid = Some(candidate.logical_replacement_uuid.clone());
        rec.replacement_seq = outcome.replacement_seq_number.or(Some(fallback_rep_seq));
        rec.http_status = outcome.http_status;
        rec.builder_accepted = Some(outcome.accepted);
        rec.builder_error = outcome
            .error
            .as_deref()
            .map(|e| scrub_secret(e, signed_raw_tx_hex))
            .filter(|s| !s.trim().is_empty());
        em.emit_checkpoint(rec);
    }
}

/// Emits one non-blocking `CP-5` checkpoint record for a local or dry-run revoke/replace action.
#[expect(
    clippy::too_many_arguments,
    reason = "emits structured revoke/replace CP-5 receipt"
)]
fn emit_cp5_revoke_or_replace_single(
    emitter: Option<&dyn CheckpointAuditEmitter>,
    req: &RevokeOrReplaceRequest,
    channel: WaveChannelKind,
    channel_label: &str,
    builder_name: &str,
    ts_ms: u64,
    nonce: Option<u64>,
    submitted: bool,
    http_status: Option<u16>,
    builder_accepted: bool,
    builder_error: Option<String>,
) {
    let Some(em) = emitter else {
        return;
    };
    let source = infer_checkpoint_source_for_wave(&req.stream_name, channel);
    let maker_slot = infer_maker_slot_from_uuid(&req.logical_replacement_uuid, source);
    let mut rec = CheckpointRecordV1::cp5_submit_receipt(
        em.checkpoint_run_mode(),
        source,
        ts_ms,
        req.target_block,
        em.checkpoint_binary_git_sha(),
        req.stream_name.clone(),
    )
    .with_maker_slot(maker_slot);
    rec.scale_down_bps = infer_scale_down_bps_from_uuid(&req.logical_replacement_uuid);
    rec.submitted = Some(submitted);
    rec.channel = Some(channel_label.to_string());
    rec.target_builders = Some(vec![builder_name.to_string()]);
    rec.nonce = nonce;
    rec.replacement_uuid = Some(req.logical_replacement_uuid.clone());
    rec.http_status = http_status;
    rec.builder_accepted = Some(builder_accepted);
    rec.builder_error = builder_error;
    em.emit_checkpoint(rec);
}

/// Emits one non-blocking `CP-5` checkpoint record per endpoint for Wave 2 replacement or cancel.
#[expect(
    clippy::too_many_arguments,
    reason = "emits structured revoke/replace endpoint CP-5 receipts"
)]
fn emit_cp5_revoke_or_replace_outcomes(
    emitter: Option<&dyn CheckpointAuditEmitter>,
    req: &RevokeOrReplaceRequest,
    fallback_channel: WaveChannelKind,
    is_replacement: bool,
    nonce: Option<u64>,
    outcomes: &[EndpointDispatchOutcome],
    signed_raw_tx_hex: Option<&str>,
    ts_ms: u64,
) {
    let Some(em) = emitter else {
        return;
    };
    let suffix = if is_replacement { "replace" } else { "cancel" };
    if outcomes.is_empty() {
        let ch = format!("{}_{suffix}", channel_log_label(fallback_channel));
        emit_cp5_revoke_or_replace_single(
            emitter,
            req,
            fallback_channel,
            &ch,
            "none",
            ts_ms,
            nonce,
            false,
            None,
            false,
            Some("no_endpoint_outcomes".to_string()),
        );
        return;
    }
    let mode = em.checkpoint_run_mode();
    let sha = em.checkpoint_binary_git_sha();
    for outcome in outcomes {
        let source = infer_checkpoint_source_for_wave(&req.stream_name, outcome.channel);
        let maker_slot = infer_maker_slot_from_uuid(&req.logical_replacement_uuid, source);
        let mut rec = CheckpointRecordV1::cp5_submit_receipt(
            mode,
            source,
            ts_ms,
            req.target_block,
            sha.clone(),
            req.stream_name.clone(),
        )
        .with_maker_slot(maker_slot);
        rec.scale_down_bps = infer_scale_down_bps_from_uuid(&req.logical_replacement_uuid);
        rec.submitted = Some(
            is_replacement && (outcome.accepted || outcome.post_send_unknown || outcome.timed_out),
        );
        rec.channel = Some(format!("{}_{suffix}", channel_log_label(outcome.channel)));
        rec.target_builders = Some(vec![outcome.endpoint_name.clone()]);
        rec.nonce = nonce;
        rec.replacement_uuid = Some(req.logical_replacement_uuid.clone());
        rec.replacement_seq = outcome.replacement_seq_number;
        rec.http_status = outcome.http_status;
        rec.builder_accepted = Some(outcome.accepted);
        rec.builder_error = outcome
            .error
            .as_deref()
            .map(|e| scrub_secret(e, signed_raw_tx_hex))
            .filter(|s| !s.trim().is_empty());
        em.emit_checkpoint(rec);
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "shared live dispatch outcome finalizer"
)]
fn finalize_dispatch_outcomes_shared(
    order_state: &Mutex<SubmitterOrderState>,
    submission_contexts: &Mutex<BTreeMap<String, SubmissionContext>>,
    followup: Option<&SubmissionFollowup>,
    receipt_logger: Option<&(dyn Fn(&str) + Send + Sync)>,
    checkpoint_emitter: Option<&dyn CheckpointAuditEmitter>,
    candidate: &WaveCandidate,
    mut prep: PreparedLiveWave,
    outcomes: &[EndpointDispatchOutcome],
    now_ms: u64,
) -> WaveDisposition {
    let raw_tx_hex_for_scrub = (receipt_logger.is_some() || checkpoint_emitter.is_some())
        .then(|| format!("0x{}", hex::encode(&prep.signed.raw_tx)));
    emit_builder_receipt_logs(
        receipt_logger,
        candidate.target_block,
        &candidate.stream_name,
        prep.signed.nonce,
        outcomes,
        raw_tx_hex_for_scrub.as_deref(),
    );
    emit_cp5_endpoint_receipts(
        checkpoint_emitter,
        candidate,
        &prep.submission_context,
        prep.signed.nonce,
        prep.primary_channel,
        prep.replacement_seq_number,
        outcomes,
        raw_tx_hex_for_scrub.as_deref(),
        now_ms,
    );

    let any_accepted = outcomes.iter().any(|o| o.accepted);
    let any_unknown = outcomes.iter().any(|o| o.post_send_unknown || o.timed_out);
    let first_bundle_hash = outcomes.iter().find_map(|o| o.bundle_hash.clone());
    let first_error = outcomes.iter().find_map(|o| o.error.clone());
    let reported_channel = outcomes
        .iter()
        .find(|o| o.accepted)
        .map(|o| o.channel)
        .unwrap_or(prep.primary_channel);
    let worst_gas = U256::from(candidate.gas_limit)
        .saturating_mul(U256::from(prep.effective_max_fee_per_gas_wei));

    if any_accepted {
        let (target_expired, committed_delta_wei) = {
            let mut st = lock_unpoisoned(order_state);
            st.clear_in_flight_dispatch(
                prep.signer_addr,
                candidate.target_block,
                &candidate.logical_replacement_uuid,
                prep.revision,
            );
            let expired = st.is_target_block_expired(candidate.target_block);
            let nonce_confirmed = st.is_nonce_confirmed(prep.signer_addr, prep.signed.nonce);
            let delta = if expired && !nonce_confirmed {
                // Target block already passed on-chain without consuming our nonce; do NOT leak
                // spend into `committed_wei` since the expired order will not enter `active_submitted`.
                if let Some(res) = prep.spend_reservation.take() {
                    res.refund_definite_rejection();
                }
                U256::ZERO
            } else {
                // Commit atomic spend budget reservation on acceptance (`P0-12` + `C13.3` marginal
                // peak delta per `(signer, target_block, nonce)`)!
                let committed_wei = prep
                    .spend_reservation
                    .take()
                    .map(SpendReservationGuard::commit_returning_delta)
                    .unwrap_or(U256::ZERO);
                st.record_confirmed_submission(
                    candidate,
                    prep.wire_uuid.clone(),
                    prep.cancel_gen,
                    prep.revision,
                    prep.signed.nonce,
                    prep.signed.tx_hash,
                    reported_channel,
                );
                if any_unknown {
                    // R-15 / P1-05: Preserve remote_order_unknown when another lane is post-send unknown!
                    st.record_remote_order_unknown(
                        candidate,
                        prep.wire_uuid.clone(),
                        prep.cancel_gen,
                        prep.revision,
                        prep.signed.nonce,
                        prep.signed.tx_hash,
                        reported_channel,
                    );
                }
                if !expired {
                    st.record_order_committed_spend(
                        prep.signer_addr,
                        candidate.target_block,
                        &candidate.logical_replacement_uuid,
                        committed_wei,
                    );
                }
                committed_wei
            };
            (expired, delta)
        };
        if !target_expired {
            // P0-14: Persist original SubmissionContext per logical_replacement_uuid so Wave 2
            // replacements and cancellations inherit exact target channels & victim txs/hashes!
            lock_unpoisoned(submission_contexts).insert(
                candidate.logical_replacement_uuid.clone(),
                prep.submission_context.clone(),
            );
        }
        if let Some(f) = followup {
            if !committed_delta_wei.is_zero() {
                f.record_committed_spend(committed_delta_wei, now_ms);
            }
            f.register_submission(TrackedSubmission {
                tx_hash: prep.signed.tx_hash,
                target_block: candidate.target_block,
                logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                channel: reported_channel,
                expected_net_profit_wei: candidate.net_profit_wei,
                worst_gas_cost_wei: worst_gas,
                submitted_at_ms: now_ms,
                settled: false,
            });
        }
        return make_wave_disposition(
            candidate,
            reported_channel,
            prep.cancel_gen,
            prep.revision,
            WaveDispositionKind::Submitted,
            Some(prep.signed.first_wave_ready_at_ms),
            Some(prep.signed.tx_hash),
            Some(first_bundle_hash.unwrap_or_else(|| prep.submission_id.clone())),
            if any_unknown {
                Some("partial_endpoint_post_send_unknown_remote_order_unknown".to_string())
            } else {
                None
            },
            any_unknown,
        );
    }

    if any_unknown {
        // P1-05 / R-15 / P0-12 CRITICAL INVARIANT:
        // ANY post-send ambiguous error (timeout, body read error, post-send connection reset,
        // partial read, HTTP 5xx, HTTP 408, unconfirmed 2xx) MUST:
        // - return `WaveDispositionKind::RemoteOrderUnknown` with `remote_order_unknown = true`;
        // - NEVER refund the atomic spend budget reservation (`commit()`) unless canonical head
        //   reconciliation has already proven the target block missed without consuming our nonce;
        // - NEVER roll back `active_submitted` or release the allocated nonce;
        // - STILL register submission in `SubmissionFollowup`!
        let (target_expired, committed_delta_wei) = {
            let mut st = lock_unpoisoned(order_state);
            st.clear_in_flight_dispatch(
                prep.signer_addr,
                candidate.target_block,
                &candidate.logical_replacement_uuid,
                prep.revision,
            );
            let expired = st.is_target_block_expired(candidate.target_block);
            let nonce_confirmed = st.is_nonce_confirmed(prep.signer_addr, prep.signed.nonce);
            let delta = if expired && !nonce_confirmed {
                if let Some(res) = prep.spend_reservation.take() {
                    res.refund_definite_rejection();
                }
                U256::ZERO
            } else {
                let committed_wei = prep
                    .spend_reservation
                    .take()
                    .map(SpendReservationGuard::commit_returning_delta)
                    .unwrap_or(U256::ZERO);
                st.record_remote_order_unknown(
                    candidate,
                    prep.wire_uuid.clone(),
                    prep.cancel_gen,
                    prep.revision,
                    prep.signed.nonce,
                    prep.signed.tx_hash,
                    reported_channel,
                );
                if !expired {
                    st.record_order_committed_spend(
                        prep.signer_addr,
                        candidate.target_block,
                        &candidate.logical_replacement_uuid,
                        committed_wei,
                    );
                }
                committed_wei
            };
            (expired, delta)
        };
        if !target_expired {
            lock_unpoisoned(submission_contexts).insert(
                candidate.logical_replacement_uuid.clone(),
                prep.submission_context.clone(),
            );
        }
        if let Some(f) = followup {
            if !committed_delta_wei.is_zero() {
                f.record_committed_spend(committed_delta_wei, now_ms);
            }
            f.register_submission(TrackedSubmission {
                tx_hash: prep.signed.tx_hash,
                target_block: candidate.target_block,
                logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                channel: reported_channel,
                expected_net_profit_wei: candidate.net_profit_wei,
                worst_gas_cost_wei: worst_gas,
                submitted_at_ms: now_ms,
                settled: false,
            });
        }
        return make_wave_disposition(
            candidate,
            reported_channel,
            prep.cancel_gen,
            prep.revision,
            WaveDispositionKind::RemoteOrderUnknown,
            Some(prep.signed.first_wave_ready_at_ms),
            Some(prep.signed.tx_hash),
            Some(prep.submission_id.clone()),
            first_error.or_else(|| Some("post_send_ambiguous_remote_order_unknown".to_string())),
            true,
        );
    }

    // Definite pre-send / HTTP 4xx / JSON-RPC rejection across ALL endpoints:
    // Refund atomic spend budget reservation (`P0-12`), release nonce if not held by an active
    // order (`P0-13`) and not already superseded by a newer reconciled canonical head, and
    // preserve any prior confirmed Wave 1 active order untouched!
    if let Some(res) = prep.spend_reservation.take() {
        res.refund_definite_rejection();
    }
    let still_active = {
        let mut st = lock_unpoisoned(order_state);
        st.clear_in_flight_dispatch(
            prep.signer_addr,
            candidate.target_block,
            &candidate.logical_replacement_uuid,
            prep.revision,
        );
        if !st.is_target_block_expired(candidate.target_block) {
            st.on_order_tx_dropped(
                prep.signer_addr,
                candidate.target_block,
                &candidate.logical_replacement_uuid,
                prep.signed.nonce,
            );
        }
        st.active_order(&candidate.logical_replacement_uuid).is_some()
    };
    if !still_active {
        lock_unpoisoned(submission_contexts).remove(&candidate.logical_replacement_uuid);
    }

    make_wave_disposition(
        candidate,
        reported_channel,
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

struct ChannelHttpRequest {
    channel: WaveChannelKind,
    endpoint_name: String,
    url: String,
    body: String,
    expected_rpc_id: i64,
    is_titan: bool,
    is_cancel_rpc: bool,
    replacement_seq_number: Option<u64>,
    flashbots_signature: Option<String>,
    api_key: Option<String>,
}

/// Classifies an `eth_cancelBundle` JSON-RPC 2.0 response (which legitimately returns a boolean
/// `result: true`/`false`, string, or object on 2xx).
fn classify_cancel_rpc_outcome(
    ok: bool,
    status_code: u16,
    body_text: &str,
    expected_rpc_id: i64,
) -> (bool, bool, Option<String>) {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(body_text) else {
        let definite_4xx = (400..=499).contains(&status_code) && status_code != 408;
        return (
            false,
            !definite_4xx,
            Some(if ok {
                "malformed_cancel_response".to_string()
            } else {
                format_http_error_with_body_snippet(status_code, body_text)
            }),
        );
    };
    let Some(obj) = val.as_object() else {
        let definite_4xx = (400..=499).contains(&status_code) && status_code != 408;
        return (false, !definite_4xx, Some("non_object_cancel_response".to_string()));
    };
    if let Some(err_val) = obj.get("error").filter(|v| !v.is_null()) {
        let msg = err_val
            .get("message")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| err_val.to_string());
        let is_unknown = !(ok || ((400..=499).contains(&status_code) && status_code != 408));
        return (false, is_unknown, Some(msg));
    }
    if !ok {
        let definite_4xx = (400..=499).contains(&status_code) && status_code != 408;
        return (
            false,
            !definite_4xx,
            Some(format_http_error_with_body_snippet(status_code, body_text)),
        );
    }
    let id_ok = obj
        .get("id")
        .and_then(serde_json::Value::as_i64)
        .is_some_and(|id| id == expected_rpc_id);
    if !id_ok {
        return (false, true, Some("response_id_mismatch".to_string()));
    }
    match obj.get("result") {
        Some(serde_json::Value::Bool(false)) => {
            (false, false, Some("cancel_result_false".to_string()))
        }
        Some(r) if !r.is_null() => (true, false, None),
        _ => (false, true, Some("missing_cancel_result".to_string())),
    }
}

fn is_ws_url(url: &str) -> bool {
    let trimmed = url.trim();
    trimmed.starts_with("wss://")
        || trimmed.starts_with("ws://")
        || trimmed.starts_with("WSS://")
        || trimmed.starts_with("WS://")
}

fn is_loopback_http_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url.trim()) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    matches!(
        parsed.host_str().map(str::to_ascii_lowercase).as_deref(),
        Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
    )
}

/// Classifies a `reqwest::Error` from `.send().await` into definite pre-send failure vs
/// post-send ambiguous unknown (`P1-05`).
///
/// Only explicit request-builder errors or TCP/TLS connect errors (`is_builder() || is_connect()`)
/// are provably pre-send; timeouts, post-connect resets, broken pipes, EOFs, and incomplete
/// messages MUST be treated as `post_send_unknown = true`!
#[inline]
fn is_send_error_post_send_unknown(err: &reqwest::Error) -> bool {
    !(err.is_builder() || err.is_connect())
}

async fn dispatch_single_http_request(
    client: reqwest::Client,
    mev_blocker_transport: Option<Arc<dyn MevBlockerBundleTransport>>,
    timeout_ms: u64,
    req: ChannelHttpRequest,
    secrets: Vec<String>,
) -> EndpointDispatchOutcome {
    let started = std::time::Instant::now();

    // R1-P0-1: Route `WaveChannelKind::MevBlocker` (both submit & cancel!) over the bidirectional
    // WSS transport whenever attached or when URL is `ws://`/`wss://`. Keep HTTP fallback ONLY for
    // explicit loopback HTTP mock tests (`http://127.0.0.1:...`).
    if req.channel == WaveChannelKind::MevBlocker {
        let should_use_ws = mev_blocker_transport.is_some()
            || is_ws_url(&req.url)
            || !is_loopback_http_url(&req.url);
        if should_use_ws {
            let Some(transport) = mev_blocker_transport else {
                let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                return EndpointDispatchOutcome {
                    channel: req.channel,
                    endpoint_name: req.endpoint_name,
                    http_status: None,
                    accepted: false,
                    timed_out: false,
                    post_send_unknown: false,
                    bundle_hash: None,
                    replacement_seq_number: req.replacement_seq_number,
                    elapsed_ms,
                    error: Some(
                        "mev_blocker_ws_transport_missing: MEV-Blocker requires bidirectional WSS transport"
                            .to_string(),
                    ),
                };
            };
            let rpc_id = u64::try_from(req.expected_rpc_id).unwrap_or(1);
            let ws_res = transport
                .send_json_rpc(rpc_id, req.body, Duration::from_millis(timeout_ms.max(1)))
                .await;
            let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            return match ws_res {
                Ok(body_text) => {
                    if req.is_cancel_rpc {
                        let (accepted, post_send_unknown, error) = classify_cancel_rpc_outcome(
                            true,
                            200,
                            &body_text,
                            req.expected_rpc_id,
                        );
                        EndpointDispatchOutcome {
                            channel: req.channel,
                            endpoint_name: req.endpoint_name,
                            http_status: None,
                            accepted,
                            timed_out: false,
                            post_send_unknown,
                            bundle_hash: None,
                            replacement_seq_number: req.replacement_seq_number,
                            elapsed_ms,
                            error: error.map(|e| scrub_secrets(&e, &secrets)),
                        }
                    } else {
                        let classified = classify_submission_receipt(
                            false,
                            true,
                            200,
                            &body_text,
                            req.expected_rpc_id,
                        );
                        let ambiguity =
                            classify_http_response_ambiguity(200, classified.receipt_status);
                        let post_send_unknown =
                            matches!(ambiguity, HttpResponseAmbiguityKind::PostSendUnknown);
                        EndpointDispatchOutcome {
                            channel: req.channel,
                            endpoint_name: req.endpoint_name,
                            http_status: None,
                            accepted: classified.accepted,
                            timed_out: false,
                            post_send_unknown,
                            bundle_hash: classified.bundle_hash,
                            replacement_seq_number: req.replacement_seq_number,
                            elapsed_ms,
                            error: classified.error.map(|e| scrub_secrets(&e, &secrets)),
                        }
                    }
                }
                Err(err) => EndpointDispatchOutcome {
                    channel: req.channel,
                    endpoint_name: req.endpoint_name,
                    http_status: None,
                    accepted: false,
                    timed_out: err.timed_out,
                    post_send_unknown: err.post_send_unknown,
                    bundle_hash: None,
                    replacement_seq_number: req.replacement_seq_number,
                    elapsed_ms,
                    error: Some(scrub_secrets(&err.message, &secrets)),
                },
            };
        }
    }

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
                    let elapsed_ms =
                        u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                    if req.is_cancel_rpc {
                        let (accepted, post_send_unknown, error) = classify_cancel_rpc_outcome(
                            ok,
                            status_code,
                            &body_text,
                            req.expected_rpc_id,
                        );
                        EndpointDispatchOutcome {
                            channel: req.channel,
                            endpoint_name: req.endpoint_name,
                            http_status: Some(status_code),
                            accepted,
                            timed_out: false,
                            post_send_unknown,
                            bundle_hash: None,
                            replacement_seq_number: req.replacement_seq_number,
                            elapsed_ms,
                            error: error.map(|e| scrub_secrets(&e, &secrets)),
                        }
                    } else {
                        let classified = classify_submission_receipt(
                            req.is_titan,
                            ok,
                            status_code,
                            &body_text,
                            req.expected_rpc_id,
                        );
                        let ambiguity =
                            classify_http_response_ambiguity(status_code, classified.receipt_status);
                        let post_send_unknown =
                            matches!(ambiguity, HttpResponseAmbiguityKind::PostSendUnknown);
                        EndpointDispatchOutcome {
                            channel: req.channel,
                            endpoint_name: req.endpoint_name,
                            http_status: Some(status_code),
                            accepted: classified.accepted,
                            timed_out: false,
                            post_send_unknown,
                            bundle_hash: classified.bundle_hash,
                            replacement_seq_number: req.replacement_seq_number,
                            elapsed_ms,
                            error: classified.error.map(|e| scrub_secrets(&e, &secrets)),
                        }
                    }
                }
                Err(err) => {
                    let elapsed_ms =
                        u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                    // P1-05: Request was ALREADY sent and response headers arrived; ANY body read
                    // error (timeout, connection reset, partial read, decode failure) is strictly
                    // post-send unknown!
                    let timed_out = err.is_timeout();
                    let clean = scrub_secrets(&err.to_string(), &secrets);
                    EndpointDispatchOutcome {
                        channel: req.channel,
                        endpoint_name: req.endpoint_name,
                        http_status: Some(status_code),
                        accepted: false,
                        timed_out,
                        post_send_unknown: true,
                        bundle_hash: None,
                        replacement_seq_number: req.replacement_seq_number,
                        elapsed_ms,
                        error: Some(clean),
                    }
                }
            }
        }
        Err(err) => {
            let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
            let timed_out = err.is_timeout();
            let post_send_unknown = is_send_error_post_send_unknown(&err);
            let clean = scrub_secrets(&err.to_string(), &secrets);
            EndpointDispatchOutcome {
                channel: req.channel,
                endpoint_name: req.endpoint_name,
                http_status: None,
                accepted: false,
                timed_out,
                post_send_unknown,
                bundle_hash: None,
                replacement_seq_number: req.replacement_seq_number,
                elapsed_ms,
                error: Some(clean),
            }
        }
    }
}

async fn dispatch_http_requests(
    client: reqwest::Client,
    mev_blocker_transport: Option<Arc<dyn MevBlockerBundleTransport>>,
    timeout_ms: u64,
    reqs: Vec<ChannelHttpRequest>,
    secrets: Vec<String>,
) -> Vec<EndpointDispatchOutcome> {
    if reqs.len() <= 1 {
        let mut out = Vec::with_capacity(reqs.len());
        for r in reqs {
            out.push(
                dispatch_single_http_request(
                    client.clone(),
                    mev_blocker_transport.clone(),
                    timeout_ms,
                    r,
                    secrets.clone(),
                )
                .await,
            );
        }
        return out;
    }
    let mut set = tokio::task::JoinSet::new();
    for r in reqs {
        let c = client.clone();
        let mb = mev_blocker_transport.clone();
        let sec = secrets.clone();
        set.spawn(async move { dispatch_single_http_request(c, mb, timeout_ms, r, sec).await });
    }
    let mut outcomes = Vec::new();
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok(outcome) => outcomes.push(outcome),
            Err(join_err) => outcomes.push(EndpointDispatchOutcome {
                channel: WaveChannelKind::BuilderBundle,
                endpoint_name: "unknown".to_string(),
                http_status: None,
                accepted: false,
                timed_out: false,
                // P1-05: Task panic/cancel after spawn may have already dispatched HTTP bytes -> unknown!
                post_send_unknown: true,
                bundle_hash: None,
                replacement_seq_number: None,
                elapsed_ms: 0,
                error: Some(format!("dispatch task join error: {join_err}")),
            }),
        }
    }
    outcomes
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use std::time::Instant;
    use alloy_primitives::Bytes;
    use mev_contracts::VirtualClock;

    const TEST_ANVIL_PK_0: &str =
        "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

    fn sample_dry_run_safety_config() -> LiveSafetyConfig {
        LiveSafetyConfig {
            chain_id: 1,
            dry_run: true,
            broadcast_enabled: false,
            max_single_tx_eth_wei: U256::from(1_000_000_000_000_000_000u128),
            min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
            max_gas_price_wei: U256::from(100_000_000_000u128),
            min_net_profit_wei: U256::from(1_000_000_000_000u128),
            require_pending_bounded_live_session: false,
            require_coinbase_tipper_deployed: false,
            enforce_standing_position_safety: false,
            require_trusted_metadata_for_wave: false,
            executor_address: Address::repeat_byte(0x11),
            owner_address: Address::repeat_byte(0x22),
            coinbase_tipper_address: Address::repeat_byte(0x33),
            authorized_run_dir: "/tmp/mev-submitter-dryrun-ctx-test".into(),
            protected_addresses: vec![Address::repeat_byte(0x11)],
        }
    }

    fn sample_candidate(uuid: &str, seq: u64, now_ms: u64) -> WaveCandidate {
        WaveCandidate {
            stream_name: "mev-share".to_string(),
            connection_epoch: 1,
            seq,
            target_block: 26_708_700,
            parent_block: 26_708_699,
            head_hash: B256::repeat_byte(0xaa),
            graph_generation: 1,
            execution_epoch: 1,
            logical_replacement_uuid: uuid.to_string(),
            cancel_gen: 0,
            revision: 1,
            wave_index: 0,
            edge_ids: vec!["e1".to_string(), "e2".to_string()],
            executor_address: Address::repeat_byte(0x11),
            profit_token: Address::repeat_byte(0xc0),
            gross_profit_wei: U256::from(25_000_000_000_000_000u128),
            net_profit_wei: U256::from(5_000_000_000_000_000u128),
            coinbase_bid_wei: U256::from(19_000_000_000_000_000u128),
            gas_limit: 300_000,
            max_fee_per_gas_wei: 20_000_000_000,
            max_priority_fee_per_gas_wei: 1_000_000_000,
            nonce: 0,
            calldata: Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
            pinned_venue_versions: vec![("v1".to_string(), 1)],
            shared_state_versions: Vec::new(),
            quote_expiry_ms: now_ms.saturating_add(10_000),
            frame_deadline_ms: now_ms.saturating_add(5_000),
            received_at_ms: now_ms,
            eval_started_at_ms: now_ms,
        }
    }

    #[test]
    fn p0_6_dry_run_wave_sink_preserves_submission_context_via_dyn_wave_sink() {
        let now_ms = 1_798_000_123_456u64;
        let clock = VirtualClock::new(now_ms);
        let sink = DryRunWaveSink::new(1, TEST_ANVIL_PK_0, sample_dry_run_safety_config());
        let dyn_sink: &dyn WaveSink = &sink;

        assert_eq!(sink.last_submission_context(), None);

        let victim_raw = Bytes::from_static(&[0x02, 0xf8, 0x05, 0xaa, 0xbb, 0xcc, 0xdd]);
        let victim_hash = B256::repeat_byte(0xef);
        let explicit_ctx = SubmissionContext {
            victim_raw_txs: vec![victim_raw.clone()],
            victim_tx_hashes: vec![victim_hash],
            target_channels: vec![WaveChannelKind::MevShare, WaveChannelKind::BuilderBundle],
            requires_victim_context: true,
            overlay_builder_stream: None,
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };

        let cand1 = sample_candidate("dryrun:p0-6:w1", 1, now_ms);
        let disp1 = dyn_sink.submit_wave_with_context(&cand1, &explicit_ctx, &clock);
        assert_eq!(disp1.kind, WaveDispositionKind::DryRunSignedReady);
        assert_eq!(disp1.first_wave_ready_at_ms, Some(now_ms));
        assert!(disp1.signed_tx_hash.is_some());

        // P0-6: `&dyn WaveSink::submit_wave_with_context` MUST retain exact SubmissionContext!
        assert_eq!(sink.last_submission_context(), Some(explicit_ctx.clone()));
        assert_eq!(
            sink.stored_submission_context(&cand1.logical_replacement_uuid),
            Some(explicit_ctx.clone())
        );

        // `submit_wave` delegates cleanly to `submit_wave_with_context` with default context,
        // without clobbering `cand1`'s stored context.
        let cand2 = sample_candidate("dryrun:p0-6:w2", 2, now_ms);
        let disp2 = dyn_sink.submit_wave(&cand2, &clock);
        assert_eq!(disp2.kind, WaveDispositionKind::DryRunSignedReady);
        assert_eq!(
            sink.last_submission_context(),
            Some(SubmissionContext::default())
        );
        assert_eq!(
            sink.stored_submission_context(&cand1.logical_replacement_uuid),
            Some(explicit_ctx.clone())
        );
        assert_eq!(
            sink.stored_submission_context(&cand2.logical_replacement_uuid),
            Some(SubmissionContext::default())
        );

        // Wave 2 replacement preserves stored SubmissionContext; pure revocation removes it.
        let repl_signed = dyn_sink
            .sign_wave(&cand1, &clock)
            .expect("sign replacement");
        let repl_out = dyn_sink
            .revoke_or_replace(
                &RevokeOrReplaceRequest {
                    stream_name: cand1.stream_name.clone(),
                    target_block: cand1.target_block,
                    logical_replacement_uuid: cand1.logical_replacement_uuid.clone(),
                    cancel_gen: 0,
                    reason: "wave2_replace".to_string(),
                    revoked_venue_keys: Vec::new(),
                    replacement: Some(repl_signed),
                    requested_at_ms: now_ms + 10,
                },
                &clock,
            )
            .expect("replacement recorded");
        assert_eq!(repl_out, RevokeOrReplaceOutcome::DryRunRecorded);
        assert_eq!(
            sink.stored_submission_context(&cand1.logical_replacement_uuid),
            Some(explicit_ctx)
        );

        let rev_out = dyn_sink
            .revoke_or_replace(
                &RevokeOrReplaceRequest {
                    stream_name: cand1.stream_name.clone(),
                    target_block: cand1.target_block,
                    logical_replacement_uuid: cand1.logical_replacement_uuid.clone(),
                    cancel_gen: 1,
                    reason: "venue_withdrawn".to_string(),
                    revoked_venue_keys: vec!["v1".to_string()],
                    replacement: None,
                    requested_at_ms: now_ms + 20,
                },
                &clock,
            )
            .expect("revoke recorded");
        assert_eq!(rev_out, RevokeOrReplaceOutcome::DryRunRecorded);
        assert_eq!(
            sink.stored_submission_context(&cand1.logical_replacement_uuid),
            None
        );
    }

    #[derive(Clone, Copy)]
    enum DelayedRelayResponse {
        Accept200,
        Reject400,
        ServerError503,
    }

    struct DelayedMockRelay {
        url: String,
        requests: Arc<Mutex<Vec<String>>>,
        stop: Arc<AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl DelayedMockRelay {
        fn start(delay: Duration, response: DelayedRelayResponse) -> Self {
            use std::io::{Read, Write};
            use std::net::TcpListener;

            let listener = TcpListener::bind("127.0.0.1:0").expect("bind delayed mock relay");
            let addr = listener.local_addr().expect("local_addr");
            listener.set_nonblocking(true).expect("set_nonblocking");
            let requests = Arc::new(Mutex::new(Vec::new()));
            let requests_bg = Arc::clone(&requests);
            let stop = Arc::new(AtomicBool::new(false));
            let stop_bg = Arc::clone(&stop);

            let handle = std::thread::spawn(move || {
                let mut workers = Vec::new();
                while !stop_bg.load(Ordering::Acquire) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let reqs_w = Arc::clone(&requests_bg);
                            let stop_w = Arc::clone(&stop_bg);
                            workers.push(std::thread::spawn(move || {
                                let _ = stream.set_nonblocking(false);
                                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                                let mut buf = Vec::new();
                                let mut chunk = [0u8; 4096];
                                let mut header_end = None;
                                let mut content_len = 0usize;
                                loop {
                                    match stream.read(&mut chunk) {
                                        Ok(0) => break,
                                        Ok(n) => {
                                            buf.extend_from_slice(&chunk[..n]);
                                            if header_end.is_none() {
                                                if let Some(pos) =
                                                    buf.windows(4).position(|w| w == b"\r\n\r\n")
                                                {
                                                    header_end = Some(pos + 4);
                                                    let hdr_str =
                                                        String::from_utf8_lossy(&buf[..pos]);
                                                    for line in hdr_str.lines().skip(1) {
                                                        if let Some((k, v)) = line.split_once(':') {
                                                            if k.trim().eq_ignore_ascii_case(
                                                                "content-length",
                                                            ) {
                                                                content_len = v
                                                                    .trim()
                                                                    .parse::<usize>()
                                                                    .unwrap_or(0);
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                            if let Some(hend) = header_end {
                                                if buf.len() >= hend + content_len {
                                                    break;
                                                }
                                            }
                                        }
                                        Err(_) => break,
                                    }
                                }
                                let body_slice = header_end
                                    .map(|h| &buf[h..buf.len().min(h + content_len)])
                                    .unwrap_or(&[]);
                                let body = String::from_utf8_lossy(body_slice).into_owned();
                                let req_id = serde_json::from_str::<serde_json::Value>(&body)
                                    .ok()
                                    .and_then(|v| v.get("id").and_then(serde_json::Value::as_i64))
                                    .unwrap_or(1);
                                lock_unpoisoned(&reqs_w).push(body);

                                // Interruptible delay so Drop joins quickly if a client times out.
                                let started = std::time::Instant::now();
                                while started.elapsed() < delay && !stop_w.load(Ordering::Acquire) {
                                    let rem = delay.saturating_sub(started.elapsed());
                                    std::thread::sleep(rem.min(Duration::from_millis(10)));
                                }
                                if stop_w.load(Ordering::Acquire) {
                                    return;
                                }

                                let (status_line, resp_body) = match response {
                                    DelayedRelayResponse::Accept200 => (
                                        "HTTP/1.1 200 OK",
                                        serde_json::json!({
                                            "jsonrpc": "2.0",
                                            "id": req_id,
                                            "result": {
                                                "bundleHash": "0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"
                                            }
                                        })
                                        .to_string(),
                                    ),
                                    DelayedRelayResponse::Reject400 => (
                                        "HTTP/1.1 400 Bad Request",
                                        serde_json::json!({
                                            "jsonrpc": "2.0",
                                            "id": req_id,
                                            "error": {
                                                "code": -32000,
                                                "message": "definite_bundle_rejection"
                                            }
                                        })
                                        .to_string(),
                                    ),
                                    DelayedRelayResponse::ServerError503 => (
                                        "HTTP/1.1 503 Service Unavailable",
                                        serde_json::json!({
                                            "error": "relay_temporarily_overloaded"
                                        })
                                        .to_string(),
                                    ),
                                };
                                let http = format!(
                                    "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                                    resp_body.len(),
                                    resp_body
                                );
                                let _ = stream.write_all(http.as_bytes());
                                let _ = stream.flush();
                            }));
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
                for w in workers {
                    let _ = w.join();
                }
            });

            Self {
                url: format!("http://{addr}"),
                requests,
                stop,
                handle: Some(handle),
            }
        }

        fn request_count(&self) -> usize {
            lock_unpoisoned(&self.requests).len()
        }
    }

    impl Drop for DelayedMockRelay {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    fn build_live_nonblocking_test_sink(
        relay_url: String,
        now_ms: u64,
        target_block: u64,
        synced_nonce: u64,
        initial_remaining_wei: U256,
        http_timeout_ms: u64,
        hook_counter: Arc<AtomicUsize>,
    ) -> (LiveMultiChannelWaveSink, Arc<SubmissionFollowup>) {
        use crate::followup::CircuitBreakerConfig;
        use crate::safety::{
            canonical_coinbase_tipper_codehash, BoundedLiveSessionBounds,
            BoundedLiveSessionMarker, AUTHORIZED_MAX_WALLET_WEI, COINBASE_TIPPER_RUNTIME_BYTES,
        };

        let owner = derive_signer_address(TEST_ANVIL_PK_0).expect("derive owner");
        let owner_balance = U256::from(150_000_000_000_000_000u128);
        let safety_cfg = LiveSafetyConfig {
            chain_id: 1,
            dry_run: false,
            broadcast_enabled: true,
            max_single_tx_eth_wei: U256::from(200_000_000_000_000_000u128),
            min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
            max_gas_price_wei: U256::from(100_000_000_000u128),
            min_net_profit_wei: U256::from(1_000_000_000_000u128),
            require_pending_bounded_live_session: true,
            require_coinbase_tipper_deployed: true,
            enforce_standing_position_safety: true,
            require_trusted_metadata_for_wave: false,
            executor_address: Address::repeat_byte(0x11),
            owner_address: owner,
            coinbase_tipper_address: Address::repeat_byte(0x33),
            authorized_run_dir: "/tmp/mev-submitter-c10-nonblocking-test".into(),
            protected_addresses: vec![Address::repeat_byte(0x11)],
        };
        let safety_state = LiveSafetyRuntimeState {
            owner_eth_balance_wei: owner_balance,
            max_wallet_wei: Some(AUTHORIZED_MAX_WALLET_WEI),
            signer_address: Some(owner),
            onchain_executor_owner: Some(owner),
            bounded_session: Some(BoundedLiveSessionMarker {
                session_id: "sess-c10-nb".to_string(),
                max_blocks: 10,
                max_spend_wei: U256::from(100_000_000_000_000_000u128),
                expires_at_ms: now_ms + 600_000,
                armed: true,
            }),
            bounded_session_bounds: Some(BoundedLiveSessionBounds {
                first_target_block: target_block,
                last_target_block: target_block + 9,
                cumulative_spent_wei: U256::ZERO,
            }),
            coinbase_tipper_bytecode: COINBASE_TIPPER_RUNTIME_BYTES.to_vec(),
            expected_tipper_codehash: Some(canonical_coinbase_tipper_codehash()),
            leaves_standing_position: false,
            standing_position_residual_wei: U256::ZERO,
            standing_position_authorized: false,
            dry_run_state_only: false,
            session_remaining_spend_wei: Some(initial_remaining_wei),
            tipper_bytecode_verified_onchain: true,
            standing_position_verified_clean: true,
        };
        let followup = Arc::new(SubmissionFollowup::new(
            CircuitBreakerConfig::default(),
            Some(owner_balance),
        ));
        let sink = LiveMultiChannelWaveSink::new(
            WaveChannelKind::BuilderBundle,
            relay_url.clone(),
            safety_cfg,
        )
        .expect("build live sink")
        .with_builder_endpoints(vec![BuilderEndpointConfig::flashbots(relay_url)])
        .with_signer_private_key(TEST_ANVIL_PK_0)
        .with_allow_localhost_for_tests(true)
        .with_http_timeout_ms(http_timeout_ms)
        .expect("set http timeout")
        .with_followup(Arc::clone(&followup))
        .with_safety_state(safety_state)
        .with_nonblocking_http_dispatch(true)
        .with_async_finalize_hook(Arc::new(move || {
            hook_counter.fetch_add(1, Ordering::AcqRel);
        }));
        sink.sync_onchain_nonce(synced_nonce).expect("sync nonce");
        (sink, followup)
    }

    #[test]
    fn c10_nonblocking_http_dispatch_returns_immediately_and_finalizes_submitted_outcome() {
        let now_ms = 1_798_001_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let cand = sample_candidate("c10:nb:submitted:w1", 101, now_ms);
        let worst_gas = U256::from(cand.gas_limit)
            .saturating_mul(U256::from(cand.max_fee_per_gas_wei));
        let initial_remaining = U256::from(50_000_000_000_000_000u128);
        let relay = DelayedMockRelay::start(
            Duration::from_millis(300),
            DelayedRelayResponse::Accept200,
        );
        let hook_calls = Arc::new(AtomicUsize::new(0));
        let (sink, followup) = build_live_nonblocking_test_sink(
            relay.url.clone(),
            now_ms,
            cand.target_block,
            7,
            initial_remaining,
            5_000,
            Arc::clone(&hook_calls),
        );
        assert!(sink.is_nonblocking_http_dispatch());

        let ctx = SubmissionContext {
            victim_raw_txs: vec![Bytes::from_static(&[0x02, 0xf8, 0x05, 0x11, 0x22])],
            victim_tx_hashes: Vec::new(),
            target_channels: vec![WaveChannelKind::BuilderBundle],
            requires_victim_context: true,
            overlay_builder_stream: None,
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };

        let started = Instant::now();
        let disp = sink.submit_wave_with_context(&cand, &ctx, &clock);
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_millis(30),
            "C10 non-blocking submit_wave_with_context must return < 30ms against 300ms relay (took {:?})",
            elapsed
        );
        assert_eq!(disp.kind, WaveDispositionKind::Submitted);
        assert_eq!(disp.first_wave_ready_at_ms, Some(now_ms));
        assert!(disp.signed_tx_hash.is_some());
        assert!(disp.submission_id.is_some());
        assert_eq!(sink.in_flight_http_count(), 1);
        assert_eq!(hook_calls.load(Ordering::Acquire), 0);

        let budget = sink.spend_budget().expect("spend budget");
        assert_eq!(budget.reserved_wei(), worst_gas);
        assert_eq!(budget.committed_wei(), U256::ZERO);

        assert!(
            sink.drain_in_flight_submissions(Duration::from_secs(5)),
            "drain_in_flight_submissions must complete cleanly"
        );
        assert_eq!(sink.in_flight_http_count(), 0);
        assert_eq!(hook_calls.load(Ordering::Acquire), 1);
        assert_eq!(relay.request_count(), 1);

        let active = sink
            .active_order(&cand.logical_replacement_uuid)
            .expect("accepted wave must be recorded in active_orders");
        assert!(!active.remote_order_unknown);
        assert_eq!(active.nonce, 7);
        assert_eq!(Some(active.signed_tx_hash), disp.signed_tx_hash);
        assert_eq!(
            sink.stored_submission_context(&cand.logical_replacement_uuid),
            Some(ctx)
        );
        assert_eq!(budget.reserved_wei(), U256::ZERO);
        assert_eq!(budget.committed_wei(), worst_gas);
        assert_eq!(budget.remaining_wei(), initial_remaining - worst_gas);
        assert_eq!(followup.snapshot().total_submitted, 1);
        assert_eq!(followup.cumulative_committed_spend_wei(), worst_gas);
    }

    #[test]
    fn c10_nonblocking_http_dispatch_finalizes_definite_rejection_and_refunds_budget_and_nonce() {
        let now_ms = 1_798_002_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let cand = sample_candidate("c10:nb:reject400:w1", 201, now_ms);
        let initial_remaining = U256::from(50_000_000_000_000_000u128);
        let relay = DelayedMockRelay::start(
            Duration::from_millis(150),
            DelayedRelayResponse::Reject400,
        );
        let hook_calls = Arc::new(AtomicUsize::new(0));
        let (sink, followup) = build_live_nonblocking_test_sink(
            relay.url.clone(),
            now_ms,
            cand.target_block,
            11,
            initial_remaining,
            5_000,
            Arc::clone(&hook_calls),
        );

        let started = Instant::now();
        let disp = sink.submit_wave_with_context(&cand, &SubmissionContext::default(), &clock);
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_millis(30),
            "non-blocking dispatch must return < 30ms (took {:?})",
            elapsed
        );
        assert_eq!(disp.kind, WaveDispositionKind::Submitted);
        assert!(disp.signed_tx_hash.is_some());
        assert_eq!(disp.first_wave_ready_at_ms, Some(now_ms));

        assert!(sink.drain_in_flight_submissions(Duration::from_secs(5)));
        assert_eq!(hook_calls.load(Ordering::Acquire), 1);
        assert_eq!(relay.request_count(), 1);
        assert!(
            sink.active_order(&cand.logical_replacement_uuid).is_none(),
            "definite HTTP 400 rejection must NOT record an active order"
        );
        assert!(
            sink.stored_submission_context(&cand.logical_replacement_uuid)
                .is_none(),
            "definite HTTP 400 rejection with no prior active order must clear stored context"
        );

        let budget = sink.spend_budget().expect("spend budget");
        assert_eq!(budget.committed_wei(), U256::ZERO);
        assert_eq!(budget.reserved_wei(), U256::ZERO);
        assert_eq!(
            budget.remaining_wei(),
            initial_remaining,
            "definite HTTP 400 rejection must refund atomic spend budget"
        );
        assert_eq!(followup.snapshot().total_submitted, 0);

        // Nonce 11 must have been released via `on_tx_dropped` for safe reuse.
        let next_cand = sample_candidate("c10:nb:reject400:next", 202, now_ms);
        let reused = sink
            .allocate_nonce_for_candidate(&next_cand)
            .expect("allocate nonce after definite rejection");
        assert_eq!(reused, 11, "dropped nonce 11 must be reclaimed on definite 400");
    }

    #[test]
    fn c10_nonblocking_http_dispatch_finalizes_timeout_and_5xx_as_remote_order_unknown() {
        let now_ms = 1_798_003_000_000u64;
        let clock = VirtualClock::new(now_ms);

        // Subcase A: HTTP timeout after dispatch -> RemoteOrderUnknown, budget committed, nonce preserved.
        {
            let cand = sample_candidate("c10:nb:timeout:w1", 301, now_ms);
            let worst_gas = U256::from(cand.gas_limit)
                .saturating_mul(U256::from(cand.max_fee_per_gas_wei));
            let initial_remaining = U256::from(50_000_000_000_000_000u128);
            let relay = DelayedMockRelay::start(
                Duration::from_millis(400),
                DelayedRelayResponse::Accept200,
            );
            let hook_calls = Arc::new(AtomicUsize::new(0));
            let (sink, followup) = build_live_nonblocking_test_sink(
                relay.url.clone(),
                now_ms,
                cand.target_block,
                20,
                initial_remaining,
                120,
                Arc::clone(&hook_calls),
            );

            let started = Instant::now();
            let disp = sink.submit_wave_with_context(&cand, &SubmissionContext::default(), &clock);
            let elapsed = started.elapsed();
            assert!(
                elapsed < Duration::from_millis(30),
                "timeout case must return < 30ms (took {:?})",
                elapsed
            );
            assert_eq!(disp.kind, WaveDispositionKind::Submitted);
            assert!(sink.drain_in_flight_submissions(Duration::from_secs(5)));
            assert_eq!(hook_calls.load(Ordering::Acquire), 1);

            let active = sink
                .active_order(&cand.logical_replacement_uuid)
                .expect("HTTP timeout MUST retain active order as RemoteOrderUnknown");
            assert!(active.remote_order_unknown);
            assert_eq!(active.nonce, 20);
            let budget = sink.spend_budget().expect("budget");
            assert_eq!(budget.committed_wei(), worst_gas);
            assert_eq!(budget.reserved_wei(), U256::ZERO);
            assert_eq!(followup.snapshot().total_submitted, 1);

            let mut next_cand = sample_candidate("c10:nb:timeout:next", 302, now_ms);
            next_cand.target_block += 1;
            next_cand.parent_block += 1;
            assert_eq!(
                sink.allocate_nonce_for_candidate(&next_cand)
                    .expect("next nonce"),
                21,
                "nonce 20 MUST NOT be recycled on RemoteOrderUnknown timeout"
            );
        }

        // Subcase B: HTTP 503 after dispatch -> RemoteOrderUnknown, budget committed, nonce preserved.
        {
            let cand = sample_candidate("c10:nb:http503:w1", 303, now_ms);
            let worst_gas = U256::from(cand.gas_limit)
                .saturating_mul(U256::from(cand.max_fee_per_gas_wei));
            let initial_remaining = U256::from(50_000_000_000_000_000u128);
            let relay = DelayedMockRelay::start(
                Duration::from_millis(120),
                DelayedRelayResponse::ServerError503,
            );
            let hook_calls = Arc::new(AtomicUsize::new(0));
            let (sink, followup) = build_live_nonblocking_test_sink(
                relay.url.clone(),
                now_ms,
                cand.target_block,
                30,
                initial_remaining,
                5_000,
                Arc::clone(&hook_calls),
            );

            let started = Instant::now();
            let disp = sink.submit_wave_with_context(&cand, &SubmissionContext::default(), &clock);
            let elapsed = started.elapsed();
            assert!(
                elapsed < Duration::from_millis(30),
                "503 case must return < 30ms (took {:?})",
                elapsed
            );
            assert_eq!(disp.kind, WaveDispositionKind::Submitted);
            assert!(sink.drain_in_flight_submissions(Duration::from_secs(5)));
            assert_eq!(hook_calls.load(Ordering::Acquire), 1);

            let active = sink
                .active_order(&cand.logical_replacement_uuid)
                .expect("HTTP 503 MUST retain active order as RemoteOrderUnknown");
            assert!(active.remote_order_unknown);
            assert_eq!(active.nonce, 30);
            let budget = sink.spend_budget().expect("budget");
            assert_eq!(budget.committed_wei(), worst_gas);
            assert_eq!(budget.reserved_wei(), U256::ZERO);
            assert_eq!(followup.snapshot().total_submitted, 1);

            let mut next_cand = sample_candidate("c10:nb:http503:next", 304, now_ms);
            next_cand.target_block += 1;
            next_cand.parent_block += 1;
            assert_eq!(
                sink.allocate_nonce_for_candidate(&next_cand)
                    .expect("next nonce"),
                31,
                "nonce 30 MUST NOT be recycled on RemoteOrderUnknown 503"
            );
        }
    }

    #[test]
    fn c10_nonblocking_http_dispatch_queue_saturation_and_sync_fail_closed() {
        let now_ms = 1_798_004_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let cand1 = sample_candidate("c10:nb:cap:w1", 401, now_ms);
        let cand2 = sample_candidate("c10:nb:cap:w2", 402, now_ms);
        let mut cand3 = sample_candidate("c10:nb:cap:w3", 403, now_ms);
        cand3.target_block += 1;
        cand3.parent_block += 1;
        let initial_remaining = U256::from(50_000_000_000_000_000u128);
        let relay = DelayedMockRelay::start(
            Duration::from_millis(250),
            DelayedRelayResponse::Accept200,
        );
        let hook_calls = Arc::new(AtomicUsize::new(0));
        let (sink, _followup) = build_live_nonblocking_test_sink(
            relay.url.clone(),
            now_ms,
            cand1.target_block,
            40,
            initial_remaining,
            5_000,
            Arc::clone(&hook_calls),
        );
        let sink = sink.with_async_dispatch_capacity(1);

        // 1. Stale quote fails synchronously before spawning HTTP and does not consume permit.
        let mut stale = cand1.clone();
        stale.quote_expiry_ms = now_ms;
        let stale_disp = sink.submit_wave_with_context(&stale, &SubmissionContext::default(), &clock);
        assert_eq!(stale_disp.kind, WaveDispositionKind::RejectedStaleQuote);
        assert_eq!(sink.in_flight_http_count(), 0);

        // 2. First live wave acquires the single permit and returns < 30ms.
        let t0 = Instant::now();
        let d1 = sink.submit_wave_with_context(&cand1, &SubmissionContext::default(), &clock);
        assert!(t0.elapsed() < Duration::from_millis(30));
        assert_eq!(d1.kind, WaveDispositionKind::Submitted);
        assert_eq!(sink.in_flight_http_count(), 1);

        // 3. Second concurrent wave fails closed synchronously with `submitter_io_queue_full`!
        let d2 = sink.submit_wave_with_context(&cand2, &SubmissionContext::default(), &clock);
        assert_eq!(d2.kind, WaveDispositionKind::ChannelError);
        assert_eq!(d2.reason.as_deref(), Some("submitter_io_queue_full"));
        assert!(d2.signed_tx_hash.is_none());

        // 4. After drain releases the permit, wave 3 dispatches cleanly with nonce 41 (no gap from d2).
        assert!(sink.drain_in_flight_submissions(Duration::from_secs(5)));
        assert_eq!(hook_calls.load(Ordering::Acquire), 1);

        let d3 = sink.submit_wave_with_context(&cand3, &SubmissionContext::default(), &clock);
        assert_eq!(d3.kind, WaveDispositionKind::Submitted);
        assert!(sink.drain_in_flight_submissions(Duration::from_secs(5)));
        assert_eq!(hook_calls.load(Ordering::Acquire), 2);
        assert_eq!(
            sink.active_order(&cand3.logical_replacement_uuid)
                .expect("cand3 active")
                .nonce,
            41
        );
    }

    #[test]
    fn c13_state_stream_routes_exclusively_to_origin_builder() {
        let now_ms = 1_798_005_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let target_block = 26_733_421u64;

        let fb_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let titan_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let beaver_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let rsync_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let bombora_relay =
            DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);

        let receipt_lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let receipt_lines_cb = Arc::clone(&receipt_lines);
        let hook_calls = Arc::new(AtomicUsize::new(0));
        let (sink, _followup) = build_live_nonblocking_test_sink(
            fb_relay.url.clone(),
            now_ms,
            target_block,
            226,
            U256::from(50_000_000_000_000_000u128),
            5_000,
            Arc::clone(&hook_calls),
        );
        let sink = sink
            .with_builder_endpoints(vec![
                BuilderEndpointConfig::flashbots(fb_relay.url.clone()),
                BuilderEndpointConfig::titan(titan_relay.url.clone()),
                BuilderEndpointConfig::beaverbuild(beaver_relay.url.clone()),
                BuilderEndpointConfig::rsync(rsync_relay.url.clone()),
                BuilderEndpointConfig::bombora(bombora_relay.url.clone()),
            ])
            .with_receipt_logger(Arc::new(move |line: &str| {
                lock_unpoisoned(&receipt_lines_cb).push(line.to_string());
            }));

        // 1. Two consecutive `titan-eu` StateStream waves MUST route EXCLUSIVELY to Titan
        //    (NEVER leaking to flashbots / beaverbuild / rsync / bombora) and emit strictly
        //    increasing `replacementSeqNumber` (1 < 2) with identical nonce (226) and UUID!
        let mut titan_w1 = sample_candidate("state-stream:titan-eu:26733421", 5001, now_ms);
        titan_w1.stream_name = "titan-eu".to_string();
        titan_w1.target_block = target_block;
        titan_w1.parent_block = target_block - 1;
        let d_t1 = sink.submit_wave_with_context(&titan_w1, &SubmissionContext::default(), &clock);
        assert_eq!(d_t1.kind, WaveDispositionKind::Submitted);
        assert!(sink.drain_in_flight_submissions(Duration::from_secs(5)));

        let mut titan_w2 = titan_w1.clone();
        titan_w2.seq = 5002;
        titan_w2.wave_index = 2;
        // Latest-frame-wins: lower coinbase_bid_wei (reflected in updated calldata) still submits
        // cleanly with higher repSeq!
        titan_w2.coinbase_bid_wei = U256::from(10_000_000_000_000_000u128);
        titan_w2.calldata = Bytes::from_static(&[0xde, 0xad, 0xbe, 0xee]);
        let d_t2 = sink.submit_wave_with_context(&titan_w2, &SubmissionContext::default(), &clock);
        assert_eq!(d_t2.kind, WaveDispositionKind::Submitted);
        assert!(sink.drain_in_flight_submissions(Duration::from_secs(5)));

        assert_eq!(titan_relay.request_count(), 2, "titan-eu must dispatch ONLY to Titan");
        assert_eq!(fb_relay.request_count(), 0, "titan-eu MUST NOT leak to Flashbots");
        assert_eq!(beaver_relay.request_count(), 0, "titan-eu MUST NOT leak to Beaverbuild");
        assert_eq!(rsync_relay.request_count(), 0, "titan-eu MUST NOT leak to Rsync");
        assert_eq!(bombora_relay.request_count(), 0, "titan-eu MUST NOT leak to Bombora");

        let titan_bodies = lock_unpoisoned(&titan_relay.requests).clone();
        let t1_json: serde_json::Value =
            serde_json::from_str(&titan_bodies[0]).expect("parse titan w1");
        let t2_json: serde_json::Value =
            serde_json::from_str(&titan_bodies[1]).expect("parse titan w2");
        let seq1 = t1_json["params"][0]["replacementSeqNumber"]
            .as_u64()
            .expect("titan w1 replacementSeqNumber");
        let seq2 = t2_json["params"][0]["replacementSeqNumber"]
            .as_u64()
            .expect("titan w2 replacementSeqNumber");
        assert!(
            seq1 >= 1 && seq2 > seq1,
            "consecutive Titan waves must emit strictly increasing replacementSeqNumber ({seq1} vs {seq2})"
        );
        assert_eq!(
            t1_json["params"][0]["replacementUuid"],
            t2_json["params"][0]["replacementUuid"]
        );

        // 2. `bombora` StateStream wave MUST route EXCLUSIVELY to Bombora!
        let mut bombora_w = sample_candidate("state-stream:bombora:26733421", 5003, now_ms);
        bombora_w.stream_name = "bombora".to_string();
        bombora_w.target_block = target_block;
        bombora_w.parent_block = target_block - 1;
        let d_b = sink.submit_wave_with_context(&bombora_w, &SubmissionContext::default(), &clock);
        assert_eq!(d_b.kind, WaveDispositionKind::Submitted);
        assert!(sink.drain_in_flight_submissions(Duration::from_secs(5)));

        assert_eq!(bombora_relay.request_count(), 1, "bombora must dispatch ONLY to Bombora");
        assert_eq!(titan_relay.request_count(), 2, "bombora MUST NOT leak to Titan");
        assert_eq!(fb_relay.request_count(), 0, "bombora MUST NOT leak to Flashbots");
        assert_eq!(beaver_relay.request_count(), 0, "bombora MUST NOT leak to Beaverbuild");
        assert_eq!(rsync_relay.request_count(), 0, "bombora MUST NOT leak to Rsync");

        // 3. `BlockScan` wave (`stream_name = "block-scan"`) MUST fan out to ALL 5 builders!
        let mut block_scan_w =
            sample_candidate("state-stream:block-scan:26733421", 5004, now_ms);
        block_scan_w.stream_name = "block-scan".to_string();
        block_scan_w.target_block = target_block;
        block_scan_w.parent_block = target_block - 1;
        let d_bs =
            sink.submit_wave_with_context(&block_scan_w, &SubmissionContext::default(), &clock);
        assert_eq!(d_bs.kind, WaveDispositionKind::Submitted);
        assert!(sink.drain_in_flight_submissions(Duration::from_secs(5)));

        assert_eq!(fb_relay.request_count(), 1, "BlockScan must fan out to Flashbots");
        assert_eq!(titan_relay.request_count(), 3, "BlockScan must fan out to Titan");
        assert_eq!(beaver_relay.request_count(), 1, "BlockScan must fan out to Beaverbuild");
        assert_eq!(rsync_relay.request_count(), 1, "BlockScan must fan out to Rsync");
        assert_eq!(bombora_relay.request_count(), 2, "BlockScan must fan out to Bombora");

        // 4. Verify `with_receipt_logger` captured real per-builder post-HTTP receipts
        //    (2 titan + 1 bombora + 5 block-scan = 8 total structured single-line receipts),
        //    and NEVER leaked private keys or raw signed tx hex!
        let logged = lock_unpoisoned(&receipt_lines).clone();
        assert_eq!(
            logged.len(),
            8,
            "expected 8 per-builder receipt lines (2 titan + 1 bombora + 5 block-scan), got {}: {:?}",
            logged.len(),
            logged
        );
        let pk_bare = TEST_ANVIL_PK_0.trim_start_matches("0x");
        for line in &logged {
            assert!(
                line.starts_with("[searcher/builder-receipt] "),
                "unexpected receipt prefix: {line}"
            );
            assert!(
                !line.contains('\n') && !line.contains('\r'),
                "must be single-line: {line}"
            );
            assert!(line.contains(&format!("target={target_block} ")));
            assert!(line.contains("channel=builder_bundle "));
            assert!(line.contains("httpStatus=200 "));
            assert!(line.contains("accepted=true "));
            assert!(
                line.contains(
                    "bundleHash=0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2 "
                ),
                "missing bundleHash in receipt: {line}"
            );
            assert!(line.contains("nonce="));
            assert!(line.contains("repSeq="));
            assert!(line.contains("elapsedMs="));
            assert!(line.ends_with("error=none"), "unexpected error field: {line}");
            assert!(
                !line.contains(pk_bare),
                "private key MUST NEVER appear in receipt logs"
            );
            assert!(
                !line.contains("0x02f8"),
                "raw signed tx hex MUST NEVER appear in receipt logs"
            );
        }
        assert!(logged.iter().any(|l| {
            l.contains("stream=titan-eu ")
                && l.contains("builder=titan ")
                && l.contains("nonce=226 ")
                && l.contains(&format!("repSeq={seq1} "))
        }));
        assert!(logged.iter().any(|l| {
            l.contains("stream=titan-eu ")
                && l.contains("builder=titan ")
                && l.contains("nonce=226 ")
                && l.contains(&format!("repSeq={seq2} "))
        }));
        assert!(logged
            .iter()
            .any(|l| l.contains("stream=bombora ") && l.contains("builder=bombora ")));
        for expected_builder in ["flashbots", "titan", "beaverbuild", "rsync", "bombora"] {
            assert!(
                logged.iter().any(|l| {
                    l.contains("stream=block-scan ")
                        && l.contains(&format!("builder={expected_builder} "))
                }),
                "missing block-scan receipt for builder={expected_builder}"
            );
        }

        // 5. Verify rejected builder HTTP 400 receipt also emits structured single-line log
        //    with `httpStatus=400 accepted=false bundleHash=none ... error=definite_bundle_rejection`.
        let reject_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Reject400);
        let rej_lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let rej_lines_cb = Arc::clone(&rej_lines);
        let (rej_sink, _) = build_live_nonblocking_test_sink(
            reject_relay.url.clone(),
            now_ms,
            target_block,
            226,
            U256::from(50_000_000_000_000_000u128),
            5_000,
            Arc::new(AtomicUsize::new(0)),
        );
        let rej_sink = rej_sink
            .with_builder_endpoints(vec![BuilderEndpointConfig::titan(reject_relay.url.clone())])
            .with_receipt_logger(Arc::new(move |line: &str| {
                lock_unpoisoned(&rej_lines_cb).push(line.to_string());
            }));
        let d_rej =
            rej_sink.submit_wave_with_context(&titan_w1, &SubmissionContext::default(), &clock);
        assert_eq!(d_rej.kind, WaveDispositionKind::Submitted);
        assert!(rej_sink.drain_in_flight_submissions(Duration::from_secs(5)));
        let rej_logged = lock_unpoisoned(&rej_lines).clone();
        assert_eq!(rej_logged.len(), 1);
        assert!(
            rej_logged[0].starts_with("[searcher/builder-receipt] ")
                && rej_logged[0].contains("builder=titan ")
                && rej_logged[0].contains("httpStatus=400 ")
                && rej_logged[0].contains("accepted=false ")
                && rej_logged[0].contains("bundleHash=none ")
                && rej_logged[0].contains("nonce=226 ")
                && rej_logged[0].contains("repSeq=1 ")
                && rej_logged[0].contains("error=definite_bundle_rejection"),
            "unexpected rejected receipt line: {}",
            rej_logged[0]
        );
    }

    #[test]
    fn c13_1_reconcile_refunds_dropped_missed_block_spend() {
        let now_ms = 1_798_006_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let b1 = 26_733_500u64;
        let b2 = b1 + 1;
        let b3 = b1 + 2;
        let initial_remaining = U256::from(200_000_000_000_000_000u128); // 0.2 ETH
        let owner_balance = U256::from(150_000_000_000_000_000u128);

        let relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let (sink, _followup) = build_live_nonblocking_test_sink(
            relay.url.clone(),
            now_ms,
            b1,
            226,
            initial_remaining,
            5_000,
            Arc::new(AtomicUsize::new(0)),
        );
        let sink = sink
            .with_nonblocking_http_dispatch(false)
            .with_builder_endpoints(vec![BuilderEndpointConfig::titan(relay.url.clone())]);
        let budget = sink.spend_budget().expect("spend budget");

        // Block 1 (missed): submit Wave 1 + distinct Wave 2 replacement (committing 2x worst_gas!)
        let mut c1_w1 = sample_candidate(&format!("state-stream:titan-eu:{b1}"), 6001, now_ms);
        c1_w1.stream_name = "titan-eu".to_string();
        c1_w1.target_block = b1;
        c1_w1.parent_block = b1 - 1;
        let worst_gas = U256::from(c1_w1.gas_limit)
            .saturating_mul(U256::from(c1_w1.max_fee_per_gas_wei));
        let d1_w1 = sink.submit_wave(&c1_w1, &clock);
        assert_eq!(d1_w1.kind, WaveDispositionKind::Submitted);
        assert_eq!(budget.committed_wei(), worst_gas);

        let mut c1_w2 = c1_w1.clone();
        c1_w2.seq = 6002;
        c1_w2.wave_index = 2;
        c1_w2.calldata = Bytes::from_static(&[0xde, 0xad, 0xbe, 0x02]);
        let d1_w2 = sink.submit_wave(&c1_w2, &clock);
        assert_eq!(d1_w2.kind, WaveDispositionKind::Submitted);
        // C13.3 marginal-max per (signer, target_block, nonce): same-cost replacement adds 0 delta!
        assert_eq!(budget.committed_wei(), worst_gas);
        assert_eq!(
            sink.active_order(&c1_w1.logical_replacement_uuid)
                .expect("b1 active")
                .committed_spend_wei,
            worst_gas
        );

        // Reconcile head = b1 with unchanged pending_nonce = 226 -> FULL refund + nonce reset to 226!
        let sum1 = sink
            .reconcile_onchain_head(b1, 226, owner_balance, now_ms + 1_000)
            .expect("reconcile b1");
        assert_eq!(sum1.dropped_aged_orders.len(), 1);
        assert_eq!(sum1.refunded_spend_wei, worst_gas);
        assert_eq!(sum1.next_local_nonce, 226);
        assert_eq!(budget.committed_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), initial_remaining);

        // Block 2 (missed): allocates exact nonce 226, commits 1x worst_gas, then misses on-chain!
        let mut c2 = sample_candidate(&format!("state-stream:titan-eu:{b2}"), 6003, now_ms);
        c2.stream_name = "titan-eu".to_string();
        c2.target_block = b2;
        c2.parent_block = b1;
        let d2 = sink.submit_wave(&c2, &clock);
        assert_eq!(d2.kind, WaveDispositionKind::Submitted);
        assert_eq!(
            sink.active_order(&c2.logical_replacement_uuid)
                .expect("b2 active")
                .nonce,
            226
        );
        assert_eq!(budget.committed_wei(), worst_gas);

        let sum2 = sink
            .reconcile_onchain_head(b2, 226, owner_balance, now_ms + 2_000)
            .expect("reconcile b2");
        assert_eq!(sum2.dropped_aged_orders.len(), 1);
        assert_eq!(sum2.refunded_spend_wei, worst_gas);
        assert_eq!(sum2.next_local_nonce, 226);
        assert_eq!(budget.committed_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), initial_remaining);

        // Block 3 (LANDS on-chain!): allocates exact nonce 226, then pending_nonce advances to 227 ->
        // committed_wei() MUST stay permanently committed (NOT refunded)!
        let mut c3 = sample_candidate(&format!("state-stream:titan-eu:{b3}"), 6004, now_ms);
        c3.stream_name = "titan-eu".to_string();
        c3.target_block = b3;
        c3.parent_block = b2;
        let d3 = sink.submit_wave(&c3, &clock);
        assert_eq!(d3.kind, WaveDispositionKind::Submitted);
        assert_eq!(
            sink.active_order(&c3.logical_replacement_uuid)
                .expect("b3 active")
                .nonce,
            226
        );
        assert_eq!(budget.committed_wei(), worst_gas);

        let sum3 = sink
            .reconcile_onchain_head(b3, 227, owner_balance, now_ms + 3_000)
            .expect("reconcile b3 landed");
        assert_eq!(sum3.confirmed_orders.len(), 1);
        assert!(sum3.dropped_aged_orders.is_empty());
        assert_eq!(sum3.refunded_spend_wei, U256::ZERO);
        assert_eq!(sum3.next_local_nonce, 227);
        assert_eq!(
            budget.committed_wei(),
            worst_gas,
            "confirmed on-chain order MUST remain permanently committed (never refunded)"
        );
        assert_eq!(budget.remaining_wei(), initial_remaining - worst_gas);
    }

    #[test]
    fn c13_1_idempotent_same_block_arb_tx_hash_skipped_without_http_or_spend() {
        let now_ms = 1_798_007_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let target_block = 26_733_520u64;
        let initial_remaining = U256::from(200_000_000_000_000_000u128);

        let relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let (sink, _followup) = build_live_nonblocking_test_sink(
            relay.url.clone(),
            now_ms,
            target_block,
            226,
            initial_remaining,
            5_000,
            Arc::new(AtomicUsize::new(0)),
        );
        let sink = sink
            .with_nonblocking_http_dispatch(false)
            .with_builder_endpoints(vec![BuilderEndpointConfig::titan(relay.url.clone())]);
        let budget = sink.spend_budget().expect("spend budget");

        let mut w1 =
            sample_candidate(&format!("state-stream:titan-eu:{target_block}"), 7001, now_ms);
        w1.stream_name = "titan-eu".to_string();
        w1.target_block = target_block;
        w1.parent_block = target_block - 1;
        let worst_gas = U256::from(w1.gas_limit)
            .saturating_mul(U256::from(w1.max_fee_per_gas_wei));

        // 1. First wave dispatches normally (1 HTTP request, 1x committed spend).
        let d1 = sink.submit_wave(&w1, &clock);
        assert_eq!(d1.kind, WaveDispositionKind::Submitted);
        assert!(d1.signed_tx_hash.is_some());
        assert_eq!(relay.request_count(), 1);
        assert_eq!(budget.committed_wei(), worst_gas);

        // 2. Byte-identical second wave (same target_block, UUID, calldata, gas, fees -> exact
        //    same signed_tx_hash) MUST be skipped with 0 extra HTTP requests, 0 extra spend, and
        //    0 replacementSeqNumber increment!
        let mut w2_dup = w1.clone();
        w2_dup.seq = 7002;
        w2_dup.revision = 2;
        let d2 = sink.submit_wave(&w2_dup, &clock);
        assert_eq!(d2.kind, WaveDispositionKind::Submitted);
        assert_eq!(d2.signed_tx_hash, d1.signed_tx_hash);
        assert_eq!(
            d2.reason.as_deref(),
            Some("idempotent_same_tx_hash_skipped")
        );
        assert_eq!(
            relay.request_count(),
            1,
            "byte-identical duplicate wave MUST NOT send a 2nd HTTP request"
        );
        assert_eq!(
            budget.committed_wei(),
            worst_gas,
            "byte-identical duplicate wave MUST charge ONLY 1x SessionSpendBudget"
        );
        assert_eq!(budget.remaining_wei(), initial_remaining - worst_gas);

        // 3. Third wave with changed calldata/bid produces a DIFFERENT signed_tx_hash and
        //    dispatches normally (2 total HTTP requests, replacementSeqNumber = 2)!
        let mut w3_changed = w1.clone();
        w3_changed.seq = 7003;
        w3_changed.revision = 3;
        w3_changed.coinbase_bid_wei = U256::from(12_000_000_000_000_000u128);
        w3_changed.calldata = Bytes::from_static(&[0xde, 0xad, 0xbe, 0x03]);
        let d3 = sink.submit_wave(&w3_changed, &clock);
        assert_eq!(d3.kind, WaveDispositionKind::Submitted);
        assert_ne!(d3.signed_tx_hash, d1.signed_tx_hash);
        assert_eq!(d3.reason, None);
        assert_eq!(relay.request_count(), 2);
        // C13.3 marginal-max per (signer, target_block, nonce): same-cost replacement adds 0 delta!
        assert_eq!(budget.committed_wei(), worst_gas);

        let bodies = lock_unpoisoned(&relay.requests).clone();
        let req1: serde_json::Value = serde_json::from_str(&bodies[0]).expect("parse req1");
        let req2: serde_json::Value = serde_json::from_str(&bodies[1]).expect("parse req2");
        assert_eq!(req1["params"][0]["replacementSeqNumber"].as_u64(), Some(1));
        assert_eq!(
            req2["params"][0]["replacementSeqNumber"].as_u64(),
            Some(2),
            "skipped duplicate wave must not increment replacementSeqNumber"
        );
    }

    #[test]
    fn c13_1_dual_stream_same_block_shares_executable_nonce_zero_gap() {
        let now_ms = 1_798_008_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let b1 = 26_733_540u64;
        let b2 = b1 + 1;
        let initial_remaining = U256::from(200_000_000_000_000_000u128);
        let owner_balance = U256::from(150_000_000_000_000_000u128);

        let titan_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let bombora_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let (sink, _followup) = build_live_nonblocking_test_sink(
            titan_relay.url.clone(),
            now_ms,
            b1,
            226,
            initial_remaining,
            5_000,
            Arc::new(AtomicUsize::new(0)),
        );
        let sink = sink
            .with_nonblocking_http_dispatch(false)
            .with_builder_endpoints(vec![
                BuilderEndpointConfig::titan(titan_relay.url.clone()),
                BuilderEndpointConfig::bombora(bombora_relay.url.clone()),
            ]);
        let budget = sink.spend_budget().expect("spend budget");

        // Block 1: Bombora AND Titan BOTH submit on the SAME target_block b1 ->
        // BOTH MUST share executable nonce 226 (ZERO nonce gap on Titan!).
        let mut bombora_b1 =
            sample_candidate(&format!("state-stream:bombora:{b1}"), 8001, now_ms);
        bombora_b1.stream_name = "bombora".to_string();
        bombora_b1.target_block = b1;
        bombora_b1.parent_block = b1 - 1;
        let worst_gas = U256::from(bombora_b1.gas_limit)
            .saturating_mul(U256::from(bombora_b1.max_fee_per_gas_wei));

        let mut titan_b1 =
            sample_candidate(&format!("state-stream:titan-eu:{b1}"), 8002, now_ms);
        titan_b1.stream_name = "titan-eu".to_string();
        titan_b1.target_block = b1;
        titan_b1.parent_block = b1 - 1;
        titan_b1.calldata = Bytes::from_static(&[0xca, 0xfe, 0xba, 0xbe]);

        let d_b1 = sink.submit_wave(&bombora_b1, &clock);
        let d_t1 = sink.submit_wave(&titan_b1, &clock);
        assert_eq!(d_b1.kind, WaveDispositionKind::Submitted);
        assert_eq!(d_t1.kind, WaveDispositionKind::Submitted);
        assert_eq!(bombora_relay.request_count(), 1);
        assert_eq!(titan_relay.request_count(), 1);
        assert_eq!(
            sink.active_order(&bombora_b1.logical_replacement_uuid)
                .expect("bombora b1 active")
                .nonce,
            226
        );
        assert_eq!(
            sink.active_order(&titan_b1.logical_replacement_uuid)
                .expect("titan b1 active")
                .nonce,
            226,
            "sibling stream on the same target_block MUST share executable nonce 226 (no gap!)"
        );
        // C13.3 marginal-max per (signer, target_block, nonce): competing siblings only commit 1x peak!
        assert_eq!(budget.committed_wei(), worst_gas);

        // Block 1 misses on-chain (pending_nonce still 226) -> BOTH orders drop, ALL spend refunds,
        // next_local_nonce cleanly returns to 226 (no double-decrement!).
        let sum_miss = sink
            .reconcile_onchain_head(b1, 226, owner_balance, now_ms + 1_000)
            .expect("reconcile b1 miss");
        assert_eq!(sum_miss.dropped_aged_orders.len(), 2);
        assert_eq!(sum_miss.refunded_spend_wei, worst_gas);
        assert_eq!(sum_miss.next_local_nonce, 226);
        assert_eq!(budget.committed_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), initial_remaining);

        // Block 2: BOTH streams again share nonce 226, and ONE lands (pending_nonce -> 227) ->
        // marginal-max already committed exact 1x spend, so 0 excess refund needed and 1x stays committed!
        let mut bombora_b2 =
            sample_candidate(&format!("state-stream:bombora:{b2}"), 8003, now_ms);
        bombora_b2.stream_name = "bombora".to_string();
        bombora_b2.target_block = b2;
        bombora_b2.parent_block = b1;

        let mut titan_b2 =
            sample_candidate(&format!("state-stream:titan-eu:{b2}"), 8004, now_ms);
        titan_b2.stream_name = "titan-eu".to_string();
        titan_b2.target_block = b2;
        titan_b2.parent_block = b1;
        titan_b2.calldata = Bytes::from_static(&[0xca, 0xfe, 0xba, 0x02]);

        assert_eq!(sink.submit_wave(&bombora_b2, &clock).kind, WaveDispositionKind::Submitted);
        assert_eq!(sink.submit_wave(&titan_b2, &clock).kind, WaveDispositionKind::Submitted);
        assert_eq!(
            sink.active_order(&bombora_b2.logical_replacement_uuid)
                .expect("bombora b2")
                .nonce,
            226
        );
        assert_eq!(
            sink.active_order(&titan_b2.logical_replacement_uuid)
                .expect("titan b2")
                .nonce,
            226
        );

        let sum_land = sink
            .reconcile_onchain_head(b2, 227, owner_balance, now_ms + 2_000)
            .expect("reconcile b2 landed");
        assert_eq!(sum_land.confirmed_orders.len(), 2);
        assert!(sum_land.dropped_aged_orders.is_empty());
        assert_eq!(sum_land.refunded_spend_wei, U256::ZERO);
        assert_eq!(sum_land.next_local_nonce, 227);
        assert_eq!(
            budget.committed_wei(),
            worst_gas,
            "at most 1 tx can land on nonce 226; marginal-max keeps exact 1x committed"
        );
        assert_eq!(budget.remaining_wei(), initial_remaining - worst_gas);
    }

    #[test]
    fn c13_1_unmatched_private_state_stream_fails_closed_no_leak() {
        let now_ms = 1_798_009_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let target_block = 26_733_560u64;
        let initial_remaining = U256::from(200_000_000_000_000_000u128);

        // Configure ONLY Titan (single endpoint!) — NO Bombora endpoint configured!
        let titan_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let receipt_lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let receipt_lines_cb = Arc::clone(&receipt_lines);
        let (sink, _followup) = build_live_nonblocking_test_sink(
            titan_relay.url.clone(),
            now_ms,
            target_block,
            226,
            initial_remaining,
            5_000,
            Arc::new(AtomicUsize::new(0)),
        );
        let sink = sink
            .with_nonblocking_http_dispatch(false)
            .with_builder_endpoints(vec![BuilderEndpointConfig::titan(titan_relay.url.clone())])
            .with_receipt_logger(Arc::new(move |line: &str| {
                lock_unpoisoned(&receipt_lines_cb).push(line.to_string());
            }));
        let budget = sink.spend_budget().expect("spend budget");

        // Bombora private StateStream wave MUST fail closed (ZERO leak to Titan, ZERO spend,
        // ZERO nonce consumption, clean receipt log with `missing_origin_builder_endpoint`)!
        let mut bombora_w =
            sample_candidate(&format!("state-stream:bombora:{target_block}"), 9001, now_ms);
        bombora_w.stream_name = "bombora".to_string();
        bombora_w.target_block = target_block;
        bombora_w.parent_block = target_block - 1;

        let disp = sink.submit_wave(&bombora_w, &clock);
        assert_eq!(disp.kind, WaveDispositionKind::RejectedSafetyGuard);
        assert!(
            disp.reason
                .as_deref()
                .is_some_and(|r| r.contains("missing_origin_builder_endpoint")),
            "expected missing_origin_builder_endpoint reason, got {:?}",
            disp.reason
        );
        assert_eq!(
            titan_relay.request_count(),
            0,
            "unmatched Bombora private StateStream MUST NOT leak to Titan!"
        );
        assert_eq!(budget.committed_wei(), U256::ZERO);
        assert_eq!(budget.reserved_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), initial_remaining);
        assert!(sink.active_orders().is_empty());

        let logged = lock_unpoisoned(&receipt_lines).clone();
        assert_eq!(logged.len(), 1);
        assert!(
            logged[0].starts_with("[searcher/builder-receipt] ")
                && logged[0].contains("stream=bombora ")
                && logged[0].contains("accepted=false ")
                && logged[0].contains("error=missing_origin_builder_endpoint"),
            "unexpected fail-closed receipt log: {}",
            logged[0]
        );

        // Next Titan wave MUST still allocate exact nonce 226 and dispatch cleanly!
        let mut titan_w =
            sample_candidate(&format!("state-stream:titan-eu:{target_block}"), 9002, now_ms);
        titan_w.stream_name = "titan-eu".to_string();
        titan_w.target_block = target_block;
        titan_w.parent_block = target_block - 1;
        let disp_t = sink.submit_wave(&titan_w, &clock);
        assert_eq!(disp_t.kind, WaveDispositionKind::Submitted);
        assert_eq!(titan_relay.request_count(), 1);
        assert_eq!(
            sink.active_order(&titan_w.logical_replacement_uuid)
                .expect("titan active")
                .nonce,
            226
        );
    }

    #[test]
    fn c13_3_marginal_max_spend_three_competing_waves_and_missed_block_refund() {
        let now_ms = 1_798_010_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let tb = 26_740_200u64;
        let cap = U256::from(60_000_000_000_000_000u128); // 0.06 ETH (< 0.12 ETH sum, > 0.05 ETH peak!)
        let owner_balance = U256::from(150_000_000_000_000_000u128);

        let titan_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let fb_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let (sink, _followup) = build_live_nonblocking_test_sink(
            titan_relay.url.clone(),
            now_ms,
            tb,
            226,
            cap,
            5_000,
            Arc::new(AtomicUsize::new(0)),
        );
        let sink = sink
            .with_nonblocking_http_dispatch(false)
            .with_builder_endpoints(vec![
                BuilderEndpointConfig::titan(titan_relay.url.clone()),
                BuilderEndpointConfig::flashbots(fb_relay.url.clone()),
            ]);
        let budget = sink.spend_budget().expect("spend budget");
        let victim_raw = Bytes::from_static(&[0x02, 0xf8, 0x05, 0xaa, 0xbb, 0xcc]);

        // Wave 1: StateStream (0.03 ETH = 300_000 gas * 100 gwei)
        let mut w_ss = sample_candidate(&format!("state-stream:titan-eu:{tb}"), 9101, now_ms);
        w_ss.stream_name = "titan-eu".to_string();
        w_ss.target_block = tb;
        w_ss.parent_block = tb - 1;
        w_ss.gas_limit = 300_000;
        w_ss.max_fee_per_gas_wei = 100_000_000_000; // 100 gwei -> 0.03 ETH
        let cost_03 = U256::from(30_000_000_000_000_000u128);

        // Wave 2: Victim Pass A (0.05 ETH = 500_000 gas * 100 gwei)
        let mut w_pass_a =
            sample_candidate(&format!("victim:public-mempool:deadbeef:base:{tb}"), 9102, now_ms);
        w_pass_a.stream_name = "public-mempool".to_string();
        w_pass_a.target_block = tb;
        w_pass_a.parent_block = tb - 1;
        w_pass_a.gas_limit = 500_000;
        w_pass_a.max_fee_per_gas_wei = 100_000_000_000; // 0.05 ETH
        w_pass_a.calldata = Bytes::from_static(&[0xaa, 0x01]);
        let ctx_a = SubmissionContext {
            victim_raw_txs: vec![victim_raw.clone()],
            victim_tx_hashes: vec![B256::repeat_byte(0xde)],
            target_channels: vec![WaveChannelKind::BuilderBundle],
            requires_victim_context: true,
            overlay_builder_stream: None,
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };
        let cost_05 = U256::from(50_000_000_000_000_000u128);

        // Wave 3: Victim Pass B (0.04 ETH = 400_000 gas * 100 gwei)
        let mut w_pass_b = sample_candidate(
            &format!("victim:public-mempool:deadbeef:overlay:titan-eu:{tb}"),
            9103,
            now_ms,
        );
        w_pass_b.stream_name = "public-mempool".to_string();
        w_pass_b.target_block = tb;
        w_pass_b.parent_block = tb - 1;
        w_pass_b.gas_limit = 400_000;
        w_pass_b.max_fee_per_gas_wei = 100_000_000_000; // 0.04 ETH
        w_pass_b.calldata = Bytes::from_static(&[0xbb, 0x02]);
        let ctx_b = SubmissionContext {
            victim_raw_txs: vec![victim_raw],
            victim_tx_hashes: vec![B256::repeat_byte(0xde)],
            target_channels: vec![WaveChannelKind::BuilderBundle],
            requires_victim_context: true,
            overlay_builder_stream: Some("titan-eu".to_string()),
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };

        assert_eq!(sink.submit_wave(&w_ss, &clock).kind, WaveDispositionKind::Submitted);
        assert_eq!(budget.committed_wei(), cost_03);

        assert_eq!(
            sink.submit_wave_with_context(&w_pass_a, &ctx_a, &clock).kind,
            WaveDispositionKind::Submitted
        );
        assert_eq!(budget.committed_wei(), cost_05);

        assert_eq!(
            sink.submit_wave_with_context(&w_pass_b, &ctx_b, &clock).kind,
            WaveDispositionKind::Submitted
        );
        // All 3 share exact nonce 226 and total consumed budget is ONLY peak 0.05 ETH (NOT 0.12 ETH)!
        assert_eq!(
            sink.active_order(&w_ss.logical_replacement_uuid)
                .expect("ss")
                .nonce,
            226
        );
        assert_eq!(
            sink.active_order(&w_pass_a.logical_replacement_uuid)
                .expect("pass a")
                .nonce,
            226
        );
        assert_eq!(
            sink.active_order(&w_pass_b.logical_replacement_uuid)
                .expect("pass b")
                .nonce,
            226
        );
        assert_eq!(
            budget.committed_wei(),
            cost_05,
            "3 competing waves (0.03 / 0.05 / 0.04 ETH) on same nonce MUST only consume 0.05 ETH"
        );
        assert_eq!(budget.remaining_wei(), cap - cost_05);

        // Missed block reconciliation refunds the full 0.05 ETH cleanly!
        let sum = sink
            .reconcile_onchain_head(tb, 226, owner_balance, now_ms + 1_000)
            .expect("reconcile missed");
        assert_eq!(sum.dropped_aged_orders.len(), 3);
        assert_eq!(sum.refunded_spend_wei, cost_05);
        assert_eq!(sum.next_local_nonce, 226);
        assert_eq!(budget.committed_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), cap);
    }

    #[test]
    fn c13_3_overlay_builder_stream_strong_typed_routing_fail_closed() {
        let now_ms = 1_798_011_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let tb = 26_740_300u64;

        // 1. Direct unit tests on `select_builder_endpoints_for_stream`:
        let all_eps = vec![
            BuilderEndpointConfig::flashbots("http://127.0.0.1:9001"),
            BuilderEndpointConfig::titan("http://127.0.0.1:9002"),
            BuilderEndpointConfig::beaverbuild("http://127.0.0.1:9003"),
            BuilderEndpointConfig::bombora("http://127.0.0.1:9004"),
        ];
        // Pass A (`overlay_builder_stream = None`, `is_victim_backrun = true`) -> fans out to ALL 4!
        let pass_a_eps =
            select_builder_endpoints_for_stream(all_eps.clone(), "public-mempool", true, None);
        assert_eq!(pass_a_eps.len(), 4);

        // Pass B (`overlay_builder_stream = Some("titan-eu")`, `is_victim_backrun = true`) -> ONLY Titan!
        let pass_b_titan = select_builder_endpoints_for_stream(
            all_eps.clone(),
            "public-mempool",
            true,
            Some("titan-eu"),
        );
        assert_eq!(pass_b_titan.len(), 1);
        assert_eq!(pass_b_titan[0].name, "titan");

        // Pass B (`overlay_builder_stream = Some("bombora")`) with NO Bombora configured -> Vec::new() (fail-closed!)
        let no_bombora_eps = vec![
            BuilderEndpointConfig::flashbots("http://127.0.0.1:9001"),
            BuilderEndpointConfig::titan("http://127.0.0.1:9002"),
            BuilderEndpointConfig::beaverbuild("http://127.0.0.1:9003"),
        ];
        let pass_b_missing = select_builder_endpoints_for_stream(
            no_bombora_eps,
            "public-mempool",
            true,
            Some("bombora"),
        );
        assert!(
            pass_b_missing.is_empty(),
            "Pass B with unconfigured overlay builder MUST fail closed (0 leak!)"
        );

        // 2. End-to-end LiveMultiChannelWaveSink HTTP dispatch verification:
        let fb_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let titan_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let beaver_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let initial_remaining = U256::from(200_000_000_000_000_000u128);
        let (sink, _followup) = build_live_nonblocking_test_sink(
            titan_relay.url.clone(),
            now_ms,
            tb,
            300,
            initial_remaining,
            5_000,
            Arc::new(AtomicUsize::new(0)),
        );
        let sink = sink
            .with_nonblocking_http_dispatch(false)
            .with_builder_endpoints(vec![
                BuilderEndpointConfig::flashbots(fb_relay.url.clone()),
                BuilderEndpointConfig::titan(titan_relay.url.clone()),
                BuilderEndpointConfig::beaverbuild(beaver_relay.url.clone()),
            ]);

        let victim_raw = Bytes::from_static(&[0x02, 0xf8, 0x05, 0x12, 0x34, 0x56]);
        let victim_hash = B256::repeat_byte(0xab);

        // A. PublicMempool Pass A (`overlay_builder_stream = None`) -> ALL 3 builders!
        let mut cand_a =
            sample_candidate(&format!("victim:public-mempool:abababab:base:{tb}"), 9201, now_ms);
        cand_a.stream_name = "public-mempool".to_string();
        cand_a.target_block = tb;
        cand_a.parent_block = tb - 1;
        let ctx_a = SubmissionContext {
            victim_raw_txs: vec![victim_raw.clone()],
            victim_tx_hashes: vec![victim_hash],
            target_channels: vec![WaveChannelKind::BuilderBundle],
            requires_victim_context: true,
            overlay_builder_stream: None,
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };
        assert_eq!(
            sink.submit_wave_with_context(&cand_a, &ctx_a, &clock).kind,
            WaveDispositionKind::Submitted
        );
        assert_eq!(fb_relay.request_count(), 1);
        assert_eq!(titan_relay.request_count(), 1);
        assert_eq!(beaver_relay.request_count(), 1);

        // B. PublicMempool Pass B (`overlay_builder_stream = Some("titan-eu")`) -> EXCLUSIVELY Titan!
        let mut cand_b = sample_candidate(
            &format!("victim:public-mempool:abababab:overlay:titan-eu:{tb}"),
            9202,
            now_ms,
        );
        cand_b.stream_name = "public-mempool".to_string();
        cand_b.target_block = tb;
        cand_b.parent_block = tb - 1;
        cand_b.calldata = Bytes::from_static(&[0xca, 0xfe, 0x01]);
        let ctx_b = SubmissionContext {
            victim_raw_txs: vec![victim_raw.clone()],
            victim_tx_hashes: vec![victim_hash],
            target_channels: vec![WaveChannelKind::BuilderBundle],
            requires_victim_context: true,
            overlay_builder_stream: Some("titan-eu".to_string()),
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };
        assert_eq!(
            sink.submit_wave_with_context(&cand_b, &ctx_b, &clock).kind,
            WaveDispositionKind::Submitted
        );
        assert_eq!(
            fb_relay.request_count(),
            1,
            "Pass B (titan-eu) MUST NOT leak to Flashbots!"
        );
        assert_eq!(
            beaver_relay.request_count(),
            1,
            "Pass B (titan-eu) MUST NOT leak to Beaverbuild!"
        );
        assert_eq!(
            titan_relay.request_count(),
            2,
            "Pass B (titan-eu) MUST dispatch exclusively to Titan"
        );

        // C. PublicMempool Pass B (`overlay_builder_stream = Some("bombora")`, unconfigured) -> FAIL CLOSED!
        let mut cand_c = sample_candidate(
            &format!("victim:public-mempool:abababab:overlay:bombora:{tb}"),
            9203,
            now_ms,
        );
        cand_c.stream_name = "public-mempool".to_string();
        cand_c.target_block = tb;
        cand_c.parent_block = tb - 1;
        cand_c.calldata = Bytes::from_static(&[0xca, 0xfe, 0x02]);
        let ctx_c = SubmissionContext {
            victim_raw_txs: vec![victim_raw],
            victim_tx_hashes: vec![victim_hash],
            target_channels: vec![WaveChannelKind::BuilderBundle],
            requires_victim_context: true,
            overlay_builder_stream: Some("bombora".to_string()),
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };
        let disp_c = sink.submit_wave_with_context(&cand_c, &ctx_c, &clock);
        assert_eq!(disp_c.kind, WaveDispositionKind::RejectedSafetyGuard);
        assert!(
            disp_c
                .reason
                .as_deref()
                .is_some_and(|r| r.contains("missing_origin_builder_endpoint")),
            "expected missing_origin_builder_endpoint, got {:?}",
            disp_c.reason
        );
        assert_eq!(fb_relay.request_count(), 1);
        assert_eq!(titan_relay.request_count(), 2);
        assert_eq!(beaver_relay.request_count(), 1);
    }

    #[test]
    fn track1_b0_mev_share_privacy_builders_bundle_a_b_replacement_and_fail_closed() {
        let now_ms = 1_798_012_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let tb = 26_740_400u64;
        let owner = derive_signer_address(TEST_ANVIL_PK_0).expect("derive owner");
        let share_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);

        let safety_cfg = LiveSafetyConfig {
            chain_id: 1,
            dry_run: false,
            broadcast_enabled: true,
            max_single_tx_eth_wei: U256::from(1_000_000_000_000_000_000u128),
            min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
            max_gas_price_wei: U256::from(100_000_000_000u128),
            min_net_profit_wei: U256::from(1_000_000_000_000_000u128),
            require_pending_bounded_live_session: true,
            require_coinbase_tipper_deployed: true,
            enforce_standing_position_safety: true,
            require_trusted_metadata_for_wave: true,
            executor_address: Address::repeat_byte(0x11),
            owner_address: owner,
            coinbase_tipper_address: Address::repeat_byte(0x33),
            authorized_run_dir: "/tmp/mev-submitter-b0-mevshare-test".into(),
            protected_addresses: vec![Address::repeat_byte(0x11)],
        };
        let initial_remaining = U256::from(200_000_000_000_000_000u128);
        let owner_balance = U256::from(150_000_000_000_000_000u128);
        let runtime_state = LiveSafetyRuntimeState {
            owner_eth_balance_wei: owner_balance,
            max_wallet_wei: Some(crate::safety::AUTHORIZED_MAX_WALLET_WEI),
            signer_address: Some(owner),
            onchain_executor_owner: Some(owner),
            bounded_session: Some(crate::safety::BoundedLiveSessionMarker {
                session_id: "b0-mev-share-session".to_string(),
                max_blocks: 100,
                max_spend_wei: initial_remaining,
                expires_at_ms: now_ms + 300_000,
                armed: true,
            }),
            bounded_session_bounds: Some(crate::safety::BoundedLiveSessionBounds {
                first_target_block: tb,
                last_target_block: tb + 99,
                cumulative_spent_wei: U256::ZERO,
            }),
            coinbase_tipper_bytecode: crate::safety::COINBASE_TIPPER_RUNTIME_BYTES.to_vec(),
            expected_tipper_codehash: Some(crate::safety::canonical_coinbase_tipper_codehash()),
            leaves_standing_position: false,
            standing_position_residual_wei: U256::ZERO,
            standing_position_authorized: false,
            dry_run_state_only: false,
            session_remaining_spend_wei: Some(initial_remaining),
            tipper_bytecode_verified_onchain: true,
            standing_position_verified_clean: true,
        };
        let followup = Arc::new(SubmissionFollowup::new(
            crate::followup::CircuitBreakerConfig::default(),
            Some(owner_balance),
        ));
        let sink = LiveMultiChannelWaveSink::new_multi_channel(
            vec![ChannelRouteConfig::mev_share(share_relay.url.clone())],
            safety_cfg.clone(),
        )
        .expect("mev-share sink")
        .with_signer_private_key(TEST_ANVIL_PK_0)
        .with_allow_localhost_for_tests(true)
        .with_followup(Arc::clone(&followup))
        .with_safety_state(runtime_state.clone());
        sink.sync_onchain_nonce(400).expect("sync nonce");

        let victim_hash = B256::repeat_byte(0xef);
        let victim_hash_hex = format!("{victim_hash:#x}");

        // 1. Bundle A (`overlay_builder_stream = None`) -> emits full 6-builder official list!
        let mut cand_a =
            sample_candidate(&format!("victim:mev-share:efef:base:{tb}"), 9301, now_ms);
        cand_a.stream_name = "mev-share".to_string();
        cand_a.target_block = tb;
        cand_a.parent_block = tb - 1;
        cand_a.nonce = 0;
        let ctx_a = SubmissionContext {
            victim_raw_txs: Vec::new(),
            victim_tx_hashes: vec![victim_hash],
            target_channels: vec![WaveChannelKind::MevShare],
            requires_victim_context: true,
            overlay_builder_stream: None,
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };
        let disp_a = sink.submit_wave_with_context(&cand_a, &ctx_a, &clock);
        assert_eq!(
            disp_a.kind,
            WaveDispositionKind::Submitted,
            "Bundle A must submit: {:?}",
            disp_a.reason
        );
        assert_eq!(share_relay.request_count(), 1);
        let req_a: serde_json::Value =
            serde_json::from_str(&lock_unpoisoned(&share_relay.requests)[0]).expect("parse req A");
        assert_eq!(req_a["method"], "mev_sendBundle");
        assert_eq!(req_a["params"][0]["body"][0]["hash"], victim_hash_hex);
        assert_eq!(
            req_a["params"][0]["privacy"]["builders"],
            serde_json::json!([
                "flashbots",
                "beaverbuild.org",
                "Titan",
                "builder0x69",
                "f1b.io"
            ])
        );

        // 2. Bundle B (`overlay_builder_stream = Some("titan-eu")`) -> `"privacy":{"builders":["Titan"]}` ONLY!
        let mut cand_b = sample_candidate(
            &format!("victim:mev-share:efef:overlay:titan-eu:{tb}"),
            9302,
            now_ms,
        );
        cand_b.stream_name = "mev-share".to_string();
        cand_b.target_block = tb;
        cand_b.parent_block = tb - 1;
        cand_b.nonce = 0;
        cand_b.calldata = Bytes::from_static(&[0xaa, 0xbb, 0x01]);
        let ctx_b = SubmissionContext {
            victim_raw_txs: Vec::new(),
            victim_tx_hashes: vec![victim_hash],
            target_channels: vec![WaveChannelKind::MevShare],
            requires_victim_context: true,
            overlay_builder_stream: Some("titan-eu".to_string()),
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };
        let disp_b = sink.submit_wave_with_context(&cand_b, &ctx_b, &clock);
        assert_eq!(
            disp_b.kind,
            WaveDispositionKind::Submitted,
            "Bundle B (titan-eu) must submit: {:?}",
            disp_b.reason
        );
        assert_eq!(share_relay.request_count(), 2);
        let req_b: serde_json::Value =
            serde_json::from_str(&lock_unpoisoned(&share_relay.requests)[1]).expect("parse req B");
        assert_eq!(
            req_b["params"][0]["privacy"]["builders"],
            serde_json::json!(["Titan"])
        );

        // 3. Wave 2 replacement of Bundle B MUST preserve `overlay_builder_stream = Some("titan-eu")`
        //    and STILL emit `["Titan"]` ONLY (never degrading to full builder list)!
        let mut cand_b_w2 = cand_b.clone();
        cand_b_w2.wave_index = 2;
        cand_b_w2.calldata = Bytes::from_static(&[0xaa, 0xbb, 0x02]);
        let repl_b_w2 = sink.sign_wave(&cand_b_w2, &clock).expect("sign repl B w2");
        let repl_out = sink
            .revoke_or_replace(
                &RevokeOrReplaceRequest {
                    stream_name: cand_b.stream_name.clone(),
                    target_block: tb,
                    logical_replacement_uuid: cand_b.logical_replacement_uuid.clone(),
                    cancel_gen: 0,
                    reason: "mev_share_bundle_b_replace".to_string(),
                    revoked_venue_keys: vec![],
                    replacement: Some(repl_b_w2),
                    requested_at_ms: now_ms + 10,
                },
                &clock,
            )
            .expect("Bundle B replacement must succeed");
        assert_eq!(repl_out, RevokeOrReplaceOutcome::Replaced);
        assert_eq!(share_relay.request_count(), 3);
        let req_b_w2: serde_json::Value =
            serde_json::from_str(&lock_unpoisoned(&share_relay.requests)[2])
                .expect("parse req B w2");
        assert_eq!(
            req_b_w2["params"][0]["privacy"]["builders"],
            serde_json::json!(["Titan"])
        );

        // 4. Bundle B with unmapped stream (`Some("bombora")` and `Some("unknown-stream")`) ->
        //    FAIL CLOSED with 0 HTTP requests sent (no leak to Flashbots or any other builder)!
        for (idx, unmapped) in ["bombora", "unknown-stream"].iter().enumerate() {
            let mut cand_bad = sample_candidate(
                &format!("victim:mev-share:efef:overlay:{unmapped}:{tb}"),
                9310 + idx as u64,
                now_ms,
            );
            cand_bad.stream_name = "mev-share".to_string();
            cand_bad.target_block = tb;
            cand_bad.parent_block = tb - 1;
            cand_bad.nonce = 0;
            cand_bad.calldata = Bytes::from(vec![0xee, idx as u8]);
            let ctx_bad = SubmissionContext {
                victim_raw_txs: Vec::new(),
                victim_tx_hashes: vec![victim_hash],
                target_channels: vec![WaveChannelKind::MevShare],
                requires_victim_context: true,
                overlay_builder_stream: Some((*unmapped).to_string()),
                ofa_fanout_authorized: false,
                ..SubmissionContext::default()
            };
            let disp_bad = sink.submit_wave_with_context(&cand_bad, &ctx_bad, &clock);
            assert_eq!(
                disp_bad.kind,
                WaveDispositionKind::RejectedSafetyGuard,
                "unmapped stream '{unmapped}' must fail closed"
            );
            assert!(
                disp_bad
                    .reason
                    .as_deref()
                    .is_some_and(|r| r.contains("mev_share_unmapped_overlay_builder_stream")),
                "expected mev_share_unmapped_overlay_builder_stream for '{unmapped}', got {:?}",
                disp_bad.reason
            );
        }
        assert_eq!(
            share_relay.request_count(),
            3,
            "unmapped Bundle B streams MUST send 0 HTTP requests"
        );

        // 5. Configurable custom Bundle A builder list + explicit Bundle B stream mapping override!
        let custom_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let custom_route = ChannelRouteConfig::mev_share(custom_relay.url.clone())
            .with_mev_share_privacy_builders(vec!["flashbots".to_string(), "Titan".to_string()])
            .with_mev_share_stream_builder_override("bombora", "BomboraBuilder");
        let custom_sink = LiveMultiChannelWaveSink::new_multi_channel(vec![custom_route], safety_cfg)
            .expect("custom mev-share sink")
            .with_signer_private_key(TEST_ANVIL_PK_0)
            .with_allow_localhost_for_tests(true)
            .with_followup(followup)
            .with_safety_state(runtime_state);
        custom_sink.sync_onchain_nonce(500).expect("sync nonce");

        assert_eq!(
            custom_sink
                .submit_wave_with_context(&cand_a, &ctx_a, &clock)
                .kind,
            WaveDispositionKind::Submitted
        );
        let mut cand_bombora = sample_candidate(
            &format!("victim:mev-share:efef:overlay:bombora-mapped:{tb}"),
            9320,
            now_ms,
        );
        cand_bombora.stream_name = "mev-share".to_string();
        cand_bombora.target_block = tb;
        cand_bombora.parent_block = tb - 1;
        cand_bombora.nonce = 0;
        cand_bombora.calldata = Bytes::from_static(&[0xdd, 0x01]);
        let ctx_bombora = SubmissionContext {
            victim_raw_txs: Vec::new(),
            victim_tx_hashes: vec![victim_hash],
            target_channels: vec![WaveChannelKind::MevShare],
            requires_victim_context: true,
            overlay_builder_stream: Some("bombora".to_string()),
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };
        assert_eq!(
            custom_sink
                .submit_wave_with_context(&cand_bombora, &ctx_bombora, &clock)
                .kind,
            WaveDispositionKind::Submitted
        );
        assert_eq!(custom_relay.request_count(), 2);
        let custom_a: serde_json::Value =
            serde_json::from_str(&lock_unpoisoned(&custom_relay.requests)[0]).expect("custom A");
        assert_eq!(
            custom_a["params"][0]["privacy"]["builders"],
            serde_json::json!(["flashbots", "Titan"])
        );
        let custom_b: serde_json::Value =
            serde_json::from_str(&lock_unpoisoned(&custom_relay.requests)[1]).expect("custom B");
        assert_eq!(
            custom_b["params"][0]["privacy"]["builders"],
            serde_json::json!(["BomboraBuilder"])
        );
    }

    #[test]
    fn wave2_ofa_overlay_fanout_defense_in_depth_mev_blocker_and_servo() {
        let now_ms = 1_798_013_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let tb = 26_740_500u64;
        let owner = derive_signer_address(TEST_ANVIL_PK_0).expect("derive owner");
        let mb_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let servo_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);

        let safety_cfg = LiveSafetyConfig {
            chain_id: 1,
            dry_run: false,
            broadcast_enabled: true,
            max_single_tx_eth_wei: U256::from(1_000_000_000_000_000_000u128),
            min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
            max_gas_price_wei: U256::from(100_000_000_000u128),
            min_net_profit_wei: U256::from(1_000_000_000_000_000u128),
            require_pending_bounded_live_session: true,
            require_coinbase_tipper_deployed: true,
            enforce_standing_position_safety: true,
            require_trusted_metadata_for_wave: true,
            executor_address: Address::repeat_byte(0x11),
            owner_address: owner,
            coinbase_tipper_address: Address::repeat_byte(0x33),
            authorized_run_dir: "/tmp/mev-submitter-wave2-ofa-defense-test".into(),
            protected_addresses: vec![Address::repeat_byte(0x11)],
        };
        let initial_remaining = U256::from(200_000_000_000_000_000u128);
        let runtime_state = LiveSafetyRuntimeState {
            owner_eth_balance_wei: U256::from(150_000_000_000_000_000u128),
            max_wallet_wei: Some(crate::safety::AUTHORIZED_MAX_WALLET_WEI),
            signer_address: Some(owner),
            onchain_executor_owner: Some(owner),
            bounded_session: Some(crate::safety::BoundedLiveSessionMarker {
                session_id: "wave2-ofa-defense".to_string(),
                max_blocks: 100,
                max_spend_wei: initial_remaining,
                expires_at_ms: now_ms + 300_000,
                armed: true,
            }),
            bounded_session_bounds: Some(crate::safety::BoundedLiveSessionBounds {
                first_target_block: tb,
                last_target_block: tb + 99,
                cumulative_spent_wei: U256::ZERO,
            }),
            coinbase_tipper_bytecode: crate::safety::COINBASE_TIPPER_RUNTIME_BYTES.to_vec(),
            expected_tipper_codehash: Some(crate::safety::canonical_coinbase_tipper_codehash()),
            leaves_standing_position: false,
            standing_position_residual_wei: U256::ZERO,
            standing_position_authorized: false,
            dry_run_state_only: false,
            session_remaining_spend_wei: Some(initial_remaining),
            tipper_bytecode_verified_onchain: true,
            standing_position_verified_clean: true,
        };
        let followup = Arc::new(SubmissionFollowup::new(
            crate::followup::CircuitBreakerConfig::default(),
            Some(U256::from(150_000_000_000_000_000u128)),
        ));
        let mb_route = ChannelRouteConfig::mev_blocker(
            mb_relay.url.clone(),
            None,
            MevBlockerWireMode::SendBundle,
        );
        let mut servo_route = ChannelRouteConfig::servo(servo_relay.url.clone(), None);
        servo_route.require_api_key = false;
        let sink = LiveMultiChannelWaveSink::new_multi_channel(
            vec![mb_route, servo_route],
            safety_cfg,
        )
        .expect("sink")
        .with_signer_private_key(TEST_ANVIL_PK_0)
        .with_allow_localhost_for_tests(true)
        .with_followup(followup)
        .with_safety_state(runtime_state);
        sink.sync_onchain_nonce(700).expect("sync nonce");

        let victim_hash = B256::repeat_byte(0xab);
        let mut cand_unauth =
            sample_candidate(&format!("victim:mev-blocker:abab:overlay:titan-eu:{tb}"), 1, now_ms);
        cand_unauth.stream_name = "mev-blocker".to_string();
        cand_unauth.target_block = tb;
        cand_unauth.parent_block = tb - 1;
        cand_unauth.nonce = 0;

        // 1. MEV-Blocker overlay WITHOUT `ofa_fanout_authorized=true` MUST fail-closed (0 HTTP!).
        let ctx_unauth = SubmissionContext {
            victim_raw_txs: Vec::new(),
            victim_tx_hashes: vec![victim_hash],
            target_channels: vec![WaveChannelKind::MevBlocker],
            requires_victim_context: true,
            overlay_builder_stream: Some("titan-eu".to_string()),
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };
        let d_unauth = sink.submit_wave_with_context(&cand_unauth, &ctx_unauth, &clock);
        assert_eq!(d_unauth.kind, WaveDispositionKind::RejectedSafetyGuard);
        assert_eq!(mb_relay.request_count(), 0);

        // 2. MEV-Blocker overlay WITH explicit `ofa_fanout_authorized=true` succeeds.
        let mut ctx_auth = ctx_unauth.clone();
        ctx_auth.ofa_fanout_authorized = true;
        let d_auth = sink.submit_wave_with_context(&cand_unauth, &ctx_auth, &clock);
        assert_eq!(d_auth.kind, WaveDispositionKind::Submitted);
        assert_eq!(mb_relay.request_count(), 1);

        // 3. SERVO overlay MUST ALWAYS fail-closed even if `ofa_fanout_authorized=true` (0 HTTP!).
        let mut cand_servo =
            sample_candidate(&format!("victim:servo:abab:overlay:titan-eu:{tb}"), 2, now_ms);
        cand_servo.stream_name = "servo".to_string();
        cand_servo.target_block = tb;
        cand_servo.parent_block = tb - 1;
        cand_servo.nonce = 0;
        let ctx_servo = SubmissionContext {
            victim_raw_txs: Vec::new(),
            victim_tx_hashes: vec![victim_hash],
            target_channels: vec![WaveChannelKind::Servo],
            requires_victim_context: true,
            overlay_builder_stream: Some("titan-eu".to_string()),
            ofa_fanout_authorized: true,
            ..SubmissionContext::default()
        };
        let d_servo = sink.submit_wave_with_context(&cand_servo, &ctx_servo, &clock);
        assert_eq!(d_servo.kind, WaveDispositionKind::RejectedSafetyGuard);
        assert_eq!(servo_relay.request_count(), 0);
    }

    #[test]
    fn c14_1_dual_uuid_marginal_budget_never_double_charges() {
        let now_ms = 1_798_012_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let tb1 = 26_736_284u64;
        let tb2 = tb1 + 1;
        // Budget cap is 0.06 ETH: strictly LESS than spend0 + spend1 (0.04 + 0.05 = 0.09 ETH),
        // proving double-charging would fail closed while marginal-max (0.05 ETH) succeeds!
        let cap = U256::from(60_000_000_000_000_000u128);
        let owner_balance = U256::from(150_000_000_000_000_000u128);
        let spend0 = U256::from(40_000_000_000_000_000u128); // 400_000 * 100 gwei = 0.04 ETH
        let spend1 = U256::from(50_000_000_000_000_000u128); // 500_000 * 100 gwei = 0.05 ETH
        let spend1_smaller = U256::from(30_000_000_000_000_000u128); // 0.03 ETH

        let titan_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let fb_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let bombora_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let (sink, followup) = build_live_nonblocking_test_sink(
            titan_relay.url.clone(),
            now_ms,
            tb1,
            226,
            cap,
            5_000,
            Arc::new(AtomicUsize::new(0)),
        );
        let sink = sink
            .with_nonblocking_http_dispatch(false)
            .with_builder_endpoints(vec![
                BuilderEndpointConfig::titan(titan_relay.url.clone()),
                BuilderEndpointConfig::flashbots(fb_relay.url.clone()),
                BuilderEndpointConfig::bombora(bombora_relay.url.clone()),
            ]);
        let budget = sink.spend_budget().expect("spend budget");

        let slot0_uuid_tb1 =
            mev_contracts::format_logical_replacement_uuid_for_maker_slot("titan-eu", tb1, 0, 0);
        let slot1_uuid_tb1 =
            mev_contracts::format_logical_replacement_uuid_for_maker_slot("titan-eu", tb1, 0, 1);
        assert_eq!(slot0_uuid_tb1, format!("state-stream:titan-eu:{tb1}"));
        assert_eq!(slot1_uuid_tb1, format!("state-stream:titan-eu:slot1:{tb1}"));

        // 1. Submit slot0 (Maker A, 0.04 ETH) and slot1 (Maker B, 0.05 ETH) on Titan for tb1.
        let mut w_slot0 = sample_candidate(&slot0_uuid_tb1, 14_101, now_ms);
        w_slot0.stream_name = "titan-eu".to_string();
        w_slot0.target_block = tb1;
        w_slot0.parent_block = tb1 - 1;
        w_slot0.nonce = 0;
        w_slot0.gas_limit = 400_000;
        w_slot0.max_fee_per_gas_wei = 100_000_000_000;
        w_slot0.calldata = Bytes::from_static(&[0xaa, 0x00, 0x01]);

        let mut w_slot1 = sample_candidate(&slot1_uuid_tb1, 14_102, now_ms);
        w_slot1.stream_name = "titan-eu".to_string();
        w_slot1.target_block = tb1;
        w_slot1.parent_block = tb1 - 1;
        w_slot1.nonce = 0;
        w_slot1.gas_limit = 500_000;
        w_slot1.max_fee_per_gas_wei = 100_000_000_000;
        w_slot1.calldata = Bytes::from_static(&[0xbb, 0x01, 0x01]);

        let d0 = sink.submit_wave(&w_slot0, &clock);
        assert_eq!(d0.kind, WaveDispositionKind::Submitted);
        assert_eq!(budget.committed_wei(), spend0);
        assert_eq!(budget.remaining_wei(), cap - spend0);

        let d1 = sink.submit_wave(&w_slot1, &clock);
        assert_eq!(d1.kind, WaveDispositionKind::Submitted);
        // Strictly routed ONLY to origin builder `titan`, ZERO leak to flashbots/bombora!
        assert_eq!(titan_relay.request_count(), 2);
        assert_eq!(fb_relay.request_count(), 0);
        assert_eq!(bombora_relay.request_count(), 0);

        // Both slot0 and slot1 remain active simultaneously (slot1 NEVER cancels/overwrites slot0!),
        // share the EXACT same EOA nonce (226), and carry distinct deterministic wire UUIDs.
        let ord0 = sink.active_order(&slot0_uuid_tb1).expect("slot0 stays active");
        let ord1 = sink.active_order(&slot1_uuid_tb1).expect("slot1 active");
        assert_eq!(ord0.nonce, 226);
        assert_eq!(ord1.nonce, 226);
        assert_ne!(ord0.wire_replacement_uuid, ord1.wire_replacement_uuid);
        assert_eq!(
            ord0.wire_replacement_uuid,
            encode_builder_wire_replacement_uuid(&slot0_uuid_tb1, "state-stream")
        );
        assert_eq!(
            ord1.wire_replacement_uuid,
            encode_builder_wire_replacement_uuid(&slot1_uuid_tb1, "state-stream")
        );

        // Marginal max spend = max(0.04, 0.05) = 0.05 ETH (NOT 0.09 ETH)!
        assert_eq!(budget.committed_wei(), spend1);
        assert_eq!(budget.remaining_wei(), cap - spend1);
        assert_eq!(followup.cumulative_committed_spend_wei(), spend1);

        // 2. Independent per-UUID idempotency + monotonic replacementSeqNumber:
        //    - Byte-identical slot0 skips with 0 HTTP & 0 spend;
        //    - Updated slot1 dispatches with slot1's wire UUID & strictly higher repSeq;
        //    - Byte-identical slot1 skips while slot0 stays intact!
        let d0_dup = sink.submit_wave(&w_slot0, &clock);
        assert_eq!(d0_dup.kind, WaveDispositionKind::Submitted);
        assert_eq!(
            d0_dup.reason.as_deref(),
            Some("idempotent_same_tx_hash_skipped")
        );
        assert_eq!(titan_relay.request_count(), 2);

        let mut w_slot1_v2 = w_slot1.clone();
        w_slot1_v2.seq = 14_103;
        w_slot1_v2.calldata = Bytes::from_static(&[0xbb, 0x01, 0x02]);
        let d1_v2 = sink.submit_wave(&w_slot1_v2, &clock);
        assert_eq!(d1_v2.kind, WaveDispositionKind::Submitted);
        assert_eq!(d1_v2.reason, None);
        assert_eq!(titan_relay.request_count(), 3);
        assert_eq!(budget.committed_wei(), spend1);
        // slot0 still intact with original tx hash!
        assert_eq!(
            sink.active_order(&slot0_uuid_tb1)
                .expect("slot0 still active")
                .signed_tx_hash,
            ord0.signed_tx_hash
        );

        let d1_v2_dup = sink.submit_wave(&w_slot1_v2, &clock);
        assert_eq!(
            d1_v2_dup.reason.as_deref(),
            Some("idempotent_same_tx_hash_skipped")
        );
        assert_eq!(titan_relay.request_count(), 3);

        let bodies = lock_unpoisoned(&titan_relay.requests).clone();
        let req0: serde_json::Value = serde_json::from_str(&bodies[0]).expect("req0");
        let req1: serde_json::Value = serde_json::from_str(&bodies[1]).expect("req1");
        let req2: serde_json::Value = serde_json::from_str(&bodies[2]).expect("req2");
        assert_eq!(
            req0["params"][0]["replacementUuid"].as_str(),
            Some(ord0.wire_replacement_uuid.as_str())
        );
        assert_eq!(
            req1["params"][0]["replacementUuid"].as_str(),
            Some(ord1.wire_replacement_uuid.as_str())
        );
        assert_eq!(
            req2["params"][0]["replacementUuid"].as_str(),
            Some(ord1.wire_replacement_uuid.as_str())
        );
        let seq0 = req0["params"][0]["replacementSeqNumber"].as_u64().expect("seq0");
        let seq1 = req1["params"][0]["replacementSeqNumber"].as_u64().expect("seq1");
        let seq2 = req2["params"][0]["replacementSeqNumber"].as_u64().expect("seq2");
        assert!(seq0 < seq1 && seq1 < seq2, "expected monotonic repSeq: {seq0} < {seq1} < {seq2}");

        // 3. Missed block reconciliation refunds the exact 0.05 ETH peak cleanly & resets nonce to 226!
        let sum_miss = sink
            .reconcile_onchain_head(tb1, 226, owner_balance, now_ms + 1_000)
            .expect("reconcile tb1 missed");
        assert_eq!(sum_miss.dropped_aged_orders.len(), 2);
        assert_eq!(sum_miss.refunded_spend_wei, spend1);
        assert_eq!(sum_miss.next_local_nonce, 226);
        assert_eq!(budget.committed_wei(), U256::ZERO);
        assert_eq!(budget.reserved_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), cap);

        // 4. Next block tb2: slot0 (0.05 ETH) + smaller slot1 (0.03 ETH) -> marginal peak = 0.05 ETH;
        //    when block lands (pending_nonce -> 227), 0.05 ETH stays committed (never 0.08 ETH)!
        let slot0_uuid_tb2 =
            mev_contracts::format_logical_replacement_uuid_for_maker_slot("titan-eu", tb2, 0, 0);
        let slot1_uuid_tb2 =
            mev_contracts::format_logical_replacement_uuid_for_maker_slot("titan-eu", tb2, 0, 1);
        let mut w2_slot0 = w_slot1.clone();
        w2_slot0.logical_replacement_uuid = slot0_uuid_tb2.clone();
        w2_slot0.target_block = tb2;
        w2_slot0.parent_block = tb1;
        w2_slot0.seq = 14_201;
        w2_slot0.calldata = Bytes::from_static(&[0xaa, 0x02, 0x01]);

        let mut w2_slot1 = w_slot0.clone();
        w2_slot1.logical_replacement_uuid = slot1_uuid_tb2.clone();
        w2_slot1.target_block = tb2;
        w2_slot1.parent_block = tb1;
        w2_slot1.seq = 14_202;
        w2_slot1.gas_limit = 300_000; // 0.03 ETH < 0.05 ETH
        w2_slot1.calldata = Bytes::from_static(&[0xbb, 0x02, 0x01]);

        assert_eq!(sink.submit_wave(&w2_slot0, &clock).kind, WaveDispositionKind::Submitted);
        assert_eq!(sink.submit_wave(&w2_slot1, &clock).kind, WaveDispositionKind::Submitted);
        assert_eq!(
            sink.active_order(&slot0_uuid_tb2).expect("tb2 slot0").nonce,
            226
        );
        assert_eq!(
            sink.active_order(&slot1_uuid_tb2).expect("tb2 slot1").nonce,
            226
        );
        assert_eq!(budget.committed_wei(), spend1);
        assert_eq!(budget.remaining_wei(), cap - spend1);
        assert!(spend1_smaller < spend1);

        let sum_land = sink
            .reconcile_onchain_head(tb2, 227, owner_balance, now_ms + 2_000)
            .expect("reconcile tb2 landed");
        assert_eq!(sum_land.confirmed_orders.len(), 2);
        assert!(sum_land.dropped_aged_orders.is_empty());
        assert_eq!(sum_land.refunded_spend_wei, U256::ZERO);
        assert_eq!(sum_land.next_local_nonce, 227);
        assert_eq!(budget.committed_wei(), spend1);
        assert_eq!(budget.remaining_wei(), cap - spend1);
    }

    #[test]
    fn c14_4_wave_sink_emits_cp5_submit_receipt_for_live_and_dryrun() {
        use mev_contracts::{CheckpointKind, CheckpointRunMode};

        struct RecordingCpEmitter {
            mode: CheckpointRunMode,
            sha: String,
            records: Mutex<Vec<CheckpointRecordV1>>,
        }
        impl RecordingCpEmitter {
            fn new(mode: CheckpointRunMode, sha: &str) -> Self {
                Self {
                    mode,
                    sha: sha.to_string(),
                    records: Mutex::new(Vec::new()),
                }
            }
            fn take(&self) -> Vec<CheckpointRecordV1> {
                std::mem::take(&mut *lock_unpoisoned(&self.records))
            }
        }
        impl CheckpointAuditEmitter for RecordingCpEmitter {
            fn emit_checkpoint(&self, record: CheckpointRecordV1) {
                lock_unpoisoned(&self.records).push(record);
            }
            fn checkpoint_run_mode(&self) -> CheckpointRunMode {
                self.mode
            }
            fn checkpoint_binary_git_sha(&self) -> String {
                self.sha.clone()
            }
        }

        let now_ms = 1_798_500_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let tb = 26_738_710u64;

        // 1. LiveMultiChannelWaveSink: slot0 + slot1 HTTP submit + cancel + stale-quote early reject
        let live_emitter = Arc::new(RecordingCpEmitter::new(
            CheckpointRunMode::Live,
            "c144testsha",
        ));
        let titan_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let (sink, _followup) = build_live_nonblocking_test_sink(
            titan_relay.url.clone(),
            now_ms,
            tb,
            417,
            U256::from(100_000_000_000_000_000u128),
            5_000,
            Arc::new(AtomicUsize::new(0)),
        );
        let sink = sink
            .with_nonblocking_http_dispatch(false)
            .with_builder_endpoints(vec![BuilderEndpointConfig::titan(titan_relay.url.clone())])
            .with_checkpoint_emitter(Arc::clone(&live_emitter) as Arc<dyn CheckpointAuditEmitter>);

        let slot0_uuid =
            mev_contracts::format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 0, 0);
        let slot1_uuid =
            mev_contracts::format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 0, 1);

        let mut w0 = sample_candidate(&slot0_uuid, 2536, now_ms);
        w0.stream_name = "titan-eu".to_string();
        w0.target_block = tb;
        w0.parent_block = tb - 1;
        w0.nonce = 0;
        w0.calldata = Bytes::from_static(&[0xaa, 0x01]);
        assert_eq!(sink.submit_wave(&w0, &clock).kind, WaveDispositionKind::Submitted);

        let mut w1 = sample_candidate(&slot1_uuid, 2539, now_ms);
        w1.stream_name = "titan-eu".to_string();
        w1.target_block = tb;
        w1.parent_block = tb - 1;
        w1.nonce = 0;
        w1.calldata = Bytes::from_static(&[0xbb, 0x02]);
        assert_eq!(sink.submit_wave(&w1, &clock).kind, WaveDispositionKind::Submitted);

        // Cancel slot1 via HTTP eth_cancelBundle -> emits CP-5 cancel receipt!
        let cancel_req = RevokeOrReplaceRequest {
            logical_replacement_uuid: slot1_uuid.clone(),
            target_block: tb,
            stream_name: "titan-eu".to_string(),
            cancel_gen: 1,
            reason: "quote_withdrawn".to_string(),
            revoked_venue_keys: Vec::new(),
            replacement: None,
            requested_at_ms: now_ms + 10,
        };
        let cancel_out = sink
            .revoke_or_replace(&cancel_req, &clock)
            .expect("cancel slot1 ok");
        assert_eq!(cancel_out, RevokeOrReplaceOutcome::Revoked);

        // Expired candidate -> emits CP-5 RejectedStaleQuote disposition!
        let mut w_stale = sample_candidate(&slot0_uuid, 2540, now_ms);
        w_stale.stream_name = "titan-eu".to_string();
        w_stale.target_block = tb;
        w_stale.quote_expiry_ms = now_ms - 1;
        assert_eq!(
            sink.submit_wave(&w_stale, &clock).kind,
            WaveDispositionKind::RejectedStaleQuote
        );

        let live_cps = live_emitter.take();
        assert_eq!(
            live_cps.len(),
            4,
            "expected 4 live CP-5 records (slot0, slot1, cancel, stale reject); got {:?}",
            live_cps
        );
        for rec in &live_cps {
            assert_eq!(rec.checkpoint, CheckpointKind::Cp5SubmitReceipt);
            assert_eq!(rec.mode, CheckpointRunMode::Live);
            assert_eq!(rec.source, CheckpointSource::StateStream);
            assert_eq!(rec.binary_git_sha, "c144testsha");
            assert_eq!(rec.block_number, tb);
        }
        assert_eq!(live_cps[0].maker_slot.as_deref(), Some("slot0"));
        assert_eq!(live_cps[0].http_status, Some(200));
        assert_eq!(live_cps[0].builder_accepted, Some(true));
        assert_eq!(live_cps[0].submitted, Some(true));
        assert_eq!(live_cps[0].nonce, Some(417));
        assert_eq!(live_cps[0].target_builders, Some(vec!["titan".to_string()]));
        assert_eq!(live_cps[0].replacement_uuid.as_deref(), Some(slot0_uuid.as_str()));
        assert!(live_cps[0].replacement_seq.is_some());

        assert_eq!(live_cps[1].maker_slot.as_deref(), Some("slot1"));
        assert_eq!(live_cps[1].http_status, Some(200));
        assert_eq!(live_cps[1].builder_accepted, Some(true));
        assert_eq!(live_cps[1].nonce, Some(417));
        assert!(live_cps[1].replacement_seq > live_cps[0].replacement_seq);

        assert_eq!(live_cps[2].maker_slot.as_deref(), Some("slot1"));
        assert_eq!(live_cps[2].channel.as_deref(), Some("builder_bundle_cancel"));
        assert_eq!(live_cps[2].submitted, Some(false));
        assert_eq!(live_cps[2].builder_accepted, Some(true));
        assert_eq!(live_cps[2].http_status, Some(200));

        assert_eq!(live_cps[3].submitted, Some(false));
        assert_eq!(live_cps[3].builder_accepted, Some(false));
        assert!(live_cps[3].builder_error.is_some());

        // 2. Non-blocking HTTP dispatch emits CP-5 on background finalize!
        let nb_emitter = Arc::new(RecordingCpEmitter::new(
            CheckpointRunMode::Live,
            "c144testsha",
        ));
        let (nb_sink, _) = build_live_nonblocking_test_sink(
            titan_relay.url.clone(),
            now_ms,
            tb + 1,
            418,
            U256::from(100_000_000_000_000_000u128),
            5_000,
            Arc::new(AtomicUsize::new(0)),
        );
        let nb_sink = nb_sink
            .with_nonblocking_http_dispatch(true)
            .with_builder_endpoints(vec![BuilderEndpointConfig::titan(titan_relay.url.clone())])
            .with_checkpoint_emitter(Arc::clone(&nb_emitter) as Arc<dyn CheckpointAuditEmitter>);
        let mut w_nb = sample_candidate(
            &mev_contracts::format_logical_replacement_uuid_for_maker_slot("titan-eu", tb + 1, 0, 0),
            2600,
            now_ms,
        );
        w_nb.stream_name = "titan-eu".to_string();
        w_nb.target_block = tb + 1;
        w_nb.parent_block = tb;
        w_nb.nonce = 0;
        assert_eq!(nb_sink.submit_wave(&w_nb, &clock).kind, WaveDispositionKind::Submitted);
        assert!(nb_sink.drain_in_flight_submissions(Duration::from_secs(5)));
        let nb_cps = nb_emitter.take();
        assert_eq!(nb_cps.len(), 1);
        assert_eq!(nb_cps[0].http_status, Some(200));
        assert_eq!(nb_cps[0].builder_accepted, Some(true));
        assert_eq!(nb_cps[0].nonce, Some(418));

        // 3. DryRunWaveSink emits CP-5 for DryRunSignedReady + cancel + rejected stale quote!
        let dry_emitter = Arc::new(RecordingCpEmitter::new(
            CheckpointRunMode::DryRun,
            "c144testsha",
        ));
        let dry_safety = sample_dry_run_safety_config();
        let dry_sink = DryRunWaveSink::new(1, TEST_ANVIL_PK_0, dry_safety)
            .with_checkpoint_emitter(Arc::clone(&dry_emitter) as Arc<dyn CheckpointAuditEmitter>);
        let mut w_dry = sample_candidate("victim:mev-share:deadbeef:overlay:titan-eu:26738710", 5769, now_ms);
        w_dry.stream_name = "mev-share".to_string();
        w_dry.target_block = tb;
        assert_eq!(
            dry_sink.submit_wave(&w_dry, &clock).kind,
            WaveDispositionKind::DryRunSignedReady
        );
        let dry_cancel = RevokeOrReplaceRequest {
            logical_replacement_uuid: w_dry.logical_replacement_uuid.clone(),
            target_block: tb,
            stream_name: "mev-share".to_string(),
            cancel_gen: 1,
            reason: "test_cancel".to_string(),
            revoked_venue_keys: Vec::new(),
            replacement: None,
            requested_at_ms: now_ms + 20,
        };
        assert_eq!(
            dry_sink.revoke_or_replace(&dry_cancel, &clock).expect("dry cancel"),
            RevokeOrReplaceOutcome::DryRunRecorded
        );
        let dry_cps = dry_emitter.take();
        assert_eq!(dry_cps.len(), 2);
        assert_eq!(dry_cps[0].checkpoint, CheckpointKind::Cp5SubmitReceipt);
        assert_eq!(dry_cps[0].mode, CheckpointRunMode::DryRun);
        assert_eq!(dry_cps[0].source, CheckpointSource::MevShare);
        assert_eq!(dry_cps[0].maker_slot.as_deref(), Some("passB"));
        assert_eq!(dry_cps[0].channel.as_deref(), Some("dry_run"));
        assert_eq!(dry_cps[0].submitted, Some(true));
        assert_eq!(dry_cps[0].builder_accepted, Some(true));
        assert_eq!(dry_cps[0].target_builders, Some(vec!["dry-run".to_string()]));
        assert!(dry_cps[0].nonce.is_some());
        assert_eq!(dry_cps[1].channel.as_deref(), Some("dry_run_cancel"));
        assert_eq!(dry_cps[1].submitted, Some(false));
        assert_eq!(dry_cps[1].builder_accepted, Some(true));

        // 4. C15.1 scale-down & C15.2 chunk_count CP-5 metadata roundtrip on DryRunWaveSink
        let scale_uuid = mev_contracts::format_logical_replacement_uuid_for_scale_down(
            "titan-eu", tb, 0, 0, 3_500,
        );
        let mut w_scale = sample_candidate(&scale_uuid, 5770, now_ms);
        w_scale.stream_name = "titan-eu".to_string();
        w_scale.target_block = tb;
        let scale_ctx = SubmissionContext {
            scale_down_bps: Some(3_500),
            ..SubmissionContext::default()
        };
        assert_eq!(
            dry_sink
                .submit_wave_with_context(&w_scale, &scale_ctx, &clock)
                .kind,
            WaveDispositionKind::DryRunSignedReady
        );
        let mut w_chunk = sample_candidate(
            &mev_contracts::format_logical_replacement_uuid_for_maker_slot("titan-eu", tb + 1, 0, 0),
            5771,
            now_ms,
        );
        w_chunk.stream_name = "titan-eu".to_string();
        w_chunk.target_block = tb + 1;
        let chunk_ctx = SubmissionContext {
            chunk_count: Some(8),
            ..SubmissionContext::default()
        };
        assert_eq!(
            dry_sink
                .submit_wave_with_context(&w_chunk, &chunk_ctx, &clock)
                .kind,
            WaveDispositionKind::DryRunSignedReady
        );
        let c15_cps = dry_emitter.take();
        assert_eq!(c15_cps.len(), 2);
        assert_eq!(c15_cps[0].maker_slot.as_deref(), Some("slot0-scale3500"));
        assert_eq!(c15_cps[0].scale_down_bps, Some(3_500));
        assert_eq!(c15_cps[0].chunk_count, None);
        assert_eq!(c15_cps[1].maker_slot.as_deref(), Some("slot0"));
        assert_eq!(c15_cps[1].chunk_count, Some(8));
        assert_eq!(c15_cps[1].scale_down_bps, None);
    }

    #[test]
    fn r001_planned_target_builders_for_dry_run_maps_all_channels_and_fallback() {
        let now_ms = 1_798_600_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let tb = 26_747_496u64;

        let mut cand_titan = sample_candidate(
            &mev_contracts::format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 0, 0),
            101,
            now_ms,
        );
        cand_titan.stream_name = "titan-eu".to_string();
        assert_eq!(
            planned_target_builders_for_dry_run(
                &cand_titan,
                &SubmissionContext {
                    target_channels: vec![WaveChannelKind::BuilderBundle],
                    ..SubmissionContext::default()
                },
            ),
            vec!["titan".to_string()]
        );

        let mut cand_bombora = cand_titan.clone();
        cand_bombora.stream_name = "bombora-us".to_string();
        assert_eq!(
            planned_target_builders_for_dry_run(
                &cand_bombora,
                &SubmissionContext {
                    target_channels: vec![WaveChannelKind::BuilderBundle],
                    ..SubmissionContext::default()
                },
            ),
            vec!["bombora".to_string()]
        );
        assert_eq!(
            planned_target_builders_for_dry_run(
                &cand_titan,
                &SubmissionContext {
                    target_channels: vec![WaveChannelKind::BuilderBundle],
                    overlay_builder_stream: Some("bombora".to_string()),
                    ..SubmissionContext::default()
                },
            ),
            vec!["bombora".to_string()]
        );

        assert_eq!(
            planned_target_builders_for_dry_run(
                &cand_titan,
                &SubmissionContext {
                    target_channels: vec![WaveChannelKind::MevBlocker],
                    ..SubmissionContext::default()
                },
            ),
            vec!["mev-blocker".to_string()]
        );
        assert_eq!(
            planned_target_builders_for_dry_run(
                &cand_titan,
                &SubmissionContext {
                    target_channels: vec![WaveChannelKind::Servo],
                    ..SubmissionContext::default()
                },
            ),
            vec!["servo".to_string()]
        );
        assert_eq!(
            planned_target_builders_for_dry_run(
                &cand_titan,
                &SubmissionContext {
                    target_channels: vec![WaveChannelKind::MevShare],
                    ..SubmissionContext::default()
                },
            ),
            vec!["mev-share".to_string()]
        );

        // Dedup preserving order + ignore DryRun
        assert_eq!(
            planned_target_builders_for_dry_run(
                &cand_titan,
                &SubmissionContext {
                    target_channels: vec![
                        WaveChannelKind::BuilderBundle,
                        WaveChannelKind::DryRun,
                        WaveChannelKind::MevShare,
                        WaveChannelKind::BuilderBundle,
                        WaveChannelKind::Servo,
                        WaveChannelKind::MevBlocker,
                        WaveChannelKind::Servo,
                    ],
                    ..SubmissionContext::default()
                },
            ),
            vec![
                "titan".to_string(),
                "mev-share".to_string(),
                "servo".to_string(),
                "mev-blocker".to_string(),
            ]
        );

        // Empty or DryRun-only falls back cleanly to ["dry-run"]
        assert_eq!(
            planned_target_builders_for_dry_run(&cand_titan, &SubmissionContext::default()),
            vec!["dry-run".to_string()]
        );
        assert_eq!(
            planned_target_builders_for_dry_run(
                &cand_titan,
                &SubmissionContext {
                    target_channels: vec![WaveChannelKind::DryRun],
                    ..SubmissionContext::default()
                },
            ),
            vec!["dry-run".to_string()]
        );

        // End-to-end DryRunWaveSink CP-5 stamps planned target_builders while preserving dry_run mode/channel
        use mev_contracts::{CheckpointRecordV1, CheckpointRunMode};
        struct LocalCpEmitter {
            records: Mutex<Vec<CheckpointRecordV1>>,
        }
        impl CheckpointAuditEmitter for LocalCpEmitter {
            fn emit_checkpoint(&self, record: CheckpointRecordV1) {
                lock_unpoisoned(&self.records).push(record);
            }
            fn checkpoint_run_mode(&self) -> CheckpointRunMode {
                CheckpointRunMode::DryRun
            }
            fn checkpoint_binary_git_sha(&self) -> String {
                "r001polishsha".to_string()
            }
        }
        let emitter = Arc::new(LocalCpEmitter {
            records: Mutex::new(Vec::new()),
        });
        let dry_sink = DryRunWaveSink::new(1, TEST_ANVIL_PK_0, sample_dry_run_safety_config())
            .with_checkpoint_emitter(Arc::clone(&emitter) as Arc<dyn CheckpointAuditEmitter>);
        cand_titan.target_block = tb;
        let disp = dry_sink.submit_wave_with_context(
            &cand_titan,
            &SubmissionContext {
                target_channels: vec![WaveChannelKind::BuilderBundle],
                ..SubmissionContext::default()
            },
            &clock,
        );
        assert_eq!(disp.kind, WaveDispositionKind::DryRunSignedReady);
        assert_eq!(disp.channel, WaveChannelKind::DryRun);
        let cps = lock_unpoisoned(&emitter.records).clone();
        assert_eq!(cps.len(), 1);
        assert_eq!(cps[0].mode, CheckpointRunMode::DryRun);
        assert_eq!(cps[0].channel.as_deref(), Some("dry_run"));
        assert_eq!(cps[0].target_builders, Some(vec!["titan".to_string()]));
    }

    #[test]
    fn c15_1_scale_down_same_nonce_distinct_uuid_invariants() {
        let now_ms = 1_798_600_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let tb1 = 26_740_500u64;
        let tb2 = tb1 + 1;
        // Budget cap = 0.055 ETH (< 0.04 + 0.035 = 0.075 ETH) proves marginal-max spend slot
        // NEVER double-charges when 100% primary and 35% scale-down share the same nonce!
        let cap = U256::from(55_000_000_000_000_000u128);
        let owner_balance = U256::from(150_000_000_000_000_000u128);
        let spend_primary = U256::from(40_000_000_000_000_000u128); // 400_000 * 100 gwei = 0.04 ETH
        let spend_scale = U256::from(35_000_000_000_000_000u128); // 350_000 * 100 gwei = 0.035 ETH
        let spend_scale_higher = U256::from(45_000_000_000_000_000u128); // 450_000 * 100 gwei = 0.045 ETH

        let titan_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let fb_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let bombora_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let (sink, followup) = build_live_nonblocking_test_sink(
            titan_relay.url.clone(),
            now_ms,
            tb1,
            312,
            cap,
            5_000,
            Arc::new(AtomicUsize::new(0)),
        );
        let sink = sink
            .with_nonblocking_http_dispatch(false)
            .with_builder_endpoints(vec![
                BuilderEndpointConfig::titan(titan_relay.url.clone()),
                BuilderEndpointConfig::flashbots(fb_relay.url.clone()),
                BuilderEndpointConfig::bombora(bombora_relay.url.clone()),
            ]);
        let budget = sink.spend_budget().expect("spend budget");

        let slot0_uuid =
            mev_contracts::format_logical_replacement_uuid_for_maker_slot("titan-eu", tb1, 0, 0);
        let scale0_uuid = mev_contracts::format_logical_replacement_uuid_for_scale_down(
            "titan-eu", tb1, 0, 0, 3_500,
        );
        assert_eq!(slot0_uuid, format!("state-stream:titan-eu:{tb1}"));
        assert_eq!(
            scale0_uuid,
            format!("state-stream:titan-eu:scale3500:{tb1}")
        );
        assert_ne!(slot0_uuid, scale0_uuid);

        // Invariant (a)+(b)+(c): Submit 100% slot0 followed by 35% scale3500 on same target_block.
        let mut w_primary = sample_candidate(&slot0_uuid, 15_101, now_ms);
        w_primary.stream_name = "titan-eu".to_string();
        w_primary.target_block = tb1;
        w_primary.parent_block = tb1 - 1;
        w_primary.nonce = 0;
        w_primary.gas_limit = 400_000;
        w_primary.max_fee_per_gas_wei = 100_000_000_000;
        // Distinct 0x17 calldata representing 100% primary amountIn + 0x17 params
        w_primary.calldata = Bytes::from_static(&[0x17, 0x01, 0x00, 0xaa, 0xbb]);

        let mut w_scale = sample_candidate(&scale0_uuid, 15_101, now_ms);
        w_scale.stream_name = "titan-eu".to_string();
        w_scale.target_block = tb1;
        w_scale.parent_block = tb1 - 1;
        w_scale.nonce = 0;
        w_scale.gas_limit = 350_000;
        w_scale.max_fee_per_gas_wei = 100_000_000_000;
        // Distinct 0x17 calldata representing 35% scaled amountIn + scaled 0x17 params
        w_scale.calldata = Bytes::from_static(&[0x17, 0x00, 0x35, 0xcc, 0xdd]);

        let d_primary = sink.submit_wave(&w_primary, &clock);
        assert_eq!(d_primary.kind, WaveDispositionKind::Submitted);
        assert_eq!(d_primary.reason, None);

        let d_scale = sink.submit_wave(&w_scale, &clock);
        assert_eq!(d_scale.kind, WaveDispositionKind::Submitted);
        // (c) Must NOT trigger idempotent_same_tx_hash_skipped!
        assert_eq!(d_scale.reason, None);
        assert_ne!(d_primary.signed_tx_hash, d_scale.signed_tx_hash);

        // Origin-builder isolation: Titan ONLY, ZERO leak to Flashbots or Bombora!
        assert_eq!(titan_relay.request_count(), 2);
        assert_eq!(fb_relay.request_count(), 0);
        assert_eq!(bombora_relay.request_count(), 0);

        // (a) EXACT SAME nonce (312) assigned to both; (b) BOTH stay active simultaneously with
        // strictly distinct wire replacementUuids!
        let ord_primary = sink.active_order(&slot0_uuid).expect("slot0 stays active");
        let ord_scale = sink
            .active_order(&scale0_uuid)
            .expect("scale3500 active simultaneously");
        assert_eq!(ord_primary.nonce, 312);
        assert_eq!(ord_scale.nonce, 312);
        assert_ne!(
            ord_primary.wire_replacement_uuid,
            ord_scale.wire_replacement_uuid
        );
        assert_eq!(
            ord_primary.wire_replacement_uuid,
            encode_builder_wire_replacement_uuid(&slot0_uuid, "state-stream")
        );
        assert_eq!(
            ord_scale.wire_replacement_uuid,
            encode_builder_wire_replacement_uuid(&scale0_uuid, "state-stream")
        );
        assert!(spend_scale < spend_primary);
        assert_eq!(budget.committed_wei(), spend_primary);
        assert_eq!(budget.remaining_wei(), cap - spend_primary);
        assert_eq!(followup.cumulative_committed_spend_wei(), spend_primary);

        // (c) True byte-identical re-submission of each UUID skips idempotently (0 HTTP, 0 repSeq bump),
        //     while updating primary and scale3500 independently preserves sibling & advances repSeq!
        let d_primary_dup = sink.submit_wave(&w_primary, &clock);
        assert_eq!(
            d_primary_dup.reason.as_deref(),
            Some("idempotent_same_tx_hash_skipped")
        );
        let d_scale_dup = sink.submit_wave(&w_scale, &clock);
        assert_eq!(
            d_scale_dup.reason.as_deref(),
            Some("idempotent_same_tx_hash_skipped")
        );
        assert_eq!(titan_relay.request_count(), 2);

        // Update primary (v2) and scale3500 (v2) -> both dispatch with strictly increasing repSeq!
        let mut w_primary_v2 = w_primary.clone();
        w_primary_v2.seq = 15_102;
        w_primary_v2.calldata = Bytes::from_static(&[0x17, 0x01, 0x00, 0xaa, 0xee]);
        let d_primary_v2 = sink.submit_wave(&w_primary_v2, &clock);
        assert_eq!(d_primary_v2.kind, WaveDispositionKind::Submitted);
        assert_eq!(d_primary_v2.reason, None);
        // scale3500 untouched!
        assert_eq!(
            sink.active_order(&scale0_uuid)
                .expect("scale3500 unaffected by primary v2")
                .signed_tx_hash,
            ord_scale.signed_tx_hash
        );

        let mut w_scale_v2 = w_scale.clone();
        w_scale_v2.seq = 15_102;
        w_scale_v2.gas_limit = 450_000; // 0.045 ETH raises marginal peak from 0.04 -> 0.045 ETH!
        w_scale_v2.calldata = Bytes::from_static(&[0x17, 0x00, 0x35, 0xcc, 0xff]);
        let d_scale_v2 = sink.submit_wave(&w_scale_v2, &clock);
        assert_eq!(d_scale_v2.kind, WaveDispositionKind::Submitted);
        assert_eq!(d_scale_v2.reason, None);
        assert_eq!(titan_relay.request_count(), 4);
        assert_eq!(budget.committed_wei(), spend_scale_higher);
        assert_eq!(budget.remaining_wei(), cap - spend_scale_higher);

        let bodies = lock_unpoisoned(&titan_relay.requests).clone();
        let r0: serde_json::Value = serde_json::from_str(&bodies[0]).expect("r0");
        let r1: serde_json::Value = serde_json::from_str(&bodies[1]).expect("r1");
        let r2: serde_json::Value = serde_json::from_str(&bodies[2]).expect("r2");
        let r3: serde_json::Value = serde_json::from_str(&bodies[3]).expect("r3");
        assert_eq!(
            r0["params"][0]["replacementUuid"].as_str(),
            Some(ord_primary.wire_replacement_uuid.as_str())
        );
        assert_eq!(
            r1["params"][0]["replacementUuid"].as_str(),
            Some(ord_scale.wire_replacement_uuid.as_str())
        );
        assert_eq!(
            r2["params"][0]["replacementUuid"].as_str(),
            Some(ord_primary.wire_replacement_uuid.as_str())
        );
        assert_eq!(
            r3["params"][0]["replacementUuid"].as_str(),
            Some(ord_scale.wire_replacement_uuid.as_str())
        );
        let s0 = r0["params"][0]["replacementSeqNumber"].as_u64().expect("s0");
        let s1 = r1["params"][0]["replacementSeqNumber"].as_u64().expect("s1");
        let s2 = r2["params"][0]["replacementSeqNumber"].as_u64().expect("s2");
        let s3 = r3["params"][0]["replacementSeqNumber"].as_u64().expect("s3");
        assert!(s0 < s2, "primary repSeq must strictly increase ({s0} < {s2})");
        assert!(s1 < s3, "scale3500 repSeq must strictly increase ({s1} < {s3})");
        assert!(s0 < s1 && s1 < s2 && s2 < s3);

        // (d) Block cutover #1 (missed tb1): refunds exact peak 0.045 ETH, evicts BOTH UUIDs,
        //     and resets next_local_nonce back to 312!
        let miss = sink
            .reconcile_onchain_head(tb1, 312, owner_balance, now_ms + 1_000)
            .expect("reconcile tb1 miss");
        assert_eq!(miss.dropped_aged_orders.len(), 2);
        assert!(miss.confirmed_orders.is_empty());
        assert_eq!(miss.refunded_spend_wei, spend_scale_higher);
        assert_eq!(miss.next_local_nonce, 312);
        assert_eq!(budget.committed_wei(), U256::ZERO);
        assert_eq!(budget.reserved_wei(), U256::ZERO);
        assert_eq!(budget.remaining_wei(), cap);
        assert!(sink.active_orders().is_empty());

        // (d) Block cutover #2 (landed tb2): both slot0 and scale3500 share nonce 312 on tb2;
        //     when block lands (onchain pending_nonce -> 313), single marginal peak (0.04 ETH)
        //     stays committed (ZERO double-charge) and next_local_nonce advances cleanly to 313!
        let slot0_tb2 =
            mev_contracts::format_logical_replacement_uuid_for_maker_slot("titan-eu", tb2, 0, 0);
        let scale0_tb2 = mev_contracts::format_logical_replacement_uuid_for_scale_down(
            "titan-eu", tb2, 0, 0, 3_500,
        );
        let mut w2_primary = w_primary.clone();
        w2_primary.logical_replacement_uuid = slot0_tb2.clone();
        w2_primary.target_block = tb2;
        w2_primary.parent_block = tb1;
        w2_primary.seq = 15_201;
        w2_primary.calldata = Bytes::from_static(&[0x17, 0x02, 0x00, 0xaa, 0xbb]);

        let mut w2_scale = w_scale.clone();
        w2_scale.logical_replacement_uuid = scale0_tb2.clone();
        w2_scale.target_block = tb2;
        w2_scale.parent_block = tb1;
        w2_scale.seq = 15_201;
        w2_scale.calldata = Bytes::from_static(&[0x17, 0x02, 0x35, 0xcc, 0xdd]);

        assert_eq!(
            sink.submit_wave(&w2_primary, &clock).kind,
            WaveDispositionKind::Submitted
        );
        assert_eq!(
            sink.submit_wave(&w2_scale, &clock).kind,
            WaveDispositionKind::Submitted
        );
        assert_eq!(
            sink.active_order(&slot0_tb2).expect("tb2 slot0").nonce,
            312
        );
        assert_eq!(
            sink.active_order(&scale0_tb2).expect("tb2 scale3500").nonce,
            312
        );
        assert_eq!(budget.committed_wei(), spend_primary);

        let landed = sink
            .reconcile_onchain_head(tb2, 313, owner_balance, now_ms + 2_000)
            .expect("reconcile tb2 landed");
        assert_eq!(landed.confirmed_orders.len(), 2);
        assert!(landed.dropped_aged_orders.is_empty());
        assert_eq!(landed.refunded_spend_wei, U256::ZERO);
        assert_eq!(landed.next_local_nonce, 313);
        assert_eq!(budget.committed_wei(), spend_primary);
        assert_eq!(budget.remaining_wei(), cap - spend_primary);
    }

    #[test]
    fn r002_bug3_mev_share_defense_in_depth_dedups_and_enforces_single_hash_body() {
        let now_ms = 1_798_700_000_000u64;
        let clock = VirtualClock::new(now_ms);
        let tb = 26_750_884u64;
        let owner = derive_signer_address(TEST_ANVIL_PK_0).expect("derive owner");
        let share_relay = DelayedMockRelay::start(Duration::ZERO, DelayedRelayResponse::Accept200);
        let logged_lines = Arc::new(Mutex::new(Vec::<String>::new()));
        let logged_lines_sink = Arc::clone(&logged_lines);

        let safety_cfg = LiveSafetyConfig {
            chain_id: 1,
            dry_run: false,
            broadcast_enabled: true,
            max_single_tx_eth_wei: U256::from(1_000_000_000_000_000_000u128),
            min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
            max_gas_price_wei: U256::from(100_000_000_000u128),
            min_net_profit_wei: U256::from(1_000_000_000_000_000u128),
            require_pending_bounded_live_session: true,
            require_coinbase_tipper_deployed: true,
            enforce_standing_position_safety: true,
            require_trusted_metadata_for_wave: true,
            executor_address: Address::repeat_byte(0x11),
            owner_address: owner,
            coinbase_tipper_address: Address::repeat_byte(0x33),
            authorized_run_dir: "/tmp/mev-submitter-r002-bug3-mevshare-test".into(),
            protected_addresses: vec![Address::repeat_byte(0x11)],
        };
        let initial_remaining = U256::from(200_000_000_000_000_000u128);
        let owner_balance = U256::from(150_000_000_000_000_000u128);
        let runtime_state = LiveSafetyRuntimeState {
            owner_eth_balance_wei: owner_balance,
            max_wallet_wei: Some(crate::safety::AUTHORIZED_MAX_WALLET_WEI),
            signer_address: Some(owner),
            onchain_executor_owner: Some(owner),
            bounded_session: Some(crate::safety::BoundedLiveSessionMarker {
                session_id: "r002-bug3-mev-share-session".to_string(),
                max_blocks: 100,
                max_spend_wei: initial_remaining,
                expires_at_ms: now_ms + 300_000,
                armed: true,
            }),
            bounded_session_bounds: Some(crate::safety::BoundedLiveSessionBounds {
                first_target_block: tb,
                last_target_block: tb + 99,
                cumulative_spent_wei: U256::ZERO,
            }),
            coinbase_tipper_bytecode: crate::safety::COINBASE_TIPPER_RUNTIME_BYTES.to_vec(),
            expected_tipper_codehash: Some(crate::safety::canonical_coinbase_tipper_codehash()),
            leaves_standing_position: false,
            standing_position_residual_wei: U256::ZERO,
            standing_position_authorized: false,
            dry_run_state_only: false,
            session_remaining_spend_wei: Some(initial_remaining),
            tipper_bytecode_verified_onchain: true,
            standing_position_verified_clean: true,
        };
        let followup = Arc::new(SubmissionFollowup::new(
            crate::followup::CircuitBreakerConfig::default(),
            Some(owner_balance),
        ));
        let sink = LiveMultiChannelWaveSink::new_multi_channel(
            vec![ChannelRouteConfig::mev_share(share_relay.url.clone())],
            safety_cfg,
        )
        .expect("mev-share sink")
        .with_signer_private_key(TEST_ANVIL_PK_0)
        .with_allow_localhost_for_tests(true)
        .with_followup(followup)
        .with_safety_state(runtime_state)
        .with_receipt_logger(Arc::new(move |line: &str| {
            lock_unpoisoned(&logged_lines_sink).push(line.to_string());
        }));
        sink.sync_onchain_nonce(700).expect("sync nonce");

        let hint_hash = B256::repeat_byte(0x8b);
        let inner_tx_hash = B256::repeat_byte(0xf2);
        let hint_hash_hex = format!("{hint_hash:#x}");
        let inner_tx_hash_hex = format!("{inner_tx_hash:#x}");

        // 1. Multi-hash context (`[hint_hash, inner_tx_hash]`) MUST emit strictly 1 `{"hash": hint_hash}`
        //    plus `{"tx": ..., "canRevert": false}` and log a structured warning.
        let wave1_id = format!("victim:mev-share:r002-multi:{tb}");
        let mut cand_multi = sample_candidate(&wave1_id, 9401, now_ms);
        cand_multi.stream_name = "mev-share".to_string();
        cand_multi.target_block = tb;
        cand_multi.parent_block = tb - 1;
        cand_multi.nonce = 0;
        cand_multi.calldata = Bytes::from_static(&[0x11, 0x22, 0x01]);
        let ctx_multi = SubmissionContext {
            victim_raw_txs: Vec::new(),
            victim_tx_hashes: vec![hint_hash, inner_tx_hash],
            target_channels: vec![WaveChannelKind::MevShare],
            requires_victim_context: true,
            overlay_builder_stream: None,
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };
        let disp_multi = sink.submit_wave_with_context(&cand_multi, &ctx_multi, &clock);
        assert_eq!(
            disp_multi.kind,
            WaveDispositionKind::Submitted,
            "multi-hash defense-in-depth must submit valid single-hash bundle: {:?}",
            disp_multi.reason
        );
        assert_eq!(share_relay.request_count(), 1);
        let req_multi: serde_json::Value =
            serde_json::from_str(&lock_unpoisoned(&share_relay.requests)[0])
                .expect("parse req_multi");
        assert_eq!(req_multi["method"], "mev_sendBundle");
        let body_multi = req_multi["params"][0]["body"]
            .as_array()
            .expect("body must be JSON array");
        assert_eq!(
            body_multi.len(),
            2,
            "params[0].body must contain strictly [{{hash}}, {{tx, canRevert}}]: {body_multi:?}"
        );
        assert_eq!(body_multi[0], serde_json::json!({ "hash": hint_hash_hex }));
        assert!(
            body_multi[1]["tx"]
                .as_str()
                .is_some_and(|tx| tx.starts_with("0x") && tx.len() > 10),
            "body[1].tx must contain signed raw tx: {:?}",
            body_multi[1]
        );
        assert_eq!(body_multi[1]["canRevert"], serde_json::json!(false));
        let warn_lines_after_multi: Vec<String> = lock_unpoisoned(&logged_lines)
            .iter()
            .filter(|line| line.contains("[searcher/mev-share-warn]"))
            .cloned()
            .collect();
        assert_eq!(warn_lines_after_multi.len(), 1);
        assert!(
            warn_lines_after_multi[0].contains(&format!("wave_id={wave1_id}"))
                && warn_lines_after_multi[0].contains(&format!("kept={hint_hash_hex}"))
                && warn_lines_after_multi[0].contains("dropped_count=1"),
            "structured warning missing required fields: {}",
            warn_lines_after_multi[0]
        );

        // 2. Identical duplicate hashes (`[hint_hash, hint_hash]`) deduplicate cleanly with no extra warning.
        let mut cand_dup = sample_candidate(&format!("victim:mev-share:r002-dup:{tb}"), 9402, now_ms);
        cand_dup.stream_name = "mev-share".to_string();
        cand_dup.target_block = tb;
        cand_dup.parent_block = tb - 1;
        cand_dup.nonce = 0;
        cand_dup.calldata = Bytes::from_static(&[0x11, 0x22, 0x02]);
        let ctx_dup = SubmissionContext {
            victim_raw_txs: Vec::new(),
            victim_tx_hashes: vec![hint_hash, hint_hash],
            target_channels: vec![WaveChannelKind::MevShare],
            requires_victim_context: true,
            overlay_builder_stream: None,
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };
        let disp_dup = sink.submit_wave_with_context(&cand_dup, &ctx_dup, &clock);
        assert_eq!(disp_dup.kind, WaveDispositionKind::Submitted);
        assert_eq!(share_relay.request_count(), 2);
        let req_dup: serde_json::Value =
            serde_json::from_str(&lock_unpoisoned(&share_relay.requests)[1]).expect("parse req_dup");
        let body_dup = req_dup["params"][0]["body"].as_array().expect("body_dup array");
        assert_eq!(body_dup.len(), 2);
        assert_eq!(body_dup[0], serde_json::json!({ "hash": hint_hash_hex }));
        assert_eq!(body_dup[1]["canRevert"], serde_json::json!(false));
        assert_eq!(
            lock_unpoisoned(&logged_lines)
                .iter()
                .filter(|line| line.contains("[searcher/mev-share-warn]"))
                .count(),
            1,
            "identical duplicate hash should not emit a dropped-hash warning"
        );

        // 3. Leading zero hash (`[B256::ZERO, inner_tx_hash]`) drops zero hash and emits `inner_tx_hash`.
        let mut cand_zero_fallback =
            sample_candidate(&format!("victim:mev-share:r002-zerofb:{tb}"), 9403, now_ms);
        cand_zero_fallback.stream_name = "mev-share".to_string();
        cand_zero_fallback.target_block = tb;
        cand_zero_fallback.parent_block = tb - 1;
        cand_zero_fallback.nonce = 0;
        cand_zero_fallback.calldata = Bytes::from_static(&[0x11, 0x22, 0x03]);
        let ctx_zero_fallback = SubmissionContext {
            victim_raw_txs: Vec::new(),
            victim_tx_hashes: vec![B256::ZERO, inner_tx_hash],
            target_channels: vec![WaveChannelKind::MevShare],
            requires_victim_context: true,
            overlay_builder_stream: None,
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };
        let disp_zero_fb =
            sink.submit_wave_with_context(&cand_zero_fallback, &ctx_zero_fallback, &clock);
        assert_eq!(disp_zero_fb.kind, WaveDispositionKind::Submitted);
        assert_eq!(share_relay.request_count(), 3);
        let req_zero_fb: serde_json::Value =
            serde_json::from_str(&lock_unpoisoned(&share_relay.requests)[2])
                .expect("parse req_zero_fb");
        let body_zero_fb = req_zero_fb["params"][0]["body"]
            .as_array()
            .expect("body_zero_fb array");
        assert_eq!(body_zero_fb.len(), 2);
        assert_eq!(
            body_zero_fb[0],
            serde_json::json!({ "hash": inner_tx_hash_hex })
        );
        assert_eq!(body_zero_fb[1]["canRevert"], serde_json::json!(false));

        // 4. All-zero victim hash fails closed pre-sign with 0 additional HTTP requests.
        let mut cand_all_zero =
            sample_candidate(&format!("victim:mev-share:r002-allzero:{tb}"), 9404, now_ms);
        cand_all_zero.stream_name = "mev-share".to_string();
        cand_all_zero.target_block = tb;
        cand_all_zero.parent_block = tb - 1;
        cand_all_zero.nonce = 0;
        cand_all_zero.calldata = Bytes::from_static(&[0x11, 0x22, 0x04]);
        let ctx_all_zero = SubmissionContext {
            victim_raw_txs: Vec::new(),
            victim_tx_hashes: vec![B256::ZERO],
            target_channels: vec![WaveChannelKind::MevShare],
            requires_victim_context: true,
            overlay_builder_stream: None,
            ofa_fanout_authorized: false,
            ..SubmissionContext::default()
        };
        let disp_all_zero = sink.submit_wave_with_context(&cand_all_zero, &ctx_all_zero, &clock);
        assert_eq!(disp_all_zero.kind, WaveDispositionKind::RejectedSafetyGuard);
        assert!(
            disp_all_zero
                .reason
                .as_deref()
                .is_some_and(|r| r.contains("mev_share_missing_victim_tx_hashes")),
            "expected mev_share_missing_victim_tx_hashes, got {:?}",
            disp_all_zero.reason
        );
        assert_eq!(
            share_relay.request_count(),
            3,
            "all-zero victim hash must send 0 additional HTTP requests"
        );

        // 5. String-level helper deduplicates case-insensitively and filters empty/zero entries.
        let deduped_strings = dedup_non_zero_mev_share_hashes(&[
            "   ".to_string(),
            format!("{:#x}", B256::ZERO),
            hint_hash_hex.to_uppercase(),
            hint_hash_hex.clone(),
            inner_tx_hash_hex.to_uppercase(),
        ]);
        assert_eq!(deduped_strings, vec![hint_hash_hex, inner_tx_hash_hex]);
    }
}
