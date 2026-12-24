use std::cmp::Ordering;
use std::time::Instant;

use napi::{Error, Result};
use num_bigint::BigUint;

use crate::joint_dfs::{
    fast_positive_ratio_float, validate_joint_options, CompactJointOverlaySlices, FxHashMap,
    FxHashSet, JointSessionState, RouteKey, WordRange,
};
use crate::{above_spread, deadline_expired, EnumerationStats};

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
pub(crate) struct FrozenClosureTable {
    base_revision: u64,
    hub_tokens: Vec<u32>,
    hub_set: FxHashSet<u32>,
    allow_protocol_repeats: bool,
    max_base_hops: u8,
    buckets: FxHashMap<(u32, u32), Vec<FrozenBasePath>>,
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
        self.buckets.get(&(src, dst)).map(|v| v.as_slice())
    }

    #[inline]
    #[allow(dead_code)]
    pub(crate) fn bucket_count(&self) -> usize {
        self.buckets.len()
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
            bucket_count: self.buckets.len() as u32,
            total_paths: self.total_paths as u32,
            build_ms,
        }
    }

    /// Build a frozen base-graph closure table over the dynamic hub token set `hub_tokens`.
    ///
    /// Strictly uses active base edges with `has_value == true` and positive rates, computes
    /// 1-hop, 2-hop, and 3-hop paths for every ordered pair `(src, dst) in H x H` (`src != dst`),
    /// ranks candidates by exact `BigUint` ratio descending, and enforces the P0-6 per-bucket
    /// pool diversity cap (`BUCKET_MAX_PATHS = 24`, `MAX_PATHS_PER_POOL_IN_BUCKET = 3`, with the
    /// pure 1-hop direct pool exception).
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
                allow_protocol_repeats,
                max_base_hops: clamped_max_base_hops,
                buckets: FxHashMap::default(),
                total_paths: 0,
            });
        }

        let mut is_hub = vec![false; tokens_len];
        for &h in &hubs {
            is_hub[h as usize] = true;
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

        let mut raw_buckets: FxHashMap<(u32, u32), BucketBuilder> = FxHashMap::default();
        let mut from_hubs_by_tok: Vec<Vec<(u32, Vec<u32>)>> = vec![Vec::new(); tokens_len];
        let mut to_hubs_by_tok: Vec<Vec<(u32, Vec<u32>)>> = vec![Vec::new(); tokens_len];
        let mut is_out1_of_hub = vec![false; tokens_len];
        let mut is_in1_of_hub = vec![false; tokens_len];

        // Pass 1: Hub outgoing edges -> 1-hop direct candidates + `from_hubs_by_tok` for 2/3-hop.
        let mut grouped: FxHashMap<u32, Vec<u32>> = FxHashMap::default();
        for &src in &hubs {
            grouped.clear();
            for &edge_id in &all_out[src as usize] {
                if !is_valid_base_edge(edge_id) {
                    continue;
                }
                let dst = edges[edge_id as usize].to;
                grouped.entry(dst).or_default().push(edge_id);
            }
            let mut dst_keys: Vec<u32> = grouped.keys().copied().collect();
            dst_keys.sort_unstable();
            for dst in dst_keys {
                let mut edge_ids = grouped.remove(&dst).unwrap();
                sort_edge_ids_desc(session, &mut edge_ids);
                if is_hub[dst as usize] && dst != src {
                    let builder = raw_buckets.entry((src, dst)).or_default();
                    for &eid in &edge_ids {
                        let e = &edges[eid as usize];
                        builder.direct.push(RawCandidate {
                            edges: [eid, 0, 0, 0, 0],
                            len: 1,
                            primary_pools: [e.pool, 0, 0, 0, 0],
                            ratio_f64: e.quote_float,
                            exact_only: e.quote_exact_only,
                            has_internal_token_repeat: false,
                        });
                    }
                }
                let condensed = select_diverse_pair_edges(
                    session,
                    &edge_ids,
                    PAIR_EDGE_CAP_2HOP,
                    allow_protocol_repeats,
                );
                if !condensed.is_empty() {
                    is_out1_of_hub[dst as usize] = true;
                    from_hubs_by_tok[dst as usize].push((src, condensed));
                }
            }
        }

        // Pass 2: Hub incoming edges -> `to_hubs_by_tok` for 2/3-hop.
        for &dst in &hubs {
            grouped.clear();
            for &edge_id in &all_in[dst as usize] {
                if !is_valid_base_edge(edge_id) {
                    continue;
                }
                let src_tok = edges[edge_id as usize].from;
                grouped.entry(src_tok).or_default().push(edge_id);
            }
            let mut src_keys: Vec<u32> = grouped.keys().copied().collect();
            src_keys.sort_unstable();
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
                    is_in1_of_hub[src_tok as usize] = true;
                    to_hubs_by_tok[src_tok as usize].push((dst, condensed));
                }
            }
        }

        // Pass 3: 2-hop base paths (`src -> m -> dst`).
        // All 2-hop paths with `src != dst` are guaranteed simple (`m != src && m != dst`).
        if clamped_max_base_hops >= 2 {
        for m in 0..tokens_len {
            if !is_out1_of_hub[m] || !is_in1_of_hub[m] {
                continue;
            }
            let from_list = &from_hubs_by_tok[m];
            let to_list = &to_hubs_by_tok[m];
            for (src, edges_1) in from_list {
                for (dst, edges_2) in to_list {
                    if src == dst {
                        continue;
                    }
                    let builder = raw_buckets.entry((*src, *dst)).or_default();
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
                                ratio_f64: if exact_only { f64::NAN } else { prod },
                                exact_only,
                                has_internal_token_repeat: false,
                            });
                        }
                    }
                }
            }
        }
        }

        // Compact any populated 2-hop buckets before Pass 4 so `cutoff_ratio_f64` bounds
        // are active immediately when evaluating 3-hop combinations.
        if clamped_max_base_hops >= 3 {
            for builder in raw_buckets.values_mut() {
                if builder.multi.len() >= BUCKET_MAX_PATHS {
                    builder.compact_multi();
                }
            }
        }

        let mut hub_idx_of = vec![u16::MAX; tokens_len];
        for (idx, &h) in hubs.iter().enumerate() {
            hub_idx_of[h as usize] = idx as u16;
        }
        let h_len = hubs.len();

        // Pass 4: 3-hop base paths (`src -> m1 -> m2 -> dst`) using flat `h_len x h_len` indexing
        // (zero HashMap lookups inside the hot `(src, dst)` inner loop!).
        if clamped_max_base_hops >= 3 {
            let mut flat_builders: Vec<BucketBuilder> = (0..(h_len * h_len))
                .map(|_| BucketBuilder::default())
                .collect();
            for ((src, dst), b) in raw_buckets.drain() {
                let si = hub_idx_of[src as usize] as usize;
                let di = hub_idx_of[dst as usize] as usize;
                flat_builders[si * h_len + di] = b;
            }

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

            let mut from_hubs_3hop: Vec<Vec<(u32, usize, f64, bool, Vec<u32>)>> =
                Vec::with_capacity(tokens_len);
            let mut to_hubs_3hop: Vec<Vec<(u32, usize, f64, bool, Vec<u32>)>> =
                Vec::with_capacity(tokens_len);
            for t in 0..tokens_len {
                if is_out1_of_hub[t] {
                    let list = from_hubs_by_tok[t]
                        .iter()
                        .map(|(src, full)| {
                            let tr = trim_for_3hop(session, full, allow_protocol_repeats);
                            let (mq, ex) = summarize_trimmed(&tr);
                            (*src, hub_idx_of[*src as usize] as usize, mq, ex, tr)
                        })
                        .filter(|x| !x.4.is_empty())
                        .collect();
                    from_hubs_3hop.push(list);
                } else {
                    from_hubs_3hop.push(Vec::new());
                }
                if is_in1_of_hub[t] {
                    let list = to_hubs_by_tok[t]
                        .iter()
                        .map(|(dst, full)| {
                            let tr = trim_for_3hop(session, full, allow_protocol_repeats);
                            let (mq, ex) = summarize_trimmed(&tr);
                            (*dst, hub_idx_of[*dst as usize] as usize, mq, ex, tr)
                        })
                        .filter(|x| !x.4.is_empty())
                        .collect();
                    to_hubs_3hop.push(list);
                } else {
                    to_hubs_3hop.push(Vec::new());
                }
            }

            for m1 in 0..tokens_len {
                if !is_out1_of_hub[m1] {
                    continue;
                }
                let from_list = &from_hubs_3hop[m1];
                if from_list.is_empty() {
                    continue;
                }
                grouped.clear();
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
                    continue;
                }
                let m1_u32 = m1 as u32;
                let mut raw_m2_keys: Vec<u32> = grouped.keys().copied().collect();
                raw_m2_keys.sort_unstable();

                let mut hub_bridges: Vec<(u32, f64, bool, Vec<u32>)> = Vec::new();
                let mut non_hub_bridges: Vec<(u32, f64, f64, bool, Vec<u32>)> = Vec::new();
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
                        non_hub_bridges.push((m2, best_val, max_b_q, b_exact, bridge_edges));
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

                for (m2, max_b_q, b_exact, bridge_edges) in hub_bridges.into_iter().chain(
                    non_hub_bridges
                        .into_iter()
                        .map(|(m2, _, mq, ex, br)| (m2, mq, ex, br)),
                ) {
                    let to_list = &to_hubs_3hop[m2 as usize];
                    if to_list.is_empty() {
                        continue;
                    }
                    for (src, src_hi, max_e1_q, e1_exact, edges_1) in from_list {
                        let repeat_m2_src = m2 == *src;
                        if repeat_m2_src && !allow_protocol_repeats {
                            continue;
                        }
                        let prefix_upper = *max_e1_q * max_b_q;
                        let prefix_exact = *e1_exact || b_exact;
                        let row_base = *src_hi * h_len;
                        for (dst, dst_hi, max_e3_q, e3_exact, edges_3) in to_list {
                            if src_hi == dst_hi {
                                continue;
                            }
                            let repeat_m1_dst = m1_u32 == *dst;
                            if repeat_m1_dst && !allow_protocol_repeats {
                                continue;
                            }
                            let builder = &mut flat_builders[row_base + *dst_hi];
                            let cutoff_3hop = builder.cutoff_ratio_f64[multi_len_bucket(3)];
                            if !prefix_exact
                                && !*e3_exact
                                && cutoff_3hop > 0.0
                                && !(prefix_upper * *max_e3_q >= cutoff_3hop)
                            {
                                continue;
                            }
                            let has_internal_repeat = repeat_m2_src || repeat_m1_dst;
                            emit_3hop_combinations(
                                session,
                                edges_1,
                                &bridge_edges,
                                edges_3,
                                repeat_m1_dst,
                                has_internal_repeat,
                                builder,
                            );
                        }
                    }
                }
            }

            for (idx, b) in flat_builders.into_iter().enumerate() {
                if !b.direct.is_empty() || !b.multi.is_empty() {
                    let si = idx / h_len;
                    let di = idx % h_len;
                    raw_buckets.insert((hubs[si], hubs[di]), b);
                }
            }
        }

        // Pass 4b: 4-hop and 5-hop base paths via bounded iterative frontier DP (only when maxHops >= 5).
        if clamped_max_base_hops >= 4 {
            synthesize_4_and_5_hop_paths(
                session,
                &is_hub,
                &is_out1_of_hub,
                &is_in1_of_hub,
                &from_hubs_by_tok,
                &to_hubs_by_tok,
                allow_protocol_repeats,
                clamped_max_base_hops >= 5,
                &mut raw_buckets,
            );
        }

        // Pass 5: Exact BigUint materialization, descending sort, and P0-6 pool-diversity selection.
        let mut buckets: FxHashMap<(u32, u32), Vec<FrozenBasePath>> =
            FxHashMap::with_capacity_and_hasher(raw_buckets.len(), Default::default());
        let mut total_paths = 0usize;

        for ((src, dst), builder) in raw_buckets {
            let selected = finalize_bucket(session, src, dst, builder);
            if !selected.is_empty() {
                total_paths += selected.len();
                buckets.insert((src, dst), selected);
            }
        }

        Ok(Self {
            base_revision: session.base_revision(),
            hub_tokens: hubs,
            hub_set,
            allow_protocol_repeats,
            max_base_hops: clamped_max_base_hops,
            buckets,
            total_paths,
        })
    }

    /// Rank base-graph conflict pool indices by weighted frequency and top-rank across the top-4
    /// paths of every `(src, dst)` bucket, returning up to `max_pools` unique pool indices.
    pub(crate) fn core_pool_indices(&self, max_pools: usize) -> Vec<u32> {
        if max_pools == 0 || self.buckets.is_empty() {
            return Vec::new();
        }
        // (weighted_score, frequency, best_rank)
        let mut scores: FxHashMap<u32, (u64, u32, u8)> = FxHashMap::default();
        for paths in self.buckets.values() {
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
    pools: Vec<u32>,
    num: BigUint,
    den: BigUint,
    has_val: bool,
    val_num: BigUint,
    val_den: BigUint,
    quote_float: f64,
    quote_exact_only: bool,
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

struct ClosureCycleCollector<'a, F>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    session: &'a JointSessionState,
    funding_set: &'a FxHashSet<u32>,
    funding_empty: bool,
    threshold: &'a BigUint,
    prefix_pruning_enabled: bool,
    prefix_floor: &'a BigUint,
    overlay_by_idx: &'a FxHashMap<u32, usize>,
    active_overlays: &'a [OverlayEdge],
    victim_tokens: &'a FxHashSet<u32>,
    allow_repeated_tokens: bool,
    allow_protocol_repeats: bool,
    effective_required_mask: u8,
    max_results_cap: Option<usize>,
    emitted_keys: FxHashSet<RouteKey>,
    best_by_pool_set: [FxHashMap<Vec<u32>, (Vec<usize>, BigUint, BigUint, f64)>; HOP_BUCKET_COUNT],
    min_kept_ratio: [f64; HOP_BUCKET_COUNT],
    joins: u64,
    closed: u64,
    emit: F,
}

impl<'a, F> ClosureCycleCollector<'a, F>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    #[inline]
    fn min_kept_floor_for_hops(&self, hops: usize) -> f64 {
        if let Some(cap) = self.max_results_cap {
            let bucket_idx = hop_bucket_index(hops);
            let bucket_cap = cap.max(4);
            if self.best_by_pool_set[bucket_idx].len() >= bucket_cap {
                return self.min_kept_ratio[bucket_idx] * 0.9999;
            }
        }
        0.0
    }

    #[inline]
    fn min_kept_floor_in_range(&self, min_hops: usize, max_hops: usize) -> f64 {
        if self.max_results_cap.is_none() || min_hops > max_hops {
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

    fn passes_prefix_pruning(&self, raw_edges: &[u32]) -> bool {
        if !self.prefix_pruning_enabled {
            return true;
        }
        let k = raw_edges.len();
        if k <= 2 || k > 6 {
            return true;
        }
        let edges = self.session.edges();
        let words = self.session.bigint_words();
        let one = BigUint::from(1u32);
        let mut vn: Vec<BigUint> = Vec::with_capacity(k);
        let mut vd: Vec<BigUint> = Vec::with_capacity(k);
        let mut is_active_victim = [false; 6];

        for (i, &eid) in raw_edges.iter().enumerate() {
            if let Some(&ov_pos) = self.overlay_by_idx.get(&eid) {
                let ov = &self.active_overlays[ov_pos];
                is_active_victim[i] = (ov.role & 1) != 0;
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
                || self.victim_tokens.contains(&open_start)
                || self.victim_tokens.contains(&open_end)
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

        // Memoized contiguous-arc reachability `memo[start][len]`:
        // 0 = unknown, 1 = pruned/unreachable, 2 = reaches full length `k` within drawdown floor.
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
            if can_expand(s, 2, k, &vn, &vd, self.prefix_floor, &mut memo) {
                return true;
            }
        }
        false
    }
    fn admit_cycle(
        &mut self,
        raw_edges: &[u32],
        role_mask: u8,
        num: &BigUint,
        den: &BigUint,
    ) -> Result<()> {
        if (role_mask & self.effective_required_mask) != self.effective_required_mask {
            return Ok(());
        }
        self.joins += 1;
        if !above_spread(num, den, self.threshold) {
            return Ok(());
        }
        let k = raw_edges.len();
        if k < 2 {
            return Ok(());
        }
        if !self.passes_prefix_pruning(raw_edges) {
            return Ok(());
        }

        let edges = self.session.edges();
        // Detect whether any token repeats around the cycle.
        let mut has_token_repeat = false;
        if !self.allow_repeated_tokens {
            'repeat_scan: for i in 0..k {
                let ti = edges[raw_edges[i] as usize].from;
                for j in (i + 1)..k {
                    if edges[raw_edges[j] as usize].from == ti {
                        has_token_repeat = true;
                        break 'repeat_scan;
                    }
                }
            }
            if has_token_repeat && !self.allow_protocol_repeats {
                return Ok(());
            }
        }

        let mut rotated: Vec<usize> = Vec::with_capacity(k);
        if self.funding_empty {
            // Pick canonical start index (smallest edge ID) unless protocol-repeat requires a
            // different valid rotation.
            let mut best_start = 0usize;
            for s in 1..k {
                if raw_edges[s] < raw_edges[best_start] {
                    best_start = s;
                }
            }
            let try_starts = if has_token_repeat { 0..k } else { best_start..(best_start + 1) };
            for offset_idx in try_starts {
                let start = if has_token_repeat {
                    (best_start + offset_idx) % k
                } else {
                    offset_idx
                };
                rotated.clear();
                for step in 0..k {
                    rotated.push(raw_edges[(start + step) % k] as usize);
                }
                if has_token_repeat && !is_protocol_repeat_eligible_closure(self.session, &rotated)
                {
                    continue;
                }
                self.record_rotation(&rotated, num, den)?;
                if has_token_repeat {
                    break;
                }
            }
            return Ok(());
        }

        // Non-empty funding set: emit every valid rotation whose starting token is funded.
        for start in 0..k {
            let start_tok = edges[raw_edges[start] as usize].from;
            if !self.funding_set.contains(&start_tok) {
                continue;
            }
            rotated.clear();
            for step in 0..k {
                rotated.push(raw_edges[(start + step) % k] as usize);
            }
            if has_token_repeat && !is_protocol_repeat_eligible_closure(self.session, &rotated) {
                continue;
            }
            self.record_rotation(&rotated, num, den)?;
        }
        Ok(())
    }

    fn record_rotation(&mut self, rotated: &[usize], num: &BigUint, den: &BigUint) -> Result<()> {
        let key = RouteKey::from_slice(rotated);
        if !self.emitted_keys.insert(key) {
            return Ok(());
        }
        self.closed += 1;

        let Some(cap) = self.max_results_cap else {
            return (self.emit)(rotated, num, den);
        };

        let bucket_idx = hop_bucket_index(rotated.len());
        let bucket_cap = cap.max(4);
        let ratio = fast_positive_ratio_float(num, den);
        if self.best_by_pool_set[bucket_idx].len() >= bucket_cap
            && ratio.is_finite()
            && ratio < self.min_kept_ratio[bucket_idx] * 0.9999
        {
            return Ok(());
        }

        let edges = self.session.edges();
        let mut pool_key: Vec<u32> = Vec::with_capacity(rotated.len() * 2);
        for &idx in rotated {
            pool_key.push(edges[idx].pool);
            if self.session.has_extra_resources() {
                pool_key.extend_from_slice(self.session.extra_resources_of(idx));
            }
        }
        pool_key.sort_unstable();
        pool_key.dedup();

        let bucket = &mut self.best_by_pool_set[bucket_idx];
        match bucket.get_mut(&pool_key) {
            Some(prev) => {
                if (num * &prev.2) > (&prev.1 * den) {
                    *prev = (rotated.to_vec(), num.clone(), den.clone(), ratio);
                }
            }
            None => {
                bucket.insert(pool_key, (rotated.to_vec(), num.clone(), den.clone(), ratio));
                if bucket.len() >= bucket_cap * 4 {
                    let mut entries: Vec<_> = bucket.drain().collect();
                    entries.sort_by(|a, b| {
                        b.1 .3
                            .partial_cmp(&a.1 .3)
                            .unwrap_or(Ordering::Equal)
                    });
                    entries.truncate(bucket_cap);
                    self.min_kept_ratio[bucket_idx] =
                        entries.last().map(|e| e.1 .3).unwrap_or(0.0);
                    for (k, v) in entries {
                        bucket.insert(k, v);
                    }
                }
            }
        }
        Ok(())
    }

    fn flush(mut self) -> Result<(u64, u64)> {
        if let Some(cap) = self.max_results_cap {
            let mut sorted_buckets: [Vec<(Vec<usize>, BigUint, BigUint, f64)>; HOP_BUCKET_COUNT] =
                std::array::from_fn(|_| Vec::new());
            for (b_idx, bucket_map) in self.best_by_pool_set.iter_mut().enumerate() {
                let mut list: Vec<(Vec<usize>, BigUint, BigUint, f64)> =
                    std::mem::take(bucket_map).into_values().collect();
                list.sort_by(|a, b| {
                    let lhs = &a.1 * &b.2;
                    let rhs = &b.1 * &a.2;
                    rhs.cmp(&lhs)
                        .then_with(|| a.0.len().cmp(&b.0.len()))
                        .then_with(|| a.0.cmp(&b.0))
                });
                sorted_buckets[b_idx] = list;
            }

            // Emit round-robin across hop buckets (2-hop, 3-hop, 4-hop, 5..=6-hop) up to `cap`
            // so higher raw-spread 5..=6-hop cycles can never evict 2-hop / 3-hop short cycles.
            let mut emitted = 0usize;
            let mut rank = 0usize;
            while emitted < cap {
                let mut progressed = false;
                for bucket_list in &sorted_buckets {
                    if let Some((path, n, d, _)) = bucket_list.get(rank) {
                        (self.emit)(path, n, d)?;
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
        }
        Ok((self.joins, self.closed))
    }
}

/// Join active overlay edges against a precomputed `FrozenClosureTable` via Modes A, B, and C.
///
/// - **Mode A**: 1 active overlay edge + 1/2/3-hop frozen base path (2..=4 hops)
/// - **Mode B**: 2 disjoint overlay edges + 0/1/2-hop frozen base path (direct, chained, or
///   bridged two 1-hop base paths; 2..=4 hops)
/// - **Mode C**: Pure overlay 3-hop & 4-hop cycles plus 3-overlay + 1-hop base 4-hop cycles
pub(crate) fn enumerate_with_frozen_closure_slices<F>(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    overlay: CompactJointOverlaySlices<'_>,
    emit: F,
) -> Result<EnumerationStats>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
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

    // Every slot mentioned in the overlay (both `has_value == 0` disabled slots AND `has_value == 1`
    // active/passive overrides) is masked out of the frozen base table so stale pre-victim base
    // quotes can NEVER leak into a joined cycle.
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
                pools,
                num,
                den,
                has_val,
                val_num,
                val_den,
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

    let max_hops = (overlay.max_hops as usize).min(6);
    let threshold = BigUint::from((10_000.0 + overlay.min_spread_bps) as u64);
    let prefix_floor = BigUint::from((10_000.0 - overlay.max_prefix_drawdown_bps).max(0.0) as u64);
    let min_ratio_f64 = (10_000.0 + overlay.min_spread_bps) / 10_000.0;
    let float_threshold = min_ratio_f64 * FLOAT_SPREAD_SLACK;
    let float_break_threshold = min_ratio_f64 * FLOAT_EARLY_BREAK_MARGIN;
    let allow_repeated_pools = overlay.allow_repeated_pools;
    let allow_repeated_tokens = overlay.allow_repeated_tokens;
    let allow_protocol_repeats = overlay.allow_protocol_repeats;
    let effective_required_mask: u8 = if overlay.required_role_mask != 0 {
        overlay.required_role_mask
    } else if overlay.require_overlay_edge {
        1
    } else {
        0
    };

    let mut collector = ClosureCycleCollector {
        session,
        funding_set: &funding_set,
        funding_empty: overlay.funding_empty,
        threshold: &threshold,
        prefix_pruning_enabled: overlay.prefix_pruning_enabled,
        prefix_floor: &prefix_floor,
        overlay_by_idx: &overlay_by_idx,
        active_overlays: &active_overlays,
        victim_tokens: &victim_tokens,
        allow_repeated_tokens,
        allow_protocol_repeats,
        effective_required_mask,
        max_results_cap: overlay.max_results.filter(|&k| k > 0).map(|k| k as usize),
        emitted_keys: FxHashSet::default(),
        best_by_pool_set: std::array::from_fn(|_| FxHashMap::default()),
        min_kept_ratio: [0.0; HOP_BUCKET_COUNT],
        joins: 0,
        closed: 0,
        emit,
    };

    let mut expanded: u64 = 0;
    let mut next_deadline_check: u64 = 512;
    let mut deadline_hit = false;

    // -------------------------------------------------------------------------
    // Mode A: 1 Overlay Edge + 1/2/3-hop Frozen Base Path (2..=4 hops)
    // -------------------------------------------------------------------------
    'mode_a: for e in &active_overlays {
        if (e.role & effective_required_mask) != effective_required_mask {
            continue;
        }
        let Some(bucket) = table.bucket(e.to, e.from) else {
            continue;
        };
        let a_break = float_break_threshold
            .max(collector.min_kept_floor_in_range(2, max_hops) * FLOAT_EARLY_BREAK_MARGIN);
        if !e.quote_exact_only && !bucket.is_empty() && !bucket[0].exact_only {
            let upper = e.quote_float * bucket[0].ratio_f64;
            if upper.is_finite() && upper > 0.0 && upper < a_break {
                continue;
            }
        }
        for p in bucket {
            expanded += 1;
            if expanded >= next_deadline_check {
                next_deadline_check = expanded + 512;
                if deadline_expired(overlay.deadline_at_ms) {
                    deadline_hit = true;
                    break 'mode_a;
                }
            }
            let total_hops = 1 + (p.len as usize);
            if total_hops > max_hops {
                continue;
            }
            if !allow_repeated_tokens && !allow_protocol_repeats && p.has_internal_token_repeat {
                continue;
            }
            if p.uses_any_edge(&stale_or_disabled_base_edges) {
                continue;
            }
            if !allow_repeated_pools && pools_conflict(&e.pools, &p.pools) {
                continue;
            }
            if !allow_repeated_tokens && !allow_protocol_repeats {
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
            // P0-6: fast O(1) funding token check (p.tokens already covers e.to, all inter, e.from).
            if !overlay.funding_empty && !p.touches_any_token(&funding_set) {
                continue;
            }
            if !e.quote_exact_only && !p.exact_only {
                let prod = e.quote_float * p.ratio_f64;
                if prod.is_finite() && prod > 0.0 {
                    if prod < a_break {
                        // Bucket is strictly sorted descending by exact BigUint ratio.
                        break;
                    }
                    let a_floor = float_threshold
                        .max(collector.min_kept_floor_for_hops(total_hops) * FLOAT_SPREAD_SLACK);
                    if prod < a_floor {
                        continue;
                    }
                }
            }
            let num = &e.num * &p.num;
            let den = &e.den * &p.den;
            let mut cycle = [0u32; 6];
            cycle[0] = e.idx;
            for i in 0..(p.len as usize) {
                cycle[1 + i] = p.edge_indices[i];
            }
            collector.admit_cycle(&cycle[..total_hops], e.role, &num, &den)?;
        }
    }

    // -------------------------------------------------------------------------
    // Mode B: 2 Disjoint Overlay Edges + 0/1/2-hop Frozen Base Path (2..=4 hops)
    // -------------------------------------------------------------------------
    let ov_len = active_overlays.len();
    if !deadline_hit {
        let mut pair_checks: u64 = 0;
        'mode_b: for i in 0..ov_len {
            let e1 = &active_overlays[i];
            for j in (i + 1)..ov_len {
                pair_checks += 1;
                if (expanded >= next_deadline_check || (pair_checks & 511) == 0)
                    && deadline_expired(overlay.deadline_at_ms)
                {
                    deadline_hit = true;
                    break 'mode_b;
                }
                if expanded >= next_deadline_check {
                    next_deadline_check = expanded + 512;
                }
                let e2 = &active_overlays[j];
                let pair_role = e1.role | e2.role;
                if (pair_role & effective_required_mask) != effective_required_mask {
                    continue;
                }
                if !allow_repeated_pools && pools_conflict(&e1.pools, &e2.pools) {
                    continue;
                }

                let pair_f = e1.quote_float * e2.quote_float;
                let pair_exact_only = e1.quote_exact_only
                    || e2.quote_exact_only
                    || !pair_f.is_finite()
                    || pair_f <= 0.0;
                let mut pair_exact: Option<(BigUint, BigUint)> = None;

                if e1.to == e2.from && e2.to == e1.from {
                    // B1: Direct 2-hop pure overlay cycle `[e1, e2]`.
                    expanded += 1;
                    if overlay.funding_empty
                        || funding_set.contains(&e1.from)
                        || funding_set.contains(&e1.to)
                    {
                        let b1_floor = float_threshold
                            .max(collector.min_kept_floor_for_hops(2) * FLOAT_SPREAD_SLACK);
                        let skip_float = !pair_exact_only && pair_f < b1_floor;
                        if !skip_float {
                            let (pn, pd) = pair_exact
                                .get_or_insert_with(|| (&e1.num * &e2.num, &e1.den * &e2.den));
                            collector.admit_cycle(&[e1.idx, e2.idx], pair_role, pn, pd)?;
                        }
                    }
                } else if e1.to == e2.from && e2.to != e1.from {
                    // B2a: Chained `e1 -> e2 -> P` (`P: e2.to -> e1.from`, 1 or 2 base hops).
                    if max_hops >= 3 {
                        if let Some(bucket) = table.bucket(e2.to, e1.from) {
                            let b2_break = float_break_threshold.max(
                                collector.min_kept_floor_in_range(3, max_hops)
                                    * FLOAT_EARLY_BREAK_MARGIN,
                            );
                            if !pair_exact_only && !bucket.is_empty() && !bucket[0].exact_only {
                                let upper = pair_f * bucket[0].ratio_f64;
                                if upper.is_finite() && upper > 0.0 && upper < b2_break {
                                    continue;
                                }
                            }
                            let shared_mid = e1.to;
                            let mid_funded =
                                !overlay.funding_empty && funding_set.contains(&shared_mid);
                            for p in bucket {
                                expanded += 1;
                                if expanded >= next_deadline_check {
                                    next_deadline_check = expanded + 512;
                                    if deadline_expired(overlay.deadline_at_ms) {
                                        deadline_hit = true;
                                        break 'mode_b;
                                    }
                                }
                                let total_hops = 2 + (p.len as usize);
                                if total_hops > max_hops {
                                    continue;
                                }
                                if !allow_repeated_tokens
                                    && !allow_protocol_repeats
                                    && p.has_internal_token_repeat
                                {
                                    continue;
                                }
                                if p.uses_any_edge(&stale_or_disabled_base_edges) {
                                    continue;
                                }
                                if !allow_repeated_pools
                                    && (pools_conflict(&e1.pools, &p.pools)
                                        || pools_conflict(&e2.pools, &p.pools))
                                {
                                    continue;
                                }
                                if !allow_repeated_tokens && !allow_protocol_repeats {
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
                                if !overlay.funding_empty
                                    && !mid_funded
                                    && !p.touches_any_token(&funding_set)
                                {
                                    continue;
                                }
                                if !pair_exact_only && !p.exact_only {
                                    let prod = pair_f * p.ratio_f64;
                                    if prod.is_finite() && prod > 0.0 {
                                        if prod < b2_break {
                                            break;
                                        }
                                        let b2_floor = float_threshold.max(
                                            collector.min_kept_floor_for_hops(total_hops)
                                                * FLOAT_SPREAD_SLACK,
                                        );
                                        if prod < b2_floor {
                                            continue;
                                        }
                                    }
                                }
                                let (pn, pd) = pair_exact
                                    .get_or_insert_with(|| (&e1.num * &e2.num, &e1.den * &e2.den));
                                let num = &*pn * &p.num;
                                let den = &*pd * &p.den;
                                let mut cycle = [0u32; 6];
                                cycle[0] = e1.idx;
                                cycle[1] = e2.idx;
                                for k in 0..(p.len as usize) {
                                    cycle[2 + k] = p.edge_indices[k];
                                }
                                collector.admit_cycle(
                                    &cycle[..total_hops],
                                    pair_role,
                                    &num,
                                    &den,
                                )?;
                            }
                        }
                    }
                } else if e2.to == e1.from && e1.to != e2.from {
                    // B2b: Chained `e2 -> e1 -> P` (`P: e1.to -> e2.from`, 1 or 2 base hops).
                    if max_hops >= 3 {
                        if let Some(bucket) = table.bucket(e1.to, e2.from) {
                            let b2_break = float_break_threshold.max(
                                collector.min_kept_floor_in_range(3, max_hops)
                                    * FLOAT_EARLY_BREAK_MARGIN,
                            );
                            if !pair_exact_only && !bucket.is_empty() && !bucket[0].exact_only {
                                let upper = pair_f * bucket[0].ratio_f64;
                                if upper.is_finite() && upper > 0.0 && upper < b2_break {
                                    continue;
                                }
                            }
                            let shared_mid = e2.to;
                            let mid_funded =
                                !overlay.funding_empty && funding_set.contains(&shared_mid);
                            for p in bucket {
                                expanded += 1;
                                if expanded >= next_deadline_check {
                                    next_deadline_check = expanded + 512;
                                    if deadline_expired(overlay.deadline_at_ms) {
                                        deadline_hit = true;
                                        break 'mode_b;
                                    }
                                }
                                let total_hops = 2 + (p.len as usize);
                                if total_hops > max_hops {
                                    continue;
                                }
                                if !allow_repeated_tokens
                                    && !allow_protocol_repeats
                                    && p.has_internal_token_repeat
                                {
                                    continue;
                                }
                                if p.uses_any_edge(&stale_or_disabled_base_edges) {
                                    continue;
                                }
                                if !allow_repeated_pools
                                    && (pools_conflict(&e1.pools, &p.pools)
                                        || pools_conflict(&e2.pools, &p.pools))
                                {
                                    continue;
                                }
                                if !allow_repeated_tokens && !allow_protocol_repeats {
                                    let mut token_hit = false;
                                    for k in 0..(p.inter_len as usize) {
                                        let tok = p.intermediate_tokens[k];
                                        if tok == e2.from || tok == shared_mid || tok == e1.to {
                                            token_hit = true;
                                            break;
                                        }
                                    }
                                    if token_hit {
                                        continue;
                                    }
                                }
                                if !overlay.funding_empty
                                    && !mid_funded
                                    && !p.touches_any_token(&funding_set)
                                {
                                    continue;
                                }
                                if !pair_exact_only && !p.exact_only {
                                    let prod = pair_f * p.ratio_f64;
                                    if prod.is_finite() && prod > 0.0 {
                                        if prod < b2_break {
                                            break;
                                        }
                                        let b2_floor = float_threshold.max(
                                            collector.min_kept_floor_for_hops(total_hops)
                                                * FLOAT_SPREAD_SLACK,
                                        );
                                        if prod < b2_floor {
                                            continue;
                                        }
                                    }
                                }
                                let (pn, pd) = pair_exact
                                    .get_or_insert_with(|| (&e1.num * &e2.num, &e1.den * &e2.den));
                                let num = &*pn * &p.num;
                                let den = &*pd * &p.den;
                                let mut cycle = [0u32; 6];
                                cycle[0] = e2.idx;
                                cycle[1] = e1.idx;
                                for k in 0..(p.len as usize) {
                                    cycle[2 + k] = p.edge_indices[k];
                                }
                                collector.admit_cycle(
                                    &cycle[..total_hops],
                                    pair_role,
                                    &num,
                                    &den,
                                )?;
                            }
                        }
                    }
                } else if max_hops >= 4 {
                    // B3: Bridged `e1(u1->v1) -> p1(v1->u2) -> e2(u2->v2) -> p2(v2->u1)` (`2 + p1.len + p2.len <= max_hops`).
                    if !allow_repeated_tokens
                        && !allow_protocol_repeats
                        && (e1.from == e2.from || e1.to == e2.to)
                    {
                        continue;
                    }
                    let (Some(b1), Some(b2)) =
                        (table.bucket(e1.to, e2.from), table.bucket(e2.to, e1.from))
                    else {
                        continue;
                    };
                    if b1.is_empty() || b2.is_empty() {
                        continue;
                    }
                    let b3_break = float_break_threshold.max(
                        collector.min_kept_floor_in_range(4, max_hops) * FLOAT_EARLY_BREAK_MARGIN,
                    );
                    let b2_top_exact_only = b2[0].exact_only;
                    let b2_top_ratio = b2[0].ratio_f64;
                    if !pair_exact_only && !b1[0].exact_only && !b2_top_exact_only {
                        let upper = pair_f * b1[0].ratio_f64 * b2_top_ratio;
                        if upper.is_finite() && upper > 0.0 && upper < b3_break {
                            continue;
                        }
                    }
                    let max_bridge_len = max_hops - 3;
                    let endpoints_funded = overlay.funding_empty
                        || funding_set.contains(&e1.from)
                        || funding_set.contains(&e1.to)
                        || funding_set.contains(&e2.from)
                        || funding_set.contains(&e2.to);

                    let valid_bridge = |p: &FrozenBasePath| -> bool {
                        if (p.len as usize) > max_bridge_len
                            || p.uses_any_edge(&stale_or_disabled_base_edges)
                        {
                            return false;
                        }
                        if !allow_repeated_tokens
                            && !allow_protocol_repeats
                            && p.has_internal_token_repeat
                        {
                            return false;
                        }
                        if !allow_repeated_pools
                            && (pools_conflict(&e1.pools, &p.pools)
                                || pools_conflict(&e2.pools, &p.pools))
                        {
                            return false;
                        }
                        if !allow_repeated_tokens && !allow_protocol_repeats {
                            for k in 0..(p.inter_len as usize) {
                                let tok = p.intermediate_tokens[k];
                                if tok == e1.from || tok == e1.to || tok == e2.from || tok == e2.to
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
                        if !pair_exact_only && !p.exact_only && !b2_top_exact_only {
                            let upper = pair_f * p.ratio_f64 * b2_top_ratio;
                            if upper.is_finite() && upper > 0.0 && upper < b3_break {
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
                            if upper.is_finite() && upper > 0.0 && upper < b3_break {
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

                    for a_idx in 0..top_p1_len {
                        let p1 = top_p1[a_idx].unwrap();
                        if !pair_exact_only && !p1.exact_only && !first_p2.exact_only {
                            let upper = pair_f * p1.ratio_f64 * first_p2.ratio_f64;
                            if upper.is_finite() && upper > 0.0 && upper < b3_break {
                                break;
                            }
                        }
                        let l1 = p1.len as usize;
                        for b_idx in 0..top_p2_len {
                            let p2 = top_p2[b_idx].unwrap();
                            let l2 = p2.len as usize;
                            let total_hops = 2 + l1 + l2;
                            if total_hops > max_hops {
                                continue;
                            }
                            expanded += 1;
                            if expanded >= next_deadline_check {
                                next_deadline_check = expanded + 512;
                                if deadline_expired(overlay.deadline_at_ms) {
                                    deadline_hit = true;
                                    break 'mode_b;
                                }
                            }
                            if !pair_exact_only && !p1.exact_only && !p2.exact_only {
                                let prod = pair_f * p1.ratio_f64 * p2.ratio_f64;
                                if prod.is_finite() && prod > 0.0 {
                                    if prod < b3_break {
                                        break;
                                    }
                                    let b3_floor = float_threshold.max(
                                        collector.min_kept_floor_for_hops(total_hops)
                                            * FLOAT_SPREAD_SLACK,
                                    );
                                    if prod < b3_floor {
                                        continue;
                                    }
                                }
                            }
                            if !endpoints_funded
                                && !p1.touches_any_token(&funding_set)
                                && !p2.touches_any_token(&funding_set)
                            {
                                continue;
                            }
                            if !allow_repeated_pools && pools_conflict(&p1.pools, &p2.pools) {
                                continue;
                            }
                            if !allow_repeated_tokens && !allow_protocol_repeats {
                                let mut inter_hit = false;
                                'inter_cmp: for k1 in 0..(p1.inter_len as usize) {
                                    let t1 = p1.intermediate_tokens[k1];
                                    for k2 in 0..(p2.inter_len as usize) {
                                        if t1 == p2.intermediate_tokens[k2] {
                                            inter_hit = true;
                                            break 'inter_cmp;
                                        }
                                    }
                                }
                                if inter_hit {
                                    continue;
                                }
                            }
                            let (pn, pd) = pair_exact
                                .get_or_insert_with(|| (&e1.num * &e2.num, &e1.den * &e2.den));
                            let num = &*pn * &p1.num * &p2.num;
                            let den = &*pd * &p1.den * &p2.den;
                            let mut cycle = [0u32; 6];
                            cycle[0] = e1.idx;
                            for k in 0..l1 {
                                cycle[1 + k] = p1.edge_indices[k];
                            }
                            cycle[1 + l1] = e2.idx;
                            for k in 0..l2 {
                                cycle[2 + l1 + k] = p2.edge_indices[k];
                            }
                            collector.admit_cycle(&cycle[..total_hops], pair_role, &num, &den)?;
                        }
                    }
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Mode C: Pure Overlay 3-hop & 4-hop Cycles (+ 3-Overlay + 1-Base 4-hop)
    // -------------------------------------------------------------------------
    if !deadline_hit && max_hops >= 3 && active_overlays.len() >= 3 {
        let mut ov_by_pair: FxHashMap<(u32, u32), Vec<usize>> =
            FxHashMap::with_capacity_and_hasher(active_overlays.len() * 2, Default::default());
        for (pos, e) in active_overlays.iter().enumerate() {
            ov_by_pair.entry((e.from, e.to)).or_default().push(pos);
        }
        let sort_desc_exact_first = |list: &mut Vec<usize>| {
            list.sort_by(|&a, &b| {
                let ea = &active_overlays[a];
                let eb = &active_overlays[b];
                match (ea.quote_exact_only, eb.quote_exact_only) {
                    (true, false) => Ordering::Less,
                    (false, true) => Ordering::Greater,
                    (true, true) => a.cmp(&b),
                    (false, false) => eb
                        .quote_float
                        .partial_cmp(&ea.quote_float)
                        .unwrap_or(Ordering::Equal)
                        .then_with(|| a.cmp(&b)),
                }
            });
        };
        for list in ov_by_pair.values_mut() {
            sort_desc_exact_first(list);
        }
        let mut ov_out_groups: FxHashMap<u32, Vec<(u32, Vec<usize>)>> =
            FxHashMap::with_capacity_and_hasher(ov_by_pair.len() + 4, Default::default());
        for (&(from, to), list) in &ov_by_pair {
            ov_out_groups.entry(from).or_default().push((to, list.clone()));
        }
        for groups in ov_out_groups.values_mut() {
            groups.sort_unstable_by_key(|(to, _)| *to);
        }

        let mut c_ticks: u64 = 0;
        'mode_c: for i1 in 0..ov_len {
            let e1 = &active_overlays[i1];
            let Some(step2_groups) = ov_out_groups.get(&e1.to) else {
                continue;
            };
            for &(u2, ref step2_list) in step2_groups {
                // 2-hop cycles (`u2 == e1.from`) are already handled in Mode B1; skip non-simple
                // backtracks unless token repeats are allowed.
                if u2 == e1.from && !allow_repeated_tokens && !allow_protocol_repeats {
                    continue;
                }
                let Some(step3_groups) = ov_out_groups.get(&u2) else {
                    continue;
                };
                for &i2 in step2_list {
                    if i2 == i1 {
                        continue;
                    }
                    let e2 = &active_overlays[i2];
                    if !allow_repeated_pools && pools_conflict(&e1.pools, &e2.pools) {
                        continue;
                    }
                    let f12 = e1.quote_float * e2.quote_float;
                    let exact12 = e1.quote_exact_only
                        || e2.quote_exact_only
                        || !f12.is_finite()
                        || f12 <= 0.0;
                    let role12 = e1.role | e2.role;

                    for &(u3, ref step3_list) in step3_groups {
                        c_ticks += 1;
                        if (expanded >= next_deadline_check || (c_ticks & 511) == 0)
                            && deadline_expired(overlay.deadline_at_ms)
                        {
                            deadline_hit = true;
                            break 'mode_c;
                        }
                        if expanded >= next_deadline_check {
                            next_deadline_check = expanded + 512;
                        }

                        if u3 == e1.from {
                            // C1: 3-hop pure overlay cycle `[e1, e2, e3]`.
                            // Symmetry breaking: emit each pure 3-cycle once with `i1` minimal.
                            if i1 >= i2 {
                                continue;
                            }
                            let c1_break = float_break_threshold.max(
                                collector.min_kept_floor_for_hops(3) * FLOAT_EARLY_BREAK_MARGIN,
                            );
                            let c1_floor = float_threshold.max(
                                collector.min_kept_floor_for_hops(3) * FLOAT_SPREAD_SLACK,
                            );
                            for &i3 in step3_list {
                                if i3 <= i1 || i3 == i2 {
                                    continue;
                                }
                                let e3 = &active_overlays[i3];
                                let f123 = f12 * e3.quote_float;
                                let exact123 = exact12
                                    || e3.quote_exact_only
                                    || !f123.is_finite()
                                    || f123 <= 0.0;
                                if !exact123 && f123 < c1_break {
                                    // `step3_list` has `quote_exact_only` first, then descending `quote_float`.
                                    break;
                                }
                                if !allow_repeated_pools
                                    && (pools_conflict(&e1.pools, &e3.pools)
                                        || pools_conflict(&e2.pools, &e3.pools))
                                {
                                    continue;
                                }
                                expanded += 1;
                                let role123 = role12 | e3.role;
                                if (role123 & effective_required_mask) == effective_required_mask
                                    && (overlay.funding_empty
                                        || funding_set.contains(&e1.from)
                                        || funding_set.contains(&e1.to)
                                        || funding_set.contains(&e2.to))
                                    && (exact123 || f123 >= c1_floor)
                                {
                                    let num = &e1.num * &e2.num * &e3.num;
                                    let den = &e1.den * &e2.den * &e3.den;
                                    collector.admit_cycle(
                                        &[e1.idx, e2.idx, e3.idx],
                                        role123,
                                        &num,
                                        &den,
                                    )?;
                                }
                            }
                            continue;
                        }

                        if max_hops < 4 {
                            continue;
                        }
                        if !allow_repeated_tokens
                            && !allow_protocol_repeats
                            && (u3 == e1.to || u3 == u2)
                        {
                            continue;
                        }

                        let c2_list = if i1 < i2 {
                            ov_by_pair.get(&(u3, e1.from))
                        } else {
                            None
                        };
                        let c3_bucket = table
                            .bucket(u3, e1.from)
                            .filter(|b| !b.is_empty());
                        if c2_list.is_none() && c3_bucket.is_none() {
                            continue;
                        }

                        let c4_break = float_break_threshold.max(
                            collector.min_kept_floor_in_range(4, max_hops)
                                * FLOAT_EARLY_BREAK_MARGIN,
                        );
                        let mut close_exact_only = false;
                        let mut best_close_f = 0.0_f64;
                        if let Some(list) = c2_list {
                            if let Some(&top_i4) = list.first() {
                                let top_e4 = &active_overlays[top_i4];
                                if top_e4.quote_exact_only {
                                    close_exact_only = true;
                                } else if top_e4.quote_float > best_close_f {
                                    best_close_f = top_e4.quote_float;
                                }
                            }
                        }
                        if let Some(bucket) = c3_bucket {
                            if bucket[0].exact_only {
                                close_exact_only = true;
                            } else if bucket[0].ratio_f64 > best_close_f {
                                best_close_f = bucket[0].ratio_f64;
                            }
                        }

                        let chain_funded = overlay.funding_empty
                            || funding_set.contains(&e1.from)
                            || funding_set.contains(&e1.to)
                            || funding_set.contains(&e2.to)
                            || funding_set.contains(&u3);

                        for &i3 in step3_list {
                            if expanded >= next_deadline_check {
                                next_deadline_check = expanded + 512;
                                if deadline_expired(overlay.deadline_at_ms) {
                                    deadline_hit = true;
                                    break 'mode_c;
                                }
                            }
                            if i3 == i1 || i3 == i2 {
                                continue;
                            }
                            let e3 = &active_overlays[i3];
                            let f123 = f12 * e3.quote_float;
                            let exact123 = exact12
                                || e3.quote_exact_only
                                || !f123.is_finite()
                                || f123 <= 0.0;
                            if !exact123 && !close_exact_only && best_close_f > 0.0 {
                                let max_prod = f123 * best_close_f;
                                if max_prod.is_finite() && max_prod > 0.0 && max_prod < c4_break {
                                    // All subsequent `e3` in `step3_list` have smaller `quote_float`.
                                    break;
                                }
                            }
                            if !allow_repeated_pools
                                && (pools_conflict(&e1.pools, &e3.pools)
                                    || pools_conflict(&e2.pools, &e3.pools))
                            {
                                continue;
                            }
                            let role123 = role12 | e3.role;
                            let mut exact_123_big: Option<(BigUint, BigUint)> = None;

                            // C2: 4-hop pure overlay cycle `[e1, e2, e3, e4]` (`e4: u3 -> e1.from`).
                            if i1 < i3 && chain_funded {
                                if let Some(step4_list) = c2_list {
                                    let c2_break = float_break_threshold.max(
                                        collector.min_kept_floor_for_hops(4)
                                            * FLOAT_EARLY_BREAK_MARGIN,
                                    );
                                    let c2_floor = float_threshold.max(
                                        collector.min_kept_floor_for_hops(4) * FLOAT_SPREAD_SLACK,
                                    );
                                    for &i4 in step4_list {
                                        if i4 <= i1 || i4 == i2 || i4 == i3 {
                                            continue;
                                        }
                                        let e4 = &active_overlays[i4];
                                        if !exact123 && !e4.quote_exact_only {
                                            let prod = f123 * e4.quote_float;
                                            if prod.is_finite() && prod > 0.0 {
                                                if prod < c2_break {
                                                    break;
                                                }
                                                if prod < c2_floor {
                                                    continue;
                                                }
                                            }
                                        }
                                        expanded += 1;
                                        if expanded >= next_deadline_check {
                                            next_deadline_check = expanded + 512;
                                            if deadline_expired(overlay.deadline_at_ms) {
                                                deadline_hit = true;
                                                break 'mode_c;
                                            }
                                        }
                                        let role1234 = role123 | e4.role;
                                        if (role1234 & effective_required_mask)
                                            != effective_required_mask
                                        {
                                            continue;
                                        }
                                        if !allow_repeated_pools
                                            && (pools_conflict(&e1.pools, &e4.pools)
                                                || pools_conflict(&e2.pools, &e4.pools)
                                                || pools_conflict(&e3.pools, &e4.pools))
                                        {
                                            continue;
                                        }
                                        let (n123, d123) = exact_123_big.get_or_insert_with(|| {
                                            (
                                                &e1.num * &e2.num * &e3.num,
                                                &e1.den * &e2.den * &e3.den,
                                            )
                                        });
                                        let num = &*n123 * &e4.num;
                                        let den = &*d123 * &e4.den;
                                        collector.admit_cycle(
                                            &[e1.idx, e2.idx, e3.idx, e4.idx],
                                            role1234,
                                            &num,
                                            &den,
                                        )?;
                                    }
                                }
                            }

                            // C3: 3-overlay + base close `[e1, e2, e3, ...p]` (`p: u3 -> e1.from`, `3 + p.len <= max_hops`).
                            if (role123 & effective_required_mask) == effective_required_mask {
                                if let Some(bucket) = c3_bucket {
                                    if !exact123 && !bucket[0].exact_only {
                                        let upper = f123 * bucket[0].ratio_f64;
                                        if upper.is_finite() && upper > 0.0 && upper < c4_break {
                                            continue;
                                        }
                                    }
                                    for p in bucket {
                                        let plen = p.len as usize;
                                        let total_hops = 3 + plen;
                                        if total_hops > max_hops {
                                            continue;
                                        }
                                        expanded += 1;
                                        if expanded >= next_deadline_check {
                                            next_deadline_check = expanded + 512;
                                            if deadline_expired(overlay.deadline_at_ms) {
                                                deadline_hit = true;
                                                break 'mode_c;
                                            }
                                        }
                                        if !exact123 && !p.exact_only {
                                            let prod = f123 * p.ratio_f64;
                                            if prod.is_finite() && prod > 0.0 {
                                                if prod < c4_break {
                                                    break;
                                                }
                                                let c3_floor = float_threshold.max(
                                                    collector.min_kept_floor_for_hops(total_hops)
                                                        * FLOAT_SPREAD_SLACK,
                                                );
                                                if prod < c3_floor {
                                                    continue;
                                                }
                                            }
                                        }
                                        if !chain_funded && !p.touches_any_token(&funding_set) {
                                            continue;
                                        }
                                        if !allow_repeated_tokens
                                            && !allow_protocol_repeats
                                            && p.has_internal_token_repeat
                                        {
                                            continue;
                                        }
                                        if p.uses_any_edge(&stale_or_disabled_base_edges) {
                                            continue;
                                        }
                                        if !allow_repeated_pools
                                            && (pools_conflict(&e1.pools, &p.pools)
                                                || pools_conflict(&e2.pools, &p.pools)
                                                || pools_conflict(&e3.pools, &p.pools))
                                        {
                                            continue;
                                        }
                                        if !allow_repeated_tokens && !allow_protocol_repeats {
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
                                        let (n123, d123) = exact_123_big.get_or_insert_with(|| {
                                            (
                                                &e1.num * &e2.num * &e3.num,
                                                &e1.den * &e2.den * &e3.den,
                                            )
                                        });
                                        let num = &*n123 * &p.num;
                                        let den = &*d123 * &p.den;
                                        let mut cycle = [0u32; 6];
                                        cycle[0] = e1.idx;
                                        cycle[1] = e2.idx;
                                        cycle[2] = e3.idx;
                                        for k in 0..plen {
                                            cycle[3 + k] = p.edge_indices[k];
                                        }
                                        collector.admit_cycle(
                                            &cycle[..total_hops],
                                            role123,
                                            &num,
                                            &den,
                                        )?;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let (joins, closed) = collector.flush()?;
    stats.expanded = expanded as f64;
    stats.joins = joins as f64;
    stats.signal_matched = joins as f64;
    stats.closed = closed as f64;
    stats.deadline_hit = deadline_hit;
    stats.phase = if deadline_hit {
        "interrupted".into()
    } else {
        "complete".into()
    };
    Ok(stats)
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
}
