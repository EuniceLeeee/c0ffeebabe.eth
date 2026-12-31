//! Pure, strongly-typed, zero-JSON Rust economic rules for R2 edge expansion/dedup,
//! bidirectional transient `extraMarks` valuation, R3a seat-selection input prep / post-processing
//! (feeding INTO and consuming FROM existing `closure::select_r3a_seats` without duplicating it),
//! and `0x16` multi-cycle packing with Curve `extraResourcePools` conflict checks & `P0-02`
//! `(pinned_venue_versions, shared_state_versions)` union.
//!
//! Covers v1.5 checklist invariants:
//! - `P0-C2`: `expand_related_edge_ids` preserving fresh positive quotes, passive physical-resource
//!   exclusion, and `(instanceKey, tokenIn, tokenOut)` dedup BEFORE `maxProbeEdges` cap
//! - `P0-C5`: Bidirectional transient `extraMarks` derivation (BANNED `val_float = 1.0`,
//!   `DroppedUnvalued` exclusion), non-WETH `decimals`-accurate WETH conversion, Curve `extraResourcePools`
//! - `D1-F` (replaces `R-24`): Capacity & Depth Zero-Influence Invariant — ALL single-sided capacity,
//!   two-sided capacity, `depth_score`, `capacity * spread`, and `has_capacity` ranking influence are
//!   permanently removed from BOTH ordinary candidates AND injected incumbent routes
//! - `P0-B2` / `P0-B7` / `P0-C7`: Unified `pool_set_key` (`instanceKey`), independent 4-hop
//!   `in_bucket_rank` bucket, post-dedup Seat #1 incumbent lock, `fine_top_k = 28` when
//!   `multi_cycle_packing_enabled == true`
//! - `P0-02`: Exact union of `(pinned_venue_versions, shared_state_versions)` across packed cycles

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fmt;

use alloy_primitives::{Address, U256, U512};
use num_bigint::BigUint;

// ============================================================================
// Constants
// ============================================================================

/// Default `fine_top_k` when `multi_cycle_packing_enabled == true` (`P0-B2`: NEVER degrade to `3`).
pub const MULTI_CYCLE_FINE_TOP_K: usize = 28;

/// Default `fine_top_k` when `multi_cycle_packing_enabled == false`.
pub const COMPACT_FINE_TOP_K: usize = 3;

/// Maximum disjoint cycles packed into one `0x16 TRY_SUBSCRIPT` payload.
pub const MAX_PACKED_DISJOINT_CYCLES: usize = 8;

/// Maximum cycles in one `0x16 TRY_SUBSCRIPT` pack allowed to share the same PropAMM pool
/// in the exact same `(prop_amm_pool_key, token_in -> token_out)` direction (`U2`).
pub const MAX_SHARED_PROP_AMM_PACK: usize = 7;

/// Maximum total estimated inner gas across packed cycles (`disjoint-cycle-packer.ts:L32`).
pub const MAX_PACKED_TOTAL_INNER_GAS: u64 = 8_000_000;

/// Maximum gas cap per child subscript (`disjoint-cycle-packer.ts:L33`).
pub const MAX_SUBSCRIPT_GAS_CAP: u64 = 15_000_000;

/// Minimum primary child subscript gas cap (`disjoint-cycle-packer.ts:L34`).
pub const MIN_PRIMARY_SUBSCRIPT_GAS_CAP: u64 = 100_000;

/// Minimum secondary child subscript gas cap (`disjoint-cycle-packer.ts:L35`).
pub const MIN_SECONDARY_SUBSCRIPT_GAS_CAP: u64 = 80_000;

/// Worst-case `0x17` post-hook pre-refund gas reserve (`disjoint-cycle-packer.ts:L37`).
pub const WORST_CASE_0X17_POST_HOOK_GAS: u64 = 68_000;

/// Cold-vs-warm inner gas allowance when `pre_refund_inner_gas_used` came from batch probe (`L39`).
pub const BATCH_PROBE_COLD_INNER_ALLOWANCE: u64 = 20_000;

/// Per-child `0x16 TRY_SUBSCRIPT` dispatch + calldata copy overhead (`L41`).
pub const PER_SUBSCRIPT_DISPATCH_OVERHEAD: u64 = 8_000;

/// Dynamic WETH `0x17` sweep gas overhead (`coinbase-bribe.ts`).
pub const DYNAMIC_WETH_SWEEP_GAS_OVERHEAD: u64 = 65_000;

/// Prefix identifying read-only execution resources skipped when `include_execution_resources == false`.
pub const EXECUTION_RESOURCE_PREFIX: &str = "execution-resource:";

// ============================================================================
// Core Numeric & Topology Primitives
// ============================================================================

#[inline]
fn u256_to_biguint(v: U256) -> BigUint {
    BigUint::from_bytes_be(&v.to_be_bytes::<32>())
}

#[inline]
fn biguint_to_u256_checked(v: &BigUint) -> Option<U256> {
    let bytes = v.to_bytes_be();
    if bytes.len() > 32 {
        return None;
    }
    let mut padded = [0u8; 32];
    padded[32 - bytes.len()..].copy_from_slice(&bytes);
    Some(U256::from_be_bytes(padded))
}

/// Exact arbitrary-precision positive `BigUint` ratio (`num / den`) converted to `f64`
/// without `u64`/`u128` overflow (`backrun-overlay-graph.ts` `fastPositiveRatioFloat` parity).
pub fn biguint_ratio_f64(num: &BigUint, den: &BigUint) -> f64 {
    if num.bits() == 0 || den.bits() == 0 {
        return 0.0;
    }
    let n_bits = num.bits() as i64;
    let d_bits = den.bits() as i64;
    let exp = n_bits - d_bits;
    if exp > 1020 {
        return f64::INFINITY;
    }
    if exp < -1070 {
        return 0.0;
    }
    const KEEP_BITS: i64 = 64;
    let n_shift = (n_bits - KEEP_BITS).max(0) as usize;
    let d_shift = (d_bits - KEEP_BITS).max(0) as usize;
    let n_top = (num >> n_shift).to_u64_digits();
    let d_top = (den >> d_shift).to_u64_digits();
    let n_val = if n_top.is_empty() {
        0.0
    } else if n_top.len() == 1 {
        n_top[0] as f64
    } else {
        (n_top[0] as f64) + (n_top[1] as f64) * 18_446_744_073_709_551_616.0
    };
    let d_val = if d_top.is_empty() {
        0.0
    } else if d_top.len() == 1 {
        d_top[0] as f64
    } else {
        (d_top[0] as f64) + (d_top[1] as f64) * 18_446_744_073_709_551_616.0
    };
    if d_val == 0.0 {
        return 0.0;
    }
    let shift_diff = (n_shift as i32) - (d_shift as i32);
    (n_val / d_val) * 2.0_f64.powi(shift_diff)
}

/// Canonical exact positive rational `num / den` giving WETH wei per 1 raw unit of a token (`D8`).
pub use mev_contracts::TokenMarkRate;

/// Positive directional edge quote `(amount_in -> amount_out)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdgeQuote {
    pub edge_id: String,
    pub amount_in: U256,
    pub amount_out: U256,
}

impl EdgeQuote {
    pub fn new(edge_id: impl Into<String>, amount_in: U256, amount_out: U256) -> Self {
        Self {
            edge_id: edge_id.into(),
            amount_in,
            amount_out,
        }
    }

    #[inline]
    pub fn is_positive(&self) -> bool {
        !self.amount_in.is_zero() && !self.amount_out.is_zero()
    }
}

/// Strongly-typed edge topology record matching `BackrunEdgeRecord` in `backrun-overlay-graph.ts`.
#[derive(Debug, Clone, PartialEq)]
pub struct EdgeTopologyRecord {
    pub edge_id: String,
    /// Unified physical pool instance key (exact match to TS `edge.instanceKey`).
    pub instance_key: String,
    pub token_in: Address,
    pub token_out: Address,
    /// Shared physical/vault/oracle resource keys (may include `execution-resource:...`).
    pub resources: Vec<String>,
    /// Complete conflict resource set including primary pool + Curve `extraResourcePools`.
    pub conflict_resources: Vec<String>,
    /// Retired under `D1-F`: ignored completely; NEVER influences filtering, tie-breaking,
    /// seat admission, or ordering. Retained solely for struct/wire compatibility.
    pub depth_score: Option<f64>,
    /// Whether this edge leaves a standing position (excluded from transient mark derivation).
    pub leaves_standing_position: bool,
    /// Whether this edge is a valid conversion edge.
    pub conversion: bool,
}

/// Read-optimized edge & resource topology index.
#[derive(Debug, Default, Clone)]
pub struct EdgeTopologyIndex {
    edges_by_id: HashMap<String, EdgeTopologyRecord>,
    edges_by_resource: HashMap<String, Vec<String>>,
}

impl EdgeTopologyIndex {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_records(records: Vec<EdgeTopologyRecord>) -> Self {
        let mut idx = Self::new();
        for rec in records {
            idx.insert(rec);
        }
        idx
    }

    pub fn insert(&mut self, rec: EdgeTopologyRecord) {
        let eid = rec.edge_id.clone();
        let inst = rec.instance_key.clone();
        self.edges_by_resource
            .entry(inst.clone())
            .or_default()
            .push(eid.clone());
        for res in &rec.resources {
            if res != &inst {
                self.edges_by_resource
                    .entry(res.clone())
                    .or_default()
                    .push(eid.clone());
            }
        }
        self.edges_by_id.insert(eid, rec);
    }

    pub fn get_edge(&self, edge_id: &str) -> Option<&EdgeTopologyRecord> {
        self.edges_by_id.get(edge_id)
    }

    pub fn edges_for_resource(&self, resource_key: &str) -> &[String] {
        self.edges_by_resource
            .get(resource_key)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    pub fn len(&self) -> usize {
        self.edges_by_id.len()
    }

    pub fn is_empty(&self) -> bool {
        self.edges_by_id.is_empty()
    }
}

// ============================================================================
// 1. R2 Related-Edge Expansion, Passive Exclusion & `(pool,dir)` Dedup (`P0-C2`)
// ============================================================================

/// Expands `seed_edge_ids` to all sibling edges sharing the same `instance_key` or declared
/// `resources` (`backrun-overlay-graph.ts:L1572-L1613`).
///
/// When `include_execution_resources == false`, read-only `execution-resource:` oracle keys
/// are skipped so a failed/capped edge on one pool cannot cross-disable unrelated pools.
pub fn expand_related_edge_ids(
    index: &EdgeTopologyIndex,
    seed_edge_ids: &[String],
    include_execution_resources: bool,
) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut visited_resources = HashSet::new();

    for raw_id in seed_edge_ids {
        let Some(rec) = index.get_edge(raw_id) else {
            out.insert(raw_id.clone());
            continue;
        };
        out.insert(rec.edge_id.clone());
        if visited_resources.insert(rec.instance_key.as_str()) {
            for sib in index.edges_for_resource(&rec.instance_key) {
                out.insert(sib.clone());
            }
        }
        for res_key in &rec.resources {
            if res_key == &rec.instance_key {
                continue;
            }
            if !include_execution_resources && res_key.starts_with(EXECUTION_RESOURCE_PREFIX) {
                continue;
            }
            if visited_resources.insert(res_key.as_str()) {
                for sib in index.edges_for_resource(res_key) {
                    out.insert(sib.clone());
                }
            }
        }
    }
    out
}

/// Expands R2 disabled edges across sibling physical pools/resources while **preserving** any
/// sibling edge that received a fresh positive quote (`amount_in > 0 && amount_out > 0`) in
/// the current frame — UNLESS that exact `edge_id` itself was explicitly in `raw_disabled`
/// (`backrun-overlay-graph.ts:L3950-L3972`, `P0-C2`).
pub fn expand_disabled_edges_preserving_fresh_quotes(
    index: &EdgeTopologyIndex,
    raw_disabled: &BTreeSet<String>,
    fresh_positive_quotes: &[EdgeQuote],
    include_execution_resources: bool,
) -> BTreeSet<String> {
    if raw_disabled.is_empty() {
        return BTreeSet::new();
    }
    let seeds: Vec<String> = raw_disabled.iter().cloned().collect();
    let mut expanded = expand_related_edge_ids(index, &seeds, include_execution_resources);
    for q in fresh_positive_quotes {
        if q.is_positive() && !raw_disabled.contains(&q.edge_id) {
            expanded.remove(&q.edge_id);
        }
    }
    expanded
}

/// Returns `true` iff `edge_a` and `edge_b` share the same `instance_key` or any physical
/// resource in `resources` (`backrun-overlay-graph.ts:L3149-L3156`).
pub fn shares_physical_resource(index: &EdgeTopologyIndex, edge_a: &str, edge_b: &str) -> bool {
    let (Some(ea), Some(eb)) = (index.get_edge(edge_a), index.get_edge(edge_b)) else {
        return false;
    };
    if ea.instance_key == eb.instance_key {
        return true;
    }
    for r in &ea.resources {
        if eb.resources.iter().any(|rb| rb == r) {
            return true;
        }
    }
    false
}

/// Result of filtering passive PropAMM quotes against active victim/frame edges (`P0-C2`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PassiveEdgeFilterResult {
    /// Passive quotes admitted (disjoint from active physical resources and non-disabled).
    pub admitted: Vec<EdgeQuote>,
    /// Passive edge IDs dropped because they shared a physical resource with an active edge.
    pub dropped_conflict_active: Vec<String>,
    /// Passive edge IDs dropped because they were already in `disabled_edges`.
    pub dropped_disabled: Vec<String>,
    /// Passive edge IDs dropped because `amount_in == 0 || amount_out == 0`.
    pub dropped_zero_quote: Vec<String>,
    /// Updated disabled set including conflict-dropped passive edges (never disabling active edges).
    pub disabled_after_passive: BTreeSet<String>,
}

/// Filters passive overlay quotes against active edges:
/// - Measured active quote always overrides passive for the same `edge_id`
/// - Any passive edge sharing a physical resource with an active edge is excluded
///   (`dropped_conflict_active`) and added to `disabled_after_passive` (`backrun-overlay-graph.ts:L4199-L4226`).
pub fn filter_passive_edges_against_active(
    index: &EdgeTopologyIndex,
    active_edge_ids: &BTreeSet<String>,
    passive_quotes: &[EdgeQuote],
    initial_disabled: &BTreeSet<String>,
) -> PassiveEdgeFilterResult {
    let mut admitted = Vec::new();
    let mut dropped_conflict_active = Vec::new();
    let mut dropped_disabled = Vec::new();
    let mut dropped_zero_quote = Vec::new();
    let mut disabled_after_passive = initial_disabled.clone();

    let mut active_instance_keys: HashSet<&str> = HashSet::with_capacity(active_edge_ids.len());
    let mut active_resources: HashSet<&str> = HashSet::with_capacity(active_edge_ids.len() * 2);
    for act_id in active_edge_ids {
        if let Some(rec) = index.get_edge(act_id) {
            active_instance_keys.insert(rec.instance_key.as_str());
            for r in &rec.resources {
                active_resources.insert(r.as_str());
            }
        }
    }

    for pq in passive_quotes {
        if !pq.is_positive() {
            dropped_zero_quote.push(pq.edge_id.clone());
            continue;
        }
        if active_edge_ids.contains(&pq.edge_id) {
            continue;
        }
        if disabled_after_passive.contains(&pq.edge_id) {
            dropped_disabled.push(pq.edge_id.clone());
            continue;
        }
        let conflicts = index.get_edge(&pq.edge_id).is_some_and(|rec| {
            active_instance_keys.contains(rec.instance_key.as_str())
                || rec
                    .resources
                    .iter()
                    .any(|r| active_resources.contains(r.as_str()))
        });
        if conflicts {
            dropped_conflict_active.push(pq.edge_id.clone());
            disabled_after_passive.insert(pq.edge_id.clone());
            continue;
        }
        admitted.push(pq.clone());
    }

    PassiveEdgeFilterResult {
        admitted,
        dropped_conflict_active,
        dropped_disabled,
        dropped_zero_quote,
        disabled_after_passive,
    }
}

/// Deduplicates R2 probe candidate edges by `(instance_key, token_in, token_out)` BEFORE
/// applying `max_probe_edges` cap (`victim-evaluator.ts:L1961-L1986`, `P0-C2`).
///
/// Preserves first-seen key order; within each `(instance_key, token_in, token_out)` bucket,
/// prefers call-target edges over non-call-target edges and higher base quote rate
/// (`cand_out * prev_in > prev_out * cand_in`) via exact `U512` cross-multiplication.
pub fn dedup_r2_probe_edges_by_pool_dir(
    index: &EdgeTopologyIndex,
    edge_ids: &[String],
    base_quotes: &HashMap<String, (U256, U256)>,
    call_target_ids: &HashSet<String>,
) -> Vec<String> {
    #[derive(Debug, Clone, PartialEq, Eq, Hash)]
    enum DedupKey {
        PoolDir(String, Address, Address),
        RawEdge(String),
    }

    struct BestEntry {
        eid: String,
        out: U256,
        inp: U256,
    }

    let mut best_by_key: HashMap<DedupKey, BestEntry> = HashMap::with_capacity(edge_ids.len());
    let mut order: Vec<DedupKey> = Vec::with_capacity(edge_ids.len());

    for eid in edge_ids {
        let Some(rec) = index.get_edge(eid) else {
            let key = DedupKey::RawEdge(eid.clone());
            if let std::collections::hash_map::Entry::Vacant(slot) = best_by_key.entry(key.clone())
            {
                slot.insert(BestEntry {
                    eid: eid.clone(),
                    out: U256::from(1u64),
                    inp: U256::from(1u64),
                });
                order.push(key);
            }
            continue;
        };

        let key = DedupKey::PoolDir(rec.instance_key.clone(), rec.token_in, rec.token_out);
        let (inp, out) = base_quotes
            .get(eid)
            .copied()
            .filter(|(i, o)| !i.is_zero() && !o.is_zero())
            .unwrap_or((U256::from(1u64), U256::from(1u64)));

        match best_by_key.get_mut(&key) {
            None => {
                best_by_key.insert(
                    key.clone(),
                    BestEntry {
                        eid: eid.clone(),
                        out,
                        inp,
                    },
                );
                order.push(key);
            }
            Some(prev) => {
                let prev_is_ct = call_target_ids.contains(&prev.eid);
                let cand_is_ct = call_target_ids.contains(eid);
                let better_rate =
                    U512::from(out) * U512::from(prev.inp) > U512::from(prev.out) * U512::from(inp);
                if (!prev_is_ct || cand_is_ct) && better_rate {
                    prev.eid = eid.clone();
                    prev.out = out;
                    prev.inp = inp;
                }
            }
        }
    }

    let mut result = Vec::with_capacity(order.len());
    for k in order {
        if let Some(entry) = best_by_key.remove(&k) {
            result.push(entry.eid);
        }
    }
    result
}

/// Output of [`select_r2_probe_slice`] (`P0-C2`): deduped BEFORE `max_probe_edges` cap.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct R2ProbeSlicePlan {
    pub deduplicated_count: usize,
    pub target_slice: Vec<String>,
    pub capped_edge_ids: Vec<String>,
    pub deferred_cold_edge_ids: Vec<String>,
}

/// Applies `(instance_key, token_in, token_out)` dedup FIRST, then enforces `max_probe_edges` cap
/// (`victim-evaluator.ts:L1988-L2035`, `P0-C2`).
#[allow(clippy::too_many_arguments)]
pub fn select_r2_probe_slice<F>(
    index: &EdgeTopologyIndex,
    base_quotes: &HashMap<String, (U256, U256)>,
    direct_physical_ids: &[String],
    call_target_ids: &[String],
    dependency_ids: &[String],
    max_probe_edges: usize,
    allow_full_dependency_probe: bool,
    mut is_fast_ready: F,
) -> R2ProbeSlicePlan
where
    F: FnMut(&str) -> bool,
{
    let call_target_set: HashSet<String> = call_target_ids.iter().cloned().collect();
    let direct_physical =
        dedup_r2_probe_edges_by_pool_dir(index, direct_physical_ids, base_quotes, &call_target_set);
    let direct_set: HashSet<&str> = direct_physical.iter().map(String::as_str).collect();

    let mut indirect_raw = Vec::with_capacity(call_target_ids.len() + dependency_ids.len());
    indirect_raw.extend(call_target_ids.iter().cloned());
    for dep in dependency_ids {
        if !direct_set.contains(dep.as_str()) && !call_target_set.contains(dep) {
            indirect_raw.push(dep.clone());
        }
    }
    let indirect =
        dedup_r2_probe_edges_by_pool_dir(index, &indirect_raw, base_quotes, &call_target_set);
    let deduplicated_count = direct_physical.len() + indirect.len();

    let mut fast_target = Vec::new();
    let mut deferred_cold = Vec::new();
    let mut capped = Vec::new();

    for eid in &direct_physical {
        if fast_target.len() >= max_probe_edges {
            capped.push(eid.clone());
        } else {
            fast_target.push(eid.clone());
        }
    }

    let indirect_cap = if allow_full_dependency_probe {
        max_probe_edges
    } else {
        max_probe_edges.min(fast_target.len().saturating_add(12))
    };

    for eid in &indirect {
        if fast_target.len() >= indirect_cap {
            capped.push(eid.clone());
            continue;
        }
        if call_target_set.contains(eid) || allow_full_dependency_probe || is_fast_ready(eid) {
            fast_target.push(eid.clone());
        } else {
            if deferred_cold.len() < 8 {
                deferred_cold.push(eid.clone());
            }
            capped.push(eid.clone());
        }
    }

    let target_slice = if !fast_target.is_empty() {
        fast_target
    } else {
        let fallback_cap = max_probe_edges.min(8);
        let mut all_dedup = Vec::with_capacity(deduplicated_count);
        all_dedup.extend(direct_physical);
        all_dedup.extend(indirect);
        let chosen: Vec<String> = all_dedup.into_iter().take(fallback_cap).collect();
        let chosen_set: HashSet<&str> = chosen.iter().map(String::as_str).collect();
        deferred_cold.retain(|id| !chosen_set.contains(id.as_str()));
        capped.retain(|id| !chosen_set.contains(id.as_str()));
        chosen
    };

    R2ProbeSlicePlan {
        deduplicated_count,
        target_slice,
        capped_edge_ids: capped,
        deferred_cold_edge_ids: deferred_cold,
    }
}

// ============================================================================
// 2. Bidirectional Transient `extraMarks` Derivation & Valuation (`P0-C5`)
// ============================================================================

/// Derives transient `extraMarks` for unmarked tokens touched by overlay quotes
/// (`backrun-overlay-graph.ts:L4027-L4145`, `P0-C5`).
///
/// Strictly requires **bidirectional** liquidity (`marked -> T` AND `T -> marked`) over up to
/// 2 fixpoint passes so 1-sided unmarked tokens stay unvalued and are never fabricated.
/// When multiple outgoing edges `T -> marked` exist, selects the highest rational rate
/// `amount_out * m_out.num / (amount_in * m_out.den)`.
pub fn derive_bidirectional_extra_marks(
    index: &EdgeTopologyIndex,
    base_marks: &BTreeMap<Address, TokenMarkRate>,
    overlay_quotes: &[EdgeQuote],
    base_quotes: &[EdgeQuote],
    disabled_edge_ids: &BTreeSet<String>,
    public_quote_edge_ids: &BTreeSet<String>,
) -> BTreeMap<Address, TokenMarkRate> {
    let mut overlay_by_id: HashMap<&str, (&EdgeTopologyRecord, &EdgeQuote)> = HashMap::new();
    let mut unmarked_tokens: BTreeSet<Address> = BTreeSet::new();

    for q in overlay_quotes {
        if !q.is_positive() || disabled_edge_ids.contains(&q.edge_id) {
            continue;
        }
        let Some(edge) = index.get_edge(&q.edge_id) else {
            continue;
        };
        if !edge.conversion {
            continue;
        }
        overlay_by_id.insert(q.edge_id.as_str(), (edge, q));
        if !base_marks.contains_key(&edge.token_in) {
            unmarked_tokens.insert(edge.token_in);
        }
        if !base_marks.contains_key(&edge.token_out) {
            unmarked_tokens.insert(edge.token_out);
        }
    }

    if unmarked_tokens.is_empty() {
        return BTreeMap::new();
    }

    // Build combined eligible quote pool (overlay overrides base for same edge_id;
    // excludes disabled edges, public quotes, and standing-position edges).
    let mut in_by_tok: HashMap<Address, Vec<(&EdgeTopologyRecord, U256, U256)>> = HashMap::new();
    let mut out_by_tok: HashMap<Address, Vec<(&EdgeTopologyRecord, U256, U256)>> = HashMap::new();

    for (eid, &(edge, q)) in &overlay_by_id {
        if public_quote_edge_ids.contains(*eid) || edge.leaves_standing_position {
            continue;
        }
        if unmarked_tokens.contains(&edge.token_out) {
            in_by_tok
                .entry(edge.token_out)
                .or_default()
                .push((edge, q.amount_in, q.amount_out));
        }
        if unmarked_tokens.contains(&edge.token_in) {
            out_by_tok
                .entry(edge.token_in)
                .or_default()
                .push((edge, q.amount_in, q.amount_out));
        }
    }

    for bq in base_quotes {
        if !bq.is_positive()
            || disabled_edge_ids.contains(&bq.edge_id)
            || public_quote_edge_ids.contains(&bq.edge_id)
            || overlay_by_id.contains_key(bq.edge_id.as_str())
        {
            continue;
        }
        let Some(edge) = index.get_edge(&bq.edge_id) else {
            continue;
        };
        if !edge.conversion || edge.leaves_standing_position {
            continue;
        }
        if unmarked_tokens.contains(&edge.token_out) {
            in_by_tok
                .entry(edge.token_out)
                .or_default()
                .push((edge, bq.amount_in, bq.amount_out));
        }
        if unmarked_tokens.contains(&edge.token_in) {
            out_by_tok
                .entry(edge.token_in)
                .or_default()
                .push((edge, bq.amount_in, bq.amount_out));
        }
    }

    let mut extra_marks: BTreeMap<Address, TokenMarkRate> = BTreeMap::new();
    for _pass in 0..2 {
        if unmarked_tokens.is_empty() {
            break;
        }
        let mut progressed = false;
        let pending: Vec<Address> = unmarked_tokens.iter().copied().collect();
        for tok in pending {
            let has_in_from_marked = in_by_tok.get(&tok).is_some_and(|edges| {
                edges.iter().any(|(e, _, _)| {
                    base_marks.contains_key(&e.token_in) || extra_marks.contains_key(&e.token_in)
                })
            });
            if !has_in_from_marked {
                continue;
            }

            let mut best_mark: Option<TokenMarkRate> = None;
            if let Some(edges) = out_by_tok.get(&tok) {
                for &(e, amt_in, amt_out) in edges {
                    let m_out = base_marks
                        .get(&e.token_out)
                        .or_else(|| extra_marks.get(&e.token_out));
                    let Some(m_out) = m_out else {
                        continue;
                    };
                    if !m_out.is_valid() {
                        continue;
                    }
                    let num = u256_to_biguint(amt_out) * &m_out.num;
                    let den = u256_to_biguint(amt_in) * &m_out.den;
                    if num.bits() == 0 || den.bits() == 0 {
                        continue;
                    }
                    let is_better = match &best_mark {
                        None => true,
                        Some(best) => (&num * &best.den) > (&best.num * &den),
                    };
                    if is_better {
                        best_mark = Some(TokenMarkRate { num, den });
                    }
                }
            }

            if let Some(mark) = best_mark {
                extra_marks.insert(tok, mark);
                unmarked_tokens.remove(&tok);
                progressed = true;
            }
        }
        if !progressed {
            break;
        }
    }

    extra_marks
}

