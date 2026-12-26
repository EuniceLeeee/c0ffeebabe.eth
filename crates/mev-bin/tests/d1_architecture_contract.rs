//! Wave R3 Convergence Architecture Contract Tests (`D1-B`, `D1-H`, `D2`, `D3`, `D4`, `D5`, `D6`, `D7`, `P0-5`, `P0-15`).
//!
//! Enforces:
//! 1. Source-level production invariants:
//!    - ZERO calls to retired legacy `joint_dfs` DFS functions across `mev-streams`, `mev-core`, `mev-bin`;
//!    - Sole seed-decision planner lives exclusively in `crates/mev-graph-enum/src/unified/seeds.rs`;
//!    - Single `SingleLegSelfHealer` (`r2_overlay/self_healer.rs`), single `QuoteVersionTracker`
//!      (`r2_overlay/quote_versions.rs`), single `OfflineSqliteStateFixture` SQLite reader
//!      (`mev-revm/src/sqlite_fixture.rs`), and single `UnifiedSeatSelector` entry (`mev-graph-enum`).
//! 2. Default `max_hops == 6` and exact stage caps (`224 -> 112 -> 28`) across `mev-graph-enum`,
//!    `mev-core::hot_pipeline`, and `mev-bin::env_config`.
//! 3. All 7 opportunity sources (`BlockScan`, `StateStream`, `PublicMempool`, `MevBlocker`,
//!    `Servo`, `MevShare`, `Claim`) flow through ONE `SearcherCore` `OpportunityTask` dispatch
//!    sharing `Arc<BlockSnapshot>`, `RuntimeClock`, `WaveSink`, and `TelemetryAndJournal`, with
//!    `Claim` reading exit edges directly from `BlockSnapshot` (`exit_edges_from_block_snapshot`)
//!    and compiling through shared `mev-botvm::compile_plan` + `build_execute_calldata`.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use alloy_primitives::{address, Address, Bytes, B256, U256};
use mev_botvm::adapters::AdapterRegistry;
use mev_botvm::{
    build_execute_calldata, compile_plan, exit_edges_from_block_snapshot, select_claim_exit_paths,
    value_token_in_weth_from_block_snapshot, BribePaymentMode, ResolvedPlanNode,
};
use mev_contracts::{
    BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore, CommitBlockStateRequest, EdgeQuoteEntry,
    EntryMode, LiveSafetyConfig, OpportunitySource, OpportunityTask, OrderflowEvent,
    OrderflowPayload, OrderflowStreamKind, QuoteOverlay, ReplayTimingMode, RunDirContract,
    RuntimeClock, ShardedQuoteMap, StateStreamRuntimeConfig, StaticEdgeRecord, StaticTopology,
    StreamFrameSnapshot, TokenMarkRate, VirtualClock,
};
use mev_core::hot_pipeline::{BlockGraphMetadata, HotPipelineEngine};
use mev_core::r2_overlay::R2OverlayCoordinator;
use mev_core::searcher_core::{
    OpportunityEvalContext, OpportunityEvalOutcome, OpportunityEvaluator, SearcherCore,
    ZeroCopyOverlayCarryPricer,
};
use mev_core::telemetry::{UnifiedTelemetryConfig, UnifiedTelemetrySink};
use mev_graph_enum::{
    DEFAULT_UNIFIED_MAX_HOPS, DEFAULT_UNIFIED_MAX_SEATS, DEFAULT_UNIFIED_RAW_SEARCH_CAP,
    DEFAULT_UNIFIED_SCAN_CAP,
};
use mev_revm::RevmCoreInner;
use mev_streams::block_feed::{ReplayBlockFeed, ReplayBlockFeedOptions};
use mev_streams::orderflow::UnifiedOrderflowFeed;
use mev_submitter::DryRunWaveSink;

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("crates/mev-bin -> workspace root")
        .to_path_buf()
}

fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    if !dir.is_dir() {
        return;
    }
    let mut entries: Vec<PathBuf> = fs::read_dir(dir)
        .expect("read_dir")
        .flatten()
        .map(|e| e.path())
        .collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            collect_rs_files(&path, out);
        } else if path.extension().and_then(|s| s.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

/// Extracts non-comment production lines (stopping only at a `#[cfg(test)] mod ...` block,
/// never at a single `#[cfg(test)]` item/import).
fn production_code_lines(path: &Path) -> Vec<(usize, String)> {
    let text = fs::read_to_string(path).expect("read rust source");
    let lines: Vec<&str> = text.lines().collect();
    let mut out = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with("#[cfg(test)]") {
            let next_non_empty = lines[idx + 1..]
                .iter()
                .map(|l| l.trim())
                .find(|l| !l.is_empty() && !l.starts_with("//") && !l.starts_with("#["));
            if trimmed.contains("mod ") || next_non_empty.is_some_and(|n| n.starts_with("mod ")) {
                break;
            }
            continue;
        }
        if trimmed.starts_with("//") {
            continue;
        }
        out.push((idx + 1, trimmed.to_string()));
    }
    out
}

#[test]
fn d1_b_d1_h_source_level_single_engine_and_zero_duplication_guards() {
    let root = workspace_root();
    let retired_legacy_dfs_fns = [
        "enumerate_joint_compact_slices(",
        "enumerate_with_overlay_slices(",
        "reset_and_enumerate_slices(",
        "update_and_enumerate_slices(",
        "run_blockscan_on_frozen_closure(",
        "discover_positive_base_signal_pairs(",
    ];

    let mut prod_files = Vec::new();
    for crate_dir in ["crates/mev-streams/src", "crates/mev-core/src", "crates/mev-bin/src"] {
        collect_rs_files(&root.join(crate_dir), &mut prod_files);
    }
    assert!(
        !prod_files.is_empty(),
        "must discover production Rust source files"
    );

    let mut self_healer_defs = Vec::new();
    let mut quote_version_defs = Vec::new();
    let mut direct_sqlite_opens_in_pricing_or_r2 = Vec::new();
    let mut manual_seat_selector_bypasses = Vec::new();
    let mut legacy_dfs_calls = Vec::new();

    for path in &prod_files {
        let rel = path
            .strip_prefix(&root)
            .expect("strip root")
            .to_string_lossy()
            .replace('\\', "/");
        for (lineno, line) in production_code_lines(path) {
            for retired in retired_legacy_dfs_fns {
                if line.contains(retired) {
                    legacy_dfs_calls.push(format!("{rel}:{lineno}: {line}"));
                }
            }
            if line.contains("pub struct SingleLegSelfHealer") {
                self_healer_defs.push(format!("{rel}:{lineno}"));
            }
            if line.contains("pub struct QuoteVersionTracker") {
                quote_version_defs.push(format!("{rel}:{lineno}"));
            }
            if (rel.starts_with("crates/mev-core/src/pricing/")
                || rel.starts_with("crates/mev-core/src/r2_overlay/"))
                && line.contains("Connection::open_with_flags")
            {
                direct_sqlite_opens_in_pricing_or_r2.push(format!("{rel}:{lineno}"));
            }
            if line.contains("select_r3a_seats(") {
                manual_seat_selector_bypasses.push(format!("{rel}:{lineno}: {line}"));
            }
        }
    }

    assert!(
        legacy_dfs_calls.is_empty(),
        "retired legacy joint_dfs / BlockScan DFS calls found in production crates: {legacy_dfs_calls:?}"
    );
    assert_eq!(
        self_healer_defs.len(),
        1,
        "expected exactly ONE SingleLegSelfHealer definition (r2_overlay/self_healer.rs), found: {self_healer_defs:?}"
    );
    assert!(
        self_healer_defs[0].starts_with("crates/mev-core/src/r2_overlay/self_healer.rs:"),
        "unexpected SingleLegSelfHealer location: {:?}",
        self_healer_defs
    );
    assert_eq!(
        quote_version_defs.len(),
        1,
        "expected exactly ONE QuoteVersionTracker definition (r2_overlay/quote_versions.rs), found: {quote_version_defs:?}"
    );
    assert!(
        quote_version_defs[0].starts_with("crates/mev-core/src/r2_overlay/quote_versions.rs:"),
        "unexpected QuoteVersionTracker location: {:?}",
        quote_version_defs
    );
    assert!(
        direct_sqlite_opens_in_pricing_or_r2.is_empty(),
        "pricing/r2_overlay must delegate SQLite reads to mev_revm::OfflineSqliteStateFixture, found: {direct_sqlite_opens_in_pricing_or_r2:?}"
    );
    assert!(
        manual_seat_selector_bypasses.is_empty(),
        "seat selection outside mev-graph-enum must route through UnifiedSeatSelector, found: {manual_seat_selector_bypasses:?}"
    );

    // Sole seed-decision planner lives exclusively in `crates/mev-graph-enum/src/unified/seeds.rs`.
    let mut enum_files = Vec::new();
    collect_rs_files(&root.join("crates/mev-graph-enum/src"), &mut enum_files);
    let mut seed_planner_defs = Vec::new();
    for path in &enum_files {
        let rel = path
            .strip_prefix(&root)
            .expect("strip root")
            .to_string_lossy()
            .replace('\\', "/");
        for (lineno, line) in production_code_lines(path) {
            if line.contains("pub struct UnifiedSeedPlanner") {
                seed_planner_defs.push(format!("{rel}:{lineno}"));
            }
        }
    }
    assert_eq!(
        seed_planner_defs.len(),
        1,
        "expected exactly ONE UnifiedSeedPlanner definition, found: {seed_planner_defs:?}"
    );
    assert!(
        seed_planner_defs[0].starts_with("crates/mev-graph-enum/src/unified/seeds.rs:"),
        "UnifiedSeedPlanner must live in unified/seeds.rs, found: {seed_planner_defs:?}"
    );

    // Pre-Astra unity polish guards (#552):
    // 1. ZERO defensive `else { 4 }` max_hops fallback in `joint_dfs.rs`.
    let joint_dfs_lines = production_code_lines(&root.join("crates/mev-graph-enum/src/joint_dfs.rs"));
    let joint_dfs_joined: String = joint_dfs_lines
        .iter()
        .map(|(_, l)| l.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        !joint_dfs_joined.contains("} else {\n4\n}")
            && !joint_dfs_joined.contains("else { 4 }"),
        "joint_dfs.rs must never fall back to 4 hops; must use DEFAULT_UNIFIED_MAX_HOPS (6)"
    );
    assert!(
        joint_dfs_joined.contains("pub fn enumerate_with_frozen_closure_slices_with_clock"),
        "joint_dfs.rs must expose clock-injected enumerate_with_frozen_closure_slices_with_clock"
    );

    // 2. `hot_pipeline.rs` routes overlay seed packing through `UnifiedSeedPlanner`, forwards
    //    `RuntimeClock` via `enumerate_with_frozen_closure_slices_with_clock`, uses
    //    `UnifiedSeatSelector::select`, and never calls unclocked `enumerate_with_frozen_closure_slices(`.
    let hot_lines = production_code_lines(&root.join("crates/mev-core/src/hot_pipeline.rs"));
    let hot_joined: String = hot_lines
        .iter()
        .map(|(_, l)| l.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        hot_joined.contains("UnifiedSeedPlanner::plan_overlay_anchors_from_slots"),
        "hot_pipeline.rs must route overlay seed planning through UnifiedSeedPlanner"
    );
    assert!(
        hot_joined.contains("enumerate_with_frozen_closure_slices_with_clock(slices, Some(clock)"),
        "hot_pipeline.rs must forward injected RuntimeClock into closure enumeration"
    );
    assert!(
        !hot_joined.contains(".enumerate_with_frozen_closure_slices("),
        "hot_pipeline.rs must not bypass RuntimeClock with unclocked enumerate_with_frozen_closure_slices"
    );
    assert!(
        hot_joined.contains("UnifiedSeatSelector::select"),
        "hot_pipeline.rs must route seat selection through UnifiedSeatSelector"
    );
}

