use std::cmp::Ordering;
use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
use std::time::Instant;

use napi::{Error, Result};
use num_bigint::BigUint;
use rayon::prelude::*;

use crate::joint_dfs::{
    fast_positive_ratio_float, validate_joint_options, CompactJointOverlaySlices, FxHashMap,
    FxHashSet, JointSessionState, RouteKey, WordRange,
};
use crate::revm_core::{
    shared_bulk_pool, shared_hot_pool, yield_if_hot_in_flight, HotInFlightGuard, HOT_POOL_THREADS,
};
use crate::{above_spread, deadline_expired, EnumerationStats};

/// Maximum hub count using zero-hash flat `H x H` bucket indexing; hub counts above this
/// seamlessly use the `FxHashMap` fallback so there is NEVER any hard hub cap (A12).
const FLAT_HUB_MATRIX_MAX: usize = 512;

/// Maximum number of frozen base paths kept per ordered `(src, dst)` hub bucket.
pub(crate) const BUCKET_MAX_PATHS: usize = 24;

/// P0-6 per-bucket pool diversity cap: no single pool/conflict resource may appear in more
/// than this many paths inside the same `(src, dst)` bucket, EXCEPT at least 1 pure 1-hop
/// direct path per unique primary pool may enter up to `BUCKET_MAX_PATHS`.
pub(crate) const MAX_PATHS_PER_POOL_IN_BUCKET: usize = 3;

/// Default maximum number of ranked core counterparty pool indices returned for block-start prewarm.
#[allow(dead_code)]
pub(crate) const DEFAULT_CORE_POOLS_LIMIT: usize = 80;

/// Maximum distinct-pool direct edges retained per ordered `(u, v)` token pair when
/// synthesizing 2-hop base paths.
const PAIR_EDGE_CAP_2HOP: usize = 6;

/// Maximum distinct-pool direct edges retained per ordered `(u, v)` token pair when
/// synthesizing 3-hop base paths.
const PAIR_EDGE_CAP_3HOP: usize = 2;

/// Additional distinct-pool protocol edges retained per `(u, v)` pair when
/// `allow_protocol_repeats` is enabled.
const PAIR_PROTOCOL_EDGE_EXTRA: usize = 1;

/// Number of valid base paths pulled from each bridge bucket in Mode B bridged joins.
const BRIDGED_PATH_TOP_K: usize = 6;

/// Maximum frontier paths retained per `(hub_src, curr_tok)` during 4/5-hop synthesis.
const FRONTIER_MAX_PATHS: usize = 12;
const FRONTIER_MAX_PER_POOL: usize = 3;
const FRONTIER_MAX_NON_HUB_OUT_NEIGHBORS: usize = 24;
const FRONTIER_MAX_CELLS_PER_HUB: usize = 128;
/// Maximum non-hub `m2` bridge targets explored per `m1` in 3-hop synthesis (hub `m2`s are uncapped).
const PASS4_MAX_NON_HUB_M2: usize = 48;

/// Compact raw multi-hop candidates inside a `(src, dst)` bucket builder whenever the buffer
/// grows past this threshold, preserving pool diversity with generous headroom.
const BUCKET_RAW_COMPACT_THRESHOLD: usize = 96;
const BUCKET_RAW_COMPACT_KEEP: usize = 40;
const BUCKET_RAW_COMPACT_PER_POOL: usize = MAX_PATHS_PER_POOL_IN_BUCKET + 1;

/// Float pre-filter safety slack so IEEE-754 rounding never drops an exact `BigUint` match.
const FLOAT_SPREAD_SLACK: f64 = 1.0 - 1e-9;

/// Extra safety margin used only when breaking early out of a descending-sorted bucket.
const FLOAT_EARLY_BREAK_MARGIN: f64 = 0.999;

/// One precomputed simple (or protocol-repeat-eligible) 1..=5-hop path in the frozen base graph.
#[derive(Clone, Debug)]
pub(crate) struct FrozenBasePath {
    /// Base-graph edge slot indices along the path (`edge_indices[0..len as usize]`).
    pub(crate) edge_indices: [u32; 5],
    /// Number of hops (`1..=5`).
    pub(crate) len: u8,
    /// Intermediate token IDs strictly between `src` and `dst` (`intermediate_tokens[0..inter_len as usize]`).
    pub(crate) intermediate_tokens: [u32; 4],
    /// Number of intermediate tokens (`0..=4`, always `len - 1`).
    pub(crate) inter_len: u8,
    /// All tokens touched along the path `[src, ...intermediate_tokens, dst]` (`tokens[0..tokens_len as usize]`).
    pub(crate) tokens: [u32; 6],
    /// Number of tokens in `tokens` (`2..=6`, always `len + 1`).
    pub(crate) tokens_len: u8,
    /// Sorted deduplicated pool and extra-resource conflict IDs across all edges in this path.
    pub(crate) pools: Vec<u32>,
    /// Bitmask of `is_protocol` per hop (`(protocol_mask & (1 << i)) != 0`).
    #[allow(dead_code)]
    pub(crate) protocol_mask: u8,
    /// True if any token repeats inside the base path itself (possible only on 3-hop paths when
    /// `allow_protocol_repeats == true`).
    pub(crate) has_internal_token_repeat: bool,
    /// Exact product of edge rate numerators (`amountOut`).
    pub(crate) num: BigUint,
    /// Exact product of edge rate denominators (`amountIn`).
    pub(crate) den: BigUint,
    /// Cached floating-point rate `num / den` for fast pre-filtering.
    pub(crate) ratio_f64: f64,
    /// True when `ratio_f64` is non-finite or non-positive and exact `BigUint` must be used.
    pub(crate) exact_only: bool,
}

impl FrozenBasePath {
    #[inline]
    pub(crate) fn primary_first_pool(&self, session: &JointSessionState) -> u32 {
        session.edges()[self.edge_indices[0] as usize].pool
    }

    #[inline]
    pub(crate) fn touches_any_token(&self, set: &FxHashSet<u32>) -> bool {
        let n = self.tokens_len as usize;
        for i in 0..n {
            if set.contains(&self.tokens[i]) {
                return true;
            }
        }
        false
    }

    #[inline]
    pub(crate) fn uses_any_edge(&self, disabled: &FxHashSet<u32>) -> bool {
        if disabled.is_empty() {
            return false;
        }
        let n = self.len as usize;
        for i in 0..n {
            if disabled.contains(&self.edge_indices[i]) {
                return true;
            }
        }
        false
    }
}

/// Summary statistics returned after building or reusing a `FrozenClosureTable`.
#[derive(Clone, Copy, Debug)]
pub(crate) struct FrozenClosureStats {
    pub(crate) base_revision: u64,
    pub(crate) hub_count: u32,
    pub(crate) bucket_count: u32,
    pub(crate) total_paths: u32,
    pub(crate) build_ms: f64,
}

/// Precomputed frozen base-graph closure table indexed by ordered `(src, dst)` hub token pairs.
///
/// Uses zero-hash flat `H x H` indexing when `H <= 512` and falls back seamlessly to `FxHashMap`
/// for arbitrary hub counts (`> 512`), imposing NO 64-hub or 128-hub hard cap (A12).
pub(crate) struct FrozenClosureTable {
    base_revision: u64,
    hub_tokens: Vec<u32>,
    hub_set: FxHashSet<u32>,
    hub_idx_of: Vec<u32>,
    allow_protocol_repeats: bool,
    max_base_hops: u8,
    flat_buckets: Option<Vec<Vec<FrozenBasePath>>>,
    buckets: FxHashMap<(u32, u32), Vec<FrozenBasePath>>,
    non_empty_bucket_count: usize,
    total_paths: usize,
}

impl FrozenClosureTable {
    #[inline]
    pub(crate) fn base_revision(&self) -> u64 {
        self.base_revision
    }

    #[inline]
    pub(crate) fn hub_tokens(&self) -> &[u32] {
        &self.hub_tokens
    }

    #[inline]
    #[allow(dead_code)]
    pub(crate) fn contains_hub(&self, tok: u32) -> bool {
        self.hub_set.contains(&tok)
    }

    #[inline]
    pub(crate) fn covers_all_hubs(&self, required_hubs: &[u32], tokens_len: usize) -> bool {
        for &tok in required_hubs {
            if (tok as usize) < tokens_len && !self.hub_set.contains(&tok) {
                return false;
            }
        }
        true
    }

    #[inline]
    pub(crate) fn allow_protocol_repeats(&self) -> bool {
        self.allow_protocol_repeats
    }

    #[inline]
    pub(crate) fn max_base_hops(&self) -> u8 {
        self.max_base_hops
    }

    #[inline]
    pub(crate) fn bucket(&self, src: u32, dst: u32) -> Option<&[FrozenBasePath]> {
        if let Some(ref flat) = self.flat_buckets {
            let si = *self.hub_idx_of.get(src as usize)?;
            let di = *self.hub_idx_of.get(dst as usize)?;
            if si == u32::MAX || di == u32::MAX {
                return None;
            }
            let h_len = self.hub_tokens.len();
            let v = &flat[(si as usize) * h_len + (di as usize)];
            return if v.is_empty() { None } else { Some(v.as_slice()) };
        }
        self.buckets.get(&(src, dst)).map(|v| v.as_slice())
    }

    #[inline]
    #[allow(dead_code)]
    pub(crate) fn bucket_count(&self) -> usize {
        self.non_empty_bucket_count
    }

    #[inline]
    #[allow(dead_code)]
    pub(crate) fn total_path_count(&self) -> usize {
        self.total_paths
    }

    pub(crate) fn stats(&self, build_ms: f64) -> FrozenClosureStats {
        FrozenClosureStats {
            base_revision: self.base_revision,
            hub_count: self.hub_tokens.len() as u32,
            bucket_count: self.non_empty_bucket_count as u32,
            total_paths: self.total_paths as u32,
            build_ms,
        }
    }

    /// Build a frozen base-graph closure table over the dynamic hub token set `hub_tokens`
    /// using Rayon parallel full table construction partitioned by `hub_src` on `bulk_pool`
    /// (yielding at hub boundaries whenever `HOT_IN_FLIGHT > 0`, NO 64-hub hard cap!).
    pub(crate) fn build(
        session: &JointSessionState,
        hub_tokens: &[u32],
        allow_protocol_repeats: bool,
        max_base_hops: u8,
    ) -> Result<Self> {
        let clamped_max_base_hops = max_base_hops.clamp(1, 5);
        if !session.is_valid() {
            return Err(Error::from_reason(
                "joint graph session must be initialized before building frozen closure",
            ));
        }

        let tokens_len = session.token_names().len();
        let mut hubs: Vec<u32> = Vec::with_capacity(hub_tokens.len());
        let mut hub_set: FxHashSet<u32> =
            FxHashSet::with_capacity_and_hasher(hub_tokens.len() + 4, Default::default());
        for &tok in hub_tokens {
            if (tok as usize) < tokens_len && hub_set.insert(tok) {
                hubs.push(tok);
            }
        }
        hubs.sort_unstable();

        if hubs.len() < 2 {
            return Ok(Self {
                base_revision: session.base_revision(),
                hub_tokens: hubs,
                hub_set,
                hub_idx_of: Vec::new(),
                allow_protocol_repeats,
                max_base_hops: clamped_max_base_hops,
                flat_buckets: None,
                buckets: FxHashMap::default(),
                non_empty_bucket_count: 0,
                total_paths: 0,
            });
        }

        let h_len = hubs.len();
        let mut is_hub = vec![false; tokens_len];
        let mut hub_idx_of = vec![u32::MAX; tokens_len];
        for (idx, &h) in hubs.iter().enumerate() {
            is_hub[h as usize] = true;
            hub_idx_of[h as usize] = idx as u32;
        }

        let edges = session.edges();
        let slot_active = session.slot_active();
        let words = session.bigint_words();
        let all_out = session.all_out();
        let all_in = session.all_in();

        let is_valid_base_edge = |edge_id: u32| -> bool {
            let idx = edge_id as usize;
            if idx >= edges.len() || !slot_active[idx] {
                return false;
            }
            let e = &edges[idx];
            e.has_value
                && e.from != e.to
                && e.rate_n.is_nonzero(words)
                && e.rate_d.is_nonzero(words)
        };

        let summarize_trimmed = |eids: &[u32]| -> (f64, bool) {
            let mut max_q = 0.0_f64;
            let mut any_exact = false;
            for &id in eids {
                let e = &edges[id as usize];
                if e.quote_exact_only || !e.quote_float.is_finite() || e.quote_float <= 0.0 {
                    any_exact = true;
                } else if e.quote_float > max_q {
                    max_q = e.quote_float;
                }
            }
            (max_q, any_exact)
        };

        // Pass 1 & 2 (Parallel per hub on bulk_pool): extract per-hub outgoing & incoming
        // condensed edge lists so every downstream hub_src partition is 100% lock-free.
        struct HubOutPrep {
            direct: Vec<(usize, Vec<RawCandidate>)>,
            out1_2hop: Vec<(u32, Vec<u32>)>,
            out1_3hop: Vec<(u32, f64, bool, Vec<u32>)>,
        }

        // Effective protocol-repeat flag for internal loop pruning: if the graph has ZERO protocol
        // edges, protocol repeats are impossible (preserves requested `allow_protocol_repeats` on
        // the resulting `FrozenClosureTable` for cache reuse).
        let effective_proto = allow_protocol_repeats && edges.iter().any(|e| e.is_protocol);

        let (hub_outs, hub_ins): (Vec<HubOutPrep>, Vec<Vec<(u32, Vec<u32>)>>) =
            shared_bulk_pool().install(|| {
                let outs = hubs
                    .par_iter()
                    .map(|&src| {
                        yield_if_hot_in_flight();
                        let mut grouped: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
                        for &edge_id in &all_out[src as usize] {
                            if !is_valid_base_edge(edge_id) {
                                continue;
                            }
                            let dst = edges[edge_id as usize].to;
                            grouped.entry(dst).or_default().push(edge_id);
                        }
                        let mut dst_keys: Vec<u32> = grouped.keys().copied().collect();
                        dst_keys.sort_unstable();
                        let mut direct = Vec::new();
                        let mut out1_2hop = Vec::with_capacity(dst_keys.len());
                        let mut out1_3hop = Vec::new();
                        for dst in dst_keys {
                            let mut edge_ids = grouped.remove(&dst).unwrap();
                            sort_edge_ids_desc(session, &mut edge_ids);
                            if is_hub[dst as usize] && dst != src {
                                let dst_hi = hub_idx_of[dst as usize] as usize;
                                let mut cands = Vec::with_capacity(edge_ids.len());
                                for &eid in &edge_ids {
                                    let e = &edges[eid as usize];
                                    cands.push(RawCandidate {
                                        edges: [eid, 0, 0, 0, 0],
                                        len: 1,
                                        primary_pools: [e.pool, 0, 0, 0, 0],
                                        ratio_f64: e.quote_float,
                                        exact_only: e.quote_exact_only,
                                        has_internal_token_repeat: false,
                                    });
                                }
                                direct.push((dst_hi, cands));
                            }
                            let condensed = select_diverse_pair_edges(
                                session,
                                &edge_ids,
                                PAIR_EDGE_CAP_2HOP,
                                allow_protocol_repeats,
                            );
                            if !condensed.is_empty() {
                                if clamped_max_base_hops >= 3 {
                                    let tr = trim_for_3hop(
                                        session,
                                        &condensed,
                                        allow_protocol_repeats,
                                    );
                                    if !tr.is_empty() {
                                        let (mq, ex) = summarize_trimmed(&tr);
                                        out1_3hop.push((dst, mq, ex, tr));
                                    }
                                }
                                out1_2hop.push((dst, condensed));
                            }
                        }
                        out1_3hop.sort_unstable_by(|a, b| {
                            b.2.cmp(&a.2)
                                .then_with(|| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal))
                                .then_with(|| a.0.cmp(&b.0))
                        });
                        HubOutPrep {
                            direct,
                            out1_2hop,
                            out1_3hop,
                        }
                    })
                    .collect();

                let ins = hubs
                    .par_iter()
                    .map(|&dst| {
                        yield_if_hot_in_flight();
                        let mut grouped: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
                        for &edge_id in &all_in[dst as usize] {
                            if !is_valid_base_edge(edge_id) {
                                continue;
                            }
                            let src_tok = edges[edge_id as usize].from;
                            grouped.entry(src_tok).or_default().push(edge_id);
                        }
                        let mut src_keys: Vec<u32> = grouped.keys().copied().collect();
                        src_keys.sort_unstable();
                        let mut in_list = Vec::with_capacity(src_keys.len());
                        for src_tok in src_keys {
                            let mut edge_ids = grouped.remove(&src_tok).unwrap();
                            sort_edge_ids_desc(session, &mut edge_ids);
                            let condensed = select_diverse_pair_edges(
                                session,
                                &edge_ids,
                                PAIR_EDGE_CAP_2HOP,
                                allow_protocol_repeats,
                            );
                            if !condensed.is_empty() {
                                in_list.push((src_tok, condensed));
                            }
                        }
                        in_list
                    })
                    .collect();

                (outs, ins)
            });

        // Build read-only token-indexed incoming lookup tables (`to_hubs_by_tok` & `to_hubs_3hop`)
        // and `is_out1_of_hub` / `is_in1_of_hub`.
        let mut is_out1_of_hub = vec![false; tokens_len];
        let mut is_in1_of_hub = vec![false; tokens_len];
        let mut to_hubs_by_tok: Vec<Vec<(u32, usize, Vec<u32>)>> = vec![Vec::new(); tokens_len];
        for (di, in_list) in hub_ins.into_iter().enumerate() {
            let dst = hubs[di];
            for (src_tok, condensed) in in_list {
                is_in1_of_hub[src_tok as usize] = true;
                to_hubs_by_tok[src_tok as usize].push((dst, di, condensed));
            }
        }
        let mut active_m1s: Vec<usize> = Vec::new();
        for prep in &hub_outs {
            for &(m1, _) in &prep.out1_2hop {
                if !is_out1_of_hub[m1 as usize] {
                    is_out1_of_hub[m1 as usize] = true;
                    active_m1s.push(m1 as usize);
                }
            }
        }
        active_m1s.sort_unstable();

        // Precompute trimmed `to_hubs_3hop` & `bridges_from_m1` in parallel once (read-only for all hub_src rows!).
        let to_hubs_3hop: Vec<Vec<(u32, usize, f64, bool, Vec<u32>)>> =
            if clamped_max_base_hops >= 3 {
                to_hubs_by_tok
                    .iter()
                    .enumerate()
                    .map(|(t, list)| {
                        if !is_in1_of_hub[t] {
                            return Vec::new();
                        }
                        list.iter()
                            .filter_map(|(dst, di, full)| {
                                let tr = trim_for_3hop(session, full, allow_protocol_repeats);
                                if tr.is_empty() {
                                    None
                                } else {
                                    let (mq, ex) = summarize_trimmed(&tr);
                                    Some((*dst, *di, mq, ex, tr))
                                }
                            })
                            .collect()
                    })
                    .collect()
            } else {
                Vec::new()
            };

        let bridges_by_m1: Vec<Vec<(u32, f64, bool, Vec<u32>)>> = if clamped_max_base_hops >= 3 {
            let computed: Vec<(usize, Vec<(u32, f64, bool, Vec<u32>)>)> =
                shared_bulk_pool().install(|| {
                    active_m1s
                        .par_iter()
                        .map(|&m1| {
                            yield_if_hot_in_flight();
                            let mut grouped: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
                            for &edge_id in &all_out[m1] {
                                if !is_valid_base_edge(edge_id) {
                                    continue;
                                }
                                let m2 = edges[edge_id as usize].to;
                                if is_in1_of_hub[m2 as usize] {
                                    grouped.entry(m2).or_default().push(edge_id);
                                }
                            }
                            if grouped.is_empty() {
                                return (m1, Vec::new());
                            }
                            let mut raw_m2_keys: Vec<u32> = grouped.keys().copied().collect();
                            raw_m2_keys.sort_unstable();

                            let mut hub_bridges: Vec<(u32, f64, bool, Vec<u32>)> = Vec::new();
                            let mut non_hub_bridges: Vec<(u32, f64, f64, bool, Vec<u32>)> =
                                Vec::new();
                            for m2 in raw_m2_keys {
                                let mut raw_bridge = grouped.remove(&m2).unwrap();
                                sort_edge_ids_desc(session, &mut raw_bridge);
                                let bridge_edges = select_diverse_pair_edges(
                                    session,
                                    &raw_bridge,
                                    PAIR_EDGE_CAP_3HOP,
                                    allow_protocol_repeats,
                                );
                                if bridge_edges.is_empty() {
                                    continue;
                                }
                                let (max_b_q, b_exact) = summarize_trimmed(&bridge_edges);
                                if is_hub[m2 as usize] {
                                    hub_bridges.push((m2, max_b_q, b_exact, bridge_edges));
                                } else {
                                    let best_val = bridge_edges
                                        .iter()
                                        .map(|&id| {
                                            let vf = edges[id as usize].val_float;
                                            if vf.is_finite() { vf } else { 1.0 }
                                        })
                                        .fold(0.0_f64, f64::max);
                                    non_hub_bridges.push((
                                        m2,
                                        best_val,
                                        max_b_q,
                                        b_exact,
                                        bridge_edges,
                                    ));
                                }
                            }
                            if non_hub_bridges.len() > PASS4_MAX_NON_HUB_M2 {
                                non_hub_bridges.sort_by(|a, b| {
                                    b.1.partial_cmp(&a.1)
                                        .unwrap_or(Ordering::Equal)
                                        .then_with(|| a.0.cmp(&b.0))
                                });
                                non_hub_bridges.truncate(PASS4_MAX_NON_HUB_M2);
                                non_hub_bridges.sort_unstable_by_key(|x| x.0);
                            }
                            let mut combined =
                                Vec::with_capacity(hub_bridges.len() + non_hub_bridges.len());
                            combined.extend(hub_bridges);
                            combined.extend(
                                non_hub_bridges
                                    .into_iter()
                                    .map(|(m2, _, mq, ex, br)| (m2, mq, ex, br)),
                            );
                            combined.sort_unstable_by(|a, b| {
                                b.2.cmp(&a.2)
                                    .then_with(|| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal))
                                    .then_with(|| a.0.cmp(&b.0))
                            });
                            (m1, combined)
                        })
                        .collect()
                });
            let mut tbl = vec![Vec::new(); tokens_len];
            for (m1, list) in computed {
                tbl[m1] = list;
            }
            tbl
        } else {
            Vec::new()
        };

        // Pass 3 + Pass 4 (+ fused Pass 5 when `max_base_hops <= 3`) partitioned completely by
        // `hub_src` (`si in 0..h_len`) in parallel on `bulk_pool`!
        // Each row owns its L1-cache-resident `row_builders: Vec<BucketBuilder>` of length `h_len`
        // with ZERO mutexes, ZERO HashMaps, and deterministic row-order assembly.
        let finalized_rows: Vec<(usize, Vec<(usize, Vec<FrozenBasePath>)>)> =
            if clamped_max_base_hops <= 3 {
                shared_bulk_pool().install(|| {
                    (0..h_len)
                        .into_par_iter()
                        .map(|si| {
                            yield_if_hot_in_flight();
                            let src = hubs[si];
                            let prep = &hub_outs[si];
                            let mut row_builders: Vec<BucketBuilder> =
                                (0..h_len).map(|_| BucketBuilder::default()).collect();

                            // 1-hop direct
                            for (dst_hi, cands) in &prep.direct {
                                row_builders[*dst_hi].direct.extend_from_slice(cands);
                            }

                            // 2-hop (`src -> m -> dst`)
                            if clamped_max_base_hops >= 2 {
                                for (m, edges_1) in &prep.out1_2hop {
                                    let m_idx = *m as usize;
                                    if !is_in1_of_hub[m_idx] {
                                        continue;
                                    }
                                    for &(dst, dst_hi, ref edges_2) in &to_hubs_by_tok[m_idx] {
                                        if dst == src {
                                            continue;
                                        }
                                        let builder = &mut row_builders[dst_hi];
                                        for &e1_id in edges_1 {
                                            let e1 = &edges[e1_id as usize];
                                            for &e2_id in edges_2 {
                                                if edges_conflict(session, e1_id, e2_id) {
                                                    continue;
                                                }
                                                let e2 = &edges[e2_id as usize];
                                                let prod = e1.quote_float * e2.quote_float;
                                                let exact_only = e1.quote_exact_only
                                                    || e2.quote_exact_only
                                                    || !prod.is_finite()
                                                    || prod <= 0.0;
                                                builder.push_multi(RawCandidate {
                                                    edges: [e1_id, e2_id, 0, 0, 0],
                                                    len: 2,
                                                    primary_pools: [e1.pool, e2.pool, 0, 0, 0],
                                                    ratio_f64: if exact_only {
                                                        f64::NAN
                                                    } else {
                                                        prod
                                                    },
                                                    exact_only,
                                                    has_internal_token_repeat: false,
                                                });
                                            }
                                        }
                                    }
                                }
                            }

                            // Compact 2-hop buckets before 3-hop so cutoff bounds are immediately active.
                            if clamped_max_base_hops >= 3 {
                                for b in &mut row_builders {
                                    if b.multi.len() >= BUCKET_MAX_PATHS {
                                        b.compact_multi();
                                    }
                                }

                                // 3-hop (`src -> m1 -> m2 -> dst`) strictly for this `src` row!
                                for &(m1, max_e1_q, e1_exact, ref edges_1) in &prep.out1_3hop {
                                    let bridges = &bridges_by_m1[m1 as usize];
                                    if bridges.is_empty() {
                                        continue;
                                    }
                                    for &(m2, max_b_q, b_exact, ref bridge_edges) in bridges {
                                        let repeat_m2_src = m2 == src;
                                        if repeat_m2_src && !effective_proto {
                                            continue;
                                        }
                                        let to_list = &to_hubs_3hop[m2 as usize];
                                        if to_list.is_empty() {
                                            continue;
                                        }
                                        let prefix_upper = max_e1_q * max_b_q;
                                        let prefix_exact = e1_exact || b_exact;
                                        for &(dst, dst_hi, max_e3_q, e3_exact, ref edges_3) in
                                            to_list
                                        {
                                            if dst_hi == si {
                                                continue;
                                            }
                                            let repeat_m1_dst = m1 == dst;
                                            if repeat_m1_dst && !effective_proto {
                                                continue;
                                            }
                                            let builder = &mut row_builders[dst_hi];
                                            let cutoff_3hop =
                                                builder.cutoff_ratio_f64[multi_len_bucket(3)];
                                            if !prefix_exact
                                                && !e3_exact
                                                && cutoff_3hop > 0.0
                                                && !(prefix_upper * max_e3_q >= cutoff_3hop)
                                            {
                                                continue;
                                            }
                                            let has_internal_repeat =
                                                repeat_m2_src || repeat_m1_dst;
                                            emit_3hop_combinations(
                                                session,
                                                edges_1,
                                                bridge_edges,
                                                edges_3,
                                                repeat_m1_dst,
                                                has_internal_repeat,
                                                builder,
                                            );
                                        }
                                    }
                                }
                            }

                            // Fused Pass 5: finalize every non-empty bucket in this `hub_src` row!
                            let mut row_out: Vec<(usize, Vec<FrozenBasePath>)> = Vec::new();
                            for (dst_hi, builder) in row_builders.into_iter().enumerate() {
                                if builder.direct.is_empty() && builder.multi.is_empty() {
                                    continue;
                                }
                                let selected = finalize_bucket(session, src, hubs[dst_hi], builder);
                                if !selected.is_empty() {
                                    row_out.push((dst_hi, selected));
                                }
                            }
                            (si, row_out)
                        })
                        .collect()
                })
            } else {
                // `max_base_hops >= 4`: run parallel `hub_src` 1..=3-hop rows, then 4/5-hop
                // frontier DP, then parallel Pass 5 finalize!
                let mut raw_rows: Vec<Vec<BucketBuilder>> = shared_bulk_pool().install(|| {
                    (0..h_len)
                        .into_par_iter()
                        .map(|si| {
                            yield_if_hot_in_flight();
                            let src = hubs[si];
                            let prep = &hub_outs[si];
                            let mut row_builders: Vec<BucketBuilder> =
                                (0..h_len).map(|_| BucketBuilder::default()).collect();
                            for (dst_hi, cands) in &prep.direct {
                                row_builders[*dst_hi].direct.extend_from_slice(cands);
                            }
                            for (m, edges_1) in &prep.out1_2hop {
                                let m_idx = *m as usize;
                                if !is_in1_of_hub[m_idx] {
                                    continue;
                                }
                                for &(dst, dst_hi, ref edges_2) in &to_hubs_by_tok[m_idx] {
                                    if dst == src {
                                        continue;
                                    }
                                    let builder = &mut row_builders[dst_hi];
                                    for &e1_id in edges_1 {
                                        let e1 = &edges[e1_id as usize];
                                        for &e2_id in edges_2 {
                                            if edges_conflict(session, e1_id, e2_id) {
                                                continue;
                                            }
                                            let e2 = &edges[e2_id as usize];
                                            let prod = e1.quote_float * e2.quote_float;
                                            let exact_only = e1.quote_exact_only
                                                || e2.quote_exact_only
                                                || !prod.is_finite()
                                                || prod <= 0.0;
                                            builder.push_multi(RawCandidate {
                                                edges: [e1_id, e2_id, 0, 0, 0],
                                                len: 2,
                                                primary_pools: [e1.pool, e2.pool, 0, 0, 0],
                                                ratio_f64: if exact_only {
                                                    f64::NAN
                                                } else {
                                                    prod
                                                },
                                                exact_only,
                                                has_internal_token_repeat: false,
                                            });
                                        }
                                    }
                                }
                            }
                            for b in &mut row_builders {
                                if b.multi.len() >= BUCKET_MAX_PATHS {
                                    b.compact_multi();
                                }
                            }
                            for &(m1, max_e1_q, e1_exact, ref edges_1) in &prep.out1_3hop {
                                let bridges = &bridges_by_m1[m1 as usize];
                                if bridges.is_empty() {
                                    continue;
                                }
                                for &(m2, max_b_q, b_exact, ref bridge_edges) in bridges {
                                    let repeat_m2_src = m2 == src;
                                    if repeat_m2_src && !allow_protocol_repeats {
                                        continue;
                                    }
                                    let to_list = &to_hubs_3hop[m2 as usize];
                                    if to_list.is_empty() {
                                        continue;
                                    }
                                    let prefix_upper = max_e1_q * max_b_q;
                                    let prefix_exact = e1_exact || b_exact;
                                    for &(dst, dst_hi, max_e3_q, e3_exact, ref edges_3) in to_list {
                                        if dst_hi == si {
                                            continue;
                                        }
                                        let repeat_m1_dst = m1 == dst;
                                        if repeat_m1_dst && !allow_protocol_repeats {
                                            continue;
                                        }
                                        let builder = &mut row_builders[dst_hi];
                                        let cutoff_3hop =
                                            builder.cutoff_ratio_f64[multi_len_bucket(3)];
                                        if !prefix_exact
                                            && !e3_exact
                                            && cutoff_3hop > 0.0
                                            && !(prefix_upper * max_e3_q >= cutoff_3hop)
                                        {
                                            continue;
                                        }
                                        let has_internal_repeat = repeat_m2_src || repeat_m1_dst;
                                        emit_3hop_combinations(
                                            session,
                                            edges_1,
                                            bridge_edges,
                                            edges_3,
                                            repeat_m1_dst,
                                            has_internal_repeat,
                                            builder,
                                        );
                                    }
                                }
                            }
                            row_builders
                        })
                        .collect()
                });

                let mut raw_buckets: FxHashMap<(u32, u32), BucketBuilder> = FxHashMap::default();
                for (si, row) in raw_rows.drain(..).enumerate() {
                    let src = hubs[si];
                    for (di, b) in row.into_iter().enumerate() {
                        if !b.direct.is_empty() || !b.multi.is_empty() {
                            raw_buckets.insert((src, hubs[di]), b);
                        }
                    }
                }
                let mut from_hubs_by_tok: Vec<Vec<(u32, Vec<u32>)>> =
                    vec![Vec::new(); tokens_len];
                for (si, prep) in hub_outs.iter().enumerate() {
                    let src = hubs[si];
                    for (dst, condensed) in &prep.out1_2hop {
                        from_hubs_by_tok[*dst as usize].push((src, condensed.clone()));
                    }
                }
                let to_hubs_plain: Vec<Vec<(u32, Vec<u32>)>> = to_hubs_by_tok
                    .iter()
                    .map(|list| list.iter().map(|(d, _, e)| (*d, e.clone())).collect())
                    .collect();
                synthesize_4_and_5_hop_paths(
                    session,
                    &is_hub,
                    &is_out1_of_hub,
                    &is_in1_of_hub,
                    &from_hubs_by_tok,
                    &to_hubs_plain,
                    allow_protocol_repeats,
                    clamped_max_base_hops >= 5,
                    &mut raw_buckets,
                );

                // Group by `si` and finalize in parallel on `bulk_pool`.
                let mut per_si: Vec<Vec<(usize, BucketBuilder)>> =
                    (0..h_len).map(|_| Vec::new()).collect();
                for ((src, dst), b) in raw_buckets {
                    let si = hub_idx_of[src as usize] as usize;
                    let di = hub_idx_of[dst as usize] as usize;
                    per_si[si].push((di, b));
                }
                shared_bulk_pool().install(|| {
                    per_si
                        .into_par_iter()
                        .enumerate()
                        .map(|(si, mut list)| {
                            yield_if_hot_in_flight();
                            list.sort_unstable_by_key(|(di, _)| *di);
                            let src = hubs[si];
                            let mut row_out = Vec::with_capacity(list.len());
                            for (di, b) in list {
                                let selected = finalize_bucket(session, src, hubs[di], b);
                                if !selected.is_empty() {
                                    row_out.push((di, selected));
                                }
                            }
                            (si, row_out)
                        })
                        .collect()
                })
            };

        let mut total_paths = 0usize;
        let mut non_empty_bucket_count = 0usize;

        if h_len <= FLAT_HUB_MATRIX_MAX {
            let mut flat: Vec<Vec<FrozenBasePath>> = vec![Vec::new(); h_len * h_len];
            for (si, row_out) in finalized_rows {
                let row_base = si * h_len;
                for (di, selected) in row_out {
                    total_paths += selected.len();
                    non_empty_bucket_count += 1;
                    flat[row_base + di] = selected;
                }
            }
            Ok(Self {
                base_revision: session.base_revision(),
                hub_tokens: hubs,
                hub_set,
                hub_idx_of,
                allow_protocol_repeats,
                max_base_hops: clamped_max_base_hops,
                flat_buckets: Some(flat),
                buckets: FxHashMap::default(),
                non_empty_bucket_count,
                total_paths,
            })
        } else {
            let mut buckets: FxHashMap<(u32, u32), Vec<FrozenBasePath>> =
                FxHashMap::with_capacity_and_hasher(h_len * 8, Default::default());
            for (si, row_out) in finalized_rows {
                let src = hubs[si];
                for (di, selected) in row_out {
                    total_paths += selected.len();
                    non_empty_bucket_count += 1;
                    buckets.insert((src, hubs[di]), selected);
                }
            }
            Ok(Self {
                base_revision: session.base_revision(),
                hub_tokens: hubs,
                hub_set,
                hub_idx_of,
                allow_protocol_repeats,
                max_base_hops: clamped_max_base_hops,
                flat_buckets: None,
                buckets,
                non_empty_bucket_count,
                total_paths,
            })
        }
    }

    /// Rank base-graph conflict pool indices by weighted frequency and top-rank across the top-4
    /// paths of every `(src, dst)` bucket, returning up to `max_pools` unique pool indices.
    pub(crate) fn core_pool_indices(&self, max_pools: usize) -> Vec<u32> {
        if max_pools == 0 || self.non_empty_bucket_count == 0 {
            return Vec::new();
        }
        let mut scores: FxHashMap<u32, (u64, u32, u8)> = FxHashMap::default();
        let mut accumulate = |paths: &[FrozenBasePath]| {
            for (rank, path) in paths.iter().take(4).enumerate() {
                let weight = (4 - rank) as u64;
                let rank_u8 = rank as u8;
                for &pool_id in &path.pools {
                    let entry = scores.entry(pool_id).or_insert((0, 0, u8::MAX));
                    entry.0 += weight;
                    entry.1 += 1;
                    if rank_u8 < entry.2 {
                        entry.2 = rank_u8;
                    }
                }
            }
        };
        if let Some(ref flat) = self.flat_buckets {
            for paths in flat {
                if !paths.is_empty() {
                    accumulate(paths);
                }
            }
        } else {
            for paths in self.buckets.values() {
                accumulate(paths);
            }
        }
        let mut ranked: Vec<(u32, u64, u32, u8)> = scores
            .into_iter()
            .map(|(pool_id, (weight, freq, best_rank))| (pool_id, weight, freq, best_rank))
            .collect();
        ranked.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| b.2.cmp(&a.2))
                .then_with(|| a.3.cmp(&b.3))
                .then_with(|| a.0.cmp(&b.0))
        });
        ranked.truncate(max_pools);
        ranked.into_iter().map(|(pool_id, _, _, _)| pool_id).collect()
    }
}

