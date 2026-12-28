//! Lock-free atomic metrics for `UnifiedComputeScheduler` (`mev-core::scheduler::metrics`).
//!
//! Exports [`SchedulerMetricsSnapshot`] covering all 5 priority tiers, separate `PublicMempool`
//! vs `Claim` counters (same Tier 2 `BestEffort`), `BlockScan` counters, admission/worker wait,
//! cancel waste, tier yields, nested rejection counts, and delayed retries.

#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicU64, Ordering};

use mev_contracts::{
    ComputePriorityTier, OpportunitySource, SchedulerMetricsSnapshot, TierMetricsSnapshot,
};
use mev_revm::FlatJobSummary;

#[derive(Debug, Default)]
struct TierAtomicCounters {
    admitted: AtomicU64,
    rejected: AtomicU64,
    shed: AtomicU64,
    cancelled: AtomicU64,
    completed: AtomicU64,
    in_flight: AtomicU64,
}

impl TierAtomicCounters {
    fn snapshot(&self) -> TierMetricsSnapshot {
        TierMetricsSnapshot {
            admitted: self.admitted.load(Ordering::Relaxed),
            rejected: self.rejected.load(Ordering::Relaxed),
            shed: self.shed.load(Ordering::Relaxed),
            cancelled: self.cancelled.load(Ordering::Relaxed),
            completed: self.completed.load(Ordering::Relaxed),
            in_flight: self.in_flight.load(Ordering::Relaxed),
        }
    }
}

/// Lock-free atomic metrics store shared across [`super::AdmissionController`] and
/// [`super::UnifiedComputeScheduler`].
#[derive(Debug, Default)]
pub struct UnifiedSchedulerMetrics {
    tiers: [TierAtomicCounters; ComputePriorityTier::COUNT],
    // Separate Tier 2 source counters (`PublicMempool` vs `Claim`)
    public_mempool_admitted: AtomicU64,
    public_mempool_shed_by_tier1: AtomicU64,
    public_mempool_rejected_saturated: AtomicU64,
    claim_admitted: AtomicU64,
    claim_shed_by_tier1: AtomicU64,
    claim_rejected_saturated: AtomicU64,
    // Separate Tier 3 `BlockScan` counters
    block_scan_admitted: AtomicU64,
    block_scan_deferred_for_higher_tier: AtomicU64,
    block_scan_cancelled_on_new_head: AtomicU64,
    // Causal latency / overhead counters
    admission_wait_us: AtomicU64,
    max_admission_wait_us: AtomicU64,
    worker_wait_us: AtomicU64,
    max_worker_wait_us: AtomicU64,
    cancel_waste_us: AtomicU64,
    tier_yield_count: AtomicU64,
    nested_reject_count: AtomicU64,
    delayed_retries_scheduled: AtomicU64,
    delayed_retries_executed: AtomicU64,
    delayed_retries_cancelled: AtomicU64,
    bulk_min_progress_grants: AtomicU64,
}

impl UnifiedSchedulerMetrics {
    pub fn new() -> Self {
        Self::default()
    }

    #[inline]
    fn tier_counters(&self, tier: ComputePriorityTier) -> &TierAtomicCounters {
        &self.tiers[tier.as_index()]
    }

    #[inline]
    pub fn record_admitted(&self, tier: ComputePriorityTier, source: Option<OpportunitySource>) {
        let tc = self.tier_counters(tier);
        tc.admitted.fetch_add(1, Ordering::Relaxed);
        tc.in_flight.fetch_add(1, Ordering::Relaxed);
        match source {
            Some(OpportunitySource::PublicMempool) => {
                self.public_mempool_admitted.fetch_add(1, Ordering::Relaxed);
            }
            Some(OpportunitySource::Claim) => {
                self.claim_admitted.fetch_add(1, Ordering::Relaxed);
            }
            Some(OpportunitySource::BlockScan) => {
                self.block_scan_admitted.fetch_add(1, Ordering::Relaxed);
            }
            _ => {}
        }
    }

