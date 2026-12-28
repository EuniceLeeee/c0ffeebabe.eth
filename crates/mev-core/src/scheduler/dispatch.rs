//! `UnifiedComputeScheduler` orchestrating `AdmissionLease`, `FlatComputePool` (`hot` & `bulk`),
//! `CancellationScope` + `EpochCancellationRegistry`, `DelayedRetryQueue`, and lock-free
//! `UnifiedSchedulerMetrics` (`mev-core::scheduler::dispatch`).

#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use mev_contracts::{
    ComputePoolError, ComputePoolKind, ComputePriorityTier, ComputeStage, MachineComputeBudget,
    OpportunitySource, SchedulerMetricsSnapshot, StreamWeightConfig, DEFAULT_EXEC_LANE_PRIORITY,
};
use mev_revm::{
    shared_delayed_retry_queue, shared_delayed_retry_queue_if_initialized, shared_flat_bulk_pool,
    shared_flat_bulk_pool_if_initialized, shared_flat_hot_pool,
    shared_flat_hot_pool_if_initialized, shared_hot_activity_tracker, DelayedRetryQueue,
    DelayedRetryWaiter, FlatComputePool, FlatExecHint, FlatItemsOutput, FlatJobSummary,
    FlatWorkerScope, HotActivityTracker,
};

use crate::scheduler::admission::{AdmissionController, AdmissionLease, AdmissionRequest};
use crate::scheduler::cancellation::{CancellationScope, EpochCancellationRegistry};
use crate::scheduler::metrics::UnifiedSchedulerMetrics;
use crate::scheduler::resources::{SchedulerResourceConfig, SchedulerTaskKind};

/// Lazy or isolated binding for a [`FlatComputePool`] so process-wide `shared_compute_scheduler()`
/// NEVER eagerly spawns `mev-hot-*` / `mev-bulk-*` threads until a caller actually dispatches
/// compute onto the flat pool (`C12.2A` zero dual-active-pool invariant on 4-core hosts).
enum PoolBinding {
    SharedHotLazy,
    SharedBulkLazy,
    Isolated(Arc<FlatComputePool>),
}

impl PoolBinding {
    #[inline]
    fn get_or_init(&self) -> &Arc<FlatComputePool> {
        match self {
            Self::SharedHotLazy => shared_flat_hot_pool(),
            Self::SharedBulkLazy => shared_flat_bulk_pool(),
            Self::Isolated(pool) => pool,
        }
    }

    #[inline]
    fn get_if_initialized(&self) -> Option<&Arc<FlatComputePool>> {
        match self {
            Self::SharedHotLazy => shared_flat_hot_pool_if_initialized(),
            Self::SharedBulkLazy => shared_flat_bulk_pool_if_initialized(),
            Self::Isolated(pool) => Some(pool),
        }
    }

    fn shutdown_if_isolated(&self) {
        if let Self::Isolated(pool) = self {
            pool.shutdown();
        }
    }
}

enum RetryQueueBinding {
    SharedLazy,
    Isolated(Arc<DelayedRetryQueue>),
}

impl RetryQueueBinding {
    #[inline]
    fn get_or_init(&self) -> &Arc<DelayedRetryQueue> {
        match self {
            Self::SharedLazy => shared_delayed_retry_queue(),
            Self::Isolated(q) => q,
        }
    }

    #[inline]
    fn get_if_initialized(&self) -> Option<&Arc<DelayedRetryQueue>> {
        match self {
            Self::SharedLazy => shared_delayed_retry_queue_if_initialized(),
            Self::Isolated(q) => Some(q),
        }
    }

    fn shutdown_if_isolated(&self) {
        if let Self::Isolated(q) = self {
            q.shutdown();
        }
    }
}

/// Single unified runtime compute scheduler owning admission control, lazy/isolated flat
/// non-nesting `Hot` and `Bulk` worker pools, block-epoch cancellation, non-blocking delayed
/// retries, and metrics.
pub struct UnifiedComputeScheduler {
    config: SchedulerResourceConfig,
    admission: Arc<AdmissionController>,
    hot_pool: PoolBinding,
    bulk_pool: PoolBinding,
    retry_queue: RetryQueueBinding,
    metrics: Arc<UnifiedSchedulerMetrics>,
    epochs: Arc<EpochCancellationRegistry>,
    next_job_id: AtomicU64,
}

