//! Stage 6.5.3 Hard Fact-Gate Integration Tests for `mev-core::accept` (`w3-accept-core`, 0 Alchemy CU).
//!
//! Verifies:
//! 1. Full pure-Rust `run_protocol_acceptance(...)` against Stage 0 frozen artifacts:
//!    - `/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance/`
//!    - `/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/price-continuation/`
//!    - `/mnt/reth/golden-stage0-state/r20261225-729c7db1/package-b-state-fixture/`
//!    - `/mnt/reth/golden-stage0-state/r20261225-729c7db1/recent-100b-logs-fixture/`
//!
//!    Asserting:
//!    - `quoted_edge_count >= 95,581` (permanently fixing legacy TS 28-edge bug!)
//!    - Rule 4 / `globalTouchIntegrity` = `126/126 PASS` (`rule43Status == "PASS"`, 0 missing/dup/unexpected,
//!      100 blocks / 89,082 logs exact SHA-256 parity with frozen TS `729c7db1`)
//!    - Rule 1 `>= 113/126`, Rule 2 `>= 123/126`, total `passed_families >= 108/126`
//!    - Rule 3 executes `0 wei` exact on all in-window fixture witnesses on `HOT_POOL`/`BULK_POOL` (R-29)
//!      and cleanly classifies historical out-of-window witnesses as `PrunedOutOfWindow`
//!    - `claim-acceptance-gates` passes on all `207` Stage 0 claims (`205` bindings, `205` touch rules)
//!    - Emits valid `protocol-acceptance-receipt.json`, `activation.json`, `acceptance-gap-report.json`,
//!      and `flight-recorder/index.sqlite` readable via `rusqlite`!
//! 2. Pure unit & fail-closed edge-case gates:
//!    - Graph physics (`topology-unreachable`, `upstream-all-unquoted`, `cut-pool-self-conflict`,
//!      Hard Veto `rescuable-multihop-conflict`, `<99%` partial fill)
//!    - Claim conservation math (exact, rounding tolerance, zero, overclaim, excessive loss)
//!    - Fail-closed rejection of non-loopback (Alchemy) RPC URLs (0 Alchemy CU invariant)

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use alloy_primitives::{Address, B256, U256, address};
use mev_contracts::{RuntimeClock, VirtualClock};
use mev_core::accept::{
    ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS, ObjectiveExclusionReason, OfflineContinuationSnapshot,
    ProtocolAcceptanceConfig, ProtocolAcceptanceReceipt, QuotedEdgeInfo, StartupObservationInfo,
    WitnessReplayStatus, classify_graph_physics, evaluate_acceptance_release_admission,
    evaluate_claim_conservation, probe_local_reth_head_readonly, run_protocol_acceptance,
};
use mev_core::pricing::effective_mid::{BlockSourceAnchor, CANONICAL_MAINNET_WETH_ADDR};
use mev_core::ready::SqlPriceEdge;
use rusqlite::Connection;

const SEALED_PKG_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-sealed-acceptance";
const STAGE0_CONT_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-b-dryrun/price-continuation";
const PACKAGE_A3_DIR: &str =
    "/opt/mev-cloud/golden-stage0/r20261225-729c7db1/package-a-accept-protocols";
const PACKAGE_B_STATE_DIR: &str =
    "/mnt/reth/golden-stage0-state/r20261225-729c7db1/package-b-state-fixture";
const RECENT_100B_LOGS_DIR: &str =
    "/mnt/reth/golden-stage0-state/r20261225-729c7db1/recent-100b-logs-fixture";
const WITNESS_SOURCES_DIR: &str = "/opt/mev-cloud/protocol-acceptance/witness-sources";
const FALLBACK_EXCLUSIONS_PATH: &str =
    "/opt/mev-cloud/protocol-acceptance/tables/prices/exclusions-cache.json";

const EXPECTED_RELEASE_SHA256: &str =
    "f455f6fd8ae18fac99ca4966c14bc75ece73e6ac0275ad1bda9408ad5e0af291";
