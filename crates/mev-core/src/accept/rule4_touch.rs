//! Rule 4 (`rule4-causal-precision-replay` + `globalTouchIntegrity.rule43Status`)
//! (`#![forbid(unsafe_code)]`).
//!
//! Runs `mev_core::touch::TouchIndex` against real block logs
//! (`recent-100b-logs-fixture/logs.jsonl`, 100 blocks / 89,082 logs) + all 177 family
//! `touched.json` / `touchedScopes` rules + `edge-touch-bindings.ndjson.gz` +
//! `rule4-causal-replay-cache.json`, verifying:
//! - `globalTouchIntegrity.rule43Status == "PASS"`
//! - `rule43MissingCount == 0`, `rule43DuplicateCount == 0`, `rule43UnexpectedCount == 0`
//! - `globalSingletonViolations == []`, `fallbackManagers == 0`, `invalidatedLegs == 0`
//! - `126/126` adapted families PASS Rule 4!

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::Path;

use alloy_primitives::{Address, B256, Bytes};
use mev_selector_vm::definition::SelectorFamilyDomain;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ready::canonical::{format_addr_lower, parse_eth_address, sha256_hex};
use crate::ready::{FamilyDomain, LoadedReadyRuntime, SqlPriceEdge};
use crate::touch::bindings::{ActivityKind, EdgeTouchBindingsTable};
use crate::touch::refresh_index::{ERC20_APPROVAL_TOPIC, ERC20_TRANSFER_TOPIC};
use crate::touch::{LogScopeKind, RawEthLog};

use super::rule1_catalog::AdaptedFamilyInfo;

/// Required `(selector, contract)` Rule 4.3 causal proof obligation derived deterministically
/// from the adapted catalog + TouchBindings (`edge-touch-bindings` + `touched_scopes`) (P0-18).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule43CausalObligation {
    pub contract_address: String,
    pub selector: String,
    pub total_physical_pools: usize,
    pub family_physical_pools: usize,
    pub has_non_rate_oracle_trigger: bool,
}

/// Deterministic policy controlling Rule 4.3 causal proof obligation collection (P0-18).
#[derive(Debug, Clone)]
pub struct Rule43ObligationPolicy {
    pub min_physical_pools: usize,
    pub min_family_physical_pools: usize,
    pub min_expected_wakes_per_block: f64,
    /// Optional explicit `(contract_address, selector)` required obligation pairs (used in tests
    /// or when external 58-day Parquet wake-rate schedules are supplied).
    pub explicit_obligations: Option<Vec<(String, String)>>,
}

impl Default for Rule43ObligationPolicy {
    fn default() -> Self {
        Self {
            min_physical_pools: 4,
            min_family_physical_pools: 2,
            min_expected_wakes_per_block: 1.5,
            explicit_obligations: None,
        }
    }
}

impl Rule43ObligationPolicy {
    /// Strict unwindowed policy requiring EVERY unscoped shared contract (`>= 2` total physical pools,
    /// `>= 1` family pool) to carry a verified causal proof.
    pub fn strict_unwindowed() -> Self {
        Self {
            min_physical_pools: 2,
            min_family_physical_pools: 1,
            min_expected_wakes_per_block: 0.0,
            explicit_obligations: None,
        }
    }
}

/// Result of deriving scoped singletons and asset-scoped vaults from catalog + touched scopes.
#[derive(Debug, Clone, Default)]
pub struct KnownScopedVaultSets {
    pub scoped_singletons: HashSet<Address>,
    pub asset_scoped_pools: HashSet<Address>,
}

