//! Stage 4 Unified Lossless 2–6 Hop Enumeration Kernel (`UnifiedEnumKernel`) shared by
//! BlockScan, State-Stream, and Backrun.
//!
//! Absorbs ALL BlockScan `joint_dfs.rs` optimizations into ONE unified lossless engine:
//! 1. Flat pre-sorted `CsrAdj` / `FrozenClosureTable` outgoing & incoming adjacency arrays;
//! 2. `out_bloom / in_bloom + TokenAdjOverride` zero-copy incremental overlay layering per frame;
//! 3. Dual-bound fast float + exact `BigUint` prefix pruning (`PrefixBounds`: `prefix_reject_bound`
//!    / `prefix_accept_bound`);
//! 4. Direct final-hop closure pruning (`final_hop_unclosed_pruned`);
//! 5. Per-thread reusable `UnifiedWorkerState` workspace (zero recursive `Vec`/`HashSet` allocs);
//! 6. R-21 `< 1 ms` `cancel_flag` abort inside inner search loops, R-02 lossless `OwnedSparse`
//!    long-tail coverage (zero old DFS fallback & zero `covers_all_hubs`), R-04 4-hop ERC-4626
//!    `allow_protocol_repeats`, and ADR-008 injected `RuntimeClock`.
//!
//! `#![forbid(unsafe_code)]`; ZERO runtime `.unwrap()`/`.expect()`.

#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
use std::time::Instant;

use mev_contracts::clock::RuntimeClock;
use mev_revm::revm_core::{shared_hot_pool, HotInFlightGuard, HOT_POOL_THREADS};
use num_bigint::BigUint;
use rayon::prelude::*;

use crate::closure::{
    cmp_ub_desc, edge_conflicts_with_path, edges_conflict,
    enumerate_with_frozen_closure_slices_with_clock, is_protocol_repeat_eligible_closure,
    mul_ub_admissible, norm_rate, should_prune, FrozenClosureTable, PairSpan,
};
use crate::econ_rules::EnumeratedCycleCandidate;
use crate::joint_dfs::{
    fast_positive_ratio_float, CompactJointOverlaySlices, FxHashMap, FxHashSet, JointSessionState,
    RouteKey,
};
use crate::{above_spread, deadline_expired_with_clock, EnumerationStats};

use super::table::{FrameOverlayLayer, UnifiedEnumTable};
use super::workspace::{PrefixBounds, UnifiedMidCand, UnifiedWorkerState};

/// Safety slack for IEEE-754 float pre-filters (never falsely drops an exact `BigUint` match).
const UNIFIED_FLOAT_SPREAD_SLACK: f64 = 1.0 - 1e-8;
const UNIFIED_FLOAT_ACCEPT_MARGIN: f64 = 1.0 + 1e-8;
const UNIFIED_EARLY_BREAK_MARGIN: f64 = 1.0 - 1e-8;

/// Operating mode for [`UnifiedEnumKernel`].
pub enum UnifiedEnumMode<'a> {
    /// State-Stream / MEV-Share / MEV-Blocker / SERVO / Public Mempool backrun frame
    /// anchored to a zero-copy [`FrameOverlayLayer`].
    OverlayAnchored {
        overlay: &'a FrameOverlayLayer,
        require_overlay_edge: bool,
        required_role_mask: u8,
    },
    /// BlockScan lossless 2–6 hop base-graph enumeration over `FrozenClosureTable` + `CsrAdj`.
    /// When `signal_pairs` is `Some`, enumerates all 2–6 hop positive-spread cycles rooted at
    /// `(buy_slot, sell_slot)` (guaranteed 100% recall superset of legacy `joint_dfs`!).
    /// When `signal_pairs` is `None`, automatically discovers all positive-spread base signal
    /// pairs over `FrozenClosureTable` and enumerates all 2–6 hop positive-spread cycles!
    BlockScan {
        signal_pairs: Option<&'a [(u32, u32)]>,
    },
}

/// Unified enumeration query parameters shared by BlockScan, State-Stream, and Backrun.
pub struct UnifiedEnumQuery<'a> {
    pub mode: UnifiedEnumMode<'a>,
    pub funding_tokens: &'a [u32],
    pub funding_empty: bool,
    pub min_spread_bps: f64,
    pub max_hops: usize,
    pub allow_repeated_pools: bool,
    pub allow_repeated_tokens: bool,
    pub allow_protocol_repeats: bool,
    pub prefix_pruning_enabled: bool,
    pub max_prefix_drawdown_bps: f64,
    pub max_results: Option<usize>,
    pub threads: u32,
    pub memory_limit_bytes: f64,
    pub deadline_at_ms: f64,
    pub cancel_flag: Option<&'a AtomicBool>,
    pub clock: Option<&'a dyn RuntimeClock>,
}

/// A single lossless enumerated arbitrage cycle returned by [`UnifiedEnumKernel`].
#[derive(Debug, Clone, PartialEq)]
pub struct UnifiedEnumCycle {
    pub edge_slots: Vec<u32>,
    pub edge_ids: Vec<String>,
    pub hops: usize,
    pub spread_num: BigUint,
    pub spread_den: BigUint,
    pub spread_bps: f64,
}

impl UnifiedEnumCycle {
    /// Converts directly into [`EnumeratedCycleCandidate`] for `econ_rules` / `UnifiedSeatSelector`.
    pub fn to_enumerated_candidate(&self) -> EnumeratedCycleCandidate {
        EnumeratedCycleCandidate {
            edge_ids: self.edge_ids.clone(),
            spread_num: self.spread_num.clone(),
            spread_den: self.spread_den.clone(),
            spread_bps: self.spread_bps,
            hops: self.hops,
        }
    }
}

/// Complete output of [`UnifiedEnumKernel::enumerate`].
#[derive(Debug, Clone)]
pub struct UnifiedEnumResult {
    pub cycles: Vec<UnifiedEnumCycle>,
    pub stats: EnumerationStats,
    pub used_frozen_closure: bool,
    pub cancelled: bool,
    pub elapsed_ms: f64,
    pub worker_workspace_reuses: u64,
}

/// Unified lossless 2–6 hop enumeration engine shared across BlockScan, State-Stream, and Backrun.
pub struct UnifiedEnumKernel;

