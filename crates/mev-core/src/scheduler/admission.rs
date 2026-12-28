//! Single `AdmissionLease` RAII Guard & 5-Tier Table-Driven Admission Controller
//! (`mev-core::scheduler::admission`).
//!
//! Enforces:
//! - Single lease acquired ONCE per opportunity task (releases atomically on `Drop`).
//! - Tier 0 (`CriticalCutover`): always admitted immediately.
//! - Tier 1 (`HighPriority`): core-adaptive concurrency with **Stage Finish-First** + configurable
//!   `stream_weight` priority ordering (NO 50/50 split, ZERO hardcoded stream names).
//! - Tier 2 (`BestEffort`): `PublicMempool` and `Claim` share the exact same tier with R-29
//!   shedding when Tier 0/1 is active and separate per-source counters.
//! - Tier 3 (`BlockScan`): strictly behind Tier 0, Tier 1, and Tier 2 (`PublicMempool` & `Claim`),
//!   auto-fills idle cores immediately, cancels on new head.
//! - Tier 4 (`BackgroundBulk`): runs on dedicated `mev-bulk-*` without blocking hot admission.

#![forbid(unsafe_code)]

use std::cmp::Ordering as CmpOrdering;
use std::collections::BinaryHeap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use mev_contracts::{
    ComputePoolError, ComputePriorityTier, ComputeStage, OpportunitySource, StreamWeightConfig,
};
use mev_revm::{FlatJobSpec, HotActivityGuard, HotActivityTracker};

use crate::scheduler::cancellation::CancellationScope;
use crate::scheduler::metrics::UnifiedSchedulerMetrics;
use crate::scheduler::resources::{AdmissionPolicyConfig, SchedulerTaskKind};

/// Admission request submitted ONCE at opportunity / task entry to obtain an [`AdmissionLease`].
#[derive(Debug, Clone)]
pub struct AdmissionRequest {
    pub task_kind: SchedulerTaskKind,
    pub stage: ComputeStage,
    pub stream_name: String,
    pub scope: CancellationScope,
}

impl AdmissionRequest {
    /// Constructs an admission request for any [`OpportunitySource`] (`StateStream`, `MevShare`,
    /// `Servo`, `MevBlocker`, `PublicMempool`, `Claim`, `BlockScan`).
    pub fn for_opportunity(
        source: OpportunitySource,
        stream_name: impl Into<String>,
        stage: ComputeStage,
        scope: CancellationScope,
    ) -> Self {
        Self {
            task_kind: source.into(),
            stage,
            stream_name: stream_name.into(),
            scope,
        }
    }

    /// Constructs a Tier 0 `CriticalCutover` admission request.
    pub fn cutover(scope: CancellationScope) -> Self {
        Self {
            task_kind: SchedulerTaskKind::Cutover,
            stage: ComputeStage::Cutover,
            stream_name: "cutover".to_string(),
            scope,
        }
    }

    /// Constructs a Tier 4 `SelfHeal` admission request.
    pub fn self_heal(scope: CancellationScope) -> Self {
        Self {
            task_kind: SchedulerTaskKind::SelfHeal,
            stage: ComputeStage::BulkMaintenance,
            stream_name: "self-heal".to_string(),
            scope,
        }
    }

    /// Constructs a Tier 4 `ColdCompile` admission request.
    pub fn cold_compile(scope: CancellationScope) -> Self {
        Self {
            task_kind: SchedulerTaskKind::ColdCompile,
            stage: ComputeStage::BulkMaintenance,
            stream_name: "cold-compile".to_string(),
            scope,
        }
    }
}

/// Priority key for Tier 1 admission waiters:
/// `(stage_finish_rank DESC, stream_weight DESC, waiter_seq ASC)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Tier1WaiterKey {
    stage_finish_rank: u8,
    stream_weight: u32,
    waiter_seq: u64,
}

impl Ord for Tier1WaiterKey {
    fn cmp(&self, other: &Self) -> CmpOrdering {
        self.stage_finish_rank
            .cmp(&other.stage_finish_rank)
            .then_with(|| self.stream_weight.cmp(&other.stream_weight))
            .then_with(|| other.waiter_seq.cmp(&self.waiter_seq))
    }
}

impl PartialOrd for Tier1WaiterKey {
    fn partial_cmp(&self, other: &Self) -> Option<CmpOrdering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Default)]
