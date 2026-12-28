//! Stage 2B.1 — State-Stream Edge Expansion, Standby Wake & `fallbackOnly` Exclusion (R-13).
//!
//! Expands `pricedAddresses` and `stateDiffAddresses` against zero-copy `Arc<StaticTopology>`
//! (`178k` edges) and optional `TouchIndex` / `verified_call_targets` / `standby_edges_by_pool`:
//! - Standby PropAMM edges (`is_standby == true`) wake **ONLY** when hit by `pricedAddresses`,
//!   **NEVER** by `stateDiffAddresses` alone (R-13);
//! - `fallbackOnly` singleton managers strictly excluded (e.g., unscoped Uniswap V4 `PoolManager`
//!   or Balancer Vault fan-outs never explode `r2Cap`);
//! - `suppressed_ever_priced_diff_edge_ids` tracked per stream across frames in the same block
//!   and folded into `effective_disabled` (P0-06 / R-13);
//! - Healthy base public pools (e.g., `POOL_U1`) are **NEVER** poisoned into `disabled_edge_ids`
//!   or `standby_edge_ids`!

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use alloy_primitives::{Address, U256};
use mev_contracts::{
    EdgeOwnershipTracker, FrameEdgeOwnership, StaticTopology, StreamFrameSnapshot,
};
use mev_graph_enum::econ_rules::{
    expand_disabled_edges_preserving_fresh_quotes, select_r2_probe_slice, EdgeQuote,
    EdgeTopologyIndex, EdgeTopologyRecord,
};
use mev_revm::exec_facts::parse_address_strict;

use crate::ready::{ReadyTopologyBundle, WETH_ADDRESS};
use crate::touch::bindings::is_evm_precompile_address;
use crate::touch::refresh_index::{TouchIndex, TouchObservation};

/// Default maximum R2 probes per State-Stream frame (`400`).
pub const DEFAULT_MAX_R2_PROBE_EDGES: usize = 400;

/// Returns `true` if `addr` is excluded from State-Stream address expansion
/// (WETH, zero address, or EVM precompiles `0x01..=0xff`).
#[inline]
pub fn is_excluded_expansion_address(addr: Address) -> bool {
    addr.is_zero() || addr == WETH_ADDRESS || is_evm_precompile_address(addr)
}

/// Immutable State-Stream address-to-edge expansion index backed zero-copy by `Arc<StaticTopology>`.
///
/// Strictly separates:
/// - `priced_edges_by_addr`: active non-fallback edges + standby PropAMM edges (`is_standby == true`).
/// - `state_diff_edges_by_addr`: active non-fallback, non-standby edges ONLY (standby edges NEVER appear).
/// - `fallback_only_managers`: singleton managers whose unscoped fan-out is strictly excluded.
#[derive(Debug, Clone)]
pub struct StateStreamAddressIndex {
    topology: Arc<StaticTopology>,
    topology_index: Arc<EdgeTopologyIndex>,
    priced_edges_by_addr: HashMap<Address, Vec<String>>,
    state_diff_edges_by_addr: HashMap<Address, Vec<String>>,
    standby_edges_by_pool: BTreeMap<Address, Vec<String>>,
    fallback_only_managers: BTreeSet<Address>,
}

