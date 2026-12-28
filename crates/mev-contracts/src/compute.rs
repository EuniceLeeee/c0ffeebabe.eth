//! C12.2 Compute Priority Contracts, Stage Finish-First Ordering, Configurable Stream Weights,
//! Dynamic Machine Compute Budget, and Unified Scheduler Metrics Snapshot (`mev-contracts::compute`).
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - Pure data contracts with ZERO strategy-specific branching inside the scheduler core
//! - Exact user-locked 5-tier priority ladder:
//!   `CriticalCutover (0) > HighPriority (1) > BestEffort [PublicMempool & Claim] (2) > BlockScan (3) > BackgroundBulk (4)`
//! - Exact Stage Finish-First ordering inside Tier 1:
//!   `Settlement (5) > R3a (4) > Enum (3) > R2 (2) > R1 (1)`

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::feeds::OpportunitySource;

/// Default weight assigned to any stream not explicitly listed in [`StreamWeightConfig`].
pub const DEFAULT_STREAM_WEIGHT: u32 = 100;

/// Continuous FIFO fast-path execution lane inside a [`ComputePriorityTier`] (`1` = highest lane:
/// R2 + locked 2–3 hop FIFO batches before first ship). Lower numeric value executes first.
pub const EXEC_LANE_FAST_PATH: u8 = 1;

/// Continuous FIFO deep-tail execution lane inside a [`ComputePriorityTier`] (`2` = 4–6 hop deep
/// upgrade tail). Strictly yields to [`EXEC_LANE_FAST_PATH`] in `< 1ms` without cancellation and
/// automatically resumes once fast-path work completes.
pub const EXEC_LANE_DEEP_TAIL: u8 = 2;

/// Default execution lane priority assigned when not explicitly overridden (`EXEC_LANE_FAST_PATH`).
pub const DEFAULT_EXEC_LANE_PRIORITY: u8 = EXEC_LANE_FAST_PATH;

/// Normalizes an execution lane priority so `0` maps to [`DEFAULT_EXEC_LANE_PRIORITY`] (`1`).
#[inline]
pub const fn normalize_exec_lane_priority(lane_priority: u8) -> u8 {
    if lane_priority == 0 {
        DEFAULT_EXEC_LANE_PRIORITY
    } else {
        lane_priority
    }
}

#[inline]
const fn default_exec_lane_priority_serde() -> u8 {
    DEFAULT_EXEC_LANE_PRIORITY
}

/// Environment variable configuring per-stream weights (e.g. `"titan-eu=200,bombora=100"`).
pub const ENV_STREAM_WEIGHTS: &str = "SEARCHER_STREAM_WEIGHTS";

/// Exact user-locked 5-tier compute priority ladder.
///
/// Implements [`Ord`] where a **lower numeric discriminant means higher execution priority**:
/// `CriticalCutover (0) < HighPriority (1) < BestEffort (2) < BlockScan (3) < BackgroundBulk (4)`.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputePriorityTier {
    /// Tier 0: block cutover critical path (L0 pricing / graph build / probe publish).
    CriticalCutover = 0,
    /// Tier 1: private real-time orderflow (`State-Stream`, `MEV-Share`, `SERVO`, `MEV-Blocker`).
    HighPriority = 1,
    /// Tier 2: `PublicMempool` and `Claim` at the EXACT same tier (R-29 shedding when Tier 1 is
    /// active, tracked with separate per-source metrics).
    BestEffort = 2,
    /// Tier 3: strictly after `PublicMempool` & `Claim`; auto-fills idle cores and cancels on new head.
    BlockScan = 3,
    /// Tier 4: `SelfHeal` & cold probe compile on `mev-bulk-*` with bounded yield + minimum progress.
    BackgroundBulk = 4,
}

impl ComputePriorityTier {
    /// All 5 tiers in descending priority order (`Tier 0 ..= Tier 4`).
    pub const ALL: [ComputePriorityTier; 5] = [
        Self::CriticalCutover,
        Self::HighPriority,
        Self::BestEffort,
        Self::BlockScan,
        Self::BackgroundBulk,
    ];

    /// Total number of priority tiers.
    pub const COUNT: usize = 5;

    /// Numeric priority rank (`0` = highest priority, `4` = lowest priority).
    #[inline]
    pub const fn rank(self) -> u8 {
        self as u8
    }

    /// Zero-based array index matching [`Self::ALL`].
    #[inline]
    pub const fn as_index(self) -> usize {
        self as usize
    }