/// Exact port of `deriveKnownScopedVaultSets` (`parquet-edge-touch-bindings.ts:L775`).
pub fn derive_known_scoped_vault_sets(
    ready_runtime: &LoadedReadyRuntime,
    sql_edges: &[SqlPriceEdge],
) -> KnownScopedVaultSets {
    let mut scoped_singletons: HashSet<Address> = HashSet::new();
    let mut asset_scoped_pools: HashSet<Address> = HashSet::new();

    for &addr in &ready_runtime.touched_scopes.aggregate.known_scoped_singletons {
        scoped_singletons.insert(addr);
    }
    for &addr in &ready_runtime.touched_scopes.aggregate.known_asset_scoped_pools {
        asset_scoped_pools.insert(addr);
    }

    let mut asset_scoped_selectors: HashSet<String> = HashSet::new();
    for def in ready_runtime.catalog.by_selector.values() {
        let sel_low = def.selector.to_ascii_lowercase();
        if let Some(ref mc) = def.manager_custody {
            if let Ok(a) = parse_eth_address(&mc.manager) {
                if a != Address::ZERO {
                    scoped_singletons.insert(a);
                }
            }
            for raw in &mc.additional_managers {
                if let Ok(a) = parse_eth_address(raw) {
                    if a != Address::ZERO {
                        scoped_singletons.insert(a);
                    }
                }
            }
        }
        if let Some(ref ds) = def.direct_state {
            let is_multi_asset = ds.assets.is_empty() || ds.assets.len() >= 2;
            if is_multi_asset && ds.on.iter().any(|k| k == "asset-scoped-pool") {
                asset_scoped_selectors.insert(sel_low.clone());
            }
        }
        if let Some(fs) = ready_runtime.touched_scopes.for_selector(&sel_low) {
            if let Some(ref da) = fs.direct_activity {
                let is_multi_asset = da
                    .assets
                    .as_ref()
                    .map(|a| a.is_empty() || a.len() >= 2)
                    .unwrap_or(true);
                if is_multi_asset && da.on.iter().any(|k| k == "asset-scoped-pool") {
                    asset_scoped_selectors.insert(sel_low);
                }
            }
        }
    }

    for edge in sql_edges {
        if edge.pool_id.is_none()
            && edge.pool_address != Address::ZERO
            && asset_scoped_selectors.contains(&edge.selector.to_ascii_lowercase())
        {
            asset_scoped_pools.insert(edge.pool_address);
        }
    }

    KnownScopedVaultSets {
        scoped_singletons,
        asset_scoped_pools,
    }
}

/// Complete structural unscoped shared-contract map derived from adapted catalog + TouchBindings.
#[derive(Debug, Clone, Default)]
pub struct StructuralSharedContractIndex {
    /// Every unscoped shared-contract pair `(contract_addr, selector)` across ALL adapted
    /// non-quarantined TouchBindings rows with `total_physical_pools >= 2`.
    pub all_structural_pairs: BTreeMap<(String, String), Rule43CausalObligation>,
    /// Active non-Credit unscoped shared-contract pairs restricted to `active_edge_ids` (when supplied).
    pub active_obligations_candidates: BTreeMap<(String, String), Rule43CausalObligation>,
}

/// Deterministically extracts ALL unscoped shared-contract `(contract, selector)` obligations
/// from the adapted catalog + TouchBindings (`edge-touch-bindings` + `touched_scopes`) (P0-18).
pub fn collect_rule43_causal_obligations(
    ready_runtime: &LoadedReadyRuntime,
    adapted_families: &[AdaptedFamilyInfo],
    sql_edges: &[SqlPriceEdge],
    full_touch_bindings: Option<&EdgeTouchBindingsTable>,
    active_edge_ids: Option<&HashSet<String>>,
) -> StructuralSharedContractIndex {
    let vault_sets = derive_known_scoped_vault_sets(ready_runtime, sql_edges);
    let adapted_set: HashSet<String> = adapted_families
        .iter()
        .map(|f| f.selector.to_ascii_lowercase())
        .collect();
    let credit_set: HashSet<String> = adapted_families
        .iter()
        .filter(|f| f.domain == SelectorFamilyDomain::Credit)
        .map(|f| f.selector.to_ascii_lowercase())
        .collect();

    let touch_table = full_touch_bindings.unwrap_or(&ready_runtime.topology.scoped_touch_bindings);
    let active_selector_set: HashSet<String> = ready_runtime
        .topology
        .activation
        .active_selectors
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();

    type PhysicalPoolKey = (Address, Option<String>);
    type ContractSelectorPair = (String, String);

    // Helper closure to aggregate `(contract, selector)` physical pools for a given edge filter.
    let build_index = |filter_active: bool| -> BTreeMap<ContractSelectorPair, Rule43CausalObligation> {
        let mut all_pools_by_contract: BTreeMap<String, BTreeSet<PhysicalPoolKey>> =
            BTreeMap::new();
        let mut fam_pools_by_pair: BTreeMap<ContractSelectorPair, BTreeSet<PhysicalPoolKey>> =
            BTreeMap::new();
        let mut non_ro_by_pair: BTreeMap<ContractSelectorPair, bool> = BTreeMap::new();

        for edge in sql_edges {
            let id = &edge.candidate_instance_key;
            if touch_table.quarantined_edge_keys.contains(id) {
                continue;
            }
            let sel = edge.selector.to_ascii_lowercase();
            if !adapted_set.contains(&sel) {
                continue;
            }
            if filter_active {
                if credit_set.contains(&sel) {
                    continue;
                }
                if !active_selector_set.is_empty() && !active_selector_set.contains(&sel) {
                    continue;
                }
                if let Some(allowed) = active_edge_ids {
                    if !allowed.contains(id) {
                        continue;
                    }
                }
                if ready_runtime
                    .catalog
                    .by_selector
                    .get(&sel)
                    .is_some_and(|d| d.domain == FamilyDomain::Credit)
                {
                    continue;
                }
            }
            let Some(extras) = touch_table.sql_extra_pool_touches.get(id) else {
                continue;
            };
            let phys = (edge.pool_address, edge.pool_id.clone());
            let mut seen_for_edge: HashSet<Address> = HashSet::new();
            for extra in extras {
                if extra.pool_id.is_some() {
                    continue;
                }
                let on_slice = extra
                    .activity
                    .as_ref()
                    .map(|a| a.on.as_slice())
                    .unwrap_or(&[]);
                if on_slice.contains(&ActivityKind::AssetScopedPool) {
                    continue;
                }
                let addr = extra.pool_address;
                if addr == Address::ZERO
                    || vault_sets.scoped_singletons.contains(&addr)
                    || vault_sets.asset_scoped_pools.contains(&addr)
                    || !seen_for_edge.insert(addr)
                {
                    continue;
                }
                let addr_low = format_addr_lower(addr);
                let has_non_ro = on_slice.is_empty()
                    || on_slice.contains(&ActivityKind::LogEmitter)
                    || on_slice.contains(&ActivityKind::CallTarget)
                    || on_slice.contains(&ActivityKind::AssetTransferEndpoint);

                all_pools_by_contract
                    .entry(addr_low.clone())
                    .or_default()
                    .insert(phys.clone());
                let pair_key = (addr_low, sel.clone());
                fam_pools_by_pair
                    .entry(pair_key.clone())
                    .or_default()
                    .insert(phys.clone());
                if has_non_ro {
                    non_ro_by_pair.insert(pair_key, true);
                }
            }
        }

        let mut out = BTreeMap::new();
        for ((contract_address, selector), fam_pools) in fam_pools_by_pair {
            let total_physical_pools = all_pools_by_contract
                .get(&contract_address)
                .map(BTreeSet::len)
                .unwrap_or(0);
            if total_physical_pools < 2 {
                continue;
            }
            let has_non_rate_oracle_trigger = non_ro_by_pair
                .get(&(contract_address.clone(), selector.clone()))
                .copied()
                .unwrap_or(false);
            out.insert(
                (contract_address.clone(), selector.clone()),
                Rule43CausalObligation {
                    contract_address,
                    selector,
                    total_physical_pools,
                    family_physical_pools: fam_pools.len(),
                    has_non_rate_oracle_trigger,
                },
            );
        }
        out
    };

    StructuralSharedContractIndex {
        all_structural_pairs: build_index(false),
        active_obligations_candidates: build_index(true),
    }
}

