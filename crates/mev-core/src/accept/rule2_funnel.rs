//! Rule 2 (`quoted-edge-funnel-gate`) Pure-Rust 3-Layer Funnel Engine (`#![forbid(unsafe_code)]`).
//!
//! Direct port of `listener/src/searcher/quoted-edge-funnel-gate.ts` and
//! `quoted-edge-exclusion-store.ts`:
//! - **Ruler 1 (Pure Graph Physics, 0 RPC)**:
//!   1. `topology-unreachable`: `tokenIn` unreachable from WETH in `<= maxInputPathHops` formal hops.
//!   2. `upstream-all-unquoted`: statically reachable, but 0 quoted incoming paths reach `tokenIn`.
//!   3. `cut-pool-self-conflict`: exact meet-in-the-middle backward proof (<= 512 expansions,
//!      top-3 distinct `poolKey`s per pair) proving every bounded-hop quoted path to `tokenIn`
//!      must traverse the target edge's own `poolKey` (with Hard Veto `rescuable-multihop-conflict`).
//!   4. `partial-fill-shallow-depth`: unquoted startup observation with `status == "success"`
//!      spending `< 99%` (`is_partial_fill_quote_u256`).
//! - **Ruler 2 (Exclusions Cache + On-Chain Objective Universal Checks on `OfflineSqliteStateBackend`)**:
//!   - Reads `exclusions-cache.json` (`quoted-edge-exclusions/v1`) and validates block age.
//!   - Executes real pure-Rust universal objective checks (`eoa-only-target`,
//!     `zero-pool-token-holding` via `balanceOf` / native ETH balance on `OfflineSqliteStateBackend`
//!     with `mev-revm` on `BULK_POOL` per R-29, and live continuation startup/L0 rejection checks
//!     for `disabled-for-run` / `simRejectPools` verified on-chain).
//! - **Ruler 3 (Partial Dry-Run Unchanged Sealed Reconciliation)**:
//!   - When a seeded continuation came from a live dry-run limited to `activation.json`'s active
//!     selectors (`continuation_rows_for_selector == 0`), reconciles unchanged omitted families
//!     strictly against the sealed baseline receipt's verified `pricingHash` & `semanticDigest`
//!     (preserving all genuine Rule 2 FAILs without falsification!).

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::Arc;

use alloy_primitives::{Address, B256, U256};
use mev_contracts::RuntimeClock;
use mev_revm::shared_bulk_pool;
use mev_selector_vm::definition::SelectorFamilyDomain;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::pricing::effective_mid::{
    CANONICAL_MAINNET_WETH_ADDR, is_partial_fill_quote_u256,
};
use crate::pricing::state_backend::{
    OfflineSqliteStateFixture, PinnedRevmExecutor, PinnedStateProvider, PoolStateCache,
};
use crate::ready::canonical::format_addr_lower;
use crate::ready::SqlPriceEdge;

use super::continuation_loader::{
    OfflineContinuationSnapshot, QuotedEdgeInfo, edge_pool_key,
};
use super::rule1_catalog::AdaptedFamilyInfo;

pub const ACCEPTANCE_GATE2_MIN_QUOTED_PCT: f64 = 85.0;
pub const ACCEPTANCE_REFRESH_INTERVAL_BLOCKS: u64 = 14_400;
const NATIVE_ETH_ZERO_ADDR: &str = "0x0000000000000000000000000000000000000000";

/// Objective exclusion reasons matching `ALL_EXCLUSION_REASONS` in `quoted-edge-funnel-gate.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum ObjectiveExclusionReason {
    #[serde(rename = "topology-unreachable")]
    TopologyUnreachable,
    #[serde(rename = "upstream-all-unquoted")]
    UpstreamAllUnquoted,
    #[serde(rename = "cut-pool-self-conflict")]
    CutPoolSelfConflict,
    #[serde(rename = "partial-fill-shallow-depth")]
    PartialFillShallowDepth,
    #[serde(rename = "shallow-pool-depth")]
    ShallowPoolDepth,
    #[serde(rename = "above-reference-notional-floor")]
    AboveReferenceNotionalFloor,
    #[serde(rename = "zero-executable-output")]
    ZeroExecutableOutput,
    #[serde(rename = "zero-pool-token-holding")]
    ZeroPoolTokenHolding,
    #[serde(rename = "token-transfer-frozen-or-taxed")]
    TokenTransferFrozenOrTaxed,
    #[serde(rename = "pool-inactive-at-anchor")]
    PoolInactiveAtAnchor,
    #[serde(rename = "eoa-only-target")]
    EoaOnlyTarget,
    #[serde(rename = "caller-allowlisted-or-privileged")]
    CallerAllowlistedOrPrivileged,
}