/// Overlay edge admission status for enumeration (`backrun-overlay-graph.ts:L4147-L4260`, `P0-C5`, `P0-D2`, `P0-03`).
///
/// Any overlay edge with a valid positive raw quote (`amount_in > 0 && amount_out > 0` and finite
/// positive `quote_float`) is admitted (`Admitted`) even when `token_in` or `token_out` lacks a WETH
/// mark in `base_marks ∪ extra_marks` (`P0-03`): missing marks emit zero valuation sentinel
/// (`val_num = 0, val_den = 0, val_float = 0.0`, NEVER fabricating `val_float = 1.0`), so
/// `closure.rs` sets `has_val = false` (conservative prefix-pruning pass), normalizes upper bounds
/// via Johnson-reweighted `norm_rate(quote_float, scale(from), scale(to))`, and closes using exact
/// `rate_num / rate_den`.
#[derive(Debug, Clone, PartialEq)]
pub enum EdgeValuationStatus {
    Admitted {
        val_num: BigUint,
        val_den: BigUint,
        val_float: f64,
        quote_float: f64,
        improved: bool,
    },
    DroppedZeroQuote,
    DroppedDisabled,
    DroppedNoSlot,
    DroppedConflictActive,
    /// Retained for compatibility when an overlay quote cannot produce a positive finite raw rate.
    DroppedUnvalued {
        improved: bool,
    },
}

impl EdgeValuationStatus {
    pub fn is_admitted(&self) -> bool {
        matches!(self, Self::Admitted { .. })
    }

    pub const fn status_str(&self) -> &'static str {
        match self {
            Self::Admitted { .. } => "admitted",
            Self::DroppedZeroQuote => "dropped_zero_quote",
            Self::DroppedDisabled => "dropped_disabled",
            Self::DroppedNoSlot => "dropped_no_slot",
            Self::DroppedConflictActive => "dropped_conflict_active",
            Self::DroppedUnvalued { .. } => "dropped_unvalued",
        }
    }
}

/// Evaluates a single overlay edge quote against `base_marks ∪ extra_marks` (`P0-C5`, `P0-03`).
///
/// Decouples raw-quote executability from WETH valuation marks (`P0-03`):
/// - When both endpoints have valid marks, computes exact `(val_num, val_den, val_float)`.
/// - When either endpoint lacks a valid mark, STILL emits `Admitted` with exact positive
///   `quote_float` and zero valuation sentinel (`val_num = 0, val_den = 0, val_float = 0.0`) so
///   `closure.rs` treats the edge as unvalued (`has_val = false`, conservative prefix-pruning pass,
///   NEVER fabricating `val_float = 1.0`) while normalizing its upper bound via
///   `norm_rate(quote_float, scale(from), scale(to))` and closing with exact `rate_num / rate_den`.
pub fn evaluate_overlay_edge_valuation(
    index: &EdgeTopologyIndex,
    quote: &EdgeQuote,
    has_slot: bool,
    disabled_edge_ids: &BTreeSet<String>,
    base_quote: Option<(U256, U256)>,
    base_marks: &BTreeMap<Address, TokenMarkRate>,
    extra_marks: &BTreeMap<Address, TokenMarkRate>,
) -> EdgeValuationStatus {
    if !quote.is_positive() {
        return EdgeValuationStatus::DroppedZeroQuote;
    }
    if disabled_edge_ids.contains(&quote.edge_id) {
        return EdgeValuationStatus::DroppedDisabled;
    }
    let Some(edge) = index.get_edge(&quote.edge_id) else {
        return EdgeValuationStatus::DroppedNoSlot;
    };
    if !has_slot || !edge.conversion {
        return EdgeValuationStatus::DroppedNoSlot;
    }

    let improved = match base_quote {
        Some((b_in, b_out)) if !b_in.is_zero() && !b_out.is_zero() => {
            U512::from(quote.amount_out) * U512::from(b_in)
                > U512::from(b_out) * U512::from(quote.amount_in)
        }
        _ => true,
    };

    let num_bu = u256_to_biguint(quote.amount_out);
    let den_bu = u256_to_biguint(quote.amount_in);
    let quote_float = biguint_ratio_f64(&num_bu, &den_bu);
    if !quote_float.is_finite() || quote_float <= 0.0 {
        return EdgeValuationStatus::DroppedUnvalued { improved };
    }

    let m_in = base_marks
        .get(&edge.token_in)
        .or_else(|| extra_marks.get(&edge.token_in));
    let m_out = base_marks
        .get(&edge.token_out)
        .or_else(|| extra_marks.get(&edge.token_out));

    if let (Some(m_in), Some(m_out)) = (m_in, m_out) {
        if m_in.is_valid() && m_out.is_valid() {
            let val_num = &num_bu * &m_out.num * &m_in.den;
            let val_den = &den_bu * &m_out.den * &m_in.num;
            let val_float = biguint_ratio_f64(&val_num, &val_den);
            if val_float.is_finite() && val_float > 0.0 {
                return EdgeValuationStatus::Admitted {
                    val_num,
                    val_den,
                    val_float,
                    quote_float,
                    improved,
                };
            }
            // Marks are valid, but f64 valuation overflowed/underflowed: preserve exact
            // `val_num/val_den` with `val_float = 0.0` so `closure.rs` uses exact BigUint DP.
            return EdgeValuationStatus::Admitted {
                val_num,
                val_den,
                val_float: 0.0,
                quote_float,
                improved,
            };
        }
    }

    // P0-03: Valid positive raw-quote overlay edge whose endpoint(s) lack WETH marks MUST still
    // be admitted for lossless 2-6 hop enumeration (with empty valuation sentinel so `closure.rs`
    // marks `has_val = false` and never fabricates `val_float = 1.0`).
    EdgeValuationStatus::Admitted {
        val_num: BigUint::from(0u32),
        val_den: BigUint::from(0u32),
        val_float: 0.0,
        quote_float,
        improved,
    }
}

// ============================================================================
// 3. Decimals-Accurate WETH Conversion & Pure-Spread Seat Prep (`D1-F`, `P0-B2/B7/C5/C7`)
//    (Feeds INTO and consumes FROM existing `closure::select_r3a_seats` — ZERO duplication!)
// ============================================================================

/// Constructs an exact [`TokenMarkRate`] from a human 1-token WETH price (`weth_wei_per_one_token`)
/// and exact ERC-20 `token_decimals` (e.g., `6` for USDC/USDT, `8` for WBTC, `18` for DAI/WETH).
pub fn token_rate_from_weth_price_with_decimals(
    weth_wei_per_one_token: U256,
    token_decimals: u8,
) -> Option<TokenMarkRate> {
    if weth_wei_per_one_token.is_zero() {
        return None;
    }
    let scale = BigUint::from(10u32).pow(u32::from(token_decimals));
    Some(TokenMarkRate {
        num: u256_to_biguint(weth_wei_per_one_token),
        den: scale,
    })
}

/// Converts `raw_amount` of an ERC-20 token with `token_decimals` into exact WETH wei
/// using `floor(raw_amount * weth_wei_per_one_token / 10^token_decimals)` (`P0-C5`).
pub fn convert_token_amount_to_weth_wei_with_decimals(
    raw_amount: U256,
    weth_wei_per_one_token: U256,
    token_decimals: u8,
) -> Option<U256> {
    if raw_amount.is_zero() {
        return Some(U256::ZERO);
    }
    let rate = token_rate_from_weth_price_with_decimals(weth_wei_per_one_token, token_decimals)?;
    let val = (u256_to_biguint(raw_amount) * &rate.num) / &rate.den;
    biguint_to_u256_checked(&val)
}

/// Converts `raw_amount` of `token` into WETH wei via conservative floor division
/// `floor(raw_amount * rate.num / rate.den)` (`backrun-overlay-graph.ts:L4877-L4886`, `P0-C5`).
pub fn convert_token_amount_to_weth_wei(
    token: Address,
    raw_amount: U256,
    rate: Option<&TokenMarkRate>,
    weth_address: Address,
) -> Option<U256> {
    if raw_amount.is_zero() {
        return Some(U256::ZERO);
    }
    if token == weth_address || token == Address::ZERO {
        return Some(raw_amount);
    }
    let r = rate.filter(|m| m.is_valid())?;
    let val = (u256_to_biguint(raw_amount) * &r.num) / &r.den;
    biguint_to_u256_checked(&val)
}

/// Converts WETH wei notional into raw units of `token` via floor division
/// `floor(weth_wei * rate.den / rate.num)` (`backrun-overlay-graph.ts:L4889-L4897`).
pub fn convert_weth_wei_to_token_amount(
    token: Address,
    weth_wei: U256,
    rate: Option<&TokenMarkRate>,
    weth_address: Address,
) -> Option<U256> {
    if weth_wei.is_zero() {
        return Some(U256::ZERO);
    }
    if token == weth_address {
        return Some(weth_wei);
    }
    let r = rate.filter(|m| m.is_valid())?;
    let raw = (u256_to_biguint(weth_wei) * &r.den) / &r.num;
    if raw.bits() == 0 {
        return None;
    }
    biguint_to_u256_checked(&raw)
}

/// Hop-by-hop conservative floor valuation along a 1-hop or 2-hop quote path to WETH
/// (`backrun-overlay-graph.ts:L4883-L4885`).
pub fn value_token_via_path_to_weth(
    raw_amount: U256,
    hops_in_out: &[(U256, U256)],
) -> Option<U256> {
    if raw_amount.is_zero() {
        return Some(U256::ZERO);
    }
    let mut cur = u256_to_biguint(raw_amount);
    for &(amt_in, amt_out) in hops_in_out {
        if amt_in.is_zero() || amt_out.is_zero() {
            return None;
        }
        cur = (cur * u256_to_biguint(amt_out)) / u256_to_biguint(amt_in);
    }
    biguint_to_u256_checked(&cur)
}

/// Retired under `D1-F` (replaces `R-24`): capacity & depth ranking have been completely removed
/// from candidate preparation and seat selection.
///
/// Retained solely as a zero-returning compatibility export for crate-root re-export stability;
/// NEVER called by seat selection and ALWAYS returns `0` regardless of quotes, marks, or
/// `depth_score`.
pub fn estimate_cycle_two_sided_capacity_weth(
    edge_ids: &[String],
    index: &EdgeTopologyIndex,
    active_quotes: &HashMap<String, (U256, U256)>,
    base_quotes: &HashMap<String, (U256, U256)>,
    token_marks: &BTreeMap<Address, TokenMarkRate>,
    weth_address: Address,
) -> BigUint {
    let _ = (
        edge_ids,
        index,
        active_quotes,
        base_quotes,
        token_marks,
        weth_address,
    );
    BigUint::from(0u32)
}

/// Computes the unified `pool_set_key` matching TS `instanceKey` (`victim-evaluator.ts:L2792-L2795`, `P0-C7`).
pub fn compute_pool_set_key(edge_ids: &[String], index: &EdgeTopologyIndex) -> String {
    let mut keys: Vec<&str> = edge_ids
        .iter()
        .map(|eid| {
            index
                .get_edge(eid)
                .map(|e| e.instance_key.as_str())
                .unwrap_or(eid.as_str())
        })
        .collect();
    keys.sort_unstable();
    keys.join("|")
}

/// Rotation-invariant canonical cycle route key (`[a, b, c] == [b, c, a] == [c, a, b]`),
/// identical to `closure::canonical_cycle_route_key`.
pub fn canonical_cycle_route_key_compat(edge_ids: &[String]) -> String {
    let n = edge_ids.len();
    if n == 0 {
        return String::new();
    }
    if n == 1 {
        return edge_ids[0].clone();
    }
    let mut best = edge_ids.join("->");
    let mut cur = String::with_capacity(best.len());
    for start in 1..n {
        cur.clear();
        cur.push_str(&edge_ids[start]);
        for k in 1..n {
            cur.push_str("->");
            cur.push_str(&edge_ids[(start + k) % n]);
        }
        if cur < best {
            best.clear();
            best.push_str(&cur);
        }
    }
    best
}

/// Maps cycle hop count to its independent bucket index (`P0-C7`):
/// - `<= 2` -> `0` (2-hop)
/// - `3` -> `1` (3-hop)
/// - `4` -> `2` (4-hop — **strictly independent!**)
/// - `>= 5` -> `3` (5..=6-hop — NEVER mixed into 4-hop bucket!)
#[inline]
pub const fn hop_bucket_index(hops: usize) -> usize {
    if hops <= 2 {
        0
    } else if hops == 3 {
        1
    } else if hops == 4 {
        2
    } else {
        3
    }
}

/// Raw enumerated cycle before hop-bucket ranking.
#[derive(Debug, Clone, PartialEq)]
pub struct EnumeratedCycleCandidate {
    pub edge_ids: Vec<String>,
    pub spread_num: BigUint,
    pub spread_den: BigUint,
    pub spread_bps: f64,
    pub hops: usize,
}

/// Ranked enumerated cycle carrying exact 1-based `in_bucket_rank` (with independent 4-hop bucket)
/// and `merged_rank` (`backrun-overlay-graph.ts:L3678-L3730`, `P0-C7`).
#[derive(Debug, Clone, PartialEq)]
pub struct RankedCycleCandidate {
    pub edge_ids: Vec<String>,
    pub spread_num: BigUint,
    pub spread_den: BigUint,
    pub spread_bps: f64,
    pub hops: usize,
    pub hop_bucket: usize,
    pub in_bucket_rank: usize,
    pub merged_rank: usize,
}

fn cmp_enumerated_spread_desc(
    a: &EnumeratedCycleCandidate,
    b: &EnumeratedCycleCandidate,
) -> Ordering {
    let sa = a.spread_bps;
    let sb = b.spread_bps;
    if sa > 0.0 && sb > 0.0 && sa.is_finite() && sb.is_finite() {
        let diff_f = sb - sa;
        let tol = (sa + sb + 10_000.0) * 1e-9;
        if diff_f > tol {
            return Ordering::Greater;
        }
        if diff_f < -tol {
            return Ordering::Less;
        }
    }
    let lhs = &b.spread_num * &a.spread_den;
    let rhs = &a.spread_num * &b.spread_den;
    lhs.cmp(&rhs).then_with(|| a.hops.cmp(&b.hops))
}

fn cmp_ranked_spread_desc(a: &RankedCycleCandidate, b: &RankedCycleCandidate) -> Ordering {
    let sa = a.spread_bps;
    let sb = b.spread_bps;
    if sa > 0.0 && sb > 0.0 && sa.is_finite() && sb.is_finite() {
        let diff_f = sb - sa;
        let tol = (sa + sb + 10_000.0) * 1e-9;
        if diff_f > tol {
            return Ordering::Greater;
        }
        if diff_f < -tol {
            return Ordering::Less;
        }
    }
    let lhs = &b.spread_num * &a.spread_den;
    let rhs = &a.spread_num * &b.spread_den;
    lhs.cmp(&rhs).then_with(|| a.hops.cmp(&b.hops))
}

/// Buckets enumerated cycles into 4 independent hop buckets (`<=2`, `3`, `4`, `>=5`),
/// assigns exact 1-based `in_bucket_rank` inside each bucket (preserving an independent 4-hop
/// bucket so 5–6 hop cycles NEVER mix into 4-hop `in_bucket_rank`), applies round-robin capping
/// at `max_candidates`, and assigns 1-based `merged_rank` (`P0-C7`).
pub fn bucket_and_rank_enumerated_cycles(
    raw_candidates: Vec<EnumeratedCycleCandidate>,
    max_candidates: usize,
) -> Vec<RankedCycleCandidate> {
    if raw_candidates.is_empty() || max_candidates == 0 {
        return Vec::new();
    }
    let total = raw_candidates.len();
    let mut buckets: [Vec<EnumeratedCycleCandidate>; 4] =
        [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    for cand in raw_candidates {
        let bi = hop_bucket_index(cand.hops);
        buckets[bi].push(cand);
    }

    let mut ranked_buckets: [Vec<RankedCycleCandidate>; 4] =
        [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    for (bi, mut b) in buckets.into_iter().enumerate() {
        if b.len() > 1 {
            b.sort_by(cmp_enumerated_spread_desc);
        }
        ranked_buckets[bi] = b
            .into_iter()
            .enumerate()
            .map(|(idx, c)| RankedCycleCandidate {
                edge_ids: c.edge_ids,
                spread_num: c.spread_num,
                spread_den: c.spread_den,
                spread_bps: c.spread_bps,
                hops: c.hops,
                hop_bucket: bi,
                in_bucket_rank: idx + 1,
                merged_rank: 0,
            })
            .collect();
    }

    let mut selected: Vec<RankedCycleCandidate> = Vec::with_capacity(total.min(max_candidates));
    if total <= max_candidates {
        for b in ranked_buckets {
            selected.extend(b);
        }
    } else {
        let mut rank = 0usize;
        while selected.len() < max_candidates {
            let mut progressed = false;
            for b in &ranked_buckets {
                if let Some(item) = b.get(rank) {
                    selected.push(item.clone());
                    progressed = true;
                    if selected.len() >= max_candidates {
                        break;
                    }
                }
            }
            if !progressed {
                break;
            }
            rank += 1;
        }
    }

    if selected.len() > 1 {
        selected.sort_by(cmp_ranked_spread_desc);
    }
    for (idx, item) in selected.iter_mut().enumerate() {
        item.merged_rank = idx + 1;
    }
    selected
}

/// Resolves R3a `fine_top_k` (`P0-B2`):
/// when `multi_cycle_packing_enabled == true`, ALWAYS returns at least `28` (`MULTI_CYCLE_FINE_TOP_K`)
/// so seats #4–28 receive fine sizing for disjoint multi-cycle packing — NEVER degrades to `3`!
pub fn resolve_r3a_fine_top_k(
    multi_cycle_packing_enabled: bool,
    requested_fine_top_k: Option<usize>,
) -> usize {
    if multi_cycle_packing_enabled {
        requested_fine_top_k.map_or(MULTI_CYCLE_FINE_TOP_K, |k| k.max(MULTI_CYCLE_FINE_TOP_K))
    } else {
        requested_fine_top_k
            .filter(|&k| k > 0)
            .unwrap_or(COMPACT_FINE_TOP_K)
    }
}

/// Mirror of `closure::R3aFilterReason` for standalone prep/post-processing without duplicating
/// `closure::select_r3a_seats`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SeatFilterReason {
    ScanCap,
    DuplicatePoolSet,
    RejectCachePool,
    RejectCacheOverlayWatermark,
    RejectCacheRoute,
    SeatCap,
    DeadlineExpired,
}

impl SeatFilterReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ScanCap => "scan_cap",
            Self::DuplicatePoolSet => "duplicate_pool_set",
            Self::RejectCachePool => "reject_cache_pool",
            Self::RejectCacheOverlayWatermark => "reject_cache_overlay_watermark",
            Self::RejectCacheRoute => "reject_cache_route",
            Self::SeatCap => "seat_cap",
            Self::DeadlineExpired => "deadline_expired",
        }
    }
}

/// Prepared R3a candidate ready to convert 1:1 into `closure::R3aSeatCandidateInput`.
#[derive(Debug, Clone, PartialEq)]
pub struct PreparedSeatCandidate {
    pub edge_ids: Vec<String>,
    pub pool_set_key: String,
    pub spread_bps: f64,
    /// Retired under `D1-F`: always `0`; ignored completely during seat selection.
    pub capacity_weth: BigUint,
    pub pre_filter_reason: Option<SeatFilterReason>,
    pub hops: usize,
    pub in_bucket_rank: usize,
    pub merged_rank: usize,
}

/// Inputs to [`prepare_r3a_seat_selection`].
pub struct R3aSeatPrepInput<'a> {
    pub ranked_candidates: &'a [RankedCycleCandidate],
    /// Optional per-candidate pre-filter reason (same length as `ranked_candidates`, or empty).
    pub pre_filter_reasons: &'a [Option<SeatFilterReason>],
    pub index: &'a EdgeTopologyIndex,
    pub active_quotes: &'a HashMap<String, (U256, U256)>,
    pub base_quotes: &'a HashMap<String, (U256, U256)>,
    /// Retained for source compatibility; ignored for seat ranking under `D1-F`.
    pub token_marks: &'a BTreeMap<Address, TokenMarkRate>,
    /// Retained for source compatibility; ignored for seat ranking under `D1-F`.
    pub weth_address: Address,
    pub disabled_edge_ids: &'a BTreeSet<String>,
    pub rejected_pool_instance_keys: &'a HashSet<String>,
    pub touched_instance_keys: &'a HashSet<String>,
    pub incumbent_route_edge_ids: Option<&'a [String]>,
    pub max_cycles: usize,
    pub distinct_scan_cap: usize,
    pub multi_cycle_packing_enabled: bool,
    pub requested_fine_top_k: Option<usize>,
}

/// Complete prepared payload feeding directly INTO `closure::select_r3a_seats` (`D1-F`, `P0-B2`, `P0-B7`, `P0-C7`).
#[derive(Debug, Clone, PartialEq)]
pub struct PreparedR3aSeatSelection {
    pub candidates: Vec<PreparedSeatCandidate>,
    pub max_cycles: usize,
    pub distinct_scan_cap: usize,
    /// Retired under `D1-F`: always `false`; ignored completely during seat selection.
    pub has_capacity: bool,
    pub fine_top_k: usize,
    pub incumbent_route_keys: Vec<String>,
    pub synthesized_incumbent: Option<PreparedSeatCandidate>,
    pub incumbent_explicitly_invalidated: bool,
    pub post_dedup_distinct_count: usize,
}

/// Default landing-probability prior (`5000 bps = 50%`) for any maker bit whose index is absent
/// from [`MakerBucketSeatConfig::maker_reliability_bps`].
pub const DEFAULT_MAKER_RELIABILITY_BPS: u16 = 5_000;

/// Bit 63 sentinel reserved for `(venue_key, canonical_token_pair)` keys that overflow the 63 exact
/// bit positions (`0..63`) in a `u64` `maker_mask`. Cycles carrying this bit NEVER qualify as
/// `top1_mask` (Bucket A multi-cycle grouping) and are routed to Bucket C single-seat ranking so
/// overflowed pairs never pack across unrelated pairs.
pub const MAKER_MASK_OVERFLOW_BIT: u64 = 1u64 << 63;

/// Per-frame maker bitmask and smoothed landing-reliability configuration for 3-bucket R3a seat
/// selection ([`prepare_r3a_seat_selection_with_maker_buckets`]).
#[derive(Debug, Clone)]
pub struct MakerBucketSeatConfig<'a> {
    pub edge_maker_mask: &'a HashMap<String, u64>,
    pub maker_reliability_bps: &'a [u16],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PrepCandidateDisposition {
    PostDedup,
    PreFiltered,
    DuplicatePoolSet,
    ScanCap,
}

#[derive(Debug, Clone)]
struct MakerBucketCandidate {
    orig_idx: usize,
    maker_mask: u64,
    ev_bps: f64,
    spread_bps: f64,
    counterparty_pools: Vec<String>,
    counterparty_key: String,
    pool_set_key: String,
}

fn compute_cycle_maker_mask(edge_ids: &[String], edge_maker_mask: &HashMap<String, u64>) -> u64 {
    edge_ids.iter().fold(0u64, |acc, eid| {
        acc | edge_maker_mask.get(eid).copied().unwrap_or(0)
    })
}

