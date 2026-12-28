//! C12.2 Flat Non-Nesting Priority Compute Executor, Ancestor-Chain Linux Cgroup Budget
//! Resolver, Bulk Bounded-Yield + Minimum Progress Guarantee, and Non-Blocking Delayed Retry Queue.
//!
//! Hard invariants:
//! - `#![forbid(unsafe_code)]`
//! - Exact worker OS thread names (`mev-hot-{i}` / `mev-bulk-{i}`) 100% compatible with
//!   `MdbxThreadPolicy::StrictPoolOnly`.
//! - Owned per-job contiguous descriptor array + atomic cursor + `Arc` immutable inputs + `O(1)`
//!   cancellation (ZERO Rayon LIFO work-stealing stack pinning).
//! - Release-level no-nesting guard via thread-local `CURRENT_FLAT_POOL_ID` (ZERO self-deadlock
//!   even at `HOT=1, BULK=1`).
//! - Dynamic ancestor-chain cgroup v2 (`cpu.max`) + cgroup v1 (`cpu.cfs_quota_us` /
//!   `cpu.cfs_period_us`) + `Cpus_allowed_list` + `available_parallelism()` budget resolution.

#![forbid(unsafe_code)]

use std::cell::Cell;
use std::cmp::{Ordering as CmpOrdering, Reverse};
use std::collections::{BTreeSet, BinaryHeap};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use mev_contracts::{
    normalize_exec_lane_priority, ComputePoolError, ComputePoolKind, ComputePriorityTier,
    ComputeStage, MachineComputeBudget, DEFAULT_EXEC_LANE_PRIORITY, DEFAULT_STREAM_WEIGHT,
    EXEC_LANE_DEEP_TAIL, EXEC_LANE_FAST_PATH,
};

// ---------------------------------------------------------------------------
// 1. Ancestor-Chain Linux Cgroup + Cpus_allowed_list + Shared Machine Budget
// ---------------------------------------------------------------------------

const ENV_HOT_POOL_THREADS: &str = "SEARCHER_HOT_POOL_THREADS";
const ENV_BULK_POOL_THREADS: &str = "SEARCHER_BULK_POOL_THREADS";

/// Parses Linux cgroup v2 `cpu.max` content (e.g. `"200000 100000"` -> `Some(2.0)`,
/// `"max 100000"` -> `None`).
pub fn parse_cgroup_v2_cpu_max(content: &str) -> Option<f64> {
    let first_line = content.lines().map(str::trim).find(|l| !l.is_empty())?;
    let mut parts = first_line.split_whitespace();
    let quota_tok = parts.next()?;
    let period_tok = parts.next()?;
    if quota_tok.eq_ignore_ascii_case("max") {
        return None;
    }
    let quota = quota_tok.parse::<u64>().ok()?;
    let period = period_tok.parse::<u64>().ok()?;
    if quota == 0 || period == 0 {
        return None;
    }
    Some(quota as f64 / period as f64)
}

/// Parses Linux cgroup v1 `cpu.cfs_quota_us` and `cpu.cfs_period_us` values
/// (e.g. `("400000", "100000")` -> `Some(4.0)`, `("-1", "100000")` -> `None`).
pub fn parse_cgroup_v1_quota_period(quota: &str, period: &str) -> Option<f64> {
    let q = quota.trim().parse::<i64>().ok()?;
    let p = period.trim().parse::<i64>().ok()?;
    if q <= 0 || p <= 0 {
        return None;
    }
    Some(q as f64 / p as f64)
}

/// Parses either a full `/proc/self/status` document (extracting the `Cpus_allowed_list:` line)
/// or a bare CPU list string (e.g. `"0-3,8-11"` -> `Some(8)`).
pub fn parse_cpus_allowed_list(content: &str) -> Option<usize> {
    let list_str = if let Some(line) = content
        .lines()
        .find(|l| l.trim_start().starts_with("Cpus_allowed_list:"))
    {
        line.split_once(':')?.1.trim()
    } else {
        content.trim()
    };
    if list_str.is_empty() {
        return None;
    }

    let mut cpus = BTreeSet::new();
    for part in list_str.split(',') {
        let token = part.trim();
        if token.is_empty() {
            continue;
        }
        if let Some((start_s, end_s)) = token.split_once('-') {
            let start = start_s.trim().parse::<u32>().ok()?;
            let end = end_s.trim().parse::<u32>().ok()?;
            if start > end || end > 65_535 {
                return None;
            }
            for cpu in start..=end {
                cpus.insert(cpu);
            }
        } else {
            let cpu = token.parse::<u32>().ok()?;
            if cpu > 65_535 {
                return None;
            }
            cpus.insert(cpu);
        }
    }

    if cpus.is_empty() {
        None
    } else {
        Some(cpus.len())
    }
}

/// Extracts the relative cgroup v2 unified hierarchy path from `/proc/self/cgroup`
/// (line `0::/<relpath>`). Returns `Some("")` for root `/`.
pub fn parse_proc_self_cgroup_v2_relpath(proc_cgroup_content: &str) -> Option<String> {
    for line in proc_cgroup_content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(3, ':');
        let id = parts.next()?;
        let controllers = parts.next()?;
        let path = parts.next()?;
        if id == "0" && controllers.is_empty() {
            return Some(path.trim_start_matches('/').to_string());
        }
    }
    None
}

/// Extracts the relative cgroup v1 `cpu` controller path from `/proc/self/cgroup`
/// (e.g. `4:cpu,cpuacct:/kubepods/pod1/ctr1` -> `Some("kubepods/pod1/ctr1")`).
pub fn parse_proc_self_cgroup_v1_cpu_relpath(proc_cgroup_content: &str) -> Option<String> {
    for line in proc_cgroup_content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(3, ':');
        let id = parts.next()?;
        let controllers = parts.next()?;
        let path = parts.next()?;
        if id != "0" && controllers.split(',').any(|c| c.trim() == "cpu") {
            return Some(path.trim_start_matches('/').to_string());
        }
    }
    None
}

fn build_ancestor_chain(cgroup_root: &Path, rel_path: &str) -> Vec<PathBuf> {
    let mut normalized_parts: Vec<&std::ffi::OsStr> = Vec::new();
    for comp in Path::new(rel_path).components() {
        if let Component::Normal(seg) = comp {
            normalized_parts.push(seg);
        }
    }
    let mut chain = Vec::with_capacity(normalized_parts.len() + 1);
    let mut cur = cgroup_root.to_path_buf();
    chain.push(cur.clone());
    for seg in normalized_parts {
        cur.push(seg);
        chain.push(cur.clone());
    }
    // Walk deepest cgroup directory up to root.
    chain.reverse();
    chain
}

/// Walks `cgroup_root/<rel_path>` up the ancestor directory chain to `cgroup_root`, reading
/// `cpu.max` at every directory and returning the MINIMUM finite core quota across all ancestors.
pub fn resolve_cgroup_v2_ancestor_min_quota(cgroup_root: &Path, rel_path: &str) -> Option<f64> {
    let mut min_quota: Option<f64> = None;
    for dir in build_ancestor_chain(cgroup_root, rel_path) {
        let cpu_max_path = dir.join("cpu.max");
        if let Ok(content) = std::fs::read_to_string(&cpu_max_path) {
            if let Some(q) = parse_cgroup_v2_cpu_max(&content) {
                min_quota = Some(match min_quota {
                    Some(prev) => prev.min(q),
                    None => q,
                });
            }
        }
    }
    min_quota
}

/// Walks `cgroup_cpu_root/<rel_path>` up the ancestor directory chain to `cgroup_cpu_root`,
/// reading `cpu.cfs_quota_us` and `cpu.cfs_period_us` at every directory and returning the
/// MINIMUM finite core quota across all ancestors.
pub fn resolve_cgroup_v1_ancestor_min_quota(cgroup_cpu_root: &Path, rel_path: &str) -> Option<f64> {
    let mut min_quota: Option<f64> = None;
    for dir in build_ancestor_chain(cgroup_cpu_root, rel_path) {
        let quota_path = dir.join("cpu.cfs_quota_us");
        let period_path = dir.join("cpu.cfs_period_us");
        if let (Ok(q_raw), Ok(p_raw)) = (
            std::fs::read_to_string(&quota_path),
            std::fs::read_to_string(&period_path),
        ) {
            if let Some(q) = parse_cgroup_v1_quota_period(&q_raw, &p_raw) {
                min_quota = Some(match min_quota {
                    Some(prev) => prev.min(q),
                    None => q,
                });
            }
        }
    }
    min_quota
}

/// Computes the shared `Hot` + `Bulk` + core-adaptive `max_concurrent_tier1_frames` machine budget
/// from `effective_cores` and optional explicit operator overrides.
///
/// Shared machine budget rules (zero hardcoded hostnames, never oversubscribes constrained containers):
/// - 1-core container (`effective_cores = 1`): `hot=1, bulk=1, max_tier1=1`
/// - 4-vCPU constrained container (`effective_cores = 4`): `hot=3, bulk=1, max_tier1=1`
/// - 4-core/8-vCPU co-hosted Reth (`effective_cores = 8`): `hot=4, bulk=2, max_tier1=2`
/// - 16-core/32-thread 7950X (`effective_cores = 32`): `hot=12, bulk=4, max_tier1=4`
pub fn compute_shared_hot_bulk_budget(
    effective_cores: usize,
    hot_override: Option<usize>,
    bulk_override: Option<usize>,
) -> MachineComputeBudget {
    let eff = effective_cores.max(1);
    let (default_hot, default_bulk) = match eff {
        1 => (1, 1),
        2 => (1, 1),
        3 => (2, 1),
        4 => (3, 1),
        5 => (3, 2),
        6..=8 => (4, 2),
        9..=12 => (6, 2),
        13..=16 => (8, 3),
        17..=24 => (10, 4),
        25..=32 => (12, 4),
        n => (((n * 3) / 8).clamp(12, 24), (n / 8).clamp(4, 8)),
    };

    let hot_threads = hot_override.map(|v| v.clamp(1, 64)).unwrap_or(default_hot);
    let bulk_threads = bulk_override.map(|v| v.clamp(1, 32)).unwrap_or(default_bulk);
    let max_concurrent_tier1_frames = match hot_threads {
        0..=3 => 1,
        4..=6 => 2,
        7..=10 => 3,
        n => (n / 3).clamp(4, 8),
    };

    MachineComputeBudget {
        available_parallelism: eff,
        cpus_allowed: None,
        cgroup_cpu_quota_cores: None,
        effective_cores: eff,
        hot_threads,
        bulk_threads,
        max_concurrent_tier1_frames,
    }
}

/// Pure helper combining `available_parallelism`, `cpus_allowed`, `cgroup_cpu_quota_cores`, and
/// optional env overrides into a final [`MachineComputeBudget`].
pub fn combine_machine_compute_budget(
    available_parallelism: usize,
    cpus_allowed: Option<usize>,
    cgroup_cpu_quota_cores: Option<f64>,
    hot_override: Option<usize>,
    bulk_override: Option<usize>,
) -> MachineComputeBudget {
    let avail = available_parallelism.max(1);
    let mut eff = avail;
    if let Some(allowed) = cpus_allowed {
        if allowed > 0 {
            eff = eff.min(allowed);
        }
    }
    if let Some(quota) = cgroup_cpu_quota_cores {
        if quota.is_finite() && quota > 0.0 {
            let quota_cores = (quota.floor() as usize).max(1);
            eff = eff.min(quota_cores);
        }
    }
    eff = eff.max(1);

    let mut budget = compute_shared_hot_bulk_budget(eff, hot_override, bulk_override);
    budget.available_parallelism = avail;
    budget.cpus_allowed = cpus_allowed;
    budget.cgroup_cpu_quota_cores = cgroup_cpu_quota_cores;
    budget
}

fn parse_env_usize_range(var_name: &str, min_val: usize, max_val: usize) -> Option<usize> {
    let raw = std::env::var(var_name).ok()?;
    let parsed = raw.trim().parse::<usize>().ok()?;
    if (min_val..=max_val).contains(&parsed) {
        Some(parsed)
    } else {
        None
    }
}

/// Resolves the live host/container [`MachineComputeBudget`] from `available_parallelism()`,
/// `/proc/self/status` (`Cpus_allowed_list`), and the ancestor chain of `/proc/self/cgroup`
/// under `/sys/fs/cgroup` (both v2 `cpu.max` and v1 `cpu.cfs_quota_us` / `cpu.cfs_period_us`).
pub fn resolve_machine_compute_budget() -> MachineComputeBudget {
    let avail = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);

    let cpus_allowed = std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|content| parse_cpus_allowed_list(&content));

    let mut cgroup_quota: Option<f64> = None;
    if let Ok(proc_cgroup) = std::fs::read_to_string("/proc/self/cgroup") {
        if let Some(v2_rel) = parse_proc_self_cgroup_v2_relpath(&proc_cgroup) {
            if let Some(q) = resolve_cgroup_v2_ancestor_min_quota(Path::new("/sys/fs/cgroup"), &v2_rel)
            {
                cgroup_quota = Some(match cgroup_quota {
                    Some(prev) => prev.min(q),
                    None => q,
                });
            }
        }
        if let Some(v1_rel) = parse_proc_self_cgroup_v1_cpu_relpath(&proc_cgroup) {
            for root in ["/sys/fs/cgroup/cpu", "/sys/fs/cgroup/cpu,cpuacct"] {
                if let Some(q) = resolve_cgroup_v1_ancestor_min_quota(Path::new(root), &v1_rel) {
                    cgroup_quota = Some(match cgroup_quota {
                        Some(prev) => prev.min(q),
                        None => q,
                    });
                }
            }
        }
    }

    let hot_override = parse_env_usize_range(ENV_HOT_POOL_THREADS, 1, 64);
    let bulk_override = parse_env_usize_range(ENV_BULK_POOL_THREADS, 1, 32);

    combine_machine_compute_budget(avail, cpus_allowed, cgroup_quota, hot_override, bulk_override)
}

static RESOLVED_MACHINE_BUDGET: OnceLock<MachineComputeBudget> = OnceLock::new();

/// Process-wide cached [`MachineComputeBudget`].
pub fn resolved_machine_compute_budget() -> &'static MachineComputeBudget {
    RESOLVED_MACHINE_BUDGET.get_or_init(resolve_machine_compute_budget)
}

// ---------------------------------------------------------------------------
// 2. Shared Hot-Activity Tracker & Bulk Bounded Yield Policy
// ---------------------------------------------------------------------------

/// Policy governing how `Bulk` (`mev-bulk-*`) workers yield while `Hot` (`mev-hot-*`) work is
/// active while guaranteeing bounded forward progress so background tasks never permanently starve.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BulkYieldPolicy {
    /// Maximum single yield slice when hot work is active (default `2ms`).
    pub max_yield_slice_ms: u64,
    /// Maximum elapsed time without bulk progress before guaranteeing at least 1 chunk of
    /// progress even under sustained hot load (default `25ms`).
    pub min_progress_interval_ms: u64,
}

impl Default for BulkYieldPolicy {
    fn default() -> Self {
        Self {
            max_yield_slice_ms: 2,
            min_progress_interval_ms: 25,
        }
    }
}

/// Shared lock-free counter + idle notification condvar tracking active hot compute work so
/// `Bulk` workers yield immediately while hot work runs and wake immediately when hot goes idle.
#[derive(Debug, Default)]
pub struct HotActivityTracker {
    active_units: AtomicUsize,
    waiters: AtomicUsize,
    idle_lock: Mutex<()>,
    idle_cv: Condvar,
}

impl HotActivityTracker {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Returns the raw active hot count.
    #[inline]
    pub fn active_count(&self) -> usize {
        self.active_units.load(Ordering::Acquire)
    }

    /// Returns `true` iff at least one hot unit or hot lease is currently active.
    #[inline]
    pub fn is_hot_active(&self) -> bool {
        self.active_count() > 0
    }