    #[inline]
    pub fn record_lease_released(&self, tier: ComputePriorityTier) {
        let tc = self.tier_counters(tier);
        let mut cur = tc.in_flight.load(Ordering::Relaxed);
        while cur > 0 {
            match tc.in_flight.compare_exchange_weak(
                cur,
                cur - 1,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(next) => cur = next,
            }
        }
        tc.completed.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn record_shed_by_tier1(
        &self,
        tier: ComputePriorityTier,
        source: Option<OpportunitySource>,
    ) {
        let tc = self.tier_counters(tier);
        tc.shed.fetch_add(1, Ordering::Relaxed);
        tc.rejected.fetch_add(1, Ordering::Relaxed);
        match source {
            Some(OpportunitySource::PublicMempool) => {
                self.public_mempool_shed_by_tier1
                    .fetch_add(1, Ordering::Relaxed);
            }
            Some(OpportunitySource::Claim) => {
                self.claim_shed_by_tier1.fetch_add(1, Ordering::Relaxed);
            }
            _ => {}
        }
    }

    #[inline]
    pub fn record_rejected_saturated(
        &self,
        tier: ComputePriorityTier,
        source: Option<OpportunitySource>,
    ) {
        let tc = self.tier_counters(tier);
        tc.rejected.fetch_add(1, Ordering::Relaxed);
        match source {
            Some(OpportunitySource::PublicMempool) => {
                self.public_mempool_rejected_saturated
                    .fetch_add(1, Ordering::Relaxed);
            }
            Some(OpportunitySource::Claim) => {
                self.claim_rejected_saturated.fetch_add(1, Ordering::Relaxed);
            }
            _ => {}
        }
    }

    #[inline]
    pub fn record_block_scan_deferred(&self) {
        self.block_scan_deferred_for_higher_tier
            .fetch_add(1, Ordering::Relaxed);
        self.tier_yield_count.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn record_cancelled(
        &self,
        tier: ComputePriorityTier,
        source: Option<OpportunitySource>,
    ) {
        self.tier_counters(tier)
            .cancelled
            .fetch_add(1, Ordering::Relaxed);
        if source == Some(OpportunitySource::BlockScan) {
            self.block_scan_cancelled_on_new_head
                .fetch_add(1, Ordering::Relaxed);
        }
    }

    #[inline]
    pub fn record_admission_wait_us(&self, us: u64) {
        if us > 0 {
            self.admission_wait_us.fetch_add(us, Ordering::Relaxed);
            self.max_admission_wait_us.fetch_max(us, Ordering::Relaxed);
        }
    }

    #[inline]
    pub fn record_worker_wait_us(&self, us: u64) {
        if us > 0 {
            self.worker_wait_us.fetch_add(us, Ordering::Relaxed);
            self.max_worker_wait_us.fetch_max(us, Ordering::Relaxed);
        }
    }

    #[inline]
    pub fn record_cancel_waste_us(&self, us: u64) {
        if us > 0 {
            self.cancel_waste_us.fetch_add(us, Ordering::Relaxed);
        }
    }

    #[inline]
    pub fn record_tier_yields(&self, count: u64) {
        if count > 0 {
            self.tier_yield_count.fetch_add(count, Ordering::Relaxed);
        }
    }

    #[inline]
    pub fn record_nested_reject(&self) {
        self.nested_reject_count.fetch_add(1, Ordering::Relaxed);
    }

    #[inline]
    pub fn record_job_summary(&self, tier: ComputePriorityTier, summary: &FlatJobSummary) {
        self.record_worker_wait_us(summary.worker_wait_us);
        self.record_cancel_waste_us(summary.cancel_waste_us);
        if summary.cancelled {
            self.tier_counters(tier)
                .cancelled
                .fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Exports an immutable snapshot combining scheduler admission metrics with live executor
    /// pool & retry queue counters.
    pub fn snapshot_with_executor_totals(
        &self,
        pool_tier_yields: u64,
        pool_nested_rejects: u64,
        pool_bulk_min_progress_grants: u64,
        retry_scheduled: u64,
        retry_executed: u64,
        retry_cancelled: u64,
    ) -> SchedulerMetricsSnapshot {
        SchedulerMetricsSnapshot {
            tier0_critical_cutover: self.tiers[ComputePriorityTier::CriticalCutover.as_index()]
                .snapshot(),
            tier1_high_priority: self.tiers[ComputePriorityTier::HighPriority.as_index()]
                .snapshot(),
            tier2_best_effort: self.tiers[ComputePriorityTier::BestEffort.as_index()].snapshot(),
            tier3_block_scan: self.tiers[ComputePriorityTier::BlockScan.as_index()].snapshot(),
            tier4_background_bulk: self.tiers[ComputePriorityTier::BackgroundBulk.as_index()]
                .snapshot(),
            public_mempool_admitted: self.public_mempool_admitted.load(Ordering::Relaxed),
            public_mempool_shed_by_tier1: self.public_mempool_shed_by_tier1.load(Ordering::Relaxed),
            public_mempool_rejected_saturated: self
                .public_mempool_rejected_saturated
                .load(Ordering::Relaxed),
            claim_admitted: self.claim_admitted.load(Ordering::Relaxed),
            claim_shed_by_tier1: self.claim_shed_by_tier1.load(Ordering::Relaxed),
            claim_rejected_saturated: self.claim_rejected_saturated.load(Ordering::Relaxed),
            block_scan_admitted: self.block_scan_admitted.load(Ordering::Relaxed),
            block_scan_deferred_for_higher_tier: self
                .block_scan_deferred_for_higher_tier
                .load(Ordering::Relaxed),
            block_scan_cancelled_on_new_head: self
                .block_scan_cancelled_on_new_head
                .load(Ordering::Relaxed),
            admission_wait_us: self.admission_wait_us.load(Ordering::Relaxed),
            max_admission_wait_us: self.max_admission_wait_us.load(Ordering::Relaxed),
            worker_wait_us: self.worker_wait_us.load(Ordering::Relaxed),
            max_worker_wait_us: self.max_worker_wait_us.load(Ordering::Relaxed),
            cancel_waste_us: self.cancel_waste_us.load(Ordering::Relaxed),
            tier_yield_count: self
                .tier_yield_count
                .load(Ordering::Relaxed)
                .saturating_add(pool_tier_yields),
            nested_reject_count: self
                .nested_reject_count
                .load(Ordering::Relaxed)
                .saturating_add(pool_nested_rejects),
            delayed_retries_scheduled: self
                .delayed_retries_scheduled
                .load(Ordering::Relaxed)
                .saturating_add(retry_scheduled),
            delayed_retries_executed: self
                .delayed_retries_executed
                .load(Ordering::Relaxed)
                .saturating_add(retry_executed),
            delayed_retries_cancelled: self
                .delayed_retries_cancelled
                .load(Ordering::Relaxed)
                .saturating_add(retry_cancelled),
            bulk_min_progress_grants: self
                .bulk_min_progress_grants
                .load(Ordering::Relaxed)
                .saturating_add(pool_bulk_min_progress_grants),
        }
    }

    /// Exports an immutable snapshot of scheduler-owned counters alone.
    pub fn snapshot(&self) -> SchedulerMetricsSnapshot {
        self.snapshot_with_executor_totals(0, 0, 0, 0, 0, 0)
    }
}