    /// Stable snake_case identifier for telemetry and metrics.
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CriticalCutover => "critical_cutover",
            Self::HighPriority => "high_priority",
            Self::BestEffort => "best_effort",
            Self::BlockScan => "block_scan",
            Self::BackgroundBulk => "background_bulk",
        }
    }

    /// Canonical execution pool kind for this tier.
    #[inline]
    pub const fn default_pool_kind(self) -> ComputePoolKind {
        match self {
            Self::BackgroundBulk => ComputePoolKind::Bulk,
            Self::CriticalCutover | Self::HighPriority | Self::BestEffort | Self::BlockScan => {
                ComputePoolKind::Hot
            }
        }
    }

    /// Returns `true` iff `self` strictly outranks `other`.
    #[inline]
    pub const fn outranks(self, other: Self) -> bool {
        (self as u8) < (other as u8)
    }
}

impl fmt::Display for ComputePriorityTier {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Execution pipeline stage used for **Stage Finish-First** ordering within a tier (no 50/50 split).
///
/// Higher `finish_rank` executes FIRST:
/// `Settlement (5) > R3a (4) > Enum (3) > R2 (2) > R1 (1)`, alongside `Cutover (6)` and
/// `BulkMaintenance (0)`.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputeStage {
    /// Background maintenance (`SelfHeal`, cold probe compile).
    BulkMaintenance = 0,
    /// Stage R1 victim simulation / initial trigger.
    R1 = 1,
    /// Stage R2 dirty-edge / venue probing.
    R2 = 2,
    /// Stage Enum cycle discovery & seat selection.
    Enum = 3,
    /// Stage R3a parametric sizing.
    R3a = 4,
    /// Stage Settlement (`0x16` / final REVM verify / wave packing) — closest to landing profit.
    Settlement = 5,
    /// Block cutover critical-path work (L0 / graph build / probe publish).
    Cutover = 6,
}

impl ComputeStage {
    /// Stage Finish-First rank (higher executes first inside the same priority tier and execution lane).
    #[inline]
    pub const fn finish_rank(self) -> u8 {
        self as u8
    }

    /// Default continuous FIFO execution lane priority for this stage ([`EXEC_LANE_FAST_PATH`]).
    #[inline]
    pub const fn default_exec_lane_priority(self) -> u8 {
        DEFAULT_EXEC_LANE_PRIORITY
    }

    /// Stable snake_case identifier for telemetry and logging.
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BulkMaintenance => "bulk_maintenance",
            Self::R1 => "r1",
            Self::R2 => "r2",
            Self::Enum => "enum",
            Self::R3a => "r3a",
            Self::Settlement => "settlement",
            Self::Cutover => "cutover",
        }
    }
}

impl fmt::Display for ComputeStage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Compute worker pool kind preserving strict MDBX OS thread-name discipline (`StrictPoolOnly`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputePoolKind {
    /// Latency-critical compute workers named `mev-hot-{i}`.
    Hot,
    /// Background maintenance workers named `mev-bulk-{i}`.
    Bulk,
}

impl ComputePoolKind {
    /// Mandatory OS thread-name prefix compatible with `MdbxThreadPolicy::StrictPoolOnly`.
    #[inline]
    pub const fn thread_prefix(self) -> &'static str {
        match self {
            Self::Hot => "mev-hot-",
            Self::Bulk => "mev-bulk-",
        }
    }

    /// Stable snake_case name.
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hot => "hot",
            Self::Bulk => "bulk",
        }
    }
}

impl fmt::Display for ComputePoolKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Configurable per-stream priority weight table used to break ties among jobs in the same
/// `(tier, stage)` without hardcoding any builder or stream names in the scheduler core.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamWeightConfig {
    /// Normalized lowercase stream name -> numeric weight (higher wins same-stage tie-breaks).
    pub weights: BTreeMap<String, u32>,
    /// Fallback weight for streams absent from [`Self::weights`].
    pub default_weight: u32,
}

impl Default for StreamWeightConfig {
    fn default() -> Self {
        let mut weights = BTreeMap::new();
        weights.insert("titan-eu".to_string(), 200);
        weights.insert("bombora".to_string(), 100);
        Self {
            weights,
            default_weight: DEFAULT_STREAM_WEIGHT,
        }
    }
}

impl StreamWeightConfig {
    /// Creates an empty weight table using `default_weight` for every stream.
    pub fn with_default_weight(default_weight: u32) -> Self {
        Self {
            weights: BTreeMap::new(),
            default_weight: default_weight.max(1),
        }
    }

