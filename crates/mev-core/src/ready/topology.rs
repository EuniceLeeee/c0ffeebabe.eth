//! Immutable Ready `Arc<StaticTopology>` projection, multi-coin LP conflict refinement,
//! `verifiedCallTargets`, `standbyEdgeKeys`, `fundingTokens`, and `SqlEdgePoolIndex`.
//!
//! 1:1 port of:
//! - `listener/src/searcher/sql-edge-live-producer.ts` (`sqlGraphDirection`, `buildSqlRuntimeRefreshBindings`)
//! - `listener/src/searcher/venues/selector-source-graph.ts` (`selectorSourceGraphNomination`)
//! - `listener/src/searcher/sql-pool-leg-resolver.ts` (`isStateStreamStandbyEligibleEdge`,
//!   `buildStateStreamStandbyEdgesByPoolAddress`)
//! - `listener/src/searcher/backrun/backrun-overlay-graph.ts` (`backrunEdgeRecord`,
//!   `refineMultiCoinLpConflictRecords`)
//! - `listener/src/searcher/runtime/backrun-victim-runtime.ts` (`buildVerifiedCallTargetIndex`)
//! - `listener/src/searcher/sql-edge-price-index.ts` (`SqlEdgePoolIndex`)

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use alloy_primitives::{address, Address, B256};
use indexmap::{IndexMap, IndexSet};
use mev_contracts::{StaticEdgeRecord, StaticTopology};
use rayon::prelude::*;

use super::canonical::{
    format_addr_lower, is_hex_word64, is_precompile_or_zero_address, normalize_state_resource_keys,
    selector_execution_resource_key, state_resource_set_identity,
};
use super::family_defs::{
    DerivedExtraTouchSpec, FamilyDomain, SelectorFamilyCatalog, SelectorFamilyDef,
};
use super::sealed_package::{
    ActivationDocument, ClaimInstanceRow, ProgramBindingEntry, ReadyFundingAsset,
    SealedReadyPackage, SqlPriceEdge,
};
use crate::touch::bindings::{
    pad_asset_pool_id, ActivityKind, ClaimTouchBindingsTable, EdgeTouchBindingsTable,
    LoadedClaimBindingStore, PoolActivityRule, SqlExtraPoolTouch,
};
use crate::touch::log_scopes::ProductionTouchedScopes;

/// Canonical Ethereum Mainnet WETH address.
pub const WETH_ADDRESS: Address = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");

/// Native ETH sentinel address (`0xeee...eee`).
pub const NATIVE_ETH_SENTINEL: Address = address!("eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");

/// Rich per-edge Ready metadata accompanying `StaticEdgeRecord` inside `ReadyTopologyBundle`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadyEdgeMeta {
    pub edge_id: String,
    pub selector: String,
    pub adapter_id: String,
    pub pool_address: Address,
    pub pool_id: Option<String>,
    pub pool_namespace: Option<String>,
    pub token_in: Address,
    pub token_out: Address,
    /// Raw physical on-chain input asset from SQL catalog (`Address::ZERO` for native ETH legs).
    pub wire_token_in: Address,
    /// Raw physical on-chain output asset from SQL catalog (`Address::ZERO` for native ETH legs).
    pub wire_token_out: Address,
    /// Whether the family's execution program declares legacy `executionAssets` native wrapping
    /// internally (`IrOp::NativeOpen`/`NativeBoundary` — MUST NOT be double-wrapped).
    pub has_legacy_execution_assets: bool,
    pub slot_kind: String,
    pub protocol_action: Option<String>,
    pub edge_kind: String,
    pub leaves_standing_position: bool,
    pub conversion: bool,
    pub state_resource_key: String,
    pub resources: Vec<String>,
    pub instance_key: String,
    pub conflict_key: String,
    pub conflict_resources: Vec<String>,
    pub is_standby: bool,
    pub hook_data: Option<String>,
    pub observed_params: Vec<(String, String)>,
}

/// Complete immutable Ready startup bundle producing a zero-copy `Arc<StaticTopology>` (ADR-006 / R-28)
/// alongside all Ready metadata required by pricing, touch matching, backrun, and telemetry.
#[derive(Debug, Clone)]
pub struct ReadyTopologyBundle {
    pub release_sha256: String,
    pub l1_family_fingerprint: String,
    pub runtime_input_edge_sha256: B256,
    pub ready24_input_sha256: String,
    pub continuation_identity: String,
    pub total_sql_edges: usize,
    pub disabled_edge_count: usize,
    pub not_conversion_edge_count: usize,
    pub unavailable_enabled_count: usize,
    pub retained_standby_count: usize,
    /// Cross-block zero-copy immutable static topology (`mev_contracts::StaticTopology`).
    pub static_topology: Arc<StaticTopology>,
    /// Full rich edge metadata aligned 1:1 by index with `static_topology.edges`.
    pub edge_meta: Vec<ReadyEdgeMeta>,
    /// Quarantined State-Stream standby edge keys (`is_standby == true`).
    pub standby_edge_keys: BTreeSet<String>,
    /// Standby edges indexed by lowercase pool address (for State-Stream `pricedAddresses` revival).
    pub standby_edges_by_pool: BTreeMap<Address, Vec<String>>,
    /// Zero-log oracle/call-target trigger index (`buildVerifiedCallTargetIndex`).
    pub verified_call_targets: BTreeMap<Address, Vec<String>>,
    /// Sorted unique enabled funding token addresses (`flashTokens`).
    pub funding_tokens: Vec<Address>,
    /// Enabled funding offer bindings.
    pub funding_assets: Vec<ReadyFundingAsset>,
    /// Learned program bindings loaded from `acceptance/program-bindings/`.
    pub program_bindings: BTreeMap<String, ProgramBindingEntry>,
    /// Sealed family activation manifest (`acceptance/activation.json`).
    pub activation: ActivationDocument,
    /// Scoped active edge touch bindings table.
    pub scoped_touch_bindings: EdgeTouchBindingsTable,
    /// Claim instances (v3).
    pub claim_instances: Vec<ClaimInstanceRow>,
    /// Verified claim bindings store (v3).
    pub claim_bindings: Option<LoadedClaimBindingStore>,
    /// Verified claim touch bindings table (v3).
    pub claim_touch_bindings: Option<ClaimTouchBindingsTable>,
}

