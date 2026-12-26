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
    enumerate_with_frozen_closure_slices_with_clock_and_mode, BlockScanSeedInput,
    OrderedPairSearchParams,
};
use crate::econ_rules::EnumeratedCycleCandidate;
use crate::joint_dfs::CompactJointOverlaySlices;
use crate::{deadline_expired_with_clock, EnumerationStats};

use super::seeds::{
    OverlayAnchorSeedPlan, SeedDecisionOutcome, UnifiedSeedPlan, UnifiedSeedPlanner,
};
use super::table::{FrameOverlayLayer, UnifiedEnumTable};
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
        };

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
                enumerate_with_frozen_closure_slices_with_clock_and_mode(
                    &guard,
                    &closure,
                    slices,
                    query.clock,
                    false,
                    &mut push_cycle,
                )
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