struct AdmissionState {
    active_by_tier: [usize; ComputePriorityTier::COUNT],
    tier1_waiters: BinaryHeap<Tier1WaiterKey>,
    cancelled_tier1_waiters: Vec<u64>,
}

impl AdmissionState {
    #[inline]
    fn active(&self, tier: ComputePriorityTier) -> usize {
        self.active_by_tier[tier.as_index()]
    }

    #[inline]
    fn active_mut(&mut self, tier: ComputePriorityTier) -> &mut usize {
        &mut self.active_by_tier[tier.as_index()]
    }

    #[inline]
    fn is_tier0_or_tier1_active(&self) -> bool {
        self.active(ComputePriorityTier::CriticalCutover) > 0
            || self.active(ComputePriorityTier::HighPriority) > 0
    }

    #[inline]
    fn is_tier0_1_or_2_active(&self) -> bool {
        self.is_tier0_or_tier1_active() || self.active(ComputePriorityTier::BestEffort) > 0
    }

    fn prune_cancelled_tier1_waiters(&mut self) {
        while let Some(top) = self.tier1_waiters.peek() {
            if let Some(pos) = self
                .cancelled_tier1_waiters
                .iter()
                .position(|&id| id == top.waiter_seq)
            {
                self.cancelled_tier1_waiters.swap_remove(pos);
                self.tier1_waiters.pop();
            } else {
                break;
            }
        }
    }
}

/// Process or scheduler-scoped 5-tier admission controller issuing single-use RAII
/// [`AdmissionLease`] guards.
pub struct AdmissionController {
    policy: AdmissionPolicyConfig,
    stream_weights: StreamWeightConfig,
    metrics: Arc<UnifiedSchedulerMetrics>,
    hot_tracker: Arc<HotActivityTracker>,
    state_lock: Mutex<AdmissionState>,
    state_cv: Condvar,
    next_lease_id: AtomicU64,
    next_waiter_seq: AtomicU64,
}

impl AdmissionController {
    pub fn new(
        policy: AdmissionPolicyConfig,
        stream_weights: StreamWeightConfig,
        metrics: Arc<UnifiedSchedulerMetrics>,
        hot_tracker: Arc<HotActivityTracker>,
    ) -> Arc<Self> {
        Arc::new(Self {
            policy,
            stream_weights,
            metrics,
            hot_tracker,
            state_lock: Mutex::new(AdmissionState::default()),
            state_cv: Condvar::new(),
            next_lease_id: AtomicU64::new(1),
            next_waiter_seq: AtomicU64::new(1),
        })
    }

    #[inline]
    pub fn policy(&self) -> &AdmissionPolicyConfig {
        &self.policy
    }

    #[inline]
    pub fn stream_weights(&self) -> &StreamWeightConfig {
        &self.stream_weights
    }

    /// Returns the currently active lease count for `tier`.
    pub fn active_count(&self, tier: ComputePriorityTier) -> usize {
        self.state_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active(tier)
    }

    /// Returns the number of Tier 1 tasks currently waiting in the priority admission queue.
    pub fn tier1_waiter_count(&self) -> usize {
        let mut st = self.state_lock.lock().unwrap_or_else(|e| e.into_inner());
        st.prune_cancelled_tier1_waiters();
        st.tier1_waiters.len()
    }

    /// Non-blocking admission attempt. Returns `Ok(AdmissionLease)` if immediately admissible, or
    /// `Err(ComputePoolError::RejectedByTier(tier))` / `Err(ComputePoolError::Cancelled)`.
    pub fn try_acquire(
        self: &Arc<Self>,
        req: AdmissionRequest,
    ) -> Result<AdmissionLease, ComputePoolError> {
        self.acquire_internal(req, false)
    }

