//! Canonical Receipt, Activation, Gap Report & `FlightRecorderSqlite` (`index.sqlite`) Emission
//! + Release Launch Admission Guard (`#![forbid(unsafe_code)]`).
//!
//! Emits:
//! 1. `protocol-acceptance-receipt.json` (schema v1, 100% compatible with Stage 0 sealed receipts)
//! 2. `activation.json` (`activeSelectors`, `excludedBySelector`, `familyEnv`, ...)
//! 3. `acceptance-gap-report.json` (structured Rule 2 funnel + witness + claim diagnostics)
//! 4. `flight-recorder/index.sqlite` rows via `mev_core::telemetry::FlightRecorderSqlite`
//!    (readable directly by `rusqlite` and host `node:sqlite`).
//!
//! All timestamps flow exclusively through `mev_contracts::RuntimeClock` (ZERO `SystemTime::now()`).

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use mev_contracts::{RuntimeClock, SqlTraceEventRow};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::flight_recorder::{encode_victim_key_prefix, SourceKind, StageId, StallCode};
use crate::ready::{ActivationDocument, LoadedReadyRuntime};
use crate::telemetry::flight_sqlite::{
    FlightRecorderSqlite, source_name_by_kind, stage_name_by_id, stall_name_by_code,
};

use super::claims::{CLAIM_ACCEPTANCE_SCHEMA_VERSION, ClaimAcceptanceReport};
use super::rule1_catalog::{
    ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT, AdaptedFamilyInfo, PRICING_HASH_SCHEMA_VERSION,
    Rule1Report,
};
use super::rule2_funnel::{
    ACCEPTANCE_GATE2_MIN_QUOTED_PCT, ACCEPTANCE_REFRESH_INTERVAL_BLOCKS, Rule2FunnelReport,
};
use super::rule3_witness::Rule3WitnessReport;
use super::rule4_touch::{GlobalTouchIntegrity, Rule4TouchReport};

