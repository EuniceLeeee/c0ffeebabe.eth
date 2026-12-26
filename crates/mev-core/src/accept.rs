//! Wave R3 Track 3 (`w3-accept-core`): Pure-Rust Third Entrypoint `accept` Core (`mev-core::accept`).
//!
//! Replaces legacy TS `protocol-acceptance-test.ts` + `quoted-edge-funnel-gate.ts` +
//! `rule4-causal-precision-replay.ts` + `claim-acceptance-gates.ts` with a pure-Rust engine that:
//! 1. Directly streams ALL **`95,581+` quoted edges** from `price-continuation/` (`baseline-*.bin` +
//!    `delta-1..N.bin` via `mev_core::pricing::v8_codec` & `continuation`), permanently fixing the
//!    legacy TS `--seed-continuation-dir` 28-edge bug!
//! 2. Evaluates all **4 protocol acceptance rules** across all 177 catalog / 126 adapted families:
//!    - **Rule 1**: Catalog / selector coverage, `l1FamilyFingerprint`, `activation.json`,
//!      `program-bindings`, and `selector-tx-counts` census (`>= 85%` / `>= 75%` claim).
//!    - **Rule 2**: 3-layer `quoted-edge-funnel-gate` (Ruler 1 pure graph physics, Ruler 2
//!      exclusions cache + on-chain `OfflineSqliteStateBackend` universal checks on `BULK_POOL`,
//!      Ruler 3 partial dry-run sealed reconciliation).
//!    - **Rule 3**: `WitnessSourceStore` (gzipped JSON) + real **`0 wei`** exact witness replay
//!      via `mev-revm` + `mev-selector-vm` strictly on `HOT_POOL`/`BULK_POOL` (R-29) against
//!      `package-b-state-fixture` / `recent-100b-logs-fixture` (and optional read-only loopback Reth,
//!      **0 Alchemy CU!**), cleanly classifying historical witnesses as `PrunedOutOfWindow`.
//!    - **Rule 4**: `mev_core::touch::TouchIndex` replay over real block logs
//!      (`recent-100b-logs-fixture/logs.jsonl`, 100 blocks / 89,082 logs) + 177-family `touched.json`
//!      + `globalTouchIntegrity.rule43Status == "PASS"`.
//! 3. Evaluates all **`claim-acceptance-gates`** (all 207 claim instances / 205 bindings / 205 touch
//!    rules) and emits canonical `protocol-acceptance-receipt.json`, `activation.json`,
//!    `acceptance-gap-report.json`, and `flight-recorder/index.sqlite` (`rusqlite`).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - ZERO `napi` dependencies
//! - ZERO raw `SystemTime::now()` (all timestamps via `mev_contracts::RuntimeClock`)
//! - ZERO runtime `.unwrap()` / `.expect()`

#![forbid(unsafe_code)]

pub mod claims;
pub mod continuation_loader;
pub mod receipt;
pub mod rule1_catalog;
pub mod rule2_funnel;
pub mod rule3_witness;
pub mod rule4_touch;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use alloy_primitives::B256;
use mev_contracts::RuntimeClock;
use mev_selector_vm::definition::{SelectorFamilyDomain, SelectorNativeCatalog};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::pricing::state_backend::OfflineSqliteStateFixture;
use crate::ready::canonical::format_addr_lower;
use crate::ready::{SealedPackageLoadOptions, SqlPriceEdge, load_ready_runtime};

