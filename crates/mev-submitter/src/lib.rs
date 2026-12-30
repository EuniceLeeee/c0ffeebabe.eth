//! Pure-Rust EIP-1559 signing, Keccak-256 primitives, `/rust-anything`-verified fee/routing &
//! 4-channel JSON-RPC wire codecs, 4-channel `WaveSink`, Stage 6.5 safety guards, and follow-up
//! circuit-breaker (`#![forbid(unsafe_code)]`).

#![forbid(unsafe_code)]

pub mod fast_sign;
pub mod fees_core;
pub mod followup;
pub mod keccak;
pub mod nonce;
pub mod safety;
pub mod wave_sink;
pub mod wire_core;

pub use fast_sign::{
    derive_signer_address, fast_sign_eip1559_tx_impl, fast_sign_eip1559_tx_typed,
    fast_sign_flashbots_auth_header_cached, fast_sign_flashbots_auth_header_value,
    fast_sign_flashbots_header_impl, AccessListItemInput, CachedSigner, FastSignEip1559Input,
    FastSignEip1559Output, FastSignEip1559TypedOutput,
};
pub use fees_core::{
    can_pay_bribe_via_coinbase, capped_bribe_wei, compute_submission_fees,
    effective_max_fee_for_span, eip1559_max_base_fee_for_span, permit_allows_profit_mode,
    positive_gross_profit_bid, production_economics_safety_reject, resolve_bribe_gas_basis,
    resolve_bribe_payment_mode, resolve_dynamic_expected_inner_gas, resolve_profit_mode,
    standing_position_safety_reject, BribeGasBasis, BribePaymentMode, BundleSubmissionMode,
    ProductionEconomicsInput, ProfitMode, SafetyRejection, SubmissionFeeInput,
    SubmissionFeeOutput, BRIBE_WALLET_RESERVE_WEI, MAX_DYNAMIC_WETH_SWEEP_GAS_U32,
    MAX_SAFE_GAS_UNITS, POSITIVE_GROSS_PROFIT_BRIBE_BPS, WETH_ADDRESS_LOWER,
};
pub use followup::{
    parse_chrony_tracking, CircuitBreakerConfig, CircuitBreakerTripReason, ClockReading,
    ClockSyncStatus, FollowupSnapshot, ReceiptOutcome, SettledReceiptRecord, SubmissionFollowup,
    TrackedSubmission,
};
pub use keccak::{keccak256_hex_str, keccak256_raw, keccak256_to_prefixed_hex};
pub use nonce::{ActiveSubmittedOrder, NonceManager, ReplacementOutcomeInput, SubmitterOrderState};
pub use safety::{
    assert_bounded_live_session_window, assert_canonical_coinbase_tipper_deployed,
    assert_coinbase_tipper_deployed, assert_pending_bounded_live_session,
    canonical_coinbase_tipper_codehash, standing_position_safety, validate_live_envelope,
    validate_live_envelope_strict, validate_live_safety, validate_live_submission_guards,
    BoundedLiveSessionBounds, BoundedLiveSessionMarker, LiveBroadcastSafetyInput,
    LiveSafetyRuntimeState, LiveSafetyViolation, SessionSpendBudget, SpendReservationGuard,
    AUTHORIZED_MAX_WALLET_WEI, COINBASE_TIPPER_RUNTIME_BYTES,
};
pub use wave_sink::{
    BuilderEndpointConfig, ChannelRouteConfig, DryRunWaveSink, EndpointDispatchOutcome,
    FnQuoteDependencyValidator, LiveMultiChannelWaveSink, MevBlockerBundleTransport,
    MevBlockerTransportError, MevBlockerWireMode, PendingWaveSubmission, QuoteDependencyValidator,
    TimeBoundsQuoteValidator, DEFAULT_ASYNC_DISPATCH_CAPACITY, DEFAULT_LIVE_HTTP_TIMEOUT_MS,
    DEFAULT_STATE_STREAM_HTTP_TIMEOUT_MS,
};
pub use wire_core::{
    assert_channel_endpoint_allowed, build_safe_state_stream_bundle_json_rpc,
    clamp_ofa_target_block_span, classify_http_response_ambiguity, classify_submission_receipt,
    default_mev_share_privacy_builders, default_mev_share_stream_builder_map,
    encode_builder_cancel_json_rpc, encode_builder_cancel_json_rpc_with_id,
    encode_builder_wire_replacement_uuid, encode_mev_blocker_send_bundle_json_rpc,
    encode_mev_blocker_send_raw_tx_json_rpc, encode_mev_share_send_bundle_json_rpc,
    encode_mev_share_send_bundle_json_rpc_with_privacy,
    encode_mev_share_send_bundle_json_rpc_with_privacy_and_span,
    encode_mev_share_wire_replacement_uuid, encode_servo_send_bundle_json_rpc,
    encode_servo_wire_replacement_uuid, format_http_error_with_body_snippet,
    resolve_mev_share_privacy_builders, sanitize_http_error_body_snippet,
    shape_builder_bundle_json_rpc, sign_eip1559_and_flashbots_header, Eip1559SignedTxAndHeader,
    HttpResponseAmbiguityKind, PrivateChannelEndpointKind, ReceiptStatusKind,
    SubmissionReceiptClassification, DEFAULT_MEV_SHARE_PRIVACY_BUILDERS,
    DEFAULT_OFA_TARGET_BLOCK_SPAN, MAX_HTTP_ERROR_SNIPPET_CHARS, MAX_OFA_TARGET_BLOCK_SPAN,
    MIN_OFA_TARGET_BLOCK_SPAN,
};

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::{Address, B256, Bytes, U256};
    use mev_contracts::{
        LiveSafetyConfig, RevokeOrReplaceOutcome, RevokeOrReplaceRequest, VirtualClock,
        WaveCandidate, WaveChannelKind, WaveDispositionKind, WaveSink,
    };

    fn sample_safety_config(broadcast: bool) -> LiveSafetyConfig {
        LiveSafetyConfig {
            chain_id: 1,
            dry_run: !broadcast,
            broadcast_enabled: broadcast,
            max_single_tx_eth_wei: U256::from(1_000_000_000_000_000_000u128),
            min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
            max_gas_price_wei: U256::from(100_000_000_000u128),
            min_net_profit_wei: U256::from(1_000_000_000_000_000u128),
            require_pending_bounded_live_session: true,
            require_coinbase_tipper_deployed: true,
            enforce_standing_position_safety: true,
            require_trusted_metadata_for_wave: true,
            executor_address: Address::repeat_byte(0x11),
            owner_address: Address::repeat_byte(0x22),
            coinbase_tipper_address: Address::repeat_byte(0x33),
            authorized_run_dir: "/tmp/mev-submitter-test".into(),
            protected_addresses: vec![Address::repeat_byte(0x11)],
        }
    }

    #[test]
    fn stage651_safety_guards_fail_closed() {
        let live_cfg = sample_safety_config(true);

        // Low owner balance rejected
        assert!(matches!(
            validate_live_envelope(
                &live_cfg,
                U256::from(1u64),
                U256::ZERO,
                U256::from(10_000_000_000u64)
            ),
            Err(LiveSafetyViolation::OwnerBalanceBelowFloor { .. })
        ));

        // Missing bounded live session rejected
        assert!(matches!(
            assert_pending_bounded_live_session(&live_cfg, None, 1_700_000_000_000),
            Err(LiveSafetyViolation::MissingBoundedLiveSession(_))
        ));

        // Armed & unexpired session accepted
        let marker = BoundedLiveSessionMarker {
            session_id: "bounded-1".into(),
            max_blocks: 10,
            max_spend_wei: U256::from(1_000_000_000_000_000_000u128),
            expires_at_ms: 1_700_000_060_000,
            armed: true,
        };
        assert!(
            assert_pending_bounded_live_session(&live_cfg, Some(&marker), 1_700_000_000_000)
                .is_ok()
        );

        // Empty coinbase tipper bytecode rejected
        assert!(matches!(
            assert_coinbase_tipper_deployed(&live_cfg, &[], None),
            Err(LiveSafetyViolation::CoinbaseTipperNotDeployed { .. })
        ));
        assert!(assert_coinbase_tipper_deployed(&live_cfg, &[0x60, 0x00], None).is_ok());

        // Standing position residual rejected
        assert!(matches!(
            standing_position_safety(&live_cfg, Address::repeat_byte(0xaa), true, U256::ZERO),
            Err(LiveSafetyViolation::StandingPositionUnsafe { .. })
        ));
        assert!(
            standing_position_safety(&live_cfg, Address::repeat_byte(0xaa), false, U256::ZERO)
                .is_ok()
        );
    }

    #[test]
    fn dry_run_wave_sink_signs_with_fast_sign_and_handles_revoke() {
        // Anvil/Hardhat deterministic test key #0 (non-secret test fixture)
        let test_pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
        let sink = DryRunWaveSink::new(1, test_pk, sample_safety_config(false));
        assert_eq!(sink.channel_kind(), WaveChannelKind::DryRun);
        let clock = VirtualClock::new(1_798_000_000_123);

        let cand = WaveCandidate {
            stream_name: "bombora".into(),
            connection_epoch: 1,
            seq: 42,
            target_block: 26_708_685,
            parent_block: 26_708_684,
            head_hash: B256::repeat_byte(0xaa),
            graph_generation: 1,
            execution_epoch: 1,
            logical_replacement_uuid: "state-stream:bombora:26708685".into(),
            cancel_gen: 0,
            revision: 1,
            wave_index: 1,
            edge_ids: vec!["e1".into(), "e2".into()],
            executor_address: Address::repeat_byte(0x11),
            profit_token: Address::repeat_byte(0xc0),
            gross_profit_wei: U256::from(10_000_000_000_000_000u128),
            net_profit_wei: U256::from(8_000_000_000_000_000u128),
            coinbase_bid_wei: U256::from(7_000_000_000_000_000u128),
            gas_limit: 350_000,
            max_fee_per_gas_wei: 20_000_000_000,
            max_priority_fee_per_gas_wei: 1_000_000_000,
            nonce: 7,
            calldata: Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
            pinned_venue_versions: vec![("v1".into(), 1)],
            shared_state_versions: vec![],
            quote_expiry_ms: 1_798_000_010_000,
            frame_deadline_ms: 1_798_000_005_000,
            received_at_ms: 1_798_000_000_100,
            eval_started_at_ms: 1_798_000_000_105,
        };

        let disp = sink.submit_wave(&cand, &clock);
        assert_eq!(disp.kind, WaveDispositionKind::DryRunSignedReady);
        assert_eq!(disp.first_wave_ready_at_ms, Some(1_798_000_000_123));
        assert!(disp.signed_tx_hash.is_some());

        // Expired quote fails pre-sign validation
        let mut expired = cand.clone();
        expired.quote_expiry_ms = 1_798_000_000_100;
        let disp_exp = sink.submit_wave(&expired, &clock);
        assert_eq!(disp_exp.kind, WaveDispositionKind::RejectedStaleQuote);

        // Day-1 revoke_or_replace works
        let rev = sink
            .revoke_or_replace(
                &RevokeOrReplaceRequest {
                    stream_name: "bombora".into(),
                    target_block: 26_708_685,
                    logical_replacement_uuid: "state-stream:bombora:26708685".into(),
                    cancel_gen: 1,
                    reason: "venue_withdrawn".into(),
                    revoked_venue_keys: vec!["v1".into()],
                    replacement: None,
                    requested_at_ms: 1_798_000_000_200,
                },
                &clock,
            )
            .expect("revoke should succeed");
        assert_eq!(rev, RevokeOrReplaceOutcome::DryRunRecorded);
        assert_eq!(sink.recorded_revocations().len(), 1);
    }
}
