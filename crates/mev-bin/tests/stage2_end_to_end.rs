//! Wave R2 End-to-End 3-Track Integration Tests (`w2-block-feeds` + `w2-l0-pricing` + `w2-r2-overlay`
//! wired inside `mev_core::SearcherCore` across `live | replay | accept` contracts, 0 Alchemy CU).

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use alloy_primitives::{address, B256, U256};
use mev_contracts::{
    AsyncInputJournalWriter, BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore,
    EdgeQuoteEntry, EntryMode, InputJournalHeader, LiveSafetyConfig, OrderflowStreamKind,
    QuoteOverlay, ReplayTimingMode, RunDirContract, RuntimeClock, ShardedQuoteMap,
    StaticEdgeRecord, StaticTopology, VirtualClock,
};
use mev_core::r2_overlay::self_healer::SingleLegProbeOutcome;
use mev_core::pricing::{
    EdgeProbeRequest, EdgeProbeResult, L0EdgeQuoter, L0PricingConfig, L0PricingEngine,
    OverlayPublishMode,
};
use mev_core::r2_overlay::R2OverlayCoordinator;
use mev_core::telemetry::{UnifiedTelemetryConfig, UnifiedTelemetrySink};
use mev_core::{L0EngineBlockPricer, SearcherCore, ZeroCopyOverlayCarryPricer};
use mev_streams::block_feed::ReplayBlockFeedOptions;
use mev_streams::{AcceptBlockFeed, ReplayBlockFeed, UnifiedOrderflowFeed};
use mev_submitter::DryRunWaveSink;

const STAGE0_ACCEPTANCE_PKG: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance";

fn make_safety_config(run_dir: &Path) -> LiveSafetyConfig {
    let executor = address!("C02FC3e648d963F146f60bcEb3C5A5488EB333e9");
    LiveSafetyConfig {
        chain_id: 1,
        dry_run: true,
        broadcast_enabled: false,
        max_single_tx_eth_wei: U256::from(1_000_000_000_000_000_000u128),
        min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
        max_gas_price_wei: U256::from(100_000_000_000u128),
        min_net_profit_wei: U256::from(1_000_000_000_000_000u64),
        require_pending_bounded_live_session: true,
        require_coinbase_tipper_deployed: true,
        enforce_standing_position_safety: true,
        require_trusted_metadata_for_wave: true,
        executor_address: executor,
        owner_address: address!("b8578B6de173C8554FF0390dB5a7effA567DDA3c"),
        coinbase_tipper_address: address!("7777777777777777777777777777777777777777"),
        authorized_run_dir: run_dir.display().to_string(),
        protected_addresses: vec![executor],
    }
}

fn temp_run_dir(label: &str, seed_ms: u64) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "mev_bin_stage2_e2e_{label}_{}_{seed_ms}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp run dir");
    dir
}

struct HashDependentQuoter {
    hash_a: B256,
    hash_b: B256,
    hash_next: B256,
}

impl L0EdgeQuoter for HashDependentQuoter {
    fn probe_edge(
        &self,
        req: &EdgeProbeRequest,
        _clock: &dyn RuntimeClock,
    ) -> Result<EdgeProbeResult, String> {
        let out = if req.block_hash == self.hash_a {
            U256::from(333_402_056_327_670_521u128)
        } else if req.block_hash == self.hash_b {
            U256::from(333_207_262_573_090_506u128)
        } else if req.block_hash == self.hash_next {
            U256::from(335_000_000_000_000_000u128)
        } else {
            U256::from(330_000_000_000_000_000u128)
        };
        Ok(EdgeProbeResult {
            amount_in_raw: req.amount_in_raw,
            amount_out_raw: Some(out),
            amount_spent_raw: Some(req.amount_in_raw),
            evm_revert_observed: false,
            unsupported: false,
            disable_for_run: false,
            gas_used: 0,
        })
    }
}