impl UnifiedEnumKernel {
    /// Executes lossless 2–6 hop enumeration on `table` using `query` strictly inside
    /// `shared_hot_pool()` (`HotInFlightGuard` active).
    pub fn enumerate(
        table: &UnifiedEnumTable,
        query: UnifiedEnumQuery<'_>,
    ) -> Result<UnifiedEnumResult, String> {
        let started = Instant::now();
        if !(2..=6).contains(&query.max_hops) {
            return Err(format!(
                "unified enum max_hops must be in 2..=6, got {}",
                query.max_hops
            ));
        }
        if !query.min_spread_bps.is_finite() || query.min_spread_bps < 0.0 {
            return Err("unified enum min_spread_bps must be finite and >= 0".to_string());
        }
        if !query.max_prefix_drawdown_bps.is_finite()
            || !(0.0..=10_000.0).contains(&query.max_prefix_drawdown_bps)
        {
            return Err(
                "unified enum max_prefix_drawdown_bps must be finite in 0..=10000".to_string(),
            );
        }

        if query
            .cancel_flag
            .is_some_and(|f| f.load(AtomicOrdering::Acquire))
        {
            let mut stats = EnumerationStats::new_joint_fields(
                query.prefix_pruning_enabled,
                query.max_prefix_drawdown_bps,
                query.allow_repeated_tokens,
                0.0,
            );
            stats.traversal = "unified-frozen-closure".into();
            stats.gate_rule = "unified-lossless-bnb".into();
            stats.deadline_hit = true;
            stats.phase = "cancelled".into();
            return Ok(UnifiedEnumResult {
                cycles: Vec::new(),
                stats,
                used_frozen_closure: true,
                cancelled: true,
                elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                worker_workspace_reuses: 0,
            });
        }

        match query.mode {
            UnifiedEnumMode::OverlayAnchored {
                overlay,
                require_overlay_edge,
                required_role_mask,
            } => Self::enumerate_overlay_anchored(
                table,
                overlay,
                require_overlay_edge,
                required_role_mask,
                &query,
                started,
            ),
            UnifiedEnumMode::BlockScan { signal_pairs } => {
                Self::enumerate_blockscan(table, signal_pairs, &query, started)
            }
        }
    }

    fn enumerate_overlay_anchored(
        table: &UnifiedEnumTable,
        overlay: &FrameOverlayLayer,
        require_overlay_edge: bool,
        required_role_mask: u8,
        query: &UnifiedEnumQuery<'_>,
        started: Instant,
    ) -> Result<UnifiedEnumResult, String> {
        let closure = table.ensure_closure(query.allow_protocol_repeats)?;
        let total_ov = overlay.admitted_edges.len() + overlay.disabled_slots.len();

        let mut indices: Vec<u32> = Vec::with_capacity(total_ov);
        let mut has_value: Vec<u8> = Vec::with_capacity(total_ov);
        let mut val_float: Vec<f64> = Vec::with_capacity(total_ov);
        let mut quote_float: Vec<f64> = Vec::with_capacity(total_ov);
        let mut role_mask: Vec<u8> = Vec::with_capacity(total_ov);
        let mut bigint_words: Vec<u32> = Vec::with_capacity(overlay.admitted_edges.len() * 8);
        let mut bigint_offsets: Vec<u32> = Vec::with_capacity(total_ov * 4 + 1);

        for adm in &overlay.admitted_edges {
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
        for &slot in &overlay.disabled_slots {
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

        let guard = table.session().read().unwrap_or_else(|e| e.into_inner());
        let slices = CompactJointOverlaySlices {
            indices: &indices,
            has_value: &has_value,
            val_float: &val_float,
            quote_float: &quote_float,
            bigint_words: &bigint_words,
            bigint_offsets: &bigint_offsets,
            signal_buys: &[],
            signal_sells: &[],
            funding_tokens: query.funding_tokens,
            funding_empty: query.funding_empty,
            min_spread_bps: query.min_spread_bps,
            max_hops: query.max_hops as f64,
            allow_repeated_pools: query.allow_repeated_pools,
            allow_repeated_tokens: query.allow_repeated_tokens,
            allow_protocol_repeats: query.allow_protocol_repeats,
            prefix_pruning_enabled: query.prefix_pruning_enabled,
            max_prefix_drawdown_bps: query.max_prefix_drawdown_bps,
            hop_tokens_per_step: guard.hop_tokens_per_step() as f64,
            deadline_at_ms: query.deadline_at_ms,
            threads: query.threads.max(1),
            memory_limit_bytes: query.memory_limit_bytes,
            max_results: query.max_results.map(|k| k.min(u32::MAX as usize) as u32),
            require_overlay_edge,
            overlay_role_mask: Some(&role_mask),
            required_role_mask,
            cancel_flag: query.cancel_flag,
        };

        let mut cycles: Vec<UnifiedEnumCycle> = Vec::new();
        let (ws_probe, was_reused) = UnifiedWorkerState::acquire(
            table.pool_count(),
            table.token_count(),
            query.max_hops,
            guard.has_extra_resources(),
        );
        ws_probe.release();

        let res = enumerate_with_frozen_closure_slices_with_clock(
            &guard,
            &closure,
            slices,
            query.clock,
            |path, n, d| {
                let mut edge_slots = Vec::with_capacity(path.len());
                let mut edge_ids = Vec::with_capacity(path.len());
                for &slot_usize in path {
                    let slot = slot_usize as u32;
                    edge_slots.push(slot);
                    if let Some(eid) = table.slot_edge_id(slot) {
                        edge_ids.push(eid.to_string());
                    }
                }
                if edge_ids.len() == path.len() {
                    let spread_bps = UnifiedEnumTable::spread_bps_from_ratio(n, d);
                    cycles.push(UnifiedEnumCycle {
                        hops: edge_ids.len(),
                        edge_slots,
                        edge_ids,
                        spread_num: n.clone(),
                        spread_den: d.clone(),
                        spread_bps,
                    });
                }
                Ok(())
            },
        );

        match res {
            Ok(mut stats) => {
                stats.traversal = "unified-frozen-closure".into();
                stats.gate_rule = "unified-lossless-bnb".into();
                Ok(UnifiedEnumResult {
                    cycles,
                    stats,
                    used_frozen_closure: true,
                    cancelled: false,
                    elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                    worker_workspace_reuses: u64::from(was_reused),
                })
            }
            Err(err) if err == "cancelled" => {
                let mut stats = EnumerationStats::new_joint_fields(
                    query.prefix_pruning_enabled,
                    query.max_prefix_drawdown_bps,
                    query.allow_repeated_tokens,
                    0.0,
                );
                stats.traversal = "unified-frozen-closure".into();
                stats.gate_rule = "unified-lossless-bnb".into();
                stats.deadline_hit = true;
                stats.phase = "cancelled".into();
                Ok(UnifiedEnumResult {
                    cycles: Vec::new(),
                    stats,
                    used_frozen_closure: true,
                    cancelled: true,
                    elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                    worker_workspace_reuses: u64::from(was_reused),
                })
            }
            Err(err) => Err(err),
        }
    }

    fn enumerate_blockscan(
        table: &UnifiedEnumTable,
        signal_pairs: Option<&[(u32, u32)]>,
        query: &UnifiedEnumQuery<'_>,
        started: Instant,
    ) -> Result<UnifiedEnumResult, String> {
        let closure = table.ensure_closure(query.allow_protocol_repeats)?;
        let guard = table.session().read().unwrap_or_else(|e| e.into_inner());
        if !guard.is_valid() {
            return Err("unified enum session is not initialized".to_string());
        }

        let _hot_guard = HotInFlightGuard::enter();
        let (stats, raw_cycles, cancelled, reuses) = shared_hot_pool().install(|| {
            run_blockscan_on_frozen_closure(&guard, &closure, signal_pairs, query)
        })?;

        let mut cycles = Vec::with_capacity(raw_cycles.len());
        for (path, n, d) in raw_cycles {
            let mut edge_slots = Vec::with_capacity(path.len());
            let mut edge_ids = Vec::with_capacity(path.len());
            for slot_usize in path {
                let slot = slot_usize as u32;
                edge_slots.push(slot);
                if let Some(eid) = table.slot_edge_id(slot) {
                    edge_ids.push(eid.to_string());
                }
            }
            if edge_ids.len() == edge_slots.len() {
                let spread_bps = UnifiedEnumTable::spread_bps_from_ratio(&n, &d);
                cycles.push(UnifiedEnumCycle {
                    hops: edge_ids.len(),
                    edge_slots,
                    edge_ids,
                    spread_num: n,
                    spread_den: d,
                    spread_bps,
                });
            }
        }

        Ok(UnifiedEnumResult {
            cycles,
            stats,
            used_frozen_closure: true,
            cancelled,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
            worker_workspace_reuses: reuses,
        })
    }
}

struct BlockScanCtx<'a> {
    session: &'a JointSessionState,
    table: &'a FrozenClosureTable,
    funding_set: &'a FxHashSet<u32>,
    funding_empty: bool,
    max_hops: usize,
    threshold: &'a BigUint,
    spread_reject_f64: f64,
    spread_accept_f64: f64,
    float_break_threshold: f64,
    prefix_bounds: &'a PrefixBounds,
    allow_repeated_pools: bool,
    allow_repeated_tokens: bool,
    allow_protocol_repeats: bool,
    deadline_at_ms: f64,
    deadline_hit_flag: &'a AtomicBool,
    cancel_flag: Option<&'a AtomicBool>,
    clock: Option<&'a dyn RuntimeClock>,
}

impl<'a> BlockScanCtx<'a> {
    #[inline]
    fn edge_ub_norm(&self, slot: u32) -> f64 {
        let e = &self.session.edges()[slot as usize];
        if e.quote_exact_only || !e.quote_float.is_finite() || e.quote_float <= 0.0 {
            f64::INFINITY
        } else {
            norm_rate(
                e.quote_float,
                self.table.scale_of(e.from),
                self.table.scale_of(e.to),
            )
        }
    }

