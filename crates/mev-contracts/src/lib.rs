//! Frozen Wave R0-B Live-First contracts crate (`mev-contracts`).
//!
//! Single source of truth for all cross-crate traits, immutable block snapshot authorities,
//! injected `RuntimeClock`, R-29 `HotPoolTier`, 3-entrypoint `BlockFeed` / `OrderflowFeed` /
//! `WaveSink` / `TelemetryAndJournal` boundaries, and Stage 6.5.4 `RunDirContract`.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - Zero N-API / Node dependencies
//! - Zero silent defaults on critical economic/safety config fields

#![forbid(unsafe_code)]

pub mod clock;
pub mod entry;
pub mod exec_types;
pub mod feeds;
pub mod hot_pool;
pub mod recording_facts;
pub mod snapshot;
pub mod state_stream;
pub mod stream_snapshot;
pub mod telemetry;
pub mod wave_sink;
pub mod whale_grid;

pub use clock::{
    system_now_unix_ns, RebasedWall1xClock, RuntimeClock, SystemClock, VirtualClock,
    REBASED_WALL_1X_MAX_GAP_MS,
};
pub use entry::{EntryMode, LiveSafetyConfig, ReplayTimingMode, SafetyConfigError};
pub use exec_types::{FeeRecipientSpec, ProbeProtocol};
pub use feeds::{
    BlockEvent, BlockFeed, BlockFeedSource, BlockHeaderSummary, BoxFuture, OrderflowBackpressure,
    OrderflowEvent, OrderflowFeed, OrderflowPayload, OrderflowStreamKind,
};
pub use hot_pool::{HotPoolAdmissionConfig, HotPoolRejected, HotPoolTier};
pub use recording_facts::{
    RecordedAmountExecutionStatus, RecordedAmountPhase, RecordedCompilationMetrics,
    RecordedCycleAmountFact, RecordedCycleExecutionFact, RecordedCycleMode,
    RecordedEnumCandidateFact, RecordedEnumTableEdgeFact, RecordedEnumTableRole,
    RecordedEnumTableStatus, RecordedEvaluationFacts, RecordedR2QuoteFact, RecordedR2QuoteSource,
    RecordedSelfHealFacts,
};
pub use snapshot::{
    BlockSnapshot, BlockSnapshotStore, EdgeQuoteEntry, QuoteOverlay, StaticEdgeRecord,
    StaticTopology,
};
pub use state_stream::{
    format_logical_replacement_uuid, ColdCompileEvent, CommitBlockStateRequest,
    CommitBlockStateResult, FlightRecorderWriteOwner, ForceRefreshSnapshot, FrameR2QuoteEntry,
    FrameStageTimingsMs, HotInternalAccountOverrideWire, HotPipelineFlightStageKind,
    InvalidateExecutionContextRequest, InvalidateExecutionContextResult, JournalRunIdentity,
    NoopEventSink, ObservedAddressRecord, ObservedAddressRole, PriorBlockSelfHealSummary,
    ProfitOrRfqHandoffEvent, PropAmmR2ProbeSpec, QuoteDependencyCheckRequest,
    QuoteDependencyCheckResult, R2ProbeRegistrationAudit, RecordSubmittedSnapshotRequest,
    RefreshedBaseQuoteEntry, RestoreActiveSubmittedRequest, RevokeBundleEvent,
    RfqOrColdRouteHandoff, StateStreamEndpointConfig, StateStreamEventSink,
    StateStreamRuntimeConfig, SwapJointSessionRequest, WarmProfitableCandidatePayload,
    WsStreamFlightEventKind, SINGLE_LEG_SELF_HEAL_FORCE_REFRESH_CAP,
    STATE_STREAM_REPLACEMENT_UUID_PREFIX,
};
pub use stream_snapshot::{
    pin_venues_for_wave, CanonicalStateDiff, EdgeOwnershipTracker, FrameEdgeOwnership,
    StreamFrameSnapshot, StreamKeepaliveEvent, StreamVenueSnapshot, DEFAULT_BOMBORA_FEE_RECIPIENT,
    DEFAULT_TITAN_FEE_RECIPIENT,
};
pub use telemetry::{
    BlockTimingRecord, RunDirContract, ShutdownPhase, SqlTraceEventRow, TelemetryAndJournal,
    HARNESS_OWNED_ARTIFACTS, SEARCHER_COMPANION_ARTIFACTS, SEARCHER_OWNED_ARTIFACTS,
};
pub use wave_sink::{
    RevokeOrReplaceOutcome, RevokeOrReplaceRequest, SignedWavePayload, WaveCandidate,
    WaveChannelKind, WaveDisposition, WaveDispositionKind, WaveSink,
};
pub use whale_grid::{build_whale_extrapolation_grid, WhaleExtrapolationGrid};

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::{Address, B256, U256};
    use std::sync::Arc;

    #[test]
    fn r28_arcswap_block_snapshot_reuses_static_topology_zero_copy() {
        let topo = StaticTopology::build(
            1,
            "l1-177fam",
            B256::repeat_byte(0x11),
            vec![StaticEdgeRecord {
                edge_id: "edge-1".into(),
                pool_address: Address::repeat_byte(0xaa),
                instance_key: "pool-1".into(),
                token_in: Address::repeat_byte(0x01),
                token_out: Address::repeat_byte(0x02),
                state_resource_key: "pool:0xaa".into(),
                conflict_resources: vec!["pool:0xaa".into()],
                is_standby: false,
            }],
        );
        let initial = Arc::new(BlockSnapshot {
            execution_epoch: 1,
            graph_generation: 1,
            block_number: 26_708_684,
            block_hash: B256::repeat_byte(0x22),
            parent_hash: B256::repeat_byte(0x21),
            timestamp_sec: 1_798_000_000,
            base_fee_per_gas_wei: 10_000_000_000,
            next_base_fee_wei: 10_500_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            static_topology: Arc::clone(&topo),
            quote_overlay: Arc::new(QuoteOverlay {
                block_number: 26_708_684,
                block_hash: B256::repeat_byte(0x22),
                ..QuoteOverlay::default()
            }),
        });
        let store = BlockSnapshotStore::new(Arc::clone(&initial));
        let mut next_overlay = QuoteOverlay {
            block_number: 26_708_685,
            block_hash: B256::repeat_byte(0x23),
            ..QuoteOverlay::default()
        };
        next_overlay.quotes.insert(
            "edge-1".into(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000u64),
                amount_out_raw: U256::from(1_010u64),
            },
        );
        let next = Arc::new(initial.advance_with_overlay(
            2,
            2,
            26_708_685,
            B256::repeat_byte(0x23),
            B256::repeat_byte(0x22),
            1_798_000_012,
            10_500_000_000,
            11_000_000_000,
            36_000_000,
            19_000_000,
            Arc::new(next_overlay),
        ));
        let prev = store.publish(Arc::clone(&next));
        let cur = store.load();
        assert!(Arc::ptr_eq(&prev.static_topology, &cur.static_topology));
        assert!(!Arc::ptr_eq(&prev.quote_overlay, &cur.quote_overlay));
        assert_eq!(cur.execution_epoch, 2);
        assert_eq!(cur.block_number, 26_708_685);
    }

    #[test]
    fn r29_orderflow_stream_tiers_and_live_safety_config_fail_closed() {
        assert_eq!(
            OrderflowStreamKind::StateStream.hot_pool_tier(),
            HotPoolTier::HighPriority
        );
        assert_eq!(
            OrderflowStreamKind::MevShare.hot_pool_tier(),
            HotPoolTier::HighPriority
        );
        assert_eq!(
            OrderflowStreamKind::Servo.hot_pool_tier(),
            HotPoolTier::HighPriority
        );
        assert_eq!(
            OrderflowStreamKind::PublicMempool.hot_pool_tier(),
            HotPoolTier::BestEffortMempool
        );

        let mut cfg = LiveSafetyConfig {
            chain_id: 1,
            dry_run: true,
            broadcast_enabled: false,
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
            authorized_run_dir: "/tmp/mev-run".into(),
            protected_addresses: vec![Address::repeat_byte(0x11)],
        };
        assert!(cfg.validate().is_ok());

        cfg.broadcast_enabled = true;
        assert_eq!(
            cfg.validate(),
            Err(SafetyConfigError::ContradictoryDryRunAndBroadcast)
        );

        cfg.broadcast_enabled = false;
        cfg.coinbase_tipper_address = Address::ZERO;
        assert_eq!(
            cfg.validate(),
            Err(SafetyConfigError::ZeroAddress("coinbase_tipper_address"))
        );
    }

    #[test]
    fn stage654_run_dir_contract_lists_eight_owned_families_and_ordered_shutdown() {
        let contract = RunDirContract::from_run_dir("/tmp/test-run");
        assert_eq!(contract.owned_artifact_paths().len(), 8);
        assert!(RunDirContract::is_harness_owned("health.json"));
        assert!(RunDirContract::is_harness_owned("dryrun-summary.json"));
        assert!(!RunDirContract::is_harness_owned("live.log"));
        assert_eq!(
            ShutdownPhase::ORDERED_SEQUENCE,
            [
                ShutdownPhase::StopIngress,
                ShutdownPhase::DrainInFlightFrames,
                ShutdownPhase::FlushJournalsAndCloseReceipts,
                ShutdownPhase::CommitFlightRecorderSqlite,
                ShutdownPhase::CleanExit,
            ]
        );
    }
}