fn compute_joint_maker_weight(maker_mask: u64, maker_reliability_bps: &[u16]) -> f64 {
    let mut weight = 1.0_f64;
    let mut bits = maker_mask;
    while bits != 0 {
        let bit_idx = bits.trailing_zeros() as usize;
        bits &= bits - 1;
        let bps = maker_reliability_bps
            .get(bit_idx)
            .copied()
            .unwrap_or(DEFAULT_MAKER_RELIABILITY_BPS)
            .min(10_000);
        weight *= f64::from(bps) / 10_000.0;
    }
    weight
}

fn compute_ev_bps(spread_bps: f64, maker_mask: u64, maker_reliability_bps: &[u16]) -> f64 {
    if !spread_bps.is_finite() || spread_bps <= 0.0 {
        return 0.0;
    }
    let w = compute_joint_maker_weight(maker_mask, maker_reliability_bps);
    let ev = spread_bps * w;
    if ev.is_finite() && ev > 0.0 {
        ev
    } else {
        0.0
    }
}

fn extract_counterparty_public_pools(
    edge_ids: &[String],
    index: &EdgeTopologyIndex,
    edge_maker_mask: &HashMap<String, u64>,
    fallback_pool_set_key: &str,
) -> (Vec<String>, String) {
    let mut pools: Vec<String> = Vec::new();
    for eid in edge_ids {
        if edge_maker_mask.get(eid).copied().unwrap_or(0) == 0 {
            let pkey = index
                .get_edge(eid)
                .map(|e| e.instance_key.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(eid.as_str());
            pools.push(pkey.to_string());
        }
    }
    pools.sort_unstable();
    pools.dedup();
    let key = if pools.is_empty() {
        fallback_pool_set_key.to_string()
    } else {
        pools.join("|")
    };
    (pools, key)
}

fn cmp_maker_bucket_ev_desc(a: &MakerBucketCandidate, b: &MakerBucketCandidate) -> Ordering {
    b.ev_bps
        .total_cmp(&a.ev_bps)
        .then_with(|| b.spread_bps.total_cmp(&a.spread_bps))
        .then_with(|| a.orig_idx.cmp(&b.orig_idx))
}

/// Prepares ranked candidates, unified `pool_set_key`s, `fine_top_k`, and **post-dedup** Seat #1
/// incumbent synthesis to feed directly INTO `closure::select_r3a_seats` (ZERO duplication of
/// `select_r3a_seats` and ZERO capacity/depth influence under `D1-F`!).
///
/// Key `P0-B7` guarantee: checks whether `incumbent_route_edge_ids` survived same-pool dedup
/// **AFTER** `pool_set_key` deduplication and pre-filter checks. If the incumbent was absent OR
/// shadowed by another route sharing the same `pool_set_key`, synthesizes `synthesized_incumbent`
/// so `closure::select_r3a_seats` pins it directly to Seat #1 (`-1` sentinel)!
pub fn prepare_r3a_seat_selection(input: &R3aSeatPrepInput<'_>) -> PreparedR3aSeatSelection {
    prepare_r3a_seat_selection_with_maker_buckets(input, None)
}

/// Maker-reliability-aware 3-bucket R3a seat preparation feeding directly INTO
/// `closure::select_r3a_seats` while preserving 100% legacy behavior when `maker_buckets` is
/// `None` (or when no candidate contains a non-zero maker bit).
///
/// When `maker_buckets` is `Some(cfg)` and at least one candidate carries a non-zero
/// `cycle_maker_mask`:
/// 1. Computes each cycle's `cycle_maker_mask`, joint landing weight
///    `w = prod_{m in mask} (bps_m / 10000.0)` (default `5000 bps` per missing maker bit), and
///    expected spread `ev_bps = spread_bps * w`.
/// 2. Selects `top1_mask` among exact pure single makers (`mask.count_ones() == 1` and
///    `(mask & MAKER_MASK_OVERFLOW_BIT) == 0`) by highest positive candidate `ev_bps`.
/// 3. Strictly preserving Seat #1 incumbent (`P0-B7`), partitions `max_cycles` (default `28`)
///    across 3 guaranteed positive-EV buckets plus lossless backfill:
///    - **Bucket A** (`mask == top1_mask`, quota `min(12, max_cycles / 2)`): prioritizes disjoint
///      counterparty public pools (non-maker edges) so the top single `(venue_key, pair)`'s
///      distinct public unwind pools are guaranteed seats;
///    - **Bucket B** (`mask.count_ones() == 1 && (mask & MAKER_MASK_OVERFLOW_BIT) == 0 && mask != top1_mask`,
///      quota `min(8, max_cycles / 3)`): guarantees representation across distinct secondary
///      exact single `(venue_key, pair)` keys by best `ev_bps` desc and diversifies
///      `(maker_mask, counterparty_public_pool)`;
///    - **Bucket C** (`mask.count_ones() >= 2 || mask == 0 || (mask & MAKER_MASK_OVERFLOW_BIT) != 0`,
///      remaining quota, default `8`): ranks cross-maker, pure-public, and overflowed cycles by
///      `ev_bps` desc across distinct `pool_set_key`s;
///    - **Lossless backfill**: fills any unused bucket quota from remaining post-dedup survivors
///      by `ev_bps` desc up to `max_cycles`.
/// 4. Places the bucket-selected `<= max_cycles` seats first with `pre_filter_reason = None` and
///    marks unselected post-dedup survivors with `Some(SeatFilterReason::SeatCap)` so
///    `closure::select_r3a_seats` preserves the exact bucketed seat set and order while reporting
///    the full `distinct_pool_count`.
pub fn prepare_r3a_seat_selection_with_maker_buckets(
    input: &R3aSeatPrepInput<'_>,
    maker_buckets: Option<&MakerBucketSeatConfig<'_>>,
) -> PreparedR3aSeatSelection {
    // D1-F: token_marks, weth_address, and EdgeTopologyRecord::depth_score have ZERO influence
    // on candidate filtering, tie-breaking, seat admission, or ordering.
    let _ = (input.token_marks, input.weth_address);

    let scan_cap = if input.distinct_scan_cap == 0 {
        usize::MAX
    } else {
        input.distinct_scan_cap
    };

    let mut prepared = Vec::with_capacity(input.ranked_candidates.len());
    let mut dispositions = Vec::with_capacity(input.ranked_candidates.len());
    let mut seen_pool_sets: HashSet<String> = HashSet::with_capacity(input.ranked_candidates.len());
    let mut post_dedup_route_keys: HashSet<String> = HashSet::new();
    let mut post_dedup_distinct_count = 0usize;

    // A verified failure of one probe is not evidence against a fresh quote
    // in the opposite direction. Apply the same rule to ranked and pinned routes.
    let rejected_static = |eid: &str, edge: &EdgeTopologyRecord| {
        !input.active_quotes.contains_key(eid)
            && !input.touched_instance_keys.contains(&edge.instance_key)
            && !input.touched_instance_keys.contains(eid)
            && input.rejected_pool_instance_keys.contains(&edge.instance_key)
    };

    for (idx, cand) in input.ranked_candidates.iter().enumerate() {
        let pool_set_key = compute_pool_set_key(&cand.edge_ids, input.index);
        let pre_filter_reason = input.pre_filter_reasons.get(idx).copied().flatten().or_else(|| {
            (!input.rejected_pool_instance_keys.is_empty() && cand.edge_ids.iter().any(|eid| {
                input.index.get_edge(eid).is_some_and(|edge| rejected_static(eid, edge))
            })).then_some(SeatFilterReason::RejectCachePool)
        });

        // Mirror the exact same-pool dedup + scan-cap + pre-filter survival condition of
        // `closure::select_r3a_seats` so we know with 100% accuracy whether the incumbent
        // survived into `distinct` POST-DEDUP!
        let disp = if post_dedup_distinct_count >= scan_cap {
            PrepCandidateDisposition::ScanCap
        } else if !seen_pool_sets.insert(pool_set_key.clone()) {
            PrepCandidateDisposition::DuplicatePoolSet
        } else if pre_filter_reason.is_some() {
            PrepCandidateDisposition::PreFiltered
        } else {
            post_dedup_distinct_count += 1;
            post_dedup_route_keys.insert(canonical_cycle_route_key_compat(&cand.edge_ids));
            PrepCandidateDisposition::PostDedup
        };
        dispositions.push(disp);

        prepared.push(PreparedSeatCandidate {
            edge_ids: cand.edge_ids.clone(),
            pool_set_key,
            spread_bps: cand.spread_bps,
            capacity_weth: BigUint::from(0u32),
            pre_filter_reason,
            hops: cand.hops,
            in_bucket_rank: cand.in_bucket_rank,
            merged_rank: cand.merged_rank,
        });
    }

    // Post-dedup incumbent validation & synthesis (`victim-evaluator.ts:L2904-L2953`, `P0-B7`).
    let mut incumbent_route_keys = Vec::new();
    let mut synthesized_incumbent = None;
    let mut incumbent_explicitly_invalidated = false;

    if let Some(inc_edges) = input.incumbent_route_edge_ids.filter(|e| e.len() >= 2) {
        let inc_route_key = canonical_cycle_route_key_compat(inc_edges);
        let mut can_synthesize = true;
        let mut prod_num = BigUint::from(1u32);
        let mut prod_den = BigUint::from(1u32);

        for eid in inc_edges {
            let Some(edge_rec) = input.index.get_edge(eid) else {
                incumbent_explicitly_invalidated = true;
                can_synthesize = false;
                break;
            };
            if input.disabled_edge_ids.contains(eid) {
                incumbent_explicitly_invalidated = true;
                can_synthesize = false;
                break;
            }
            if rejected_static(eid, edge_rec) {
                incumbent_explicitly_invalidated = true;
                can_synthesize = false;
                break;
            }
            let q = input
                .active_quotes
                .get(eid)
                .or_else(|| input.base_quotes.get(eid))
                .copied();
            let Some((amt_in, amt_out)) = q.filter(|(i, o)| !i.is_zero() && !o.is_zero()) else {
                can_synthesize = false;
                break;
            };
            prod_num *= u256_to_biguint(amt_out);
            prod_den *= u256_to_biguint(amt_in);
        }

        if !incumbent_explicitly_invalidated {
            incumbent_route_keys.push(inc_route_key.clone());
            let already_in_post_dedup = post_dedup_route_keys.contains(&inc_route_key);
            if can_synthesize && !already_in_post_dedup && prod_den.bits() > 0 {
                let spot_bps = if prod_num > prod_den {
                    let diff = (&prod_num - &prod_den) * BigUint::from(10_000u32);
                    let bps = biguint_ratio_f64(&diff, &prod_den).trunc();
                    if bps.is_finite() && bps > 0.0 {
                        bps
                    } else {
                        1.0
                    }
                } else {
                    1.0
                };
                let inc_vec = inc_edges.to_vec();
                let inc_pool_set_key = compute_pool_set_key(&inc_vec, input.index);
                synthesized_incumbent = Some(PreparedSeatCandidate {
                    edge_ids: inc_vec,
                    pool_set_key: inc_pool_set_key,
                    spread_bps: spot_bps,
                    capacity_weth: BigUint::from(0u32),
                    pre_filter_reason: None,
                    hops: inc_edges.len(),
                    in_bucket_rank: 1,
                    merged_rank: 1,
                });
            }
        }
    }

    let fine_top_k = resolve_r3a_fine_top_k(
        input.multi_cycle_packing_enabled,
        input.requested_fine_top_k,
    );

    if let Some(maker_cfg) = maker_buckets {
        let mut survivors: Vec<MakerBucketCandidate> = Vec::with_capacity(post_dedup_distinct_count);
        let mut has_nonzero_maker = synthesized_incumbent.as_ref().is_some_and(|s| {
            compute_cycle_maker_mask(&s.edge_ids, maker_cfg.edge_maker_mask) != 0
        });

        for (idx, disp) in dispositions.iter().enumerate() {
            if *disp != PrepCandidateDisposition::PostDedup {
                continue;
            }
            let cand = &prepared[idx];
            let maker_mask = compute_cycle_maker_mask(&cand.edge_ids, maker_cfg.edge_maker_mask);
            if maker_mask != 0 {
                has_nonzero_maker = true;
            }
            let ev_bps =
                compute_ev_bps(cand.spread_bps, maker_mask, maker_cfg.maker_reliability_bps);
            let (counterparty_pools, counterparty_key) = extract_counterparty_public_pools(
                &cand.edge_ids,
                input.index,
                maker_cfg.edge_maker_mask,
                &cand.pool_set_key,
            );
            survivors.push(MakerBucketCandidate {
                orig_idx: idx,
                maker_mask,
                ev_bps,
                spread_bps: cand.spread_bps,
                counterparty_pools,
                counterparty_key,
                pool_set_key: cand.pool_set_key.clone(),
            });
        }

        if has_nonzero_maker && !survivors.is_empty() && input.max_cycles > 0 {
            // 1. Select `top1_mask` among exact pure single makers (`mask.count_ones() == 1` and
            //    `(mask & MAKER_MASK_OVERFLOW_BIT) == 0`) with strictly positive `ev_bps`, ranked
            //    by each maker-pair's best candidate `ev_bps` desc. Bit 63 (`MAKER_MASK_OVERFLOW_BIT`)
            //    NEVER qualifies as `top1_mask` so overflowed pairs never pack across unrelated pairs.
            let mut best_single_by_mask: BTreeMap<u64, (f64, f64, usize)> = BTreeMap::new();
            for s in &survivors {
                if s.maker_mask.count_ones() == 1
                    && (s.maker_mask & MAKER_MASK_OVERFLOW_BIT) == 0
                    && s.ev_bps > 0.0
                {
                    let cand_key = (s.ev_bps, s.spread_bps, s.orig_idx);
                    best_single_by_mask
                        .entry(s.maker_mask)
                        .and_modify(|prev| {
                            if cand_key.0.total_cmp(&prev.0) == Ordering::Greater
                                || (cand_key.0.total_cmp(&prev.0) == Ordering::Equal
                                    && (cand_key.1.total_cmp(&prev.1) == Ordering::Greater
                                        || (cand_key.1.total_cmp(&prev.1) == Ordering::Equal
                                            && cand_key.2 < prev.2)))
                            {
                                *prev = cand_key;
                            }
                        })
                        .or_insert(cand_key);
                }
            }
            let top1_mask: Option<u64> = best_single_by_mask
                .iter()
                .max_by(|(m_a, a), (m_b, b)| {
                    a.0.total_cmp(&b.0)
                        .then_with(|| a.1.total_cmp(&b.1))
                        .then_with(|| b.2.cmp(&a.2))
                        .then_with(|| m_b.cmp(m_a))
                })
                .map(|(&mask, _)| mask);

            // 2. Partition `total_budget` across Bucket A / Bucket B / Bucket C (still reserving
            //    Seat #1 for `synthesized_incumbent` or any surviving incumbent in `P0-B7`).
            let total_budget = input.max_cycles.min(scan_cap);
            let synth_reserved = usize::from(synthesized_incumbent.is_some() && total_budget > 0);
            let candidate_budget = total_budget.saturating_sub(synth_reserved);

            let (bucket_a_quota, bucket_b_quota, bucket_c_quota) = if total_budget == 1 {
                if top1_mask.is_some() {
                    (1usize, 0usize, 0usize)
                } else {
                    (0usize, 0usize, 1usize)
                }
            } else {
                let a_q = 12usize.min(total_budget / 2);
                let b_q = 8usize.min(total_budget / 3);
                let c_q = total_budget.saturating_sub(a_q).saturating_sub(b_q);
                (a_q, b_q, c_q)
            };

            let mut picked = vec![false; survivors.len()];
            let mut selected_surv_order: Vec<usize> = Vec::with_capacity(candidate_budget);
            let mut a_picked = 0usize;
            let mut b_picked = 0usize;
            let mut c_picked = 0usize;
            let mut seen_a_pub_pools: HashSet<String> = HashSet::new();
            let mut seen_a_counterparty_keys: HashSet<String> = HashSet::new();
            let mut seen_b_makers: HashSet<u64> = HashSet::new();
            let mut seen_b_maker_pub: HashSet<(u64, String)> = HashSet::new();
            let mut seen_c_pool_sets: HashSet<String> = HashSet::new();

            let mut record_incumbent_bucket =
                |mask: u64, cp_pools: &[String], cp_key: &str, pset_key: &str| {
                    let is_exact_single =
                        mask.count_ones() == 1 && (mask & MAKER_MASK_OVERFLOW_BIT) == 0;
                    if is_exact_single && Some(mask) == top1_mask {
                        a_picked += 1;
                        for p in cp_pools {
                            seen_a_pub_pools.insert(p.clone());
                        }
                        seen_a_counterparty_keys.insert(cp_key.to_string());
                    } else if is_exact_single {
                        b_picked += 1;
                        seen_b_makers.insert(mask);
                        seen_b_maker_pub.insert((mask, cp_key.to_string()));
                    } else {
                        c_picked += 1;
                        seen_c_pool_sets.insert(pset_key.to_string());
                    }
                };

            if synth_reserved == 1 {
                if let Some(ref synth) = synthesized_incumbent {
                    let s_mask =
                        compute_cycle_maker_mask(&synth.edge_ids, maker_cfg.edge_maker_mask);
                    let (s_pools, s_cp_key) = extract_counterparty_public_pools(
                        &synth.edge_ids,
                        input.index,
                        maker_cfg.edge_maker_mask,
                        &synth.pool_set_key,
                    );
                    record_incumbent_bucket(s_mask, &s_pools, &s_cp_key, &synth.pool_set_key);
                }
            } else if !incumbent_route_keys.is_empty() && candidate_budget > 0 {
                let inc_set: HashSet<&str> =
                    incumbent_route_keys.iter().map(String::as_str).collect();
                for (si, s) in survivors.iter().enumerate() {
                    if selected_surv_order.len() >= candidate_budget {
                        break;
                    }
                    let rkey = canonical_cycle_route_key_compat(&prepared[s.orig_idx].edge_ids);
                    if inc_set.contains(rkey.as_str()) {
                        picked[si] = true;
                        selected_surv_order.push(si);
                        record_incumbent_bucket(
                            s.maker_mask,
                            &s.counterparty_pools,
                            &s.counterparty_key,
                            &s.pool_set_key,
                        );
                    }
                }
            }

            // 3. Order survivors by `ev_bps` DESC (tie-breaking on `spread_bps` DESC, `orig_idx` ASC).
            let mut all_by_ev: Vec<usize> = (0..survivors.len()).collect();
            all_by_ev.sort_by(|&ia, &ib| cmp_maker_bucket_ev_desc(&survivors[ia], &survivors[ib]));

            let mut bucket_a_pos: Vec<usize> = Vec::new();
            let mut bucket_b_pos: Vec<usize> = Vec::new();
            let mut bucket_c_pos: Vec<usize> = Vec::new();
            for &si in &all_by_ev {
                let s = &survivors[si];
                if s.ev_bps <= 0.0 {
                    continue;
                }
                let is_exact_single = s.maker_mask.count_ones() == 1
                    && (s.maker_mask & MAKER_MASK_OVERFLOW_BIT) == 0;
                if is_exact_single && Some(s.maker_mask) == top1_mask {
                    bucket_a_pos.push(si);
                } else if is_exact_single {
                    bucket_b_pos.push(si);
                } else {
                    bucket_c_pos.push(si);
                }
            }

            // Bucket A (top1 pure single maker):
            //   Pass A1: mutually disjoint counterparty public pools (guarantees 6-7 distinct public unwinds!)
            //   Pass A2: distinct counterparty public pool sets
            //   Pass A3: remaining Bucket A candidates by `ev_bps` desc
            for &si in &bucket_a_pos {
                if a_picked >= bucket_a_quota || selected_surv_order.len() >= candidate_budget {
                    break;
                }
                if picked[si] {
                    continue;
                }
                let s = &survivors[si];
                if !s.counterparty_pools.is_empty()
                    && s.counterparty_pools
                        .iter()
                        .all(|p| !seen_a_pub_pools.contains(p))
                {
                    picked[si] = true;
                    selected_surv_order.push(si);
                    a_picked += 1;
                    for p in &s.counterparty_pools {
                        seen_a_pub_pools.insert(p.clone());
                    }
                    seen_a_counterparty_keys.insert(s.counterparty_key.clone());
                }
            }
            for &si in &bucket_a_pos {
                if a_picked >= bucket_a_quota || selected_surv_order.len() >= candidate_budget {
                    break;
                }
                if picked[si] {
                    continue;
                }
                let s = &survivors[si];
                if seen_a_counterparty_keys.insert(s.counterparty_key.clone()) {
                    picked[si] = true;
                    selected_surv_order.push(si);
                    a_picked += 1;
                    for p in &s.counterparty_pools {
                        seen_a_pub_pools.insert(p.clone());
                    }
                }
            }
            for &si in &bucket_a_pos {
                if a_picked >= bucket_a_quota || selected_surv_order.len() >= candidate_budget {
                    break;
                }
                if !picked[si] {
                    picked[si] = true;
                    selected_surv_order.push(si);
                    a_picked += 1;
                }
            }

            // Bucket B (remaining pure single makers `mask.count_ones() == 1 && mask != top1_mask`):
            //   Pass B1: 1 best-EV seat per distinct single maker (protects Metric / ElZorro / Wilbrr)
            //   Pass B2: distinct `(maker_mask, counterparty_public_pool)` by `ev_bps` desc
            //   Pass B3: remaining Bucket B candidates by `ev_bps` desc
            for &si in &bucket_b_pos {
                if b_picked >= bucket_b_quota || selected_surv_order.len() >= candidate_budget {
                    break;
                }
                if picked[si] {
                    continue;
                }
                let s = &survivors[si];
                if seen_b_makers.insert(s.maker_mask) {
                    picked[si] = true;
                    selected_surv_order.push(si);
                    b_picked += 1;
                    seen_b_maker_pub.insert((s.maker_mask, s.counterparty_key.clone()));
                }
            }
            for &si in &bucket_b_pos {
                if b_picked >= bucket_b_quota || selected_surv_order.len() >= candidate_budget {
                    break;
                }
                if picked[si] {
                    continue;
                }
                let s = &survivors[si];
                if seen_b_maker_pub.insert((s.maker_mask, s.counterparty_key.clone())) {
                    picked[si] = true;
                    selected_surv_order.push(si);
                    b_picked += 1;
                }
            }
            for &si in &bucket_b_pos {
                if b_picked >= bucket_b_quota || selected_surv_order.len() >= candidate_budget {
                    break;
                }
                if !picked[si] {
                    picked[si] = true;
                    selected_surv_order.push(si);
                    b_picked += 1;
                }
            }

            // Bucket C (cross-maker `mask.count_ones() >= 2` and pure-public `mask == 0`):
            //   Rank by `ev_bps` desc across distinct `pool_set_key`s.
            for &si in &bucket_c_pos {
                if c_picked >= bucket_c_quota || selected_surv_order.len() >= candidate_budget {
                    break;
                }
                if picked[si] {
                    continue;
                }
                let s = &survivors[si];
                if seen_c_pool_sets.insert(s.pool_set_key.clone()) {
                    picked[si] = true;
                    selected_surv_order.push(si);
                    c_picked += 1;
                }
            }

            // Lossless backfill: fill any unused bucket quota up to `candidate_budget` from
            // remaining post-dedup survivors strictly by `ev_bps` desc (positive-EV before 0-EV).
            for &si in &all_by_ev {
                if selected_surv_order.len() >= candidate_budget {
                    break;
                }
                if !picked[si] {
                    picked[si] = true;
                    selected_surv_order.push(si);
                }
            }

            // 4. Reassemble `prepared` in exact bucket priority order with unselected post-dedup
            //    survivors marked `SeatCap` so `closure::select_r3a_seats` preserves the exact
            //    bucket-guaranteed seat list & order while reporting full `distinct_pool_count`.
            let mut reordered = Vec::with_capacity(prepared.len());
            for &si in &selected_surv_order {
                let mut c = prepared[survivors[si].orig_idx].clone();
                c.pre_filter_reason = None;
                reordered.push(c);
            }
            for (idx, disp) in dispositions.iter().enumerate() {
                if *disp == PrepCandidateDisposition::PreFiltered {
                    reordered.push(prepared[idx].clone());
                }
            }
            for &si in &all_by_ev {
                if !picked[si] {
                    let mut c = prepared[survivors[si].orig_idx].clone();
                    c.pre_filter_reason = Some(SeatFilterReason::SeatCap);
                    reordered.push(c);
                }
            }
            for (idx, disp) in dispositions.iter().enumerate() {
                if *disp == PrepCandidateDisposition::DuplicatePoolSet {
                    let mut c = prepared[idx].clone();
                    c.pre_filter_reason = Some(SeatFilterReason::DuplicatePoolSet);
                    reordered.push(c);
                }
            }
            for (idx, disp) in dispositions.iter().enumerate() {
                if *disp == PrepCandidateDisposition::ScanCap {
                    let mut c = prepared[idx].clone();
                    c.pre_filter_reason = Some(SeatFilterReason::ScanCap);
                    reordered.push(c);
                }
            }
            prepared = reordered;
        }
    }

    PreparedR3aSeatSelection {
        candidates: prepared,
        max_cycles: input.max_cycles,
        distinct_scan_cap: input.distinct_scan_cap,
        has_capacity: false,
        fine_top_k,
        incumbent_route_keys,
        synthesized_incumbent,
        incumbent_explicitly_invalidated,
        post_dedup_distinct_count,
    }
}

/// Per-candidate fact emitted after consuming `closure::select_r3a_seats` output (`P0-D2`, `P0-C7`).
#[derive(Debug, Clone, PartialEq)]
pub struct FinalizedEnumCandidateFact {
    pub edge_ids: Vec<String>,
    pub hops: usize,
    pub in_bucket_rank: usize,
    pub merged_rank: usize,
    pub spread_bps: f64,
    pub selected: bool,
    pub filter_reason: Option<SeatFilterReason>,
}

/// Finalized R3a seat list consumed FROM `closure::select_r3a_seats` (`P0-B2`, `P0-B7`).
#[derive(Debug, Clone, PartialEq)]
pub struct FinalizedR3aSeats {
    pub selected_seats: Vec<PreparedSeatCandidate>,
    pub fine_top_k: usize,
    pub prior_incumbent_reevaluated: bool,
    pub incumbent_seat_index: Option<usize>,
    pub enum_candidate_facts: Vec<FinalizedEnumCandidateFact>,
}

/// Post-processes the exact `(selected_indices, filter_reasons)` output returned by
/// `closure::select_r3a_seats` (`-1` denotes `prep.synthesized_incumbent`).
pub fn post_process_r3a_seats(
    prep: &PreparedR3aSeatSelection,
    selected_indices: &[i32],
    filter_reasons: &[Option<SeatFilterReason>],
) -> FinalizedR3aSeats {
    let mut selected_seats = Vec::with_capacity(selected_indices.len());
    let mut selected_orig_set: HashSet<usize> = HashSet::with_capacity(selected_indices.len());

    for &raw_idx in selected_indices {
        if raw_idx == -1 {
            if let Some(ref synth) = prep.synthesized_incumbent {
                selected_seats.push(synth.clone());
            }
        } else if raw_idx >= 0 {
            let idx = raw_idx as usize;
            if let Some(cand) = prep.candidates.get(idx) {
                selected_orig_set.insert(idx);
                selected_seats.push(cand.clone());
            }
        }
    }

    let incumbent_key_set: HashSet<&str> = prep
        .incumbent_route_keys
        .iter()
        .map(String::as_str)
        .collect();
    let incumbent_seat_index = if incumbent_key_set.is_empty() {
        None
    } else {
        selected_seats.iter().position(|seat| {
            let rkey = canonical_cycle_route_key_compat(&seat.edge_ids);
            incumbent_key_set.contains(rkey.as_str())
        })
    };
    let prior_incumbent_reevaluated = incumbent_seat_index.is_some();

    let enum_candidate_facts = prep
        .candidates
        .iter()
        .enumerate()
        .map(|(idx, c)| {
            let selected = selected_orig_set.contains(&idx);
            let reason = if selected {
                None
            } else {
                filter_reasons.get(idx).copied().flatten()
            };
            FinalizedEnumCandidateFact {
                edge_ids: c.edge_ids.clone(),
                hops: c.hops,
                in_bucket_rank: c.in_bucket_rank,
                merged_rank: c.merged_rank,
                spread_bps: c.spread_bps,
                selected,
                filter_reason: reason,
            }
        })
        .collect();

    FinalizedR3aSeats {
        selected_seats,
        fine_top_k: prep.fine_top_k,
        prior_incumbent_reevaluated,
        incumbent_seat_index,
        enum_candidate_facts,
    }
}

// ============================================================================
// 4. Multi-Cycle `0x16` Packing + Curve `extraResourcePools` + `P0-02` Version Union
// ============================================================================

/// Per-opportunity quote dependency versions carried by single cycles and unioned across
/// packed `0x16` multi-cycle bundles (`P0-02`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct QuoteDependencyVersions {
    /// `venue_key -> monotonic venueQuoteVersion` ONLY for venues actually used by this opportunity.
    pub pinned_venue_versions: BTreeMap<String, u64>,
    /// `shared_contract_address -> monotonic sharedStateVersion` ONLY for shared contracts actually used.
    pub shared_state_versions: BTreeMap<Address, u64>,
}