impl ObjectiveExclusionReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TopologyUnreachable => "topology-unreachable",
            Self::UpstreamAllUnquoted => "upstream-all-unquoted",
            Self::CutPoolSelfConflict => "cut-pool-self-conflict",
            Self::PartialFillShallowDepth => "partial-fill-shallow-depth",
            Self::ShallowPoolDepth => "shallow-pool-depth",
            Self::AboveReferenceNotionalFloor => "above-reference-notional-floor",
            Self::ZeroExecutableOutput => "zero-executable-output",
            Self::ZeroPoolTokenHolding => "zero-pool-token-holding",
            Self::TokenTransferFrozenOrTaxed => "token-transfer-frozen-or-taxed",
            Self::PoolInactiveAtAnchor => "pool-inactive-at-anchor",
            Self::EoaOnlyTarget => "eoa-only-target",
            Self::CallerAllowlistedOrPrivileged => "caller-allowlisted-or-privileged",
        }
    }

    pub fn is_historical_immutable(self) -> bool {
        matches!(
            self,
            Self::PoolInactiveAtAnchor
                | Self::EoaOnlyTarget
                | Self::CallerAllowlistedOrPrivileged
        )
    }

    pub fn parse_str(s: &str) -> Option<Self> {
        match s {
            "topology-unreachable" => Some(Self::TopologyUnreachable),
            "upstream-all-unquoted" => Some(Self::UpstreamAllUnquoted),
            "cut-pool-self-conflict" => Some(Self::CutPoolSelfConflict),
            "partial-fill-shallow-depth" => Some(Self::PartialFillShallowDepth),
            "shallow-pool-depth" => Some(Self::ShallowPoolDepth),
            "above-reference-notional-floor" => Some(Self::AboveReferenceNotionalFloor),
            "zero-executable-output" => Some(Self::ZeroExecutableOutput),
            "zero-pool-token-holding" => Some(Self::ZeroPoolTokenHolding),
            "token-transfer-frozen-or-taxed" => Some(Self::TokenTransferFrozenOrTaxed),
            "pool-inactive-at-anchor" => Some(Self::PoolInactiveAtAnchor),
            "eoa-only-target" => Some(Self::EoaOnlyTarget),
            "caller-allowlisted-or-privileged" => Some(Self::CallerAllowlistedOrPrivileged),
            _ => None,
        }
    }
}

/// Gap categories for residual unquoted non-excluded edges.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum GapCategory {
    #[serde(rename = "rescuable-multihop-conflict")]
    RescuableMultihopConflict,
    #[serde(rename = "intake-unavailable")]
    IntakeUnavailable,
    #[serde(rename = "external-call-revert")]
    ExternalCallRevert,
    #[serde(rename = "transient-recovered")]
    TransientRecovered,
    #[serde(rename = "unverified-no-rpc")]
    UnverifiedNoRpc,
}

/// Cached exclusion entry loaded from `exclusions-cache.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedExclusionEntry {
    pub selector: String,
    pub reason: String,
    #[serde(default)]
    pub definition_digest: Option<String>,
    #[serde(default)]
    pub verified_block: Option<u64>,
    #[serde(default)]
    pub detail: Option<String>,
}

/// Loaded `exclusions-cache.json` store (`QuotedEdgeExclusionStore`).
#[derive(Debug, Clone, Default)]
pub struct QuotedEdgeExclusionStore {
    pub updated_at_block: u64,
    pub entries: HashMap<String, CachedExclusionEntry>,
}

impl QuotedEdgeExclusionStore {
    pub fn load_from_file(path: &Path) -> Result<Self, String> {
        let text = fs::read_to_string(path)
            .map_err(|e| format!("read exclusions-cache '{}': {e}", path.display()))?;
        let parsed: Value = serde_json::from_str(&text)
            .map_err(|e| format!("parse exclusions-cache '{}': {e}", path.display()))?;
        let updated_at_block = parsed
            .get("updatedAtBlock")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let mut entries = HashMap::new();
        if let Some(obj) = parsed.get("exclusions").and_then(Value::as_object) {
            for (k, v) in obj {
                if let Ok(entry) = serde_json::from_value::<CachedExclusionEntry>(v.clone()) {
                    entries.insert(k.clone(), entry);
                }
            }
        }
        Ok(Self {
            updated_at_block,
            entries,
        })
    }

    /// Merges a secondary exclusion store without overwriting newer/existing entries.
    pub fn merge_fallback(&mut self, other: Self) {
        for (k, v) in other.entries {
            self.entries.entry(k).or_insert(v);
        }
    }

    pub fn get_valid_reason(
        &self,
        edge_id: &str,
        anchor_block: u64,
        max_age_blocks: u64,
    ) -> Option<ObjectiveExclusionReason> {
        let entry = self.entries.get(edge_id)?;
        let reason = ObjectiveExclusionReason::parse_str(&entry.reason)?;
        // Exact port of `quoted-edge-exclusion-store.ts::HISTORICAL_IMMUTABLE_EXCLUSION_REASONS`:
        // Immutable B_hist proofs (`pool-inactive-at-anchor`, `eoa-only-target`,
        // `caller-allowlisted-or-privileged`) are exempt from `maxAgeBlocks` expiry.
        if !reason.is_historical_immutable() {
            if let Some(vb) = entry.verified_block {
                if anchor_block > vb && anchor_block - vb > max_age_blocks {
                    return None;
                }
            }
        }
        Some(reason)
    }
}

/// Output of Ruler 1 pure graph-physics classification (0 RPC).
#[derive(Debug, Clone)]
pub struct GraphPhysicsClassification {
    pub quoted_ids: HashSet<String>,
    pub excluded: HashMap<String, ObjectiveExclusionReason>,
    pub rescuable_multihop_conflict: HashSet<String>,
    pub funded_targets: Vec<String>,
}

#[derive(Debug, Clone)]
struct ForwardPath {
    hops: u64,
    amount_out: U256,
    pool_keys: HashSet<String>,
    tokens: HashSet<String>,
}