    /// Blocking priority-aware admission attempt:
    /// - Tier 0 (`CriticalCutover`): immediate admission.
    /// - Tier 1 (`HighPriority`): if saturated, queues in strict `(stage_finish_rank DESC,
    ///   stream_weight DESC, seq ASC)` order until a slot frees or cancelled/timed out.
    /// - Tier 2 (`BestEffort`: `PublicMempool` & `Claim`): enforces immediate R-29 shedding when
    ///   Tier 0/1 is active (never queues behind high-priority bursts!).
    /// - Tier 3 (`BlockScan`): waits cleanly while Tier 0/1/2 are active (cancelling immediately
    ///   on new head), then auto-fills idle cores the moment Tier 0/1/2 go idle!
    /// - Tier 4 (`BackgroundBulk`): waits for a bulk slot on `mev-bulk-*` without blocking hot tiers.
    pub fn acquire_blocking(
        self: &Arc<Self>,
        req: AdmissionRequest,
    ) -> Result<AdmissionLease, ComputePoolError> {
        self.acquire_internal(req, true)
    }

    fn acquire_internal(
        self: &Arc<Self>,
        req: AdmissionRequest,
        allow_wait: bool,
    ) -> Result<AdmissionLease, ComputePoolError> {
        let tier = self.policy.tier_for_task(req.task_kind);
        let source = req.task_kind.opportunity_source();
        let stream_weight = self.stream_weights.weight_for(&req.stream_name);

        if req.scope.is_cancelled() {
            self.metrics.record_cancelled(tier, source);
            return Err(ComputePoolError::Cancelled);
        }

        let wait_start = Instant::now();
        let poll_slice = Duration::from_millis(2);

        match tier {
            ComputePriorityTier::CriticalCutover => {
                let mut st = self.state_lock.lock().unwrap_or_else(|e| e.into_inner());
                *st.active_mut(tier) += 1;
                drop(st);
                Ok(self.build_lease(tier, req, source, stream_weight, 0, true))
            }

            ComputePriorityTier::HighPriority => {
                let mut st = self.state_lock.lock().unwrap_or_else(|e| e.into_inner());
                st.prune_cancelled_tier1_waiters();
                if st.active(tier) < self.policy.max_concurrent_tier1_frames
                    && st.tier1_waiters.is_empty()
                {
                    *st.active_mut(tier) += 1;
                    drop(st);
                    return Ok(self.build_lease(tier, req, source, stream_weight, 0, true));
                }
                if !allow_wait {
                    drop(st);
                    self.metrics.record_rejected_saturated(tier, source);
                    return Err(ComputePoolError::RejectedByTier(tier));
                }

                let waiter_seq = self.next_waiter_seq.fetch_add(1, Ordering::Relaxed);
                let my_key = Tier1WaiterKey {
                    stage_finish_rank: req.stage.finish_rank(),
                    stream_weight,
                    waiter_seq,
                };
                st.tier1_waiters.push(my_key);
                let deadline = req.scope.deadline.unwrap_or_else(|| {
                    wait_start + Duration::from_millis(self.policy.tier1_admission_wait_timeout_ms)
                });

                loop {
                    st.prune_cancelled_tier1_waiters();
                    if req.scope.is_cancelled() {
                        st.cancelled_tier1_waiters.push(waiter_seq);
                        st.prune_cancelled_tier1_waiters();
                        self.state_cv.notify_all();
                        drop(st);
                        self.metrics.record_cancelled(tier, source);
                        return Err(ComputePoolError::Cancelled);
                    }
                    let is_front = st.tier1_waiters.peek().copied() == Some(my_key);
                    if is_front && st.active(tier) < self.policy.max_concurrent_tier1_frames {
                        st.tier1_waiters.pop();
                        *st.active_mut(tier) += 1;
                        self.state_cv.notify_all();
                        drop(st);
                        let wait_us =
                            u64::try_from(wait_start.elapsed().as_micros()).unwrap_or(u64::MAX);
                        return Ok(self.build_lease(
                            tier,
                            req,
                            source,
                            stream_weight,
                            wait_us,
                            true,
                        ));
                    }
                    let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                        st.cancelled_tier1_waiters.push(waiter_seq);
                        st.prune_cancelled_tier1_waiters();
                        self.state_cv.notify_all();
                        drop(st);
                        self.metrics.record_rejected_saturated(tier, source);
                        return Err(ComputePoolError::RejectedByTier(tier));
                    };
                    if rem.is_zero() {
                        st.cancelled_tier1_waiters.push(waiter_seq);
                        st.prune_cancelled_tier1_waiters();
                        self.state_cv.notify_all();
                        drop(st);
                        self.metrics.record_rejected_saturated(tier, source);
                        return Err(ComputePoolError::RejectedByTier(tier));
                    }
                    let (next_st, _) = self
                        .state_cv
                        .wait_timeout(st, rem.min(poll_slice))
                        .unwrap_or_else(|e| e.into_inner());
                    st = next_st;
                }
            }

            ComputePriorityTier::BestEffort => {
                // R-29 shedding applies identically to BOTH `PublicMempool` AND `Claim` (same tier),
                // recording separate per-source metrics!
                let mut st = self.state_lock.lock().unwrap_or_else(|e| e.into_inner());
                if self.policy.shed_best_effort_when_tier1_active && st.is_tier0_or_tier1_active() {
                    drop(st);
                    self.metrics.record_shed_by_tier1(tier, source);
                    return Err(ComputePoolError::RejectedByTier(tier));
                }
                if st.active(tier) >= self.policy.max_concurrent_best_effort {
                    drop(st);
                    self.metrics.record_rejected_saturated(tier, source);
                    return Err(ComputePoolError::RejectedByTier(tier));
                }
                *st.active_mut(tier) += 1;
                drop(st);
                Ok(self.build_lease(tier, req, source, stream_weight, 0, false))
            }

            ComputePriorityTier::BlockScan => {
                let mut st = self.state_lock.lock().unwrap_or_else(|e| e.into_inner());
                let deadline = req.scope.deadline.unwrap_or_else(|| {
                    wait_start + Duration::from_millis(self.policy.block_scan_wait_timeout_ms)
                });
                let mut recorded_defer = false;

                loop {
                    if req.scope.is_cancelled() {
                        drop(st);
                        self.metrics.record_cancelled(tier, source);
                        return Err(ComputePoolError::Cancelled);
                    }
                    let blocked_by_higher = self.policy.defer_block_scan_when_higher_tier_active
                        && st.is_tier0_1_or_2_active();
                    let saturated = st.active(tier) >= self.policy.max_concurrent_block_scan;

                    if !blocked_by_higher && !saturated {
                        *st.active_mut(tier) += 1;
                        drop(st);
                        let wait_us =
                            u64::try_from(wait_start.elapsed().as_micros()).unwrap_or(u64::MAX);
                        return Ok(self.build_lease(
                            tier,
                            req,
                            source,
                            stream_weight,
                            wait_us,
                            false,
                        ));
                    }

                    if blocked_by_higher && !recorded_defer {
                        self.metrics.record_block_scan_deferred();
                        recorded_defer = true;
                    }

                    if !allow_wait {
                        drop(st);
                        self.metrics.record_rejected_saturated(tier, source);
                        return Err(ComputePoolError::RejectedByTier(tier));
                    }

                    let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                        drop(st);
                        self.metrics.record_rejected_saturated(tier, source);
                        return Err(ComputePoolError::RejectedByTier(tier));
                    };
                    if rem.is_zero() {
                        drop(st);
                        self.metrics.record_rejected_saturated(tier, source);
                        return Err(ComputePoolError::RejectedByTier(tier));
                    }

                    let (next_st, _) = self
                        .state_cv
                        .wait_timeout(st, rem.min(poll_slice))
                        .unwrap_or_else(|e| e.into_inner());
                    st = next_st;
                }
            }