const EXPECTED_L1_FAMILY_FINGERPRINT: &str =
    "6cb19adf4c6e90dd8ce0083ad5b31544f35e33c898246c439a39e573f7522167";
const EXPECTED_STAGE0_CONT_IDENTITY: &str =
    "8f34954d28ee247378cf225a7420c31b8d109a5d801cbe07c59811f8d1ae4562";
const EXPECTED_100B_TOUCH_SHA256: &str =
    "f423047b7c41fc2a41edae3207b0830fb37f3127fae6691c4a25a753bf69dd69";

fn selector_native_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("listener/src/searcher/venues/selector-native")
}

#[test]
fn stage6_5_3_full_protocol_acceptance_stage0_fact_gate_0_cu() -> Result<(), String> {
    let sealed_dir = Path::new(SEALED_PKG_DIR);
    let cont_dir = Path::new(STAGE0_CONT_DIR);
    let pkg_b_dir = Path::new(PACKAGE_B_STATE_DIR);
    let rec_100b_dir = Path::new(RECENT_100B_LOGS_DIR);
    let venues_dir = selector_native_root();

    assert!(sealed_dir.is_dir(), "missing Stage 0 sealed package");
    assert!(cont_dir.is_dir(), "missing Stage 0 price-continuation dir");
    assert!(pkg_b_dir.is_dir(), "missing package-b-state-fixture");
    assert!(rec_100b_dir.is_dir(), "missing recent-100b-logs-fixture");
    assert!(venues_dir.is_dir(), "missing venues/selector-native");

    let out_dir = std::env::temp_dir().join(format!(
        "stage3-accept-core-out-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&out_dir);

    let clock = VirtualClock::new(1_798_225_000_000);
    let cfg = ProtocolAcceptanceConfig {
        sealed_package_dir: sealed_dir.to_path_buf(),
        venues_root: venues_dir,
        continuation_dir: cont_dir.to_path_buf(),
        output_dir: out_dir.clone(),
        expected_release_sha256: Some(EXPECTED_RELEASE_SHA256.to_string()),
        package_b_state_fixture_dir: Some(pkg_b_dir.to_path_buf()),
        recent_100b_logs_fixture_dir: Some(rec_100b_dir.to_path_buf()),
        exclusions_cache_path: Some(
            Path::new(PACKAGE_A3_DIR).join("tables/prices/exclusions-cache.json"),
        ),
        fallback_exclusions_cache_path: Path::new(FALLBACK_EXCLUSIONS_PATH)
            .is_file()
            .then(|| PathBuf::from(FALLBACK_EXCLUSIONS_PATH)),
        selector_tx_counts_path: None,
        witness_sources_dir: Path::new(WITNESS_SOURCES_DIR)
            .is_dir()
            .then(|| PathBuf::from(WITNESS_SOURCES_DIR)),
        backrun_replay_cache_path: Some(Path::new(PACKAGE_A3_DIR).join("backrun-replay-cache.json")),
        rule4_causal_cache_path: Some(
            Path::new(PACKAGE_A3_DIR).join("rule4-causal-replay-cache.json"),
        ),
        local_reth_rpc_url: Some("http://127.0.0.1:8545".to_string()),
        extra_in_window_witnesses: Vec::new(),
        anchor_block_override: None,
    };

    let report = run_protocol_acceptance(&cfg, &clock)?;
    let s = &report.summary;

    // 1. Quoted-edge count strictly >= 95,581 (permanently fixing legacy TS 28-edge bug!)
    assert!(
        s.quoted_edge_count >= 95_581,
        "quoted_edge_count MUST be >= 95,581 (legacy 28-edge bug regression!), got {}",
        s.quoted_edge_count
    );
    assert_eq!(report.continuation_identity, EXPECTED_STAGE0_CONT_IDENTITY);
    assert_eq!(report.continuation_delta_count, 139);
    assert_eq!(s.anchor_block, 26_708_786);

    // 2. Catalog & Rule 1 >= 113/126
    assert_eq!(report.rule1.total_catalog_families, 177);
    assert_eq!(s.total_families, 126);
    assert_eq!(
        report.rule1.l1_family_fingerprint,
        EXPECTED_L1_FAMILY_FINGERPRINT
    );
    assert!(
        report.rule1.global_violations.is_empty(),
        "Rule 1 global violations: {:?}",
        report.rule1.global_violations
    );
    assert!(
        s.rule1_passed >= 113,
        "Rule 1 passed MUST be >= 113/126, got {}/{}",
        s.rule1_passed,
        s.total_families
    );

    // 3. Rule 2 >= 123/126 (strictly >= sealed Package A-1 baseline!) + universal checks completed
    assert!(
        s.rule2_passed >= 123,
        "Rule 2 passed MUST be >= 123/126, got {}/{} (fails: {:?})",
        s.rule2_passed,
        s.total_families,
        report
            .rule2
            .rows_by_selector
            .iter()
            .filter(|(_, r)| r.status == "FAIL")
            .map(|(k, r)| (k, r.quoted, r.effective_denominator, r.effective_quoted_pct))
            .collect::<Vec<_>>()
    );
    assert_eq!(
        report.rule2.universal_checks_done, report.rule2.universal_checks_total,
        "all universal checks must complete"
    );
    assert!(
        report.rule2.universal_checks_total > 0,
        "expected non-zero universal checks executed on residual unquoted edges"
    );

    // 4. Rule 3: 0-wei exact on ALL in-window witnesses + clean PrunedOutOfWindow accounting
    assert!(
        report.rule3.in_window_replayed_count >= 6,
        "expected >= 6 real in-window witnesses replayed across major families, got {}",
        report.rule3.in_window_replayed_count
    );
    assert_eq!(
        report.rule3.in_window_exact_0_wei_count, report.rule3.in_window_replayed_count,
        "EVERY in-window witness MUST match to STRICT 0 wei! results={:?}",
        report.rule3.in_window_results
    );
    assert_eq!(report.rule3.in_window_failed_count, 0);
    assert!(
        report
            .rule3
            .in_window_results
            .iter()
            .any(|r| r.executed_on_pool == "HOT_POOL")
            && report
                .rule3
                .in_window_results
                .iter()
                .any(|r| r.executed_on_pool == "BULK_POOL"),
        "Rule 3 witness replay must exercise HOT_POOL and BULK_POOL per R-29"
    );
    assert!(
        report.rule3.pruned_out_of_window_count > 0,
        "historical witnesses older than fixture/Reth floor must be cleanly reported as PrunedOutOfWindow"
    );
    if Path::new(WITNESS_SOURCES_DIR).is_dir() {
        assert!(
            report.rule3.witness_store_readable_samples >= 8,
            "expected >= 8 gzipped witness-source-store records decompressed and verified, got {}",
            report.rule3.witness_store_readable_samples
        );
    }
    assert!(
        s.rule3_passed >= 118,
        "Rule 3 passed MUST be >= 118/126, got {}/{}",
        s.rule3_passed,
        s.total_families
    );

    // 5. Rule 4 / globalTouchIntegrity = 126/126 PASS (0 missing, 0 dup, 0 unexpected, 89,082 logs exact!)
    let gti = &report.rule4.global_touch_integrity;
    assert_eq!(gti.rule43_status, "PASS", "gti={gti:?}");
    assert!(gti.engine_verified);
    assert!(gti.global_singleton_violations.is_empty());
    assert_eq!(gti.rule43_missing_count, 0);
    assert_eq!(gti.rule43_duplicate_count, 0);
    assert_eq!(gti.rule43_unexpected_count, 0);
    assert_eq!(
        s.rule4_passed, 126,
        "Rule 4 MUST pass 126/126, got {}/{}",
        s.rule4_passed, s.total_families
    );
    let lm = report
        .rule4
        .log_metrics
        .as_ref()
        .ok_or_else(|| "expected 100-block log metrics".to_string())?;
    assert_eq!(lm.blocks_processed, 100);
    assert_eq!(lm.total_logs_processed, 89_082);
    assert_eq!(lm.total_fallback_managers, 0);
    assert_eq!(lm.total_invalidated_legs, 0);
    assert_eq!(lm.total_claim_touched, 386);
    assert_eq!(lm.combined_touch_sha256, EXPECTED_100B_TOUCH_SHA256);

    // 6. Overall passed families strictly >= sealed Package A-1 baseline (108/126)!
    assert!(
        s.passed_families >= 108,
        "passed_families MUST be >= 108/126 (sealed A1 baseline), got {}/{} (failed: {:?})",
        s.passed_families,
        s.total_families,
        report.gap_report.failed_families
    );

    // 7. Claim acceptance gates: all 207 claims / 205 bindings / 205 touch rules PASS!
    assert!(
        report.claims.passed,
        "claim-acceptance-gates must PASS: {:?}",
        report.claims.failure_reasons
    );
    assert_eq!(report.claims.total_claim_instances, 207);
    assert_eq!(report.claims.total_claim_bindings, 205);
    assert_eq!(report.claims.total_claim_touch_rules, 205);
    assert_eq!(report.claims.gate4.quarantined_claim_count, 0);
    assert_eq!(report.claims.gate4.live_log_claim_touches, 386);

    // 8. Verify emitted artifacts on disk: protocol-acceptance-receipt.json, activation.json,
    //    acceptance-gap-report.json, and rusqlite flight-recorder/index.sqlite!
    assert!(report.receipt_path.is_file());
    assert!(report.activation_path.is_file());
    assert!(report.gap_report_path.is_file());
    assert!(report.sqlite_path.is_file());

    let parsed_receipt: ProtocolAcceptanceReceipt = serde_json::from_str(
        &fs::read_to_string(&report.receipt_path)
            .map_err(|e| format!("read emitted receipt: {e}"))?,
    )
    .map_err(|e| format!("parse emitted receipt: {e}"))?;
    assert_eq!(parsed_receipt.schema_version, 1);
    assert_eq!(parsed_receipt.families.len(), 126);
    assert_eq!(parsed_receipt.quoted_edge_count, s.quoted_edge_count);
    assert_eq!(parsed_receipt.global_touch_integrity.rule43_status, "PASS");

    // Verify launch admission guard passes on the freshly emitted receipt!
    let admission = evaluate_acceptance_release_admission(
        &parsed_receipt,
        &report.rule1.adapted_families,
        s.anchor_block + 100,
        ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS,
    );
    assert!(
        admission.passed,
        "launch admission must PASS on emitted receipt: {:?}",
        admission.global_violations
    );
    assert_eq!(admission.allowed_selectors.len(), s.passed_families);

    // Verify rusqlite `index.sqlite` is valid and contains all acceptance trace rows!
    let conn = Connection::open(&report.sqlite_path)
        .map_err(|e| format!("rusqlite open emitted index.sqlite: {e}"))?;
    let row_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM trace_events", [], |r| r.get(0))
        .map_err(|e| format!("query trace_events count: {e}"))?;
    assert_eq!(row_count as usize, report.sqlite_rows_written);
    assert!(
        row_count >= 126 + (report.rule3.in_window_replayed_count as i64) + 2,
        "expected >= 134 acceptance trace rows in index.sqlite, got {row_count}"
    );
    let terminal_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM trace_events WHERE is_terminal = 1 AND outcome = 'accept_complete'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| format!("query terminal acceptance row: {e}"))?;
    assert_eq!(terminal_count, 1);

    eprintln!(
        "[STAGE 6.5.3 PASS] anchor={} quoted_edges={} total={} passed={} (R1={} R2={} R3={} R4={}) \
         universal_checks={}/{} in_window_0wei={}/{} pruned_witnesses={} claims={}/{} sqlite_rows={} \
         elapsed_ms={} clock_ms={}",
        s.anchor_block,
        s.quoted_edge_count,
        s.total_families,
        s.passed_families,
        s.rule1_passed,
        s.rule2_passed,
        s.rule3_passed,
        s.rule4_passed,
        report.rule2.universal_checks_done,
        report.rule2.universal_checks_total,
        report.rule3.in_window_exact_0_wei_count,
        report.rule3.in_window_replayed_count,
        report.rule3.pruned_out_of_window_count,
        report.claims.total_claim_bindings,
        report.claims.total_claim_instances,
        report.sqlite_rows_written,
        report.elapsed_ms,
        clock.now_unix_ms(),
    );

    let _ = fs::remove_dir_all(&out_dir);
    Ok(())
}

#[test]
fn stage6_5_3_unit_graph_physics_claim_conservation_and_0cu_loopback_guard() -> Result<(), String> {
    // 1. Pure Graph Physics Ruler 1 verification (all 4 exclusion reasons + Hard Veto!)
    let weth: Address = CANONICAL_MAINNET_WETH_ADDR;
    let tok_a = address!("1111111111111111111111111111111111111111");
    let tok_b = address!("2222222222222222222222222222222222222222");
    let tok_unreach = address!("3333333333333333333333333333333333333333");
    let tok_unquoted = address!("4444444444444444444444444444444444444444");
    let pool1 = address!("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    let pool2 = address!("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    let pool3 = address!("cccccccccccccccccccccccccccccccccccccccc");
    let pool4 = address!("dddddddddddddddddddddddddddddddddddddddd");

    let mk_edge = |id: &str, pool: Address, tin: Address, tout: Address| SqlPriceEdge {
        candidate_instance_key: id.to_string(),
        chain_id: 1,
        selector: "0x022c0d9f".to_string(),
        pool_address: pool,
        pool_namespace: None,
        pool_id: None,
        token_in: tin,
        token_in_id: None,
        token_out: tout,
        token_out_id: None,
        hook_data: None,
    };

    let edges = vec![
        mk_edge("e-weth-a-q", pool1, weth, tok_a),
        mk_edge("e-a-weth-cut", pool1, tok_a, weth), // only path to tok_a uses pool1 -> cut-pool-self-conflict!
        mk_edge("e-weth-b-q", pool2, weth, tok_b),
        mk_edge("e-b-weth-veto", pool3, tok_b, weth), // pool3 disjoint from pool2 -> Hard Veto rescuable-multihop-conflict!
        mk_edge("e-unreach", pool4, tok_unreach, weth), // tok_unreach unreachable from WETH -> topology-unreachable!
        mk_edge("e-weth-uq", pool4, weth, tok_unquoted), // statically reachable, unquoted
        mk_edge("e-uq-out", pool3, tok_unquoted, tok_a), // upstream-all-unquoted!
        mk_edge("e-partial", pool2, weth, tok_unquoted), // startup <99% partial fill!
    ];

    let mut quoted_rows = BTreeMap::new();
    quoted_rows.insert(
        "e-weth-a-q".to_string(),
        QuotedEdgeInfo {
            edge_id: "e-weth-a-q".to_string(),
            selector: "0x022c0d9f".to_string(),
            token_in: format!("{weth:#x}"),
            token_out: format!("{tok_a:#x}"),
            pool_key: format!("{pool1:#x}||"),
            amount_in: U256::from(20_000_000_000_000_000u128),
            amount_out: U256::from(1_000_000_000u64),
            amount_spent: Some(U256::from(20_000_000_000_000_000u128)),
            variant_id: None,
            program_key: None,
        },
    );
    quoted_rows.insert(
        "e-weth-b-q".to_string(),
        QuotedEdgeInfo {
            edge_id: "e-weth-b-q".to_string(),
            selector: "0x022c0d9f".to_string(),
            token_in: format!("{weth:#x}"),
            token_out: format!("{tok_b:#x}"),
            pool_key: format!("{pool2:#x}||"),
            amount_in: U256::from(20_000_000_000_000_000u128),
            amount_out: U256::from(2_000_000_000u64),
            amount_spent: Some(U256::from(20_000_000_000_000_000u128)),
            variant_id: None,
            program_key: None,
        },
    );

    let mut row_status = HashMap::new();
    row_status.insert("e-b-weth-veto".to_string(), "missing-valuation".to_string());

    let mut startup_obs = HashMap::new();
    startup_obs.insert(
        "e-partial".to_string(),
        StartupObservationInfo {
            status: "success".to_string(),
            amount_in: Some(U256::from(10_000u64)),
            amount_out: Some(U256::from(5_000u64)),
            amount_spent: Some(U256::from(5_000u64)), // 50% < 99% -> partial-fill-shallow-depth!
            failure_stage: None,
        },
    );

    let cont = OfflineContinuationSnapshot {
        identity: "test".to_string(),
        source: BlockSourceAnchor {
            number: 26_708_786,
            hash: B256::ZERO,
            generation: 1,
        },
        baseline_file: "baseline.bin".to_string(),
        baseline_block: 26_708_589,
        delta_count: 0,
        max_input_path_hops: 4,
        reference_weth_input: U256::from(20_000_000_000_000_000u128),
        entry_tokens: BTreeSet::new(),
        quoted_rows,
        row_status_by_edge_id: row_status,
        continuation_rows_by_selector: BTreeMap::new(),
        disabled_edge_ids: HashSet::new(),
        sim_reject_pools: HashSet::new(),
        startup_observations: startup_obs,
        recent_delta_quotes: Vec::new(),
    };

    let gp = classify_graph_physics(&edges, &cont);
    assert_eq!(gp.quoted_ids.len(), 2);
    assert_eq!(
        gp.excluded.get("e-a-weth-cut"),
        Some(&ObjectiveExclusionReason::CutPoolSelfConflict)
    );
    assert_eq!(
        gp.excluded.get("e-unreach"),
        Some(&ObjectiveExclusionReason::TopologyUnreachable)
    );
    assert_eq!(
        gp.excluded.get("e-uq-out"),
        Some(&ObjectiveExclusionReason::UpstreamAllUnquoted)
    );
    assert_eq!(
        gp.excluded.get("e-partial"),
        Some(&ObjectiveExclusionReason::PartialFillShallowDepth)
    );
    assert!(
        gp.rescuable_multihop_conflict.contains("e-b-weth-veto"),
        "Hard Veto: disjoint multihop missing-valuation edge must NOT be excluded"
    );

    // 2. Claim conservation invariants
    let tol = U256::from(2u64);
    assert!(evaluate_claim_conservation(U256::from(500u64), U256::from(500u64), tol).is_ok());
    assert!(evaluate_claim_conservation(U256::from(500u64), U256::from(498u64), tol).is_ok());
    assert!(evaluate_claim_conservation(U256::from(500u64), U256::from(497u64), tol).is_err());
    assert!(evaluate_claim_conservation(U256::from(500u64), U256::from(501u64), tol).is_err());
    assert!(evaluate_claim_conservation(U256::from(500u64), U256::ZERO, tol).is_err());

    // 3. 0 Alchemy CU fail-closed loopback guard
    let err = probe_local_reth_head_readonly("https://eth-mainnet.g.alchemy.com/v2/secret");
    assert!(
        err.is_err(),
        "non-loopback Alchemy RPC URL MUST fail closed in 0-CU accept mode"
    );

    // 4. WitnessReplayStatus serde roundtrip check
    let st = WitnessReplayStatus::PrunedOutOfWindow {
        block_number: 26_155_930,
        available_floor: 26_708_683,
    };
    let s = serde_json::to_string(&st).map_err(|e| format!("ser: {e}"))?;
    let d: WitnessReplayStatus = serde_json::from_str(&s).map_err(|e| format!("de: {e}"))?;
    assert_eq!(st, d);

    // 5. Rule 3 multi-witness fail-closed aggregation (a later ExactMatch0Wei MUST NOT mask an earlier failure)
    let mk_witness = |label: &str, edge_id: &str, status: WitnessReplayStatus, diff_wei: u128| {
        mev_core::accept::InWindowWitnessResult {
            label: label.to_string(),
            selector: "0x022c0d9f".to_string(),
            program_id: "v2-swap".to_string(),
            edge_id: edge_id.to_string(),
            block_number: 26_708_786,
            amount_in: "1000".to_string(),
            expected_amount_out: "2000".to_string(),
            actual_amount_out: if diff_wei == 0 {
                Some("2000".to_string())
            } else {
                Some((2000u128.saturating_sub(diff_wei)).to_string())
            },
            diff_wei: diff_wei.to_string(),
            executed_on_pool: "HOT_POOL".to_string(),
            status,
        }
    };

    assert!(mev_core::accept::aggregate_in_window_program_verdict(&[]).is_none());

    let w_pass_1 = mk_witness("w-pass-1", "edge-1", WitnessReplayStatus::ExactMatch0Wei, 0);
    let w_pass_2 = mk_witness("w-pass-2", "edge-2", WitnessReplayStatus::ExactMatch0Wei, 0);
    let w_mismatch = mk_witness(
        "w-mismatch",
        "edge-bad-1",
        WitnessReplayStatus::MismatchWei {
            expected: "2000".to_string(),
            actual: "1993".to_string(),
            diff_wei: "7".to_string(),
        },
        7,
    );
    let w_revert = mk_witness(
        "w-revert",
        "edge-bad-2",
        WitnessReplayStatus::Reverted {
            reason: "execution reverted".to_string(),
        },
        2000,
    );

    // [fail, pass] -> MUST fail closed and surface the failing witness!
    let v_fail_then_pass =
        mev_core::accept::aggregate_in_window_program_verdict(&[&w_mismatch, &w_pass_1])
            .ok_or_else(|| "expected verdict".to_string())?;
    assert!(!v_fail_then_pass.ok);
    assert_eq!(v_fail_then_pass.exact_0_wei_count, 1);
    assert_eq!(v_fail_then_pass.failed_count, 1);
    assert_eq!(v_fail_then_pass.representative_edge_id, "edge-bad-1");
    assert_eq!(v_fail_then_pass.failure_reasons.len(), 1);
    assert!(v_fail_then_pass.failure_reasons[0].contains("w-mismatch"));

    // [pass, fail] -> MUST fail closed!
    let v_pass_then_fail =
        mev_core::accept::aggregate_in_window_program_verdict(&[&w_pass_1, &w_revert])
            .ok_or_else(|| "expected verdict".to_string())?;
    assert!(!v_pass_then_fail.ok);
    assert_eq!(v_pass_then_fail.representative_edge_id, "edge-bad-2");
    assert!(matches!(
        v_pass_then_fail.representative_status,
        WitnessReplayStatus::Reverted { .. }
    ));

    // [fail1, fail2] -> records ALL failed witness reasons!
    let v_both_fail =
        mev_core::accept::aggregate_in_window_program_verdict(&[&w_mismatch, &w_revert])
            .ok_or_else(|| "expected verdict".to_string())?;
    assert!(!v_both_fail.ok);
    assert_eq!(v_both_fail.failed_count, 2);
    assert_eq!(v_both_fail.failure_reasons.len(), 2);
    assert!(v_both_fail.failure_reasons[0].contains("w-mismatch"));
    assert!(v_both_fail.failure_reasons[1].contains("w-revert"));

    // [pass1, pass2] -> passes cleanly!
    let v_all_pass =
        mev_core::accept::aggregate_in_window_program_verdict(&[&w_pass_1, &w_pass_2])
            .ok_or_else(|| "expected verdict".to_string())?;
    assert!(v_all_pass.ok);
    assert_eq!(v_all_pass.exact_0_wei_count, 2);
    assert_eq!(v_all_pass.failed_count, 0);
    assert_eq!(
        v_all_pass.representative_status,
        WitnessReplayStatus::ExactMatch0Wei
    );
    assert!(v_all_pass.failure_reasons.is_empty());

    Ok(())
}