impl StateStreamAddressIndex {
    /// Builds an address expansion index directly from zero-copy `Arc<StaticTopology>`,
    /// optional `fallback_only_managers`, and optional `verified_call_targets` (e.g., hooks/oracles).
    ///
    /// Guarantees:
    /// - `is_standby == true` edges appear ONLY in `priced_edges_by_addr` & `standby_edges_by_pool`,
    ///   NEVER in `state_diff_edges_by_addr` (R-13).
    /// - Edges whose `pool_address` is in `fallback_only_managers` are NEVER expanded by raw
    ///   manager address (they can still be reached via specific hook/oracle entries in
    ///   `extra_verified_call_targets`!).
    pub fn from_static_topology(
        topology: Arc<StaticTopology>,
        fallback_only_managers: BTreeSet<Address>,
        extra_verified_call_targets: Option<&BTreeMap<Address, Vec<String>>>,
    ) -> Self {
        let mut topology_index = EdgeTopologyIndex::new();
        let mut priced_sets: HashMap<Address, BTreeSet<String>> = HashMap::new();
        let mut diff_sets: HashMap<Address, BTreeSet<String>> = HashMap::new();
        let mut standby_by_pool: BTreeMap<Address, BTreeSet<String>> = BTreeMap::new();

        for edge in &topology.edges {
            let pool_hex = format!("{:#x}", edge.pool_address);
            let mut resources = vec![edge.state_resource_key.clone()];
            if !resources.contains(&edge.instance_key) {
                resources.push(edge.instance_key.clone());
            }
            if !resources.contains(&pool_hex) {
                resources.push(pool_hex);
            }
            let mut conflict_resources = edge.conflict_resources.clone();
            if !conflict_resources.contains(&edge.instance_key) {
                conflict_resources.push(edge.instance_key.clone());
            }
            topology_index.insert(EdgeTopologyRecord {
                edge_id: edge.edge_id.clone(),
                instance_key: edge.instance_key.clone(),
                token_in: edge.token_in,
                token_out: edge.token_out,
                resources,
                conflict_resources,
                depth_score: None,
                leaves_standing_position: false,
                conversion: true,
            });

            if is_excluded_expansion_address(edge.pool_address) {
                continue;
            }
            if fallback_only_managers.contains(&edge.pool_address) {
                // Singleton manager fallback fan-out strictly excluded from raw address expansion.
                continue;
            }

            if edge.is_standby {
                standby_by_pool
                    .entry(edge.pool_address)
                    .or_default()
                    .insert(edge.edge_id.clone());
                priced_sets
                    .entry(edge.pool_address)
                    .or_default()
                    .insert(edge.edge_id.clone());
            } else {
                priced_sets
                    .entry(edge.pool_address)
                    .or_default()
                    .insert(edge.edge_id.clone());
                diff_sets
                    .entry(edge.pool_address)
                    .or_default()
                    .insert(edge.edge_id.clone());
            }
        }

        if let Some(vct) = extra_verified_call_targets {
            for (&addr, eids) in vct {
                if is_excluded_expansion_address(addr) || fallback_only_managers.contains(&addr) {
                    continue;
                }
                for eid in eids {
                    let Some(&idx) = topology.edge_index_by_id.get(eid) else {
                        continue;
                    };
                    let rec = &topology.edges[idx];
                    if is_excluded_expansion_address(rec.pool_address) {
                        continue;
                    }
                    priced_sets.entry(addr).or_default().insert(eid.clone());
                    if !rec.is_standby {
                        diff_sets.entry(addr).or_default().insert(eid.clone());
                    }
                }
            }
        }

        Self {
            topology,
            topology_index: Arc::new(topology_index),
            priced_edges_by_addr: priced_sets
                .into_iter()
                .map(|(a, s)| (a, s.into_iter().collect()))
                .collect(),
            state_diff_edges_by_addr: diff_sets
                .into_iter()
                .map(|(a, s)| (a, s.into_iter().collect()))
                .collect(),
            standby_edges_by_pool: standby_by_pool
                .into_iter()
                .map(|(a, s)| (a, s.into_iter().collect()))
                .collect(),
            fallback_only_managers,
        }
    }

