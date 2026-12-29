//! Stage 4 Unified Lossless 2–6 Hop Enumeration Kernel (`UnifiedEnumKernel`) shared by
//! BlockScan and ALL 5 Swap-Backrun modes (State-Stream, Mempool, MEV-Blocker, SERVO, MEV-Share).
//!
//! Architecture (`table.rs -> seeds.rs -> kernel.rs -> selector.rs`):
//! - ALL seed decisions live exclusively in [`super::seeds::UnifiedSeedPlanner`] (`P0-3` / `D1-B`):
//!   * **BlockScan**: preserves ordered `(buy, sell)` signal pairs (explicit or streaming cold
//!     Young-tableau k-way max-heap with ZERO `O(deg^2)` Cartesian explosion — `P0-05`);
//!   * **Backrun / OverlayAnchored**: overlay anchors + `required_role_mask` + disabled slots.
//! - ALL search executes through **THE SINGLE `closure.rs` 2–6 hop engine** (`D1-C`), backed by
//!   ONE authoritative `EffectiveClosureState` (`P0-06`), optional 2-Pool-Core masking (`P0-04`),
//!   telescoping BFS scales (`P0-03`), inner-loop `< 1 ms` `cancel_flag` + `RuntimeClock` deadline
//!   checks, and explicit `memory_limit_bytes` guard (default `max_hops = 6`, raw cap `224` ->
//!   bucketed `112` -> `28` seats — `P0-5`).
//!
//! `#![forbid(unsafe_code)]`; ZERO runtime `.unwrap()`/`.expect()`.

#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::time::Instant;

use mev_contracts::clock::RuntimeClock;
use num_bigint::BigUint;

use crate::closure::{
    enumerate_ordered_pair_seeds_on_frozen_closure,
    enumerate_with_frozen_closure_slices_with_clock_and_mode,
    enumerate_with_frozen_closure_slices_with_clock_and_mode_per_hop, BlockScanSeedInput,
    OrderedPairSearchParams,
};
use crate::econ_rules::EnumeratedCycleCandidate;
use crate::joint_dfs::CompactJointOverlaySlices;
use crate::{deadline_expired_with_clock, EnumerationStats};

use super::seeds::{
    OverlayAnchorSeedPlan, SeedDecisionOutcome, UnifiedSeedPlan, UnifiedSeedPlanner,
};
use super::table::{FrameOverlayLayer, FrameSlotOverlayLayer, UnifiedEnumTable};
use super::workspace::UnifiedWorkerState;

/// Operating mode for [`UnifiedEnumKernel`].
pub enum UnifiedEnumMode<'a> {
    /// State-Stream / MEV-Share / MEV-Blocker / SERVO / Public Mempool backrun frame
    /// anchored to a zero-copy [`FrameOverlayLayer`].
    OverlayAnchored {
        overlay: &'a FrameOverlayLayer,
        require_overlay_edge: bool,
        required_role_mask: u8,
    },
    /// BlockScan lossless 2–6 hop base-graph enumeration over ordered `(buy, sell)` signal pairs
    /// decided exclusively by [`UnifiedSeedPlanner`] and executed through THE SINGLE `closure.rs`
    /// engine over the single authoritative `FrozenClosureTable`.
    /// - When `signal_pairs` is `Some`, preserves ordered `(buy, sell)` pair semantics (validated,
    ///   conflict-checked, deduplicated).
    /// - When `signal_pairs` is `None` (full cold scan), streams descending-UB `(u, m, v)`
    ///   ordered pair-span seeds with ZERO `O(deg^2)` Cartesian explosion (`P0-05`).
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

/// Zero-serde `u32`-slot enumeration query for [`UnifiedEnumKernel::enumerate_fast_slots`]
/// and [`UnifiedEnumKernel::enumerate_fast_slots_per_hop_with_callback`] (`C12.3C-1` `P4`).
pub struct UnifiedEnumSlotQuery<'a> {
    pub overlay: &'a FrameSlotOverlayLayer,
    pub require_overlay_edge: bool,
    pub required_role_mask: u8,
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
    pub memory_limit_hit: bool,
    pub elapsed_ms: f64,
    pub worker_workspace_reuses: u64,
}

/// Unified lossless 2–6 hop enumeration engine shared across BlockScan, State-Stream, and Backrun.
pub struct UnifiedEnumKernel;

impl UnifiedEnumKernel {
    /// Executes lossless 2–6 hop enumeration on `table` using `query` strictly through:
    /// `UnifiedEnumTable` -> `UnifiedSeedPlanner::plan` (`seeds.rs`) -> `closure.rs` (single engine).
    pub fn enumerate(
        table: &UnifiedEnumTable,
        query: UnifiedEnumQuery<'_>,
    ) -> Result<UnifiedEnumResult, String> {
        Self::enumerate_impl::<fn(u8, &[UnifiedEnumCycle], f64) -> bool>(table, query, None)
    }

    /// `C12.3C-1` (#930): Uniform per-hop streaming enumeration firing
    /// `on_hop_completed(completed_hop: u8, cumulative_cycles: &[UnifiedEnumCycle], elapsed_ms: f64) -> bool`
    /// strictly in order `2 -> 3 -> 4 -> 5 -> 6` up to `query.max_hops` on the EXACT SAME
    /// `FrozenClosureTable`, `FrameOverlay`, `pair_groups`, `shared_floors`, `DeepTargetBounds`,
    /// and result buckets (ZERO re-execution of earlier hops!).
    ///
    /// Returning `false` from `on_hop_completed` stops cleanly immediately and returns the exact
    /// cumulative result through that hop. When returning `true` through `max_hops`, the final
    /// output is **100.00% bit-exact identical** to single-pass [`Self::enumerate`].
    pub fn enumerate_per_hop_with_callback<F>(
        table: &UnifiedEnumTable,
        query: UnifiedEnumQuery<'_>,
        mut on_hop_completed: F,
    ) -> Result<UnifiedEnumResult, String>
    where
        F: FnMut(u8, &[UnifiedEnumCycle], f64) -> bool,
    {
        Self::enumerate_impl(table, query, Some(&mut on_hop_completed))
    }

    /// `C12.3C-1` `P4`: Zero-serde `u32`-slot overlay enumeration directly consuming a
    /// [`FrameSlotOverlayLayer`], deferring `String` `edge_id` formatting strictly to the final
    /// surviving `<= max_results` (`<= 224`) cycles. **100.00% bit-exact** vs [`Self::enumerate`].
    pub fn enumerate_fast_slots(
        table: &UnifiedEnumTable,
        query: UnifiedEnumSlotQuery<'_>,
    ) -> Result<UnifiedEnumResult, String> {
        Self::enumerate_fast_slots_impl::<fn(u8, &[UnifiedEnumCycle], f64) -> bool>(
            table, query, None,
        )
    }

    /// `C12.3C-1` (`P4` + #930): Zero-serde `u32`-slot overlay variant of
    /// [`Self::enumerate_per_hop_with_callback`], firing `on_hop_completed(2..=max_hops)` strictly
    /// in order while deferring `String` `edge_id` formatting to surviving snapshots (`<= 224`).
    pub fn enumerate_fast_slots_per_hop_with_callback<F>(
        table: &UnifiedEnumTable,
        query: UnifiedEnumSlotQuery<'_>,
        mut on_hop_completed: F,
    ) -> Result<UnifiedEnumResult, String>
    where
        F: FnMut(u8, &[UnifiedEnumCycle], f64) -> bool,
    {
        Self::enumerate_fast_slots_impl(table, query, Some(&mut on_hop_completed))
    }

