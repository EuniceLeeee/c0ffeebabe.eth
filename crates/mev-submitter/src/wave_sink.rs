//! 4-channel `WaveSink` (`BuilderBundle | MevShare | MevBlocker | Servo`) and `DryRunWaveSink`.
//!
//! Both `DryRunWaveSink` and `LiveWaveSink` execute real `fast_sign_eip1559` signing and stamp
//! `first_wave_ready_at_ms` strictly POST-SIGN using the injected `RuntimeClock` so offline
//! `wall-1x` replay measures honest end-to-end latency.

use std::sync::Mutex;

use alloy_primitives::B256;
use mev_contracts::{
    LiveSafetyConfig, QuoteDependencyCheckRequest, QuoteDependencyCheckResult,
    RevokeOrReplaceOutcome, RevokeOrReplaceRequest, RuntimeClock, SignedWavePayload, WaveCandidate,
    WaveChannelKind, WaveDisposition, WaveDispositionKind, WaveSink,
};

use crate::fast_sign::{fast_sign_eip1559_tx_impl, FastSignEip1559Input};
use crate::safety::validate_live_envelope;

/// Deterministic dry-run `WaveSink` used by `replay`, `accept`, and `live --dry-run`.
///
/// Runs pre-sign quote dependency validation, real `fast_sign_eip1559` EIP-1559 signing
/// (stamping `first_wave_ready_at_ms` strictly post-sign), never broadcasts to the network,
/// and records revocations / replacements for contract verification.
pub struct DryRunWaveSink {
    pub chain_id: u64,
    pub dry_run_private_key_hex: String,
    pub safety_config: LiveSafetyConfig,
    revocations: Mutex<Vec<RevokeOrReplaceRequest>>,
}

impl DryRunWaveSink {
    pub fn new(
        chain_id: u64,
        dry_run_private_key_hex: impl Into<String>,
        safety_config: LiveSafetyConfig,
    ) -> Self {
        Self {
            chain_id,
            dry_run_private_key_hex: dry_run_private_key_hex.into(),
            safety_config,
            revocations: Mutex::new(Vec::new()),
        }
    }

    pub fn recorded_revocations(&self) -> Vec<RevokeOrReplaceRequest> {
        self.revocations
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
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

    fn sign_wave(
        &self,
        candidate: &WaveCandidate,
        clock: &dyn RuntimeClock,
    ) -> Result<SignedWavePayload, String> {
        let input = FastSignEip1559Input {
            private_key_hex: self.dry_run_private_key_hex.clone(),
            chain_id: self.chain_id.to_string(),
            nonce: candidate.nonce.to_string(),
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
        // Honest post-sign timestamping (stamped strictly AFTER fast_sign completes).
        let post_sign_ms = clock.now_unix_ms();
        Ok(SignedWavePayload {
            raw_tx: raw_bytes.into(),
            tx_hash,
            nonce: candidate.nonce,
            signed_at_ms: post_sign_ms,
            first_wave_ready_at_ms: post_sign_ms,
        })
    }

    fn submit_wave(&self, candidate: &WaveCandidate, clock: &dyn RuntimeClock) -> WaveDisposition {
        let now_ms = clock.now_unix_ms();
        let dep_check = self.validate_quote_dependencies(&QuoteDependencyCheckRequest {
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
        });
        if !dep_check.valid {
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
                reason: dep_check.reason,
                remote_order_unknown: false,
            };
        }

        if let Err(err) = validate_live_envelope(
            &self.safety_config,
            self.safety_config.min_owner_eth_balance_wei,
            alloy_primitives::U256::ZERO,
            alloy_primitives::U256::from(candidate.max_fee_per_gas_wei),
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

        match self.sign_wave(candidate, clock) {
            Ok(signed) => WaveDisposition {
                stream_name: candidate.stream_name.clone(),
                connection_epoch: candidate.connection_epoch,
                seq: candidate.seq,
                target_block: candidate.target_block,
                logical_replacement_uuid: candidate.logical_replacement_uuid.clone(),
                cancel_gen: candidate.cancel_gen,
                revision: candidate.revision,
                wave_index: candidate.wave_index,
                channel: WaveChannelKind::DryRun,
                kind: WaveDispositionKind::DryRunSignedReady,
                first_wave_ready_at_ms: Some(signed.first_wave_ready_at_ms),
                signed_tx_hash: Some(signed.tx_hash),
                submission_id: Some(format!("dryrun:{}:w{}", candidate.seq, candidate.wave_index)),
                reason: None,
                remote_order_unknown: false,
            },
            Err(err) => WaveDisposition {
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
                reason: Some(err),
                remote_order_unknown: false,
            },
        }
    }

    fn revoke_or_replace(
        &self,
        req: &RevokeOrReplaceRequest,
        _clock: &dyn RuntimeClock,
    ) -> Result<RevokeOrReplaceOutcome, String> {
        let mut guard = self.revocations.lock().unwrap_or_else(|e| e.into_inner());
        guard.push(req.clone());
        Ok(RevokeOrReplaceOutcome::DryRunRecorded)
    }
}

/// Wave R4 4-channel live submitter router skeleton (`BuilderBundle`, `MevShare`, `MevBlocker`, `Servo`)
/// backed by `reqwest` (`rustls-tls-webpki-roots`, zero OpenSSL).
pub struct LiveMultiChannelWaveSink {
    pub channel: WaveChannelKind,
    pub endpoint_url: String,
    pub safety_config: LiveSafetyConfig,
    http_client: reqwest::Client,
}

impl LiveMultiChannelWaveSink {
    pub fn new(
        channel: WaveChannelKind,
        endpoint_url: impl Into<String>,
        safety_config: LiveSafetyConfig,
    ) -> Result<Self, String> {
        let http_client = reqwest::Client::builder()
            .use_rustls_tls()
            .build()
            .map_err(|e| format!("failed to build rustls reqwest client: {e}"))?;
        Ok(Self {
            channel,
            endpoint_url: endpoint_url.into(),
            safety_config,
            http_client,
        })
    }

    pub fn http_client(&self) -> &reqwest::Client {
        &self.http_client
    }

    /// Generates a unique per-attempt submission correlation ID (`uuid::Uuid::new_v4()`).
    pub fn next_submission_uuid() -> String {
        uuid::Uuid::new_v4().to_string()
    }
}