#[derive(Clone, Copy)]
struct RawCandidate {
    edges: [u32; 5],
    len: u8,
    primary_pools: [u32; 5],
    ratio_f64: f64,
    exact_only: bool,
    has_internal_token_repeat: bool,
}

const MULTI_LEN_BUCKETS: usize = 3;

#[inline]
fn multi_len_bucket(len: u8) -> usize {
    match len {
        0..=2 => 0,
        3 => 1,
        _ => 2,
    }
}

#[derive(Default)]
struct BucketBuilder {
    direct: Vec<RawCandidate>,
    multi: Vec<RawCandidate>,
    cutoff_ratio_f64: [f64; MULTI_LEN_BUCKETS],
}

impl BucketBuilder {
    #[inline]
    fn push_multi(&mut self, cand: RawCandidate) {
        let lb = multi_len_bucket(cand.len);
        let cutoff = self.cutoff_ratio_f64[lb];
        if !cand.exact_only && cutoff > 0.0 && cand.ratio_f64 < cutoff {
            return;
        }
        self.multi.push(cand);
        if self.multi.len() >= BUCKET_RAW_COMPACT_THRESHOLD {
            self.compact_multi();
        }
    }

    fn compact_multi(&mut self) {
        self.multi.sort_by(|a, b| match (a.exact_only, b.exact_only) {
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            (true, true) => a.len.cmp(&b.len).then_with(|| a.edges.cmp(&b.edges)),
            (false, false) => b
                .ratio_f64
                .partial_cmp(&a.ratio_f64)
                .unwrap_or(Ordering::Equal)
                .then_with(|| a.len.cmp(&b.len))
                .then_with(|| a.edges.cmp(&b.edges)),
        });

        let per_len_keep = (BUCKET_RAW_COMPACT_KEEP / 2).max(16);
        let mut kept: Vec<RawCandidate> = Vec::with_capacity(per_len_keep * MULTI_LEN_BUCKETS);
        let mut pool_counts: [FxHashMap<u32, usize>; MULTI_LEN_BUCKETS] =
            std::array::from_fn(|_| FxHashMap::default());
        let mut seen_edges: FxHashSet<(u8, [u32; 5])> = FxHashSet::default();
        let mut non_exact_kept = [0usize; MULTI_LEN_BUCKETS];
        let mut min_kept_ratio = [f64::INFINITY; MULTI_LEN_BUCKETS];

        for cand in self.multi.drain(..) {
            if !seen_edges.insert((cand.len, cand.edges)) {
                continue;
            }
            if cand.exact_only {
                kept.push(cand);
                continue;
            }
            let lb = multi_len_bucket(cand.len);
            if non_exact_kept[lb] >= per_len_keep {
                continue;
            }
            let len = cand.len as usize;
            let mut capped = false;
            for i in 0..len {
                if pool_counts[lb]
                    .get(&cand.primary_pools[i])
                    .copied()
                    .unwrap_or(0)
                    >= BUCKET_RAW_COMPACT_PER_POOL
                {
                    capped = true;
                    break;
                }
            }
            if capped {
                continue;
            }
            for i in 0..len {
                *pool_counts[lb].entry(cand.primary_pools[i]).or_insert(0) += 1;
            }
            if cand.ratio_f64.is_finite()
                && cand.ratio_f64 > 0.0
                && cand.ratio_f64 < min_kept_ratio[lb]
            {
                min_kept_ratio[lb] = cand.ratio_f64;
            }
            non_exact_kept[lb] += 1;
            kept.push(cand);
        }
        for lb in 0..MULTI_LEN_BUCKETS {
            if non_exact_kept[lb] >= per_len_keep
                && min_kept_ratio[lb].is_finite()
                && min_kept_ratio[lb] > 0.0
            {
                self.cutoff_ratio_f64[lb] = min_kept_ratio[lb] * FLOAT_SPREAD_SLACK;
            }
        }
        self.multi = kept;
    }
}

#[inline]
fn cmp_edge_rate_desc(session: &JointSessionState, a_id: u32, b_id: u32) -> Ordering {
    let edges = session.edges();
    let ea = &edges[a_id as usize];
    let eb = &edges[b_id as usize];
    if !ea.quote_exact_only && !eb.quote_exact_only {
        let diff = ea.quote_float - eb.quote_float;
        let tol = (ea.quote_float + eb.quote_float) * 1e-11;
        if diff > tol {
            return Ordering::Less;
        }
        if diff < -tol {
            return Ordering::Greater;
        }
    }
    let words = session.bigint_words();
    let lhs = ea.rate_n.load(words) * eb.rate_d.load(words);
    let rhs = eb.rate_n.load(words) * ea.rate_d.load(words);
    rhs.cmp(&lhs).then_with(|| a_id.cmp(&b_id))
}

fn sort_edge_ids_desc(session: &JointSessionState, edge_ids: &mut [u32]) {
    if edge_ids.len() <= 1 {
        return;
    }
    edge_ids.sort_by(|&a, &b| cmp_edge_rate_desc(session, a, b));
}

fn select_diverse_pair_edges(
    session: &JointSessionState,
    sorted_ids: &[u32],
    cap: usize,
    allow_protocol_repeats: bool,
) -> Vec<u32> {
    let edges = session.edges();
    let mut out: Vec<u32> = Vec::with_capacity(cap + PAIR_PROTOCOL_EDGE_EXTRA);
    let mut seen_pools: Vec<u32> = Vec::with_capacity(cap + PAIR_PROTOCOL_EDGE_EXTRA);

    for &eid in sorted_ids {
        if out.len() >= cap {
            break;
        }
        let pool = edges[eid as usize].pool;
        if seen_pools.contains(&pool) {
            continue;
        }
        seen_pools.push(pool);
        out.push(eid);
    }

    if allow_protocol_repeats {
        let mut extra_proto = 0usize;
        for &eid in sorted_ids {
            if extra_proto >= PAIR_PROTOCOL_EDGE_EXTRA {
                break;
            }
            let e = &edges[eid as usize];
            if !e.is_protocol || out.contains(&eid) || seen_pools.contains(&e.pool) {
                continue;
            }
            seen_pools.push(e.pool);
            out.push(eid);
            extra_proto += 1;
        }
    }
    out
}

fn trim_for_3hop(
    session: &JointSessionState,
    edges_list: &[u32],
    allow_protocol_repeats: bool,
) -> Vec<u32> {
    if edges_list.len() <= PAIR_EDGE_CAP_3HOP {
        return edges_list.to_vec();
    }
    let edges = session.edges();
    let mut out: Vec<u32> = Vec::with_capacity(PAIR_EDGE_CAP_3HOP + PAIR_PROTOCOL_EDGE_EXTRA);
    for &eid in edges_list.iter().take(PAIR_EDGE_CAP_3HOP) {
        out.push(eid);
    }
    if allow_protocol_repeats {
        let mut extra = 0usize;
        for &eid in edges_list.iter().skip(PAIR_EDGE_CAP_3HOP) {
            if extra >= PAIR_PROTOCOL_EDGE_EXTRA {
                break;
            }
            if edges[eid as usize].is_protocol {
                out.push(eid);
                extra += 1;
            }
        }
    }
    out
}

#[inline]
fn edges_conflict(session: &JointSessionState, a_id: u32, b_id: u32) -> bool {
    let edges = session.edges();
    let a = &edges[a_id as usize];
    let b = &edges[b_id as usize];
    if a.pool == b.pool {
        return true;
    }
    if !session.has_extra_resources() {
        return false;
    }
    let a_extra = session.extra_resources_of(a_id as usize);
    let b_extra = session.extra_resources_of(b_id as usize);
    if !b_extra.is_empty() && b_extra.contains(&a.pool) {
        return true;
    }
    if !a_extra.is_empty() {
        if a_extra.contains(&b.pool) {
            return true;
        }
        if !b_extra.is_empty() {
            for &r in a_extra {
                if b_extra.contains(&r) {
                    return true;
                }
            }
        }
    }
    false
}

#[allow(clippy::too_many_arguments)]
fn emit_3hop_combinations(
    session: &JointSessionState,
    edges_1: &[u32],
    bridge_edges: &[u32],
    edges_3: &[u32],
    repeat_m1_dst: bool,
    has_internal_repeat: bool,
    builder: &mut BucketBuilder,
) {
    let edges = session.edges();
    let valid_triple = |i: usize, j: usize, k: usize| -> bool {
        let e1 = edges_1[i];
        let e2 = bridge_edges[j];
        let e3 = edges_3[k];
        // When `m1 == dst` (`src -> m1 -> m2 -> m1`), both edges entering `m1` (`e1` and `e3`)
        // belong to this base path, so at least one of `e1` or `e3` must be a protocol edge.
        // (`m2 == src` needs no intra-base protocol constraint because the closing overlay edge
        // entering `src` can be the protocol edge; `is_protocol_repeat_eligible_closure` validates
        // the full rotated cycle at join time.)
        if repeat_m1_dst && !edges[e1 as usize].is_protocol && !edges[e3 as usize].is_protocol {
            return false;
        }
        !edges_conflict(session, e1, e2)
            && !edges_conflict(session, e1, e3)
            && !edges_conflict(session, e2, e3)
    };

    // Find the top-ranked valid triple `(i0, j0, k0)` (almost always `(0, 0, 0)`).
    let mut best: Option<(usize, usize, usize)> = None;
    'find_best: for i in 0..edges_1.len() {
        for j in 0..bridge_edges.len() {
            let e2 = bridge_edges[j];
            if edges_conflict(session, edges_1[i], e2) {
                continue;
            }
            for k in 0..edges_3.len() {
                if valid_triple(i, j, k) {
                    best = Some((i, j, k));
                    break 'find_best;
                }
            }
        }
    }
    let Some((i0, j0, k0)) = best else {
        return;
    };

    let mut emitted: [(usize, usize, usize); 16] = [(0, 0, 0); 16];
    let mut emitted_len = 0usize;
    let mut push_triple = |i: usize, j: usize, k: usize, b: &mut BucketBuilder| {
        for idx in 0..emitted_len {
            if emitted[idx] == (i, j, k) {
                return;
            }
        }
        if emitted_len < emitted.len() {
            emitted[emitted_len] = (i, j, k);
            emitted_len += 1;
        }
        let e1_id = edges_1[i];
        let e2_id = bridge_edges[j];
        let e3_id = edges_3[k];
        let e1 = &edges[e1_id as usize];
        let e2 = &edges[e2_id as usize];
        let e3 = &edges[e3_id as usize];
        let prod = e1.quote_float * e2.quote_float * e3.quote_float;
        let exact_only = e1.quote_exact_only
            || e2.quote_exact_only
            || e3.quote_exact_only
            || !prod.is_finite()
            || prod <= 0.0;
        b.push_multi(RawCandidate {
            edges: [e1_id, e2_id, e3_id, 0, 0],
            len: 3,
            primary_pools: [e1.pool, e2.pool, e3.pool, 0, 0],
            ratio_f64: if exact_only { f64::NAN } else { prod },
            exact_only,
            has_internal_token_repeat: has_internal_repeat,
        });
    };

    push_triple(i0, j0, k0, builder);

    // Vary leg 1 while keeping best non-conflicting legs 2 & 3.
    for i in 0..edges_1.len() {
        if i == i0 {
            continue;
        }
        if valid_triple(i, j0, k0) {
            push_triple(i, j0, k0, builder);
        } else {
            'alt1: for j in 0..bridge_edges.len() {
                for k in 0..edges_3.len() {
                    if valid_triple(i, j, k) {
                        push_triple(i, j, k, builder);
                        break 'alt1;
                    }
                }
            }
        }
    }

    // Vary leg 2 while keeping best non-conflicting legs 1 & 3.
    for j in 0..bridge_edges.len() {
        if j == j0 {
            continue;
        }
        if valid_triple(i0, j, k0) {
            push_triple(i0, j, k0, builder);
        } else {
            'alt2: for i in 0..edges_1.len() {
                for k in 0..edges_3.len() {
                    if valid_triple(i, j, k) {
                        push_triple(i, j, k, builder);
                        break 'alt2;
                    }
                }
            }
        }
    }

    // Vary leg 3 while keeping best non-conflicting legs 1 & 2.
    for k in 0..edges_3.len() {
        if k == k0 {
            continue;
        }
        if valid_triple(i0, j0, k) {
            push_triple(i0, j0, k, builder);
        } else {
            'alt3: for i in 0..edges_1.len() {
                for j in 0..bridge_edges.len() {
                    if valid_triple(i, j, k) {
                        push_triple(i, j, k, builder);
                        break 'alt3;
                    }
                }
            }
        }
    }

    // Also include up to 2 fully pool-disjoint diagonal alternatives when available.
    if edges_1.len() > 1 && bridge_edges.len() > 1 && edges_3.len() > 1 {
        let mut diags = 0usize;
        for step in 1..edges_1.len().min(bridge_edges.len()).min(edges_3.len()) {
            if diags >= 2 {
                break;
            }
            let i = (i0 + step) % edges_1.len();
            let j = (j0 + step) % bridge_edges.len();
            let k = (k0 + step) % edges_3.len();
            if i != i0 && j != j0 && k != k0 && valid_triple(i, j, k) {
                push_triple(i, j, k, builder);
                diags += 1;
            }
        }
    }
}

#[derive(Clone, Copy)]
struct FrontierPath {
    edges: [u32; 4],
    tokens: [u32; 5],
    primary_pools: [u32; 4],
    len: u8,
    protocol_enter_mask: u8,
    has_internal_token_repeat: bool,
    ratio_f64: f64,
    val_f64: f64,
    exact_only: bool,
}

fn compact_frontier_cell(paths: &mut Vec<FrontierPath>) {
    if paths.len() <= 1 {
        return;
    }
    paths.sort_by(|a, b| match (a.exact_only, b.exact_only) {
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (true, true) => a.len.cmp(&b.len).then_with(|| a.edges.cmp(&b.edges)),
        (false, false) => b
            .ratio_f64
            .partial_cmp(&a.ratio_f64)
            .unwrap_or(Ordering::Equal)
            .then_with(|| a.len.cmp(&b.len))
            .then_with(|| a.edges.cmp(&b.edges)),
    });
    let mut kept: Vec<FrontierPath> = Vec::with_capacity(paths.len().min(FRONTIER_MAX_PATHS));
    let mut pool_counts: FxHashMap<u32, usize> = FxHashMap::default();
    let mut seen_edges: FxHashSet<(u8, [u32; 4])> = FxHashSet::default();
    for fp in paths.drain(..) {
        if kept.len() >= FRONTIER_MAX_PATHS {
            if !fp.exact_only {
                continue;
            }
        }
        if !seen_edges.insert((fp.len, fp.edges)) {
            continue;
        }
        let len = fp.len as usize;
        let mut capped = false;
        for i in 0..len {
            if pool_counts.get(&fp.primary_pools[i]).copied().unwrap_or(0) >= FRONTIER_MAX_PER_POOL
            {
                capped = true;
                break;
            }
        }
        if capped {
            continue;
        }
        for i in 0..len {
            *pool_counts.entry(fp.primary_pools[i]).or_insert(0) += 1;
        }
        kept.push(fp);
        if kept.len() >= FRONTIER_MAX_PATHS * 2 {
            break;
        }
    }
    *paths = kept;
}

fn select_hub_frontier_keys(
    frontier: &FxHashMap<(u32, u32), Vec<FrontierPath>>,
    is_hub: &[bool],
) -> Vec<(u32, u32)> {
    let mut by_hub: FxHashMap<u32, Vec<(u32, f64)>> = FxHashMap::default();
    for (&(src, tok), list) in frontier {
        if list.is_empty() {
            continue;
        }
        let best_val = list
            .iter()
            .map(|fp| if fp.val_f64.is_finite() { fp.val_f64 } else { 1.0 })
            .fold(0.0_f64, f64::max);
        by_hub.entry(src).or_default().push((tok, best_val));
    }
    let mut hubs: Vec<u32> = by_hub.keys().copied().collect();
    hubs.sort_unstable();
    let mut out: Vec<(u32, u32)> = Vec::with_capacity(frontier.len());
    for src in hubs {
        let mut cells = by_hub.remove(&src).unwrap();
        if cells.len() <= FRONTIER_MAX_CELLS_PER_HUB {
            cells.sort_unstable_by_key(|c| c.0);
            for (tok, _) in cells {
                out.push((src, tok));
            }
        } else {
            let mut hub_toks: Vec<u32> = Vec::new();
            let mut non_hub_toks: Vec<(u32, f64)> = Vec::with_capacity(cells.len());
            for (tok, val) in cells {
                if (tok as usize) < is_hub.len() && is_hub[tok as usize] {
                    hub_toks.push(tok);
                } else {
                    non_hub_toks.push((tok, val));
                }
            }
            non_hub_toks.sort_by(|a, b| {
                b.1.partial_cmp(&a.1)
                    .unwrap_or(Ordering::Equal)
                    .then_with(|| a.0.cmp(&b.0))
            });
            let budget = FRONTIER_MAX_CELLS_PER_HUB.saturating_sub(hub_toks.len()).max(32);
            non_hub_toks.truncate(budget);
            let mut kept_toks: Vec<u32> = hub_toks;
            kept_toks.extend(non_hub_toks.into_iter().map(|(t, _)| t));
            kept_toks.sort_unstable();
            for tok in kept_toks {
                out.push((src, tok));
            }
        }
    }
    out
}

fn check_frontier_step_admissible(
    session: &JointSessionState,
    fp: &FrontierPath,
    eid: u32,
    next_tok: u32,
    allow_protocol_repeats: bool,
) -> Option<(bool, bool, f64, f64, bool)> {
    let len = fp.len as usize;
    for k in 0..len {
        if edges_conflict(session, fp.edges[k], eid) {
            return None;
        }
    }
    let e = &session.edges()[eid as usize];
    let next_is_proto = e.is_protocol;
    let mut count = 0u8;
    let mut prev_pos = 0usize;
    for k in 0..=len {
        if fp.tokens[k] == next_tok {
            count += 1;
            prev_pos = k;
            if count >= 2 {
                return None;
            }
        }
    }
    let mut has_repeat = fp.has_internal_token_repeat;
    if count == 1 {
        if !allow_protocol_repeats {
            return None;
        }
        // If `prev_pos > 0`, both edges entering `next_tok` belong to this base path, so at
        // least one of them MUST be a protocol edge for any cycle rotation to be valid.
        if prev_pos > 0 {
            let prev_was_proto = (fp.protocol_enter_mask & (1u8 << prev_pos)) != 0;
            if !prev_was_proto && !next_is_proto {
                return None;
            }
        }
        has_repeat = true;
    }
    let prod = fp.ratio_f64 * e.quote_float;
    let exact_only = fp.exact_only || e.quote_exact_only || !prod.is_finite() || prod <= 0.0;
    let ratio_f64 = if exact_only { f64::NAN } else { prod };
    let e_val = if e.val_float.is_finite() && e.val_float > 0.0 {
        e.val_float
    } else {
        1.0
    };
    let val_f64 = fp.val_f64 * e_val;
    Some((next_is_proto, has_repeat, ratio_f64, val_f64, exact_only))
}

fn try_extend_to_frontier(
    session: &JointSessionState,
    fp: &FrontierPath,
    eid: u32,
    next_tok: u32,
    allow_protocol_repeats: bool,
) -> Option<FrontierPath> {
    let len = fp.len as usize;
    if len >= 4 {
        return None;
    }
    let (next_is_proto, has_repeat, ratio_f64, val_f64, exact_only) =
        check_frontier_step_admissible(session, fp, eid, next_tok, allow_protocol_repeats)?;
    let e = &session.edges()[eid as usize];
    let mut edges = fp.edges;
    edges[len] = eid;
    let mut tokens = fp.tokens;
    tokens[len + 1] = next_tok;
    let mut primary_pools = fp.primary_pools;
    primary_pools[len] = e.pool;
    let new_len = (len + 1) as u8;
    let protocol_enter_mask =
        fp.protocol_enter_mask | if next_is_proto { 1u8 << new_len } else { 0 };
    Some(FrontierPath {
        edges,
        tokens,
        primary_pools,
        len: new_len,
        protocol_enter_mask,
        has_internal_token_repeat: has_repeat,
        ratio_f64,
        val_f64,
        exact_only,
    })
}

fn try_extend_to_candidate(
    session: &JointSessionState,
    fp: &FrontierPath,
    eid: u32,
    next_tok: u32,
    allow_protocol_repeats: bool,
) -> Option<RawCandidate> {
    let len = fp.len as usize;
    if len >= 5 {
        return None;
    }
    let (_next_is_proto, has_repeat, ratio_f64, _val_f64, exact_only) =
        check_frontier_step_admissible(session, fp, eid, next_tok, allow_protocol_repeats)?;
    let e = &session.edges()[eid as usize];
    let mut cand_edges = [0u32; 5];
    let mut cand_pools = [0u32; 5];
    for k in 0..len {
        cand_edges[k] = fp.edges[k];
        cand_pools[k] = fp.primary_pools[k];
    }
    cand_edges[len] = eid;
    cand_pools[len] = e.pool;
    Some(RawCandidate {
        edges: cand_edges,
        len: (len + 1) as u8,
        primary_pools: cand_pools,
        ratio_f64,
        exact_only,
        has_internal_token_repeat: has_repeat,
    })
}