    /// Builds a production `StateStreamAddressIndex` directly from a verified Stage 1
    /// `ReadyTopologyBundle` (178k edges) and optional `TouchIndex`, matching
    /// `backrun-victim-runtime.ts::getCachedPassiveAddressEdgeMaps` 1:1.
    pub fn from_ready_bundle(
        bundle: &ReadyTopologyBundle,
        touch_index: Option<&TouchIndex>,
    ) -> Self {
        let topology = Arc::clone(&bundle.static_topology);
        let mut fallback_only_managers = BTreeSet::new();

        // Identify fallbackOnly singleton managers using TouchIndex (unscoped manager legs that
        // appear in `fallback_leg_ids` without appearing in `direct_leg_ids`), or via pool_id
        // presence in `bundle.edge_meta` when `touch_index` is absent.
        let mut candidate_addrs: BTreeSet<Address> = BTreeSet::new();
        for meta in &bundle.edge_meta {
            if !is_excluded_expansion_address(meta.pool_address) {
                candidate_addrs.insert(meta.pool_address);
            }
            if meta.pool_id.is_some() && !is_excluded_expansion_address(meta.pool_address) {
                fallback_only_managers.insert(meta.pool_address);
            }
        }
        for &addr in bundle.verified_call_targets.keys() {
            if !is_excluded_expansion_address(addr) {
                candidate_addrs.insert(addr);
            }
        }
        for &addr in bundle.standby_edges_by_pool.keys() {
            if !is_excluded_expansion_address(addr) {
                candidate_addrs.insert(addr);
            }
        }

        let mut topology_index = EdgeTopologyIndex::new();
        for (edge, meta) in topology.edges.iter().zip(bundle.edge_meta.iter()) {
            topology_index.insert(EdgeTopologyRecord {
                edge_id: edge.edge_id.clone(),
                instance_key: edge.instance_key.clone(),
                token_in: edge.token_in,
                token_out: edge.token_out,
                resources: meta.resources.clone(),
                conflict_resources: meta.conflict_resources.clone(),
                depth_score: None,
                leaves_standing_position: meta.leaves_standing_position,
                conversion: meta.conversion,
            });
        }

        let is_sync_candidate = |eid: &str| -> bool {
            let Some(&idx) = topology.edge_index_by_id.get(eid) else {
                return false;
            };
            let meta = &bundle.edge_meta[idx];
            meta.conversion && meta.pool_address != WETH_ADDRESS
        };

        let mut priced_sets: HashMap<Address, BTreeSet<String>> = HashMap::new();
        let mut diff_sets: HashMap<Address, BTreeSet<String>> = HashMap::new();

        if let Some(tidx) = touch_index {
            for &addr in &candidate_addrs {
                if is_excluded_expansion_address(addr) {
                    continue;
                }
                let obs = tidx.observe_sql(TouchObservation::Call { target: addr });
                let direct_set: HashSet<&str> =
                    obs.direct_leg_ids.iter().map(String::as_str).collect();
                let mut fallback_only_legs: HashSet<String> = HashSet::new();
                for fid in &obs.fallback_leg_ids {
                    if !direct_set.contains(fid.as_str()) {
                        fallback_only_legs.insert(fid.clone());
                    }
                }
                if !obs.fallback_managers.is_empty() && obs.direct_leg_ids.is_empty() {
                    for mgr in &obs.fallback_managers {
                        fallback_only_managers.insert(*mgr);
                    }
                }
                let passive_keys = tidx.passive_state_keys(&[addr]);
                for eid in passive_keys {
                    if fallback_only_legs.contains(&eid) || !is_sync_candidate(&eid) {
                        continue;
                    }
                    priced_sets.entry(addr).or_default().insert(eid.clone());
                    if !topology.standby_edge_ids.contains(&eid) {
                        diff_sets.entry(addr).or_default().insert(eid);
                    }
                }
            }
        } else {
            for (&addr, ids) in &bundle.verified_call_targets {
                if is_excluded_expansion_address(addr) || fallback_only_managers.contains(&addr) {
                    continue;
                }
                for eid in ids {
                    if !is_sync_candidate(eid) {
                        continue;
                    }
                    priced_sets.entry(addr).or_default().insert(eid.clone());
                    if !topology.standby_edge_ids.contains(eid) {
                        diff_sets.entry(addr).or_default().insert(eid.clone());
                    }
                }
            }
        }

        // Always merge verified_call_targets (e.g., hook/oracle contracts targeting specific
        // scoped pools on singleton managers like UniV4) while keeping raw fallbackOnly managers
        // excluded.
        for (&addr, ids) in &bundle.verified_call_targets {
            if is_excluded_expansion_address(addr) || fallback_only_managers.contains(&addr) {
                continue;
            }
            for eid in ids {
                if !is_sync_candidate(eid) {
                    continue;
                }
                priced_sets.entry(addr).or_default().insert(eid.clone());
                if !topology.standby_edge_ids.contains(eid) {
                    diff_sets.entry(addr).or_default().insert(eid.clone());
                }
            }
        }

        // Double-defense State-Stream standby revival index: standby edges ONLY in priced map!
        let mut standby_edges_by_pool = BTreeMap::new();
        for (&addr, ids) in &bundle.standby_edges_by_pool {
            if is_excluded_expansion_address(addr) {
                continue;
            }
            let filtered: Vec<String> = ids
                .iter()
                .filter(|eid| is_sync_candidate(eid))
                .cloned()
                .collect();
            if !filtered.is_empty() {
                for eid in &filtered {
                    priced_sets.entry(addr).or_default().insert(eid.clone());
                }
                standby_edges_by_pool.insert(addr, filtered);
            }
        }

        Self {
            topology,
            topology_index: Arc::new(topology_index),
            priced_edges_by_addr: priced_sets
                .into_iter()
                .map(|(a, s)| (a, s.into_iter().collect()))
                .collect(),
            state_diff_edges_by_addr: diff_sets
                .into_iter()
                .map(|(a, s)| (a, s.into_iter().collect()))
                .collect(),
            standby_edges_by_pool,
            fallback_only_managers,
        }
    }

    /// Returns a cloned [`StateStreamAddressIndex`] enriched with additional verified
    /// call-target / read-set contract bindings (`third_party_contract -> dependent_edge_ids`),
    /// reusing the exact R-13 & `fallbackOnly` invariants (`C12.3B`):
    /// - Strictly excludes `is_excluded_expansion_address(addr)` (WETH, zero, precompiles) and
    ///   `self.fallback_only_managers` (NEVER expands raw singleton managers!);
    /// - Only binds edges present in `self.topology` with `conversion == true` and
    ///   `!is_excluded_expansion_address(rec.pool_address)`;
    /// - Standby edges (`rec.is_standby == true`) are added ONLY to `priced_edges_by_addr`,
    ///   NEVER to `state_diff_edges_by_addr` (R-13);
    /// - Deduplicates cleanly in deterministic sorted order.
    pub fn with_extra_verified_call_targets(
        &self,
        extra: &BTreeMap<Address, BTreeSet<String>>,
    ) -> Self {
        if extra.is_empty() {
            return self.clone();
        }
        let mut out = self.clone();
        for (&addr, eids) in extra {
            if is_excluded_expansion_address(addr) || out.fallback_only_managers.contains(&addr) {
                continue;
            }
            let mut priced_set: BTreeSet<String> = out
                .priced_edges_by_addr
                .get(&addr)
                .map(|v| v.iter().cloned().collect())
                .unwrap_or_default();
            let mut diff_set: BTreeSet<String> = out
                .state_diff_edges_by_addr
                .get(&addr)
                .map(|v| v.iter().cloned().collect())
                .unwrap_or_default();
            let priced_before = priced_set.len();
            let diff_before = diff_set.len();

            for eid in eids {
                let Some(&idx) = out.topology.edge_index_by_id.get(eid) else {
                    continue;
                };
                let rec = &out.topology.edges[idx];
                if !rec.conversion || is_excluded_expansion_address(rec.pool_address) {
                    continue;
                }
                priced_set.insert(eid.clone());
                if !rec.is_standby {
                    diff_set.insert(eid.clone());
                }
            }

            if priced_set.len() > priced_before {
                out.priced_edges_by_addr
                    .insert(addr, priced_set.into_iter().collect());
            }
            if diff_set.len() > diff_before {
                out.state_diff_edges_by_addr
                    .insert(addr, diff_set.into_iter().collect());
            }
        }
        out
    }