    /// Increments the active hot counter; callers MUST pair with [`Self::exit_hot`] or use
    /// [`HotActivityGuard`].
    #[inline]
    pub fn enter_hot(&self) {
        self.active_units.fetch_add(1, Ordering::SeqCst);
    }

    /// Decrements the active hot counter and notifies waiting bulk workers when reaching zero.
    /// Zero lock overhead when no bulk worker is currently parked.
    #[inline]
    pub fn exit_hot(&self) {
        if self.active_units.fetch_sub(1, Ordering::SeqCst) == 1
            && self.waiters.load(Ordering::SeqCst) > 0
        {
            let _guard = self.idle_lock.lock().unwrap_or_else(|e| e.into_inner());
            self.idle_cv.notify_all();
        }
    }

    /// Creates an RAII guard holding an active hot unit until dropped.
    #[inline]
    pub fn enter_guard(self: &Arc<Self>) -> HotActivityGuard {
        self.enter_hot();
        HotActivityGuard {
            tracker: Arc::clone(self),
        }
    }

    /// Waits up to `max_wait` for `active_units` to drop to zero.
    pub fn wait_until_idle(&self, max_wait: Duration) {
        if !self.is_hot_active() || max_wait.is_zero() {
            return;
        }
        struct WaiterGuard<'a>(&'a AtomicUsize);
        impl Drop for WaiterGuard<'_> {
            #[inline]
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::SeqCst);
            }
        }
        self.waiters.fetch_add(1, Ordering::SeqCst);
        let _waiter_guard = WaiterGuard(&self.waiters);
        let guard = self.idle_lock.lock().unwrap_or_else(|e| e.into_inner());
        if self.active_units.load(Ordering::SeqCst) > 0 {
            let _ = self
                .idle_cv
                .wait_timeout(guard, max_wait)
                .unwrap_or_else(|e| e.into_inner());
        }
    }

    /// Parks cleanly while `active_units > 0` until hot work goes idle or `deadline` expires.
    ///
    /// Returns `true` iff `deadline` expired (so callers abort cleanly without spinning).
    pub fn wait_while_hot_active(&self, deadline: Option<Instant>, poll_slice: Duration) -> bool {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            return true;
        }
        if !self.is_hot_active() {
            return false;
        }
        struct WaiterGuard<'a>(&'a AtomicUsize);
        impl Drop for WaiterGuard<'_> {
            #[inline]
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::SeqCst);
            }
        }
        let slice = poll_slice.max(Duration::from_millis(1));
        self.waiters.fetch_add(1, Ordering::SeqCst);
        let _waiter_guard = WaiterGuard(&self.waiters);
        let mut guard = self.idle_lock.lock().unwrap_or_else(|e| e.into_inner());
        while self.active_units.load(Ordering::SeqCst) > 0 {
            let wait_dur = match deadline {
                Some(d) => match d.checked_duration_since(Instant::now()) {
                    Some(rem) if !rem.is_zero() => rem.min(slice),
                    _ => return true,
                },
                None => slice,
            };
            let (next_guard, _) = self
                .idle_cv
                .wait_timeout(guard, wait_dur)
                .unwrap_or_else(|e| e.into_inner());
            guard = next_guard;
        }
        deadline.is_some_and(|d| Instant::now() >= d)
    }
}

/// RAII guard incrementing a [`HotActivityTracker`] on creation and decrementing on drop.
pub struct HotActivityGuard {
    tracker: Arc<HotActivityTracker>,
}

impl Drop for HotActivityGuard {
    #[inline]
    fn drop(&mut self) {
        self.tracker.exit_hot();
    }
}

static SHARED_HOT_ACTIVITY: OnceLock<Arc<HotActivityTracker>> = OnceLock::new();

/// Process-wide [`HotActivityTracker`] shared between `shared_flat_hot_pool()` and
/// `shared_flat_bulk_pool()`.
pub fn shared_hot_activity_tracker() -> &'static Arc<HotActivityTracker> {
    SHARED_HOT_ACTIVITY.get_or_init(HotActivityTracker::new)
}

// ---------------------------------------------------------------------------
// 3. Flat Non-Nesting Priority Compute Executor (`FlatComputePool`)
// ---------------------------------------------------------------------------

static NEXT_FLAT_POOL_ID: AtomicU64 = AtomicU64::new(1);

/// Execution priority / continuous-FIFO lane / stage / stream-weight hint carried into flat REVM
/// leaves without breaking existing method signatures (`C12.2B`, `C12.3C`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FlatExecHint {
    pub tier: ComputePriorityTier,
    /// Continuous FIFO lane priority inside `tier`:
    /// - `EXEC_LANE_FAST_PATH (1)`: R2 + locked 2–3 hop FIFO batches before first ship
    /// - `EXEC_LANE_DEEP_TAIL (2)`: 4–6 hop deep upgrade tail (strictly yields to `fast_path()`)
    pub exec_lane_priority: u8,
    pub stage: ComputeStage,
    pub stream_weight: u32,
}

impl Default for FlatExecHint {
    #[inline]
    fn default() -> Self {
        Self::r2()
    }
}

impl FlatExecHint {
    #[inline]
    pub const fn new(
        tier: ComputePriorityTier,
        stage: ComputeStage,
        stream_weight: u32,
    ) -> Self {
        Self {
            tier,
            exec_lane_priority: DEFAULT_EXEC_LANE_PRIORITY,
            stage,
            stream_weight: if stream_weight == 0 { 1 } else { stream_weight },
        }
    }

    #[inline]
    pub const fn r1() -> Self {
        Self::new(
            ComputePriorityTier::HighPriority,
            ComputeStage::R1,
            DEFAULT_STREAM_WEIGHT,
        )
    }

    #[inline]
    pub const fn r2() -> Self {
        Self::new(
            ComputePriorityTier::HighPriority,
            ComputeStage::R2,
            DEFAULT_STREAM_WEIGHT,
        )
    }

    #[inline]
    pub const fn enum_stage() -> Self {
        Self::new(
            ComputePriorityTier::HighPriority,
            ComputeStage::Enum,
            DEFAULT_STREAM_WEIGHT,
        )
    }

    #[inline]
    pub const fn r3a() -> Self {
        Self::new(
            ComputePriorityTier::HighPriority,
            ComputeStage::R3a,
            DEFAULT_STREAM_WEIGHT,
        )
    }

    #[inline]
    pub const fn settlement() -> Self {
        Self::new(
            ComputePriorityTier::HighPriority,
            ComputeStage::Settlement,
            DEFAULT_STREAM_WEIGHT,
        )
    }

    /// Tier 2 `BestEffort` hint matching `PublicMempool` & `Claim` parity.
    #[inline]
    pub const fn claim() -> Self {
        Self::new(
            ComputePriorityTier::BestEffort,
            ComputeStage::R1,
            DEFAULT_STREAM_WEIGHT,
        )
    }

    #[inline]
    pub const fn cutover() -> Self {
        Self::new(
            ComputePriorityTier::CriticalCutover,
            ComputeStage::Cutover,
            DEFAULT_STREAM_WEIGHT,
        )
    }

    #[inline]
    pub const fn bulk() -> Self {
        Self::new(
            ComputePriorityTier::BackgroundBulk,
            ComputeStage::BulkMaintenance,
            DEFAULT_STREAM_WEIGHT,
        )
    }

    #[inline]
    pub const fn with_tier(mut self, tier: ComputePriorityTier) -> Self {
        self.tier = tier;
        self
    }

    #[inline]
    pub const fn with_stage(mut self, stage: ComputeStage) -> Self {
        self.stage = stage;
        self
    }

    #[inline]
    pub const fn with_stream_weight(mut self, stream_weight: u32) -> Self {
        self.stream_weight = if stream_weight == 0 { 1 } else { stream_weight };
        self
    }

    /// Sets the continuous FIFO execution lane priority (`1` = fast-path, `2` = deep-tail).
    #[inline]
    pub const fn with_exec_lane_priority(mut self, exec_lane_priority: u8) -> Self {
        self.exec_lane_priority = normalize_exec_lane_priority(exec_lane_priority);
        self
    }

    /// Tags this hint for the continuous FIFO fast-path lane (`EXEC_LANE_FAST_PATH = 1`:
    /// R2 + locked 2–3 hop FIFO batches before first ship).
    #[inline]
    pub const fn fast_path(self) -> Self {
        self.with_exec_lane_priority(EXEC_LANE_FAST_PATH)
    }

    /// Tags this hint for the deep-tail upgrade lane (`EXEC_LANE_DEEP_TAIL = 2`:
    /// 4–6 hop deep upgrade tail; yields to `fast_path()` without cancellation).
    #[inline]
    pub const fn deep_tail(self) -> Self {
        self.with_exec_lane_priority(EXEC_LANE_DEEP_TAIL)
    }

    /// Converts this hint into a [`FlatJobSpec`] carrying its exact
    /// `(tier, exec_lane_priority, stage, stream_weight)`.
    #[inline]
    pub fn to_job_spec(self, label: impl Into<String>) -> FlatJobSpec {
        FlatJobSpec::new(label, self.tier, self.stage)
            .with_exec_lane_priority(self.exec_lane_priority)
            .with_stream("", self.stream_weight.max(1))
    }
}

thread_local! {
    /// Release-level no-nesting guard: holds `(pool_id, kind)` of the `FlatComputePool`
    /// currently executing on this OS worker thread.
    static CURRENT_FLAT_POOL_INFO: Cell<Option<(u64, ComputePoolKind)>> = const { Cell::new(None) };

    /// Optional thread-local [`FlatExecHint`] scoped by coordinator callers via
    /// [`with_flat_exec_hint`] so REVM leaves inherit exact `(tier, stage, stream_weight)`.
    static CURRENT_FLAT_EXEC_HINT: Cell<Option<FlatExecHint>> = const { Cell::new(None) };
}

/// Returns the currently scoped thread-local [`FlatExecHint`], if any.
#[inline]
pub fn current_flat_exec_hint() -> Option<FlatExecHint> {
    CURRENT_FLAT_EXEC_HINT.with(Cell::get)
}

/// Executes `f` with `hint` scoped as the active thread-local [`FlatExecHint`] (restoring any
/// previous hint on exit, even across panics).
#[inline]
pub fn with_flat_exec_hint<R>(hint: FlatExecHint, f: impl FnOnce() -> R) -> R {
    struct HintGuard(Option<FlatExecHint>);
    impl Drop for HintGuard {
        #[inline]
        fn drop(&mut self) {
            CURRENT_FLAT_EXEC_HINT.with(|cell| cell.set(self.0));
        }
    }
    let prev = CURRENT_FLAT_EXEC_HINT.with(|cell| {
        let old = cell.get();
        cell.set(Some(hint));
        old
    });
    let _guard = HintGuard(prev);
    f()
}

/// Returns `true` iff the calling OS thread is currently executing inside ANY [`FlatComputePool`].
#[inline]
pub fn is_current_thread_in_any_flat_pool() -> bool {
    CURRENT_FLAT_POOL_INFO.with(|cell| cell.get().is_some())
}

/// Returns `true` iff the calling OS thread is currently executing inside a [`FlatComputePool`]
/// of the specified `kind` (`Hot` or `Bulk`).
#[inline]
pub fn is_current_thread_in_flat_pool_kind(kind: ComputePoolKind) -> bool {
    CURRENT_FLAT_POOL_INFO.with(|cell| cell.get().is_some_and(|(_, k)| k == kind))
}

struct PoolThreadIdentityGuard {
    prev: Option<(u64, ComputePoolKind)>,
}

impl PoolThreadIdentityGuard {
    #[inline]
    fn enter(pool_id: u64, kind: ComputePoolKind) -> Self {
        let prev = CURRENT_FLAT_POOL_INFO.with(|cell| {
            let old = cell.get();
            cell.set(Some((pool_id, kind)));
            old
        });
        Self { prev }
    }
}

impl Drop for PoolThreadIdentityGuard {
    #[inline]
    fn drop(&mut self) {
        CURRENT_FLAT_POOL_INFO.with(|cell| cell.set(self.prev));
    }
}

/// Submission metadata for a job executed by [`FlatComputePool`].
#[derive(Debug, Clone)]
pub struct FlatJobSpec {
    pub job_id: u64,
    pub label: String,
    pub tier: ComputePriorityTier,
    pub exec_lane_priority: u8,
    pub stage: ComputeStage,
    pub stream_name: String,
    pub stream_weight: u32,
    pub block_epoch: u64,
    pub max_concurrency: Option<usize>,
}

impl FlatJobSpec {
    /// Creates a job spec with default lane (`EXEC_LANE_FAST_PATH`), stream weight (`100`),
    /// `job_id = 0`, and unbounded pool concurrency.
    pub fn new(
        label: impl Into<String>,
        tier: ComputePriorityTier,
        stage: ComputeStage,
    ) -> Self {
        Self {
            job_id: 0,
            label: label.into(),
            tier,
            exec_lane_priority: DEFAULT_EXEC_LANE_PRIORITY,
            stage,
            stream_name: String::new(),
            stream_weight: DEFAULT_STREAM_WEIGHT,
            block_epoch: 0,
            max_concurrency: None,
        }
    }

    /// Sets the continuous FIFO execution lane priority (`1` = fast-path, `2` = deep-tail).
    #[inline]
    pub const fn with_exec_lane_priority(mut self, exec_lane_priority: u8) -> Self {
        self.exec_lane_priority = normalize_exec_lane_priority(exec_lane_priority);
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

    /// Sets explicit stream name and configured stream weight.
    pub fn with_stream(mut self, stream_name: impl Into<String>, stream_weight: u32) -> Self {
        self.stream_name = stream_name.into();
        self.stream_weight = stream_weight.max(1);
        self
    }

    /// Sets the block epoch associated with this job.
    pub fn with_block_epoch(mut self, block_epoch: u64) -> Self {
        self.block_epoch = block_epoch;
        self
    }

    /// Sets the job identifier.
    pub fn with_job_id(mut self, job_id: u64) -> Self {
        self.job_id = job_id;
        self
    }

    /// Caps the maximum number of concurrent chunks of this job executing simultaneously.
    pub fn with_max_concurrency(mut self, max_concurrency: usize) -> Self {
        self.max_concurrency = Some(max_concurrency.max(1));
        self
    }
}

/// Execution summary returned by [`FlatComputePool::submit_flat_range`] and embedded in
/// [`FlatItemsOutput`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlatJobSummary {
    pub job_id: u64,
    pub total_units: usize,
    pub completed_units: usize,
    pub cancelled: bool,
    pub deadline_expired: bool,
    pub worker_wait_us: u64,
    pub exec_wall_us: u64,
    pub cancel_waste_us: u64,
    pub tier_yield_count: u64,
}

/// Deterministic input-order output returned by [`FlatComputePool::submit_flat_items`].
#[derive(Debug)]
pub struct FlatItemsOutput<R> {
    /// Preserves exact input index ordering across any worker count (`1/2/4/8`).
    /// `None` entries correspond to items skipped due to cancellation or deadline expiry.
    pub results: Vec<Option<R>>,
    pub summary: FlatJobSummary,
}

/// Exact priority ordering key for [`BinaryHeap`] max-heap dispatch:
/// `(tier_rank ASC, exec_lane_priority ASC, stage_finish_rank DESC, stream_weight DESC, submit_seq ASC)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct JobPriorityKey {
    tier_rank: u8,
    exec_lane_priority: u8,
    stage_finish_rank: u8,
    stream_weight: u32,
    submit_seq: u64,
}

impl Ord for JobPriorityKey {
    #[inline]
    fn cmp(&self, other: &Self) -> CmpOrdering {
        other
            .tier_rank
            .cmp(&self.tier_rank)
            .then_with(|| other.exec_lane_priority.cmp(&self.exec_lane_priority))
            .then_with(|| self.stage_finish_rank.cmp(&other.stage_finish_rank))
            .then_with(|| self.stream_weight.cmp(&other.stream_weight))
            .then_with(|| other.submit_seq.cmp(&self.submit_seq))
    }
}