#[allow(clippy::too_many_arguments)]
fn synthesize_4_and_5_hop_paths(
    session: &JointSessionState,
    is_hub: &[bool],
    is_out1_of_hub: &[bool],
    is_in1_of_hub: &[bool],
    from_hubs_by_tok: &[Vec<(u32, Vec<u32>)>],
    to_hubs_by_tok: &[Vec<(u32, Vec<u32>)>],
    allow_protocol_repeats: bool,
    include_5hop: bool,
    raw_buckets: &mut FxHashMap<(u32, u32), BucketBuilder>,
) {
    let tokens_len = session.token_names().len();
    let edges = session.edges();
    let slot_active = session.slot_active();
    let words = session.bigint_words();
    let all_out = session.all_out();
    let all_in = session.all_in();

    let is_valid_base_edge = |edge_id: u32| -> bool {
        let idx = edge_id as usize;
        if idx >= edges.len() || !slot_active[idx] {
            return false;
        }
        let e = &edges[idx];
        e.has_value
            && e.from != e.to
            && e.rate_n.is_nonzero(words)
            && e.rate_d.is_nonzero(words)
    };

    let mut is_in2_of_hub = vec![false; tokens_len];
    let mut any_in2 = false;
    for t in 0..tokens_len {
        if !is_in1_of_hub[t] {
            continue;
        }
        for &eid in &all_in[t] {
            if is_valid_base_edge(eid) {
                is_in2_of_hub[edges[eid as usize].from as usize] = true;
                any_in2 = true;
            }
        }
    }
    if !any_in2 {
        return;
    }

    let mut is_in3_of_hub = vec![false; tokens_len];
    for t in 0..tokens_len {
        if !is_in2_of_hub[t] {
            continue;
        }
        for &eid in &all_in[t] {
            if is_valid_base_edge(eid) {
                is_in3_of_hub[edges[eid as usize].from as usize] = true;
            }
        }
    }

    let mut condensed_out_cache: Vec<Option<Vec<(u32, Vec<u32>)>>> = vec![None; tokens_len];
    let mut grouped: FxHashMap<u32, Vec<u32>> = FxHashMap::default();

    let get_condensed_out = |u: usize,
                             cache: &mut [Option<Vec<(u32, Vec<u32>)>>],
                             scratch: &mut FxHashMap<u32, Vec<u32>>| {
        if cache[u].is_none() {
            scratch.clear();
            for &eid in &all_out[u] {
                if !is_valid_base_edge(eid) {
                    continue;
                }
                scratch.entry(edges[eid as usize].to).or_default().push(eid);
            }
            let mut next_keys: Vec<u32> = scratch.keys().copied().collect();
            next_keys.sort_unstable();
            let mut hub_pairs: Vec<(u32, Vec<u32>)> = Vec::new();
            let mut non_hub_pairs: Vec<(u32, f64, Vec<u32>)> = Vec::with_capacity(next_keys.len());
            for nxt in next_keys {
                let mut eids = scratch.remove(&nxt).unwrap();
                sort_edge_ids_desc(session, &mut eids);
                let sel = select_diverse_pair_edges(
                    session,
                    &eids,
                    PAIR_EDGE_CAP_3HOP,
                    allow_protocol_repeats,
                );
                if sel.is_empty() {
                    continue;
                }
                if (nxt as usize) < is_hub.len() && is_hub[nxt as usize] {
                    hub_pairs.push((nxt, sel));
                } else {
                    let best_val = sel
                        .iter()
                        .map(|&id| {
                            let vf = edges[id as usize].val_float;
                            if vf.is_finite() { vf } else { 1.0 }
                        })
                        .fold(0.0_f64, f64::max);
                    non_hub_pairs.push((nxt, best_val, sel));
                }
            }
            if non_hub_pairs.len() > FRONTIER_MAX_NON_HUB_OUT_NEIGHBORS {
                non_hub_pairs.sort_by(|a, b| {
                    b.1.partial_cmp(&a.1)
                        .unwrap_or(Ordering::Equal)
                        .then_with(|| a.0.cmp(&b.0))
                });
                non_hub_pairs.truncate(FRONTIER_MAX_NON_HUB_OUT_NEIGHBORS);
            }
            let mut pairs = hub_pairs;
            pairs.extend(non_hub_pairs.into_iter().map(|(nxt, _, sel)| (nxt, sel)));
            pairs.sort_unstable_by_key(|p| p.0);
            cache[u] = Some(pairs);
        }
    };

    // Build 2-hop frontier `hub_src -> t1 -> t2` for tokens `t2` within 2 or 3 hops of a hub.
    let mut frontier2: FxHashMap<(u32, u32), Vec<FrontierPath>> = FxHashMap::default();
    for t1 in 0..tokens_len {
        if !is_out1_of_hub[t1] {
            continue;
        }
        get_condensed_out(t1, &mut condensed_out_cache, &mut grouped);
        let out_pairs = condensed_out_cache[t1].as_ref().unwrap();
        if out_pairs.is_empty() {
            continue;
        }
        let from_list = &from_hubs_by_tok[t1];
        let t1_u32 = t1 as u32;
        for &(t2, ref e2_list) in out_pairs {
            let t2_idx = t2 as usize;
            if !is_in2_of_hub[t2_idx] && !is_in3_of_hub[t2_idx] {
                continue;
            }
            for (src, edges_1_full) in from_list {
                let edges_1 = trim_for_3hop(session, edges_1_full, allow_protocol_repeats);
                for &e1_id in &edges_1 {
                    let e1 = &edges[e1_id as usize];
                    let e1_val = if e1.val_float.is_finite() && e1.val_float > 0.0 {
                        e1.val_float
                    } else {
                        1.0
                    };
                    let fp1 = FrontierPath {
                        edges: [e1_id, 0, 0, 0],
                        tokens: [*src, t1_u32, 0, 0, 0],
                        primary_pools: [e1.pool, 0, 0, 0],
                        len: 1,
                        protocol_enter_mask: if e1.is_protocol { 1u8 << 1 } else { 0 },
                        has_internal_token_repeat: false,
                        ratio_f64: e1.quote_float,
                        val_f64: e1_val,
                        exact_only: e1.quote_exact_only,
                    };
                    for &e2_id in e2_list {
                        if let Some(fp2) = try_extend_to_frontier(
                            session,
                            &fp1,
                            e2_id,
                            t2,
                            allow_protocol_repeats,
                        ) {
                            frontier2.entry((*src, t2)).or_default().push(fp2);
                        }
                    }
                }
            }
        }
    }
    if frontier2.is_empty() {
        return;
    }
    for list in frontier2.values_mut() {
        compact_frontier_cell(list);
    }

    // Extend `frontier2` -> `frontier3` (`hub_src -> t1 -> t2 -> t3`).
    let f2_keys = select_hub_frontier_keys(&frontier2, is_hub);
    let mut frontier3: FxHashMap<(u32, u32), Vec<FrontierPath>> = FxHashMap::default();
    for (src, t2) in f2_keys {
        get_condensed_out(t2 as usize, &mut condensed_out_cache, &mut grouped);
        let out_pairs = condensed_out_cache[t2 as usize].as_ref().unwrap();
        if out_pairs.is_empty() {
            continue;
        }
        let paths2 = &frontier2[&(src, t2)];
        for &(t3, ref e3_list) in out_pairs {
            let t3_idx = t3 as usize;
            if !is_in1_of_hub[t3_idx] && !is_in2_of_hub[t3_idx] {
                continue;
            }
            for fp2 in paths2 {
                for &e3_id in e3_list {
                    if let Some(fp3) =
                        try_extend_to_frontier(session, fp2, e3_id, t3, allow_protocol_repeats)
                    {
                        frontier3.entry((src, t3)).or_default().push(fp3);
                    }
                }
            }
        }
    }
    if frontier3.is_empty() {
        return;
    }
    for list in frontier3.values_mut() {
        compact_frontier_cell(list);
    }

    // Emit 4-hop hub-to-hub candidates from `frontier3`, and extend `frontier3` -> `frontier4`.
    let f3_keys = select_hub_frontier_keys(&frontier3, is_hub);
    let mut frontier4: FxHashMap<(u32, u32), Vec<FrontierPath>> = FxHashMap::default();
    for (src, t3) in f3_keys {
        let t3_idx = t3 as usize;
        let paths3 = &frontier3[&(src, t3)];

        if is_in1_of_hub[t3_idx] {
            for (dst, edges_4_full) in &to_hubs_by_tok[t3_idx] {
                if *dst == src {
                    continue;
                }
                let edges_4 = trim_for_3hop(session, edges_4_full, allow_protocol_repeats);
                let builder = raw_buckets.entry((src, *dst)).or_default();
                for fp3 in paths3 {
                    for &e4_id in &edges_4 {
                        if let Some(cand4) = try_extend_to_candidate(
                            session,
                            fp3,
                            e4_id,
                            *dst,
                            allow_protocol_repeats,
                        ) {
                            builder.push_multi(cand4);
                        }
                    }
                }
            }
        }

        if include_5hop && is_in2_of_hub[t3_idx] {
            get_condensed_out(t3_idx, &mut condensed_out_cache, &mut grouped);
            let out_pairs = condensed_out_cache[t3_idx].as_ref().unwrap();
            for &(t4, ref e4_list) in out_pairs {
                if !is_in1_of_hub[t4 as usize] {
                    continue;
                }
                for fp3 in paths3 {
                    for &e4_id in e4_list {
                        if let Some(fp4) =
                            try_extend_to_frontier(session, fp3, e4_id, t4, allow_protocol_repeats)
                        {
                            frontier4.entry((src, t4)).or_default().push(fp4);
                        }
                    }
                }
            }
        }
    }
    if frontier4.is_empty() {
        return;
    }
    for list in frontier4.values_mut() {
        compact_frontier_cell(list);
    }

    // Emit 5-hop hub-to-hub candidates from `frontier4`.
    let f4_keys = select_hub_frontier_keys(&frontier4, is_hub);
    for (src, t4) in f4_keys {
        let t4_idx = t4 as usize;
        let paths4 = &frontier4[&(src, t4)];
        for (dst, edges_5_full) in &to_hubs_by_tok[t4_idx] {
            if *dst == src {
                continue;
            }
            let edges_5 = trim_for_3hop(session, edges_5_full, allow_protocol_repeats);
            let builder = raw_buckets.entry((src, *dst)).or_default();
            for fp4 in paths4 {
                for &e5_id in &edges_5 {
                    if let Some(cand5) = try_extend_to_candidate(
                        session,
                        fp4,
                        e5_id,
                        *dst,
                        allow_protocol_repeats,
                    ) {
                        builder.push_multi(cand5);
                    }
                }
            }
        }
    }
}

fn materialize_base_path(
    session: &JointSessionState,
    src: u32,
    dst: u32,
    raw: &RawCandidate,
) -> FrozenBasePath {
    let edges = session.edges();
    let words = session.bigint_words();
    let len = raw.len as usize;

    let mut num = BigUint::from(1u32);
    let mut den = BigUint::from(1u32);
    let mut pools: Vec<u32> = Vec::with_capacity(len * 2);
    let mut protocol_mask = 0u8;
    let mut intermediate_tokens = [0u32; 4];
    let mut tokens = [0u32; 6];
    tokens[0] = src;

    for i in 0..len {
        let eid = raw.edges[i];
        let e = &edges[eid as usize];
        num *= e.rate_n.load(words);
        den *= e.rate_d.load(words);
        pools.push(e.pool);
        if session.has_extra_resources() {
            pools.extend_from_slice(session.extra_resources_of(eid as usize));
        }
        if e.is_protocol {
            protocol_mask |= 1u8 << i;
        }
        if i + 1 < len {
            intermediate_tokens[i] = e.to;
            tokens[i + 1] = e.to;
        }
    }
    tokens[len] = dst;
    pools.sort_unstable();
    pools.dedup();

    let ratio_f64 = if !raw.exact_only && raw.ratio_f64.is_finite() && raw.ratio_f64 > 0.0 {
        raw.ratio_f64
    } else {
        fast_positive_ratio_float(&num, &den)
    };
    let exact_only = !ratio_f64.is_finite() || ratio_f64 <= 0.0;

    FrozenBasePath {
        edge_indices: raw.edges,
        len: raw.len,
        intermediate_tokens,
        inter_len: raw.len - 1,
        tokens,
        tokens_len: raw.len + 1,
        pools,
        protocol_mask,
        has_internal_token_repeat: raw.has_internal_token_repeat,
        num,
        den,
        ratio_f64: if exact_only { f64::NAN } else { ratio_f64 },
        exact_only,
    }
}

#[inline]
fn cmp_base_path_desc(a: &FrozenBasePath, b: &FrozenBasePath) -> Ordering {
    if !a.exact_only && !b.exact_only {
        let diff = a.ratio_f64 - b.ratio_f64;
        let tol = (a.ratio_f64 + b.ratio_f64) * 1e-11;
        if diff > tol {
            return Ordering::Less;
        }
        if diff < -tol {
            return Ordering::Greater;
        }
    }
    let lhs = &a.num * &b.den;
    let rhs = &b.num * &a.den;
    rhs.cmp(&lhs)
        .then_with(|| a.len.cmp(&b.len))
        .then_with(|| a.edge_indices.cmp(&b.edge_indices))
}

fn finalize_bucket(
    session: &JointSessionState,
    src: u32,
    dst: u32,
    mut builder: BucketBuilder,
) -> Vec<FrozenBasePath> {
    if builder.multi.len() > BUCKET_RAW_COMPACT_KEEP {
        builder.compact_multi();
    }
    let mut seen_edge_tuples: FxHashSet<(u8, [u32; 5])> =
        FxHashSet::with_capacity_and_hasher(builder.direct.len() + builder.multi.len(), Default::default());
    let mut materialized: Vec<FrozenBasePath> =
        Vec::with_capacity(builder.direct.len() + builder.multi.len());

    for raw in builder.direct.iter().chain(builder.multi.iter()) {
        if !seen_edge_tuples.insert((raw.len, raw.edges)) {
            continue;
        }
        let path = materialize_base_path(session, src, dst, raw);
        if path.num.bits() == 0 || path.den.bits() == 0 {
            continue;
        }
        materialized.push(path);
    }

    if materialized.is_empty() {
        return Vec::new();
    }

    // Partition materialized paths into 4 base-hop buckets (`1`, `2`, `3`, `4..=5`) and select
    // round-robin up to `BUCKET_MAX_PATHS = 24` so higher-raw-spread 4..=5-hop base paths can
    // never evict 1/2/3-hop short base paths at closure build time, while unused seats roll over.
    let mut by_len: [std::collections::VecDeque<FrozenBasePath>; 4] =
        std::array::from_fn(|_| std::collections::VecDeque::new());
    materialized.sort_by(cmp_base_path_desc);
    for path in materialized {
        let lb = match path.len {
            0..=1 => 0,
            2 => 1,
            3 => 2,
            _ => 3,
        };
        by_len[lb].push_back(path);
    }

    let mut selected: Vec<FrozenBasePath> = Vec::with_capacity(BUCKET_MAX_PATHS);
    let mut pool_counts: FxHashMap<u32, usize> = FxHashMap::default();
    let mut seen_direct_primary_pool: FxHashSet<u32> = FxHashSet::default();

    while selected.len() < BUCKET_MAX_PATHS {
        let mut progressed = false;
        for queue in &mut by_len {
            while let Some(path) = queue.pop_front() {
                let primary_pool = path.primary_first_pool(session);
                let is_new_direct_pool =
                    path.len == 1 && !seen_direct_primary_pool.contains(&primary_pool);
                let within_cap = path.pools.iter().all(|p| {
                    pool_counts.get(p).copied().unwrap_or(0) < MAX_PATHS_PER_POOL_IN_BUCKET
                });
                if !within_cap && !is_new_direct_pool {
                    continue;
                }
                for &p in &path.pools {
                    *pool_counts.entry(p).or_insert(0) += 1;
                }
                if path.len == 1 {
                    seen_direct_primary_pool.insert(primary_pool);
                }
                selected.push(path);
                progressed = true;
                break;
            }
            if selected.len() >= BUCKET_MAX_PATHS {
                break;
            }
        }
        if !progressed {
            break;
        }
    }

    // Re-sort final selected bucket paths descending by exact ratio so downstream joins keep monotonic order.
    selected.sort_by(cmp_base_path_desc);
    selected
}

struct OverlayEdge {
    idx: u32,
    from: u32,
    to: u32,
    role: u8,
    is_protocol: bool,
    pools: Vec<u32>,
    num: BigUint,
    den: BigUint,
    has_val: bool,
    val_num: BigUint,
    val_den: BigUint,
    val_float: f64,
    val_exact_only: bool,
    quote_float: f64,
    quote_exact_only: bool,
}

/// Ordered token-pair `(from, to)` group of active overlay edges sorted descending by exact rate
/// (`quote_exact_only` first) for O(1) group-level and edge-level score early-stop.
struct OverlayPairGroup {
    from: u32,
    to: u32,
    edges: Vec<usize>,
    top_quote_float: f64,
    top_exact_only: bool,
    any_role_mask: u8,
    any_is_protocol: bool,
}

#[inline]
fn pools_conflict(a: &[u32], b: &[u32]) -> bool {
    for &x in a {
        if b.contains(&x) {
            return true;
        }
    }
    false
}

#[inline]
fn cmp_overlay_edge_desc(active: &[OverlayEdge], a_pos: usize, b_pos: usize) -> Ordering {
    let ea = &active[a_pos];
    let eb = &active[b_pos];
    match (ea.quote_exact_only, eb.quote_exact_only) {
        (true, false) => return Ordering::Less,
        (false, true) => return Ordering::Greater,
        (false, false) => {
            let diff = ea.quote_float - eb.quote_float;
            let tol = (ea.quote_float + eb.quote_float) * 1e-11;
            if diff > tol {
                return Ordering::Less;
            }
            if diff < -tol {
                return Ordering::Greater;
            }
        }
        (true, true) => {}
    }
    let lhs = &ea.num * &eb.den;
    let rhs = &eb.num * &ea.den;
    rhs.cmp(&lhs).then_with(|| ea.idx.cmp(&eb.idx))
}

#[inline]
fn is_better_cycle_exact(
    a_path: &[usize],
    a_num: &BigUint,
    a_den: &BigUint,
    b_path: &[usize],
    b_num: &BigUint,
    b_den: &BigUint,
) -> bool {
    let lhs = a_num * b_den;
    let rhs = b_num * a_den;
    match lhs.cmp(&rhs) {
        Ordering::Greater => true,
        Ordering::Less => false,
        Ordering::Equal => (a_path.len(), a_path) < (b_path.len(), b_path),
    }
}

#[inline]
fn cmp_cycle_desc_exact(
    a: &(Vec<usize>, BigUint, BigUint, f64, bool),
    b: &(Vec<usize>, BigUint, BigUint, f64, bool),
) -> Ordering {
    if !a.4 && !b.4 && a.3.is_finite() && b.3.is_finite() {
        let diff = a.3 - b.3;
        let tol = (a.3 + b.3) * 1e-11;
        if diff > tol {
            return Ordering::Less;
        }
        if diff < -tol {
            return Ordering::Greater;
        }
    }
    let lhs = &a.1 * &b.2;
    let rhs = &b.1 * &a.2;
    rhs.cmp(&lhs)
        .then_with(|| a.0.len().cmp(&b.0.len()))
        .then_with(|| a.0.cmp(&b.0))
}

fn is_protocol_repeat_eligible_closure(session: &JointSessionState, rotated: &[usize]) -> bool {
    let k = rotated.len();
    if k == 0 {
        return false;
    }
    let edges = session.edges();
    let mut has_repeat = false;
    for i in 0..k {
        let ti = edges[rotated[i]].from;
        let mut count = 1u32;
        for j in (i + 1)..k {
            if edges[rotated[j]].from == ti {
                count += 1;
                has_repeat = true;
                if count > 2 {
                    return false;
                }
            }
        }
    }
    if !has_repeat {
        return true;
    }
    for i in 1..k {
        let ti = edges[rotated[i]].from;
        let mut seen_before = false;
        for j in 0..i {
            if edges[rotated[j]].from == ti {
                seen_before = true;
                break;
            }
        }
        if seen_before {
            let entering_id = rotated[i - 1];
            let entering = &edges[entering_id];
            if !entering.is_protocol {
                return false;
            }
            for &prev_id in &rotated[0..(i - 1)] {
                if edges_conflict(session, prev_id as u32, entering_id as u32) {
                    return false;
                }
            }
        }
    }
    true
}

const HOP_BUCKET_COUNT: usize = 4;

#[inline]
fn hop_bucket_index(hops: usize) -> usize {
    match hops {
        0..=2 => 0, // 2-hop
        3 => 1,     // 3-hop
        4 => 2,     // 4-hop
        _ => 3,     // 5..=6-hop
    }
}

/// Shared read-only context passed to every single-threaded or parallel Mode A/B/C worker.
struct ClosureQueryCtx<'a> {
    session: &'a JointSessionState,
    table: &'a FrozenClosureTable,
    active_overlays: &'a [OverlayEdge],
    pair_groups: &'a [OverlayPairGroup],
    group_by_pair: &'a FxHashMap<(u32, u32), usize>,
    out_groups_by_token: &'a FxHashMap<u32, Vec<usize>>,
    stale_or_disabled_base_edges: &'a FxHashSet<u32>,
    overlay_by_idx: &'a FxHashMap<u32, usize>,
    victim_tokens: &'a FxHashSet<u32>,
    funding_set: &'a FxHashSet<u32>,
    funding_empty: bool,
    max_hops: usize,
    threshold: &'a BigUint,
    spread_reject_f64: f64,
    spread_accept_f64: f64,
    float_threshold: f64,
    float_break_threshold: f64,
    prefix_pruning_enabled: bool,
    prefix_floor: &'a BigUint,
    prefix_floor_f64: f64,
    allow_repeated_pools: bool,
    allow_repeated_tokens: bool,
    allow_protocol_repeats: bool,
    effective_required_mask: u8,
    max_results_cap: Option<usize>,
    deadline_at_ms: f64,
    deadline_hit_flag: &'a AtomicBool,
    /// Shared monotonically-increasing per-hop-bucket top-K `f64` floor ratios (`f64::to_bits`)
    /// so all parallel workers immediately inherit tighter score early-stop cutoffs without
    /// breaking exactness or determinism (A13/A14).
    shared_floors: &'a [AtomicU64; HOP_BUCKET_COUNT],
}

impl<'a> ClosureQueryCtx<'a> {
    #[inline]
    fn shared_floor(&self, bucket_idx: usize) -> f64 {
        f64::from_bits(self.shared_floors[bucket_idx].load(AtomicOrdering::Relaxed))
    }

    #[inline]
    fn raise_shared_floor(&self, bucket_idx: usize, val: f64) {
        if !val.is_finite() || val <= 0.0 {
            return;
        }
        let slot = &self.shared_floors[bucket_idx];
        let new_bits = val.to_bits();
        let mut cur_bits = slot.load(AtomicOrdering::Relaxed);
        while f64::from_bits(cur_bits) < val {
            match slot.compare_exchange_weak(
                cur_bits,
                new_bits,
                AtomicOrdering::Relaxed,
                AtomicOrdering::Relaxed,
            ) {
                Ok(_) => break,
                Err(actual) => cur_bits = actual,
            }
        }
    }
}

type KeptCycleEntry = (Vec<usize>, BigUint, BigUint, f64, bool);

/// Per-worker lock-free collector supporting both capped top-K and uncapped exact emission.
/// Uses `f64` safety-margin prefilters to eliminate `BigUint` heap allocations on rejected and
/// dominated candidates, falling back to exact `BigUint` arithmetic on every critical or tied score (A13).
struct LocalClosureCollector<'a> {
    ctx: &'a ClosureQueryCtx<'a>,
    emitted_keys: FxHashSet<RouteKey>,
    best_by_pool_set: [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT],
    min_kept_ratio: [f64; HOP_BUCKET_COUNT],
    uncapped_emitted: Vec<(Vec<usize>, BigUint, BigUint)>,
    scratch_pool_key: Vec<u32>,
    scratch_rotated: Vec<usize>,
    expanded: u64,
    next_deadline_check: u64,
    joins: u64,
    closed: u64,
    local_deadline_hit: bool,
}

impl<'a> LocalClosureCollector<'a> {
    fn new(ctx: &'a ClosureQueryCtx<'a>) -> Self {
        Self {
            ctx,
            emitted_keys: FxHashSet::default(),
            best_by_pool_set: std::array::from_fn(|_| FxHashMap::default()),
            min_kept_ratio: [0.0; HOP_BUCKET_COUNT],
            uncapped_emitted: Vec::new(),
            scratch_pool_key: Vec::with_capacity(12),
            scratch_rotated: Vec::with_capacity(6),
            expanded: 0,
            next_deadline_check: 512,
            joins: 0,
            closed: 0,
            local_deadline_hit: false,
        }
    }

    #[inline]
    fn check_deadline(&mut self) -> bool {
        if self.local_deadline_hit {
            return true;
        }
        if self.ctx.deadline_hit_flag.load(AtomicOrdering::Relaxed) {
            self.local_deadline_hit = true;
            return true;
        }
        if self.expanded >= self.next_deadline_check {
            self.next_deadline_check = self.expanded + 512;
            if deadline_expired(self.ctx.deadline_at_ms) {
                self.ctx.deadline_hit_flag.store(true, AtomicOrdering::Relaxed);
                self.local_deadline_hit = true;
                return true;
            }
        }
        false
    }

    #[inline]
    fn min_kept_floor_for_hops(&self, hops: usize) -> f64 {
        if self.ctx.max_results_cap.is_some() {
            let bucket_idx = hop_bucket_index(hops);
            let floor = self.min_kept_ratio[bucket_idx].max(self.ctx.shared_floor(bucket_idx));
            if floor > 0.0 {
                return floor * 0.9999;
            }
        }
        0.0
    }

    #[inline]
    fn min_kept_floor_in_range(&self, min_hops: usize, max_hops: usize) -> f64 {
        if self.ctx.max_results_cap.is_none() || min_hops > max_hops {
            return 0.0;
        }
        let mut floor = self.min_kept_floor_for_hops(min_hops);
        if floor <= 0.0 {
            return 0.0;
        }
        for h in (min_hops + 1)..=max_hops {
            let f = self.min_kept_floor_for_hops(h);
            if f < floor {
                floor = f;
                if floor <= 0.0 {
                    return 0.0;
                }
            }
        }
        floor
    }

    /// Two-tier prefix-pruning check:
    /// 1. Stack-only `[f64; 6]` optimistic/pessimistic DP (0 heap allocations) with `±1e-7` safety margin.
    /// 2. Falls back to exact `BigUint` DP ONLY when a cycle lands inside the narrow `±1e-7` boundary
    ///    or carries an `exact_only` valuation edge (A13 exactness guaranteed).
    fn passes_prefix_pruning(&self, raw_edges: &[u32]) -> bool {
        if !self.ctx.prefix_pruning_enabled {
            return true;
        }
        let k = raw_edges.len();
        if k <= 2 || k > 6 {
            return true;
        }
        let edges = self.ctx.session.edges();
        let mut vf = [1.0_f64; 6];
        let mut is_active_victim = [false; 6];
        let mut all_f64_clean = true;

        for (i, &eid) in raw_edges.iter().enumerate() {
            if let Some(&ov_pos) = self.ctx.overlay_by_idx.get(&eid) {
                let ov = &self.ctx.active_overlays[ov_pos];
                is_active_victim[i] = (ov.role & 1) != 0;
                if ov.has_val {
                    if ov.val_exact_only || !ov.val_float.is_finite() || ov.val_float <= 0.0 {
                        all_f64_clean = false;
                    } else {
                        vf[i] = ov.val_float;
                    }
                }
            } else {
                let e = &edges[eid as usize];
                if e.has_value {
                    if e.val_exact_only || !e.val_float.is_finite() || e.val_float <= 0.0 {
                        all_f64_clean = false;
                    } else {
                        vf[i] = e.val_float;
                    }
                }
            }
        }

        if all_f64_clean {
            let run_f64_dp = |seed_bound: f64, floor_bound: f64| -> bool {
                let mut victim_seeds = [0usize; 6];
                let mut victim_len = 0usize;
                let mut any_seeds = [0usize; 6];
                let mut any_len = 0usize;
                for s in 0..k {
                    let s2 = (s + 1) % k;
                    if vf[s] * vf[s2] <= seed_bound {
                        continue;
                    }
                    any_seeds[any_len] = s;
                    any_len += 1;
                    let open_start = edges[raw_edges[s] as usize].from;
                    let open_end = edges[raw_edges[s2] as usize].to;
                    if is_active_victim[s]
                        || is_active_victim[s2]
                        || self.ctx.victim_tokens.contains(&open_start)
                        || self.ctx.victim_tokens.contains(&open_end)
                    {
                        victim_seeds[victim_len] = s;
                        victim_len += 1;
                    }
                }
                let (seeds, slen) = if victim_len > 0 {
                    (&victim_seeds, victim_len)
                } else {
                    (&any_seeds, any_len)
                };
                if slen == 0 {
                    return false;
                }
                let mut memo = [[0u8; 7]; 6];
                fn can_expand_f64(
                    start: usize,
                    len: usize,
                    k: usize,
                    vf: &[f64; 6],
                    floor_bound: f64,
                    memo: &mut [[u8; 7]; 6],
                ) -> bool {
                    if memo[start][len] != 0 {
                        return memo[start][len] == 2;
                    }
                    let mut prod = 1.0_f64;
                    for off in 0..len {
                        prod *= vf[(start + off) % k];
                    }
                    if !prod.is_finite() || prod < floor_bound {
                        memo[start][len] = 1;
                        return false;
                    }
                    if len == k {
                        memo[start][len] = 2;
                        return true;
                    }
                    let left_start = (start + k - 1) % k;
                    let ok = can_expand_f64(left_start, len + 1, k, vf, floor_bound, memo)
                        || can_expand_f64(start, len + 1, k, vf, floor_bound, memo);
                    memo[start][len] = if ok { 2 } else { 1 };
                    ok
                }
                for &s in &seeds[..slen] {
                    if can_expand_f64(s, 2, k, &vf, floor_bound, &mut memo) {
                        return true;
                    }
                }
                false
            };

            // Fast-REJECT: even with loose optimistic margins, unreachable -> guaranteed false!
            let opt_floor = self.ctx.prefix_floor_f64 * (1.0 - 1e-7);
            if !run_f64_dp(1.0 - 1e-9, opt_floor) {
                return false;
            }
            // Fast-ACCEPT: even with strict pessimistic margins, reachable -> guaranteed true!
            let pess_floor = self.ctx.prefix_floor_f64 * (1.0 + 1e-7);
            if run_f64_dp(1.0 + 1e-9, pess_floor) {
                return true;
            }
            // Inside critical ±1e-7 boundary -> fall through to exact BigUint DP!
        }

        self.passes_prefix_pruning_exact(raw_edges, &is_active_victim)
    }

