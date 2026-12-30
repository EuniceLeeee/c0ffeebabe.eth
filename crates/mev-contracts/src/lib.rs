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

pub mod checkpoint_audit;
pub mod clock;
pub mod compute;
pub mod entry;
pub mod exec_types;
pub mod feeds;
pub mod hot_pool;
pub mod input_journal;
pub mod recording_facts;
pub mod snapshot;
pub mod state_stream;
pub mod stream_snapshot;
pub mod telemetry;
pub mod wave_sink;
pub mod whale_grid;

pub use checkpoint_audit::{
    CheckpointAuditEmitter, CheckpointEmitCallback, CheckpointKind, CheckpointRecordV1,
    CheckpointRunMode, CheckpointSource, ALL_CHECKPOINT_KINDS, ALL_CHECKPOINT_SOURCES,
    CHECKPOINTS_JSONL_FILENAME, CHECKPOINT_AUDIT_SCHEMA_VERSION,
};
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
    OrderflowStreamKind, PublicMempoolTxPayload, SimulatedCallPayload, SourceExecutionProfile,
    SourceExecutionProfileTable, ALL_OPPORTUNITY_SOURCES,
};
pub use hot_pool::{HotPoolAdmissionConfig, HotPoolRejected, HotPoolTier};
pub use input_journal::{
    scrub_state_stream_ws_url, AsyncInputJournalWriter, InputJournalFirstBlock,
    InputJournalHeader, InputJournalMetadataPeek, InputJournalReader, InputJournalRecord,
    InputJournalRecordKind, InputJournalSource, InputJournalWriterConfig,
    InputJournalWriterStats, ScrubbedStateStreamEndpointConfig, DEFAULT_INPUT_JOURNAL_CHANNEL_CAP,
    DEFAULT_INPUT_JOURNAL_FLUSH_INTERVAL, DEFAULT_INPUT_JOURNAL_FRAME_RECORDS,
    DEFAULT_INPUT_JOURNAL_ZSTD_LEVEL, INPUT_JOURNAL_FORMAT_VERSION, INPUT_JOURNAL_MAGIC,
    MAX_INPUT_JOURNAL_HEADER_BYTES, MAX_INPUT_JOURNAL_RECORD_BYTES,
};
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
    format_logical_replacement_uuid, format_logical_replacement_uuid_for_maker_slot,
    format_logical_replacement_uuid_for_scale_down, ColdCompileEvent, CommitBlockStateRequest,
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
    CANONICAL_ORDERFLOW_PAYLOAD_SCHEMA_VERSION, HARNESS_OWNED_ARTIFACTS, INPUT_JOURNAL_FILENAME,
    SEARCHER_COMPANION_ARTIFACTS, SEARCHER_OWNED_ARTIFACTS,
};
pub use wave_sink::{
    plan_overlay_dispatch, MevBlockerAbCircuitBreaker, MevBlockerAbTelemetrySnapshot,
    OverlayDispatchPolicy, PlannedOverlayDispatch, RevokeOrReplaceOutcome,
    RevokeOrReplaceRequest, SignedWavePayload, SubmissionChannelKind, SubmissionContext,
    WaveCandidate, WaveChannelKind, WaveDisposition, WaveDispositionKind, WaveSink,
    DEFAULT_MEV_BLOCKER_MIN_BOOST_BPS,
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
    fn stage654_run_dir_contract_lists_nine_owned_families_and_ordered_shutdown() {
        let contract = RunDirContract::from_run_dir("/tmp/test-run");
        assert_eq!(contract.owned_artifact_paths().len(), 9);
        assert_eq!(
            contract.input_journal,
            std::path::PathBuf::from("/tmp/test-run").join(INPUT_JOURNAL_FILENAME)
        );
        assert!(SEARCHER_OWNED_ARTIFACTS.contains(&INPUT_JOURNAL_FILENAME));
        assert!(RunDirContract::is_harness_owned("health.json"));
        assert!(RunDirContract::is_harness_owned("dryrun-summary.json"));
        assert!(!RunDirContract::is_harness_owned("live.log"));
        assert!(!RunDirContract::is_harness_owned(INPUT_JOURNAL_FILENAME));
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
    fn cut1_virtual_clock_set_unix_ms_advance_to_ms_and_rebased_clock() {
        let vclock = VirtualClock::new(1_767_000_000_000);
        assert_eq!(vclock.now_unix_ms(), 1_767_000_000_000);
        vclock.set_unix_ms(1_767_000_100_000);
        assert_eq!(vclock.now_unix_ms(), 1_767_000_100_000);
        // advance_to_ms is monotonic: smaller target does not move backward.
        assert_eq!(vclock.advance_to_ms(1_767_000_050_000), 1_767_000_100_000);
        assert_eq!(vclock.now_unix_ms(), 1_767_000_100_000);
        // larger target advances cleanly.
        assert_eq!(vclock.advance_to_ms(1_767_000_250_000), 1_767_000_250_000);
        assert_eq!(vclock.now_unix_ms(), 1_767_000_250_000);
        assert_eq!(vclock.advance_ms(500), 1_767_000_250_500);

        // RebasedWall1xClock accepts any arbitrary journal-derived start wall_ms.
        let rclock = RebasedWall1xClock::with_default_clamp(1_767_123_456_789);
        assert!(rclock.now_unix_ms() >= 1_767_123_456_789);
        rclock.rebase_now(1_700_000_000_000);
        let after = rclock.now_unix_ms();
        assert!((1_700_000_000_000..1_700_000_010_000).contains(&after));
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
            overlay_builder_stream: None,
            ofa_fanout_authorized: false,
            chunk_count: None,
            scale_down_bps: None,
        };
        let ctx_json = serde_json::to_string(&ctx).expect("serialize SubmissionContext");
        assert!(
            !ctx_json.contains("overlayBuilderStream"),
            "None overlay_builder_stream should be omitted via skip_serializing_if"
        );
        assert!(
            !ctx_json.contains("chunkCount") && !ctx_json.contains("scaleDownBps"),
            "None chunk_count/scale_down_bps should be omitted via skip_serializing_if"
        );
        let ctx_back: SubmissionContext =
            serde_json::from_str(&ctx_json).expect("deserialize SubmissionContext");
        assert_eq!(ctx_back, ctx);

        let mut overlay_ctx = ctx.clone();
        overlay_ctx.overlay_builder_stream = Some("titan-eu".to_string());
        let overlay_json =
            serde_json::to_string(&overlay_ctx).expect("serialize overlay SubmissionContext");
        assert!(overlay_json.contains("\"overlayBuilderStream\":\"titan-eu\""));
        let overlay_back: SubmissionContext =
            serde_json::from_str(&overlay_json).expect("deserialize overlay SubmissionContext");
        assert_eq!(overlay_back, overlay_ctx);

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

    #[test]
    fn c13_source_execution_profile_defaults_and_env_overrides() {
        use std::collections::BTreeMap;

        assert_eq!(ALL_OPPORTUNITY_SOURCES.len(), 7);
        assert_eq!(OpportunitySource::StateStream.env_prefix(), "STATE_STREAM");
        assert_eq!(OpportunitySource::MevShare.env_prefix(), "MEV_SHARE");
        assert_eq!(OpportunitySource::Servo.env_prefix(), "SERVO");
        assert_eq!(OpportunitySource::MevBlocker.env_prefix(), "MEV_BLOCKER");
        assert_eq!(
            OpportunitySource::PublicMempool.env_prefix(),
            "PUBLIC_MEMPOOL"
        );
        assert_eq!(OpportunitySource::Claim.env_prefix(), "CLAIM");
        assert_eq!(OpportunitySource::BlockScan.env_prefix(), "BLOCK_SCAN");

        let table = SourceExecutionProfileTable::default();
        assert_eq!(table.profiles().len(), 7);

        // Verify exact canonical defaults for all 7 OpportunitySource variants.
        assert_eq!(
            table.profile_for(OpportunitySource::StateStream),
            SourceExecutionProfile {
                max_hops: 3,
                eval_budget_ms: 280,
                r2_budget_ms: 80,
                enum_budget_ms: 60,
                r3a_budget_ms: 120,
                queue_deadline_ms: 0,
            }
        );
        for src in [
            OpportunitySource::MevShare,
            OpportunitySource::Servo,
            OpportunitySource::MevBlocker,
        ] {
            assert_eq!(
                table.profile_for(src),
                SourceExecutionProfile {
                    max_hops: 6,
                    eval_budget_ms: 400,
                    r2_budget_ms: 120,
                    enum_budget_ms: 150,
                    r3a_budget_ms: 150,
                    queue_deadline_ms: 400,
                }
            );
        }
        for src in [OpportunitySource::PublicMempool, OpportunitySource::Claim] {
            assert_eq!(
                table.profile_for(src),
                SourceExecutionProfile {
                    max_hops: 6,
                    eval_budget_ms: 600,
                    r2_budget_ms: 150,
                    enum_budget_ms: 200,
                    r3a_budget_ms: 250,
                    queue_deadline_ms: 500,
                }
            );
        }
        assert_eq!(
            table.profile_for(OpportunitySource::BlockScan),
            SourceExecutionProfile {
                max_hops: 6,
                eval_budget_ms: 3000,
                r2_budget_ms: 0,
                enum_budget_ms: 1500,
                r3a_budget_ms: 1500,
                queue_deadline_ms: 0,
            }
        );

        // `with_uniform_max_hops` updates all 7 sources while preserving budgets.
        let uniform = table.clone().with_uniform_max_hops(4);
        for src in ALL_OPPORTUNITY_SOURCES {
            assert_eq!(uniform.profile_for(src).max_hops, 4);
            assert_eq!(
                uniform.profile_for(src).eval_budget_ms,
                table.profile_for(src).eval_budget_ms
            );
        }

        // `set_profile` updates only the target source.
        let mut custom = table.clone();
        let custom_claim = SourceExecutionProfile {
            max_hops: 5,
            eval_budget_ms: 700,
            r2_budget_ms: 0,
            enum_budget_ms: 300,
            r3a_budget_ms: 400,
            queue_deadline_ms: 0,
        };
        custom.set_profile(OpportunitySource::Claim, custom_claim);
        assert_eq!(custom.profile_for(OpportunitySource::Claim), custom_claim);
        assert_eq!(
            custom.profile_for(OpportunitySource::StateStream),
            table.profile_for(OpportunitySource::StateStream)
        );

        // Valid env overrides across all 6 keys & multiple sources (0 allowed for R2 & queue_deadline).
        let mut env_table = SourceExecutionProfileTable::default();
        let env = BTreeMap::from([
            ("SEARCHER_STATE_STREAM_MAX_HOPS".to_string(), "2".to_string()),
            (
                "SEARCHER_STATE_STREAM_EVAL_BUDGET_MS".to_string(),
                "320".to_string(),
            ),
            (
                "SEARCHER_STATE_STREAM_R2_BUDGET_MS".to_string(),
                "0".to_string(),
            ),
            (
                "SEARCHER_STATE_STREAM_ENUM_BUDGET_MS".to_string(),
                "90".to_string(),
            ),
            (
                "SEARCHER_STATE_STREAM_R3A_BUDGET_MS".to_string(),
                "160".to_string(),
            ),
            (
                "SEARCHER_STATE_STREAM_QUEUE_DEADLINE_MS".to_string(),
                "150".to_string(),
            ),
            (
                "SEARCHER_MEV_SHARE_QUEUE_DEADLINE_MS".to_string(),
                "0".to_string(),
            ),
            (
                "SEARCHER_BLOCK_SCAN_MAX_HOPS".to_string(),
                "6".to_string(),
            ),
            (
                "SEARCHER_UNRELATED_ENV".to_string(),
                "ignored".to_string(),
            ),
        ]);
        env_table
            .apply_env_overrides(&env)
            .expect("valid env overrides must succeed");
        assert_eq!(
            env_table.profile_for(OpportunitySource::StateStream),
            SourceExecutionProfile {
                max_hops: 2,
                eval_budget_ms: 320,
                r2_budget_ms: 0,
                enum_budget_ms: 90,
                r3a_budget_ms: 160,
                queue_deadline_ms: 150,
            }
        );
        assert_eq!(
            env_table
                .profile_for(OpportunitySource::MevShare)
                .queue_deadline_ms,
            0
        );
        assert_eq!(
            env_table.profile_for(OpportunitySource::BlockScan).max_hops,
            6
        );

        // Serde camelCase roundtrip.
        let json = serde_json::to_string(&env_table).expect("serialize profile table");
        assert!(json.contains("\"maxHops\""));
        assert!(json.contains("\"evalBudgetMs\""));
        assert!(json.contains("\"r2BudgetMs\""));
        assert!(json.contains("\"enumBudgetMs\""));
        assert!(json.contains("\"r3aBudgetMs\""));
        assert!(json.contains("\"queueDeadlineMs\""));
        let decoded: SourceExecutionProfileTable =
            serde_json::from_str(&json).expect("deserialize profile table");
        assert_eq!(decoded, env_table);

        // Strict validation failures MUST error and leave the table untouched (atomic rollback).
        let snapshot_before = env_table.clone();
        let invalid_cases = [
            ("SEARCHER_STATE_STREAM_MAX_HOPS", "1"),
            ("SEARCHER_STATE_STREAM_MAX_HOPS", "7"),
            ("SEARCHER_MEV_BLOCKER_EVAL_BUDGET_MS", "0"),
            ("SEARCHER_SERVO_ENUM_BUDGET_MS", "0"),
            ("SEARCHER_PUBLIC_MEMPOOL_R3A_BUDGET_MS", "0"),
            ("SEARCHER_CLAIM_MAX_HOPS", "not-a-num"),
            ("SEARCHER_BLOCK_SCAN_R2_BUDGET_MS", ""),
        ];
        for (bad_key, bad_val) in invalid_cases {
            let bad_env = BTreeMap::from([
                // Include a valid override alongside the bad one to verify atomicity.
                ("SEARCHER_SERVO_MAX_HOPS".to_string(), "3".to_string()),
                (bad_key.to_string(), bad_val.to_string()),
            ]);
            let err = env_table
                .apply_env_overrides(&bad_env)
                .expect_err("invalid override must fail closed");
            assert!(
                err.contains(bad_key),
                "error {err:?} should mention offending key {bad_key}"
            );
            assert_eq!(
                env_table, snapshot_before,
                "failed apply_env_overrides must not partially mutate table"
            );
        }
    }

    #[test]
    fn c13_quote_overlay_edge_gas_used_cow() {
        use std::collections::{BTreeMap, BTreeSet};

        let q = |out: u64| EdgeQuoteEntry {
            amount_in_raw: U256::from(1_000u64),
            amount_out_raw: U256::from(out),
        };

        // Two maps with identical quotes and empty gas shards compare equal.
        let base_map = BTreeMap::from([
            ("edge-a".to_string(), q(1_010)),
            ("edge-b".to_string(), q(1_020)),
            ("edge-c".to_string(), q(1_030)),
        ]);
        let m0 = ShardedQuoteMap::from_btree_map(&base_map);
        let mut m0_manual = ShardedQuoteMap::new();
        for (k, &v) in &base_map {
            m0_manual.insert(k.clone(), v);
        }
        assert_eq!(m0.gas_len(), 0);
        assert_eq!(m0.gas_used("edge-a"), None);
        assert_eq!(m0, m0_manual);

        // CoW clone + set_gas_used(0) on absent edge is a zero-clone no-op.
        let mut m1 = m0.clone();
        m1.set_gas_used("edge-a".into(), 0);
        assert_eq!(m1.gas_len(), 0);
        assert_eq!(m0.shared_gas_shard_count(&m1), QUOTE_SHARD_COUNT);
        assert_eq!(m0, m1);

        // Setting positive gas clones ONLY the single touched gas shard and leaves quote shards 100% shared.
        m1.set_gas_used("edge-a".into(), 82_500);
        assert_eq!(m1.gas_len(), 1);
        assert_eq!(m1.gas_used("edge-a"), Some(82_500));
        assert_eq!(m0.gas_used("edge-a"), None);
        assert_eq!(m0.shared_shard_count(&m1), QUOTE_SHARD_COUNT);
        assert_eq!(m0.shared_gas_shard_count(&m1), QUOTE_SHARD_COUNT - 1);
        assert_ne!(m0, m1);

        // Setting identical gas value again on a clone is a zero-clone no-op.
        let mut m1_same = m1.clone();
        m1_same.set_gas_used("edge-a".into(), 82_500);
        assert_eq!(m1.shared_gas_shard_count(&m1_same), QUOTE_SHARD_COUNT);
        assert_eq!(m1, m1_same);

        // insert_with_gas stores positive gas; gas_used == 0 clears prior gas while updating quote.
        m1.insert_with_gas("edge-d".into(), q(1_040), 210_000);
        assert_eq!(m1.get("edge-d"), Some(&q(1_040)));
        assert_eq!(m1.gas_used("edge-d"), Some(210_000));
        assert_eq!(m1.gas_len(), 2);

        m1.insert_with_gas("edge-d".into(), q(1_045), 0);
        assert_eq!(m1.get("edge-d"), Some(&q(1_045)));
        assert_eq!(m1.gas_used("edge-d"), None);
        assert_eq!(m1.gas_len(), 1);

        // apply_gas_updates: removals run before upserts; untouched gas shards preserve Arc::ptr_eq.
        let mut m2 = m1.clone();
        m2.apply_gas_updates(
            [
                ("edge-b".to_string(), 95_000),
                ("edge-c".to_string(), 140_000),
                ("edge-a".to_string(), 0), // clears edge-a gas
            ],
            ["edge-b".to_string(), "edge-missing".to_string()],
        );
        assert_eq!(m2.gas_used("edge-a"), None);
        assert_eq!(m2.gas_used("edge-b"), Some(95_000)); // upsert wins over removal
        assert_eq!(m2.gas_used("edge-c"), Some(140_000));
        assert_eq!(m2.gas_len(), 2);
        assert!(m1.shared_gas_shard_count(&m2) >= QUOTE_SHARD_COUNT - 3);
        // m1 remains unmodified (CoW isolation).
        assert_eq!(m1.gas_used("edge-a"), Some(82_500));
        assert_eq!(m1.gas_used("edge-b"), None);

        // remove_gas_used removes only gas, keeping quote intact.
        assert_eq!(m2.remove_gas_used("edge-c"), Some(140_000));
        assert_eq!(m2.remove_gas_used("edge-c"), None);
        assert!(m2.contains_key("edge-c"));
        assert_eq!(m2.gas_len(), 1);

        // remove(edge_id) removes BOTH quote and gas entry.
        assert_eq!(m2.remove("edge-b"), Some(q(1_020)));
        assert!(!m2.contains_key("edge-b"));
        assert_eq!(m2.gas_used("edge-b"), None);
        assert_eq!(m2.gas_len(), 0);

        // apply_delta removes stale gas on removed edges, preserves gas on untouched/restored edges.
        let mut m3 = m0.clone();
        m3.set_gas_used("edge-a".into(), 80_000);
        m3.set_gas_used("edge-b".into(), 90_000);
        m3.set_gas_used("edge-c".into(), 100_000);
        let upserts = BTreeMap::from([("edge-b".to_string(), q(2_020))]);
        let removals = BTreeSet::from(["edge-a".to_string(), "edge-b".to_string()]);
        let m4 = m3.apply_delta(&upserts, &removals);
        assert!(!m4.contains_key("edge-a"));
        assert_eq!(m4.gas_used("edge-a"), None);
        assert_eq!(m4.get("edge-b"), Some(&q(2_020)));
        assert_eq!(m4.gas_used("edge-b"), Some(90_000)); // restored in upserts -> gas kept
        assert_eq!(m4.gas_used("edge-c"), Some(100_000));
        assert_eq!(m4.gas_len(), 2);
        assert_eq!(m3.shared_gas_shard_count(&m4), QUOTE_SHARD_COUNT - 1);

        // QuoteOverlay::edge_gas_used delegates to ShardedQuoteMap::gas_used.
        let overlay = QuoteOverlay {
            block_number: 26_800_000,
            block_hash: B256::repeat_byte(0x42),
            quotes: m4,
            ..QuoteOverlay::default()
        };
        assert_eq!(overlay.edge_gas_used("edge-a"), None);
        assert_eq!(overlay.edge_gas_used("edge-b"), Some(90_000));
        assert_eq!(overlay.edge_gas_used("edge-c"), Some(100_000));

        // C13-1 CausalStageTelemetry serde backward & forward compatibility for 0x16 packing fields.
        let legacy: CausalStageTelemetry =
            serde_json::from_str(r#"{"enumMaxHopDone":3,"r3aEntered":true}"#)
                .expect("legacy CausalStageTelemetry JSON must deserialize");
        assert_eq!(legacy.packed_cycles, 0);
        assert_eq!(legacy.winner_kind, None);
        let legacy_json = serde_json::to_string(&legacy).expect("serialize default winner_kind");
        assert!(!legacy_json.contains("winnerKind"));

        let packed = CausalStageTelemetry {
            packed_cycles: 3,
            winner_kind: Some("packed_0x16".to_string()),
            ..CausalStageTelemetry::default()
        };
        let packed_json = serde_json::to_string(&packed).expect("serialize packed telemetry");
        assert!(packed_json.contains("\"packedCycles\":3"));
        assert!(packed_json.contains("\"winnerKind\":\"packed_0x16\""));
        let packed_back: CausalStageTelemetry =
            serde_json::from_str(&packed_json).expect("deserialize packed telemetry");
        assert_eq!(packed_back, packed);
    }

    #[test]
    fn wave2_plan_overlay_dispatch_capability_table_and_breaker() {
        let raw = alloy_primitives::Bytes::from_static(&[0x02, 0xf8, 0x05]);
        let hash = B256::repeat_byte(0x42);
        let default_policy = OverlayDispatchPolicy::default();
        assert!(!default_policy.allow_ofa_fanout_for_mev_blocker);
        assert_eq!(
            default_policy.mev_blocker_min_boost_bps,
            DEFAULT_MEV_BLOCKER_MIN_BOOST_BPS
        );

        // 1. PublicMempool (BuilderBundle + signed raw): Pass A -> None, Pass B -> 0 bps, unauth.
        let pm = SubmissionContext {
            victim_raw_txs: vec![raw.clone()],
            victim_tx_hashes: vec![hash],
            target_channels: vec![WaveChannelKind::BuilderBundle],
            requires_victim_context: true,
            ..SubmissionContext::default()
        };
        let pa = plan_overlay_dispatch(&pm, None, &default_policy, false).expect("pm pass A");
        assert_eq!(pa.sub_ctx.overlay_builder_stream, None);
        assert!(!pa.sub_ctx.ofa_fanout_authorized);
        assert_eq!(pa.min_boost_bps, 0);

        let pb = plan_overlay_dispatch(&pm, Some("titan-eu"), &default_policy, false)
            .expect("pm pass B");
        assert_eq!(pb.sub_ctx.overlay_builder_stream.as_deref(), Some("titan-eu"));
        assert!(!pb.sub_ctx.ofa_fanout_authorized);
        assert_eq!(pb.min_boost_bps, 0);
        assert!(!pb.audit_ofa_fanout_leak);

        // 2. MEV-Share (hashes): Pass B allowed with 0 bps (native privacy.builders targeting).
        let ms = SubmissionContext {
            victim_tx_hashes: vec![hash],
            target_channels: vec![WaveChannelKind::MevShare],
            requires_victim_context: true,
            ..SubmissionContext::default()
        };
        let ms_b = plan_overlay_dispatch(&ms, Some("titan-eu"), &default_policy, false)
            .expect("mev-share pass B");
        assert_eq!(
            ms_b.sub_ctx.overlay_builder_stream.as_deref(),
            Some("titan-eu")
        );
        assert!(!ms_b.sub_ctx.ofa_fanout_authorized);
        assert_eq!(ms_b.min_boost_bps, 0);
        assert!(!ms_b.audit_ofa_fanout_leak);

        // 3. MEV-Blocker: default OFF -> None; explicit ON -> authorized + 2000 bps + audit;
        //    breaker tripped -> None.
        let mb = SubmissionContext {
            victim_tx_hashes: vec![hash],
            target_channels: vec![WaveChannelKind::MevBlocker],
            requires_victim_context: true,
            ..SubmissionContext::default()
        };
        assert!(plan_overlay_dispatch(&mb, Some("titan-eu"), &default_policy, false).is_none());

        let opt_in = OverlayDispatchPolicy {
            allow_ofa_fanout_for_mev_blocker: true,
            mev_blocker_min_boost_bps: 2_000,
        };
        let mb_b =
            plan_overlay_dispatch(&mb, Some("titan-eu"), &opt_in, false).expect("mb opt-in");
        assert_eq!(
            mb_b.sub_ctx.overlay_builder_stream.as_deref(),
            Some("titan-eu")
        );
        assert!(mb_b.sub_ctx.ofa_fanout_authorized);
        assert_eq!(mb_b.min_boost_bps, 2_000);
        assert!(mb_b.audit_ofa_fanout_leak);
        assert!(plan_overlay_dispatch(&mb, Some("titan-eu"), &opt_in, true).is_none());

        // 4. SERVO: ALWAYS None for Pass B even when MEV-Blocker opt-in is enabled.
        let sv = SubmissionContext {
            victim_tx_hashes: vec![hash],
            target_channels: vec![WaveChannelKind::Servo],
            requires_victim_context: true,
            ..SubmissionContext::default()
        };
        assert!(plan_overlay_dispatch(&sv, Some("titan-eu"), &opt_in, false).is_none());

        // 5. Circuit breaker: healthy A-only 50% (5/10), paired drops to 10% (1/10) -> trips!
        let brk = MevBlockerAbCircuitBreaker::new(10, 10);
        for i in 0..10 {
            assert!(!brk.record_non_target_builder_outcome(false, i < 5));
        }
        for i in 0..9 {
            assert!(!brk.record_non_target_builder_outcome(true, i == 0));
        }
        assert!(brk.record_non_target_builder_outcome(true, false));
        assert!(brk.is_tripped());
        let snap = brk.snapshot();
        assert_eq!(snap.a_only_landed, 5);
        assert_eq!(snap.ab_paired_a_landed, 1);
        assert!(snap.tripped);
        brk.reset();
        assert!(!brk.is_tripped());
    }

    #[test]
    fn c14_1_format_logical_replacement_uuid_for_maker_slot_contract() {
        let tb = 26_736_284u64;
        // maker_slot == 0 MUST match legacy `format_logical_replacement_uuid` byte-for-byte.
        assert_eq!(
            format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 0, 0),
            format_logical_replacement_uuid("titan-eu", tb, 0)
        );
        assert_eq!(
            format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 0, 0),
            "state-stream:titan-eu:26736284"
        );
        assert_eq!(
            format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 2, 0),
            format_logical_replacement_uuid("titan-eu", tb, 2)
        );
        assert_eq!(
            format_logical_replacement_uuid_for_maker_slot("Titan-EU", tb, 1, 0),
            format_logical_replacement_uuid("Titan-EU", tb, 1)
        );

        // maker_slot >= 1 produces deterministic normalized `slot{n}` UUIDs with optional `#c{gen}`.
        assert_eq!(
            format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 0, 1),
            "state-stream:titan-eu:slot1:26736284"
        );
        assert_eq!(
            format_logical_replacement_uuid_for_maker_slot("  Titan-EU  ", tb, 0, 1),
            "state-stream:titan-eu:slot1:26736284"
        );
        assert_eq!(
            format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 3, 1),
            "state-stream:titan-eu:slot1:26736284#c3"
        );
        assert_eq!(
            format_logical_replacement_uuid_for_maker_slot("Bombora", tb, 1, 2),
            "state-stream:bombora:slot2:26736284#c1"
        );
        assert_ne!(
            format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 0, 0),
            format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 0, 1)
        );
    }

    #[test]
    fn c15_1_format_logical_replacement_uuid_for_scale_down_contract() {
        use std::collections::BTreeSet;

        let tb = 26_736_284u64;

        // maker_slot == 0 produces normalized `scale{bps}` UUIDs with optional `#c{gen}`.
        assert_eq!(
            format_logical_replacement_uuid_for_scale_down("titan-eu", tb, 0, 0, 3_500),
            "state-stream:titan-eu:scale3500:26736284"
        );
        assert_eq!(
            format_logical_replacement_uuid_for_scale_down("  Titan-EU  ", tb, 0, 0, 3_500),
            "state-stream:titan-eu:scale3500:26736284"
        );
        assert_eq!(
            format_logical_replacement_uuid_for_scale_down("titan-eu", tb, 2, 0, 3_500),
            "state-stream:titan-eu:scale3500:26736284#c2"
        );

        // maker_slot >= 1 produces normalized `slot{n}:scale{bps}` UUIDs with optional `#c{gen}`.
        assert_eq!(
            format_logical_replacement_uuid_for_scale_down("titan-eu", tb, 0, 1, 3_500),
            "state-stream:titan-eu:slot1:scale3500:26736284"
        );
        assert_eq!(
            format_logical_replacement_uuid_for_scale_down("  Titan-EU ", tb, 3, 1, 3_500),
            "state-stream:titan-eu:slot1:scale3500:26736284#c3"
        );
        assert_eq!(
            format_logical_replacement_uuid_for_scale_down("Bombora", tb, 1, 2, 5_000),
            "state-stream:bombora:slot2:scale5000:26736284#c1"
        );

        // Strict pairwise disjointness across primary slot0/slot1/slot2 and scale-down rungs
        // (and across scale_bps and cancel_gen values).
        let all_uuids = [
            format_logical_replacement_uuid("titan-eu", tb, 0),
            format_logical_replacement_uuid("titan-eu", tb, 1),
            format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 0, 0),
            format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 0, 1),
            format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 1, 1),
            format_logical_replacement_uuid_for_maker_slot("titan-eu", tb, 0, 2),
            format_logical_replacement_uuid_for_scale_down("titan-eu", tb, 0, 0, 3_500),
            format_logical_replacement_uuid_for_scale_down("titan-eu", tb, 1, 0, 3_500),
            format_logical_replacement_uuid_for_scale_down("titan-eu", tb, 0, 0, 5_000),
            format_logical_replacement_uuid_for_scale_down("titan-eu", tb, 0, 1, 3_500),
            format_logical_replacement_uuid_for_scale_down("titan-eu", tb, 1, 1, 3_500),
            format_logical_replacement_uuid_for_scale_down("titan-eu", tb, 0, 2, 3_500),
        ];
        // Note: index 0 and index 2 are intentionally identical (`slot0` == legacy), all others unique.
        let unique: BTreeSet<&str> = all_uuids.iter().map(String::as_str).collect();
        assert_eq!(unique.len(), all_uuids.len() - 1);
    }
}