#[test]
fn p0_5_default_max_hops_6_and_stage_caps_across_enum_hot_pipeline_and_env_config() {
    // 1. Canonical mev-graph-enum constants (`224 -> 112 -> 28`, default `6` hops).
    assert_eq!(DEFAULT_UNIFIED_MAX_HOPS, 6);
    assert_eq!(DEFAULT_UNIFIED_RAW_SEARCH_CAP, 224);
    assert_eq!(DEFAULT_UNIFIED_SCAN_CAP, 112);
    assert_eq!(DEFAULT_UNIFIED_MAX_SEATS, 28);

    // 2. `HotPipelineEngine` defaults to `max_hops == 6` when graph omits `max_hops`.
    let revm = Arc::new(RevmCoreInner::new_memory_only_inproc(2).expect("revm inproc"));
    let cfg = StateStreamRuntimeConfig {
        run_id: "d1-contract-max-hops".into(),
        chain_id: 1,
        enable_network: false,
        streams: Vec::new(),
        multi_cycle_packing_enabled: true,
        coarse_grid_weth: vec!["1000000000000000000".into()],
        require_trusted_metadata_for_wave: true,
        slot_cutoff_grace_ms: 2_000,
        eval_timeout_ms: 500,
        min_net_profit_wei: "1000000000000000".into(),
        authorized_run_dir: "/tmp".into(),
        max_probe_edges: 400,
        fine_top_k: 28,
        watchdog_timeout_ms: 0,
        emit_live_candidate_logs: true,
        reconnect_base_ms: 500,
        reconnect_max_ms: 5_000,
        handshake_timeout_ms: 5_000,
        ttl_sweep_interval_ms: 500,
        protected_addresses: vec![
            "0x1111111111111111111111111111111111111111".into(),
            "0x2222222222222222222222222222222222222222".into(),
        ],
        journal_base_path: None,
        flight_recorder_dir: None,
        journal_identity: None,
    };
    let eng = HotPipelineEngine::new(cfg, revm, None).expect("init HotPipelineEngine");
    let commit_req = CommitBlockStateRequest {
        chain_id: 1,
        head_number: 26_708_700,
        head_hash: format!("{:#x}", B256::repeat_byte(0xaa)),
        parent_hash: format!("{:#x}", B256::repeat_byte(0xa9)),
        head_timestamp_sec: 1_798_100_000,
        base_fee_per_gas_wei: "10000000000".into(),
        next_base_fee_wei: "11000000000".into(),
        gas_limit: 36_000_000,
        gas_used: 15_000_000,
        target_block: 26_708_701,
        graph_generation: 1,
        execution_epoch: 1,
        is_authority_refresh: false,
        weth_address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2".into(),
        executor_address: "0x1111111111111111111111111111111111111111".into(),
        owner_address: "0x2222222222222222222222222222222222222222".into(),
        execution_adapter_tag: "botvm-v4".into(),
        r2_default_recorder_code_bundle_id: None,
        r2_harness_addresses: Vec::new(),
        base_probe_required_code_bundle_ids: Vec::new(),
        r2_only_probe_overrides: Vec::new(),
        prop_amm_r2_probes: Vec::new(),
        prop_amm_priced_edges_by_address: BTreeMap::new(),
        prop_amm_state_diff_edges_by_address: BTreeMap::new(),
        active_leg_versions: BTreeMap::new(),
        token_to_weth_ratios: BTreeMap::new(),
        refreshed_quotes: Vec::new(),
        block_touched_state_keys: Vec::new(),
        pre_commit_failed_probes: Vec::new(),
    };
    eng.commit_block_state_with_graph(commit_req, BlockGraphMetadata::default(), None)
        .expect("commit default graph");
    assert_eq!(
        eng.active_max_hops(),
        Some(6),
        "HotPipelineEngine must default to 6 hops when max_hops is omitted"
    );

    // 3. `mev-bin/src/env_config.rs` defaults `SEARCHER_BLOCKSCAN_MAX_HOPS` to `6`.
    let env_cfg_src = fs::read_to_string(workspace_root().join("crates/mev-bin/src/env_config.rs"))
        .expect("read env_config.rs");
    assert!(
        env_cfg_src.contains("SEARCHER_BLOCKSCAN_MAX_HOPS")
            && env_cfg_src.contains("None => 6,"),
        "env_config.rs must default SEARCHER_BLOCKSCAN_MAX_HOPS to 6"
    );
}