impl PartialOrd for JobPriorityKey {
    #[inline]
    fn partial_cmp(&self, other: &Self) -> Option<CmpOrdering> {
        Some(self.cmp(other))
    }
}

/// Single contiguous chunk descriptor in an owned per-job descriptor array.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ChunkDescriptor {
    start: usize,
    end: usize,
}

/// Packs `(tier_rank, exec_lane_priority, stage_finish_rank, stream_weight)` into a monotone `u64`
/// priority rank where strictly larger values have strictly higher dispatch priority
/// (`tier_rank ASC`, `exec_lane_priority ASC`, `stage_finish_rank DESC`, `stream_weight DESC`).
/// `0` denotes an empty queue.
#[inline]
const fn pack_priority_rank(
    tier_rank: u8,
    exec_lane_priority: u8,
    stage_finish_rank: u8,
    stream_weight: u32,
) -> u64 {
    let norm_lane = normalize_exec_lane_priority(exec_lane_priority);
    (((255u64 - tier_rank as u64) << 48)
        | ((255u64 - norm_lane as u64) << 40)
        | ((stage_finish_rank as u64) << 32)
        | (stream_weight as u64))
        + 1
}

type FlatRangeWorkFn = dyn Fn(usize, usize) + Send + Sync + 'static;
type FlatWorkerScopedWorkFn = dyn Fn(&FlatWorkerScope<'_>) + Send + Sync + 'static;
type ChunkOutputSlots<R> = Arc<Vec<Mutex<Vec<(usize, R)>>>>;
type DelayedRetryResultSlot<R> = Arc<(Mutex<Option<Result<R, ComputePoolError>>>, Condvar)>;
type DelayedRetryDispatchFn = Box<dyn FnOnce(Result<(), ComputePoolError>) + Send + 'static>;

enum FlatJobWork {
    PerChunk(Arc<FlatRangeWorkFn>),
    WorkerScoped(Arc<FlatWorkerScopedWorkFn>),
}

enum WorkerScopeBackend<'a> {
    Pooled {
        pool: &'a FlatPoolInner,
        job: &'a FlatJob,
        first_chunk: Cell<Option<ChunkDescriptor>>,
    },
    Inline {
        total_units: usize,
        step: usize,
        next_start: Cell<usize>,
        deadline: Option<Instant>,
        completed_units: Cell<usize>,
        cancelled: Cell<bool>,
        deadline_expired: Cell<bool>,
    },
}

/// Job-scoped worker chunk claimer passed to [`FlatComputePool::submit_flat_range_worker_scoped`]
/// closures (`C12.3A`).
///
/// Allows each joining worker thread to initialize a stack-scoped workspace ONCE (`MdbxBatchTx`,
/// `CacheDB`, `DirtyEvm`/`R3aEvm`, `WorkerFxCache`) and reuse it across contiguous micro-chunks
/// while `!cancelled && !deadline_expired && !has_higher_priority_pending()`. On job exit,
/// cancellation, deadline expiry, or higher-priority yield, [`Self::claim_next_chunk`] returns
/// `None` so the worker deterministically drops its workspace immediately (ZERO TLS leaks!).
pub struct FlatWorkerScope<'a> {
    backend: WorkerScopeBackend<'a>,
    cancel: &'a AtomicBool,
    pending_units: Cell<usize>,
    last_chunk_start: Cell<Option<Instant>>,
    yielded_to_higher_priority: Cell<bool>,
}

impl<'a> FlatWorkerScope<'a> {
    fn new_pooled(
        pool: &'a FlatPoolInner,
        job: &'a FlatJob,
        first_chunk: ChunkDescriptor,
    ) -> Self {
        Self {
            backend: WorkerScopeBackend::Pooled {
                pool,
                job,
                first_chunk: Cell::new(Some(first_chunk)),
            },
            cancel: job.cancel.as_ref(),
            pending_units: Cell::new(0),
            last_chunk_start: Cell::new(None),
            yielded_to_higher_priority: Cell::new(false),
        }
    }

    /// Runs a worker-scoped closure inline on the calling thread (used when the caller is ALREADY
    /// inside the target `FlatComputePool` to prevent nested-submission deadlocks while still
    /// reusing ONE workspace across all micro-chunks).
    pub fn run_inline(
        total_units: usize,
        chunk_size: usize,
        cancel: &'a AtomicBool,
        deadline: Option<Instant>,
        work_fn: impl FnOnce(&FlatWorkerScope<'_>),
    ) -> FlatJobSummary {
        let started = Instant::now();
        let step = chunk_size.max(1);
        let scope = Self {
            backend: WorkerScopeBackend::Inline {
                total_units,
                step,
                next_start: Cell::new(0),
                deadline,
                completed_units: Cell::new(0),
                cancelled: Cell::new(false),
                deadline_expired: Cell::new(false),
            },
            cancel,
            pending_units: Cell::new(0),
            last_chunk_start: Cell::new(None),
            yielded_to_higher_priority: Cell::new(false),
        };
        if total_units > 0 && !cancel.load(Ordering::Acquire) {
            work_fn(&scope);
        }
        scope.flush_pending_chunk();
        let (completed_units, cancelled, deadline_expired) = match &scope.backend {
            WorkerScopeBackend::Inline {
                completed_units,
                cancelled,
                deadline_expired,
                ..
            } => (
                completed_units.get(),
                cancelled.get() || cancel.load(Ordering::Acquire),
                deadline_expired.get() || deadline.is_some_and(|d| Instant::now() >= d),
            ),
            WorkerScopeBackend::Pooled { .. } => unreachable!(),
        };
        FlatJobSummary {
            job_id: 0,
            total_units,
            completed_units,
            cancelled,
            deadline_expired,
            worker_wait_us: 0,
            exec_wall_us: u64::try_from(started.elapsed().as_micros()).unwrap_or(u64::MAX),
            cancel_waste_us: 0,
            tier_yield_count: 0,
        }
    }

    /// Returns the shared cancellation flag with lifetime `'a` (does not borrow `&self`, so
    /// stack-scoped workspaces such as `R3aEvm<'a, _>` can hold it across [`Self::claim_next_chunk`]).
    #[inline]
    pub fn cancel_flag(&self) -> &'a AtomicBool {
        self.cancel
    }

    /// Returns `true` iff cancellation has been requested (`O(1)` atomic load).
    #[inline]
    pub fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }

    /// Returns `true` iff the job deadline has expired.
    #[inline]
    pub fn is_deadline_expired(&self) -> bool {
        match &self.backend {
            WorkerScopeBackend::Pooled { job, .. } => job.is_deadline_expired(),
            WorkerScopeBackend::Inline { deadline, .. } => {
                deadline.is_some_and(|d| Instant::now() >= d)
            }
        }
    }

    /// Returns `true` iff strictly higher-priority work (or active `Hot` work for `Bulk` pools)
    /// is pending on this pool and requires yielding after the current micro-chunk.
    #[inline]
    pub fn has_higher_priority_pending(&self) -> bool {
        match &self.backend {
            WorkerScopeBackend::Pooled { pool, job, .. } => pool.has_higher_priority_pending_for(
                job.priority.tier_rank,
                job.priority.exec_lane_priority,
                job.priority.stage_finish_rank,
                job.priority.stream_weight,
            ),
            WorkerScopeBackend::Inline { .. } => false,
        }
    }

    /// Returns `true` iff this worker exited its loop because it yielded to higher-priority work.
    #[inline]
    pub fn yielded_to_higher_priority(&self) -> bool {
        self.yielded_to_higher_priority.get()
    }

    #[inline]
    fn flush_pending_chunk(&self) {
        let units = self.pending_units.replace(0);
        let chunk_started = self.last_chunk_start.replace(None);
        if units == 0 {
            return;
        }
        match &self.backend {
            WorkerScopeBackend::Pooled { job, .. } => {
                job.completed_units.fetch_add(units, Ordering::AcqRel);
                if job.is_cancelled() {
                    job.cancelled.store(true, Ordering::Release);
                    if let Some(t0) = chunk_started {
                        let elapsed_us =
                            u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX);
                        job.cancel_waste_us.fetch_add(elapsed_us, Ordering::Relaxed);
                    }
                }
            }
            WorkerScopeBackend::Inline {
                completed_units,
                cancelled,
                ..
            } => {
                completed_units.set(completed_units.get() + units);
                if self.is_cancelled() {
                    cancelled.set(true);
                }
            }
        }
    }

    /// Claims the next contiguous micro-chunk `(start, end)` for this worker, or returns `None`
    /// when all chunks are exhausted, cancelled, deadline-expired, shut down, or preempted by
    /// strictly higher-priority pending work so the worker drops its workspace cleanly.
    pub fn claim_next_chunk(&self) -> Option<(usize, usize)> {
        self.flush_pending_chunk();

        if self.is_cancelled() {
            match &self.backend {
                WorkerScopeBackend::Pooled { job, .. } => {
                    job.cancelled.store(true, Ordering::Release);
                }
                WorkerScopeBackend::Inline { cancelled, .. } => {
                    cancelled.set(true);
                }
            }
            return None;
        }

        if self.is_deadline_expired() {
            match &self.backend {
                WorkerScopeBackend::Pooled { job, .. } => {
                    job.deadline_expired.store(true, Ordering::Release);
                }
                WorkerScopeBackend::Inline {
                    deadline_expired, ..
                } => {
                    deadline_expired.set(true);
                }
            }
            return None;
        }

        match &self.backend {
            WorkerScopeBackend::Pooled {
                pool,
                job,
                first_chunk,
            } => {
                if let Some(desc) = first_chunk.take() {
                    self.pending_units
                        .set(desc.end.saturating_sub(desc.start));
                    self.last_chunk_start.set(Some(Instant::now()));
                    return Some((desc.start, desc.end));
                }

                if pool.shutdown_flag.load(Ordering::Acquire) {
                    return None;
                }

                if pool.has_higher_priority_pending_for(
                    job.priority.tier_rank,
                    job.priority.exec_lane_priority,
                    job.priority.stage_finish_rank,
                    job.priority.stream_weight,
                ) {
                    self.yielded_to_higher_priority.set(true);
                    job.tier_yield_count.fetch_add(1, Ordering::Relaxed);
                    pool.tier_yield_count.fetch_add(1, Ordering::Relaxed);
                    return None;
                }

                let desc_idx = job.next_descriptor.fetch_add(1, Ordering::AcqRel);
                if let Some(&desc) = job.descriptors.get(desc_idx) {
                    if desc_idx + 1 >= job.descriptors.len() {
                        job.closed_for_claims.store(true, Ordering::Release);
                    }
                    self.pending_units
                        .set(desc.end.saturating_sub(desc.start));
                    self.last_chunk_start.set(Some(Instant::now()));
                    Some((desc.start, desc.end))
                } else {
                    job.closed_for_claims.store(true, Ordering::Release);
                    None
                }
            }
            WorkerScopeBackend::Inline {
                total_units,
                step,
                next_start,
                ..
            } => {
                let start = next_start.get();
                if start >= *total_units {
                    return None;
                }
                let end = (start + *step).min(*total_units);
                next_start.set(end);
                self.pending_units.set(end - start);
                self.last_chunk_start.set(Some(Instant::now()));
                Some((start, end))
            }
        }
    }
}

impl Drop for FlatWorkerScope<'_> {
    #[inline]
    fn drop(&mut self) {
        self.flush_pending_chunk();
    }
}

struct FlatJob {
    job_id: u64,
    priority: JobPriorityKey,
    total_units: usize,
    max_concurrency: usize,
    descriptors: Vec<ChunkDescriptor>,
    next_descriptor: AtomicUsize,
    completed_units: AtomicUsize,
    in_flight_chunks: AtomicUsize,
    queued_in_heap: AtomicBool,
    closed_for_claims: AtomicBool,
    cancelled: AtomicBool,
    deadline_expired: AtomicBool,
    cancel: Arc<AtomicBool>,
    deadline: Option<Instant>,
    submitted_at: Instant,
    first_started_us: AtomicU64,
    cancel_waste_us: AtomicU64,
    tier_yield_count: AtomicU64,
    completion_lock: Mutex<bool>,
    completion_cv: Condvar,
    work: FlatJobWork,
}

impl FlatJob {
    #[allow(clippy::too_many_arguments)]
    fn new(
        job_id: u64,
        priority: JobPriorityKey,
        total_units: usize,
        chunk_size: usize,
        max_concurrency: Option<usize>,
        cancel: Arc<AtomicBool>,
        deadline: Option<Instant>,
        work: FlatJobWork,
    ) -> Arc<Self> {
        let step = chunk_size.max(1);
        let num_chunks = if total_units == 0 {
            0
        } else {
            total_units.div_ceil(step)
        };
        let mut descriptors = Vec::with_capacity(num_chunks);
        let mut start = 0usize;
        while start < total_units {
            let end = (start + step).min(total_units);
            descriptors.push(ChunkDescriptor { start, end });
            start = end;
        }
        Arc::new(Self {
            job_id,
            priority,
            total_units,
            max_concurrency: max_concurrency.unwrap_or(usize::MAX).max(1),
            descriptors,
            next_descriptor: AtomicUsize::new(0),
            completed_units: AtomicUsize::new(0),
            in_flight_chunks: AtomicUsize::new(0),
            queued_in_heap: AtomicBool::new(false),
            closed_for_claims: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
            deadline_expired: AtomicBool::new(false),
            cancel,
            deadline,
            submitted_at: Instant::now(),
            first_started_us: AtomicU64::new(u64::MAX),
            cancel_waste_us: AtomicU64::new(0),
            tier_yield_count: AtomicU64::new(0),
            completion_lock: Mutex::new(false),
            completion_cv: Condvar::new(),
            work,
        })
    }

    #[inline]
    fn is_cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }

    #[inline]
    fn is_deadline_expired(&self) -> bool {
        self.deadline.is_some_and(|d| Instant::now() >= d)
    }

    #[inline]
    fn mark_started_if_first(&self) {
        if self.first_started_us.load(Ordering::Relaxed) == u64::MAX {
            let wait_us =
                u64::try_from(self.submitted_at.elapsed().as_micros()).unwrap_or(u64::MAX - 1);
            let _ = self.first_started_us.compare_exchange(
                u64::MAX,
                wait_us,
                Ordering::AcqRel,
                Ordering::Relaxed,
            );
        }
    }

    #[inline]
    fn signal_complete(&self) {
        let mut done = self
            .completion_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !*done {
            *done = true;
            self.completion_cv.notify_all();
        }
    }

    fn build_summary(&self) -> FlatJobSummary {
        let wait_raw = self.first_started_us.load(Ordering::Acquire);
        let worker_wait_us = if wait_raw == u64::MAX {
            0
        } else {
            wait_raw
        };
        let total_wall_us =
            u64::try_from(self.submitted_at.elapsed().as_micros()).unwrap_or(u64::MAX);
        FlatJobSummary {
            job_id: self.job_id,
            total_units: self.total_units,
            completed_units: self.completed_units.load(Ordering::Acquire),
            cancelled: self.cancelled.load(Ordering::Acquire) || self.is_cancelled(),
            deadline_expired: self.deadline_expired.load(Ordering::Acquire),
            worker_wait_us,
            exec_wall_us: total_wall_us.saturating_sub(worker_wait_us),
            cancel_waste_us: self.cancel_waste_us.load(Ordering::Acquire),
            tier_yield_count: self.tier_yield_count.load(Ordering::Acquire),
        }
    }
}

struct PrioritizedJob(Arc<FlatJob>);

impl PartialEq for PrioritizedJob {
    fn eq(&self, other: &Self) -> bool {
        self.0.priority == other.0.priority
    }
}

impl Eq for PrioritizedJob {}

impl PartialOrd for PrioritizedJob {
    fn partial_cmp(&self, other: &Self) -> Option<CmpOrdering> {
        Some(self.cmp(other))
    }
}

impl Ord for PrioritizedJob {
    fn cmp(&self, other: &Self) -> CmpOrdering {
        self.0.priority.cmp(&other.0.priority)
    }
}