#[tokio::test]
async fn wave_r2_end_to_end_block_feed_r2_overlay_l0_pricing_force_refresh_and_reorg() {
    let run_dir = temp_run_dir("l0_r2_reorg", 1_798_100_001);
    let clock = Arc::new(VirtualClock::new(1_798_100_000_000));
    let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
    let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    let pool = address!("1111111111111111111111111111111111111111");
    let edge_id = "edge-univ4-force-refresh-01".to_string();

    let topo = StaticTopology::build(
        1,
        "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167".to_string(),
        B256::repeat_byte(0x42),
        vec![StaticEdgeRecord {
            edge_id: edge_id.clone(),
            pool_address: pool,
            token_in: weth,
            token_out: usdc,
            instance_key: format!("0x48c89491:{pool:#x}:{weth:#x}:{usdc:#x}"),
            state_resource_key: format!("{pool:#x}"),
            conflict_resources: vec![format!("{pool:#x}")],
            is_standby: false,
            is_protocol: false,
            conversion: true,
            leaves_standing_position: false,
            slot_kind: "swap".into(),
            protocol_action: None,
            edge_kind: "swap".into(),
        }],
    );

    let base_hash = B256::repeat_byte(0x10);
    let hash_a = B256::repeat_byte(0x2a);
    let hash_b = B256::repeat_byte(0x2b);
    let hash_next = B256::repeat_byte(0x3c);

    let mut init_quotes = BTreeMap::new();
    init_quotes.insert(
        edge_id.clone(),
        EdgeQuoteEntry {
            amount_in_raw: U256::from(20_000_000_000_000_000u128),
            amount_out_raw: U256::from(330_000_000_000_000_000u128),
        },
    );
    let init_snap = Arc::new(BlockSnapshot {
        execution_epoch: 0,
        graph_generation: 0,
        block_number: 26_708_708,
        block_hash: base_hash,
        parent_hash: B256::repeat_byte(0x01),
        timestamp_sec: 1_798_100_000,
        base_fee_per_gas_wei: 10_000_000_000,
        next_base_fee_wei: 10_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: Arc::clone(&topo),
        quote_overlay: Arc::new(QuoteOverlay {
            block_number: 26_708_708,
            block_hash: base_hash,
            quotes: ShardedQuoteMap::from_btree_map(&init_quotes),
            ..QuoteOverlay::default()
        }),
    });

    let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&init_snap)));
    let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));

    // Seed R-25 bounded dynamic `force_refresh_keys` via real `SingleLegSelfHealer::LiveDrifted`
    // AND register an active cancel flag to confirm `on_new_head` preempts it immediately.
    let _ = r2_overlay.self_healer().record_single_leg_outcome(
        &edge_id,
        r2_overlay.current_self_heal_epoch(),
        Some((
            U256::from(20_000_000_000_000_000u128),
            U256::from(330_000_000_000_000_000u128),
        )),
        SingleLegProbeOutcome::LiveDrifted {
            amount_in: U256::from(20_000_000_000_000_000u128),
            amount_out: U256::from(329_000_000_000_000_000u128),
            deviation_bps: 30,
        },
    );
    let active_frame_cancel = Arc::new(AtomicBool::new(false));
    let _cancel_guard = r2_overlay.register_active_frame_cancel(Arc::clone(&active_frame_cancel));

    let engine = L0PricingEngine::new(
        L0PricingConfig {
            overlay_publish_mode: OverlayPublishMode::FullActiveTable,
            offload_to_bulk_pool: false,
            ..L0PricingConfig::default()
        },
        "8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562".to_string(),
        B256::repeat_byte(0x77),
        Arc::clone(&init_snap),
        BTreeMap::new(),
    );
    let pricer = L0EngineBlockPricer::new(
        engine,
        HashDependentQuoter {
            hash_a,
            hash_b,
            hash_next,
        },
    );

    // 3 headers: Block 26708709 Hash-A -> Same-Height Reorg 26708709 Hash-B -> Block 26708710
    let headers = vec![
        BlockHeaderSummary {
            number: 26_708_709,
            hash: hash_a,
            parent_hash: base_hash,
            timestamp_sec: 1_798_100_012,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(11_000_001),
        },
        BlockHeaderSummary {
            number: 26_708_709,
            hash: hash_b,
            parent_hash: base_hash,
            timestamp_sec: 1_798_100_012,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(11_000_001),
        },
        BlockHeaderSummary {
            number: 26_708_710,
            hash: hash_next,
            parent_hash: hash_b,
            timestamp_sec: 1_798_100_024,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(11_000_002),
        },
    ];
    let block_feed = ReplayBlockFeed::from_headers_with_options(
        headers,
        ReplayBlockFeedOptions {
            timing_mode: ReplayTimingMode::Sequential,
            validate_parent_chain: false,
            allow_synthetic_reorgs: true,
            ..ReplayBlockFeedOptions::default()
        },
    )
    .expect("construct synthetic reorg ReplayBlockFeed");

    let mut telemetry_cfg = UnifiedTelemetryConfig::full_for_mode(
        RunDirContract::from_run_dir(&run_dir),
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        "stage2-e2e-reorg".to_string(),
        1,
    );
    telemetry_cfg.enable_flight_recorder_bin = false;
    let telemetry = Arc::new(UnifiedTelemetrySink::open_with_config(telemetry_cfg).expect("open telemetry"));

    let safety = make_safety_config(&run_dir);
    let wave_sink = Arc::new(DryRunWaveSink::new(
        1,
        "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
        safety.clone(),
    ));

    let mut core = SearcherCore {
        entry_mode: EntryMode::Replay,
        safety_config: safety,
        clock: Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        snapshots: Arc::clone(&snapshots),
        r2_overlay: Arc::clone(&r2_overlay),
        block_pricer: Box::new(pricer),
        block_feed: Box::new(block_feed),
        orderflow_feed: Box::new(UnifiedOrderflowFeed::from_events(
            vec![OrderflowStreamKind::StateStream],
            vec![],
        )),
        wave_sink,
        telemetry,
    };

    let summary = core
        .run_until_complete()
        .await
        .expect("SearcherCore wave R2 end-to-end run");
    assert_eq!(summary.block_events_processed, 3);
    assert_eq!(summary.reorgs_processed, 1);
    assert_eq!(summary.snapshots_committed, 3);
    assert!(summary.static_topology_ptr_reused_all);
    assert_eq!(summary.shutdown_phases.len(), 5);
    assert!(
        active_frame_cancel.load(Ordering::Acquire),
        "on_new_head must preempt registered in-flight cancel flag"
    );

    // Final published ArcSwap<BlockSnapshot> reflects Block 26708710 repriced via R-25 force_refresh_keys
    // with zero-copy Arc::ptr_eq(&topo) preservation!
    let final_snap = snapshots.load();
    assert!(Arc::ptr_eq(&topo, &final_snap.static_topology));
    assert_eq!(final_snap.block_number, 26_708_710);
    assert_eq!(final_snap.block_hash, hash_next);
    assert_eq!(final_snap.parent_hash, hash_b);
    let q = final_snap
        .quote_overlay
        .quotes
        .get(&edge_id)
        .expect("force-refreshed edge must be present in final QuoteOverlay");
    assert_eq!(q.amount_out_raw, U256::from(335_000_000_000_000_000u128));
    assert!(final_snap.quote_overlay.force_refresh_edge_ids.contains(&edge_id));

    let _ = fs::remove_dir_all(&run_dir);
}