impl UnifiedComputeScheduler {
    /// Creates a scheduler lazily bound to the process-wide `shared_flat_hot_pool()`,
    /// `shared_flat_bulk_pool()`, and `shared_delayed_retry_queue()` WITHOUT eagerly spawning
    /// any worker threads until a compute dispatch method is invoked.
    pub fn new_with_shared_pools(config: SchedulerResourceConfig) -> Arc<Self> {
        let hot_tracker = Arc::clone(shared_hot_activity_tracker());
        let metrics = Arc::new(UnifiedSchedulerMetrics::new());
        let admission = AdmissionController::new(
            config.admission.clone(),
            config.stream_weights.clone(),
            Arc::clone(&metrics),
            hot_tracker,
        );
        Arc::new(Self {
            config,
            admission,
            hot_pool: PoolBinding::SharedHotLazy,
            bulk_pool: PoolBinding::SharedBulkLazy,
            retry_queue: RetryQueueBinding::SharedLazy,
            metrics,
            epochs: Arc::new(EpochCancellationRegistry::new(0)),
            next_job_id: AtomicU64::new(1),
        })
    }

    /// Creates a completely isolated scheduler with dedicated `Hot`, `Bulk`, and `DelayedRetryQueue`
    /// threads (ideal for hermetic unit & stress tests).
    pub fn new_isolated(config: SchedulerResourceConfig, name_prefix: &str) -> Arc<Self> {
        let hot_tracker = HotActivityTracker::new();
        let bulk_policy = config.admission.bulk_yield_policy;
        let hot_pool = FlatComputePool::new_custom_with_bulk_policy(
            format!("{name_prefix}-hot-"),
            ComputePoolKind::Hot,
            config.budget.hot_threads,
            Arc::clone(&hot_tracker),
            bulk_policy,
        );
        let bulk_pool = FlatComputePool::new_custom_with_bulk_policy(
            format!("{name_prefix}-bulk-"),
            ComputePoolKind::Bulk,
            config.budget.bulk_threads,
            Arc::clone(&hot_tracker),
            bulk_policy,
        );
        let retry_queue = DelayedRetryQueue::new(format!("{name_prefix}-retry"));
        let metrics = Arc::new(UnifiedSchedulerMetrics::new());
        let admission = AdmissionController::new(
            config.admission.clone(),
            config.stream_weights.clone(),
            Arc::clone(&metrics),
            hot_tracker,
        );
        Arc::new(Self {
            config,
            admission,
            hot_pool: PoolBinding::Isolated(hot_pool),
            bulk_pool: PoolBinding::Isolated(bulk_pool),
            retry_queue: RetryQueueBinding::Isolated(retry_queue),
            metrics,
            epochs: Arc::new(EpochCancellationRegistry::new(0)),
            next_job_id: AtomicU64::new(1),
        })
    }

    #[inline]
    pub fn config(&self) -> &SchedulerResourceConfig {
        &self.config
    }

    #[inline]
    pub fn budget(&self) -> &MachineComputeBudget {
        &self.config.budget
    }

    #[inline]
    pub fn stream_weights(&self) -> &StreamWeightConfig {
        &self.config.stream_weights
    }

    #[inline]
    pub fn admission(&self) -> &Arc<AdmissionController> {
        &self.admission
    }

    #[inline]
    pub fn hot_pool(&self) -> &Arc<FlatComputePool> {
        self.hot_pool.get_or_init()
    }

    #[inline]
    pub fn bulk_pool(&self) -> &Arc<FlatComputePool> {
        self.bulk_pool.get_or_init()
    }

    #[inline]
    pub fn retry_queue(&self) -> &Arc<DelayedRetryQueue> {
        self.retry_queue.get_or_init()
    }

    #[inline]
    pub fn tier_for_task(&self, kind: SchedulerTaskKind) -> ComputePriorityTier {
        self.config.admission.tier_for_task(kind)
    }