struct SevenModeAndClaimUnityEvaluator {
    expected_topo: Arc<StaticTopology>,
    claim_token: Address,
    weth: Address,
    executor: Address,
    seen_sources: Mutex<BTreeSet<OpportunitySource>>,
    claim_compiled_calldata_hex: Mutex<Option<String>>,
    claim_exit_edge_ids: Mutex<Vec<String>>,
}

impl OpportunityEvaluator for SevenModeAndClaimUnityEvaluator {
    fn evaluate_opportunity_task(
        &self,
        task: &OpportunityTask,
        ctx: &OpportunityEvalContext<'_>,
    ) -> Result<OpportunityEvalOutcome, String> {
        // Every single one of the 7 sources shares the exact same zero-copy `Arc<StaticTopology>`,
        // injected `RuntimeClock`, R-29 priority tier, `WaveSink`, and `TelemetryAndJournal`.
        assert!(
            Arc::ptr_eq(&task.block_snapshot.static_topology, &self.expected_topo),
            "all 7 modes must share zero-copy Arc<StaticTopology>"
        );
        assert_eq!(task.tier, task.source.hot_pool_tier());
        assert!(ctx.clock.now_unix_ms() > 0);
        let _ = ctx.wave_sink.channel_kind();
        let _ = ctx.telemetry.run_dir_contract().owned_artifact_paths();

        if task.source == OpportunitySource::Claim {
            // Claim Unity (`D9` + `D1-H`): read exit edges & token marks directly from the unified
            // `BlockSnapshot` (`ShardedQuoteMap` + `StaticTopology`), select exit path, and compile
            // BotVM calldata via shared `mev_botvm::compile_plan` + `build_execute_calldata`!
            let exit_edges = exit_edges_from_block_snapshot(&task.block_snapshot, None);
            assert!(
                !exit_edges.is_empty(),
                "Claim must read live exit edges from shared BlockSnapshot"
            );
            let weth_hex = format!("{:#x}", self.weth);
            let executor_hex = format!("{:#x}", self.executor);
            let settlement_tokens = BTreeSet::from([weth_hex.clone()]);
            let surplus = exit_edges[0].amount_in.clone();
            let cands = select_claim_exit_paths(
                &format!("{:#x}", self.claim_token),
                &surplus,
                &settlement_tokens,
                &exit_edges,
                BribePaymentMode::CoinbaseTransfer,
                4,
                |tok, amt| value_token_in_weth_from_block_snapshot(&task.block_snapshot, tok, amt),
            );
            assert_eq!(cands.len(), 1, "expected 1 Claim exit candidate");
            assert_eq!(
                cands[0].exit_edge_ids,
                vec!["edge-claim-usdc-weth".to_string()]
            );
            assert!(cands[0].expected_eth_value.is_some());

            // Compile a real BotVM script via shared `mev_botvm::compile_plan` + `build_execute_calldata`.
            let registry = AdapterRegistry::production_default();
            let root = ResolvedPlanNode::leaf(
                "assert-balance",
                &weth_hex,
                &weth_hex,
                &weth_hex,
                cands[0].expected_out.clone(),
                Default::default(),
            );
            let script = compile_plan(&root, &executor_hex, &registry, None)
                .map_err(|e| format!("shared compile_plan failed: {e}"))?;
            let calldata = build_execute_calldata(&script);
            assert!(
                calldata.starts_with("0x09c5eabe"),
                "Claim BotVM calldata must use BotVM::execute selector 0x09c5eabe, got {calldata}"
            );
            *self.claim_compiled_calldata_hex.lock().expect("lock") = Some(calldata);
            *self.claim_exit_edge_ids.lock().expect("lock") = cands[0].exit_edge_ids.clone();
        }

        self.seen_sources
            .lock()
            .expect("lock")
            .insert(task.source);
        Ok(OpportunityEvalOutcome {
            evaluated: true,
            skipped_cancelled: false,
            waves_submitted: 0,
            reason: None,
        })
    }
}

