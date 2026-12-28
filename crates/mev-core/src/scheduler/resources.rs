//! Table-driven compute resource budgets, stream priority weights, and 5-tier admission policy
//! configuration (`mev-core::scheduler::resources`).
//!
//! Hard invariant: ZERO hardcoded strategy logic or builder names inside scheduler core. All
//! source-to-tier mappings and per-stream weights live strictly in declarative config tables.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;

use mev_contracts::{
    ComputePriorityTier, MachineComputeBudget, OpportunitySource, StreamWeightConfig,
};
use mev_revm::{compute_shared_hot_bulk_budget, resolve_machine_compute_budget, BulkYieldPolicy};
use serde::{Deserialize, Serialize};

/// Complete set of schedulable task classes covering all 7 opportunity origins plus system cutover
/// and background maintenance work.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SchedulerTaskKind {
    Cutover,
    StateStream,
    MevShare,
    Servo,
    MevBlocker,
    PublicMempool,
    Claim,
    BlockScan,
    SelfHeal,
    ColdCompile,
}

impl SchedulerTaskKind {
    /// Returns the corresponding [`OpportunitySource`] if this task originated from an opportunity
    /// stream or block scan.
    #[inline]
    pub const fn opportunity_source(self) -> Option<OpportunitySource> {
        match self {
            Self::StateStream => Some(OpportunitySource::StateStream),
            Self::MevShare => Some(OpportunitySource::MevShare),
            Self::Servo => Some(OpportunitySource::Servo),
            Self::MevBlocker => Some(OpportunitySource::MevBlocker),
            Self::PublicMempool => Some(OpportunitySource::PublicMempool),
            Self::Claim => Some(OpportunitySource::Claim),
            Self::BlockScan => Some(OpportunitySource::BlockScan),
            Self::Cutover | Self::SelfHeal | Self::ColdCompile => None,
        }
    }
}

impl From<OpportunitySource> for SchedulerTaskKind {
    #[inline]
    fn from(source: OpportunitySource) -> Self {
        match source {
            OpportunitySource::BlockScan => Self::BlockScan,
            OpportunitySource::StateStream => Self::StateStream,
            OpportunitySource::PublicMempool => Self::PublicMempool,
            OpportunitySource::MevBlocker => Self::MevBlocker,
            OpportunitySource::Servo => Self::Servo,
            OpportunitySource::MevShare => Self::MevShare,
            OpportunitySource::Claim => Self::Claim,
        }
    }
}

/// Purely table-driven admission policy mapping [`SchedulerTaskKind`] / [`OpportunitySource`] onto
/// the 5-tier [`ComputePriorityTier`] ladder and defining per-tier concurrency limits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdmissionPolicyConfig {
    /// Explicit declarative lookup table (`SchedulerTaskKind -> ComputePriorityTier`).
    pub task_tier_table: BTreeMap<SchedulerTaskKind, ComputePriorityTier>,
    /// Core-adaptive Tier 1 concurrent frame budget (1–2 on 4 cores, scales smoothly on 7950X).
    pub max_concurrent_tier1_frames: usize,
    /// Bounded Tier 2 (`BestEffort`: `PublicMempool` & `Claim`) concurrent in-flight slots.
    pub max_concurrent_best_effort: usize,
    /// Bounded Tier 3 (`BlockScan`) concurrent in-flight slots (fills idle cores when Tier 0/1/2 idle).
    pub max_concurrent_block_scan: usize,
    /// Bounded Tier 4 (`BackgroundBulk`: `SelfHeal` & `ColdCompile`) concurrent in-flight slots.
    pub max_concurrent_bulk: usize,
    /// R-29 shedding: immediately shed Tier 2 (`PublicMempool` & `Claim`) when Tier 0 or Tier 1 is active.
    pub shed_best_effort_when_tier1_active: bool,
    /// Defer Tier 3 (`BlockScan`) strictly behind Tier 0, Tier 1, and Tier 2 (`PublicMempool` & `Claim`).
    pub defer_block_scan_when_higher_tier_active: bool,
    /// Maximum blocking wait before Tier 1 admission gives up when no explicit deadline is set.
    pub tier1_admission_wait_timeout_ms: u64,
    /// Maximum blocking wait before Tier 3 `BlockScan` admission checks/yields when no deadline is set.
    pub block_scan_wait_timeout_ms: u64,
    /// Bounded yield + minimum progress policy for `BackgroundBulk` on `mev-bulk-*`.
    pub bulk_yield_policy: BulkYieldPolicy,
}