    #[inline]
    pub fn tier_for_opportunity(&self, source: OpportunitySource) -> ComputePriorityTier {
        self.config.admission.tier_for_opportunity(source)
    }

    #[inline]
    pub fn pool_for_tier(&self, tier: ComputePriorityTier) -> &Arc<FlatComputePool> {
        match tier.default_pool_kind() {
            ComputePoolKind::Hot => self.hot_pool(),
            ComputePoolKind::Bulk => self.bulk_pool(),
        }
    }

    #[inline]
    pub fn current_block_epoch(&self) -> u64 {
        self.epochs.current_epoch()
    }

    /// Advances the head `block_epoch` and immediately cancels all registered scopes from older
    /// epochs (such as in-flight `BlockScan` or superseded block frames).
    pub fn advance_block_epoch(&self, new_epoch: u64) -> usize {
        self.epochs.advance_epoch(new_epoch)
    }

    /// Creates and registers a fresh [`CancellationScope`] bound to the current block epoch.
    pub fn new_scope(&self, deadline: Option<Instant>) -> CancellationScope {
        let scope = CancellationScope::new(self.current_block_epoch(), deadline);
        self.epochs.register_scope(&scope);
        scope
    }

    /// Creates and registers a [`CancellationScope`] bound to an explicit `block_epoch`.
    pub fn new_scope_for_epoch(
        &self,
        block_epoch: u64,
        deadline: Option<Instant>,
    ) -> CancellationScope {
        let scope = CancellationScope::new(block_epoch, deadline);
        self.epochs.register_scope(&scope);
        scope
    }

    /// Non-blocking single-lease admission attempt.
    pub fn try_acquire_lease(
        &self,
        req: AdmissionRequest,
    ) -> Result<AdmissionLease, ComputePoolError> {
        self.epochs.register_scope(&req.scope);
        self.admission.try_acquire(req)
    }

    /// Blocking priority-ordered single-lease admission attempt.
    pub fn acquire_lease(&self, req: AdmissionRequest) -> Result<AdmissionLease, ComputePoolError> {
        self.epochs.register_scope(&req.scope);
        self.admission.acquire_blocking(req)
    }

    /// Builds a [`FlatExecHint`] inheriting `lease`'s priority tier and stream weight for
    /// executing `stage` in continuous FIFO lane `exec_lane_priority` (`1` = fast-path, `2` = deep-tail).
    #[inline]
    pub fn flat_exec_hint_for_lease(
        &self,
        lease: &AdmissionLease,
        stage: ComputeStage,
        exec_lane_priority: u8,
    ) -> FlatExecHint {
        FlatExecHint::new(lease.tier(), stage, lease.stream_weight())
            .with_exec_lane_priority(exec_lane_priority)
    }

    /// Runs a contiguous range job on the pool matching `lease.tier()` using the lease's
    /// configured priority tier and stream weight plus the supplied `stage`.
    pub fn run_flat_range(
        &self,
        lease: &AdmissionLease,
        stage: ComputeStage,
        label: impl Into<String>,
        total_units: usize,
        chunk_size: usize,
        work_fn: impl Fn(usize, usize) + Send + Sync + 'static,
    ) -> Result<FlatJobSummary, ComputePoolError> {
        self.run_flat_range_with_lane(
            lease,
            DEFAULT_EXEC_LANE_PRIORITY,
            stage,
            label,
            total_units,
            chunk_size,
            work_fn,
        )
    }

    /// Runs a contiguous range job on the pool matching `lease.tier()` tagged with explicit
    /// continuous FIFO execution lane priority (`EXEC_LANE_FAST_PATH` vs `EXEC_LANE_DEEP_TAIL`).
    #[allow(clippy::too_many_arguments)]
    pub fn run_flat_range_with_lane(
        &self,
        lease: &AdmissionLease,
        exec_lane_priority: u8,
        stage: ComputeStage,
        label: impl Into<String>,
        total_units: usize,
        chunk_size: usize,
        work_fn: impl Fn(usize, usize) + Send + Sync + 'static,
    ) -> Result<FlatJobSummary, ComputePoolError> {
        let job_id = self.next_job_id.fetch_add(1, Ordering::Relaxed);
        let spec = lease
            .job_spec_for_stage(job_id, stage, label)
            .with_exec_lane_priority(exec_lane_priority);
        let pool = self.pool_for_tier(lease.tier());
        let res = pool.submit_flat_range(
            spec,
            total_units,
            chunk_size,
            lease.scope().token(),
            lease.scope().deadline(),
            work_fn,
        );
        if let Ok(ref summary) = res {
            self.metrics.record_job_summary(lease.tier(), summary);
        }
        res
    }