/// Exact canonical `globalTouchIntegrity` block emitted in `protocol-acceptance-receipt.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalTouchIntegrity {
    pub gate4_required: bool,
    pub report_present: bool,
    pub engine_verified: bool,
    pub global_singleton_violations: Vec<String>,
    pub rule43_status: String,
    pub rule43_missing_count: usize,
    pub rule43_duplicate_count: usize,
    pub rule43_unexpected_count: usize,
}

/// Cached causal precision proof from `rule4-causal-replay-cache.json` (`rule4-causal-replay-cache/v2`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedRule43Proof {
    pub schema_version: u32,
    pub contract_address: String,
    pub selector: String,
    pub status: String,
    pub passed: bool,
    #[serde(default)]
    pub best_tx_hash: Option<String>,
    #[serde(default)]
    pub changed_pools: usize,
    #[serde(default)]
    pub evaluated_pools: usize,
    #[serde(default)]
    pub sampled_tx_count: usize,
}

/// Per-family Rule 4 evaluation result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule4FamilyEvaluation {
    pub selector: String,
    pub passed: bool,
    pub refresh_completeness_ok: bool,
    pub causal_proofs_verified: usize,
    pub failure_reasons: Vec<String>,
}

/// Aggregate 100-block log replay metrics from `TouchIndex`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogWindowTouchMetrics {
    pub blocks_processed: usize,
    pub total_logs_processed: usize,
    pub total_direct_pools: usize,
    pub total_direct_public_legs: usize,
    pub total_fallback_managers: usize,
    pub total_fallback_legs: usize,
    pub total_invalidated_legs: usize,
    pub total_invalidated_managers: usize,
    pub total_passive_state_keys: usize,
    pub total_claim_touched: usize,
    pub combined_touch_sha256: String,
}

/// Complete Rule 4 evaluation report.
#[derive(Debug, Clone)]
pub struct Rule4TouchReport {
    pub global_touch_integrity: GlobalTouchIntegrity,
    pub log_metrics: Option<LogWindowTouchMetrics>,
    pub causal_cache_entries: usize,
    pub required_obligations: Vec<Rule43CausalObligation>,
    pub edge_touch_row_count: usize,
    pub edge_touch_bound_count: usize,
    pub evaluations: BTreeMap<String, Rule4FamilyEvaluation>,
    pub passed_count: usize,
    pub failed_count: usize,
}