            ComputePriorityTier::BackgroundBulk => {
                let mut st = self.state_lock.lock().unwrap_or_else(|e| e.into_inner());
                let deadline = req
                    .scope
                    .deadline
                    .unwrap_or_else(|| wait_start + Duration::from_secs(5));

                loop {
                    if req.scope.is_cancelled() {
                        drop(st);
                        self.metrics.record_cancelled(tier, source);
                        return Err(ComputePoolError::Cancelled);
                    }
                    if st.active(tier) < self.policy.max_concurrent_bulk {
                        *st.active_mut(tier) += 1;
                        drop(st);
                        let wait_us =
                            u64::try_from(wait_start.elapsed().as_micros()).unwrap_or(u64::MAX);
                        return Ok(self.build_lease(
                            tier,
                            req,
                            source,
                            stream_weight,
                            wait_us,
                            false,
                        ));
                    }
                    if !allow_wait {
                        drop(st);
                        self.metrics.record_rejected_saturated(tier, source);
                        return Err(ComputePoolError::RejectedByTier(tier));
                    }
                    let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                        drop(st);
                        self.metrics.record_rejected_saturated(tier, source);
                        return Err(ComputePoolError::RejectedByTier(tier));
                    };
                    if rem.is_zero() {
                        drop(st);
                        self.metrics.record_rejected_saturated(tier, source);
                        return Err(ComputePoolError::RejectedByTier(tier));
                    }
                    let (next_st, _) = self
                        .state_cv
                        .wait_timeout(st, rem.min(poll_slice))
                        .unwrap_or_else(|e| e.into_inner());
                    st = next_st;
                }
            }
        }
    }

    fn build_lease(
        self: &Arc<Self>,
        tier: ComputePriorityTier,
        req: AdmissionRequest,
        source: Option<OpportunitySource>,
        stream_weight: u32,
        admission_wait_us: u64,
        marks_hot_active: bool,
    ) -> AdmissionLease {
        let lease_id = self.next_lease_id.fetch_add(1, Ordering::Relaxed);
        self.metrics.record_admitted(tier, source);
        self.metrics.record_admission_wait_us(admission_wait_us);
        let hot_guard = if marks_hot_active {
            Some(self.hot_tracker.enter_guard())
        } else {
            None
        };
        AdmissionLease {
            lease_id,
            tier,
            task_kind: req.task_kind,
            source,
            stream_name: req.stream_name,
            stream_weight,
            stage: req.stage,
            admission_wait_us,
            scope: req.scope,
            controller: Arc::clone(self),
            _hot_guard: hot_guard,
        }
    }

    fn release_slot(&self, tier: ComputePriorityTier) {
        {
            let mut st = self.state_lock.lock().unwrap_or_else(|e| e.into_inner());
            let slot = st.active_mut(tier);
            *slot = slot.saturating_sub(1);
            self.state_cv.notify_all();
        }
        self.metrics.record_lease_released(tier);
    }
}