    /// Builds a weight table from explicit `(stream_name, weight)` pairs plus `default_weight`.
    pub fn from_entries<I, S>(entries: I, default_weight: u32) -> Self
    where
        I: IntoIterator<Item = (S, u32)>,
        S: Into<String>,
    {
        let mut cfg = Self::with_default_weight(default_weight);
        for (name, weight) in entries {
            cfg.set_weight(name, weight);
        }
        cfg
    }

    /// Parses an env-style specification such as `"titan-eu=200,bombora=100"`.
    ///
    /// Empty or whitespace-only input returns [`Self::default()`]. Non-empty input replaces the
    /// explicit table with parsed valid entries (`weight >= 1`), preserving `DEFAULT_STREAM_WEIGHT`
    /// as the fallback for unlisted streams.
    pub fn parse_env_spec(raw: &str) -> Self {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Self::default();
        }
        let mut cfg = Self::with_default_weight(DEFAULT_STREAM_WEIGHT);
        for segment in trimmed.split([',', ';']) {
            let segment = segment.trim();
            if segment.is_empty() {
                continue;
            }
            let Some((key, val)) = segment.split_once('=') else {
                continue;
            };
            let key = key.trim().to_ascii_lowercase();
            if key.is_empty() {
                continue;
            }
            if let Ok(weight) = val.trim().parse::<u32>() {
                if weight > 0 {
                    cfg.weights.insert(key, weight);
                }
            }
        }
        cfg
    }

    /// Loads stream weights from [`ENV_STREAM_WEIGHTS`], falling back to [`Self::default()`] when
    /// unset or empty.
    pub fn from_env() -> Self {
        match std::env::var(ENV_STREAM_WEIGHTS) {
            Ok(raw) if !raw.trim().is_empty() => Self::parse_env_spec(&raw),
            _ => Self::default(),
        }
    }

    /// Inserts or updates a stream weight (normalized to trimmed ASCII lowercase).
    pub fn set_weight(&mut self, stream_name: impl Into<String>, weight: u32) {
        let key = stream_name.into().trim().to_ascii_lowercase();
        if !key.is_empty() && weight > 0 {
            self.weights.insert(key, weight);
        }
    }

    /// Returns the configured weight for `stream_name`, falling back to `self.default_weight`.
    pub fn weight_for(&self, stream_name: &str) -> u32 {
        let trimmed = stream_name.trim();
        if trimmed.is_empty() {
            return self.default_weight;
        }
        if let Some(&w) = self.weights.get(trimmed) {
            return w;
        }
        let lower = trimmed.to_ascii_lowercase();
        self.weights
            .get(&lower)
            .copied()
            .unwrap_or(self.default_weight)
    }
}

/// Resolved dynamic machine compute budget shared across `Hot` and `Bulk` pools.
///
/// Computed dynamically from `std::thread::available_parallelism()`, Linux `Cpus_allowed_list`,
/// and the minimum finite CPU quota along the Linux cgroup ancestor chain — zero hardcoded
/// hostnames and zero oversubscription on constrained containers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineComputeBudget {
    pub available_parallelism: usize,
    pub cpus_allowed: Option<usize>,
    pub cgroup_cpu_quota_cores: Option<f64>,
    pub effective_cores: usize,
    pub hot_threads: usize,
    pub bulk_threads: usize,
    pub max_concurrent_tier1_frames: usize,
}

impl MachineComputeBudget {
    /// Recommended Tier 2 (`BestEffort`) maximum concurrent in-flight tasks for this machine.
    #[inline]
    pub const fn max_concurrent_best_effort(&self) -> usize {
        let half = self.hot_threads / 2;
        if half == 0 {
            1
        } else {
            half
        }
    }

    /// Combined worker thread count across `Hot` and `Bulk` pools.
    #[inline]
    pub const fn total_pool_threads(&self) -> usize {
        self.hot_threads + self.bulk_threads
    }
}

/// Descriptive contract for a compute job submitted to the unified scheduler or flat executor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputeJobSpec {
    pub job_id: u64,
    pub label: String,
    pub tier: ComputePriorityTier,
    #[serde(default = "default_exec_lane_priority_serde")]
    pub exec_lane_priority: u8,
    pub stage: ComputeStage,
    pub pool_kind: ComputePoolKind,
    pub source: Option<OpportunitySource>,
    pub stream_name: String,
    pub stream_weight: u32,
    pub block_epoch: u64,
    pub unit_count: usize,
    pub chunk_size: usize,
}