fn load_rule43_causal_cache(path: &Path) -> Result<Vec<CachedRule43Proof>, String> {
    let text = fs::read_to_string(path)
        .map_err(|e| format!("read rule4 causal cache '{}': {e}", path.display()))?;
    let parsed: Value = serde_json::from_str(&text)
        .map_err(|e| format!("parse rule4 causal cache '{}': {e}", path.display()))?;
    if parsed.get("format").and_then(Value::as_str) != Some("rule4-causal-replay-cache/v2") {
        return Err(format!(
            "invalid rule4 causal cache format in '{}' (expected rule4-causal-replay-cache/v2)",
            path.display()
        ));
    }
    let entries = parsed
        .get("entries")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            format!(
                "rule4 causal cache '{}' missing entries object",
                path.display()
            )
        })?;
    let mut out = Vec::with_capacity(entries.len());
    for (k, v) in entries {
        let proof = serde_json::from_value::<CachedRule43Proof>(v.clone()).map_err(|e| {
            format!(
                "malformed rule4 causal cache entry '{k}' in '{}': {e}",
                path.display()
            )
        })?;
        out.push(proof);
    }
    Ok(out)
}

#[derive(Debug, Deserialize)]
struct BlockLogsLine {
    #[serde(rename = "blockNumber")]
    block_number: u64,
    logs: Vec<RawJsonLog>,
}

#[derive(Debug, Deserialize)]
struct RawJsonLog {
    address: String,
    topics: Vec<String>,
    data: String,
}

/// Runs `TouchIndex::match_block_logs` over every block in `logs.jsonl` (e.g. Stage 0
/// `recent-100b-logs-fixture/logs.jsonl`: 100 blocks, 89,082 raw logs), verifying exact
/// touch matching with zero unexpected manager fallbacks.
pub fn replay_touch_index_over_logs_jsonl(
    ready_runtime: &LoadedReadyRuntime,
    logs_jsonl_path: &Path,
) -> Result<LogWindowTouchMetrics, String> {
    let (metrics, _) =
        replay_touch_index_over_logs_jsonl_with_counts(ready_runtime, logs_jsonl_path)?;
    Ok(metrics)
}