    #[inline]
    fn compute_exact_cycle_ratio(&self, raw_edges: &[u32]) -> (BigUint, BigUint) {
        let edges = self.session.edges();
        let words = self.session.bigint_words();
        let mut num = BigUint::from(1u32);
        let mut den = BigUint::from(1u32);
        for &eid in raw_edges {
            let e = &edges[eid as usize];
            num *= e.rate_n.load(words);
            den *= e.rate_d.load(words);
        }
        (num, den)
    }

    #[inline]
    fn token_has_in_protocol(&self, tok: u32) -> bool {
        self.session
            .token_in_protocol_count()
            .get(tok as usize)
            .is_some_and(|&c| c > 0)
    }
}

struct BlockScanWorkerAcc {
    ws: UnifiedWorkerState,
    emitted: Vec<(Vec<usize>, BigUint, BigUint)>,
    expanded: u64,
    joins: u64,
    prefix_pruned_joint: u64,
    final_hop_unclosed_pruned: u64,
    deadline_ticks: u32,
    local_aborted: bool,
    was_reused: bool,
}

impl BlockScanWorkerAcc {
    fn acquire(ctx: &BlockScanCtx<'_>) -> Self {
        let (ws, was_reused) = UnifiedWorkerState::acquire(
            ctx.session.pools_len(),
            ctx.table.tokens_len(),
            ctx.max_hops,
            ctx.session.has_extra_resources(),
        );
        Self {
            ws,
            emitted: Vec::new(),
            expanded: 0,
            joins: 0,
            prefix_pruned_joint: 0,
            final_hop_unclosed_pruned: 0,
            deadline_ticks: 0,
            local_aborted: false,
            was_reused,
        }
    }

    #[inline]
    fn check_abort(&mut self, ctx: &BlockScanCtx<'_>) -> bool {
        if self.local_aborted {
            return true;
        }
        if ctx.deadline_hit_flag.load(AtomicOrdering::Relaxed)
            || ctx
                .cancel_flag
                .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
        {
            ctx.deadline_hit_flag.store(true, AtomicOrdering::Relaxed);
            self.local_aborted = true;
            return true;
        }
        self.deadline_ticks = self.deadline_ticks.wrapping_add(1);
        if (self.deadline_ticks & 127) == 0
            && deadline_expired_with_clock(ctx.deadline_at_ms, ctx.clock)
        {
            ctx.deadline_hit_flag.store(true, AtomicOrdering::Relaxed);
            self.local_aborted = true;
            return true;
        }
        false
    }

    fn admit_blockscan_cycle(
        &mut self,
        ctx: &BlockScanCtx<'_>,
        raw_edges: &[u32],
        ratio_f64: f64,
    ) {
        self.joins = self.joins.saturating_add(1);
        let k = raw_edges.len();
        if !(2..=6).contains(&k) {
            return;
        }

        let mut exact_pair: Option<(BigUint, BigUint)> = None;
        let f64_valid = ratio_f64.is_finite() && ratio_f64 > 0.0;
        if f64_valid {
            if ratio_f64 < ctx.spread_reject_f64 {
                return;
            }
            if ratio_f64 <= ctx.spread_accept_f64 {
                let (n, d) = exact_pair.get_or_insert_with(|| ctx.compute_exact_cycle_ratio(raw_edges));
                if !above_spread(n, d, ctx.threshold) {
                    return;
                }
            }
        } else {
            let (n, d) = exact_pair.get_or_insert_with(|| ctx.compute_exact_cycle_ratio(raw_edges));
            if !above_spread(n, d, ctx.threshold) {
                return;
            }
        }

        // Dual-bound fast-float + exact `BigUint` bidirectional prefix DP starting from seed (0, 1).
        if ctx.prefix_bounds.enabled {
            let edges = ctx.session.edges();
            let mut vf = [1.0_f64; 6];
            let mut all_clean = true;
            for (i, &eid) in raw_edges.iter().enumerate() {
                let e = &edges[eid as usize];
                if e.has_value {
                    if e.val_exact_only || !e.val_float.is_finite() || e.val_float <= 0.0 {
                        all_clean = false;
                    } else {
                        vf[i] = e.val_float;
                    }
                }
            }
            let passes = ctx.prefix_bounds.passes_cycle_from_seed(k, &vf, all_clean, || {
                let words = ctx.session.bigint_words();
                let one = BigUint::from(1u32);
                let mut vn: [BigUint; 6] = std::array::from_fn(|_| one.clone());
                let mut vd: [BigUint; 6] = std::array::from_fn(|_| one.clone());
                for (i, &eid) in raw_edges.iter().enumerate() {
                    let e = &edges[eid as usize];
                    if e.has_value {
                        vn[i] = e.val_n.load(words);
                        vd[i] = e.val_d.load(words);
                    }
                }
                (vn, vd)
            });
            if !passes {
                self.prefix_pruned_joint = self.prefix_pruned_joint.saturating_add(1);
                return;
            }
        }

        let edges = ctx.session.edges();
        let mut has_token_repeat = false;
        if !ctx.allow_repeated_tokens {
            'rep: for i in 0..k {
                let ti = edges[raw_edges[i] as usize].from;
                for j in (i + 1)..k {
                    if edges[raw_edges[j] as usize].from == ti {
                        has_token_repeat = true;
                        break 'rep;
                    }
                }
            }
            if has_token_repeat && !ctx.allow_protocol_repeats {
                return;
            }
        }