/// Fail-closed conflict error when attempting to union incompatible dependency versions across
/// packed cycles (`P0-02`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuoteVersionConflict {
    VenueVersionMismatch {
        venue_key: String,
        existing_version: u64,
        incoming_version: u64,
    },
    SharedStateVersionMismatch {
        contract: Address,
        existing_version: u64,
        incoming_version: u64,
    },
}

impl fmt::Display for QuoteVersionConflict {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::VenueVersionMismatch {
                venue_key,
                existing_version,
                incoming_version,
            } => write!(
                f,
                "venue version conflict for {venue_key}: {existing_version} != {incoming_version}"
            ),
            Self::SharedStateVersionMismatch {
                contract,
                existing_version,
                incoming_version,
            } => write!(
                f,
                "shared state version conflict for {contract:#x}: {existing_version} != {incoming_version}"
            ),
        }
    }
}

impl std::error::Error for QuoteVersionConflict {}

impl QuoteDependencyVersions {
    /// Computes the exact union of `(pinned_venue_versions, shared_state_versions)` across
    /// all packed cycles (`P0-02`). Fails closed on any conflicting version for the same key.
    pub fn union_all(items: &[&Self]) -> Result<Self, QuoteVersionConflict> {
        let mut merged = Self::default();
        for item in items {
            for (vk, &ver) in &item.pinned_venue_versions {
                match merged.pinned_venue_versions.get(vk) {
                    Some(&existing) if existing != ver => {
                        return Err(QuoteVersionConflict::VenueVersionMismatch {
                            venue_key: vk.clone(),
                            existing_version: existing,
                            incoming_version: ver,
                        });
                    }
                    Some(_) => {}
                    None => {
                        merged.pinned_venue_versions.insert(vk.clone(), ver);
                    }
                }
            }
            for (&addr, &ver) in &item.shared_state_versions {
                match merged.shared_state_versions.get(&addr) {
                    Some(&existing) if existing != ver => {
                        return Err(QuoteVersionConflict::SharedStateVersionMismatch {
                            contract: addr,
                            existing_version: existing,
                            incoming_version: ver,
                        });
                    }
                    Some(_) => {}
                    None => {
                        merged.shared_state_versions.insert(addr, ver);
                    }
                }
            }
        }
        Ok(merged)
    }
}

/// Directed PropAMM pool usage within a packable cycle candidate (`U2`).
///
/// Under mutually disjoint public pools and non-PropAMM write-conflict resources, up to
/// [`MAX_SHARED_PROP_AMM_PACK`] (7) cycles may share the same `pool_key` ONLY when they traverse
/// it in the **exact same** `(token_in, token_out)` direction.
///
/// `write_conflict_resources` records write-conflicting resources owned by this PropAMM leg
/// (`edge.conflict_resources`, strictly excluding read-only `edge.resources`). Cycles sharing
/// the **same** `pool_key` in the **same** direction share those leg-local write resources cleanly;
/// any **different** PropAMM pool or **public** leg colliding on a shared vault/extra resource is
/// strictly rejected!
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PropAmmLegUsage {
    pub pool_key: String,
    pub token_in: Address,
    pub token_out: Address,
    pub write_conflict_resources: Vec<String>,
}

/// Flashloan provider/pool borrow metadata for cumulative shared borrow-cap enforcement (`U2`).
///
/// Keyed by `(provider_key.trim().to_ascii_lowercase(), borrow_token)`: across all cycles packed
/// into a single `0x16` wave, cumulative `sum(borrow_amount_in)` MUST NOT exceed the effective
/// available flashloan cap (`min` of declared `available_borrow_cap` values for that key).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlashloanBorrowUsage {
    pub provider_key: String,
    pub borrow_token: Address,
    pub borrow_amount_in: U256,
    pub available_borrow_cap: Option<U256>,
}

/// Partitioned write-conflict resources and directed PropAMM legs extracted for a cycle (`U2`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CyclePackResources {
    /// Primary physical pool keys (`instance_key`) of non-PropAMM (public) legs.
    pub primary_public_pools: Vec<String>,
    /// Extra write-conflicting resources (`conflict_resources`, e.g. Curve `extraResourcePools`,
    /// shared vaults) of non-PropAMM legs — strictly excluding read-only `edgeRec.resources`.
    pub extra_public_conflict_resources: Vec<String>,
    /// Directed PropAMM legs eligible for same-direction sequential sharing (`<= 7` cycles).
    pub prop_amm_legs: Vec<PropAmmLegUsage>,
}

impl CyclePackResources {
    /// Returns the deduplicated, sorted non-PropAMM write-conflict resource list.
    pub fn all_public_conflict_resources(&self) -> Vec<String> {
        let mut set = BTreeSet::new();
        for p in &self.primary_public_pools {
            if !p.is_empty() {
                set.insert(p.clone());
            }
        }
        for ep in &self.extra_public_conflict_resources {
            if !ep.is_empty() {
                set.insert(ep.clone());
            }
        }
        set.into_iter().collect()
    }
}

/// Stateful compatibility ledger enforcing all U2 `0x16` multi-cycle packing invariants:
/// 1. Mutually disjoint public pools & non-PropAMM write-conflict resources (incl. Curve
///    `extraResourcePools` & shared vaults);
/// 2. Same-direction shared PropAMM sequential packing (`<= MAX_SHARED_PROP_AMM_PACK = 7` cycles
///    per PropAMM pool), STRICTLY forbidding opposite-direction use and `>= 8` cycles;
/// 3. Zero cross-pool write-resource collisions (public vs PropAMM or PropAMM A vs PropAMM B
///    sharing a vault / Curve basepool);
/// 4. Cumulative shared flashloan borrow cap per `(provider_key, borrow_token)`:
///    `sum(borrow_amount_in) <= min(available_borrow_cap)` (fail-closed on overflow or cap `0`).
#[derive(Debug, Clone, Default)]
pub struct PackCompatibilityLedger {
    claimed_public: HashSet<String>,
    claimed_prop_amm: HashMap<String, (Address, Address, usize)>,
    prop_amm_resource_owners: HashMap<String, HashSet<String>>,
    flashloan_borrowed: HashMap<(String, Address), (U256, Option<U256>)>,
}

type ValidatedPropAmmLegs<'a> = (
    HashMap<&'a str, (Address, Address)>,
    HashMap<&'a str, BTreeSet<&'a str>>,
);

impl PackCompatibilityLedger {
    pub fn new() -> Self {
        Self::default()
    }

    fn validate_and_collect_prop_legs<'a>(
        prop_amm_legs: &'a [PropAmmLegUsage],
    ) -> Option<ValidatedPropAmmLegs<'a>> {
        let mut cand_prop_dirs: HashMap<&'a str, (Address, Address)> =
            HashMap::with_capacity(prop_amm_legs.len());
        let mut cand_prop_wrs: HashMap<&'a str, BTreeSet<&'a str>> =
            HashMap::with_capacity(prop_amm_legs.len());
        for leg in prop_amm_legs {
            if leg.pool_key.is_empty() || leg.token_in == leg.token_out {
                return None;
            }
            if let Some(&(prev_in, prev_out)) = cand_prop_dirs.get(leg.pool_key.as_str()) {
                if prev_in != leg.token_in || prev_out != leg.token_out {
                    return None;
                }
            } else {
                cand_prop_dirs.insert(leg.pool_key.as_str(), (leg.token_in, leg.token_out));
            }
            let wr_set = cand_prop_wrs.entry(leg.pool_key.as_str()).or_default();
            wr_set.insert(leg.pool_key.as_str());
            for wr in &leg.write_conflict_resources {
                if !wr.is_empty() {
                    wr_set.insert(wr.as_str());
                }
            }
        }
        Some((cand_prop_dirs, cand_prop_wrs))
    }

    /// Returns `true` iff a cycle with `(public_conflict_resources, prop_amm_legs, flashloan)`
    /// can be safely admitted into the current pack without violating any U2 invariant.
    pub fn can_admit(
        &self,
        public_conflict_resources: &[String],
        prop_amm_legs: &[PropAmmLegUsage],
        flashloan: Option<&FlashloanBorrowUsage>,
    ) -> bool {
        let has_public = public_conflict_resources.iter().any(|r| !r.is_empty());
        if !has_public && prop_amm_legs.is_empty() {
            return false;
        }
        let Some((cand_prop_dirs, cand_prop_wrs)) = Self::validate_and_collect_prop_legs(prop_amm_legs)
        else {
            return false;
        };

        for r in public_conflict_resources {
            if r.is_empty() {
                continue;
            }
            if self.claimed_public.contains(r.as_str())
                || self.claimed_prop_amm.contains_key(r.as_str())
                || self.prop_amm_resource_owners.contains_key(r.as_str())
            {
                return false;
            }
        }

        for (&pk, &(t_in, t_out)) in &cand_prop_dirs {
            if self.claimed_public.contains(pk) {
                return false;
            }
            if let Some(&(prev_in, prev_out, count)) = self.claimed_prop_amm.get(pk) {
                if prev_in != t_in || prev_out != t_out {
                    return false;
                }
                if count >= MAX_SHARED_PROP_AMM_PACK {
                    return false;
                }
            }
            if let Some(wr_set) = cand_prop_wrs.get(pk) {
                for &wr in wr_set {
                    if self.claimed_public.contains(wr) {
                        return false;
                    }
                    if let Some(owners) = self.prop_amm_resource_owners.get(wr) {
                        if owners.iter().any(|o| o.as_str() != pk) {
                            return false;
                        }
                    }
                }
            }
        }

        if let Some(fl) = flashloan {
            let prov = fl.provider_key.trim();
            if !prov.is_empty() {
                let key = (prov.to_ascii_lowercase(), fl.borrow_token);
                let (prev_sum, prev_cap) = self
                    .flashloan_borrowed
                    .get(&key)
                    .copied()
                    .unwrap_or((U256::ZERO, None));
                let Some(next_sum) = prev_sum.checked_add(fl.borrow_amount_in) else {
                    return false;
                };
                let effective_cap = match (prev_cap, fl.available_borrow_cap) {
                    (Some(a), Some(b)) => Some(a.min(b)),
                    (Some(a), None) | (None, Some(a)) => Some(a),
                    (None, None) => None,
                };
                if let Some(cap) = effective_cap {
                    if next_sum > cap {
                        return false;
                    }
                }
            }
        }

        true
    }

    /// Atomically checks [`Self::can_admit`] and, if allowed, commits this cycle's resources,
    /// PropAMM directions/counts, and cumulative flashloan borrow usage into the ledger.
    pub fn try_admit(
        &mut self,
        public_conflict_resources: &[String],
        prop_amm_legs: &[PropAmmLegUsage],
        flashloan: Option<&FlashloanBorrowUsage>,
    ) -> bool {
        if !self.can_admit(public_conflict_resources, prop_amm_legs, flashloan) {
            return false;
        }
        let Some((cand_prop_dirs, cand_prop_wrs)) = Self::validate_and_collect_prop_legs(prop_amm_legs)
        else {
            return false;
        };

        for r in public_conflict_resources {
            if !r.is_empty() {
                self.claimed_public.insert(r.clone());
            }
        }
        for (&pk, &(t_in, t_out)) in &cand_prop_dirs {
            self.claimed_prop_amm
                .entry(pk.to_string())
                .and_modify(|(_, _, count)| *count += 1)
                .or_insert((t_in, t_out, 1));
            self.prop_amm_resource_owners
                .entry(pk.to_string())
                .or_default()
                .insert(pk.to_string());
            if let Some(wr_set) = cand_prop_wrs.get(pk) {
                for &wr in wr_set {
                    self.prop_amm_resource_owners
                        .entry(wr.to_string())
                        .or_default()
                        .insert(pk.to_string());
                }
            }
        }
        if let Some(fl) = flashloan {
            let prov = fl.provider_key.trim();
            if !prov.is_empty() {
                let key = (prov.to_ascii_lowercase(), fl.borrow_token);
                let (prev_sum, prev_cap) = self
                    .flashloan_borrowed
                    .get(&key)
                    .copied()
                    .unwrap_or((U256::ZERO, None));
                if let Some(next_sum) = prev_sum.checked_add(fl.borrow_amount_in) {
                    let effective_cap = match (prev_cap, fl.available_borrow_cap) {
                        (Some(a), Some(b)) => Some(a.min(b)),
                        (Some(a), None) | (None, Some(a)) => Some(a),
                        (None, None) => None,
                    };
                    self.flashloan_borrowed.insert(key, (next_sum, effective_cap));
                }
            }
        }
        true
    }
}

/// Candidate WETH cycle eligible for `0x16 TRY_SUBSCRIPT` multi-cycle packing (`P0-B2`, `P0-C5`, `P0-02`, `U2`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackableCycleCandidate {
    pub cycle_index: usize,
    pub edge_ids: Vec<String>,
    /// Primary non-PropAMM (public) pool keys (`instance_key`s of public edges in this cycle).
    pub primary_pools: Vec<String>,
    /// Additional write-conflict resources (e.g. Curve `extraResourcePools`, underlying basepools, shared vaults).
    pub extra_resource_pools: Vec<String>,
    /// Directed PropAMM leg usages (`<= MAX_SHARED_PROP_AMM_PACK = 7` same-direction sharing under
    /// mutually disjoint public pools).
    pub prop_amm_legs: Vec<PropAmmLegUsage>,
    /// Optional flashloan borrow usage for cumulative shared flashloan borrow-cap checks (`U2`).
    pub flashloan_borrow: Option<FlashloanBorrowUsage>,
    pub profit_token: Address,
    pub amount_in_weth: U256,
    pub gross_profit_weth: U256,
    pub est_net_wei: U256,
    pub gas_used: u64,
    pub pre_refund_inner_gas_used: Option<u64>,
    pub standalone_tx_gas_measured: bool,
    /// Exact count of zero bytes in `execute_calldata` (for intrinsic gas math).
    pub calldata_zero_bytes: usize,
    /// Exact count of non-zero bytes in `execute_calldata` (for intrinsic gas math).
    pub calldata_nonzero_bytes: usize,
    /// Authoritative per-cycle quote dependency versions (`P0-02`).
    pub quote_dependencies: QuoteDependencyVersions,
}

impl PackableCycleCandidate {
    /// Collects the complete normalized non-PropAMM write-conflict resource set
    /// (`primary_pools ∪ extra_resource_pools`).
    pub fn all_conflict_resources(&self) -> BTreeSet<String> {
        let mut set = BTreeSet::new();
        for p in &self.primary_pools {
            if !p.is_empty() {
                set.insert(p.clone());
            }
        }
        for ep in &self.extra_resource_pools {
            if !ep.is_empty() {
                set.insert(ep.clone());
            }
        }
        set
    }

    /// Returns `true` if this candidate carries at least one public write-conflict resource or PropAMM leg.
    #[inline]
    pub fn has_any_conflict_resource(&self) -> bool {
        !self.all_conflict_resources().is_empty() || !self.prop_amm_legs.is_empty()
    }
}

/// Collects true write-conflicting resources (`instance_key` + `conflict_resources`, preserving
/// Curve `extraResourcePools` & shared vaults) while **dropping** read-only passive/oracle
/// `edgeRec.resources` so read-only resources never falsely block `0x16` multi-cycle packing (`U2`).
pub fn collect_cycle_conflict_resources(
    edge_ids: &[String],
    index: &EdgeTopologyIndex,
) -> (Vec<String>, Vec<String>) {
    let mut primary = BTreeSet::new();
    let mut extra = BTreeSet::new();
    for eid in edge_ids {
        if let Some(rec) = index.get_edge(eid) {
            let primary_key = if !rec.instance_key.is_empty() {
                rec.instance_key.as_str()
            } else {
                eid.as_str()
            };
            primary.insert(primary_key.to_string());
            for cr in &rec.conflict_resources {
                if !cr.is_empty() && cr.as_str() != primary_key {
                    extra.insert(cr.clone());
                }
            }
        } else {
            primary.insert(eid.clone());
        }
    }
    (primary.into_iter().collect(), extra.into_iter().collect())
}

/// Collects partitioned U2 packing resources for a cycle's edges (including any tail conversion
/// edge):
/// - Non-PropAMM (public) legs contribute `instance_key` + write-conflicting `conflict_resources`
///   (preserving Curve `extraResourcePools` & shared vaults, strictly excluding read-only
///   `edgeRec.resources`);
/// - PropAMM legs (identified accurately by `prop_amm_edge_ids`) contribute directed
///   [`PropAmmLegUsage`] entries `(pool_key, token_in -> token_out, write_conflict_resources)` so
///   up to [`MAX_SHARED_PROP_AMM_PACK`] (7) same-direction cycles may pack sequentially under
///   mutually disjoint public pools.
pub fn collect_cycle_pack_resources(
    edge_ids: &[String],
    index: &EdgeTopologyIndex,
    prop_amm_edge_ids: &HashSet<String>,
) -> CyclePackResources {
    let mut primary_public = BTreeSet::new();
    let mut extra_public = BTreeSet::new();
    let mut prop_amm_legs = Vec::new();
    let mut seen_prop_legs = BTreeSet::new();

    for eid in edge_ids {
        let Some(rec) = index.get_edge(eid) else {
            primary_public.insert(eid.clone());
            continue;
        };
        let is_prop_amm = prop_amm_edge_ids.contains(eid)
            && !rec.instance_key.is_empty()
            && rec.token_in != rec.token_out;
        if is_prop_amm {
            let mut wr_set = BTreeSet::new();
            wr_set.insert(rec.instance_key.clone());
            for cr in &rec.conflict_resources {
                if !cr.is_empty() {
                    wr_set.insert(cr.clone());
                }
            }
            let leg = PropAmmLegUsage {
                pool_key: rec.instance_key.clone(),
                token_in: rec.token_in,
                token_out: rec.token_out,
                write_conflict_resources: wr_set.into_iter().collect(),
            };
            if seen_prop_legs.insert(leg.clone()) {
                prop_amm_legs.push(leg);
            }
        } else {
            let primary_key = if !rec.instance_key.is_empty() {
                rec.instance_key.as_str()
            } else {
                eid.as_str()
            };
            primary_public.insert(primary_key.to_string());
            for cr in &rec.conflict_resources {
                if !cr.is_empty() && cr.as_str() != primary_key {
                    extra_public.insert(cr.clone());
                }
            }
        }
    }

    prop_amm_legs.sort();
    CyclePackResources {
        primary_public_pools: primary_public.into_iter().collect(),
        extra_public_conflict_resources: extra_public.into_iter().collect(),
        prop_amm_legs,
    }
}

/// Returns `true` iff two packable cycles conflict under U2 packing rules (sharing ANY public
/// pool, Curve `extraResourcePools`, shared vault, opposite-direction PropAMM, or exceeding
/// cumulative shared flashloan borrow cap; returns `false` for disjoint cycles OR same-direction
/// shared PropAMM cycles with mutually disjoint public pools).
pub fn cycles_share_conflict_resource(
    a: &PackableCycleCandidate,
    b: &PackableCycleCandidate,
) -> bool {
    let a_pub: Vec<String> = a.all_conflict_resources().into_iter().collect();
    let b_pub: Vec<String> = b.all_conflict_resources().into_iter().collect();
    let mut ledger = PackCompatibilityLedger::new();
    if !ledger.try_admit(&a_pub, &a.prop_amm_legs, a.flashloan_borrow.as_ref()) {
        return true;
    }
    !ledger.can_admit(&b_pub, &b.prop_amm_legs, b.flashloan_borrow.as_ref())
}

/// Exact Ethereum tx intrinsic gas (`21_000 + 4 * zero_bytes + 16 * nonzero_bytes`).
#[inline]
pub fn compute_tx_intrinsic_gas(zero_bytes: usize, nonzero_bytes: usize) -> u64 {
    21_000u64
        .saturating_add((zero_bytes as u64).saturating_mul(4))
        .saturating_add((nonzero_bytes as u64).saturating_mul(16))
}

/// Estimates candidate inner execution gas (`disjoint-cycle-packer.ts:L110-L122`).
pub fn estimate_candidate_inner_gas(cand: &PackableCycleCandidate) -> u64 {
    if let Some(pre_refund) = cand.pre_refund_inner_gas_used.filter(|&g| g > 0) {
        return if cand.standalone_tx_gas_measured {
            pre_refund
        } else {
            pre_refund.saturating_add(BATCH_PROBE_COLD_INNER_ALLOWANCE)
        };
    }
    let intrinsic = compute_tx_intrinsic_gas(cand.calldata_zero_bytes, cand.calldata_nonzero_bytes);
    if cand.standalone_tx_gas_measured {
        let net_exec = if cand.gas_used > intrinsic {
            cand.gas_used - intrinsic
        } else {
            cand.gas_used
        };
        (net_exec.saturating_mul(5).saturating_add(3)) / 4
    } else if cand.gas_used > 21_000 {
        cand.gas_used - 21_000
    } else {
        cand.gas_used
    }
}

/// Computes per-child `0x16 TRY_SUBSCRIPT` gas cap (`disjoint-cycle-packer.ts:L124-L133`).
pub fn compute_child_subscript_gas_limit(inner_gas: u64, is_primary: bool) -> u64 {
    let safe_inner = if inner_gas > 0 {
        inner_gas
    } else {
        MIN_SECONDARY_SUBSCRIPT_GAS_CAP
    };
    let padded = if is_primary {
        (safe_inner.saturating_mul(125) / 100).saturating_add(35_000)
    } else {
        (safe_inner.saturating_mul(120) / 100).saturating_add(25_000)
    };
    let floor = if is_primary {
        MIN_PRIMARY_SUBSCRIPT_GAS_CAP
    } else {
        MIN_SECONDARY_SUBSCRIPT_GAS_CAP
    };
    padded.clamp(floor, MAX_SUBSCRIPT_GAS_CAP)
}

