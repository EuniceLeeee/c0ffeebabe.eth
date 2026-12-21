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
const PAIR_EDGE_CAP_3HOP: usize = 4;

/// Additional distinct-pool protocol edges retained per `(u, v)` pair when
/// `allow_protocol_repeats` is enabled.
const PAIR_PROTOCOL_EDGE_EXTRA: usize = 2;

/// Number of valid 1-hop base paths pulled from each bridge bucket in Mode B bridged 4-hop joins.
const BRIDGED_1HOP_TOP_K: usize = 4;

/// Compact raw multi-hop candidates inside a `(src, dst)` bucket builder whenever the buffer
/// grows past this threshold, preserving pool diversity with generous headroom.
const BUCKET_RAW_COMPACT_THRESHOLD: usize = 512;
const BUCKET_RAW_COMPACT_KEEP: usize = 96;
const BUCKET_RAW_COMPACT_PER_POOL: usize = MAX_PATHS_PER_POOL_IN_BUCKET + 2;

/// Float pre-filter safety slack so IEEE-754 rounding never drops an exact `BigUint` match.
const FLOAT_SPREAD_SLACK: f64 = 1.0 - 1e-9;

/// Extra safety margin used only when breaking early out of a descending-sorted bucket.
const FLOAT_EARLY_BREAK_MARGIN: f64 = 0.999;

