//! Pure-Rust single-binary MEV Searcher (`mev-searcher`).
//!
//! Hard invariants enforced across Wave R0-B..R5 (ADR-002, ADR-005, ADR-008, ADR-009):
//! - UNCONDITIONAL `#[global_allocator] static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;`
//!   (NEVER behind any cfg/feature flag — prevents silent regression to glibc ptmalloc2).
//! - 3 synchronized entrypoints (`live`, `replay`, `accept`) compiled into the SAME binary,
//!   flowing through ONE shared `bootstrap_ready_and_telemetry` pipeline, ONE unified
//!   `UnifiedTelemetrySink`, mandatory injected `RuntimeClock`, and Stage 6.5.4 ordered 5-step
//!   `SIGTERM` graceful shutdown.

#![forbid(unsafe_code)]

mod bootstrap;
mod cli;
mod env_config;
mod shutdown;
mod smoke;

use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use alloy_primitives::{B256, U256};
use clap::Parser;
use mev_contracts::{BlockFeed, BlockHeaderSummary, EntryMode, TelemetryAndJournal};
use mev_core::accept::{
    evaluate_enforce_active_baseline, run_protocol_acceptance, ProtocolAcceptanceConfig,
};
use mev_core::evaluator::ReplayDiscipline;
use mev_core::searcher_core::SearcherRunOptions;
use mev_core::SearcherCore;
use mev_selector_vm::definition::SelectorNativeCatalog;
use mev_streams::block_feed::{LiveBlockFeedConfig, ReplayBlockFeedOptions};
use mev_streams::{AcceptBlockFeed, LiveBlockFeed, ReplayBlockFeed};

use crate::bootstrap::{
    aggregate_replay_gap_and_recall_metrics, bootstrap_ready_and_telemetry,
    build_production_orderflow_feed_with_r2, build_production_runtime_components,
    finalize_recorded_tape, locate_tape_or_fixture_sqlite_path, resolve_selector_native_root,
    SealedStage0ReadyProvider, WorkspaceSelectorVmProvider,
};
use crate::cli::{Cli, Command};
use crate::env_config::{
    resolve_accept_config, resolve_live_config, resolve_replay_config, EnvSource, ProcessEnv,
    ResolvedRuntimeConfig,
};
use crate::shutdown::{maybe_hold_for_signal, run_with_ordered_sigterm_shutdown};

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

/// Resolves the authoritative PRIOR active selector set for `--enforce-active` (matching TS
/// `protocol-acceptance-test.ts:6678-6691`, NEVER using the current run's post-filter output
/// `report.activation.active_selectors` which only contains passing selectors!).
///
/// Precedence:
/// 1. `MEV_ACCEPTANCE_ORIG_ACTIVE` env var (when set, even if empty);
/// 2. Prior input package's `selector-activation.json` / `acceptance/activation.json` (`activeSelectors`);
/// 3. Enabled adapted catalog families from `venues_root` (`SelectorNativeCatalog`).
fn resolve_prior_active_selectors(
    orig_active_env: Option<&BTreeSet<String>>,
    sealed_package_dir: &Path,
    acceptance_root: Option<&Path>,
    venues_root: &Path,
) -> Result<BTreeSet<String>, String> {
    if let Some(env_set) = orig_active_env {
        return Ok(env_set.clone());
    }

    let mut activation_candidates = Vec::new();
    if let Some(root) = acceptance_root {
        activation_candidates.push(root.join("selector-activation.json"));
        activation_candidates.push(root.join("activation.json"));
    }
    activation_candidates.push(sealed_package_dir.join("acceptance").join("selector-activation.json"));
    activation_candidates.push(sealed_package_dir.join("acceptance").join("activation.json"));
    activation_candidates.push(sealed_package_dir.join("selector-activation.json"));

    for path in activation_candidates {
        if path.is_file() {
            let text = fs::read_to_string(&path)
                .map_err(|e| format!("read prior activation '{}': {e}", path.display()))?;
            let val: serde_json::Value = serde_json::from_str(&text)
                .map_err(|e| format!("parse prior activation '{}': {e}", path.display()))?;
            if let Some(arr) = val.get("activeSelectors").and_then(serde_json::Value::as_array) {
                let mut set = BTreeSet::new();
                for item in arr {
                    if let Some(s) = item.as_str() {
                        set.insert(s.trim().to_ascii_lowercase());
                    }
                }
                return Ok(set);
            }
        }
    }

    let catalog = SelectorNativeCatalog::load_from_dir(venues_root)?;
    let mut active = BTreeSet::new();
    for bundle in catalog.families.values() {
        if bundle.is_adapted()
            && bundle
                .activation
                .as_ref()
                .map(|a| a.enabled)
                .unwrap_or(false)
        {
            active.insert(bundle.selector.to_ascii_lowercase());
        }
    }
    Ok(active)
}

/// Evaluates fail-closed `--enforce-active` failures against the EXACT required baseline
/// (`prior_active_selectors ∩ explicit_selector_filter`) (P0-14).
///
/// Any prior-active selector in the required baseline that is MISSING from the report, unrun,
/// or not `"PASS"` MUST enter `failed` and exit non-zero!
fn compute_enforce_active_failures<'a, I>(
    statuses: I,
    prior_active: &BTreeSet<String>,
    selector_filters: &[String],
    _enforce_active: bool,
) -> Vec<String>
where
    I: IntoIterator<Item = (&'a str, &'a str)>,
{
    evaluate_enforce_active_baseline(statuses, prior_active, selector_filters)
}