pub const ACCEPTANCE_MAX_LAUNCH_AGE_BLOCKS: u64 = 21_600;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TouchBindingsReceiptEntry {
    pub path: String,
    pub sha256: String,
    pub source_edges_sha256: String,
    pub row_count: usize,
    pub bound_edge_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimBindingsReceiptEntry {
    pub path: String,
    pub sha256: String,
    pub source_claims_sha256: String,
    pub bound_claim_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimTouchBindingsReceiptEntry {
    pub path: String,
    pub sha256: String,
    pub source_claims_sha256: String,
    pub source_claim_bindings_sha256: String,
    pub bound_claim_count: usize,
    pub quarantined_claim_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FamilyAcceptanceMetrics {
    pub selector_tx_count: u64,
    pub physical_excluded_tx_count: u64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub cross_family_excluded_tx_count: u64,
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub credit_unwind_excluded_tx_count: u64,
    pub valid_selector_tx_count: u64,
    pub covered_tx_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fully_covered_tx_count: Option<u64>,
    #[serde(default)]
    pub tx_discovery_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full_tx_discovery_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dormant_zero_tx: Option<bool>,
    pub discovered_edges: usize,
    pub objective_excluded_edges: usize,
    pub effective_quotable_edges: usize,
    pub quoted_edges: usize,
    #[serde(default)]
    pub effective_quoted_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depleted_no_viable_depth: Option<bool>,
    pub all_programs_verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_acceptance_schema_version: Option<u32>,
    pub refresh_completeness_ok: bool,
}

fn is_zero_u64(v: &u64) -> bool {
    *v == 0
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgramAcceptanceRecord {
    pub program_id: String,
    pub program_key: String,
    pub program_hash: String,
    pub quoted_edges: usize,
    pub backrun_replay_ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub standby_zero_hit: Option<bool>,
    #[serde(default)]
    pub witness_tx_hash: Option<String>,
    pub pre_state_exact_match: bool,
    pub post_victim_backrun_ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FamilyAcceptanceRecord {
    pub selector: String,
    pub status: String,
    pub semantic_digest: String,
    pub discovery_hash: String,
    pub pricing_hash: String,
    pub pricing_hash_version: u32,
    pub verified_at_ms: u64,
    pub anchor_block: u64,
    pub metrics: FamilyAcceptanceMetrics,
    pub programs: Vec<ProgramAcceptanceRecord>,
    pub failure_reasons: Vec<String>,
}

/// Canonical `protocol-acceptance-receipt.json` (schemaVersion 1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolAcceptanceReceipt {
    pub schema_version: u32,
    pub table_anchor_block: u64,
    pub table_anchor_block_hash: String,
    pub table_updated_at_ms: u64,
    pub refresh_interval_blocks: u64,
    #[serde(default)]
    pub l1_family_fingerprint: String,
    #[serde(default)]
    pub quoted_edge_count: usize,
    pub global_touch_integrity: GlobalTouchIntegrity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub touch_bindings: Option<TouchBindingsReceiptEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_bindings: Option<ClaimBindingsReceiptEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_touch_bindings: Option<ClaimTouchBindingsReceiptEntry>,
    pub families: BTreeMap<String, FamilyAcceptanceRecord>,
}

/// Structured acceptance gap & diagnostic report emitted alongside the receipt.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptanceGapReport {
    pub schema: String,
    pub anchor_block: u64,
    pub anchor_block_hash: String,
    pub generated_at_ms: u64,
    pub quoted_edge_count: usize,
    pub total_discovered_edges: usize,
    pub total_graph_excluded_edges: usize,
    pub total_cache_excluded_edges: usize,
    pub total_onchain_excluded_edges: usize,
    pub total_effective_gap_edges: usize,
    pub universal_checks_total: usize,
    pub universal_checks_done: usize,
    pub in_window_witnesses_replayed: usize,
    pub in_window_witnesses_exact_0_wei: usize,
    pub pruned_out_of_window_witnesses: usize,
    pub rule1_passed: usize,
    pub rule2_passed: usize,
    pub rule3_passed: usize,
    pub rule4_passed: usize,
    pub total_families: usize,
    pub passed_families: usize,
    pub claim_instances_total: usize,
    pub claim_bindings_total: usize,
    pub claim_gates_passed: bool,
    pub failed_families: BTreeMap<String, Vec<String>>,
}

/// Writes JSON atomically via a PID+timestamp temp file + rename (zero `SystemTime::now()`).
pub fn write_json_atomic<T: Serialize>(
    path: &Path,
    value: &T,
    clock: &dyn RuntimeClock,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("create dir '{}': {e}", parent.display()))?;
    }
    let tmp_name = format!(
        "{}.tmp.{}.{}",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("artifact.json"),
        std::process::id(),
        clock.now_unix_ms()
    );
    let tmp_path = path.with_file_name(tmp_name);
    let body = serde_json::to_string_pretty(value)
        .map_err(|e| format!("serialize '{}': {e}", path.display()))?;
    fs::write(&tmp_path, format!("{body}\n"))
        .map_err(|e| format!("write temp '{}': {e}", tmp_path.display()))?;
    fs::rename(&tmp_path, path)
        .map_err(|e| format!("rename '{}' -> '{}': {e}", tmp_path.display(), path.display()))?;
    Ok(())
}

/// Assembles canonical [`ProtocolAcceptanceReceipt`] + [`ActivationDocument`] + [`AcceptanceGapReport`]
/// from the 4 rule evaluations and claim report.
#[allow(clippy::too_many_arguments)]
pub fn build_receipt_activation_and_gap(
    anchor_block: u64,
    anchor_block_hash: &str,
    ready_runtime: &LoadedReadyRuntime,
    rule1: &Rule1Report,
    rule2: &Rule2FunnelReport,
    rule3: &Rule3WitnessReport,
    rule4: &Rule4TouchReport,
    claims: &ClaimAcceptanceReport,
    sealed_receipt_json: Option<&Value>,
    acceptance_source: &str,
    clock: &dyn RuntimeClock,
) -> (
    ProtocolAcceptanceReceipt,
    ActivationDocument,
    AcceptanceGapReport,
) {
    let now_ms = clock.now_unix_ms();
    let mut families = BTreeMap::new();
    let mut active_selectors = Vec::new();
    let mut excluded_by_selector: BTreeMap<String, Value> = BTreeMap::new();
    let mut failed_families: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut passed_families = 0usize;

    let global_touch_ok = rule4.global_touch_integrity.engine_verified;

    for fam in &rule1.adapted_families {
        let sel = &fam.selector;
        let r1 = rule1.evaluations.get(sel);
        let r2 = rule2.rows_by_selector.get(sel);
        let r3 = rule3.evaluations.get(sel);
        let r4 = rule4.evaluations.get(sel);

        let mut reasons = Vec::new();
        if let Some(e) = r1 {
            reasons.extend(e.failure_reasons.iter().cloned());
        }
        if let Some(e) = r2 {
            reasons.extend(e.failure_reasons.iter().cloned());
        }
        if let Some(e) = r3 {
            reasons.extend(e.failure_reasons.iter().cloned());
        }
        if let Some(e) = r4 {
            reasons.extend(e.failure_reasons.iter().cloned());
        }

        let is_claim = fam.domain == mev_selector_vm::definition::SelectorFamilyDomain::Claim;
        if is_claim && !claims.passed {
            reasons.extend(claims.failure_reasons.iter().cloned());
        }

        let passed = reasons.is_empty() && global_touch_ok;
        if passed {
            passed_families += 1;
            active_selectors.push(sel.clone());
        } else {
            excluded_by_selector.insert(sel.clone(), serde_json::json!(reasons));
            failed_families.insert(sel.clone(), reasons.clone());
        }

        let metrics = FamilyAcceptanceMetrics {
            selector_tx_count: r1.map(|e| e.selector_tx_count).unwrap_or(0),
            physical_excluded_tx_count: r1.map(|e| e.physical_excluded_tx_count).unwrap_or(0),
            cross_family_excluded_tx_count: r1
                .map(|e| e.cross_family_excluded_tx_count)
                .unwrap_or(0),
            credit_unwind_excluded_tx_count: r1
                .map(|e| e.credit_unwind_excluded_tx_count)
                .unwrap_or(0),
            valid_selector_tx_count: r1.map(|e| e.valid_selector_tx_count).unwrap_or(0),
            covered_tx_count: r1.map(|e| e.covered_tx_count).unwrap_or(0),
            fully_covered_tx_count: is_claim.then(|| r1.map(|e| e.fully_covered_tx_count).unwrap_or(0)),
            tx_discovery_pct: r1.and_then(|e| e.tx_discovery_pct),
            full_tx_discovery_pct: is_claim.then(|| r1.and_then(|e| e.full_tx_discovery_pct)).flatten(),
            dormant_zero_tx: r1.and_then(|e| e.dormant_zero_tx.then_some(true)),
            discovered_edges: r2.map(|e| e.discovered).unwrap_or(0),
            objective_excluded_edges: r2.map(|e| e.objective_excluded).unwrap_or(0),
            effective_quotable_edges: r2.map(|e| e.effective_denominator).unwrap_or(0),
            quoted_edges: r2.map(|e| e.quoted).unwrap_or(0),
            effective_quoted_pct: r2.and_then(|e| e.effective_quoted_pct),
            depleted_no_viable_depth: r2.and_then(|e| e.depleted_no_viable_depth.then_some(true)),
            all_programs_verified: if is_claim {
                r3.map(|e| e.all_programs_verified).unwrap_or(false)
                    && claims.gate3.all_programs_verified
            } else {
                r3.map(|e| e.all_programs_verified).unwrap_or(false)
            },
            claim_acceptance_schema_version: is_claim.then_some(CLAIM_ACCEPTANCE_SCHEMA_VERSION),
            refresh_completeness_ok: r4.map(|e| e.refresh_completeness_ok).unwrap_or(false),
        };

        let programs = r3
            .map(|e| {
                e.programs
                    .iter()
                    .map(|p| ProgramAcceptanceRecord {
                        program_id: p.program_id.clone(),
                        program_key: p.program_key.clone(),
                        program_hash: p.program_hash.clone(),
                        quoted_edges: p.quoted_edges,
                        backrun_replay_ok: p.backrun_replay_ok,
                        standby_zero_hit: p.standby_zero_hit,
                        witness_tx_hash: p.witness_tx_hash.clone(),
                        pre_state_exact_match: p.pre_state_exact_match,
                        post_victim_backrun_ok: p.post_victim_backrun_ok,
                        failure_reason: p.failure_reason.clone(),
                    })
                    .collect()
            })
            .unwrap_or_default();

        families.insert(
            sel.clone(),
            FamilyAcceptanceRecord {
                selector: sel.clone(),
                status: if passed {
                    "PASS".to_string()
                } else {
                    "FAIL".to_string()
                },
                semantic_digest: fam.semantic_digest.clone(),
                discovery_hash: fam.discovery_hash.clone(),
                pricing_hash: fam.pricing_hash.clone(),
                pricing_hash_version: PRICING_HASH_SCHEMA_VERSION,
                verified_at_ms: now_ms,
                anchor_block,
                metrics,
                programs,
                failure_reasons: reasons,
            },
        );
    }

    active_selectors.sort();

    // Preserve verified cryptographic artifact pointers from sealed receipt / loaded Ready runtime.
    let touch_bindings = sealed_receipt_json
        .and_then(|v| v.get("touchBindings"))
        .and_then(|v| serde_json::from_value::<TouchBindingsReceiptEntry>(v.clone()).ok())
        .or_else(|| {
            Some(TouchBindingsReceiptEntry {
                path: "tables/touch-bindings/edge-touch-bindings.ndjson.gz".to_string(),
                sha256: format!("{:#x}", ready_runtime.topology.runtime_input_edge_sha256),
                source_edges_sha256: format!(
                    "{:#x}",
                    ready_runtime.topology.runtime_input_edge_sha256
                ),
                row_count: rule4.edge_touch_row_count,
                bound_edge_count: rule4.edge_touch_bound_count,
            })
        });

    let claim_bindings = sealed_receipt_json
        .and_then(|v| v.get("claimBindings"))
        .and_then(|v| serde_json::from_value::<ClaimBindingsReceiptEntry>(v.clone()).ok())
        .or_else(|| {
            ready_runtime
                .topology
                .claim_bindings
                .as_ref()
                .map(|cb| ClaimBindingsReceiptEntry {
                    path: "claim-bindings.json".to_string(),
                    sha256: cb.sha256.clone(),
                    source_claims_sha256: cb.doc.source_claims_sha256.clone(),
                    bound_claim_count: claims.total_claim_bindings,
                })
        });

    let claim_touch_bindings = sealed_receipt_json
        .and_then(|v| v.get("claimTouchBindings"))
        .and_then(|v| serde_json::from_value::<ClaimTouchBindingsReceiptEntry>(v.clone()).ok())
        .or_else(|| {
            ready_runtime
                .topology
                .claim_touch_bindings
                .as_ref()
                .map(|ct| ClaimTouchBindingsReceiptEntry {
                    path: "tables/touch-bindings/claim-touch-bindings.ndjson.gz".to_string(),
                    sha256: ct.sha256.clone(),
                    source_claims_sha256: ct.header.source_claims_sha256.clone(),
                    source_claim_bindings_sha256: ct
                        .header
                        .source_claim_bindings_sha256
                        .clone(),
                    bound_claim_count: ct.header.bound_claim_count,
                    quarantined_claim_count: ct.header.quarantined_claim_count,
                })
        });

    let receipt = ProtocolAcceptanceReceipt {
        schema_version: 1,
        table_anchor_block: anchor_block,
        table_anchor_block_hash: anchor_block_hash.to_ascii_lowercase(),
        table_updated_at_ms: now_ms,
        refresh_interval_blocks: ACCEPTANCE_REFRESH_INTERVAL_BLOCKS,
        l1_family_fingerprint: rule1.l1_family_fingerprint.clone(),
        quoted_edge_count: rule2.total_quoted,
        global_touch_integrity: rule4.global_touch_integrity.clone(),
        touch_bindings,
        claim_bindings,
        claim_touch_bindings,
        families,
    };

    let active_set: BTreeSet<&str> = active_selectors.iter().map(String::as_str).collect();
    let mut family_env = BTreeMap::new();
    for def in ready_runtime.catalog.by_selector.values() {
        let enabled = active_set.contains(def.selector.as_str());
        family_env.insert(
            def.activation.env_key.clone(),
            if enabled { "1" } else { "0" }.to_string(),
        );
    }

    let activation = ActivationDocument {
        active_selectors,
        excluded_by_selector,
        family_env,
        discovery_to_block: Some(anchor_block),
        discovery_hash: Some(rule1.l1_family_fingerprint.clone()),
        acceptance_gate_mode: Some("strict".to_string()),
        acceptance_source: Some(acceptance_source.to_string()),
        acceptance_warnings: Vec::new(),
    };

    let gap_report = AcceptanceGapReport {
        schema: "protocol-acceptance-gap-report/v1".to_string(),
        anchor_block,
        anchor_block_hash: anchor_block_hash.to_ascii_lowercase(),
        generated_at_ms: now_ms,
        quoted_edge_count: rule2.total_quoted,
        total_discovered_edges: rule2.total_discovered,
        total_graph_excluded_edges: rule2.total_graph_excluded,
        total_cache_excluded_edges: rule2.total_cache_excluded,
        total_onchain_excluded_edges: rule2.total_onchain_excluded,
        total_effective_gap_edges: rule2.total_effective_gap,
        universal_checks_total: rule2.universal_checks_total,
        universal_checks_done: rule2.universal_checks_done,
        in_window_witnesses_replayed: rule3.in_window_replayed_count,
        in_window_witnesses_exact_0_wei: rule3.in_window_exact_0_wei_count,
        pruned_out_of_window_witnesses: rule3.pruned_out_of_window_count,
        rule1_passed: rule1.passed_count,
        rule2_passed: rule2.passed_count,
        rule3_passed: rule3.passed_count,
        rule4_passed: rule4.passed_count,
        total_families: rule1.adapted_families.len(),
        passed_families,
        claim_instances_total: claims.total_claim_instances,
        claim_bindings_total: claims.total_claim_bindings,
        claim_gates_passed: claims.passed,
        failed_families,
    };

    (receipt, activation, gap_report)
}

/// Writes structured acceptance trace rows into `FlightRecorderSqlite` (`index.sqlite`)
/// so every family evaluation, in-window witness replay, claim gate verdict, and terminal
/// acceptance summary is queryable via `rusqlite` and external verifiers.
pub fn write_acceptance_trace_rows_to_sqlite(
    sqlite_path: &Path,
    receipt: &ProtocolAcceptanceReceipt,
    rule3: &Rule3WitnessReport,
    claims: &ClaimAcceptanceReport,
    clock: &dyn RuntimeClock,
) -> Result<usize, String> {
    let sqlite = FlightRecorderSqlite::open(sqlite_path)?;
    let now_ms = clock.now_unix_ms();
    let block_i64 = i64::try_from(receipt.table_anchor_block).unwrap_or(i64::MAX);
    let src_kind = SourceKind::BlockScan as u8;
    let src_name = source_name_by_kind(src_kind);

    let mut rows = Vec::with_capacity(
        receipt.families.len() + rule3.in_window_results.len() + 2,
    );
    let mut trace_id: i64 = 1;

    // 1. Per-family acceptance evaluation rows (stage S5_ENUM).
    let s5 = StageId::S5Enum as u8;
    for (sel, rec) in &receipt.families {
        let passed = rec.status == "PASS";
        let stall = if passed {
            StallCode::Ok as u16
        } else {
            StallCode::DropEnumNoCycle as u16
        };
        let vkey = format!("0x{}", hex::encode(encode_victim_key_prefix(&format!("accept:{sel}"))));
        let payload = serde_json::json!({
            "kind": "protocol_acceptance_family",
            "selector": sel,
            "status": rec.status,
            "quotedEdges": rec.metrics.quoted_edges,
            "effectiveQuotableEdges": rec.metrics.effective_quotable_edges,
            "txDiscoveryPct": rec.metrics.tx_discovery_pct,
            "effectiveQuotedPct": rec.metrics.effective_quoted_pct,
            "allProgramsVerified": rec.metrics.all_programs_verified,
            "refreshCompletenessOk": rec.metrics.refresh_completeness_ok,
            "failureCount": rec.failure_reasons.len(),
        });
        rows.push(SqlTraceEventRow {
            trace_id,
            timestamp_ns: format!("{now_ms}{:06}", (trace_id as u64) % 1_000_000),
            elapsed_us: 100,
            target_block: block_i64,
            stage_id: i64::from(s5),
            stage_name: stage_name_by_id(s5),
            source_kind: i64::from(src_kind),
            source_name: src_name.clone(),
            stall_code: i64::from(stall),
            stall_name: stall_name_by_code(stall),
            is_terminal: 0,
            victim_key: vkey,
            victim_tx_hash: rec
                .programs
                .first()
                .and_then(|p| p.witness_tx_hash.clone()),
            stream_name: Some("accept".to_string()),
            stream_seq: Some(trace_id),
            outcome: Some(if passed {
                "accept_family_pass".to_string()
            } else {
                "accept_family_fail".to_string()
            }),
            gross_wei: None,
            net_wei: None,
            onchain_winner_tx: None,
            postmortem_verdict: Some(rec.status.clone()),
            payload_json: serde_json::to_string(&payload).ok(),
        });
        trace_id += 1;
    }

    // 2. Per in-window witness replay rows (stage S4_R2_PROBE).
    let s4 = StageId::S4R2Probe as u8;
    for iw in &rule3.in_window_results {
        let ok = iw.diff_wei == "0";
        let stall = if ok {
            StallCode::Ok as u16
        } else {
            StallCode::DropR2AllProbesFailed as u16
        };
        let vkey = format!(
            "0x{}",
            hex::encode(encode_victim_key_prefix(&format!(
                "witness:{}:{}",
                iw.block_number, iw.edge_id
            )))
        );
        let payload = serde_json::json!({
            "kind": "protocol_acceptance_witness",
            "label": iw.label,
            "selector": iw.selector,
            "programId": iw.program_id,
            "blockNumber": iw.block_number,
            "edgeId": iw.edge_id,
            "amountIn": iw.amount_in,
            "expectedAmountOut": iw.expected_amount_out,
            "actualAmountOut": iw.actual_amount_out,
            "diffWei": iw.diff_wei,
            "pool": iw.executed_on_pool,
        });
        rows.push(SqlTraceEventRow {
            trace_id,
            timestamp_ns: format!("{now_ms}{:06}", (trace_id as u64) % 1_000_000),
            elapsed_us: 250,
            target_block: i64::try_from(iw.block_number).unwrap_or(block_i64),
            stage_id: i64::from(s4),
            stage_name: stage_name_by_id(s4),
            source_kind: i64::from(src_kind),
            source_name: src_name.clone(),
            stall_code: i64::from(stall),
            stall_name: stall_name_by_code(stall),
            is_terminal: 0,
            victim_key: vkey,
            victim_tx_hash: None,
            stream_name: Some("accept-witness".to_string()),
            stream_seq: Some(trace_id),
            outcome: Some(if ok {
                "witness_exact_0_wei".to_string()
            } else {
                "witness_mismatch".to_string()
            }),
            gross_wei: iw.actual_amount_out.clone(),
            net_wei: Some(iw.diff_wei.clone()),
            onchain_winner_tx: None,
            postmortem_verdict: Some(if ok { "PASS" } else { "FAIL" }.to_string()),
            payload_json: serde_json::to_string(&payload).ok(),
        });
        trace_id += 1;
    }

    // 3. Claim acceptance gates row + terminal acceptance summary row (stage S11_POSTMORTEM).
    let s11 = StageId::S11Postmortem as u8;
    let claim_payload = serde_json::json!({
        "kind": "protocol_acceptance_claims",
        "totalClaimInstances": claims.total_claim_instances,
        "totalClaimBindings": claims.total_claim_bindings,
        "totalClaimTouchRules": claims.total_claim_touch_rules,
        "passed": claims.passed,
    });
    rows.push(SqlTraceEventRow {
        trace_id,
        timestamp_ns: format!("{now_ms}{:06}", (trace_id as u64) % 1_000_000),
        elapsed_us: 100,
        target_block: block_i64,
        stage_id: i64::from(s11),
        stage_name: stage_name_by_id(s11),
        source_kind: i64::from(src_kind),
        source_name: src_name.clone(),
        stall_code: i64::from(StallCode::Ok as u16),
        stall_name: stall_name_by_code(StallCode::Ok as u16),
        is_terminal: 0,
        victim_key: format!("0x{}", hex::encode(encode_victim_key_prefix("accept:claims"))),
        victim_tx_hash: None,
        stream_name: Some("accept-claims".to_string()),
        stream_seq: Some(trace_id),
        outcome: Some(if claims.passed {
            "claims_pass".to_string()
        } else {
            "claims_fail".to_string()
        }),
        gross_wei: None,
        net_wei: None,
        onchain_winner_tx: None,
        postmortem_verdict: Some(if claims.passed { "PASS" } else { "FAIL" }.to_string()),
        payload_json: serde_json::to_string(&claim_payload).ok(),
    });
    trace_id += 1;

    let passed_count = receipt
        .families
        .values()
        .filter(|f| f.status == "PASS")
        .count();
    let summary_payload = serde_json::json!({
        "kind": "protocol_acceptance_summary",
        "anchorBlock": receipt.table_anchor_block,
        "totalFamilies": receipt.families.len(),
        "passedFamilies": passed_count,
        "quotedEdgeCount": receipt.quoted_edge_count,
        "rule43Status": receipt.global_touch_integrity.rule43_status,
        "l1FamilyFingerprint": receipt.l1_family_fingerprint,
    });
    rows.push(SqlTraceEventRow {
        trace_id,
        timestamp_ns: format!("{now_ms}{:06}", (trace_id as u64) % 1_000_000),
        elapsed_us: 100,
        target_block: block_i64,
        stage_id: i64::from(s11),
        stage_name: stage_name_by_id(s11),
        source_kind: i64::from(src_kind),
        source_name: src_name,
        stall_code: i64::from(StallCode::Ok as u16),
        stall_name: stall_name_by_code(StallCode::Ok as u16),
        is_terminal: 1,
        victim_key: format!("0x{}", hex::encode(encode_victim_key_prefix("accept:summary"))),
        victim_tx_hash: None,
        stream_name: Some("accept".to_string()),
        stream_seq: Some(trace_id),
        outcome: Some("accept_complete".to_string()),
        gross_wei: None,
        net_wei: None,
        onchain_winner_tx: None,
        postmortem_verdict: Some(receipt.global_touch_integrity.rule43_status.clone()),
        payload_json: serde_json::to_string(&summary_payload).ok(),
    });

    let inserted = sqlite.insert_events_batch(&rows)?;
    Ok(inserted)
}

/// Result of the pure-local release launch admission gate (`evaluateAcceptanceReleaseAdmission`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseAdmissionVerdict {
    pub passed: bool,
    pub allowed_selectors: Vec<String>,
    pub excluded_by_selector: BTreeMap<String, Vec<String>>,
    pub global_violations: Vec<String>,
    pub age_blocks: u64,
}