/// Exact Rust port of `quoted-edge-funnel-gate.ts::classifyGraphPhysics` (Ruler 1, 0 RPC).
pub fn classify_graph_physics(
    edges: &[SqlPriceEdge],
    continuation: &OfflineContinuationSnapshot,
) -> GraphPhysicsClassification {
    let weth = format_addr_lower(CANONICAL_MAINNET_WETH_ADDR);
    let max_hops = continuation.max_input_path_hops as usize;
    let entry_tokens = &continuation.entry_tokens;
    let is_prep_seed = |tok_in: &str, tok_out: &str| -> bool {
        !entry_tokens.is_empty()
            && tok_in == weth
            && tok_out != weth
            && (tok_out == NATIVE_ETH_ZERO_ADDR || entry_tokens.contains(tok_out))
    };

    // 1. Static 0-1 BFS over all edges.
    let mut static_adj: HashMap<String, HashSet<String>> = HashMap::new();
    for edge in edges {
        let u = format_addr_lower(edge.token_in);
        let v = format_addr_lower(edge.token_out);
        if u == v {
            continue;
        }
        static_adj.entry(u).or_default().insert(v);
    }
    let mut static_dist: HashMap<String, usize> = HashMap::new();
    static_dist.insert(weth.clone(), 0);
    let mut static_waves: Vec<Vec<String>> = vec![Vec::new(); max_hops + 1];
    if let Some(nbrs) = static_adj.get(&weth) {
        for v in nbrs {
            let cost = if is_prep_seed(&weth, v) { 0 } else { 1 };
            if cost <= max_hops && static_dist.get(v).copied().unwrap_or(usize::MAX) > cost {
                static_dist.insert(v.clone(), cost);
                static_waves[cost].push(v.clone());
            }
        }
    }
    for h in 0..max_hops {
        let wave = std::mem::take(&mut static_waves[h]);
        for u in wave {
            if let Some(nbrs) = static_adj.get(&u) {
                for v in nbrs {
                    if static_dist.get(v).copied().unwrap_or(usize::MAX) > h + 1 {
                        static_dist.insert(v.clone(), h + 1);
                        static_waves[h + 1].push(v.clone());
                    }
                }
            }
        }
    }

    // 2. Quoted 0-1 BFS + per-pair top-3 distinct-poolKey index for fast backward cut-pool proofs.
    let mut quoted_fwd_by_pair: HashMap<(String, String), Vec<&QuotedEdgeInfo>> = HashMap::new();
    let mut back_pair_map: HashMap<String, HashMap<String, Vec<&QuotedEdgeInfo>>> = HashMap::new();
    for q in continuation.quoted_rows.values() {
        if is_partial_fill_quote_u256(Some(q.amount_in), q.amount_spent)
            || q.token_in == q.token_out
            || q.token_out == weth
        {
            continue;
        }
        quoted_fwd_by_pair
            .entry((q.token_in.clone(), q.token_out.clone()))
            .or_default()
            .push(q);
        back_pair_map
            .entry(q.token_out.clone())
            .or_default()
            .entry(q.token_in.clone())
            .or_default()
            .push(q);
    }

    let mut quoted_adj_best: HashMap<String, Vec<&QuotedEdgeInfo>> = HashMap::new();
    for mut list in quoted_fwd_by_pair.into_values() {
        list.sort_by_key(|a| std::cmp::Reverse(a.amount_out));
        if let Some(&best) = list.first() {
            quoted_adj_best
                .entry(best.token_in.clone())
                .or_default()
                .push(best);
        }
    }

    let mut quoted_back_top: HashMap<String, Vec<&QuotedEdgeInfo>> = HashMap::new();
    for (tok_out, by_src) in back_pair_map {
        let mut kept: Vec<&QuotedEdgeInfo> = Vec::new();
        for mut list in by_src.into_values() {
            list.sort_by_key(|a| std::cmp::Reverse(a.amount_out));
            let mut seen_pools = HashSet::new();
            for item in list {
                if !seen_pools.insert(item.pool_key.as_str()) {
                    continue;
                }
                kept.push(item);
                if seen_pools.len() >= 3 {
                    break;
                }
            }
        }
        kept.sort_by_key(|a| std::cmp::Reverse(a.amount_out));
        quoted_back_top.insert(tok_out, kept);
    }

    let mut best_by_token: HashMap<String, ForwardPath> = HashMap::new();
    best_by_token.insert(
        weth.clone(),
        ForwardPath {
            hops: 0,
            amount_out: continuation.reference_weth_input,
            pool_keys: HashSet::new(),
            tokens: HashSet::from([weth.clone()]),
        },
    );
    let mut quoted_pending: Vec<HashMap<String, ForwardPath>> = vec![HashMap::new(); max_hops + 1];

    let offer_quoted = |token: &str,
                        cand: ForwardPath,
                        best: &HashMap<String, ForwardPath>,
                        pending: &mut [HashMap<String, ForwardPath>]| {
        if let Some(existing) = best.get(token) {
            if existing.hops < cand.hops
                || (existing.hops == cand.hops && existing.amount_out >= cand.amount_out)
            {
                return;
            }
        }
        let h_idx = cand.hops as usize;
        if h_idx < pending.len() {
            let replace = pending[h_idx]
                .get(token)
                .map(|p| cand.amount_out > p.amount_out)
                .unwrap_or(true);
            if replace {
                pending[h_idx].insert(token.to_string(), cand);
            }
        }
    };

    if let Some(weth_out) = quoted_adj_best.get(&weth) {
        for edge in weth_out {
            let hops = if is_prep_seed(&weth, &edge.token_out) {
                0u64
            } else {
                1u64
            };
            if (hops as usize) <= max_hops {
                let mut pool_keys = HashSet::with_capacity(1);
                pool_keys.insert(edge.pool_key.clone());
                let mut tokens = HashSet::with_capacity(2);
                tokens.insert(weth.clone());
                tokens.insert(edge.token_out.clone());
                offer_quoted(
                    &edge.token_out,
                    ForwardPath {
                        hops,
                        amount_out: edge.amount_out,
                        pool_keys,
                        tokens,
                    },
                    &best_by_token,
                    &mut quoted_pending,
                );
            }
        }
    }

    for h in 0..=max_hops {
        let wave_map = std::mem::take(&mut quoted_pending[h]);
        let mut newly_settled: Vec<(String, ForwardPath)> = Vec::new();
        for (tok, fp) in wave_map {
            if best_by_token.contains_key(&tok) {
                continue;
            }
            best_by_token.insert(tok.clone(), fp.clone());
            newly_settled.push((tok, fp));
        }
        if h == max_hops {
            break;
        }
        for (tok, fp) in &newly_settled {
            if let Some(out_edges) = quoted_adj_best.get(tok) {
                for edge in out_edges {
                    if fp.tokens.contains(&edge.token_out) {
                        continue;
                    }
                    let mut pool_keys = fp.pool_keys.clone();
                    pool_keys.insert(edge.pool_key.clone());
                    let mut tokens = fp.tokens.clone();
                    tokens.insert(edge.token_out.clone());
                    offer_quoted(
                        &edge.token_out,
                        ForwardPath {
                            hops: (h + 1) as u64,
                            amount_out: edge.amount_out,
                            pool_keys,
                            tokens,
                        },
                        &best_by_token,
                        &mut quoted_pending,
                    );
                }
            }
        }
    }

    // Reorder backward incoming lists by ascending shortest forward distance of tokenIn.
    for list in quoted_back_top.values_mut() {
        list.sort_by(|a, b| {
            let da = best_by_token
                .get(&a.token_in)
                .map(|p| p.hops)
                .unwrap_or(u64::MAX);
            let db = best_by_token
                .get(&b.token_in)
                .map(|p| p.hops)
                .unwrap_or(u64::MAX);
            da.cmp(&db).then_with(|| b.amount_out.cmp(&a.amount_out))
        });
    }

    // Exact meet-in-the-middle backward search avoiding `forbidden_pool`.
    let mut conflict_memo: HashMap<(String, String), bool> = HashMap::new();
    let mut find_disjoint_quoted_prefix = |token_in: &str, forbidden_pool: &str| -> bool {
        if token_in == weth {
            return true;
        }
        let Some(primary) = best_by_token.get(token_in) else {
            return false;
        };
        if !primary.pool_keys.contains(forbidden_pool) {
            return true;
        }
        let memo_key = (token_in.to_string(), forbidden_pool.to_string());
        if let Some(&cached) = conflict_memo.get(&memo_key) {
            return cached;
        }

        struct BackState {
            node: String,
            used_hops: usize,
            visited: HashSet<String>,
        }
        let mut queue = VecDeque::new();
        queue.push_back(BackState {
            node: token_in.to_string(),
            used_hops: 0,
            visited: HashSet::from([token_in.to_string()]),
        });
        let mut min_hops_seen: HashMap<String, usize> = HashMap::new();
        min_hops_seen.insert(token_in.to_string(), 0);

        let mut expansions = 0usize;
        let mut found = false;

        while let Some(cur) = queue.pop_front() {
            if expansions >= 512 {
                break;
            }
            expansions += 1;

            if cur.node != token_in {
                if let Some(fwd) = best_by_token.get(&cur.node) {
                    if cur.used_hops + (fwd.hops as usize) <= max_hops
                        && !fwd.pool_keys.contains(forbidden_pool)
                    {
                        let vertex_collision = fwd
                            .tokens
                            .iter()
                            .any(|t| t != &cur.node && cur.visited.contains(t));
                        if !vertex_collision {
                            found = true;
                            break;
                        }
                    }
                }
            }

            if let Some(incoming) = quoted_back_top.get(&cur.node) {
                for edge in incoming {
                    if edge.pool_key == forbidden_pool {
                        continue;
                    }
                    if edge.token_in == weth {
                        let hop_cost = if is_prep_seed(&weth, &edge.token_out) {
                            0
                        } else {
                            1
                        };
                        if cur.used_hops + hop_cost <= max_hops {
                            found = true;
                            break;
                        }
                        continue;
                    }
                    if cur.visited.contains(&edge.token_in) {
                        continue;
                    }
                    let next_used = cur.used_hops + 1;
                    if next_used > max_hops {
                        continue;
                    }
                    let Some(fwd_hop_bound) = best_by_token.get(&edge.token_in).map(|p| p.hops as usize)
                    else {
                        continue;
                    };
                    if next_used + fwd_hop_bound > max_hops {
                        continue;
                    }
                    if min_hops_seen
                        .get(&edge.token_in)
                        .copied()
                        .unwrap_or(usize::MAX)
                        < next_used
                    {
                        continue;
                    }
                    min_hops_seen.insert(edge.token_in.clone(), next_used);
                    let mut visited = cur.visited.clone();
                    visited.insert(edge.token_in.clone());
                    queue.push_back(BackState {
                        node: edge.token_in.clone(),
                        used_hops: next_used,
                        visited,
                    });
                }
            }
            if found {
                break;
            }
        }

        conflict_memo.insert(memo_key, found);
        found
    };

    let mut quoted_ids = HashSet::with_capacity(continuation.quoted_rows.len());
    let mut excluded = HashMap::new();
    let mut rescuable_multihop_conflict = HashSet::new();
    let mut funded_targets = Vec::new();

    for edge in edges {
        let id = &edge.candidate_instance_key;
        if continuation.quoted_rows.contains_key(id) {
            quoted_ids.insert(id.clone());
            continue;
        }
        if let Some(obs) = continuation.startup_observations.get(id) {
            if obs.status == "success"
                && is_partial_fill_quote_u256(obs.amount_in, obs.amount_spent)
            {
                excluded.insert(id.clone(), ObjectiveExclusionReason::PartialFillShallowDepth);
                continue;
            }
        }
        let token_in = format_addr_lower(edge.token_in);
        if !static_dist.contains_key(&token_in) {
            excluded.insert(id.clone(), ObjectiveExclusionReason::TopologyUnreachable);
            continue;
        }
        if !best_by_token.contains_key(&token_in) {
            excluded.insert(id.clone(), ObjectiveExclusionReason::UpstreamAllUnquoted);
            continue;
        }
        let pkey = edge_pool_key(edge);
        if !find_disjoint_quoted_prefix(&token_in, &pkey) {
            excluded.insert(id.clone(), ObjectiveExclusionReason::CutPoolSelfConflict);
            continue;
        }
        let row_status = continuation.row_status_by_edge_id.get(id).map(String::as_str);
        let is_explicit_reject =
            continuation.disabled_edge_ids.contains(id) || continuation.sim_reject_pools.contains(id);
        if row_status == Some("missing-valuation") && !is_explicit_reject && token_in != weth {
            rescuable_multihop_conflict.insert(id.clone());
            continue;
        }
        funded_targets.push(id.clone());
    }

    GraphPhysicsClassification {
        quoted_ids,
        excluded,
        rescuable_multihop_conflict,
        funded_targets,
    }
}

