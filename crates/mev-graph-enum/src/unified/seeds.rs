//! Sole Enumeration Seed-Decision Module (`mev-graph-enum::unified::seeds`, `P0-3` / `D1-B`).
//!
//! Architecture boundary (`table.rs -> seeds.rs -> kernel.rs -> selector.rs`):
//! - `seeds.rs` is the **ONLY** module deciding enumeration starting points for ALL modes;
//! - Preserves **BOTH** existing seed semantics without collapsing BlockScan ordered pairs to a
//!   single edge:
//!   1. **BlockScan (`UnifiedEnumMode::BlockScan`)**: ordered signal pairs `(buy, sell)` (`u -> m -> v`),
//!      either caller-provided (`signal_pairs: Some(...)`, validated, conflict-checked, deduplicated)
//!      or cold streaming (`signal_pairs: None`, lazy Young-tableau k-way max-heap yielding
//!      descending-UB `(u, m, v)` pair-span seeds with ZERO `O(deg^2)` Cartesian explosion — `P0-05`);
//!   2. **Backrun / State-Stream / Orderflow (`UnifiedEnumMode::OverlayAnchored`)**: overlay anchors
//!      (active + passive admitted overlay edges, `required_role_mask`, disabled slots, exact quotes).
//! - All seeds read from the SINGLE authoritative `FrozenClosureTable` (`P0-06`) and flow into
//!   THE EXACT SAME `closure.rs` 2–6 hop search engine (`kernel.rs`) — zero second DFS algorithm!
//!
//! `#![forbid(unsafe_code)]`; ZERO runtime `.unwrap()`/`.expect()`; ZERO `SystemTime::now()`.

#![forbid(unsafe_code)]

use std::cmp::Ordering;
use std::collections::BinaryHeap;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};

use mev_contracts::clock::RuntimeClock;

use crate::closure::{
    cmp_ub_desc, mul_ub_admissible, norm_rate, should_prune, FrozenClosureTable, PairSpan,
};
use crate::deadline_expired_with_clock;
use crate::joint_dfs::{
    fast_positive_ratio_float, FxHashSet, JointSessionState,
};

use super::kernel::{UnifiedEnumMode, UnifiedEnumQuery};
use super::table::{FrameOverlayLayer, UnifiedEnumTable};
use super::workspace::PrefixBounds;

/// Admissible safety margin for early-break comparisons in Johnson-normalized `f64` coordinates.
pub(crate) const SEED_EARLY_BREAK_MARGIN: f64 = 1.0 - 1e-8;

/// Conservative memory charge per materialized explicit ordered `(buy, sell)` seed.
const EXPLICIT_PAIR_SEED_BYTES: usize = std::mem::size_of::<OrderedSignalPairSeed>();
/// Conservative memory charge per hash-table slot in explicit-pair `seen: FxHashSet<(u32, u32)>`.
/// Accounts for `(u32, u32)` payload (8B) + hashbrown control byte + load-factor headroom.
const EXPLICIT_SEEN_BUCKET_BYTES: usize = 16;
/// Exact per-node backing allocation charge for `ColdBlockScanPairCursor`'s per-hub `BinaryHeap`.
const COLD_HEAP_NODE_BYTES: usize = std::mem::size_of::<HubPairHeapNode>();
/// Initial pre-allocated node capacity per hub `BinaryHeap` in `ColdBlockScanPairCursor`.
const COLD_INITIAL_HUB_HEAP_CAP: usize = 4;
/// Per-entry backing allocation charge for `two_hop_direct: Vec<SpanSignalPairSeed>`.
const COLD_TWO_HOP_ELEM_BYTES: usize = std::mem::size_of::<SpanSignalPairSeed>();
/// Per-entry backing allocation charge for `hub_ranked: Vec<(f64, u32)>`.
const COLD_HUB_RANKED_ELEM_BYTES: usize = std::mem::size_of::<(f64, u32)>();
/// Per-slot backing allocation charge for `hub_frontiers`.
const COLD_HUB_FRONTIER_SLOT_BYTES: usize =
    std::mem::size_of::<(u32, BinaryHeap<HubPairHeapNode>, usize)>();
/// Conservative memory charge per overlay anchor edge packed into `OverlayAnchorSeedPlan`.
const OVERLAY_ANCHOR_BYTES: usize = 128;

/// Validated, conflict-checked, deduplicated explicit ordered BlockScan signal pair
/// `(buy_slot: u -> m, sell_slot: m -> v)`.
#[derive(Debug, Clone, Copy)]
pub struct OrderedSignalPairSeed {
    pub buy_slot: u32,
    pub sell_slot: u32,
    pub u: u32,
    pub m: u32,
    pub v: u32,
    pub r_b: f64,
    pub r_s: f64,
    pub b_exact_only: bool,
    pub s_exact_only: bool,
    /// Admissible Johnson-reweighted upper bound on any closed cycle starting with `(buy, sell)`.
    pub cycle_ub_f64: f64,
}

/// Token-triple grouped ordered BlockScan signal pair `(u -span_b-> m -span_s-> v)` for cold
/// BlockScan (avoids parallel-pool `deg_in * deg_out` Cartesian materialization!).
#[derive(Debug, Clone, Copy)]
pub struct SpanSignalPairSeed {
    pub u: u32,
    pub m: u32,
    pub v: u32,
    pub(crate) span_b: PairSpan,
    pub(crate) span_s: PairSpan,
    /// Admissible Johnson-reweighted upper bound on any closed cycle starting with `(span_b, span_s)`.
    pub cycle_ub_f64: f64,
}

/// Prepared Backrun / State-Stream / Orderflow overlay anchor seed payload.
#[derive(Debug, Clone)]
pub struct OverlayAnchorSeedPlan {
    pub indices: Vec<u32>,
    pub has_value: Vec<u8>,
    pub val_float: Vec<f64>,
    pub quote_float: Vec<f64>,
    pub role_mask: Vec<u8>,
    pub bigint_words: Vec<u32>,
    pub bigint_offsets: Vec<u32>,
    pub require_overlay_edge: bool,
    pub required_role_mask: u8,
    pub active_anchor_count: usize,
    pub disabled_slot_count: usize,
}

#[derive(Debug, Clone, Copy)]
struct HubPairHeapNode {
    pair_ub: f64,
    m: u32,
    in_idx: u32,
    out_idx: u32,
}

impl PartialEq for HubPairHeapNode {
    fn eq(&self, other: &Self) -> bool {
        self.pair_ub.to_bits() == other.pair_ub.to_bits()
            && self.m == other.m
            && self.in_idx == other.in_idx
            && self.out_idx == other.out_idx
    }
}

impl Eq for HubPairHeapNode {}