struct PoolQueueState {
    runnable: BinaryHeap<PrioritizedJob>,
    shutdown: bool,
}

struct FlatPoolInner {
    pool_id: u64,
    kind: ComputePoolKind,
    thread_count: usize,
    queue_lock: Mutex<PoolQueueState>,
    queue_cv: Condvar,
    top_queued_priority_rank: AtomicU64,
    shutdown_flag: AtomicBool,
    next_submit_seq: AtomicU64,
    hot_tracker: Arc<HotActivityTracker>,
    bulk_policy: BulkYieldPolicy,
    nested_reject_count: AtomicU64,
    tier_yield_count: AtomicU64,
    bulk_min_progress_grants: AtomicU64,
}

impl FlatPoolInner {
    #[inline]
    fn refresh_top_priority_hint(&self, q: &PoolQueueState) {
        let rank = q
            .runnable
            .peek()
            .map(|PrioritizedJob(j)| {
                pack_priority_rank(
                    j.priority.tier_rank,
                    j.priority.exec_lane_priority,
                    j.priority.stage_finish_rank,
                    j.priority.stream_weight,
                )
            })
            .unwrap_or(0);
        self.top_queued_priority_rank.store(rank, Ordering::Release);
    }

    #[inline]
    fn has_higher_priority_pending_for(
        &self,
        tier_rank: u8,
        exec_lane_priority: u8,
        stage_finish_rank: u8,
        stream_weight: u32,
    ) -> bool {
        if self.kind == ComputePoolKind::Bulk && self.hot_tracker.is_hot_active() {
            return true;
        }
        let my_rank = pack_priority_rank(
            tier_rank,
            exec_lane_priority,
            stage_finish_rank,
            stream_weight.max(1),
        );
        if self.top_queued_priority_rank.load(Ordering::Acquire) <= my_rank {
            return false;
        }
        let q = self.queue_lock.lock().unwrap_or_else(|e| e.into_inner());
        q.runnable.iter().any(|PrioritizedJob(other)| {
            let other_rank = pack_priority_rank(
                other.priority.tier_rank,
                other.priority.exec_lane_priority,
                other.priority.stage_finish_rank,
                other.priority.stream_weight,
            );
            other_rank > my_rank
                && !other.closed_for_claims.load(Ordering::Acquire)
                && !other.is_cancelled()
                && !other.is_deadline_expired()
                && other.in_flight_chunks.load(Ordering::Acquire) < other.max_concurrency
        })
    }

    fn worker_loop(self: Arc<Self>) {
        let _identity = PoolThreadIdentityGuard::enter(self.pool_id, self.kind);
        let mut last_bulk_progress = Instant::now();
        let mut was_idle = true;

        loop {
            // Wait until either work exists or shutdown is requested.
            let should_continue = {
                let mut q = self.queue_lock.lock().unwrap_or_else(|e| e.into_inner());
                while q.runnable.is_empty() && !q.shutdown {
                    was_idle = true;
                    q = self.queue_cv.wait(q).unwrap_or_else(|e| e.into_inner());
                }
                !(q.runnable.is_empty() && q.shutdown)
            };
            if !should_continue {
                break;
            }

            if was_idle {
                last_bulk_progress = Instant::now();
                was_idle = false;
            }

            // Bulk bounded yield + minimum progress guarantee while Hot work is active.
            if self.kind == ComputePoolKind::Bulk && self.hot_tracker.is_hot_active() {
                let min_interval = Duration::from_millis(self.bulk_policy.min_progress_interval_ms);
                let max_slice =
                    Duration::from_millis(self.bulk_policy.max_yield_slice_ms.max(1));

                loop {
                    let should_retire_or_empty = {
                        let q = self.queue_lock.lock().unwrap_or_else(|e| e.into_inner());
                        if q.shutdown {
                            true
                        } else if let Some(PrioritizedJob(top)) = q.runnable.peek() {
                            // Never sleep yielding on behalf of a job that is already closed,
                            // cancelled, or deadline-expired.
                            top.closed_for_claims.load(Ordering::Acquire)
                                || top.is_cancelled()
                                || top.is_deadline_expired()
                        } else {
                            true
                        }
                    };
                    if should_retire_or_empty {
                        break;
                    }
                    if !self.hot_tracker.is_hot_active() {
                        break;
                    }
                    let elapsed = last_bulk_progress.elapsed();
                    if elapsed >= min_interval {
                        self.bulk_min_progress_grants
                            .fetch_add(1, Ordering::Relaxed);
                        break;
                    }
                    let remaining = min_interval.saturating_sub(elapsed);
                    let wait_for = remaining.min(max_slice);
                    self.tier_yield_count.fetch_add(1, Ordering::Relaxed);
                    // Attribute yield to top runnable bulk job if present.
                    {
                        let q = self.queue_lock.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(PrioritizedJob(top)) = q.runnable.peek() {
                            top.tier_yield_count.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    self.hot_tracker.wait_until_idle(wait_for);
                }
            }

            // Pop highest-priority runnable chunk under the queue lock.
            let claimed: Option<(Arc<FlatJob>, ChunkDescriptor)> = {
                let mut q = self.queue_lock.lock().unwrap_or_else(|e| e.into_inner());
                let res = loop {
                    if let Some(PrioritizedJob(job)) = q.runnable.pop() {
                        job.queued_in_heap.store(false, Ordering::Release);
                        if job.closed_for_claims.load(Ordering::Acquire) {
                            if job.in_flight_chunks.load(Ordering::Acquire) == 0 {
                                job.signal_complete();
                            }
                            continue;
                        }
                        if job.is_cancelled() {
                            job.cancelled.store(true, Ordering::Release);
                            job.closed_for_claims.store(true, Ordering::Release);
                            if job.in_flight_chunks.load(Ordering::Acquire) == 0 {
                                job.signal_complete();
                            }
                            continue;
                        }
                        if job.is_deadline_expired() {
                            job.deadline_expired.store(true, Ordering::Release);
                            job.closed_for_claims.store(true, Ordering::Release);
                            if job.in_flight_chunks.load(Ordering::Acquire) == 0 {
                                job.signal_complete();
                            }
                            continue;
                        }
                        let cur_in_flight = job.in_flight_chunks.load(Ordering::Acquire);
                        if cur_in_flight >= job.max_concurrency {
                            continue;
                        }

                        let desc_idx = job.next_descriptor.fetch_add(1, Ordering::AcqRel);
                        if let Some(&desc) = job.descriptors.get(desc_idx) {
                            let new_in_flight =
                                job.in_flight_chunks.fetch_add(1, Ordering::AcqRel) + 1;
                            job.mark_started_if_first();
                            if desc_idx + 1 < job.descriptors.len() {
                                if new_in_flight < job.max_concurrency {
                                    job.queued_in_heap.store(true, Ordering::Release);
                                    q.runnable.push(PrioritizedJob(Arc::clone(&job)));
                                }
                            } else {
                                job.closed_for_claims.store(true, Ordering::Release);
                            }
                            break Some((job, desc));
                        } else {
                            job.closed_for_claims.store(true, Ordering::Release);
                            if job.in_flight_chunks.load(Ordering::Acquire) == 0 {
                                job.signal_complete();
                            }
                            continue;
                        }
                    }

                    break None;
                };
                self.refresh_top_priority_hint(&q);
                res
            };

            let Some((job, desc)) = claimed else {
                continue;
            };

            // Execute claimed chunk (or worker-scoped chunk loop) outside the queue lock, tracking
            // hot activity strictly for Tier 0 (`CriticalCutover`) and Tier 1 (`HighPriority`) on
            // `Hot` pools so Tier 2 (`BestEffort`: PublicMempool & Claim) and Tier 3 (`BlockScan`)
            // never self-shed each other under R-29 `is_hot_in_flight()` checks.
            let _hot_guard = if self.kind == ComputePoolKind::Hot
                && job.priority.tier_rank <= ComputePriorityTier::HighPriority.rank()
            {
                Some(self.hot_tracker.enter_guard())
            } else {
                None
            };
            let was_cancelled_before = job.is_cancelled();
            if !was_cancelled_before {
                match &job.work {
                    FlatJobWork::PerChunk(work_fn) => {
                        let chunk_start = Instant::now();
                        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            work_fn(desc.start, desc.end);
                        }));
                        let units = desc.end.saturating_sub(desc.start);
                        job.completed_units.fetch_add(units, Ordering::AcqRel);
                        if job.is_cancelled() {
                            job.cancelled.store(true, Ordering::Release);
                            let elapsed_us = u64::try_from(chunk_start.elapsed().as_micros())
                                .unwrap_or(u64::MAX);
                            job.cancel_waste_us.fetch_add(elapsed_us, Ordering::Relaxed);
                        }
                    }
                    FlatJobWork::WorkerScoped(scoped_fn) => {
                        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            let scope = FlatWorkerScope::new_pooled(self.as_ref(), job.as_ref(), desc);
                            scoped_fn(&scope);
                        }));
                    }
                }
            } else {
                job.cancelled.store(true, Ordering::Release);
            }
            drop(_hot_guard);

            if self.kind == ComputePoolKind::Bulk {
                last_bulk_progress = Instant::now();
            }

            // Release in-flight chunk; re-enqueue capped/yielded jobs when concurrency frees or notify on finish.
            let should_notify = {
                let mut q = self.queue_lock.lock().unwrap_or_else(|e| e.into_inner());
                let prev = job.in_flight_chunks.fetch_sub(1, Ordering::AcqRel);
                let rem_in_flight = prev.saturating_sub(1);
                if job.closed_for_claims.load(Ordering::Acquire) {
                    rem_in_flight == 0
                } else if job.is_cancelled() {
                    job.cancelled.store(true, Ordering::Release);
                    job.closed_for_claims.store(true, Ordering::Release);
                    rem_in_flight == 0
                } else if job.is_deadline_expired() {
                    job.deadline_expired.store(true, Ordering::Release);
                    job.closed_for_claims.store(true, Ordering::Release);
                    rem_in_flight == 0
                } else if q.shutdown {
                    job.closed_for_claims.store(true, Ordering::Release);
                    rem_in_flight == 0
                } else {
                    let next_d = job.next_descriptor.load(Ordering::Acquire);
                    if next_d < job.descriptors.len() {
                        if rem_in_flight < job.max_concurrency
                            && !job.queued_in_heap.swap(true, Ordering::AcqRel)
                        {
                            q.runnable.push(PrioritizedJob(Arc::clone(&job)));
                            self.refresh_top_priority_hint(&q);
                            self.queue_cv.notify_one();
                        }
                        false
                    } else {
                        job.closed_for_claims.store(true, Ordering::Release);
                        rem_in_flight == 0
                    }
                }
            };
            if should_notify {
                job.signal_complete();
            }
        }
    }

    fn enqueue_job(&self, job: Arc<FlatJob>) -> Result<(), ComputePoolError> {
        let mut q = self.queue_lock.lock().unwrap_or_else(|e| e.into_inner());
        if q.shutdown {
            return Err(ComputePoolError::PoolShutdown);
        }
        job.queued_in_heap.store(true, Ordering::Release);
        q.runnable.push(PrioritizedJob(job));
        self.refresh_top_priority_hint(&q);
        self.queue_cv.notify_all();
        Ok(())
    }

    fn wait_for_job_completion(
        &self,
        job: &Arc<FlatJob>,
        external_cancel: Option<&AtomicBool>,
    ) -> FlatJobSummary {
        let poll_slice = if external_cancel.is_some() {
            Duration::from_micros(50)
        } else {
            Duration::from_millis(1)
        };
        let mut done = job
            .completion_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        while !*done {
            if external_cancel.is_some_and(|ext| ext.load(Ordering::Acquire)) {
                job.cancel.store(true, Ordering::Release);
            }
            // Check fast O(1) abort for queued jobs whose cancel token or deadline fired while
            // workers are busy on higher-priority jobs.
            let cancelled = job.is_cancelled();
            let expired = job.is_deadline_expired();
            if cancelled || expired {
                drop(done);
                let finished_now = {
                    let _q = self.queue_lock.lock().unwrap_or_else(|e| e.into_inner());
                    if cancelled {
                        job.cancelled.store(true, Ordering::Release);
                    }
                    if expired {
                        job.deadline_expired.store(true, Ordering::Release);
                    }
                    job.closed_for_claims.store(true, Ordering::Release);
                    job.in_flight_chunks.load(Ordering::Acquire) == 0
                };
                if finished_now {
                    job.signal_complete();
                }
                done = job
                    .completion_lock
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if *done {
                    break;
                }
            }

            let wait_for = match job.deadline {
                Some(d) => match d.checked_duration_since(Instant::now()) {
                    Some(rem) if !rem.is_zero() => rem.min(poll_slice),
                    _ => Duration::from_micros(50),
                },
                None => poll_slice,
            };
            let (next_done, _) = job
                .completion_cv
                .wait_timeout(done, wait_for)
                .unwrap_or_else(|e| e.into_inner());
            done = next_done;
        }
        job.build_summary()
    }
}

/// Flat non-nesting priority worker pool (`mev-hot-*` or `mev-bulk-*`).
pub struct FlatComputePool {
    inner: Arc<FlatPoolInner>,
    workers: Mutex<Vec<JoinHandle<()>>>,
}

impl FlatComputePool {
    /// Creates an isolated custom pool (ideal for hermetic unit tests such as `HOT=1, BULK=1`).
    pub fn new_custom(prefix: impl Into<String>, kind: ComputePoolKind, threads: usize) -> Arc<Self> {
        Self::new_custom_with_bulk_policy(
            prefix,
            kind,
            threads,
            HotActivityTracker::new(),
            BulkYieldPolicy::default(),
        )
    }

    /// Creates an isolated custom pool sharing an explicit [`HotActivityTracker`] and
    /// [`BulkYieldPolicy`].
    pub fn new_custom_with_bulk_policy(
        prefix: impl Into<String>,
        kind: ComputePoolKind,
        threads: usize,
        hot_tracker: Arc<HotActivityTracker>,
        bulk_policy: BulkYieldPolicy,
    ) -> Arc<Self> {
        let pool_id = NEXT_FLAT_POOL_ID.fetch_add(1, Ordering::Relaxed);
        let thread_count = threads.max(1);
        let prefix_raw = prefix.into();
        let normalized_prefix = if prefix_raw.ends_with('-') {
            prefix_raw
        } else {
            format!("{prefix_raw}-")
        };

        let inner = Arc::new(FlatPoolInner {
            pool_id,
            kind,
            thread_count,
            queue_lock: Mutex::new(PoolQueueState {
                runnable: BinaryHeap::new(),
                shutdown: false,
            }),
            queue_cv: Condvar::new(),
            top_queued_priority_rank: AtomicU64::new(0),
            shutdown_flag: AtomicBool::new(false),
            next_submit_seq: AtomicU64::new(1),
            hot_tracker,
            bulk_policy,
            nested_reject_count: AtomicU64::new(0),
            tier_yield_count: AtomicU64::new(0),
            bulk_min_progress_grants: AtomicU64::new(0),
        });

        let mut handles = Vec::with_capacity(thread_count);
        for idx in 0..thread_count {
            let worker_inner = Arc::clone(&inner);
            let name = format!("{normalized_prefix}{idx}");
            let handle = thread::Builder::new()
                .name(name)
                .spawn(move || worker_inner.worker_loop())
                .expect("failed to spawn FlatComputePool worker thread");
            handles.push(handle);
        }

        Arc::new(Self {
            inner,
            workers: Mutex::new(handles),
        })
    }

    #[inline]
    pub fn pool_id(&self) -> u64 {
        self.inner.pool_id
    }

    #[inline]
    pub fn kind(&self) -> ComputePoolKind {
        self.inner.kind
    }

    #[inline]
    pub fn thread_count(&self) -> usize {
        self.inner.thread_count
    }

    #[inline]
    pub fn hot_activity_tracker(&self) -> &Arc<HotActivityTracker> {
        &self.inner.hot_tracker
    }