async fn run_mode_with_bootstrap(cfg: ResolvedRuntimeConfig) -> Result<(), String> {
    if cfg.stage7a_smoke {
        return smoke::run_stage7a_offline_smoke(&cfg).await;
    }

    // P0-14 defense-in-depth: `--enforce-active` MUST run formal protocol acceptance (Rules 1-4)
    // and NEVER silently fall through to bootstrap or `--verify-ready-only`!
    if cfg.entry_mode == EntryMode::Accept && cfg.enforce_active {
        if cfg.verify_ready_only {
            return Err(
                "--enforce-active cannot be combined with --verify-ready-only: formal protocol acceptance (Rules 1-4) is required"
                    .to_string(),
            );
        }
        if cfg.seed_continuation_dir.is_none() {
            return Err(
                "--enforce-active requires --seed-continuation-dir so formal protocol acceptance (Rules 1-4) runs"
                    .to_string(),
            );
        }
    }

    if cfg.entry_mode == EntryMode::Accept && !cfg.verify_ready_only {
        if let Some(ref continuation_dir) = cfg.seed_continuation_dir {
            let sealed_package_dir = cfg
                .release_dir
                .clone()
                .or_else(|| cfg.ready_dir.clone())
                .or_else(|| cfg.acceptance_root.clone())
                .ok_or_else(|| {
                    "accept with --seed-continuation-dir requires --ready-dir / --release-dir / --acceptance-root"
                        .to_string()
                })?;
            let venues_root = resolve_selector_native_root(&cfg, Some(&sealed_package_dir))?;
            let acc_aux = cfg.acceptance_root.as_deref();
            let opt_file = |rel: &str| {
                acc_aux
                    .map(|r| r.join(rel))
                    .filter(|p| p.is_file())
                    .or_else(|| {
                        let p = sealed_package_dir.join(rel);
                        p.is_file().then_some(p)
                    })
            };
            let opt_dir = |rel: &str| {
                acc_aux
                    .map(|r| r.join(rel))
                    .filter(|p| p.is_dir())
                    .or_else(|| {
                        let p = sealed_package_dir.join(rel);
                        p.is_dir().then_some(p)
                    })
            };
            // P0-15 defense-in-depth: formal acceptance requires pinned `expected_release_sha256`
            // by default (and unconditionally under `--enforce-active`).
            let effective_expected_sha256 = match cfg.expected_release_sha256.clone() {
                Some(sha) => sha,
                None => {
                    if cfg.enforce_active || !cfg.allow_unpinned_release {
                        return Err(format!(
                            "formal acceptance on '{}' requires external --expected-release-sha256 or MEV_EXPECTED_RELEASE_SHA256 (P0-15 fail-closed)",
                            sealed_package_dir.display()
                        ));
                    }
                    mev_core::ready::sealed_package::compute_unpinned_release_sha256_diagnostic(
                        &sealed_package_dir,
                    )?
                }
            };
            let accept_cfg = ProtocolAcceptanceConfig {
                sealed_package_dir: sealed_package_dir.clone(),
                venues_root: venues_root.clone(),
                continuation_dir: continuation_dir.clone(),
                output_dir: cfg.run_dir.clone(),
                expected_release_sha256: Some(effective_expected_sha256),
                package_b_state_fixture_dir: cfg.package_b_state_fixture.clone(),
                recent_100b_logs_fixture_dir: cfg.recent_100b_logs_fixture.clone(),
                exclusions_cache_path: opt_file("tables/prices/exclusions-cache.json")
                    .or_else(|| opt_file("acceptance/exclusions-cache.json")),
                fallback_exclusions_cache_path: None,
                selector_tx_counts_path: opt_file("tables/edges/selector-tx-counts.json")
                    .or_else(|| opt_file("acceptance/selector-tx-counts.json")),
                witness_sources_dir: opt_dir("tables/witnesses/witness-source-store")
                    .or_else(|| opt_dir("witness-source-store")),
                backrun_replay_cache_path: opt_file("tables/witnesses/backrun-replay-cache.json")
                    .or_else(|| opt_file("backrun-replay-cache.json")),
                rule4_causal_cache_path: opt_file("tables/touch/rule4-causal-replay-cache.json")
                    .or_else(|| opt_file("rule4-causal-replay-cache.json")),
                local_reth_rpc_url: cfg.rpc_url.clone(),
                extra_in_window_witnesses: Vec::new(),
                anchor_block_override: (cfg.anchor_block > 0).then_some(cfg.anchor_block),
            };
            let prior_active = resolve_prior_active_selectors(
                cfg.accept_orig_active.as_ref(),
                &sealed_package_dir,
                cfg.acceptance_root.as_deref(),
                &venues_root,
            )?;
            let report = run_protocol_acceptance(&accept_cfg, cfg.clock.as_ref())?;
            let failed_active = compute_enforce_active_failures(
                report
                    .receipt
                    .families
                    .iter()
                    .map(|(sel, rec)| (sel.as_str(), rec.status.as_str())),
                &prior_active,
                &cfg.accept_selectors,
                cfg.enforce_active,
            );

            if cfg.json_output {
                let summary = serde_json::json!({
                    "mode": "accept",
                    "anchorBlock": report.summary.anchor_block,
                    "quotedEdgeCount": report.summary.quoted_edge_count,
                    "totalFamilies": report.summary.total_families,
                    "passedFamilies": report.summary.passed_families,
                    "rule1Passed": report.summary.rule1_passed,
                    "rule2Passed": report.summary.rule2_passed,
                    "rule3Passed": report.summary.rule3_passed,
                    "rule4Passed": report.summary.rule4_passed,
                    "claimsPassed": report.claims.passed,
                    "priorActiveCount": prior_active.len(),
                    "receiptPath": report.receipt_path,
                    "activationPath": report.activation_path,
                    "gapReportPath": report.gap_report_path,
                    "sqlitePath": report.sqlite_path,
                    "sqliteRowsWritten": report.sqlite_rows_written,
                    "failedActiveSelectors": failed_active,
                });
                println!(
                    "{}",
                    serde_json::to_string_pretty(&summary)
                        .map_err(|e| format!("serialize accept summary failed: {e}"))?
                );
            } else {
                println!(
                    "mev-searcher accept complete: anchor={} quoted_edges={} passed={}/{} (R1={} R2={} R3={} R4={}) claims_ok={} sqlite_rows={}",
                    report.summary.anchor_block,
                    report.summary.quoted_edge_count,
                    report.summary.passed_families,
                    report.summary.total_families,
                    report.summary.rule1_passed,
                    report.summary.rule2_passed,
                    report.summary.rule3_passed,
                    report.summary.rule4_passed,
                    report.claims.passed,
                    report.sqlite_rows_written,
                );
            }

            if cfg.enforce_active && !failed_active.is_empty() {
                return Err(format!(
                    "--enforce-active failed: {} active selector(s) failed acceptance: {}",
                    failed_active.len(),
                    failed_active.join(", ")
                ));
            }
            return Ok(());
        }
    }

    let ready_provider = SealedStage0ReadyProvider;
    let selector_provider = WorkspaceSelectorVmProvider;
    let boot = bootstrap_ready_and_telemetry(&cfg, &ready_provider, &selector_provider)?;

    if cfg.verify_ready_only {
        let telemetry = Arc::clone(&boot.telemetry);
        let hold_ms = cfg.hold_for_signal_ms;
        let (trigger, _, report) = run_with_ordered_sigterm_shutdown(
            Arc::clone(&telemetry),
            || {},
            async move { maybe_hold_for_signal(&telemetry, hold_ms).await },
        )
        .await?;

        if cfg.json_output {
            let summary = serde_json::json!({
                "mode": format!("{:?}", boot.entry_mode).to_ascii_lowercase(),
                "verifyReadyOnly": true,
                "runId": boot.run_id,
                "chainId": boot.chain_id,
                "anchorBlock": boot.ready_report.anchor_block,
                "expectedEdgeRows": boot.ready_report.expected_edge_rows,
                "admittedEdgeCount": boot.ready_report.admitted_edge_count,
                "standbyEdgeCount": boot.ready_report.standby_edge_count,
                "verifiedCallTargetCount": boot.ready_report.verified_call_target_count,
                "fundingTokenCount": boot.ready_report.funding_token_count,
                "touchIndexReady": boot.ready_report.loaded_runtime.is_some(),
                "verifiedReleaseFileCount": boot.ready_report.verified_release_file_count,
                "readyLoadElapsedMs": boot.ready_report.ready_load_elapsed_ms,
                "claimRows": boot.ready_report.claim_rows,
                "catalogFamilyCount": boot.selector_report.catalog_family_count,
                "activeSelectors": boot.selector_report.family_count,
                "foldingWrapperTargets": boot.selector_report.folding_wrapper_targets,
                "foldingStatelessRouters": boot.selector_report.folding_stateless_routers,
                "selectorVmReady": boot.selector_report.catalog.is_some()
                    && boot.selector_report.folding_policy.is_some(),
                "l1FamilyFingerprint": boot.selector_report.l1_family_fingerprint,
                "runtimeInputEdgeSha256": boot.ready_report.identity.runtime_input_edge_sha256,
                "verifiedFiles": boot.ready_report.verified_files,
                "exitTrigger": trigger.as_str(),
                "shutdownPhases": report.phases.len(),
                "sqliteEventCount": report.sqlite_event_count,
                "orderflowClean": report.orderflow_receipt.as_ref().map(|r| r.clean).unwrap_or(false),
                "hadGap": report.had_gap,
                "manifestWritten": report.run_artifacts_manifest.is_some(),
            });
            println!(
                "{}",
                serde_json::to_string_pretty(&summary)
                    .map_err(|e| format!("serialize verify-ready summary failed: {e}"))?
            );
        } else {
            println!(
                "mev-searcher {:?} verify-ready-only PASS: run_id={} anchor_block={} edges={} selectors={} exit={} shutdown_phases={} sqlite_events={}",
                boot.entry_mode,
                boot.run_id,
                boot.ready_report.anchor_block,
                boot.ready_report.expected_edge_rows,
                boot.selector_report.family_count,
                trigger.as_str(),
                report.phases.len(),
                report.sqlite_event_count,
            );
        }
        return Ok(());
    }

    let components = build_production_runtime_components(&cfg, &boot)?;
    let initial_quotes_loaded = components.initial_quotes_loaded;
    let registered_r2_probes = components.registered_probe_audit.succeeded_edges;
    let claim_provider_attached = components.claim_provider_attached;
    let reference_weth_input_wei = components.reference_weth_input_wei;
    let shared_mdbx_active = components.shared_revm_core.state_db().has_mdbx();
    let shared_offline_sqlite_active = components
        .shared_revm_core
        .state_db()
        .has_offline_sqlite();
    let tape_recorder = components.tape_recorder.clone();
    if cfg.entry_mode == EntryMode::Live && cfg.fresh_prices && !shared_mdbx_active {
        return Err(
            "live --fresh-prices fail-closed (P0-01): shared REVM core has no active Reth MDBX handle"
                .to_string(),
        );
    }
    let wired_channels = components.wired_channels.clone();
    let synced_onchain_nonce = components.synced_onchain_nonce;
    let mut live_shutdown_handle = None;
    let orderflow_feed =
        build_production_orderflow_feed_with_r2(&cfg, &boot, Some(Arc::clone(&components.r2_overlay)))?;
    let block_feed: Box<dyn BlockFeed> = match cfg.entry_mode {
        EntryMode::Live => {
            let feed_cfg = LiveBlockFeedConfig {
                beacon_sse_url: (!cfg.beacon_sse_url.trim().is_empty())
                    .then(|| cfg.beacon_sse_url.clone()),
                reth_ws_url: (!cfg.reth_ws_url.trim().is_empty()).then(|| cfg.reth_ws_url.clone()),
                el_rpc_url: cfg.rpc_url.clone(),
                ..LiveBlockFeedConfig::default()
            };
            let feed = LiveBlockFeed::with_config(feed_cfg, Arc::clone(&boot.clock));
            live_shutdown_handle = Some(feed.shutdown_handle());
            Box::new(feed)
        }
        EntryMode::Replay => {
            let opts = ReplayBlockFeedOptions {
                timing_mode: cfg.replay_timing,
                from_block: cfg.replay_from_block,
                to_block: cfg.replay_to_block,
                ..ReplayBlockFeedOptions::default()
            };
            let sqlite_source = locate_tape_or_fixture_sqlite_path(&cfg);
            let header_source = cfg
                .package_b_state_fixture
                .as_ref()
                .or(cfg.tape_dir.as_ref())
                .or(cfg.corpus_dir.as_ref());
            let feed = if let Some(ref sqlite_path) = sqlite_source {
                ReplayBlockFeed::from_sqlite(sqlite_path, opts)
                    .map_err(|e| format!("load ReplayBlockFeed sqlite '{}': {e}", sqlite_path.display()))?
            } else if let Some(src_dir) = header_source {
                let headers_jsonl = src_dir.join("headers.jsonl");
                if headers_jsonl.is_file() {
                    ReplayBlockFeed::from_headers_jsonl(&headers_jsonl, opts)
                        .map_err(|e| format!("load ReplayBlockFeed headers.jsonl failed: {e}"))?
                } else {
                    ReplayBlockFeed::from_headers(vec![]).with_timing_mode(cfg.replay_timing)
                }
            } else {
                ReplayBlockFeed::from_headers(vec![]).with_timing_mode(cfg.replay_timing)
            };
            Box::new(feed)
        }
        EntryMode::Accept => {
            let feed = if let Some(ref root) = boot.ready_report.package_root {
                match AcceptBlockFeed::from_sealed_acceptance_dir(root) {
                    Ok(f) => f,
                    Err(_) => AcceptBlockFeed::new(BlockHeaderSummary {
                        number: boot.ready_report.anchor_block,
                        hash: boot.ready_report.cutoff_hash,
                        parent_hash: B256::repeat_byte(0xaa),
                        timestamp_sec: boot.clock.now_unix_ms() / 1_000,
                        base_fee_per_gas_wei: 10_000_000_000,
                        gas_limit: 36_000_000,
                        gas_used: 18_000_000,
                        slot: None,
                    }),
                }
            } else {
                AcceptBlockFeed::new(BlockHeaderSummary {
                    number: boot.ready_report.anchor_block,
                    hash: boot.ready_report.cutoff_hash,
                    parent_hash: B256::repeat_byte(0xaa),
                    timestamp_sec: boot.clock.now_unix_ms() / 1_000,
                    base_fee_per_gas_wei: 10_000_000_000,
                    gas_limit: 36_000_000,
                    gas_used: 18_000_000,
                    slot: None,
                })
            };
            Box::new(feed)
        }
    };

    let rounded_seed = mev_botvm::round_amount_step(
        U256::from(10_000_000_000_000_000u128),
        U256::from(1u64),
        mev_botvm::AmountRoundingMode::Floor,
    );

    let telemetry = Arc::clone(&boot.telemetry);
    let clock_for_metrics = Arc::clone(&boot.clock);
    let run_start_ms = clock_for_metrics.now_unix_ms();
    let evaluator = components.evaluator;
    let evaluator_for_metrics = Arc::clone(&evaluator);
    let mut core = SearcherCore {
        entry_mode: boot.entry_mode,
        safety_config: boot.safety_config,
        clock: boot.clock,
        snapshots: boot.snapshots,
        r2_overlay: components.r2_overlay,
        block_pricer: components.block_pricer,
        block_feed,
        orderflow_feed,
        wave_sink: components.wave_sink,
        telemetry: Arc::clone(&telemetry) as Arc<dyn mev_contracts::TelemetryAndJournal>,
    };

    let hold_ms = cfg.hold_for_signal_ms;
    let is_live_equivalent_replay = cfg.entry_mode == EntryMode::Replay
        && cfg.replay_discipline == ReplayDiscipline::LiveEquivalent;
    let async_hot_pool_dispatch = cfg.entry_mode == EntryMode::Live
        || is_live_equivalent_replay
        || cfg.replay_timing == mev_contracts::ReplayTimingMode::Wall1x;
    let allow_cutover_preemption =
        cfg.entry_mode == EntryMode::Live || is_live_equivalent_replay || async_hot_pool_dispatch;
    let run_options = SearcherRunOptions {
        async_hot_pool_dispatch,
        allow_cutover_preemption,
        max_blocks: cfg.max_blocks,
    };
    let telemetry_hold = Arc::clone(&telemetry);
    let (trigger, core_summary, shutdown_report) = run_with_ordered_sigterm_shutdown(
        Arc::clone(&telemetry),
        move || {
            if let Some(ref h) = live_shutdown_handle {
                h.shutdown();
            }
        },
        async move {
            maybe_hold_for_signal(&telemetry_hold, hold_ms).await?;
            core.run_until_complete_with_options(Arc::clone(&evaluator), run_options)
                .await
        },
    )
    .await?;

    let block_events = core_summary
        .as_ref()
        .map(|s| s.block_events_processed)
        .unwrap_or(0);
    let elapsed_wall_ms = clock_for_metrics
        .now_unix_ms()
        .saturating_sub(run_start_ms);
    let _ = evaluator_for_metrics.metrics().snapshot_records();

    let eval_gap_summary = evaluator_for_metrics.metrics().gap_report_summary();
    let mut local_evaluated_tasks = eval_gap_summary.local_evaluated_tasks;
    let mut onchain_atomic_denominator = 0u64;
    let mut dry_run_signed_ready_waves = eval_gap_summary.dry_run_signed_ready_count;
    let mut verified_onchain_we_won = eval_gap_summary.onchain_we_won_count;

    // C12.1: If `--record-tape-dir <PATH>` was requested, flush the read-through SQLite state
    // snapshot, link/copy run artifacts, and write `<tape_dir>/manifest.json` after orderly shutdown!
    let total_frames_observed = eval_gap_summary.total_tasks.max(local_evaluated_tasks);
    let recorded_tape_manifest = if let Some(ref record_dir) = cfg.record_tape_dir {
        let manifest_path = finalize_recorded_tape(
            record_dir,
            &cfg,
            &boot.ready_report,
            tape_recorder.as_deref(),
            block_events,
            total_frames_observed,
        )?;
        Some(manifest_path)
    } else {
        None
    };
    if cfg.entry_mode == EntryMode::Replay && (cfg.emit_gap_report || cfg.emit_wide_cap_recall) {
        let agg = aggregate_replay_gap_and_recall_metrics(
            evaluator_for_metrics.metrics(),
            cfg.replay_from_block,
            cfg.replay_to_block,
            boot.ready_report.anchor_block,
            block_events,
            elapsed_wall_ms,
        );
        local_evaluated_tasks = agg.local_evaluated_tasks;
        onchain_atomic_denominator = agg.onchain_atomic_denominator;
        dry_run_signed_ready_waves = agg.dry_run_signed_ready_waves;
        verified_onchain_we_won = agg.verified_onchain_we_won;
        let _ = telemetry.emit_live_log_line(&format!(
            "[searcher/replay-metrics] firstBlock={} lastBlock={} totalBlocks={} scanWallMs={} onchainAtomicDenominator={} localEvaluatedTasks={} liveSubmitted={} dryRunSignedReadyWaves={} verifiedOnchainWeWon={} unwonLocalTasks={}",
            agg.first_block,
            agg.last_block,
            agg.total_blocks,
            agg.scan_wall_ms,
            agg.onchain_atomic_denominator,
            agg.local_evaluated_tasks,
            agg.live_submitted_total,
            agg.dry_run_signed_ready_waves,
            agg.verified_onchain_we_won,
            agg.missed_or_unwon_local_tasks,
        ));
        if cfg.emit_gap_report {
            // G-01: NEVER pass `agg.local_evaluated_tasks` as `atomic_denominator`! Pass `0`
            // (`agg.onchain_atomic_denominator`, unmeasured unless an external on-chain atomic
            // opportunity dataset is explicitly supplied) while reporting `localEvaluatedTasks`
            // honestly in the CLI JSON summary.
            let _ = telemetry.write_gap_report_v2(
                agg.first_block,
                agg.last_block,
                agg.scan_wall_ms,
                agg.onchain_atomic_denominator,
                agg.live_submitted_total,
                agg.verified_onchain_we_won,
            )?;
        }
        if cfg.emit_wide_cap_recall {
            // G-02: Pass ONLY real measured wide-cap-2000 replay records (from
            // `measure_wide_cap_2000_recall_for_target_route`), otherwise empty `Vec::new()`
            // (honest unmeasured state, zero synthetic placeholders!).
            let _ = telemetry.write_wide_cap_2000_recall(
                boot.ready_report.package_root.as_deref(),
                agg.first_block,
                agg.last_block,
                agg.recall_opportunities,
                agg.non_adapted_or_unresolved,
            )?;
        }
    }
    if cfg.json_output {
        let out = serde_json::json!({
            "mode": format!("{:?}", boot.entry_mode).to_ascii_lowercase(),
            "runId": boot.run_id,
            "dryRun": cfg.dry_run,
            "replayTiming": format!("{:?}", cfg.replay_timing),
            "anchorBlock": boot.ready_report.anchor_block,
            "blockEvents": block_events,
            "initialQuotesLoaded": initial_quotes_loaded,
            "registeredR2Probes": registered_r2_probes,
            "claimProviderAttached": claim_provider_attached,
            "referenceWethInputWei": reference_weth_input_wei.to_string(),
            "sharedMdbxActive": shared_mdbx_active,
            "sharedOfflineSqliteActive": shared_offline_sqlite_active,
            "replayDiscipline": cfg.replay_discipline.as_str(),
            "recordedTapeManifest": recorded_tape_manifest,
            "wiredChannels": wired_channels.iter().map(|c| format!("{c:?}")).collect::<Vec<_>>(),
            "syncedOnchainNonce": synced_onchain_nonce,
            "localEvaluatedTasks": local_evaluated_tasks,
            "onchainAtomicDenominator": onchain_atomic_denominator,
            "dryRunSignedReadyWaves": dry_run_signed_ready_waves,
            "verifiedOnchainWeWon": verified_onchain_we_won,
            "exitTrigger": trigger.as_str(),
            "shutdownPhases": shutdown_report.phases.len(),
            "hadGap": shutdown_report.had_gap,
            "manifestWritten": shutdown_report.run_artifacts_manifest.is_some(),
            "gapReportWritten": cfg.entry_mode == EntryMode::Replay && cfg.emit_gap_report,
            "l1FamilyFingerprint": boot.selector_report.l1_family_fingerprint,
        });
        println!(
            "{}",
            serde_json::to_string_pretty(&out)
                .map_err(|e| format!("serialize run summary failed: {e}"))?
        );
    } else {
        println!(
            "mev-searcher {:?} ready: run_id={} dry_run={} timing={:?} anchor_block={} block_events={} exit={} shutdown_phases={} l1_fp={} seed={}",
            boot.entry_mode,
            boot.run_id,
            cfg.dry_run,
            cfg.replay_timing,
            boot.ready_report.anchor_block,
            block_events,
            trigger.as_str(),
            shutdown_report.phases.len(),
            boot.selector_report.l1_family_fingerprint,
            rounded_seed,
        );
    }
    Ok(())
}