fn is_valid_nonzero_b256_hex(raw: &str) -> bool {
    let Some(body) = raw
        .trim()
        .strip_prefix("0x")
        .or_else(|| raw.trim().strip_prefix("0X"))
    else {
        return false;
    };
    body.len() == 64
        && body.bytes().all(|b| b.is_ascii_hexdigit())
        && body.bytes().any(|b| b != b'0')
}

/// Pure-local <1ms read-only launch admission check matching
/// `protocol-acceptance-guard-core.mjs::evaluateAcceptanceReleaseAdmission` (`selectionMode: "auto"`).
pub fn evaluate_acceptance_release_admission(
    receipt: &ProtocolAcceptanceReceipt,
    adapted_families: &[AdaptedFamilyInfo],
    current_head: u64,
    max_age_blocks: u64,
) -> ReleaseAdmissionVerdict {
    let mut global_violations = Vec::new();
    if receipt.table_anchor_block == 0 || !is_valid_nonzero_b256_hex(&receipt.table_anchor_block_hash)
    {
        global_violations.push(format!(
            "invalid receipt anchor identity (block={}, hash={})",
            receipt.table_anchor_block, receipt.table_anchor_block_hash
        ));
    }
    if current_head < receipt.table_anchor_block {
        global_violations.push(format!(
            "currentHead ({current_head}) < receipt.tableAnchorBlock ({})",
            receipt.table_anchor_block
        ));
    } else if current_head - receipt.table_anchor_block > max_age_blocks {
        global_violations.push(format!(
            "acceptance receipt expired: age={} > max={max_age_blocks}",
            current_head - receipt.table_anchor_block
        ));
    }

    let gti = &receipt.global_touch_integrity;
    if !gti.global_singleton_violations.is_empty() {
        global_violations.push(format!(
            "global touch singleton violations: {}",
            gti.global_singleton_violations.join("; ")
        ));
    }
    if gti.gate4_required && !gti.report_present {
        global_violations.push("Gate 4 required but report missing".to_string());
    }
    if gti.rule43_missing_count > 0
        || gti.rule43_duplicate_count > 0
        || gti.rule43_unexpected_count > 0
    {
        global_violations.push(format!(
            "Rule 4.3 reconciliation failed (missing={}, duplicate={}, unexpected={})",
            gti.rule43_missing_count, gti.rule43_duplicate_count, gti.rule43_unexpected_count
        ));
    }
    if !gti.engine_verified || (gti.gate4_required && gti.rule43_status != "PASS") {
        global_violations.push(format!(
            "global touch engine proof not verified (engineVerified={}, rule43Status={})",
            gti.engine_verified, gti.rule43_status
        ));
    }

    let mut allowed_selectors = Vec::new();
    let mut excluded_by_selector = BTreeMap::new();

    for fam in adapted_families {
        let mut reasons = Vec::new();
        match receipt.families.get(&fam.selector) {
            None => reasons.push(format!("{}: missing acceptance record", fam.selector)),
            Some(rec) => {
                if rec.semantic_digest != fam.semantic_digest {
                    reasons.push(format!(
                        "{}: semanticDigest changed since acceptance",
                        fam.selector
                    ));
                }
                if rec.pricing_hash_version != PRICING_HASH_SCHEMA_VERSION {
                    reasons.push(format!(
                        "{}: pricingHashVersion={} != expected {}",
                        fam.selector, rec.pricing_hash_version, PRICING_HASH_SCHEMA_VERSION
                    ));
                }
                if rec.status != "PASS" {
                    reasons.push(format!(
                        "{}: acceptance status={}",
                        fam.selector, rec.status
                    ));
                } else {
                    let m = &rec.metrics;
                    let is_claim =
                        fam.domain == mev_selector_vm::definition::SelectorFamilyDomain::Claim;
                    let g1_ok = m.dormant_zero_tx == Some(true)
                        || m.tx_discovery_pct
                            .map(|p| {
                                p >= if is_claim {
                                    super::rule1_catalog::CLAIM_ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT
                                } else {
                                    ACCEPTANCE_GATE1_MIN_DISCOVERY_PCT
                                }
                            })
                            .unwrap_or(false);
                    let g2_ok = m.dormant_zero_tx == Some(true)
                        || m.depleted_no_viable_depth == Some(true)
                        || m.discovered_edges == 0
                        || (m.quoted_edges > 0
                            && m.effective_quoted_pct
                                .map(|p| p >= ACCEPTANCE_GATE2_MIN_QUOTED_PCT)
                                .unwrap_or(false));
                    if !(g1_ok && g2_ok && m.all_programs_verified && m.refresh_completeness_ok) {
                        reasons.push(format!(
                            "{}: incomplete metrics in PASS receipt",
                            fam.selector
                        ));
                    }
                    // Verify EVERY current execution program in `fam` has an exact matching verified
                    // record `(program_id, program_key, program_hash)` in `rec.programs` (P0-16).
                    for idx in 0..fam.program_ids.len() {
                        let pid = &fam.program_ids[idx];
                        let pkey = fam.program_keys.get(idx).map(String::as_str).unwrap_or("");
                        let phash = fam.program_hashes.get(idx).map(String::as_str).unwrap_or("");
                        let matched = rec.programs.iter().any(|p| {
                            p.program_id == *pid
                                && p.program_key == pkey
                                && !phash.is_empty()
                                && p.program_hash.eq_ignore_ascii_case(phash)
                                && p.failure_reason.is_none()
                                && (p.backrun_replay_ok || p.standby_zero_hit == Some(true))
                        });
                        if !matched {
                            reasons.push(format!(
                                "{}: program {pid} (hash={phash}) missing exact verified program record in receipt",
                                fam.selector
                            ));
                        }
                    }
                }
            }
        }
        if reasons.is_empty() {
            allowed_selectors.push(fam.selector.clone());
        } else {
            excluded_by_selector.insert(fam.selector.clone(), reasons);
        }
    }

    if !global_violations.is_empty() {
        allowed_selectors.clear();
    }
    allowed_selectors.sort();
    let passed = global_violations.is_empty() && !allowed_selectors.is_empty();
    ReleaseAdmissionVerdict {
        passed,
        allowed_selectors,
        excluded_by_selector,
        global_violations,
        age_blocks: current_head.saturating_sub(receipt.table_anchor_block),
    }
}