impl ComputeJobSpec {
    /// Constructs a compute job descriptor with defaults matching `tier` on [`EXEC_LANE_FAST_PATH`].
    pub fn new(
        job_id: u64,
        label: impl Into<String>,
        tier: ComputePriorityTier,
        stage: ComputeStage,
        unit_count: usize,
        chunk_size: usize,
    ) -> Self {
        Self {
            job_id,
            label: label.into(),
            tier,
            exec_lane_priority: stage.default_exec_lane_priority(),
            stage,
            pool_kind: tier.default_pool_kind(),
            source: None,
            stream_name: String::new(),
            stream_weight: DEFAULT_STREAM_WEIGHT,
            block_epoch: 0,
            unit_count,
            chunk_size: chunk_size.max(1),
        }
    }

    /// Sets the continuous FIFO execution lane priority (`1` = fast-path, `2` = deep-tail).
    #[inline]
    pub const fn with_exec_lane_priority(mut self, lane_priority: u8) -> Self {
        self.exec_lane_priority = normalize_exec_lane_priority(lane_priority);
        self
    }

    /// Tags this job for the fast-path lane ([`EXEC_LANE_FAST_PATH`]).
    #[inline]
    pub const fn fast_path(self) -> Self {
        self.with_exec_lane_priority(EXEC_LANE_FAST_PATH)
    }

    /// Tags this job for the deep-tail upgrade lane ([`EXEC_LANE_DEEP_TAIL`]).
    #[inline]
    pub const fn deep_tail(self) -> Self {
        self.with_exec_lane_priority(EXEC_LANE_DEEP_TAIL)
    }
}

/// Completed or early-terminated execution outcome for a compute job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputeJobOutcome {
    pub job_id: u64,
    pub tier: ComputePriorityTier,
    pub stage: ComputeStage,
    pub pool_kind: ComputePoolKind,
    pub total_units: usize,
    pub completed_units: usize,
    pub cancelled_before_completion: bool,
    pub deadline_expired: bool,
    pub worker_wait_us: u64,
    pub exec_wall_us: u64,
    pub cancel_waste_us: u64,
    pub tier_yield_count: u64,
}

impl ComputeJobOutcome {
    /// Returns `true` iff every work unit completed without cancellation or deadline expiry.
    #[inline]
    pub const fn is_complete(&self) -> bool {
        self.completed_units >= self.total_units
            && !self.cancelled_before_completion
            && !self.deadline_expired
    }
}

/// Errors returned by [`crate::compute`] executors and the unified compute scheduler.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComputePoolError {
    /// Release-level safety guard: a worker thread inside a flat pool attempted a nested
    /// submit-and-wait on the SAME pool instance.
    NestedSubmissionForbidden,
    /// Target compute pool has shut down and no longer accepts work.
    PoolShutdown,
    /// Admission layer rejected or shed the task under tier policy (e.g. R-29 shedding).
    RejectedByTier(ComputePriorityTier),
    /// Task or job was cancelled before execution completed.
    Cancelled,
}

impl fmt::Display for ComputePoolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NestedSubmissionForbidden => {
                f.write_str("nested submit-and-wait on the same flat compute pool is forbidden")
            }
            Self::PoolShutdown => f.write_str("flat compute pool has shut down"),
            Self::RejectedByTier(tier) => {
                write!(f, "compute task rejected/shed by tier policy ({tier})")
            }
            Self::Cancelled => f.write_str("compute task cancelled"),
        }
    }
}

impl std::error::Error for ComputePoolError {}

/// Per-tier atomic counter snapshot exported inside [`SchedulerMetricsSnapshot`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TierMetricsSnapshot {
    pub admitted: u64,
    pub rejected: u64,
    pub shed: u64,
    pub cancelled: u64,
    pub completed: u64,
    pub in_flight: u64,
}

/// Point-in-time snapshot of all lock-free unified scheduler & flat pool metrics.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerMetricsSnapshot {
    pub tier0_critical_cutover: TierMetricsSnapshot,
    pub tier1_high_priority: TierMetricsSnapshot,
    pub tier2_best_effort: TierMetricsSnapshot,
    pub tier3_block_scan: TierMetricsSnapshot,
    pub tier4_background_bulk: TierMetricsSnapshot,
    /// Separate Tier 2 counters for `PublicMempool`.
    pub public_mempool_admitted: u64,
    pub public_mempool_shed_by_tier1: u64,
    pub public_mempool_rejected_saturated: u64,
    /// Separate Tier 2 counters for `Claim` (same tier as `PublicMempool`, tracked separately).
    pub claim_admitted: u64,
    pub claim_shed_by_tier1: u64,
    pub claim_rejected_saturated: u64,
    /// Separate Tier 3 counters for `BlockScan`.
    pub block_scan_admitted: u64,
    pub block_scan_deferred_for_higher_tier: u64,
    pub block_scan_cancelled_on_new_head: u64,
    /// Causal latency & overhead metrics (microseconds / counts).
    pub admission_wait_us: u64,
    pub max_admission_wait_us: u64,
    pub worker_wait_us: u64,
    pub max_worker_wait_us: u64,
    pub cancel_waste_us: u64,
    pub tier_yield_count: u64,
    pub nested_reject_count: u64,
    pub delayed_retries_scheduled: u64,
    pub delayed_retries_executed: u64,
    pub delayed_retries_cancelled: u64,
    pub bulk_min_progress_grants: u64,
}