    #[inline]
    pub fn static_topology(&self) -> &Arc<StaticTopology> {
        &self.topology
    }

    #[inline]
    pub fn topology_index(&self) -> &Arc<EdgeTopologyIndex> {
        &self.topology_index
    }

    #[inline]
    pub fn standby_edge_ids(&self) -> &BTreeSet<String> {
        &self.topology.standby_edge_ids
    }

    #[inline]
    pub fn standby_edges_by_pool(&self) -> &BTreeMap<Address, Vec<String>> {
        &self.standby_edges_by_pool
    }

    #[inline]
    pub fn fallback_only_managers(&self) -> &BTreeSet<Address> {
        &self.fallback_only_managers
    }

    #[inline]
    pub fn is_fallback_only_manager(&self, addr: Address) -> bool {
        self.fallback_only_managers.contains(&addr)
    }

    #[inline]
    fn priced_edges_unchecked(&self, addr: Address) -> &[String] {
        self.priced_edges_by_addr
            .get(&addr)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    #[inline]
    fn state_diff_edges_unchecked(&self, addr: Address) -> &[String] {
        self.state_diff_edges_by_addr
            .get(&addr)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    /// Resolves edges for an address appearing in `pricedAddresses` (includes standby PropAMM edges,
    /// strictly excludes `fallbackOnly` singleton managers & WETH/precompiles).
    pub fn edges_for_priced_address(&self, addr: Address) -> &[String] {
        if is_excluded_expansion_address(addr) || self.fallback_only_managers.contains(&addr) {
            return &[];
        }
        self.priced_edges_unchecked(addr)
    }

    /// Resolves edges for an address appearing ONLY in `stateDiffAddresses` (NEVER includes
    /// standby PropAMM edges, strictly excludes `fallbackOnly` singleton managers & WETH/precompiles).
    pub fn edges_for_state_diff_address(&self, addr: Address) -> &[String] {
        if is_excluded_expansion_address(addr) || self.fallback_only_managers.contains(&addr) {
            return &[];
        }
        self.state_diff_edges_unchecked(addr)
    }

    /// Borrows pre-resolved `&[String]` edge slices for one frame's `priced_addresses` and
    /// `state_diff_addresses` with a single hex-parse pass and ZERO per-address `Vec<String>` clones.
    ///
    /// Any `state_diff_addresses` entry already present in `priced_addresses` resolves to `&[]`
    /// because all of its priced edges are already emitted by the `priced_addresses` pass.
    pub fn resolve_frame_edge_slices<'a>(
        &'a self,
        snapshot: &StreamFrameSnapshot,
    ) -> (Vec<&'a [String]>, Vec<&'a [String]>, Vec<Address>) {
        let priced_len = snapshot.priced_addresses.len();
        let diff_len = snapshot.state_diff_addresses.len();
        let mut priced_addrs: HashSet<Address> = HashSet::with_capacity(priced_len);
        let mut priced_slices: Vec<&'a [String]> = Vec::with_capacity(priced_len);
        let mut diff_slices: Vec<&'a [String]> = Vec::with_capacity(diff_len);
        let mut excluded_fallback_set: BTreeSet<Address> = BTreeSet::new();

        for raw in &snapshot.priced_addresses {
            let Some(addr) = parse_address_strict(raw) else {
                priced_slices.push(&[]);
                continue;
            };
            if self.fallback_only_managers.contains(&addr) {
                excluded_fallback_set.insert(addr);
                priced_slices.push(&[]);
                continue;
            }
            if is_excluded_expansion_address(addr) {
                priced_slices.push(&[]);
                continue;
            }
            priced_addrs.insert(addr);
            priced_slices.push(self.priced_edges_unchecked(addr));
        }

        for raw in &snapshot.state_diff_addresses {
            let Some(addr) = parse_address_strict(raw) else {
                diff_slices.push(&[]);
                continue;
            };
            if self.fallback_only_managers.contains(&addr) {
                excluded_fallback_set.insert(addr);
                diff_slices.push(&[]);
                continue;
            }
            if is_excluded_expansion_address(addr) || priced_addrs.contains(&addr) {
                diff_slices.push(&[]);
                continue;
            }
            diff_slices.push(self.state_diff_edges_unchecked(addr));
        }

        (
            priced_slices,
            diff_slices,
            excluded_fallback_set.into_iter().collect(),
        )
    }

    /// Returns a lowercase-hex map view matching `CommitBlockStateRequest::prop_amm_priced_edges_by_address`.
    pub fn to_priced_hex_map(&self) -> BTreeMap<String, Vec<String>> {
        self.priced_edges_by_addr
            .iter()
            .map(|(a, v)| (format!("{a:#x}"), v.clone()))
            .collect()
    }

    /// Returns a lowercase-hex map view matching `CommitBlockStateRequest::prop_amm_state_diff_edges_by_address`.
    pub fn to_state_diff_hex_map(&self) -> BTreeMap<String, Vec<String>> {
        self.state_diff_edges_by_addr
            .iter()
            .map(|(a, v)| (format!("{a:#x}"), v.clone()))
            .collect()
    }
}

/// Complete Stage 2B.1 edge expansion result for one State-Stream frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpandedFrameEdges {
    pub ownership: FrameEdgeOwnership,
    pub priced_edge_ids: Vec<String>,
    /// Standby PropAMM edges (`is_standby == true`) woken strictly via `pricedAddresses` (R-13).
    pub woken_standby_edge_ids: Vec<String>,
    /// Non-standby edges expanded via `stateDiffAddresses` alone.
    pub diff_only_edge_ids: Vec<String>,
    /// Previously directly-priced edges still touched by `stateDiffAddresses` while absent
    /// from `pricedAddresses` — must enter `effective_disabled` (P0-06 / R-13).
    pub suppressed_ever_priced_diff_edge_ids: BTreeSet<String>,
    /// Edges associated with `withdrawn_addresses` or `conflicting_addresses`.
    pub withdrawn_or_conflicting_edge_ids: BTreeSet<String>,
    /// Singleton `fallbackOnly` manager addresses observed in the frame and strictly excluded.
    pub excluded_fallback_only_addresses: Vec<Address>,
    /// Selected R2 probe slice (bounded by `max_probe_edges`).
    pub probe_slice: Vec<String>,
    /// Subset of `probe_slice` that has a registered R2 probe in the validated
    /// `CommittedBlockBundle::registered_probes` (`P0-10` same-generation binding).
    pub registered_probe_edge_ids: Vec<String>,
    /// Subset of `probe_slice` lacking a registered R2 probe in the validated bundle (`P0-10`).
    pub missing_probe_edge_ids: Vec<String>,
    /// Edges dropped due to `max_probe_edges` cap (`r2Cap` — must be `0` in production/Stage 0!).
    pub capped_edge_ids: Vec<String>,
    /// Cold edges deferred by `select_r2_probe_slice`.
    pub deferred_cold_edge_ids: Vec<String>,
    pub deduplicated_count: usize,
}