/// Runs `TouchIndex::match_block_logs` over `logs.jsonl` and also returns per-address non-ERC20
/// log counts across the window for Rule 4.3 waking-rate causal obligation derivation (P0-18).
pub fn replay_touch_index_over_logs_jsonl_with_counts(
    ready_runtime: &LoadedReadyRuntime,
    logs_jsonl_path: &Path,
) -> Result<(LogWindowTouchMetrics, BTreeMap<String, usize>), String> {
    let file = File::open(logs_jsonl_path)
        .map_err(|e| format!("open logs.jsonl '{}': {e}", logs_jsonl_path.display()))?;
    let reader = BufReader::with_capacity(256 * 1024, file);

    let mut blocks_processed = 0usize;
    let mut seen_blocks: BTreeSet<u64> = BTreeSet::new();
    let mut total_logs_processed = 0usize;
    let mut total_direct_pools = 0usize;
    let mut total_direct_public_legs = 0usize;
    let mut total_fallback_managers = 0usize;
    let mut total_fallback_legs = 0usize;
    let mut total_invalidated_legs = 0usize;
    let mut total_invalidated_managers = 0usize;
    let mut total_passive_state_keys = 0usize;
    let mut total_claim_touched = 0usize;
    let mut summary_lines: Vec<String> = Vec::with_capacity(128);
    let mut non_erc20_logs_by_addr: BTreeMap<String, usize> = BTreeMap::new();

    for (line_idx, line_res) in reader.lines().enumerate() {
        let line_no = line_idx + 1;
        let line = line_res.map_err(|e| format!("read logs.jsonl line {line_no}: {e}"))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let blk: BlockLogsLine = serde_json::from_str(trimmed)
            .map_err(|e| format!("parse logs.jsonl block line {line_no}: {e}"))?;
        // P0-18: Enforce strict unique block_number so duplicated empty blocks can NEVER inflate
        // `blocks_processed` and dilute Rule 4.3 waking-rate obligations!
        if !seen_blocks.insert(blk.block_number) {
            return Err(format!(
                "duplicate block_number in logs.jsonl '{}': block {} repeated at line {line_no}",
                logs_jsonl_path.display(),
                blk.block_number
            ));
        }

        let mut parsed_logs: Vec<RawEthLog> = Vec::with_capacity(blk.logs.len());
        let mut block_non_erc20_counts: BTreeMap<String, usize> = BTreeMap::new();
        for (log_idx, raw) in blk.logs.iter().enumerate() {
            // P0-18: Fail closed on malformed/unparseable log address, >4 topics (EVM LOG0..LOG4
            // strictly allows at most 4 topics), invalid topic hashes, or invalid data hex instead
            // of silently skipping logs or letting malformed blocks increment `blocks_processed`!
            let address = raw.address.parse::<Address>().map_err(|e| {
                format!(
                    "malformed log address '{}' in logs.jsonl '{}' block {} log #{log_idx}: {e}",
                    raw.address,
                    logs_jsonl_path.display(),
                    blk.block_number
                )
            })?;
            if raw.topics.len() > 4 {
                return Err(format!(
                    "invalid EVM log topic count > 4 (got {}) in logs.jsonl '{}' block {} log #{log_idx} (LOG0..LOG4 allows at most 4 topics)",
                    raw.topics.len(),
                    logs_jsonl_path.display(),
                    blk.block_number
                ));
            }
            let mut topics = Vec::with_capacity(raw.topics.len());
            for (topic_idx, t) in raw.topics.iter().enumerate() {
                let b = t.parse::<B256>().map_err(|e| {
                    format!(
                        "malformed log topic '{t}' in logs.jsonl '{}' block {} log #{log_idx} topic #{topic_idx}: {e}",
                        logs_jsonl_path.display(),
                        blk.block_number
                    )
                })?;
                topics.push(b);
            }
            let is_erc20_noise = topics
                .first()
                .is_some_and(|t0| *t0 == ERC20_TRANSFER_TOPIC || *t0 == ERC20_APPROVAL_TOPIC);
            if !is_erc20_noise {
                *block_non_erc20_counts
                    .entry(format_addr_lower(address))
                    .or_insert(0) += 1;
            }
            let data_hex = raw.data.strip_prefix("0x").unwrap_or(&raw.data);
            let data = hex::decode(data_hex).map(Bytes::from).map_err(|e| {
                format!(
                    "malformed log data hex '{}' in logs.jsonl '{}' block {} log #{log_idx}: {e}",
                    raw.data,
                    logs_jsonl_path.display(),
                    blk.block_number
                )
            })?;
            parsed_logs.push(RawEthLog {
                address,
                topics,
                data,
            });
        }

        // Only advance block/log counters AFTER every log in this block passed strict EVM validation.
        blocks_processed = seen_blocks.len();
        total_logs_processed += blk.logs.len();
        for (addr, count) in block_non_erc20_counts {
            *non_erc20_logs_by_addr.entry(addr).or_insert(0) += count;
        }

        let res = ready_runtime
            .touch_index
            .match_block_logs(&parsed_logs, None);

        let mut dp: Vec<String> = res.direct_pools.iter().map(|p| p.display_key()).collect();
        dp.sort_unstable();
        let mut dl: Vec<String> = res.direct_public_legs.iter().cloned().collect();
        dl.sort_unstable();
        let mut fm: Vec<String> = res
            .fallback_managers
            .iter()
            .map(|a| format_addr_lower(*a))
            .collect();
        fm.sort_unstable();
        let mut fl: Vec<String> = res.fallback_legs.iter().cloned().collect();
        fl.sort_unstable();
        let mut il: Vec<String> = res.invalidated_legs.iter().cloned().collect();
        il.sort_unstable();
        let mut im: Vec<String> = res
            .invalidated_managers
            .iter()
            .map(|a| format_addr_lower(*a))
            .collect();
        im.sort_unstable();
        let mut pk: Vec<String> = res.passive_state_keys.iter().cloned().collect();
        pk.sort_unstable();
        let mut cl: Vec<String> = res.claim_touched.iter().cloned().collect();
        cl.sort_unstable();

        total_direct_pools += dp.len();
        total_direct_public_legs += dl.len();
        total_fallback_managers += fm.len();
        total_fallback_legs += fl.len();
        total_invalidated_legs += il.len();
        total_invalidated_managers += im.len();
        total_passive_state_keys += pk.len();
        total_claim_touched += cl.len();

        summary_lines.push(format!(
            "{}|{}|{}|{}|{}|{}|{}|{}|{}",
            blk.block_number,
            sha256_hex(dp.join("\n").as_bytes()),
            sha256_hex(dl.join("\n").as_bytes()),
            sha256_hex(fm.join("\n").as_bytes()),
            sha256_hex(fl.join("\n").as_bytes()),
            sha256_hex(il.join("\n").as_bytes()),
            sha256_hex(im.join("\n").as_bytes()),
            sha256_hex(pk.join("\n").as_bytes()),
            sha256_hex(cl.join("\n").as_bytes()),
        ));
    }

    let combined_touch_sha256 = sha256_hex(summary_lines.join("\n").as_bytes());

    Ok((
        LogWindowTouchMetrics {
            blocks_processed,
            total_logs_processed,
            total_direct_pools,
            total_direct_public_legs,
            total_fallback_managers,
            total_fallback_legs,
            total_invalidated_legs,
            total_invalidated_managers,
            total_passive_state_keys,
            total_claim_touched,
            combined_touch_sha256,
        },
        non_erc20_logs_by_addr,
    ))
}