    #[inline]
    pub fn nested_reject_count(&self) -> u64 {
        self.inner.nested_reject_count.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn tier_yield_count(&self) -> u64 {
        self.inner.tier_yield_count.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn bulk_min_progress_grants(&self) -> u64 {
        self.inner.bulk_min_progress_grants.load(Ordering::Relaxed)
    }

    /// Returns the number of jobs currently queued in the priority heap (useful for deterministic
    /// synchronization in tests and telemetry).
    #[inline]
    pub fn queued_job_count(&self) -> usize {
        self.inner
            .queue_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .runnable
            .len()
    }

    /// Returns `true` iff a strictly higher-priority runnable job is pending in this pool's
    /// priority queue (or active `Hot` work requires a `Bulk` worker to yield), evaluating the
    /// caller on [`DEFAULT_EXEC_LANE_PRIORITY`].
    ///
    /// Uses a lock-free atomic fast-path (`top_queued_priority_rank`) so steady-state chunk loops
    /// incur zero mutex overhead when no higher-priority work is pending (`C12.3A`).
    #[inline]
    pub fn has_higher_priority_pending(
        &self,
        tier: ComputePriorityTier,
        stage: ComputeStage,
        stream_weight: u32,
    ) -> bool {
        self.has_higher_priority_pending_for_lane(
            tier,
            DEFAULT_EXEC_LANE_PRIORITY,
            stage,
            stream_weight,
        )
    }

    /// Returns `true` iff a strictly higher-priority runnable job is pending in this pool's
    /// priority queue relative to `(tier, exec_lane_priority, stage, stream_weight)` (`C12.3C`).
    ///
    /// Immediately returns `true` when any [`EXEC_LANE_FAST_PATH`] job arrives while a worker is
    /// executing an [`EXEC_LANE_DEEP_TAIL`] job inside the same `tier`.
    #[inline]
    pub fn has_higher_priority_pending_for_lane(
        &self,
        tier: ComputePriorityTier,
        exec_lane_priority: u8,
        stage: ComputeStage,
        stream_weight: u32,
    ) -> bool {
        self.inner.has_higher_priority_pending_for(
            tier.rank(),
            normalize_exec_lane_priority(exec_lane_priority),
            stage.finish_rank(),
            stream_weight.max(1),
        )
    }

    /// Convenience wrapper around [`Self::has_higher_priority_pending_for_lane`] accepting a
    /// [`FlatExecHint`] (preserving `hint.exec_lane_priority`).
    #[inline]
    pub fn has_higher_priority_pending_for_hint(&self, hint: FlatExecHint) -> bool {
        self.has_higher_priority_pending_for_lane(
            hint.tier,
            hint.exec_lane_priority,
            hint.stage,
            hint.stream_weight,
        )
    }

    /// Returns `true` iff the calling OS thread is a worker belonging to THIS pool instance.
    #[inline]
    pub fn is_current_thread_in_pool(&self) -> bool {
        CURRENT_FLAT_POOL_INFO.with(|cell| cell.get().map(|(id, _)| id))
            == Some(self.inner.pool_id)
    }

    #[inline]
    fn check_no_nesting(&self) -> Result<(), ComputePoolError> {
        if self.is_current_thread_in_pool() {
            self.inner
                .nested_reject_count
                .fetch_add(1, Ordering::Relaxed);
            return Err(ComputePoolError::NestedSubmissionForbidden);
        }
        Ok(())
    }

    /// Submits a contiguous range `[0..total_units)` partitioned into owned chunk descriptors of
    /// size `chunk_size` and waits for completion, cancellation, or deadline expiry.
    ///
    /// Enforces release-level no-nesting (`ComputePoolError::NestedSubmissionForbidden`).
    pub fn submit_flat_range(
        &self,
        spec: FlatJobSpec,
        total_units: usize,
        chunk_size: usize,
        cancel: Arc<AtomicBool>,
        deadline: Option<Instant>,
        work_fn: impl Fn(usize, usize) + Send + Sync + 'static,
    ) -> Result<FlatJobSummary, ComputePoolError> {
        self.submit_flat_range_with_external_cancel(
            spec,
            total_units,
            chunk_size,
            cancel,
            None,
            deadline,
            work_fn,
        )
    }

    /// Same as [`Self::submit_flat_range`], additionally forwarding a borrowed caller-side
    /// `external_cancel` flag into the owned `cancel` token in pure safe Rust (`<= 50µs` wake).
    #[allow(clippy::too_many_arguments)]
    pub fn submit_flat_range_with_external_cancel(
        &self,
        spec: FlatJobSpec,
        total_units: usize,
        chunk_size: usize,
        cancel: Arc<AtomicBool>,
        external_cancel: Option<&AtomicBool>,
        deadline: Option<Instant>,
        work_fn: impl Fn(usize, usize) + Send + Sync + 'static,
    ) -> Result<FlatJobSummary, ComputePoolError> {
        self.check_no_nesting()?;
        {
            let q = self
                .inner
                .queue_lock
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if q.shutdown {
                return Err(ComputePoolError::PoolShutdown);
            }
        }
        if external_cancel.is_some_and(|ext| ext.load(Ordering::Acquire)) {
            cancel.store(true, Ordering::Release);
        }
        if cancel.load(Ordering::Acquire) {
            return Err(ComputePoolError::Cancelled);
        }
        if total_units == 0 {
            return Ok(FlatJobSummary {
                job_id: spec.job_id,
                total_units: 0,
                completed_units: 0,
                cancelled: false,
                deadline_expired: deadline.is_some_and(|d| Instant::now() >= d),
                worker_wait_us: 0,
                exec_wall_us: 0,
                cancel_waste_us: 0,
                tier_yield_count: 0,
            });
        }

        let seq = self.inner.next_submit_seq.fetch_add(1, Ordering::Relaxed);
        let priority = JobPriorityKey {
            tier_rank: spec.tier.rank(),
            exec_lane_priority: normalize_exec_lane_priority(spec.exec_lane_priority),
            stage_finish_rank: spec.stage.finish_rank(),
            stream_weight: spec.stream_weight.max(1),
            submit_seq: seq,
        };
        let job = FlatJob::new(
            spec.job_id,
            priority,
            total_units,
            chunk_size.max(1),
            spec.max_concurrency,
            cancel,
            deadline,
            FlatJobWork::PerChunk(Arc::new(work_fn)),
        );
        self.inner.enqueue_job(Arc::clone(&job))?;
        Ok(self
            .inner
            .wait_for_job_completion(&job, external_cancel))
    }

    /// Submits a contiguous range `[0..total_units)` using a **job-scoped worker-persistent
    /// workspace** (`C12.3A`): each worker thread joining the job invokes `work_fn(&scope)` ONCE,
    /// initializes its stack-scoped workspace (`MdbxBatchTx`, `CacheDB`, `DirtyEvm`/`R3aEvm`,
    /// `WorkerFxCache`) once, and loops claiming contiguous micro-chunks via
    /// `scope.claim_next_chunk()` while `!cancelled && !deadline && !has_higher_priority_pending`.
    ///
    /// On job exit, cancellation, deadline expiry, or higher-priority yield, `claim_next_chunk()`
    /// returns `None` so the worker deterministically drops its workspace immediately (ZERO TLS
    /// leaks and ZERO pinned MDBX read txns across jobs/blocks!).
    pub fn submit_flat_range_worker_scoped(
        &self,
        spec: FlatJobSpec,
        total_units: usize,
        chunk_size: usize,
        cancel: Arc<AtomicBool>,
        deadline: Option<Instant>,
        work_fn: impl Fn(&FlatWorkerScope<'_>) + Send + Sync + 'static,
    ) -> Result<FlatJobSummary, ComputePoolError> {
        self.submit_flat_range_worker_scoped_with_external_cancel(
            spec,
            total_units,
            chunk_size,
            cancel,
            None,
            deadline,
            work_fn,
        )
    }

    /// Same as [`Self::submit_flat_range_worker_scoped`], additionally forwarding a borrowed
    /// caller-side `external_cancel` flag into the owned `cancel` token (`<= 50µs` wake).
    #[allow(clippy::too_many_arguments)]
    pub fn submit_flat_range_worker_scoped_with_external_cancel(
        &self,
        spec: FlatJobSpec,
        total_units: usize,
        chunk_size: usize,
        cancel: Arc<AtomicBool>,
        external_cancel: Option<&AtomicBool>,
        deadline: Option<Instant>,
        work_fn: impl Fn(&FlatWorkerScope<'_>) + Send + Sync + 'static,
    ) -> Result<FlatJobSummary, ComputePoolError> {
        self.check_no_nesting()?;
        {
            let q = self
                .inner
                .queue_lock
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if q.shutdown {
                return Err(ComputePoolError::PoolShutdown);
            }
        }
        if external_cancel.is_some_and(|ext| ext.load(Ordering::Acquire)) {
            cancel.store(true, Ordering::Release);
        }
        if cancel.load(Ordering::Acquire) {
            return Err(ComputePoolError::Cancelled);
        }
        if total_units == 0 {
            return Ok(FlatJobSummary {
                job_id: spec.job_id,
                total_units: 0,
                completed_units: 0,
                cancelled: false,
                deadline_expired: deadline.is_some_and(|d| Instant::now() >= d),
                worker_wait_us: 0,
                exec_wall_us: 0,
                cancel_waste_us: 0,
                tier_yield_count: 0,
            });
        }

        let seq = self.inner.next_submit_seq.fetch_add(1, Ordering::Relaxed);
        let priority = JobPriorityKey {
            tier_rank: spec.tier.rank(),
            exec_lane_priority: normalize_exec_lane_priority(spec.exec_lane_priority),
            stage_finish_rank: spec.stage.finish_rank(),
            stream_weight: spec.stream_weight.max(1),
            submit_seq: seq,
        };
        let job = FlatJob::new(
            spec.job_id,
            priority,
            total_units,
            chunk_size.max(1),
            spec.max_concurrency,
            cancel,
            deadline,
            FlatJobWork::WorkerScoped(Arc::new(work_fn)),
        );
        self.inner.enqueue_job(Arc::clone(&job))?;
        Ok(self
            .inner
            .wait_for_job_completion(&job, external_cancel))
    }

    /// Submits an immutable `Vec<T>` partitioned into contiguous chunks and returns results in
    /// **exact deterministic input index order** (`Vec<Option<R>>`) across `1/2/4/8` threads.
    pub fn submit_flat_items<T: Send + Sync + 'static, R: Send + 'static>(
        &self,
        spec: FlatJobSpec,
        items: Vec<T>,
        chunk_size: usize,
        cancel: Arc<AtomicBool>,
        deadline: Option<Instant>,
        work_fn: impl Fn(usize, &T) -> R + Send + Sync + 'static,
    ) -> Result<FlatItemsOutput<R>, ComputePoolError> {
        self.submit_flat_items_with_external_cancel(
            spec, items, chunk_size, cancel, None, deadline, work_fn,
        )
    }

    /// Same as [`Self::submit_flat_items`], forwarding a borrowed caller-side `external_cancel`.
    #[allow(clippy::too_many_arguments)]
    pub fn submit_flat_items_with_external_cancel<T: Send + Sync + 'static, R: Send + 'static>(
        &self,
        spec: FlatJobSpec,
        items: Vec<T>,
        chunk_size: usize,
        cancel: Arc<AtomicBool>,
        external_cancel: Option<&AtomicBool>,
        deadline: Option<Instant>,
        work_fn: impl Fn(usize, &T) -> R + Send + Sync + 'static,
    ) -> Result<FlatItemsOutput<R>, ComputePoolError> {
        let total_units = items.len();
        let step = chunk_size.max(1);
        if total_units == 0 {
            let summary = self.submit_flat_range_with_external_cancel(
                spec,
                0,
                step,
                cancel,
                external_cancel,
                deadline,
                |_, _| {},
            )?;
            return Ok(FlatItemsOutput {
                results: Vec::new(),
                summary,
            });
        }

        let num_chunks = total_units.div_ceil(step);
        let items_arc = Arc::new(items);
        let chunk_outputs: ChunkOutputSlots<R> = Arc::new(
            (0..num_chunks)
                .map(|_| Mutex::new(Vec::new()))
                .collect(),
        );
        let actual_completed = Arc::new(AtomicUsize::new(0));
        let work_arc = Arc::new(work_fn);
        let cancel_inner = Arc::clone(&cancel);
        let items_for_work = Arc::clone(&items_arc);
        let outputs_for_work = Arc::clone(&chunk_outputs);
        let completed_for_work = Arc::clone(&actual_completed);

        let mut summary = self.submit_flat_range_with_external_cancel(
            spec,
            total_units,
            step,
            cancel,
            external_cancel,
            deadline,
            move |start, end| {
                let mut local = Vec::with_capacity(end.saturating_sub(start));
                for idx in start..end {
                    if cancel_inner.load(Ordering::Acquire) {
                        break;
                    }
                    if deadline.is_some_and(|d| Instant::now() >= d) {
                        break;
                    }
                    let val = work_arc(idx, &items_for_work[idx]);
                    local.push((idx, val));
                }
                let produced = local.len();
                if produced > 0 {
                    let chunk_idx = start / step;
                    let mut slot = outputs_for_work[chunk_idx]
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    *slot = local;
                    completed_for_work.fetch_add(produced, Ordering::AcqRel);
                }
            },
        )?;

        summary.completed_units = actual_completed.load(Ordering::Acquire);

        let mut results: Vec<Option<R>> = (0..total_units).map(|_| None).collect();
        for chunk_mutex in chunk_outputs.iter() {
            let mut entries = chunk_mutex.lock().unwrap_or_else(|e| e.into_inner());
            for (idx, val) in entries.drain(..) {
                if idx < results.len() {
                    results[idx] = Some(val);
                }
            }
        }

        Ok(FlatItemsOutput { results, summary })
    }

    /// Executes a single closure on this flat pool in priority order and returns its result.
    pub fn run_single<R: Send + 'static>(
        &self,
        spec: FlatJobSpec,
        cancel: Arc<AtomicBool>,
        work_fn: impl FnOnce() -> R + Send + 'static,
    ) -> Result<R, ComputePoolError> {
        self.run_single_with_summary_and_external_cancel(spec, cancel, None, work_fn)
            .map(|(val, _)| val)
    }

    /// Executes a single closure on this flat pool and returns `(result, FlatJobSummary)` so
    /// callers capture real `worker_wait_us`.
    pub fn run_single_with_summary<R: Send + 'static>(
        &self,
        spec: FlatJobSpec,
        cancel: Arc<AtomicBool>,
        work_fn: impl FnOnce() -> R + Send + 'static,
    ) -> Result<(R, FlatJobSummary), ComputePoolError> {
        self.run_single_with_summary_and_external_cancel(spec, cancel, None, work_fn)
    }

    /// Same as [`Self::run_single_with_summary`], forwarding a borrowed caller-side
    /// `external_cancel` flag into `cancel` without unsafe code.
    pub fn run_single_with_summary_and_external_cancel<R: Send + 'static>(
        &self,
        spec: FlatJobSpec,
        cancel: Arc<AtomicBool>,
        external_cancel: Option<&AtomicBool>,
        work_fn: impl FnOnce() -> R + Send + 'static,
    ) -> Result<(R, FlatJobSummary), ComputePoolError> {
        self.check_no_nesting()?;
        if external_cancel.is_some_and(|ext| ext.load(Ordering::Acquire)) {
            cancel.store(true, Ordering::Release);
        }
        if cancel.load(Ordering::Acquire) {
            return Err(ComputePoolError::Cancelled);
        }

        let work_slot = Arc::new(Mutex::new(Some(work_fn)));
        let result_slot: Arc<Mutex<Option<R>>> = Arc::new(Mutex::new(None));
        let work_for_closure = Arc::clone(&work_slot);
        let result_for_closure = Arc::clone(&result_slot);

        let summary = self.submit_flat_range_with_external_cancel(
            spec,
            1,
            1,
            cancel,
            external_cancel,
            None,
            move |_, _| {
                let f = work_for_closure
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take();
                if let Some(func) = f {
                    let val = func();
                    let mut out = result_for_closure
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    *out = Some(val);
                }
            },
        )?;

        let value = result_slot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        match value {
            Some(v) => Ok((v, summary)),
            None => {
                if summary.cancelled {
                    Err(ComputePoolError::Cancelled)
                } else {
                    Err(ComputePoolError::PoolShutdown)
                }
            }
        }
    }

    /// Non-blocking fire-and-forget enqueue used by [`DelayedRetryQueue`] so neither the timer
    /// thread nor any worker thread ever blocks on job execution.
    pub(crate) fn enqueue_detached_single(
        &self,
        spec: FlatJobSpec,
        cancel: Arc<AtomicBool>,
        work_fn: impl FnOnce() + Send + 'static,
    ) -> Result<(), ComputePoolError> {
        let seq = self.inner.next_submit_seq.fetch_add(1, Ordering::Relaxed);
        let priority = JobPriorityKey {
            tier_rank: spec.tier.rank(),
            exec_lane_priority: normalize_exec_lane_priority(spec.exec_lane_priority),
            stage_finish_rank: spec.stage.finish_rank(),
            stream_weight: spec.stream_weight.max(1),
            submit_seq: seq,
        };
        let work_slot = Arc::new(Mutex::new(Some(work_fn)));
        let job = FlatJob::new(
            spec.job_id,
            priority,
            1,
            1,
            spec.max_concurrency,
            cancel,
            None,
            FlatJobWork::PerChunk(Arc::new(move |_, _| {
                if let Some(f) = work_slot
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                {
                    f();
                }
            })),
        );
        self.inner.enqueue_job(job)
    }

    /// Convenience wrapper scheduling a non-blocking delayed retry onto THIS pool via the
    /// process-wide [`shared_delayed_retry_queue()`] without sleeping any compute worker thread.
    pub fn schedule_delayed_retry<R: Send + 'static>(
        self: &Arc<Self>,
        spec: FlatJobSpec,
        delay: Duration,
        cancel: Arc<AtomicBool>,
        work_fn: impl FnOnce() -> R + Send + 'static,
    ) -> DelayedRetryWaiter<R> {
        shared_delayed_retry_queue().schedule_delayed_retry(
            Arc::clone(self),
            spec,
            delay,
            cancel,
            work_fn,
        )
    }