    #[inline]
    fn materialize_cycle(
        table: &UnifiedEnumTable,
        path: &[usize],
        n: &BigUint,
        d: &BigUint,
    ) -> Option<UnifiedEnumCycle> {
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
            Some(UnifiedEnumCycle {
                hops: edge_ids.len(),
                edge_slots,
                edge_ids,
                spread_num: n.clone(),
                spread_den: d.clone(),
                spread_bps,
            })
        } else {
            None
        }
    }

    fn enumerate_fast_slots_impl<H>(
        table: &UnifiedEnumTable,
        query: UnifiedEnumSlotQuery<'_>,
        mut on_hop_completed: Option<&mut H>,
    ) -> Result<UnifiedEnumResult, String>
    where
        H: FnMut(u8, &[UnifiedEnumCycle], f64) -> bool,
    {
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
        let mem_limit = if query.memory_limit_bytes.is_finite() && query.memory_limit_bytes >= 1.0 {
            query.memory_limit_bytes as usize
        } else {
            return Err(
                "Rust enumeration memoryLimitBytes must be an integer from 1 to 2147483648"
                    .to_string(),
            );
        };

        let make_abort = |phase: &str,
                          cancelled: bool,
                          memory_limit_hit: bool,
                          deadline_hit: bool,
                          reuses: u64| {
            let mut stats = EnumerationStats::new_joint_fields(
                query.prefix_pruning_enabled,
                query.max_prefix_drawdown_bps,
                query.allow_repeated_tokens,
                0.0,
            );
            stats.traversal = "unified-frozen-closure".into();
            stats.gate_rule = "unified-lossless-bnb".into();
            stats.deadline_hit = deadline_hit;
            stats.phase = phase.into();
            UnifiedEnumResult {
                cycles: Vec::new(),
                stats,
                used_frozen_closure: true,
                cancelled,
                memory_limit_hit,
                elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                worker_workspace_reuses: reuses,
            }
        };

        if query
            .cancel_flag
            .is_some_and(|f| f.load(AtomicOrdering::Acquire))
        {
            return Ok(make_abort("cancelled", true, false, true, 0));
        }
        if deadline_expired_with_clock(query.deadline_at_ms, query.clock) {
            return Ok(make_abort("interrupted", false, false, true, 0));
        }
        if query.overlay.indices.len().saturating_mul(128) > mem_limit {
            return Ok(make_abort("memory_limit", false, true, false, 0));
        }

        let (_, closure) =
            table.ensure_closure_for_query(query.allow_protocol_repeats, query.allow_repeated_pools)?;
        let guard = table.session().read().unwrap_or_else(|e| e.into_inner());
        if !guard.is_valid() {
            return Err("unified enum session is not initialized".to_string());
        }

        let (ws_probe, was_reused) = UnifiedWorkerState::acquire(
            table.pool_count(),
            table.token_count(),
            query.max_hops,
            guard.has_extra_resources(),
        );
        ws_probe.release();
        let reuse_count = u64::from(was_reused);

        let slices = CompactJointOverlaySlices {
            indices: &query.overlay.indices,
            has_value: &query.overlay.has_value,
            val_float: &query.overlay.val_float,
            quote_float: &query.overlay.quote_float,
            bigint_words: &query.overlay.bigint_words,
            bigint_offsets: &query.overlay.bigint_offsets,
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
            require_overlay_edge: query.require_overlay_edge,
            overlay_role_mask: Some(&query.overlay.role_mask),
            required_role_mask: query.required_role_mask,
            cancel_flag: query.cancel_flag,
        };

        let mut cycles: Vec<UnifiedEnumCycle> = Vec::new();
        let mut push_cycle = |path: &[usize], n: &BigUint, d: &BigUint| -> Result<(), String> {
            if let Some(c) = Self::materialize_cycle(table, path, n, d) {
                cycles.push(c);
            }
            Ok(())
        };

        let preferred_weth_tid = table.token_id(&table.weth_address());
        let search_res = if let Some(cb) = on_hop_completed.as_mut() {
            let mut raw_hop_cb = |completed_hop: u8, raw: &[(Vec<usize>, BigUint, BigUint)]| -> bool {
                let mut snap_cycles = Vec::with_capacity(raw.len());
                for (path, n, d) in raw {
                    if let Some(c) = Self::materialize_cycle(table, path, n, d) {
                        snap_cycles.push(c);
                    }
                }
                let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
                cb(completed_hop, &snap_cycles, elapsed_ms)
            };
            enumerate_with_frozen_closure_slices_with_clock_and_mode_per_hop(
                &guard,
                &closure,
                slices,
                query.clock,
                false,
                preferred_weth_tid,
                true,
                &mut push_cycle,
                &mut raw_hop_cb,
            )
        } else {
            enumerate_with_frozen_closure_slices_with_clock_and_mode(
                &guard,
                &closure,
                slices,
                query.clock,
                false,
                preferred_weth_tid,
                true,
                &mut push_cycle,
            )
        };

        match search_res {
            Ok(mut stats) => {
                stats.traversal = "unified-frozen-closure".into();
                stats.gate_rule = "unified-lossless-bnb".into();
                let memory_limit_hit = stats.phase == "memory_limit";
                Ok(UnifiedEnumResult {
                    cycles,
                    stats,
                    used_frozen_closure: true,
                    cancelled: false,
                    memory_limit_hit,
                    elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
                    worker_workspace_reuses: reuse_count,
                })
            }
            Err(err) if err == "cancelled" => Ok(make_abort("cancelled", true, false, true, reuse_count)),
            Err(err) => Err(err),
        }
    }

    fn enumerate_impl<H>(
        table: &UnifiedEnumTable,
        query: UnifiedEnumQuery<'_>,
        mut on_hop_completed: Option<&mut H>,
    ) -> Result<UnifiedEnumResult, String>
    where
        H: FnMut(u8, &[UnifiedEnumCycle], f64) -> bool,
    {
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
        let mem_limit = if query.memory_limit_bytes.is_finite() && query.memory_limit_bytes >= 1.0 {
            query.memory_limit_bytes as usize
        } else {
            return Err(
                "Rust enumeration memoryLimitBytes must be an integer from 1 to 2147483648"
                    .to_string(),
            );
        };

        if query
            .cancel_flag
            .is_some_and(|f| f.load(AtomicOrdering::Acquire))
        {
            return Ok(Self::make_aborted_result(
                &query,
                "cancelled",
                true,
                false,
                true,
                started,
                0,
            ));
        }
        if deadline_expired_with_clock(query.deadline_at_ms, query.clock) {
            return Ok(Self::make_aborted_result(
                &query,
                "interrupted",
                false,
                false,
                true,
                started,
                0,
            ));
        }

        let (_, closure) =
            table.ensure_closure_for_query(query.allow_protocol_repeats, query.allow_repeated_pools)?;
        let guard = table.session().read().unwrap_or_else(|e| e.into_inner());
        if !guard.is_valid() {
            return Err("unified enum session is not initialized".to_string());
        }

        let (ws_probe, was_reused) = UnifiedWorkerState::acquire(
            table.pool_count(),
            table.token_count(),
            query.max_hops,
            guard.has_extra_resources(),
        );
        ws_probe.release();
        let reuse_count = u64::from(was_reused);

        // Sole seed-decision boundary (`seeds.rs`, `P0-3` / `D1-B`).
        let seed_plan = match UnifiedSeedPlanner::plan(&guard, &closure, &query, mem_limit) {
            SeedDecisionOutcome::Ready(plan) => plan,
            SeedDecisionOutcome::Cancelled => {
                return Ok(Self::make_aborted_result(
                    &query,
                    "cancelled",
                    true,
                    false,
                    true,
                    started,
                    reuse_count,
                ));
            }
            SeedDecisionOutcome::DeadlineHit => {
                return Ok(Self::make_aborted_result(
                    &query,
                    "interrupted",
                    false,
                    false,
                    true,
                    started,
                    reuse_count,
                ));
            }
            SeedDecisionOutcome::MemoryLimitHit => {
                return Ok(Self::make_aborted_result(
                    &query,
                    "memory_limit",
                    false,
                    true,
                    false,
                    started,
                    reuse_count,
                ));
            }
        };

        let mut cycles: Vec<UnifiedEnumCycle> = Vec::new();
        let mut push_cycle = |path: &[usize], n: &BigUint, d: &BigUint| -> Result<(), String> {
            if let Some(c) = Self::materialize_cycle(table, path, n, d) {
                cycles.push(c);
            }
            Ok(())
        };

        let preferred_weth_tid = table.token_id(&table.weth_address());
        let mut fired_overlay_per_hop = false;
        let search_res = match seed_plan {
            UnifiedSeedPlan::OverlayAnchored(OverlayAnchorSeedPlan {
                indices,
                has_value,
                val_float,
                quote_float,
                role_mask,
                bigint_words,
                bigint_offsets,
                require_overlay_edge,
                required_role_mask,
                ..
            }) => {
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
                if let Some(cb) = on_hop_completed.as_mut() {
                    fired_overlay_per_hop = true;
                    let mut raw_hop_cb =
                        |completed_hop: u8, raw: &[(Vec<usize>, BigUint, BigUint)]| -> bool {
                            let mut snap_cycles = Vec::with_capacity(raw.len());
                            for (path, n, d) in raw {
                                if let Some(c) = Self::materialize_cycle(table, path, n, d) {
                                    snap_cycles.push(c);
                                }
                            }
                            let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
                            cb(completed_hop, &snap_cycles, elapsed_ms)
                        };
                    enumerate_with_frozen_closure_slices_with_clock_and_mode_per_hop(
                        &guard,
                        &closure,
                        slices,
                        query.clock,
                        false,
                        preferred_weth_tid,
                        true,
                        &mut push_cycle,
                        &mut raw_hop_cb,
                    )
                } else {
                    enumerate_with_frozen_closure_slices_with_clock_and_mode(
                        &guard,
                        &closure,
                        slices,
                        query.clock,
                        false,
                        preferred_weth_tid,
                        true,
                        &mut push_cycle,
                    )
                }
            }
            UnifiedSeedPlan::BlockScanExplicitPairs(pairs) => {
                if pairs.is_empty() {
                    let mut stats = EnumerationStats::new_joint_fields(
                        query.prefix_pruning_enabled,
                        query.max_prefix_drawdown_bps,
                        query.allow_repeated_tokens,
                        0.0,
                    );
                    stats.traversal = "unified-frozen-closure".into();
                    stats.gate_rule = "unified-lossless-bnb".into();
                    stats.phase = "complete".into();
                    Ok(stats)
                } else {
                    enumerate_ordered_pair_seeds_on_frozen_closure(
                        &guard,
                        &closure,
                        BlockScanSeedInput::ExplicitPairs(&pairs),
                        OrderedPairSearchParams {
                            funding_tokens: query.funding_tokens,
                            funding_empty: query.funding_empty,
                            preferred_start_token: preferred_weth_tid,
                            dedup_cyclic_rotations: true,
                            min_spread_bps: query.min_spread_bps,
                            max_hops: query.max_hops,
                            allow_repeated_pools: query.allow_repeated_pools,
                            allow_repeated_tokens: query.allow_repeated_tokens,
                            allow_protocol_repeats: query.allow_protocol_repeats,
                            prefix_pruning_enabled: query.prefix_pruning_enabled,
                            max_prefix_drawdown_bps: query.max_prefix_drawdown_bps,
                            max_results: query.max_results,
                            threads: query.threads.max(1) as usize,
                            memory_limit_bytes: mem_limit,
                            deadline_at_ms: query.deadline_at_ms,
                            cancel_flag: query.cancel_flag,
                            clock: query.clock,
                        },
                        &mut push_cycle,
                    )
                }
            }
            UnifiedSeedPlan::BlockScanColdStream(mut cursor) => {
                enumerate_ordered_pair_seeds_on_frozen_closure(
                    &guard,
                    &closure,
                    BlockScanSeedInput::ColdStream {
                        cursor: &mut cursor,
                        query: &query,
                    },
                    OrderedPairSearchParams {
                        funding_tokens: query.funding_tokens,
                        funding_empty: query.funding_empty,
                        preferred_start_token: preferred_weth_tid,
                        dedup_cyclic_rotations: true,
                        min_spread_bps: query.min_spread_bps,
                        max_hops: query.max_hops,
                        allow_repeated_pools: query.allow_repeated_pools,
                        allow_repeated_tokens: query.allow_repeated_tokens,
                        allow_protocol_repeats: query.allow_protocol_repeats,
                        prefix_pruning_enabled: query.prefix_pruning_enabled,
                        max_prefix_drawdown_bps: query.max_prefix_drawdown_bps,
                        max_results: query.max_results,
                        threads: query.threads.max(1) as usize,
                        memory_limit_bytes: mem_limit,
                        deadline_at_ms: query.deadline_at_ms,
                        cancel_flag: query.cancel_flag,
                        clock: query.clock,
                    },
                    &mut push_cycle,
                )
            }
        };

        match search_res {
            Ok(mut stats) => {
                stats.traversal = "unified-frozen-closure".into();
                stats.gate_rule = "unified-lossless-bnb".into();
                let memory_limit_hit = stats.phase == "memory_limit";
                let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
                if !fired_overlay_per_hop && !stats.deadline_hit && !memory_limit_hit {
                    if let Some(cb) = on_hop_completed.as_mut() {
                        let _ = cb(query.max_hops as u8, &cycles, elapsed_ms);
                    }
                }
                Ok(UnifiedEnumResult {
                    cycles,
                    stats,
                    used_frozen_closure: true,
                    cancelled: false,
                    memory_limit_hit,
                    elapsed_ms,
                    worker_workspace_reuses: reuse_count,
                })
            }
            Err(err) if err == "cancelled" => Ok(Self::make_aborted_result(
                &query,
                "cancelled",
                true,
                false,
                true,
                started,
                reuse_count,
            )),
            Err(err) => Err(err),
        }
    }

    fn make_aborted_result(
        query: &UnifiedEnumQuery<'_>,
        phase: &str,
        cancelled: bool,
        memory_limit_hit: bool,
        deadline_hit: bool,
        started: Instant,
        worker_workspace_reuses: u64,
    ) -> UnifiedEnumResult {
        let mut stats = EnumerationStats::new_joint_fields(
            query.prefix_pruning_enabled,
            query.max_prefix_drawdown_bps,
            query.allow_repeated_tokens,
            0.0,
        );
        stats.traversal = "unified-frozen-closure".into();
        stats.gate_rule = "unified-lossless-bnb".into();
        stats.deadline_hit = deadline_hit;
        stats.phase = phase.into();
        UnifiedEnumResult {
            cycles: Vec::new(),
            stats,
            used_frozen_closure: true,
            cancelled,
            memory_limit_hit,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
            worker_workspace_reuses,
        }
    }
}

