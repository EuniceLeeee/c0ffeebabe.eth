//! Pure-Rust lossless branch-and-bound 2–6 hop cycle enumeration, economic ranking,
//! 28-seat selection, whale grids, and Solidity revert ABI decoding (`mev-graph-enum`).
//!
//! Zero `napi` / Node dependencies and ZERO raw `SystemTime::now()` calls (all time reads
//! route through `mev_contracts::clock::RuntimeClock`).

pub mod closure;
pub mod deadline_grid_abi;
pub mod econ_rules;
pub mod joint_dfs;
pub mod unified;

pub use unified::{
    estimate_cycle_two_sided_capacity_weth, AdmittedOverlayEdge, FrameOverlayInput,
    FrameOverlayLayer, PrefixBounds, PrefixCheckOutcome, UnifiedEdgeSpec, UnifiedEnumCycle,
    UnifiedEnumKernel, UnifiedEnumMode, UnifiedEnumQuery, UnifiedEnumResult, UnifiedEnumTable,
    UnifiedSeatSelectionRequest, UnifiedSeatSelectionResult, UnifiedSeatSelector,
    UnifiedTableBuildInput, UnifiedWorkerState, DEFAULT_UNIFIED_MAX_SEATS,
    DEFAULT_UNIFIED_SCAN_CAP,
};

use std::mem::size_of;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use mev_contracts::clock::{RuntimeClock, SystemClock};
use num_bigint::BigUint;

pub(crate) const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
pub(crate) const CYCLE_BATCH_BYTES: usize = 64 * 1024;
pub(crate) const SCRATCH_ERROR: &str = "blockscan Rust enumeration scratch memory limit exceeded";
pub(crate) const CANCELLED_ERROR: &str = "blockscan Rust parallel enumeration cancelled";

#[derive(Clone, Debug, PartialEq)]
pub struct EnumerationStats {
    pub expanded: f64,
    pub completed_signal_tokens: f64,
    pub deadline_hit: bool,
    pub closed: f64,
    pub half_paths: f64,
    pub joins: f64,
    pub signal_matched: f64,
    pub indexed_join_comparisons: f64,
    pub join_skipped_before_conflicts: f64,
    pub gate_rule: String,
    pub prefix_pruning_enabled: bool,
    pub max_prefix_drawdown_bps: f64,
    pub prefix_pruned_forward: f64,
    pub prefix_pruned_join: f64,
    pub prefix_pruned_total: f64,
    pub traversal: String,
    pub phase: String,
    pub completed_signal_pairs: Option<f64>,
    pub allow_repeated_tokens: Option<bool>,
    pub prefix_pruned_joint: Option<f64>,
    pub joint_states: Option<f64>,
    pub duplicate_states_skipped: Option<f64>,
    pub final_hop_unclosed_pruned: Option<f64>,
    pub hop_tokens_per_step: Option<f64>,
    pub hop_token_forward_quotes: Option<f64>,
    pub hop_token_reverse_quotes: Option<f64>,
    pub hop_signal_pairs_selected: Option<f64>,
}

impl EnumerationStats {
    pub(crate) fn new_joint_fields(
        prefix_pruning_enabled: bool,
        max_prefix_drawdown_bps: f64,
        allow_repeated_tokens: bool,
        hop_tokens_per_step: f64,
    ) -> Self {
        Self {
            expanded: 0.0,
            completed_signal_tokens: 0.0,
            deadline_hit: false,
            closed: 0.0,
            half_paths: 0.0,
            joins: 0.0,
            signal_matched: 0.0,
            indexed_join_comparisons: 0.0,
            join_skipped_before_conflicts: 0.0,
            gate_rule: "signal-rooted-joint-prefix".into(),
            prefix_pruning_enabled,
            max_prefix_drawdown_bps,
            prefix_pruned_forward: 0.0,
            prefix_pruned_join: 0.0,
            prefix_pruned_total: 0.0,
            traversal: "joint-dfs".into(),
            phase: "prepare".into(),
            completed_signal_pairs: Some(0.0),
            allow_repeated_tokens: Some(allow_repeated_tokens),
            prefix_pruned_joint: Some(0.0),
            joint_states: Some(0.0),
            duplicate_states_skipped: Some(0.0),
            final_hop_unclosed_pruned: Some(0.0),
            hop_tokens_per_step: Some(hop_tokens_per_step),
            hop_token_forward_quotes: Some(0.0),
            hop_token_reverse_quotes: Some(0.0),
            hop_signal_pairs_selected: Some(0.0),
        }
    }
}