    /// Shuts down the pool cleanly and joins all worker threads (never called on global singletons).
    pub fn shutdown(&self) {
        {
            let mut q = self
                .inner
                .queue_lock
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            q.shutdown = true;
            self.inner.shutdown_flag.store(true, Ordering::Release);
            while let Some(PrioritizedJob(job)) = q.runnable.pop() {
                job.closed_for_claims.store(true, Ordering::Release);
                if job.in_flight_chunks.load(Ordering::Acquire) == 0 {
                    job.signal_complete();
                }
            }
            self.inner.refresh_top_priority_hint(&q);
            self.inner.queue_cv.notify_all();
        }
        let handles: Vec<JoinHandle<()>> = {
            let mut w = self.workers.lock().unwrap_or_else(|e| e.into_inner());
            std::mem::take(&mut *w)
        };
        let current_id = thread::current().id();
        for h in handles {
            if h.thread().id() != current_id {
                let _ = h.join();
            }
        }
    }
}

impl Drop for FlatComputePool {
    fn drop(&mut self) {
        self.shutdown();
    }
}

static SHARED_FLAT_HOT_POOL: OnceLock<Arc<FlatComputePool>> = OnceLock::new();
static SHARED_FLAT_BULK_POOL: OnceLock<Arc<FlatComputePool>> = OnceLock::new();

/// Process-wide singleton `Hot` flat compute pool (`mev-hot-{i}`).
pub fn shared_flat_hot_pool() -> &'static Arc<FlatComputePool> {
    SHARED_FLAT_HOT_POOL.get_or_init(|| {
        let budget = resolved_machine_compute_budget();
        FlatComputePool::new_custom_with_bulk_policy(
            ComputePoolKind::Hot.thread_prefix(),
            ComputePoolKind::Hot,
            budget.hot_threads,
            Arc::clone(shared_hot_activity_tracker()),
            BulkYieldPolicy::default(),
        )
    })
}

/// Non-initializing probe returning `Some` ONLY if [`shared_flat_hot_pool()`] has already been
/// initialized (allows metrics snapshots & Sub-Commit A guards without spawning OS threads).
pub fn shared_flat_hot_pool_if_initialized() -> Option<&'static Arc<FlatComputePool>> {
    SHARED_FLAT_HOT_POOL.get()
}

/// Process-wide singleton `Bulk` flat compute pool (`mev-bulk-{i}`) sharing hot-activity tracking
/// with [`shared_flat_hot_pool()`].
pub fn shared_flat_bulk_pool() -> &'static Arc<FlatComputePool> {
    SHARED_FLAT_BULK_POOL.get_or_init(|| {
        let budget = resolved_machine_compute_budget();
        FlatComputePool::new_custom_with_bulk_policy(
            ComputePoolKind::Bulk.thread_prefix(),
            ComputePoolKind::Bulk,
            budget.bulk_threads,
            Arc::clone(shared_hot_activity_tracker()),
            BulkYieldPolicy::default(),
        )
    })
}

/// Non-initializing probe returning `Some` ONLY if [`shared_flat_bulk_pool()`] has already been
/// initialized.
pub fn shared_flat_bulk_pool_if_initialized() -> Option<&'static Arc<FlatComputePool>> {
    SHARED_FLAT_BULK_POOL.get()
}

// ---------------------------------------------------------------------------
// 4. Non-Blocking Delayed Retry Queue (`schedule_delayed_retry`)
// ---------------------------------------------------------------------------

/// Handle returned by [`DelayedRetryQueue::schedule_delayed_retry`] allowing callers to poll or
/// wait for the delayed retry result without ever sleeping any compute worker thread.
pub struct DelayedRetryWaiter<R> {
    state: DelayedRetryResultSlot<R>,
    cancel: Arc<AtomicBool>,
}

impl<R> DelayedRetryWaiter<R> {
    /// Non-blocking check returning `Some(result)` once the delayed retry has completed or been
    /// cancelled.
    pub fn try_take(&self) -> Option<Result<R, ComputePoolError>> {
        self.state
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }

    /// Blocks the calling (non-worker) thread until the delayed retry finishes or is cancelled.
    pub fn wait(self) -> Result<R, ComputePoolError> {
        let poll_slice = Duration::from_millis(2);
        let mut guard = self.state.0.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(res) = guard.take() {
                return res;
            }
            if self.cancel.load(Ordering::Acquire) {
                return Err(ComputePoolError::Cancelled);
            }
            let (next_guard, _) = self
                .state
                .1
                .wait_timeout(guard, poll_slice)
                .unwrap_or_else(|e| e.into_inner());
            guard = next_guard;
        }
    }

    /// Blocks up to `timeout` waiting for the delayed retry to finish.
    pub fn wait_timeout(&self, timeout: Duration) -> Option<Result<R, ComputePoolError>> {
        let deadline = Instant::now() + timeout;
        let poll_slice = Duration::from_millis(2);
        let mut guard = self.state.0.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(res) = guard.take() {
                return Some(res);
            }
            if self.cancel.load(Ordering::Acquire) {
                return Some(Err(ComputePoolError::Cancelled));
            }
            let rem = deadline.checked_duration_since(Instant::now())?;
            if rem.is_zero() {
                return None;
            }
            let (next_guard, _) = self
                .state
                .1
                .wait_timeout(guard, rem.min(poll_slice))
                .unwrap_or_else(|e| e.into_inner());
            guard = next_guard;
        }
    }
}

struct RetryDispatchGuard {
    dispatch_fn: Option<DelayedRetryDispatchFn>,
    inner: Arc<DelayedRetryInner>,
    cancel: Arc<AtomicBool>,
}

impl RetryDispatchGuard {
    fn complete(mut self, status: Result<(), ComputePoolError>) {
        if let Some(f) = self.dispatch_fn.take() {
            f(status);
        }
    }
}

impl Drop for RetryDispatchGuard {
    fn drop(&mut self) {
        if let Some(f) = self.dispatch_fn.take() {
            if self.cancel.load(Ordering::Acquire) {
                self.inner.cancelled_count.fetch_add(1, Ordering::Relaxed);
                f(Err(ComputePoolError::Cancelled));
            } else {
                f(Err(ComputePoolError::PoolShutdown));
            }
        }
    }
}

struct DelayedRetryEntry {
    due_at: Instant,
    seq: u64,
    target_pool: Arc<FlatComputePool>,
    spec: FlatJobSpec,
    cancel: Arc<AtomicBool>,
    dispatch_fn: DelayedRetryDispatchFn,
}

impl PartialEq for DelayedRetryEntry {
    fn eq(&self, other: &Self) -> bool {
        self.due_at == other.due_at && self.seq == other.seq
    }
}

impl Eq for DelayedRetryEntry {}

impl PartialOrd for DelayedRetryEntry {
    fn partial_cmp(&self, other: &Self) -> Option<CmpOrdering> {
        Some(self.cmp(other))
    }
}

impl Ord for DelayedRetryEntry {
    fn cmp(&self, other: &Self) -> CmpOrdering {
        self.due_at
            .cmp(&other.due_at)
            .then_with(|| self.seq.cmp(&other.seq))
    }
}

struct RetryTimerState {
    pending: BinaryHeap<Reverse<DelayedRetryEntry>>,
    shutdown: bool,
}

struct DelayedRetryInner {
    state_lock: Mutex<RetryTimerState>,
    state_cv: Condvar,
    next_seq: AtomicU64,
    scheduled_count: AtomicU64,
    executed_count: AtomicU64,
    cancelled_count: AtomicU64,
}

impl DelayedRetryInner {
    fn timer_loop(self: Arc<Self>) {
        loop {
            let ready_entry: Option<DelayedRetryEntry> = {
                let mut st = self.state_lock.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if let Some(Reverse(top)) = st.pending.peek() {
                        let now = Instant::now();
                        if top.due_at <= now {
                            break st.pending.pop().map(|r| r.0);
                        }
                        if st.shutdown {
                            break None;
                        }
                        let wait_for = top.due_at.saturating_duration_since(now);
                        let (next_st, _) = self
                            .state_cv
                            .wait_timeout(st, wait_for)
                            .unwrap_or_else(|e| e.into_inner());
                        st = next_st;
                        continue;
                    }
                    if st.shutdown {
                        break None;
                    }
                    st = self.state_cv.wait(st).unwrap_or_else(|e| e.into_inner());
                }
            };

            let Some(entry) = ready_entry else {
                break;
            };

            if entry.cancel.load(Ordering::Acquire) {
                self.cancelled_count.fetch_add(1, Ordering::Relaxed);
                (entry.dispatch_fn)(Err(ComputePoolError::Cancelled));
                continue;
            }

            let guard = RetryDispatchGuard {
                dispatch_fn: Some(entry.dispatch_fn),
                inner: Arc::clone(&self),
                cancel: Arc::clone(&entry.cancel),
            };
            let cancel_for_job = Arc::clone(&entry.cancel);
            let inner_for_job = Arc::clone(&self);
            let _ = entry.target_pool.enqueue_detached_single(
                entry.spec,
                entry.cancel,
                move || {
                    if cancel_for_job.load(Ordering::Acquire) {
                        inner_for_job.cancelled_count.fetch_add(1, Ordering::Relaxed);
                        guard.complete(Err(ComputePoolError::Cancelled));
                    } else {
                        inner_for_job.executed_count.fetch_add(1, Ordering::Relaxed);
                        guard.complete(Ok(()));
                    }
                },
            );
        }
    }
}

/// Lightweight non-blocking delayed retry queue releasing timed retry work back onto a target
/// [`FlatComputePool`] without ever sleeping any compute worker thread.
pub struct DelayedRetryQueue {
    inner: Arc<DelayedRetryInner>,
    timer_thread: Mutex<Option<JoinHandle<()>>>,
}

impl DelayedRetryQueue {
    /// Creates an isolated delayed retry queue with a single lightweight timer thread.
    pub fn new(thread_name: impl Into<String>) -> Arc<Self> {
        let inner = Arc::new(DelayedRetryInner {
            state_lock: Mutex::new(RetryTimerState {
                pending: BinaryHeap::new(),
                shutdown: false,
            }),
            state_cv: Condvar::new(),
            next_seq: AtomicU64::new(1),
            scheduled_count: AtomicU64::new(0),
            executed_count: AtomicU64::new(0),
            cancelled_count: AtomicU64::new(0),
        });
        let loop_inner = Arc::clone(&inner);
        let handle = thread::Builder::new()
            .name(thread_name.into())
            .spawn(move || loop_inner.timer_loop())
            .expect("failed to spawn DelayedRetryQueue timer thread");

        Arc::new(Self {
            inner,
            timer_thread: Mutex::new(Some(handle)),
        })
    }

    /// Schedules `work_fn` to be enqueued onto `target_pool` after `delay` WITHOUT sleeping the
    /// calling thread or any compute worker thread.
    pub fn schedule_delayed_retry<R: Send + 'static>(
        &self,
        target_pool: Arc<FlatComputePool>,
        spec: FlatJobSpec,
        delay: Duration,
        cancel: Arc<AtomicBool>,
        work_fn: impl FnOnce() -> R + Send + 'static,
    ) -> DelayedRetryWaiter<R> {
        let waiter_state: DelayedRetryResultSlot<R> =
            Arc::new((Mutex::new(None), Condvar::new()));
        let complete_state = Arc::clone(&waiter_state);

        if cancel.load(Ordering::Acquire) {
            self.inner.cancelled_count.fetch_add(1, Ordering::Relaxed);
            let mut slot = complete_state.0.lock().unwrap_or_else(|e| e.into_inner());
            *slot = Some(Err(ComputePoolError::Cancelled));
            complete_state.1.notify_all();
            return DelayedRetryWaiter {
                state: waiter_state,
                cancel,
            };
        }

        let seq = self.inner.next_seq.fetch_add(1, Ordering::Relaxed);
        let due_at = Instant::now() + delay;
        self.inner.scheduled_count.fetch_add(1, Ordering::Relaxed);
        let cancel_for_waiter = Arc::clone(&cancel);

        let entry = DelayedRetryEntry {
            due_at,
            seq,
            target_pool,
            spec,
            cancel,
            dispatch_fn: Box::new(move |status| {
                let outcome = match status {
                    Ok(()) => Ok(work_fn()),
                    Err(e) => Err(e),
                };
                let mut slot = complete_state.0.lock().unwrap_or_else(|e| e.into_inner());
                *slot = Some(outcome);
                complete_state.1.notify_all();
            }),
        };

        let mut st = self
            .inner
            .state_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if st.shutdown {
            drop(st);
            let mut slot = waiter_state.0.lock().unwrap_or_else(|e| e.into_inner());
            *slot = Some(Err(ComputePoolError::PoolShutdown));
            waiter_state.1.notify_all();
        } else {
            st.pending.push(Reverse(entry));
            self.inner.state_cv.notify_all();
        }

        DelayedRetryWaiter {
            state: waiter_state,
            cancel: cancel_for_waiter,
        }
    }

    #[inline]
    pub fn scheduled_count(&self) -> u64 {
        self.inner.scheduled_count.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn executed_count(&self) -> u64 {
        self.inner.executed_count.load(Ordering::Relaxed)
    }

    #[inline]
    pub fn cancelled_count(&self) -> u64 {
        self.inner.cancelled_count.load(Ordering::Relaxed)
    }

    /// Shuts down the timer thread cleanly, failing any remaining pending entries with
    /// [`ComputePoolError::PoolShutdown`].
    pub fn shutdown(&self) {
        let pending_entries: Vec<DelayedRetryEntry> = {
            let mut st = self
                .inner
                .state_lock
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.shutdown = true;
            let mut drained = Vec::new();
            while let Some(Reverse(e)) = st.pending.pop() {
                drained.push(e);
            }
            self.inner.state_cv.notify_all();
            drained
        };
        for entry in pending_entries {
            (entry.dispatch_fn)(Err(ComputePoolError::PoolShutdown));
        }
        let handle = self
            .timer_thread
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(h) = handle {
            if h.thread().id() != thread::current().id() {
                let _ = h.join();
            }
        }
    }
}