/// Single RAII admission guard acquired ONCE per opportunity task (or cutover / bulk job) and
/// automatically released on [`Drop`].
///
/// Reused across all stages (`R1 -> R2 -> Enum -> R3a -> Settlement`) of the same task via
/// [`Self::job_spec_for_stage`] without ever re-acquiring a duplicate admission permit.
pub struct AdmissionLease {
    lease_id: u64,
    tier: ComputePriorityTier,
    task_kind: SchedulerTaskKind,
    source: Option<OpportunitySource>,
    stream_name: String,
    stream_weight: u32,
    stage: ComputeStage,
    admission_wait_us: u64,
    scope: CancellationScope,
    controller: Arc<AdmissionController>,
    _hot_guard: Option<HotActivityGuard>,
}

impl AdmissionLease {
    #[inline]
    pub fn lease_id(&self) -> u64 {
        self.lease_id
    }

    #[inline]
    pub fn tier(&self) -> ComputePriorityTier {
        self.tier
    }

    #[inline]
    pub fn task_kind(&self) -> SchedulerTaskKind {
        self.task_kind
    }

    #[inline]
    pub fn source(&self) -> Option<OpportunitySource> {
        self.source
    }

    #[inline]
    pub fn stream_name(&self) -> &str {
        &self.stream_name
    }

    #[inline]
    pub fn stream_weight(&self) -> u32 {
        self.stream_weight
    }

    #[inline]
    pub fn stage(&self) -> ComputeStage {
        self.stage
    }

    #[inline]
    pub fn admission_wait_us(&self) -> u64 {
        self.admission_wait_us
    }

    #[inline]
    pub fn scope(&self) -> &CancellationScope {
        &self.scope
    }

    /// Builds a [`FlatJobSpec`] inheriting this lease's priority tier, configured stream weight,
    /// and block epoch for executing `stage`.
    pub fn job_spec_for_stage(
        &self,
        job_id: u64,
        stage: ComputeStage,
        label: impl Into<String>,
    ) -> FlatJobSpec {
        FlatJobSpec::new(label, self.tier, stage)
            .with_stream(self.stream_name.clone(), self.stream_weight)
            .with_block_epoch(self.scope.block_epoch())
            .with_job_id(job_id)
    }
}

impl Drop for AdmissionLease {
    fn drop(&mut self) {
        // Release hot guard first so waiting bulk workers can observe hot idle cleanly,
        // then release the admission slot and notify waiting Tier 1 / Tier 3 callers.
        let _ = self._hot_guard.take();
        self.controller.release_slot(self.tier);
    }
}