impl Ord for HubPairHeapNode {
    fn cmp(&self, other: &Self) -> Ordering {
        // Max-heap by `pair_ub` (with `INFINITY` highest), deterministic ascending `(m, in_idx, out_idx)` tiebreak.
        cmp_ub_desc(other.pair_ub, self.pair_ub)
            .then_with(|| other.m.cmp(&self.m))
            .then_with(|| other.in_idx.cmp(&self.in_idx))
            .then_with(|| other.out_idx.cmp(&self.out_idx))
    }
}

impl PartialOrd for HubPairHeapNode {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Outcome of polling the next bounded batch of descending-UB `(u, m, v)` pair-span seeds from
/// [`ColdBlockScanPairCursor`].
pub(crate) enum ColdCursorBatch {
    Batch(Vec<SpanSignalPairSeed>),
    Exhausted,
    Cancelled,
    DeadlineHit,
    MemoryLimitHit,
}

/// Streaming hub-striped Young-tableau cursor yielding ordered `(u -> m -> v)` BlockScan
/// pair-span seeds with ZERO `O(deg^2)` Cartesian materialization (`P0-05`) and ZERO spam-hub
/// starvation:
/// 1. Phase 0: Direct O(E) 2-hop closing pairs (`u -> m -> u`) emitted FIRST (`< 2 ms` on 178k
///    mainnet graphs, immediately populating 2-hop & 4-hop ERC-4626 protocol-repeat seeds!).
/// 2. Phase 1+: Round-robin hub-striped Young-tableau waves (up to `8` pairs per hub per wave,
///    ordered descending by hub top UB) so no single outlier hub can starve healthy WETH/USDC hubs!
pub struct ColdBlockScanPairCursor {
    /// Per-hub Young-tableau frontier `(hub_m, per_hub_max_heap, charged_heap_cap)` processed in
    /// round-robin waves; `charged_heap_cap` tracks the exact allocated capacity accounted for in
    /// `mem_used` so pops/clears NEVER falsely credit un-freed heap capacity (`P0-05`).
    hub_frontiers: Vec<(u32, BinaryHeap<HubPairHeapNode>, usize)>,
    hub_cursor: usize,
    /// Direct O(E) 2-hop closing pairs (`u == v`) yielded FIRST before general `(u != v)` waves.
    two_hop_direct: Vec<SpanSignalPairSeed>,
    two_hop_offset: usize,
    pair_seed_floor: f64,
    break_floor: f64,
    max_hops: usize,
    allow_repeated_tokens: bool,
    mem_used: usize,
    /// Monotonic high-water peak of simultaneously-live bytes (`mem_used + live_out_bytes`) (`P0-05`).
    peak_mem_used: usize,
    mem_limit: usize,
    emitted_count: usize,
}

enum ColdInitAbort {
    Cancelled,
    DeadlineHit,
    MemoryLimitHit,
}

impl ColdBlockScanPairCursor {
    fn init(
        session: &JointSessionState,
        closure: &FrozenClosureTable,
        query: &UnifiedEnumQuery<'_>,
        mem_limit: usize,
    ) -> Result<Self, ColdInitAbort> {
        let max_hops = query.max_hops.clamp(2, 6);
        let min_ratio = (10_000.0 + query.min_spread_bps) / 10_000.0;
        let break_floor = min_ratio * SEED_EARLY_BREAK_MARGIN;
        // Pigeonhole Lemma for ordered consecutive 2-edge pairs on ANY `k`-hop cycle (`2 <= k <= max_hops`):
        // Product of all `k` consecutive pairs is `P^2 >= min_ratio^2`, so at least one consecutive pair
        // MUST satisfy `r_b * r_s >= min_ratio^(2 / max_hops) * (1 - 1e-8)`.
        let pair_seed_floor =
            min_ratio.powf(2.0 / (max_hops as f64)) * SEED_EARLY_BREAK_MARGIN;
        let effective_proto = query.allow_protocol_repeats && closure.graph_has_protocol();
        // N02: When a `u -> m -> u` seed can legally extend to 3–6 hops (`allow_repeated_tokens`
        // or `effective_proto`), outer/inner loop gates MUST use `pair_seed_floor` (Pigeonhole
        // bound) rather than full-cycle `break_floor`, reserving `break_floor` strictly for
        // non-extendable pure 2-hop cycles or AFTER multiplying by the remaining-hop upper bound!
        let can_extend_any = (query.allow_repeated_tokens && max_hops >= 3)
            || (effective_proto && max_hops >= 4);
        let phase0_gate_floor = if can_extend_any {
            pair_seed_floor
        } else {
            break_floor
        };
        let token_in_proto = session.token_in_protocol_count();

        // Phase 0: Direct O(E) 2-hop closing pairs (`u -> m -> u`) — guarantees all 2-hop cycles
        // (and 4–6 hop repeated-token / ERC-4626 protocol-repeat seeds) emit in < 2 ms with zero
        // spam-hub starvation!
        let mut two_hop_direct: Vec<SpanSignalPairSeed> = Vec::new();
        let mut two_hop_cap_charged = 0usize;
        let mut mem_used = 0usize;
        let mut ticks = 0u32;
        for m in 0..closure.tokens_len() {
            let m_u32 = m as u32;
            let ins = closure.in_pairs_of(m_u32);
            let outs = closure.out_pairs_of(m_u32);
            if ins.is_empty() || outs.is_empty() {
                continue;
            }
            let max_out = outs[0].span.ub1_f64;
            if should_prune(
                mul_ub_admissible(ins[0].span.ub1_f64, max_out),
                phase0_gate_floor,
            ) {
                continue;
            }
            for in_e in ins {
                ticks = ticks.wrapping_add(1);
                if (ticks & 127) == 0 {
                    if query
                        .cancel_flag
                        .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                    {
                        return Err(ColdInitAbort::Cancelled);
                    }
                    if deadline_expired_with_clock(query.deadline_at_ms, query.clock) {
                        return Err(ColdInitAbort::DeadlineHit);
                    }
                }
                if should_prune(
                    mul_ub_admissible(in_e.span.ub1_f64, max_out),
                    phase0_gate_floor,
                ) {
                    break;
                }
                let u = in_e.from;
                if !query.allow_repeated_tokens && u == m_u32 {
                    continue;
                }
                let Some(span_s) = closure.pair_span(m_u32, u) else {
                    continue;
                };
                let prod = mul_ub_admissible(in_e.span.ub1_f64, span_s.ub1_f64);
                let u_has_in_proto = token_in_proto.get(u as usize).copied().unwrap_or(0) > 0;
                let can_extend = (query.allow_repeated_tokens && max_hops >= 3)
                    || (effective_proto
                        && max_hops >= 4
                        && (in_e.span.has_proto || span_s.has_proto || u_has_in_proto));
                let cycle_ub = if can_extend {
                    let ext = closure.best_closing_return_ub(u, u, max_hops - 1);
                    mul_ub_admissible(prod, ext.max(1.0))
                } else {
                    prod
                };
                if should_prune(cycle_ub, break_floor) {
                    continue;
                }
                if two_hop_direct.len() == two_hop_direct.capacity() {
                    let next_cap = two_hop_direct.capacity().saturating_mul(2).max(4);
                    let delta = next_cap
                        .saturating_sub(two_hop_cap_charged)
                        .saturating_mul(COLD_TWO_HOP_ELEM_BYTES);
                    if mem_used.saturating_add(delta) > mem_limit {
                        return Err(ColdInitAbort::MemoryLimitHit);
                    }
                    mem_used = mem_used.saturating_add(delta);
                    two_hop_cap_charged = next_cap;
                }
                two_hop_direct.push(SpanSignalPairSeed {
                    u,
                    m: m_u32,
                    v: u,
                    span_b: in_e.span,
                    span_s,
                    cycle_ub_f64: cycle_ub,
                });
                if two_hop_direct.capacity() > two_hop_cap_charged {
                    let delta = (two_hop_direct.capacity() - two_hop_cap_charged)
                        .saturating_mul(COLD_TWO_HOP_ELEM_BYTES);
                    mem_used = mem_used.saturating_add(delta);
                    two_hop_cap_charged = two_hop_direct.capacity();
                    if mem_used > mem_limit {
                        return Err(ColdInitAbort::MemoryLimitHit);
                    }
                }
            }
        }
        two_hop_direct.sort_unstable_by(|a, b| {
            cmp_ub_desc(a.cycle_ub_f64, b.cycle_ub_f64)
                .then_with(|| a.u.cmp(&b.u))
                .then_with(|| a.m.cmp(&b.m))
        });

        // Phase 1+: For `3 <= max_hops <= 6`, O(V) per-hub Young-tableau frontiers (at most 1 node
        // per hub initially!) ordered descending by hub degree/UB for zero spam-hub starvation.
        // P0-05: Pre-charge `hub_ranked` backing capacity on every growth BEFORE pushing!
        let mut hub_ranked: Vec<(f64, u32)> = Vec::new();
        let mut hub_ranked_cap_charged = 0usize;
        if max_hops >= 3 {
            for m in 0..closure.tokens_len() {
                if (m & 255) == 0 {
                    if query
                        .cancel_flag
                        .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                    {
                        return Err(ColdInitAbort::Cancelled);
                    }
                    if deadline_expired_with_clock(query.deadline_at_ms, query.clock) {
                        return Err(ColdInitAbort::DeadlineHit);
                    }
                }
                let m_u32 = m as u32;
                let ins = closure.in_pairs_of(m_u32);
                let outs = closure.out_pairs_of(m_u32);
                if ins.is_empty() || outs.is_empty() {
                    continue;
                }
                let top_pair_ub = mul_ub_admissible(ins[0].span.ub1_f64, outs[0].span.ub1_f64);
                if should_prune(top_pair_ub, pair_seed_floor) {
                    continue;
                }
                if hub_ranked.len() == hub_ranked.capacity() {
                    let next_cap = hub_ranked.capacity().saturating_mul(2).max(4);
                    let delta = next_cap
                        .saturating_sub(hub_ranked_cap_charged)
                        .saturating_mul(COLD_HUB_RANKED_ELEM_BYTES);
                    if mem_used.saturating_add(delta) > mem_limit {
                        return Err(ColdInitAbort::MemoryLimitHit);
                    }
                    mem_used = mem_used.saturating_add(delta);
                    hub_ranked_cap_charged = next_cap;
                }
                hub_ranked.push((top_pair_ub, m_u32));
                if hub_ranked.capacity() > hub_ranked_cap_charged {
                    let delta = (hub_ranked.capacity() - hub_ranked_cap_charged)
                        .saturating_mul(COLD_HUB_RANKED_ELEM_BYTES);
                    mem_used = mem_used.saturating_add(delta);
                    hub_ranked_cap_charged = hub_ranked.capacity();
                    if mem_used > mem_limit {
                        return Err(ColdInitAbort::MemoryLimitHit);
                    }
                }
            }
            hub_ranked.sort_unstable_by(|a, b| cmp_ub_desc(a.0, b.0).then_with(|| a.1.cmp(&b.1)));
        }

        // P0-05: Pre-charge outer `hub_frontiers` Vec buffer AND exact pre-allocated capacity
        // (`COLD_INITIAL_HUB_HEAP_CAP * size_of::<HubPairHeapNode>()`) of every hub heap BEFORE allocation!
        let frontiers_vec_bytes = hub_ranked
            .len()
            .saturating_mul(COLD_HUB_FRONTIER_SLOT_BYTES);
        if mem_used.saturating_add(frontiers_vec_bytes) > mem_limit {
            return Err(ColdInitAbort::MemoryLimitHit);
        }
        mem_used = mem_used.saturating_add(frontiers_vec_bytes);

        let mut hub_frontiers: Vec<(u32, BinaryHeap<HubPairHeapNode>, usize)> =
            Vec::with_capacity(hub_ranked.len());
        let init_heap_bytes = COLD_INITIAL_HUB_HEAP_CAP.saturating_mul(COLD_HEAP_NODE_BYTES);
        for (top_pair_ub, m_u32) in hub_ranked {
            if mem_used.saturating_add(init_heap_bytes) > mem_limit {
                return Err(ColdInitAbort::MemoryLimitHit);
            }
            mem_used = mem_used.saturating_add(init_heap_bytes);
            let mut h = BinaryHeap::with_capacity(COLD_INITIAL_HUB_HEAP_CAP);
            let mut charged_cap = COLD_INITIAL_HUB_HEAP_CAP;
            if h.capacity() > charged_cap {
                let extra = (h.capacity() - charged_cap).saturating_mul(COLD_HEAP_NODE_BYTES);
                mem_used = mem_used.saturating_add(extra);
                charged_cap = h.capacity();
                if mem_used > mem_limit {
                    return Err(ColdInitAbort::MemoryLimitHit);
                }
            }
            h.push(HubPairHeapNode {
                pair_ub: top_pair_ub,
                m: m_u32,
                in_idx: 0,
                out_idx: 0,
            });
            hub_frontiers.push((m_u32, h, charged_cap));
        }

        Ok(Self {
            hub_frontiers,
            hub_cursor: 0,
            two_hop_direct,
            two_hop_offset: 0,
            pair_seed_floor,
            break_floor,
            max_hops,
            allow_repeated_tokens: query.allow_repeated_tokens,
            mem_used,
            peak_mem_used: mem_used,
            mem_limit,
            emitted_count: 0,
        })
    }