impl ExpandedFrameEdges {
    /// Number of edges capped by `max_probe_edges` (`r2Cap` metric).
    #[inline]
    pub fn r2_cap_count(&self) -> usize {
        self.capped_edge_ids.len()
    }
}

/// Expands one `StreamFrameSnapshot`'s `pricedAddresses` and `stateDiffAddresses` against
/// `index` (`Arc<StaticTopology>`) using per-stream `EdgeOwnershipTracker`.
pub fn expand_frame_edges<F>(
    index: &StateStreamAddressIndex,
    tracker: &mut EdgeOwnershipTracker,
    snapshot: &StreamFrameSnapshot,
    base_quotes: &HashMap<String, (U256, U256)>,
    max_probe_edges: usize,
    has_probe: F,
) -> ExpandedFrameEdges
where
    F: Fn(&str) -> bool,
{
    let (priced_slices, diff_slices, excluded_fallback_only_addresses) =
        index.resolve_frame_edge_slices(snapshot);
    let priced_len = snapshot.priced_addresses.len();
    let mut call_idx = 0usize;

    // Resolve per-address slices once upfront (1 lookup per address instead of per-edge) and
    // feed `EdgeOwnershipTracker::assign_frame_owners`.
    let ownership = tracker.assign_frame_owners(snapshot, |addr_hex| {
        let idx = call_idx;
        call_idx = call_idx.saturating_add(1);
        let slice: &[String] = if idx < priced_len
            && snapshot
                .priced_addresses
                .get(idx)
                .is_some_and(|s| s == addr_hex)
        {
            priced_slices[idx]
        } else if idx >= priced_len
            && snapshot
                .state_diff_addresses
                .get(idx - priced_len)
                .is_some_and(|s| s == addr_hex)
        {
            diff_slices[idx - priced_len]
        } else if let Some(addr) = parse_address_strict(addr_hex) {
            index.edges_for_state_diff_address(addr)
        } else {
            &[]
        };
        if slice.is_empty() {
            Vec::new()
        } else {
            slice.to_vec()
        }
    });

    let standby_set = index.standby_edge_ids();
    let priced_edge_ids: Vec<String> = ownership.priced_edge_ids.iter().cloned().collect();
    let woken_standby_edge_ids: Vec<String> = if standby_set.is_empty() {
        Vec::new()
    } else {
        priced_edge_ids
            .iter()
            .filter(|eid| standby_set.contains(*eid))
            .cloned()
            .collect()
    };
    // Double-defense invariant: standby edges NEVER appear in `diff_only_edge_ids` (R-13).
    let diff_only_edge_ids: Vec<String> = if standby_set.is_empty() {
        ownership.diff_only_edge_ids.clone()
    } else {
        let mut out = Vec::with_capacity(ownership.diff_only_edge_ids.len());
        for eid in &ownership.diff_only_edge_ids {
            if !standby_set.contains(eid) {
                out.push(eid.clone());
            }
        }
        out
    };

    let mut withdrawn_or_conflicting_edge_ids = BTreeSet::new();
    if !snapshot.withdrawn_addresses.is_empty() || !snapshot.conflicting_addresses.is_empty() {
        for raw in snapshot
            .withdrawn_addresses
            .iter()
            .chain(snapshot.conflicting_addresses.iter())
        {
            let Some(addr) = parse_address_strict(raw) else {
                continue;
            };
            if is_excluded_expansion_address(addr) || index.is_fallback_only_manager(addr) {
                continue;
            }
            for eid in index
                .priced_edges_unchecked(addr)
                .iter()
                .chain(index.state_diff_edges_unchecked(addr).iter())
            {
                withdrawn_or_conflicting_edge_ids.insert(eid.clone());
            }
        }
    }

    let plan = select_r2_probe_slice(
        index.topology_index(),
        base_quotes,
        &priced_edge_ids,
        &[],
        &diff_only_edge_ids,
        max_probe_edges.max(1),
        true,
        &has_probe,
    );

    let mut registered_probe_edge_ids = Vec::with_capacity(plan.target_slice.len());
    let mut missing_probe_edge_ids = Vec::new();
    for eid in &plan.target_slice {
        if has_probe(eid) {
            registered_probe_edge_ids.push(eid.clone());
        } else {
            missing_probe_edge_ids.push(eid.clone());
        }
    }

    ExpandedFrameEdges {
        suppressed_ever_priced_diff_edge_ids: ownership
            .suppressed_ever_priced_diff_edge_ids
            .clone(),
        ownership,
        priced_edge_ids,
        woken_standby_edge_ids,
        diff_only_edge_ids,
        withdrawn_or_conflicting_edge_ids,
        excluded_fallback_only_addresses,
        probe_slice: plan.target_slice,
        registered_probe_edge_ids,
        missing_probe_edge_ids,
        capped_edge_ids: plan.capped_edge_ids,
        deferred_cold_edge_ids: plan.deferred_cold_edge_ids,
        deduplicated_count: plan.deduplicated_count,
    }
}