#[tokio::test]
async fn d1_h_all_seven_modes_and_claim_share_one_searcher_core_block_snapshot_and_botvm() {
    let mut run_dir = std::env::temp_dir();
    run_dir.push(format!("mev_d1_contract_7mode_{}", std::process::id()));
    let _ = fs::remove_dir_all(&run_dir);
    fs::create_dir_all(&run_dir).expect("mkdir run_dir");

    let clock = Arc::new(VirtualClock::new(1_798_200_000_000));
    let weth = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");
    let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    let pool = address!("3333333333333333333333333333333333333333");
    let executor = address!("c02fc3e648d963f146f60bceb3c5a5488eb333e9");
    let owner = address!("b8578b6de173c8554ff0390db5a7effa567dda3c");
    let tipper = address!("7777777777777777777777777777777777777777");

    let topo = StaticTopology::build(
        1,
        "d1-contract-l1-fp",
        B256::repeat_byte(0x55),
        vec![StaticEdgeRecord {
            edge_id: "edge-claim-usdc-weth".into(),
            pool_address: pool,
            instance_key: format!("pool:{pool:#x}"),
            token_in: usdc,
            token_out: weth,
            state_resource_key: format!("pool:{pool:#x}"),
            conflict_resources: vec![format!("pool:{pool:#x}")],
            is_standby: false,
            is_protocol: false,
            conversion: true,
            leaves_standing_position: false,
            slot_kind: "swap".into(),
            protocol_action: None,
            edge_kind: "swap".into(),
        }],
    );

    let mut quotes = ShardedQuoteMap::new();
    quotes.insert(
        "edge-claim-usdc-weth".into(),
        EdgeQuoteEntry {
            amount_in_raw: U256::from(1_000_000_000u64),
            amount_out_raw: U256::from(500_000_000_000_000_000u128),
        },
    );
    let mut ratios = BTreeMap::new();
    ratios.insert(weth, TokenMarkRate::one());
    ratios.insert(
        usdc,
        TokenMarkRate::from_u128(500_000_000_000_000_000, 1_000_000_000).expect("ratio"),
    );

    let base_hash = B256::repeat_byte(0x10);
    let next_hash = B256::repeat_byte(0x11);
    let init_snap = Arc::new(BlockSnapshot {
        execution_epoch: 0,
        graph_generation: 0,
        block_number: 26_708_700,
        block_hash: base_hash,
        parent_hash: B256::repeat_byte(0x0f),
        timestamp_sec: 1_798_200_000,
        base_fee_per_gas_wei: 10_000_000_000,
        next_base_fee_wei: 10_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        static_topology: Arc::clone(&topo),
        quote_overlay: Arc::new(QuoteOverlay {
            block_number: 26_708_700,
            block_hash: base_hash,
            quotes,
            changed_edge_ids: BTreeSet::from(["edge-claim-usdc-weth".to_string()]),
            removed_edge_ids: BTreeSet::new(),
            disabled_edge_ids: BTreeSet::new(),
            token_to_weth_ratios: ratios,
            force_refresh_edge_ids: BTreeSet::new(),
        }),
    });

    let snapshots = Arc::new(BlockSnapshotStore::new(Arc::clone(&init_snap)));
    let r2_overlay = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots)));
    let block_feed = ReplayBlockFeed::from_headers_with_options(
        vec![BlockHeaderSummary {
            number: 26_708_701,
            hash: next_hash,
            parent_hash: base_hash,
            timestamp_sec: 1_798_200_012,
            base_fee_per_gas_wei: 10_000_000_000,
            gas_limit: 36_000_000,
            gas_used: 18_000_000,
            slot: Some(11_000_001),
        }],
        ReplayBlockFeedOptions {
            timing_mode: ReplayTimingMode::Sequential,
            validate_parent_chain: false,
            allow_synthetic_reorgs: false,
            ..ReplayBlockFeedOptions::default()
        },
    )
    .expect("build replay block feed");

    let now_ms = clock.now_unix_ms();
    let orderflow_events = vec![
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::StateStream,
            stream_name: "bombora".into(),
            tier: OrderflowStreamKind::StateStream.hot_pool_tier(),
            connection_epoch: 1,
            seq: 1,
            target_block: Some(26_708_702),
            received_at_ms: now_ms,
            payload: OrderflowPayload::StateStream(Box::new(StreamFrameSnapshot {
                stream_name: "bombora".into(),
                ws_url: "wss://example.invalid".into(),
                connection_epoch: 1,
                seq: 1,
                target_block: Some(26_708_702),
                target_slot: Some(11_000_002),
                fee_recipient: None,
                has_trusted_metadata: true,
                received_at_ms: now_ms as f64,
                earliest_expires_at_ms: (now_ms + 5_000) as f64,
                active_venue_count: 1,
                venues: Vec::new(),
                priced_addresses: vec![format!("{pool:#x}")],
                state_diff_addresses: Vec::new(),
                withdrawn_addresses: Vec::new(),
                conflicting_addresses: Vec::new(),
                merged_state_diff: BTreeMap::new(),
                state_diff_digest: format!("{:#x}", B256::repeat_byte(0x01)),
                slot_count: 0,
                venue_input_digests: None,
            })),
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::PublicMempool,
            stream_name: "public-mempool".into(),
            tier: OrderflowStreamKind::PublicMempool.hot_pool_tier(),
            connection_epoch: 1,
            seq: 2,
            target_block: Some(26_708_702),
            received_at_ms: now_ms,
            payload: OrderflowPayload::PublicMempool {
                tx_hash: B256::repeat_byte(0x21),
                from: owner,
                to: Some(pool),
                raw_tx: Bytes::from_static(&[0x02, 0xc0]),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::MevBlocker,
            stream_name: "mev-blocker".into(),
            tier: OrderflowStreamKind::MevBlocker.hot_pool_tier(),
            connection_epoch: 1,
            seq: 3,
            target_block: Some(26_708_702),
            received_at_ms: now_ms,
            payload: OrderflowPayload::MevBlocker {
                tx_hash: B256::repeat_byte(0x22),
                hint_json: "{}".into(),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::Servo,
            stream_name: "servo".into(),
            tier: OrderflowStreamKind::Servo.hot_pool_tier(),
            connection_epoch: 1,
            seq: 4,
            target_block: Some(26_708_702),
            received_at_ms: now_ms,
            payload: OrderflowPayload::Servo {
                order_id: "servo-1".into(),
                target_block: 26_708_702,
                raw_payload: "{}".into(),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::MevShare,
            stream_name: "mev-share".into(),
            tier: OrderflowStreamKind::MevShare.hot_pool_tier(),
            connection_epoch: 1,
            seq: 5,
            target_block: Some(26_708_702),
            received_at_ms: now_ms,
            payload: OrderflowPayload::MevShare {
                hint_hash: B256::repeat_byte(0x23),
                logs_json: "[]".into(),
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
        OrderflowEvent {
            stream_kind: OrderflowStreamKind::Claim,
            stream_name: "claim".into(),
            tier: OrderflowStreamKind::Claim.hot_pool_tier(),
            connection_epoch: 1,
            seq: 6,
            target_block: Some(26_708_702),
            received_at_ms: now_ms,
            payload: OrderflowPayload::Claim {
                claim_id: "claim-1".into(),
                target_contract: pool,
                target_block: 26_708_702,
            },
            cancel_token: Arc::new(AtomicBool::new(false)),
        },
    ];

    let orderflow_feed = UnifiedOrderflowFeed::from_events(
        vec![
            OrderflowStreamKind::StateStream,
            OrderflowStreamKind::PublicMempool,
            OrderflowStreamKind::MevBlocker,
            OrderflowStreamKind::Servo,
            OrderflowStreamKind::MevShare,
            OrderflowStreamKind::Claim,
        ],
        orderflow_events,
    );

    let mut telemetry_cfg = UnifiedTelemetryConfig::full_for_mode(
        RunDirContract::from_run_dir(&run_dir),
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        "d1-contract-7mode".to_string(),
        1,
    );
    telemetry_cfg.enable_flight_recorder_bin = false;
    let telemetry =
        Arc::new(UnifiedTelemetrySink::open_with_config(telemetry_cfg).expect("open telemetry"));

    let safety_config = LiveSafetyConfig {
        chain_id: 1,
        dry_run: true,
        broadcast_enabled: false,
        max_single_tx_eth_wei: U256::from(1_000_000_000_000_000_000u128),
        min_owner_eth_balance_wei: U256::from(100_000_000_000_000_000u128),
        max_gas_price_wei: U256::from(100_000_000_000u128),
        min_net_profit_wei: U256::from(1_000_000_000_000_000u128),
        require_pending_bounded_live_session: false,
        require_coinbase_tipper_deployed: false,
        enforce_standing_position_safety: true,
        require_trusted_metadata_for_wave: true,
        executor_address: executor,
        owner_address: owner,
        coinbase_tipper_address: tipper,
        authorized_run_dir: run_dir.to_string_lossy().into_owned(),
        protected_addresses: vec![executor, owner],
    };
    let wave_sink = Arc::new(DryRunWaveSink::new(
        1,
        "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
        safety_config.clone(),
    ));

    let mut core = SearcherCore {
        entry_mode: EntryMode::Replay,
        safety_config,
        clock: Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        snapshots: Arc::clone(&snapshots),
        r2_overlay,
        block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
        block_feed: Box::new(block_feed),
        orderflow_feed: Box::new(orderflow_feed),
        wave_sink,
        telemetry,
    };

    let evaluator = SevenModeAndClaimUnityEvaluator {
        expected_topo: Arc::clone(&topo),
        claim_token: usdc,
        weth,
        executor,
        seen_sources: Mutex::new(BTreeSet::new()),
        claim_compiled_calldata_hex: Mutex::new(None),
        claim_exit_edge_ids: Mutex::new(Vec::new()),
    };

    let summary = core
        .run_until_complete_with_evaluator(&evaluator)
        .await
        .expect("SearcherCore 7-mode run");

    assert_eq!(summary.block_events_processed, 1);
    assert_eq!(summary.orderflow_events_processed, 6);
    assert_eq!(summary.opportunity_tasks_dispatched, 7);
    assert!(summary.static_topology_ptr_reused_all);

    let expected_all_7 = BTreeSet::from([
        OpportunitySource::BlockScan,
        OpportunitySource::StateStream,
        OpportunitySource::PublicMempool,
        OpportunitySource::MevBlocker,
        OpportunitySource::Servo,
        OpportunitySource::MevShare,
        OpportunitySource::Claim,
    ]);
    assert_eq!(
        *evaluator.seen_sources.lock().expect("lock"),
        expected_all_7,
        "all 7 OpportunitySources must dispatch through ONE SearcherCore pipeline"
    );
    assert!(
        evaluator
            .claim_compiled_calldata_hex
            .lock()
            .expect("lock")
            .as_deref()
            .is_some_and(|cd| cd.starts_with("0x09c5eabe")),
        "Claim mode must compile BotVM calldata through shared mev-botvm::compile_plan"
    );
    assert_eq!(
        *evaluator.claim_exit_edge_ids.lock().expect("lock"),
        vec!["edge-claim-usdc-weth".to_string()]
    );

    let _ = fs::remove_dir_all(&run_dir);
}