async fn run_cli_with_env(cli: Cli, env: &dyn EnvSource) -> Result<(), String> {
    let cfg = match cli.command {
        Command::Live(args) => resolve_live_config(&args, env)?,
        Command::Replay(args) => resolve_replay_config(&args, env)?,
        Command::Accept(args) => resolve_accept_config(&args, env)?,
    };
    run_mode_with_bootstrap(cfg).await
}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let cli = Cli::parse();
    if let Err(err) = run_cli_with_env(cli, &ProcessEnv).await {
        eprintln!("mev-searcher error: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env_config::{MapEnv, ReplayExecutionMode, RuntimeCodeSourceMode};
    use mev_contracts::ReplayTimingMode;

    #[test]
    fn clap_parses_all_three_live_first_entrypoints() {
        let live = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/live-r1",
            "--dry-run",
            "--verify-ready-only",
        ])
        .expect("live parses");
        assert!(matches!(live.command, Command::Live(_)));

        let replay = Cli::try_parse_from([
            "mev-searcher",
            "replay",
            "--run-dir",
            "/tmp/replay-r1",
            "--mode",
            "wall-1x",
            "--replay-mode",
            "production",
            "--runtime-source",
            "release",
            "--release-dir",
            "/tmp/release",
            "--verify-ready-only",
        ])
        .expect("replay parses");
        assert!(matches!(replay.command, Command::Replay(_)));

        let accept = Cli::try_parse_from([
            "mev-searcher",
            "accept",
            "--run-dir",
            "/tmp/accept-r1",
            "--anchor-block",
            "26708786",
            "--selector",
            "0x48c89491",
            "--enforce-active",
            "--verify-ready-only",
        ])
        .expect("accept parses");
        assert!(matches!(accept.command, Command::Accept(_)));
    }

    fn expect_err_msg<T>(res: Result<T, String>, ctx: &str) -> String {
        match res {
            Err(e) => e,
            Ok(_) => panic!("{ctx}"),
        }
    }

    #[test]
    fn fail_closed_validation_rejects_missing_or_contradictory_critical_switches() {
        // 1. Live without --dry-run and without SEARCHER_DRY_RUN fails closed (zero silent defaults)
        let live = Cli::try_parse_from(["mev-searcher", "live", "--run-dir", "/tmp/live-fc"])
            .expect("live parses");
        if let Command::Live(args) = live.command {
            let err = expect_err_msg(
                resolve_live_config(&args, &MapEnv::default()),
                "missing dry-run must fail closed",
            );
            assert!(err.contains("zero silent defaults"), "unexpected err: {err}");
        }

        // 2. Live with --dry-run AND --broadcast fails closed
        let live_both = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/live-fc",
            "--dry-run",
            "--broadcast",
        ])
        .expect("parses");
        if let Command::Live(args) = live_both.command {
            assert!(resolve_live_config(&args, &MapEnv::default()).is_err());
        }

        // 3. Live with SEARCHER_DRY_RUN=0 fails closed (broadcast refused until Wave R5)
        let live_zero = Cli::try_parse_from(["mev-searcher", "live", "--run-dir", "/tmp/live-fc"])
            .expect("parses");
        if let Command::Live(args) = live_zero.command {
            let env = MapEnv::default().with("SEARCHER_DRY_RUN", "0");
            assert!(resolve_live_config(&args, &env).is_err());
        }

        // 4. Replay --replay-mode=production forbids diagnostic overrides
        let replay_prod = Cli::try_parse_from([
            "mev-searcher",
            "replay",
            "--run-dir",
            "/tmp/replay-fc",
            "--replay-mode",
            "production",
            "--disable-selectors",
            "0x48c89491",
        ])
        .expect("parses");
        if let Command::Replay(args) = replay_prod.command {
            let err = expect_err_msg(
                resolve_replay_config(&args, &MapEnv::default()),
                "production replay with diagnostic override must fail closed",
            );
            assert!(err.contains("forbids diagnostic overrides"), "err={err}");
        }

        // 5. Replay --runtime-source=release requires --release-dir
        let replay_rel = Cli::try_parse_from([
            "mev-searcher",
            "replay",
            "--run-dir",
            "/tmp/replay-fc",
            "--runtime-source",
            "release",
        ])
        .expect("parses");
        if let Command::Replay(args) = replay_rel.command {
            let err = expect_err_msg(
                resolve_replay_config(&args, &MapEnv::default()),
                "release source without release-dir must fail closed",
            );
            assert!(err.contains("--release-dir"), "err={err}");
        }

        // 6. Replay rejects SEARCHER_DRY_RUN=0 and SEARCHER_SUBMIT=1
        let replay_ok = Cli::try_parse_from([
            "mev-searcher",
            "replay",
            "--run-dir",
            "/tmp/replay-fc",
            "--mode",
            "wall-1x",
        ])
        .expect("parses");
        if let Command::Replay(args) = replay_ok.command {
            let cfg = resolve_replay_config(&args, &MapEnv::default()).expect("wall-1x valid");
            assert_eq!(cfg.replay_timing, ReplayTimingMode::Wall1x);
            assert_eq!(cfg.replay_execution_mode, ReplayExecutionMode::Diagnostic);
            assert_eq!(cfg.runtime_source, RuntimeCodeSourceMode::Workspace);

            let bad_env = MapEnv::default().with("SEARCHER_DRY_RUN", "0");
            assert!(resolve_replay_config(&args, &bad_env).is_err());
            let bad_submit = MapEnv::default().with("SEARCHER_SUBMIT", "1");
            assert!(resolve_replay_config(&args, &bad_submit).is_err());
        }

        // 7. Accept rejects invalid --selector format & SEARCHER_DRY_RUN=0
        let accept_bad_sel = Cli::try_parse_from([
            "mev-searcher",
            "accept",
            "--run-dir",
            "/tmp/accept-fc",
            "--selector",
            "not-a-selector",
        ])
        .expect("parses");
        if let Command::Accept(args) = accept_bad_sel.command {
            assert!(resolve_accept_config(&args, &MapEnv::default()).is_err());
        }

        // 8. Invalid BOTVM_ADDRESS (zero address) fails closed
        let live_zero_botvm = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/live-fc",
            "--dry-run",
            "--botvm-address",
            "0x0000000000000000000000000000000000000000",
        ])
        .expect("parses");
        if let Command::Live(args) = live_zero_botvm.command {
            assert!(resolve_live_config(&args, &MapEnv::default()).is_err());
        }
    }

    #[test]
    fn obligations_source_cli_flags_all_parse_across_three_subcommands() {
        // Verifies EVERY flag listed in `rust/obligations-source.toml` parses cleanly.
        let live_all = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/live-all",
            "--dry-run",
            "--fresh-prices",
            "--blockscan-pricing-source",
            "fresh-prices",
            "--acceptance-root",
            "/tmp/acc",
            "--ready-dir",
            "/tmp/ready",
            "--release-dir",
            "/tmp/rel",
            "--venues-root",
            "/tmp/venues",
            "--rpc-file",
            "/tmp/rpc.json",
            "--rpc-url",
            "http://127.0.0.1:8545",
            "--botvm-address",
            "0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9",
            "--botvm-owner",
            "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c",
            "--botvm-code-override",
            "0",
            "--executor",
            "0xC02FC3e648d963F146f60bcEb3C5A5488EB333e9",
            "--wallet",
            "0xb8578B6de173C8554FF0390dB5a7effA567DDA3c",
            "--profit-mode",
            "positive-ev",
            "--max-hops",
            "6",
            "--weth-input",
            "0.02",
            "--orderflow-journal-dir",
            "/tmp/of",
            "--shadow-log",
            "/tmp/shadow.jsonl",
            "--shared-live-state-dir",
            "/tmp/shared",
            "--no-shared-live-state",
            "--ready-pool-dir",
            "/tmp/rpool",
            "--ready-window-blocks",
            "7200",
            "--no-auto-build-ready",
            "--allow-stale-ready",
            "--disable-selectors",
            "0x48c89491",
            "--refresh-selectors",
            "0x022c0d9f",
            "--json",
            "--verify-ready-only",
        ])
        .expect("all live flags parse");
        assert!(matches!(live_all.command, Command::Live(_)));

        let replay_all = Cli::try_parse_from([
            "mev-searcher",
            "replay",
            "--run-dir",
            "/tmp/rep-all",
            "--out-dir",
            "/tmp/rep-out",
            "--target-block",
            "26708685",
            "--through-block",
            "26708787",
            "--from-block",
            "26708685",
            "--to-block",
            "26708787",
            "--strict-cutoff",
            "--prefix-through-index",
            "5",
            "--prefix-tx-indices",
            "0,1,2",
            "--backrun-victim-tx",
            "0x1111",
            "--backrun-channel",
            "builder",
            "--backrun-eval-budget-ms",
            "100",
            "--backrun-ignore-block-prefix",
            "--replay-observed-victims",
            "--warm-only",
            "--no-shared-live-state",
            "--shared-live-state-dir",
            "/tmp/sh",
            "--seed-state-dir",
            "/tmp/seed",
            "--refresh-selectors",
            "0x022c0d9f",
            "--disable-selectors",
            "0x48c89491",
            "--window-file",
            "/tmp/w.json",
            "--replay-mode",
            "diagnostic",
            "--runtime-source",
            "workspace",
            "--state-stream-replay-file",
            "/tmp/ss.bin",
            "--state-stream-frames-file",
            "/tmp/ss.jsonl",
            "--state-stream-timing",
            "sequential",
            "--mev-share-frames-file",
            "/tmp/ms.jsonl",
            "--no-state-stream-replay",
            "--tx",
            "0xaaaa",
            "--tx-file",
            "/tmp/txs.txt",
            "--address",
            "0x1111111111111111111111111111111111111111",
            "--shadow-log",
            "/tmp/sh.jsonl",
            "--live-run",
            "dryrun-100b",
            "--victim-mode",
            "all",
            "--live-runs-root",
            "/tmp/runs",
            "--orderflow-journal-dir",
            "/tmp/of",
            "--orderflow-window",
            "/tmp/of.bin",
            "--expected-run-id",
            "run-1",
            "--include-filtered-drops",
            "--limit",
            "10",
            "--address-to-block",
            "26708685",
            "--no-replay",
            "--analyze-only",
            "--triage-only",
            "--gap-report",
            "--strategy-kind",
            "BACKRUN",
            "--backrun-source",
            "state-stream",
            "--compare-run",
            "/tmp/prev",
            "--export-regression-fixture",
            "/tmp/reg.json",
            "--max-blocks",
            "103",
            "--ready-pool-dir",
            "/tmp/rp",
            "--ready-window-blocks",
            "7200",
            "--no-auto-build-ready",
            "--allow-stale-ready",
            "--max-replays",
            "50",
            "--json",
        ])
        .expect("all replay flags parse");
        assert!(matches!(replay_all.command, Command::Replay(_)));

        let accept_all = Cli::try_parse_from([
            "mev-searcher",
            "accept",
            "--run-dir",
            "/tmp/acc-all",
            "--acceptance-root",
            "/tmp/acc",
            "--venues-root",
            "/tmp/venues",
            "--selector",
            "0x022c0d9f",
            "--head",
            "26708786",
            "--refresh-tables",
            "--seed-export-dir",
            "/tmp/exp",
            "--seed-continuation-dir",
            "/tmp/cont",
            "--parquet-store",
            "/tmp/pq",
            "--enforce-active",
        ])
        .expect("all accept flags parse");
        assert!(matches!(accept_all.command, Command::Accept(_)));
    }

    #[test]
    fn enforce_active_fails_closed_when_prior_active_selector_fails_and_splits_comma_selectors() {
        // 1. Comma-separated `--selector` + `MEV_ACCEPTANCE_ORIG_ACTIVE` parsing with required continuation dir + pinned SHA (P0-15).
        let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
        let cli = Cli::try_parse_from([
            "mev-searcher",
            "accept",
            "--run-dir",
            "/tmp/acc-enf",
            "--seed-continuation-dir",
            "/tmp/cont",
            "--expected-release-sha256",
            pinned_sha,
            "--selector",
            "0x022c0d9f,0x48c89491",
            "--enforce-active",
        ])
        .expect("parses comma selectors");
        let env = MapEnv::default().with("MEV_ACCEPTANCE_ORIG_ACTIVE", "0x022c0d9f,0xdeadbeef");
        if let Command::Accept(args) = cli.command {
            let cfg = resolve_accept_config(&args, &env).expect("resolve accept cfg");
            assert_eq!(
                cfg.accept_selectors,
                vec!["0x022c0d9f".to_string(), "0x48c89491".to_string()]
            );
            assert!(cfg.enforce_active);
            assert_eq!(cfg.expected_release_sha256.as_deref(), Some(pinned_sha));
            assert!(!cfg.allow_unpinned_release);
            assert_eq!(cfg.anchor_block, 0, "P0-17: anchor_block must NOT default to hardcoded 26708786");
            let orig = cfg.accept_orig_active.expect("orig active set");
            assert!(orig.contains("0x022c0d9f"));
            assert!(orig.contains("0xdeadbeef"));
        }

        // 1a. P0-15: Omitted `--expected-release-sha256` MUST fail closed in `accept --enforce-active`,
        //     sealed `live`, and default sealed `replay`! `--allow-unpinned-release` MUST be forbidden
        //     in `live`, `accept --enforce-active`, and `replay --replay-mode=production`, and ONLY
        //     permitted for explicit non-production/non-enforced local diagnostics.
        let cli_enf_unpinned = Cli::try_parse_from([
            "mev-searcher",
            "accept",
            "--run-dir",
            "/tmp/acc-enf-unpinned",
            "--seed-continuation-dir",
            "/tmp/cont",
            "--enforce-active",
        ])
        .expect("parses");
        if let Command::Accept(args) = cli_enf_unpinned.command {
            let err = expect_err_msg(
                resolve_accept_config(&args, &MapEnv::default()),
                "accept --enforce-active without expected-release-sha256 must fail closed",
            );
            assert!(err.contains("--expected-release-sha256"), "err={err}");
        }
        let cli_enf_override = Cli::try_parse_from([
            "mev-searcher",
            "accept",
            "--run-dir",
            "/tmp/acc-enf-override",
            "--seed-continuation-dir",
            "/tmp/cont",
            "--enforce-active",
            "--allow-unpinned-release",
        ])
        .expect("parses");
        if let Command::Accept(args) = cli_enf_override.command {
            let err = expect_err_msg(
                resolve_accept_config(&args, &MapEnv::default()),
                "accept --enforce-active must forbid --allow-unpinned-release",
            );
            assert!(err.contains("--allow-unpinned-release"), "err={err}");
        }
        let cli_live_unpinned = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/live-unpinned",
            "--dry-run",
            "--ready-dir",
            "/tmp/pkg",
        ])
        .expect("parses");
        if let Command::Live(args) = cli_live_unpinned.command {
            let err = expect_err_msg(
                resolve_live_config(&args, &MapEnv::default()),
                "sealed live without expected-release-sha256 must fail closed",
            );
            assert!(err.contains("--expected-release-sha256"), "err={err}");
        }
        let cli_live_override = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/live-override",
            "--dry-run",
            "--ready-dir",
            "/tmp/pkg",
            "--allow-unpinned-release",
        ])
        .expect("parses");
        if let Command::Live(args) = cli_live_override.command {
            let err = expect_err_msg(
                resolve_live_config(&args, &MapEnv::default()),
                "live must forbid --allow-unpinned-release",
            );
            assert!(err.contains("--allow-unpinned-release"), "err={err}");
        }
        let cli_replay_diag_override = Cli::try_parse_from([
            "mev-searcher",
            "replay",
            "--run-dir",
            "/tmp/rep-diag-unpinned",
            "--ready-dir",
            "/tmp/pkg",
            "--allow-unpinned-release",
        ])
        .expect("parses");
        if let Command::Replay(args) = cli_replay_diag_override.command {
            let cfg = resolve_replay_config(&args, &MapEnv::default())
                .expect("diagnostic replay allows explicit --allow-unpinned-release");
            assert!(cfg.allow_unpinned_release);
        }
        let cli_replay_prod_override = Cli::try_parse_from([
            "mev-searcher",
            "replay",
            "--run-dir",
            "/tmp/rep-prod-unpinned",
            "--replay-mode",
            "production",
            "--ready-dir",
            "/tmp/pkg",
            "--allow-unpinned-release",
        ])
        .expect("parses");
        if let Command::Replay(args) = cli_replay_prod_override.command {
            assert!(
                resolve_replay_config(&args, &MapEnv::default()).is_err(),
                "production replay must forbid --allow-unpinned-release"
            );
        }

        // 1b. P0-14: `--enforce-active` WITHOUT `--seed-continuation-dir` OR WITH `--verify-ready-only` MUST fail closed!
        let cli_no_cont = Cli::try_parse_from([
            "mev-searcher",
            "accept",
            "--run-dir",
            "/tmp/acc-enf-nocont",
            "--enforce-active",
        ])
        .expect("parses");
        if let Command::Accept(args) = cli_no_cont.command {
            assert!(resolve_accept_config(&args, &MapEnv::default()).is_err());
        }
        let cli_vro = Cli::try_parse_from([
            "mev-searcher",
            "accept",
            "--run-dir",
            "/tmp/acc-enf-vro",
            "--seed-continuation-dir",
            "/tmp/cont",
            "--verify-ready-only",
            "--enforce-active",
        ])
        .expect("parses");
        if let Command::Accept(args) = cli_vro.command {
            assert!(resolve_accept_config(&args, &MapEnv::default()).is_err());
        }

        // 2. Malformed selector inside comma-separated `--selector` fails closed.
        let bad_cli = Cli::try_parse_from([
            "mev-searcher",
            "accept",
            "--run-dir",
            "/tmp/acc-enf-bad",
            "--selector",
            "0x022c0d9f,not-hex",
        ])
        .expect("clap parses");
        if let Command::Accept(args) = bad_cli.command {
            assert!(resolve_accept_config(&args, &MapEnv::default()).is_err());
        }

        // 3. Prior-active selector that FAILS OR IS MISSING from current report MUST be flagged by `--enforce-active`!
        let statuses = [
            ("0x022c0d9f", "FAIL"),
            ("0x48c89491", "PASS"),
            ("0x11111111", "FAIL"),
        ];
        let prior_active = BTreeSet::from(["0x022c0d9f".to_string(), "0x48c89491".to_string()]);

        // Unfiltered `--enforce-active`: flags 0x022c0d9f (prior-active FAIL), ignores 0x11111111 (not prior-active).
        let failed_all = compute_enforce_active_failures(statuses, &prior_active, &[], true);
        assert_eq!(failed_all, vec!["0x022c0d9f".to_string()]);

        // P0-14: Prior-active selector MISSING from report MUST enter failed!
        let prior_with_missing = BTreeSet::from([
            "0x022c0d9f".to_string(),
            "0x48c89491".to_string(),
            "0xdeadbeef".to_string(),
        ]);
        let failed_missing =
            compute_enforce_active_failures([("0x48c89491", "PASS")], &prior_with_missing, &[], true);
        assert_eq!(
            failed_missing,
            vec!["0x022c0d9f".to_string(), "0xdeadbeef".to_string()]
        );

        // Filtered `--selector 0x48c89491 --enforce-active`: passing selector -> empty failures!
        let failed_filtered_ok = compute_enforce_active_failures(
            statuses,
            &prior_active,
            &["0x48c89491".to_string()],
            true,
        );
        assert!(failed_filtered_ok.is_empty());

        // Filtered `--selector 0x022c0d9f --enforce-active`: failing prior-active selector -> fails closed!
        let failed_filtered_bad = compute_enforce_active_failures(
            statuses,
            &prior_active,
            &["0x022c0d9f".to_string()],
            true,
        );
        assert_eq!(failed_filtered_bad, vec!["0x022c0d9f".to_string()]);

        // 4. `resolve_prior_active_selectors` respects precedence:
        //    MEV_ACCEPTANCE_ORIG_ACTIVE > prior selector-activation.json > catalog enabled adapted families.
        let tmp = std::env::temp_dir().join(format!("mev_prior_active_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).expect("mkdir");
        fs::write(
            tmp.join("selector-activation.json"),
            r#"{"activeSelectors":["0xaaaaaaaa","0xbbbbbbbb"]}"#,
        )
        .expect("write prior activation");
        let venues = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("listener/src/searcher/venues/selector-native");

        let from_env = resolve_prior_active_selectors(
            Some(&prior_active),
            &tmp,
            Some(&tmp),
            &venues,
        )
        .expect("env wins");
        assert_eq!(from_env, prior_active);

        let from_file = resolve_prior_active_selectors(None, &tmp, Some(&tmp), &venues)
            .expect("prior file wins");
        assert_eq!(
            from_file,
            BTreeSet::from(["0xaaaaaaaa".to_string(), "0xbbbbbbbb".to_string()])
        );

        let _ = fs::remove_file(tmp.join("selector-activation.json"));
        let from_catalog =
            resolve_prior_active_selectors(None, &tmp, Some(&tmp), &venues).expect("catalog fallback");
        assert!(
            from_catalog.len() >= 100,
            "expected >= 100 enabled adapted families in catalog fallback, got {}",
            from_catalog.len()
        );
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn wave_r4_production_cli_flags_and_stage65_broadcast_fail_closed() {
        use mev_contracts::{OrderflowStreamKind, WaveChannelKind};

        let pinned_sha = "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
        let tmp = std::env::temp_dir().join(format!(
            "mev_bin_w4_cli_flags_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).expect("mkdir tmp");

        // 1. `live --dry-run` defaults to `--fresh-prices` (true), all 6 streams, all 4 channels,
        //    and strictly requires `--expected-release-sha256`!
        let live_default = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/w4-live-dry",
            "--dry-run",
            "--expected-release-sha256",
            pinned_sha,
            "--beacon-sse-url",
            "http://127.0.0.1:5052/eth/v1/events?topics=head",
            "--reth-ws-url",
            "ws://127.0.0.1:8546",
            "--mdbx-path",
            "/mnt/reth/mainnet/db/mdbx.dat",
        ])
        .expect("live parses");
        if let Command::Live(args) = live_default.command {
            let cfg = resolve_live_config(&args, &MapEnv::default()).expect("live dry-run resolves");
            assert!(cfg.dry_run);
            assert!(!cfg.broadcast_enabled);
            assert!(
                cfg.fresh_prices,
                "live must default to --fresh-prices (clean cold start over local MDBX, 0 CU)"
            );
            assert_eq!(cfg.enabled_streams.len(), 6);
            assert_eq!(cfg.enabled_channels.len(), 4);
            assert_eq!(
                cfg.mdbx_path.as_deref(),
                Some(Path::new("/mnt/reth/mainnet/db/mdbx.dat"))
            );
        }

        // 1b. `live --dry-run` without `--expected-release-sha256` MUST fail closed!
        let live_no_sha = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/w4-live-nosha",
            "--dry-run",
        ])
        .expect("parses");
        if let Command::Live(args) = live_no_sha.command {
            let err = expect_err_msg(
                resolve_live_config(&args, &MapEnv::default()),
                "live without --expected-release-sha256 must fail closed",
            );
            assert!(err.contains("--expected-release-sha256"), "err={err}");
        }

        // 1c. Custom `--streams` / `--channels` parsing + invalid value fail-closed + `--no-fresh-prices`
        let live_custom = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/w4-live-custom",
            "--dry-run",
            "--no-fresh-prices",
            "--streams",
            "state-stream,mempool,mev-blocker,servo,mev-share,claim",
            "--channels",
            "builder-bundle,mev-share,mev-blocker,servo",
            "--expected-release-sha256",
            pinned_sha,
        ])
        .expect("parses");
        if let Command::Live(args) = live_custom.command {
            let cfg = resolve_live_config(&args, &MapEnv::default()).expect("custom resolves");
            assert!(!cfg.fresh_prices);
            assert_eq!(
                cfg.enabled_streams,
                vec![
                    OrderflowStreamKind::StateStream,
                    OrderflowStreamKind::PublicMempool,
                    OrderflowStreamKind::MevBlocker,
                    OrderflowStreamKind::Servo,
                    OrderflowStreamKind::MevShare,
                    OrderflowStreamKind::Claim,
                ]
            );
            assert_eq!(
                cfg.enabled_channels,
                vec![
                    WaveChannelKind::BuilderBundle,
                    WaveChannelKind::MevShare,
                    WaveChannelKind::MevBlocker,
                    WaveChannelKind::Servo,
                ]
            );
        }

        let live_bad_stream = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/w4-live-bad",
            "--dry-run",
            "--streams",
            "bogus-stream",
            "--expected-release-sha256",
            pinned_sha,
        ])
        .expect("parses");
        if let Command::Live(args) = live_bad_stream.command {
            assert!(resolve_live_config(&args, &MapEnv::default()).is_err());
        }

        let live_bad_beacon = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/w4-live-bad",
            "--dry-run",
            "--beacon-sse-url",
            "ftp://127.0.0.1:5052",
            "--expected-release-sha256",
            pinned_sha,
        ])
        .expect("parses");
        if let Command::Live(args) = live_bad_beacon.command {
            assert!(resolve_live_config(&args, &MapEnv::default()).is_err());
        }

        // 2. Stage-6.5-gated `live --broadcast` fail-closed matrix (strictly offline config checks!)
        let session_armed_path = tmp.join("session-armed.json");
        let session_unarmed_path = tmp.join("session-unarmed.json");
        let session_expired_path = tmp.join("session-expired.json");
        fs::write(
            &session_armed_path,
            r#"{"sessionId":"sess-stage65-001","maxBlocks":10,"maxSpendWei":"100000000000000000","expiresAtMs":4102444800000,"armed":true}"#,
        )
        .expect("write armed session");
        fs::write(
            &session_unarmed_path,
            r#"{"sessionId":"sess-stage65-002","maxBlocks":10,"maxSpendWei":"100000000000000000","expiresAtMs":4102444800000,"armed":false}"#,
        )
        .expect("write unarmed session");
        fs::write(
            &session_expired_path,
            r#"{"sessionId":"sess-stage65-003","maxBlocks":10,"maxSpendWei":"100000000000000000","expiresAtMs":1000,"armed":true}"#,
        )
        .expect("write expired session");
        let real_tipper = "0x1111111111111111111111111111111111111111";

        // 2a. Missing bounded session fails closed
        let bc_no_sess = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/w4-bc",
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--release-dir",
            "/tmp/rel",
            "--expected-release-sha256",
            pinned_sha,
            "--coinbase-tipper",
            real_tipper,
        ])
        .expect("parses");
        if let Command::Live(args) = bc_no_sess.command {
            let err = expect_err_msg(
                resolve_live_config(&args, &MapEnv::default()),
                "broadcast without bounded session must fail closed",
            );
            assert!(err.contains("--bounded-live-session"), "err={err}");
        }

        // 2b. Unarmed bounded session fails closed
        let bc_unarmed = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/w4-bc",
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--release-dir",
            "/tmp/rel",
            "--expected-release-sha256",
            pinned_sha,
            "--coinbase-tipper",
            real_tipper,
            "--bounded-live-session",
            session_unarmed_path.to_str().expect("utf8"),
        ])
        .expect("parses");
        if let Command::Live(args) = bc_unarmed.command {
            assert!(resolve_live_config(&args, &MapEnv::default()).is_err());
        }

        // 2c. Expired bounded session fails closed
        let bc_expired = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/w4-bc",
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--release-dir",
            "/tmp/rel",
            "--expected-release-sha256",
            pinned_sha,
            "--coinbase-tipper",
            real_tipper,
            "--bounded-live-session",
            session_expired_path.to_str().expect("utf8"),
        ])
        .expect("parses");
        if let Command::Live(args) = bc_expired.command {
            assert!(resolve_live_config(&args, &MapEnv::default()).is_err());
        }

        // 2d. Placeholder tipper or missing tipper fails closed
        let bc_placeholder_tipper = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/w4-bc",
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--release-dir",
            "/tmp/rel",
            "--expected-release-sha256",
            pinned_sha,
            "--coinbase-tipper",
            crate::env_config::CANONICAL_DRY_RUN_TIPPER,
            "--bounded-live-session",
            session_armed_path.to_str().expect("utf8"),
        ])
        .expect("parses");
        if let Command::Live(args) = bc_placeholder_tipper.command {
            assert!(resolve_live_config(&args, &MapEnv::default()).is_err());
        }

        // 2e. Missing SHA lock fails closed
        let bc_no_sha = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/w4-bc",
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--release-dir",
            "/tmp/rel",
            "--coinbase-tipper",
            real_tipper,
            "--bounded-live-session",
            session_armed_path.to_str().expect("utf8"),
        ])
        .expect("parses");
        if let Command::Live(args) = bc_no_sha.command {
            let err = expect_err_msg(
                resolve_live_config(&args, &MapEnv::default()),
                "broadcast without SHA lock must fail closed",
            );
            assert!(err.contains("--expected-release-sha256"), "err={err}");
        }

        // 2f. Fully Stage-6.5-gated config resolves cleanly (config-only, zero network!)
        let bc_valid = Cli::try_parse_from([
            "mev-searcher",
            "live",
            "--run-dir",
            "/tmp/w4-bc",
            "--broadcast",
            "--confirm-stage65-broadcast",
            "--release-dir",
            "/tmp/rel",
            "--expected-release-sha256",
            pinned_sha,
            "--coinbase-tipper",
            real_tipper,
            "--max-single-tx-eth",
            "0.25",
            "--min-owner-eth",
            "0.1",
            "--max-gas-gwei",
            "80",
            "--min-net-profit-wei",
            "2000000000000000",
            "--channels",
            "builder-bundle,mev-share,mev-blocker,servo",
            "--bounded-live-session",
            session_armed_path.to_str().expect("utf8"),
        ])
        .expect("parses");
        if let Command::Live(args) = bc_valid.command {
            let cfg = resolve_live_config(&args, &MapEnv::default())
                .expect("Stage 6.5 gated broadcast config resolves");
            assert!(!cfg.dry_run);
            assert!(cfg.broadcast_enabled);
            assert_eq!(cfg.run_id, "sess-stage65-001");
            assert!(cfg.bounded_live_session.is_some());
            assert_eq!(cfg.enabled_channels.len(), 4);
        }

        // 3. `replay` Wave R4 flags (`--mode sequential|event-overlap|wall-1x`, `--replay-frames-dir`,
        //    `--orderflow-journal-dir`, `--package-b-state-fixture`, `--seed-continuation-dir`,
        //    `--emit-gap-report`, `--emit-wide-cap-recall`)
        for (mode_str, expected_mode) in [
            ("sequential", ReplayTimingMode::Sequential),
            ("event-overlap", ReplayTimingMode::EventOverlap),
            ("wall-1x", ReplayTimingMode::Wall1x),
        ] {
            let rep = Cli::try_parse_from([
                "mev-searcher",
                "replay",
                "--run-dir",
                "/tmp/w4-replay",
                "--mode",
                mode_str,
                "--replay-frames-dir",
                "/tmp/frames",
                "--orderflow-journal-dir",
                "/tmp/orderflow",
                "--package-b-state-fixture",
                "/tmp/state-fixture",
                "--seed-continuation-dir",
                "/tmp/cont",
                "--emit-gap-report",
                "--emit-wide-cap-recall",
            ])
            .expect("replay parses");
            if let Command::Replay(args) = rep.command {
                let cfg = resolve_replay_config(&args, &MapEnv::default())
                    .expect("replay config resolves");
                assert_eq!(cfg.replay_timing, expected_mode);
                assert!(cfg.dry_run);
                assert!(!cfg.broadcast_enabled);
                assert!(cfg.emit_gap_report);
                assert!(cfg.emit_wide_cap_recall);
                assert_eq!(cfg.replay_frames_dir.as_deref(), Some(Path::new("/tmp/frames")));
                assert_eq!(
                    cfg.orderflow_journal_dir.as_deref(),
                    Some(Path::new("/tmp/orderflow"))
                );
                assert_eq!(
                    cfg.package_b_state_fixture.as_deref(),
                    Some(Path::new("/tmp/state-fixture"))
                );
                assert_eq!(
                    cfg.seed_continuation_dir.as_deref(),
                    Some(Path::new("/tmp/cont"))
                );
            }
        }

        let _ = fs::remove_dir_all(&tmp);
    }
}