/// Non-blocking scratch memory quota per enumeration invocation.
pub(crate) struct ScratchBudget {
    used: AtomicUsize,
    limit: usize,
}

pub(crate) struct ScratchLease {
    budget: Arc<ScratchBudget>,
    bytes: usize,
}

impl ScratchBudget {
    #[allow(dead_code)]
    pub(crate) fn new(limit: usize) -> Self {
        Self {
            used: AtomicUsize::new(0),
            limit,
        }
    }

    pub(crate) fn reserve(self: &Arc<Self>, bytes: usize) -> std::result::Result<ScratchLease, String> {
        let mut lease = ScratchLease {
            budget: Arc::clone(self),
            bytes: 0,
        };
        lease.grow(bytes)?;
        Ok(lease)
    }
}

impl ScratchLease {
    pub(crate) fn grow(&mut self, bytes: usize) -> std::result::Result<(), String> {
        self.budget
            .used
            .try_update(Ordering::AcqRel, Ordering::Acquire, |used| {
                used.checked_add(bytes)
                    .filter(|next| *next <= self.budget.limit)
            })
            .map_err(|_| SCRATCH_ERROR.to_string())?;
        self.bytes += bytes;
        Ok(())
    }
}

impl Drop for ScratchLease {
    fn drop(&mut self) {
        self.budget.used.fetch_sub(self.bytes, Ordering::AcqRel);
    }
}

pub(crate) fn integer_bytes(bits: u64) -> usize {
    (bits as usize)
        .div_ceil(64)
        .saturating_add(1)
        .saturating_mul(16)
}

pub(crate) fn route_key_bytes(length: usize) -> usize {
    2 * (size_of::<Vec<usize>>() + length * size_of::<usize>()) + 128
}

/// Delegates to `mev_contracts::clock::SystemClock` so `mev-graph-enum` never calls bare `SystemTime::now()`.
pub(crate) fn now_unix_ms() -> f64 {
    SystemClock.now_unix_ms() as f64
}

/// Reads current time in milliseconds from an injected `RuntimeClock` (ADR-008), falling back to
/// `SystemClock` only when no explicit clock was provided.
#[inline]
pub(crate) fn now_unix_ms_with_clock(clock: Option<&dyn RuntimeClock>) -> f64 {
    match clock {
        Some(c) => c.now_unix_ms() as f64,
        None => SystemClock.now_unix_ms() as f64,
    }
}

pub(crate) fn deadline_expired(deadline_at_ms: f64) -> bool {
    now_unix_ms() >= deadline_at_ms
}

#[inline]
pub(crate) fn deadline_expired_with_clock(
    deadline_at_ms: f64,
    clock: Option<&dyn RuntimeClock>,
) -> bool {
    if !deadline_at_ms.is_finite() {
        return false;
    }
    now_unix_ms_with_clock(clock) >= deadline_at_ms
}

pub(crate) fn above_spread(n: &BigUint, d: &BigUint, threshold: &BigUint) -> bool {
    n * 10_000u32 > d * threshold
}

pub(crate) struct Cycle {
    pub(crate) path: Vec<usize>,
    pub(crate) n: BigUint,
    pub(crate) d: BigUint,
    pub(crate) _memory: ScratchLease,
}

pub(crate) enum WorkerStatus {
    Complete,
    Cancelled,
    Failed(String),
}