        let (n, d) = exact_pair.unwrap_or_else(|| ctx.compute_exact_cycle_ratio(raw_edges));
        if !above_spread(&n, &d, ctx.threshold) {
            return;
        }

        if ctx.funding_empty {
            let mut best_start = 0usize;
            for s in 1..k {
                if raw_edges[s] < raw_edges[best_start] {
                    best_start = s;
                }
            }
            let try_range = if has_token_repeat {
                0..k
            } else {
                best_start..(best_start + 1)
            };
            for off in try_range {
                let start = if has_token_repeat {
                    (best_start + off) % k
                } else {
                    off
                };
                self.ws.rotated_buf.clear();
                for step in 0..k {
                    self.ws
                        .rotated_buf
                        .push(raw_edges[(start + step) % k] as usize);
                }
                if has_token_repeat
                    && !is_protocol_repeat_eligible_closure(ctx.session, &self.ws.rotated_buf)
                {
                    continue;
                }
                let key = RouteKey::from_slice(&self.ws.rotated_buf);
                if self.ws.emitted_keys.insert(key) {
                    self.emitted
                        .push((self.ws.rotated_buf.clone(), n.clone(), d.clone()));
                }
                if has_token_repeat {
                    break;
                }
            }
        } else {
            for start in 0..k {
                let start_tok = edges[raw_edges[start] as usize].from;
                if !ctx.funding_set.contains(&start_tok) {
                    continue;
                }
                self.ws.rotated_buf.clear();
                for step in 0..k {
                    self.ws
                        .rotated_buf
                        .push(raw_edges[(start + step) % k] as usize);
                }
                if has_token_repeat
                    && !is_protocol_repeat_eligible_closure(ctx.session, &self.ws.rotated_buf)
                {
                    continue;
                }
                let key = RouteKey::from_slice(&self.ws.rotated_buf);
                if self.ws.emitted_keys.insert(key) {
                    self.emitted
                        .push((self.ws.rotated_buf.clone(), n.clone(), d.clone()));
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn close_final_hop_base(
        &mut self,
        ctx: &BlockScanCtx<'_>,
        curr: u32,
        target: u32,
        prefix_edges: &[u32],
        prefix_pools: &[u32],
        prefix_has_extra: bool,
        prefix_f: f64,
        span_hint: Option<Option<PairSpan>>,
    ) {
        let span_opt = match span_hint {
            Some(opt) => opt,
            None => ctx.table.pair_span(curr, target),
        };
        let total_out_pairs = ctx.table.out_pairs_of(curr).len() as u64;
        if total_out_pairs > 0 {
            let matched = u64::from(span_opt.is_some());
            self.final_hop_unclosed_pruned = self
                .final_hop_unclosed_pruned
                .saturating_add(total_out_pairs.saturating_sub(matched));
        }
        let Some(span) = span_opt else {
            return;
        };
        if should_prune(
            mul_ub_admissible(prefix_f, span.ub1_f64),
            ctx.float_break_threshold,
        ) {
            return;
        }
        let k = prefix_edges.len() + 1;
        for be in ctx.table.span_edges(span) {
            self.expanded = self.expanded.saturating_add(1);
            if self.check_abort(ctx) {
                return;
            }
            let prod = mul_ub_admissible(prefix_f, be.ratio_f64);
            if should_prune(prod, ctx.float_break_threshold) {
                break;
            }
            if edge_conflicts_with_path(
                ctx.session,
                be.edge_idx,
                be.pool,
                be.has_extra_resources,
                prefix_edges,
                prefix_pools,
                prefix_has_extra,
                ctx.allow_repeated_pools,
            ) {
                continue;
            }
            let mut cycle = [0u32; 6];
            cycle[..prefix_edges.len()].copy_from_slice(prefix_edges);
            cycle[prefix_edges.len()] = be.edge_idx;
            self.admit_blockscan_cycle(ctx, &cycle[..k], prod);
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_base_2hop_mids(
        &mut self,
        ctx: &BlockScanCtx<'_>,
        src: u32,
        dst: u32,
        prefix_ub: f64,
        already_funded: bool,
        forbid_a: u32,
        forbid_b: u32,
        forbid_c: u32,
    ) {
        self.ws.scratch_m2.clear();
        let strict_no_repeat = !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats;
        let proto_no_self = !ctx.allow_repeated_tokens;
        let floor_break = ctx.float_break_threshold;
        let floor_guard = floor_break * (1.0 - 1e-12);

        let base_out = ctx.table.live_out_pairs_of(src);
        let base_in = ctx.table.in_pairs_of(dst);
        let max_r2 = ctx.table.max_in_ub1(dst);
        let max_r1 = ctx.table.max_any_out_ub1(src);
        let n_out = if max_r2 <= 0.0 {
            0
        } else {
            let factor = mul_ub_admissible(prefix_ub, max_r2);
            base_out.partition_point(|e| {
                !should_prune(mul_ub_admissible(factor, e.span.ub1_f64), floor_guard)
            })
        };
        let n_in = if max_r1 <= 0.0 {
            0
        } else {
            let factor = mul_ub_admissible(prefix_ub, max_r1);
            base_in.partition_point(|e| {
                !should_prune(mul_ub_admissible(factor, e.span.ub1_f64), floor_guard)
            })
        };

        let scratch_m2 = &mut self.ws.scratch_m2;
        let is_aborted = || -> bool {
            ctx.deadline_hit_flag.load(AtomicOrdering::Relaxed)
                || ctx
                    .cancel_flag
                    .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
        };
        let mut push_mid = |m: u32, s1: PairSpan, s2: PairSpan| {
            if !already_funded && !ctx.funding_set.contains(&m) {
                return;
            }
            if strict_no_repeat {
                if m == forbid_a || m == forbid_b || m == forbid_c {
                    return;
                }
            } else if proto_no_self && (m == src || m == dst) {
                return;
            }
            let upper = mul_ub_admissible(s1.ub1_f64, s2.ub1_f64);
            if should_prune(mul_ub_admissible(prefix_ub, upper), floor_break) {
                return;
            }
            scratch_m2.push((m, upper, Some(s1), Some(s2), s2.ub1_f64));
        };

        let mut hit_abort = false;
        if n_out <= n_in {
            if let Some(in_row) = ctx.table.dense_in_row(dst) {
                let all_in = ctx.table.all_in_pairs();
                for (i, e) in base_out[..n_out].iter().enumerate() {
                    if (i & 127) == 0 && is_aborted() {
                        hit_abort = true;
                        break;
                    }
                    let m = e.to;
                    let idx = in_row[m as usize];
                    if idx != u32::MAX {
                        push_mid(m, e.span, all_in[idx as usize].span);
                    }
                }
            } else {
                for (i, e) in base_out[..n_out].iter().enumerate() {
                    if (i & 127) == 0 && is_aborted() {
                        hit_abort = true;
                        break;
                    }
                    let m = e.to;
                    if let Some(s2) = ctx.table.pair_span(m, dst) {
                        push_mid(m, e.span, s2);
                    }
                }
            }
        } else if let Some(out_row) = ctx.table.dense_out_row(src) {
            let all_out = ctx.table.all_out_pairs();
            for (i, e) in base_in[..n_in].iter().enumerate() {
                if (i & 127) == 0 && is_aborted() {
                    hit_abort = true;
                    break;
                }
                let m = e.from;
                let idx = out_row[m as usize];
                if idx != u32::MAX {
                    push_mid(m, all_out[idx as usize].span, e.span);
                }
            }
        } else {
            for (i, e) in base_in[..n_in].iter().enumerate() {
                if (i & 127) == 0 && is_aborted() {
                    hit_abort = true;
                    break;
                }
                let m = e.from;
                if let Some(s1) = ctx.table.pair_span(src, m) {
                    push_mid(m, s1, e.span);
                }
            }
        }
        if hit_abort {
            self.ws.scratch_m2.clear();
            ctx.deadline_hit_flag.store(true, AtomicOrdering::Relaxed);
            self.local_aborted = true;
            return;
        }

        self.ws
            .scratch_m2
            .sort_unstable_by(|a, b| cmp_ub_desc(a.1, b.1).then_with(|| a.0.cmp(&b.0)));
    }

    #[allow(clippy::too_many_arguments)]
    fn dfs_deep_base(
        &mut self,
        ctx: &BlockScanCtx<'_>,
        scratch_depth: usize,
        curr: u32,
        target: u32,
        depth: usize,
        total_hops: usize,
        path_edges: &mut [u32; 6],
        path_pools: &mut [u32; 6],
        path_tokens: &mut [u32; 6],
        path_has_extra: bool,
        already_funded: bool,
        prefix_f: f64,
    ) {
        if self.check_abort(ctx) {
            return;
        }
        let rem = total_hops - depth;
        if rem == 1 {
            if !already_funded {
                return;
            }
            self.close_final_hop_base(
                ctx,
                curr,
                target,
                &path_edges[..depth],
                &path_pools[..depth],
                path_has_extra,
                prefix_f,
                None,
            );
            return;
        }
        if rem == 2 {
            // Fast adaptive 2-hop closure (`curr -> m -> target`) using reusable `scratch_m2`!
            self.collect_base_2hop_mids(
                ctx,
                curr,
                target,
                prefix_f,
                already_funded,
                u32::MAX,
                u32::MAX,
                u32::MAX,
            );
            if self.ws.scratch_m2.is_empty() {
                return;
            }
            let mids: Vec<UnifiedMidCand> = std::mem::take(&mut self.ws.scratch_m2);
            let strict_no_repeat = !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats;
            for &(m, upper_m, s1_opt, s2_opt, ub1_mt) in &mids {
                if self.check_abort(ctx) {
                    break;
                }
                if should_prune(
                    mul_ub_admissible(prefix_f, upper_m),
                    ctx.float_break_threshold,
                ) {
                    break;
                }
                if strict_no_repeat && path_tokens[..=depth].contains(&m) {
                    continue;
                }
                if !ctx.allow_repeated_tokens {
                    let cnt = path_tokens[..=depth].iter().filter(|&&t| t == m).count();
                    if cnt >= 2 {
                        continue;
                    }
                }
                let Some(s1) = s1_opt else {
                    continue;
                };
                for be1 in ctx.table.span_edges(s1) {
                    self.expanded = self.expanded.saturating_add(1);
                    if self.check_abort(ctx) {
                        break;
                    }
                    let next_f = mul_ub_admissible(prefix_f, be1.ratio_f64);
                    if should_prune(
                        mul_ub_admissible(next_f, ub1_mt),
                        ctx.float_break_threshold,
                    ) {
                        break;
                    }
                    if edge_conflicts_with_path(
                        ctx.session,
                        be1.edge_idx,
                        be1.pool,
                        be1.has_extra_resources,
                        &path_edges[..depth],
                        &path_pools[..depth],
                        path_has_extra,
                        ctx.allow_repeated_pools,
                    ) {
                        continue;
                    }
                    path_edges[depth] = be1.edge_idx;
                    path_pools[depth] = be1.pool;
                    self.close_final_hop_base(
                        ctx,
                        m,
                        target,
                        &path_edges[..=depth],
                        &path_pools[..=depth],
                        path_has_extra || be1.has_extra_resources,
                        next_f,
                        Some(s2_opt),
                    );
                }
            }
            self.ws.scratch_m2 = mids;
            return;
        }

        // rem >= 3 (depth 2 -> 6-hop): populate reusable `deep_scratch[scratch_depth]`!
        let strict_no_repeat = !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats;
        let proto_no_self = !ctx.allow_repeated_tokens;
        let mut cands = std::mem::take(&mut self.ws.deep_scratch[scratch_depth]);
        cands.clear();
        for (i, out_ent) in ctx.table.live_out_pairs_of(curr).iter().enumerate() {
            if (i & 127) == 0 && self.check_abort(ctx) {
                cands.clear();
                self.ws.deep_scratch[scratch_depth] = cands;
                return;
            }
            let nxt = out_ent.to;
            let tail_ub = if rem - 1 == 2 {
                ctx.table
                    .base_ub2_avoiding_precomputed(nxt, target, u32::MAX)
                    .unwrap_or_else(|| {
                        mul_ub_admissible(
                            ctx.table.max_any_out_ub1(nxt),
                            ctx.table.max_in_ub1(target),
                        )
                    })
            } else {
                // Admissible 3-hop upper bound via `max_out(nxt) * max_in(target) * max_out`
                mul_ub_admissible(
                    ctx.table.max_any_out_ub1(nxt),
                    ctx.table.max_in_ub1(target),
                )
            };
            if tail_ub <= 0.0 {
                continue;
            }
            let upper = mul_ub_admissible(out_ent.span.ub1_f64, tail_ub);
            // Note: for rem - 1 == 3, `tail_ub` above is a 2-hop product, NOT a guaranteed 3-hop
            // upper bound unless all edges have `r <= 1.0`. So for rem - 1 >= 3 use `f64::INFINITY`
            // as admissible tail bound to guarantee ZERO false pruning!
            let admissible_tail = if rem - 1 == 2 {
                tail_ub
            } else {
                f64::INFINITY
            };
            let admissible_upper = mul_ub_admissible(out_ent.span.ub1_f64, admissible_tail);
            if should_prune(
                mul_ub_admissible(prefix_f, admissible_upper),
                ctx.float_break_threshold,
            ) {
                continue;
            }
            cands.push((nxt, upper, admissible_tail));
        }
        cands.sort_unstable_by(|a, b| cmp_ub_desc(a.1, b.1).then_with(|| a.0.cmp(&b.0)));

        for &(nxt, _, tail_ub) in &cands {
            if self.check_abort(ctx) {
                break;
            }
            if strict_no_repeat && path_tokens[..=depth].contains(&nxt) {
                continue;
            }
            if proto_no_self {
                if nxt == curr {
                    continue;
                }
                let cnt = path_tokens[..=depth].iter().filter(|&&t| t == nxt).count();
                if cnt >= 2 {
                    continue;
                }
            }
            let Some(span) = ctx.table.pair_span(curr, nxt) else {
                continue;
            };
            let next_funded = already_funded || ctx.funding_set.contains(&nxt);
            path_tokens[depth + 1] = nxt;
            for be in ctx.table.span_edges(span) {
                self.expanded = self.expanded.saturating_add(1);
                if self.check_abort(ctx) {
                    break;
                }
                let next_f = mul_ub_admissible(prefix_f, be.ratio_f64);
                if should_prune(
                    mul_ub_admissible(next_f, tail_ub),
                    ctx.float_break_threshold,
                ) {
                    break;
                }
                if edge_conflicts_with_path(
                    ctx.session,
                    be.edge_idx,
                    be.pool,
                    be.has_extra_resources,
                    &path_edges[..depth],
                    &path_pools[..depth],
                    path_has_extra,
                    ctx.allow_repeated_pools,
                ) {
                    continue;
                }
                path_edges[depth] = be.edge_idx;
                path_pools[depth] = be.pool;
                self.dfs_deep_base(
                    ctx,
                    scratch_depth + 1,
                    nxt,
                    target,
                    depth + 1,
                    total_hops,
                    path_edges,
                    path_pools,
                    path_tokens,
                    path_has_extra || be.has_extra_resources,
                    next_funded,
                    next_f,
                );
            }
        }
        cands.clear();
        self.ws.deep_scratch[scratch_depth] = cands;
    }

    fn process_seed(&mut self, ctx: &BlockScanCtx<'_>, buy_slot: u32, sell_slot: u32) {
        if self.check_abort(ctx) {
            return;
        }
        let edges = ctx.session.edges();
        let slot_active = ctx.session.slot_active();
        let b_idx = buy_slot as usize;
        let s_idx = sell_slot as usize;
        if b_idx >= edges.len()
            || s_idx >= edges.len()
            || !slot_active[b_idx]
            || !slot_active[s_idx]
        {
            return;
        }
        let eb = &edges[b_idx];
        let es = &edges[s_idx];
        if !eb.has_value || !es.has_value || eb.to != es.from {
            return;
        }
        if !ctx.allow_repeated_tokens && (eb.from == eb.to || es.from == es.to) {
            return;
        }
        if !ctx.allow_repeated_pools && edges_conflict(ctx.session, buy_slot, sell_slot) {
            return;
        }
        if buy_slot == sell_slot {
            return;
        }

        // Dual-bound seed prefix pruning (`val(b) * val(s)` vs `[prefix_reject_bound, prefix_accept_bound]`).
        if !ctx.prefix_bounds.passes_seed_pair(
            eb.val_float,
            eb.val_exact_only,
            es.val_float,
            es.val_exact_only,
            || {
                let words = ctx.session.bigint_words();
                (
                    eb.val_n.load(words) * es.val_n.load(words),
                    eb.val_d.load(words) * es.val_d.load(words),
                )
            },
        ) {
            self.prefix_pruned_joint = self.prefix_pruned_joint.saturating_add(1);
            return;
        }

        let x = eb.from;
        let t = eb.to;
        let y = es.to;
        let seed_ub = mul_ub_admissible(ctx.edge_ub_norm(buy_slot), ctx.edge_ub_norm(sell_slot));
        let seed_has_extra = ctx.session.has_extra_resources()
            && (!ctx.session.extra_resources_of(b_idx).is_empty()
                || !ctx.session.extra_resources_of(s_idx).is_empty());
        let seed_funded = ctx.funding_empty
            || ctx.funding_set.contains(&x)
            || ctx.funding_set.contains(&t)
            || ctx.funding_set.contains(&y);

        // 2-hop closure (`y == x`): O(1)!
        if y == x {
            if seed_funded && !should_prune(seed_ub, ctx.float_break_threshold) {
                self.admit_blockscan_cycle(ctx, &[buy_slot, sell_slot], seed_ub);
            }
            if !ctx.allow_repeated_tokens
                && (!ctx.allow_protocol_repeats || !ctx.token_has_in_protocol(x))
            {
                return;
            }
        }

        // 3-hop closure (`y -> x` via direct `pair_span(y, x)`): O(1)!
        if ctx.max_hops >= 3 && seed_funded {
            self.close_final_hop_base(
                ctx,
                y,
                x,
                &[buy_slot, sell_slot],
                &[eb.pool, es.pool],
                seed_has_extra,
                seed_ub,
                None,
            );
        }

        // 4-hop closure (`y -> m -> x` via adaptive CSR intersection + `ub2` pre-check)!
        if ctx.max_hops >= 4 && !self.local_aborted {
            let forbid_mid = if !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats {
                t
            } else {
                u32::MAX
            };
            let ub2_pruned = ctx
                .table
                .base_ub2_avoiding_precomputed(y, x, forbid_mid)
                .is_some_and(|u2| {
                    u2 <= 0.0 || should_prune(mul_ub_admissible(seed_ub, u2), ctx.float_break_threshold)
                });
            if !ub2_pruned {
                self.collect_base_2hop_mids(ctx, y, x, seed_ub, seed_funded, x, t, y);
                if !self.ws.scratch_m2.is_empty() {
                    let mids: Vec<UnifiedMidCand> = std::mem::take(&mut self.ws.scratch_m2);
                    for &(m, upper_m, s1_opt, s2_opt, ub1_mx) in &mids {
                        if self.check_abort(ctx) {
                            break;
                        }
                        if should_prune(
                            mul_ub_admissible(seed_ub, upper_m),
                            ctx.float_break_threshold,
                        ) {
                            break;
                        }
                        let Some(s1) = s1_opt else {
                            continue;
                        };
                        for be1 in ctx.table.span_edges(s1) {
                            self.expanded = self.expanded.saturating_add(1);
                            if self.check_abort(ctx) {
                                break;
                            }
                            let p3 = mul_ub_admissible(seed_ub, be1.ratio_f64);
                            if should_prune(
                                mul_ub_admissible(p3, ub1_mx),
                                ctx.float_break_threshold,
                            ) {
                                break;
                            }
                            if edge_conflicts_with_path(
                                ctx.session,
                                be1.edge_idx,
                                be1.pool,
                                be1.has_extra_resources,
                                &[buy_slot, sell_slot],
                                &[eb.pool, es.pool],
                                seed_has_extra,
                                ctx.allow_repeated_pools,
                            ) {
                                continue;
                            }
                            self.close_final_hop_base(
                                ctx,
                                m,
                                x,
                                &[buy_slot, sell_slot, be1.edge_idx],
                                &[eb.pool, es.pool, be1.pool],
                                seed_has_extra || be1.has_extra_resources,
                                p3,
                                Some(s2_opt),
                            );
                        }
                    }
                    self.ws.scratch_m2 = mids;
                }
            }
        }

        // 5-hop & 6-hop closure via reusable `UnifiedWorkerState::deep_scratch`!
        if ctx.max_hops >= 5 && !self.local_aborted {
            for total_hops in 5..=ctx.max_hops {
                if self.local_aborted {
                    break;
                }
                let mut path_edges = [0u32; 6];
                let mut path_pools = [0u32; 6];
                let mut path_tokens = [0u32; 6];
                path_edges[0] = buy_slot;
                path_edges[1] = sell_slot;
                path_pools[0] = eb.pool;
                path_pools[1] = es.pool;
                path_tokens[0] = x;
                path_tokens[1] = t;
                path_tokens[2] = y;
                self.dfs_deep_base(
                    ctx,
                    0,
                    y,
                    x,
                    2,
                    total_hops,
                    &mut path_edges,
                    &mut path_pools,
                    &mut path_tokens,
                    seed_has_extra,
                    seed_funded,
                    seed_ub,
                );
            }
        }
    }
}

/// Discovers positive-spread base signal pairs `(buy_slot, sell_slot)` directly over
/// `JointSessionState` + `FrozenClosureTable` when the caller omits explicit `signal_pairs`.
fn discover_positive_base_signal_pairs(
    session: &JointSessionState,
    allow_repeated_pools: bool,
    allow_repeated_tokens: bool,
    cancel_flag: Option<&AtomicBool>,
) -> Vec<(u32, u32)> {
    let edges = session.edges();
    let slot_active = session.slot_active();
    let words = session.bigint_words();
    let tokens_len = session.token_names().len();
    let mut pairs: Vec<(u32, u32)> = Vec::new();

    for t in 0..tokens_len {
        if (t & 63) == 0 && cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed)) {
            break;
        }
        let ins = &session.all_in()[t];
        let outs = &session.all_out()[t];
        if ins.is_empty() || outs.is_empty() {
            continue;
        }
        let mut buy_list: Vec<(u32, f64, bool)> = Vec::new();
        for &b in ins {
            let bi = b as usize;
            if bi < edges.len() && slot_active[bi] && edges[bi].has_value {
                let e = &edges[bi];
                if !allow_repeated_tokens && e.from == e.to {
                    continue;
                }
                buy_list.push((b, e.val_float, e.val_exact_only));
            }
        }
        let mut sell_list: Vec<(u32, f64, bool)> = Vec::new();
        for &s in outs {
            let si = s as usize;
            if si < edges.len() && slot_active[si] && edges[si].has_value {
                let e = &edges[si];
                if !allow_repeated_tokens && e.from == e.to {
                    continue;
                }
                sell_list.push((s, e.val_float, e.val_exact_only));
            }
        }
        if buy_list.is_empty() || sell_list.is_empty() {
            continue;
        }
        buy_list.sort_unstable_by(|a, b| {
            let va = if a.2 || !a.1.is_finite() { f64::INFINITY } else { a.1 };
            let vb = if b.2 || !b.1.is_finite() { f64::INFINITY } else { b.1 };
            vb.total_cmp(&va).then_with(|| a.0.cmp(&b.0))
        });
        sell_list.sort_unstable_by(|a, b| {
            let va = if a.2 || !a.1.is_finite() { f64::INFINITY } else { a.1 };
            let vb = if b.2 || !b.1.is_finite() { f64::INFINITY } else { b.1 };
            vb.total_cmp(&va).then_with(|| a.0.cmp(&b.0))
        });
        let top_sell = if sell_list[0].2 || !sell_list[0].1.is_finite() {
            f64::INFINITY
        } else {
            sell_list[0].1
        };

        for &(b, bf, bex) in &buy_list {
            if !bex && bf.is_finite() && top_sell.is_finite() && bf * top_sell < 1.0 - 1e-9 {
                break;
            }
            for &(s, sf, sex) in &sell_list {
                if !bex && !sex && bf.is_finite() && sf.is_finite() && bf * sf < 1.0 - 1e-9 {
                    break;
                }
                if b == s {
                    continue;
                }
                if !allow_repeated_pools && edges_conflict(session, b, s) {
                    continue;
                }
                let positive = if !bex && !sex && bf.is_finite() && sf.is_finite() {
                    let prod = bf * sf;
                    if prod > 1.0 + 1e-9 {
                        true
                    } else if prod < 1.0 - 1e-9 {
                        false
                    } else {
                        let eb = &edges[b as usize];
                        let es = &edges[s as usize];
                        eb.val_n.load(words) * es.val_n.load(words)
                            > eb.val_d.load(words) * es.val_d.load(words)
                    }
                } else {
                    let eb = &edges[b as usize];
                    let es = &edges[s as usize];
                    eb.val_n.load(words) * es.val_n.load(words)
                        > eb.val_d.load(words) * es.val_d.load(words)
                };
                if positive {
                    pairs.push((b, s));
                }
            }
        }
    }
    pairs
}

#[allow(clippy::type_complexity)]
fn run_blockscan_on_frozen_closure(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    signal_pairs_opt: Option<&[(u32, u32)]>,
    query: &UnifiedEnumQuery<'_>,
) -> Result<(EnumerationStats, Vec<(Vec<usize>, BigUint, BigUint)>, bool, u64), String> {
    let mut stats = EnumerationStats::new_joint_fields(
        query.prefix_pruning_enabled,
        query.max_prefix_drawdown_bps,
        query.allow_repeated_tokens,
        0.0,
    );
    stats.traversal = "unified-frozen-closure".into();
    stats.gate_rule = "unified-lossless-bnb".into();

    if deadline_expired_with_clock(query.deadline_at_ms, query.clock) {
        stats.deadline_hit = true;
        stats.phase = "interrupted".into();
        return Ok((stats, Vec::new(), false, 0));
    }

    let auto_pairs: Vec<(u32, u32)>;
    let raw_pairs: &[(u32, u32)] = match signal_pairs_opt {
        Some(p) => p,
        None => {
            auto_pairs = discover_positive_base_signal_pairs(
                session,
                query.allow_repeated_pools,
                query.allow_repeated_tokens,
                query.cancel_flag,
            );
            &auto_pairs
        }
    };

    let mut dedup_pairs: Vec<(u32, u32)> = Vec::with_capacity(raw_pairs.len());
    let mut seen_pairs: FxHashSet<(u32, u32)> =
        FxHashSet::with_capacity_and_hasher(raw_pairs.len() + 4, Default::default());
    for &(b, s) in raw_pairs {
        if seen_pairs.insert((b, s)) {
            dedup_pairs.push((b, s));
        }
    }
    stats.hop_signal_pairs_selected = Some(dedup_pairs.len() as f64);

    let tokens_len = table.tokens_len();
    let mut funding_set: FxHashSet<u32> =
        FxHashSet::with_capacity_and_hasher(query.funding_tokens.len() + 4, Default::default());
    for &tid in query.funding_tokens {
        if (tid as usize) < tokens_len {
            funding_set.insert(tid);
        }
    }
    if (!query.funding_empty && funding_set.is_empty()) || dedup_pairs.is_empty() {
        stats.phase = "complete".into();
        return Ok((stats, Vec::new(), false, 0));
    }

    let threshold = BigUint::from((10_000.0 + query.min_spread_bps) as u64);
    let min_ratio_f64 = (10_000.0 + query.min_spread_bps) / 10_000.0;
    let prefix_bounds =
        PrefixBounds::new(query.prefix_pruning_enabled, query.max_prefix_drawdown_bps);
    let deadline_hit_flag = AtomicBool::new(false);
    let effective_proto = query.allow_protocol_repeats && table.graph_has_protocol();

    let ctx = BlockScanCtx {
        session,
        table,
        funding_set: &funding_set,
        funding_empty: query.funding_empty,
        max_hops: query.max_hops,
        threshold: &threshold,
        spread_reject_f64: min_ratio_f64 * UNIFIED_FLOAT_SPREAD_SLACK,
        spread_accept_f64: min_ratio_f64 * UNIFIED_FLOAT_ACCEPT_MARGIN,
        float_break_threshold: min_ratio_f64 * UNIFIED_EARLY_BREAK_MARGIN,
        prefix_bounds: &prefix_bounds,
        allow_repeated_pools: query.allow_repeated_pools,
        allow_repeated_tokens: query.allow_repeated_tokens,
        allow_protocol_repeats: effective_proto,
        deadline_at_ms: query.deadline_at_ms,
        deadline_hit_flag: &deadline_hit_flag,
        cancel_flag: query.cancel_flag,
        clock: query.clock,
    };

    let eff_threads = (query.threads as usize).clamp(1, HOT_POOL_THREADS);
    let total_reuses = AtomicU64::new(0);

    let accs: Vec<BlockScanWorkerAcc> = if eff_threads > 1 && dedup_pairs.len() >= 8 {
        dedup_pairs
            .par_iter()
            .fold(
                || BlockScanWorkerAcc::acquire(&ctx),
                |mut acc, &(b, s)| {
                    if !acc.local_aborted {
                        acc.process_seed(&ctx, b, s);
                    }
                    acc
                },
            )
            .collect()
    } else {
        let mut acc = BlockScanWorkerAcc::acquire(&ctx);
        for &(b, s) in &dedup_pairs {
            if acc.local_aborted {
                break;
            }
            acc.process_seed(&ctx, b, s);
        }
        vec![acc]
    };

    let cancelled = query
        .cancel_flag
        .is_some_and(|f| f.load(AtomicOrdering::Acquire));
    let deadline_hit = deadline_hit_flag.load(AtomicOrdering::Relaxed);

    let mut total_expanded = 0u64;
    let mut total_joins = 0u64;
    let mut total_prefix_pruned = 0u64;
    let mut total_final_hop_unclosed = 0u64;
    let mut global_keys: FxHashSet<RouteKey> = FxHashSet::default();
    let mut merged: Vec<(Vec<usize>, BigUint, BigUint)> = Vec::new();

    for acc in accs {
        total_expanded = total_expanded.saturating_add(acc.expanded);
        total_joins = total_joins.saturating_add(acc.joins);
        total_prefix_pruned = total_prefix_pruned.saturating_add(acc.prefix_pruned_joint);
        total_final_hop_unclosed =
            total_final_hop_unclosed.saturating_add(acc.final_hop_unclosed_pruned);
        if acc.was_reused {
            total_reuses.fetch_add(1, AtomicOrdering::Relaxed);
        }
        if !cancelled {
            for (path, n, d) in acc.emitted {
                if global_keys.insert(RouteKey::from_slice(&path)) {
                    merged.push((path, n, d));
                }
            }
        }
        acc.ws.release();
    }

    if cancelled {
        stats.expanded = total_expanded as f64;
        stats.joins = total_joins as f64;
        stats.signal_matched = total_joins as f64;
        stats.closed = 0.0;
        stats.completed_signal_pairs = Some(0.0);
        stats.prefix_pruned_joint = Some(total_prefix_pruned as f64);
        stats.prefix_pruned_total = total_prefix_pruned as f64;
        stats.final_hop_unclosed_pruned = Some(total_final_hop_unclosed as f64);
        stats.deadline_hit = true;
        stats.phase = "cancelled".into();
        return Ok((
            stats,
            Vec::new(),
            true,
            total_reuses.load(AtomicOrdering::Relaxed),
        ));
    }

    // Deterministic descending exact `BigUint` spread ordering + optional cap.
    merged.sort_by(|a, b| {
        let ra = fast_positive_ratio_float(&a.1, &a.2);
        let rb = fast_positive_ratio_float(&b.1, &b.2);
        if ra.is_finite() && rb.is_finite() {
            let diff = rb - ra;
            let tol = (ra + rb) * 1e-11;
            if diff > tol {
                return std::cmp::Ordering::Greater;
            }
            if diff < -tol {
                return std::cmp::Ordering::Less;
            }
        }
        let lhs = &a.1 * &b.2;
        let rhs = &b.1 * &a.2;
        rhs.cmp(&lhs)
            .then_with(|| a.0.len().cmp(&b.0.len()))
            .then_with(|| a.0.cmp(&b.0))
    });

    if let Some(cap) = query.max_results.filter(|&k| k > 0) {
        // Preserve per-hop diversity with round-robin hop bucketing matching closure.rs!
        if merged.len() > cap {
            let mut by_bucket: [FxHashMap<Vec<u32>, (Vec<usize>, BigUint, BigUint)>; 4] =
                std::array::from_fn(|_| FxHashMap::default());
            let edges = session.edges();
            for (path, n, d) in merged {
                let bi = match path.len() {
                    0..=2 => 0,
                    3 => 1,
                    4 => 2,
                    _ => 3,
                };
                let mut pool_key = Vec::with_capacity(path.len() * 2);
                for &idx in &path {
                    pool_key.push(edges[idx].from | 0x8000_0000);
                    pool_key.push(edges[idx].pool);
                }
                by_bucket[bi].entry(pool_key).or_insert((path, n, d));
            }
            let mut sorted_buckets: [Vec<(Vec<usize>, BigUint, BigUint)>; 4] =
                std::array::from_fn(|_| Vec::new());
            for (bi, bmap) in by_bucket.into_iter().enumerate() {
                let mut list: Vec<_> = bmap.into_values().collect();
                list.sort_by(|a, b| {
                    let lhs = &a.1 * &b.2;
                    let rhs = &b.1 * &a.2;
                    rhs.cmp(&lhs)
                        .then_with(|| a.0.len().cmp(&b.0.len()))
                        .then_with(|| a.0.cmp(&b.0))
                });
                sorted_buckets[bi] = list;
            }
            let mut capped = Vec::with_capacity(cap);
            let mut rank = 0usize;
            while capped.len() < cap {
                let mut progressed = false;
                for bucket in &sorted_buckets {
                    if let Some(item) = bucket.get(rank) {
                        capped.push(item.clone());
                        progressed = true;
                        if capped.len() >= cap {
                            break;
                        }
                    }
                }
                if !progressed {
                    break;
                }
                rank += 1;
            }
            merged = capped;
        }
    }

    stats.expanded = total_expanded as f64;
    stats.joins = total_joins as f64;
    stats.signal_matched = total_joins as f64;
    stats.closed = merged.len() as f64;
    stats.completed_signal_pairs = Some(dedup_pairs.len() as f64);
    stats.prefix_pruned_joint = Some(total_prefix_pruned as f64);
    stats.prefix_pruned_total = total_prefix_pruned as f64;
    stats.final_hop_unclosed_pruned = Some(total_final_hop_unclosed as f64);
    stats.deadline_hit = deadline_hit;
    stats.phase = if cancelled {
        "cancelled".into()
    } else if deadline_hit {
        "interrupted".into()
    } else {
        "complete".into()
    };

    Ok((
        stats,
        merged,
        cancelled,
        total_reuses.load(AtomicOrdering::Relaxed),
    ))
}