    /// Peak / high-water memory bytes charged by this cursor, including peak simultaneously-live
    /// output batch capacity (`P0-05`).
    pub fn mem_used_bytes(&self) -> usize {
        self.peak_mem_used
    }

    /// Number of initial frontier seeds/hubs queued (strictly O(V + E_2hop), zero Cartesian explosion).
    pub fn initial_frontier_len(&self) -> usize {
        self.two_hop_direct.len() + self.hub_frontiers.len()
    }

    pub fn emitted_count(&self) -> usize {
        self.emitted_count
    }

    /// Streams the next batch of up to `max_batch` `(u, m, v)` pair-span seeds:
    /// emits direct O(E) 2-hop closing pairs FIRST, then round-robin hub-striped Young-tableau
    /// waves (`<= 8` pairs per hub per wave) so healthy hubs are never starved by outlier hubs!
    pub(crate) fn next_batch(
        &mut self,
        closure: &FrozenClosureTable,
        max_batch: usize,
        min_active_floor: f64,
        query: &UnifiedEnumQuery<'_>,
    ) -> ColdCursorBatch {
        let effective_floor = self.break_floor.max(min_active_floor);
        // P0-05: Lazily allocate `out` and track its exact live backing capacity (`live_out_bytes`)
        // alongside persistent `self.mem_used` so `out` and hub-heap resizing can NEVER
        // double-spend the remaining memory budget (`self.mem_used + live_out_bytes <= self.mem_limit`).
        let mut out: Vec<SpanSignalPairSeed> = Vec::new();
        let mut live_out_bytes: usize = 0;
        let max_out_cap = max_batch.min(512);
        let push_out = |out: &mut Vec<SpanSignalPairSeed>,
                        live_out_bytes: &mut usize,
                        peak_mem_used: &mut usize,
                        mem_used: usize,
                        mem_limit: usize,
                        item: SpanSignalPairSeed|
         -> bool {
            if out.len() == out.capacity() {
                let rem_bytes = mem_limit.saturating_sub(mem_used);
                let rem_elems = rem_bytes / COLD_TWO_HOP_ELEM_BYTES.max(1);
                let needed = out.len().saturating_add(1);
                if needed > rem_elems {
                    return false;
                }
                let target_cap = out
                    .capacity()
                    .saturating_mul(2)
                    .max(4)
                    .min(max_out_cap.max(needed))
                    .min(rem_elems)
                    .max(needed);
                let target_bytes = target_cap.saturating_mul(COLD_TWO_HOP_ELEM_BYTES);
                if mem_used.saturating_add(target_bytes) > mem_limit {
                    return false;
                }
                out.reserve_exact(target_cap.saturating_sub(out.len()));
            }
            out.push(item);
            let actual_out_bytes = out.capacity().saturating_mul(COLD_TWO_HOP_ELEM_BYTES);
            let cur_live = mem_used.saturating_add(actual_out_bytes);
            if cur_live > mem_limit {
                return false;
            }
            *live_out_bytes = actual_out_bytes;
            if cur_live > *peak_mem_used {
                *peak_mem_used = cur_live;
            }
            true
        };

        // 1. Drain direct O(E) 2-hop closing pairs FIRST (`u == v`).
        while self.two_hop_offset < self.two_hop_direct.len() && out.len() < max_batch {
            let s = self.two_hop_direct[self.two_hop_offset];
            self.two_hop_offset += 1;
            if !should_prune(s.cycle_ub_f64, effective_floor)
                && !push_out(
                    &mut out,
                    &mut live_out_bytes,
                    &mut self.peak_mem_used,
                    self.mem_used,
                    self.mem_limit,
                    s,
                )
            {
                return ColdCursorBatch::MemoryLimitHit;
            }
        }
        if !out.is_empty() {
            self.emitted_count = self.emitted_count.saturating_add(out.len());
            return ColdCursorBatch::Batch(out);
        }
        if self.max_hops <= 2 || self.hub_frontiers.is_empty() {
            return ColdCursorBatch::Exhausted;
        }

        // 2. Round-robin hub-striped Young-tableau waves (`u != v` + any unvisited protocol repeats).
        let max_ret_global = {
            let g = closure.max_global_edge_ub1();
            let mut p = 1.0_f64;
            for _ in 0..(self.max_hops.saturating_sub(2)) {
                p = mul_ub_admissible(p, g);
            }
            p.max(1.0)
        };
        const PER_HUB_WAVE_BURST: usize = 8;
        let mut ticks = 0u32;
        let mut empty_hubs_seen = 0usize;
        let total_hubs = self.hub_frontiers.len();

        while out.len() < max_batch && empty_hubs_seen < total_hubs {
            ticks = ticks.wrapping_add(1);
            if (ticks & 63) == 0 {
                if query
                    .cancel_flag
                    .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                {
                    return ColdCursorBatch::Cancelled;
                }
                if deadline_expired_with_clock(query.deadline_at_ms, query.clock) {
                    return ColdCursorBatch::DeadlineHit;
                }
            }

            let h_idx = self.hub_cursor % total_hubs;
            self.hub_cursor = (self.hub_cursor + 1) % total_hubs;
            let (m, ref mut heap, ref mut charged_cap) = self.hub_frontiers[h_idx];
            if heap.is_empty() {
                empty_hubs_seen += 1;
                continue;
            }
            empty_hubs_seen = 0;

            let ins = closure.in_pairs_of(m);
            let outs = closure.out_pairs_of(m);
            let mut emitted_from_hub = 0usize;
            let mut popped_from_hub = 0usize;

            while emitted_from_hub < PER_HUB_WAVE_BURST
                && popped_from_hub < 32
                && out.len() < max_batch
            {
                let Some(node) = heap.pop() else {
                    break;
                };
                popped_from_hub += 1;
                // P0-05: `BinaryHeap::pop()` does NOT free its backing Vec allocation -> NEVER
                // subtract from `self.mem_used`!

                if should_prune(node.pair_ub, self.pair_seed_floor)
                    || should_prune(
                        mul_ub_admissible(node.pair_ub, max_ret_global),
                        effective_floor,
                    )
                {
                    // Drop the exhausted hub heap's backing buffer while keeping `self.mem_used`
                    // as monotonic high-water allocated capacity (`P0-05`).
                    *heap = BinaryHeap::new();
                    *charged_cap = 0;
                    break;
                }

                let i = node.in_idx as usize;
                let j = node.out_idx as usize;

                // Young-tableau unique-parent expansion: visits EVERY `(i, j)` in descending order
                // of `in[i].ub1 * out[j].ub1` with ZERO duplicates and bounded heap memory!
                if j + 1 < outs.len() {
                    let next_ub = mul_ub_admissible(ins[i].span.ub1_f64, outs[j + 1].span.ub1_f64);
                    if !should_prune(next_ub, self.pair_seed_floor)
                        && !should_prune(
                            mul_ub_admissible(next_ub, max_ret_global),
                            effective_floor,
                        )
                    {
                        if heap.len() == heap.capacity() {
                            let next_cap = heap
                                .capacity()
                                .saturating_mul(2)
                                .max(COLD_INITIAL_HUB_HEAP_CAP);
                            if next_cap > *charged_cap {
                                let delta = (next_cap - *charged_cap)
                                    .saturating_mul(COLD_HEAP_NODE_BYTES);
                                let next_live = self
                                    .mem_used
                                    .saturating_add(delta)
                                    .saturating_add(live_out_bytes);
                                if next_live > self.mem_limit {
                                    return ColdCursorBatch::MemoryLimitHit;
                                }
                                self.mem_used = self.mem_used.saturating_add(delta);
                                self.peak_mem_used = self.peak_mem_used.max(next_live);
                                *charged_cap = next_cap;
                            }
                        }
                        heap.push(HubPairHeapNode {
                            pair_ub: next_ub,
                            m,
                            in_idx: node.in_idx,
                            out_idx: node.out_idx + 1,
                        });
                        if heap.capacity() > *charged_cap {
                            let extra = (heap.capacity() - *charged_cap)
                                .saturating_mul(COLD_HEAP_NODE_BYTES);
                            self.mem_used = self.mem_used.saturating_add(extra);
                            *charged_cap = heap.capacity();
                            let cur_live = self.mem_used.saturating_add(live_out_bytes);
                            if cur_live > self.mem_limit {
                                return ColdCursorBatch::MemoryLimitHit;
                            }
                            self.peak_mem_used = self.peak_mem_used.max(cur_live);
                        }
                    }
                }
                if j == 0 && i + 1 < ins.len() {
                    let next_ub = mul_ub_admissible(ins[i + 1].span.ub1_f64, outs[0].span.ub1_f64);
                    if !should_prune(next_ub, self.pair_seed_floor)
                        && !should_prune(
                            mul_ub_admissible(next_ub, max_ret_global),
                            effective_floor,
                        )
                    {
                        if heap.len() == heap.capacity() {
                            let next_cap = heap
                                .capacity()
                                .saturating_mul(2)
                                .max(COLD_INITIAL_HUB_HEAP_CAP);
                            if next_cap > *charged_cap {
                                let delta = (next_cap - *charged_cap)
                                    .saturating_mul(COLD_HEAP_NODE_BYTES);
                                let next_live = self
                                    .mem_used
                                    .saturating_add(delta)
                                    .saturating_add(live_out_bytes);
                                if next_live > self.mem_limit {
                                    return ColdCursorBatch::MemoryLimitHit;
                                }
                                self.mem_used = self.mem_used.saturating_add(delta);
                                self.peak_mem_used = self.peak_mem_used.max(next_live);
                                *charged_cap = next_cap;
                            }
                        }
                        heap.push(HubPairHeapNode {
                            pair_ub: next_ub,
                            m,
                            in_idx: node.in_idx + 1,
                            out_idx: 0,
                        });
                        if heap.capacity() > *charged_cap {
                            let extra = (heap.capacity() - *charged_cap)
                                .saturating_mul(COLD_HEAP_NODE_BYTES);
                            self.mem_used = self.mem_used.saturating_add(extra);
                            *charged_cap = heap.capacity();
                            let cur_live = self.mem_used.saturating_add(live_out_bytes);
                            if cur_live > self.mem_limit {
                                return ColdCursorBatch::MemoryLimitHit;
                            }
                            self.peak_mem_used = self.peak_mem_used.max(cur_live);
                        }
                    }
                }

                let in_e = ins[i];
                let out_e = outs[j];
                let u = in_e.from;
                let v = out_e.to;
                if u == v {
                    // Already emitted in Phase 0 direct O(E) 2-hop pass!
                    continue;
                }
                if !self.allow_repeated_tokens && (u == m || m == v) {
                    continue;
                }
                let ret_ub = closure.best_closing_return_ub(v, u, self.max_hops - 1);
                if ret_ub <= 0.0 {
                    continue;
                }
                let cycle_ub = mul_ub_admissible(node.pair_ub, ret_ub);
                if should_prune(cycle_ub, effective_floor) {
                    continue;
                }
                if !push_out(
                    &mut out,
                    &mut live_out_bytes,
                    &mut self.peak_mem_used,
                    self.mem_used,
                    self.mem_limit,
                    SpanSignalPairSeed {
                        u,
                        m,
                        v,
                        span_b: in_e.span,
                        span_s: out_e.span,
                        cycle_ub_f64: cycle_ub,
                    },
                ) {
                    return ColdCursorBatch::MemoryLimitHit;
                }
                emitted_from_hub += 1;
            }
        }

        if out.is_empty() {
            ColdCursorBatch::Exhausted
        } else {
            self.emitted_count = self.emitted_count.saturating_add(out.len());
            ColdCursorBatch::Batch(out)
        }
    }
}

/// Complete seed plan decided exclusively by [`UnifiedSeedPlanner`].
pub enum UnifiedSeedPlan {
    /// Explicit caller-provided ordered `(buy, sell)` BlockScan signal pairs.
    BlockScanExplicitPairs(Vec<OrderedSignalPairSeed>),
    /// Cold BlockScan streaming ordered `(u -> m -> v)` pair-span cursor.
    BlockScanColdStream(ColdBlockScanPairCursor),
    /// Backrun / State-Stream / Orderflow overlay anchors.
    OverlayAnchored(OverlayAnchorSeedPlan),
}

/// Result of [`UnifiedSeedPlanner::plan`].
pub enum SeedDecisionOutcome {
    Ready(UnifiedSeedPlan),
    Cancelled,
    DeadlineHit,
    MemoryLimitHit,
}

/// Inspectable summary of a seed plan decision (for telemetry & `D1-B` contract tests).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SeedDecisionSummary {
    BlockScanExplicitPairs {
        ordered_pairs: Vec<(u32, u32)>,
    },
    BlockScanColdStream {
        initial_hub_frontier: usize,
        sample_first_triples: Vec<(u32, u32, u32)>,
    },
    OverlayAnchored {
        active_slots: Vec<u32>,
        disabled_slots: Vec<u32>,
        required_role_mask: u8,
        require_overlay_edge: bool,
    },
}

