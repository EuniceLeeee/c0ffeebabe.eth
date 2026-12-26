//! Re-exports of frozen state-stream contracts elevated to `mev-contracts` (transitional
//! cross-bridge cold-compile callback physically removed), preserving all Wave C contract tests.

#![forbid(unsafe_code)]

pub use mev_contracts::clock::{
    RebasedWall1xClock, RuntimeClock, SystemClock, VirtualClock, REBASED_WALL_1X_MAX_GAP_MS,
};
pub use mev_contracts::exec_types::{FeeRecipientSpec, ProbeProtocol};
pub use mev_contracts::recording_facts::RecordedEvaluationFacts;
pub use mev_contracts::state_stream::*;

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
        let d_small = r.compute_sleep_and_rebase(1_797_000_000_500);
        assert!(d_small <= 500);
        let d_clamped = r.compute_sleep_and_rebase(1_797_000_060_000);
        assert_eq!(d_clamped, REBASED_WALL_1X_MAX_GAP_MS);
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

        let cold: ColdCompileEvent = serde_json::from_str(
            r#"{"streamName":"bombora","connectionEpoch":1,"snapshotSeq":2,"targetBlock":101,"headHash":"0xaa","graphGeneration":1,"callbackEmittedAtMs":1000,"routes":[],"missingStaticSelfHealEdgeIds":["e-static"]}"#,
        )
        .expect("decode cold compile");
        assert_eq!(
            cold.missing_static_self_heal_edge_ids,
            vec!["e-static".to_string()]
        );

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