    fn passes_prefix_pruning_exact(&self, raw_edges: &[u32], is_active_victim: &[bool; 6]) -> bool {
        let k = raw_edges.len();
        let edges = self.ctx.session.edges();
        let words = self.ctx.session.bigint_words();
        let one = BigUint::from(1u32);
        let mut vn: Vec<BigUint> = Vec::with_capacity(k);
        let mut vd: Vec<BigUint> = Vec::with_capacity(k);

        for &eid in raw_edges {
            if let Some(&ov_pos) = self.ctx.overlay_by_idx.get(&eid) {
                let ov = &self.ctx.active_overlays[ov_pos];
                if ov.has_val {
                    vn.push(ov.val_num.clone());
                    vd.push(ov.val_den.clone());
                } else {
                    vn.push(one.clone());
                    vd.push(one.clone());
                }
            } else {
                let e = &edges[eid as usize];
                if e.has_value {
                    vn.push(e.val_n.load(words));
                    vd.push(e.val_d.load(words));
                } else {
                    vn.push(one.clone());
                    vd.push(one.clone());
                }
            }
        }

        let mut victim_seeds: Vec<usize> = Vec::with_capacity(k);
        let mut any_pos_seeds: Vec<usize> = Vec::with_capacity(k);
        for s in 0..k {
            let s2 = (s + 1) % k;
            let seed_vn = &vn[s] * &vn[s2];
            let seed_vd = &vd[s] * &vd[s2];
            if seed_vn <= seed_vd {
                continue;
            }
            any_pos_seeds.push(s);
            let open_start = edges[raw_edges[s] as usize].from;
            let open_end = edges[raw_edges[s2] as usize].to;
            if is_active_victim[s]
                || is_active_victim[s2]
                || self.ctx.victim_tokens.contains(&open_start)
                || self.ctx.victim_tokens.contains(&open_end)
            {
                victim_seeds.push(s);
            }
        }
        let seeds = if !victim_seeds.is_empty() {
            &victim_seeds
        } else {
            &any_pos_seeds
        };
        if seeds.is_empty() {
            return false;
        }

        let mut memo = [[0u8; 7]; 6];
        fn can_expand(
            start: usize,
            len: usize,
            k: usize,
            vn: &[BigUint],
            vd: &[BigUint],
            prefix_floor: &BigUint,
            memo: &mut [[u8; 7]; 6],
        ) -> bool {
            if memo[start][len] != 0 {
                return memo[start][len] == 2;
            }
            let mut prod_n = BigUint::from(1u32);
            let mut prod_d = BigUint::from(1u32);
            for off in 0..len {
                let idx = (start + off) % k;
                prod_n *= &vn[idx];
                prod_d *= &vd[idx];
            }
            if &prod_n * 10_000u32 < &prod_d * prefix_floor {
                memo[start][len] = 1;
                return false;
            }
            if len == k {
                memo[start][len] = 2;
                return true;
            }
            let left_start = (start + k - 1) % k;
            let ok = can_expand(left_start, len + 1, k, vn, vd, prefix_floor, memo)
                || can_expand(start, len + 1, k, vn, vd, prefix_floor, memo);
            memo[start][len] = if ok { 2 } else { 1 };
            ok
        }

        for &s in seeds {
            if can_expand(s, 2, k, &vn, &vd, self.ctx.prefix_floor, &mut memo) {
                return true;
            }
        }
        false
    }