/// Sole seed-decision authority for the unified 2–6 hop enumeration pipeline (`P0-3` / `D1-B`).
pub struct UnifiedSeedPlanner;

impl UnifiedSeedPlanner {
    /// Decides the exact starting seeds for `query` strictly from the SINGLE authoritative
    /// `FrozenClosureTable` (`P0-06`) and `JointSessionState`.
    pub(crate) fn plan(
        session: &JointSessionState,
        closure: &FrozenClosureTable,
        query: &UnifiedEnumQuery<'_>,
        mem_limit: usize,
    ) -> SeedDecisionOutcome {
        if query
            .cancel_flag
            .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
        {
            return SeedDecisionOutcome::Cancelled;
        }
        if deadline_expired_with_clock(query.deadline_at_ms, query.clock) {
            return SeedDecisionOutcome::DeadlineHit;
        }

        match &query.mode {
            UnifiedEnumMode::OverlayAnchored {
                overlay,
                require_overlay_edge,
                required_role_mask,
            } => Self::plan_overlay_anchors(
                overlay,
                *require_overlay_edge,
                *required_role_mask,
                query,
                mem_limit,
            ),
            UnifiedEnumMode::BlockScan {
                signal_pairs: Some(pairs),
            } => Self::plan_explicit_blockscan_pairs(session, closure, pairs, query, mem_limit),
            UnifiedEnumMode::BlockScan { signal_pairs: None } => {
                match ColdBlockScanPairCursor::init(session, closure, query, mem_limit) {
                    Ok(cursor) => SeedDecisionOutcome::Ready(UnifiedSeedPlan::BlockScanColdStream(
                        cursor,
                    )),
                    Err(ColdInitAbort::Cancelled) => SeedDecisionOutcome::Cancelled,
                    Err(ColdInitAbort::DeadlineHit) => SeedDecisionOutcome::DeadlineHit,
                    Err(ColdInitAbort::MemoryLimitHit) => SeedDecisionOutcome::MemoryLimitHit,
                }
            }
        }
    }