/// Exact port of `deriveEdgeTaxonomy` (`strategy-taxonomy.ts:L66`).
pub fn derive_edge_taxonomy(slot_kind: &str, protocol_action: Option<&str>) -> (&'static str, bool) {
    match slot_kind {
        "lend" => ("credit", true),
        "flash" => ("flash", false),
        "protocol" => {
            let safe = matches!(
                protocol_action,
                Some("wrap" | "unwrap" | "convert" | "redeem" | "stake" | "unstake")
            );
            ("protocol", !safe)
        }
        _ => ("swap", false),
    }
}

/// Exact port of `isBlockScanConversionEdge` (`strategy-taxonomy.ts:L90`).
pub fn is_block_scan_conversion_edge(slot_kind: &str, leaves_standing_position: bool) -> bool {
    slot_kind == "lend"
        || ((slot_kind == "swap" || slot_kind == "protocol") && !leaves_standing_position)
}

/// Exact port of `collectActiveSqlTouchEdgeIds` (`sql-live-intake.ts:L58`).
pub fn collect_active_sql_touch_edge_ids(
    edges: &[SqlPriceEdge],
    catalog: &SelectorFamilyCatalog,
    admit_candidate_selectors: bool,
) -> HashSet<String> {
    let mut active = HashSet::with_capacity(edges.len());
    for edge in edges {
        if let Some(def) = catalog.get(&edge.selector) {
            if def.domain != FamilyDomain::Funding
                && def.is_admitted_sql_leg(admit_candidate_selectors)
            {
                active.insert(edge.candidate_instance_key.clone());
            }
        }
    }
    active
}

/// Exact port of `isStateStreamStandbyEligibleEdge` (`sql-pool-leg-resolver.ts:L40`).
pub fn is_state_stream_standby_eligible_edge(
    edge: &SqlPriceEdge,
    catalog: &SelectorFamilyCatalog,
    admit_candidate_selectors: bool,
) -> bool {
    if edge.pool_address == Address::ZERO || edge.pool_address == WETH_ADDRESS {
        return false;
    }
    let Some(def) = catalog.get(&edge.selector) else {
        return false;
    };
    if matches!(
        def.domain,
        FamilyDomain::Funding | FamilyDomain::Credit | FamilyDomain::Claim
    ) {
        return false;
    }
    def.is_admitted_sql_leg(admit_candidate_selectors)
}

/// Exact port of `buildStateStreamStandbyEdgesByPoolAddress` (`sql-pool-leg-resolver.ts:L70`).
pub fn build_state_stream_standby_edges_by_pool(
    edges: &[SqlPriceEdge],
    standby_edge_keys: &BTreeSet<String>,
    catalog: &SelectorFamilyCatalog,
    admit_candidate_selectors: bool,
) -> BTreeMap<Address, Vec<String>> {
    let mut by_pool: BTreeMap<Address, BTreeSet<String>> = BTreeMap::new();
    for edge in edges {
        if !standby_edge_keys.contains(&edge.candidate_instance_key) {
            continue;
        }
        if !is_state_stream_standby_eligible_edge(edge, catalog, admit_candidate_selectors) {
            continue;
        }
        by_pool
            .entry(edge.pool_address)
            .or_default()
            .insert(edge.candidate_instance_key.clone());
    }
    by_pool
        .into_iter()
        .map(|(addr, ids)| (addr, ids.into_iter().collect()))
        .collect()
}

/// Output of `build_sql_runtime_refresh_bindings` (`sql-edge-live-producer.ts:L309`).
#[derive(Debug, Clone)]
pub struct SqlRuntimeRefreshBindings {
    pub sql_pool_activity: HashMap<String, PoolActivityRule>,
    pub final_extra_pool_touches: HashMap<String, Vec<SqlExtraPoolTouch>>,
}

