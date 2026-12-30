//! Wave R3 Convergence Architecture Contract Tests (`D1-B`, `D1-H`, `D2`, `D3`, `D4`, `D5`, `D6`, `D7`, `P0-5`, `P0-15`).
//!
//! Enforces:
//! 1. Source-level production invariants:
//!    - ZERO calls to retired legacy `joint_dfs` DFS functions across `mev-streams`, `mev-core`, `mev-bin`;
//!    - Sole seed-decision planner lives exclusively in `crates/mev-graph-enum/src/unified/seeds.rs`;
//!    - Single `SingleLegSelfHealer` (`r2_overlay/self_healer.rs`), single `QuoteVersionTracker`
//!      (`r2_overlay/quote_versions.rs`), zero direct SQLite state opens in `pricing`/`r2_overlay`
//!      (historical state served via `LoopbackRethHistoricalStateReader`), and single
//!      `UnifiedSeatSelector` entry (`mev-graph-enum`).
//! 2. Default `max_hops == 6` and exact stage caps (`224 -> 112 -> 28`) across `mev-graph-enum`
//!    and `mev-bin::env_config` (ZERO compile-time dependency on retired `hot_pipeline.rs` so
//!    `@integrator-2` can physically delete `hot_pipeline.rs` cleanly on Wave R4 merge!).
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
    BlockHeaderSummary, BlockSnapshot, BlockSnapshotStore, EdgeQuoteEntry, EntryMode,
    LiveSafetyConfig, OpportunitySource, OpportunityTask, OrderflowEvent, OrderflowPayload,
    OrderflowStreamKind, QuoteOverlay, ReplayTimingMode, RunDirContract, RuntimeClock,
    ShardedQuoteMap, StaticEdgeRecord, StaticTopology, StreamFrameSnapshot, TokenMarkRate,
    VirtualClock,
};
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
use mev_streams::block_feed::{ReplayBlockFeed, ReplayBlockFeedOptions};
use mev_streams::orderflow::UnifiedOrderflowFeed;
use mev_submitter::DryRunWaveSink;