pub use claims::{
    CLAIM_ACCEPTANCE_SCHEMA_VERSION, ClaimAcceptanceReport, ClaimGate1Report, ClaimGate2Report,
    ClaimGate3Report, ClaimGate4Report, ClaimProgramVerificationEvidence,
    evaluate_claim_acceptance_gates, evaluate_claim_conservation,
    extract_claim_program_evidences_from_sealed_receipt,
};
pub use continuation_loader::{
    DEFAULT_MAX_INPUT_PATH_HOPS, DEFAULT_REFERENCE_WETH_INPUT_WEI, OfflineContinuationSnapshot,
    QuotedEdgeInfo, StartupObservationInfo, edge_pool_key, load_continuation_snapshot_offline,
};
pub use receipt::{
    ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS, AcceptanceGapReport, ClaimBindingsReceiptEntry,
    ClaimTouchBindingsReceiptEntry, FamilyAcceptanceMetrics, FamilyAcceptanceRecord,
    ProgramAcceptanceRecord, ProtocolAcceptanceReceipt, ReleaseAdmissionVerdict,
    TouchBindingsReceiptEntry, build_receipt_activation_and_gap,
    evaluate_acceptance_release_admission, write_acceptance_trace_rows_to_sqlite,
    write_json_atomic,
};
pub use rule1_catalog::{
    ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT, AdaptedFamilyInfo, CLAIM_ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT,
    CrossFamilyCollisionBucket, PRICING_HASH_SCHEMA_VERSION, Rule1FamilyEvaluation, Rule1Report,
    SelectorTxCensusEntry, compute_family_discovery_hash, compute_family_pricing_hash,
    discover_adapted_families, evaluate_rule1_catalog_and_coverage,
    extract_census_from_sealed_receipt, load_selector_tx_counts_json,
    verify_venues_root_against_release_files,
};
pub use rule2_funnel::{
    ACCEPTANCE_GATE2_MIN_QUOTED_PCT, ACCEPTANCE_REFRESH_INTERVAL_BLOCKS, CachedExclusionEntry,
    GapCategory, GraphPhysicsClassification, ObjectiveExclusionReason, QuotedEdgeExclusionStore,
    Rule2FunnelReport, SelectorFunnelGateRow, classify_graph_physics,
    evaluate_rule2_quoted_edge_funnel,
};
pub use rule3_witness::{
    BackrunReplayCache, CachedBackrunProof, HistoricalIdentityMatch, HistoricalProgramEvidence,
    InWindowProgramVerdict, InWindowWitnessCase, InWindowWitnessResult, ProgramVerificationIdentity,
    ProgramVerificationOutcome, ReplayStateWindow, Rule3FamilyEvaluation, Rule3WitnessReport,
    WitnessReceiptRecord, WitnessReplayStatus, WitnessSourceIndexEntry, WitnessSourceRecord,
    WitnessSourceStore, WitnessTxRecord, aggregate_in_window_program_verdict,
    build_default_stage0_in_window_witnesses, evaluate_rule3_witness_replay,
    probe_local_reth_head_readonly, verify_historical_program_evidence,
};
pub use rule4_touch::{
    CachedRule43Proof, GlobalTouchIntegrity, KnownScopedVaultSets, LogWindowTouchMetrics,
    Rule43CausalObligation, Rule43ObligationPolicy, Rule4FamilyEvaluation, Rule4TouchReport,
    StructuralSharedContractIndex, collect_rule43_causal_obligations,
    derive_known_scoped_vault_sets, evaluate_rule4_touch_integrity,
    replay_touch_index_over_logs_jsonl, replay_touch_index_over_logs_jsonl_with_counts,
};

/// Evaluates fail-closed `--enforce-active` failures against the EXACT required baseline
/// (`prior_active_selectors ∩ explicit_selector_filter`) (P0-14).
///
/// Any prior-active selector in the required baseline that is MISSING from `statuses`, unrun,
/// or has any status other than `"PASS"` MUST enter the returned failure list (sorted
/// deterministically).
pub fn evaluate_enforce_active_baseline<'a, I>(
    statuses: I,
    prior_active: &BTreeSet<String>,
    selector_filters: &[String],
) -> Vec<String>
where
    I: IntoIterator<Item = (&'a str, &'a str)>,
{
    let mut status_by_selector: BTreeMap<String, &str> = BTreeMap::new();
    for (sel, status) in statuses {
        status_by_selector.insert(sel.trim().to_ascii_lowercase(), status);
    }

    let filter_set: BTreeSet<String> = selector_filters
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let mut failed = Vec::new();
    for raw_sel in prior_active {
        let sel = raw_sel.trim().to_ascii_lowercase();
        if sel.is_empty() {
            continue;
        }
        if !filter_set.is_empty() && !filter_set.contains(&sel) {
            continue;
        }
        match status_by_selector.get(&sel).copied() {
            Some("PASS") => {}
            _ => failed.push(sel),
        }
    }
    failed.sort();
    failed.dedup();
    failed
}

/// Preserved canonical summary struct returned by `mev_core::accept::run_protocol_acceptance`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolAcceptanceSummary {
    pub anchor_block: u64,
    pub total_families: usize,
    pub passed_families: usize,
    pub quoted_edge_count: usize,
    pub rule1_passed: usize,
    pub rule2_passed: usize,
    pub rule3_passed: usize,
    pub rule4_passed: usize,
}