    /// Runs a job-scoped worker-persistent range job tagged with explicit continuous FIFO
    /// execution lane priority (`EXEC_LANE_FAST_PATH` vs `EXEC_LANE_DEEP_TAIL`) so deep-tail
    /// workers yield cleanly between micro-chunks when fast-path work arrives without cancelling.
    #[allow(clippy::too_many_arguments)]
    pub fn run_flat_range_worker_scoped_with_lane(
        &self,
        lease: &AdmissionLease,
        exec_lane_priority: u8,
        stage: ComputeStage,
        label: impl Into<String>,
        total_units: usize,
        chunk_size: usize,
        work_fn: impl Fn(&FlatWorkerScope<'_>) + Send + Sync + 'static,
    ) -> Result<FlatJobSummary, ComputePoolError> {
        let job_id = self.next_job_id.fetch_add(1, Ordering::Relaxed);
        let spec = lease
            .job_spec_for_stage(job_id, stage, label)
            .with_exec_lane_priority(exec_lane_priority);
        let pool = self.pool_for_tier(lease.tier());
        let res = pool.submit_flat_range_worker_scoped(
            spec,
            total_units,
            chunk_size,
            lease.scope().token(),
            lease.scope().deadline(),
            work_fn,
        );
        if let Ok(ref summary) = res {
            self.metrics.record_job_summary(lease.tier(), summary);
        }
        res
    }

    /// Runs an immutable item batch on the pool matching `lease.tier()`, preserving exact
    /// deterministic input index ordering across any worker count (`1/2/4/8`).
    pub fn run_flat_items<T: Send + Sync + 'static, R: Send + 'static>(
        &self,
        lease: &AdmissionLease,
        stage: ComputeStage,
        label: impl Into<String>,
        items: Vec<T>,
        chunk_size: usize,
        work_fn: impl Fn(usize, &T) -> R + Send + Sync + 'static,
    ) -> Result<FlatItemsOutput<R>, ComputePoolError> {
        self.run_flat_items_with_lane(
            lease,
            DEFAULT_EXEC_LANE_PRIORITY,
            stage,
            label,
            items,
            chunk_size,
            work_fn,
        )
    }

    /// Runs an immutable item batch tagged with explicit continuous FIFO execution lane priority.
    #[allow(clippy::too_many_arguments)]
    pub fn run_flat_items_with_lane<T: Send + Sync + 'static, R: Send + 'static>(
        &self,
        lease: &AdmissionLease,
        exec_lane_priority: u8,
        stage: ComputeStage,
        label: impl Into<String>,
        items: Vec<T>,
        chunk_size: usize,
        work_fn: impl Fn(usize, &T) -> R + Send + Sync + 'static,
    ) -> Result<FlatItemsOutput<R>, ComputePoolError> {
        let job_id = self.next_job_id.fetch_add(1, Ordering::Relaxed);
        let spec = lease
            .job_spec_for_stage(job_id, stage, label)
            .with_exec_lane_priority(exec_lane_priority);
        let pool = self.pool_for_tier(lease.tier());
        let res = pool.submit_flat_items(
            spec,
            items,
            chunk_size,
            lease.scope().token(),
            lease.scope().deadline(),
            work_fn,
        );
        if let Ok(ref out) = res {
            self.metrics.record_job_summary(lease.tier(), &out.summary);
        }
        res
    }

    /// Runs a single closure on the pool matching `lease.tier()`.
    pub fn run_single<R: Send + 'static>(
        &self,
        lease: &AdmissionLease,
        stage: ComputeStage,
        label: impl Into<String>,
        work_fn: impl FnOnce() -> R + Send + 'static,
    ) -> Result<R, ComputePoolError> {
        self.run_single_with_lane(lease, DEFAULT_EXEC_LANE_PRIORITY, stage, label, work_fn)
    }

