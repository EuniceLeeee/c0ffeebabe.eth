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
const EXPLICIT_PAIR_SEED_BYTES: usize = 64;
/// Conservative memory charge per heap frontier node in `ColdBlockScanPairCursor`.
const COLD_HEAP_NODE_BYTES: usize = 40;
/// Conservative memory charge per overlay anchor edge packed into `OverlayAnchorSeedPlan`.
const OVERLAY_ANCHOR_BYTES: usize = 96;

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
    /// Per-hub Young-tableau frontier `(hub_m, per_hub_max_heap)` processed in round-robin waves.
    hub_frontiers: Vec<(u32, BinaryHeap<HubPairHeapNode>)>,
    hub_cursor: usize,
    /// Direct O(E) 2-hop closing pairs (`u == v`) yielded FIRST before general `(u != v)` waves.
    two_hop_direct: Vec<SpanSignalPairSeed>,
    two_hop_offset: usize,
    pair_seed_floor: f64,
    break_floor: f64,
    max_hops: usize,
    allow_repeated_tokens: bool,
    mem_used: usize,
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

        // Phase 0: Direct O(E) 2-hop closing pairs (`u -> m -> u`) — guarantees all 2-hop cycles
        // (and 4-hop ERC-4626 protocol-repeat seeds) emit in < 2 ms with zero spam-hub starvation!
        let mut two_hop_direct: Vec<SpanSignalPairSeed> = Vec::new();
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
            if should_prune(mul_ub_admissible(ins[0].span.ub1_f64, max_out), break_floor) {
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
                if should_prune(mul_ub_admissible(in_e.span.ub1_f64, max_out), break_floor) {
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
                let can_extend = query.allow_repeated_tokens
                    || (effective_proto && (in_e.span.has_proto || span_s.has_proto));
                let cycle_ub = if can_extend && max_hops >= 4 {
                    let ext = closure.best_closing_return_ub(u, u, max_hops - 1);
                    mul_ub_admissible(prod, ext.max(1.0))
                } else {
                    prod
                };
                if should_prune(cycle_ub, break_floor) {
                    continue;
                }
                mem_used = mem_used.saturating_add(std::mem::size_of::<SpanSignalPairSeed>());
                if mem_used > mem_limit {
                    return Err(ColdInitAbort::MemoryLimitHit);
                }
                two_hop_direct.push(SpanSignalPairSeed {
                    u,
                    m: m_u32,
                    v: u,
                    span_b: in_e.span,
                    span_s,
                    cycle_ub_f64: cycle_ub,
                });
            }
        }
        two_hop_direct.sort_unstable_by(|a, b| {
            cmp_ub_desc(a.cycle_ub_f64, b.cycle_ub_f64)
                .then_with(|| a.u.cmp(&b.u))
                .then_with(|| a.m.cmp(&b.m))
        });

        // Phase 1+: For `3 <= max_hops <= 6`, O(V) per-hub Young-tableau frontiers (at most 1 node
        // per hub initially!) ordered descending by hub degree/UB for zero spam-hub starvation.
        let mut hub_ranked: Vec<(f64, u32)> = Vec::new();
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
                hub_ranked.push((top_pair_ub, m_u32));
            }
            hub_ranked.sort_unstable_by(|a, b| cmp_ub_desc(a.0, b.0).then_with(|| a.1.cmp(&b.1)));
        }

        let mut hub_frontiers: Vec<(u32, BinaryHeap<HubPairHeapNode>)> =
            Vec::with_capacity(hub_ranked.len());
        for (top_pair_ub, m_u32) in hub_ranked {
            mem_used = mem_used.saturating_add(COLD_HEAP_NODE_BYTES);
            if mem_used > mem_limit {
                return Err(ColdInitAbort::MemoryLimitHit);
            }
            let mut h = BinaryHeap::with_capacity(4);
            h.push(HubPairHeapNode {
                pair_ub: top_pair_ub,
                m: m_u32,
                in_idx: 0,
                out_idx: 0,
            });
            hub_frontiers.push((m_u32, h));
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
            mem_limit,
            emitted_count: 0,
        })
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
        let mut out: Vec<SpanSignalPairSeed> = Vec::with_capacity(max_batch.min(512));

        // 1. Drain direct O(E) 2-hop closing pairs FIRST (`u == v`).
        while self.two_hop_offset < self.two_hop_direct.len() && out.len() < max_batch {
            let s = self.two_hop_direct[self.two_hop_offset];
            self.two_hop_offset += 1;
            if !should_prune(s.cycle_ub_f64, effective_floor) {
                out.push(s);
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
            let (m, ref mut heap) = self.hub_frontiers[h_idx];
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
                self.mem_used = self.mem_used.saturating_sub(COLD_HEAP_NODE_BYTES);

                if should_prune(node.pair_ub, self.pair_seed_floor)
                    || should_prune(
                        mul_ub_admissible(node.pair_ub, max_ret_global),
                        effective_floor,
                    )
                {
                    let dropped = heap.len();
                    heap.clear();
                    self.mem_used = self
                        .mem_used
                        .saturating_sub(dropped.saturating_mul(COLD_HEAP_NODE_BYTES));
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
                        self.mem_used = self.mem_used.saturating_add(COLD_HEAP_NODE_BYTES);
                        if self.mem_used > self.mem_limit {
                            return ColdCursorBatch::MemoryLimitHit;
                        }
                        heap.push(HubPairHeapNode {
                            pair_ub: next_ub,
                            m,
                            in_idx: node.in_idx,
                            out_idx: node.out_idx + 1,
                        });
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
                        self.mem_used = self.mem_used.saturating_add(COLD_HEAP_NODE_BYTES);
                        if self.mem_used > self.mem_limit {
                            return ColdCursorBatch::MemoryLimitHit;
                        }
                        heap.push(HubPairHeapNode {
                            pair_ub: next_ub,
                            m,
                            in_idx: node.in_idx + 1,
                            out_idx: 0,
                        });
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
                out.push(SpanSignalPairSeed {
                    u,
                    m,
                    v,
                    span_b: in_e.span,
                    span_s: out_e.span,
                    cycle_ub_f64: cycle_ub,
                });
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
                match ColdBlockScanPairCursor::init(closure, query, mem_limit) {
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
            bigint_words.extend_from_slice(&adm.rate_num.to_u32_digits());
            bigint_offsets.push(bigint_words.len() as u32);
            bigint_words.extend_from_slice(&adm.rate_den.to_u32_digits());
            bigint_offsets.push(bigint_words.len() as u32);
            bigint_words.extend_from_slice(&adm.val_num.to_u32_digits());
            bigint_offsets.push(bigint_words.len() as u32);
            bigint_words.extend_from_slice(&adm.val_den.to_u32_digits());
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
        let mut out: Vec<OrderedSignalPairSeed> = Vec::with_capacity(pairs.len().min(4096));
        let mut bytes_used = 0usize;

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
            if b == s || !seen.insert((b, s)) || !is_live_edge(b) || !is_live_edge(s) {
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

            let can_extend_u_eq_v = query.allow_repeated_tokens
                || (effective_proto && (eb.is_protocol || es.is_protocol));
            let ret_ub = if u == v {
                let mut r = 1.0_f64;
                if can_extend_u_eq_v && max_hops >= 4 {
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

            bytes_used = bytes_used.saturating_add(EXPLICIT_PAIR_SEED_BYTES);
            if bytes_used > mem_limit {
                return SeedDecisionOutcome::MemoryLimitHit;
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
        }

        out.sort_unstable_by(|a, b| {
            cmp_ub_desc(a.cycle_ub_f64, b.cycle_ub_f64)
                .then_with(|| a.buy_slot.cmp(&b.buy_slot))
                .then_with(|| a.sell_slot.cmp(&b.sell_slot))
        });

        SeedDecisionOutcome::Ready(UnifiedSeedPlan::BlockScanExplicitPairs(out))
    }
}