/// Computes the exact R-13 `effective_disabled` edge set for a frame:
/// - Includes `initial_disabled`, failed probed edges, `suppressed_ever_priced_diff_edge_ids`,
///   `withdrawn_or_conflicting_edge_ids`, `capped_edge_ids`, `deferred_cold_edge_ids`, and
///   unquoted standby PropAMM edges (`standby_edge_ids`);
/// - Preserves every edge that received a fresh positive quote (`fresh_positive_quotes`);
/// - **NEVER** poisons healthy base public pools (e.g., `POOL_U1`) that are absent from the
///   frame's touched/failed/suppressed/withdrawn/standby sets!
pub fn compute_effective_disabled_edges_r13(
    topology_index: &EdgeTopologyIndex,
    initial_disabled: &BTreeSet<String>,
    expanded: &ExpandedFrameEdges,
    fresh_positive_quotes: &[EdgeQuote],
    standby_edge_ids: &BTreeSet<String>,
    self_heal_disabled_edges: &BTreeSet<String>,
) -> BTreeSet<String> {
    let mut fresh_ids: HashSet<&str> = HashSet::with_capacity(fresh_positive_quotes.len());
    for q in fresh_positive_quotes {
        fresh_ids.insert(q.edge_id.as_str());
    }

    let mut raw_disabled = initial_disabled.clone();
    for eid in expanded
        .priced_edge_ids
        .iter()
        .chain(expanded.diff_only_edge_ids.iter())
        .chain(expanded.suppressed_ever_priced_diff_edge_ids.iter())
        .chain(expanded.withdrawn_or_conflicting_edge_ids.iter())
        .chain(expanded.capped_edge_ids.iter())
        .chain(expanded.deferred_cold_edge_ids.iter())
    {
        if !fresh_ids.contains(eid.as_str()) {
            raw_disabled.insert(eid.clone());
        }
    }
    for q in fresh_positive_quotes {
        raw_disabled.remove(&q.edge_id);
    }

    let mut effective = expand_disabled_edges_preserving_fresh_quotes(
        topology_index,
        &raw_disabled,
        fresh_positive_quotes,
        false,
    );
    // Dormant standby PropAMM edges remain disabled unless freshly quoted in this frame.
    for eid in standby_edge_ids {
        if !fresh_ids.contains(eid.as_str()) {
            effective.insert(eid.clone());
        }
    }
    // Merge block-local single-leg self-heal confirmed reverts (unless freshly proven live in R2).
    for eid in self_heal_disabled_edges {
        if !fresh_ids.contains(eid.as_str()) {
            effective.insert(eid.clone());
        }
    }
    effective
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::{address, B256};
    use mev_contracts::StaticEdgeRecord;

    #[test]
    fn c11_resolve_frame_edge_slices_and_expand_frame_edges_zero_copy_equivalence() {
        let weth = WETH_ADDRESS;
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let pool_standby = address!("1111111111111111111111111111111111111111");
        let pool_active = address!("2222222222222222222222222222222222222222");
        let fallback_mgr = address!("000000000004444c5dc75cb358380d2e3de08a90");

        let topo = StaticTopology::build(
            1,
            "c11-edge-exp-test",
            B256::repeat_byte(0x11),
            vec![
                StaticEdgeRecord {
                    edge_id: "e-standby".into(),
                    pool_address: pool_standby,
                    token_in: weth,
                    token_out: usdc,
                    instance_key: format!("{pool_standby:#x}"),
                    state_resource_key: format!("{pool_standby:#x}"),
                    conflict_resources: vec![format!("{pool_standby:#x}")],
                    is_standby: true,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                StaticEdgeRecord {
                    edge_id: "e-active".into(),
                    pool_address: pool_active,
                    token_in: weth,
                    token_out: usdc,
                    instance_key: format!("{pool_active:#x}"),
                    state_resource_key: format!("{pool_active:#x}"),
                    conflict_resources: vec![format!("{pool_active:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                StaticEdgeRecord {
                    edge_id: "e-mgr".into(),
                    pool_address: fallback_mgr,
                    token_in: weth,
                    token_out: usdc,
                    instance_key: format!("{fallback_mgr:#x}"),
                    state_resource_key: format!("{fallback_mgr:#x}"),
                    conflict_resources: vec![format!("{fallback_mgr:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
            ],
        );

        let idx = StateStreamAddressIndex::from_static_topology(
            topo,
            BTreeSet::from([fallback_mgr]),
            None,
        );
        let snap = StreamFrameSnapshot {
            stream_name: "titan-eu".into(),
            ws_url: String::new(),
            connection_epoch: 1,
            seq: 1,
            target_block: Some(100),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: 1.0,
            earliest_expires_at_ms: 2.0,
            active_venue_count: 1,
            venues: Vec::new(),
            priced_addresses: vec![format!("{pool_standby:#x}"), format!("{fallback_mgr:#x}")],
            // Overlap `pool_standby` in state_diff_addresses: must resolve to empty slice!
            state_diff_addresses: vec![format!("{pool_standby:#x}"), format!("{pool_active:#x}")],
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::new(),
            state_diff_digest: format!("{:#x}", B256::ZERO),
            slot_count: 0,
            venue_input_digests: None,
        };

        let (priced_slices, diff_slices, excluded) = idx.resolve_frame_edge_slices(&snap);
        assert_eq!(priced_slices.len(), 2);
        assert_eq!(priced_slices[0], &["e-standby".to_string()]);
        assert!(priced_slices[1].is_empty());
        assert_eq!(diff_slices.len(), 2);
        assert!(diff_slices[0].is_empty(), "already-priced addr must not duplicate slice");
        assert_eq!(diff_slices[1], &["e-active".to_string()]);
        assert_eq!(excluded, vec![fallback_mgr]);

        let mut tracker = EdgeOwnershipTracker::default();
        let exp = expand_frame_edges(&idx, &mut tracker, &snap, &HashMap::new(), 64, |_| true);
        assert_eq!(exp.priced_edge_ids, vec!["e-standby".to_string()]);
        assert_eq!(exp.woken_standby_edge_ids, vec!["e-standby".to_string()]);
        assert_eq!(exp.diff_only_edge_ids, vec!["e-active".to_string()]);
        assert_eq!(exp.excluded_fallback_only_addresses, vec![fallback_mgr]);
    }

    #[test]
    fn c12_3b_v4_wrapper_hook_readset_auto_binds_state_stream_address_index() {
        let weth = WETH_ADDRESS;
        let usdc = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        let pool_manager = address!("000000000004444c5dc75cb358380d2e3de08a90");
        let univ3_usdc_weth = address!("88e6a0c2ddd26feeb64f039a2c41296fcb3f5640");
        let standby_pool = address!("3333333333333333333333333333333333333333");

        let v4_hook_edge = "edge:v4-wrapper-hook:weth-usdc".to_string();
        let v4_standby_edge = "edge:v4-standby-hook:weth-usdc".to_string();
        let univ3_edge = "edge:univ3:0x88e6:weth-usdc".to_string();

        let topo = StaticTopology::build(
            1,
            "c12-3b-edge-exp-test",
            B256::repeat_byte(0x3b),
            vec![
                StaticEdgeRecord {
                    edge_id: v4_hook_edge.clone(),
                    pool_address: pool_manager,
                    token_in: weth,
                    token_out: usdc,
                    instance_key: format!("{pool_manager:#x}:hook1"),
                    state_resource_key: format!("1:{pool_manager:#x}:0x1111"),
                    conflict_resources: vec![format!("1:{pool_manager:#x}:0x1111")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                StaticEdgeRecord {
                    edge_id: v4_standby_edge.clone(),
                    pool_address: standby_pool,
                    token_in: weth,
                    token_out: usdc,
                    instance_key: format!("{standby_pool:#x}:standby"),
                    state_resource_key: format!("1:{standby_pool:#x}"),
                    conflict_resources: vec![format!("1:{standby_pool:#x}")],
                    is_standby: true,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
                StaticEdgeRecord {
                    edge_id: univ3_edge.clone(),
                    pool_address: univ3_usdc_weth,
                    token_in: weth,
                    token_out: usdc,
                    instance_key: format!("{univ3_usdc_weth:#x}"),
                    state_resource_key: format!("1:{univ3_usdc_weth:#x}"),
                    conflict_resources: vec![format!("1:{univ3_usdc_weth:#x}")],
                    is_standby: false,
                    is_protocol: false,
                    conversion: true,
                    leaves_standing_position: false,
                    slot_kind: "swap".into(),
                    protocol_action: None,
                    edge_kind: "swap".into(),
                },
            ],
        );

        let base_idx = StateStreamAddressIndex::from_static_topology(
            topo,
            BTreeSet::from([pool_manager]),
            None,
        );
        // Before enrichment: touching `0x88e6a0c2dd...` expands ONLY UniV3, NOT V4 wrapper hook.
        assert_eq!(
            base_idx.edges_for_state_diff_address(univ3_usdc_weth),
            std::slice::from_ref(&univ3_edge)
        );
        assert!(base_idx.edges_for_state_diff_address(pool_manager).is_empty());

        // Enrich with discovered read-set bindings (including forbidden addresses that MUST be ignored!).
        let extra = BTreeMap::from([
            (
                univ3_usdc_weth,
                BTreeSet::from([v4_hook_edge.clone(), v4_standby_edge.clone()]),
            ),
            (pool_manager, BTreeSet::from([v4_hook_edge.clone()])),
            (WETH_ADDRESS, BTreeSet::from([v4_hook_edge.clone()])),
            (Address::ZERO, BTreeSet::from([v4_hook_edge.clone()])),
            (
                address!("0000000000000000000000000000000000000002"),
                BTreeSet::from([v4_hook_edge.clone()]),
            ),
        ]);
        let enriched = base_idx.with_extra_verified_call_targets(&extra);

        // State-Stream `state_diff` touching `0x88e6a0c2dd...` AND raw `PoolManager`:
        // - MUST expand `v4_hook_edge` + `univ3_edge` into `diff_only_edge_ids` & `probe_slice`;
        // - MUST NEVER expand `v4_standby_edge` on `state_diff` alone (R-13!);
        // - MUST NEVER expand raw `PoolManager` (strictly excluded in `excluded_fallback_only_addresses`).
        let diff_snap = StreamFrameSnapshot {
            stream_name: "titan-eu".into(),
            ws_url: String::new(),
            connection_epoch: 1,
            seq: 1,
            target_block: Some(100),
            target_slot: None,
            fee_recipient: None,
            has_trusted_metadata: true,
            received_at_ms: 1.0,
            earliest_expires_at_ms: 2.0,
            active_venue_count: 1,
            venues: Vec::new(),
            priced_addresses: Vec::new(),
            state_diff_addresses: vec![
                format!("{univ3_usdc_weth:#x}"),
                format!("{pool_manager:#x}"),
            ],
            withdrawn_addresses: Vec::new(),
            conflicting_addresses: Vec::new(),
            merged_state_diff: BTreeMap::new(),
            state_diff_digest: format!("{:#x}", B256::ZERO),
            slot_count: 0,
            venue_input_digests: None,
        };
        let mut tracker = EdgeOwnershipTracker::default();
        let exp = expand_frame_edges(&enriched, &mut tracker, &diff_snap, &HashMap::new(), 64, |_| {
            true
        });
        assert!(
            exp.diff_only_edge_ids.contains(&v4_hook_edge),
            "state_diff on 0x88e6a0c2dd... must mark V4 wrapper hook edge dirty for R2"
        );
        assert!(exp.diff_only_edge_ids.contains(&univ3_edge));
        assert!(
            exp.probe_slice.contains(&v4_hook_edge),
            "V4 wrapper hook edge must enter R2 probe_slice"
        );
        assert!(
            !exp.diff_only_edge_ids.contains(&v4_standby_edge)
                && !exp.woken_standby_edge_ids.contains(&v4_standby_edge),
            "R-13: standby edge must NEVER wake from state_diff_addresses alone"
        );
        assert_eq!(exp.excluded_fallback_only_addresses, vec![pool_manager]);

        // Excluded addresses remain strictly empty.
        assert!(enriched.edges_for_priced_address(pool_manager).is_empty());
        assert!(enriched.edges_for_state_diff_address(pool_manager).is_empty());
        assert!(enriched.edges_for_priced_address(WETH_ADDRESS).is_empty());
        assert!(enriched.edges_for_priced_address(Address::ZERO).is_empty());
        assert!(enriched
            .edges_for_priced_address(address!("0000000000000000000000000000000000000002"))
            .is_empty());

        // Standby edge STILL wakes cleanly when hit by `priced_addresses` (R-13 parity).
        let priced_snap = StreamFrameSnapshot {
            seq: 2,
            priced_addresses: vec![format!("{univ3_usdc_weth:#x}")],
            state_diff_addresses: Vec::new(),
            ..diff_snap
        };
        let mut tracker2 = EdgeOwnershipTracker::default();
        let exp_priced =
            expand_frame_edges(&enriched, &mut tracker2, &priced_snap, &HashMap::new(), 64, |_| {
                true
            });
        assert!(exp_priced.woken_standby_edge_ids.contains(&v4_standby_edge));
        assert!(exp_priced.priced_edge_ids.contains(&v4_hook_edge));
    }
}