/// Complete configuration for [`run_protocol_acceptance`].
#[derive(Debug, Clone)]
pub struct ProtocolAcceptanceConfig {
    /// Sealed Stage 0 release/acceptance package root (contains `release.json`, `runtime-input/`,
    /// `acceptance/{activation.json, protocol-acceptance-receipt.json, program-bindings/, ...}`).
    pub sealed_package_dir: PathBuf,
    /// Declarative 177-family `venues/selector-native/` directory.
    pub venues_root: PathBuf,
    /// Directory containing `price-continuation/` (`current.bin`, `baseline-*.bin`, `delta-*.bin`).
    pub continuation_dir: PathBuf,
    /// Output directory where `protocol-acceptance-receipt.json`, `activation.json`,
    /// `acceptance-gap-report.json`, and `flight-recorder/index.sqlite` are written.
    pub output_dir: PathBuf,
    /// Optional expected `releaseSha256` fail-closed lock for `sealed_package_dir/release.json`.
    pub expected_release_sha256: Option<String>,
    /// Optional `package-b-state-fixture` directory (containing `state-snapshot-26708683-26708787.sqlite`).
    pub package_b_state_fixture_dir: Option<PathBuf>,
    /// Optional `recent-100b-logs-fixture` directory (containing `logs.jsonl` and `state-snapshot-*.sqlite`).
    pub recent_100b_logs_fixture_dir: Option<PathBuf>,
    /// Optional primary `exclusions-cache.json` path (e.g. `package-a-accept-protocols/tables/prices/exclusions-cache.json`).
    pub exclusions_cache_path: Option<PathBuf>,
    /// Optional fallback `exclusions-cache.json` path.
    pub fallback_exclusions_cache_path: Option<PathBuf>,
    /// Optional `selector-tx-counts.json` path (when omitted, falls back to sealed receipt census).
    pub selector_tx_counts_path: Option<PathBuf>,
    /// Optional `witness-source-store` root directory (`tx-index-map.json` + `records/*.json.gz`).
    pub witness_sources_dir: Option<PathBuf>,
    /// Optional `backrun-replay-cache.json` path.
    pub backrun_replay_cache_path: Option<PathBuf>,
    /// Optional `rule4-causal-replay-cache.json` path.
    pub rule4_causal_cache_path: Option<PathBuf>,
    /// Optional read-only local Reth loopback JSON-RPC URL (`http://127.0.0.1:8545`, 0 Alchemy CU).
    /// Non-loopback URLs are rejected fail-closed!
    pub local_reth_rpc_url: Option<String>,
    /// Optional caller-supplied extra in-window witness replay cases.
    pub extra_in_window_witnesses: Vec<InWindowWitnessCase>,
    /// Optional explicit anchor block equality assertion against `continuation.source.number` (P0-17).
    /// NEVER overrides the continuation's block number; returns an explicit mismatch `Err` if it
    /// differs from the verified continuation block identity.
    pub anchor_block_override: Option<u64>,
}

/// Complete output bundle returned by [`run_protocol_acceptance`].
#[derive(Debug, Clone)]
pub struct ProtocolAcceptanceReport {
    pub summary: ProtocolAcceptanceSummary,
    pub continuation_identity: String,
    pub continuation_delta_count: usize,
    pub rule1: Rule1Report,
    pub rule2: Rule2FunnelReport,
    pub rule3: Rule3WitnessReport,
    pub rule4: Rule4TouchReport,
    pub claims: ClaimAcceptanceReport,
    pub receipt: ProtocolAcceptanceReceipt,
    pub activation: crate::ready::ActivationDocument,
    pub gap_report: AcceptanceGapReport,
    pub receipt_path: PathBuf,
    pub activation_path: PathBuf,
    pub gap_report_path: PathBuf,
    pub sqlite_path: PathBuf,
    pub sqlite_rows_written: usize,
    pub elapsed_ms: u64,
}

fn find_sqlite_in_dir(dir: &Path) -> Option<PathBuf> {
    if dir.is_file() {
        return Some(dir.to_path_buf());
    }
    let rd = fs::read_dir(dir).ok()?;
    let mut matches: Vec<PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .map(|s| s.eq_ignore_ascii_case("sqlite"))
                    .unwrap_or(false)
        })
        .collect();
    matches.sort();
    matches.into_iter().next()
}

fn read_json_optional(path: &Path) -> Result<Option<Value>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(path)
        .map_err(|e| format!("read json '{}': {e}", path.display()))?;
    let val = serde_json::from_str(&text)
        .map_err(|e| format!("parse json '{}': {e}", path.display()))?;
    Ok(Some(val))
}