impl Drop for DelayedRetryQueue {
    fn drop(&mut self) {
        self.shutdown();
    }
}

static SHARED_DELAYED_RETRY_QUEUE: OnceLock<Arc<DelayedRetryQueue>> = OnceLock::new();

/// Process-wide singleton [`DelayedRetryQueue`] (`mev-retry-timer`).
pub fn shared_delayed_retry_queue() -> &'static Arc<DelayedRetryQueue> {
    SHARED_DELAYED_RETRY_QUEUE.get_or_init(|| DelayedRetryQueue::new("mev-retry-timer"))
}

/// Non-initializing probe returning `Some` ONLY if [`shared_delayed_retry_queue()`] has already
/// been initialized.
pub fn shared_delayed_retry_queue_if_initialized() -> Option<&'static Arc<DelayedRetryQueue>> {
    SHARED_DELAYED_RETRY_QUEUE.get()
}

// ---------------------------------------------------------------------------
// 5. Mandatory Regression Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    #[test]
    fn c12_2a_cgroup_ancestor_chain_and_machine_budget_scaling() {
        // 1. Pure parser unit tests: cgroup v2 `cpu.max`
        assert_eq!(parse_cgroup_v2_cpu_max("max 100000\n"), None);
        assert_eq!(parse_cgroup_v2_cpu_max("100000 100000\n"), Some(1.0));
        assert_eq!(parse_cgroup_v2_cpu_max("400000 100000"), Some(4.0));
        assert_eq!(parse_cgroup_v2_cpu_max("150000 100000"), Some(1.5));
        assert_eq!(parse_cgroup_v2_cpu_max("0 100000"), None);
        assert_eq!(parse_cgroup_v2_cpu_max("100000 0"), None);

        // 2. Pure parser unit tests: cgroup v1 `cfs_quota_us` / `cfs_period_us`
        assert_eq!(parse_cgroup_v1_quota_period("-1\n", "100000\n"), None);
        assert_eq!(parse_cgroup_v1_quota_period("200000", "100000"), Some(2.0));
        assert_eq!(parse_cgroup_v1_quota_period("50000", "100000"), Some(0.5));
        assert_eq!(parse_cgroup_v1_quota_period("100000", "0"), None);

        // 3. Pure parser unit tests: `Cpus_allowed_list` (both bare and full /proc/self/status)
        assert_eq!(parse_cpus_allowed_list("0-7"), Some(8));
        assert_eq!(parse_cpus_allowed_list("0-3,8-11"), Some(8));
        assert_eq!(parse_cpus_allowed_list("0,2,4"), Some(3));
        assert_eq!(
            parse_cpus_allowed_list("Name:\tmev-searcher\nCpus_allowed:\t0f\nCpus_allowed_list:\t0-3\n"),
            Some(4)
        );
        assert_eq!(parse_cpus_allowed_list("bad-input"), None);

        // 4. Ancestor-chain cgroup v2 minimum walk on real temp directory tree:
        //    root (max) -> parent_slice (quota=2.0) -> child_scope (quota=6.0) -> leaf (max)
        //    MUST pick the ancestor minimum (2.0), NOT the leaf's `max` or child's `6.0`!
        let unique = format!(
            "c12-2a-cgroup-test-{}-{}",
            std::process::id(),
            NEXT_FLAT_POOL_ID.fetch_add(1, Ordering::Relaxed)
        );
        let tmp_root = std::env::temp_dir().join(&unique);
        let v2_root = tmp_root.join("v2");
        let v2_leaf = v2_root.join("parent.slice").join("child.scope").join("leaf");
        std::fs::create_dir_all(&v2_leaf).expect("create mock cgroup v2 dirs");
        std::fs::write(v2_root.join("cpu.max"), "max 100000\n").unwrap();
        std::fs::write(
            v2_root.join("parent.slice").join("cpu.max"),
            "200000 100000\n",
        )
        .unwrap();
        std::fs::write(
            v2_root.join("parent.slice").join("child.scope").join("cpu.max"),
            "600000 100000\n",
        )
        .unwrap();
        std::fs::write(v2_leaf.join("cpu.max"), "max 100000\n").unwrap();

        let rel_v2 = parse_proc_self_cgroup_v2_relpath("0::/parent.slice/child.scope/leaf\n")
            .expect("parse v2 relpath");
        assert_eq!(rel_v2, "parent.slice/child.scope/leaf");
        let min_v2 = resolve_cgroup_v2_ancestor_min_quota(&v2_root, &rel_v2);
        assert_eq!(
            min_v2,
            Some(2.0),
            "ancestor chain must select minimum finite quota (2.0) from parent.slice"
        );

        // 5. Ancestor-chain cgroup v1 minimum walk:
        //    root (-1) -> kubepods (4.0) -> pod (1.0) -> container (-1) => MUST pick 1.0!
        let v1_root = tmp_root.join("v1");
        let v1_leaf = v1_root.join("kubepods").join("pod1").join("ctr1");
        std::fs::create_dir_all(&v1_leaf).expect("create mock cgroup v1 dirs");
        std::fs::write(v1_root.join("cpu.cfs_quota_us"), "-1\n").unwrap();
        std::fs::write(v1_root.join("cpu.cfs_period_us"), "100000\n").unwrap();
        std::fs::write(v1_root.join("kubepods").join("cpu.cfs_quota_us"), "400000\n").unwrap();
        std::fs::write(v1_root.join("kubepods").join("cpu.cfs_period_us"), "100000\n").unwrap();
        std::fs::write(
            v1_root.join("kubepods").join("pod1").join("cpu.cfs_quota_us"),
            "100000\n",
        )
        .unwrap();
        std::fs::write(
            v1_root.join("kubepods").join("pod1").join("cpu.cfs_period_us"),
            "100000\n",
        )
        .unwrap();
        std::fs::write(v1_leaf.join("cpu.cfs_quota_us"), "-1\n").unwrap();
        std::fs::write(v1_leaf.join("cpu.cfs_period_us"), "100000\n").unwrap();

        let rel_v1 = parse_proc_self_cgroup_v1_cpu_relpath(
            "3:memory:/kubepods/pod1/ctr1\n4:cpu,cpuacct:/kubepods/pod1/ctr1\n",
        )
        .expect("parse v1 relpath");
        assert_eq!(rel_v1, "kubepods/pod1/ctr1");
        let min_v1 = resolve_cgroup_v1_ancestor_min_quota(&v1_root, &rel_v1);
        assert_eq!(
            min_v1,
            Some(1.0),
            "cgroup v1 ancestor chain must select minimum finite quota (1.0) from pod1"
        );

        let _ = std::fs::remove_dir_all(&tmp_root);

        // 6. Machine budget scaling verification:
        //    (a) 1-core container -> hot=1, bulk=1, max_tier1=1 (NEVER oversubscribes!)
        let b1 = combine_machine_compute_budget(32, Some(32), Some(1.0), None, None);
        assert_eq!(b1.effective_cores, 1);
        assert_eq!(b1.hot_threads, 1);
        assert_eq!(b1.bulk_threads, 1);
        assert_eq!(b1.max_concurrent_tier1_frames, 1);

        //    (b) 4-vCPU container -> hot=3, bulk=1 (sum=4 <= 4, no oversubscribe)
        let b4 = combine_machine_compute_budget(8, Some(4), None, None, None);
        assert_eq!(b4.effective_cores, 4);
        assert_eq!(b4.hot_threads, 3);
        assert_eq!(b4.bulk_threads, 1);
        assert!(b4.total_pool_threads() <= b4.effective_cores);
        assert!((1..=2).contains(&b4.max_concurrent_tier1_frames));

        //    (c) 4-core/8-vCPU co-hosted Reth -> hot=4, bulk=2, max_tier1 in 1..=2
        let b8 = compute_shared_hot_bulk_budget(8, None, None);
        assert_eq!(b8.hot_threads, 4);
        assert_eq!(b8.bulk_threads, 2);
        assert!((1..=2).contains(&b8.max_concurrent_tier1_frames));

        //    (d) 16-core/32-thread 7950X -> hot=12, bulk=4, max_tier1 scales smoothly (> b8)
        let b32 = compute_shared_hot_bulk_budget(32, None, None);
        assert_eq!(b32.hot_threads, 12);
        assert_eq!(b32.bulk_threads, 4);
        assert!(b32.max_concurrent_tier1_frames > b8.max_concurrent_tier1_frames);
        assert_eq!(b32.max_concurrent_tier1_frames, 4);

        //    (e) Live resolver succeeds without panic and respects invariants
        let live = resolve_machine_compute_budget();
        assert!(live.effective_cores >= 1);
        assert!(live.hot_threads >= 1);
        assert!(live.bulk_threads >= 1);
        assert!(live.max_concurrent_tier1_frames >= 1);
    }

    #[test]
    fn c12_2a_flat_pool_hot1_bulk1_no_nesting_and_zero_deadlock() {
        let tracker = HotActivityTracker::new();
        let bulk_policy = BulkYieldPolicy {
            max_yield_slice_ms: 1,
            min_progress_interval_ms: 10,
        };
        let hot1 = FlatComputePool::new_custom_with_bulk_policy(
            "mev-hot-",
            ComputePoolKind::Hot,
            1,
            Arc::clone(&tracker),
            bulk_policy,
        );
        let bulk1 = FlatComputePool::new_custom_with_bulk_policy(
            "mev-bulk-",
            ComputePoolKind::Bulk,
            1,
            Arc::clone(&tracker),
            bulk_policy,
        );

        // 1. Verify exact MDBX-compatible worker thread names (`mev-hot-*` / `mev-bulk-*`) AND
        //    direct `MdbxThreadPolicy::StrictPoolOnly` acceptance on both pools!
        let (hot_name, hot_mdbx_ok) = hot1
            .run_single(
                FlatJobSpec::new("check-hot-name", ComputePriorityTier::HighPriority, ComputeStage::R1),
                Arc::new(AtomicBool::new(false)),
                || {
                    (
                        thread::current().name().unwrap_or("").to_string(),
                        crate::state_db::assert_mdbx_ro_thread_allowed(
                            crate::state_db::MdbxThreadPolicy::StrictPoolOnly,
                        )
                        .is_ok(),
                    )
                },
            )
            .expect("hot run_single");
        assert!(
            hot_name.starts_with("mev-hot-"),
            "expected mev-hot-* worker thread name, got {hot_name}"
        );
        assert!(hot_mdbx_ok, "mev-hot-* worker must satisfy StrictPoolOnly");

        let (bulk_name, bulk_mdbx_ok) = bulk1
            .run_single(
                FlatJobSpec::new(
                    "check-bulk-name",
                    ComputePriorityTier::BackgroundBulk,
                    ComputeStage::BulkMaintenance,
                ),
                Arc::new(AtomicBool::new(false)),
                || {
                    (
                        thread::current().name().unwrap_or("").to_string(),
                        crate::state_db::assert_mdbx_ro_thread_allowed(
                            crate::state_db::MdbxThreadPolicy::StrictPoolOnly,
                        )
                        .is_ok(),
                    )
                },
            )
            .expect("bulk run_single");
        assert!(
            bulk_name.starts_with("mev-bulk-"),
            "expected mev-bulk-* worker thread name, got {bulk_name}"
        );
        assert!(bulk_mdbx_ok, "mev-bulk-* worker must satisfy StrictPoolOnly");

        // 2. Release-level no-nesting guard: same-pool nested submit-and-wait MUST return
        //    `NestedSubmissionForbidden` and NEVER deadlock even at HOT=1, BULK=1!
        let hot_ref = Arc::clone(&hot1);
        let nested_res = hot1
            .run_single(
                FlatJobSpec::new("outer-hot", ComputePriorityTier::HighPriority, ComputeStage::R2),
                Arc::new(AtomicBool::new(false)),
                move || {
                    hot_ref.run_single(
                        FlatJobSpec::new(
                            "inner-nested-hot",
                            ComputePriorityTier::HighPriority,
                            ComputeStage::R3a,
                        ),
                        Arc::new(AtomicBool::new(false)),
                        || 42usize,
                    )
                },
            )
            .expect("outer hot job completes cleanly");
        assert_eq!(nested_res, Err(ComputePoolError::NestedSubmissionForbidden));
        assert_eq!(hot1.nested_reject_count(), 1);

        let bulk_ref = Arc::clone(&bulk1);
        let nested_bulk_res = bulk1
            .run_single(
                FlatJobSpec::new(
                    "outer-bulk",
                    ComputePriorityTier::BackgroundBulk,
                    ComputeStage::BulkMaintenance,
                ),
                Arc::new(AtomicBool::new(false)),
                move || {
                    bulk_ref.submit_flat_range(
                        FlatJobSpec::new(
                            "inner-nested-bulk",
                            ComputePriorityTier::BackgroundBulk,
                            ComputeStage::BulkMaintenance,
                        ),
                        4,
                        1,
                        Arc::new(AtomicBool::new(false)),
                        None,
                        |_, _| {},
                    )
                },
            )
            .expect("outer bulk job completes cleanly");
        assert_eq!(
            nested_bulk_res,
            Err(ComputePoolError::NestedSubmissionForbidden)
        );
        assert_eq!(bulk1.nested_reject_count(), 1);

        // 3. Mixed concurrent HOT=1 + BULK=1 stress with ZERO deadlock!
        let start_barrier = Arc::new(Barrier::new(6));
        let mut callers = Vec::new();
        for idx in 0..4usize {
            let pool = Arc::clone(&hot1);
            let bar = Arc::clone(&start_barrier);
            callers.push(thread::spawn(move || {
                bar.wait();
                let items: Vec<usize> = (0..32).map(|k| idx * 100 + k).collect();
                let out = pool
                    .submit_flat_items(
                        FlatJobSpec::new(
                            format!("hot-mixed-{idx}"),
                            ComputePriorityTier::HighPriority,
                            if idx % 2 == 0 {
                                ComputeStage::Settlement
                            } else {
                                ComputeStage::R1
                            },
                        ),
                        items,
                        4,
                        Arc::new(AtomicBool::new(false)),
                        None,
                        |i, v| i + v * 3,
                    )
                    .expect("hot mixed job must succeed");
                assert_eq!(out.summary.completed_units, 32);
                assert!(!out.summary.cancelled);
            }));
        }
        for idx in 0..2usize {
            let pool = Arc::clone(&bulk1);
            let bar = Arc::clone(&start_barrier);
            callers.push(thread::spawn(move || {
                bar.wait();
                let sum = Arc::new(AtomicUsize::new(0));
                let sum_ref = Arc::clone(&sum);
                let summary = pool
                    .submit_flat_range(
                        FlatJobSpec::new(
                            format!("bulk-mixed-{idx}"),
                            ComputePriorityTier::BackgroundBulk,
                            ComputeStage::BulkMaintenance,
                        ),
                        24,
                        3,
                        Arc::new(AtomicBool::new(false)),
                        None,
                        move |s, e| {
                            sum_ref.fetch_add(e - s, Ordering::Relaxed);
                        },
                    )
                    .expect("bulk mixed job must succeed");
                assert_eq!(summary.completed_units, 24);
                assert_eq!(sum.load(Ordering::Relaxed), 24);
            }));
        }
        for c in callers {
            c.join().expect("mixed caller thread must not panic");
        }

        // 4. Immediate O(1) cancellation stops claiming remaining descriptors!
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_flip = Arc::clone(&cancel);
        let chunks_executed = Arc::new(AtomicUsize::new(0));
        let chunks_counter = Arc::clone(&chunks_executed);
        let summary = hot1
            .submit_flat_range(
                FlatJobSpec::new("cancel-fast", ComputePriorityTier::BestEffort, ComputeStage::R2),
                1_000,
                2,
                Arc::clone(&cancel),
                None,
                move |_, _| {
                    let prev = chunks_counter.fetch_add(1, Ordering::AcqRel);
                    if prev == 2 {
                        cancel_flip.store(true, Ordering::Release);
                    }
                },
            )
            .expect("mid-flight cancelled range returns summary");
        assert!(summary.cancelled, "summary must record cancellation");
        assert!(
            summary.completed_units < 20,
            "O(1) cancel must stop claiming remaining units immediately, got completed_units={}",
            summary.completed_units
        );
        assert!(
            chunks_executed.load(Ordering::Acquire) <= 4,
            "at most a handful of chunks should run on HOT=1 before cancel stops claiming"
        );

        // Pre-cancelled submission immediately returns Err(ComputePoolError::Cancelled)
        let pre_cancelled = Arc::new(AtomicBool::new(true));
        let pre_err = hot1.submit_flat_range(
            FlatJobSpec::new("pre-cancelled", ComputePriorityTier::BestEffort, ComputeStage::R1),
            10,
            1,
            pre_cancelled,
            None,
            |_, _| {},
        );
        assert_eq!(pre_err, Err(ComputePoolError::Cancelled));

        // 5. Exact deterministic input ordering across 1 / 2 / 4 / 8 worker threads!
        let baseline_items: Vec<u64> = (0..197u64).map(|i| (i * 7919) ^ 0x5a5a_1234).collect();
        let expected: Vec<Option<u64>> = baseline_items
            .iter()
            .enumerate()
            .map(|(idx, &v)| Some(v.wrapping_mul(31).wrapping_add(idx as u64 * 17)))
            .collect();

        for threads in [1usize, 2, 4, 8] {
            let pool = FlatComputePool::new_custom(
                format!("mev-hot-det{threads}-"),
                ComputePoolKind::Hot,
                threads,
            );
            let out = pool
                .submit_flat_items(
                    FlatJobSpec::new(
                        format!("det-{threads}"),
                        ComputePriorityTier::HighPriority,
                        ComputeStage::R3a,
                    ),
                    baseline_items.clone(),
                    7,
                    Arc::new(AtomicBool::new(false)),
                    None,
                    |idx, &v| v.wrapping_mul(31).wrapping_add(idx as u64 * 17),
                )
                .expect("deterministic submit_flat_items");
            assert_eq!(out.summary.completed_units, baseline_items.len());
            assert_eq!(
                out.results, expected,
                "output order must be bit-identical across {threads} threads"
            );
            pool.shutdown();
        }

        hot1.shutdown();
        bulk1.shutdown();
    }

    #[test]
    fn c12_3c_flat_scheduler_wave1_strictly_preempts_wave2_without_cancelling_wave2() {
        // 1. Verify FlatExecHint / FlatJobSpec lane priority API & pack_priority_rank monotonicity:
        //    CriticalCutover > HighPriority[FastPath: Settlement..R1] > HighPriority[DeepTail: Settlement..R1]
        //    > BestEffort[FastPath: Settlement] > BlockScan
        let fast_r1 = FlatExecHint::r1().fast_path().with_stream_weight(1);
        let fast_r2 = FlatExecHint::r2().fast_path().with_stream_weight(100);
        let deep_settle = FlatExecHint::settlement().deep_tail().with_stream_weight(500);
        let deep_enum = FlatExecHint::enum_stage().deep_tail().with_stream_weight(500);
        let best_effort_settle = FlatExecHint::settlement()
            .with_tier(ComputePriorityTier::BestEffort)
            .fast_path()
            .with_stream_weight(500);
        assert_eq!(fast_r2.exec_lane_priority, EXEC_LANE_FAST_PATH);
        assert_eq!(deep_settle.exec_lane_priority, EXEC_LANE_DEEP_TAIL);
        assert_eq!(fast_r2.to_job_spec("w1").exec_lane_priority, EXEC_LANE_FAST_PATH);
        assert_eq!(deep_settle.to_job_spec("w2").exec_lane_priority, EXEC_LANE_DEEP_TAIL);

        let r_cutover = pack_priority_rank(
            ComputePriorityTier::CriticalCutover.rank(),
            EXEC_LANE_DEEP_TAIL,
            ComputeStage::R1.finish_rank(),
            1,
        );
        let r_fast_r1 = pack_priority_rank(
            fast_r1.tier.rank(),
            fast_r1.exec_lane_priority,
            fast_r1.stage.finish_rank(),
            fast_r1.stream_weight,
        );
        let r_deep_settle = pack_priority_rank(
            deep_settle.tier.rank(),
            deep_settle.exec_lane_priority,
            deep_settle.stage.finish_rank(),
            deep_settle.stream_weight,
        );
        let r_deep_enum = pack_priority_rank(
            deep_enum.tier.rank(),
            deep_enum.exec_lane_priority,
            deep_enum.stage.finish_rank(),
            deep_enum.stream_weight,
        );
        let r_be_settle = pack_priority_rank(
            best_effort_settle.tier.rank(),
            best_effort_settle.exec_lane_priority,
            best_effort_settle.stage.finish_rank(),
            best_effort_settle.stream_weight,
        );
        assert!(r_cutover > r_fast_r1);
        assert!(
            r_fast_r1 > r_deep_settle,
            "every FastPath stage (even R1 w=1) must strictly outrank DeepTail Settlement (w=500)"
        );
        assert!(
            r_deep_settle > r_deep_enum,
            "Finish-First stage ordering must still apply inside DeepTail"
        );
        assert!(
            r_deep_enum > r_be_settle,
            "HighPriority DeepTail must strictly outrank BestEffort FastPath"
        );

        // 2. Deterministic queue dispatch order on HOT=1 across tiers, lanes, stages & weights.
        let pool = FlatComputePool::new_custom("mev-hot-c123c-", ComputePoolKind::Hot, 1);
        let blocker_started = Arc::new(Barrier::new(2));
        let blocker_release = Arc::new(AtomicBool::new(false));
        let bs = Arc::clone(&blocker_started);
        let br = Arc::clone(&blocker_release);
        let pool_blk = Arc::clone(&pool);
        let blocker_h = thread::spawn(move || {
            pool_blk
                .run_single(
                    FlatExecHint::cutover().to_job_spec("blocker"),
                    Arc::new(AtomicBool::new(false)),
                    move || {
                        bs.wait();
                        while !br.load(Ordering::Acquire) {
                            thread::sleep(Duration::from_micros(200));
                        }
                    },
                )
                .expect("blocker completes");
        });
        blocker_started.wait();

        let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        let specs: Vec<(&'static str, FlatExecHint)> = vec![
            (
                "block_scan_fast_settle",
                FlatExecHint::settlement()
                    .with_tier(ComputePriorityTier::BlockScan)
                    .fast_path(),
            ),
            ("best_effort_fast_settle", best_effort_settle),
            (
                "deep_tail_enum",
                FlatExecHint::enum_stage().deep_tail().with_stream_weight(500),
            ),
            (
                "deep_tail_r3a",
                FlatExecHint::r3a().deep_tail().with_stream_weight(500),
            ),
            ("deep_tail_settlement", deep_settle),
            ("fast_path_r1", fast_r1),
            ("fast_path_r2", fast_r2),
            (
                "fast_path_enum",
                FlatExecHint::enum_stage().fast_path().with_stream_weight(100),
            ),
            (
                "fast_path_r3a_bombora",
                FlatExecHint::r3a().fast_path().with_stream_weight(100),
            ),
            (
                "fast_path_r3a_titan",
                FlatExecHint::r3a().fast_path().with_stream_weight(200),
            ),
            (
                "fast_path_settlement",
                FlatExecHint::settlement().fast_path().with_stream_weight(100),
            ),
            ("critical_cutover", FlatExecHint::cutover()),
        ];

        let mut handles = Vec::with_capacity(specs.len());
        for (tag, hint) in specs {
            let p = Arc::clone(&pool);
            let log = Arc::clone(&order);
            handles.push(thread::spawn(move || {
                p.run_single(
                    hint.to_job_spec(tag),
                    Arc::new(AtomicBool::new(false)),
                    move || {
                        log.lock().unwrap().push(tag);
                    },
                )
                .expect("queued job runs");
            }));
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        while pool.queued_job_count() < 12 && Instant::now() < deadline {
            thread::sleep(Duration::from_micros(200));
        }
        assert_eq!(pool.queued_job_count(), 12);
        blocker_release.store(true, Ordering::Release);
        blocker_h.join().unwrap();
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(
            *order.lock().unwrap(),
            vec![
                "critical_cutover",
                "fast_path_settlement",
                "fast_path_r3a_titan",
                "fast_path_r3a_bombora",
                "fast_path_enum",
                "fast_path_r2",
                "fast_path_r1",
                "deep_tail_settlement",
                "deep_tail_r3a",
                "deep_tail_enum",
                "best_effort_fast_settle",
                "block_scan_fast_settle",
            ],
            "exact Tier > ExecLane(FastPath>DeepTail) > Stage(Finish-First) > StreamWeight order violated"
        );

        // 3. Active non-cancelling preemption via `FlatWorkerScope` + `has_higher_priority_pending`:
        //    DeepTail Settlement (w=500, 16 chunks) yields immediately when FastPath R2 (w=100, 4 chunks)
        //    arrives, FastPath runs to 100% completion, then DeepTail automatically resumes and finishes
        //    all 16 chunks with ZERO cancellation and ZERO lost units!
        let deep_chunk0_entered = Arc::new(Barrier::new(2));
        let deep_chunk0_release = Arc::new(AtomicBool::new(false));
        let trace = Arc::new(Mutex::new(Vec::<(&'static str, usize)>::new()));
        let deep_saw_higher_pending = Arc::new(AtomicBool::new(false));
        let deep_yielded = Arc::new(AtomicBool::new(false));
        let deep_executed_bitmap: Arc<Vec<AtomicUsize>> =
            Arc::new((0..16).map(|_| AtomicUsize::new(0)).collect());
        let fast_started_us = Arc::new(AtomicU64::new(u64::MAX));
        let release_instant = Arc::new(Mutex::new(None::<Instant>));

        let pool_deep = Arc::clone(&pool);
        let c0_bar = Arc::clone(&deep_chunk0_entered);
        let c0_rel = Arc::clone(&deep_chunk0_release);
        let trace_deep = Arc::clone(&trace);
        let saw_hp = Arc::clone(&deep_saw_higher_pending);
        let yielded_flag = Arc::clone(&deep_yielded);
        let bitmap_deep = Arc::clone(&deep_executed_bitmap);
        let deep_cancel = Arc::new(AtomicBool::new(false));
        let deep_cancel_clone = Arc::clone(&deep_cancel);

        let deep_handle = thread::spawn(move || {
            pool_deep
                .submit_flat_range_worker_scoped(
                    deep_settle.to_job_spec("deep-tail-upgrade"),
                    16,
                    1,
                    deep_cancel_clone,
                    None,
                    move |scope| {
                        while let Some((start, end)) = scope.claim_next_chunk() {
                            for idx in start..end {
                                bitmap_deep[idx].fetch_add(1, Ordering::AcqRel);
                                trace_deep.lock().unwrap().push(("deep", idx));
                                if idx == 0 {
                                    c0_bar.wait();
                                    while !c0_rel.load(Ordering::Acquire) {
                                        thread::sleep(Duration::from_micros(100));
                                    }
                                    if scope.has_higher_priority_pending() {
                                        saw_hp.store(true, Ordering::Release);
                                    }
                                }
                            }
                        }
                        if scope.yielded_to_higher_priority() {
                            yielded_flag.store(true, Ordering::Release);
                        }
                    },
                )
                .expect("deep-tail job must complete without cancellation")
        });

        // Wait until DeepTail chunk 0 is actively running on HOT=1 worker.
        deep_chunk0_entered.wait();
        assert!(
            !pool.has_higher_priority_pending_for_hint(deep_settle),
            "no higher-priority job is queued yet"
        );

        // Submit FastPath R2 (lower stage AND lower stream weight than DeepTail Settlement!)
        let pool_fast = Arc::clone(&pool);
        let trace_fast = Arc::clone(&trace);
        let fast_started_ref = Arc::clone(&fast_started_us);
        let rel_inst_ref = Arc::clone(&release_instant);
        let fast_handle = thread::spawn(move || {
            pool_fast
                .submit_flat_range_worker_scoped(
                    fast_r2.to_job_spec("fast-path-r2"),
                    4,
                    1,
                    Arc::new(AtomicBool::new(false)),
                    None,
                    move |scope| {
                        while let Some((start, end)) = scope.claim_next_chunk() {
                            if let Some(t0) = *rel_inst_ref.lock().unwrap() {
                                let us = u64::try_from(t0.elapsed().as_micros()).unwrap_or(u64::MAX);
                                let _ = fast_started_ref.compare_exchange(
                                    u64::MAX,
                                    us,
                                    Ordering::AcqRel,
                                    Ordering::Relaxed,
                                );
                            }
                            for idx in start..end {
                                trace_fast.lock().unwrap().push(("fast", idx));
                            }
                        }
                    },
                )
                .expect("fast-path job must succeed")
        });

        // Wait deterministically until FastPath is in the pool priority heap and detected by
        // `has_higher_priority_pending_for_hint`!
        let wait_hp = Instant::now() + Duration::from_secs(2);
        while !pool.has_higher_priority_pending_for_hint(deep_settle) && Instant::now() < wait_hp {
            thread::sleep(Duration::from_micros(100));
        }
        assert!(
            pool.has_higher_priority_pending_for_hint(deep_settle),
            "has_higher_priority_pending_for_hint MUST immediately detect FastPath arrival for DeepTail"
        );
        assert!(
            !pool.has_higher_priority_pending_for_hint(fast_r2),
            "FastPath R2 must NOT see DeepTail Settlement as higher priority"
        );

        // Release DeepTail chunk 0 and measure preemption handoff latency.
        *release_instant.lock().unwrap() = Some(Instant::now());
        deep_chunk0_release.store(true, Ordering::Release);

        let fast_summary = fast_handle.join().expect("fast join");
        let deep_summary = deep_handle.join().expect("deep join");

        assert!(deep_saw_higher_pending.load(Ordering::Acquire));
        assert!(deep_yielded.load(Ordering::Acquire));
        assert!(!deep_cancel.load(Ordering::Acquire));
        assert!(!deep_summary.cancelled, "DeepTail MUST NOT be cancelled on FastPath yield");
        assert_eq!(fast_summary.completed_units, 4);
        assert_eq!(deep_summary.completed_units, 16);
        assert!(
            deep_summary.tier_yield_count >= 1,
            "DeepTail must record >= 1 higher-priority yield"
        );
        for (i, count) in deep_executed_bitmap.iter().enumerate() {
            assert_eq!(
                count.load(Ordering::Acquire),
                1,
                "DeepTail unit {i} must execute exactly once across yield + resume"
            );
        }

        let seq = trace.lock().unwrap().clone();
        assert_eq!(seq.len(), 20);
        // Causal proof: DeepTail chunk 0 ran first, then ALL 4 FastPath chunks ran BEFORE DeepTail chunk 1!
        assert_eq!(seq[0], ("deep", 0));
        assert_eq!(
            &seq[1..5],
            &[("fast", 0), ("fast", 1), ("fast", 2), ("fast", 3)],
            "ALL FastPath chunks must preempt DeepTail immediately after chunk 0 before DeepTail resumes"
        );
        for (offset, item) in seq[5..].iter().enumerate() {
            assert_eq!(
                *item,
                ("deep", offset + 1),
                "DeepTail must resume cleanly from exact next chunk without loss"
            );
        }
        let handoff_us = fast_started_us.load(Ordering::Acquire);
        assert!(
            handoff_us < 50_000,
            "FastPath preemption handoff should be sub-millisecond (got {handoff_us}us)"
        );

        pool.shutdown();
    }
}