#[tokio::test]
async fn wave_r2_stage0_replay_and_accept_feeds_drive_searcher_core_zero_copy() {
    assert!(
        Path::new(STAGE0_ACCEPTANCE_PKG).is_dir(),
        "missing Stage 0 acceptance dir"
    );

    // 1. Cut-1 `ReplayBlockFeed::from_input_journal_with_fetcher` streaming 5 consecutive blocks
    //    (26708683..=26708687) with deterministic `VirtualClock` advancement through SearcherCore.
    let run_replay = temp_run_dir("stage0_replay", 1_766_620_002);
    let base_wall_ms = 1_766_620_000_000u64;
    let clock_r = Arc::new(VirtualClock::new(base_wall_ms));
    let journal_path = run_replay.join("source-input-journal.zst");
    let mut synthetic_headers: BTreeMap<u64, BlockHeaderSummary> = BTreeMap::new();
    let writer = AsyncInputJournalWriter::open_default(
        &journal_path,
        InputJournalHeader::new(
            "stage2-stage0-replay",
            1,
            "cut1-stage2",
            "0".repeat(64),
            "1".repeat(64),
            "2".repeat(64),
            base_wall_ms,
            &[],
            Vec::new(),
        ),
    )
    .expect("open source InputJournal");
    let mut prev_hash = B256::repeat_byte(0x01);
    for (idx, bn) in (26_708_683u64..=26_708_687u64).enumerate() {
        let hash = B256::repeat_byte(0x10 + idx as u8);
        let ts_sec = (base_wall_ms / 1_000) + (idx as u64 + 1) * 12;
        let wall_ms = base_wall_ms + (idx as u64 + 1) * 12_000;
        let hdr = BlockHeaderSummary {
            number: bn,
            hash,
            parent_hash: prev_hash,
            timestamp_sec: ts_sec,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(11_000_000 + idx as u64),
        };
        writer.record_head_arrival(wall_ms, bn, hash, prev_hash, ts_sec);
        synthetic_headers.insert(bn, hdr);
        prev_hash = hash;
    }
    writer.flush_and_close().expect("close source InputJournal");

    let topo_r = StaticTopology::build(
        1,
        "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167".to_string(),
        B256::repeat_byte(0x11),
        vec![],
    );
    let init_r = Arc::new(BlockSnapshot {
        execution_epoch: 0,
        graph_generation: 0,
        block_number: 26_708_682,
        block_hash: B256::repeat_byte(0x01),
        parent_hash: B256::ZERO,
        timestamp_sec: base_wall_ms / 1_000,
        base_fee_per_gas_wei: 10_000_000_000,
        next_base_fee_wei: 10_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: Arc::clone(&topo_r),
        quote_overlay: Arc::new(QuoteOverlay::default()),
    });
    let snaps_r = Arc::new(BlockSnapshotStore::new(init_r));
    let r2_r = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snaps_r)));
    let replay_feed = ReplayBlockFeed::from_input_journal_with_fetcher(
        &journal_path,
        ReplayBlockFeedOptions {
            timing_mode: ReplayTimingMode::Sequential,
            from_block: Some(26_708_683),
            to_block: Some(26_708_687),
            ..ReplayBlockFeedOptions::default()
        },
        |bn, _hash| {
            synthetic_headers
                .get(&bn)
                .cloned()
                .ok_or(mev_streams::block_feed::BlockFeedError::MissingBlock { block_number: bn })
        },
    )
    .expect("load InputJournal into ReplayBlockFeed")
    .with_deterministic_clock(Arc::clone(&clock_r));
    let mut tcfg_r = UnifiedTelemetryConfig::full_for_mode(
        RunDirContract::from_run_dir(&run_replay),
        Arc::clone(&clock_r) as Arc<dyn RuntimeClock>,
        "stage2-stage0-replay".to_string(),
        1,
    );
    tcfg_r.enable_orderflow_journal = false;
    tcfg_r.enable_flight_recorder_bin = false;
    let tel_r = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg_r).expect("open replay tel"));
    let safety = make_safety_config(&run_replay);
    let mut core_r = SearcherCore {
        entry_mode: EntryMode::Replay,
        safety_config: safety.clone(),
        clock: Arc::clone(&clock_r) as Arc<dyn RuntimeClock>,
        snapshots: Arc::clone(&snaps_r),
        r2_overlay: r2_r,
        block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
        block_feed: Box::new(replay_feed),
        orderflow_feed: Box::new(UnifiedOrderflowFeed::all_six_streams()),
        wave_sink: Arc::new(DryRunWaveSink::new(
            1,
            "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
            safety.clone(),
        )),
        telemetry: tel_r,
    };
    let sum_r = core_r.run_until_complete().await.expect("replay run");
    assert_eq!(sum_r.block_events_processed, 5);
    assert_eq!(sum_r.snapshots_committed, 5);
    assert_eq!(sum_r.reorgs_processed, 0);
    assert!(sum_r.static_topology_ptr_reused_all);
    assert_eq!(snaps_r.load().block_number, 26_708_687);
    assert!(Arc::ptr_eq(&topo_r, &snaps_r.load().static_topology));
    assert_eq!(clock_r.now_unix_ms(), base_wall_ms + 5 * 12_000);

    // 2. AcceptBlockFeed from real Stage 0 sealed acceptance package through SearcherCore
    let run_accept = temp_run_dir("stage0_accept", 1_798_100_003);
    let clock_a = Arc::new(VirtualClock::new(1_798_100_000_000));
    let topo_a = StaticTopology::build(
        1,
        "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167".to_string(),
        B256::repeat_byte(0x11),
        vec![],
    );
    let init_a = Arc::new(BlockSnapshot {
        execution_epoch: 0,
        graph_generation: 0,
        block_number: 0,
        block_hash: B256::ZERO,
        parent_hash: B256::ZERO,
        timestamp_sec: 0,
        base_fee_per_gas_wei: 0,
        next_base_fee_wei: 0,
        gas_limit: 36_000_000,
        gas_used: 0,
        static_topology: Arc::clone(&topo_a),
        quote_overlay: Arc::new(QuoteOverlay::default()),
    });
    let snaps_a = Arc::new(BlockSnapshotStore::new(init_a));
    let r2_a = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snaps_a)));
    let accept_feed = AcceptBlockFeed::from_sealed_acceptance_dir(STAGE0_ACCEPTANCE_PKG)
        .expect("load AcceptBlockFeed from Stage 0 sealed acceptance");
    let mut tcfg_a = UnifiedTelemetryConfig::full_for_mode(
        RunDirContract::from_run_dir(&run_accept),
        Arc::clone(&clock_a) as Arc<dyn RuntimeClock>,
        "stage2-stage0-accept".to_string(),
        1,
    );
    tcfg_a.enable_flight_recorder_bin = false;
    let tel_a = Arc::new(UnifiedTelemetrySink::open_with_config(tcfg_a).expect("open accept tel"));
    let safety_a = make_safety_config(&run_accept);
    let mut core_a = SearcherCore {
        entry_mode: EntryMode::Accept,
        safety_config: safety_a.clone(),
        clock: clock_a,
        snapshots: Arc::clone(&snaps_a),
        r2_overlay: r2_a,
        block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
        block_feed: Box::new(accept_feed),
        orderflow_feed: Box::new(UnifiedOrderflowFeed::all_six_streams()),
        wave_sink: Arc::new(DryRunWaveSink::new(
            1,
            "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
            safety_a,
        )),
        telemetry: tel_a,
    };
    let sum_a = core_a.run_until_complete().await.expect("accept run");
    assert_eq!(sum_a.block_events_processed, 1);
    assert_eq!(sum_a.snapshots_committed, 1);
    assert!(sum_a.static_topology_ptr_reused_all);
    assert!(snaps_a.load().block_number > 26_000_000);
    assert!(Arc::ptr_eq(&topo_a, &snaps_a.load().static_topology));

    let _ = fs::remove_dir_all(&run_replay);
    let _ = fs::remove_dir_all(&run_accept);
}