#[cfg(test)]
mod c12_3c_kernel_tests {
    use std::collections::{BTreeMap, BTreeSet, HashMap};

    use alloy_primitives::{address, Address, U256};

    use super::*;
    use crate::econ_rules::{EdgeQuote, TokenMarkRate, EXECUTION_RESOURCE_PREFIX};
    use crate::unified::table::{
        FrameOverlayInput, FrameSlotOverlayInput, UnifiedEdgeSpec, UnifiedTableBuildInput,
    };

    const WETH: Address = address!("c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2");

    fn tok(i: u16) -> Address {
        let mut b = [0u8; 20];
        b[18] = (i >> 8) as u8;
        b[19] = (i & 0xff) as u8;
        Address::from(b)
    }

    fn pool_addr(i: u32) -> Address {
        let mut b = [0u8; 20];
        b[0] = 0x99;
        b[16..20].copy_from_slice(&i.to_be_bytes());
        Address::from(b)
    }

    fn build_multihop_table() -> (UnifiedEnumTable, Vec<Address>) {
        // 8 tokens (0 = WETH, 1..6 = intermediate, 7 = unmarked long-tail token) with profitable
        // 2-, 3-, 4-, 5-, and 6-hop cycles, protocol edges, standby edge, and execution resources!
        let tokens: Vec<Address> = (0..8)
            .map(|i| if i == 0 { WETH } else { tok(i as u16) })
            .collect();
        let mut edges = Vec::new();
        let mut base_quotes = HashMap::new();
        let mut public_ids = BTreeSet::new();
        let mut standby = BTreeSet::new();
        let mut p = 1u32;

        let mut push_edge = |u: usize,
                             v: usize,
                             ik: String,
                             res: Vec<String>,
                             amt_out: u128,
                             is_proto: bool,
                             is_sb: bool|
         -> String {
            let eid = format!("k-e-{u}-{v}-{p}");
            let conflict = vec![ik.clone()];
            edges.push(UnifiedEdgeSpec {
                edge_id: eid.clone(),
                pool_address: pool_addr(p),
                instance_key: ik.clone(),
                token_in: tokens[u],
                token_out: tokens[v],
                state_resource_key: ik,
                resources: res,
                conflict_resources: conflict,
                is_protocol: is_proto,
                is_standby: is_sb,
                conversion: true,
                leaves_standing_position: false,
                depth_score: None,
            });
            base_quotes.insert(
                eid.clone(),
                (U256::from(1_000_000_000_000_000_000u128), U256::from(amt_out)),
            );
            if is_sb {
                standby.insert(eid.clone());
            } else {
                public_ids.insert(eid.clone());
            }
            p += 1;
            eid
        };

        // Shared physical pool + execution resource edges (tests sibling expansion & preservation!).
        let exec_res = format!("{EXECUTION_RESOURCE_PREFIX}oracle-a");
        let _root_active = push_edge(
            0,
            1,
            "pool-root".into(),
            vec!["pool-root".into(), "phys-root".into(), exec_res.clone()],
            1_010_000_000_000_000_000,
            false,
            false,
        );
        let _root_sib = push_edge(
            1,
            0,
            "pool-root".into(),
            vec!["pool-root".into(), "phys-root".into()],
            990_000_000_000_000_000,
            false,
            false,
        );
        let _exec_only_other = push_edge(
            2,
            0,
            "pool-exec-other".into(),
            vec!["pool-exec-other".into(), exec_res],
            1_015_000_000_000_000_000,
            false,
            false,
        );

        // 2-hop: `0 -> 1 -> 0` (distinct pool)
        push_edge(
            1,
            0,
            "pool-2h-ret".into(),
            vec!["pool-2h-ret".into()],
            1_020_000_000_000_000_000,
            false,
            false,
        );
        // 3-hop: `0 -> 1 -> 2 -> 0`
        push_edge(
            1,
            2,
            "pool-1-2".into(),
            vec!["pool-1-2".into()],
            1_018_000_000_000_000_000,
            false,
            false,
        );
        push_edge(
            2,
            0,
            "pool-2-0".into(),
            vec!["pool-2-0".into()],
            1_018_000_000_000_000_000,
            false,
            false,
        );
        // 4-hop: `0 -> 1 -> 2 -> 3 -> 0`
        push_edge(
            2,
            3,
            "pool-2-3".into(),
            vec!["pool-2-3".into()],
            1_016_000_000_000_000_000,
            false,
            false,
        );
        push_edge(
            3,
            0,
            "pool-3-0".into(),
            vec!["pool-3-0".into()],
            1_016_000_000_000_000_000,
            false,
            false,
        );
        // 5-hop: `0 -> 1 -> 2 -> 3 -> 4 -> 0`
        push_edge(
            3,
            4,
            "pool-3-4".into(),
            vec!["pool-3-4".into()],
            1_015_000_000_000_000_000,
            false,
            false,
        );
        push_edge(
            4,
            0,
            "pool-4-0".into(),
            vec!["pool-4-0".into()],
            1_015_000_000_000_000_000,
            true,
            false,
        );
        // 6-hop: `0 -> 1 -> 2 -> 3 -> 4 -> 5 -> 0` (plus second distinct pool-set for 6-hop!)
        push_edge(
            4,
            5,
            "pool-4-5".into(),
            vec!["pool-4-5".into()],
            1_014_000_000_000_000_000,
            false,
            false,
        );
        push_edge(
            5,
            0,
            "pool-5-0".into(),
            vec!["pool-5-0".into()],
            1_014_000_000_000_000_000,
            false,
            false,
        );
        // Passive PropAMM candidate conflicting on `phys-root` vs non-conflicting passive on `pool-passive-ok`
        push_edge(
            5,
            0,
            "pool-passive-conflict".into(),
            vec!["pool-passive-conflict".into(), "phys-root".into()],
            1_050_000_000_000_000_000,
            false,
            false,
        );
        push_edge(
            4,
            5,
            "pool-passive-ok".into(),
            vec!["pool-passive-ok".into()],
            1_030_000_000_000_000_000,
            false,
            false,
        );
        // Dormant standby edge (must be dropped if only passive)
        push_edge(
            3,
            0,
            "pool-standby".into(),
            vec!["pool-standby".into()],
            1_090_000_000_000_000_000,
            false,
            true,
        );
        // Unmarked long-tail token 7 bridge `1 <-> 7 <-> 0` (triggers bidirectional `extra_marks`!)
        push_edge(
            1,
            7,
            "pool-1-7".into(),
            vec!["pool-1-7".into()],
            1_025_000_000_000_000_000,
            false,
            false,
        );
        push_edge(
            7,
            0,
            "pool-7-0".into(),
            vec!["pool-7-0".into()],
            1_025_000_000_000_000_000,
            false,
            false,
        );
        // Protocol-repeat 5-hop: `0 -> 1 -> 0 -> 2 -> 4 -proto-> 0`
        push_edge(
            0,
            2,
            "pool-0-2".into(),
            vec!["pool-0-2".into()],
            1_012_000_000_000_000_000,
            false,
            false,
        );
        push_edge(
            2,
            4,
            "pool-2-4".into(),
            vec!["pool-2-4".into()],
            1_012_000_000_000_000_000,
            false,
            false,
        );

        let mut token_marks = BTreeMap::new();
        for (i, &t) in tokens.iter().enumerate() {
            if i == 7 {
                continue; // intentionally unmarked!
            }
            token_marks.insert(t, TokenMarkRate::one());
        }

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges,
            base_quotes,
            token_marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: standby,
            public_quote_edge_ids: public_ids,
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: true,
            initial_hub_tokens: vec![WETH],
        })
        .expect("build multihop table");
        (table, tokens)
    }

    #[test]
    fn c12_3c_p4_slot_overlay_bit_exact_vs_string_overlay() {
        let (table, _tokens) = build_multihop_table();
        let weth_tid = table.token_id(&WETH).unwrap();

        for include_exec in [false, true] {
            let mut withdrawn = BTreeSet::new();
            withdrawn.insert("k-e-1-0-2".to_string()); // shares `pool-root` & `phys-root` with `k-e-0-1-1`!
            let str_input = FrameOverlayInput {
                active_quotes: vec![
                    EdgeQuote::new(
                        "k-e-0-1-1",
                        U256::from(1_000_000_000_000_000_000u128),
                        U256::from(1_040_000_000_000_000_000u128),
                    ),
                    // Active edge into unmarked token 7 -> exercises bidirectional extra_marks parity!
                    EdgeQuote::new(
                        "k-e-1-7-16",
                        U256::from(1_000_000_000_000_000_000u128),
                        U256::from(1_035_000_000_000_000_000u128),
                    ),
                    // Zero active quote -> hard-disables its pool siblings!
                    EdgeQuote::new("k-e-2-0-3", U256::ZERO, U256::ZERO),
                ],
                passive_quotes: vec![
                    // Conflicts with active `k-e-0-1-1` on `phys-root` -> MUST drop!
                    EdgeQuote::new(
                        "k-e-5-0-13",
                        U256::from(1_000_000_000_000_000_000u128),
                        U256::from(1_060_000_000_000_000_000u128),
                    ),
                    // Non-conflicting passive quote -> MUST admit!
                    EdgeQuote::new(
                        "k-e-4-5-14",
                        U256::from(1_000_000_000_000_000_000u128),
                        U256::from(1_045_000_000_000_000_000u128),
                    ),
                    // Dormant standby passive quote -> MUST drop!
                    EdgeQuote::new(
                        "k-e-3-0-15",
                        U256::from(1_000_000_000_000_000_000u128),
                        U256::from(1_090_000_000_000_000_000u128),
                    ),
                ],
                withdrawn_edge_ids: withdrawn,
                suppressed_ever_priced_diff_edge_ids: BTreeSet::new(),
                self_heal_disabled_edge_ids: BTreeSet::new(),
                raw_disabled_edge_ids: BTreeSet::new(),
                include_execution_resources: include_exec,
            };
            let slot_input = FrameSlotOverlayInput::from_frame_overlay_input(&table, &str_input);

            let str_ov = table.build_frame_overlay(&str_input).unwrap();
            let slot_ov = table.build_frame_overlay_from_slots(&slot_input).unwrap();

            assert_eq!(slot_ov.disabled_slots, str_ov.disabled_slots);
            assert_eq!(slot_ov.has_passive, str_ov.has_passive);
            assert_eq!(slot_ov.admitted_edges.len(), str_ov.admitted_edges.len());
            for (sa, la) in slot_ov.admitted_edges.iter().zip(str_ov.admitted_edges.iter()) {
                assert_eq!(sa.slot, la.slot);
                assert_eq!(sa.role_mask, la.role_mask);
                assert_eq!(sa.amount_in, la.amount_in);
                assert_eq!(sa.amount_out, la.amount_out);
                assert_eq!(sa.val_float.to_bits(), la.val_float.to_bits());
                assert_eq!(sa.quote_float.to_bits(), la.quote_float.to_bits());
                assert_eq!(sa.improved, la.improved);
                assert_eq!(
                    BigUint::from_slice(slot_ov.val_num_limbs(sa)),
                    la.val_num
                );
                assert_eq!(
                    BigUint::from_slice(slot_ov.val_den_limbs(sa)),
                    la.val_den
                );
            }

            for cap in [Some(32), None] {
                let str_res = UnifiedEnumKernel::enumerate(
                    &table,
                    UnifiedEnumQuery {
                        mode: UnifiedEnumMode::OverlayAnchored {
                            overlay: &str_ov,
                            require_overlay_edge: true,
                            required_role_mask: 1,
                        },
                        funding_tokens: &[weth_tid],
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 6,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: true,
                        max_prefix_drawdown_bps: 500.0,
                        max_results: cap,
                        threads: 2,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        deadline_at_ms: f64::INFINITY,
                        cancel_flag: None,
                        clock: None,
                    },
                )
                .unwrap();

                let slot_res = UnifiedEnumKernel::enumerate_fast_slots(
                    &table,
                    UnifiedEnumSlotQuery {
                        overlay: &slot_ov,
                        require_overlay_edge: true,
                        required_role_mask: 1,
                        funding_tokens: &[weth_tid],
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 6,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: true,
                        max_prefix_drawdown_bps: 500.0,
                        max_results: cap,
                        threads: 2,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        deadline_at_ms: f64::INFINITY,
                        cancel_flag: None,
                        clock: None,
                    },
                )
                .unwrap();

                assert!(!str_res.cycles.is_empty());
                assert_eq!(
                    slot_res.cycles, str_res.cycles,
                    "P4 fast slot kernel must be 100% bit-exact vs string overlay (include_exec={include_exec}, cap={cap:?})"
                );
            }
        }
    }

    #[test]
    fn c12_3c_per_hop_streaming_callback_bit_exact_vs_single_pass_6hop() {
        let (table, _tokens) = build_multihop_table();
        let weth_tid = table.token_id(&WETH).unwrap();

        let str_input = FrameOverlayInput {
            active_quotes: vec![EdgeQuote::new(
                "k-e-0-1-1",
                U256::from(1_000_000_000_000_000_000u128),
                U256::from(1_040_000_000_000_000_000u128),
            )],
            passive_quotes: vec![EdgeQuote::new(
                "k-e-4-5-14",
                U256::from(1_000_000_000_000_000_000u128),
                U256::from(1_030_000_000_000_000_000u128),
            )],
            ..Default::default()
        };
        let str_ov = table.build_frame_overlay(&str_input).unwrap();
        let slot_ov = table
            .build_frame_overlay_from_slots(&FrameSlotOverlayInput::from_frame_overlay_input(
                &table, &str_input,
            ))
            .unwrap();

        let funding_arr = [weth_tid];
        let make_query = || UnifiedEnumQuery {
            mode: UnifiedEnumMode::OverlayAnchored {
                overlay: &str_ov,
                require_overlay_edge: true,
                required_role_mask: 1,
            },
            funding_tokens: &funding_arr,
            funding_empty: false,
            min_spread_bps: 10.0,
            max_hops: 6,
            allow_repeated_pools: false,
            allow_repeated_tokens: false,
            allow_protocol_repeats: true,
            prefix_pruning_enabled: true,
            max_prefix_drawdown_bps: 500.0,
            max_results: Some(32),
            threads: 2,
            memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
            deadline_at_ms: f64::INFINITY,
            cancel_flag: None,
            clock: None,
        };

        let single_pass = UnifiedEnumKernel::enumerate(&table, make_query()).unwrap();
        for h in 2..=6 {
            assert!(
                single_pass.cycles.iter().any(|c| c.hops == h),
                "test graph must contain profitable {h}-hop cycle"
            );
        }

        // 1. Standard overlay per-hop streaming (`2 -> 3 -> 4 -> 5 -> 6`)
        let mut seen_hops: Vec<u8> = Vec::new();
        let mut prev_ms = 0.0_f64;
        let mut hop_snapshots: Vec<(u8, Vec<UnifiedEnumCycle>)> = Vec::new();
        let streamed = UnifiedEnumKernel::enumerate_per_hop_with_callback(
            &table,
            make_query(),
            |completed_hop, cumulative_cycles, elapsed_ms| {
                seen_hops.push(completed_hop);
                assert!(elapsed_ms >= prev_ms - 1e-9, "elapsed_ms must be monotonic");
                prev_ms = elapsed_ms;
                assert!(
                    cumulative_cycles
                        .iter()
                        .all(|c| c.hops <= completed_hop as usize),
                    "hop {completed_hop} callback MUST NOT leak longer hops!"
                );
                assert!(
                    cumulative_cycles
                        .iter()
                        .any(|c| c.hops == completed_hop as usize),
                    "hop {completed_hop} callback should include newly discovered {completed_hop}-hop cycles"
                );
                hop_snapshots.push((completed_hop, cumulative_cycles.to_vec()));
                true
            },
        )
        .unwrap();

        assert_eq!(seen_hops, vec![2, 3, 4, 5, 6]);
        assert_eq!(
            streamed.cycles, single_pass.cycles,
            "per-hop streaming final output MUST be 100.00% bit-exact identical to single-pass 6-hop"
        );
        assert_eq!(
            hop_snapshots.last().unwrap().1,
            single_pass.cycles,
            "hop=6 callback slice MUST be 100.00% bit-exact identical to single-pass 6-hop"
        );

        // 2. P4 fast-slot per-hop streaming (`2 -> 3 -> 4 -> 5 -> 6`)
        let mut slot_hops: Vec<u8> = Vec::new();
        let slot_streamed = UnifiedEnumKernel::enumerate_fast_slots_per_hop_with_callback(
            &table,
            UnifiedEnumSlotQuery {
                overlay: &slot_ov,
                require_overlay_edge: true,
                required_role_mask: 1,
                funding_tokens: &[weth_tid],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 6,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: true,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(32),
                threads: 2,
                memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
            |completed_hop, cumulative_cycles, _elapsed_ms| {
                slot_hops.push(completed_hop);
                assert!(
                    cumulative_cycles
                        .iter()
                        .all(|c| c.hops <= completed_hop as usize)
                );
                true
            },
        )
        .unwrap();
        assert_eq!(slot_hops, vec![2, 3, 4, 5, 6]);
        assert_eq!(
            slot_streamed.cycles, single_pass.cycles,
            "fast-slot per-hop streaming MUST be 100.00% bit-exact identical to single-pass 6-hop"
        );

        // 3. Early cancellation at hop 3 AND hop 5 (returning `false` stops immediately without leaking later hops!)
        for stop_at in [3u8, 5u8] {
            let mut visited = Vec::new();
            let stopped = UnifiedEnumKernel::enumerate_per_hop_with_callback(
                &table,
                make_query(),
                |h, _cycles, _ms| {
                    visited.push(h);
                    h < stop_at
                },
            )
            .unwrap();
            let expected_visited: Vec<u8> = (2..=stop_at).collect();
            assert_eq!(visited, expected_visited);
            assert!(
                stopped.cycles.iter().all(|c| c.hops <= stop_at as usize),
                "early stop at hop {stop_at} MUST NOT return > {stop_at}-hop cycles"
            );
            assert!(stopped.cycles.iter().any(|c| c.hops == stop_at as usize));
        }
    }

    #[test]
    fn c14_1_enum_dedups_cyclic_rotations_before_cap_preferring_weth() {
        use std::collections::HashSet;

        use crate::closure::canonical_cycle_route_key;
        use crate::unified::selector::{UnifiedSeatSelectionRequest, UnifiedSeatSelector};

        const USDC: Address = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        const USDT: Address = address!("dac17f958d2ee523a2206206994597c13d831ec7");
        const DAI: Address = address!("6b175474e89094c44da98b954eedeac495271d0f");

        let mut edges = Vec::new();
        let mut base_quotes = HashMap::new();
        let mut public_ids = BTreeSet::new();
        let mut p = 1u32;

        let mut add_edge = |eid: String, u: Address, v: Address, out_amt: u128| {
            let ik = format!("pool-c14-1-{p}");
            edges.push(UnifiedEdgeSpec {
                edge_id: eid.clone(),
                pool_address: pool_addr(p),
                instance_key: ik.clone(),
                token_in: u,
                token_out: v,
                state_resource_key: ik.clone(),
                resources: vec![ik.clone()],
                conflict_resources: vec![ik],
                is_protocol: false,
                is_standby: false,
                conversion: true,
                leaves_standing_position: false,
                depth_score: None,
            });
            base_quotes.insert(
                eid.clone(),
                (U256::from(1_000_000_000_000_000_000u128), U256::from(out_amt)),
            );
            public_ids.insert(eid);
            p += 1;
        };

        // Active overlay trigger edge `USDC -> USDT` (starts at USDC, NOT WETH!) so DFS closes
        // raw cycles starting at USDC (`USDC -> USDT -> WETH -> USDC`).
        add_edge(
            "ov-usdc-usdt".to_string(),
            USDC,
            USDT,
            1_000_000_000_000_000_000,
        );
        // Shared closing leg `USDT -> WETH`.
        add_edge(
            "usdt-weth".to_string(),
            USDT,
            WETH,
            1_000_000_000_000_000_000,
        );

        // 50 distinct high-spread 3-hop physical cycles `WETH -> USDC -> USDT -> WETH`
        // (150 total funded rotations > 112 cap BEFORE deduplication!).
        for i in 0..50usize {
            add_edge(
                format!("hi-weth-usdc-{i:02}"),
                WETH,
                USDC,
                1_030_000_000_000_000_000 + (i as u128) * 100_000_000_000_000,
            );
        }
        // 30 distinct lower-spread 3-hop physical cycles `WETH -> USDC -> USDT -> WETH`
        // (total 80 WETH cycles = 240 rotations > 112; BEFORE deduplication ALL 30 were truncated!).
        let mut lower_spread_eids = Vec::with_capacity(30);
        for i in 0..30usize {
            let eid = format!("lo-weth-usdc-{i:02}");
            lower_spread_eids.push(eid.clone());
            add_edge(
                eid,
                WETH,
                USDC,
                1_005_000_000_000_000_000 + (i as u128) * 100_000_000_000_000,
            );
        }
        // 1 non-WETH 3-hop physical cycle `USDC -> USDT -> DAI -> USDC` (all 3 tokens funded, no WETH).
        add_edge(
            "usdt-dai".to_string(),
            USDT,
            DAI,
            1_002_000_000_000_000_000,
        );
        add_edge(
            "dai-usdc".to_string(),
            DAI,
            USDC,
            1_002_000_000_000_000_000,
        );

        let mut token_marks = BTreeMap::new();
        for t in [WETH, USDC, USDT, DAI] {
            token_marks.insert(t, TokenMarkRate::one());
        }

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges,
            base_quotes,
            token_marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: public_ids,
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: false,
            initial_hub_tokens: vec![WETH, USDC, USDT, DAI],
        })
        .expect("build c14.1 table");

        // Deliberately pass funding tokens in non-WETH-first order (like production BTreeSet<Address>:
        // DAI < USDC < WETH < USDT)!
        let funding_ids = table.funding_token_ids(&[DAI, USDC, USDT, WETH]);
        assert_eq!(funding_ids.len(), 4);

        let ov_input = FrameOverlayInput {
            active_quotes: vec![EdgeQuote::new(
                "ov-usdc-usdt",
                U256::from(1_000_000_000_000_000_000u128),
                U256::from(1_010_000_000_000_000_000u128),
            )],
            ..Default::default()
        };
        let ov = table.build_frame_overlay(&ov_input).expect("build overlay");
        let slot_ov = table
            .build_frame_overlay_from_slots(&FrameSlotOverlayInput::from_frame_overlay_input(
                &table, &ov_input,
            ))
            .expect("build slot overlay");

        let res_1t = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &funding_ids,
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 3,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 1,
                memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("enum 1t");

        // 81 distinct physical cycles (50 hi + 30 lo + 1 non-WETH) all fit cleanly inside 112 cap
        // (would have been 243 rotations burning 3x slots and truncating all 30 lo + 12+ hi!).
        assert_eq!(
            res_1t.cycles.len(),
            81,
            "expected strictly 1 rotation per physical cycle (81 total), got {}",
            res_1t.cycles.len()
        );

        let mut canonical_keys = HashSet::new();
        let mut weth_cycle_count = 0usize;
        let mut non_weth_starts = Vec::new();
        for c in &res_1t.cycles {
            assert_eq!(c.hops, 3);
            assert!(
                canonical_keys.insert(canonical_cycle_route_key(&c.edge_ids)),
                "duplicate cyclic rotation emitted for {:?}",
                c.edge_ids
            );
            let first_spec = table.edge_spec(c.edge_slots[0]).expect("first spec");
            let touches_weth = c.edge_slots.iter().any(|&s| {
                let sp = table.edge_spec(s).expect("spec");
                sp.token_in == WETH || sp.token_out == WETH
            });
            if touches_weth {
                weth_cycle_count += 1;
                assert_eq!(
                    first_spec.token_in, WETH,
                    "WETH-containing cycle MUST rotate to WETH start (got {:?}, start={:?})",
                    c.edge_ids, first_spec.token_in
                );
            } else {
                non_weth_starts.push(first_spec.token_in);
            }
        }
        assert_eq!(weth_cycle_count, 80);
        assert_eq!(non_weth_starts.len(), 1);
        // Deterministic canonical smallest start token_id among {USDC, USDT, DAI}
        let expected_non_weth_start = [USDC, USDT, DAI]
            .into_iter()
            .min_by_key(|a| table.token_id(a).expect("tid"))
            .expect("min");
        assert_eq!(non_weth_starts[0], expected_non_weth_start);

        // Prove ALL 30 lower-spread distinct physical cycles survived inside the 112 cap!
        for lo_eid in &lower_spread_eids {
            assert!(
                res_1t.cycles.iter().any(|c| c.edge_ids[0] == *lo_eid),
                "distinct lower-spread cycle starting with {lo_eid} must fit inside 112 cap"
            );
        }

        // Bit-exact parity across threads=4, fast-slots, and per-hop callback!
        let res_4t = UnifiedEnumKernel::enumerate(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &funding_ids,
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 3,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 4,
                memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("enum 4t");
        assert_eq!(res_4t.cycles, res_1t.cycles);

        let fast_res = UnifiedEnumKernel::enumerate_fast_slots(
            &table,
            UnifiedEnumSlotQuery {
                overlay: &slot_ov,
                require_overlay_edge: true,
                required_role_mask: 1,
                funding_tokens: &funding_ids,
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 3,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 4,
                memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
        )
        .expect("fast slots");
        assert_eq!(fast_res.cycles, res_1t.cycles);

        let mut streamed_last = Vec::new();
        let streamed_res = UnifiedEnumKernel::enumerate_per_hop_with_callback(
            &table,
            UnifiedEnumQuery {
                mode: UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                },
                funding_tokens: &funding_ids,
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 3,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 500.0,
                max_results: Some(112),
                threads: 4,
                memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                deadline_at_ms: f64::INFINITY,
                cancel_flag: None,
                clock: None,
            },
            |_h, snap, _ms| {
                streamed_last = snap.to_vec();
                true
            },
        )
        .expect("streamed");
        assert_eq!(streamed_res.cycles, res_1t.cycles);
        assert_eq!(streamed_last, res_1t.cycles);

        // UnifiedSeatSelector receives strictly 81 distinct pool sets with ZERO cyclic duplicates!
        let mut active_quote_map = HashMap::new();
        active_quote_map.insert(
            "ov-usdc-usdt".to_string(),
            (
                U256::from(1_000_000_000_000_000_000u128),
                U256::from(1_010_000_000_000_000_000u128),
            ),
        );
        let sel = UnifiedSeatSelector::select(&UnifiedSeatSelectionRequest {
            cycles: &res_1t.cycles,
            index: table.topology_index(),
            active_quotes: &active_quote_map,
            base_quotes: table.base_quotes(),
            token_marks: table.base_marks(),
            extra_marks: &BTreeMap::new(),
            weth_address: WETH,
            disabled_edge_ids: &BTreeSet::new(),
            rejected_pool_instance_keys: &HashSet::new(),
            touched_instance_keys: &HashSet::new(),
            incumbent_route_edge_ids: None,
            max_cycles: 28,
            distinct_scan_cap: 112,
            multi_cycle_packing_enabled: true,
            requested_fine_top_k: None,
            use_two_sided_capacity: false,
        });
        assert_eq!(sel.distinct_pool_count, 81);
    }

    #[test]
    fn c14_1_enum_dedup_preserves_distinct_cycles_zero_loss() {
        use std::collections::HashSet;

        use crate::closure::canonical_cycle_route_key;

        const USDC: Address = address!("a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48");
        const USDT: Address = address!("dac17f958d2ee523a2206206994597c13d831ec7");
        const DAI: Address = address!("6b175474e89094c44da98b954eedeac495271d0f");
        let tok_x = tok(0x41);
        let tok_y = tok(0x42);

        let mut edges = Vec::new();
        let mut base_quotes = HashMap::new();
        let mut public_ids = BTreeSet::new();
        let mut p = 100u32;

        let mut add_edge =
            |eid: &str, ik: &str, u: Address, v: Address, out_amt: u128, is_proto: bool| {
                edges.push(UnifiedEdgeSpec {
                    edge_id: eid.to_string(),
                    pool_address: pool_addr(p),
                    instance_key: ik.to_string(),
                    token_in: u,
                    token_out: v,
                    state_resource_key: ik.to_string(),
                    resources: vec![ik.to_string()],
                    conflict_resources: vec![ik.to_string()],
                    is_protocol: is_proto,
                    is_standby: false,
                    conversion: true,
                    leaves_standing_position: false,
                    depth_score: None,
                });
                base_quotes.insert(
                    eid.to_string(),
                    (U256::from(1_000_000_000_000_000_000u128), U256::from(out_amt)),
                );
                public_ids.insert(eid.to_string());
                p += 1;
            };

        // 1. Shared edges, different first-leg maker (`p-a` vs `p-b`), sharing `e-s1` and `e-s2`:
        //    Cycle A: [e-a, e-s1, e-s2]
        //    Cycle B: [e-b, e-s1, e-s2]
        add_edge("e-a", "p-a", WETH, USDC, 1_015_000_000_000_000_000, false);
        add_edge("e-b", "p-b", WETH, USDC, 1_012_000_000_000_000_000, false);
        add_edge("e-s1", "p-s1", USDC, USDT, 1_010_000_000_000_000_000, false);
        add_edge("e-s2", "p-s2", USDT, WETH, 1_010_000_000_000_000_000, false);

        // 2. Exact reverse direction on the SAME pools (`p-a`, `p-s1`, `p-s2`) and SAME tokens:
        //    Cycle C (reverse of A): [e-rev-1 (WETH->USDT on p-s2), e-rev-2 (USDT->USDC on p-s1), e-rev-3 (USDC->WETH on p-a)]
        add_edge("e-rev-1", "p-s2", WETH, USDT, 1_010_000_000_000_000_000, false);
        add_edge("e-rev-2", "p-s1", USDT, USDC, 1_010_000_000_000_000_000, false);
        add_edge("e-rev-3", "p-a", USDC, WETH, 1_014_000_000_000_000_000, false);

        // 3. Different hop counts sharing `e-a` and `e-s1`:
        //    Cycle D (2-hop): [e-a, e-ret-2h]
        //    Cycle E (4-hop): [e-a, e-s1, e-u-dai, e-dai-weth]
        add_edge("e-ret-2h", "p-2h", USDC, WETH, 1_011_000_000_000_000_000, false);
        add_edge("e-u-dai", "p-u-dai", USDT, DAI, 1_010_000_000_000_000_000, false);
        add_edge("e-dai-weth", "p-dai-weth", DAI, WETH, 1_010_000_000_000_000_000, false);

        // 4. Multi-token pools visited in two distinct token orders sharing pool set {p-m1, p-m2, p-m3}:
        //    Cycle F: WETH -p-m1-> USDC -p-m2-> USDT -p-m3-> WETH
        //    Cycle G: WETH -p-m1-> USDT -p-m2-> USDC -p-m3-> WETH
        add_edge("e-m1-wu", "p-m1", WETH, USDC, 1_011_000_000_000_000_000, false);
        add_edge("e-m2-ut", "p-m2", USDC, USDT, 1_011_000_000_000_000_000, false);
        add_edge("e-m3-tw", "p-m3", USDT, WETH, 1_011_000_000_000_000_000, false);
        add_edge("e-m1-wt", "p-m1", WETH, USDT, 1_011_000_000_000_000_000, false);
        add_edge("e-m2-tu", "p-m2", USDT, USDC, 1_011_000_000_000_000_000, false);
        add_edge("e-m3-uw", "p-m3", USDC, WETH, 1_011_000_000_000_000_000, false);

        // 5. Protocol-repeat 5-hop cycle where WETH start is protocol-INELIGIBLE while USDC start
        //    IS protocol-eligible (second visit to `tok_x` entered by protocol edge only when
        //    starting at USDC!):
        //    `USDC -> tok_x (non-proto) -> WETH -> tok_y -> tok_x (proto!) -> USDC`
        //    Wait: if starting at WETH: WETH->tok_y->tok_x(proto)->USDC->tok_x(non-proto)->WETH =>
        //    2nd visit to `tok_x` is NON-proto -> INELIGIBLE at WETH, ELIGIBLE at USDC!
        add_edge("e-pr-1", "p-pr-1", USDC, tok_x, 1_015_000_000_000_000_000, false);
        add_edge("e-pr-2", "p-pr-2", tok_x, WETH, 1_015_000_000_000_000_000, false);
        add_edge("e-pr-3", "p-pr-3", WETH, tok_y, 1_015_000_000_000_000_000, false);
        add_edge("e-pr-4", "p-pr-4", tok_y, tok_x, 1_015_000_000_000_000_000, true);
        add_edge("e-pr-5", "p-pr-5", tok_x, USDC, 1_015_000_000_000_000_000, false);

        let mut token_marks = BTreeMap::new();
        for t in [WETH, USDC, USDT, DAI, tok_x, tok_y] {
            token_marks.insert(t, TokenMarkRate::one());
        }

        let table = UnifiedEnumTable::build(UnifiedTableBuildInput {
            static_topology: None,
            edges,
            base_quotes,
            token_marks,
            base_disabled_edge_ids: BTreeSet::new(),
            standby_edge_ids: BTreeSet::new(),
            public_quote_edge_ids: public_ids,
            weth_address: WETH,
            hop_tokens_per_step: 0,
            allow_protocol_repeats: true,
            initial_hub_tokens: vec![WETH, USDC, USDT, DAI],
        })
        .expect("build zero-loss table");

        let funding_ids = table.funding_token_ids(&[DAI, USDC, USDT, WETH]);
        let ov = table
            .build_frame_overlay(&FrameOverlayInput {
                active_quotes: vec![
                    EdgeQuote::new(
                        "e-s1",
                        U256::from(1_000_000_000_000_000_000u128),
                        U256::from(1_012_000_000_000_000_000u128),
                    ),
                    EdgeQuote::new(
                        "e-rev-2",
                        U256::from(1_000_000_000_000_000_000u128),
                        U256::from(1_012_000_000_000_000_000u128),
                    ),
                    EdgeQuote::new(
                        "e-ret-2h",
                        U256::from(1_000_000_000_000_000_000u128),
                        U256::from(1_012_000_000_000_000_000u128),
                    ),
                    EdgeQuote::new(
                        "e-m2-ut",
                        U256::from(1_000_000_000_000_000_000u128),
                        U256::from(1_012_000_000_000_000_000u128),
                    ),
                    EdgeQuote::new(
                        "e-m2-tu",
                        U256::from(1_000_000_000_000_000_000u128),
                        U256::from(1_012_000_000_000_000_000u128),
                    ),
                    EdgeQuote::new(
                        "e-pr-1",
                        U256::from(1_000_000_000_000_000_000u128),
                        U256::from(1_018_000_000_000_000_000u128),
                    ),
                ],
                ..Default::default()
            })
            .expect("build overlay");

        let expected_cycles: &[(&[&str], Address)] = &[
            (&["e-a", "e-s1", "e-s2"], WETH),
            (&["e-b", "e-s1", "e-s2"], WETH),
            (&["e-rev-1", "e-rev-2", "e-rev-3"], WETH),
            (&["e-a", "e-ret-2h"], WETH),
            (&["e-a", "e-s1", "e-u-dai", "e-dai-weth"], WETH),
            (&["e-m1-wu", "e-m2-ut", "e-m3-tw"], WETH),
            (&["e-m1-wt", "e-m2-tu", "e-m3-uw"], WETH),
            (&["e-pr-1", "e-pr-2", "e-pr-3", "e-pr-4", "e-pr-5"], USDC),
        ];

        for (label, mode_is_blockscan, cap) in [
            ("overlay-capped-112", false, Some(112)),
            ("overlay-uncapped", false, None),
            ("blockscan-capped-112", true, Some(112)),
        ] {
            let mode = if mode_is_blockscan {
                UnifiedEnumMode::BlockScan { signal_pairs: None }
            } else {
                UnifiedEnumMode::OverlayAnchored {
                    overlay: &ov,
                    require_overlay_edge: true,
                    required_role_mask: 1,
                }
            };
            let res = UnifiedEnumKernel::enumerate(
                &table,
                UnifiedEnumQuery {
                    mode,
                    funding_tokens: &funding_ids,
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 5,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 500.0,
                    max_results: cap,
                    threads: 2,
                    memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                    deadline_at_ms: f64::INFINITY,
                    cancel_flag: None,
                    clock: None,
                },
            )
            .expect(label);

            let mut seen_keys = HashSet::new();
            for c in &res.cycles {
                assert!(
                    seen_keys.insert(canonical_cycle_route_key(&c.edge_ids)),
                    "{label}: duplicate cyclic rotation found: {:?}",
                    c.edge_ids
                );
            }

            for &(exp_eids, exp_start_tok) in expected_cycles {
                let exp_vec: Vec<String> = exp_eids.iter().map(|s| (*s).to_string()).collect();
                let exp_key = canonical_cycle_route_key(&exp_vec);
                let matched = res
                    .cycles
                    .iter()
                    .find(|c| canonical_cycle_route_key(&c.edge_ids) == exp_key);
                let cyc = matched.unwrap_or_else(|| {
                    panic!("{label}: distinct cycle {exp_vec:?} was falsely dropped!")
                });
                let start_tok = table.edge_spec(cyc.edge_slots[0]).expect("spec").token_in;
                assert_eq!(
                    start_tok, exp_start_tok,
                    "{label}: cycle {exp_vec:?} expected start {:?}, got {:?} (emitted={:?})",
                    exp_start_tok, start_tok, cyc.edge_ids
                );
            }
        }
    }
}