    /// Admit a candidate cycle using lazy `BigUint` materialization:
    /// 1. Fast `f64` spread reject/accept with `±1e-9` safety band -> exact `BigUint` on boundary.
    /// 2. Fast `f64` prefix pruning -> exact `BigUint` on boundary.
    /// 3. Token-repeat + funding rotation + `emitted_keys` + `f64` top-K domination filter BEFORE
    ///    calling `compute_exact()` so rejected/dominated cycles incur ZERO `BigUint` heap allocations!
    fn admit_cycle_lazy<FExact>(
        &mut self,
        raw_edges: &[u32],
        role_mask: u8,
        ratio_f64: f64,
        exact_only: bool,
        compute_exact: FExact,
    ) where
        FExact: FnOnce() -> (BigUint, BigUint),
    {
        if (role_mask & self.ctx.effective_required_mask) != self.ctx.effective_required_mask {
            return;
        }
        self.joins += 1;

        let k = raw_edges.len();
        if k < 2 {
            return;
        }

        let mut exact_pair: Option<(BigUint, BigUint)> = None;
        let mut compute_fn = Some(compute_exact);
        fn ensure_exact<'a, F: FnOnce() -> (BigUint, BigUint)>(
            slot: &'a mut Option<(BigUint, BigUint)>,
            f_opt: &mut Option<F>,
        ) -> &'a (BigUint, BigUint) {
            if slot.is_none() {
                let f = f_opt.take().expect("exact closure already consumed");
                *slot = Some(f());
            }
            slot.as_ref().unwrap()
        }

        let f64_valid = !exact_only && ratio_f64.is_finite() && ratio_f64 > 0.0;
        if f64_valid {
            if ratio_f64 < self.ctx.spread_reject_f64 {
                return;
            }
            if ratio_f64 <= self.ctx.spread_accept_f64 {
                // Inside critical ±1e-9 spread boundary -> exact BigUint comparison (A13)!
                let (n, d) = ensure_exact(&mut exact_pair, &mut compute_fn);
                if !above_spread(n, d, self.ctx.threshold) {
                    return;
                }
            }
        } else {
            let (n, d) = ensure_exact(&mut exact_pair, &mut compute_fn);
            if !above_spread(n, d, self.ctx.threshold) {
                return;
            }
        }

        if !self.passes_prefix_pruning(raw_edges) {
            return;
        }

        let edges = self.ctx.session.edges();
        let mut has_token_repeat = false;
        if !self.ctx.allow_repeated_tokens {
            'repeat_scan: for i in 0..k {
                let ti = edges[raw_edges[i] as usize].from;
                for j in (i + 1)..k {
                    if edges[raw_edges[j] as usize].from == ti {
                        has_token_repeat = true;
                        break 'repeat_scan;
                    }
                }
            }
            if has_token_repeat && !self.ctx.allow_protocol_repeats {
                return;
            }
        }

        // Collect all valid rotations onto the stack (`<= 6` starts).
        let mut valid_starts = [0usize; 6];
        let mut valid_starts_len = 0usize;
        if self.ctx.funding_empty {
            let mut best_start = 0usize;
            for s in 1..k {
                if raw_edges[s] < raw_edges[best_start] {
                    best_start = s;
                }
            }
            let try_starts = if has_token_repeat {
                0..k
            } else {
                best_start..(best_start + 1)
            };
            for offset_idx in try_starts {
                let start = if has_token_repeat {
                    (best_start + offset_idx) % k
                } else {
                    offset_idx
                };
                self.scratch_rotated.clear();
                for step in 0..k {
                    self.scratch_rotated
                        .push(raw_edges[(start + step) % k] as usize);
                }
                if has_token_repeat
                    && !is_protocol_repeat_eligible_closure(self.ctx.session, &self.scratch_rotated)
                {
                    continue;
                }
                valid_starts[valid_starts_len] = start;
                valid_starts_len += 1;
                if has_token_repeat {
                    break;
                }
            }
        } else {
            for start in 0..k {
                let start_tok = edges[raw_edges[start] as usize].from;
                if !self.ctx.funding_set.contains(&start_tok) {
                    continue;
                }
                self.scratch_rotated.clear();
                for step in 0..k {
                    self.scratch_rotated
                        .push(raw_edges[(start + step) % k] as usize);
                }
                if has_token_repeat
                    && !is_protocol_repeat_eligible_closure(self.ctx.session, &self.scratch_rotated)
                {
                    continue;
                }
                valid_starts[valid_starts_len] = start;
                valid_starts_len += 1;
            }
        }

        if valid_starts_len == 0 {
            return;
        }

        // Fast zero-alloc early drop before touching `emitted_keys` or `BigUint`!
        if self.ctx.max_results_cap.is_some() {
            let bucket_idx = hop_bucket_index(k);
            let active_floor =
                self.min_kept_ratio[bucket_idx].max(self.ctx.shared_floor(bucket_idx));
            if f64_valid && active_floor > 0.0 && ratio_f64 < active_floor * 0.9999 {
                return;
            }
        }

        for &start in &valid_starts[..valid_starts_len] {
            self.scratch_rotated.clear();
            for step in 0..k {
                self.scratch_rotated
                    .push(raw_edges[(start + step) % k] as usize);
            }
            let Some(cap) = self.ctx.max_results_cap else {
                let key = RouteKey::from_slice(&self.scratch_rotated);
                if !self.emitted_keys.insert(key) {
                    continue;
                }
                self.closed += 1;
                let (n, d) = ensure_exact(&mut exact_pair, &mut compute_fn);
                self.uncapped_emitted
                    .push((self.scratch_rotated.clone(), n.clone(), d.clone()));
                continue;
            };

            let bucket_idx = hop_bucket_index(k);
            let bucket_cap = cap.max(4);
            let active_floor =
                self.min_kept_ratio[bucket_idx].max(self.ctx.shared_floor(bucket_idx));
            if f64_valid && active_floor > 0.0 && ratio_f64 < active_floor * 0.9999 {
                continue;
            }

            let key = RouteKey::from_slice(&self.scratch_rotated);
            if !self.emitted_keys.insert(key) {
                continue;
            }
            self.closed += 1;

            self.scratch_pool_key.clear();
            for &idx in &self.scratch_rotated {
                self.scratch_pool_key.push(edges[idx].pool);
                if self.ctx.session.has_extra_resources() {
                    self.scratch_pool_key
                        .extend_from_slice(self.ctx.session.extra_resources_of(idx));
                }
            }
            self.scratch_pool_key.sort_unstable();
            self.scratch_pool_key.dedup();

            let bucket = &mut self.best_by_pool_set[bucket_idx];
            if let Some(prev) = bucket.get_mut(&self.scratch_pool_key) {
                // Fast f64 domination check: if strictly worse outside ±1e-9 slack, skip with 0 BigUint!
                if f64_valid && !prev.4 && ratio_f64 < prev.3 * (1.0 - 1e-9) {
                    continue;
                }
                let (n, d) = ensure_exact(&mut exact_pair, &mut compute_fn);
                if is_better_cycle_exact(&self.scratch_rotated, n, d, &prev.0, &prev.1, &prev.2) {
                    let r_f64 = if f64_valid {
                        ratio_f64
                    } else {
                        fast_positive_ratio_float(n, d)
                    };
                    let r_ex = !r_f64.is_finite() || r_f64 <= 0.0;
                    *prev = (
                        self.scratch_rotated.clone(),
                        n.clone(),
                        d.clone(),
                        if r_ex { f64::NAN } else { r_f64 },
                        r_ex,
                    );
                }
            } else {
                let (n, d) = ensure_exact(&mut exact_pair, &mut compute_fn);
                let r_f64 = if f64_valid {
                    ratio_f64
                } else {
                    fast_positive_ratio_float(n, d)
                };
                let r_ex = !r_f64.is_finite() || r_f64 <= 0.0;
                bucket.insert(
                    self.scratch_pool_key.clone(),
                    (
                        self.scratch_rotated.clone(),
                        n.clone(),
                        d.clone(),
                        if r_ex { f64::NAN } else { r_f64 },
                        r_ex,
                    ),
                );
                if bucket.len() == bucket_cap && self.min_kept_ratio[bucket_idx] == 0.0 {
                    let mut min_r = f64::INFINITY;
                    let mut any_ex = false;
                    for v in bucket.values() {
                        if v.4 || !v.3.is_finite() || v.3 <= 0.0 {
                            any_ex = true;
                            break;
                        }
                        if v.3 < min_r {
                            min_r = v.3;
                        }
                    }
                    if !any_ex && min_r.is_finite() && min_r > 0.0 {
                        self.min_kept_ratio[bucket_idx] = min_r;
                        self.ctx.raise_shared_floor(bucket_idx, min_r);
                    }
                } else if bucket.len() >= bucket_cap * 2 {
                    let mut entries: Vec<_> = bucket.drain().collect();
                    let nth = bucket_cap - 1;
                    entries.select_nth_unstable_by(nth, |a, b| cmp_cycle_desc_exact(&a.1, &b.1));
                    entries.truncate(bucket_cap);
                    let mut min_r = f64::INFINITY;
                    let mut any_ex = false;
                    for (_, v) in &entries {
                        if v.4 || !v.3.is_finite() || v.3 <= 0.0 {
                            any_ex = true;
                            break;
                        }
                        if v.3 < min_r {
                            min_r = v.3;
                        }
                    }
                    let new_floor = if !any_ex && min_r.is_finite() && min_r > 0.0 {
                        min_r
                    } else {
                        0.0
                    };
                    if new_floor > self.min_kept_ratio[bucket_idx] {
                        self.min_kept_ratio[bucket_idx] = new_floor;
                        self.ctx.raise_shared_floor(bucket_idx, new_floor);
                    }
                    for (pk, v) in entries {
                        bucket.insert(pk, v);
                    }
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Mode A: 1 Overlay Pair Group `(u -> v)` + Frozen Base Bucket `(v -> u)`
    // -------------------------------------------------------------------------
    fn run_mode_a_group(&mut self, g_idx: usize) {
        let ctx = self.ctx;
        let g = &ctx.pair_groups[g_idx];
        if (g.any_role_mask & ctx.effective_required_mask) != ctx.effective_required_mask {
            return;
        }
        let Some(bucket) = ctx.table.bucket(g.to, g.from) else {
            return;
        };
        if bucket.is_empty() {
            return;
        }
        let a_break = ctx
            .float_break_threshold
            .max(self.min_kept_floor_in_range(2, ctx.max_hops) * FLOAT_EARLY_BREAK_MARGIN);
        let b0_exact = bucket[0].exact_only;
        let b0_ratio = bucket[0].ratio_f64;
        if !g.top_exact_only && !b0_exact {
            let upper = g.top_quote_float * b0_ratio;
            if upper.is_finite() && upper > 0.0 && upper < a_break {
                return;
            }
        }

        for &e_pos in &g.edges {
            if self.check_deadline() {
                return;
            }
            let e = &ctx.active_overlays[e_pos];
            if !e.quote_exact_only && !b0_exact {
                let upper = e.quote_float * b0_ratio;
                if upper.is_finite() && upper > 0.0 && upper < a_break {
                    // `g.edges` is sorted descending by rate (`quote_exact_only` first).
                    break;
                }
            }
            if (e.role & ctx.effective_required_mask) != ctx.effective_required_mask {
                continue;
            }
            let cur_a_break = ctx
                .float_break_threshold
                .max(self.min_kept_floor_in_range(2, ctx.max_hops) * FLOAT_EARLY_BREAK_MARGIN);
            for p in bucket {
                self.expanded += 1;
                if self.check_deadline() {
                    return;
                }
                let total_hops = 1 + (p.len as usize);
                if total_hops > ctx.max_hops {
                    continue;
                }
                let prod = e.quote_float * p.ratio_f64;
                let exact_only =
                    e.quote_exact_only || p.exact_only || !prod.is_finite() || prod <= 0.0;
                if !exact_only {
                    if prod < cur_a_break {
                        break;
                    }
                    let a_floor = ctx.float_threshold.max(
                        self.min_kept_floor_for_hops(total_hops) * FLOAT_SPREAD_SLACK,
                    );
                    if prod < a_floor {
                        continue;
                    }
                }
                if !ctx.allow_repeated_tokens
                    && !ctx.allow_protocol_repeats
                    && p.has_internal_token_repeat
                {
                    continue;
                }
                if p.uses_any_edge(ctx.stale_or_disabled_base_edges) {
                    continue;
                }
                if !ctx.allow_repeated_pools && pools_conflict(&e.pools, &p.pools) {
                    continue;
                }
                if !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats {
                    let mut token_hit = false;
                    for i in 0..(p.inter_len as usize) {
                        let mid = p.intermediate_tokens[i];
                        if mid == e.from || mid == e.to {
                            token_hit = true;
                            break;
                        }
                    }
                    if token_hit {
                        continue;
                    }
                }
                if !ctx.funding_empty && !p.touches_any_token(ctx.funding_set) {
                    continue;
                }
                let mut cycle = [0u32; 6];
                cycle[0] = e.idx;
                for i in 0..(p.len as usize) {
                    cycle[1 + i] = p.edge_indices[i];
                }
                self.admit_cycle_lazy(&cycle[..total_hops], e.role, prod, exact_only, || {
                    (&e.num * &p.num, &e.den * &p.den)
                });
            }
        }
    }

    // -------------------------------------------------------------------------
    // Mode B: Pair-Group Row `g1` joined against every `g2 >= g1` (B1, B2a, B2b, B3)
    // -------------------------------------------------------------------------
    fn run_mode_b_row(&mut self, g1_idx: usize) {
        let ctx = self.ctx;
        let g1 = &ctx.pair_groups[g1_idx];
        let groups_len = ctx.pair_groups.len();

        for g2_idx in g1_idx..groups_len {
            if self.check_deadline() {
                return;
            }
            let g2 = &ctx.pair_groups[g2_idx];
            if ((g1.any_role_mask | g2.any_role_mask) & ctx.effective_required_mask)
                != ctx.effective_required_mask
            {
                continue;
            }

            if g1.to == g2.from && g2.to == g1.from {
                // B1: Direct 2-hop pure overlay cycle `[e1, e2]`.
                if !ctx.funding_empty
                    && !ctx.funding_set.contains(&g1.from)
                    && !ctx.funding_set.contains(&g1.to)
                {
                    continue;
                }
                let b1_break = ctx
                    .float_break_threshold
                    .max(self.min_kept_floor_for_hops(2) * FLOAT_EARLY_BREAK_MARGIN);
                if !g1.top_exact_only && !g2.top_exact_only {
                    let upper = g1.top_quote_float * g2.top_quote_float;
                    if upper.is_finite() && upper > 0.0 && upper < b1_break {
                        continue;
                    }
                }
                for &p1 in &g1.edges {
                    let e1 = &ctx.active_overlays[p1];
                    if !e1.quote_exact_only && !g2.top_exact_only {
                        let upper = e1.quote_float * g2.top_quote_float;
                        if upper.is_finite() && upper > 0.0 && upper < b1_break {
                            break;
                        }
                    }
                    for &p2 in &g2.edges {
                        self.expanded += 1;
                        if self.check_deadline() {
                            return;
                        }
                        let e2 = &ctx.active_overlays[p2];
                        let prod = e1.quote_float * e2.quote_float;
                        let exact_only = e1.quote_exact_only
                            || e2.quote_exact_only
                            || !prod.is_finite()
                            || prod <= 0.0;
                        if !exact_only {
                            if prod < b1_break {
                                break;
                            }
                            let b1_floor = ctx.float_threshold.max(
                                self.min_kept_floor_for_hops(2) * FLOAT_SPREAD_SLACK,
                            );
                            if prod < b1_floor {
                                continue;
                            }
                        }
                        let pair_role = e1.role | e2.role;
                        if (pair_role & ctx.effective_required_mask) != ctx.effective_required_mask
                        {
                            continue;
                        }
                        if !ctx.allow_repeated_pools && pools_conflict(&e1.pools, &e2.pools) {
                            continue;
                        }
                        self.admit_cycle_lazy(&[e1.idx, e2.idx], pair_role, prod, exact_only, || {
                            (&e1.num * &e2.num, &e1.den * &e2.den)
                        });
                    }
                }
            } else if (g1.to == g2.from && g2.to != g1.from)
                || (g2.to == g1.from && g1.to != g2.from)
            {
                // B2a / B2b: Chained `first -> second -> P` (`P: second.to -> first.from`).
                if ctx.max_hops < 3 {
                    continue;
                }
                let (first_g, second_g) = if g1.to == g2.from { (g1, g2) } else { (g2, g1) };
                let Some(bucket) = ctx.table.bucket(second_g.to, first_g.from) else {
                    continue;
                };
                if bucket.is_empty() {
                    continue;
                }
                let b2_break = ctx.float_break_threshold.max(
                    self.min_kept_floor_in_range(3, ctx.max_hops) * FLOAT_EARLY_BREAK_MARGIN,
                );
                let b0_exact = bucket[0].exact_only;
                let b0_ratio = bucket[0].ratio_f64;
                if !first_g.top_exact_only && !second_g.top_exact_only && !b0_exact {
                    let upper = first_g.top_quote_float * second_g.top_quote_float * b0_ratio;
                    if upper.is_finite() && upper > 0.0 && upper < b2_break {
                        continue;
                    }
                }
                let shared_mid = first_g.to;
                let mid_funded = !ctx.funding_empty && ctx.funding_set.contains(&shared_mid);
                for &p1 in &first_g.edges {
                    let e1 = &ctx.active_overlays[p1];
                    if !e1.quote_exact_only && !second_g.top_exact_only && !b0_exact {
                        let upper = e1.quote_float * second_g.top_quote_float * b0_ratio;
                        if upper.is_finite() && upper > 0.0 && upper < b2_break {
                            break;
                        }
                    }
                    for &p2 in &second_g.edges {
                        let e2 = &ctx.active_overlays[p2];
                        let pair_f = e1.quote_float * e2.quote_float;
                        let pair_exact_only = e1.quote_exact_only
                            || e2.quote_exact_only
                            || !pair_f.is_finite()
                            || pair_f <= 0.0;
                        if !pair_exact_only && !b0_exact {
                            let upper = pair_f * b0_ratio;
                            if upper.is_finite() && upper > 0.0 && upper < b2_break {
                                break;
                            }
                        }
                        let pair_role = e1.role | e2.role;
                        if (pair_role & ctx.effective_required_mask) != ctx.effective_required_mask
                        {
                            continue;
                        }
                        if !ctx.allow_repeated_pools && pools_conflict(&e1.pools, &e2.pools) {
                            continue;
                        }
                        let mut pair_exact: Option<(BigUint, BigUint)> = None;
                        let cur_b2_break = ctx.float_break_threshold.max(
                            self.min_kept_floor_in_range(3, ctx.max_hops)
                                * FLOAT_EARLY_BREAK_MARGIN,
                        );
                        for p in bucket {
                            self.expanded += 1;
                            if self.check_deadline() {
                                return;
                            }
                            let total_hops = 2 + (p.len as usize);
                            if total_hops > ctx.max_hops {
                                continue;
                            }
                            let prod = pair_f * p.ratio_f64;
                            let exact_only = pair_exact_only
                                || p.exact_only
                                || !prod.is_finite()
                                || prod <= 0.0;
                            if !exact_only {
                                if prod < cur_b2_break {
                                    break;
                                }
                                let b2_floor = ctx.float_threshold.max(
                                    self.min_kept_floor_for_hops(total_hops) * FLOAT_SPREAD_SLACK,
                                );
                                if prod < b2_floor {
                                    continue;
                                }
                            }
                            let b2_no_proto = !ctx.allow_protocol_repeats
                                || (!e1.is_protocol && !e2.is_protocol && p.protocol_mask == 0);
                            if !ctx.allow_repeated_tokens
                                && b2_no_proto
                                && p.has_internal_token_repeat
                            {
                                continue;
                            }
                            if p.uses_any_edge(ctx.stale_or_disabled_base_edges) {
                                continue;
                            }
                            if !ctx.allow_repeated_pools
                                && (pools_conflict(&e1.pools, &p.pools)
                                    || pools_conflict(&e2.pools, &p.pools))
                            {
                                continue;
                            }
                            if !ctx.allow_repeated_tokens && b2_no_proto {
                                let mut token_hit = false;
                                for k in 0..(p.inter_len as usize) {
                                    let tok = p.intermediate_tokens[k];
                                    if tok == e1.from || tok == shared_mid || tok == e2.to {
                                        token_hit = true;
                                        break;
                                    }
                                }
                                if token_hit {
                                    continue;
                                }
                            }
                            if !ctx.funding_empty
                                && !mid_funded
                                && !p.touches_any_token(ctx.funding_set)
                            {
                                continue;
                            }
                            let mut cycle = [0u32; 6];
                            cycle[0] = e1.idx;
                            cycle[1] = e2.idx;
                            for k in 0..(p.len as usize) {
                                cycle[2 + k] = p.edge_indices[k];
                            }
                            self.admit_cycle_lazy(
                                &cycle[..total_hops],
                                pair_role,
                                prod,
                                exact_only,
                                || {
                                    let (pn, pd) = pair_exact.get_or_insert_with(|| {
                                        (&e1.num * &e2.num, &e1.den * &e2.den)
                                    });
                                    (&*pn * &p.num, &*pd * &p.den)
                                },
                            );
                        }
                    }
                }
            } else if ctx.max_hops >= 4 {
                // B3: Bridged `e1(u1->v1) -> p1(v1->u2) -> e2(u2->v2) -> p2(v2->u1)`.
                let pair_endpoint_repeat = g1.from == g2.from || g1.to == g2.to;
                if !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats && pair_endpoint_repeat
                {
                    continue;
                }
                let (Some(b1), Some(b2)) = (
                    ctx.table.bucket(g1.to, g2.from),
                    ctx.table.bucket(g2.to, g1.from),
                ) else {
                    continue;
                };
                if b1.is_empty() || b2.is_empty() {
                    continue;
                }
                if !ctx.allow_repeated_tokens
                    && pair_endpoint_repeat
                    && !g1.any_is_protocol
                    && !g2.any_is_protocol
                    && !b1.iter().any(|p| p.protocol_mask != 0)
                    && !b2.iter().any(|p| p.protocol_mask != 0)
                {
                    continue;
                }
                let b3_break = ctx.float_break_threshold.max(
                    self.min_kept_floor_in_range(4, ctx.max_hops) * FLOAT_EARLY_BREAK_MARGIN,
                );
                let b1_top_ex = b1[0].exact_only;
                let b1_top_r = b1[0].ratio_f64;
                let b2_top_ex = b2[0].exact_only;
                let b2_top_r = b2[0].ratio_f64;
                let bridges_top_ex = b1_top_ex || b2_top_ex;
                let bridges_top_r = b1_top_r * b2_top_r;
                if !g1.top_exact_only && !g2.top_exact_only && !bridges_top_ex {
                    let upper = g1.top_quote_float * g2.top_quote_float * bridges_top_r;
                    if upper.is_finite() && upper > 0.0 && upper < b3_break {
                        continue;
                    }
                }
                let max_bridge_len = ctx.max_hops - 3;
                let endpoints_funded = ctx.funding_empty
                    || ctx.funding_set.contains(&g1.from)
                    || ctx.funding_set.contains(&g1.to)
                    || ctx.funding_set.contains(&g2.from)
                    || ctx.funding_set.contains(&g2.to);

                for (pos1_i, &p1_pos) in g1.edges.iter().enumerate() {
                    let e1 = &ctx.active_overlays[p1_pos];
                    if !e1.quote_exact_only && !g2.top_exact_only && !bridges_top_ex {
                        let upper = e1.quote_float * g2.top_quote_float * bridges_top_r;
                        if upper.is_finite() && upper > 0.0 && upper < b3_break {
                            break;
                        }
                    }
                    let start_j = if g1_idx == g2_idx { pos1_i + 1 } else { 0 };
                    for &p2_pos in &g2.edges[start_j..] {
                        if self.check_deadline() {
                            return;
                        }
                        let e2 = &ctx.active_overlays[p2_pos];
                        let pair_f = e1.quote_float * e2.quote_float;
                        let pair_exact_only = e1.quote_exact_only
                            || e2.quote_exact_only
                            || !pair_f.is_finite()
                            || pair_f <= 0.0;
                        let cur_b3_break = ctx.float_break_threshold.max(
                            self.min_kept_floor_in_range(4, ctx.max_hops)
                                * FLOAT_EARLY_BREAK_MARGIN,
                        );
                        if !pair_exact_only && !bridges_top_ex {
                            let upper = pair_f * bridges_top_r;
                            if upper.is_finite() && upper > 0.0 && upper < cur_b3_break {
                                break;
                            }
                        }
                        let pair_role = e1.role | e2.role;
                        if (pair_role & ctx.effective_required_mask) != ctx.effective_required_mask
                        {
                            continue;
                        }
                        if !ctx.allow_repeated_pools && pools_conflict(&e1.pools, &e2.pools) {
                            continue;
                        }

                        let valid_bridge = |p: &FrozenBasePath| -> bool {
                            if (p.len as usize) > max_bridge_len
                                || p.uses_any_edge(ctx.stale_or_disabled_base_edges)
                            {
                                return false;
                            }
                            if !ctx.allow_repeated_tokens
                                && !ctx.allow_protocol_repeats
                                && p.has_internal_token_repeat
                            {
                                return false;
                            }
                            if !ctx.allow_repeated_pools
                                && (pools_conflict(&e1.pools, &p.pools)
                                    || pools_conflict(&e2.pools, &p.pools))
                            {
                                return false;
                            }
                            if !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats {
                                for k in 0..(p.inter_len as usize) {
                                    let tok = p.intermediate_tokens[k];
                                    if tok == e1.from
                                        || tok == e1.to
                                        || tok == e2.from
                                        || tok == e2.to
                                    {
                                        return false;
                                    }
                                }
                            }
                            true
                        };

                        let mut top_p1: [Option<&FrozenBasePath>; BRIDGED_PATH_TOP_K] =
                            [None; BRIDGED_PATH_TOP_K];
                        let mut top_p1_len = 0usize;
                        for p in b1 {
                            if !pair_exact_only && !p.exact_only && !b2_top_ex {
                                let upper = pair_f * p.ratio_f64 * b2_top_r;
                                if upper.is_finite() && upper > 0.0 && upper < cur_b3_break {
                                    break;
                                }
                            }
                            if !valid_bridge(p) {
                                continue;
                            }
                            top_p1[top_p1_len] = Some(p);
                            top_p1_len += 1;
                            if top_p1_len >= BRIDGED_PATH_TOP_K {
                                break;
                            }
                        }
                        if top_p1_len == 0 {
                            continue;
                        }
                        let first_p1 = top_p1[0].unwrap();

                        let mut top_p2: [Option<&FrozenBasePath>; BRIDGED_PATH_TOP_K] =
                            [None; BRIDGED_PATH_TOP_K];
                        let mut top_p2_len = 0usize;
                        for p in b2 {
                            if !pair_exact_only && !first_p1.exact_only && !p.exact_only {
                                let upper = pair_f * first_p1.ratio_f64 * p.ratio_f64;
                                if upper.is_finite() && upper > 0.0 && upper < cur_b3_break {
                                    break;
                                }
                            }
                            if !valid_bridge(p) {
                                continue;
                            }
                            top_p2[top_p2_len] = Some(p);
                            top_p2_len += 1;
                            if top_p2_len >= BRIDGED_PATH_TOP_K {
                                break;
                            }
                        }
                        if top_p2_len == 0 {
                            continue;
                        }
                        let first_p2 = top_p2[0].unwrap();
                        let mut pair_exact: Option<(BigUint, BigUint)> = None;

                        for a_idx in 0..top_p1_len {
                            let p1 = top_p1[a_idx].unwrap();
                            if !pair_exact_only && !p1.exact_only && !first_p2.exact_only {
                                let upper = pair_f * p1.ratio_f64 * first_p2.ratio_f64;
                                if upper.is_finite() && upper > 0.0 && upper < cur_b3_break {
                                    break;
                                }
                            }
                            let l1 = p1.len as usize;
                            for b_idx in 0..top_p2_len {
                                let p2 = top_p2[b_idx].unwrap();
                                let l2 = p2.len as usize;
                                let total_hops = 2 + l1 + l2;
                                if total_hops > ctx.max_hops {
                                    continue;
                                }
                                self.expanded += 1;
                                if self.check_deadline() {
                                    return;
                                }
                                let prod = pair_f * p1.ratio_f64 * p2.ratio_f64;
                                let exact_only = pair_exact_only
                                    || p1.exact_only
                                    || p2.exact_only
                                    || !prod.is_finite()
                                    || prod <= 0.0;
                                if !exact_only {
                                    if prod < cur_b3_break {
                                        break;
                                    }
                                    let b3_floor = ctx.float_threshold.max(
                                        self.min_kept_floor_for_hops(total_hops)
                                            * FLOAT_SPREAD_SLACK,
                                    );
                                    if prod < b3_floor {
                                        continue;
                                    }
                                }
                                if !endpoints_funded
                                    && !p1.touches_any_token(ctx.funding_set)
                                    && !p2.touches_any_token(ctx.funding_set)
                                {
                                    continue;
                                }
                                if !ctx.allow_repeated_pools && pools_conflict(&p1.pools, &p2.pools)
                                {
                                    continue;
                                }
                                let b3_no_proto = !ctx.allow_protocol_repeats
                                    || (!e1.is_protocol
                                        && !e2.is_protocol
                                        && p1.protocol_mask == 0
                                        && p2.protocol_mask == 0);
                                if !ctx.allow_repeated_tokens && b3_no_proto {
                                    if pair_endpoint_repeat
                                        || p1.has_internal_token_repeat
                                        || p2.has_internal_token_repeat
                                    {
                                        continue;
                                    }
                                    let mut inter_hit = false;
                                    for k1 in 0..(p1.inter_len as usize) {
                                        let t1 = p1.intermediate_tokens[k1];
                                        if t1 == e1.from
                                            || t1 == e1.to
                                            || t1 == e2.from
                                            || t1 == e2.to
                                        {
                                            inter_hit = true;
                                            break;
                                        }
                                        for k2 in 0..(p2.inter_len as usize) {
                                            if t1 == p2.intermediate_tokens[k2] {
                                                inter_hit = true;
                                                break;
                                            }
                                        }
                                        if inter_hit {
                                            break;
                                        }
                                    }
                                    if !inter_hit {
                                        for k2 in 0..(p2.inter_len as usize) {
                                            let t2 = p2.intermediate_tokens[k2];
                                            if t2 == e1.from
                                                || t2 == e1.to
                                                || t2 == e2.from
                                                || t2 == e2.to
                                            {
                                                inter_hit = true;
                                                break;
                                            }
                                        }
                                    }
                                    if inter_hit {
                                        continue;
                                    }
                                }
                                let mut cycle = [0u32; 6];
                                cycle[0] = e1.idx;
                                for k in 0..l1 {
                                    cycle[1 + k] = p1.edge_indices[k];
                                }
                                cycle[1 + l1] = e2.idx;
                                for k in 0..l2 {
                                    cycle[2 + l1 + k] = p2.edge_indices[k];
                                }
                                self.admit_cycle_lazy(
                                    &cycle[..total_hops],
                                    pair_role,
                                    prod,
                                    exact_only,
                                    || {
                                        let (pn, pd) = pair_exact.get_or_insert_with(|| {
                                            (&e1.num * &e2.num, &e1.den * &e2.den)
                                        });
                                        (&*pn * &p1.num * &p2.num, &*pd * &p1.den * &p2.den)
                                    },
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Mode C: 3-Overlay & 4-Overlay Cycles rooted at Pair Group `g1` (C1, C2, C3)
    // -------------------------------------------------------------------------
    fn run_mode_c_group(&mut self, g1_idx: usize) {
        let ctx = self.ctx;
        if ctx.max_hops < 3 || ctx.active_overlays.len() < 3 {
            return;
        }
        let g1 = &ctx.pair_groups[g1_idx];
        let Some(step2_g_idxs) = ctx.out_groups_by_token.get(&g1.to) else {
            return;
        };

        for &g2_idx in step2_g_idxs {
            let g2 = &ctx.pair_groups[g2_idx];
            let u2 = g2.to;
            if u2 == g1.from && !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats {
                continue;
            }
            let Some(step3_g_idxs) = ctx.out_groups_by_token.get(&u2) else {
                continue;
            };
            let g12_top_ex = g1.top_exact_only || g2.top_exact_only;
            let g12_top_f = g1.top_quote_float * g2.top_quote_float;

            for &g3_idx in step3_g_idxs {
                if self.check_deadline() {
                    return;
                }
                let g3 = &ctx.pair_groups[g3_idx];
                let u3 = g3.to;

                if u3 == g1.from {
                    // C1: 3-hop pure overlay cycle `[e1, e2, e3]`.
                    if ((g1.any_role_mask | g2.any_role_mask | g3.any_role_mask)
                        & ctx.effective_required_mask)
                        != ctx.effective_required_mask
                    {
                        continue;
                    }
                    if !ctx.funding_empty
                        && !ctx.funding_set.contains(&g1.from)
                        && !ctx.funding_set.contains(&g1.to)
                        && !ctx.funding_set.contains(&u2)
                    {
                        continue;
                    }
                    let c1_break = ctx
                        .float_break_threshold
                        .max(self.min_kept_floor_for_hops(3) * FLOAT_EARLY_BREAK_MARGIN);
                    if !g12_top_ex && !g3.top_exact_only {
                        let upper = g12_top_f * g3.top_quote_float;
                        if upper.is_finite() && upper > 0.0 && upper < c1_break {
                            continue;
                        }
                    }
                    for &p1 in &g1.edges {
                        let e1 = &ctx.active_overlays[p1];
                        if !e1.quote_exact_only && !g2.top_exact_only && !g3.top_exact_only {
                            let upper = e1.quote_float * g2.top_quote_float * g3.top_quote_float;
                            if upper.is_finite() && upper > 0.0 && upper < c1_break {
                                break;
                            }
                        }
                        for &p2 in &g2.edges {
                            let e2 = &ctx.active_overlays[p2];
                            let f12 = e1.quote_float * e2.quote_float;
                            let exact12 = e1.quote_exact_only
                                || e2.quote_exact_only
                                || !f12.is_finite()
                                || f12 <= 0.0;
                            if !exact12 && !g3.top_exact_only {
                                let upper = f12 * g3.top_quote_float;
                                if upper.is_finite() && upper > 0.0 && upper < c1_break {
                                    break;
                                }
                            }
                            // Symmetry breaking: emit each pure 3-cycle once with `e1.idx` minimal.
                            if e1.idx >= e2.idx {
                                continue;
                            }
                            if !ctx.allow_repeated_pools && pools_conflict(&e1.pools, &e2.pools) {
                                continue;
                            }
                            let role12 = e1.role | e2.role;
                            let cur_c1_break = ctx.float_break_threshold.max(
                                self.min_kept_floor_for_hops(3) * FLOAT_EARLY_BREAK_MARGIN,
                            );
                            let cur_c1_floor = ctx.float_threshold.max(
                                self.min_kept_floor_for_hops(3) * FLOAT_SPREAD_SLACK,
                            );
                            for &p3 in &g3.edges {
                                let e3 = &ctx.active_overlays[p3];
                                let f123 = f12 * e3.quote_float;
                                let exact123 = exact12
                                    || e3.quote_exact_only
                                    || !f123.is_finite()
                                    || f123 <= 0.0;
                                if !exact123 && f123 < cur_c1_break {
                                    break;
                                }
                                if e3.idx <= e1.idx || e3.idx == e2.idx {
                                    continue;
                                }
                                if !ctx.allow_repeated_pools
                                    && (pools_conflict(&e1.pools, &e3.pools)
                                        || pools_conflict(&e2.pools, &e3.pools))
                                {
                                    continue;
                                }
                                self.expanded += 1;
                                if self.check_deadline() {
                                    return;
                                }
                                let role123 = role12 | e3.role;
                                if (role123 & ctx.effective_required_mask)
                                    != ctx.effective_required_mask
                                {
                                    continue;
                                }
                                if !exact123 && f123 < cur_c1_floor {
                                    continue;
                                }
                                self.admit_cycle_lazy(
                                    &[e1.idx, e2.idx, e3.idx],
                                    role123,
                                    f123,
                                    exact123,
                                    || {
                                        (
                                            &e1.num * &e2.num * &e3.num,
                                            &e1.den * &e2.den * &e3.den,
                                        )
                                    },
                                );
                            }
                        }
                    }
                    continue;
                }

                if ctx.max_hops < 4 {
                    continue;
                }
                if !ctx.allow_repeated_tokens
                    && !ctx.allow_protocol_repeats
                    && (u3 == g1.to || u3 == u2)
                {
                    continue;
                }
                let g4_opt = ctx
                    .group_by_pair
                    .get(&(u3, g1.from))
                    .map(|&idx| &ctx.pair_groups[idx]);
                let c3_bucket = ctx.table.bucket(u3, g1.from).filter(|b| !b.is_empty());
                if g4_opt.is_none() && c3_bucket.is_none() {
                    continue;
                }

                let mut close_exact_only = false;
                let mut best_close_f = 0.0_f64;
                if let Some(g4) = g4_opt {
                    if g4.top_exact_only {
                        close_exact_only = true;
                    } else if g4.top_quote_float > best_close_f {
                        best_close_f = g4.top_quote_float;
                    }
                }
                if let Some(bucket) = c3_bucket {
                    if bucket[0].exact_only {
                        close_exact_only = true;
                    } else if bucket[0].ratio_f64 > best_close_f {
                        best_close_f = bucket[0].ratio_f64;
                    }
                }

                let c4_break = ctx.float_break_threshold.max(
                    self.min_kept_floor_in_range(4, ctx.max_hops) * FLOAT_EARLY_BREAK_MARGIN,
                );
                if !g12_top_ex && !g3.top_exact_only && !close_exact_only && best_close_f > 0.0 {
                    let upper = g12_top_f * g3.top_quote_float * best_close_f;
                    if upper.is_finite() && upper > 0.0 && upper < c4_break {
                        continue;
                    }
                }

                let chain_funded = ctx.funding_empty
                    || ctx.funding_set.contains(&g1.from)
                    || ctx.funding_set.contains(&g1.to)
                    || ctx.funding_set.contains(&u2)
                    || ctx.funding_set.contains(&u3);

                for &p1 in &g1.edges {
                    let e1 = &ctx.active_overlays[p1];
                    if !e1.quote_exact_only
                        && !g2.top_exact_only
                        && !g3.top_exact_only
                        && !close_exact_only
                        && best_close_f > 0.0
                    {
                        let upper =
                            e1.quote_float * g2.top_quote_float * g3.top_quote_float * best_close_f;
                        if upper.is_finite() && upper > 0.0 && upper < c4_break {
                            break;
                        }
                    }
                    for &p2 in &g2.edges {
                        let e2 = &ctx.active_overlays[p2];
                        let f12 = e1.quote_float * e2.quote_float;
                        let exact12 = e1.quote_exact_only
                            || e2.quote_exact_only
                            || !f12.is_finite()
                            || f12 <= 0.0;
                        if !exact12 && !g3.top_exact_only && !close_exact_only && best_close_f > 0.0
                        {
                            let upper = f12 * g3.top_quote_float * best_close_f;
                            if upper.is_finite() && upper > 0.0 && upper < c4_break {
                                break;
                            }
                        }
                        if e2.idx == e1.idx {
                            continue;
                        }
                        if !ctx.allow_repeated_pools && pools_conflict(&e1.pools, &e2.pools) {
                            continue;
                        }
                        let role12 = e1.role | e2.role;

                        for &p3 in &g3.edges {
                            if self.check_deadline() {
                                return;
                            }
                            let e3 = &ctx.active_overlays[p3];
                            let f123 = f12 * e3.quote_float;
                            let exact123 = exact12
                                || e3.quote_exact_only
                                || !f123.is_finite()
                                || f123 <= 0.0;
                            let cur_c4_break = ctx.float_break_threshold.max(
                                self.min_kept_floor_in_range(4, ctx.max_hops)
                                    * FLOAT_EARLY_BREAK_MARGIN,
                            );
                            if !exact123 && !close_exact_only && best_close_f > 0.0 {
                                let max_prod = f123 * best_close_f;
                                if max_prod.is_finite() && max_prod > 0.0 && max_prod < cur_c4_break
                                {
                                    break;
                                }
                            }
                            if e3.idx == e1.idx || e3.idx == e2.idx {
                                continue;
                            }
                            if !ctx.allow_repeated_pools
                                && (pools_conflict(&e1.pools, &e3.pools)
                                    || pools_conflict(&e2.pools, &e3.pools))
                            {
                                continue;
                            }
                            let role123 = role12 | e3.role;
                            let mut exact_123_big: Option<(BigUint, BigUint)> = None;

                            // C2: 4-hop pure overlay cycle `[e1, e2, e3, e4]`.
                            if e1.idx < e2.idx && e1.idx < e3.idx && chain_funded {
                                if let Some(g4) = g4_opt {
                                    let c2_break = ctx.float_break_threshold.max(
                                        self.min_kept_floor_for_hops(4) * FLOAT_EARLY_BREAK_MARGIN,
                                    );
                                    let c2_floor = ctx.float_threshold.max(
                                        self.min_kept_floor_for_hops(4) * FLOAT_SPREAD_SLACK,
                                    );
                                    for &p4 in &g4.edges {
                                        let e4 = &ctx.active_overlays[p4];
                                        let prod = f123 * e4.quote_float;
                                        let exact1234 = exact123
                                            || e4.quote_exact_only
                                            || !prod.is_finite()
                                            || prod <= 0.0;
                                        if !exact1234 {
                                            if prod < c2_break {
                                                break;
                                            }
                                            if prod < c2_floor {
                                                continue;
                                            }
                                        }
                                        if e4.idx <= e1.idx || e4.idx == e2.idx || e4.idx == e3.idx
                                        {
                                            continue;
                                        }
                                        self.expanded += 1;
                                        if self.check_deadline() {
                                            return;
                                        }
                                        let role1234 = role123 | e4.role;
                                        if (role1234 & ctx.effective_required_mask)
                                            != ctx.effective_required_mask
                                        {
                                            continue;
                                        }
                                        if !ctx.allow_repeated_pools
                                            && (pools_conflict(&e1.pools, &e4.pools)
                                                || pools_conflict(&e2.pools, &e4.pools)
                                                || pools_conflict(&e3.pools, &e4.pools))
                                        {
                                            continue;
                                        }
                                        self.admit_cycle_lazy(
                                            &[e1.idx, e2.idx, e3.idx, e4.idx],
                                            role1234,
                                            prod,
                                            exact1234,
                                            || {
                                                let (n123, d123) =
                                                    exact_123_big.get_or_insert_with(|| {
                                                        (
                                                            &e1.num * &e2.num * &e3.num,
                                                            &e1.den * &e2.den * &e3.den,
                                                        )
                                                    });
                                                (&*n123 * &e4.num, &*d123 * &e4.den)
                                            },
                                        );
                                    }
                                }
                            }

                            // C3: 3-overlay + base close `[e1, e2, e3, ...p]`.
                            if (role123 & ctx.effective_required_mask)
                                == ctx.effective_required_mask
                            {
                                if let Some(bucket) = c3_bucket {
                                    if !exact123 && !bucket[0].exact_only {
                                        let upper = f123 * bucket[0].ratio_f64;
                                        if upper.is_finite() && upper > 0.0 && upper < cur_c4_break
                                        {
                                            continue;
                                        }
                                    }
                                    for p in bucket {
                                        let plen = p.len as usize;
                                        let total_hops = 3 + plen;
                                        if total_hops > ctx.max_hops {
                                            continue;
                                        }
                                        self.expanded += 1;
                                        if self.check_deadline() {
                                            return;
                                        }
                                        let prod = f123 * p.ratio_f64;
                                        let exact_all = exact123
                                            || p.exact_only
                                            || !prod.is_finite()
                                            || prod <= 0.0;
                                        if !exact_all {
                                            if prod < cur_c4_break {
                                                break;
                                            }
                                            let c3_floor = ctx.float_threshold.max(
                                                self.min_kept_floor_for_hops(total_hops)
                                                    * FLOAT_SPREAD_SLACK,
                                            );
                                            if prod < c3_floor {
                                                continue;
                                            }
                                        }
                                        if !chain_funded && !p.touches_any_token(ctx.funding_set) {
                                            continue;
                                        }
                                        if !ctx.allow_repeated_tokens
                                            && !ctx.allow_protocol_repeats
                                            && p.has_internal_token_repeat
                                        {
                                            continue;
                                        }
                                        if p.uses_any_edge(ctx.stale_or_disabled_base_edges) {
                                            continue;
                                        }
                                        if !ctx.allow_repeated_pools
                                            && (pools_conflict(&e1.pools, &p.pools)
                                                || pools_conflict(&e2.pools, &p.pools)
                                                || pools_conflict(&e3.pools, &p.pools))
                                        {
                                            continue;
                                        }
                                        if !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats
                                        {
                                            let mut token_hit = false;
                                            for k in 0..(p.inter_len as usize) {
                                                let tok = p.intermediate_tokens[k];
                                                if tok == e1.from
                                                    || tok == e1.to
                                                    || tok == e2.to
                                                    || tok == e3.to
                                                {
                                                    token_hit = true;
                                                    break;
                                                }
                                            }
                                            if token_hit {
                                                continue;
                                            }
                                        }
                                        let mut cycle = [0u32; 6];
                                        cycle[0] = e1.idx;
                                        cycle[1] = e2.idx;
                                        cycle[2] = e3.idx;
                                        for k in 0..plen {
                                            cycle[3 + k] = p.edge_indices[k];
                                        }
                                        self.admit_cycle_lazy(
                                            &cycle[..total_hops],
                                            role123,
                                            prod,
                                            exact_all,
                                            || {
                                                let (n123, d123) =
                                                    exact_123_big.get_or_insert_with(|| {
                                                        (
                                                            &e1.num * &e2.num * &e3.num,
                                                            &e1.den * &e2.den * &e3.den,
                                                        )
                                                    });
                                                (&*n123 * &p.num, &*d123 * &p.den)
                                            },
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Join active overlay edges against a precomputed `FrozenClosureTable` via multi-threaded
/// `(u, v)`-grouped descending-score Modes A, B, and C with `f64` safety-margin prefiltering,
/// exact `BigUint` fallback on critical/tied scores (A13), and deterministic parallel ordering (A14).
pub(crate) fn enumerate_with_frozen_closure_slices<F>(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    overlay: CompactJointOverlaySlices<'_>,
    mut emit: F,
) -> Result<EnumerationStats>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    let _hot_guard = HotInFlightGuard::enter();
    if !session.is_valid() {
        return Err(Error::from_reason(
            "joint graph session must be initialized with reset before closure enumeration",
        ));
    }
    validate_joint_options(
        overlay.hop_tokens_per_step,
        overlay.min_spread_bps,
        overlay.max_hops,
        overlay.max_prefix_drawdown_bps,
        overlay.threads,
        overlay.memory_limit_bytes,
    )?;

    let mut stats = EnumerationStats::new_joint_fields(
        overlay.prefix_pruning_enabled,
        overlay.max_prefix_drawdown_bps,
        overlay.allow_repeated_tokens,
        overlay.hop_tokens_per_step,
    );
    stats.traversal = "frozen-closure".into();
    stats.gate_rule = "frozen-base-graph-closure".into();

    if deadline_expired(overlay.deadline_at_ms) {
        stats.deadline_hit = true;
        stats.phase = "interrupted".into();
        return Ok(stats);
    }

    let ov_count = overlay.indices.len();
    if overlay.has_value.len() != ov_count
        || overlay.val_float.len() != ov_count
        || overlay.quote_float.len() != ov_count
        || overlay.bigint_offsets.len() != ov_count * 4 + 1
        || overlay.signal_buys.len() != overlay.signal_sells.len()
        || overlay.overlay_role_mask.is_some_and(|m| m.len() != ov_count)
    {
        return Err(Error::from_reason("malformed compact joint overlay input"));
    }

    let edges = session.edges();
    let slot_active = session.slot_active();
    let quote_count = edges.len();
    let tokens_len = session.token_names().len();
    let words_len = overlay.bigint_words.len();

    let mut stale_or_disabled_base_edges: FxHashSet<u32> =
        FxHashSet::with_capacity_and_hasher(ov_count + 4, Default::default());
    let mut active_by_idx: FxHashMap<u32, OverlayEdge> =
        FxHashMap::with_capacity_and_hasher(ov_count + 4, Default::default());

    for i in 0..ov_count {
        let idx_u32 = overlay.indices[i];
        let idx = idx_u32 as usize;
        if idx >= quote_count || !slot_active[idx] {
            return Err(Error::from_reason(
                "compact joint overlay targets inactive or out-of-bounds slot",
            ));
        }
        let base = i * 4;
        let o0 = overlay.bigint_offsets[base];
        let o1 = overlay.bigint_offsets[base + 1];
        let o2 = overlay.bigint_offsets[base + 2];
        let o3 = overlay.bigint_offsets[base + 3];
        let o4 = overlay.bigint_offsets[base + 4];
        if o0 > o1 || o1 > o2 || o2 > o3 || o3 > o4 || (o4 as usize) > words_len {
            return Err(Error::from_reason(
                "compact joint overlay bigint offsets out of bounds",
            ));
        }

        stale_or_disabled_base_edges.insert(idx_u32);
        if overlay.has_value[i] == 0 {
            active_by_idx.remove(&idx_u32);
            continue;
        }

        let prev = &edges[idx];
        if !overlay.allow_repeated_tokens && prev.from == prev.to {
            active_by_idx.remove(&idx_u32);
            continue;
        }
        let num = WordRange { start: o0, end: o1 }.load(overlay.bigint_words);
        let den = WordRange { start: o1, end: o2 }.load(overlay.bigint_words);
        if num.bits() == 0 || den.bits() == 0 {
            active_by_idx.remove(&idx_u32);
            continue;
        }
        let val_num = if o2 < o3 {
            WordRange { start: o2, end: o3 }.load(overlay.bigint_words)
        } else {
            BigUint::from(0u32)
        };
        let val_den = if o3 < o4 {
            WordRange { start: o3, end: o4 }.load(overlay.bigint_words)
        } else {
            BigUint::from(0u32)
        };
        let has_val = val_num.bits() > 0 && val_den.bits() > 0;
        let vf_in = overlay.val_float[i];
        let resolved_vf = if !has_val {
            1.0
        } else if vf_in.is_finite() && vf_in > 0.0 {
            vf_in
        } else {
            fast_positive_ratio_float(&val_num, &val_den)
        };
        let val_exact_only = has_val && (!resolved_vf.is_finite() || resolved_vf <= 0.0);

        let mut pools: Vec<u32> = Vec::with_capacity(2);
        pools.push(prev.pool);
        if session.has_extra_resources() {
            pools.extend_from_slice(session.extra_resources_of(idx));
            pools.sort_unstable();
            pools.dedup();
        }
        let role = overlay.overlay_role_mask.map(|m| m[i]).unwrap_or(1);
        let qf = overlay.quote_float[i];
        let qf_exact = !qf.is_finite() || qf <= 0.0;
        let resolved_qf = if qf_exact {
            fast_positive_ratio_float(&num, &den)
        } else {
            qf
        };
        let quote_exact_only = !resolved_qf.is_finite() || resolved_qf <= 0.0;

        active_by_idx.insert(
            idx_u32,
            OverlayEdge {
                idx: idx_u32,
                from: prev.from,
                to: prev.to,
                role,
                is_protocol: prev.is_protocol,
                pools,
                num,
                den,
                has_val,
                val_num,
                val_den,
                val_float: if val_exact_only {
                    f64::NAN
                } else {
                    resolved_vf
                },
                val_exact_only,
                quote_float: if quote_exact_only {
                    f64::NAN
                } else {
                    resolved_qf
                },
                quote_exact_only,
            },
        );
    }

    let mut active_overlays: Vec<OverlayEdge> = active_by_idx.into_values().collect();
    active_overlays.sort_unstable_by_key(|e| e.idx);

    let mut funding_set: FxHashSet<u32> =
        FxHashSet::with_capacity_and_hasher(overlay.funding_tokens.len() + 4, Default::default());
    for &tid in overlay.funding_tokens {
        if (tid as usize) < tokens_len {
            funding_set.insert(tid);
        }
    }

    if active_overlays.is_empty() || (!overlay.funding_empty && funding_set.is_empty()) {
        stats.phase = "complete".into();
        return Ok(stats);
    }

    let mut overlay_by_idx: FxHashMap<u32, usize> =
        FxHashMap::with_capacity_and_hasher(active_overlays.len() + 4, Default::default());
    let mut victim_tokens: FxHashSet<u32> =
        FxHashSet::with_capacity_and_hasher(active_overlays.len() * 2 + 4, Default::default());
    let has_role1 = active_overlays.iter().any(|ov| (ov.role & 1) != 0);
    for (pos, ov) in active_overlays.iter().enumerate() {
        overlay_by_idx.insert(ov.idx, pos);
        if !has_role1 || (ov.role & 1) != 0 {
            victim_tokens.insert(ov.from);
            victim_tokens.insert(ov.to);
        }
    }

    // Build `(u, v)` ordered pair groups sorted descending by exact rate for O(1) early-stop!
    let mut raw_groups: FxHashMap<(u32, u32), Vec<usize>> =
        FxHashMap::with_capacity_and_hasher(active_overlays.len(), Default::default());
    for (pos, e) in active_overlays.iter().enumerate() {
        raw_groups.entry((e.from, e.to)).or_default().push(pos);
    }
    let mut pair_keys: Vec<(u32, u32)> = raw_groups.keys().copied().collect();
    pair_keys.sort_unstable();

    let mut pair_groups: Vec<OverlayPairGroup> = Vec::with_capacity(pair_keys.len());
    let mut group_by_pair: FxHashMap<(u32, u32), usize> =
        FxHashMap::with_capacity_and_hasher(pair_keys.len() + 4, Default::default());
    let mut out_groups_by_token: FxHashMap<u32, Vec<usize>> = FxHashMap::default();

    for (from, to) in pair_keys {
        let mut edge_positions = raw_groups.remove(&(from, to)).unwrap();
        edge_positions.sort_by(|&a, &b| cmp_overlay_edge_desc(&active_overlays, a, b));
        let top = &active_overlays[edge_positions[0]];
        let mut any_role_mask = 0u8;
        let mut any_is_protocol = false;
        for &pos in &edge_positions {
            any_role_mask |= active_overlays[pos].role;
            any_is_protocol |= active_overlays[pos].is_protocol;
        }
        let g_idx = pair_groups.len();
        group_by_pair.insert((from, to), g_idx);
        out_groups_by_token.entry(from).or_default().push(g_idx);
        pair_groups.push(OverlayPairGroup {
            from,
            to,
            edges: edge_positions,
            top_quote_float: top.quote_float,
            top_exact_only: top.quote_exact_only,
            any_role_mask,
            any_is_protocol,
        });
    }

    let max_hops = (overlay.max_hops as usize).min(6);
    let threshold = BigUint::from((10_000.0 + overlay.min_spread_bps) as u64);
    let prefix_floor_u64 = (10_000.0 - overlay.max_prefix_drawdown_bps).max(0.0) as u64;
    let prefix_floor = BigUint::from(prefix_floor_u64);
    let min_ratio_f64 = (10_000.0 + overlay.min_spread_bps) / 10_000.0;
    let effective_required_mask: u8 = if overlay.required_role_mask != 0 {
        overlay.required_role_mask
    } else if overlay.require_overlay_edge {
        1
    } else {
        0
    };
    let max_results_cap = overlay.max_results.filter(|&k| k > 0).map(|k| k as usize);
    let deadline_hit_flag = AtomicBool::new(false);
    let shared_floors: [AtomicU64; HOP_BUCKET_COUNT] =
        std::array::from_fn(|_| AtomicU64::new(0.0_f64.to_bits()));

    let ctx = ClosureQueryCtx {
        session,
        table,
        active_overlays: &active_overlays,
        pair_groups: &pair_groups,
        group_by_pair: &group_by_pair,
        out_groups_by_token: &out_groups_by_token,
        stale_or_disabled_base_edges: &stale_or_disabled_base_edges,
        overlay_by_idx: &overlay_by_idx,
        victim_tokens: &victim_tokens,
        funding_set: &funding_set,
        funding_empty: overlay.funding_empty,
        max_hops,
        threshold: &threshold,
        spread_reject_f64: min_ratio_f64 * (1.0 - 1e-9),
        spread_accept_f64: min_ratio_f64 * (1.0 + 1e-9),
        float_threshold: min_ratio_f64 * FLOAT_SPREAD_SLACK,
        float_break_threshold: min_ratio_f64 * FLOAT_EARLY_BREAK_MARGIN,
        prefix_pruning_enabled: overlay.prefix_pruning_enabled,
        prefix_floor: &prefix_floor,
        prefix_floor_f64: (prefix_floor_u64 as f64) / 10_000.0,
        allow_repeated_pools: overlay.allow_repeated_pools,
        allow_repeated_tokens: overlay.allow_repeated_tokens,
        allow_protocol_repeats: overlay.allow_protocol_repeats
            && edges.iter().any(|e| e.is_protocol),
        effective_required_mask,
        max_results_cap,
        deadline_at_ms: overlay.deadline_at_ms,
        deadline_hit_flag: &deadline_hit_flag,
        shared_floors: &shared_floors,
    };

    let groups_len = pair_groups.len();
    let eff_threads = (overlay.threads as usize).clamp(1, HOT_POOL_THREADS);
    let use_parallel = eff_threads > 1 && (groups_len >= 4 || active_overlays.len() >= 12);

    let mut total_expanded = 0u64;
    let mut total_joins = 0u64;
    let total_closed: u64;
    let mut deadline_hit = false;

    if !use_parallel {
        let mut local = LocalClosureCollector::new(&ctx);
        for g_idx in 0..groups_len {
            if local.local_deadline_hit {
                break;
            }
            local.run_mode_a_group(g_idx);
        }
        if !local.local_deadline_hit {
            for g1_idx in 0..groups_len {
                if local.local_deadline_hit {
                    break;
                }
                local.run_mode_b_row(g1_idx);
            }
        }
        if !local.local_deadline_hit && max_hops >= 3 && active_overlays.len() >= 3 {
            for g1_idx in 0..groups_len {
                if local.local_deadline_hit {
                    break;
                }
                local.run_mode_c_group(g1_idx);
            }
        }
        total_expanded = local.expanded;
        total_joins = local.joins;
        deadline_hit = local.local_deadline_hit || deadline_hit_flag.load(AtomicOrdering::Relaxed);

        if let Some(cap) = max_results_cap {
            total_closed = flush_capped_buckets(local.best_by_pool_set, cap, &mut emit)? as u64;
        } else {
            total_closed = local.uncapped_emitted.len() as u64;
            for (path, n, d) in local.uncapped_emitted {
                emit(&path, &n, &d)?;
            }
        }
    } else {
        #[derive(Clone, Copy)]
        enum WorkItem {
            ModeA(usize),
            ModeBRow(usize),
            ModeCGroup(usize),
        }

        let mut work_items: Vec<WorkItem> = Vec::with_capacity(groups_len * 3);
        for g_idx in 0..groups_len {
            work_items.push(WorkItem::ModeA(g_idx));
        }
        for g1_idx in 0..groups_len {
            work_items.push(WorkItem::ModeBRow(g1_idx));
        }
        if max_hops >= 3 && active_overlays.len() >= 3 {
            for g1_idx in 0..groups_len {
                work_items.push(WorkItem::ModeCGroup(g1_idx));
            }
        }

        // In capped mode, fold per Rayon worker (reusing 1 collector per thread + sharing atomic
        // top-K floors) then sort deterministically on exact ratios (A14). In uncapped mode,
        // keep per-item deterministic ordering.
        let locals: Vec<LocalClosureCollector<'_>> = shared_hot_pool().install(|| {
            if max_results_cap.is_some() {
                work_items
                    .par_iter()
                    .fold(
                        || LocalClosureCollector::new(&ctx),
                        |mut local, &item| {
                            match item {
                                WorkItem::ModeA(g) => local.run_mode_a_group(g),
                                WorkItem::ModeBRow(g1) => local.run_mode_b_row(g1),
                                WorkItem::ModeCGroup(g1) => local.run_mode_c_group(g1),
                            }
                            local
                        },
                    )
                    .collect()
            } else {
                work_items
                    .par_iter()
                    .map(|&item| {
                        let mut local = LocalClosureCollector::new(&ctx);
                        match item {
                            WorkItem::ModeA(g) => local.run_mode_a_group(g),
                            WorkItem::ModeBRow(g1) => local.run_mode_b_row(g1),
                            WorkItem::ModeCGroup(g1) => local.run_mode_c_group(g1),
                        }
                        local
                    })
                    .collect()
            }
        });

        let mut merged_keys: FxHashSet<RouteKey> = FxHashSet::default();
        let mut merged_buckets: [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT] =
            std::array::from_fn(|_| FxHashMap::default());
        let mut merged_uncapped: Vec<(Vec<usize>, BigUint, BigUint)> = Vec::new();

        for local in locals {
            total_expanded += local.expanded;
            total_joins += local.joins;
            if local.local_deadline_hit {
                deadline_hit = true;
            }
            if max_results_cap.is_some() {
                for (b_idx, bucket_map) in local.best_by_pool_set.into_iter().enumerate() {
                    let dst_map = &mut merged_buckets[b_idx];
                    for (pool_key, cand) in bucket_map {
                        match dst_map.get_mut(&pool_key) {
                            Some(prev) => {
                                if is_better_cycle_exact(
                                    &cand.0, &cand.1, &cand.2, &prev.0, &prev.1, &prev.2,
                                ) {
                                    *prev = cand;
                                }
                            }
                            None => {
                                dst_map.insert(pool_key, cand);
                            }
                        }
                    }
                }
            } else {
                for (path, n, d) in local.uncapped_emitted {
                    if merged_keys.insert(RouteKey::from_slice(&path)) {
                        merged_uncapped.push((path, n, d));
                    }
                }
            }
        }
        if deadline_hit_flag.load(AtomicOrdering::Relaxed) {
            deadline_hit = true;
        }

        if let Some(cap) = max_results_cap {
            total_closed = flush_capped_buckets(merged_buckets, cap, &mut emit)? as u64;
        } else {
            total_closed = merged_uncapped.len() as u64;
            for (path, n, d) in merged_uncapped {
                emit(&path, &n, &d)?;
            }
        }
    }

    stats.expanded = total_expanded as f64;
    stats.joins = total_joins as f64;
    stats.signal_matched = total_joins as f64;
    stats.closed = total_closed as f64;
    stats.deadline_hit = deadline_hit;
    stats.phase = if deadline_hit {
        "interrupted".into()
    } else {
        "complete".into()
    };
    Ok(stats)
}

fn flush_capped_buckets<F>(
    mut best_by_pool_set: [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT],
    cap: usize,
    emit: &mut F,
) -> Result<usize>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    let mut sorted_buckets: [Vec<KeptCycleEntry>; HOP_BUCKET_COUNT] =
        std::array::from_fn(|_| Vec::new());
    for (b_idx, bucket_map) in best_by_pool_set.iter_mut().enumerate() {
        let mut list: Vec<KeptCycleEntry> = std::mem::take(bucket_map).into_values().collect();
        list.sort_by(cmp_cycle_desc_exact);
        sorted_buckets[b_idx] = list;
    }

    // Round-robin across hop buckets (2-hop, 3-hop, 4-hop, 5..=6-hop) up to `cap`.
    let mut emitted = 0usize;
    let mut rank = 0usize;
    while emitted < cap {
        let mut progressed = false;
        for bucket_list in &sorted_buckets {
            if let Some((path, n, d, _, _)) = bucket_list.get(rank) {
                emit(path, n, d)?;
                emitted += 1;
                progressed = true;
                if emitted >= cap {
                    break;
                }
            }
        }
        if !progressed {
            break;
        }
        rank += 1;
    }
    Ok(emitted)
}

// =============================================================================
// Authoritative Pure Rust R3a Seat Selector (`SHARED_CAPABILITY_OWNERS`: `r3a-seat-selector`)
// Matches `listener/src/searcher/backrun/victim-evaluator.ts:L866-1062` & `L2847-3044` 100%.
// =============================================================================

/// Rotation-invariant canonical key for a cyclic route (`[a, b, c] == [b, c, a] == [c, a, b]`).
/// Exact parity with `canonicalCycleRouteKey` in `victim-evaluator.ts:L866-L879`.
pub fn canonical_cycle_route_key(edge_ids: &[String]) -> String {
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

/// Exact candidate rejection reasons matching `BackrunEnumCandidateFact["filterReason"]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum R3aFilterReason {
    ScanCap,
    DuplicatePoolSet,
    RejectCachePool,
    RejectCacheOverlayWatermark,
    RejectCacheRoute,
    SeatCap,
    DeadlineExpired,
}

impl R3aFilterReason {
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

    pub fn from_str_opt(s: &str) -> Option<Self> {
        match s {
            "scan_cap" => Some(Self::ScanCap),
            "duplicate_pool_set" => Some(Self::DuplicatePoolSet),
            "reject_cache_pool" => Some(Self::RejectCachePool),
            "reject_cache_overlay_watermark" => Some(Self::RejectCacheOverlayWatermark),
            "reject_cache_route" => Some(Self::RejectCacheRoute),
            "seat_cap" => Some(Self::SeatCap),
            "deadline_expired" => Some(Self::DeadlineExpired),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct R3aSeatCandidateInput {
    pub edge_ids: Vec<String>,
    /// Precomputed sorted `"|"`-joined pool instance keys (if empty, derived by sorting `edge_ids`).
    pub pool_set_key: String,
    pub spread_bps: f64,
    pub capacity_weth: BigUint,
    /// Optional pre-selection rejection from reject caches (`reject_cache_pool` /
    /// `reject_cache_overlay_watermark` / `reject_cache_route`).
    pub pre_filter_reason: Option<R3aFilterReason>,
}

#[derive(Debug, Clone)]
pub struct R3aSeatSelectionConfig {
    /// Maximum R3a seats to select (e.g. production `28`).
    pub max_cycles: usize,
    /// Maximum distinct pool-set candidates retained during scan (e.g. `112`).
    /// When `0`, defaults to `usize::MAX` (no scan cap).
    pub distinct_scan_cap: usize,
    /// Whether depth-weighted capacity scoring (`getCycleCapacityWeth`) is active.
    pub has_capacity: bool,
    /// Canonical route keys of active per-block incumbent(s) pinned to Seat #1.
    pub incumbent_route_keys: Vec<String>,
    /// Optional synthesized incumbent candidate prepended if not already in `distinctPoolCandidates`.
    pub synthesized_incumbent: Option<R3aSeatCandidateInput>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct R3aSeatSelectionOutput {
    /// Selected candidate indices in final seat order (`>= 0` indexes into `candidates`;
    /// `-1` denotes the `synthesized_incumbent` was selected).
    pub selected_indices: Vec<i32>,
    /// Number of distinct non-rejected candidates before seat selection (excluding synthesized incumbent).
    pub distinct_pool_count: usize,
    /// Exact filter reason for each input candidate `0..candidates.len()` (`None` if selected).
    pub filter_reasons: Vec<Option<R3aFilterReason>>,
}

/// Authoritative Pure Rust R3a seat selector (`112 -> 28` seats, deduplication, reject-cache
/// filtering, incumbent synthesis & Seat #1 pinning, 2-hop/3-hop short-cycle protection,
/// depth-weighted capacity scoring, and exact per-candidate rejection reasons).
pub fn select_r3a_seats(
    candidates: &[R3aSeatCandidateInput],
    cfg: &R3aSeatSelectionConfig,
) -> R3aSeatSelectionOutput {
    let scan_cap = if cfg.distinct_scan_cap == 0 {
        usize::MAX
    } else {
        cfg.distinct_scan_cap
    };

    let mut filter_reasons: Vec<Option<R3aFilterReason>> = vec![None; candidates.len()];
    let mut seen_pool_sets: HashSet<String> = HashSet::with_capacity(candidates.len());
    // `(orig_idx_or_neg1, candidate_ref)`
    let mut distinct: Vec<(i32, &R3aSeatCandidateInput)> =
        Vec::with_capacity(candidates.len().min(scan_cap).saturating_add(1));

    for (cand_idx, cand) in candidates.iter().enumerate() {
        if distinct.len() >= scan_cap {
            filter_reasons[cand_idx] = Some(R3aFilterReason::ScanCap);
            continue;
        }
        let pool_key = if !cand.pool_set_key.is_empty() {
            cand.pool_set_key.clone()
        } else {
            let mut sorted = cand.edge_ids.clone();
            sorted.sort();
            sorted.join("|")
        };
        if !seen_pool_sets.insert(pool_key) {
            filter_reasons[cand_idx] = Some(R3aFilterReason::DuplicatePoolSet);
            continue;
        }
        if let Some(pre_reason) = cand.pre_filter_reason {
            filter_reasons[cand_idx] = Some(pre_reason);
            continue;
        }
        distinct.push((cand_idx as i32, cand));
    }
    let distinct_pool_count = distinct.len();

    // Prepend synthesized incumbent if supplied and its canonical route key is not already present
    // (`victim-evaluator.ts:L3007-L3019`).
    if let Some(ref synth) = cfg.synthesized_incumbent {
        let synth_key = canonical_cycle_route_key(&synth.edge_ids);
        let already_in_distinct = distinct
            .iter()
            .any(|(_, c)| canonical_cycle_route_key(&c.edge_ids) == synth_key);
        if !already_in_distinct {
            distinct.insert(0, (-1, synth));
        }
    }

    let selected_distinct_positions = select_short_protected_positions(&distinct, cfg);
    let mut selected_orig_set: HashSet<i32> =
        HashSet::with_capacity(selected_distinct_positions.len());
    let mut selected_indices: Vec<i32> = Vec::with_capacity(selected_distinct_positions.len());
    for pos in selected_distinct_positions {
        let orig_idx = distinct[pos].0;
        selected_orig_set.insert(orig_idx);
        selected_indices.push(orig_idx);
    }

    // Mark every non-selected, non-pre-filtered input candidate with `SeatCap` (`L3033-L3038`).
    for cand_idx in 0..candidates.len() {
        if !selected_orig_set.contains(&(cand_idx as i32)) && filter_reasons[cand_idx].is_none() {
            filter_reasons[cand_idx] = Some(R3aFilterReason::SeatCap);
        }
    }

    R3aSeatSelectionOutput {
        selected_indices,
        distinct_pool_count,
        filter_reasons,
    }
}

/// Core short-protected + depth-weighted + incumbent-pinned seat picker operating on `distinct`
/// positions (`0..distinct.len()`), matching `selectShortProtectedR3aCycles` (`L894-L1062`) verbatim.
fn select_short_protected_positions(
    distinct: &[(i32, &R3aSeatCandidateInput)],
    cfg: &R3aSeatSelectionConfig,
) -> Vec<usize> {
    let max_cycles = cfg.max_cycles;
    if max_cycles == 0 || distinct.is_empty() {
        return Vec::new();
    }

    let incumbent_keys: HashSet<&str> = cfg
        .incumbent_route_keys
        .iter()
        .map(|s| s.as_str())
        .collect();

    let mut pinned_incumbents: Vec<usize> = Vec::new();
    let mut is_pinned = vec![false; distinct.len()];
    if !incumbent_keys.is_empty() {
        for (pos, (_, c)) in distinct.iter().enumerate() {
            if pinned_incumbents.len() >= max_cycles {
                break;
            }
            let rkey = canonical_cycle_route_key(&c.edge_ids);
            if incumbent_keys.contains(rkey.as_str()) {
                pinned_incumbents.push(pos);
                is_pinned[pos] = true;
            }
        }
    }

    let order_with_pinned_first = |picked: &[bool]| -> Vec<usize> {
        let mut out = Vec::with_capacity(max_cycles.min(distinct.len()));
        for &pos in &pinned_incumbents {
            if out.len() >= max_cycles {
                break;
            }
            out.push(pos);
        }
        for (pos, &sel) in picked.iter().enumerate() {
            if out.len() >= max_cycles {
                break;
            }
            if sel && !is_pinned[pos] {
                out.push(pos);
            }
        }
        out
    };

    if distinct.len() <= max_cycles {
        if pinned_incumbents.is_empty() {
            return (0..distinct.len()).collect();
        }
        let all = vec![true; distinct.len()];
        return order_with_pinned_first(&all);
    }

    if max_cycles == 1 {
        if !pinned_incumbents.is_empty() {
            return vec![pinned_incumbents[0]];
        }
        let first_short = distinct
            .iter()
            .position(|(_, c)| c.edge_ids.len() <= 3)
            .unwrap_or(0);
        return vec![first_short];
    }

    let short_cycles: Vec<usize> = distinct
        .iter()
        .enumerate()
        .filter_map(|(pos, (_, c))| (c.edge_ids.len() <= 3).then_some(pos))
        .collect();

    if short_cycles.is_empty() {
        let mut picked = vec![false; distinct.len()];
        let mut picked_count = 0usize;
        for &pos in &pinned_incumbents {
            if !picked[pos] {
                picked[pos] = true;
                picked_count += 1;
            }
        }
        for pos in 0..distinct.len() {
            if picked_count >= max_cycles {
                break;
            }
            if !picked[pos] {
                picked[pos] = true;
                picked_count += 1;
            }
        }
        return order_with_pinned_first(&picked);
    }

    let mut picked = vec![false; distinct.len()];
    let mut picked_count = 0usize;
    for &pos in &pinned_incumbents {
        if !picked[pos] {
            picked[pos] = true;
            picked_count += 1;
        }
    }

    let zero_u = BigUint::from(0u32);
    let sort_by_depth_score = |pool: &[usize]| -> Vec<usize> {
        if !cfg.has_capacity {
            return Vec::new();
        }
        let mut scored: Vec<(usize, BigUint, &BigUint, f64, usize)> = Vec::new();
        for (pool_idx, &pos) in pool.iter().enumerate() {
            let c = distinct[pos].1;
            if c.capacity_weth <= zero_u {
                continue;
            }
            // Match JS `BigInt(Math.max(1, Math.round(c.spreadBps)))` (`floor(x + 0.5)` for finite x).
            let sw = if c.spread_bps.is_finite() {
                (c.spread_bps + 0.5).floor().max(1.0) as u64
            } else {
                1u64
            };
            let depth_score = &c.capacity_weth * BigUint::from(sw);
            scored.push((pos, depth_score, &c.capacity_weth, c.spread_bps, pool_idx));
        }
        scored.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| b.2.cmp(a.2))
                .then_with(|| b.3.partial_cmp(&a.3).unwrap_or(Ordering::Equal))
                .then_with(|| a.4.cmp(&b.4))
        });
        scored.into_iter().map(|(pos, _, _, _, _)| pos).collect()
    };

    if max_cycles >= 16 {
        // Large R3a budget (e.g. production 28 seats): dedicated per-hop depth-weighted + spread buckets.
        let two_hop: Vec<usize> = short_cycles
            .iter()
            .copied()
            .filter(|&pos| distinct[pos].1.edge_ids.len() <= 2)
            .collect();
        let three_hop: Vec<usize> = short_cycles
            .iter()
            .copied()
            .filter(|&pos| distinct[pos].1.edge_ids.len() == 3)
            .collect();
        let two_hop_quota = two_hop
            .len()
            .min(6usize.max(((max_cycles as f64) * 0.25).floor() as usize));
        let three_hop_quota = three_hop
            .len()
            .min(4usize.max(((max_cycles as f64) * 0.18).floor() as usize));

        let mut two_picked = two_hop.iter().filter(|&&pos| picked[pos]).count();
        if cfg.has_capacity && two_picked < two_hop_quota {
            let deep2_target =
                two_hop_quota.min(((two_hop_quota as f64) * 0.6).ceil() as usize);
            for pos in sort_by_depth_score(&two_hop) {
                if two_picked >= deep2_target || picked_count >= max_cycles {
                    break;
                }
                if !picked[pos] {
                    picked[pos] = true;
                    picked_count += 1;
                    two_picked += 1;
                }
            }
        }
        for &pos in &two_hop {
            if two_picked >= two_hop_quota || picked_count >= max_cycles {
                break;
            }
            if !picked[pos] {
                picked[pos] = true;
                picked_count += 1;
                two_picked += 1;
            }
        }

        let mut three_picked = three_hop.iter().filter(|&&pos| picked[pos]).count();
        if cfg.has_capacity && three_picked < three_hop_quota {
            let deep3_target =
                three_hop_quota.min(((three_hop_quota as f64) * 0.5).ceil() as usize);
            for pos in sort_by_depth_score(&three_hop) {
                if three_picked >= deep3_target || picked_count >= max_cycles {
                    break;
                }
                if !picked[pos] {
                    picked[pos] = true;
                    picked_count += 1;
                    three_picked += 1;
                }
            }
        }
        for &pos in &three_hop {
            if three_picked >= three_hop_quota || picked_count >= max_cycles {
                break;
            }
            if !picked[pos] {
                picked[pos] = true;
                picked_count += 1;
                three_picked += 1;
            }
        }

        if cfg.has_capacity && picked_count < max_cycles {
            let remaining_before_global_deep = max_cycles - picked_count;
            let global_deep_quota = 2usize.max(remaining_before_global_deep / 3);
            let mut global_deep_added = 0usize;
            let all_positions: Vec<usize> = (0..distinct.len()).collect();
            for pos in sort_by_depth_score(&all_positions) {
                if global_deep_added >= global_deep_quota || picked_count >= max_cycles {
                    break;
                }
                if !picked[pos] {
                    picked[pos] = true;
                    picked_count += 1;
                    global_deep_added += 1;
                }
            }
        }

        for pos in 0..distinct.len() {
            if picked_count >= max_cycles {
                break;
            }
            if !picked[pos] {
                picked[pos] = true;
                picked_count += 1;
            }
        }
        return order_with_pinned_first(&picked);
    }

    // Compact R3a budget (`maxCycles < 16`): preserve exact short-protection contract.
    let base_short_quota = if max_cycles == 3 {
        2
    } else {
        (max_cycles / 2).min(4).max(1)
    };
    let short_quota = short_cycles.len().min(base_short_quota);
    let short_target_total = max_cycles.min(picked_count.max(short_quota));

    if cfg.has_capacity && max_cycles >= 3 {
        let two_hop: Vec<usize> = short_cycles
            .iter()
            .copied()
            .filter(|&pos| distinct[pos].1.edge_ids.len() <= 2)
            .collect();
        if !two_hop.is_empty() {
            let scored_2hop = sort_by_depth_score(&two_hop);
            let deep_2hop_quota = scored_2hop
                .len()
                .min(if max_cycles >= 6 { 2 } else { 1 })
                .min(short_quota);
            for &pos in scored_2hop.iter().take(deep_2hop_quota) {
                if picked_count >= short_target_total {
                    break;
                }
                if !picked[pos] {
                    picked[pos] = true;
                    picked_count += 1;
                }
            }
        }
    }

    if short_quota >= 2 {
        if let Some(&best_2hop) = short_cycles
            .iter()
            .find(|&&pos| distinct[pos].1.edge_ids.len() <= 2)
        {
            if picked_count < short_target_total && !picked[best_2hop] {
                picked[best_2hop] = true;
                picked_count += 1;
            }
        }
        if let Some(&best_3hop) = short_cycles
            .iter()
            .find(|&&pos| distinct[pos].1.edge_ids.len() == 3)
        {
            if picked_count < short_target_total && !picked[best_3hop] {
                picked[best_3hop] = true;
                picked_count += 1;
            }
        }
    }
    for &pos in &short_cycles {
        if picked_count >= short_target_total {
            break;
        }
        if !picked[pos] {
            picked[pos] = true;
            picked_count += 1;
        }
    }
    for pos in 0..distinct.len() {
        if picked_count >= max_cycles {
            break;
        }
        if !picked[pos] {
            picked[pos] = true;
            picked_count += 1;
        }
    }
    order_with_pinned_first(&picked)
}

/// Measure wall-clock elapsed time when building a `FrozenClosureTable`.
pub(crate) fn build_frozen_closure_timed(
    session: &JointSessionState,
    hub_tokens: &[u32],
    allow_protocol_repeats: bool,
    max_base_hops: u8,
) -> Result<(FrozenClosureTable, FrozenClosureStats)> {
    let started = Instant::now();
    let table =
        FrozenClosureTable::build(session, hub_tokens, allow_protocol_repeats, max_base_hops)?;
    let build_ms = started.elapsed().as_secs_f64() * 1000.0;
    let stats = table.stats(build_ms);
    Ok((table, stats))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::joint_dfs::{CompactJointOverlaySlices, CompactJointSlices, JointSessionState};

    fn pack_u32_words(vals: &[(u32, u32, Option<(u32, u32)>)]) -> (Vec<u32>, Vec<u32>) {
        let mut words = Vec::new();
        let mut offsets = Vec::with_capacity(vals.len() * 4 + 1);
        for &(rn, rd, v) in vals {
            offsets.push(words.len() as u32);
            words.push(rn);
            offsets.push(words.len() as u32);
            words.push(rd);
            offsets.push(words.len() as u32);
            if let Some((vn, vd)) = v {
                words.push(vn);
                offsets.push(words.len() as u32);
                words.push(vd);
            } else {
                offsets.push(words.len() as u32);
            }
        }
        offsets.push(words.len() as u32);
        (words, offsets)
    }

    fn init_session(
        edges: &[(u32, u32, u32, u32, u32, Option<(u32, u32)>)],
        token_names: &[&str],
        pools_len: u32,
        is_protocol: Option<&[u8]>,
    ) -> JointSessionState {
        let word_specs: Vec<_> = edges.iter().map(|e| (e.3, e.4, e.5)).collect();
        let (words, offsets) = pack_u32_words(&word_specs);
        let from: Vec<u32> = edges.iter().map(|e| e.0).collect();
        let to: Vec<u32> = edges.iter().map(|e| e.1).collect();
        let pool: Vec<u32> = edges.iter().map(|e| e.2).collect();
        let has_value: Vec<u8> = edges.iter().map(|e| u8::from(e.5.is_some())).collect();
        let val_float: Vec<f64> = edges
            .iter()
            .map(|e| match e.5 {
                Some((n, d)) => n as f64 / d as f64,
                None => 1.0,
            })
            .collect();
        let quote_float: Vec<f64> = edges.iter().map(|e| e.3 as f64 / e.4 as f64).collect();
        let mut session = JointSessionState::new();
        session
            .reset_and_enumerate_slices(
                CompactJointSlices {
                    from: &from,
                    to: &to,
                    pool: &pool,
                    has_value: &has_value,
                    val_float: &val_float,
                    quote_float: &quote_float,
                    bigint_words: &words,
                    bigint_offsets: &offsets,
                    token_names: token_names.iter().map(|s| (*s).to_owned()).collect(),
                    pools_len,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0],
                    funding_empty: false,
                    min_spread_bps: 1.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    extra_resource_offsets: None,
                    extra_resource_pools: None,
                    is_protocol,
                },
                |_, _, _| Ok(()),
            )
            .unwrap();
        session
    }

    fn run_closure_overlay(
        session: &JointSessionState,
        overlays: &[(u32, bool, u32, u32, u8)],
        funding: &[u32],
        funding_empty: bool,
        min_spread_bps: f64,
        max_hops: f64,
        allow_protocol_repeats: bool,
        required_role_mask: u8,
    ) -> Vec<(Vec<usize>, BigUint, BigUint)> {
        let indices: Vec<u32> = overlays.iter().map(|o| o.0).collect();
        let has_value: Vec<u8> = overlays.iter().map(|o| u8::from(o.1)).collect();
        let val_float: Vec<f64> = overlays
            .iter()
            .map(|o| if o.1 { o.2 as f64 / o.3 as f64 } else { 0.0 })
            .collect();
        let quote_float = val_float.clone();
        let role_mask: Vec<u8> = overlays.iter().map(|o| o.4).collect();
        let word_specs: Vec<_> = overlays
            .iter()
            .map(|o| (o.2, o.3, if o.1 { Some((o.2, o.3)) } else { None }))
            .collect();
        let (words, offsets) = pack_u32_words(&word_specs);
        let mut out = Vec::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &indices,
                    has_value: &has_value,
                    val_float: &val_float,
                    quote_float: &quote_float,
                    bigint_words: &words,
                    bigint_offsets: &offsets,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: funding,
                    funding_empty,
                    min_spread_bps,
                    max_hops,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    max_results: None,
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&role_mask),
                    required_role_mask,
                },
                |path, n, d| {
                    out.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();
        out
    }

    #[test]
    fn p06_per_bucket_pool_diversity_prevents_bottleneck_starvation() {
        // Tokens: 0=WETH, 1=USDC, 2=MID_A, 3=MID_B, ...
        // One dominant bottleneck pool P0 (WETH->MID_0 at 105/100) connects to 30 distinct MID_0->USDC pools,
        // while a completely disjoint backup pool P_ALT (WETH->USDC direct at 100/100) also exists.
        // Without per-bucket pool diversity cap, top-24 would be 100% saturated by P0!
        let token_names = ["WETH", "USDC", "MID0"];
        let mut edges = vec![
            // Bottleneck edge on pool 0: WETH -> MID0
            (0, 2, 0, 105, 100, Some((105, 100))),
        ];
        // 30 edges MID0 -> USDC on distinct pools 1..=30
        for p in 1..=30u32 {
            edges.push((2, 1, p, 101, 100, Some((101, 100))));
        }
        // Disjoint direct WETH -> USDC on pool 31 (slightly lower rate 100/100)
        let alt_edge_idx = edges.len() as u32;
        edges.push((0, 1, 31, 100, 100, Some((100, 100))));
        // Standby PropAMM overlay edge USDC -> WETH on pool 0 (collides with bottleneck pool 0!)
        let ov_edge_p0 = edges.len() as u32;
        edges.push((1, 0, 0, 1, 1, None));

        let session = init_session(&edges, &token_names, 33, None);
        session.build_frozen_closure(&[0, 1], true).unwrap();
        let table = session.frozen_closure().unwrap();
        let bucket = table.bucket(0, 1).expect("bucket (0, 1) must exist");
        let p0_count = bucket.iter().filter(|p| p.pools.contains(&0)).count();
        assert!(
            p0_count <= MAX_PATHS_PER_POOL_IN_BUCKET,
            "bottleneck pool 0 must be capped at {MAX_PATHS_PER_POOL_IN_BUCKET}, got {p0_count}"
        );
        assert!(
            bucket.iter().any(|p| p.edge_indices[0] == alt_edge_idx && p.len == 1),
            "disjoint backup pool must survive into bucket (0, 1)"
        );

        // Even when overlay edge collides with pool 0, disjoint backup pool closes profitably!
        let cycles = run_closure_overlay(
            &session,
            &[(ov_edge_p0, true, 103, 100, 1)],
            &[0],
            false,
            5.0,
            4.0,
            true,
            1,
        );
        assert_eq!(cycles.len(), 1);
        assert_eq!(cycles[0].0, vec![alt_edge_idx as usize, ov_edge_p0 as usize]);
    }

    #[test]
    fn p06_funding_tokens_disabled_edges_and_pure_propamm_3hop_4hop() {
        // Tokens: 0=WETH (funded), 1=USDC, 2=DAI, 3=WBTC
        let tokens = ["WETH", "USDC", "DAI", "WBTC"];
        let edges = vec![
            // Base edge 0: USDC -> WETH (pool 0)
            (1, 0, 0, 100, 100, Some((100, 100))),
            // Standby PropAMM edges:
            // 1: WETH -> USDC (pool 1)
            (0, 1, 1, 1, 1, None),
            // 2: USDC -> DAI (pool 2)
            (1, 2, 2, 1, 1, None),
            // 3: DAI -> USDC (pool 3) -- unfunded cycle [2, 3] if only WETH is funded!
            (2, 1, 3, 1, 1, None),
            // 4: DAI -> WETH (pool 4) -- completes 3-hop pure PropAMM [1, 2, 4]
            (2, 0, 4, 1, 1, None),
            // 5: DAI -> WBTC (pool 5)
            (2, 3, 5, 1, 1, None),
            // 6: WBTC -> WETH (pool 6) -- completes 4-hop pure PropAMM [1, 2, 5, 6]
            (3, 0, 6, 1, 1, None),
        ];
        let session = init_session(&edges, &tokens, 7, None);
        session.build_frozen_closure(&[0, 1, 2, 3], true).unwrap();

        // Mask out base edge 0 (`has_value = false`) so ONLY pure PropAMM cycles can close!
        // Include unfunded profitable 2-cycle USDC<->DAI (edges 2 & 3 at 110/100 each) which MUST be rejected when funding=[0 (WETH)]!
        let cycles = run_closure_overlay(
            &session,
            &[
                (0, false, 0, 1, 0),
                (1, true, 102, 100, 1),
                (2, true, 110, 100, 1),
                (3, true, 110, 100, 1),
                (4, true, 102, 100, 1),
                (5, true, 102, 100, 1),
                (6, true, 102, 100, 1),
            ],
            &[0],
            false,
            5.0,
            4.0,
            true,
            1,
        );

        let paths: Vec<Vec<usize>> = cycles.iter().map(|c| c.0.clone()).collect();
        // Disabled base edge 0 must NOT appear
        assert!(!paths.iter().any(|p| p.contains(&0)));
        // Unfunded USDC<->DAI cycle [2, 3] must NOT appear
        assert!(!paths.iter().any(|p| p == &vec![2, 3] || p == &vec![3, 2]));
        // 3-hop pure PropAMM WETH->USDC->DAI->WETH [1, 2, 4] MUST appear
        assert!(paths.contains(&vec![1, 2, 4]), "missing 3-hop pure PropAMM cycle: {paths:?}");
        // 4-hop pure PropAMM WETH->USDC->DAI->WBTC->WETH [1, 2, 5, 6] MUST appear
        assert!(paths.contains(&vec![1, 2, 5, 6]), "missing 4-hop pure PropAMM cycle: {paths:?}");
    }

    #[test]
    fn mode_b_dual_propamm_bridged_4hop_and_core_pools() {
        // Tokens: 0=WETH, 1=USDC, 2=DAI, 3=USDT
        let tokens = ["WETH", "USDC", "DAI", "USDT"];
        let edges = vec![
            // Base 1-hop bridge 0: USDC -> DAI (pool 10)
            (1, 2, 10, 100, 100, Some((100, 100))),
            // Base 1-hop bridge 1: USDT -> WETH (pool 11)
            (3, 0, 11, 100, 100, Some((100, 100))),
            // Overlay 2: WETH -> USDC (pool 20, role 1)
            (0, 1, 20, 1, 1, None),
            // Overlay 3: DAI -> USDT (pool 21, role 2)
            (2, 3, 21, 1, 1, None),
        ];
        let session = init_session(&edges, &tokens, 22, None);
        session.build_frozen_closure(&[0, 1, 2, 3], true).unwrap();

        let core_pools = session.core_closure_pool_indices(10);
        assert!(core_pools.contains(&10));
        assert!(core_pools.contains(&11));

        // Require BOTH role 1 and role 2 (`required_role_mask = 3`) -> finds bridged 4-hop `[2, 0, 3, 1]`!
        let cycles = run_closure_overlay(
            &session,
            &[(2, true, 102, 100, 1), (3, true, 102, 100, 2)],
            &[0],
            false,
            5.0,
            4.0,
            true,
            3,
        );
        assert_eq!(cycles.len(), 1);
        assert_eq!(cycles[0].0, vec![2, 0, 3, 1]);
    }

    #[test]
    fn c3_5hop_frozen_closure_finds_6hop_cycle_and_respects_prefix_drawdown() {
        // Tokens: 0=WETH, 1=T1, 2=T2, 3=T3, 4=T4, 5=MID
        let tokens = ["WETH", "T1", "T2", "T3", "T4", "MID"];
        let edges = vec![
            // 0: fast WETH -> MID (1:1, pool 0)
            (0, 5, 0, 100, 100, Some((100, 100))),
            // 1..=5: 5-hop base chain WETH -> T1 -> T2 -> T3 -> T4 -> MID
            (0, 1, 1, 9_940, 10_000, Some((9_940, 10_000))), // -60 bps
            (1, 2, 2, 10_010, 10_000, Some((10_010, 10_000))),
            (2, 3, 3, 10_010, 10_000, Some((10_010, 10_000))),
            (3, 4, 4, 9_940, 10_000, Some((9_940, 10_000))), // -60 bps
            (4, 5, 5, 10_070, 10_000, Some((10_070, 10_000))),
            // 6: hit MID -> WETH (base 1:1, overlay +70 bps -> 10_070/10_000, pool 6)
            (5, 0, 6, 10_000, 10_000, Some((10_000, 10_000))),
        ];
        let session = init_session(&edges, &tokens, 7, None);
        // Build closure with ONLY endpoints [0 (WETH), 5 (MID)] in H -- intermediate T1..T4 are non-hub tokens!
        session.build_frozen_closure(&[0, 5], true).unwrap();
        let table = session.frozen_closure().unwrap();
        let bucket = table.bucket(0, 5).expect("bucket (0, 5) must exist");
        assert!(
            bucket.iter().any(|p| p.len == 5 && p.edge_indices == [1, 2, 3, 4, 5]),
            "5-hop base path must be synthesized into bucket (WETH, MID)"
        );

        // With prefix_pruning_enabled = false and max_hops = 6, BOTH 2-hop [0, 6] and 6-hop [1, 2, 3, 4, 5, 6] close!
        let all_cycles = run_closure_overlay(
            &session,
            &[(6, true, 10_070, 10_000, 1)],
            &[0],
            false,
            1.0,
            6.0,
            true,
            1,
        );
        let paths: Vec<Vec<usize>> = all_cycles.iter().map(|c| c.0.clone()).collect();
        assert!(paths.contains(&vec![0, 6]));
        assert!(paths.contains(&vec![1, 2, 3, 4, 5, 6]));

        // With prefix_pruning_enabled = true on overlay edge 2 (T1 -> T2 at +25 bps),
        // the unique positive victim seed is (e2, e3) at +35.0 bps; expanding either left (e1=-80 bps)
        // or right (e4=-80 bps) dips to -45.3 bps before e5 (+170 bps) lifts the full 6-hop cycle to +43.0 bps.
        // Thus strict 30 bps drawdown prunes the -45.3 bps dip while 100 bps drawdown admits it!
        let drawdown_edges = vec![
            (0, 5, 0, 100, 100, Some((100, 100))),
            (0, 1, 1, 9_920, 10_000, Some((9_920, 10_000))), // -80 bps
            (1, 2, 2, 10_025, 10_000, Some((10_025, 10_000))), // +25 bps
            (2, 3, 3, 10_010, 10_000, Some((10_010, 10_000))), // +10 bps
            (3, 4, 4, 9_920, 10_000, Some((9_920, 10_000))), // -80 bps
            (4, 5, 5, 10_170, 10_000, Some((10_170, 10_000))), // +170 bps
            (5, 0, 6, 10_000, 10_000, Some((10_000, 10_000))), // 0 bps
        ];
        let session_all_hubs = init_session(&drawdown_edges, &tokens, 7, None);
        session_all_hubs
            .build_frozen_closure(&[0, 1, 2, 3, 4, 5], true)
            .unwrap();
        let (words, offsets) = pack_u32_words(&[(10_025, 10_000, Some((10_025, 10_000)))]);
        let run_with_drawdown = |drawdown_bps: f64| -> Vec<Vec<usize>> {
            let mut out = Vec::new();
            session_all_hubs
                .enumerate_with_frozen_closure_slices(
                    CompactJointOverlaySlices {
                        indices: &[2],
                        has_value: &[1],
                        val_float: &[1.0025],
                        quote_float: &[1.0025],
                        bigint_words: &words,
                        bigint_offsets: &offsets,
                        signal_buys: &[],
                        signal_sells: &[],
                        funding_tokens: &[0],
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 6.0,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: true,
                        max_prefix_drawdown_bps: drawdown_bps,
                        hop_tokens_per_step: 0.0,
                        deadline_at_ms: f64::INFINITY,
                        threads: 1,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        max_results: None,
                        require_overlay_edge: true,
                        overlay_role_mask: Some(&[1]),
                        required_role_mask: 1,
                    },
                    |p, _, _| {
                        out.push(p.to_vec());
                        Ok(())
                    },
                )
                .unwrap();
            out
        };
        assert!(
            !run_with_drawdown(30.0).contains(&vec![1, 2, 3, 4, 5, 6]),
            "30 bps drawdown must prune 6-hop branch dipping past -30 bps"
        );
        assert!(
            run_with_drawdown(100.0).contains(&vec![1, 2, 3, 4, 5, 6]),
            "100 bps drawdown must admit 6-hop branch staying within -100 bps"
        );
    }

    #[test]
    fn p02_3hop_closure_preserves_4hop_erc4626_protocol_reentry_for_m1_dst_and_m2_src() {
        // Tokens: 0=WETH, 1=USDC, 2=sUSDC
        // 0: WETH -> USDC (swap, pool 0)
        // 1: USDC -> sUSDC (swap, pool 1)
        // 2: sUSDC -> USDC (protocol redeem, pool 2, is_protocol = true)
        // 3: USDC -> WETH (swap, pool 3)
        let tokens = ["WETH", "USDC", "sUSDC"];
        let edges = vec![
            (0, 1, 0, 10_000, 10_000, Some((10_000, 10_000))),
            (1, 2, 1, 10_000, 10_000, Some((10_000, 10_000))),
            (2, 1, 2, 10_000, 10_000, Some((10_000, 10_000))),
            (1, 0, 3, 10_000, 10_000, Some((10_000, 10_000))),
        ];
        let session = init_session(&edges, &tokens, 4, Some(&[0, 0, 1, 0]));
        session.build_frozen_closure(&[0, 1, 2], true).unwrap();

        // Case A (`m1 == dst`): overlay on edge 1 (USDC -> sUSDC, +500 bps), 3-hop base path [2, 3, 0] (`sUSDC -> USDC -> WETH -> USDC`).
        let cycles_a = run_closure_overlay(
            &session,
            &[(1, true, 10_500, 10_000, 1)],
            &[0],
            false,
            10.0,
            6.0,
            true,
            1,
        );
        assert!(
            cycles_a.iter().any(|c| c.0 == vec![0, 1, 2, 3]),
            "3-hop closure must preserve 4-hop ERC-4626 cycle when overlay is on USDC->sUSDC (m1 == dst)"
        );

        // Case B (`m2 == src`): overlay on protocol edge 2 (sUSDC -> USDC, +500 bps), 3-hop base path [3, 0, 1] (`USDC -> WETH -> USDC -> sUSDC`).
        let cycles_b = run_closure_overlay(
            &session,
            &[(2, true, 10_500, 10_000, 1)],
            &[0],
            false,
            10.0,
            6.0,
            true,
            1,
        );
        assert!(
            cycles_b.iter().any(|c| c.0 == vec![0, 1, 2, 3]),
            "3-hop closure must preserve 4-hop ERC-4626 cycle when overlay is on protocol sUSDC->USDC (m2 == src)"
        );
    }

    #[test]
    fn dense_48_hub_closure_build_is_fast_and_preserves_best_3hop_path() {
        // Synthetic mainnet-like topology: 48 hubs + 400 non-hub tokens, ~6,000 edges
        // (dense hub-to-hub parallel pools + star fan-out from WETH/USDC/USDT).
        let num_tokens = 448usize;
        let token_strings: Vec<String> = (0..num_tokens).map(|i| format!("T{i}")).collect();
        let token_refs: Vec<&str> = token_strings.iter().map(|s| s.as_str()).collect();
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut pool_id = 0u32;

        // Dense parallel pools among first 24 hubs (saturating >= 96 2-hop paths per pair).
        for a in 0..24u32 {
            for b in (a + 1)..24u32 {
                for p in 0..3u32 {
                    let rate = 9_900 - p * 10;
                    edges.push((a, b, pool_id, rate, 10_000, Some((10_000, 10_000))));
                    edges.push((b, a, pool_id, rate, 10_000, Some((10_000, 10_000))));
                    pool_id += 1;
                }
            }
        }
        // Connect hubs 24..48 to hubs 0..6.
        for h in 24..48u32 {
            for core in 0..6u32 {
                edges.push((h, core, pool_id, 9_850, 10_000, Some((10_000, 10_000))));
                edges.push((core, h, pool_id, 9_850, 10_000, Some((10_000, 10_000))));
                pool_id += 1;
            }
        }
        // Fan out 400 non-hub tokens from WETH (0) and USDC (1) with low rates.
        for m in 48..(num_tokens as u32) {
            edges.push((0, m, pool_id, 8_000, 10_000, Some((100, 10_000))));
            edges.push((m, 0, pool_id, 8_000, 10_000, Some((100, 10_000))));
            pool_id += 1;
            edges.push((m, 1, pool_id, 8_000, 10_000, Some((100, 10_000))));
            edges.push((1, m, pool_id, 8_000, 10_000, Some((100, 10_000))));
            pool_id += 1;
        }
        // Plant one superior 3-hop path `0 -> 50 -> 51 -> 1` with high capacity and 1.05x product!
        let winning_e1 = edges.len();
        edges.push((0, 50, pool_id, 10_200, 10_000, Some((50_000, 10_000))));
        pool_id += 1;
        let winning_e2 = edges.len();
        edges.push((50, 51, pool_id, 10_200, 10_000, Some((50_000, 10_000))));
        pool_id += 1;
        let winning_e3 = edges.len();
        edges.push((51, 1, pool_id, 10_200, 10_000, Some((50_000, 10_000))));
        pool_id += 1;
        // Closing edge 1 -> 0 so overlay can trigger it.
        let close_edge = edges.len();
        edges.push((1, 0, pool_id, 10_000, 10_000, Some((50_000, 10_000))));
        pool_id += 1;

        let session = init_session(&edges, &token_refs, pool_id, None);
        let hubs: Vec<u32> = (0..48u32).collect();
        let stats = session
            .build_frozen_closure_with_hops(&hubs, true, 3)
            .unwrap();
        let max_allowed_ms = if cfg!(debug_assertions) { 2_500.0 } else { 150.0 };
        assert!(
            stats.build_ms < max_allowed_ms,
            "48-hub 3-hop closure build took too long: {:.2}ms (limit {:.0}ms)",
            stats.build_ms,
            max_allowed_ms
        );

        let cycles = run_closure_overlay(
            &session,
            &[(close_edge as u32, true, 10_100, 10_000, 1)],
            &[0],
            false,
            10.0,
            4.0,
            true,
            1,
        );
        assert!(
            cycles
                .iter()
                .any(|c| c.0 == vec![winning_e1, winning_e2, winning_e3, close_edge]),
            "exact cutoff pruning must never drop the superior 3-hop path"
        );
    }

    #[test]
    fn hop_bucketed_collector_preserves_2hop_and_3hop_against_deep_cycles() {
        // Token 0 = WETH (funded), 1 = USDC, 2..30 = intermediate tokens.
        let token_names: Vec<String> = (0..32).map(|i| format!("t{i}")).collect();
        let token_refs: Vec<&str> = token_names.iter().map(|s| s.as_str()).collect();
        let mut edges = Vec::new();
        let mut pool_id = 0u32;

        // Active overlay trigger edge: 0 -> 1 (rate 1.005)
        let ov_edge = edges.len();
        edges.push((0, 1, pool_id, 10_000, 10_000, Some((10_000, 10_000))));
        pool_id += 1;

        // 2-hop return edge: 1 -> 0 (rate 1.002 -> 2-hop total ~1.00701, +70 bps)
        let ret_2hop = edges.len();
        edges.push((1, 0, pool_id, 10_020, 10_000, Some((10_020, 10_000))));
        pool_id += 1;

        // 3-hop return path: 1 -> 2 -> 0 (rate 1.003 * 1.003 -> 3-hop total ~1.01105, +110 bps)
        let e3_a = edges.len();
        edges.push((1, 2, pool_id, 10_030, 10_000, Some((10_030, 10_000))));
        pool_id += 1;
        let e3_b = edges.len();
        edges.push((2, 0, pool_id, 10_030, 10_000, Some((10_030, 10_000))));
        pool_id += 1;

        // Twelve distinct 4-hop paths: 1 -> m1 -> m2 -> 0 with higher raw spread (+250 bps each!)
        for k in 0..12u32 {
            let m1 = 3 + k * 2;
            let m2 = 4 + k * 2;
            edges.push((1, m1, pool_id, 10_080, 10_000, Some((10_080, 10_000))));
            pool_id += 1;
            edges.push((m1, m2, pool_id, 10_080, 10_000, Some((10_080, 10_000))));
            pool_id += 1;
            edges.push((m2, 0, pool_id, 10_080, 10_000, Some((10_080, 10_000))));
            pool_id += 1;
        }

        let session = init_session(&edges, &token_refs, pool_id, None);
        let hubs: Vec<u32> = vec![0, 1, 2];
        session
            .build_frozen_closure_with_hops(&hubs, true, 3)
            .unwrap();

        let overlays = [(ov_edge as u32, true, 10_050u32, 10_000u32, 1u8)];
        let indices: Vec<u32> = vec![overlays[0].0];
        let has_value: Vec<u8> = vec![1];
        let val_float: Vec<f64> = vec![1.005];
        let quote_float: Vec<f64> = vec![1.005];
        let role_mask: Vec<u8> = vec![1];
        let (words, offsets) = pack_u32_words(&[(10_050, 10_000, Some((10_050, 10_000)))]);
        let mut out: Vec<Vec<usize>> = Vec::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &indices,
                    has_value: &has_value,
                    val_float: &val_float,
                    quote_float: &quote_float,
                    bigint_words: &words,
                    bigint_offsets: &offsets,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    max_results: Some(8),
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&role_mask),
                    required_role_mask: 1,
                },
                |path, _, _| {
                    out.push(path.to_vec());
                    Ok(())
                },
            )
            .unwrap();

        assert!(out.len() <= 8, "emitted cycles must obey max_results=8");
        assert!(
            out.iter().any(|p| p == &vec![ov_edge, ret_2hop]),
            "2-hop short cycle must survive despite 12 higher-spread 4-hop cycles"
        );
        assert!(
            out.iter().any(|p| p == &vec![ov_edge, e3_a, e3_b]),
            "3-hop short cycle must survive despite 12 higher-spread 4-hop cycles"
        );
    }

    #[test]
    fn a11_closure_modes_abc_parity_and_hit_query_latency() {
        // Build a rich 6-hub graph with planted cycles spanning Mode A (1 overlay),
        // Mode B1 (2 disjoint overlays + 2 base paths), Mode B2a/B2b (2 adjacent overlays + 1 base path),
        // Mode B3 (2 pure overlays), Mode C1/C2/C3 (3 overlays + 0..3 base paths)!
        // Tokens: 0=WETH(funded), 1..=5=hubs.
        let tokens = ["T0", "T1", "T2", "T3", "T4", "T5"];
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut p = 0u32;
        let mut add = |u: u32, v: u32, num: u32| -> usize {
            let idx = edges.len();
            edges.push((u, v, p, num, 10_000, Some((num, 10_000))));
            p += 1;
            idx
        };

        // Base ring + chords (all slightly below 1.000 in base graph so overlays trigger them)
        let e_01_ov = add(0, 1, 9_900); // overlay 1
        let e_12_base = add(1, 2, 9_980);
        let e_23_ov = add(2, 3, 9_900); // overlay 2
        let e_30_base = add(3, 0, 9_980);
        let e_10_ov = add(1, 0, 9_900); // overlay 3 (Mode B1 pure 2-overlay [e_01_ov, e_10_ov])
        let e_12_ov = add(1, 2, 9_900); // overlay 4 (Mode B2/C1/C2/C3)
        let e_20_base = add(2, 0, 9_980);
        let e_20_ov = add(2, 0, 9_900); // overlay 5 (Mode C1 pure 3-overlay [e_01_ov, e_12_ov, e_20_ov])
        let e_30_ov = add(3, 0, 9_900); // overlay 6 (Mode C2 pure 4-overlay [e_01_ov, e_12_ov, e_23_ov, e_30_ov])

        let session = init_session(&edges, &tokens, p, None);
        session
            .build_frozen_closure_with_hops(&[0, 1, 2, 3, 4, 5], true, 3)
            .unwrap();

        let overlays = [
            (e_01_ov as u32, true, 10_300u32, 10_000u32, 1u8),
            (e_23_ov as u32, true, 10_300u32, 10_000u32, 1u8),
            (e_10_ov as u32, true, 10_250u32, 10_000u32, 1u8),
            (e_12_ov as u32, true, 10_280u32, 10_000u32, 1u8),
            (e_20_ov as u32, true, 10_260u32, 10_000u32, 1u8),
            (e_30_ov as u32, true, 10_310u32, 10_000u32, 1u8),
        ];

        let closure_cycles = run_closure_overlay(&session, &overlays, &[0], false, 10.0, 6.0, true, 1);
        let paths: HashSet<Vec<usize>> = closure_cycles.iter().map(|c| c.0.clone()).collect();

        // Mode A (1 overlay + 2-hop base): [e_01_ov, e_12_base, e_20_base]
        assert!(paths.contains(&vec![e_01_ov, e_12_base, e_20_base]), "missing Mode A cycle");
        // Mode B1 (2 pure overlays): [e_01_ov, e_10_ov]
        assert!(paths.contains(&vec![e_01_ov, e_10_ov]), "missing Mode B1 pure-overlay cycle");
        // Mode B2 (2 adjacent overlays + 1 base): [e_01_ov, e_12_ov, e_20_base]
        assert!(
            paths.contains(&vec![e_01_ov, e_12_ov, e_20_base]),
            "missing Mode B2 adjacent 2-overlay cycle"
        );
        // Mode B3 (2 disjoint overlays + 2 base): [e_01_ov, e_12_base, e_23_ov, e_30_base]
        assert!(
            paths.contains(&vec![e_01_ov, e_12_base, e_23_ov, e_30_base]),
            "missing Mode B3 disjoint 2-overlay cycle"
        );
        // Mode C1 (3 pure overlays): [e_01_ov, e_12_ov, e_20_ov]
        assert!(
            paths.contains(&vec![e_01_ov, e_12_ov, e_20_ov]),
            "missing Mode C1 pure 3-overlay cycle"
        );
        // Mode C2 (4 pure overlays): [e_01_ov, e_12_ov, e_23_ov, e_30_ov]
        assert!(
            paths.contains(&vec![e_01_ov, e_12_ov, e_23_ov, e_30_ov]),
            "missing Mode C2 pure 4-overlay cycle"
        );
        // Mode C3 (3 contiguous overlays + 1 base): [e_01_ov, e_12_ov, e_23_ov, e_30_base]
        assert!(
            paths.contains(&vec![e_01_ov, e_12_ov, e_23_ov, e_30_base]),
            "missing Mode C3 3-overlay + base cycle"
        );

        // Verify exact mathematical product & strict > min_spread_bps on every emitted cycle!
        let ov_map: FxHashMap<usize, (u32, u32)> = overlays
            .iter()
            .map(|&(idx, _, n, d, _)| (idx as usize, (n, d)))
            .collect();
        let threshold = BigUint::from(10_010u32);
        for (path, n, d) in &closure_cycles {
            let mut exp_n = BigUint::from(1u32);
            let mut exp_d = BigUint::from(1u32);
            for &eid in path {
                let (en, ed) = ov_map
                    .get(&eid)
                    .copied()
                    .unwrap_or((edges[eid].3, edges[eid].4));
                exp_n *= en;
                exp_d *= ed;
            }
            assert_eq!(n * &exp_d, &exp_n * d, "exact ratio mismatch on path {:?}", path);
            assert!(above_spread(n, d, &threshold));
        }

        // Hit query latency sanity check on a dense 48-hub graph with 20 active overlays.
        let num_tokens = 240usize;
        let t_names: Vec<String> = (0..num_tokens).map(|i| format!("H{i}")).collect();
        let t_refs: Vec<&str> = t_names.iter().map(|s| s.as_str()).collect();
        let mut d_edges = Vec::new();
        let mut dp = 0u32;
        for a in 0..24u32 {
            for b in (a + 1)..24u32 {
                for k in 0..2u32 {
                    d_edges.push((a, b, dp, 9_920 - k * 10, 10_000, Some((9_920, 10_000))));
                    d_edges.push((b, a, dp, 9_920 - k * 10, 10_000, Some((9_920, 10_000))));
                    dp += 1;
                }
            }
        }
        for h in 24..48u32 {
            for core in 0..6u32 {
                d_edges.push((h, core, dp, 9_880, 10_000, Some((9_880, 10_000))));
                d_edges.push((core, h, dp, 9_880, 10_000, Some((9_880, 10_000))));
                dp += 1;
            }
        }
        let dense_session = init_session(&d_edges, &t_refs, dp, None);
        let hubs: Vec<u32> = (0..48u32).collect();
        dense_session
            .build_frozen_closure_with_hops(&hubs, true, 3)
            .unwrap();
        // Mix of overlays spanning distinct hub pairs (0->1, 1->2, ..., 19->20) to exercise Modes A/B/C
        // without triggering a lazy table rebuild (`max_hops = 4` matches `max_base_hops = 3`).
        let dense_overlays: Vec<(u32, bool, u32, u32, u8)> = (0..20u32)
            .map(|i| (i * 2, true, 10_200 + i * 5, 10_000, 1u8))
            .collect();
        // Hit query latency check on production-shaped dense 48-hub graph with 20 active overlays
        // (`max_results = 112`, `threads = 4`, `max_hops = 4`).
        let d_indices: Vec<u32> = dense_overlays.iter().map(|o| o.0).collect();
        let d_has: Vec<u8> = dense_overlays.iter().map(|_| 1u8).collect();
        let d_vf: Vec<f64> = dense_overlays
            .iter()
            .map(|o| o.2 as f64 / o.3 as f64)
            .collect();
        let d_qf = d_vf.clone();
        let d_role: Vec<u8> = dense_overlays.iter().map(|o| o.4).collect();
        let d_specs: Vec<_> = dense_overlays
            .iter()
            .map(|o| (o.2, o.3, Some((o.2, o.3))))
            .collect();
        let (d_words, d_offsets) = pack_u32_words(&d_specs);
        let t0 = Instant::now();
        let mut dense_hits = Vec::new();
        dense_session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &d_indices,
                    has_value: &d_has,
                    val_float: &d_vf,
                    quote_float: &d_qf,
                    bigint_words: &d_words,
                    bigint_offsets: &d_offsets,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0, 1, 2],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 4,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    max_results: Some(112),
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&d_role),
                    required_role_mask: 1,
                },
                |path, n, d| {
                    dense_hits.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();
        let query_ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert!(!dense_hits.is_empty());
        let max_query_ms = if cfg!(debug_assertions) { 100.0 } else { 15.0 };
        assert!(
            query_ms < max_query_ms,
            "closure hit query took {:.2}ms (limit {:.1}ms)",
            query_ms,
            max_query_ms
        );
    }

    #[test]
    fn a12_closure_over_64_hubs_and_intra_block_new_hub_coverage() {
        // 1. 96 hubs (well above legacy 64-hub cap) in flat matrix mode + intra-block new hub #96!
        let num_tokens = 98usize;
        let t_names: Vec<String> = (0..num_tokens).map(|i| format!("H{i}")).collect();
        let t_refs: Vec<&str> = t_names.iter().map(|s| s.as_str()).collect();
        let mut edges = Vec::new();
        let mut p = 0u32;
        for h in 1..97u32 {
            edges.push((0, h, p, 9_950, 10_000, Some((9_950, 10_000))));
            p += 1;
            edges.push((h, 0, p, 9_950, 10_000, Some((9_950, 10_000))));
            p += 1;
        }
        // Connect intra-block brand-new hub 97 via 0 -> 96 -> 97 -> 0.
        let e_96_97 = edges.len();
        edges.push((96, 97, p, 9_980, 10_000, Some((9_980, 10_000))));
        p += 1;
        let e_97_0 = edges.len();
        edges.push((97, 0, p, 9_980, 10_000, Some((9_980, 10_000))));
        p += 1;

        let session = init_session(&edges, &t_refs, p, None);
        let initial_hubs: Vec<u32> = (0..96u32).collect();
        let stats = session
            .build_frozen_closure_with_hops(&initial_hubs, true, 3)
            .unwrap();
        assert_eq!(stats.hub_count, 96, "must NEVER cap at 64 hubs");

        // Intra-block overlay touches previously unseen hubs 96 and 97!
        // Lazy expansion must cover ALL 96 existing hubs + new hubs 96 & 97 (= 98 hubs total)
        // and emit the profitable 3-hop cycle `0 -> 96 -> 97 -> 0`!
        let cycles = run_closure_overlay(
            &session,
            &[(e_96_97 as u32, true, 10_500, 10_000, 1)],
            &[0],
            false,
            10.0,
            4.0,
            true,
            1,
        );
        assert!(
            cycles.iter().any(|c| c.0.contains(&e_96_97) && c.0.contains(&e_97_0)),
            "intra-block new hub cycle must be covered without 64-hub truncation"
        );
        let expanded_hubs = session.frozen_closure().unwrap().hub_tokens().len();
        assert_eq!(expanded_hubs, 98, "lazy rebuild must keep all 96 + 2 new hubs");

        // 2. Verify > FLAT_HUB_MATRIX_MAX (520 hubs) seamlessly uses FxHashMap fallback with ZERO cap!
        let big_n = FLAT_HUB_MATRIX_MAX + 8;
        let big_names: Vec<String> = (0..big_n).map(|i| format!("B{i}")).collect();
        let big_refs: Vec<&str> = big_names.iter().map(|s| s.as_str()).collect();
        let mut big_edges = Vec::new();
        let mut bp = 0u32;
        for h in 0..(big_n as u32) {
            let next = (h + 1) % (big_n as u32);
            big_edges.push((h, next, bp, 9_950, 10_000, Some((9_950, 10_000))));
            bp += 1;
            big_edges.push((next, h, bp, 9_950, 10_000, Some((9_950, 10_000))));
            bp += 1;
        }
        let big_session = init_session(&big_edges, &big_refs, bp, None);
        let big_hubs: Vec<u32> = (0..(big_n as u32)).collect();
        let big_stats = big_session
            .build_frozen_closure_with_hops(&big_hubs, true, 2)
            .unwrap();
        assert_eq!(big_stats.hub_count as usize, big_n);
        let last_edge = (big_edges.len() - 1) as u32;
        let big_cycles = run_closure_overlay(
            &big_session,
            &[(last_edge, true, 10_400, 10_000, 1)],
            &[0],
            false,
            10.0,
            4.0,
            true,
            1,
        );
        assert!(
            big_cycles.iter().any(|c| c.0.contains(&(last_edge as usize))),
            "520-hub FxHashMap fallback must find cycle on hub #{}",
            big_n - 1
        );
    }

    #[test]
    fn a13_closure_f64_boundary_and_exact_biguint_tiebreak_parity() {
        // Construct huge 10^40 rational rates differing by ±1 around min_spread_bps = 10.0
        // (ratio 1.001) — completely indistinguishable in IEEE-754 f64 (53-bit mantissa ~1e-16)!
        let huge = BigUint::from(10u32).pow(40);
        let exact_thresh_num = &huge * 10_010u32;
        let exact_thresh_den = &huge * 10_000u32;
        let just_above_num = &exact_thresh_num + 1u32; // strictly > 1.001 by 10^-44!
        let slightly_higher_num = &exact_thresh_num + 2u32; // strictly > just_above by 10^-44!
        let just_below_num = &exact_thresh_num - 1u32; // strictly < 1.001 by 10^-44!

        let push_big = |words: &mut Vec<u32>, offsets: &mut Vec<u32>, v: &BigUint| {
            words.extend_from_slice(&v.to_u32_digits());
            offsets.push(words.len() as u32);
        };

        // Edges:
        //   0: 0 -> 1 (rate 1/1) [overlay trigger]
        //   1: 1 -> 0 (rate just_below / den)     -> MUST BE REJECTED
        //   2: 1 -> 0 (rate exact_thresh / den)   -> MUST BE REJECTED (above_spread is strict `>`)
        //   3: 1 -> 0 (rate just_above / den)     -> MUST BE ADMITTED (#2)
        //   4: 1 -> 0 (rate slightly_higher / den)-> MUST BE ADMITTED (#1, beats #3 in exact tie-break!)
        let from = vec![0u32, 1, 1, 1, 1];
        let to = vec![1u32, 0, 0, 0, 0];
        let pool = vec![0u32, 1, 2, 3, 4];
        let has_value = vec![1u8; 5];
        let val_float = vec![1.0, 1.001, 1.001, 1.001, 1.001];
        let quote_float = vec![1.0, 1.001, 1.001, 1.001, 1.001];
        let mut words = Vec::new();
        let mut offsets = vec![0u32];
        let one = BigUint::from(1u32);
        // Edge 0: 1/1
        push_big(&mut words, &mut offsets, &one);
        push_big(&mut words, &mut offsets, &one);
        push_big(&mut words, &mut offsets, &one);
        push_big(&mut words, &mut offsets, &one);
        for num in [
            &just_below_num,
            &exact_thresh_num,
            &just_above_num,
            &slightly_higher_num,
        ] {
            push_big(&mut words, &mut offsets, num);
            push_big(&mut words, &mut offsets, &exact_thresh_den);
            push_big(&mut words, &mut offsets, &one);
            push_big(&mut words, &mut offsets, &one);
        }

        let mut session = JointSessionState::new();
        session
            .reset_slots_slices(crate::joint_dfs::CompactJointSlices {
                from: &from,
                to: &to,
                pool: &pool,
                has_value: &has_value,
                val_float: &val_float,
                quote_float: &quote_float,
                bigint_words: &words,
                bigint_offsets: &offsets,
                token_names: vec!["WETH".into(), "USDC".into()],
                pools_len: 5,
                signal_buys: &[],
                signal_sells: &[],
                funding_tokens: &[0],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 2.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 100.0,
                hop_tokens_per_step: 0.0,
                deadline_at_ms: f64::INFINITY,
                threads: 1,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                extra_resource_offsets: None,
                extra_resource_pools: None,
                is_protocol: None,
            })
            .unwrap();
        session
            .build_frozen_closure_with_hops(&[0, 1], true, 2)
            .unwrap();

        // Trigger overlay on edge 0 with exact rate 1/1.
        let mut ov_words = Vec::new();
        let mut ov_offsets = vec![0u32];
        push_big(&mut ov_words, &mut ov_offsets, &one);
        push_big(&mut ov_words, &mut ov_offsets, &one);
        push_big(&mut ov_words, &mut ov_offsets, &one);
        push_big(&mut ov_words, &mut ov_offsets, &one);

        let mut out = Vec::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &[0],
                    has_value: &[1],
                    val_float: &[1.0],
                    quote_float: &[1.0],
                    bigint_words: &ov_words,
                    bigint_offsets: &ov_offsets,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 2.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 4,
                    memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                    max_results: Some(10),
                    require_overlay_edge: true,
                    overlay_role_mask: None,
                    required_role_mask: 0,
                },
                |path, n, d| {
                    out.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();

        // ONLY edges 4 (+2) and 3 (+1) may survive, in exact descending BigUint order!
        assert_eq!(out.len(), 2, "must reject exact == threshold and -1, keep only +2 and +1");
        assert_eq!(out[0].0, vec![0, 4], "higher exact BigUint (+2) must rank first");
        assert_eq!(out[1].0, vec![0, 3], "lower exact BigUint (+1) must rank second");
        assert_eq!(out[0].1, slightly_higher_num);
        assert_eq!(out[1].1, just_above_num);
    }

    #[test]
    fn a14_closure_parallel_repeated_determinism_across_thread_counts() {
        let tokens: Vec<String> = (0..18).map(|i| format!("T{i}")).collect();
        let t_refs: Vec<&str> = tokens.iter().map(|s| s.as_str()).collect();
        let mut edges = Vec::new();
        let mut p = 0u32;
        for a in 0..12u32 {
            for b in (a + 1)..12u32 {
                let rate = 9_920 + ((a * 7 + b * 13) % 40);
                edges.push((a, b, p, rate, 10_000, Some((rate, 10_000))));
                edges.push((b, a, p, rate, 10_000, Some((rate, 10_000))));
                p += 1;
            }
        }
        for m in 12..18u32 {
            edges.push((0, m, p, 9_950, 10_000, Some((9_950, 10_000))));
            p += 1;
            edges.push((m, 1, p, 9_950, 10_000, Some((9_950, 10_000))));
            p += 1;
        }
        let session = init_session(&edges, &t_refs, p, None);
        let hubs: Vec<u32> = (0..12u32).collect();
        session
            .build_frozen_closure_with_hops(&hubs, true, 3)
            .unwrap();

        let overlays: Vec<(u32, bool, u32, u32, u8)> = (0..12u32)
            .map(|i| (i * 4, true, 10_180 + (i % 4) * 20, 10_000, 1u8))
            .collect();

        let run_with_threads = |threads: u32| -> (EnumerationStats, Vec<(Vec<usize>, BigUint, BigUint)>) {
            let indices: Vec<u32> = overlays.iter().map(|o| o.0).collect();
            let has_value: Vec<u8> = overlays.iter().map(|o| u8::from(o.1)).collect();
            let val_float: Vec<f64> = overlays
                .iter()
                .map(|o| o.2 as f64 / o.3 as f64)
                .collect();
            let quote_float = val_float.clone();
            let role_mask: Vec<u8> = overlays.iter().map(|o| o.4).collect();
            let word_specs: Vec<_> = overlays
                .iter()
                .map(|o| (o.2, o.3, Some((o.2, o.3))))
                .collect();
            let (words, offsets) = pack_u32_words(&word_specs);
            let mut out = Vec::new();
            let st = session
                .enumerate_with_frozen_closure_slices(
                    CompactJointOverlaySlices {
                        indices: &indices,
                        has_value: &has_value,
                        val_float: &val_float,
                        quote_float: &quote_float,
                        bigint_words: &words,
                        bigint_offsets: &offsets,
                        signal_buys: &[],
                        signal_sells: &[],
                        funding_tokens: &[0, 1],
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 6.0,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: false,
                        max_prefix_drawdown_bps: 100.0,
                        hop_tokens_per_step: 0.0,
                        deadline_at_ms: f64::INFINITY,
                        threads,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        max_results: Some(64),
                        require_overlay_edge: true,
                        overlay_role_mask: Some(&role_mask),
                        required_role_mask: 1,
                    },
                    |path, n, d| {
                        out.push((path.to_vec(), n.clone(), d.clone()));
                        Ok(())
                    },
                )
                .unwrap();
            (st, out)
        };

        let (base_stats, baseline) = run_with_threads(1);
        assert!(!baseline.is_empty());

        for threads in [1u32, 2, 4] {
            for iter in 0..10 {
                let (st, actual) = run_with_threads(threads);
                assert_eq!(
                    actual, baseline,
                    "parallel closure non-determinism detected at threads={threads} iter={iter}"
                );
                assert_eq!(st.closed, base_stats.closed);
                assert_eq!(st.phase, base_stats.phase);
            }
        }
    }

    #[test]
    fn a15_select_r3a_seats_112_to_28_parity_dedup_short_incumbent_and_reasons() {
        // Canonical route key rotation invariance.
        let r1 = vec!["e3".into(), "e1".into(), "e2".into()];
        let r2 = vec!["e1".into(), "e2".into(), "e3".into()];
        let r3 = vec!["e2".into(), "e3".into(), "e1".into()];
        assert_eq!(canonical_cycle_route_key(&r1), "e1->e2->e3");
        assert_eq!(canonical_cycle_route_key(&r2), "e1->e2->e3");
        assert_eq!(canonical_cycle_route_key(&r3), "e1->e2->e3");

        // Build 150 raw candidates:
        //  - 10 duplicate pool_set_keys
        //  - 6 reject-cache filtered (2 each of pool / overlay_watermark / route)
        //  - 120 distinct clean candidates -> scan_cap=112 truncates the last 8 as `scan_cap`!
        //  - Mix of 4/5-hop high-spread, 2-hop (some deep, some shallow), 3-hop (some deep, some shallow),
        //    plus an incumbent buried at index 100 in rotated edge order!
        let mut candidates: Vec<R3aSeatCandidateInput> = Vec::new();
        let e18 = BigUint::from(1_000_000_000_000_000_000u64);

        let mut distinct_emitted = 0usize;
        // 0..40: high-spread 4-hop shallow candidates (spread 900..860 bps, low capacity 0.1 WETH)
        for i in 0..40usize {
            candidates.push(R3aSeatCandidateInput {
                edge_ids: vec![
                    format!("h4_{i}_a"),
                    format!("h4_{i}_b"),
                    format!("h4_{i}_c"),
                    format!("h4_{i}_d"),
                ],
                pool_set_key: format!("pset_h4_{i}"),
                spread_bps: 900.0 - i as f64,
                capacity_weth: &e18 / 10u32,
                pre_filter_reason: None,
            });
            distinct_emitted += 1;
            // Insert 10 duplicate pool-set entries interspersed!
            if i < 10 {
                candidates.push(R3aSeatCandidateInput {
                    edge_ids: vec![
                        format!("h4_{i}_b"),
                        format!("h4_{i}_c"),
                        format!("h4_{i}_d"),
                        format!("h4_{i}_a"),
                    ],
                    pool_set_key: format!("pset_h4_{i}"),
                    spread_bps: 899.0 - i as f64,
                    capacity_weth: &e18 / 10u32,
                    pre_filter_reason: None,
                });
            }
        }
        // Insert 6 reject-cache entries (2 pool, 2 overlay_watermark, 2 route)
        for (k, reason) in [
            R3aFilterReason::RejectCachePool,
            R3aFilterReason::RejectCachePool,
            R3aFilterReason::RejectCacheOverlayWatermark,
            R3aFilterReason::RejectCacheOverlayWatermark,
            R3aFilterReason::RejectCacheRoute,
            R3aFilterReason::RejectCacheRoute,
        ]
        .into_iter()
        .enumerate()
        {
            candidates.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("rej_{k}_a"), format!("rej_{k}_b")],
                pool_set_key: format!("pset_rej_{k}"),
                spread_bps: 950.0,
                capacity_weth: &e18 * 10u32,
                pre_filter_reason: Some(reason),
            });
        }
        // 20 distinct 2-hop candidates (first 5 high spread/shallow, next 15 lower spread/HUGE capacity 50..190 WETH)
        for i in 0..20usize {
            let cap = if i < 5 {
                &e18 / 5u32
            } else {
                &e18 * ((i as u32) * 10)
            };
            candidates.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h2_{i}_a"), format!("h2_{i}_b")],
                pool_set_key: format!("pset_h2_{i}"),
                spread_bps: 400.0 - i as f64 * 5.0,
                capacity_weth: cap,
                pre_filter_reason: None,
            });
            distinct_emitted += 1;
        }
        // 20 distinct 3-hop candidates (first 5 high spread/shallow, next 15 deep)
        for i in 0..20usize {
            let cap = if i < 5 {
                &e18 / 5u32
            } else {
                &e18 * ((i as u32) * 8)
            };
            candidates.push(R3aSeatCandidateInput {
                edge_ids: vec![
                    format!("h3_{i}_a"),
                    format!("h3_{i}_b"),
                    format!("h3_{i}_c"),
                ],
                pool_set_key: format!("pset_h3_{i}"),
                spread_bps: 300.0 - i as f64 * 4.0,
                capacity_weth: cap,
                pre_filter_reason: None,
            });
            distinct_emitted += 1;
        }
        // 40 more 4-hop candidates including our buried incumbent at distinct #95 (rotated edge IDs!)
        let mut incumbent_orig_idx = None;
        for i in 0..40usize {
            let is_inc = distinct_emitted == 95;
            if is_inc {
                incumbent_orig_idx = Some(candidates.len());
            }
            candidates.push(R3aSeatCandidateInput {
                edge_ids: if is_inc {
                    vec!["inc_b".into(), "inc_c".into(), "inc_a".into()]
                } else {
                    vec![
                        format!("h4b_{i}_a"),
                        format!("h4b_{i}_b"),
                        format!("h4b_{i}_c"),
                        format!("h4b_{i}_d"),
                    ]
                },
                pool_set_key: format!("pset_h4b_{i}"),
                spread_bps: 100.0 - i as f64,
                capacity_weth: &e18 * (if i == 10 || i == 11 { 500u32 } else { 1u32 }),
                pre_filter_reason: None,
            });
            distinct_emitted += 1;
        }
        assert_eq!(distinct_emitted, 120);
        assert_eq!(candidates.len(), 136);
        let inc_idx = incumbent_orig_idx.unwrap() as i32;

        // Case 1: Existing incumbent pinned to Seat #1 + 112 -> 28 seats!
        let cfg = R3aSeatSelectionConfig {
            max_cycles: 28,
            distinct_scan_cap: 112,
            has_capacity: true,
            incumbent_route_keys: vec!["inc_a->inc_b->inc_c".into()],
            synthesized_incumbent: None,
        };
        let out = select_r3a_seats(&candidates, &cfg);
        assert_eq!(out.distinct_pool_count, 112);
        assert_eq!(out.selected_indices.len(), 28);
        assert_eq!(
            out.selected_indices[0], inc_idx,
            "active incumbent (matched via rotated canonical_cycle_route_key) MUST pin to Seat #1"
        );

        // Verify short-cycle protection quotas:
        //   two_hop_quota = max(6, floor(28 * 0.25)) = 7
        //   three_hop_quota = max(4, floor(28 * 0.18)) = 5
        let two_hop_selected = out
            .selected_indices
            .iter()
            .filter(|&&idx| candidates[idx as usize].edge_ids.len() == 2)
            .count();
        let three_hop_selected = out
            .selected_indices
            .iter()
            .filter(|&&idx| candidates[idx as usize].edge_ids.len() == 3)
            .count();
        assert!(
            two_hop_selected >= 7,
            "expected >= 7 2-hop seats, got {two_hop_selected}"
        );
        assert!(
            three_hop_selected >= 5,
            "expected >= 5 3-hop seats, got {three_hop_selected}"
        );

        // Verify exact filter reason accounting sums to 100% of candidates!
        let mut counts: FxHashMap<Option<R3aFilterReason>, usize> = FxHashMap::default();
        for &r in &out.filter_reasons {
            *counts.entry(r).or_insert(0) += 1;
        }
        assert_eq!(counts.get(&None).copied().unwrap_or(0), 28);
        assert_eq!(
            counts
                .get(&Some(R3aFilterReason::DuplicatePoolSet))
                .copied()
                .unwrap_or(0),
            10
        );
        assert_eq!(
            counts
                .get(&Some(R3aFilterReason::RejectCachePool))
                .copied()
                .unwrap_or(0),
            2
        );
        assert_eq!(
            counts
                .get(&Some(R3aFilterReason::RejectCacheOverlayWatermark))
                .copied()
                .unwrap_or(0),
            2
        );
        assert_eq!(
            counts
                .get(&Some(R3aFilterReason::RejectCacheRoute))
                .copied()
                .unwrap_or(0),
            2
        );
        assert_eq!(
            counts
                .get(&Some(R3aFilterReason::ScanCap))
                .copied()
                .unwrap_or(0),
            8
        );
        assert_eq!(
            counts
                .get(&Some(R3aFilterReason::SeatCap))
                .copied()
                .unwrap_or(0),
            112 - 28
        );

        // Case 2: Synthesized incumbent (absent from enumerated pool) MUST prepend as `-1` at Seat #1!
        let synth = R3aSeatCandidateInput {
            edge_ids: vec!["synth_a".into(), "synth_b".into()],
            pool_set_key: "pset_synth".into(),
            spread_bps: 50.0,
            capacity_weth: &e18 * 5u32,
            pre_filter_reason: None,
        };
        let cfg_synth = R3aSeatSelectionConfig {
            max_cycles: 28,
            distinct_scan_cap: 112,
            has_capacity: true,
            incumbent_route_keys: vec!["synth_a->synth_b".into()],
            synthesized_incumbent: Some(synth),
        };
        let out_synth = select_r3a_seats(&candidates, &cfg_synth);
        assert_eq!(out_synth.selected_indices.len(), 28);
        assert_eq!(
            out_synth.selected_indices[0], -1,
            "synthesized incumbent must pin to Seat #1 with sentinel index -1"
        );
        assert_eq!(
            out_synth
                .filter_reasons
                .iter()
                .filter(|r| r.is_none())
                .count(),
            27,
            "27 input candidates + 1 synthesized incumbent = 28 seats"
        );

        // Case 3a: Compact budget (`max_cycles = 3, has_capacity = true`) matches TS verbatim:
        //   1 deep 2-hop + 1 top-spread 2-hop (fills short_target_total=2) + 1 top-spread overall!
        let cfg_compact_cap = R3aSeatSelectionConfig {
            max_cycles: 3,
            distinct_scan_cap: 112,
            has_capacity: true,
            incumbent_route_keys: vec![],
            synthesized_incumbent: None,
        };
        let out_compact_cap = select_r3a_seats(&candidates, &cfg_compact_cap);
        assert_eq!(out_compact_cap.selected_indices.len(), 3);
        assert_eq!(
            out_compact_cap
                .selected_indices
                .iter()
                .filter(|&&idx| candidates[idx as usize].edge_ids.len() == 2)
                .count(),
            2
        );

        // Case 3b: Compact budget (`max_cycles = 3, has_capacity = false`) guarantees best 2-hop + best 3-hop!
        let cfg_compact_nocap = R3aSeatSelectionConfig {
            max_cycles: 3,
            distinct_scan_cap: 112,
            has_capacity: false,
            incumbent_route_keys: vec![],
            synthesized_incumbent: None,
        };
        let out_compact_nocap = select_r3a_seats(&candidates, &cfg_compact_nocap);
        assert_eq!(out_compact_nocap.selected_indices.len(), 3);
        assert!(out_compact_nocap
            .selected_indices
            .iter()
            .any(|&idx| candidates[idx as usize].edge_ids.len() == 2));
        assert!(out_compact_nocap
            .selected_indices
            .iter()
            .any(|&idx| candidates[idx as usize].edge_ids.len() == 3));

        // Case 3c: Compact budget (`max_cycles = 6, has_capacity = true`, short_quota=3):
        //   2 deep 2-hop + 1 top-spread 2-hop/3-hop + remaining top-spread!
        let cfg_compact_6 = R3aSeatSelectionConfig {
            max_cycles: 6,
            distinct_scan_cap: 112,
            has_capacity: true,
            incumbent_route_keys: vec![],
            synthesized_incumbent: None,
        };
        let out_compact_6 = select_r3a_seats(&candidates, &cfg_compact_6);
        assert_eq!(out_compact_6.selected_indices.len(), 6);
        assert!(
            out_compact_6
                .selected_indices
                .iter()
                .filter(|&&idx| candidates[idx as usize].edge_ids.len() <= 3)
                .count()
                >= 3
        );

        // Case 4: Exact frozen 7862c498 reference parity (`abc-frozen-7862c498.json` `frozen.seats` & `frozen.incumbent`):
        //   112 cycles `edgeIds = [i-0..i-(2 + i%4)]`, `spreadBps = 1000 - i`, `capacity = ((i*37)%109)+1`,
        //   `incumbent = "111-0->111-1->111-2->111-3->111-4"`, `max_cycles = 28`!
        let frozen_cycles: Vec<R3aSeatCandidateInput> = (0..112usize)
            .map(|i| {
                let edge_ids: Vec<String> = (0..(2 + (i % 4)))
                    .map(|j| format!("{i}-{j}"))
                    .collect();
                R3aSeatCandidateInput {
                    edge_ids,
                    pool_set_key: format!("frozen_pset_{i}"),
                    spread_bps: (1000 - i) as f64,
                    capacity_weth: BigUint::from(((i * 37) % 109) + 1),
                    pre_filter_reason: None,
                }
            })
            .collect();
        let frozen_cfg = R3aSeatSelectionConfig {
            max_cycles: 28,
            distinct_scan_cap: 112,
            has_capacity: true,
            incumbent_route_keys: vec!["111-0->111-1->111-2->111-3->111-4".into()],
            synthesized_incumbent: None,
        };
        let frozen_out = select_r3a_seats(&frozen_cycles, &frozen_cfg);
        assert_eq!(
            frozen_out.selected_indices,
            vec![
                111, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 20, 32, 38, 41, 44, 47, 50, 53,
                88, 97, 100, 103, 106
            ],
            "select_r3a_seats must match abc-frozen-7862c498.json frozen.seats + frozen.incumbent 100% verbatim!"
        );
    }
}