/// Configuration for [`select_disjoint_weth_cycles_for_packing`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MultiCyclePackConfig {
    pub multi_cycle_packing_enabled: bool,
    pub v5_dynamic_sweep: bool,
    pub v4_try_subscripts: bool,
    pub weth_address: Address,
    pub primary_cycle_index: Option<usize>,
    pub max_packed_cycles: usize,
    pub max_total_inner_gas: u64,
}

impl MultiCyclePackConfig {
    pub fn production_default(
        multi_cycle_packing_enabled: bool,
        v5_dynamic_sweep: bool,
        v4_try_subscripts: bool,
        weth_address: Address,
        primary_cycle_index: Option<usize>,
    ) -> Self {
        Self {
            multi_cycle_packing_enabled,
            v5_dynamic_sweep,
            v4_try_subscripts,
            weth_address,
            primary_cycle_index,
            max_packed_cycles: MAX_PACKED_DISJOINT_CYCLES,
            max_total_inner_gas: MAX_PACKED_TOTAL_INNER_GAS,
        }
    }
}

/// Per-child gas plan inside a selected multi-cycle `0x16` pack.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackedChildGasPlan {
    pub cycle_index: usize,
    pub estimated_inner_gas: u64,
    pub gas_limit: u64,
}

/// Selected disjoint multi-cycle pack (`A+B`, `A+B+C`, up to 8 cycles) with unioned `P0-02`
/// `(pinned_venue_versions, shared_state_versions)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectedMultiCyclePack {
    pub selected: Vec<PackableCycleCandidate>,
    pub child_plans: Vec<PackedChildGasPlan>,
    pub merged_edge_ids: Vec<String>,
    pub total_amount_in_weth: U256,
    pub total_estimated_inner_gas: u64,
    pub secondary_extra_oog_burn: u64,
    /// Exact union of `(pinned_venue_versions, shared_state_versions)` across all packed cycles (`P0-02`).
    pub merged_quote_dependencies: QuoteDependencyVersions,
}

fn finalize_selected_pack(selected: Vec<PackableCycleCandidate>) -> Option<SelectedMultiCyclePack> {
    if selected.len() < 2 {
        return None;
    }
    let dep_refs: Vec<&QuoteDependencyVersions> =
        selected.iter().map(|c| &c.quote_dependencies).collect();
    let merged_quote_dependencies = QuoteDependencyVersions::union_all(&dep_refs).ok()?;

    let mut child_plans = Vec::with_capacity(selected.len());
    let mut merged_edge_ids = Vec::new();
    let mut seen_edges = HashSet::new();
    let mut total_amount_in_weth = U256::ZERO;
    let mut total_estimated_inner_gas = 0u64;
    let mut secondary_extra_oog_burn = 0u64;

    for (idx, cand) in selected.iter().enumerate() {
        let est_inner = estimate_candidate_inner_gas(cand);
        let gas_limit = compute_child_subscript_gas_limit(est_inner, idx == 0);
        child_plans.push(PackedChildGasPlan {
            cycle_index: cand.cycle_index,
            estimated_inner_gas: est_inner,
            gas_limit,
        });
        total_amount_in_weth = total_amount_in_weth.saturating_add(cand.amount_in_weth);
        total_estimated_inner_gas = total_estimated_inner_gas.saturating_add(est_inner);
        if idx > 0 && gas_limit > est_inner {
            secondary_extra_oog_burn =
                secondary_extra_oog_burn.saturating_add(gas_limit - est_inner);
        }
        for eid in &cand.edge_ids {
            if seen_edges.insert(eid.clone()) {
                merged_edge_ids.push(eid.clone());
            }
        }
    }

    Some(SelectedMultiCyclePack {
        selected,
        child_plans,
        merged_edge_ids,
        total_amount_in_weth,
        total_estimated_inner_gas,
        secondary_extra_oog_burn,
        merged_quote_dependencies,
    })
}

/// Greedy multi-cycle selection (`A+B`, `A+B+C`, up to `max_packed_cycles`) enforcing (`U2`):
/// - `multi_cycle_packing_enabled && v5_dynamic_sweep && v4_try_subscripts`
/// - WETH profit token, strictly positive gross & estNet, non-empty write-conflict/PropAMM resources
/// - Mutually disjoint public pools AND Curve `extraResourcePools` / shared vaults (`P0-C5`)
/// - Same-direction shared PropAMM sequential packing up to [`MAX_SHARED_PROP_AMM_PACK`] (= 7) cycles,
///   strictly forbidding opposite-direction use and `>= 8` cycles sharing the same PropAMM
/// - Cumulative shared flashloan borrow cap per `(provider_key, borrow_token)`
/// - Bounded total inner gas (`<= max_total_inner_gas`)
/// - Compatible union of `(pinned_venue_versions, shared_state_versions)` (`P0-02`)
pub fn select_disjoint_weth_cycles_for_packing(
    cfg: &MultiCyclePackConfig,
    candidates: &[PackableCycleCandidate],
) -> Option<SelectedMultiCyclePack> {
    if !cfg.multi_cycle_packing_enabled
        || !cfg.v5_dynamic_sweep
        || !cfg.v4_try_subscripts
        || candidates.len() < 2
        || cfg.max_packed_cycles < 2
    {
        return None;
    }

    // Deduplicate by cycle_index keeping highest (est_net_wei, gross_profit_weth).
    let mut best_by_cycle: HashMap<usize, &PackableCycleCandidate> = HashMap::new();
    for cand in candidates {
        if cand.profit_token != cfg.weth_address
            || cand.gross_profit_weth.is_zero()
            || cand.est_net_wei.is_zero()
            || !cand.has_any_conflict_resource()
        {
            continue;
        }
        match best_by_cycle.get(&cand.cycle_index) {
            None => {
                best_by_cycle.insert(cand.cycle_index, cand);
            }
            Some(prev) => {
                if cand.est_net_wei > prev.est_net_wei
                    || (cand.est_net_wei == prev.est_net_wei
                        && cand.gross_profit_weth > prev.gross_profit_weth)
                {
                    best_by_cycle.insert(cand.cycle_index, cand);
                }
            }
        }
    }
    if best_by_cycle.len() < 2 {
        return None;
    }

    let mut sorted: Vec<&PackableCycleCandidate> = best_by_cycle.into_values().collect();
    sorted.sort_by(|a, b| {
        if let Some(p_idx) = cfg.primary_cycle_index {
            let a_prim = a.cycle_index == p_idx;
            let b_prim = b.cycle_index == p_idx;
            if a_prim != b_prim {
                return if a_prim {
                    Ordering::Less
                } else {
                    Ordering::Greater
                };
            }
        }
        b.est_net_wei
            .cmp(&a.est_net_wei)
            .then_with(|| b.gross_profit_weth.cmp(&a.gross_profit_weth))
            .then_with(|| a.cycle_index.cmp(&b.cycle_index))
    });

    let primary = *sorted.first()?;
    if let Some(p_idx) = cfg.primary_cycle_index {
        if primary.cycle_index != p_idx {
            return None;
        }
    }
    let mut total_inner_gas = estimate_candidate_inner_gas(primary);
    if total_inner_gas == 0 || total_inner_gas > cfg.max_total_inner_gas {
        return None;
    }

    let mut ledger = PackCompatibilityLedger::new();
    let primary_pub: Vec<String> = primary.all_conflict_resources().into_iter().collect();
    if !ledger.try_admit(
        &primary_pub,
        &primary.prop_amm_legs,
        primary.flashloan_borrow.as_ref(),
    ) {
        return None;
    }

    let mut selected: Vec<PackableCycleCandidate> = vec![primary.clone()];
    let mut merged_deps = primary.quote_dependencies.clone();

    let max_cycles = cfg.max_packed_cycles.min(MAX_PACKED_DISJOINT_CYCLES);
    for &cand in sorted.iter().skip(1) {
        if selected.len() >= max_cycles {
            break;
        }
        let cand_pub: Vec<String> = cand.all_conflict_resources().into_iter().collect();
        if !ledger.can_admit(
            &cand_pub,
            &cand.prop_amm_legs,
            cand.flashloan_borrow.as_ref(),
        ) {
            continue;
        }
        let cand_inner_gas = estimate_candidate_inner_gas(cand);
        if cand_inner_gas == 0
            || total_inner_gas.saturating_add(cand_inner_gas) > cfg.max_total_inner_gas
        {
            continue;
        }
        // Fail-closed: skip candidate if its quote dependency versions conflict with already-selected cycles.
        let Ok(next_deps) =
            QuoteDependencyVersions::union_all(&[&merged_deps, &cand.quote_dependencies])
        else {
            continue;
        };
        if !ledger.try_admit(
            &cand_pub,
            &cand.prop_amm_legs,
            cand.flashloan_borrow.as_ref(),
        ) {
            continue;
        }
        selected.push(cand.clone());
        total_inner_gas = total_inner_gas.saturating_add(cand_inner_gas);
        merged_deps = next_deps;
    }

    finalize_selected_pack(selected)
}

/// Joint simulation & settlement observation used to verify Gates 1–3 of multi-cycle packing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PackedSimulationEvaluation {
    pub packed_gross_weth: U256,
    pub packed_billed_tx_gas: u64,
    pub packed_pre_refund_inner_gas: Option<u64>,
    pub packed_calldata_zero_bytes: usize,
    pub packed_calldata_nonzero_bytes: usize,
    pub packed_coinbase_bid_wei: U256,
    pub packed_expected_net_wei: U256,
    pub primary_single_bid_wei: U256,
    pub primary_single_net_wei: U256,
    pub next_base_fee_wei: U256,
    pub min_net_profit_wei: U256,
}

/// Verified survival & Pareto settlement metrics for a packed `0x16` multi-cycle bundle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PackedSurvivalAndParetoMetrics {
    pub safe_packed_raw_swap_gas: u64,
    pub secondary_evaporable_refund: u64,
    pub resolved_pre_refund_inner_gas: u64,
    pub worst_primary_alone_gas_units: u64,
    pub min_primary_required_gross_wei: U256,
    pub packed_gross_weth: U256,
    pub packed_coinbase_bid_wei: U256,
    pub packed_expected_net_wei: U256,
}

/// Evaluates all 3 `0x16` multi-cycle packing safety gates (`disjoint-cycle-packer.ts:L336-L480`):
/// 1. `safe_packed_raw_swap_gas`: covers secondary EIP-3529 refund evaporation + 1.3x outer gasLimit OOG headroom.
/// 2. Primary cycle standalone survival: primary gross profit covers full secondary OOG burn + `0x17` sweep + `min_net_profit_wei + 1`.
/// 3. Strict Pareto gain: `packed_gross > primary.gross`, `packed_bid > primary_single_bid`, `packed_net >= primary_single_net`.
pub fn evaluate_packed_pareto_and_survival(
    pack: &SelectedMultiCyclePack,
    eval: &PackedSimulationEvaluation,
) -> Option<PackedSurvivalAndParetoMetrics> {
    if pack.selected.len() < 2
        || eval.packed_gross_weth.is_zero()
        || eval.packed_billed_tx_gas == 0
        || eval.next_base_fee_wei.is_zero()
    {
        return None;
    }
    let primary = pack.selected.first()?;
    let primary_plan = pack.child_plans.first()?;

    // Gate 3a: Strict gross improvement over primary alone.
    if eval.packed_gross_weth <= primary.gross_profit_weth {
        return None;
    }

    let packed_intrinsic_gas = compute_tx_intrinsic_gas(
        eval.packed_calldata_zero_bytes,
        eval.packed_calldata_nonzero_bytes,
    );
    let fallback_child_inner_sum = pack
        .child_plans
        .iter()
        .fold(0u64, |acc, ch| acc.saturating_add(ch.estimated_inner_gas))
        .saturating_add(
            (pack.child_plans.len() as u64).saturating_mul(PER_SUBSCRIPT_DISPATCH_OVERHEAD),
        );
    let eip3529_upper_tx_gas = (eval
        .packed_billed_tx_gas
        .saturating_mul(5)
        .saturating_add(3))
        / 4;
    let max_exec_from_billed = eip3529_upper_tx_gas.saturating_sub(packed_intrinsic_gas);
    let resolved_pre_refund_inner_gas = match eval.packed_pre_refund_inner_gas.filter(|&g| g > 0) {
        Some(g) => g,
        None => fallback_child_inner_sum.max(max_exec_from_billed),
    };

    let packed_pre_refund_tx_gas =
        packed_intrinsic_gas.saturating_add(resolved_pre_refund_inner_gas);
    let joint_realized_refund = packed_pre_refund_tx_gas.saturating_sub(eval.packed_billed_tx_gas);

    let primary_refund = if primary.standalone_tx_gas_measured {
        if let Some(p_pre) = primary.pre_refund_inner_gas_used.filter(|&g| g > 0) {
            let p_intrinsic = compute_tx_intrinsic_gas(
                primary.calldata_zero_bytes,
                primary.calldata_nonzero_bytes,
            );
            p_intrinsic
                .saturating_add(p_pre)
                .saturating_sub(primary.gas_used)
        } else {
            0
        }
    } else {
        0
    };

    // Gate 1: Secondary evaporable refund + 1.3x outer gasLimit OOG headroom.
    let secondary_evaporable_refund = joint_realized_refund.saturating_sub(primary_refund);
    let base_safe_raw_swap_gas = eval
        .packed_billed_tx_gas
        .saturating_add(secondary_evaporable_refund);
    let primary_peak_inner = primary_plan
        .estimated_inner_gas
        .saturating_add(PER_SUBSCRIPT_DISPATCH_OVERHEAD);
    let secondary_caps_sum = pack.child_plans.iter().skip(1).fold(0u64, |acc, ch| {
        acc.saturating_add(ch.gas_limit)
            .saturating_add(PER_SUBSCRIPT_DISPATCH_OVERHEAD)
    });
    let worst_oog_by_delta = packed_pre_refund_tx_gas
        .saturating_add(pack.secondary_extra_oog_burn)
        .saturating_add(WORST_CASE_0X17_POST_HOOK_GAS);
    let worst_oog_by_caps = packed_intrinsic_gas
        .saturating_add(primary_peak_inner)
        .saturating_add(secondary_caps_sum)
        .saturating_add(WORST_CASE_0X17_POST_HOOK_GAS);
    let worst_oog_outer_gas_needed = worst_oog_by_caps.max(worst_oog_by_delta);
    let oog_safe_total_floor = (worst_oog_outer_gas_needed
        .saturating_mul(10)
        .saturating_add(12))
        / 13;
    let min_raw_swap_for_oog_headroom =
        oog_safe_total_floor.saturating_sub(DYNAMIC_WETH_SWEEP_GAS_OVERHEAD);
    let safe_packed_raw_swap_gas = base_safe_raw_swap_gas.max(min_raw_swap_for_oog_headroom);

    // Gate 2: Primary standalone gross survival under worst-case secondary OOG burn.
    let effective_min_net_wei = if eval.min_net_profit_wei.is_zero() {
        U256::from(1u64)
    } else {
        eval.min_net_profit_wei
    };
    let worst_extra_inner_in_oog = primary_peak_inner
        .saturating_add(secondary_caps_sum)
        .saturating_sub(resolved_pre_refund_inner_gas);
    let effective_extra_oog_burn = worst_extra_inner_in_oog.max(pack.secondary_extra_oog_burn);
    let worst_primary_alone_gas_units = safe_packed_raw_swap_gas
        .saturating_add(DYNAMIC_WETH_SWEEP_GAS_OVERHEAD)
        .saturating_add(effective_extra_oog_burn);
    let min_primary_required_gross_wei = U256::from(worst_primary_alone_gas_units)
        .checked_mul(eval.next_base_fee_wei)?
        .checked_add(effective_min_net_wei)?
        .checked_add(U256::from(1u64))?;
    if primary.gross_profit_weth < min_primary_required_gross_wei {
        return None;
    }

    // Gate 3b: Strict Pareto bid + non-decreasing net profit.
    if eval.packed_coinbase_bid_wei <= eval.primary_single_bid_wei
        || eval.packed_expected_net_wei < eval.primary_single_net_wei
    {
        return None;
    }

    Some(PackedSurvivalAndParetoMetrics {
        safe_packed_raw_swap_gas,
        secondary_evaporable_refund,
        resolved_pre_refund_inner_gas,
        worst_primary_alone_gas_units,
        min_primary_required_gross_wei,
        packed_gross_weth: eval.packed_gross_weth,
        packed_coinbase_bid_wei: eval.packed_coinbase_bid_wei,
        packed_expected_net_wei: eval.packed_expected_net_wei,
    })
}

/// Winning progressively accumulated multi-cycle pack (`A+B` or `A+B+C` or `A+B+C+D`)
/// along with its verified survival/Pareto metrics and unioned `P0-02` quote dependencies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccumulatedMultiCyclePack {
    pub pack: SelectedMultiCyclePack,
    pub metrics: PackedSurvivalAndParetoMetrics,
}

/// Progressive greedy/Pareto multi-cycle accumulation (`A+B` -> `A+B+C` -> `A+B+C+D`) (`P0-B2`, `P0-02`):
///
/// Starting from the maximal disjoint greedy selection (up to 4 cycles), evaluates prefixes
/// `2..=N` in ascending order (`[A, B]`, `[A, B, C]`, ...):
/// - Accepts `[A, B]` if it passes Gates 1–3 vs primary `A` alone.
/// - Advances to `[A, B, C]` if it passes Gates 1–3 AND strictly Pareto-improves over `[A, B]`
///   (`gross > prev_gross && bid > prev_bid && net >= prev_net`), retaining the exact union of
///   `(pinned_venue_versions, shared_state_versions)` across ALL packed cycles (`A ∪ B ∪ C`)!
/// - If adding `C` degrades or fails survival, cleanly preserves `[A, B]` with `A ∪ B` versions.
pub fn select_best_pareto_accumulated_pack<F>(
    cfg: &MultiCyclePackConfig,
    candidates: &[PackableCycleCandidate],
    mut eval_prefix: F,
) -> Option<AccumulatedMultiCyclePack>
where
    F: FnMut(&SelectedMultiCyclePack) -> Option<PackedSimulationEvaluation>,
{
    let full = select_disjoint_weth_cycles_for_packing(cfg, candidates)?;
    let mut best: Option<AccumulatedMultiCyclePack> = None;

    for prefix_len in 2..=full.selected.len() {
        let Some(prefix_pack) = finalize_selected_pack(full.selected[..prefix_len].to_vec()) else {
            continue;
        };
        let Some(sim_eval) = eval_prefix(&prefix_pack) else {
            continue;
        };
        let Some(metrics) = evaluate_packed_pareto_and_survival(&prefix_pack, &sim_eval) else {
            continue;
        };

        let dominates_prev = match &best {
            None => true,
            Some(prev) => {
                metrics.packed_gross_weth > prev.metrics.packed_gross_weth
                    && metrics.packed_coinbase_bid_wei > prev.metrics.packed_coinbase_bid_wei
                    && metrics.packed_expected_net_wei >= prev.metrics.packed_expected_net_wei
            }
        };
        if dominates_prev {
            best = Some(AccumulatedMultiCyclePack {
                pack: prefix_pack,
                metrics,
            });
        }
    }

    best
}