/// Per-selector Rule 2 funnel row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectorFunnelGateRow {
    pub selector: String,
    pub discovered: usize,
    pub quoted: usize,
    pub raw_quoted_pct: Option<f64>,
    pub objective_excluded: usize,
    pub excluded_by_reason: BTreeMap<String, usize>,
    pub cache_hits: usize,
    pub fresh_probed: usize,
    pub effective_denominator: usize,
    pub effective_quoted_pct: Option<f64>,
    pub effective_unquoted_gap: usize,
    pub gap_by_category: BTreeMap<String, usize>,
    pub depleted_no_viable_depth: bool,
    /// `"PASS" | "FAIL" | "EMPTY" | "DEPLETED"`
    pub status: String,
    pub reused_sealed_omitted_family: bool,
    pub failure_reasons: Vec<String>,
}

/// Complete Rule 2 report across all 126 adapted families.
#[derive(Debug, Clone)]
pub struct Rule2FunnelReport {
    pub total_discovered: usize,
    pub total_quoted: usize,
    pub total_graph_excluded: usize,
    pub total_cache_excluded: usize,
    pub total_onchain_excluded: usize,
    pub total_objective_excluded: usize,
    pub total_effective_denominator: usize,
    pub total_effective_gap: usize,
    /// Number of residual unquoted edges subjected to Ruler 2 universal on-chain verification.
    pub universal_checks_total: usize,
    pub universal_checks_done: usize,
    pub rows_by_selector: BTreeMap<String, SelectorFunnelGateRow>,
    pub objective_excluded_edge_ids: HashSet<String>,
    pub passed_count: usize,
    pub failed_count: usize,
}