impl AdmissionPolicyConfig {
    /// Builds the canonical user-locked 5-tier task mapping table:
    /// - `Cutover` -> Tier 0 (`CriticalCutover`)
    /// - `StateStream`, `MevShare`, `Servo`, `MevBlocker` -> Tier 1 (`HighPriority`)
    /// - `PublicMempool`, `Claim` -> Tier 2 (`BestEffort`, EXACT same tier)
    /// - `BlockScan` -> Tier 3 (`BlockScan`, strictly after `PublicMempool` & `Claim`)
    /// - `SelfHeal`, `ColdCompile` -> Tier 4 (`BackgroundBulk`)
    pub fn default_task_tier_table() -> BTreeMap<SchedulerTaskKind, ComputePriorityTier> {
        BTreeMap::from([
            (SchedulerTaskKind::Cutover, ComputePriorityTier::CriticalCutover),
            (SchedulerTaskKind::StateStream, ComputePriorityTier::HighPriority),
            (SchedulerTaskKind::MevShare, ComputePriorityTier::HighPriority),
            (SchedulerTaskKind::Servo, ComputePriorityTier::HighPriority),
            (SchedulerTaskKind::MevBlocker, ComputePriorityTier::HighPriority),
            (SchedulerTaskKind::PublicMempool, ComputePriorityTier::BestEffort),
            (SchedulerTaskKind::Claim, ComputePriorityTier::BestEffort),
            (SchedulerTaskKind::BlockScan, ComputePriorityTier::BlockScan),
            (SchedulerTaskKind::SelfHeal, ComputePriorityTier::BackgroundBulk),
            (SchedulerTaskKind::ColdCompile, ComputePriorityTier::BackgroundBulk),
        ])
    }

    /// Derives a machine-adaptive admission policy directly from [`MachineComputeBudget`].
    pub fn for_budget(budget: &MachineComputeBudget) -> Self {
        Self {
            task_tier_table: Self::default_task_tier_table(),
            max_concurrent_tier1_frames: budget.max_concurrent_tier1_frames.max(1),
            max_concurrent_best_effort: budget.max_concurrent_best_effort().max(1),
            max_concurrent_block_scan: 1,
            max_concurrent_bulk: budget.bulk_threads.max(1),
            shed_best_effort_when_tier1_active: true,
            defer_block_scan_when_higher_tier_active: true,
            tier1_admission_wait_timeout_ms: 250,
            block_scan_wait_timeout_ms: 250,
            bulk_yield_policy: BulkYieldPolicy::default(),
        }
    }

    /// Table-driven tier lookup for any [`SchedulerTaskKind`].
    #[inline]
    pub fn tier_for_task(&self, kind: SchedulerTaskKind) -> ComputePriorityTier {
        self.task_tier_table
            .get(&kind)
            .copied()
            .unwrap_or(ComputePriorityTier::BestEffort)
    }

    /// Table-driven tier lookup for any [`OpportunitySource`].
    #[inline]
    pub fn tier_for_opportunity(&self, source: OpportunitySource) -> ComputePriorityTier {
        self.tier_for_task(source.into())
    }
}

/// Complete compute scheduler resource configuration combining hardware budget, stream weights,
/// and table-driven 5-tier admission policy.
#[derive(Debug, Clone, PartialEq)]
pub struct SchedulerResourceConfig {
    pub budget: MachineComputeBudget,
    pub stream_weights: StreamWeightConfig,
    pub admission: AdmissionPolicyConfig,
}

impl SchedulerResourceConfig {
    /// Resolves live system cgroup/CPU budget + `SEARCHER_STREAM_WEIGHTS` + adaptive admission limits.
    pub fn from_system_env() -> Self {
        let budget = resolve_machine_compute_budget();
        let stream_weights = StreamWeightConfig::from_env();
        let admission = AdmissionPolicyConfig::for_budget(&budget);
        Self {
            budget,
            stream_weights,
            admission,
        }
    }

    /// Builds a resource config for an explicit [`MachineComputeBudget`] (ideal for deterministic tests).
    pub fn with_budget(budget: MachineComputeBudget) -> Self {
        let admission = AdmissionPolicyConfig::for_budget(&budget);
        Self {
            budget,
            stream_weights: StreamWeightConfig::default(),
            admission,
        }
    }

    /// Builds a resource config for an explicit core count and optional thread overrides.
    pub fn for_effective_cores(
        effective_cores: usize,
        hot_override: Option<usize>,
        bulk_override: Option<usize>,
    ) -> Self {
        let budget = compute_shared_hot_bulk_budget(effective_cores, hot_override, bulk_override);
        Self::with_budget(budget)
    }
}