    /// Public inspectable entry point proving `seeds.rs` is the sole seed-decision module (`D1-B`).
    pub fn plan_summary(
        table: &UnifiedEnumTable,
        query: &UnifiedEnumQuery<'_>,
    ) -> Result<SeedDecisionSummary, String> {
        let (_, closure) =
            table.ensure_closure_for_query(query.allow_protocol_repeats, query.allow_repeated_pools)?;
        let guard = table.session().read().unwrap_or_else(|e| e.into_inner());
        if !guard.is_valid() {
            return Err("unified enum session is not initialized".to_string());
        }
        let mem_limit = if query.memory_limit_bytes.is_finite() && query.memory_limit_bytes >= 1.0 {
            query.memory_limit_bytes as usize
        } else {
            return Err("invalid memoryLimitBytes".to_string());
        };
        match Self::plan(&guard, &closure, query, mem_limit) {
            SeedDecisionOutcome::Ready(UnifiedSeedPlan::BlockScanExplicitPairs(pairs)) => {
                Ok(SeedDecisionSummary::BlockScanExplicitPairs {
                    ordered_pairs: pairs.into_iter().map(|p| (p.buy_slot, p.sell_slot)).collect(),
                })
            }
            SeedDecisionOutcome::Ready(UnifiedSeedPlan::BlockScanColdStream(mut cursor)) => {
                let initial_hub_frontier = cursor.initial_frontier_len();
                let sample_first_triples = match cursor.next_batch(&closure, 64, 0.0, query) {
                    ColdCursorBatch::Batch(batch) => {
                        batch.into_iter().map(|s| (s.u, s.m, s.v)).collect()
                    }
                    _ => Vec::new(),
                };
                Ok(SeedDecisionSummary::BlockScanColdStream {
                    initial_hub_frontier,
                    sample_first_triples,
                })
            }
            SeedDecisionOutcome::Ready(UnifiedSeedPlan::OverlayAnchored(plan)) => {
                let mut active_slots = Vec::with_capacity(plan.active_anchor_count);
                let mut disabled_slots = Vec::with_capacity(plan.disabled_slot_count);
                for (&slot, &hv) in plan.indices.iter().zip(plan.has_value.iter()) {
                    if hv != 0 {
                        active_slots.push(slot);
                    } else {
                        disabled_slots.push(slot);
                    }
                }
                Ok(SeedDecisionSummary::OverlayAnchored {
                    active_slots,
                    disabled_slots,
                    required_role_mask: plan.required_role_mask,
                    require_overlay_edge: plan.require_overlay_edge,
                })
            }
            SeedDecisionOutcome::Cancelled => Err("cancelled".to_string()),
            SeedDecisionOutcome::DeadlineHit => Err("deadline_hit".to_string()),
            SeedDecisionOutcome::MemoryLimitHit => Err("memory_limit".to_string()),
        }
    }