/// Executes the complete pure-Rust 4-Rule Protocol Acceptance Engine + Claim Acceptance Gates:
/// 1. Loads & cryptographically verifies the sealed Ready package (`releaseSha256`, 178k SQL edges,
///    `activation.json`, `program-bindings`, `edge-touch-bindings`, `claim-instances`,
///    `claim-bindings`, `claim-touch-bindings`) and all 177 declarative selector families.
/// 2. Streams ALL `95,581+` quoted edges from `price-continuation/` (`baseline-*.bin` + `delta-*.bin`).
/// 3. Runs Rule 1, Claim Acceptance Gates (all 207 claims), Rule 2 (`quoted-edge-funnel-gate`),
///    Rule 3 (in-window `0 wei` exact REVM replay on `HOT_POOL`/`BULK_POOL` + `PrunedOutOfWindow`
///    classification), and Rule 4 (`TouchIndex` over 100-block logs + `globalTouchIntegrity`).
/// 4. Atomically emits `protocol-acceptance-receipt.json`, `activation.json`,
///    `acceptance-gap-report.json`, and `flight-recorder/index.sqlite` (`rusqlite`).
pub fn run_protocol_acceptance(
    config: &ProtocolAcceptanceConfig,
    clock: &dyn RuntimeClock,
) -> Result<ProtocolAcceptanceReport, String> {
    let start_ms = clock.now_unix_ms();

    // 1. Load & verify sealed Ready package + 177-family Ready/Touch runtime + 177-family SelectorVM catalog.
    let load_opts = SealedPackageLoadOptions {
        expected_release_sha256: config.expected_release_sha256.clone(),
        require_all_listed_release_files: false,
        enforce_touch_engine_fingerprint: None,
    };
    let ready_runtime = load_ready_runtime(
        &config.sealed_package_dir,
        &config.venues_root,
        &load_opts,
        clock,
    )?;
    let selector_catalog = SelectorNativeCatalog::load_from_dir(&config.venues_root)?;

    let sealed_receipt_path = config
        .sealed_package_dir
        .join("acceptance")
        .join("protocol-acceptance-receipt.json");
    let sealed_receipt_json = read_json_optional(&sealed_receipt_path)?;

    let sealed_activation_path = config
        .sealed_package_dir
        .join("acceptance")
        .join("activation.json");
    let sealed_activation = if sealed_activation_path.is_file() {
        Some(crate::ready::load_activation_document(&sealed_activation_path)?)
    } else {
        None
    };

    // Reload raw SQL edges + program bindings + release manifest from the sealed package so we have
    // the exact 178,495 `SqlPriceEdge` rows & all 96 selector `program-bindings` directories.
    let (sealed_pkg, _) = crate::ready::load_sealed_ready_package(
        &config.sealed_package_dir,
        &config.venues_root,
        &load_opts,
    )?;
    let sql_edges: &[SqlPriceEdge] = &sealed_pkg.sql_tables.edges;
    let edges_by_id: HashMap<String, &SqlPriceEdge> = sql_edges
        .iter()
        .map(|e| (e.candidate_instance_key.clone(), e))
        .collect();

    // 2. Stream ALL 95,581+ quoted edges from `price-continuation/` (`baseline-*.bin` + `delta-*.bin`).
    //    Derive `(anchor_block, anchor_block_hash)` strictly from the SAME verified continuation
    //    identity (P0-17). Any CLI/config `anchor_block_override` is strictly an equality assertion
    //    — NEVER emit a receipt pairing block X with block Y's hash!
    let continuation = load_continuation_snapshot_offline(&config.continuation_dir, &edges_by_id)?;
    if continuation.source.number == 0 || continuation.source.hash == B256::ZERO {
        return Err(format!(
            "continuation identity has invalid anchor (block={}, hash={:#x})",
            continuation.source.number, continuation.source.hash
        ));
    }
    if let Some(expected_anchor) = config.anchor_block_override {
        if expected_anchor != continuation.source.number {
            return Err(format!(
                "anchor block mismatch: CLI/config expected anchor_block={expected_anchor}, but verified continuation identity is block {} (hash {:#x}); refusing mismatched (block, hash) receipt",
                continuation.source.number, continuation.source.hash
            ));
        }
    }
    let anchor_block = continuation.source.number;
    let anchor_block_hash = format!("{:#x}", continuation.source.hash);

    // Build `quoted_pool_selectors` fact map for Rule 1 cross-family collision exclusions.
    let mut quoted_pool_selectors: HashMap<String, BTreeSet<String>> = HashMap::new();
    for q in continuation.quoted_rows.values() {
        if let Some(edge) = edges_by_id.get(&q.edge_id) {
            quoted_pool_selectors
                .entry(format_addr_lower(edge.pool_address))
                .or_default()
                .insert(q.selector.clone());
        }
    }

    // 3. Open optional offline SQLite state fixtures (0 Alchemy CU!).
    let package_b_fixture = match config.package_b_state_fixture_dir.as_deref() {
        Some(dir) => match find_sqlite_in_dir(dir) {
            Some(path) => Some(
                OfflineSqliteStateFixture::open_readonly(&path)
                    .map_err(|e| format!("open package-b sqlite '{}': {e}", path.display()))?,
            ),
            None => None,
        },
        None => None,
    };
    let recent_100b_fixture = match config.recent_100b_logs_fixture_dir.as_deref() {
        Some(dir) => match find_sqlite_in_dir(dir) {
            Some(path) => Some(
                OfflineSqliteStateFixture::open_readonly(&path)
                    .map_err(|e| format!("open recent-100b sqlite '{}': {e}", path.display()))?,
            ),
            None => None,
        },
        None => None,
    };

    // 4. Rule 1: Catalog / Selector Coverage, Fingerprints & Readiness.
    let mut census_by_selector = BTreeMap::new();
    if let Some(ref census_path) = config.selector_tx_counts_path {
        if census_path.is_file() {
            census_by_selector = load_selector_tx_counts_json(census_path)?;
        }
    }
    let rule1 = evaluate_rule1_catalog_and_coverage(
        &selector_catalog,
        &config.venues_root,
        &sealed_pkg.release.files,
        sealed_activation.as_ref(),
        &sealed_pkg.program_bindings,
        sql_edges,
        &census_by_selector,
        &quoted_pool_selectors,
        sealed_receipt_json.as_ref(),
    )?;

    // 5. Rule 4: `TouchIndex` over real 100-block logs fixture + complete `(selector, contract)`
    //    causal obligation reconciliation (P0-18).
    //    Run before Claims so Claims Gate 4 sees the exact real 100-block `total_claim_touched` count!
    let logs_jsonl_path = config
        .recent_100b_logs_fixture_dir
        .as_ref()
        .map(|d| d.join("logs.jsonl"));
    let active_bound_edge_ids: HashSet<String> = sealed_pkg
        .program_bindings
        .keys()
        .cloned()
        .collect();
    let active_edge_filter = (!active_bound_edge_ids.is_empty()).then_some(&active_bound_edge_ids);
    let rule4_policy = Rule43ObligationPolicy::default();
    let rule4 = evaluate_rule4_touch_integrity(
        &ready_runtime,
        &rule1.adapted_families,
        sql_edges,
        Some(&sealed_pkg.edge_touch_bindings),
        active_edge_filter,
        logs_jsonl_path.as_deref(),
        config.rule4_causal_cache_path.as_deref(),
        &rule4_policy,
    )?;
    let live_log_claim_touches = rule4
        .log_metrics
        .as_ref()
        .map(|m| m.total_claim_touched)
        .unwrap_or(0);

    // 6. `claim-acceptance-gates` across all 207 claim instances / 205 bindings / 205 touch rules,
    //    requiring real per-program Gate 3 verification evidence (P0-19).
    let claim_manifest_path = config
        .sealed_package_dir
        .join("runtime-input")
        .join("claim-manifest.json");
    let adapted_claim_families: Vec<&AdaptedFamilyInfo> = rule1
        .adapted_families
        .iter()
        .filter(|f| f.domain == SelectorFamilyDomain::Claim)
        .collect();
    let claim_program_evidences = sealed_receipt_json
        .as_ref()
        .map(|rec| extract_claim_program_evidences_from_sealed_receipt(rec, &adapted_claim_families))
        .unwrap_or_default();
    let claims = evaluate_claim_acceptance_gates(
        &ready_runtime,
        &adapted_claim_families,
        &claim_program_evidences,
        Some(&claim_manifest_path),
        package_b_fixture.as_ref(),
        anchor_block,
        live_log_claim_touches,
    )?;

    // 7. Rule 2: 3-Layer `quoted-edge-funnel-gate` across all 126 adapted families.
    let mut exclusions = QuotedEdgeExclusionStore::default();
    if let Some(ref p) = config.exclusions_cache_path {
        if p.is_file() {
            exclusions = QuotedEdgeExclusionStore::load_from_file(p)?;
        }
    }
    if let Some(ref p2) = config.fallback_exclusions_cache_path {
        if p2.is_file() {
            exclusions.merge_fallback(QuotedEdgeExclusionStore::load_from_file(p2)?);
        }
    }
    let claim_g2_summary = Some((
        claims.gate2.total_instances,
        claims.gate2.bound_instances,
        claims.gate2.effective_quoted_pct,
        claims.gate2.passed,
    ));
    let rule2 = evaluate_rule2_quoted_edge_funnel(
        &rule1.adapted_families,
        sql_edges,
        &continuation,
        &exclusions,
        package_b_fixture.as_ref(),
        sealed_receipt_json.as_ref(),
        claim_g2_summary,
        clock,
    );

    // 8. Rule 3: Witness Source Store + In-Window `0 wei` Exact Replay (`HOT_POOL`/`BULK_POOL`).
    let witness_store = match config.witness_sources_dir.as_deref() {
        Some(dir) if dir.is_dir() => Some(WitnessSourceStore::open_readonly(dir)?),
        _ => None,
    };
    let backrun_cache = match config.backrun_replay_cache_path.as_deref() {
        Some(path) if path.is_file() => Some(BackrunReplayCache::load_from_file(path)?),
        _ => None,
    };
    let rule3 = evaluate_rule3_witness_replay(
        &selector_catalog,
        &rule1.adapted_families,
        &rule2,
        &continuation,
        witness_store.as_ref(),
        backrun_cache.as_ref(),
        sealed_receipt_json.as_ref(),
        package_b_fixture.as_ref(),
        recent_100b_fixture.as_ref(),
        config.local_reth_rpc_url.as_deref(),
        &config.extra_in_window_witnesses,
        clock,
    )?;

    // 9. Emit canonical `protocol-acceptance-receipt.json`, `activation.json`,
    //    `acceptance-gap-report.json`, and `flight-recorder/index.sqlite` (`rusqlite`).
    let acceptance_source = config.sealed_package_dir.to_string_lossy().into_owned();
    let (receipt, activation, gap_report) = build_receipt_activation_and_gap(
        anchor_block,
        &anchor_block_hash,
        &ready_runtime,
        &rule1,
        &rule2,
        &rule3,
        &rule4,
        &claims,
        sealed_receipt_json.as_ref(),
        &acceptance_source,
        clock,
    );

    fs::create_dir_all(&config.output_dir).map_err(|e| {
        format!(
            "create acceptance output dir '{}': {e}",
            config.output_dir.display()
        )
    })?;
    let receipt_path = config.output_dir.join("protocol-acceptance-receipt.json");
    let activation_path = config.output_dir.join("activation.json");
    let gap_report_path = config.output_dir.join("acceptance-gap-report.json");
    let sqlite_path = config
        .output_dir
        .join("flight-recorder")
        .join("index.sqlite");

    write_json_atomic(&receipt_path, &receipt, clock)?;
    write_json_atomic(&activation_path, &activation, clock)?;
    write_json_atomic(&gap_report_path, &gap_report, clock)?;
    let sqlite_rows_written =
        write_acceptance_trace_rows_to_sqlite(&sqlite_path, &receipt, &rule3, &claims, clock)?;

    let passed_families = receipt
        .families
        .values()
        .filter(|f| f.status == "PASS")
        .count();
    let summary = ProtocolAcceptanceSummary {
        anchor_block,
        total_families: rule1.adapted_families.len(),
        passed_families,
        quoted_edge_count: rule2.total_quoted,
        rule1_passed: rule1.passed_count,
        rule2_passed: rule2.passed_count,
        rule3_passed: rule3.passed_count,
        rule4_passed: rule4.passed_count,
    };

    let elapsed_ms = clock.now_unix_ms().saturating_sub(start_ms);

    Ok(ProtocolAcceptanceReport {
        summary,
        continuation_identity: continuation.identity,
        continuation_delta_count: continuation.delta_count,
        rule1,
        rule2,
        rule3,
        rule4,
        claims,
        receipt,
        activation,
        gap_report,
        receipt_path,
        activation_path,
        gap_report_path,
        sqlite_path,
        sqlite_rows_written,
        elapsed_ms,
    })
}