/// One precomputed simple (or protocol-repeat-eligible) 1/2/3-hop path in the frozen base graph.
#[derive(Clone, Debug)]
pub(crate) struct FrozenBasePath {
    /// Base-graph edge slot indices along the path (`edge_indices[0..len as usize]`).
    pub(crate) edge_indices: [u32; 3],
    /// Number of hops (`1 | 2 | 3`).
    pub(crate) len: u8,
    /// Intermediate token IDs strictly between `src` and `dst` (`intermediate_tokens[0..inter_len as usize]`).
    pub(crate) intermediate_tokens: [u32; 2],
    /// Number of intermediate tokens (`0 | 1 | 2`, always `len - 1`).
    pub(crate) inter_len: u8,
    /// All tokens touched along the path `[src, ...intermediate_tokens, dst]` (`tokens[0..tokens_len as usize]`).
    pub(crate) tokens: [u32; 4],
    /// Number of tokens in `tokens` (`2 | 3 | 4`, always `len + 1`).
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
    ) -> Result<Self> {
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
                            edges: [eid, 0, 0],
                            len: 1,
                            primary_pools: [e.pool, 0, 0],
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
                                edges: [e1_id, e2_id, 0],
                                len: 2,
                                primary_pools: [e1.pool, e2.pool, 0],
                                ratio_f64: if exact_only { f64::NAN } else { prod },
                                exact_only,
                                has_internal_token_repeat: false,
                            });
                        }
                    }
                }
            }
        }

        // Pass 4: 3-hop base paths (`src -> m1 -> m2 -> dst`).
        for m1 in 0..tokens_len {
            if !is_out1_of_hub[m1] {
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
            let from_list = &from_hubs_by_tok[m1];
            let m1_u32 = m1 as u32;
            let mut m2_keys: Vec<u32> = grouped.keys().copied().collect();
            m2_keys.sort_unstable();

            for m2 in m2_keys {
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
                let to_list = &to_hubs_by_tok[m2 as usize];
                for (src, edges_1_full) in from_list {
                    let edges_1 = trim_for_3hop(session, edges_1_full, allow_protocol_repeats);
                    let repeat_m2_src = m2 == *src;
                    if repeat_m2_src && !allow_protocol_repeats {
                        continue;
                    }
                    for (dst, edges_3_full) in to_list {
                        if src == dst {
                            continue;
                        }
                        let repeat_m1_dst = m1_u32 == *dst;
                        if repeat_m1_dst && !allow_protocol_repeats {
                            continue;
                        }
                        let edges_3 = trim_for_3hop(session, edges_3_full, allow_protocol_repeats);
                        let has_internal_repeat = repeat_m2_src || repeat_m1_dst;
                        let builder = raw_buckets.entry((*src, *dst)).or_default();
                        emit_3hop_combinations(
                            session,
                            &edges_1,
                            &bridge_edges,
                            &edges_3,
                            repeat_m2_src,
                            repeat_m1_dst,
                            has_internal_repeat,
                            builder,
                        );
                    }
                }
            }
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
    edges: [u32; 3],
    len: u8,
    primary_pools: [u32; 3],
    ratio_f64: f64,
    exact_only: bool,
    has_internal_token_repeat: bool,
}

#[derive(Default)]
struct BucketBuilder {
    direct: Vec<RawCandidate>,
    multi: Vec<RawCandidate>,
}

impl BucketBuilder {
    #[inline]
    fn push_multi(&mut self, cand: RawCandidate) {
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

        let mut kept: Vec<RawCandidate> = Vec::with_capacity(BUCKET_RAW_COMPACT_KEEP);
        let mut pool_counts: FxHashMap<u32, usize> = FxHashMap::default();
        let mut seen_edges: FxHashSet<[u32; 3]> = FxHashSet::default();
        let mut non_exact_kept = 0usize;

        for cand in self.multi.drain(..) {
            if !seen_edges.insert(cand.edges) {
                continue;
            }
            if cand.exact_only {
                kept.push(cand);
                continue;
            }
            if non_exact_kept >= BUCKET_RAW_COMPACT_KEEP {
                continue;
            }
            let len = cand.len as usize;
            let mut capped = false;
            for i in 0..len {
                if pool_counts.get(&cand.primary_pools[i]).copied().unwrap_or(0)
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
                *pool_counts.entry(cand.primary_pools[i]).or_insert(0) += 1;
            }
            non_exact_kept += 1;
            kept.push(cand);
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
    require_e2_protocol: bool,
    require_e3_protocol: bool,
    has_internal_repeat: bool,
    builder: &mut BucketBuilder,
) {
    let edges = session.edges();
    let valid_triple = |i: usize, j: usize, k: usize| -> bool {
        let e1 = edges_1[i];
        let e2 = bridge_edges[j];
        let e3 = edges_3[k];
        if require_e2_protocol && !edges[e2 as usize].is_protocol {
            return false;
        }
        if require_e3_protocol && !edges[e3 as usize].is_protocol {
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
            if require_e2_protocol && !edges[e2 as usize].is_protocol {
                continue;
            }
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
            edges: [e1_id, e2_id, e3_id],
            len: 3,
            primary_pools: [e1.pool, e2.pool, e3.pool],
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
    let mut intermediate_tokens = [0u32; 2];
    let mut tokens = [0u32; 4];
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
    builder: BucketBuilder,
) -> Vec<FrozenBasePath> {
    let mut seen_edge_tuples: FxHashSet<[u32; 3]> =
        FxHashSet::with_capacity_and_hasher(builder.direct.len() + builder.multi.len(), Default::default());
    let mut materialized: Vec<FrozenBasePath> =
        Vec::with_capacity(builder.direct.len() + builder.multi.len());

    for raw in builder.direct.iter().chain(builder.multi.iter()) {
        if !seen_edge_tuples.insert(raw.edges) {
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

    // Sort strictly descending by exact BigUint ratio.
    materialized.sort_by(cmp_base_path_desc);

    // P0-6 Per-Bucket Pool Diversity Cap:
    // Keep up to `BUCKET_MAX_PATHS = 24`, with at most `MAX_PATHS_PER_POOL_IN_BUCKET = 3` paths
    // referencing any single pool/conflict resource, EXCEPT allow at least 1 pure 1-hop direct
    // path per unique primary pool up to `BUCKET_MAX_PATHS`.
    let mut selected: Vec<FrozenBasePath> = Vec::with_capacity(BUCKET_MAX_PATHS);
    let mut pool_counts: FxHashMap<u32, usize> = FxHashMap::default();
    let mut seen_direct_primary_pool: FxHashSet<u32> = FxHashSet::default();

    for path in materialized {
        if selected.len() >= BUCKET_MAX_PATHS {
            break;
        }
        let primary_pool = path.primary_first_pool(session);
        let is_new_direct_pool =
            path.len == 1 && !seen_direct_primary_pool.contains(&primary_pool);
        let within_cap = path
            .pools
            .iter()
            .all(|p| pool_counts.get(p).copied().unwrap_or(0) < MAX_PATHS_PER_POOL_IN_BUCKET);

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
    }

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

struct ClosureCycleCollector<'a, F>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    session: &'a JointSessionState,
    funding_set: &'a FxHashSet<u32>,
    funding_empty: bool,
    threshold: &'a BigUint,
    allow_repeated_tokens: bool,
    allow_protocol_repeats: bool,
    effective_required_mask: u8,
    max_results_cap: Option<usize>,
    emitted_keys: FxHashSet<RouteKey>,
    best_by_pool_set: FxHashMap<Vec<u32>, (Vec<usize>, BigUint, BigUint, f64)>,
    min_kept_ratio: f64,
    joins: u64,
    closed: u64,
    emit: F,
}

impl<'a, F> ClosureCycleCollector<'a, F>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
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

        let ratio = fast_positive_ratio_float(num, den);
        if self.best_by_pool_set.len() >= cap
            && ratio.is_finite()
            && ratio < self.min_kept_ratio * 0.9999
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

        match self.best_by_pool_set.get_mut(&pool_key) {
            Some(prev) => {
                if (num * &prev.2) > (&prev.1 * den) {
                    *prev = (rotated.to_vec(), num.clone(), den.clone(), ratio);
                }
            }
            None => {
                self.best_by_pool_set
                    .insert(pool_key, (rotated.to_vec(), num.clone(), den.clone(), ratio));
                if self.best_by_pool_set.len() >= cap * 4 {
                    let mut entries: Vec<_> = self.best_by_pool_set.drain().collect();
                    entries.sort_by(|a, b| {
                        b.1 .3
                            .partial_cmp(&a.1 .3)
                            .unwrap_or(Ordering::Equal)
                    });
                    entries.truncate(cap);
                    self.min_kept_ratio = entries.last().map(|e| e.1 .3).unwrap_or(0.0);
                    for (k, v) in entries {
                        self.best_by_pool_set.insert(k, v);
                    }
                }
            }
        }
        Ok(())
    }

    fn flush(mut self) -> Result<(u64, u64)> {
        if let Some(cap) = self.max_results_cap {
            let best_map = std::mem::take(&mut self.best_by_pool_set);
            let mut final_list: Vec<(Vec<usize>, BigUint, BigUint, f64)> =
                best_map.into_values().collect();
            final_list.sort_by(|a, b| {
                let lhs = &a.1 * &b.2;
                let rhs = &b.1 * &a.2;
                rhs.cmp(&lhs)
                    .then_with(|| a.0.len().cmp(&b.0.len()))
                    .then_with(|| a.0.cmp(&b.0))
            });
            final_list.truncate(cap);
            for (path, n, d, _) in &final_list {
                (self.emit)(path, n, d)?;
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

    let max_hops = overlay.max_hops as usize;
    let threshold = BigUint::from((10_000.0 + overlay.min_spread_bps) as u64);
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
        allow_repeated_tokens,
        allow_protocol_repeats,
        effective_required_mask,
        max_results_cap: overlay.max_results.filter(|&k| k > 0).map(|k| k as usize),
        emitted_keys: FxHashSet::default(),
        best_by_pool_set: FxHashMap::default(),
        min_kept_ratio: 0.0,
        joins: 0,
        closed: 0,
        emit,
    };

    let mut expanded: u64 = 0;
    let mut deadline_hit = false;

    // -------------------------------------------------------------------------
    // Mode A: 1 Overlay Edge + 1/2/3-hop Frozen Base Path (2..=4 hops)
    // -------------------------------------------------------------------------
    for e in &active_overlays {
        if (e.role & effective_required_mask) != effective_required_mask {
            continue;
        }
        let Some(bucket) = table.bucket(e.to, e.from) else {
            continue;
        };
        for p in bucket {
            expanded += 1;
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
                    if prod < float_break_threshold {
                        // Bucket is strictly sorted descending by exact BigUint ratio.
                        break;
                    }
                    if prod < float_threshold {
                        continue;
                    }
                }
            }
            let num = &e.num * &p.num;
            let den = &e.den * &p.den;
            let mut cycle = [0u32; 4];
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
    'mode_b: for i in 0..ov_len {
        let e1 = &active_overlays[i];
        for j in (i + 1)..ov_len {
            if (expanded & 1023) == 0 && deadline_expired(overlay.deadline_at_ms) {
                deadline_hit = true;
                break 'mode_b;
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
                    let skip_float = !pair_exact_only && pair_f < float_threshold;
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
                        let shared_mid = e1.to;
                        let mid_funded = !overlay.funding_empty && funding_set.contains(&shared_mid);
                        for p in bucket {
                            expanded += 1;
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
                                    if prod < float_break_threshold {
                                        break;
                                    }
                                    if prod < float_threshold {
                                        continue;
                                    }
                                }
                            }
                            let (pn, pd) = pair_exact
                                .get_or_insert_with(|| (&e1.num * &e2.num, &e1.den * &e2.den));
                            let num = &*pn * &p.num;
                            let den = &*pd * &p.den;
                            let mut cycle = [0u32; 4];
                            cycle[0] = e1.idx;
                            cycle[1] = e2.idx;
                            for k in 0..(p.len as usize) {
                                cycle[2 + k] = p.edge_indices[k];
                            }
                            collector.admit_cycle(&cycle[..total_hops], pair_role, &num, &den)?;
                        }
                    }
                }
            } else if e2.to == e1.from && e1.to != e2.from {
                // B2b: Chained `e2 -> e1 -> P` (`P: e1.to -> e2.from`, 1 or 2 base hops).
                if max_hops >= 3 {
                    if let Some(bucket) = table.bucket(e1.to, e2.from) {
                        let shared_mid = e2.to;
                        let mid_funded = !overlay.funding_empty && funding_set.contains(&shared_mid);
                        for p in bucket {
                            expanded += 1;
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
                                    if prod < float_break_threshold {
                                        break;
                                    }
                                    if prod < float_threshold {
                                        continue;
                                    }
                                }
                            }
                            let (pn, pd) = pair_exact
                                .get_or_insert_with(|| (&e1.num * &e2.num, &e1.den * &e2.den));
                            let num = &*pn * &p.num;
                            let den = &*pd * &p.den;
                            let mut cycle = [0u32; 4];
                            cycle[0] = e2.idx;
                            cycle[1] = e1.idx;
                            for k in 0..(p.len as usize) {
                                cycle[2 + k] = p.edge_indices[k];
                            }
                            collector.admit_cycle(&cycle[..total_hops], pair_role, &num, &den)?;
                        }
                    }
                }
            } else if max_hops >= 4 {
                // B3: Bridged 4-hop `e1(u1->v1) -> p1(v1->u2) -> e2(u2->v2) -> p2(v2->u1)`.
                if !allow_repeated_tokens
                    && !allow_protocol_repeats
                    && (e1.from == e2.from || e1.to == e2.to)
                {
                    continue;
                }
                if !overlay.funding_empty
                    && !funding_set.contains(&e1.from)
                    && !funding_set.contains(&e1.to)
                    && !funding_set.contains(&e2.from)
                    && !funding_set.contains(&e2.to)
                {
                    continue;
                }
                let (Some(b1), Some(b2)) = (table.bucket(e1.to, e2.from), table.bucket(e2.to, e1.from))
                else {
                    continue;
                };
                let mut top_p1: [Option<&FrozenBasePath>; BRIDGED_1HOP_TOP_K] =
                    [None; BRIDGED_1HOP_TOP_K];
                let mut top_p1_len = 0usize;
                for p in b1 {
                    if p.len != 1 || p.uses_any_edge(&stale_or_disabled_base_edges) {
                        continue;
                    }
                    if !allow_repeated_pools
                        && (pools_conflict(&e1.pools, &p.pools)
                            || pools_conflict(&e2.pools, &p.pools))
                    {
                        continue;
                    }
                    top_p1[top_p1_len] = Some(p);
                    top_p1_len += 1;
                    if top_p1_len >= BRIDGED_1HOP_TOP_K {
                        break;
                    }
                }
                if top_p1_len == 0 {
                    continue;
                }

                let mut top_p2: [Option<&FrozenBasePath>; BRIDGED_1HOP_TOP_K] =
                    [None; BRIDGED_1HOP_TOP_K];
                let mut top_p2_len = 0usize;
                for p in b2 {
                    if p.len != 1 || p.uses_any_edge(&stale_or_disabled_base_edges) {
                        continue;
                    }
                    if !allow_repeated_pools
                        && (pools_conflict(&e1.pools, &p.pools)
                            || pools_conflict(&e2.pools, &p.pools))
                    {
                        continue;
                    }
                    top_p2[top_p2_len] = Some(p);
                    top_p2_len += 1;
                    if top_p2_len >= BRIDGED_1HOP_TOP_K {
                        break;
                    }
                }
                if top_p2_len == 0 {
                    continue;
                }

                for a_idx in 0..top_p1_len {
                    let p1 = top_p1[a_idx].unwrap();
                    for b_idx in 0..top_p2_len {
                        expanded += 1;
                        let p2 = top_p2[b_idx].unwrap();
                        if !allow_repeated_pools && pools_conflict(&p1.pools, &p2.pools) {
                            continue;
                        }
                        if !pair_exact_only && !p1.exact_only && !p2.exact_only {
                            let prod = pair_f * p1.ratio_f64 * p2.ratio_f64;
                            if prod.is_finite() && prod > 0.0 && prod < float_threshold {
                                continue;
                            }
                        }
                        let (pn, pd) = pair_exact
                            .get_or_insert_with(|| (&e1.num * &e2.num, &e1.den * &e2.den));
                        let num = &*pn * &p1.num * &p2.num;
                        let den = &*pd * &p1.den * &p2.den;
                        collector.admit_cycle(
                            &[e1.idx, p1.edge_indices[0], e2.idx, p2.edge_indices[0]],
                            pair_role,
                            &num,
                            &den,
                        )?;
                    }
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // Mode C: Pure Overlay 3-hop & 4-hop Cycles (+ 3-Overlay + 1-Base 4-hop)
    // -------------------------------------------------------------------------
    if !deadline_hit && max_hops >= 3 && active_overlays.len() >= 3 {
        let mut ov_out: FxHashMap<u32, Vec<usize>> =
            FxHashMap::with_capacity_and_hasher(active_overlays.len() * 2, Default::default());
        for (pos, e) in active_overlays.iter().enumerate() {
            ov_out.entry(e.from).or_default().push(pos);
        }

        'mode_c: for i1 in 0..ov_len {
            let e1 = &active_overlays[i1];
            let Some(step2_list) = ov_out.get(&e1.to) else {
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
                // 2-hop cycles (`e2.to == e1.from`) are already handled in Mode B1; skip non-simple
                // backtracks unless token repeats are allowed.
                if e2.to == e1.from && !allow_repeated_tokens && !allow_protocol_repeats {
                    continue;
                }
                let Some(step3_list) = ov_out.get(&e2.to) else {
                    continue;
                };
                let f12 = e1.quote_float * e2.quote_float;
                let exact12 =
                    e1.quote_exact_only || e2.quote_exact_only || !f12.is_finite() || f12 <= 0.0;
                let role12 = e1.role | e2.role;

                for &i3 in step3_list {
                    if (expanded & 1023) == 0 && deadline_expired(overlay.deadline_at_ms) {
                        deadline_hit = true;
                        break 'mode_c;
                    }
                    if i3 == i1 || i3 == i2 {
                        continue;
                    }
                    let e3 = &active_overlays[i3];
                    if !allow_repeated_pools
                        && (pools_conflict(&e1.pools, &e3.pools)
                            || pools_conflict(&e2.pools, &e3.pools))
                    {
                        continue;
                    }
                    let role123 = role12 | e3.role;
                    let f123 = f12 * e3.quote_float;
                    let exact123 =
                        exact12 || e3.quote_exact_only || !f123.is_finite() || f123 <= 0.0;

                    if e3.to == e1.from {
                        // C1: 3-hop pure overlay cycle `[e1, e2, e3]`.
                        // Symmetry breaking: emit each pure 3-cycle once with `i1` minimal.
                        if i1 < i2 && i1 < i3 {
                            expanded += 1;
                            if (role123 & effective_required_mask) == effective_required_mask
                                && (overlay.funding_empty
                                    || funding_set.contains(&e1.from)
                                    || funding_set.contains(&e1.to)
                                    || funding_set.contains(&e2.to))
                            {
                                let skip_float = !exact123 && f123 < float_threshold;
                                if !skip_float {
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
                        }
                        continue;
                    }

                    if max_hops < 4 {
                        continue;
                    }
                    if !allow_repeated_tokens
                        && !allow_protocol_repeats
                        && (e3.to == e1.to || e3.to == e2.to)
                    {
                        continue;
                    }

                    let mut exact_123_big: Option<(BigUint, BigUint)> = None;
                    let chain_funded = overlay.funding_empty
                        || funding_set.contains(&e1.from)
                        || funding_set.contains(&e1.to)
                        || funding_set.contains(&e2.to)
                        || funding_set.contains(&e3.to);

                    // C2: 4-hop pure overlay cycle `[e1, e2, e3, e4]` (`e4: e3.to -> e1.from`).
                    if i1 < i2 && i1 < i3 && chain_funded {
                        if let Some(step4_list) = ov_out.get(&e3.to) {
                            for &i4 in step4_list {
                                if i4 <= i1 || i4 == i2 || i4 == i3 {
                                    continue;
                                }
                                let e4 = &active_overlays[i4];
                                if e4.to != e1.from {
                                    continue;
                                }
                                expanded += 1;
                                let role1234 = role123 | e4.role;
                                if (role1234 & effective_required_mask) != effective_required_mask {
                                    continue;
                                }
                                if !allow_repeated_pools
                                    && (pools_conflict(&e1.pools, &e4.pools)
                                        || pools_conflict(&e2.pools, &e4.pools)
                                        || pools_conflict(&e3.pools, &e4.pools))
                                {
                                    continue;
                                }
                                if !exact123 && !e4.quote_exact_only {
                                    let prod = f123 * e4.quote_float;
                                    if prod.is_finite() && prod > 0.0 && prod < float_threshold {
                                        continue;
                                    }
                                }
                                let (n123, d123) = exact_123_big.get_or_insert_with(|| {
                                    (&e1.num * &e2.num * &e3.num, &e1.den * &e2.den * &e3.den)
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

                    // C3: 3-overlay + 1-hop base close `[e1, e2, e3, p]` (`p: e3.to -> e1.from`).
                    if chain_funded && (role123 & effective_required_mask) == effective_required_mask
                    {
                        if let Some(bucket) = table.bucket(e3.to, e1.from) {
                            for p in bucket {
                                if p.len != 1 {
                                    continue;
                                }
                                expanded += 1;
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
                                if !exact123 && !p.exact_only {
                                    let prod = f123 * p.ratio_f64;
                                    if prod.is_finite() && prod > 0.0 && prod < float_threshold {
                                        continue;
                                    }
                                }
                                let (n123, d123) = exact_123_big.get_or_insert_with(|| {
                                    (&e1.num * &e2.num * &e3.num, &e1.den * &e2.den * &e3.den)
                                });
                                let num = &*n123 * &p.num;
                                let den = &*d123 * &p.den;
                                collector.admit_cycle(
                                    &[e1.idx, e2.idx, e3.idx, p.edge_indices[0]],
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
) -> Result<(FrozenClosureTable, FrozenClosureStats)> {
    let started = Instant::now();
    let table = FrozenClosureTable::build(session, hub_tokens, allow_protocol_repeats)?;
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
}