/// Exact port of `buildSqlRuntimeRefreshBindings` (`sql-edge-live-producer.ts:L309`).
///
/// Shared identically by Ready (`build_verified_call_target_index`) and Touch (`TouchMatcher`).
pub fn build_sql_runtime_refresh_bindings(
    edges: &[SqlPriceEdge],
    admitted_edge_ids: Option<&HashSet<String>>,
    catalog: &SelectorFamilyCatalog,
    scopes: &ProductionTouchedScopes,
    touch_bindings: Option<&EdgeTouchBindingsTable>,
    admit_candidate_selectors: bool,
) -> Result<SqlRuntimeRefreshBindings, String> {
    let mut sql_pool_activity: HashMap<String, PoolActivityRule> = HashMap::new();
    let mut merged_extra: HashMap<String, Vec<SqlExtraPoolTouch>> = HashMap::new();

    // Seed with touch_bindings.sql_extra_pool_touches for scoped edges.
    if let Some(tb) = touch_bindings {
        for edge in edges {
            let id = &edge.candidate_instance_key;
            if let Some(allowed) = admitted_edge_ids {
                if !allowed.contains(id) {
                    continue;
                }
            }
            if let Some(list) = tb.sql_extra_pool_touches.get(id) {
                if !list.is_empty() {
                    merged_extra.insert(id.clone(), list.clone());
                }
            }
        }
    }

    for edge in edges {
        let id = &edge.candidate_instance_key;
        if let Some(allowed) = admitted_edge_ids {
            if !allowed.contains(id) {
                continue;
            }
        }
        let Some(def) = catalog.get(&edge.selector) else {
            continue;
        };
        if !def.is_admitted_sql_leg(admit_candidate_selectors) {
            continue;
        }
        let fam_scope = scopes.for_selector(&edge.selector);

        if let Some(da) = fam_scope.and_then(|fs| fs.direct_activity.as_ref()) {
            let resolve_asset = |ref_name: &str| -> Address {
                if ref_name == "edge.tokenIn" {
                    edge.token_in
                } else {
                    edge.token_out
                }
            };
            if !da.require_pool_id || edge.pool_id.is_some() {
                let mut on = Vec::with_capacity(da.on.len());
                for k in &da.on {
                    on.push(ActivityKind::parse_str(k)?);
                }
                let default_refs = ["edge.tokenIn".to_string(), "edge.tokenOut".to_string()];
                let asset_refs = da.assets.as_deref().unwrap_or(&default_refs);
                let raw_assets: Vec<Address> =
                    asset_refs.iter().map(|r| resolve_asset(r)).collect();
                let is_asset_scoped = on.len() == 1 && on[0] == ActivityKind::AssetScopedPool;
                let assets: Vec<Address> = if is_asset_scoped {
                    let mut seen = HashSet::new();
                    raw_assets
                        .into_iter()
                        .filter(|a| *a != Address::ZERO && seen.insert(*a))
                        .collect()
                } else {
                    raw_assets
                };
                if !is_asset_scoped || !assets.is_empty() {
                    sql_pool_activity.insert(id.clone(), PoolActivityRule { on, assets });
                }
            }
            for derived in &da.derived_extra_touches {
                match derived {
                    DerivedExtraTouchSpec::PoolIdAddressTail { on, assets } => {
                        if let Some(pid) = &edge.pool_id {
                            if pid.len() == 66
                                && pid.starts_with("0x000000000000000000000000")
                                && is_hex_word64(pid, true)
                            {
                                let tail_hex = format!("0x{}", &pid[26..]);
                                if let Ok(tail_addr) = tail_hex.parse::<Address>() {
                                    if tail_addr != Address::ZERO {
                                        let mut parsed_on = Vec::with_capacity(on.len());
                                        for k in on {
                                            parsed_on.push(ActivityKind::parse_str(k)?);
                                        }
                                        let tail_assets: Vec<Address> = assets
                                            .iter()
                                            .map(|r| resolve_asset(r))
                                            .filter(|a| *a != Address::ZERO)
                                            .collect();
                                        merged_extra.entry(id.clone()).or_default().push(
                                            SqlExtraPoolTouch {
                                                pool_address: tail_addr,
                                                pool_id: None,
                                                pool_namespace: None,
                                                activity: Some(PoolActivityRule {
                                                    on: parsed_on,
                                                    assets: tail_assets,
                                                }),
                                            },
                                        );
                                    }
                                }
                            }
                        }
                    }
                    DerivedExtraTouchSpec::PairScopedSingletons {
                        include_pool_address,
                        include_tokens,
                        zero_address_as_native_sentinel,
                    } => {
                        if let Some(fs) = fam_scope {
                            for &pair_singleton in &fs.scopes.pair_scoped_singletons {
                                if *include_pool_address && edge.pool_address != Address::ZERO {
                                    merged_extra.entry(id.clone()).or_default().push(
                                        SqlExtraPoolTouch {
                                            pool_address: pair_singleton,
                                            pool_id: Some(pad_asset_pool_id(edge.pool_address)?),
                                            pool_namespace: None,
                                            activity: None,
                                        },
                                    );
                                }
                                for tok_ref in include_tokens {
                                    let raw_tok = resolve_asset(tok_ref);
                                    let eff_tok =
                                        if *zero_address_as_native_sentinel && raw_tok == Address::ZERO
                                        {
                                            NATIVE_ETH_SENTINEL
                                        } else {
                                            raw_tok
                                        };
                                    if eff_tok != Address::ZERO {
                                        merged_extra.entry(id.clone()).or_default().push(
                                            SqlExtraPoolTouch {
                                                pool_address: pair_singleton,
                                                pool_id: Some(pad_asset_pool_id(eff_tok)?),
                                                pool_namespace: None,
                                                activity: None,
                                            },
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            }
            continue;
        }

        if def.domain == FamilyDomain::Credit {
            continue;
        }
        let Some(state) = &def.direct_state else {
            continue;
        };
        let scope_ok = if state.pool_id.is_some() {
            edge.pool_id.is_some()
                && (edge.pool_namespace.is_none() || edge.pool_namespace == state.pool_namespace)
        } else {
            edge.pool_id.is_none() && edge.pool_namespace.is_none()
        };
        if !scope_ok {
            return Err(format!(
                "source state differs from SQL physical pool scope on edge {id}"
            ));
        }

        let is_known_asset_pool = fam_scope
            .is_some_and(|fs| fs.scopes.known_asset_scoped_pools.contains(&edge.pool_address))
            || scopes
                .aggregate
                .known_asset_scoped_pools
                .contains(&edge.pool_address);
        if edge.pool_id.is_none() && is_known_asset_pool {
            let mut seen = HashSet::new();
            let pair_assets: Vec<Address> = [edge.token_in, edge.token_out]
                .into_iter()
                .filter(|a| *a != Address::ZERO && seen.insert(*a))
                .collect();
            if !pair_assets.is_empty() {
                sql_pool_activity.insert(
                    id.clone(),
                    PoolActivityRule {
                        on: vec![ActivityKind::AssetScopedPool],
                        assets: pair_assets,
                    },
                );
                continue;
            }
        }
        let mut on = Vec::with_capacity(state.on.len());
        for k in &state.on {
            on.push(ActivityKind::parse_str(k)?);
        }
        sql_pool_activity.insert(
            id.clone(),
            PoolActivityRule {
                on,
                assets: vec![edge.token_in, edge.token_out],
            },
        );
    }

    Ok(SqlRuntimeRefreshBindings {
        sql_pool_activity,
        final_extra_pool_touches: merged_extra,
    })
}

/// Exact port of `buildVerifiedCallTargetIndex` (`backrun-victim-runtime.ts:L730`).
pub fn build_verified_call_target_index(
    edges: &[SqlPriceEdge],
    touch_bindings: Option<&EdgeTouchBindingsTable>,
    catalog: &SelectorFamilyCatalog,
    scopes: &ProductionTouchedScopes,
    admit_candidate_selectors: bool,
) -> Result<BTreeMap<Address, Vec<String>>, String> {
    let mut by_addr: BTreeMap<Address, BTreeSet<String>> = BTreeMap::new();
    let quarantined = touch_bindings.map(|tb| &tb.quarantined_edge_keys);

    let mut add = |addr: Address, id: &str| {
        if addr == WETH_ADDRESS
            || is_precompile_or_zero_address(addr)
            || quarantined.is_some_and(|q| q.contains(id))
        {
            return;
        }
        by_addr.entry(addr).or_default().insert(id.to_string());
    };

    let active_edge_ids =
        collect_active_sql_touch_edge_ids(edges, catalog, admit_candidate_selectors);
    let refresh = build_sql_runtime_refresh_bindings(
        edges,
        None,
        catalog,
        scopes,
        None,
        admit_candidate_selectors,
    )?;

    for edge in edges {
        let id = &edge.candidate_instance_key;
        if !active_edge_ids.contains(id) {
            continue;
        }
        if let Some(rule) = refresh.sql_pool_activity.get(id) {
            if edge.pool_id.is_none()
                && rule.on.contains(&ActivityKind::Oracle)
                && rule.on.contains(&ActivityKind::CallTarget)
            {
                add(edge.pool_address, id);
            }
        }
    }

    if let Some(tb) = touch_bindings {
        for (id, touches) in &tb.sql_extra_pool_touches {
            if !active_edge_ids.contains(id) {
                continue;
            }
            for t in touches {
                if t.pool_id.is_some() {
                    continue;
                }
                if let Some(act) = &t.activity {
                    if act.on.contains(&ActivityKind::CallTarget)
                        && (act.on.contains(&ActivityKind::Oracle)
                            || act.on.iter().all(|k| *k == ActivityKind::CallTarget))
                    {
                        add(t.pool_address, id);
                    }
                }
            }
        }
    }

    Ok(by_addr
        .into_iter()
        .map(|(addr, ids)| (addr, ids.into_iter().collect()))
        .collect())
}

/// Exact port of `selectorSourceGraphNomination` + credit graph nomination
/// (`selector-source-graph.ts:L48` + `sql-startup-price-input.ts:L136-197`).
struct NominatedEdgeGraph {
    token_in: Address,
    token_out: Address,
    has_legacy_execution_assets: bool,
    slot_kind: String,
    protocol_action: Option<String>,
    state_resource_key: String,
}

fn nominate_edge_graph(edge: &SqlPriceEdge, def: &SelectorFamilyDef) -> Result<NominatedEdgeGraph, String> {
    let nom = def
        .graph_nomination
        .as_ref()
        .ok_or_else(|| format!("selector {} lacks graph nomination metadata", def.selector))?;

    if def.domain == FamilyDomain::Credit {
        if edge.token_in_id.is_some() || edge.token_out_id.is_some() {
            return Err("credit SQL nomination does not support token-id settlement".into());
        }
        if !nom.credit_has_state_binding
            || edge.pool_address == Address::ZERO
            || edge.token_in == edge.token_out
        {
            return Err("credit SQL nomination failed physical scope checks".into());
        }
        match &nom.credit_pool_namespace {
            None => {
                if edge.pool_id.is_some() || edge.pool_namespace.is_some() {
                    return Err("credit SQL nomination poolId/namespace mismatch".into());
                }
            }
            Some(ns) => {
                let valid_pid = edge
                    .pool_id
                    .as_deref()
                    .is_some_and(|p| is_hex_word64(p, false) && p != format!("0x{}", "0".repeat(64)));
                if !valid_pid
                    || edge
                        .pool_namespace
                        .as_deref()
                        .is_some_and(|pns| pns != ns.as_str())
                {
                    return Err("credit SQL nomination poolId/namespace invalid".into());
                }
            }
        }
        let state_resource_key = selector_execution_resource_key(
            edge.chain_id,
            &format_addr_lower(edge.pool_address),
            nom.credit_pool_namespace
                .as_ref()
                .and(edge.pool_id.as_deref()),
            nom.credit_pool_namespace.as_deref(),
        )?;
        return Ok(NominatedEdgeGraph {
            token_in: edge.token_in,
            token_out: edge.token_out,
            has_legacy_execution_assets: false,
            slot_kind: "lend".to_string(),
            protocol_action: None,
            state_resource_key,
        });
    }

    let state = def
        .direct_state
        .as_ref()
        .ok_or_else(|| format!("selector {} lacks directState", def.selector))?;
    if edge.chain_id != 1
        || edge.selector != def.selector
        || edge.token_in_id.is_some()
        || edge.token_out_id.is_some()
        || (if state.pool_id.is_some() {
            edge.pool_id.is_none()
                || (edge.pool_namespace.is_some() && edge.pool_namespace != state.pool_namespace)
        } else {
            edge.pool_id.is_some() || edge.pool_namespace.is_some()
        })
    {
        return Err("source graph physical pool scope differs".into());
    }

    let map_asset = |addr: Address| -> Result<Address, String> {
        if addr == Address::ZERO || addr == NATIVE_ETH_SENTINEL {
            if !nom.allows_native_assets {
                return Err("zero token address requires declared native execution support".into());
            }
            // C15.0: Unify native ETH (0x0000...0000 / 0xeee...eee) ≡ WETH at the single root
            // topology boundary for ALL native-capable families. Every downstream engine layer
            // sees ONE unified WETH vertex and all ETH <-> WETH self-loops automatically collapse
            // and drop below (`token_in == token_out`), while physical `wire_token_in`/`out` stay
            // on `ReadyEdgeMeta` for the sole EVM leg compiler boundary.
            Ok(WETH_ADDRESS)
        } else {
            Ok(addr)
        }
    };
    let token_in = map_asset(edge.token_in)?;
    let token_out = map_asset(edge.token_out)?;
    if token_in == token_out {
        return Err("source graph asset boundary collapses the direction".into());
    }

    let state_resource_key = selector_execution_resource_key(
        edge.chain_id,
        &format_addr_lower(edge.pool_address),
        if state.pool_id.is_some() {
            edge.pool_id.as_deref()
        } else {
            None
        },
        if state.pool_id.is_some() {
            state.pool_namespace.as_deref()
        } else {
            None
        },
    )?;

    Ok(NominatedEdgeGraph {
        token_in,
        token_out,
        has_legacy_execution_assets: nom.has_legacy_execution_assets,
        slot_kind: nom.slot_kind.clone(),
        protocol_action: nom.protocol_action.clone(),
        state_resource_key,
    })
}

/// Exact port of `refineMultiCoinLpConflictRecords` (`backrun-overlay-graph.ts:L468-572`).
///
/// Uses `IndexMap` / `IndexSet` to match JS `Map`/`Set` insertion-order iteration deterministically.
pub fn refine_multi_coin_lp_conflict_records(records: &mut [ReadyEdgeMeta]) {
    let mut by_pool: IndexMap<String, Vec<usize>> = IndexMap::new();
    for (idx, r) in records.iter().enumerate() {
        if !r.conversion || r.leaves_standing_position {
            continue;
        }
        by_pool
            .entry(r.state_resource_key.clone())
            .or_default()
            .push(idx);
    }

    let mut overrides: HashMap<usize, (String, Vec<String>)> = HashMap::new();
    for (pool_key, pool_indices) in &by_pool {
        if pool_indices.len() < 2 {
            continue;
        }
        let mut by_adapter: IndexMap<&str, Vec<usize>> = IndexMap::new();
        for &idx in pool_indices {
            by_adapter
                .entry(records[idx].adapter_id.as_str())
                .or_default()
                .push(idx);
        }
        if by_adapter.len() < 2 {
            continue;
        }
        let mut pure_mint_by_lp: IndexMap<Address, IndexSet<&str>> = IndexMap::new();
        let mut pure_burn_by_lp: IndexMap<Address, IndexSet<&str>> = IndexMap::new();
        for (&aid, a_indices) in &by_adapter {
            let first_out = records[a_indices[0]].token_out;
            if a_indices
                .iter()
                .all(|&i| records[i].token_out == first_out && records[i].token_in != first_out)
            {
                pure_mint_by_lp.entry(first_out).or_default().insert(aid);
            }
            let first_in = records[a_indices[0]].token_in;
            if a_indices
                .iter()
                .all(|&i| records[i].token_in == first_in && records[i].token_out != first_in)
            {
                pure_burn_by_lp.entry(first_in).or_default().insert(aid);
            }
        }

        let mut chosen: Option<(HashSet<&str>, HashSet<&str>)> = None;
        for (&lp, m_set) in &pure_mint_by_lp {
            let Some(b_set) = pure_burn_by_lp.get(&lp) else {
                continue;
            };
            let disjoint_mint: HashSet<&str> = m_set
                .iter()
                .copied()
                .filter(|a| !b_set.contains(a))
                .collect();
            let disjoint_burn: HashSet<&str> = b_set
                .iter()
                .copied()
                .filter(|a| !m_set.contains(a))
                .collect();
            if disjoint_mint.is_empty() || disjoint_burn.is_empty() {
                continue;
            }
            let mut underlying: HashSet<Address> = HashSet::new();
            for &idx in pool_indices {
                let r = &records[idx];
                if disjoint_mint.contains(r.adapter_id.as_str()) {
                    underlying.insert(r.token_in);
                }
                if disjoint_burn.contains(r.adapter_id.as_str()) {
                    underlying.insert(r.token_out);
                }
            }
            underlying.remove(&lp);
            if underlying.len() >= 2 {
                chosen = Some((disjoint_mint, disjoint_burn));
                break;
            }
        }
        let Some((mint_adapters, burn_adapters)) = chosen else {
            continue;
        };

        let mint_pool_key = format!("{pool_key}#lp-mint");
        let burn_pool_key = format!("{pool_key}#lp-burn");
        for &idx in pool_indices {
            let r = &records[idx];
            let aid = r.adapter_id.as_str();
            let has_primary = r.resources.iter().any(|rk| rk == pool_key);
            if mint_adapters.contains(aid) {
                let conflict_resources: Vec<String> = if has_primary {
                    r.resources
                        .iter()
                        .map(|rk| {
                            if rk == pool_key {
                                mint_pool_key.clone()
                            } else {
                                rk.clone()
                            }
                        })
                        .collect()
                } else {
                    r.resources.iter().map(|rk| format!("{rk}#lp-mint")).collect()
                };
                let conflict_key = if conflict_resources.len() == 1 {
                    conflict_resources[0].clone()
                } else {
                    format!("{}#lp-mint", r.instance_key)
                };
                overrides.insert(idx, (conflict_key, conflict_resources));
            } else if burn_adapters.contains(aid) {
                let conflict_resources: Vec<String> = if has_primary {
                    r.resources
                        .iter()
                        .map(|rk| {
                            if rk == pool_key {
                                burn_pool_key.clone()
                            } else {
                                rk.clone()
                            }
                        })
                        .collect()
                } else {
                    r.resources.iter().map(|rk| format!("{rk}#lp-burn")).collect()
                };
                let conflict_key = if conflict_resources.len() == 1 {
                    conflict_resources[0].clone()
                } else {
                    format!("{}#lp-burn", r.instance_key)
                };
                overrides.insert(idx, (conflict_key, conflict_resources));
            } else {
                let conflict_resources: Vec<String> = if has_primary {
                    let mut v = Vec::with_capacity(r.resources.len() + 1);
                    for rk in &r.resources {
                        if rk == pool_key {
                            v.push(mint_pool_key.clone());
                            v.push(burn_pool_key.clone());
                        } else {
                            v.push(rk.clone());
                        }
                    }
                    v
                } else {
                    let mut v = Vec::with_capacity(r.resources.len() * 2);
                    for rk in &r.resources {
                        v.push(format!("{rk}#lp-mint"));
                        v.push(format!("{rk}#lp-burn"));
                    }
                    v
                };
                overrides.insert(idx, (r.instance_key.clone(), conflict_resources));
            }
        }
    }

    for (idx, (ck, crs)) in overrides {
        records[idx].conflict_key = ck;
        records[idx].conflict_resources = crs;
    }
}

/// Projects a verified `SealedReadyPackage` + `SelectorFamilyCatalog` + `ProductionTouchedScopes`
/// into an immutable `ReadyTopologyBundle` containing zero-copy `Arc<mev_contracts::StaticTopology>`.
pub fn build_ready_topology_bundle(
    pkg: &SealedReadyPackage,
    catalog: &SelectorFamilyCatalog,
    scopes: &ProductionTouchedScopes,
    admit_candidate_selectors: bool,
) -> Result<ReadyTopologyBundle, String> {
    let edges = &pkg.sql_tables.edges;
    let active_touch_ids =
        collect_active_sql_touch_edge_ids(edges, catalog, admit_candidate_selectors);
    let scoped_touch_bindings = pkg.edge_touch_bindings.scope_to_edges(&active_touch_ids);

    enum EdgeProjection {
        Disabled,
        NotConversion,
        Unavailable,
        Admitted(Box<ReadyEdgeMeta>),
    }

    let projected: Result<Vec<EdgeProjection>, String> = edges
        .par_iter()
        .map(|edge| {
            let id = &edge.candidate_instance_key;
            let Some(def) = catalog.get(&edge.selector) else {
                return Ok(EdgeProjection::NotConversion);
            };
            if !def.is_admitted_sql_leg(admit_candidate_selectors) {
                return Ok(if !def.activation.enabled {
                    EdgeProjection::Disabled
                } else {
                    EdgeProjection::NotConversion
                });
            }

            let Ok(nominated) = nominate_edge_graph(edge, def) else {
                return Ok(EdgeProjection::Unavailable);
            };

            let is_quarantined = scoped_touch_bindings.quarantined_edge_keys.contains(id);
            let is_standby = if is_quarantined {
                if is_state_stream_standby_eligible_edge(edge, catalog, admit_candidate_selectors) {
                    true
                } else {
                    return Ok(EdgeProjection::Unavailable);
                }
            } else {
                false
            };

            if def.domain != FamilyDomain::Credit
                && !scoped_touch_bindings.seen_edge_keys.contains(id)
            {
                return Err(format!(
                    "admitted SQL direction missing verified touch binding: {id}"
                ));
            }

            let is_stateless_router = scopes.aggregate.settlement_balance_only(edge.pool_address)
                && !scopes
                    .aggregate
                    .known_scoped_singletons
                    .contains(&edge.pool_address);
            let extra_res = scoped_touch_bindings.sql_extra_resource_keys.get(id);
            let filtered_extra: Vec<String> = extra_res
                .map(|list| {
                    list.iter()
                        .filter(|k| *k != &nominated.state_resource_key)
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            let resources = if !filtered_extra.is_empty() {
                let combined = if is_stateless_router {
                    filtered_extra
                } else {
                    let mut v = Vec::with_capacity(1 + filtered_extra.len());
                    v.push(nominated.state_resource_key.clone());
                    v.extend(filtered_extra);
                    v
                };
                normalize_state_resource_keys(&combined)?
            } else {
                vec![nominated.state_resource_key.clone()]
            };
            let instance_key = state_resource_set_identity(&resources)?;
            let (edge_kind, leaves_standing_position) =
                derive_edge_taxonomy(&nominated.slot_kind, nominated.protocol_action.as_deref());
            let conversion =
                is_block_scan_conversion_edge(&nominated.slot_kind, leaves_standing_position);

            Ok(EdgeProjection::Admitted(Box::new(ReadyEdgeMeta {
                edge_id: id.clone(),
                selector: edge.selector.clone(),
                adapter_id: def.action_adapter_id.clone(),
                pool_address: edge.pool_address,
                pool_id: edge.pool_id.clone(),
                pool_namespace: edge.pool_namespace.clone(),
                token_in: nominated.token_in,
                token_out: nominated.token_out,
                wire_token_in: edge.token_in,
                wire_token_out: edge.token_out,
                has_legacy_execution_assets: nominated.has_legacy_execution_assets,
                slot_kind: nominated.slot_kind,
                protocol_action: nominated.protocol_action,
                edge_kind: edge_kind.to_string(),
                leaves_standing_position,
                conversion,
                state_resource_key: nominated.state_resource_key,
                conflict_key: instance_key.clone(),
                conflict_resources: resources.clone(),
                resources,
                instance_key,
                is_standby,
                hook_data: edge.hook_data.clone(),
                observed_params: edge.observed_params.clone(),
            })))
        })
        .collect();

    let mut edge_meta: Vec<ReadyEdgeMeta> = Vec::with_capacity(edges.len());
    let mut standby_edge_keys = BTreeSet::new();
    let mut disabled_edge_count = 0usize;
    let mut not_conversion_edge_count = 0usize;
    let mut unavailable_enabled_count = 0usize;
    let mut retained_standby_count = 0usize;

    for item in projected? {
        match item {
            EdgeProjection::Disabled => disabled_edge_count += 1,
            EdgeProjection::NotConversion => not_conversion_edge_count += 1,
            EdgeProjection::Unavailable => unavailable_enabled_count += 1,
            EdgeProjection::Admitted(meta) => {
                if meta.is_standby {
                    unavailable_enabled_count += 1;
                    retained_standby_count += 1;
                    standby_edge_keys.insert(meta.edge_id.clone());
                }
                edge_meta.push(*meta);
            }
        }
    }

    if edge_meta.is_empty() {
        return Err("SQL swap table has no enabled conversion direction".into());
    }

    // Refine multi-coin LP conflictResources (`#lp-mint` / `#lp-burn`) identically to BackrunOverlayGraph.
    refine_multi_coin_lp_conflict_records(&mut edge_meta);

    let runtime_input_edge_sha256: B256 =
        format!("0x{}", pkg.sql_tables.manifest.edge_sha256)
            .parse()
            .map_err(|e| format!("invalid runtime_input_edge_sha256: {e}"))?;

    let static_edges: Vec<StaticEdgeRecord> = edge_meta
        .iter()
        .map(|m| StaticEdgeRecord {
            edge_id: m.edge_id.clone(),
            pool_address: m.pool_address,
            instance_key: m.instance_key.clone(),
            token_in: m.token_in,
            token_out: m.token_out,
            state_resource_key: m.state_resource_key.clone(),
            conflict_resources: m.conflict_resources.clone(),
            is_standby: m.is_standby,
            is_protocol: m.edge_kind == "protocol",
            conversion: m.conversion,
            leaves_standing_position: m.leaves_standing_position,
            slot_kind: m.slot_kind.clone(),
            protocol_action: m.protocol_action.clone(),
            edge_kind: m.edge_kind.clone(),
        })
        .collect();

    let mut pool_id_by_edge_id: BTreeMap<String, String> = BTreeMap::new();
    for m in &edge_meta {
        if let Some(ref pid) = m.pool_id {
            let trimmed = pid.trim();
            if !trimmed.is_empty() {
                pool_id_by_edge_id.insert(m.edge_id.clone(), trimmed.to_ascii_lowercase());
            }
        }
    }

    let static_topology = StaticTopology::build_with_pool_ids(
        1,
        pkg.release.source_bundle_sha256.clone(),
        runtime_input_edge_sha256,
        static_edges,
        pool_id_by_edge_id,
    );

    let standby_edges_by_pool = build_state_stream_standby_edges_by_pool(
        edges,
        &standby_edge_keys,
        catalog,
        admit_candidate_selectors,
    );
    let verified_call_targets = build_verified_call_target_index(
        edges,
        Some(&scoped_touch_bindings),
        catalog,
        scopes,
        admit_candidate_selectors,
    )?;

    let funding_token_set: BTreeSet<Address> = pkg
        .sql_tables
        .funding_assets
        .iter()
        .map(|f| f.asset)
        .collect();
    let funding_tokens: Vec<Address> = funding_token_set.into_iter().collect();

    Ok(ReadyTopologyBundle {
        release_sha256: pkg.release_sha256.clone(),
        l1_family_fingerprint: pkg.release.source_bundle_sha256.clone(),
        runtime_input_edge_sha256,
        ready24_input_sha256: pkg.release.ready24.input_sha256.clone(),
        continuation_identity: pkg.release.continuation_identity.clone(),
        total_sql_edges: edges.len(),
        disabled_edge_count,
        not_conversion_edge_count,
        unavailable_enabled_count,
        retained_standby_count,
        static_topology,
        edge_meta,
        standby_edge_keys,
        standby_edges_by_pool,
        verified_call_targets,
        funding_tokens,
        funding_assets: pkg.sql_tables.funding_assets.clone(),
        program_bindings: pkg.program_bindings.clone(),
        activation: pkg.activation.clone(),
        scoped_touch_bindings,
        claim_instances: pkg.sql_tables.claim_instances.clone(),
        claim_bindings: pkg.claim_bindings.clone(),
        claim_touch_bindings: pkg.claim_touch_bindings.clone(),
    })
}

/// Logical pool touch coordinate (`SqlPriceLogicalTouch` / `SqlPricePoolTouch`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SqlPricePoolTouch {
    pub pool_address: Address,
    pub pool_id: Option<String>,
    pub pool_namespace: Option<String>,
}

/// Exact port of `SqlEdgePoolIndex` (`sql-edge-price-index.ts:L130`).
#[derive(Debug, Clone)]
pub struct SqlEdgePoolIndex {
    pools: HashMap<(Address, Option<String>), HashSet<Option<String>>>,
    logical_ids: HashMap<Address, BTreeSet<String>>,
    legs_by_exact: HashMap<(Address, Option<String>, Option<String>), Vec<String>>,
    legs_by_pool_id: HashMap<(Address, String), Vec<String>>,
    legs_by_single_addr: HashMap<Address, Vec<String>>,
    pub count: usize,
    pub qualified_pool_count: usize,
}

impl SqlEdgePoolIndex {
    pub fn build(edges: &[SqlPriceEdge]) -> Result<Self, String> {
        let mut seen = HashSet::with_capacity(edges.len());
        let mut pools: HashMap<(Address, Option<String>), HashSet<Option<String>>> = HashMap::new();
        let mut logical_ids: HashMap<Address, BTreeSet<String>> = HashMap::new();
        let mut legs_by_exact: HashMap<(Address, Option<String>, Option<String>), Vec<String>> =
            HashMap::new();
        let mut legs_by_pool_id: HashMap<(Address, String), Vec<String>> = HashMap::new();
        let mut legs_by_single_addr: HashMap<Address, Vec<String>> = HashMap::new();
        let mut qualified = 0usize;

        for e in edges {
            if e.chain_id != 1
                || e.pool_address == Address::ZERO
                || (e.pool_id.is_none() && e.pool_namespace.is_some())
            {
                return Err("invalid indexed SQL pool scope".into());
            }
            if !seen.insert(e.candidate_instance_key.as_str()) {
                return Err(format!("duplicate indexed SQL leg: {}", e.candidate_instance_key));
            }
            let group = pools
                .entry((e.pool_address, e.pool_id.clone()))
                .or_default();
            if let Some(pid) = &e.pool_id {
                logical_ids
                    .entry(e.pool_address)
                    .or_default()
                    .insert(pid.clone());
                legs_by_pool_id
                    .entry((e.pool_address, pid.clone()))
                    .or_default()
                    .push(e.candidate_instance_key.clone());
            } else if e.pool_namespace.is_none() {
                legs_by_single_addr
                    .entry(e.pool_address)
                    .or_default()
                    .push(e.candidate_instance_key.clone());
            }
            if group.insert(e.pool_namespace.clone()) {
                qualified += 1;
            }
            legs_by_exact
                .entry((e.pool_address, e.pool_id.clone(), e.pool_namespace.clone()))
                .or_default()
                .push(e.candidate_instance_key.clone());
        }

        Ok(Self {
            pools,
            logical_ids,
            legs_by_exact,
            legs_by_pool_id,
            legs_by_single_addr,
            count: seen.len(),
            qualified_pool_count: qualified,
        })
    }

    pub fn pool_count(&self) -> usize {
        self.pools.len()
    }

    /// Exact port of `poolTouchesForActivity` (`sql-edge-price-index.ts:L167`).
    pub fn pool_touches_for_activity(
        &self,
        touched_addresses: &HashSet<Address>,
        logical_touches: &[SqlPricePoolTouch],
        complete_managers: &HashSet<Address>,
    ) -> (Vec<SqlPricePoolTouch>, Vec<Address>) {
        let mut touches = Vec::new();
        let mut unresolved = BTreeSet::new();
        let mut seen = HashSet::new();

        for &addr in touched_addresses {
            if self.pools.contains_key(&(addr, None)) {
                let touch = SqlPricePoolTouch {
                    pool_address: addr,
                    pool_id: None,
                    pool_namespace: None,
                };
                if seen.insert(touch.clone()) {
                    touches.push(touch);
                }
            }
            if self.logical_ids.contains_key(&addr) && !complete_managers.contains(&addr) {
                unresolved.insert(addr);
            }
        }
        for t in logical_touches {
            let Some(pid) = &t.pool_id else {
                continue;
            };
            let Some(group) = self.pools.get(&(t.pool_address, Some(pid.clone()))) else {
                continue;
            };
            if let Some(ns) = &t.pool_namespace {
                if !group.contains(&Some(ns.clone())) {
                    continue;
                }
            }
            if seen.insert(t.clone()) {
                touches.push(t.clone());
            }
        }
        (touches, unresolved.into_iter().collect())
    }

    /// Exact port of `logicalTouchesForManagers` (`sql-edge-price-index.ts:L193`).
    pub fn logical_touches_for_managers(&self, managers: &[Address]) -> Vec<SqlPricePoolTouch> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for &mgr in managers {
            if !seen.insert(mgr) {
                continue;
            }
            if let Some(ids) = self.logical_ids.get(&mgr) {
                for pid in ids {
                    out.push(SqlPricePoolTouch {
                        pool_address: mgr,
                        pool_id: Some(pid.clone()),
                        pool_namespace: None,
                    });
                }
            }
        }
        out
    }

    /// Exact port of `legsForTouched` (`sql-edge-price-index.ts:L207`).
    pub fn legs_for_touched(&self, pools: &[SqlPricePoolTouch]) -> BTreeSet<String> {
        let mut out = BTreeSet::new();
        for p in pools {
            match (&p.pool_id, &p.pool_namespace) {
                (None, None) => {
                    if let Some(legs) = self.legs_by_single_addr.get(&p.pool_address) {
                        for l in legs {
                            out.insert(l.clone());
                        }
                    }
                }
                (Some(pid), None) => {
                    if let Some(legs) = self.legs_by_pool_id.get(&(p.pool_address, pid.clone())) {
                        for l in legs {
                            out.insert(l.clone());
                        }
                    }
                }
                (Some(pid), Some(ns)) => {
                    if let Some(legs) =
                        self.legs_by_exact
                            .get(&(p.pool_address, Some(pid.clone()), Some(ns.clone())))
                    {
                        for l in legs {
                            out.insert(l.clone());
                        }
                    }
                }
                (None, Some(_)) => {}
            }
        }
        out
    }
}