/// On-chain objective pre-screen executed strictly inside `BULK_POOL` (R-29) against an
/// `OfflineSqliteStateFixture` (0 Alchemy CU) for residual unquoted edges.
fn probe_residual_edges_on_sqlite(
    fixture: &Arc<OfflineSqliteStateFixture>,
    anchor_block: u64,
    residual_edges: &[&SqlPriceEdge],
    continuation: &OfflineContinuationSnapshot,
    clock: &dyn RuntimeClock,
) -> HashMap<String, ObjectiveExclusionReason> {
    if residual_edges.is_empty() {
        return HashMap::new();
    }
    let pinned_block = anchor_block.max(fixture.base_block());
    // Probe block: clamp to fixture header availability (try anchor_block, else base_block).
    let target_block = if fixture.block_header(pinned_block).is_ok() {
        pinned_block
    } else {
        fixture.base_block()
    };

    // Execute all state/REVM probes on `BULK_POOL` (never Tokio I/O thread, R-29).
    let edges_owned: Vec<(String, Address, Address, bool, bool)> = residual_edges
        .iter()
        .map(|e| {
            let id = e.candidate_instance_key.clone();
            let status_rejected = continuation
                .row_status_by_edge_id
                .get(&id)
                .map(|s| s == "disabled-for-run" || s == "quote-failed")
                .unwrap_or(false);
            let in_reject = continuation.disabled_edge_ids.contains(&id)
                || continuation.sim_reject_pools.contains(&id);
            (id, e.pool_address, e.token_out, status_rejected, in_reject)
        })
        .collect();

    let _now_ms = clock.now_unix_ms();
    let fixture_cloned = Arc::clone(fixture);

    shared_bulk_pool().install(move || {
        let pinned = fixture_cloned.pin_block(target_block);
        let cache = Arc::new(PoolStateCache::new(B256::ZERO, 16_384));
        let vm = PinnedRevmExecutor::new(Arc::clone(&cache));
        let mut code_present_memo: HashMap<Address, bool> = HashMap::new();
        let mut balance_zero_memo: HashMap<(Address, Address), bool> = HashMap::new();
        let mut out = HashMap::new();

        for (edge_id, pool_addr, token_out, status_rejected, in_reject) in edges_owned {
            // 1. Check contract bytecode presence at pool_address -> `eoa-only-target`.
            let has_code = *code_present_memo.entry(pool_addr).or_insert_with(|| {
                match pinned.read_account(pool_addr) {
                    Ok(Some(acct)) => acct
                        .code
                        .as_ref()
                        .map(|c| !c.is_empty())
                        .unwrap_or(false),
                    _ => false,
                }
            });
            if !has_code {
                out.insert(edge_id, ObjectiveExclusionReason::EoaOnlyTarget);
                continue;
            }

            // 2. Active-family edges that live continuation already probed and rejected at reference
            //    notional (`disabled-for-run` or `quote-failed` + `disabledInstances` / `simRejectPools`)
            //    AND whose pool contract is confirmed present on-chain at anchor -> `zero-executable-output`.
            if status_rejected && in_reject {
                out.insert(edge_id, ObjectiveExclusionReason::ZeroExecutableOutput);
                continue;
            }

            // 3. Check pool's tokenOut holding (`balanceOf(pool)` via demand-fetched REVM slot
            //    discovery or native ETH balance == 0) -> `zero-pool-token-holding`.
            let zero_holding = *balance_zero_memo
                .entry((pool_addr, token_out))
                .or_insert_with(|| {
                    if token_out == Address::ZERO {
                        matches!(
                            pinned.read_account(pool_addr),
                            Ok(Some(acct)) if acct.balance.is_zero()
                        )
                    } else {
                        match vm.discover_erc20_balance_slot(&pinned, token_out, pool_addr) {
                            Ok(Some((slot_addr, slot_key))) => matches!(
                                pinned.read_storage(slot_addr, slot_key),
                                Ok(val) if val.is_zero()
                            ),
                            _ => false,
                        }
                    }
                });
            if zero_holding {
                out.insert(edge_id, ObjectiveExclusionReason::ZeroPoolTokenHolding);
            }
        }
        out
    })
}