    /// Runs a single closure on the pool matching `lease.tier()` tagged with explicit continuous
    /// FIFO execution lane priority (`EXEC_LANE_FAST_PATH` vs `EXEC_LANE_DEEP_TAIL`).
    pub fn run_single_with_lane<R: Send + 'static>(
        &self,
        lease: &AdmissionLease,
        exec_lane_priority: u8,
        stage: ComputeStage,
        label: impl Into<String>,
        work_fn: impl FnOnce() -> R + Send + 'static,
    ) -> Result<R, ComputePoolError> {
        let job_id = self.next_job_id.fetch_add(1, Ordering::Relaxed);
        let spec = lease
            .job_spec_for_stage(job_id, stage, label)
            .with_exec_lane_priority(exec_lane_priority);
        let pool = self.pool_for_tier(lease.tier());
        pool.run_single(spec, lease.scope().token(), work_fn)
    }

    /// Schedules a non-blocking delayed retry onto the pool matching `lease.tier()` WITHOUT
    /// sleeping any compute worker thread.
    pub fn schedule_delayed_retry<R: Send + 'static>(
        &self,
        lease: &AdmissionLease,
        stage: ComputeStage,
        label: impl Into<String>,
        delay: Duration,
        work_fn: impl FnOnce() -> R + Send + 'static,
    ) -> DelayedRetryWaiter<R> {
        let job_id = self.next_job_id.fetch_add(1, Ordering::Relaxed);
        let spec = lease.job_spec_for_stage(job_id, stage, label);
        let pool = Arc::clone(self.pool_for_tier(lease.tier()));
        self.retry_queue().schedule_delayed_retry(
            pool,
            spec,
            delay,
            lease.scope().token(),
            work_fn,
        )
    }

    /// Exports a point-in-time snapshot of all scheduler, pool, and delayed-retry counters
    /// WITHOUT lazily spawning uninitialized shared pools.
    pub fn metrics_snapshot(&self) -> SchedulerMetricsSnapshot {
        let hot_opt = self.hot_pool.get_if_initialized();
        let bulk_opt = self.bulk_pool.get_if_initialized();
        let retry_opt = self.retry_queue.get_if_initialized();
        let pool_yields = hot_opt
            .map_or(0, |p| p.tier_yield_count())
            .saturating_add(bulk_opt.map_or(0, |p| p.tier_yield_count()));
        let pool_nested = hot_opt
            .map_or(0, |p| p.nested_reject_count())
            .saturating_add(bulk_opt.map_or(0, |p| p.nested_reject_count()));
        let bulk_grants = bulk_opt.map_or(0, |p| p.bulk_min_progress_grants());
        self.metrics.snapshot_with_executor_totals(
            pool_yields,
            pool_nested,
            bulk_grants,
            retry_opt.map_or(0, |q| q.scheduled_count()),
            retry_opt.map_or(0, |q| q.executed_count()),
            retry_opt.map_or(0, |q| q.cancelled_count()),
        )
    }

    /// Cleanly shuts down isolated scheduler pools and timer queue (never shuts down global
    /// singletons).
    pub fn shutdown(&self) {
        self.retry_queue.shutdown_if_isolated();
        self.hot_pool.shutdown_if_isolated();
        self.bulk_pool.shutdown_if_isolated();
    }
}

static SHARED_COMPUTE_SCHEDULER: OnceLock<Arc<UnifiedComputeScheduler>> = OnceLock::new();

/// Process-wide singleton [`UnifiedComputeScheduler`] backed by `shared_flat_hot_pool()`
/// (`mev-hot-*`) and `shared_flat_bulk_pool()` (`mev-bulk-*`).
pub fn shared_compute_scheduler() -> &'static Arc<UnifiedComputeScheduler> {
    SHARED_COMPUTE_SCHEDULER.get_or_init(|| {
        let cfg = SchedulerResourceConfig::from_system_env();
        UnifiedComputeScheduler::new_with_shared_pools(cfg)
    })
}