// ============================================================================
// Unit & Regression Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;

    fn addr(n: u8) -> Address {
        let mut bytes = [0u8; 20];
        bytes[0] = 0x11;
        bytes[19] = n;
        Address::from(bytes)
    }

    fn weth() -> Address {
        addr(0x01)
    }

    fn usdc() -> Address {
        addr(0x02)
    }

    fn token_x() -> Address {
        addr(0x03)
    }

    fn token_y() -> Address {
        addr(0x04)
    }

    fn mk_edge(
        id: &str,
        instance_key: &str,
        token_in: Address,
        token_out: Address,
        resources: Vec<&str>,
        conflict_resources: Vec<&str>,
        depth_score: Option<f64>,
    ) -> EdgeTopologyRecord {
        EdgeTopologyRecord {
            edge_id: id.to_string(),
            instance_key: instance_key.to_string(),
            token_in,
            token_out,
            resources: resources.into_iter().map(str::to_string).collect(),
            conflict_resources: conflict_resources.into_iter().map(str::to_string).collect(),
            depth_score,
            leaves_standing_position: false,
            conversion: true,
        }
    }

    #[test]
    fn p0_c2_expand_related_edges_preserves_fresh_quotes_and_dedups_before_cap() {
        let index = EdgeTopologyIndex::from_records(vec![
            mk_edge(
                "e_pool1_fwd",
                "pool1",
                weth(),
                usdc(),
                vec!["pool1", "vaultA", "execution-resource:oracle1"],
                vec!["pool1"],
                Some(500.0),
            ),
            mk_edge(
                "e_pool1_rev",
                "pool1",
                usdc(),
                weth(),
                vec!["pool1", "vaultA"],
                vec!["pool1"],
                Some(500.0),
            ),
            mk_edge(
                "e_pool2_shared_vault",
                "pool2",
                weth(),
                token_x(),
                vec!["pool2", "vaultA"],
                vec!["pool2"],
                Some(300.0),
            ),
            mk_edge(
                "e_pool3_oracle_only",
                "pool3",
                weth(),
                token_y(),
                vec!["pool3", "execution-resource:oracle1"],
                vec!["pool3"],
                Some(300.0),
            ),
            // Multi-selector duplicates on same (pool4, WETH -> USDC)
            mk_edge(
                "curve_sel1",
                "pool4",
                weth(),
                usdc(),
                vec!["pool4"],
                vec!["pool4"],
                None,
            ),
            mk_edge(
                "curve_sel2",
                "pool4",
                weth(),
                usdc(),
                vec!["pool4"],
                vec!["pool4"],
                None,
            ),
            mk_edge(
                "curve_sel3",
                "pool4",
                weth(),
                usdc(),
                vec!["pool4"],
                vec!["pool4"],
                None,
            ),
            mk_edge(
                "pool5_edge",
                "pool5",
                weth(),
                token_x(),
                vec!["pool5"],
                vec!["pool5"],
                None,
            ),
        ]);

        // 1. Expand disabled `e_pool1_fwd` (include_execution_resources = false):
        //    - expands to `e_pool1_rev` (same pool1) and `e_pool2_shared_vault` (shared vaultA)
        //    - does NOT cross-disable `e_pool3_oracle_only` (execution-resource:)
        //    - preserves `e_pool1_rev` because it got a fresh positive quote in the current frame!
        let raw_disabled = BTreeSet::from(["e_pool1_fwd".to_string()]);
        let fresh = vec![EdgeQuote::new(
            "e_pool1_rev",
            U256::from(1_000u64),
            U256::from(2_000u64),
        )];
        let expanded =
            expand_disabled_edges_preserving_fresh_quotes(&index, &raw_disabled, &fresh, false);
        assert!(expanded.contains("e_pool1_fwd"));
        assert!(
            !expanded.contains("e_pool1_rev"),
            "fresh positive quote sibling MUST be preserved!"
        );
        assert!(expanded.contains("e_pool2_shared_vault"));
        assert!(
            !expanded.contains("e_pool3_oracle_only"),
            "execution-resource: oracle key MUST NOT cross-disable unrelated pool3!"
        );

        // 2. Passive-edge physical resource exclusion
        let active_ids = BTreeSet::from(["e_pool1_fwd".to_string()]);
        let passive = vec![
            EdgeQuote::new(
                "e_pool2_shared_vault",
                U256::from(100u64),
                U256::from(200u64),
            ),
            EdgeQuote::new("pool5_edge", U256::from(100u64), U256::from(200u64)),
        ];
        let pass_res =
            filter_passive_edges_against_active(&index, &active_ids, &passive, &BTreeSet::new());
        assert_eq!(
            pass_res.dropped_conflict_active,
            vec!["e_pool2_shared_vault".to_string()]
        );
        assert_eq!(pass_res.admitted.len(), 1);
        assert_eq!(pass_res.admitted[0].edge_id, "pool5_edge");

        // 3. Dedup by (instanceKey, tokenIn, tokenOut) BEFORE maxProbeEdges cap = 2:
        //    3 Curve selectors on pool4 collapse into the single best selector (`curve_sel2`) FIRST,
        //    leaving room for `pool5_edge` within `max_probe_edges = 2`!
        let mut base_quotes = HashMap::new();
        base_quotes.insert(
            "curve_sel1".to_string(),
            (U256::from(100u64), U256::from(100u64)),
        );
        base_quotes.insert(
            "curve_sel2".to_string(),
            (U256::from(100u64), U256::from(150u64)),
        );
        base_quotes.insert(
            "curve_sel3".to_string(),
            (U256::from(100u64), U256::from(120u64)),
        );
        base_quotes.insert(
            "pool5_edge".to_string(),
            (U256::from(100u64), U256::from(100u64)),
        );

        let plan = select_r2_probe_slice(
            &index,
            &base_quotes,
            &[
                "curve_sel1".to_string(),
                "curve_sel2".to_string(),
                "curve_sel3".to_string(),
                "pool5_edge".to_string(),
            ],
            &[],
            &[],
            2,
            true,
            |_| true,
        );
        assert_eq!(plan.deduplicated_count, 2);
        assert_eq!(
            plan.target_slice,
            vec!["curve_sel2".to_string(), "pool5_edge".to_string()]
        );
        assert!(plan.capped_edge_ids.is_empty());
    }

    #[test]
    fn p0_c5_extra_marks_bidirectional_and_val_float_1_banned() {
        let index = EdgeTopologyIndex::from_records(vec![
            // Bidirectional token_x: WETH -> X and X -> WETH
            mk_edge(
                "weth_to_x",
                "p_wx",
                weth(),
                token_x(),
                vec!["p_wx"],
                vec!["p_wx"],
                None,
            ),
            mk_edge(
                "x_to_weth",
                "p_xw",
                token_x(),
                weth(),
                vec!["p_xw"],
                vec!["p_xw"],
                None,
            ),
            // One-sided token_y: ONLY Y -> WETH (no WETH -> Y incoming from marked!)
            mk_edge(
                "y_to_weth",
                "p_yw",
                token_y(),
                weth(),
                vec!["p_yw"],
                vec!["p_yw"],
                None,
            ),
        ]);

        let mut base_marks = BTreeMap::new();
        base_marks.insert(weth(), TokenMarkRate::one());

        let overlay = vec![
            EdgeQuote::new("weth_to_x", U256::from(1_000u64), U256::from(2_000u64)),
            EdgeQuote::new("x_to_weth", U256::from(2_000u64), U256::from(1_050u64)),
            EdgeQuote::new("y_to_weth", U256::from(1_000u64), U256::from(500u64)),
        ];

        let extra = derive_bidirectional_extra_marks(
            &index,
            &base_marks,
            &overlay,
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
        );
        // token_x has bidirectional liquidity -> derived rate = 1050 / 2000
        let mark_x = extra
            .get(&token_x())
            .expect("bidirectional token_x must be marked");
        assert_eq!(mark_x.num, BigUint::from(1_050u64));
        assert_eq!(mark_x.den, BigUint::from(2_000u64));
        // token_y is 1-sided -> MUST NOT be marked!
        assert!(!extra.contains_key(&token_y()));

        // Admitted edge on token_x gets real valuation (NOT fabricated 1.0)
        let status_x = evaluate_overlay_edge_valuation(
            &index,
            &overlay[0],
            true,
            &BTreeSet::new(),
            None,
            &base_marks,
            &extra,
        );
        match status_x {
            EdgeValuationStatus::Admitted { val_float, .. } => {
                assert!(
                    (val_float - 1.05).abs() < 1e-9,
                    "expected exact 1.05, got {val_float}"
                );
            }
            other => panic!("expected Admitted for bidirectional token_x, got {other:?}"),
        }

        // P0-03: Valid positive raw-quote unvalued 1-sided token_y edge MUST now be Admitted with
        // exact quote_float and zero valuation sentinel (NEVER DroppedUnvalued, NEVER fabricating val_float = 1.0!)
        let status_y = evaluate_overlay_edge_valuation(
            &index,
            &overlay[2],
            true,
            &BTreeSet::new(),
            None,
            &base_marks,
            &extra,
        );
        match &status_y {
            EdgeValuationStatus::Admitted {
                val_num,
                val_den,
                val_float,
                quote_float,
                ..
            } => {
                assert_eq!(val_num.bits(), 0, "unvalued edge must emit zero val_num sentinel");
                assert_eq!(val_den.bits(), 0, "unvalued edge must emit zero val_den sentinel");
                assert_eq!(*val_float, 0.0, "unvalued edge must NEVER fabricate val_float = 1.0");
                assert!(
                    (*quote_float - 0.5).abs() < 1e-12,
                    "expected exact raw quote_float 0.5, got {quote_float}"
                );
            }
            other => panic!(
                "P0-03: valid-raw-quote unvalued overlay edge MUST be Admitted, got {other:?}"
            ),
        }
        assert!(status_y.is_admitted());
    }

    #[test]
    fn p0_c5_c7_b2_b7_decimals_capacity_missing_depth_4hop_bucket_and_post_dedup_seat1() {
        // 1. Non-WETH 6-decimal USDC conversion: 2500 USDC (2_500_000_000 raw) at 0.0004 ETH/USDC = 1 WETH
        let usdc_price_in_weth = U256::from(400_000_000_000_000u64); // 4e14 wei per 1 USDC
        let usdc_rate = token_rate_from_weth_price_with_decimals(usdc_price_in_weth, 6)
            .expect("valid 6-decimal rate");
        let raw_2500_usdc = U256::from(2_500_000_000u64); // 2500 * 10^6
        let valued_weth =
            convert_token_amount_to_weth_wei(usdc(), raw_2500_usdc, Some(&usdc_rate), weth())
                .expect("exact conversion");
        assert_eq!(valued_weth, U256::from(1_000_000_000_000_000_000u128));
        assert_eq!(
            convert_token_amount_to_weth_wei_with_decimals(raw_2500_usdc, usdc_price_in_weth, 6),
            Some(U256::from(1_000_000_000_000_000_000u128))
        );

        // 2. min(in_weth) * min(depth_score) SKIPS missing depth_score (never defaulting missing to 0 or 1!)
        let index = EdgeTopologyIndex::from_records(vec![
            // Leg A: WETH -> USDC, missing depth_score (None!), 2 WETH input
            mk_edge(
                "e_a",
                "pool_a",
                weth(),
                usdc(),
                vec!["pool_a"],
                vec!["pool_a"],
                None,
            ),
            // Leg B: USDC -> WETH, depth_score = 400.0, 2500 USDC (= 1 WETH) input
            mk_edge(
                "e_b",
                "pool_b",
                usdc(),
                weth(),
                vec!["pool_b"],
                vec!["pool_b"],
                Some(400.0),
            ),
            // Alt route on SAME pool_set_key ("pool_a|pool_b") to test post-dedup incumbent synthesis!
            mk_edge(
                "e_a_alt",
                "pool_a",
                weth(),
                usdc(),
                vec!["pool_a"],
                vec!["pool_a"],
                Some(100.0),
            ),
            mk_edge(
                "e_b_alt",
                "pool_b",
                usdc(),
                weth(),
                vec!["pool_b"],
                vec!["pool_b"],
                Some(100.0),
            ),
        ]);
        let mut marks = BTreeMap::new();
        marks.insert(weth(), TokenMarkRate::one());
        marks.insert(usdc(), usdc_rate);
        let mut quotes = HashMap::new();
        quotes.insert(
            "e_a".to_string(),
            (
                U256::from(2_000_000_000_000_000_000u128),
                U256::from(5_000_000_000u64),
            ),
        );
        quotes.insert(
            "e_b".to_string(),
            (raw_2500_usdc, U256::from(1_050_000_000_000_000_000u128)),
        );
        quotes.insert(
            "e_a_alt".to_string(),
            (
                U256::from(1_000_000_000_000_000_000u128),
                U256::from(2_500_000_000u64),
            ),
        );
        quotes.insert(
            "e_b_alt".to_string(),
            (raw_2500_usdc, U256::from(1_010_000_000_000_000_000u128)),
        );

        let cap = estimate_cycle_two_sided_capacity_weth(
            &["e_a".to_string(), "e_b".to_string()],
            &index,
            &quotes,
            &HashMap::new(),
            &marks,
            weth(),
        );
        // D1-F: retired capacity helper unconditionally returns 0 regardless of quotes/depth_score!
        assert_eq!(cap, BigUint::from(0u32));

        // 3. Independent 4-hop in_bucket_rank bucket (NEVER mixes 5-6 hops into 4-hop bucket!)
        let ranked = bucket_and_rank_enumerated_cycles(
            vec![
                EnumeratedCycleCandidate {
                    edge_ids: vec![
                        "h5_1".into(),
                        "h5_2".into(),
                        "h5_3".into(),
                        "h5_4".into(),
                        "h5_5".into(),
                    ],
                    spread_num: BigUint::from(120u32),
                    spread_den: BigUint::from(100u32),
                    spread_bps: 2000.0,
                    hops: 5,
                },
                EnumeratedCycleCandidate {
                    edge_ids: vec!["h4_1".into(), "h4_2".into(), "h4_3".into(), "h4_4".into()],
                    spread_num: BigUint::from(110u32),
                    spread_den: BigUint::from(100u32),
                    spread_bps: 1000.0,
                    hops: 4,
                },
                EnumeratedCycleCandidate {
                    edge_ids: vec![
                        "h6_1".into(),
                        "h6_2".into(),
                        "h6_3".into(),
                        "h6_4".into(),
                        "h6_5".into(),
                        "h6_6".into(),
                    ],
                    spread_num: BigUint::from(115u32),
                    spread_den: BigUint::from(100u32),
                    spread_bps: 1500.0,
                    hops: 6,
                },
            ],
            10,
        );
        let h4 = ranked.iter().find(|c| c.hops == 4).expect("4-hop present");
        let h5 = ranked.iter().find(|c| c.hops == 5).expect("5-hop present");
        let h6 = ranked.iter().find(|c| c.hops == 6).expect("6-hop present");
        assert_eq!(h4.hop_bucket, 2);
        assert_eq!(
            h4.in_bucket_rank, 1,
            "4-hop bucket MUST be independent of higher-spread 5-6 hop cycles!"
        );
        assert_eq!(h5.hop_bucket, 3);
        assert_eq!(h5.in_bucket_rank, 1);
        assert_eq!(h6.hop_bucket, 3);
        assert_eq!(h6.in_bucket_rank, 2);

        // 4. Post-dedup Seat #1 incumbent lock + fine_top_k = 28 when multi_cycle_packing_enabled == true!
        //    Candidate 0 (`e_a_alt -> e_b_alt`) has SAME pool_set_key (`pool_a|pool_b`) as incumbent (`e_a -> e_b`),
        //    so Candidate 1 (`e_a -> e_b`) gets deduped out during pool_set_key dedup.
        //    Post-dedup check MUST detect incumbent is missing from surviving distinct pool and synthesize it!
        let ranked_for_seat = vec![
            RankedCycleCandidate {
                edge_ids: vec!["e_a_alt".into(), "e_b_alt".into()],
                spread_num: BigUint::from(105u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 500.0,
                hops: 2,
                hop_bucket: 0,
                in_bucket_rank: 1,
                merged_rank: 1,
            },
            RankedCycleCandidate {
                edge_ids: vec!["e_a".into(), "e_b".into()],
                spread_num: BigUint::from(104u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 400.0,
                hops: 2,
                hop_bucket: 0,
                in_bucket_rank: 2,
                merged_rank: 2,
            },
        ];
        let incumbent_edges = vec!["e_b".to_string(), "e_a".to_string()]; // rotated!
        let prep = prepare_r3a_seat_selection(&R3aSeatPrepInput {
            ranked_candidates: &ranked_for_seat,
            pre_filter_reasons: &[],
            index: &index,
            active_quotes: &quotes,
            base_quotes: &HashMap::new(),
            token_marks: &marks,
            weth_address: weth(),
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: Some(&incumbent_edges),
            max_cycles: 28,
            distinct_scan_cap: 112,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: Some(3), // MUST NOT degrade to 3!
        });
        assert_eq!(
            prep.fine_top_k, 28,
            "multi_cycle_packing_enabled=true MUST keep fine_top_k=28!"
        );
        assert_eq!(resolve_r3a_fine_top_k(false, None), 3);
        assert!(!prep.has_capacity, "D1-F: has_capacity must always be false");
        assert!(
            prep.candidates
                .iter()
                .all(|c| c.capacity_weth == BigUint::from(0u32)),
            "D1-F: ordinary candidate capacity_weth must always be 0"
        );
        assert!(
            prep.synthesized_incumbent.is_some(),
            "incumbent shadowed by same-pool dedup MUST be synthesized post-dedup!"
        );
        assert_eq!(
            prep.synthesized_incumbent
                .as_ref()
                .expect("synth")
                .capacity_weth,
            BigUint::from(0u32),
            "D1-F: synthesized incumbent capacity_weth must always be 0"
        );
        assert_eq!(prep.candidates[0].pool_set_key, "pool_a|pool_b");

        // Post-processing closure::select_r3a_seats output `[-1, 0]` puts synthesized incumbent at Seat #1!
        let finalized = post_process_r3a_seats(
            &prep,
            &[-1, 0],
            &[None, Some(SeatFilterReason::DuplicatePoolSet)],
        );
        assert!(finalized.prior_incumbent_reevaluated);
        assert_eq!(finalized.incumbent_seat_index, Some(0));
        assert_eq!(finalized.selected_seats.len(), 2);
        assert_eq!(
            canonical_cycle_route_key_compat(&finalized.selected_seats[0].edge_ids),
            "e_a->e_b"
        );
    }

    #[test]
    fn p0_b2_c5_02_multi_cycle_packing_curve_extra_resources_and_3cycle_version_union() {
        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let mk_cand = |idx: usize,
                       edges: Vec<&str>,
                       primary_pools: Vec<&str>,
                       extra_pools: Vec<&str>,
                       gross_finney: u128,
                       net_finney: u128,
                       venues: Vec<(&str, u64)>,
                       shared: Vec<(Address, u64)>| {
            let mut deps = QuoteDependencyVersions::default();
            for (vk, v) in venues {
                deps.pinned_venue_versions.insert(vk.to_string(), v);
            }
            for (a, v) in shared {
                deps.shared_state_versions.insert(a, v);
            }
            PackableCycleCandidate {
                cycle_index: idx,
                edge_ids: edges.into_iter().map(str::to_string).collect(),
                primary_pools: primary_pools.into_iter().map(str::to_string).collect(),
                extra_resource_pools: extra_pools.into_iter().map(str::to_string).collect(),
                prop_amm_legs: Vec::new(),
                flashloan_borrow: None,
                profit_token: weth(),
                amount_in_weth: one_eth,
                gross_profit_weth: U256::from(gross_finney * 1_000_000_000_000_000u128),
                est_net_wei: U256::from(net_finney * 1_000_000_000_000_000u128),
                gas_used: 200_000,
                pre_refund_inner_gas_used: Some(160_000),
                standalone_tx_gas_measured: true,
                calldata_zero_bytes: 64,
                calldata_nonzero_bytes: 128,
                quote_dependencies: deps,
            }
        };

        let shared_a = addr(0x51);
        let shared_b = addr(0x52);
        let shared_c = addr(0x53);

        // Cycle A: uses Curve metapool `curve_meta` whose `extraResourcePools` includes `curve_3pool`!
        let cyc_a = mk_cand(
            0,
            vec!["a1", "a2"],
            vec!["curve_meta", "univ3_a"],
            vec!["curve_3pool"],
            50, // 0.05 ETH gross
            45,
            vec![("venue-a", 11)],
            vec![(shared_a, 101)],
        );
        // Cycle Conflict: primary pool is `curve_3pool` directly — MUST conflict with Cycle A via extraResourcePools!
        let cyc_curve_conflict = mk_cand(
            1,
            vec!["x1", "x2"],
            vec!["curve_3pool", "univ3_x"],
            vec![],
            40,
            38,
            vec![("venue-x", 99)],
            vec![],
        );
        // Cycle B: completely disjoint
        let cyc_b = mk_cand(
            2,
            vec!["b1", "b2"],
            vec!["univ3_b", "pamm_b"],
            vec![],
            30,
            26,
            vec![("venue-b", 22)],
            vec![(shared_b, 202)],
        );
        // Cycle C: completely disjoint from A and B
        let cyc_c = mk_cand(
            3,
            vec!["c1", "c2"],
            vec!["univ4_c", "pamm_c"],
            vec![],
            20,
            17,
            vec![("venue-c", 33)],
            vec![(shared_c, 303)],
        );

        assert!(cycles_share_conflict_resource(&cyc_a, &cyc_curve_conflict));
        assert!(!cycles_share_conflict_resource(&cyc_a, &cyc_b));
        assert!(!cycles_share_conflict_resource(&cyc_b, &cyc_c));

        let cfg = MultiCyclePackConfig::production_default(true, true, true, weth(), Some(0));
        let all = vec![cyc_a, cyc_curve_conflict, cyc_b, cyc_c];

        // 3-cycle A + B + C accumulation (skipping cyc_curve_conflict!) + exact P0-02 version union!
        let accumulated = select_best_pareto_accumulated_pack(&cfg, &all, |prefix| {
            let n = prefix.selected.len() as u128;
            let gross_sum: U256 = prefix
                .selected
                .iter()
                .fold(U256::ZERO, |acc, c| acc + c.gross_profit_weth);
            let bid = gross_sum * U256::from(80u64) / U256::from(100u64);
            let net = gross_sum * U256::from(15u64) / U256::from(100u64);
            Some(PackedSimulationEvaluation {
                packed_gross_weth: gross_sum,
                packed_billed_tx_gas: (180_000 * n) as u64,
                packed_pre_refund_inner_gas: Some((160_000 * n) as u64),
                packed_calldata_zero_bytes: 120,
                packed_calldata_nonzero_bytes: 350,
                packed_coinbase_bid_wei: bid,
                packed_expected_net_wei: net,
                primary_single_bid_wei: U256::from(35_000_000_000_000_000u128),
                primary_single_net_wei: U256::from(5_000_000_000_000_000u128),
                next_base_fee_wei: U256::from(10_000_000_000u64), // 10 gwei
                min_net_profit_wei: U256::from(1_000_000_000_000_000u64),
            })
        })
        .expect("3-cycle A+B+C pack must succeed");

        let chosen_indices: Vec<usize> = accumulated
            .pack
            .selected
            .iter()
            .map(|c| c.cycle_index)
            .collect();
        assert_eq!(
            chosen_indices,
            vec![0, 2, 3],
            "must select A+B+C and exclude Curve extraResourcePools conflict cycle 1!"
        );
        assert_eq!(
            accumulated.pack.merged_edge_ids,
            vec!["a1", "a2", "b1", "b2", "c1", "c2"]
        );

        // Verify exact P0-02 union of (pinned_venue_versions, shared_state_versions) across A + B + C!
        let deps = &accumulated.pack.merged_quote_dependencies;
        assert_eq!(deps.pinned_venue_versions.len(), 3);
        assert_eq!(deps.pinned_venue_versions.get("venue-a"), Some(&11));
        assert_eq!(deps.pinned_venue_versions.get("venue-b"), Some(&22));
        assert_eq!(deps.pinned_venue_versions.get("venue-c"), Some(&33));
        assert!(!deps.pinned_venue_versions.contains_key("venue-x"));
        assert_eq!(deps.shared_state_versions.len(), 3);
        assert_eq!(deps.shared_state_versions.get(&shared_a), Some(&101));
        assert_eq!(deps.shared_state_versions.get(&shared_b), Some(&202));
        assert_eq!(deps.shared_state_versions.get(&shared_c), Some(&303));

        // Verify conflicting venue version across packed cycles fails closed!
        let mut d1 = QuoteDependencyVersions::default();
        d1.pinned_venue_versions
            .insert("venue-shared".to_string(), 5);
        let mut d2 = QuoteDependencyVersions::default();
        d2.pinned_venue_versions
            .insert("venue-shared".to_string(), 6);
        assert_eq!(
            QuoteDependencyVersions::union_all(&[&d1, &d2]),
            Err(QuoteVersionConflict::VenueVersionMismatch {
                venue_key: "venue-shared".to_string(),
                existing_version: 5,
                incoming_version: 6,
            })
        );

        // Verify progressive fallback: if adding C fails Pareto bid, cleanly keeps A+B
        // with ONLY A U B venue/shared versions (never leaking C's versions)!
        let fallback_ab = select_best_pareto_accumulated_pack(&cfg, &all, |prefix| {
            let n = prefix.selected.len();
            if n == 2 {
                Some(PackedSimulationEvaluation {
                    packed_gross_weth: U256::from(80_000_000_000_000_000u128),
                    packed_billed_tx_gas: 360_000,
                    packed_pre_refund_inner_gas: Some(320_000),
                    packed_calldata_zero_bytes: 100,
                    packed_calldata_nonzero_bytes: 250,
                    packed_coinbase_bid_wei: U256::from(60_000_000_000_000_000u128),
                    packed_expected_net_wei: U256::from(10_000_000_000_000_000u128),
                    primary_single_bid_wei: U256::from(35_000_000_000_000_000u128),
                    primary_single_net_wei: U256::from(5_000_000_000_000_000u128),
                    next_base_fee_wei: U256::from(10_000_000_000u64),
                    min_net_profit_wei: U256::from(1_000_000_000_000_000u64),
                })
            } else {
                // 3-cycle C degrades bid below A+B -> rejected!
                Some(PackedSimulationEvaluation {
                    packed_gross_weth: U256::from(85_000_000_000_000_000u128),
                    packed_billed_tx_gas: 540_000,
                    packed_pre_refund_inner_gas: Some(480_000),
                    packed_calldata_zero_bytes: 120,
                    packed_calldata_nonzero_bytes: 350,
                    packed_coinbase_bid_wei: U256::from(55_000_000_000_000_000u128),
                    packed_expected_net_wei: U256::from(10_000_000_000_000_000u128),
                    primary_single_bid_wei: U256::from(35_000_000_000_000_000u128),
                    primary_single_net_wei: U256::from(5_000_000_000_000_000u128),
                    next_base_fee_wei: U256::from(10_000_000_000u64),
                    min_net_profit_wei: U256::from(1_000_000_000_000_000u64),
                })
            }
        })
        .expect("fallback A+B must survive when C degrades Pareto bid");
        assert_eq!(fallback_ab.pack.selected.len(), 2);
        assert!(fallback_ab
            .pack
            .merged_quote_dependencies
            .pinned_venue_versions
            .contains_key("venue-a"));
        assert!(fallback_ab
            .pack
            .merged_quote_dependencies
            .pinned_venue_versions
            .contains_key("venue-b"));
        assert!(!fallback_ab
            .pack
            .merged_quote_dependencies
            .pinned_venue_versions
            .contains_key("venue-c"));

        // Disabled packing immediately returns None
        let cfg_off = MultiCyclePackConfig::production_default(false, true, true, weth(), Some(0));
        assert!(select_disjoint_weth_cycles_for_packing(&cfg_off, &all).is_none());
    }

    #[test]
    fn p0_c5_two_pass_bidirectional_extra_marks_and_depth_score_edge_cases() {
        let t1 = addr(0x21);
        let t2 = addr(0x22);
        let t3_one_sided = addr(0x23);

        let index = EdgeTopologyIndex::from_records(vec![
            mk_edge(
                "w_t1",
                "p1",
                weth(),
                t1,
                vec!["p1"],
                vec!["p1"],
                Some(f64::NAN),
            ),
            mk_edge("t1_w", "p2", t1, weth(), vec!["p2"], vec!["p2"], Some(0.0)),
            mk_edge("t1_t2", "p3", t1, t2, vec!["p3"], vec!["p3"], Some(250.9)),
            mk_edge(
                "t2_t1",
                "p4",
                t2,
                t1,
                vec!["p4"],
                vec!["p4"],
                Some(999_999.0),
            ),
            // One-sided t1 -> t3 only (no t3 -> marked return path!)
            mk_edge(
                "t1_t3",
                "p5",
                t1,
                t3_one_sided,
                vec!["p5"],
                vec!["p5"],
                None,
            ),
        ]);

        let mut base_marks = BTreeMap::new();
        base_marks.insert(weth(), TokenMarkRate::one());

        let overlay = vec![
            EdgeQuote::new("w_t1", U256::from(100u64), U256::from(200u64)),
            EdgeQuote::new("t1_w", U256::from(200u64), U256::from(100u64)), // T1 = 1/2 WETH
            EdgeQuote::new("t1_t2", U256::from(100u64), U256::from(400u64)),
            EdgeQuote::new("t2_t1", U256::from(400u64), U256::from(100u64)), // T2 = 1/4 T1 = 1/8 WETH
            EdgeQuote::new("t1_t3", U256::from(100u64), U256::from(100u64)),
        ];

        let extra = derive_bidirectional_extra_marks(
            &index,
            &base_marks,
            &overlay,
            &[],
            &BTreeSet::new(),
            &BTreeSet::new(),
        );
        assert!(extra.contains_key(&t1));
        assert!(
            extra.contains_key(&t2),
            "2nd pass must derive bidirectional T2 from T1"
        );
        assert!(
            !extra.contains_key(&t3_one_sided),
            "1-sided T3 must stay unvalued"
        );

        // P0-03: Valid positive raw-quote edge on unvalued T3 MUST be Admitted with empty
        // valuation sentinel (not DroppedUnvalued, never fabricating val_float = 1.0).
        let t3_val = evaluate_overlay_edge_valuation(
            &index,
            &overlay[4],
            true,
            &BTreeSet::new(),
            None,
            &base_marks,
            &extra,
        );
        match t3_val {
            EdgeValuationStatus::Admitted {
                val_num,
                val_den,
                val_float,
                quote_float,
                ..
            } => {
                assert_eq!(val_num.bits(), 0);
                assert_eq!(val_den.bits(), 0);
                assert_eq!(val_float, 0.0);
                assert!(quote_float.is_finite() && quote_float > 0.0);
            }
            other => panic!("P0-03: expected Admitted for valid-raw-quote T3 edge, got {other:?}"),
        }

        // D1-F: retired capacity helper ignores depth_score completely and always returns 0
        let mut all_marks = base_marks;
        all_marks.extend(extra);
        let mut qmap = HashMap::new();
        qmap.insert(
            "w_t1".to_string(),
            (U256::from(1_000u64), U256::from(2_000u64)),
        );
        qmap.insert(
            "t1_w".to_string(),
            (U256::from(2_000u64), U256::from(1_000u64)),
        );
        qmap.insert(
            "t1_t2".to_string(),
            (U256::from(2_000u64), U256::from(8_000u64)),
        );
        qmap.insert(
            "t2_t1".to_string(),
            (U256::from(8_000u64), U256::from(2_000u64)),
        );

        let cap_zero = estimate_cycle_two_sided_capacity_weth(
            &["w_t1".into(), "t1_t2".into(), "t2_t1".into(), "t1_w".into()],
            &index,
            &qmap,
            &HashMap::new(),
            &all_marks,
            weth(),
        );
        assert_eq!(cap_zero, BigUint::from(0u32));

        // 8-decimal WBTC and hop-by-hop valuation floor division (real valuation preserved 100%!)
        let wbtc_rate = token_rate_from_weth_price_with_decimals(
            U256::from(30_000_000_000_000_000_000u128), // 30 WETH per 1 WBTC
            8,
        )
        .expect("8-decimal rate");
        let half_wbtc = U256::from(50_000_000u64); // 0.5 WBTC
        assert_eq!(
            convert_token_amount_to_weth_wei(addr(0x88), half_wbtc, Some(&wbtc_rate), weth()),
            Some(U256::from(15_000_000_000_000_000_000u128))
        );
        assert_eq!(
            convert_weth_wei_to_token_amount(
                addr(0x88),
                U256::from(15_000_000_000_000_000_000u128),
                Some(&wbtc_rate),
                weth()
            ),
            Some(half_wbtc)
        );
        assert_eq!(
            value_token_via_path_to_weth(
                U256::from(1_000u64),
                &[
                    (U256::from(3u64), U256::from(2u64)), // floor(1000 * 2 / 3) = 666
                    (U256::from(10u64), U256::from(3u64)), // floor(666 * 3 / 10) = 199
                ]
            ),
            Some(U256::from(199u64))
        );
    }

    #[test]
    fn p0_b7_incumbent_present_post_dedup_vs_explicitly_invalidated() {
        let index = EdgeTopologyIndex::from_records(vec![
            mk_edge(
                "e1",
                "p1",
                weth(),
                usdc(),
                vec!["p1"],
                vec!["p1"],
                Some(200.0),
            ),
            mk_edge(
                "e2",
                "p2",
                usdc(),
                weth(),
                vec!["p2"],
                vec!["p2"],
                Some(200.0),
            ),
        ]);
        let mut quotes = HashMap::new();
        quotes.insert(
            "e1".to_string(),
            (U256::from(1_000u64), U256::from(2_000u64)),
        );
        quotes.insert(
            "e2".to_string(),
            (U256::from(2_000u64), U256::from(1_050u64)),
        );
        let mut marks = BTreeMap::new();
        marks.insert(weth(), TokenMarkRate::one());
        marks.insert(usdc(), TokenMarkRate::from_u128(1, 2).expect("mark"));

        let ranked = vec![RankedCycleCandidate {
            edge_ids: vec!["e1".into(), "e2".into()],
            spread_num: BigUint::from(105u32),
            spread_den: BigUint::from(100u32),
            spread_bps: 500.0,
            hops: 2,
            hop_bucket: 0,
            in_bucket_rank: 1,
            merged_rank: 1,
        }];

        // A failed sibling cannot suppress the quoted direction. An untouched
        // static leg still rejects both the normal seat and the incumbent.
        for (active, touched, blocked) in [(true, false, false), (false, true, false), (false, false, true)] {
            let empty = HashMap::new();
            let touched_instances = if touched { HashSet::from(["p1".to_string()]) } else { HashSet::new() };
            let prep = prepare_r3a_seat_selection(&R3aSeatPrepInput {
                ranked_candidates: &ranked,
                pre_filter_reasons: &[],
                index: &index,
                active_quotes: if active { &quotes } else { &empty },
                base_quotes: &quotes,
                token_marks: &marks,
                weth_address: weth(),
                disabled_edge_ids: &BTreeSet::new(),
                rejected_pool_instance_keys: &HashSet::from(["p1".to_string()]),
                touched_instance_keys: &touched_instances,
                incumbent_route_edge_ids: Some(&ranked[0].edge_ids),
                max_cycles: 28,
                distinct_scan_cap: 112,
                multi_cycle_packing_enabled: true,
                requested_fine_top_k: None,
            });
            assert_eq!(prep.candidates[0].pre_filter_reason, blocked.then_some(SeatFilterReason::RejectCachePool));
            assert_eq!(prep.incumbent_explicitly_invalidated, blocked);
        }

        // Case A: Incumbent ALREADY survived post-dedup (rotated order [e2, e1]) -> no duplicate synthesis!
        let inc_rot = vec!["e2".to_string(), "e1".to_string()];
        let prep_present = prepare_r3a_seat_selection(&R3aSeatPrepInput {
            ranked_candidates: &ranked,
            pre_filter_reasons: &[],
            index: &index,
            active_quotes: &quotes,
            base_quotes: &HashMap::new(),
            token_marks: &marks,
            weth_address: weth(),
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: Some(&inc_rot),
            max_cycles: 28,
            distinct_scan_cap: 112,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
        });
        assert!(prep_present.synthesized_incumbent.is_none());
        assert_eq!(
            prep_present.incumbent_route_keys,
            vec!["e1->e2".to_string()]
        );
        assert!(!prep_present.incumbent_explicitly_invalidated);

        // Case C: Incumbent has a disabled edge -> explicitly invalidated, NOT synthesized, NOT pinned!
        let disabled = BTreeSet::from(["e2".to_string()]);
        let prep_invalid = prepare_r3a_seat_selection(&R3aSeatPrepInput {
            ranked_candidates: &ranked,
            pre_filter_reasons: &[],
            index: &index,
            active_quotes: &quotes,
            base_quotes: &HashMap::new(),
            token_marks: &marks,
            weth_address: weth(),
            disabled_edge_ids: &disabled,
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: Some(&inc_rot),
            max_cycles: 28,
            distinct_scan_cap: 112,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
        });
        assert!(prep_invalid.incumbent_explicitly_invalidated);
        assert!(prep_invalid.synthesized_incumbent.is_none());
        assert!(prep_invalid.incumbent_route_keys.is_empty());
    }

    #[test]
    fn u2_drop_readonly_resources_shared_prop_amm_cap7_opposite_public_flashloan_gate2_and_p0_02() {
        assert_eq!(MAX_SHARED_PROP_AMM_PACK, 7);
        assert_eq!(MAX_PACKED_DISJOINT_CYCLES, 8);

        // 1. Read-only `edgeRec.resources` (e.g. shared oracle) do NOT falsely block packing,
        //    while write `conflict_resources` & Curve `extraResourcePools` DO block!
        let index = EdgeTopologyIndex::from_records(vec![
            mk_edge(
                "pub_a_readonly",
                "pool_pub_a",
                weth(),
                usdc(),
                vec!["pool_pub_a", "execution-resource:shared-readonly-oracle"],
                vec!["pool_pub_a"],
                None,
            ),
            mk_edge(
                "pub_b_readonly",
                "pool_pub_b",
                weth(),
                usdc(),
                vec!["pool_pub_b", "execution-resource:shared-readonly-oracle"],
                vec!["pool_pub_b"],
                None,
            ),
            mk_edge(
                "pub_c_readonly",
                "pool_pub_c",
                weth(),
                usdc(),
                vec!["pool_pub_c", "execution-resource:shared-readonly-oracle"],
                vec!["pool_pub_c"],
                None,
            ),
            mk_edge(
                "pub_d_readonly",
                "pool_pub_d",
                weth(),
                usdc(),
                vec!["pool_pub_d", "execution-resource:shared-readonly-oracle"],
                vec!["pool_pub_d"],
                None,
            ),
            mk_edge(
                "pub_e_readonly",
                "pool_pub_e",
                weth(),
                usdc(),
                vec!["pool_pub_e", "execution-resource:shared-readonly-oracle"],
                vec!["pool_pub_e"],
                None,
            ),
            mk_edge(
                "pub_f_readonly",
                "pool_pub_f",
                weth(),
                usdc(),
                vec!["pool_pub_f", "execution-resource:shared-readonly-oracle"],
                vec!["pool_pub_f"],
                None,
            ),
            mk_edge(
                "pub_g_readonly",
                "pool_pub_g",
                weth(),
                usdc(),
                vec!["pool_pub_g", "execution-resource:shared-readonly-oracle"],
                vec!["pool_pub_g"],
                None,
            ),
            mk_edge(
                "pub_h_readonly",
                "pool_pub_h",
                weth(),
                usdc(),
                vec!["pool_pub_h", "execution-resource:shared-readonly-oracle"],
                vec!["pool_pub_h"],
                None,
            ),
            mk_edge(
                "curve_meta_leg",
                "curve_meta",
                weth(),
                usdc(),
                vec!["curve_meta", "execution-resource:shared-readonly-oracle"],
                vec!["curve_meta", "curve_3pool_extra"],
                None,
            ),
            mk_edge(
                "curve_3pool_leg",
                "curve_3pool_extra",
                usdc(),
                weth(),
                vec!["curve_3pool_extra"],
                vec!["curve_3pool_extra"],
                None,
            ),
            // PropAMM pool P in forward direction (USDC -> WETH) with its own vault + read-only oracle
            mk_edge(
                "prop_p_fwd",
                "prop_amm_p",
                usdc(),
                weth(),
                vec!["prop_amm_p", "execution-resource:shared-readonly-oracle"],
                vec!["prop_amm_p", "vault_prop_p"],
                None,
            ),
            // PropAMM pool P in OPPOSITE direction (WETH -> USDC)
            mk_edge(
                "prop_p_rev",
                "prop_amm_p",
                weth(),
                usdc(),
                vec!["prop_amm_p"],
                vec!["prop_amm_p", "vault_prop_p"],
                None,
            ),
            // Second DIFFERENT PropAMM Q sharing `vault_prop_p` -> cross-pool shared vault conflict!
            mk_edge(
                "prop_q_shared_vault",
                "prop_amm_q",
                usdc(),
                weth(),
                vec!["prop_amm_q"],
                vec!["prop_amm_q", "vault_prop_p"],
                None,
            ),
        ]);

        let (p_a, e_a) = collect_cycle_conflict_resources(&["pub_a_readonly".into()], &index);
        let (p_b, e_b) = collect_cycle_conflict_resources(&["pub_b_readonly".into()], &index);
        assert_eq!(p_a, vec!["pool_pub_a"]);
        assert!(
            e_a.is_empty(),
            "read-only edgeRec.resources MUST NOT leak into conflict resources: {e_a:?}"
        );
        assert_eq!(p_b, vec!["pool_pub_b"]);
        assert!(e_b.is_empty());

        let (p_cm, e_cm) = collect_cycle_conflict_resources(&["curve_meta_leg".into()], &index);
        assert_eq!(p_cm, vec!["curve_meta"]);
        assert_eq!(
            e_cm,
            vec!["curve_3pool_extra"],
            "Curve extraResourcePools MUST remain strictly preserved"
        );

        let prop_set = HashSet::from([
            "prop_p_fwd".to_string(),
            "prop_p_rev".to_string(),
            "prop_q_shared_vault".to_string(),
        ]);

        let one_eth = U256::from(1_000_000_000_000_000_000u128);
        let mk_from_edges = |idx: usize,
                             edges: Vec<&str>,
                             gross_finney: u128,
                             net_finney: u128,
                             venue: (&str, u64),
                             shared: (Address, u64),
                             flashloan: Option<FlashloanBorrowUsage>| {
            let eids: Vec<String> = edges.into_iter().map(str::to_string).collect();
            let pack_res = collect_cycle_pack_resources(&eids, &index, &prop_set);
            let mut deps = QuoteDependencyVersions::default();
            deps.pinned_venue_versions.insert(venue.0.to_string(), venue.1);
            deps.shared_state_versions.insert(shared.0, shared.1);
            PackableCycleCandidate {
                cycle_index: idx,
                edge_ids: eids,
                primary_pools: pack_res.primary_public_pools,
                extra_resource_pools: pack_res.extra_public_conflict_resources,
                prop_amm_legs: pack_res.prop_amm_legs,
                flashloan_borrow: flashloan,
                profit_token: weth(),
                amount_in_weth: one_eth,
                gross_profit_weth: U256::from(gross_finney * 1_000_000_000_000_000u128),
                est_net_wei: U256::from(net_finney * 1_000_000_000_000_000u128),
                gas_used: 180_000,
                pre_refund_inner_gas_used: Some(150_000),
                standalone_tx_gas_measured: true,
                calldata_zero_bytes: 64,
                calldata_nonzero_bytes: 128,
                quote_dependencies: deps,
            }
        };

        let cfg = MultiCyclePackConfig::production_default(true, true, true, weth(), Some(0));
        assert_eq!(cfg.max_packed_cycles, 8);
        assert!(cfg.max_total_inner_gas >= 2_800_000);

        // 2. Same-direction shared PropAMM: 7 cycles pack cleanly, 8th cycle on SAME PropAMM
        //    rejected (> 7), while an 8th disjoint cycle on a distinct pool packs cleanly up to 8!
        let c1 = mk_from_edges(
            0,
            vec!["pub_a_readonly", "prop_p_fwd"],
            50,
            45,
            ("venue-p", 7),
            (addr(0x61), 10),
            None,
        );
        // Same public pool `pub_a_readonly` + same PropAMM -> MUST BE REJECTED!
        let c_shared_pub = mk_from_edges(
            1,
            vec!["pub_a_readonly", "prop_p_fwd"],
            48,
            44,
            ("venue-bad-pub", 99),
            (addr(0x69), 99),
            None,
        );
        // Opposite direction on same PropAMM (`prop_p_rev`) + disjoint public pool -> MUST BE REJECTED!
        let c_opp_dir = mk_from_edges(
            2,
            vec!["pub_b_readonly", "prop_p_rev"],
            47,
            43,
            ("venue-bad-opp", 99),
            (addr(0x6a), 99),
            None,
        );
        // Different PropAMM Q sharing `vault_prop_p` -> MUST BE REJECTED!
        let c_shared_vault = mk_from_edges(
            3,
            vec!["pub_b_readonly", "prop_q_shared_vault"],
            46,
            42,
            ("venue-bad-vault", 99),
            (addr(0x6b), 99),
            None,
        );
        // 2nd..7th valid same-direction PropAMM cycles (disjoint public `pub_b..pub_g`) -> ACCEPTED!
        let c2 = mk_from_edges(
            4,
            vec!["pub_b_readonly", "prop_p_fwd"],
            40,
            36,
            ("venue-p", 7),
            (addr(0x62), 20),
            None,
        );
        let c3 = mk_from_edges(
            5,
            vec!["pub_c_readonly", "prop_p_fwd"],
            35,
            31,
            ("venue-p", 7),
            (addr(0x63), 0), // 0-sentinel preserved!
            None,
        );
        let c4 = mk_from_edges(
            6,
            vec!["pub_d_readonly", "prop_p_fwd"],
            34,
            30,
            ("venue-p", 7),
            (addr(0x64), 40),
            None,
        );
        let c5 = mk_from_edges(
            7,
            vec!["pub_e_readonly", "prop_p_fwd"],
            33,
            29,
            ("venue-p", 7),
            (addr(0x65), 50),
            None,
        );
        let c6 = mk_from_edges(
            8,
            vec!["pub_f_readonly", "prop_p_fwd"],
            32,
            28,
            ("venue-p", 7),
            (addr(0x66), 60),
            None,
        );
        let c7 = mk_from_edges(
            9,
            vec!["pub_g_readonly", "prop_p_fwd"],
            31,
            27,
            ("venue-p", 7),
            (addr(0x67), 70),
            None,
        );
        // 8th same-direction PropAMM cycle (disjoint public `pub_h_readonly`) -> REJECTED (> 7)!
        let c8_over_prop_cap = mk_from_edges(
            10,
            vec!["pub_h_readonly", "prop_p_fwd"],
            30,
            26,
            ("venue-bad-8th", 99),
            (addr(0x68), 80),
            None,
        );
        // Disjoint 8th cycle on unrelated `curve_meta_leg` -> ACCEPTED up to MAX_PACKED_DISJOINT_CYCLES = 8!
        let c8_disjoint = mk_from_edges(
            11,
            vec!["curve_meta_leg"],
            29,
            25,
            ("venue-curve", 12),
            (addr(0x6c), 90),
            None,
        );

        assert!(cycles_share_conflict_resource(&c1, &c_shared_pub));
        assert!(cycles_share_conflict_resource(&c1, &c_opp_dir));
        assert!(cycles_share_conflict_resource(&c1, &c_shared_vault));
        assert!(!cycles_share_conflict_resource(&c1, &c2));

        let sel7 = select_disjoint_weth_cycles_for_packing(
            &cfg,
            &[
                c1.clone(),
                c_shared_pub,
                c_opp_dir,
                c_shared_vault,
                c2.clone(),
                c3.clone(),
                c4.clone(),
                c5.clone(),
                c6.clone(),
                c7.clone(),
                c8_over_prop_cap.clone(),
            ],
        )
        .expect("7-cycle same-direction PropAMM pack must succeed");
        let sel_ids: Vec<usize> = sel7.selected.iter().map(|c| c.cycle_index).collect();
        assert_eq!(
            sel_ids,
            vec![0, 4, 5, 6, 7, 8, 9],
            "must select exactly 7 same-direction PropAMM cycles and reject shared-public, opposite-dir, shared-vault, and 8th shared-PropAMM cycle!"
        );
        assert_eq!(
            sel7.merged_quote_dependencies.pinned_venue_versions,
            BTreeMap::from([("venue-p".to_string(), 7)])
        );
        assert_eq!(
            sel7.merged_quote_dependencies.shared_state_versions,
            BTreeMap::from([
                (addr(0x61), 10),
                (addr(0x62), 20),
                (addr(0x63), 0),
                (addr(0x64), 40),
                (addr(0x65), 50),
                (addr(0x66), 60),
                (addr(0x67), 70),
            ])
        );

        // Adding an 8th disjoint non-PropAMM cycle fills up to `MAX_PACKED_DISJOINT_CYCLES = 8`!
        let sel8 = select_disjoint_weth_cycles_for_packing(
            &cfg,
            &[
                c1.clone(),
                c2.clone(),
                c3.clone(),
                c4.clone(),
                c5.clone(),
                c6.clone(),
                c7.clone(),
                c8_over_prop_cap,
                c8_disjoint,
            ],
        )
        .expect("8-cycle pack (7 shared PropAMM + 1 disjoint) must succeed");
        assert_eq!(
            sel8.selected.iter().map(|c| c.cycle_index).collect::<Vec<_>>(),
            vec![0, 4, 5, 6, 7, 8, 9, 11]
        );

        // 3. Cumulative shared flashloan borrow cap:
        //    Morpho WETH cap = 100 WETH -> C1 (60) + C2 (35) = 95 <= 100 PASS; C3 (20) -> 115 > 100 REJECT!
        //    Distinct provider (Balancer 80 WETH) -> PASS!
        let cap_100 = U256::from(100u128) * one_eth;
        let fl_morpho = |amt_eth: u128| {
            Some(FlashloanBorrowUsage {
                provider_key: "morpho-flash:morpho-v1".to_string(),
                borrow_token: weth(),
                borrow_amount_in: U256::from(amt_eth) * one_eth,
                available_borrow_cap: Some(cap_100),
            })
        };
        let fl_balancer = Some(FlashloanBorrowUsage {
            provider_key: "balancer-flash:balancer-v2".to_string(),
            borrow_token: weth(),
            borrow_amount_in: U256::from(80u128) * one_eth,
            available_borrow_cap: Some(cap_100),
        });
        let f1 = mk_from_edges(0, vec!["pub_a_readonly", "prop_p_fwd"], 50, 45, ("v1", 1), (addr(0x71), 1), fl_morpho(60));
        let f2 = mk_from_edges(1, vec!["pub_b_readonly", "prop_p_fwd"], 40, 36, ("v2", 2), (addr(0x72), 2), fl_morpho(35));
        let f3_over = mk_from_edges(2, vec!["pub_c_readonly", "prop_p_fwd"], 35, 31, ("v3", 3), (addr(0x73), 3), fl_morpho(20));
        let f4_balancer = mk_from_edges(3, vec!["curve_meta_leg"], 25, 21, ("v4", 4), (addr(0x74), 4), fl_balancer);
        let f5_curve_conflict = mk_from_edges(4, vec!["curve_3pool_leg"], 24, 20, ("v5", 5), (addr(0x75), 5), None);

        let sel_fl = select_disjoint_weth_cycles_for_packing(
            &cfg,
            &[f1, f2, f3_over, f4_balancer, f5_curve_conflict],
        )
        .expect("flashloan cap pack");
        let fl_ids: Vec<usize> = sel_fl.selected.iter().map(|c| c.cycle_index).collect();
        assert_eq!(
            fl_ids,
            vec![0, 1, 3],
            "must admit f1(60)+f2(35)<=100 Morpho, reject f3(20->115>100), admit distinct-provider f4, and reject Curve extraResourcePools conflict f5!"
        );

        // 4. Gate 2 worst-case gas survival guard rejects unsafe pack at high base fee!
        let high_bf_eval = PackedSimulationEvaluation {
            packed_gross_weth: U256::from(125_000_000_000_000_000u128),
            packed_billed_tx_gas: 1_100_000,
            packed_pre_refund_inner_gas: Some(1_050_000),
            packed_calldata_zero_bytes: 120,
            packed_calldata_nonzero_bytes: 360,
            packed_coinbase_bid_wei: U256::from(90_000_000_000_000_000u128),
            packed_expected_net_wei: U256::from(10_000_000_000_000_000u128),
            primary_single_bid_wei: U256::from(30_000_000_000_000_000u128),
            primary_single_net_wei: U256::from(5_000_000_000_000_000u128),
            next_base_fee_wei: U256::from(200_000_000_000u64), // 200 gwei -> primary 0.05 ETH cannot cover worst-case 7-cycle gas!
            min_net_profit_wei: U256::from(1_000_000_000_000_000u64),
        };
        assert!(
            evaluate_packed_pareto_and_survival(&sel7, &high_bf_eval).is_none(),
            "Gate 2 MUST reject unsafe packed bundle when primary cannot survive worst-case packed gas"
        );
    }

    #[test]
    fn r001_maker_bucket_seat_selection_protects_goliath_7_pools_elzorro_and_wilbrr_goliath_against_zero_rel_spam() {
        use crate::closure::{
            select_r3a_seats, R3aFilterReason, R3aSeatCandidateInput, R3aSeatSelectionConfig,
        };

        // Maker bit assignments:
        // bit 0: FakeZero (0% landing reliability -> 0 bps)
        // bit 1: Goliath  (90% landing reliability -> 9000 bps) -> top1 pure single maker!
        // bit 2: ElZorro  (75% landing reliability -> 7500 bps) -> Bucket B!
        // bit 3: Metric   (80% landing reliability -> 8000 bps) -> Bucket B!
        // bit 4: Wilbrr   (omitted from slice -> defaults to 5000 bps) -> Bucket B & cross Bucket C!
        const MASK_FAKE: u64 = 1u64 << 0;
        const MASK_GOLIATH: u64 = 1u64 << 1;
        const MASK_ELZORRO: u64 = 1u64 << 2;
        const MASK_METRIC: u64 = 1u64 << 3;
        const MASK_WILBRR: u64 = 1u64 << 4;

        let reliability_bps: Vec<u16> = vec![0, 9_000, 7_500, 8_000]; // bit 4 missing -> 5000 bps default

        let mut edges = Vec::new();
        let mut edge_maker_mask: HashMap<String, u64> = HashMap::new();
        let mut quotes: HashMap<String, (U256, U256)> = HashMap::new();
        let mut ranked: Vec<RankedCycleCandidate> = Vec::new();
        let mut next_rank = 1usize;

        let mut add_edge = |eid: &str, inst: &str, tin: Address, tout: Address, mask: u64| {
            edges.push(mk_edge(eid, inst, tin, tout, vec![inst], vec![inst], None));
            if mask != 0 {
                edge_maker_mask.insert(eid.to_string(), mask);
            }
            quotes.insert(
                eid.to_string(),
                (U256::from(1_000_000u64), U256::from(1_050_000u64)),
            );
        };

        // Shared maker edges
        add_edge("e_fake_leg", "maker_fake", weth(), usdc(), MASK_FAKE);
        add_edge("e_goliath_leg", "maker_goliath", weth(), usdc(), MASK_GOLIATH);
        add_edge("e_elzorro_leg", "maker_elzorro", weth(), usdc(), MASK_ELZORRO);
        add_edge("e_metric_leg", "maker_metric", weth(), usdc(), MASK_METRIC);
        add_edge("e_wilbrr_leg", "maker_wilbrr", usdc(), weth(), MASK_WILBRR);

        // 1) 20 inflated 0%-reliability FakeZero cycles topping raw spread_bps (5000..4810 bps)!
        //    Include both 2-hop AND 3-hop FakeZero cycles to ensure closure's 3-hop floor cannot
        //    pull 0%-reliability cycles ahead of Bucket A/B/C!
        for i in 0..20usize {
            let pub_eid = format!("e_pub_fake_{i}");
            let pub_pool = format!("pool_fake_{i}");
            add_edge(&pub_eid, &pub_pool, usdc(), weth(), 0);
            let eids = if i < 14 {
                vec!["e_fake_leg".to_string(), pub_eid]
            } else {
                let mid_eid = format!("e_pub_fake_mid_{i}");
                let mid_pool = format!("pool_fake_mid_{i}");
                add_edge(&mid_eid, &mid_pool, usdc(), token_x(), 0);
                vec!["e_fake_leg".to_string(), mid_eid, pub_eid]
            };
            ranked.push(RankedCycleCandidate {
                hops: eids.len(),
                hop_bucket: hop_bucket_index(eids.len()),
                edge_ids: eids,
                spread_num: BigUint::from(150u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 5_000.0 - (i as f64) * 10.0,
                in_bucket_rank: i + 1,
                merged_rank: next_rank,
            });
            next_rank += 1;
        }

        // 2) Pure Goliath (top1_mask) across 7 distinct USDC/USDT/WBTC V3/V4/V2 public pools
        //    (plus 3 extra 3-hop Goliath routes reusing `pub_goliath_0` to verify Pass A1 picks
        //    ALL 7 disjoint public pools before overlapping 3-hops!).
        let goliath_pools = [
            "univ3_usdc_500",
            "univ3_usdt_500",
            "univ4_usdc_100",
            "univ4_usdt_500",
            "univ2_usdc_3000",
            "univ3_wbtc_3000",
            "curve_usdt_3pool",
        ];
        for (i, pool) in goliath_pools.iter().enumerate() {
            let pub_eid = format!("e_pub_gol_{i}");
            add_edge(&pub_eid, pool, usdc(), weth(), 0);
            ranked.push(RankedCycleCandidate {
                edge_ids: vec!["e_goliath_leg".to_string(), pub_eid],
                spread_num: BigUint::from(104u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 260.0 - (i as f64) * 5.0, // ev = 234..207 bps
                hops: 2,
                hop_bucket: 0,
                in_bucket_rank: 21 + i,
                merged_rank: next_rank,
            });
            next_rank += 1;
        }
        // Higher-spread overlapping 3-hop Goliath routes reusing `univ3_usdc_500`
        for i in 0..3usize {
            let extra_eid = format!("e_pub_gol_overlap_{i}");
            add_edge(&extra_eid, &format!("overlap_pool_{i}"), token_x(), weth(), 0);
            ranked.push(RankedCycleCandidate {
                edge_ids: vec![
                    "e_goliath_leg".to_string(),
                    "e_pub_gol_0".to_string(),
                    extra_eid,
                ],
                spread_num: BigUint::from(104u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 258.0 - (i as f64), // ev ~232 bps (higher than pools 1..6!)
                hops: 3,
                hop_bucket: 1,
                in_bucket_rank: 10 + i,
                merged_rank: next_rank,
            });
            next_rank += 1;
        }

        // 3) Bucket B: 10 pure Metric cycles (higher EV) + pure ElZorro `1713` (lower EV)
        //    Pass B1 must guarantee pure ElZorro `1713` still enters Bucket B even with 10 Metric cycles!
        for i in 0..10usize {
            let pub_eid = format!("e_pub_metric_{i}");
            add_edge(&pub_eid, &format!("metric_pub_{i}"), usdc(), weth(), 0);
            ranked.push(RankedCycleCandidate {
                edge_ids: vec!["e_metric_leg".to_string(), pub_eid],
                spread_num: BigUint::from(103u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 220.0 - (i as f64) * 2.0, // ev = 176..161.6 bps
                hops: 2,
                hop_bucket: 0,
                in_bucket_rank: 30 + i,
                merged_rank: next_rank,
            });
            next_rank += 1;
        }
        add_edge("e_pub_elzorro_1713", "elzorro_pub_1713", usdc(), weth(), 0);
        ranked.push(RankedCycleCandidate {
            edge_ids: vec!["e_elzorro_leg".to_string(), "e_pub_elzorro_1713".to_string()],
            spread_num: BigUint::from(102u32),
            spread_den: BigUint::from(100u32),
            spread_bps: 180.0, // ev = 135 bps (< all 10 Metric cycles!)
            hops: 2,
            hop_bucket: 0,
            in_bucket_rank: 45,
            merged_rank: next_rank,
        });
        next_rank += 1;

        // 4) Bucket C: cross-maker `7297 Wilbrr + Goliath` (`mask = WILBRR | GOLIATH`, w = 0.5 * 0.9 = 0.45)
        //    plus 4 pure-public cycles (`mask = 0`, w = 1.0).
        ranked.push(RankedCycleCandidate {
            edge_ids: vec!["e_goliath_leg".to_string(), "e_wilbrr_leg".to_string()],
            spread_num: BigUint::from(105u32),
            spread_den: BigUint::from(100u32),
            spread_bps: 400.0, // ev = 400 * 0.45 = 180 bps!
            hops: 2,
            hop_bucket: 0,
            in_bucket_rank: 46,
            merged_rank: next_rank,
        });
        next_rank += 1;
        for i in 0..4usize {
            let a_eid = format!("e_pure_pub_a_{i}");
            let b_eid = format!("e_pure_pub_b_{i}");
            add_edge(&a_eid, &format!("pure_pub_a_{i}"), weth(), usdc(), 0);
            add_edge(&b_eid, &format!("pure_pub_b_{i}"), usdc(), weth(), 0);
            ranked.push(RankedCycleCandidate {
                edge_ids: vec![a_eid, b_eid],
                spread_num: BigUint::from(101u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 90.0 - (i as f64) * 5.0,
                hops: 2,
                hop_bucket: 0,
                in_bucket_rank: 50 + i,
                merged_rank: next_rank,
            });
            next_rank += 1;
        }

        let index = EdgeTopologyIndex::from_records(edges);
        let marks = BTreeMap::from([(weth(), TokenMarkRate::one())]);
        let prep_input = R3aSeatPrepInput {
            ranked_candidates: &ranked,
            pre_filter_reasons: &[],
            index: &index,
            active_quotes: &quotes,
            base_quotes: &HashMap::new(),
            token_marks: &marks,
            weth_address: weth(),
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: None,
            max_cycles: 28,
            distinct_scan_cap: 112,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
        };

        // Regression check: `None` matches legacy `prepare_r3a_seat_selection` bit-for-bit!
        let legacy = prepare_r3a_seat_selection(&prep_input);
        let none_bucket = prepare_r3a_seat_selection_with_maker_buckets(&prep_input, None);
        assert_eq!(legacy, none_bucket);

        // Maker-bucketed prep fed straight into `closure::select_r3a_seats` + `post_process_r3a_seats`!
        let maker_cfg = MakerBucketSeatConfig {
            edge_maker_mask: &edge_maker_mask,
            maker_reliability_bps: &reliability_bps,
        };
        let prep = prepare_r3a_seat_selection_with_maker_buckets(&prep_input, Some(&maker_cfg));
        assert_eq!(prep.post_dedup_distinct_count, ranked.len());

        let to_closure_reason = |r: SeatFilterReason| match r {
            SeatFilterReason::ScanCap => R3aFilterReason::ScanCap,
            SeatFilterReason::DuplicatePoolSet => R3aFilterReason::DuplicatePoolSet,
            SeatFilterReason::RejectCachePool => R3aFilterReason::RejectCachePool,
            SeatFilterReason::RejectCacheOverlayWatermark => {
                R3aFilterReason::RejectCacheOverlayWatermark
            }
            SeatFilterReason::RejectCacheRoute => R3aFilterReason::RejectCacheRoute,
            SeatFilterReason::SeatCap => R3aFilterReason::SeatCap,
            SeatFilterReason::DeadlineExpired => R3aFilterReason::DeadlineExpired,
        };
        let from_closure_reason = |r: R3aFilterReason| match r {
            R3aFilterReason::ScanCap => SeatFilterReason::ScanCap,
            R3aFilterReason::DuplicatePoolSet => SeatFilterReason::DuplicatePoolSet,
            R3aFilterReason::RejectCachePool => SeatFilterReason::RejectCachePool,
            R3aFilterReason::RejectCacheOverlayWatermark => {
                SeatFilterReason::RejectCacheOverlayWatermark
            }
            R3aFilterReason::RejectCacheRoute => SeatFilterReason::RejectCacheRoute,
            R3aFilterReason::SeatCap => SeatFilterReason::SeatCap,
            R3aFilterReason::DeadlineExpired => SeatFilterReason::DeadlineExpired,
        };

        let seat_inputs: Vec<R3aSeatCandidateInput> = prep
            .candidates
            .iter()
            .map(|c| R3aSeatCandidateInput {
                edge_ids: c.edge_ids.clone(),
                pool_set_key: c.pool_set_key.clone(),
                spread_bps: c.spread_bps,
                capacity_weth: BigUint::from(0u32),
                pre_filter_reason: c.pre_filter_reason.map(to_closure_reason),
            })
            .collect();
        let seat_out = select_r3a_seats(
            &seat_inputs,
            &R3aSeatSelectionConfig {
                max_cycles: prep.max_cycles,
                distinct_scan_cap: prep.distinct_scan_cap,
                has_capacity: false,
                incumbent_route_keys: prep.incumbent_route_keys.clone(),
                synthesized_incumbent: None,
            },
        );
        assert_eq!(seat_out.distinct_pool_count, ranked.len());
        assert_eq!(seat_out.selected_indices.len(), 28);

        let mapped_reasons: Vec<Option<SeatFilterReason>> = seat_out
            .filter_reasons
            .iter()
            .map(|r| r.map(from_closure_reason))
            .collect();
        let finalized = post_process_r3a_seats(&prep, &seat_out.selected_indices, &mapped_reasons);
        assert_eq!(finalized.selected_seats.len(), 28);

        // 1) ALL 7 distinct pure-Goliath public pools MUST be admitted in Bucket A (first 7 seats)!
        for (i, pool) in goliath_pools.iter().enumerate() {
            let found = finalized.selected_seats.iter().any(|s| {
                s.edge_ids == vec!["e_goliath_leg".to_string(), format!("e_pub_gol_{i}")]
            });
            assert!(found, "pure Goliath public pool {pool} (#{i}) MUST enter 28 seats!");
        }
        // First 7 seats are all 7 distinct Goliath public pools (Pass A1 ahead of overlapping 3-hops!).
        for seat in finalized.selected_seats.iter().take(7) {
            assert_eq!(seat.edge_ids.len(), 2);
            assert_eq!(seat.edge_ids[0], "e_goliath_leg");
        }

        // 2) Pure ElZorro `1713` (Bucket B) MUST enter 28 seats!
        assert!(
            finalized.selected_seats.iter().any(|s| {
                s.edge_ids
                    == vec![
                        "e_elzorro_leg".to_string(),
                        "e_pub_elzorro_1713".to_string(),
                    ]
            }),
            "pure ElZorro 1713 MUST enter 28 seats via Bucket B!"
        );

        // 3) Cross-maker `7297 Wilbrr + Goliath` (Bucket C) MUST enter 28 seats!
        assert!(
            finalized.selected_seats.iter().any(|s| {
                s.edge_ids
                    == vec!["e_goliath_leg".to_string(), "e_wilbrr_leg".to_string()]
            }),
            "cross-maker 7297 Wilbrr + Goliath MUST enter 28 seats via Bucket C!"
        );

        // 4) ZERO 0%-reliability FakeZero cycles may displace positive-EV seats!
        //    We have 7+3=10 Goliath + 10 Metric + 1 ElZorro + 1 Wilbrr+Goliath + 4 pure public = 26 positive-EV,
        //    so at most 2 lossless-backfill seats (seats #26..#27) may be FakeZero, NEVER earlier!
        let fake_count = finalized
            .selected_seats
            .iter()
            .filter(|s| s.edge_ids.iter().any(|e| e == "e_fake_leg"))
            .count();
        assert_eq!(
            fake_count, 2,
            "all 26 positive-EV cycles must win before 2 lossless-backfill FakeZero seats fill 28!"
        );

        // 5) Seat #1 incumbent (`P0-B7`) strictly preserved under maker bucketing (both surviving
        //    AND synthesized incumbent)!
        let inc_edges = vec!["e_pub_elzorro_1713".to_string(), "e_elzorro_leg".to_string()]; // rotated
        let prep_inc = prepare_r3a_seat_selection_with_maker_buckets(
            &R3aSeatPrepInput {
                incumbent_route_edge_ids: Some(&inc_edges),
                ..prep_input
            },
            Some(&maker_cfg),
        );
        let inc_inputs: Vec<R3aSeatCandidateInput> = prep_inc
            .candidates
            .iter()
            .map(|c| R3aSeatCandidateInput {
                edge_ids: c.edge_ids.clone(),
                pool_set_key: c.pool_set_key.clone(),
                spread_bps: c.spread_bps,
                capacity_weth: BigUint::from(0u32),
                pre_filter_reason: c.pre_filter_reason.map(to_closure_reason),
            })
            .collect();
        let inc_out = select_r3a_seats(
            &inc_inputs,
            &R3aSeatSelectionConfig {
                max_cycles: prep_inc.max_cycles,
                distinct_scan_cap: prep_inc.distinct_scan_cap,
                has_capacity: false,
                incumbent_route_keys: prep_inc.incumbent_route_keys.clone(),
                synthesized_incumbent: None,
            },
        );
        let inc_mapped: Vec<Option<SeatFilterReason>> = inc_out
            .filter_reasons
            .iter()
            .map(|r| r.map(from_closure_reason))
            .collect();
        let inc_fin = post_process_r3a_seats(&prep_inc, &inc_out.selected_indices, &inc_mapped);
        assert_eq!(inc_fin.selected_seats.len(), 28);
        assert!(inc_fin.prior_incumbent_reevaluated);
        assert_eq!(inc_fin.incumbent_seat_index, Some(0));
    }

    #[test]
    fn r002_rc1_u64_maker_mask_buckets_over_32_pairs_and_excludes_overflow_bit_from_top1() {
        use crate::closure::{
            select_r3a_seats, R3aFilterReason, R3aSeatCandidateInput, R3aSeatSelectionConfig,
        };

        // 64-bit reliability table: bits 0..63 are exact `(venue_key, pair)` keys and bit 63 is
        // `MAKER_MASK_OVERFLOW_BIT`. Use bits strictly >= 32 (bits 32..=40, 61, 62, 63) so any
        // accidental u32 truncation fails immediately.
        let mut reliability_bps = vec![5_000u16; 64];
        reliability_bps[40] = 9_500;
        reliability_bps[32..=39].fill(8_500);
        reliability_bps[61] = 8_200;
        reliability_bps[62] = 8_000;
        reliability_bps[63] = 5_000;

        let mut edges = Vec::new();
        let mut edge_maker_mask: HashMap<String, u64> = HashMap::new();
        let mut quotes: HashMap<String, (U256, U256)> = HashMap::new();
        let mut ranked: Vec<RankedCycleCandidate> = Vec::new();
        let mut next_rank = 1usize;

        let mut add_edge = |eid: &str, inst: &str, tin: Address, tout: Address, mask: u64| {
            edges.push(mk_edge(eid, inst, tin, tout, vec![inst], vec![inst], None));
            if mask != 0 {
                edge_maker_mask.insert(eid.to_string(), mask);
            }
            quotes.insert(
                eid.to_string(),
                (U256::from(1_000_000u64), U256::from(1_050_000u64)),
            );
        };

        // Overflowed maker-pair cycles carrying bit 63 (`MAKER_MASK_OVERFLOW_BIT`) with higher EV
        // (600 * 0.50 = 300 bps) than bit 40 (260 * 0.95 = 247 bps): MUST NEVER become `top1_mask`!
        add_edge(
            "e_overflow_leg",
            "maker_overflow_shared",
            weth(),
            usdc(),
            MAKER_MASK_OVERFLOW_BIT,
        );
        for i in 0..5usize {
            let pub_eid = format!("e_pub_overflow_{i}");
            add_edge(&pub_eid, &format!("pub_overflow_{i}"), usdc(), weth(), 0);
            ranked.push(RankedCycleCandidate {
                edge_ids: vec!["e_overflow_leg".to_string(), pub_eid],
                spread_num: BigUint::from(106u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 600.0 - (i as f64) * 10.0, // ev = 300..280 bps
                hops: 2,
                hop_bucket: 0,
                in_bucket_rank: i + 1,
                merged_rank: next_rank,
            });
            next_rank += 1;
        }

        // Top-1 exact `(venue_key, pair)` on bit 40 (`1u64 << 40`) across 14 mutually disjoint
        // public pools: Bucket A (quota 12) must admit the first 12 disjoint public pools.
        add_edge(
            "e_bit40_leg",
            "maker_bit40",
            weth(),
            usdc(),
            1u64 << 40,
        );
        for i in 0..14usize {
            let pub_eid = format!("e_pub_b40_{i}");
            add_edge(&pub_eid, &format!("pub_b40_{i}"), usdc(), weth(), 0);
            ranked.push(RankedCycleCandidate {
                edge_ids: vec!["e_bit40_leg".to_string(), pub_eid],
                spread_num: BigUint::from(103u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 260.0 - (i as f64), // ev = 247.0..234.65 bps
                hops: 2,
                hop_bucket: 0,
                in_bucket_rank: 10 + i,
                merged_rank: next_rank,
            });
            next_rank += 1;
        }

        // 10 distinct secondary single-bit `(venue_key, pair)` keys strictly above bit 31
        // (bits 32..=39, 61, 62): Bucket B (quota 8) Pass B1 protects the top 8 distinct pairs
        // (bits 32..=38 plus bit 62 whose ev=184.0 beats bit 39's 181.05 and bit 61's 173.84).
        for bit in 32..=39usize {
            let leg_eid = format!("e_bit{bit}_leg");
            let pub_eid = format!("e_pub_b{bit}");
            add_edge(
                &leg_eid,
                &format!("maker_bit{bit}"),
                weth(),
                usdc(),
                1u64 << bit,
            );
            add_edge(&pub_eid, &format!("pub_b{bit}"), usdc(), weth(), 0);
            ranked.push(RankedCycleCandidate {
                edge_ids: vec![leg_eid, pub_eid],
                spread_num: BigUint::from(102u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 220.0 - ((bit - 32) as f64), // ev = 187.0..181.05 bps
                hops: 2,
                hop_bucket: 0,
                in_bucket_rank: 30 + (bit - 32),
                merged_rank: next_rank,
            });
            next_rank += 1;
        }
        add_edge("e_bit61_leg", "maker_bit61", weth(), usdc(), 1u64 << 61);
        add_edge("e_pub_b61", "pub_b61", usdc(), weth(), 0);
        ranked.push(RankedCycleCandidate {
            edge_ids: vec!["e_bit61_leg".to_string(), "e_pub_b61".to_string()],
            spread_num: BigUint::from(102u32),
            spread_den: BigUint::from(100u32),
            spread_bps: 212.0, // ev = 173.84 bps
            hops: 2,
            hop_bucket: 0,
            in_bucket_rank: 39,
            merged_rank: next_rank,
        });
        next_rank += 1;

        add_edge("e_bit62_leg", "maker_bit62", usdc(), weth(), 1u64 << 62);
        add_edge("e_pub_b62", "pub_b62", weth(), usdc(), 0);
        ranked.push(RankedCycleCandidate {
            edge_ids: vec!["e_bit62_leg".to_string(), "e_pub_b62".to_string()],
            spread_num: BigUint::from(102u32),
            spread_den: BigUint::from(100u32),
            spread_bps: 230.0, // ev = 184.0 bps -> top-8 Bucket B
            hops: 2,
            hop_bucket: 0,
            in_bucket_rank: 40,
            merged_rank: next_rank,
        });
        next_rank += 1;

        // Cross-maker cycle combining bit 40 and bit 62 (`ev = 500 * 0.95 * 0.80 = 380 bps`).
        ranked.push(RankedCycleCandidate {
            edge_ids: vec!["e_bit40_leg".to_string(), "e_bit62_leg".to_string()],
            spread_num: BigUint::from(105u32),
            spread_den: BigUint::from(100u32),
            spread_bps: 500.0,
            hops: 2,
            hop_bucket: 0,
            in_bucket_rank: 41,
            merged_rank: next_rank,
        });

        let index = EdgeTopologyIndex::from_records(edges);
        let marks = BTreeMap::from([(weth(), TokenMarkRate::one())]);
        let maker_cfg = MakerBucketSeatConfig {
            edge_maker_mask: &edge_maker_mask,
            maker_reliability_bps: &reliability_bps,
        };
        let prep_input = R3aSeatPrepInput {
            ranked_candidates: &ranked,
            pre_filter_reasons: &[],
            index: &index,
            active_quotes: &quotes,
            base_quotes: &HashMap::new(),
            token_marks: &marks,
            weth_address: weth(),
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: None,
            max_cycles: 28,
            distinct_scan_cap: 112,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
        };

        let prep = prepare_r3a_seat_selection_with_maker_buckets(&prep_input, Some(&maker_cfg));
        let to_closure_reason = |r: SeatFilterReason| match r {
            SeatFilterReason::ScanCap => R3aFilterReason::ScanCap,
            SeatFilterReason::DuplicatePoolSet => R3aFilterReason::DuplicatePoolSet,
            SeatFilterReason::RejectCachePool => R3aFilterReason::RejectCachePool,
            SeatFilterReason::RejectCacheOverlayWatermark => {
                R3aFilterReason::RejectCacheOverlayWatermark
            }
            SeatFilterReason::RejectCacheRoute => R3aFilterReason::RejectCacheRoute,
            SeatFilterReason::SeatCap => R3aFilterReason::SeatCap,
            SeatFilterReason::DeadlineExpired => R3aFilterReason::DeadlineExpired,
        };
        let from_closure_reason = |r: R3aFilterReason| match r {
            R3aFilterReason::ScanCap => SeatFilterReason::ScanCap,
            R3aFilterReason::DuplicatePoolSet => SeatFilterReason::DuplicatePoolSet,
            R3aFilterReason::RejectCachePool => SeatFilterReason::RejectCachePool,
            R3aFilterReason::RejectCacheOverlayWatermark => {
                SeatFilterReason::RejectCacheOverlayWatermark
            }
            R3aFilterReason::RejectCacheRoute => SeatFilterReason::RejectCacheRoute,
            R3aFilterReason::SeatCap => SeatFilterReason::SeatCap,
            R3aFilterReason::DeadlineExpired => SeatFilterReason::DeadlineExpired,
        };
        let seat_inputs: Vec<R3aSeatCandidateInput> = prep
            .candidates
            .iter()
            .map(|c| R3aSeatCandidateInput {
                edge_ids: c.edge_ids.clone(),
                pool_set_key: c.pool_set_key.clone(),
                spread_bps: c.spread_bps,
                capacity_weth: BigUint::from(0u32),
                pre_filter_reason: c.pre_filter_reason.map(to_closure_reason),
            })
            .collect();
        let seat_out = select_r3a_seats(
            &seat_inputs,
            &R3aSeatSelectionConfig {
                max_cycles: prep.max_cycles,
                distinct_scan_cap: prep.distinct_scan_cap,
                has_capacity: false,
                incumbent_route_keys: prep.incumbent_route_keys.clone(),
                synthesized_incumbent: None,
            },
        );
        let mapped_reasons: Vec<Option<SeatFilterReason>> = seat_out
            .filter_reasons
            .iter()
            .map(|r| r.map(from_closure_reason))
            .collect();
        let finalized = post_process_r3a_seats(&prep, &seat_out.selected_indices, &mapped_reasons);
        assert_eq!(finalized.selected_seats.len(), 28);

        // 1) First 12 seats (Bucket A) MUST be bit 40's 12 disjoint public pools — NOT overflow bit 63!
        for (i, seat) in finalized.selected_seats.iter().take(12).enumerate() {
            assert_eq!(
                seat.edge_ids,
                vec!["e_bit40_leg".to_string(), format!("e_pub_b40_{i}")],
                "Bucket A seat #{i} must be exact bit-40 pair, never bit-63 overflow"
            );
        }

        // 2) Next 8 seats (Bucket B) MUST be 8 distinct secondary single-bit pairs (bits 32..=38 + bit 62).
        let bucket_b_masks: HashSet<u64> = finalized.selected_seats[12..20]
            .iter()
            .map(|s| compute_cycle_maker_mask(&s.edge_ids, &edge_maker_mask))
            .collect();
        assert_eq!(
            bucket_b_masks.len(),
            8,
            "Bucket B must protect 8 distinct secondary single-bit (vk, pair) masks"
        );
        assert!(
            bucket_b_masks.contains(&(1u64 << 62)),
            "bit 62 secondary pair must be represented in Bucket B"
        );
        assert!(
            !bucket_b_masks.contains(&MAKER_MASK_OVERFLOW_BIT),
            "bit 63 overflow sentinel must never occupy Bucket B single-maker slots"
        );

        // 3) Bucket C (seats 20..26) MUST admit cross-maker (bit 40 | bit 62) first, followed by
        //    the 5 overflow bit-63 cycles ranked by EV desc.
        assert_eq!(
            finalized.selected_seats[20].edge_ids,
            vec!["e_bit40_leg".to_string(), "e_bit62_leg".to_string()]
        );
        for (i, seat) in finalized.selected_seats[21..26].iter().enumerate() {
            assert_eq!(
                seat.edge_ids,
                vec!["e_overflow_leg".to_string(), format!("e_pub_overflow_{i}")]
            );
        }

        // 4) Overflow-only frame (`top1_mask == None`, including `max_cycles = 1`) still admits
        //    highest-EV overflow cycle cleanly via Bucket C.
        let overflow_only_ranked: Vec<RankedCycleCandidate> = ranked[0..5].to_vec();
        let prep_ov1 = prepare_r3a_seat_selection_with_maker_buckets(
            &R3aSeatPrepInput {
                ranked_candidates: &overflow_only_ranked,
                max_cycles: 1,
                ..prep_input
            },
            Some(&maker_cfg),
        );
        assert_eq!(prep_ov1.candidates[0].pre_filter_reason, None);
        assert_eq!(
            prep_ov1.candidates[0].edge_ids,
            vec!["e_overflow_leg".to_string(), "e_pub_overflow_0".to_string()]
        );
    }
}