    /// Packs admitted overlay edges and disabled slots into a validated, deduplicated
    /// [`OverlayAnchorSeedPlan`] subject to cancellation, injected [`RuntimeClock`] deadline,
    /// and `mem_limit` bounds (`P0-3` / `D1-B`).
    #[allow(clippy::too_many_arguments)]
    pub fn plan_overlay_anchors_from_slots(
        admitted_edges: &[super::table::AdmittedOverlayEdge],
        disabled_slots: &[u32],
        require_overlay_edge: bool,
        required_role_mask: u8,
        deadline_at_ms: f64,
        clock: Option<&dyn RuntimeClock>,
        cancel_flag: Option<&AtomicBool>,
        mem_limit: usize,
    ) -> SeedDecisionOutcome {
        let total_ov = admitted_edges.len() + disabled_slots.len();
        let estimated_bytes = total_ov.saturating_mul(OVERLAY_ANCHOR_BYTES);
        if estimated_bytes > mem_limit {
            return SeedDecisionOutcome::MemoryLimitHit;
        }

        let mut seen_slots: FxHashSet<u32> = FxHashSet::default();
        let mut indices: Vec<u32> = Vec::with_capacity(total_ov);
        let mut has_value: Vec<u8> = Vec::with_capacity(total_ov);
        let mut val_float: Vec<f64> = Vec::with_capacity(total_ov);
        let mut quote_float: Vec<f64> = Vec::with_capacity(total_ov);
        let mut role_mask: Vec<u8> = Vec::with_capacity(total_ov);
        let mut bigint_words: Vec<u32> = Vec::with_capacity(admitted_edges.len() * 8);
        let mut bigint_offsets: Vec<u32> = Vec::with_capacity(total_ov * 4 + 1);
        let mut active_anchor_count = 0usize;
        let mut disabled_slot_count = 0usize;

        for (i, adm) in admitted_edges.iter().enumerate() {
            if (i & 255) == 0 {
                if cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed)) {
                    return SeedDecisionOutcome::Cancelled;
                }
                if deadline_expired_with_clock(deadline_at_ms, clock) {
                    return SeedDecisionOutcome::DeadlineHit;
                }
            }
            if !seen_slots.insert(adm.slot) {
                continue;
            }
            active_anchor_count += 1;
            indices.push(adm.slot);
            has_value.push(1);
            val_float.push(adm.val_float);
            quote_float.push(adm.quote_float);
            role_mask.push(adm.role_mask);
            bigint_offsets.push(bigint_words.len() as u32);
            let (rn_buf, rn_len) = super::table::u256_to_le_u32_limbs(adm.amount_out);
            bigint_words.extend_from_slice(&rn_buf[..rn_len]);
            bigint_offsets.push(bigint_words.len() as u32);
            let (rd_buf, rd_len) = super::table::u256_to_le_u32_limbs(adm.amount_in);
            bigint_words.extend_from_slice(&rd_buf[..rd_len]);
            bigint_offsets.push(bigint_words.len() as u32);
            if adm.val_num.bits() > 0 && adm.val_den.bits() > 0 {
                bigint_words.extend(adm.val_num.iter_u32_digits());
                bigint_offsets.push(bigint_words.len() as u32);
                bigint_words.extend(adm.val_den.iter_u32_digits());
            } else {
                // P0-03: Unvalued raw-quote overlay edge -> empty `val_n/val_d` (`has_val = false`).
                bigint_offsets.push(bigint_words.len() as u32);
            }
        }
        for (i, &slot) in disabled_slots.iter().enumerate() {
            if (i & 255) == 0 {
                if cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed)) {
                    return SeedDecisionOutcome::Cancelled;
                }
                if deadline_expired_with_clock(deadline_at_ms, clock) {
                    return SeedDecisionOutcome::DeadlineHit;
                }
            }
            if !seen_slots.insert(slot) {
                continue;
            }
            disabled_slot_count += 1;
            indices.push(slot);
            has_value.push(0);
            val_float.push(1.0);
            quote_float.push(0.0);
            role_mask.push(0);
            let pos = bigint_words.len() as u32;
            bigint_offsets.push(pos);
            bigint_offsets.push(pos);
            bigint_offsets.push(pos);
            bigint_offsets.push(pos);
        }
        bigint_offsets.push(bigint_words.len() as u32);

        SeedDecisionOutcome::Ready(UnifiedSeedPlan::OverlayAnchored(OverlayAnchorSeedPlan {
            indices,
            has_value,
            val_float,
            quote_float,
            role_mask,
            bigint_words,
            bigint_offsets,
            require_overlay_edge,
            required_role_mask,
            active_anchor_count,
            disabled_slot_count,
        }))
    }

    fn plan_overlay_anchors(
        overlay: &FrameOverlayLayer,
        require_overlay_edge: bool,
        required_role_mask: u8,
        query: &UnifiedEnumQuery<'_>,
        mem_limit: usize,
    ) -> SeedDecisionOutcome {
        Self::plan_overlay_anchors_from_slots(
            &overlay.admitted_edges,
            &overlay.disabled_slots,
            require_overlay_edge,
            required_role_mask,
            query.deadline_at_ms,
            query.clock,
            query.cancel_flag,
            mem_limit,
        )
    }

    fn plan_explicit_blockscan_pairs(
        session: &JointSessionState,
        closure: &FrozenClosureTable,
        pairs: &[(u32, u32)],
        query: &UnifiedEnumQuery<'_>,
        mem_limit: usize,
    ) -> SeedDecisionOutcome {
        let edges = session.edges();
        let slot_active = session.slot_active();
        let words = session.bigint_words();
        let core_mask = if query.allow_repeated_pools {
            None
        } else {
            session.two_pool_core_alive()
        };
        let max_hops = query.max_hops.clamp(2, 6);
        let min_ratio = (10_000.0 + query.min_spread_bps) / 10_000.0;
        let break_floor = min_ratio * SEED_EARLY_BREAK_MARGIN;
        let effective_proto = query.allow_protocol_repeats && closure.graph_has_protocol();
        let prefix_bounds =
            PrefixBounds::new(query.prefix_pruning_enabled, query.max_prefix_drawdown_bps);

        let is_live_edge = |slot: u32| -> bool {
            let idx = slot as usize;
            if idx >= edges.len()
                || !slot_active[idx]
                || !edges[idx].has_value
                || closure.is_slot_disabled(slot)
                || core_mask.is_some_and(|m| !m[idx])
            {
                return false;
            }
            if !query.allow_repeated_tokens && edges[idx].from == edges[idx].to {
                return false;
            }
            true
        };

        let edge_conflicts = |b: u32, s: u32| -> bool {
            if query.allow_repeated_pools {
                return false;
            }
            let eb = &edges[b as usize];
            let es = &edges[s as usize];
            if eb.pool == es.pool {
                return true;
            }
            if session.has_extra_resources() {
                let ex_b = session.extra_resources_of(b as usize);
                let ex_s = session.extra_resources_of(s as usize);
                if ex_b.contains(&es.pool) || ex_s.contains(&eb.pool) {
                    return true;
                }
                if !ex_b.is_empty() && !ex_s.is_empty() {
                    return ex_b.iter().any(|r| ex_s.contains(r));
                }
            }
            false
        };

        let resolve_norm_rate = |slot: u32| -> (f64, bool) {
            let e = &edges[slot as usize];
            let (raw_f, exact_only) = if let Some((pn, pd)) = closure.patched_quote(slot) {
                let qf = fast_positive_ratio_float(pn, pd);
                if qf.is_finite() && qf > 0.0 {
                    (qf, false)
                } else {
                    (f64::INFINITY, true)
                }
            } else if e.quote_exact_only || !e.quote_float.is_finite() || e.quote_float <= 0.0 {
                (f64::INFINITY, true)
            } else {
                (e.quote_float, false)
            };
            if exact_only {
                (f64::INFINITY, true)
            } else {
                let nr = norm_rate(raw_f, closure.scale_of(e.from), closure.scale_of(e.to));
                if nr.is_finite() && nr > 0.0 {
                    (nr, false)
                } else {
                    (f64::INFINITY, true)
                }
            }
        };

        let mut seen: FxHashSet<(u32, u32)> = FxHashSet::default();
        let mut seen_cap_charged = 0usize;
        let mut out: Vec<OrderedSignalPairSeed> = Vec::new();
        let mut out_cap_charged = 0usize;
        let mut bytes_used = 0usize;
        let token_in_proto = session.token_in_protocol_count();

        for (i, &(b, s)) in pairs.iter().enumerate() {
            if (i & 63) == 0 {
                if query
                    .cancel_flag
                    .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                {
                    return SeedDecisionOutcome::Cancelled;
                }
                if deadline_expired_with_clock(query.deadline_at_ms, query.clock) {
                    return SeedDecisionOutcome::DeadlineHit;
                }
            }
            if b == s || seen.contains(&(b, s)) {
                continue;
            }
            // P0-05: Charge `seen` hash-table capacity BEFORE/ON `seen.insert((b, s))` (prior to
            // edge-validity checks!) so large distinct invalid explicit pair inputs abort cleanly
            // with `MemoryLimitHit` instead of growing `seen` unbounded with `bytes_used == 0`!
            let next_seen_slots = if seen.len() >= seen.capacity() {
                seen.capacity().saturating_mul(2).max(4)
            } else {
                seen.capacity()
            }
            .max(seen.len().saturating_add(1));
            if next_seen_slots > seen_cap_charged {
                let delta = next_seen_slots
                    .saturating_sub(seen_cap_charged)
                    .saturating_mul(EXPLICIT_SEEN_BUCKET_BYTES);
                if bytes_used.saturating_add(delta) > mem_limit {
                    return SeedDecisionOutcome::MemoryLimitHit;
                }
                bytes_used = bytes_used.saturating_add(delta);
                seen_cap_charged = next_seen_slots;
            }
            seen.insert((b, s));
            let actual_seen_slots = seen.capacity().max(seen.len());
            if actual_seen_slots > seen_cap_charged {
                let delta = actual_seen_slots
                    .saturating_sub(seen_cap_charged)
                    .saturating_mul(EXPLICIT_SEEN_BUCKET_BYTES);
                bytes_used = bytes_used.saturating_add(delta);
                seen_cap_charged = actual_seen_slots;
                if bytes_used > mem_limit {
                    return SeedDecisionOutcome::MemoryLimitHit;
                }
            }
            if !is_live_edge(b) || !is_live_edge(s) {
                continue;
            }
            let eb = &edges[b as usize];
            let es = &edges[s as usize];
            if eb.to != es.from {
                continue;
            }
            if edge_conflicts(b, s) {
                continue;
            }
            let u = eb.from;
            let m = eb.to;
            let v = es.to;
            if max_hops == 2 && u != v {
                continue;
            }

            // Preserve existing prefix-pruning validity on ordered `(b, s)` seeds when BOTH legs
            // carry WETH marks (conservatively pass when either leg lacks a WETH mark — `P0-03`).
            if prefix_bounds.enabled && eb.has_val && es.has_val {
                let patch_b = closure.patched_quote(b);
                let patch_s = closure.patched_quote(s);
                let ex_b = patch_b.is_some()
                    || eb.val_exact_only
                    || !eb.val_float.is_finite()
                    || eb.val_float <= 0.0;
                let ex_s = patch_s.is_some()
                    || es.val_exact_only
                    || !es.val_float.is_finite()
                    || es.val_float <= 0.0;
                let ok_seed = prefix_bounds.passes_seed_pair(
                    eb.val_float,
                    ex_b,
                    es.val_float,
                    ex_s,
                    || {
                        let (vnb, vdb) = if let Some((pn, pd)) = patch_b {
                            let orn = eb.rate_n.load(words);
                            let ord = eb.rate_d.load(words);
                            let mut vn = eb.val_n.load(words);
                            let mut vd = eb.val_d.load(words);
                            if orn.bits() > 0 && ord.bits() > 0 {
                                vn *= pn;
                                vn *= &ord;
                                vd *= pd;
                                vd *= &orn;
                            }
                            (vn, vd)
                        } else {
                            (eb.val_n.load(words), eb.val_d.load(words))
                        };
                        let (vns, vds) = if let Some((pn, pd)) = patch_s {
                            let orn = es.rate_n.load(words);
                            let ord = es.rate_d.load(words);
                            let mut vn = es.val_n.load(words);
                            let mut vd = es.val_d.load(words);
                            if orn.bits() > 0 && ord.bits() > 0 {
                                vn *= pn;
                                vn *= &ord;
                                vd *= pd;
                                vd *= &orn;
                            }
                            (vn, vd)
                        } else {
                            (es.val_n.load(words), es.val_d.load(words))
                        };
                        (vnb * vns, vdb * vds)
                    },
                );
                if !ok_seed {
                    continue;
                }
            }

            let (r_b, b_exact_only) = resolve_norm_rate(b);
            let (r_s, s_exact_only) = resolve_norm_rate(s);
            let pair_ub = mul_ub_admissible(r_b, r_s);

            let u_has_in_proto = token_in_proto.get(u as usize).copied().unwrap_or(0) > 0;
            let can_extend_u_eq_v = (query.allow_repeated_tokens && max_hops >= 3)
                || (effective_proto
                    && max_hops >= 4
                    && (eb.is_protocol || es.is_protocol || u_has_in_proto));
            let ret_ub = if u == v {
                let mut r = 1.0_f64;
                if can_extend_u_eq_v {
                    let ext = closure.best_closing_return_ub(v, u, max_hops - 1);
                    if !ext.is_finite() || ext > r {
                        r = ext;
                    }
                }
                r
            } else {
                closure.best_closing_return_ub(v, u, max_hops - 1)
            };
            if ret_ub <= 0.0 {
                continue;
            }
            let cycle_ub_f64 = mul_ub_admissible(pair_ub, ret_ub);
            if should_prune(cycle_ub_f64, break_floor) {
                continue;
            }

            if out.len() == out.capacity() {
                let next_cap = out.capacity().saturating_mul(2).max(4);
                let delta = next_cap
                    .saturating_sub(out_cap_charged)
                    .saturating_mul(EXPLICIT_PAIR_SEED_BYTES);
                if bytes_used.saturating_add(delta) > mem_limit {
                    return SeedDecisionOutcome::MemoryLimitHit;
                }
                bytes_used = bytes_used.saturating_add(delta);
                out_cap_charged = next_cap;
            }
            out.push(OrderedSignalPairSeed {
                buy_slot: b,
                sell_slot: s,
                u,
                m,
                v,
                r_b,
                r_s,
                b_exact_only,
                s_exact_only,
                cycle_ub_f64,
            });
            if out.capacity() > out_cap_charged {
                let delta = (out.capacity() - out_cap_charged)
                    .saturating_mul(EXPLICIT_PAIR_SEED_BYTES);
                bytes_used = bytes_used.saturating_add(delta);
                out_cap_charged = out.capacity();
                if bytes_used > mem_limit {
                    return SeedDecisionOutcome::MemoryLimitHit;
                }
            }
        }

        out.sort_unstable_by(|a, b| {
            cmp_ub_desc(a.cycle_ub_f64, b.cycle_ub_f64)
                .then_with(|| a.buy_slot.cmp(&b.buy_slot))
                .then_with(|| a.sell_slot.cmp(&b.sell_slot))
        });

        SeedDecisionOutcome::Ready(UnifiedSeedPlan::BlockScanExplicitPairs(out))
    }
}