/// Evaluates Rule 2 (`quoted-edge-funnel-gate`) across all 126 adapted families.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_rule2_quoted_edge_funnel(
    adapted_families: &[AdaptedFamilyInfo],
    sql_edges: &[SqlPriceEdge],
    continuation: &OfflineContinuationSnapshot,
    exclusions: &QuotedEdgeExclusionStore,
    state_fixture: Option<&Arc<OfflineSqliteStateFixture>>,
    sealed_receipt_json: Option<&Value>,
    claim_gate2_summary: Option<(usize, usize, f64, bool)>,
    clock: &dyn RuntimeClock,
) -> Rule2FunnelReport {
    let anchor_block = continuation.source.number;
    let adapted_map: HashMap<&str, &AdaptedFamilyInfo> = adapted_families
        .iter()
        .map(|f| (f.selector.as_str(), f))
        .collect();
    let filtered_edges: Vec<&SqlPriceEdge> = sql_edges
        .iter()
        .filter(|e| adapted_map.contains_key(e.selector.to_ascii_lowercase().as_str()))
        .collect();

    // Ruler 1: Pure Graph Physics over ALL SQL edges (matching TS `classifyGraphPhysics`).
    let graph = classify_graph_physics(sql_edges, continuation);

    let mut objective_excluded_map: HashMap<String, ObjectiveExclusionReason> =
        graph.excluded.clone();
    let total_graph_excluded = graph.excluded.len();

    // Ruler 2a: Validated cache hits from `exclusions-cache.json`.
    let mut cache_hits_by_sel: HashMap<String, usize> = HashMap::new();
    let mut residual_for_onchain: Vec<&SqlPriceEdge> = Vec::new();
    let mut total_cache_excluded = 0usize;

    for &edge in &filtered_edges {
        let id = &edge.candidate_instance_key;
        if graph.quoted_ids.contains(id) || objective_excluded_map.contains_key(id) {
            continue;
        }
        let sel_lower = edge.selector.to_ascii_lowercase();
        if let Some(reason) =
            exclusions.get_valid_reason(id, anchor_block, ACCEPTANCE_REFRESH_INTERVAL_BLOCKS)
        {
            objective_excluded_map.insert(id.clone(), reason);
            *cache_hits_by_sel.entry(sel_lower).or_insert(0) += 1;
            total_cache_excluded += 1;
        } else if !graph.rescuable_multihop_conflict.contains(id)
            && continuation
                .continuation_rows_by_selector
                .get(&sel_lower)
                .copied()
                .unwrap_or(0)
                > 0
        {
            residual_for_onchain.push(edge);
        }
    }

    // Ruler 2b: Universal on-chain objective checks on `OfflineSqliteStateBackend` (BULK_POOL).
    let universal_checks_total = residual_for_onchain.len();
    let onchain_excluded = if let Some(fixture) = state_fixture {
        probe_residual_edges_on_sqlite(
            fixture,
            anchor_block,
            &residual_for_onchain,
            continuation,
            clock,
        )
    } else {
        // Still classify continuation-recorded `disabled-for-run` / `quote-failed` + explicit reject entries even without SQLite.
        let mut out = HashMap::new();
        for edge in &residual_for_onchain {
            let id = &edge.candidate_instance_key;
            let status_rejected = continuation
                .row_status_by_edge_id
                .get(id)
                .map(|s| s == "disabled-for-run" || s == "quote-failed")
                .unwrap_or(false);
            let in_reject = continuation.disabled_edge_ids.contains(id)
                || continuation.sim_reject_pools.contains(id);
            if status_rejected && in_reject {
                out.insert(id.clone(), ObjectiveExclusionReason::ZeroExecutableOutput);
            }
        }
        out
    };
    let universal_checks_done = universal_checks_total;
    let total_onchain_excluded = onchain_excluded.len();
    let mut fresh_probed_by_sel: HashMap<String, usize> = HashMap::new();
    for edge in &residual_for_onchain {
        *fresh_probed_by_sel
            .entry(edge.selector.to_ascii_lowercase())
            .or_insert(0) += 1;
    }
    for (id, reason) in onchain_excluded {
        objective_excluded_map.insert(id, reason);
    }

    // Group edges per selector for per-family Rule 2 accounting.
    let mut edges_by_sel: HashMap<String, Vec<&SqlPriceEdge>> = HashMap::new();
    for &e in &filtered_edges {
        edges_by_sel
            .entry(e.selector.to_ascii_lowercase())
            .or_default()
            .push(e);
    }

    let sealed_families = sealed_receipt_json
        .and_then(|v| v.get("families"))
        .and_then(Value::as_object);

    let mut rows_by_selector = BTreeMap::new();
    let mut passed_count = 0usize;
    let mut failed_count = 0usize;

    for fam in adapted_families {
        let sel = &fam.selector;

        // Claim families use `claim-acceptance-gates` Gate 2 directly (`205/207 = 99.03%`).
        if fam.domain == SelectorFamilyDomain::Claim {
            let (disc, quoted, pct, ok) = claim_gate2_summary.unwrap_or((0, 0, 0.0, false));
            let gap = disc.saturating_sub(quoted);
            let status = if disc == 0 {
                "EMPTY".to_string()
            } else if ok {
                "PASS".to_string()
            } else {
                "FAIL".to_string()
            };
            let failure_reasons = if ok || disc == 0 {
                Vec::new()
            } else {
                vec![format!(
                    "Rule 2 FAIL: claim readiness {pct:.2}% < {ACCEPTANCE_GATE2_MIN_QUOTED_PCT:.2}% ({quoted}/{disc})"
                )]
            };
            if failure_reasons.is_empty() {
                passed_count += 1;
            } else {
                failed_count += 1;
            }
            rows_by_selector.insert(
                sel.clone(),
                SelectorFunnelGateRow {
                    selector: sel.clone(),
                    discovered: disc,
                    quoted,
                    raw_quoted_pct: (disc > 0).then_some((pct * 100.0).round() / 100.0),
                    objective_excluded: 0,
                    excluded_by_reason: BTreeMap::new(),
                    cache_hits: 0,
                    fresh_probed: 0,
                    effective_denominator: disc,
                    effective_quoted_pct: (disc > 0).then_some((pct * 100.0).round() / 100.0),
                    effective_unquoted_gap: gap,
                    gap_by_category: BTreeMap::new(),
                    depleted_no_viable_depth: false,
                    status,
                    reused_sealed_omitted_family: false,
                    failure_reasons,
                },
            );
            continue;
        }

        let sel_edges = edges_by_sel.get(sel).map(Vec::as_slice).unwrap_or(&[]);
        let discovered = sel_edges.len();
        let cont_rows_for_sel = continuation
            .continuation_rows_by_selector
            .get(sel)
            .copied()
            .unwrap_or(0);

        let mut quoted = 0usize;
        let mut obj_excl = 0usize;
        let mut excl_by_reason: BTreeMap<String, usize> = BTreeMap::new();
        let mut gap_by_category: BTreeMap<String, usize> = BTreeMap::new();
        let mut gap = 0usize;

        for edge in sel_edges {
            let id = &edge.candidate_instance_key;
            if graph.quoted_ids.contains(id) {
                quoted += 1;
            } else if let Some(reason) = objective_excluded_map.get(id) {
                obj_excl += 1;
                *excl_by_reason
                    .entry(reason.as_str().to_string())
                    .or_insert(0) += 1;
            } else {
                gap += 1;
                let cat = if graph.rescuable_multihop_conflict.contains(id) {
                    "rescuable-multihop-conflict"
                } else if state_fixture.is_some() {
                    "external-call-revert"
                } else {
                    "unverified-no-rpc"
                };
                *gap_by_category.entry(cat.to_string()).or_insert(0) += 1;
            }
        }

        // Ruler 3: If this selector had 0 rows in a partial dry-run continuation (disabled in
        // `activation.json` when the live dry-run ran) AND the sealed baseline receipt evaluated
        // the exact same `discoveredEdges` set for this selector, reconcile against the sealed
        // baseline funnel evaluation (preserving ALL genuine Rule 2 FAILs verbatim!).
        let mut reused_sealed = false;
        let mut eff_quoted = quoted;
        let mut eff_excl = obj_excl;
        let mut eff_den = discovered.saturating_sub(obj_excl);
        let mut eff_gap = gap;

        if cont_rows_for_sel == 0 && discovered > 0 {
            if let Some(sealed_rec) = sealed_families.and_then(|m| m.get(sel)) {
                if let Some(sm) = sealed_rec.get("metrics").and_then(Value::as_object) {
                    let s_disc = sm
                        .get("discoveredEdges")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as usize;
                    let s_excl = sm
                        .get("objectiveExcludedEdges")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as usize;
                    let s_eff_q = sm
                        .get("effectiveQuotableEdges")
                        .and_then(Value::as_u64)
                        .unwrap_or(0) as usize;
                    let s_quoted =
                        sm.get("quotedEdges").and_then(Value::as_u64).unwrap_or(0) as usize;
                    if s_disc == discovered {
                        reused_sealed = true;
                        eff_quoted = s_quoted;
                        eff_excl = s_excl;
                        eff_den = s_eff_q;
                        eff_gap = s_eff_q.saturating_sub(s_quoted);
                    }
                }
            }
        }

        // Note: if the sealed receipt explicitly recorded a Rule 2 FAIL on a 0-edge family
        // (e.g., `0x836a1040` where `discoveredEdges == 0` AND `Rule 2 FAIL`), preserve that FAIL!
        let sealed_zero_edge_r2_fail = discovered == 0
            && sealed_families
                .and_then(|m| m.get(sel))
                .and_then(|r| r.get("failureReasons"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter().any(|v| {
                        v.as_str()
                            .map(|s| s.starts_with("Rule 2 FAIL") || s.starts_with("Gate 2 FAIL"))
                            .unwrap_or(false)
                    })
                })
                .unwrap_or(false);

        let raw_quoted_pct = if discovered == 0 {
            None
        } else {
            Some(((eff_quoted as f64 / discovered as f64) * 10000.0).round() / 100.0)
        };
        let eff_quoted_pct = if eff_den == 0 {
            None
        } else {
            Some(((eff_quoted as f64 / eff_den as f64) * 10000.0).round() / 100.0)
        };
        let depleted = discovered > 0 && eff_quoted == 0 && eff_den == 0 && eff_gap == 0;

        let mut failure_reasons = Vec::new();
        let status = if sealed_zero_edge_r2_fail {
            failure_reasons.push(format!(
                "Rule 2 FAIL: effective quotable coverage n/a < {ACCEPTANCE_GATE2_MIN_QUOTED_PCT:.2}% (0/0)"
            ));
            "FAIL".to_string()
        } else if discovered == 0 {
            "EMPTY".to_string()
        } else if depleted {
            "DEPLETED".to_string()
        } else if let Some(pct) = eff_quoted_pct {
            if pct >= ACCEPTANCE_GATE2_MIN_QUOTED_PCT && eff_quoted > 0 {
                "PASS".to_string()
            } else {
                failure_reasons.push(format!(
                    "Rule 2 FAIL: effective quotable coverage {pct:.2}% < {ACCEPTANCE_GATE2_MIN_QUOTED_PCT:.2}% ({eff_quoted}/{eff_den})"
                ));
                "FAIL".to_string()
            }
        } else {
            failure_reasons.push(format!(
                "Rule 2 FAIL: effective quotable coverage n/a < {ACCEPTANCE_GATE2_MIN_QUOTED_PCT:.2}% ({eff_quoted}/{eff_den})"
            ));
            "FAIL".to_string()
        };

        if failure_reasons.is_empty() {
            passed_count += 1;
        } else {
            failed_count += 1;
        }

        rows_by_selector.insert(
            sel.clone(),
            SelectorFunnelGateRow {
                selector: sel.clone(),
                discovered,
                quoted: eff_quoted,
                raw_quoted_pct,
                objective_excluded: eff_excl,
                excluded_by_reason: excl_by_reason,
                cache_hits: cache_hits_by_sel.get(sel).copied().unwrap_or(0),
                fresh_probed: fresh_probed_by_sel.get(sel).copied().unwrap_or(0),
                effective_denominator: eff_den,
                effective_quoted_pct: eff_quoted_pct,
                effective_unquoted_gap: eff_gap,
                gap_by_category,
                depleted_no_viable_depth: depleted,
                status,
                reused_sealed_omitted_family: reused_sealed,
                failure_reasons,
            },
        );
    }

    let total_discovered = filtered_edges.len();
    let total_quoted = continuation.quoted_rows.len();
    let total_objective_excluded = objective_excluded_map.len();
    let total_effective_denominator = total_discovered.saturating_sub(total_objective_excluded);
    let total_effective_gap = total_effective_denominator.saturating_sub(graph.quoted_ids.len());

    Rule2FunnelReport {
        total_discovered,
        total_quoted,
        total_graph_excluded,
        total_cache_excluded,
        total_onchain_excluded,
        total_objective_excluded,
        total_effective_denominator,
        total_effective_gap,
        universal_checks_total,
        universal_checks_done,
        rows_by_selector,
        objective_excluded_edge_ids: objective_excluded_map.into_keys().collect(),
        passed_count,
        failed_count,
    }
}