impl SchedulerMetricsSnapshot {
    /// Returns the per-tier snapshot for `tier`.
    #[inline]
    pub const fn tier(&self, tier: ComputePriorityTier) -> &TierMetricsSnapshot {
        match tier {
            ComputePriorityTier::CriticalCutover => &self.tier0_critical_cutover,
            ComputePriorityTier::HighPriority => &self.tier1_high_priority,
            ComputePriorityTier::BestEffort => &self.tier2_best_effort,
            ComputePriorityTier::BlockScan => &self.tier3_block_scan,
            ComputePriorityTier::BackgroundBulk => &self.tier4_background_bulk,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c12_2a_compute_contract_tiers_stages_and_stream_weights() {
        // Exact 5-tier Ord: lower numeric value = higher priority
        assert!(ComputePriorityTier::CriticalCutover < ComputePriorityTier::HighPriority);
        assert!(ComputePriorityTier::HighPriority < ComputePriorityTier::BestEffort);
        assert!(ComputePriorityTier::BestEffort < ComputePriorityTier::BlockScan);
        assert!(ComputePriorityTier::BlockScan < ComputePriorityTier::BackgroundBulk);
        assert_eq!(ComputePriorityTier::CriticalCutover.rank(), 0);
        assert_eq!(ComputePriorityTier::HighPriority.rank(), 1);
        assert_eq!(ComputePriorityTier::BestEffort.rank(), 2);
        assert_eq!(ComputePriorityTier::BlockScan.rank(), 3);
        assert_eq!(ComputePriorityTier::BackgroundBulk.rank(), 4);

        // Exact Stage Finish-First ordering
        assert!(ComputeStage::Settlement > ComputeStage::R3a);
        assert!(ComputeStage::R3a > ComputeStage::Enum);
        assert!(ComputeStage::Enum > ComputeStage::R2);
        assert!(ComputeStage::R2 > ComputeStage::R1);
        assert_eq!(ComputeStage::Settlement.finish_rank(), 5);
        assert_eq!(ComputeStage::R3a.finish_rank(), 4);
        assert_eq!(ComputeStage::Enum.finish_rank(), 3);
        assert_eq!(ComputeStage::R2.finish_rank(), 2);
        assert_eq!(ComputeStage::R1.finish_rank(), 1);

        // Default & parsed stream weight table
        let def = StreamWeightConfig::default();
        assert_eq!(def.weight_for("titan-eu"), 200);
        assert_eq!(def.weight_for("TITAN-EU"), 200);
        assert_eq!(def.weight_for("bombora"), 100);
        assert_eq!(def.weight_for("unknown-builder"), 100);

        let parsed = StreamWeightConfig::parse_env_spec("alpha=350, beta = 150 ; invalid, zero=0");
        assert_eq!(parsed.weight_for("alpha"), 350);
        assert_eq!(parsed.weight_for("beta"), 150);
        assert_eq!(parsed.weight_for("zero"), DEFAULT_STREAM_WEIGHT);
        assert_eq!(parsed.weight_for("titan-eu"), DEFAULT_STREAM_WEIGHT);

        // Continuous FIFO execution lane constants & ComputeJobSpec builders
        assert_eq!(EXEC_LANE_FAST_PATH, 1);
        assert_eq!(EXEC_LANE_DEEP_TAIL, 2);
        const { assert!(EXEC_LANE_FAST_PATH < EXEC_LANE_DEEP_TAIL) };
        assert_eq!(normalize_exec_lane_priority(0), EXEC_LANE_FAST_PATH);
        assert_eq!(normalize_exec_lane_priority(2), EXEC_LANE_DEEP_TAIL);
        let fast_spec = ComputeJobSpec::new(
            1,
            "fast",
            ComputePriorityTier::HighPriority,
            ComputeStage::Enum,
            8,
            1,
        )
        .fast_path();
        let deep_spec = fast_spec.clone().deep_tail();
        assert_eq!(fast_spec.exec_lane_priority, EXEC_LANE_FAST_PATH);
        assert_eq!(deep_spec.exec_lane_priority, EXEC_LANE_DEEP_TAIL);
    }
}