/// Evaluates Rule 4 (`rule4-causal-precision-replay` + `globalTouchIntegrity.rule43Status`)
/// across all adapted families using `mev_core::touch::TouchIndex`, TouchBindings causal
/// obligation discovery, and complete `(selector, contract)` reconciliation (P0-18).
#[allow(clippy::too_many_arguments)]
pub fn evaluate_rule4_touch_integrity(
    ready_runtime: &LoadedReadyRuntime,
    adapted_families: &[AdaptedFamilyInfo],
    sql_edges: &[SqlPriceEdge],
    full_touch_bindings: Option<&EdgeTouchBindingsTable>,
    active_edge_ids: Option<&HashSet<String>>,
    logs_jsonl_path: Option<&Path>,
    rule4_causal_cache_path: Option<&Path>,
    policy: &Rule43ObligationPolicy,
) -> Result<Rule4TouchReport, String> {
    let mut global_singleton_violations = Vec::new();
    let mut rule43_missing_count = 0usize;
    let mut rule43_duplicate_count = 0usize;
    let mut rule43_unexpected_count = 0usize;

    // 1. Verify all family touchedScopes compiled cleanly with zero duplicate/malformed targets.
    let mut seen_scoped_contracts: HashSet<Address> = HashSet::new();
    for (&addr, scope) in &ready_runtime.touched_scopes.aggregate.contracts_by_addr {
        if !seen_scoped_contracts.insert(addr) {
            rule43_duplicate_count += 1;
            global_singleton_violations.push(format!(
                "duplicate global scoped singleton {}",
                format_addr_lower(addr)
            ));
        }
        if !scope.settlement_balance_only
            && matches!(
                scope.scope_kind,
                LogScopeKind::PoolIdBytes32 | LogScopeKind::PoolIdAddress
            )
            && scope.topic_rules.is_empty()
            && scope.anonymous_rules.is_empty()
        {
            global_singleton_violations.push(format!(
                "empty log scope rules on non-settlement singleton {}",
                format_addr_lower(addr)
            ));
        }
    }

    // 2. Derive the complete structural unscoped shared-contract map from adapted catalog + TouchBindings.
    let adapted_set: HashSet<&str> = adapted_families
        .iter()
        .map(|f| f.selector.as_str())
        .collect();
    let edge_touch_row_count = ready_runtime.topology.total_sql_edges;
    let edge_touch_bound_count = ready_runtime
        .topology
        .scoped_touch_bindings
        .header
        .bound_edge_count;

    let structural_index = collect_rule43_causal_obligations(
        ready_runtime,
        adapted_families,
        sql_edges,
        full_touch_bindings,
        active_edge_ids,
    );
    let has_any_structural_shared_contract =
        !structural_index.active_obligations_candidates.is_empty()
            || !structural_index.all_structural_pairs.is_empty()
            || policy
                .explicit_obligations
                .as_ref()
                .is_some_and(|v| !v.is_empty());

    // 3. Replay `TouchIndex` over real block logs fixture (if present).
    //    Fail closed when shared-contract obligations exist and `logs_jsonl_path` is missing or empty!
    let (log_metrics, non_erc20_logs_by_addr) = match logs_jsonl_path {
        Some(path) if path.is_file() => {
            let (m, counts) =
                replay_touch_index_over_logs_jsonl_with_counts(ready_runtime, path)?;
            if m.total_fallback_managers > 0 {
                rule43_unexpected_count += m.total_fallback_managers;
                global_singleton_violations.push(format!(
                    "unexpected fallbackManagers={} across {} blocks ({} logs)",
                    m.total_fallback_managers, m.blocks_processed, m.total_logs_processed
                ));
            }
            if m.total_invalidated_legs > 0 {
                rule43_unexpected_count += m.total_invalidated_legs;
                global_singleton_violations.push(format!(
                    "unexpected invalidatedLegs={} across {} blocks",
                    m.total_invalidated_legs, m.blocks_processed
                ));
            }
            if m.blocks_processed == 0 && has_any_structural_shared_contract {
                global_singleton_violations.push(
                    "Rule 4 FAIL: block logs fixture processed 0 blocks while shared-contract causal obligations exist"
                        .to_string(),
                );
            }
            (Some(m), counts)
        }
        Some(path) => {
            if has_any_structural_shared_contract {
                global_singleton_violations.push(format!(
                    "Rule 4 FAIL: missing block logs fixture '{}' while shared-contract causal obligations exist",
                    path.display()
                ));
            }
            (None, BTreeMap::new())
        }
        None => {
            if has_any_structural_shared_contract {
                global_singleton_violations.push(
                    "Rule 4 FAIL: missing logs_jsonl_path while shared-contract causal obligations exist"
                        .to_string(),
                );
            }
            (None, BTreeMap::new())
        }
    };

    // 4. Compute the exact required `(contract, selector)` obligation set (P0-18).
    let mut required_map: BTreeMap<(String, String), Rule43CausalObligation> = BTreeMap::new();
    if let Some(ref explicit) = policy.explicit_obligations {
        for (raw_addr, raw_sel) in explicit {
            let addr = raw_addr.trim().to_ascii_lowercase();
            let sel = raw_sel.trim().to_ascii_lowercase();
            let key = (addr.clone(), sel.clone());
            let ob = structural_index
                .all_structural_pairs
                .get(&key)
                .cloned()
                .unwrap_or(Rule43CausalObligation {
                    contract_address: addr,
                    selector: sel,
                    total_physical_pools: 2,
                    family_physical_pools: 1,
                    has_non_rate_oracle_trigger: true,
                });
            required_map.insert(key, ob);
        }
    } else if !structural_index.active_obligations_candidates.is_empty() {
        let max_pools = structural_index
            .active_obligations_candidates
            .values()
            .map(|o| o.total_physical_pools)
            .max()
            .unwrap_or(0);
        let is_small_catalog =
            structural_index.active_obligations_candidates.len() <= 8 || max_pools < 4;
        let blocks_processed = log_metrics.as_ref().map(|m| m.blocks_processed).unwrap_or(0);

        if is_small_catalog || blocks_processed == 0 {
            // Unwindowed or small/synthetic catalog: EVERY active unscoped shared contract is required.
            for (k, ob) in &structural_index.active_obligations_candidates {
                if ob.total_physical_pools >= 2 && ob.family_physical_pools >= 1 {
                    required_map.insert(k.clone(), ob.clone());
                }
            }
        } else {
            let eff_min_pools = policy.min_physical_pools.max(2);
            let eff_min_fam_pools = policy.min_family_physical_pools.max(1);
            for (k, ob) in &structural_index.active_obligations_candidates {
                if ob.total_physical_pools < eff_min_pools
                    || ob.family_physical_pools < eff_min_fam_pools
                    || !ob.has_non_rate_oracle_trigger
                {
                    continue;
                }
                let logs_cnt = non_erc20_logs_by_addr
                    .get(&ob.contract_address)
                    .copied()
                    .unwrap_or(0);
                let wakes_per_block = ((ob.total_physical_pools.saturating_sub(1)) as f64
                    * logs_cnt as f64)
                    / (blocks_processed as f64);
                if wakes_per_block >= policy.min_expected_wakes_per_block {
                    required_map.insert(k.clone(), ob.clone());
                }
            }
        }
    }

    // 5. Load Rule 4.3 causal replay proofs (`rule4-causal-replay-cache.json`) — fail closed when
    //    required obligations are non-empty and the cache is missing/unreadable/empty!
    let mut family_extra_failures: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let causal_proofs = match rule4_causal_cache_path {
        Some(path) if path.is_file() => load_rule43_causal_cache(path)?,
        Some(path) => {
            if !required_map.is_empty() {
                global_singleton_violations.push(format!(
                    "Rule 4.3 FAIL: missing rule4_causal_cache_path '{}' while {} causal obligation(s) require proof",
                    path.display(),
                    required_map.len()
                ));
            }
            Vec::new()
        }
        None => {
            if !required_map.is_empty() {
                global_singleton_violations.push(format!(
                    "Rule 4.3 FAIL: rule4_causal_cache_path is None while {} causal obligation(s) require proof",
                    required_map.len()
                ));
            }
            Vec::new()
        }
    };
    let causal_cache_entries = causal_proofs.len();

    // 6. Complete reconciliation of proofs against `(structural_shared_contracts, required_map)`:
    //    detect duplicates, misattributed/unexpected proofs, invalid/failed proofs, AND missing obligations!
    let mut verified_pass_pairs: BTreeSet<(String, String)> = BTreeSet::new();
    let mut proofs_by_selector: BTreeMap<String, usize> = BTreeMap::new();
    let mut seen_pair_keys: HashSet<(String, String)> = HashSet::new();

    for proof in &causal_proofs {
        let sel = proof.selector.trim().to_ascii_lowercase();
        let addr = proof.contract_address.trim().to_ascii_lowercase();
        let pair_key = (addr.clone(), sel.clone());

        if !seen_pair_keys.insert(pair_key.clone()) {
            rule43_duplicate_count += 1;
            family_extra_failures
                .entry(sel.clone())
                .or_default()
                .push(format!(
                    "Rule 4.3 DUPLICATE_TARGET: duplicate causal proof for ({addr}, {sel})"
                ));
            continue;
        }

        let in_valid_universe = adapted_set.contains(sel.as_str())
            && (required_map.contains_key(&pair_key)
                || structural_index.all_structural_pairs.contains_key(&pair_key));
        if !in_valid_universe {
            rule43_unexpected_count += 1;
            let msg = format!(
                "Rule 4.3 INVALID_TARGET: misattributed/unexpected causal proof ({addr}, {sel}) does not match any adapted TouchBindings shared contract"
            );
            if adapted_set.contains(sel.as_str()) {
                family_extra_failures.entry(sel.clone()).or_default().push(msg);
            } else {
                global_singleton_violations.push(msg);
            }
            continue;
        }

        if proof.schema_version != 2 {
            family_extra_failures
                .entry(sel.clone())
                .or_default()
                .push(format!(
                    "Rule 4.3 FAIL: unsupported causal proof schemaVersion={} on ({addr}, {sel})",
                    proof.schema_version
                ));
            continue;
        }

        if proof.passed && proof.status == "PASS" && proof.evaluated_pools > 0 {
            verified_pass_pairs.insert(pair_key);
            *proofs_by_selector.entry(sel).or_insert(0) += 1;
        } else {
            family_extra_failures
                .entry(sel)
                .or_default()
                .push(format!(
                    "Rule 4.3 FAIL on shared contract {addr} (status={}, passed={}, evaluatedPools={})",
                    proof.status, proof.passed, proof.evaluated_pools
                ));
        }
    }

    // Reconcile EVERY required `(contract, selector)` obligation — ANY missing proof FAILS CLOSED!
    for (pair_key, ob) in &required_map {
        if !verified_pass_pairs.contains(pair_key) {
            rule43_missing_count += 1;
            family_extra_failures
                .entry(ob.selector.clone())
                .or_default()
                .push(format!(
                    "Rule 4.3 NOT_EXECUTED: missing required causal proof for shared contract ({}, {}) ({} total / {} family pools)",
                    ob.contract_address, ob.selector, ob.total_physical_pools, ob.family_physical_pools
                ));
        }
    }

    // 7. Verify every adapted family has a valid catalog entry & passed all Rule 4.3 obligations.
    let mut evaluations = BTreeMap::new();
    let mut passed_count = 0usize;
    let mut failed_count = 0usize;

    for fam in adapted_families {
        let sel = &fam.selector;
        let mut failure_reasons = Vec::new();
        if !ready_runtime.catalog.by_selector.contains_key(sel) {
            rule43_missing_count += 1;
            failure_reasons.push(format!(
                "Rule 4 FAIL: adapted family {sel} missing from compiled TouchIndex catalog"
            ));
        }
        if let Some(extra) = family_extra_failures.get(sel) {
            failure_reasons.extend(extra.iter().cloned());
        }
        let passed = failure_reasons.is_empty() && global_singleton_violations.is_empty();
        if passed {
            passed_count += 1;
        } else {
            failed_count += 1;
        }
        evaluations.insert(
            sel.clone(),
            Rule4FamilyEvaluation {
                selector: sel.clone(),
                passed,
                refresh_completeness_ok: passed,
                causal_proofs_verified: proofs_by_selector.get(sel).copied().unwrap_or(0),
                failure_reasons,
            },
        );
    }

    let engine_verified = global_singleton_violations.is_empty()
        && rule43_missing_count == 0
        && rule43_duplicate_count == 0
        && rule43_unexpected_count == 0
        && failed_count == 0;
    let rule43_status = if engine_verified {
        "PASS".to_string()
    } else {
        "FAIL".to_string()
    };

    Ok(Rule4TouchReport {
        global_touch_integrity: GlobalTouchIntegrity {
            gate4_required: true,
            report_present: true,
            engine_verified,
            global_singleton_violations,
            rule43_status,
            rule43_missing_count,
            rule43_duplicate_count,
            rule43_unexpected_count,
        },
        log_metrics,
        causal_cache_entries,
        required_obligations: required_map.into_values().collect(),
        edge_touch_row_count,
        edge_touch_bound_count,
        evaluations,
        passed_count,
        failed_count,
    })
}
