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
pub mod compute;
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
pub use compute::*;
pub use entry::{EntryMode, LiveSafetyConfig, ReplayTimingMode, SafetyConfigError};
pub use exec_types::{FeeRecipientSpec, ProbeProtocol};
pub use feeds::{
    BlockEvent, BlockFeed, BlockFeedSource, BlockHeaderSummary, BoxFuture, OpportunitySource,
    OpportunityTask, OrderflowBackpressure, OrderflowEvent, OrderflowFeed, OrderflowPayload,
    OrderflowStreamKind, PublicMempoolTxPayload, SimulatedCallPayload,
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
    BlockSnapshot, BlockSnapshotStore, EdgeQuoteEntry, QuoteOverlay, ShardedQuoteIter,
    ShardedQuoteMap, StaticEdgeRecord, StaticTopology, TokenMarkRate, QUOTE_SHARD_COUNT,
};
pub use state_stream::{
    format_logical_replacement_uuid, ColdCompileEvent, CommitBlockStateRequest,
    CommitBlockStateResult, FlightRecorderWriteOwner, ForceRefreshSnapshot, FrameR2QuoteEntry,
    FrameStageTimingsMs, HotInternalAccountOverrideWire, HotPipelineFlightStageKind,
    InvalidateExecutionContextRequest, InvalidateExecutionContextResult, JournalRunIdentity,
    NoopEventSink, ObservedAddressRecord, ObservedAddressRole, PriorBlockSelfHealSummary,
    ProfitOrRfqHandoffEvent, PropAmmR2ProbeSpec, QuoteDependencyCheckRequest,
    QuoteDependencyCheckResult, QuoteVersionSyncSink, QuoteVersionSyncSnapshot,
    R2ProbeRegistrationAudit, RecordSubmittedSnapshotRequest,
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
    BlockTimingRecord, CanonicalOrderflowPayloadRecord, CausalStageTelemetry,
    CutoverSegmentTelemetry, ProfitabilityFourDimCounts, ProfitabilityFourDimSummary,
    RunDirContract, ShutdownPhase, SqlTraceEventRow, TelemetryAndJournal,
    CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION, HARNESS_OWNED_ARTIFACTS,
    SEARCHER_COMPANION_ARTIFACTS, SEARCHER_OWNED_ARTIFACTS,
};
pub use wave_sink::{
    RevokeOrReplaceOutcome, RevokeOrReplaceRequest, SignedWavePayload, SubmissionChannelKind,
    SubmissionContext, WaveCandidate, WaveChannelKind, WaveDisposition, WaveDispositionKind,
    WaveSink,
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
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".into(),
                protocol_action: None,
                edge_kind: "swap".into(),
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

    #[test]
    fn d8_token_mark_rate_conversions_and_validation() {
        let one = TokenMarkRate::one();
        assert!(one.is_valid());
        assert_eq!(one.as_u256_pair(), Some((U256::from(1u64), U256::from(1u64))));

        assert!(TokenMarkRate::from_u128(0, 10).is_none());
        assert!(TokenMarkRate::from_u128(10, 0).is_none());
        assert!(TokenMarkRate::from_u256(U256::ZERO, U256::from(1u64)).is_none());
        assert!(TokenMarkRate::from_u256(U256::from(1u64), U256::ZERO).is_none());

        let r = TokenMarkRate::from_u256(U256::from(300u64), U256::from(700u64))
            .expect("valid ratio");
        assert!(r.is_valid());
        assert_eq!(
            r.as_u256_pair(),
            Some((U256::from(300u64), U256::from(700u64)))
        );

        // Exceeds 256 bits -> `as_u256_pair` safely returns None.
        let huge = TokenMarkRate {
            num: num_bigint::BigUint::from(1u32) << 256,
            den: num_bigint::BigUint::from(1u32),
        };
        assert!(huge.is_valid());
        assert_eq!(huge.as_u256_pair(), None);
    }

    #[test]
    fn p0_01_sharded_quote_map_copy_on_write_and_delta_semantics() {
        use std::collections::{BTreeMap, BTreeSet};

        let mut base_map = BTreeMap::new();
        for i in 0..500u64 {
            base_map.insert(
                format!("edge-{i:04}"),
                EdgeQuoteEntry {
                    amount_in_raw: U256::from(1_000u64),
                    amount_out_raw: U256::from(1_000u64 + i),
                },
            );
        }
        let s0 = ShardedQuoteMap::from_btree_map(&base_map);
        assert_eq!(s0.len(), 500);
        assert!(!s0.is_empty());
        assert_eq!(s0.to_btree_map(), base_map);

        // Apply delta touching 2 edges (1 removed, 1 updated, 1 added, 1 removed+re-upserted).
        let mut upserts = BTreeMap::new();
        upserts.insert(
            "edge-0001".to_string(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000u64),
                amount_out_raw: U256::from(9_999u64),
            },
        );
        upserts.insert(
            "edge-new".to_string(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(2_000u64),
                amount_out_raw: U256::from(2_500u64),
            },
        );
        // edge-0002 is in BOTH removals and upserts -> upserts wins (recovered edge restored).
        upserts.insert(
            "edge-0002".to_string(),
            EdgeQuoteEntry {
                amount_in_raw: U256::from(1_000u64),
                amount_out_raw: U256::from(7_777u64),
            },
        );
        let mut removals = BTreeSet::new();
        removals.insert("edge-0000".to_string());
        removals.insert("edge-0002".to_string());
        removals.insert("edge-does-not-exist".to_string());

        let s1 = s0.apply_delta(&upserts, &removals);
        assert_eq!(s1.len(), 500); // -1 removed (edge-0000) +1 added (edge-new)
        assert!(!s1.contains_key("edge-0000"));
        assert_eq!(s1.get("edge-0001").map(|q| q.amount_out_raw), Some(U256::from(9_999u64)));
        assert_eq!(s1.get("edge-0002").map(|q| q.amount_out_raw), Some(U256::from(7_777u64)));
        assert_eq!(s1.get("edge-new").map(|q| q.amount_out_raw), Some(U256::from(2_500u64)));

        // Untouched shards MUST preserve Arc::ptr_eq (at least 252 / 256 shared!).
        let shared = s0.shared_shard_count(&s1);
        assert!(
            shared >= QUOTE_SHARD_COUNT - 4,
            "expected >= {} shared shards, got {shared}",
            QUOTE_SHARD_COUNT - 4
        );
        assert_ne!(s0, s1);

        // No-op delta preserves all 256 shards via Arc::ptr_eq and equals fast-path.
        let s1_noop = s1.apply_delta(&BTreeMap::new(), &BTreeSet::from(["missing".to_string()]));
        assert_eq!(s1.shared_shard_count(&s1_noop), QUOTE_SHARD_COUNT);
        assert_eq!(s1, s1_noop);

        // Round-trip via keys() and to_btree_map().
        assert_eq!(s1.keys().count(), s1.len());
        assert_eq!(s1.to_btree_map().len(), s1.len());
    }

    #[test]
    fn p0_02_static_edge_record_serde_defaults_and_d2_opportunity_task() {
        let json = r#"{
            "edgeId": "e1",
            "poolAddress": "0x1111111111111111111111111111111111111111",
            "instanceKey": "inst-1",
            "tokenIn": "0x2222222222222222222222222222222222222222",
            "tokenOut": "0x3333333333333333333333333333333333333333",
            "stateResourceKey": "pool:0x11",
            "conflictResources": ["pool:0x11"],
            "isStandby": false
        }"#;
        let rec: StaticEdgeRecord = serde_json::from_str(json).expect("deserialize legacy json");
        assert!(!rec.is_protocol);
        assert!(rec.conversion, "conversion must default to true");
        assert!(!rec.leaves_standing_position);
        assert!(rec.slot_kind.is_empty());
        assert_eq!(rec.protocol_action, None);
        assert!(rec.edge_kind.is_empty());

        assert_eq!(
            OpportunitySource::BlockScan.hot_pool_tier(),
            HotPoolTier::HighPriority
        );
        assert_eq!(
            OpportunitySource::from(OrderflowStreamKind::StateStream).hot_pool_tier(),
            HotPoolTier::HighPriority
        );
        assert_eq!(
            OpportunitySource::from(OrderflowStreamKind::MevShare).hot_pool_tier(),
            HotPoolTier::HighPriority
        );
        assert_eq!(
            OpportunitySource::from(OrderflowStreamKind::Servo).hot_pool_tier(),
            HotPoolTier::HighPriority
        );
        assert_eq!(
            OpportunitySource::from(OrderflowStreamKind::PublicMempool).hot_pool_tier(),
            HotPoolTier::BestEffortMempool
        );
        assert_eq!(
            OpportunitySource::from(OrderflowStreamKind::MevBlocker).hot_pool_tier(),
            HotPoolTier::BestEffortMempool
        );
        assert_eq!(
            OpportunitySource::from(OrderflowStreamKind::Claim).hot_pool_tier(),
            HotPoolTier::BestEffortMempool
        );
    }

    #[test]
    fn astra_p0_07_p0_09_p0_14_additive_contracts_roundtrip() {
        let sim = SimulatedCallPayload {
            tx_hash: B256::repeat_byte(0x11),
            from: Address::repeat_byte(0xaa),
            to: Some(Address::repeat_byte(0xbb)),
            data: alloy_primitives::Bytes::from_static(&[0xde, 0xad, 0xbe, 0xef]),
            value: U256::from(42u64),
            gas_limit: 21_000,
            max_fee_per_gas_wei: 10_000_000_000,
            nonce: 3,
            target_block: Some(12345),
        };
        let sim_payload = PublicMempoolTxPayload::SimulatedCall(sim.clone());
        assert!(!sim_payload.is_signed_raw_tx());
        assert!(sim_payload.clone().into_signed_orderflow_payload().is_none());

        let raw_payload = PublicMempoolTxPayload::RawTx {
            tx_hash: B256::repeat_byte(0x22),
            from: Address::repeat_byte(0xaa),
            to: Some(Address::repeat_byte(0xbb)),
            raw_tx: alloy_primitives::Bytes::from_static(&[0x02, 0xf8, 0x01]),
        };
        assert!(raw_payload.is_signed_raw_tx());
        assert!(matches!(
            raw_payload.into_signed_orderflow_payload(),
            Some(OrderflowPayload::PublicMempool { .. })
        ));

        let ctx = SubmissionContext {
            victim_raw_txs: vec![alloy_primitives::Bytes::from_static(&[0x02, 0xf8])],
            victim_tx_hashes: vec![B256::repeat_byte(0x33)],
            target_channels: vec![
                SubmissionChannelKind::BuilderBundle,
                SubmissionChannelKind::MevShare,
            ],
            requires_victim_context: true,
        };
        let ctx_json = serde_json::to_string(&ctx).expect("serialize SubmissionContext");
        let ctx_back: SubmissionContext =
            serde_json::from_str(&ctx_json).expect("deserialize SubmissionContext");
        assert_eq!(ctx_back, ctx);

        let qv = QuoteVersionSyncSnapshot {
            venue_versions: std::collections::BTreeMap::from([("v1".into(), 2)]),
            shared_state_versions: std::collections::BTreeMap::new(),
            withdrawn_venues: vec!["v0".into()],
            active_venue_count: 1,
        };
        assert_eq!(qv.active_venue_count, 1);

        // G-03: CanonicalOrderflowPayloadRecord roundtrip (camelCase + snake_case aliases)
        let canonical = CanonicalOrderflowPayloadRecord {
            schema_version: CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION,
            stream_source: "public-mempool".into(),
            head_block: 26_708_900,
            target_block: Some(26_708_901),
            observed_at_ms: 1_798_800_000_001,
            tx_hash: Some(format!("{:#x}", B256::repeat_byte(0x11))),
            raw_tx_hex: None,
            raw_json: None,
            simulated_call: Some(sim.clone()),
            mev_share_hint_json: None,
        };
        assert!(canonical.has_meaningful_payload());
        let json = serde_json::to_string(&canonical).expect("serialize canonical payload record");
        let back: CanonicalOrderflowPayloadRecord =
            serde_json::from_str(&json).expect("deserialize canonical payload record");
        assert_eq!(back, canonical);

        let snake_json = r#"{
            "schema_version": 1,
            "stream_source": "mev-blocker",
            "head_block": 26708900,
            "target_block": 26708901,
            "observed_at_ms": 1798800000002,
            "tx_hash": "0x2222222222222222222222222222222222222222222222222222222222222222",
            "raw_json": "{\"gas\":\"0x30d40\"}"
        }"#;
        let from_snake: CanonicalOrderflowPayloadRecord =
            serde_json::from_str(snake_json).expect("deserialize snake_case canonical record");
        assert_eq!(from_snake.schema_version, 1);
        assert_eq!(from_snake.stream_source, "mev-blocker");
        assert_eq!(from_snake.observed_at_ms, 1_798_800_000_002);
        assert_eq!(from_snake.raw_json.as_deref(), Some(r#"{"gas":"0x30d40"}"#));
    }
}