#[allow(dead_code, unused_imports)]
#[path = "../src/cli.rs"]
mod cli;
#[allow(dead_code, unused_imports)]
#[path = "../src/env_config.rs"]
mod env_config;
#[allow(dead_code, unused_imports)]
#[path = "../src/bootstrap.rs"]
mod bootstrap;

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
        "pricing/r2_overlay must NOT open SQLite state fixtures directly (Cut 1 uses LoopbackRethHistoricalStateReader), found: {direct_sqlite_opens_in_pricing_or_r2:?}"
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
    // Audit A3: ZERO non-test `enumerate_with_frozen_closure_slices*` entrypoints in `joint_dfs.rs`
    // (all production enumeration routes strictly through `UnifiedEnumKernel` -> `closure.rs`).
    assert!(
        !joint_dfs_joined.contains("pub fn enumerate_with_frozen_closure_slices"),
        "joint_dfs.rs must have ZERO non-test `pub fn enumerate_with_frozen_closure_slices*` entrypoints"
    );
    assert!(
        !joint_dfs_joined.contains("fn enumerate_with_frozen_closure_slices"),
        "joint_dfs.rs must restrict retired `enumerate_with_frozen_closure_slices*` strictly to #[cfg(test)]"
    );

    // Audit A2: `coinbase_bribe.rs` delegates BotVM capability checks, calldata encoding/decoding,
    // uint24 encoding, and 0x15 profit-delta guard unwrapping to authoritative `mev_botvm`.
    let coinbase_bribe_joined: String =
        production_code_lines(&root.join("crates/mev-core/src/settlement/coinbase_bribe.rs"))
            .iter()
            .map(|(_, l)| l.as_str())
            .collect::<Vec<_>>()
            .join("\n");
    for required_delegation in [
        "mev_botvm::encoder::supports_botvm_native_coinbase_sweep(",
        "mev_botvm::encoder::supports_botvm_v3_fast_opcodes(",
        "mev_botvm::encoder::supports_botvm_v4_dynamic_opcodes(",
        "mev_botvm::encoder::supports_botvm_v5_dynamic_sweep(",
        "mev_botvm::encoder::uint24_to_bytes(",
        "mev_botvm::botvm_executor::build_execute_calldata(",
        "mev_botvm::botvm_executor::build_raw_execute_calldata(",
        "mev_botvm::encoder::decode_botvm_execute_script(",
        "mev_botvm::encoder::unwrap_top_level_profit_delta_guard(",
    ] {
        assert!(
            coinbase_bribe_joined.contains(required_delegation),
            "coinbase_bribe.rs must delegate to authoritative {required_delegation}"
        );
    }
    for forbidden_dup in [
        "fn read_abi_safe_usize_word(",
        "fn execute_raw_selector(",
        "fn fast_valid_hex_to_vec(",
    ] {
        assert!(
            !coinbase_bribe_joined.contains(forbidden_dup),
            "coinbase_bribe.rs must not re-implement duplicated BotVM helper {forbidden_dup}"
        );
    }

    // Audit A4: ZERO hand-rolled `fn keccak_f1600` anywhere in `crates/mev-submitter/src/`
    // (all Keccak-256 hashing delegates to `alloy_primitives::keccak256`).
    let mut submitter_files = Vec::new();
    collect_rs_files(&root.join("crates/mev-submitter/src"), &mut submitter_files);
    assert!(
        !submitter_files.is_empty(),
        "must discover mev-submitter production Rust source files"
    );
    for path in &submitter_files {
        let rel = path
            .strip_prefix(&root)
            .expect("strip root")
            .to_string_lossy()
            .replace('\\', "/");
        for (lineno, line) in production_code_lines(path) {
            assert!(
                !line.contains("fn keccak_f1600"),
                "hand-rolled fn keccak_f1600 forbidden in mev-submitter ({rel}:{lineno}: {line}); use alloy_primitives::keccak256"
            );
        }
    }
    let keccak_joined: String =
        production_code_lines(&root.join("crates/mev-submitter/src/keccak.rs"))
            .iter()
            .map(|(_, l)| l.as_str())
            .collect::<Vec<_>>()
            .join("\n");
    assert!(
        keccak_joined.contains("alloy_primitives::keccak256("),
        "mev-submitter/src/keccak.rs must delegate to alloy_primitives::keccak256"
    );

    // Audit A1: retired `crates/mev-revm/src/inproc_revm.rs` MUST NOT exist on disk, and
    // ZERO `inproc_revm` / `InProcessRevmEngine` references may exist across `crates/*/src/`.
    let inproc_revm_path = root.join("crates/mev-revm/src/inproc_revm.rs");
    assert!(
        !inproc_revm_path.exists(),
        "retired crates/mev-revm/src/inproc_revm.rs MUST remain physically deleted (Audit A1)!"
    );
    for path in &prod_files {
        let rel = path
            .strip_prefix(&root)
            .expect("strip root")
            .to_string_lossy()
            .replace('\\', "/");
        for (lineno, line) in production_code_lines(path) {
            assert!(
                !line.contains("inproc_revm") && !line.contains("InProcessRevmEngine"),
                "zero references to retired inproc_revm / InProcessRevmEngine allowed in production src ({rel}:{lineno}: {line})"
            );
            assert!(
                !line.contains("BootstrapClaimOpportunityProvider"),
                "duplicate BootstrapClaimOpportunityProvider forbidden in production src ({rel}:{lineno}: {line}); use mev_core::evaluator::ReadyClaimOpportunityProvider"
            );
            if !rel.starts_with("crates/mev-revm/") {
                assert!(
                    !line.contains("fn decode_raw_eip2718_tx"),
                    "duplicate EIP-2718 decoder fn decode_raw_eip2718_tx forbidden outside crates/mev-revm/ ({rel}:{lineno}: {line}); use mev_revm::victim_tx::decode_signed_raw_tx"
                );
            }
        }
    }

    // 2. Wave R4 (`D2` + `P1-04` gone forever): retired `hot_pipeline.rs` MUST NOT exist on disk,
    //    and ZERO references to `hot_pipeline` may exist anywhere in `crates/*/src/`.
    let hot_path = root.join("crates/mev-core/src/hot_pipeline.rs");
    assert!(
        !hot_path.exists(),
        "retired crates/mev-core/src/hot_pipeline.rs MUST be physically deleted in Wave R4!"
    );
    for path in &prod_files {
        let rel = path
            .strip_prefix(&root)
            .expect("strip root")
            .to_string_lossy()
            .replace('\\', "/");
        for (lineno, line) in production_code_lines(path) {
            assert!(
                !line.contains("hot_pipeline"),
                "zero references to retired hot_pipeline allowed in production src ({rel}:{lineno}: {line})"
            );
        }
    }

    // 3. ZERO `NoopOpportunityEvaluator` in production `crates/mev-bin/src/{main.rs,bootstrap.rs}`:
    //    production `live | replay` paths MUST wire real `UnifiedOpportunityEvaluator`,
    //    `LiveMultiChannelWaveSink` / `DryRunWaveSink`, and 6-stream / Replay `OrderflowFeed`s!
    for rel in ["crates/mev-bin/src/main.rs", "crates/mev-bin/src/bootstrap.rs"] {
        let lines = production_code_lines(&root.join(rel));
        let joined: String = lines.iter().map(|(_, l)| l.as_str()).collect::<Vec<_>>().join("\n");
        assert!(
            !joined.contains("NoopOpportunityEvaluator"),
            "{rel} must have ZERO NoopOpportunityEvaluator in production code"
        );
        assert!(
            !joined.contains(".run_until_complete()"),
            "{rel} must dispatch via run_until_complete_with_evaluator, never un-evaluated run_until_complete()"
        );
    }
    let boot_joined: String = production_code_lines(&root.join("crates/mev-bin/src/bootstrap.rs"))
        .iter()
        .map(|(_, l)| l.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        boot_joined.contains("UnifiedOpportunityEvaluator::new("),
        "bootstrap.rs must construct real UnifiedOpportunityEvaluator"
    );
    assert!(
        boot_joined.contains("LiveMultiChannelWaveSink::new_multi_channel("),
        "bootstrap.rs must construct unified multi-channel LiveMultiChannelWaveSink for Stage-6.5-gated broadcast"
    );
    assert!(
        boot_joined.contains("LiveSafetyRuntimeState::for_live_broadcast("),
        "P0-12 lock-out: bootstrap.rs must construct verified safety state via LiveSafetyRuntimeState::for_live_broadcast"
    );
    assert!(
        boot_joined.contains("GuardedOverlayQuoteVersionSyncSink::new("),
        "P0-09 lock-out: bootstrap.rs must wire GuardedOverlayQuoteVersionSyncSink directly onto StateStreamFeedConfig"
    );
    assert!(
        boot_joined.contains("ReplayOrderflowFeed::from_input_journal("),
        "bootstrap.rs must wire single-pipeline ReplayOrderflowFeed::from_input_journal for replay mode"
    );
    assert!(
        boot_joined.contains("AsyncInputJournalWriter::open_default("),
        "bootstrap.rs must wire AsyncInputJournalWriter::open_default for live InputJournal recording"
    );
    assert!(
        boot_joined.contains("LoopbackRethHistoricalStateReader::new("),
        "bootstrap.rs must wire LoopbackRethHistoricalStateReader for Cut-1 replay StateAt(N-1)"
    );
    assert!(
        !boot_joined.contains("OfflineSqliteStateFixture")
            && !boot_joined.contains("StateDbReadRecorder")
            && !boot_joined.contains("finalize_recorded_tape")
            && !boot_joined.contains("delta_rows_by_block"),
        "Cut-1 lock-out: legacy SQLite fixture / read-recorder / tape / delta_rows_by_block must stay physically deleted"
    );
    // Astra #2 Closure permanent lock-out guards in `bootstrap.rs`:
    assert!(
        !boot_joined.contains("fn reanchor_engine_for_parent"),
        "P0-03 lock-out: fake reanchor_engine_for_parent() MUST remain physically deleted"
    );
    assert!(
        !boot_joined.contains("LiveSafetyRuntimeState::for_dry_run"),
        "P0-12 lock-out: LiveSafetyRuntimeState::for_dry_run MUST NEVER be used in bootstrap.rs"
    );
    assert!(
        !boot_joined.contains("ProbeCommitPolicy::PreserveExisting"),
        "P0-05 lock-out: ProbeCommitPolicy::PreserveExisting MUST NOT be hardcoded in bootstrap.rs"
    );
    assert!(
        !boot_joined.contains("non-fatal eth_getLogs"),
        "P0-04 lock-out: non-fatal eth_getLogs swallow MUST NOT exist in bootstrap.rs"
    );
    assert!(
        !boot_joined.contains("enabled_channels.first()"),
        "P0-14 lock-out: enabled_channels.first() truncation MUST NOT exist in bootstrap.rs"
    );
    assert!(
        !boot_joined.contains("struct MultiChannelWaveSinkRouter"),
        "P0-14 lock-out: duplicate MultiChannelWaveSinkRouter must remain deleted in favor of LiveMultiChannelWaveSink::new_multi_channel"
    );
    assert!(
        !boot_joined.contains("fn admit_l0_edge_probe_result"),
        "P0-01 lock-out: duplicate admit_l0_edge_probe_result must remain deleted in favor of mev_core::pricing::admit_l0_probe_outcome"
    );
    assert!(
        boot_joined.contains("run_cold_start_multi_hop_pricing(")
            && boot_joined.contains("restore_snapshot_for_parent("),
        "P0-01/P0-03 lock-out: bootstrap.rs must delegate directly to L0PricingEngine canonical multi-hop cold-start and parent snapshot restore"
    );
    assert!(
        boot_joined.contains("ProbeCommitPolicy::ReplaceAll"),
        "P0-05 lock-out: bootstrap.rs must publish refreshed R2 probes via ProbeCommitPolicy::ReplaceAll"
    );
    assert!(
        boot_joined.contains("sync_onchain_nonce("),
        "P0-13 lock-out: bootstrap.rs must sync on-chain pending nonce into live WaveSink"
    );
    // Astra #2 Round 2 (`r5p-bin-ci`) permanent lock-out guards:
    assert!(
        !boot_joined.contains("if cfg.entry_mode == EntryMode::Live && cfg.fresh_prices && shared_revm.has_mdbx"),
        "P0-01 lock-out: live --fresh-prices MUST NEVER silently skip cold-start when shared_revm.has_mdbx is false"
    );
    assert!(
        boot_joined.contains("open_mdbx_startup_on_bulk_pool(")
            && boot_joined.contains("assert_mdbx_ro_thread_allowed(MdbxThreadPolicy::StrictPoolOnly)"),
        "P0-02 lock-out: MDBX startup open/tip/bytecode MUST execute inside shared_bulk_pool().install(...) with StrictPoolOnly"
    );
    assert!(
        !boot_joined.contains("let _ = r2.overlay_store().apply_snapshot(")
            && !boot_joined.contains("let _ = store.apply_snapshot("),
        "P0-09 lock-out: R2SyncedOrderflowFeed MUST NEVER ignore apply_snapshot(frame) rejection"
    );
    assert!(
        !boot_joined.contains("wallet_balance_wei: Some(boot.safety_config.min_owner_eth_balance_wei)"),
        "P0-11 lock-out: UnifiedEvaluatorConfig.wallet_balance_wei MUST NEVER be hardcoded to min_owner_eth_balance_wei"
    );
    assert!(
        !boot_joined.contains("check_tokens.len() < 8") && !boot_joined.contains(".take(8)"),
        "P0-12 lock-out: standing position verification MUST inspect ALL configured funding & settlement tokens (zero 8-token cap)"
    );
    assert!(
        boot_joined.contains("bounded-session-state.json")
            && boot_joined.contains("load_or_init_bounded_session_state("),
        "P0-12 lock-out: bounded live session state MUST persist and reload across restarts"
    );
    // C13.1 permanent live-wiring & P0-2 preflight lock-out guards in `bootstrap.rs`:
    assert!(
        boot_joined.contains("\"block-scan\"") && boot_joined.contains("\"blockscan\""),
        "C13.1 Fix 1 lock-out: is_known_non_state_stream_label must match BOTH \"block-scan\" and \"blockscan\""
    );
    assert!(
        boot_joined.contains("fallback_head_block: Some(Arc::clone(&boot.shared_head_block))")
            && boot_joined.contains("shared_head.store(head_block, Ordering::Release)"),
        "C13.1 Fix 2 lock-out: ServoFeedConfig must wire live fallback_head_block updated on canonical on_snapshot_committed"
    );
    assert!(
        boot_joined.contains("wss://searchers.mevblocker.io")
            && !boot_joined.contains("https://rpc.mevblocker.io"),
        "C13.1/R1-P0-1 Fix 3 lock-out: MEV_BLOCKER_RPC_URL default must be wss://searchers.mevblocker.io (never user RPC https://rpc.mevblocker.io)"
    );
    assert!(
        boot_joined.contains("if total_spent != *last")
            && boot_joined.contains("spend_sync.sync_spend_state_with_budget("),
        "C13.1 Fix 4 lock-out: BoundedSessionSpendPersister must sync reconciled spend refunds (!= *last) and LiveHeadReconciler must invoke spend_sync after reconcile_onchain_head"
    );
    assert!(
        boot_joined.contains("assert_live_broadcast_state_stream_builder_routes_ready("),
        "C13.1 P0-2 lock-out: live broadcast preflight and wave sink builder must fail fast when Bombora State-Stream lacks BOMBORA_RELAY_URL"
    );
    // C12.3A permanent lock-out guards in `bootstrap.rs` & `pricing/coordinator.rs`:
    assert!(
        !boot_joined.contains("leg_program_cache")
            && !boot_joined.contains("fn compile_edge_subscript_calldata"),
        "C12.3A Dedup #2 lock-out: duplicate leg_program_cache / compile_edge_subscript_calldata MUST remain deleted in favor of shared ReadySelectorExecutionLegSession"
    );
    for retired_l0_type in [
        "PoolStateCache",
        "MdbxSingleLegQuoter",
        "RevmSingleLegQuoter",
        "PinnedRevmExecutor",
        "LiveMdbxStateBackend",
    ] {
        assert!(
            !boot_joined.contains(retired_l0_type),
            "C12.3A Dedup #1/#3 lock-out: production bootstrap.rs MUST NOT instantiate or reference retired {retired_l0_type}; route strictly through mev-revm DirtyEvm + StateDb::BlockReadCache"
        );
    }
    assert!(
        boot_joined.contains("run_dirty_edges_inproc_with_hint(")
            && boot_joined.contains("run_cold_start_forward_propagation_pricing("),
        "C12.3A/Cut-1 lock-out: bootstrap.rs must route L0 quoting through run_dirty_edges_inproc_with_hint and cold-start through run_cold_start_forward_propagation_pricing"
    );
    // C12.3C permanent lock-out guards (`FastPath > DeepTail`, guarded 3-round BF_MAX,
    // `[l0-readset]` pre-dedup & target scoping, and `probeRefresh` zero O(|disabled|) scans):
    assert!(
        boot_joined.contains("filter_discovered_l0_readsets_with_touch_index(")
            && boot_joined.contains("has_existing_binding(")
            && boot_joined.contains("targeted_manager_edges="),
        "C12.3C Fix A lock-out: bootstrap.rs must deduplicate [l0-readset] against TouchIndex::has_existing_binding and log targeted_manager_edges breakdown"
    );
    assert!(
        !boot_joined.contains(".chain(next_snapshot.quote_overlay.disabled_edge_ids.iter())")
            && !boot_joined.contains("disabled_prefix_edges"),
        "C12.3C Fix B lock-out: bootstrap.rs MUST NOT scan cumulative 134k disabled_edge_ids in build_commit_meta_for_snapshot or IncrementalPrefixCacheState"
    );
    // C12.3C-2 P5 incremental enum-table cutover lock-out guards (`bootstrap.rs` + `searcher_core.rs`):
    assert!(
        boot_joined.contains("UnifiedEnumTable::rebuild_next_block_from_prev(")
            && boot_joined.contains("committed_enum_table")
            && boot_joined.contains("pending_enum_table")
            && boot_joined.contains("fn prepare_snapshot_enum_table(")
            && boot_joined.contains("fn on_snapshot_discarded("),
        "C12.3C-2 P5 lock-out: ProductionBlockPricer in bootstrap.rs must wire committed-vs-pending UnifiedEnumTable::rebuild_next_block_from_prev via prepare_snapshot_enum_table and on_snapshot_discarded"
    );
    let searcher_core_joined: String =
        production_code_lines(&root.join("crates/mev-core/src/searcher_core.rs"))
            .iter()
            .map(|(_, l)| l.as_str())
            .collect::<Vec<_>>()
            .join("\n");
    assert!(
        searcher_core_joined.contains("prepare_snapshot_enum_table(")
            && searcher_core_joined.contains("UnifiedEnumTable::rebuild_next_block_from_prev(")
            && searcher_core_joined.contains("on_snapshot_discarded("),
        "C12.3C-2 P5 lock-out: searcher_core.rs must invoke BlockHeadPricer::prepare_snapshot_enum_table, P5 rebuild_next_block_from_prev fallback, and on_snapshot_discarded on superseded/rejected cutovers"
    );
    let compute_pool_joined: String =
        production_code_lines(&root.join("crates/mev-revm/src/compute_pool.rs"))
            .iter()
            .map(|(_, l)| l.as_str())
            .collect::<Vec<_>>()
            .join("\n");
    assert!(
        compute_pool_joined.contains("pub fn has_higher_priority_pending_for_lane(")
            && compute_pool_joined.contains("pub const fn fast_path(")
            && compute_pool_joined.contains("pub const fn deep_tail("),
        "C12.3C Deliverable #1 lock-out: compute_pool.rs must expose continuous FIFO FastPath > DeepTail lane priority API"
    );
    let coord_joined: String =
        production_code_lines(&root.join("crates/mev-core/src/pricing/coordinator.rs"))
            .iter()
            .map(|(_, l)| l.as_str())
            .collect::<Vec<_>>()
            .join("\n");
    assert!(
        coord_joined.contains("pub fn build_token_to_weth_ratios(")
            && coord_joined.contains("passes_mark_round_trip_cap("),
        "C12.3A/C12.3C lock-out: pricing/coordinator.rs must expose build_token_to_weth_ratios and guard BF_MAX marks with passes_mark_round_trip_cap (<= 1.25)"
    );
    let main_joined: String = production_code_lines(&root.join("crates/mev-bin/src/main.rs"))
        .iter()
        .map(|(_, l)| l.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        main_joined.contains("static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;"),
        "main.rs must preserve unconditional MiMalloc global allocator"
    );
    assert!(
        main_joined.contains("let onchain_atomic_denominator = 0u64;")
            && main_joined.contains("ReplayBlockFeed::from_input_journal(")
            && main_joined.contains("disable_wall_deadlines"),
        "Cut-1 lock-out: main.rs must keep onchain_atomic_denominator = 0 when unmeasured, wire ReplayBlockFeed::from_input_journal, and propagate disable_wall_deadlines"
    );

    // 4. ZERO `mev_core::hot_pipeline` imports anywhere in `crates/mev-bin/**`.
    let mut bin_all_rs = Vec::new();
    collect_rs_files(&root.join("crates/mev-bin"), &mut bin_all_rs);
    for path in &bin_all_rs {
        let rel = path
            .strip_prefix(&root)
            .expect("strip root")
            .to_string_lossy()
            .replace('\\', "/");
        for (lineno, line) in production_code_lines(path) {
            assert!(
                !line.starts_with("use mev_core::hot_pipeline"),
                "mev-bin must have ZERO imports of retired mev_core::hot_pipeline ({rel}:{lineno}: {line})"
            );
        }
    }
}

#[test]
fn p0_5_default_max_hops_6_and_stage_caps_across_enum_and_env_config() {
    // 1. Canonical mev-graph-enum constants (`224 -> 112 -> 28`, default `6` hops).
    assert_eq!(DEFAULT_UNIFIED_MAX_HOPS, 6);
    assert_eq!(DEFAULT_UNIFIED_RAW_SEARCH_CAP, 224);
    assert_eq!(DEFAULT_UNIFIED_SCAN_CAP, 112);
    assert_eq!(DEFAULT_UNIFIED_MAX_SEATS, 28);

    // 2. Canonical `UnifiedEnumTable` / `UnifiedEnumKernel` default caps verified (`224 -> 112 -> 28`, 6 hops).
    const {
        assert!(DEFAULT_UNIFIED_RAW_SEARCH_CAP >= DEFAULT_UNIFIED_SCAN_CAP);
        assert!(DEFAULT_UNIFIED_SCAN_CAP >= DEFAULT_UNIFIED_MAX_SEATS);
    }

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

    // Also drive ALL 7 modes through the REAL production `mev_core::UnifiedOpportunityEvaluator`
    // sharing the EXACT SAME `SearcherCore`, `BlockSnapshotStore`, `R2OverlayCoordinator`,
    // `DryRunWaveSink`, and `UnifiedTelemetrySink`!
    let revm_core = Arc::new(
        mev_revm::revm_core::RevmCoreInner::new_memory_only_inproc(2).expect("inproc revm"),
    );
    let unified_eval = mev_core::UnifiedOpportunityEvaluator::new(
        mev_core::UnifiedEvaluatorConfig {
            chain_id: 1,
            executor_address: executor,
            owner_address: owner,
            weth_address: weth,
            funding_tokens: vec![weth],
            ..mev_core::UnifiedEvaluatorConfig::default()
        },
        revm_core,
        None,
        None,
        None,
    );
    let snapshots2 = Arc::new(BlockSnapshotStore::new(Arc::clone(&init_snap)));
    let r2_overlay2 = Arc::new(R2OverlayCoordinator::new(Arc::clone(&snapshots2)));
    let block_feed2 = ReplayBlockFeed::from_headers_with_options(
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
    .expect("build replay block feed 2");
    let orderflow_feed2 = UnifiedOrderflowFeed::from_events(
        vec![
            OrderflowStreamKind::StateStream,
            OrderflowStreamKind::PublicMempool,
            OrderflowStreamKind::MevBlocker,
            OrderflowStreamKind::Servo,
            OrderflowStreamKind::MevShare,
            OrderflowStreamKind::Claim,
        ],
        vec![
            OrderflowEvent {
                stream_kind: OrderflowStreamKind::StateStream,
                stream_name: "bombora".into(),
                tier: OrderflowStreamKind::StateStream.hot_pool_tier(),
                connection_epoch: 1,
                seq: 11,
                target_block: Some(26_708_702),
                received_at_ms: now_ms,
                payload: OrderflowPayload::StateStream(Box::new(StreamFrameSnapshot {
                    stream_name: "bombora".into(),
                    ws_url: "wss://example.invalid".into(),
                    connection_epoch: 1,
                    seq: 11,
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
                seq: 12,
                target_block: Some(26_708_702),
                received_at_ms: now_ms,
                payload: OrderflowPayload::PublicMempool {
                    tx_hash: B256::repeat_byte(0x31),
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
                seq: 13,
                target_block: Some(26_708_702),
                received_at_ms: now_ms,
                payload: OrderflowPayload::MevBlocker {
                    tx_hash: B256::repeat_byte(0x32),
                    hint_json: "{}".into(),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            },
            OrderflowEvent {
                stream_kind: OrderflowStreamKind::Servo,
                stream_name: "servo".into(),
                tier: OrderflowStreamKind::Servo.hot_pool_tier(),
                connection_epoch: 1,
                seq: 14,
                target_block: Some(26_708_702),
                received_at_ms: now_ms,
                payload: OrderflowPayload::Servo {
                    order_id: "servo-2".into(),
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
                seq: 15,
                target_block: Some(26_708_702),
                received_at_ms: now_ms,
                payload: OrderflowPayload::MevShare {
                    hint_hash: B256::repeat_byte(0x33),
                    logs_json: "[]".into(),
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            },
            OrderflowEvent {
                stream_kind: OrderflowStreamKind::Claim,
                stream_name: "claim".into(),
                tier: OrderflowStreamKind::Claim.hot_pool_tier(),
                connection_epoch: 1,
                seq: 16,
                target_block: Some(26_708_702),
                received_at_ms: now_ms,
                payload: OrderflowPayload::Claim {
                    claim_id: "claim-2".into(),
                    target_contract: pool,
                    target_block: 26_708_702,
                },
                cancel_token: Arc::new(AtomicBool::new(false)),
            },
        ],
    );
    let mut run_dir2 = std::env::temp_dir();
    run_dir2.push(format!("mev_d1_contract_7mode_unified_{}", std::process::id()));
    let _ = fs::remove_dir_all(&run_dir2);
    fs::create_dir_all(&run_dir2).expect("mkdir run_dir2");
    let mut telemetry_cfg2 = UnifiedTelemetryConfig::full_for_mode(
        RunDirContract::from_run_dir(&run_dir2),
        Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        "d1-contract-7mode-unified".to_string(),
        1,
    );
    telemetry_cfg2.enable_flight_recorder_bin = false;
    let telemetry2 =
        Arc::new(UnifiedTelemetrySink::open_with_config(telemetry_cfg2).expect("open telemetry2"));
    let safety_config2 = LiveSafetyConfig {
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
        authorized_run_dir: run_dir2.to_string_lossy().into_owned(),
        protected_addresses: vec![executor, owner],
    };
    let wave_sink2 = Arc::new(DryRunWaveSink::new(
        1,
        "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
        safety_config2.clone(),
    ));
    let mut core2 = SearcherCore {
        entry_mode: EntryMode::Replay,
        safety_config: safety_config2,
        clock: Arc::clone(&clock) as Arc<dyn RuntimeClock>,
        snapshots: snapshots2,
        r2_overlay: r2_overlay2,
        block_pricer: Box::new(ZeroCopyOverlayCarryPricer),
        block_feed: Box::new(block_feed2),
        orderflow_feed: Box::new(orderflow_feed2),
        wave_sink: wave_sink2,
        telemetry: telemetry2,
    };
    let summary2 = core2
        .run_until_complete_with_evaluator(&unified_eval)
        .await
        .expect("SearcherCore 7-mode run with REAL UnifiedOpportunityEvaluator");
    assert_eq!(summary2.opportunity_tasks_dispatched, 7);
    let unified_sources: BTreeSet<OpportunitySource> = unified_eval
        .metrics()
        .snapshot_records()
        .into_iter()
        .map(|r| r.source)
        .collect();
    assert_eq!(
        unified_sources, expected_all_7,
        "all 7 modes MUST execute through REAL UnifiedOpportunityEvaluator"
    );

    let _ = fs::remove_dir_all(&run_dir2);
    let _ = fs::remove_dir_all(&run_dir);
}

#[test]
fn g05_production_assembly_l0_002weth_r2_revm_multihop_coldstart_and_fail_closed_broadcast() {
    use clap::Parser;
    use mev_contracts::{JournalRunIdentity, WaveChannelKind};
    use mev_core::pricing::{EdgeProbeRequest, EdgeProbeResult, L0EdgeQuoter};
    use mev_core::r2_overlay::ProbeCommitPolicy;
    use mev_core::ready::{
        ActivationDocument, ClaimInstanceRow, LoadedReadyRuntime, ReadyEdgeMeta,
        ReadyTopologyBundle, SelectorFamilyCatalog, WETH_ADDRESS,
    };
    use mev_core::searcher_core::HeadPricingRequest;
    use mev_core::touch::{
        EdgeTouchBindingsHeader, EdgeTouchBindingsTable, ProductionTouchedScopes, TouchIndex,
        EDGE_TOUCH_BINDINGS_FORMAT, TOUCH_BINDINGS_SCHEMA_VERSION, TOUCH_BINDINGS_SEMANTICS,
    };
    use mev_selector_vm::definition::SelectorNativeCatalog;
    use serde_json::Value;
    use std::collections::{HashMap, HashSet};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicU8, Ordering};
    use std::time::Duration;

    let venues_dir = workspace_root().join("listener/src/searcher/venues/selector-native");
    assert!(
        venues_dir.is_dir(),
        "selector-native venues dir missing at {}",
        venues_dir.display()
    );

    let weth = WETH_ADDRESS;
    let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
    let usdt = address!("dac17f958d2ee523a2206206994597c13d831ec7");
    let token_x = address!("3333333333333333333333333333333333333333");
    let prop_pool = address!("1111111111111111111111111111111111111111");
    let claim_target = address!("2222222222222222222222222222222222222222");
    let pool_a = address!("4444444444444444444444444444444444444441");
    let pool_b = address!("4444444444444444444444444444444444444442");
    let pool_c = address!("4444444444444444444444444444444444444443");

    let prop_edge_id = "edge:propamm:0x9908fc8b:weth-usdc".to_string();
    let prop_instance_key = format!("0x9908fc8b:{prop_pool:#x}:{weth:#x}:{usdc:#x}");

    let mk_swap_edge = |edge_id: &str, pool: Address, tin: Address, tout: Address| StaticEdgeRecord {
        edge_id: edge_id.to_string(),
        pool_address: pool,
        token_in: tin,
        token_out: tout,
        instance_key: format!("0x022c0d9f:{pool:#x}:{tin:#x}:{tout:#x}"),
        state_resource_key: format!("{pool:#x}"),
        conflict_resources: vec![format!("{pool:#x}")],
        is_standby: false,
        is_protocol: false,
        conversion: true,
        leaves_standing_position: false,
        slot_kind: "swap".to_string(),
        protocol_action: None,
        edge_kind: "swap".to_string(),
    };

    let static_topology = StaticTopology::build(
        1,
        "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167",
        B256::repeat_byte(0x42),
        vec![
            StaticEdgeRecord {
                edge_id: prop_edge_id.clone(),
                pool_address: prop_pool,
                token_in: weth,
                token_out: usdc,
                instance_key: prop_instance_key.clone(),
                state_resource_key: format!("{prop_pool:#x}"),
                conflict_resources: vec![format!("{prop_pool:#x}")],
                is_standby: true,
                is_protocol: false,
                conversion: true,
                leaves_standing_position: false,
                slot_kind: "swap".to_string(),
                protocol_action: None,
                edge_kind: "swap".to_string(),
            },
            mk_swap_edge("g05:weth->usdt", pool_a, weth, usdt),
            mk_swap_edge("g05:usdt->weth", pool_a, usdt, weth),
            mk_swap_edge("g05:usdt->x", pool_b, usdt, token_x),
            mk_swap_edge("g05:x->weth", pool_c, token_x, weth),
            mk_swap_edge("g05:partial-fill-decoy", pool_b, weth, usdt),
        ],
    );

    let edge_meta = vec![ReadyEdgeMeta {
        edge_id: prop_edge_id.clone(),
        selector: "0x9908fc8b".to_string(),
        adapter_id: "selector-native-0x9908fc8b".to_string(),
        pool_address: prop_pool,
        pool_id: None,
        pool_namespace: None,
        token_in: weth,
        token_out: usdc,
        wire_token_in: weth,
        wire_token_out: usdc,
        has_legacy_execution_assets: false,
        slot_kind: "swap".to_string(),
        protocol_action: None,
        edge_kind: "swap".to_string(),
        leaves_standing_position: false,
        conversion: true,
        state_resource_key: format!("{prop_pool:#x}"),
        resources: vec![format!("{prop_pool:#x}")],
        instance_key: prop_instance_key,
        conflict_key: format!("{prop_pool:#x}"),
        conflict_resources: vec![format!("{prop_pool:#x}")],
        is_standby: true,
        hook_data: None,
        observed_params: vec![
            ("descriptor.token0".to_string(), format!("{usdc:#x}")),
            ("descriptor.token1".to_string(), format!("{weth:#x}")),
        ],
    }];

    let claim_instances = vec![ClaimInstanceRow {
        claim_instance_key: format!("0xbc25cf77:{claim_target:#x}:{usdc:#x}"),
        family_id: "selector-bc25cf77".to_string(),
        chain_id: 1,
        selector: "0xbc25cf77".to_string(),
        target: claim_target,
        pool_namespace: None,
        pool_id: None,
        token_out: usdc,
        observations: 8,
    }];

    let family_catalog =
        SelectorFamilyCatalog::load_from_dir(&venues_dir, None).expect("SelectorFamilyCatalog");
    let touched_scopes =
        ProductionTouchedScopes::compile(&family_catalog).expect("ProductionTouchedScopes");
    let scoped_touch_bindings = EdgeTouchBindingsTable {
        header: EdgeTouchBindingsHeader {
            format: EDGE_TOUCH_BINDINGS_FORMAT.to_string(),
            schema_version: TOUCH_BINDINGS_SCHEMA_VERSION,
            binding_semantics: TOUCH_BINDINGS_SEMANTICS.to_string(),
            engine_fingerprint: "0".repeat(64),
            touched_digest_by_selector: BTreeMap::new(),
            chain_id: Some(1),
            anchor_block_hash: None,
            source_edges_sha256: "0".repeat(64),
            from_block: 26_708_683,
            to_block: 26_708_683,
            row_count: 0,
            bound_edge_count: 0,
            quarantined_edge_count: 0,
            total_extra_touches: 0,
            total_extra_resource_keys: 0,
        },
        sha256: "0".repeat(64),
        seen_edge_keys: HashSet::new(),
        quarantined_edge_keys: BTreeSet::new(),
        sql_extra_pool_touches: HashMap::new(),
        sql_extra_resource_keys: HashMap::new(),
        dynamic_binding_checks: HashMap::new(),
    };
    let touch_index = TouchIndex::build(
        &[],
        Some(&scoped_touch_bindings),
        &family_catalog,
        &touched_scopes,
        &claim_instances,
        None,
        None,
        false,
    )
    .expect("TouchIndex");

    let ready_rt = Arc::new(LoadedReadyRuntime {
        topology: ReadyTopologyBundle {
            release_sha256: "0".repeat(64),
            l1_family_fingerprint:
                "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167".to_string(),
            runtime_input_edge_sha256: B256::repeat_byte(0x42),
            ready24_input_sha256: "1".repeat(64),
            continuation_identity:
                "8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562".to_string(),
            total_sql_edges: 6,
            disabled_edge_count: 0,
            not_conversion_edge_count: 0,
            unavailable_enabled_count: 0,
            retained_standby_count: 1,
            static_topology: Arc::clone(&static_topology),
            edge_meta,
            standby_edge_keys: BTreeSet::from([prop_edge_id.clone()]),
            standby_edges_by_pool: BTreeMap::from([(prop_pool, vec![prop_edge_id.clone()])]),
            verified_call_targets: BTreeMap::new(),
            funding_tokens: vec![weth, usdc],
            funding_assets: Vec::new(),
            program_bindings: BTreeMap::new(),
            activation: ActivationDocument {
                active_selectors: vec!["0x9908fc8b".to_string(), "0xbc25cf77".to_string()],
                excluded_by_selector: BTreeMap::new(),
                family_env: BTreeMap::new(),
                discovery_to_block: Some(26_708_683),
                discovery_hash: None,
                acceptance_gate_mode: None,
                acceptance_source: None,
                acceptance_warnings: Vec::new(),
            },
            scoped_touch_bindings,
            claim_instances,
            claim_bindings: None,
            claim_touch_bindings: None,
        },
        catalog: family_catalog,
        touched_scopes,
        touch_index,
        verified_release_file_count: 1,
        load_elapsed_ms: 1,
    });

    // Local loopback mock Reth JSON-RPC server (0 external network, 0 Alchemy CU).
    let anvil0_pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    let anvil0_addr = mev_submitter::derive_signer_address(anvil0_pk).expect("anvil0 addr");
    let wrong_owner = address!("9999999999999999999999999999999999999999");
    let tipper_hex = format!(
        "0x{}",
        alloy_primitives::hex::encode(mev_submitter::COINBASE_TIPPER_RUNTIME_BYTES)
    );
    let owner_word_ok = format!(
        "0x000000000000000000000000{}",
        alloy_primitives::hex::encode(anvil0_addr.as_slice())
    );
    let owner_word_bad = format!(
        "0x000000000000000000000000{}",
        alloy_primitives::hex::encode(wrong_owner.as_slice())
    );
    let zero_word = format!("0x{}", "00".repeat(32));
    // 0.02 WETH = 20_000_000_000_000_000 wei (> DEFAULT_MAX_EXECUTOR_STANDING_WETH_WEI = 0.01 WETH).
    let nonzero_word = format!("0x{:064x}", 20_000_000_000_000_000u128);

    let fault_mode = Arc::new(AtomicU8::new(0));
    let fm_bg = Arc::clone(&fault_mode);
    let stop_rpc = Arc::new(AtomicBool::new(false));
    let stop_bg = Arc::clone(&stop_rpc);
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback rpc");
    let rpc_url = format!("http://{}", listener.local_addr().expect("local_addr"));
    listener.set_nonblocking(true).expect("set_nonblocking");
    let rpc_handle = std::thread::spawn(move || {
        while !stop_bg.load(Ordering::Acquire) {
            match listener.accept() {
                Ok((mut stream, _)) => {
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
                                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                        header_end = Some(pos + 4);
                                        let hdr_str = String::from_utf8_lossy(&buf[..pos]);
                                        for line in hdr_str.lines() {
                                            if let Some((k, v)) = line.split_once(':') {
                                                if k.trim().eq_ignore_ascii_case("content-length") {
                                                    content_len =
                                                        v.trim().parse::<usize>().unwrap_or(0);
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
                    let req: Value = serde_json::from_slice(body_slice).unwrap_or(Value::Null);
                    let mode = fm_bg.load(Ordering::Acquire);
                    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
                    let resp = match method {
                        "eth_getLogs" => serde_json::json!({"jsonrpc":"2.0","id":1,"result":[]}),
                        "eth_getBalance" => {
                            let bal_hex = if mode == 5 {
                                "0x1bc16d674ec80000" // 2.0 ETH (> 0.2 ETH cap)
                            } else {
                                "0x214e8348c4f0000" // 0.15 ETH (within [0.1, 0.2] ETH)
                            };
                            serde_json::json!({"jsonrpc":"2.0","id":1,"result":bal_hex})
                        }
                        "eth_call" => {
                            let data = req["params"][0]["data"].as_str().unwrap_or("");
                            if data.starts_with("0x8da5cb5b") {
                                let out = if mode == 1 {
                                    &owner_word_bad
                                } else {
                                    &owner_word_ok
                                };
                                serde_json::json!({"jsonrpc":"2.0","id":1,"result":out})
                            } else {
                                let out = if mode == 3 {
                                    &nonzero_word
                                } else {
                                    &zero_word
                                };
                                serde_json::json!({"jsonrpc":"2.0","id":1,"result":out})
                            }
                        }
                        "eth_getCode" => {
                            let out = if mode == 2 { "0x" } else { tipper_hex.as_str() };
                            serde_json::json!({"jsonrpc":"2.0","id":1,"result":out})
                        }
                        "eth_blockNumber" => {
                            serde_json::json!({"jsonrpc":"2.0","id":1,"result":"0x197848b"})
                        }
                        "eth_getTransactionCount" => {
                            if mode == 4 {
                                serde_json::json!({"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"nonce err"}})
                            } else {
                                serde_json::json!({"jsonrpc":"2.0","id":1,"result":"0x4d"})
                            }
                        }
                        _ => serde_json::json!({"jsonrpc":"2.0","id":1,"result":null}),
                    };
                    let body = serde_json::to_string(&resp).unwrap_or_else(|_| "{}".into());
                    let http = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(http.as_bytes());
                    let _ = stream.flush();
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break,
            }
        }
    });

    struct ContractReadyProvider {
        rt: Arc<LoadedReadyRuntime>,
    }
    impl bootstrap::ReadyTopologyProvider for ContractReadyProvider {
        fn load(
            &self,
            cfg: &env_config::ResolvedRuntimeConfig,
        ) -> Result<bootstrap::ReadyBootstrapReport, String> {
            Ok(bootstrap::ReadyBootstrapReport {
                topology: Arc::clone(&self.rt.topology.static_topology),
                loaded_runtime: Some(Arc::clone(&self.rt)),
                identity: JournalRunIdentity {
                    release_commit: "729c7db1".to_string(),
                    l0_pricing_kernel_id: self.rt.topology.continuation_identity.clone(),
                    l1_family_fingerprint: self.rt.topology.l1_family_fingerprint.clone(),
                    runtime_input_edge_sha256: alloy_primitives::hex::encode(
                        self.rt.topology.runtime_input_edge_sha256.as_slice(),
                    ),
                    botvm_address: format!("{:#x}", cfg.safety_config.executor_address),
                    botvm_code_hash: format!("0x{}", "22".repeat(32)),
                },
                package_root: None,
                expected_edge_rows: 6,
                admitted_edge_count: 6,
                standby_edge_count: 1,
                verified_call_target_count: 0,
                funding_token_count: 2,
                claim_rows: 1,
                anchor_block: 26_708_683,
                cutoff_hash: B256::repeat_byte(0xaa),
                active_selectors: vec!["0x9908fc8b".to_string(), "0xbc25cf77".to_string()],
                verified_files: Vec::new(),
                verified_release_file_count: 1,
                ready_load_elapsed_ms: 1,
            })
        }
    }
    struct ContractSelectorProvider {
        venues_dir: PathBuf,
    }
    impl bootstrap::SelectorVmProvider for ContractSelectorProvider {
        fn initialize(
            &self,
            cfg: &env_config::ResolvedRuntimeConfig,
            ready: &bootstrap::ReadyBootstrapReport,
        ) -> Result<bootstrap::SelectorVmBootstrapReport, String> {
            let catalog = SelectorNativeCatalog::load_from_dir(&self.venues_dir)?;
            let registry = catalog.to_registry(Some(cfg.entry_mode));
            let folding = catalog.build_call_folding_policy();
            Ok(bootstrap::SelectorVmBootstrapReport {
                family_count: ready.active_selectors.len(),
                catalog_family_count: catalog.families.len(),
                folding_wrapper_targets: folding.wrapper_targets.len(),
                folding_stateless_routers: folding.stateless_routers.len(),
                registry_fingerprint_sha256: registry.compute_fingerprint_sha256(),
                l1_family_fingerprint: ready.identity.l1_family_fingerprint.clone(),
                catalog: Some(Arc::new(catalog)),
                folding_policy: Some(Arc::new(folding)),
            })
        }
    }

    // 1. Exercise REAL `build_production_runtime_components` assembly (L0 0.02 WETH + R2::with_revm
    //    + shared RevmCoreInner + registered PropAMM probes + Claim provider + ReplaceAll cutover).
    let run_dir = std::env::temp_dir().join(format!(
        "mev_g05_prod_assembly_{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&run_dir);
    fs::create_dir_all(&run_dir).expect("mkdir run_dir");
    let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
    let fresh_fail_dir = run_dir.join("fresh-fail-closed");
    fs::create_dir_all(&fresh_fail_dir).expect("mkdir fresh_fail_dir");
    let cli_dry_fresh_no_mdbx = cli::Cli::try_parse_from([
        "mev-searcher",
        "live",
        "--run-dir",
        fresh_fail_dir.to_str().expect("utf8"),
        "--dry-run",
        "--expected-release-sha256",
        pinned_sha,
        "--rpc-url",
        rpc_url.as_str(),
    ])
    .expect("parse live dry-run fresh");
    let cfg_dry_fresh = match cli_dry_fresh_no_mdbx.command {
        cli::Command::Live(args) => {
            env_config::resolve_live_config(&args, &env_config::MapEnv::default()).expect("cfg")
        }
        _ => unreachable!(),
    };
    let ready_provider = ContractReadyProvider {
        rt: Arc::clone(&ready_rt),
    };
    let selector_provider = ContractSelectorProvider {
        venues_dir: venues_dir.clone(),
    };
    let boot_fresh =
        bootstrap::bootstrap_ready_and_telemetry(&cfg_dry_fresh, &ready_provider, &selector_provider)
            .expect("bootstrap_ready_and_telemetry fresh");
    assert!(
        bootstrap::build_production_runtime_components(&cfg_dry_fresh, &boot_fresh).is_err(),
        "P0-01/G-05: Live --fresh-prices (default) without readable MDBX MUST fail closed!"
    );

    let cli_dry = cli::Cli::try_parse_from([
        "mev-searcher",
        "live",
        "--run-dir",
        run_dir.to_str().expect("utf8"),
        "--dry-run",
        "--no-fresh-prices",
        "--expected-release-sha256",
        pinned_sha,
        "--rpc-url",
        rpc_url.as_str(),
    ])
    .expect("parse live dry-run");
    let cfg_dry = match cli_dry.command {
        cli::Command::Live(args) => {
            env_config::resolve_live_config(&args, &env_config::MapEnv::default()).expect("cfg")
        }
        _ => unreachable!(),
    };
    let boot = bootstrap::bootstrap_ready_and_telemetry(&cfg_dry, &ready_provider, &selector_provider)
        .expect("bootstrap_ready_and_telemetry");
    let mut components =
        bootstrap::build_production_runtime_components(&cfg_dry, &boot).expect("prod components");

    assert_eq!(
        components.evaluator.config().wallet_balance_wei,
        None,
        "P0-11/G-05: UnifiedEvaluatorConfig.wallet_balance_wei MUST be None (never min_owner_eth_balance_wei)"
    );

    assert_eq!(
        components.reference_weth_input_wei,
        U256::from(20_000_000_000_000_000u128),
        "G-05: L0PricingEngine MUST be pinned to 0.02 WETH"
    );
    let probe_exec = components
        .r2_overlay
        .probe_executor()
        .expect("G-05: R2OverlayCoordinator::with_revm must have probe_executor().is_some()");
    assert!(Arc::ptr_eq(probe_exec.revm_core(), &components.shared_revm_core));
    assert!(Arc::ptr_eq(components.evaluator.revm_core(), &components.shared_revm_core));
    assert!(components.registered_probe_audit.succeeded_edges >= 1);
    assert!(components.claim_provider_attached);

    let next_hdr = BlockHeaderSummary {
        number: 26_708_684,
        hash: B256::repeat_byte(0xbb),
        parent_hash: B256::repeat_byte(0xaa),
        timestamp_sec: 1_798_200_012,
        base_fee_per_gas_wei: 10_000_000_000,
        gas_limit: 36_000_000,
        gas_used: 18_000_000,
        slot: Some(11_000_001),
    };
    let transition = components.r2_overlay.on_new_head(&next_hdr, boot.clock.as_ref());
    let prev_snap = components.r2_overlay.current_snapshot();
    let priced = components
        .block_pricer
        .price_block(
            &HeadPricingRequest {
                prev_snapshot: &prev_snap,
                header: &next_hdr,
                execution_epoch: transition.execution_epoch,
                is_reorg: false,
                replaced_hash: None,
                force_refresh_keys: &transition.force_refresh_keys,
            },
            boot.clock.as_ref(),
        )
        .expect("ProductionBlockPricer::price_block");
    assert!(
        matches!(
            priced.commit_meta.probe_commit_policy,
            Some(ProbeCommitPolicy::DeltaPatch { .. }) | Some(ProbeCommitPolicy::ReplaceAll)
        ),
        "G-05/P0-05: block cutover MUST publish probes atomically via DeltaPatch or ReplaceAll, got {:?}",
        priced.commit_meta.probe_commit_policy
    );
    let commit = components
        .r2_overlay
        .commit_block_snapshot(priced.next_snapshot, priced.commit_meta)
        .expect("commit");
    assert!(commit.static_topology_ptr_reused);
    components
        .block_pricer
        .on_snapshot_committed(commit.block_hash, commit.graph_generation);
    assert_eq!(
        boot.shared_head_block.load(Ordering::Acquire),
        next_hdr.number,
        "C13.1 Fix 2: ProductionBlockPricer::on_snapshot_committed must advance boot.shared_head_block for Servo fallback_head_block"
    );

    // 2. Non-empty cold-start multi-hop FORWARD propagation (`WETH -> USDT -> X -> WETH`)
    //    with shared partial-fill rejection and exact reverse WETH marks (`P0-01` / `G-05`)!
    struct ContractMultiHopQuoter;
    impl L0EdgeQuoter for ContractMultiHopQuoter {
        fn probe_edge(
            &self,
            req: &EdgeProbeRequest,
            _clock: &dyn RuntimeClock,
        ) -> Result<EdgeProbeResult, String> {
            if req.edge_id == "g05:partial-fill-decoy" {
                return Ok(EdgeProbeResult {
                    amount_in_raw: req.amount_in_raw,
                    amount_out_raw: Some(req.amount_in_raw),
                    amount_spent_raw: Some(req.amount_in_raw / U256::from(2u64)),
                    evm_revert_observed: false,
                    unsupported: false,
                    disable_for_run: false,
                    gas_used: 0,
                });
            }
            Ok(EdgeProbeResult {
                amount_in_raw: req.amount_in_raw,
                amount_out_raw: Some(req.amount_in_raw),
                amount_spent_raw: Some(req.amount_in_raw),
                evm_revert_observed: false,
                unsupported: false,
                disable_for_run: false,
                gas_used: 0,
            })
        }
    }
    let cold = bootstrap::run_cold_start_forward_propagation_pricing(
        &static_topology,
        26_708_684,
        B256::repeat_byte(0xbb),
        &bootstrap::production_l0_pricing_config(),
        "g05-cont",
        B256::repeat_byte(0x42),
        &BTreeMap::new(),
        &ContractMultiHopQuoter,
        boot.clock.as_ref(),
        bootstrap::COLD_START_FORWARD_MAX_HOPS,
    )
    .expect("G-05: multi-hop forward propagation succeeds");
    assert_eq!(cold.quote_map.len(), 4, "all 4 healthy WETH->USDT->X->WETH edges must be quoted");
    assert!(cold.quote_map.contains_key("g05:weth->usdt"));
    assert!(cold.quote_map.contains_key("g05:usdt->weth"));
    assert!(cold.quote_map.contains_key("g05:usdt->x"));
    assert!(cold.quote_map.contains_key("g05:x->weth"));
    assert!(!cold.quote_map.contains_key("g05:partial-fill-decoy"));
    assert!(cold.disabled_edge_ids.contains("g05:partial-fill-decoy"));
    assert!(cold.token_to_weth_ratios.contains_key(&usdt));
    assert!(cold.token_to_weth_ratios.contains_key(&token_x));

    // 3. Strict fail-closed broadcast safety rejection (`P0-12`, `P0-13`, `P0-14`, `G-05`)!
    let bc_dir = run_dir.join("broadcast");
    let rel_dir = run_dir.join("rel");
    fs::create_dir_all(&bc_dir).expect("mkdir bc_dir");
    fs::create_dir_all(&rel_dir).expect("mkdir rel_dir");
    let sess_path = run_dir.join("session.json");
    fs::write(
        &sess_path,
        r#"{"sessionId":"sess-g05-001","maxBlocks":10,"maxSpendWei":"100000000000000000","expiresAtMs":4102444800000,"armed":true}"#,
    )
    .expect("write session");
    let owner_hex = format!("{anvil0_addr:#x}");
    let cli_bc = cli::Cli::try_parse_from([
        "mev-searcher",
        "live",
        "--run-dir",
        bc_dir.to_str().expect("utf8"),
        "--broadcast",
        "--confirm-stage65-broadcast",
        "--release-dir",
        rel_dir.to_str().expect("utf8"),
        "--expected-release-sha256",
        pinned_sha,
        "--botvm-owner",
        owner_hex.as_str(),
        "--coinbase-tipper",
        "0x1111111111111111111111111111111111111111",
        "--rpc-url",
        rpc_url.as_str(),
        "--channels",
        "builder-bundle,mev-share,mev-blocker,servo",
        "--bounded-live-session",
        sess_path.to_str().expect("utf8"),
    ])
    .expect("parse broadcast cli");
    let cfg_bc = match cli_bc.command {
        cli::Command::Live(args) => {
            env_config::resolve_live_config(&args, &env_config::MapEnv::default()).expect("cfg_bc")
        }
        _ => unreachable!(),
    };
    let boot_bc =
        bootstrap::bootstrap_ready_and_telemetry(&cfg_bc, &ready_provider, &selector_provider)
            .expect("boot_bc");
    let r2_bc = Arc::new(R2OverlayCoordinator::new(Arc::clone(&boot_bc.snapshots)));
    let env_bc = env_config::MapEnv::default()
        .with("SEARCHER_PRIVATE_KEY", anvil0_pk)
        .with("SEARCHER_BUILDER_STATE_STREAM_URLS", "titan-eu")
        .with("MEV_BLOCKER_API_KEY", "g05-blocker")
        .with("SERVO_API_KEY", "g05-servo");

    // C13.1 P0-2: Missing `BOMBORA_RELAY_URL` when Bombora State-Stream is enabled MUST fail closed!
    let env_bc_bombora_missing = env_config::MapEnv::default()
        .with("SEARCHER_PRIVATE_KEY", anvil0_pk)
        .with("MEV_BLOCKER_API_KEY", "g05-blocker")
        .with("SERVO_API_KEY", "g05-servo");
    let err_bombora = match bootstrap::build_production_wave_sink_with_env(
        &cfg_bc,
        &boot_bc,
        Arc::clone(&r2_bc),
        &env_bc_bombora_missing,
    ) {
        Err(e) => e,
        Ok(_) => panic!("C13.1 P0-2: default Bombora State-Stream without BOMBORA_RELAY_URL MUST fail closed"),
    };
    assert!(
        err_bombora.contains("BOMBORA_RELAY_URL"),
        "C13.1 P0-2: expected BOMBORA_RELAY_URL error, got '{err_bombora}'"
    );

    // 3a. Fail-closed rejections across ALL safety proofs:
    for (mode_num, expected_substr) in [
        (1u8, "executor owner()"),
        (2u8, "coinbase tipper"),
        (3u8, "standing balance"),
        (4u8, "pending nonce"),
        (5u8, "wallet cap"),
    ] {
        fault_mode.store(mode_num, Ordering::Release);
        let err = match bootstrap::build_production_wave_sink_with_env(
            &cfg_bc,
            &boot_bc,
            Arc::clone(&r2_bc),
            &env_bc,
        ) {
            Err(e) => e,
            Ok(_) => panic!("G-05 broadcast safety fault mode {mode_num} MUST fail closed"),
        };
        assert!(
            err.contains(expected_substr),
            "mode {mode_num}: expected '{expected_substr}' in '{err}'"
        );
    }

    // 3b. Valid real on-chain proofs succeed with ALL 4/4 channels wired and pending nonce 77 synced!
    fault_mode.store(0, Ordering::Release);
    let built_bc = bootstrap::build_production_wave_sink_with_env(
        &cfg_bc,
        &boot_bc,
        Arc::clone(&r2_bc),
        &env_bc,
    )
    .expect("G-05 valid real broadcast safety proofs must succeed");
    assert_eq!(built_bc.synced_onchain_nonce, Some(0x4d));
    assert_eq!(
        built_bc.wired_channels,
        vec![
            WaveChannelKind::BuilderBundle,
            WaveChannelKind::MevShare,
            WaveChannelKind::MevBlocker,
            WaveChannelKind::Servo,
        ]
    );

    stop_rpc.store(true, Ordering::Release);
    let _ = rpc_handle.join();
    let _ = fs::remove_dir_all(&run_dir);
}

#[tokio::test]
async fn g03_shared_canonical_record_writer_telemetry_to_replay_reader_roundtrip_all_five_kinds() {
    use mev_contracts::{
        AsyncInputJournalWriter, FeeRecipientSpec, InputJournalHeader, InputJournalRecord,
        InputJournalRecordKind, InputJournalSource, OrderflowFeed, ReplayTimingMode,
        StateStreamEndpointConfig,
    };
    use mev_streams::orderflow::{ReplayOrderflowFeed, ReplayOrderflowOptions};

    let run_dir = std::env::temp_dir().join(format!(
        "mev_g03_input_journal_roundtrip_{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&run_dir);
    fs::create_dir_all(&run_dir).expect("mkdir run_dir");
    let journal_path = run_dir.join("input-journal.zst");

    let base_wall_ms = 1_766_620_000_000u64;
    let clock = Arc::new(VirtualClock::new(base_wall_ms));
    let ep = StateStreamEndpointConfig {
        stream_name: "bombora".into(),
        ws_url: "wss://us-rpc.bombora.build/ws?token=DO_NOT_LEAK".into(),
        ws_headers: BTreeMap::from([("Authorization".into(), "Bearer SECRET".into())]),
        fee_recipient_spec: FeeRecipientSpec::DefaultCoinbase,
        venue_ttl_ms: 5_000,
        strict_wire_protocol: false,
    };
    let header = InputJournalHeader::new(
        "g03-input-journal-roundtrip",
        1,
        "cut1-g03",
        "0".repeat(64),
        "1".repeat(64),
        "2".repeat(64),
        base_wall_ms,
        &[ep],
        Vec::new(),
    );
    assert!(
        !header.state_stream_endpoints[0]
            .scrubbed_ws_url
            .contains("DO_NOT_LEAK"),
        "InputJournalHeader must scrub credentials/query tokens"
    );

    let writer = AsyncInputJournalWriter::open_default(&journal_path, header)
        .expect("open AsyncInputJournalWriter");

    let h_raw = B256::repeat_byte(0x51);
    let h_rpc = B256::repeat_byte(0x52);
    let h_mb = B256::repeat_byte(0x53);
    let h_ms = B256::repeat_byte(0x55);
    let head_block = 26_708_900u64;

    // 1. StateStream Connect + raw WS frame
    writer.try_record(InputJournalRecord {
        mono_ns: 1_000_000,
        wall_ms: base_wall_ms + 1,
        source: InputJournalSource::StateStream("bombora".into()),
        kind: InputJournalRecordKind::Connect,
        payload: Vec::new(),
    });
    let ss_wire = format!(
        "{{\"venues\":[{{\"maker\":\"M1\",\"quoteAddress\":\"0x00000003f1ec2379e79f58e12ec6c4f51ee92149\",\"blockNumber\":{},\"slot\":1001,\"timestamp\":{},\"pricedAddresses\":[\"0x00000003f1ec2379e79f58e12ec6c4f51ee92149\"],\"stateOverride\":{{\"0xda7afeed021eafc1c1af9c362de477dad0396b81\":{{\"stateDiff\":{{\"0x0000000000000000000000000000000000000000000000000000000000000001\":\"0x0000000000000000000000000000000000000000000000000000000000000007\"}}}}}}}}]}}",
        head_block + 1,
        base_wall_ms + 2,
    );
    writer.try_record(InputJournalRecord {
        mono_ns: 2_000_000,
        wall_ms: base_wall_ms + 2,
        source: InputJournalSource::StateStream("bombora".into()),
        kind: InputJournalRecordKind::WsText,
        payload: ss_wire.into_bytes(),
    });

    // 2. PublicMempool raw WS tx + hash-only eth_getTransactionByHash RPC JSON
    let mp_ws = serde_json::json!({
        "jsonrpc": "2.0",
        "method": "eth_subscription",
        "params": {
            "subscription": "0xsub1",
            "result": {
                "hash": format!("{h_raw:#x}"),
                "from": "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
                "to": "0x2222222222222222222222222222222222222222",
                "raw": "0x02f804deadbeef"
            }
        }
    })
    .to_string();
    writer.try_record(InputJournalRecord {
        mono_ns: 3_000_000,
        wall_ms: base_wall_ms + 3,
        source: InputJournalSource::PublicMempool,
        kind: InputJournalRecordKind::WsText,
        payload: mp_ws.into_bytes(),
    });
    let mp_rpc = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "result": {
            "hash": format!("{h_rpc:#x}"),
            "from": "0x1111111111111111111111111111111111111111",
            "to": "0x3333333333333333333333333333333333333333",
            "input": "0x12345678",
            "value": "0x3e8",
            "gas": "0x33450",
            "maxFeePerGas": "0x5d21dba00",
            "nonce": "0xb"
        }
    })
    .to_string();
    writer.try_record(InputJournalRecord {
        mono_ns: 4_000_000,
        wall_ms: base_wall_ms + 4,
        source: InputJournalSource::PublicMempool,
        kind: InputJournalRecordKind::RpcTxByHashJson,
        payload: mp_rpc.into_bytes(),
    });

    // 3. MEV-Blocker raw WS text
    let mb_ws = serde_json::json!({
        "jsonrpc": "2.0",
        "method": "eth_subscription",
        "params": {
            "subscription": "0xmb1",
            "result": {
                "hash": format!("{h_mb:#x}"),
                "txs": ["0x02f8"]
            }
        }
    })
    .to_string();
    writer.try_record(InputJournalRecord {
        mono_ns: 5_000_000,
        wall_ms: base_wall_ms + 5,
        source: InputJournalSource::MevBlocker,
        kind: InputJournalRecordKind::WsText,
        payload: mb_ws.into_bytes(),
    });

    // 4. Servo raw WS text (JSON-RPC `eth_subscription` notification)
    let servo_ws = serde_json::json!({
        "jsonrpc": "2.0",
        "method": "eth_subscription",
        "params": {
            "subscription": "0xsub_sv",
            "result": {
                "orderId": "servo-99",
                "targetBlock": head_block + 1,
                "txs": ["0x02f9"]
            }
        }
    })
    .to_string();
    writer.try_record(InputJournalRecord {
        mono_ns: 6_000_000,
        wall_ms: base_wall_ms + 6,
        source: InputJournalSource::Servo,
        kind: InputJournalRecordKind::WsText,
        payload: servo_ws.into_bytes(),
    });

    // 5. MEV-Share raw SSE frame
    let ms_sse = format!(
        "data: {{\"hash\":\"{h_ms:#x}\",\"logs\":[{{\"address\":\"0x4444444444444444444444444444444444444444\"}}]}}\n\n"
    );
    writer.try_record(InputJournalRecord {
        mono_ns: 7_000_000,
        wall_ms: base_wall_ms + 7,
        source: InputJournalSource::MevShare,
        kind: InputJournalRecordKind::SseChunk,
        payload: ms_sse.into_bytes(),
    });

    writer
        .flush_and_close()
        .expect("flush_and_close AsyncInputJournalWriter");

    // Feed `input-journal.zst` straight into `ReplayOrderflowFeed::from_input_journal`
    // (driving the EXACT SAME live decoders & advancing shared `VirtualClock`).
    let mut feed = ReplayOrderflowFeed::from_input_journal(
        &journal_path,
        ReplayOrderflowOptions {
            timing_mode: ReplayTimingMode::Sequential,
            ..ReplayOrderflowOptions::default()
        }
        .with_deterministic_clock(Arc::clone(&clock)),
    )
    .expect("open ReplayOrderflowFeed::from_input_journal");

    let mut replayed = Vec::new();
    while let Some(ev) = feed.next_event(clock.as_ref()).await {
        replayed.push(ev);
    }
    assert_eq!(
        replayed.len(),
        6,
        "StateStream + PublicMempool(WS + RPC) + MevBlocker + Servo + MevShare must all roundtrip losslessly through InputJournal -> live decoders"
    );
    assert!(matches!(
        &replayed[0].payload,
        OrderflowPayload::StateStream(snap) if snap.stream_name == "bombora" && snap.target_block == Some(head_block + 1)
    ));
    assert!(matches!(
        &replayed[1].payload,
        OrderflowPayload::PublicMempool { tx_hash, .. } if *tx_hash == h_raw
    ));
    assert!(matches!(
        &replayed[2].payload,
        OrderflowPayload::SimulatedCall(s) if s.tx_hash == h_rpc && s.nonce == 11
    ));
    assert!(matches!(
        &replayed[3].payload,
        OrderflowPayload::MevBlocker { tx_hash, .. } if *tx_hash == h_mb
    ));
    assert!(matches!(
        &replayed[4].payload,
        OrderflowPayload::Servo { order_id, target_block, .. } if order_id == "servo-99" && *target_block == head_block + 1
    ));
    assert!(matches!(
        &replayed[5].payload,
        OrderflowPayload::MevShare { hint_hash, .. } if *hint_hash == h_ms
    ));
    assert_eq!(
        clock.now_unix_ms(),
        base_wall_ms + 7,
        "deterministic VirtualClock must advance strictly to the final record wall_ms"
    );

    let _ = fs::remove_dir_all(&run_dir);
}

#[test]
fn cut2_competitor_pipeline_and_dead_stubs_lockout_guards() {
    let root = workspace_root();

    // 1. Cut-2 C4 Rust lock-out: ZERO dead competitor fields (`onchain_winner_tx`,
    //    `postmortem_verdict`) or empty report generators (`gap-report-v2`, `wide-cap-2000`)
    //    anywhere in production `mev-contracts`, `mev-core`, or `mev-bin` sources.
    let mut prod_files = Vec::new();
    for crate_dir in [
        "crates/mev-contracts/src",
        "crates/mev-core/src",
        "crates/mev-bin/src",
    ] {
        collect_rs_files(&root.join(crate_dir), &mut prod_files);
    }
    assert!(
        !prod_files.is_empty(),
        "must discover production Rust sources for Cut-2 lock-out scan"
    );
    let forbidden_rust_tokens = [
        "onchain_winner_tx",
        "postmortem_verdict",
        "gap-report-v2",
        "wide-cap-2000",
        "write_gap_report_v2",
        "write_wide_cap_2000_recall",
        "GapReportV2",
        "WideCap2000RecallReport",
        "measure_wide_cap_2000_recall_for_target_route",
    ];
    for path in &prod_files {
        let rel = path
            .strip_prefix(&root)
            .expect("strip root")
            .to_string_lossy()
            .replace('\\', "/");
        for (lineno, line) in production_code_lines(path) {
            for pat in forbidden_rust_tokens {
                assert!(
                    !line.contains(pat),
                    "Cut-2 lock-out: retired symbol/artifact '{pat}' must remain deleted from production src ({rel}:{lineno}: {line})"
                );
            }
        }
    }

    // 2. Cut-2 C1-C7 Python lock-out: unified scripts exist and have ZERO legacy checkpoint
    //    synthesis or hardcoded PropAMM maker pool tables.
    let cut2_scripts = [
        "scripts/checkpoint-audit.py",
        "scripts/competitor_classifier.py",
        "scripts/compare_runs.py",
        "scripts/reth_exporter.py",
    ];
    let forbidden_py_tokens = [
        "synthesize_legacy_checkpoints",
        "KNOWN_PROPAMM_POOL_TO_MAKER",
    ];
    for rel in cut2_scripts {
        let script_path = root.join(rel);
        assert!(
            script_path.is_file(),
            "Cut-2 lock-out: required unified script missing: {rel}"
        );
        let text = fs::read_to_string(&script_path)
            .unwrap_or_else(|e| panic!("read {rel}: {e}"));
        for pat in forbidden_py_tokens {
            assert!(
                !text.contains(pat),
                "Cut-2 lock-out: retired '{pat}' must remain deleted from {rel}"
            );
        }
    }

    // 3. Cut-2 C5/C6 lock-out: deleted legacy comparison/accounting scripts remain absent.
    for deleted_script in [
        "scripts/tape-ab-compare.sh",
        "scripts/audit-live-run-accounting.mjs",
        "scripts/census-gap.sh",
    ] {
        assert!(
            !root.join(deleted_script).exists(),
            "Cut-2 lock-out: retired legacy script MUST remain physically deleted: {deleted_script}"
        );
    }

    // 4. Cut-2 Section 7 singleton `canonical_pools` preservation lock-out.
    let boot_joined: String = production_code_lines(&root.join("crates/mev-bin/src/bootstrap.rs"))
        .iter()
        .map(|(_, l)| l.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        boot_joined.contains("StaticTopology::build_with_pool_ids("),
        "Cut-2 Section 7 lock-out: bootstrap.rs must preserve pool_id_by_edge_id via StaticTopology::build_with_pool_ids"
    );
    let eval_joined: String = production_code_lines(&root.join("crates/mev-core/src/evaluator.rs"))
        .iter()
        .map(|(_, l)| l.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        eval_joined.contains("build_canonical_pools_for_edges("),
        "Cut-2 Section 7 lock-out: evaluator.rs must format singleton canonical_pools via build_canonical_pools_for_edges"
    );
}
