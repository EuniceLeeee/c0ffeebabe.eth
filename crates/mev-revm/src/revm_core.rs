//! Single-source-of-truth static-dispatch REVM execution core backed by `state_db.rs`.
//!
//! Covers all Phase 2 hot paths with zero `Box<dyn Trait>` on microsecond execution loops:
//! - **R1 Victim Simulation** (`simulate_victim_r1`): executes `[...prefixCalls, victimTx]`
//!   in-process against `StateDb`, returning exact `status`, `gasUsed`, `returnData`, `logs`,
//!   pre-tx `onChainNonce`, post-victim `stateDiff`, and `touchedAddresses` (replacing HTTP
//!   `eth_simulateV1(victim)` + `eth_getTransactionCount`).
//! - **R2 Miss-Free Probing** (`execute_r2_probes`): executes R2 envelopes in parallel via
//!   `rayon` against `L0 (victim/frame diff) -> L1 -> L2 (MDBX)` with `r2RpcCrit = 0`.
//! - **R3a Miss-Free Sizing** (`execute_r3a_sizing`): executes R3a parametric bare-script
//!   sizing trials in parallel via `rayon` against `L0 -> L1 -> L2 (MDBX)` with `r3aFb = 0`.
//! - **8-Core Parallel New-Block Dirty-Edge Pricing** (`price_dirty_edges_parallel`):
//!   probes hundreds of dirty edges across up to 8 CPU cores directly against `StateDb` in
//!   `< 25 ms`.

#![allow(dead_code, clippy::too_many_arguments, clippy::type_complexity, clippy::field_reassign_with_default, clippy::needless_range_loop, clippy::needless_borrows_for_generic_args, clippy::op_ref, clippy::borrowed_box, clippy::needless_borrow, clippy::doc_overindented_list_items)]
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::str::FromStr;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use alloy_primitives::map::{
    AddressHashMap, AddressHashSet, B256HashMap, B256HashSet, HashMap as FastHashMap,
    HashSet as FastHashSet,
};
use alloy_primitives::U512;
use revm::bytecode::opcode;
use revm::bytecode::Bytecode;
use revm::context::journal::JournalInner;
use revm::context::result::{EVMError, ExecutionResult, HaltReason};
#[cfg(test)]
use revm::context::result::ResultAndState;
use revm::context::{BlockEnv, CfgEnv, Evm, Journal, JournalEntry, TxEnv};
use revm::context_interface::block::BlobExcessGasAndPrice;
use revm::context_interface::context::ContextError;
use revm::context_interface::either::Either;
use revm::context_interface::result::{FromStringError, InvalidHeader, InvalidTransaction};
use revm::context_interface::transaction::{
    AccessList, AccessListItem, Authorization, SignedAuthorization,
};
use revm::context_interface::{ContextSetters, ContextTr, JournalTr, LocalContextTr};
use revm::database::{CacheDB, Database, DatabaseRef};
use revm::database_interface::WrapDatabaseRef;
use revm::handler::instructions::EthInstructions;
use revm::handler::{
    EthFrame, EthPrecompiles, EvmTr, EvmTrError, FrameResult, FrameTr, Handler, ItemOrResult,
};
use revm::interpreter::interpreter::EthInterpreter;
use revm::interpreter::interpreter_action::FrameInit;
#[cfg(test)]
use revm::interpreter::{CallInputs, CallOutcome, Gas, Interpreter, InterpreterResult, InterpreterTypes};
use revm::interpreter::{Instruction, InstructionContext, InstructionExecResult, InstructionResult};
use revm::primitives::hardfork::SpecId;
use revm::primitives::{Address, Bytes, TxKind, B256, KECCAK_EMPTY, U256};
use revm::state::{AccountInfo, EvmState, TransactionId};
use revm::{Context, DatabaseCommit, ExecuteEvm, MainBuilder, MainContext};
#[cfg(test)]
use revm_inspector::{InspectEvm, Inspector};
use serde::{Deserialize, Serialize};

type Result<T> = std::result::Result<T, String>;

#[cfg(test)]
use crate::state_db::{MdbxOpenMode, StateDbConfig};
use crate::state_db::{
    global_immutable_bytecode_cache, BlockPrestateUnwind, BlockReadCache, L0Overlay, MdbxBatchTx,
    PreAccountPatch, StateDb, StateDbError, StateDbView, VerifiedReadMode,
};
use crate::exec_facts::{CanonicalStateDiff, StateDiffAccountOverride};
use crate::revm_types::{
    self, WireBundleId, WireCallOutcome, WireEnvelopeOutcome, WireEthBalanceSnapshot,
    WireFinalTxVerifyResp, WireMdbxAccountOverride,
    WireMdbxDirtyEdgeInput, WireMdbxDirtyEdgeOutcome, WireMdbxDirtyEdgeReq, WireMdbxDirtyEdgeResp,
    WireMdbxR2CallInput, WireMdbxR2EnvelopeInput, WireMdbxR2EnvelopeOutcome, WireMdbxR2Req,
    WireMdbxR2Resp, WireMdbxR3aBestSummary, WireMdbxR3aCycleBody, WireMdbxR3aCycleInput,
    WireMdbxR3aCycleOutcome, WireMdbxR3aPrunedStage, WireMdbxR3aReq, WireMdbxR3aResp,
    WireMdbxR3aTrialOutcome, WireMdbxR3aTwoStageConfig, WireMdbxR3aTwoStageSummary, WireMissInfo,
    WireR3aAmount, WireR3aExecFields, WireR3aExplicitCall, WireTargetEnv, WireVictimSimKind,
    WireVictimTxLog, WireVictimTxSimOutcome, WireVictimTxSimReq, MAX_TOUCHED_ACCOUNTS,
    MAX_WITNESSED_SLOTS, MISS_KIND_ACCOUNT, MISS_KIND_BLOCK_HASH, MISS_KIND_CODE,
    MISS_KIND_STORAGE,
};
use crate::victim_tx::{build_victim_call_input_tx, decode_revert_reason, decode_signed_raw_tx};

/// 4-core co-hosted unified thread pool budget (v2.5 master spec, P0-05):
/// - `shared_hot_pool()` (`mev-hot-*`): strictly 4 threads shared across Closure + MDBX R1/R2/R3a + live dirty edges
/// - `shared_bulk_pool()` (`mev-bulk-*`): strictly 2 threads shared across background bulk (`skip_witness`) work,
///   parking cleanly on `HOT_IDLE_CV` whenever `HOT_IN_FLIGHT > 0`.
pub const HOT_POOL_THREADS: usize = 4;

/// Returns the calling OS thread's cumulative CPU time in nanoseconds via Linux
/// `CLOCK_THREAD_CPUTIME_ID` (`libc::clock_gettime`), or `None` on non-Linux or syscall error (`C12.1`).
///
/// This is the ONLY isolated `unsafe` site in the C12.1 causal telemetry layer.
#[cfg(target_os = "linux")]
#[inline]
pub fn thread_cpu_time_ns() -> Option<u64> {
    let mut ts = std::mem::MaybeUninit::<libc::timespec>::uninit();
    // SAFETY: `ts` is a stack-allocated, properly aligned `MaybeUninit<libc::timespec>` whose
    // pointer is valid for writes by `libc::clock_gettime`. We verify `rc == 0` before calling
    // `assume_init()` and reject negative `tv_sec`/`tv_nsec` before converting to `u64`.
    let rc = unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, ts.as_mut_ptr()) };
    if rc != 0 {
        return None;
    }
    // SAFETY: `clock_gettime` returned 0, guaranteeing `ts` is fully initialized.
    let ts = unsafe { ts.assume_init() };
    if ts.tv_sec < 0 || ts.tv_nsec < 0 {
        return None;
    }
    let secs = u64::try_from(ts.tv_sec).ok()?;
    let nanos = u64::try_from(ts.tv_nsec).ok()?;
    secs.checked_mul(1_000_000_000)?.checked_add(nanos)
}

/// Non-Linux stub returning `None` (`C12.1`).
#[cfg(not(target_os = "linux"))]
#[inline]
pub fn thread_cpu_time_ns() -> Option<u64> {
    None
}

/// Reads the current process resident set size (`VmRSS`) in KiB from `/proc/self/status`
/// (pure safe Rust, zero `unsafe`). Returns `None` on non-Linux or parse failure (`C12.1`).
#[cfg(target_os = "linux")]
pub fn process_rss_kb() -> Option<u64> {
    let raw = std::fs::read_to_string("/proc/self/status").ok()?;
    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let token = rest.split_whitespace().next()?;
            return token.parse::<u64>().ok();
        }
    }
    None
}

/// Non-Linux stub returning `None` (`C12.1`).
#[cfg(not(target_os = "linux"))]
pub fn process_rss_kb() -> Option<u64> {
    None
}

/// Orthogonal per-batch REVM execution accounting (`C12.1`).
///
/// `cpu_time_us` is the sum of per-worker `CLOCK_THREAD_CPUTIME_ID` deltas (`delta_ns / 1000`)
/// across participating worker threads — strictly orthogonal to wall-clock `exec_ms` and NEVER
/// summed with wall time!
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchExecAccounting {
    #[serde(default)]
    pub cpu_time_us: u64,
    #[serde(default)]
    pub tx_open_count: u32,
    #[serde(default)]
    pub tx_open_us: u64,
}

#[derive(Debug, Default)]
struct BatchExecAccumulator {
    cpu_time_us: AtomicU64,
    tx_open_count: AtomicU64,
    tx_open_us: AtomicU64,
}

impl BatchExecAccumulator {
    #[inline]
    fn record_cpu_delta_ns(&self, delta_ns: u64) {
        let us = delta_ns / 1_000;
        if us > 0 {
            self.cpu_time_us.fetch_add(us, Ordering::Relaxed);
        }
    }

    #[inline]
    fn record_tx_open(&self, elapsed: Duration) {
        self.tx_open_count.fetch_add(1, Ordering::Relaxed);
        let us = u64::try_from(elapsed.as_micros()).unwrap_or(u64::MAX);
        if us > 0 {
            self.tx_open_us.fetch_add(us, Ordering::Relaxed);
        }
    }

    #[inline]
    fn add_snapshot(&self, snap: BatchExecAccounting) {
        if snap.cpu_time_us > 0 {
            self.cpu_time_us
                .fetch_add(snap.cpu_time_us, Ordering::Relaxed);
        }
        if snap.tx_open_count > 0 {
            self.tx_open_count
                .fetch_add(u64::from(snap.tx_open_count), Ordering::Relaxed);
        }
        if snap.tx_open_us > 0 {
            self.tx_open_us
                .fetch_add(snap.tx_open_us, Ordering::Relaxed);
        }
    }

    #[inline]
    fn snapshot(&self) -> BatchExecAccounting {
        BatchExecAccounting {
            cpu_time_us: self.cpu_time_us.load(Ordering::Relaxed),
            tx_open_count: u32::try_from(self.tx_open_count.load(Ordering::Relaxed))
                .unwrap_or(u32::MAX),
            tx_open_us: self.tx_open_us.load(Ordering::Relaxed),
        }
    }
}

struct WorkerCpuGuard<'a> {
    acc: &'a BatchExecAccumulator,
    start_ns: Option<u64>,
}

impl<'a> WorkerCpuGuard<'a> {
    #[inline]
    fn enter(acc: &'a BatchExecAccumulator) -> Self {
        Self {
            acc,
            start_ns: thread_cpu_time_ns(),
        }
    }
}

impl Drop for WorkerCpuGuard<'_> {
    #[inline]
    fn drop(&mut self) {
        if let (Some(start), Some(end)) = (self.start_ns, thread_cpu_time_ns()) {
            self.acc.record_cpu_delta_ns(end.saturating_sub(start));
        }
    }
}

#[inline]
fn open_batch_tx_accounted<'a>(
    state_db: &'a StateDb,
    mode: &VerifiedReadMode,
    acc: &BatchExecAccumulator,
) -> std::result::Result<Option<MdbxBatchTx<'a>>, StateDbError> {
    let t0 = Instant::now();
    let res = state_db.open_batch_tx(mode);
    if matches!(res, Ok(Some(_))) || res.is_err() {
        acc.record_tx_open(t0.elapsed());
    }
    res
}
pub const BULK_POOL_THREADS: usize = 2;
const BULK_YIELD_CHUNK_SIZE: usize = 4;
const BULK_PAUSE_SLICE: Duration = Duration::from_millis(5);

static RESOLVED_HOT_POOL_THREADS: OnceLock<usize> = OnceLock::new();
static RESOLVED_BULK_POOL_THREADS: OnceLock<usize> = OnceLock::new();

/// Resolves the unified hot-pool worker count (`mev-hot-*`), cached once per process:
/// - `SEARCHER_HOT_POOL_THREADS` env override (`1..=64`) if valid;
/// - `<= 8` logical CPUs (co-hosted 4-core/8-thread Reth machine) -> `4` (zero SMT contention, matches C2 `D10`);
/// - `> 8` logical CPUs (e.g. 16-core/32-thread server) -> `(avail - 2).clamp(4, 32)`.
pub fn hot_pool_threads() -> usize {
    *RESOLVED_HOT_POOL_THREADS.get_or_init(|| {
        if let Ok(raw) = std::env::var("SEARCHER_HOT_POOL_THREADS") {
            if let Ok(parsed) = raw.trim().parse::<usize>() {
                if (1..=64).contains(&parsed) {
                    return parsed;
                }
            }
        }
        let avail = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(HOT_POOL_THREADS);
        if avail <= 8 {
            HOT_POOL_THREADS
        } else {
            avail.saturating_sub(2).clamp(HOT_POOL_THREADS, 32)
        }
    })
}

#[inline]
fn resolve_bulk_pool_threads_from(env_override: Option<&str>, avail_cpus: usize) -> usize {
    if let Some(raw) = env_override {
        if let Ok(parsed) = raw.trim().parse::<usize>() {
            return parsed.clamp(1, 32);
        }
    }
    (avail_cpus / 2).clamp(2, 16)
}

/// Resolves the unified bulk-pool worker count (`mev-bulk-*`), cached once per process (Item #9):
/// - `SEARCHER_BULK_POOL_THREADS` env override clamped to `1..=32` if valid;
/// - otherwise `(avail / 2).clamp(2, 16)`.
///
/// Background bulk workers still park cleanly on `HOT_IDLE_CV` whenever `HOT_IN_FLIGHT > 0`.
pub fn bulk_pool_threads() -> usize {
    *RESOLVED_BULK_POOL_THREADS.get_or_init(|| {
        let avail = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(BULK_POOL_THREADS);
        resolve_bulk_pool_threads_from(
            std::env::var("SEARCHER_BULK_POOL_THREADS").ok().as_deref(),
            avail,
        )
    })
}

static HOT_IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);
static BULK_WAITERS: AtomicUsize = AtomicUsize::new(0);
static HOT_IDLE_CV: OnceLock<(Mutex<()>, Condvar)> = OnceLock::new();
static SHARED_HOT_POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
static SHARED_BULK_POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();

#[cfg(test)]
static LAST_DIRTY_EDGE_WORKER_THREAD: OnceLock<Mutex<String>> = OnceLock::new();
#[cfg(test)]
static LAST_BULK_DIRTY_EDGE_WORKER_THREAD: OnceLock<Mutex<String>> = OnceLock::new();
#[cfg(test)]
static LAST_DIRTY_EDGE_HOT_IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);
#[cfg(test)]
static LAST_R1_WORKER_THREAD: OnceLock<Mutex<String>> = OnceLock::new();
#[cfg(test)]
static LAST_R3A_WORKER_THREAD: OnceLock<Mutex<String>> = OnceLock::new();

#[inline]
fn hot_idle_cv() -> &'static (Mutex<()>, Condvar) {
    HOT_IDLE_CV.get_or_init(|| (Mutex::new(()), Condvar::new()))
}

/// RAII scope marking an active hot-path request so background bulk workers park cleanly
/// until the hot frame finishes.
pub struct HotInFlightGuard;

impl HotInFlightGuard {
    #[inline]
    pub fn enter() -> Self {
        HOT_IN_FLIGHT.fetch_add(1, Ordering::SeqCst);
        Self
    }
}

impl Drop for HotInFlightGuard {
    #[inline]
    fn drop(&mut self) {
        if HOT_IN_FLIGHT.fetch_sub(1, Ordering::SeqCst) == 1
            && BULK_WAITERS.load(Ordering::SeqCst) > 0
        {
            if let Some((lock, cv)) = HOT_IDLE_CV.get() {
                let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                cv.notify_all();
            }
        }
    }
}

#[inline]
pub fn is_hot_in_flight() -> bool {
    HOT_IN_FLIGHT.load(Ordering::Acquire) > 0
}

#[inline]
pub fn yield_if_hot_in_flight() {
    if is_hot_in_flight() {
        std::thread::yield_now();
    }
}

/// Park a background bulk worker on `HOT_IDLE_CV` for the full duration of any active hot frame.
/// Zero lock overhead when `HOT_IN_FLIGHT == 0`; wakes immediately when the last `HotInFlightGuard`
/// drops, and re-checks `HOT_IN_FLIGHT` in a `while` loop with a bounded `BULK_PAUSE_SLICE` safety
/// poll (and `deadline`) so bulk workers truly yield across multi-millisecond hot frames without
/// ever risking a missed wakeup or deadlock.
///
/// Returns `true` iff `deadline` has already expired (callers MUST break out rather than spinning!).
pub fn pause_bulk_if_hot_in_flight(deadline: Option<Instant>) -> bool {
    if deadline.is_some_and(|d| Instant::now() >= d) {
        return true;
    }
    if !is_hot_in_flight() {
        return false;
    }
    struct BulkWaiterGuard;
    impl Drop for BulkWaiterGuard {
        #[inline]
        fn drop(&mut self) {
            BULK_WAITERS.fetch_sub(1, Ordering::SeqCst);
        }
    }
    let (lock, cv) = hot_idle_cv();
    BULK_WAITERS.fetch_add(1, Ordering::SeqCst);
    let _waiter_guard = BulkWaiterGuard;
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    while HOT_IN_FLIGHT.load(Ordering::Acquire) > 0 {
        let wait_dur = match deadline {
            Some(d) => match d.checked_duration_since(Instant::now()) {
                Some(rem) if !rem.is_zero() => rem.min(BULK_PAUSE_SLICE),
                _ => return true,
            },
            None => BULK_PAUSE_SLICE,
        };
        let (next_guard, _) = cv
            .wait_timeout(guard, wait_dur)
            .unwrap_or_else(|e| e.into_inner());
        guard = next_guard;
    }
    deadline.is_some_and(|d| Instant::now() >= d)
}

pub fn shared_hot_pool() -> &'static rayon::ThreadPool {
    SHARED_HOT_POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(hot_pool_threads())
            .thread_name(|i| format!("mev-hot-{i}"))
            .build()
            .expect("failed to build shared hot rayon pool")
    })
}

pub fn shared_bulk_pool() -> &'static rayon::ThreadPool {
    SHARED_BULK_POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(bulk_pool_threads())
            .thread_name(|i| format!("mev-bulk-{i}"))
            .build()
            .expect("failed to build shared bulk rayon pool")
    })
}

/// R-29 pool-affinity helpers: ensure EVERY MDBX `verify_tip_for_parent` / `open_batch_tx` /
/// REVM execution runs strictly on `mev-hot-*` or `mev-bulk-*`, while avoiding unnecessary
/// pool bounces when the caller is ALREADY executing on the designated fixed worker thread.
#[inline]
fn is_on_hot_pool_thread() -> bool {
    std::thread::current()
        .name()
        .is_some_and(|n| n.starts_with("mev-hot-"))
}

#[inline]
fn is_on_bulk_pool_thread() -> bool {
    std::thread::current()
        .name()
        .is_some_and(|n| n.starts_with("mev-bulk-"))
}

#[inline]
fn is_on_mdbx_pool_thread() -> bool {
    std::thread::current()
        .name()
        .is_some_and(|n| n.starts_with("mev-hot-") || n.starts_with("mev-bulk-"))
}

#[inline]
fn run_on_hot_pool<R: Send, F: FnOnce() -> R + Send>(f: F) -> R {
    if is_on_hot_pool_thread() {
        f()
    } else {
        shared_hot_pool().install(f)
    }
}

#[inline]
fn run_on_bulk_pool<R: Send, F: FnOnce() -> R + Send>(f: F) -> R {
    if is_on_bulk_pool_thread() {
        f()
    } else {
        shared_bulk_pool().install(f)
    }
}

#[inline]
fn run_on_allowed_mdbx_pool_or_hot<R: Send, F: FnOnce() -> R + Send>(f: F) -> R {
    if is_on_mdbx_pool_thread() {
        f()
    } else {
        shared_hot_pool().install(f)
    }
}

// ---------------------------------------------------------------------------
// R-29 Tiered `HOT_POOL` Admission Control (`HighPriority` vs `BestEffortMempool`)
// ---------------------------------------------------------------------------

use mev_contracts::{HotPoolAdmissionConfig, HotPoolRejected, HotPoolTier};

/// RAII permit acquired by [`HotPoolDispatcher::try_acquire`].
pub struct HotPoolPermit<'a> {
    tier: HotPoolTier,
    dispatcher: &'a HotPoolDispatcher,
    _high_guard: Option<HotInFlightGuard>,
}

impl<'a> HotPoolPermit<'a> {
    pub fn tier(&self) -> HotPoolTier {
        self.tier
    }
}

impl Drop for HotPoolPermit<'_> {
    #[inline]
    fn drop(&mut self) {
        match self.tier {
            HotPoolTier::HighPriority => {
                self.dispatcher
                    .high_priority_in_flight
                    .fetch_sub(1, Ordering::AcqRel);
            }
            HotPoolTier::BestEffortMempool => {
                self.dispatcher
                    .best_effort_in_flight
                    .fetch_sub(1, Ordering::AcqRel);
            }
        }
    }
}

/// R-29 tiered dispatcher over `shared_hot_pool()`:
/// - `HighPriority` (State-Stream / MEV-Share / SERVO): always admitted and enters `HotInFlightGuard`.
/// - `BestEffortMempool` (Public Mempool R1): bounded atomic semaphore with non-blocking
///   high-watermark drop (drops immediately when `HighPriority` is active or permits are full).
pub struct HotPoolDispatcher {
    config: HotPoolAdmissionConfig,
    check_global_hot_in_flight: bool,
    high_priority_in_flight: AtomicUsize,
    best_effort_in_flight: AtomicUsize,
    best_effort_dropped_high_prio: AtomicU64,
    best_effort_dropped_saturated: AtomicU64,
}

impl HotPoolDispatcher {
    pub fn new(config: HotPoolAdmissionConfig) -> Self {
        Self::with_global_tracking(config, true)
    }

    /// Creates an isolated dispatcher (tracks its own `high_priority_in_flight` without observing
    /// unrelated concurrent unit tests' global `HOT_IN_FLIGHT`).
    pub fn new_isolated(config: HotPoolAdmissionConfig) -> Self {
        Self::with_global_tracking(config, false)
    }

    fn with_global_tracking(config: HotPoolAdmissionConfig, check_global: bool) -> Self {
        Self {
            config: HotPoolAdmissionConfig {
                best_effort_max_in_flight: config.best_effort_max_in_flight.max(1),
                drop_best_effort_when_high_priority_active: config
                    .drop_best_effort_when_high_priority_active,
            },
            check_global_hot_in_flight: check_global,
            high_priority_in_flight: AtomicUsize::new(0),
            best_effort_in_flight: AtomicUsize::new(0),
            best_effort_dropped_high_prio: AtomicU64::new(0),
            best_effort_dropped_saturated: AtomicU64::new(0),
        }
    }

    #[inline]
    fn high_priority_active(&self) -> bool {
        self.high_priority_in_flight.load(Ordering::Acquire) > 0
            || (self.check_global_hot_in_flight && is_hot_in_flight())
    }

    pub fn config(&self) -> HotPoolAdmissionConfig {
        self.config
    }

    pub fn best_effort_in_flight(&self) -> usize {
        self.best_effort_in_flight.load(Ordering::Acquire)
    }

    pub fn best_effort_dropped_total(&self) -> u64 {
        self.best_effort_dropped_high_prio.load(Ordering::Relaxed)
            + self.best_effort_dropped_saturated.load(Ordering::Relaxed)
    }

    /// Non-blocking admission check for `tier`. Never queues best-effort work behind high-priority frames.
    pub fn try_acquire(
        &self,
        tier: HotPoolTier,
    ) -> std::result::Result<HotPoolPermit<'_>, HotPoolRejected> {
        match tier {
            HotPoolTier::HighPriority => {
                self.high_priority_in_flight.fetch_add(1, Ordering::AcqRel);
                Ok(HotPoolPermit {
                    tier,
                    dispatcher: self,
                    _high_guard: Some(HotInFlightGuard::enter()),
                })
            }
            HotPoolTier::BestEffortMempool => {
                if self.config.drop_best_effort_when_high_priority_active
                    && self.high_priority_active()
                {
                    self.best_effort_dropped_high_prio
                        .fetch_add(1, Ordering::Relaxed);
                    return Err(HotPoolRejected::HighPriorityActive);
                }
                let max_permits = self.config.best_effort_max_in_flight;
                let acquired = self
                    .best_effort_in_flight
                    .try_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
                        (cur < max_permits).then_some(cur + 1)
                    })
                    .is_ok();
                if !acquired {
                    self.best_effort_dropped_saturated
                        .fetch_add(1, Ordering::Relaxed);
                    return Err(HotPoolRejected::BestEffortSaturated);
                }
                if self.config.drop_best_effort_when_high_priority_active
                    && self.high_priority_active()
                {
                    self.best_effort_in_flight.fetch_sub(1, Ordering::AcqRel);
                    self.best_effort_dropped_high_prio
                        .fetch_add(1, Ordering::Relaxed);
                    return Err(HotPoolRejected::HighPriorityActive);
                }
                Ok(HotPoolPermit {
                    tier,
                    dispatcher: self,
                    _high_guard: None,
                })
            }
        }
    }

    /// Runs `f` synchronously inside `shared_hot_pool()` if `tier` is admitted.
    pub fn install<R, F>(&self, tier: HotPoolTier, f: F) -> std::result::Result<R, HotPoolRejected>
    where
        F: FnOnce() -> R + Send,
        R: Send,
    {
        let _permit = self.try_acquire(tier)?;
        Ok(run_on_hot_pool(f))
    }

    /// Spawns a single non-looping task onto `shared_hot_pool()` if `tier` is admitted (R-20 + R-29).
    pub fn spawn_once<F>(&self, tier: HotPoolTier, f: F) -> std::result::Result<(), HotPoolRejected>
    where
        F: FnOnce() + Send + 'static,
    {
        match tier {
            HotPoolTier::HighPriority => {
                let guard = HotInFlightGuard::enter();
                shared_hot_pool().spawn(move || {
                    let _guard = guard;
                    f();
                });
                Ok(())
            }
            HotPoolTier::BestEffortMempool => {
                let _ = self.try_acquire(tier)?;
                shared_hot_pool().spawn(f);
                Ok(())
            }
        }
    }
}

static SHARED_HOT_POOL_DISPATCHER: OnceLock<HotPoolDispatcher> = OnceLock::new();

pub fn shared_hot_pool_dispatcher() -> &'static HotPoolDispatcher {
    SHARED_HOT_POOL_DISPATCHER.get_or_init(|| {
        HotPoolDispatcher::new(HotPoolAdmissionConfig::for_hot_pool_threads(
            hot_pool_threads(),
        ))
    })
}

pub fn try_acquire_hot_pool_permit(
    tier: HotPoolTier,
) -> std::result::Result<HotPoolPermit<'static>, HotPoolRejected> {
    shared_hot_pool_dispatcher().try_acquire(tier)
}

pub fn dispatch_on_hot_pool<R, F>(
    tier: HotPoolTier,
    f: F,
) -> std::result::Result<R, HotPoolRejected>
where
    F: FnOnce() -> R + Send,
    R: Send,
{
    shared_hot_pool_dispatcher().install(tier, f)
}


/// Zero-overhead `DatabaseRef` wrapper for `price_dirty_edges_parallel` (NO REVM `Inspector`!).
///
/// Captures every unique `(Address, B256)` storage slot read via `storage_ref` (including
/// zero-value reads and `SSTORE` EIP-2929 original-slot reads) AND every non-harness touched
/// account read via BOTH `basic_ref` AND `code_by_hash_ref` (and `storage_ref`), capping at
/// `MAX_WITNESSED_SLOTS = 256` / `MAX_TOUCHED_ACCOUNTS = 256` and failing closed
/// (`unwitnessed_account_read = true`) on cap overflow, `block_hash_ref`, unknown `code_by_hash_ref`,
/// or `basic_ref`/`storage_ref`/`code_by_hash_ref` on any non-harness address carrying a
/// non-storage override (`balance`/`nonce`/`code`/`codeBundleId`/`stateClear`).
struct RecordedSlotReads {
    slots: Vec<(Address, B256)>,
    seen: FastHashSet<(Address, U256)>,
    touched_accounts: Vec<Address>,
    seen_accounts: AddressHashSet,
    any_non_harness_basic_read: bool,
    /// Non-harness code hashes already validated (`!has_non_storage_override` + recorded in `touched_accounts`)
    /// during `basic_ref`. Checking membership here is 100% equivalent to re-iterating `addrs`
    /// without allocating a `Vec<Address>` per code hash (`C11`).
    non_harness_code_hashes: B256HashSet,
    harness_code_hashes: B256HashSet,
    unwitnessed_account_read: bool,
}

impl RecordedSlotReads {
    fn new() -> Self {
        Self {
            slots: Vec::with_capacity(64),
            seen: FastHashSet::with_capacity_and_hasher(64, Default::default()),
            touched_accounts: Vec::with_capacity(16),
            seen_accounts: AddressHashSet::with_capacity_and_hasher(16, Default::default()),
            any_non_harness_basic_read: false,
            non_harness_code_hashes: B256HashSet::with_capacity_and_hasher(16, Default::default()),
            harness_code_hashes: B256HashSet::with_capacity_and_hasher(4, Default::default()),
            unwitnessed_account_read: false,
        }
    }

    /// Clears all recorded state between probes while retaining all 6 heap capacities (`C11`).
    #[inline]
    fn reset(&mut self) {
        self.slots.clear();
        self.seen.clear();
        self.touched_accounts.clear();
        self.seen_accounts.clear();
        self.any_non_harness_basic_read = false;
        self.non_harness_code_hashes.clear();
        self.harness_code_hashes.clear();
        self.unwitnessed_account_read = false;
    }

    #[inline]
    fn fail_closed(&mut self) {
        self.unwitnessed_account_read = true;
        self.slots.clear();
        self.touched_accounts.clear();
    }

    #[inline]
    fn record_touched_account(&mut self, addr: Address) {
        if self.unwitnessed_account_read {
            return;
        }
        if self.seen_accounts.insert(addr) {
            if self.touched_accounts.len() >= MAX_TOUCHED_ACCOUNTS {
                self.fail_closed();
            } else {
                self.touched_accounts.push(addr);
            }
        }
    }

    /// Snapshots and clears the current probe's recorded slots & touched accounts while keeping
    /// internal Vec/HashSet capacities warm for the worker's next probe (`C11`).
    #[inline]
    fn take_outcome_keep_capacity(&mut self) -> TrackingOutcome {
        let any_non_harness_basic_read = self.any_non_harness_basic_read;
        let out = if self.unwitnessed_account_read {
            TrackingOutcome {
                witnessed_slots: Vec::new(),
                touched_accounts: Vec::new(),
                unwitnessed_account_read: true,
                any_non_harness_basic_read,
            }
        } else {
            let mut touched_accounts = self.touched_accounts.clone();
            touched_accounts.sort_unstable();
            TrackingOutcome {
                witnessed_slots: self.slots.clone(),
                touched_accounts,
                unwitnessed_account_read: false,
                any_non_harness_basic_read,
            }
        };
        self.reset();
        out
    }
}

struct TrackingOutcome {
    witnessed_slots: Vec<(Address, B256)>,
    touched_accounts: Vec<Address>,
    unwitnessed_account_read: bool,
    any_non_harness_basic_read: bool,
}

#[inline]
fn l0_has_non_storage_override_for_addr(l0: &L0Overlay, addr: Address) -> bool {
    l0.accounts.get(&addr).is_some_and(|ov| {
        ov.balance.is_some()
            || ov.nonce.is_some()
            || ov.code.is_some()
            || ov.state_clear
    })
}

struct TrackingDb<'a, DB> {
    inner: DB,
    l0: &'a L0Overlay,
    l0_has_any_non_storage_override: bool,
    harness_owner: Address,
    harness_recorder: Option<Address>,
    batch_harness_addrs: &'a [Address],
    recorded: RefCell<RecordedSlotReads>,
}

impl<'a, DB> TrackingDb<'a, DB> {
    #[inline]
    fn new(
        inner: DB,
        l0: &'a L0Overlay,
        harness_owner: Address,
        harness_recorder: Option<Address>,
        batch_harness_addrs: &'a [Address],
    ) -> Self {
        let l0_has_any_non_storage_override = l0.accounts.values().any(|ov| {
            ov.balance.is_some()
                || ov.nonce.is_some()
                || ov.code.is_some()
                || ov.state_clear
        });
        Self {
            inner,
            l0,
            l0_has_any_non_storage_override,
            harness_owner,
            harness_recorder,
            batch_harness_addrs,
            recorded: RefCell::new(RecordedSlotReads::new()),
        }
    }

    #[inline]
    fn is_harness(&self, addr: Address) -> bool {
        addr == self.harness_owner
            || self.harness_recorder == Some(addr)
            || self.batch_harness_addrs.contains(&addr)
    }

    #[inline]
    fn has_non_storage_override(&self, addr: Address) -> bool {
        if !self.l0_has_any_non_storage_override {
            return false;
        }
        l0_has_non_storage_override_for_addr(self.l0, addr)
    }

    #[inline]
    fn take_recorded(&self) -> TrackingOutcome {
        self.recorded.borrow_mut().take_outcome_keep_capacity()
    }
}

impl<'a, DB: DatabaseRef<Error = StateDbError>> DatabaseRef for TrackingDb<'a, DB> {
    type Error = StateDbError;

    #[inline]
    fn basic_ref(&self, address: Address) -> std::result::Result<Option<AccountInfo>, Self::Error> {
        let res = self.inner.basic_ref(address)?;
        let mut rec = self.recorded.borrow_mut();
        if self.is_harness(address) {
            if let Some(ref info) = res {
                if info.code_hash != KECCAK_EMPTY && info.code_hash != B256::ZERO {
                    rec.harness_code_hashes.insert(info.code_hash);
                }
            }
        } else {
            rec.any_non_harness_basic_read = true;
            if self.has_non_storage_override(address) {
                rec.fail_closed();
            } else if !rec.unwitnessed_account_read {
                rec.record_touched_account(address);
                if !rec.unwitnessed_account_read {
                    if let Some(ref info) = res {
                        if info.code_hash != KECCAK_EMPTY && info.code_hash != B256::ZERO {
                            rec.non_harness_code_hashes.insert(info.code_hash);
                        }
                    }
                }
            }
        }
        Ok(res)
    }

    #[inline]
    fn code_by_hash_ref(&self, code_hash: B256) -> std::result::Result<Bytecode, Self::Error> {
        let code = self.inner.code_by_hash_ref(code_hash)?;
        if code_hash != KECCAK_EMPTY && code_hash != B256::ZERO {
            let mut rec = self.recorded.borrow_mut();
            if !rec.unwitnessed_account_read
                && !rec.non_harness_code_hashes.contains(&code_hash)
                && !rec.harness_code_hashes.contains(&code_hash)
            {
                // Fail closed if code was loaded by hash without a witnessed account binding.
                rec.fail_closed();
            }
        }
        Ok(code)
    }

    #[inline]
    fn storage_ref(&self, address: Address, index: U256) -> std::result::Result<U256, Self::Error> {
        let val = self.inner.storage_ref(address, index)?;
        if !self.is_harness(address) {
            let mut rec = self.recorded.borrow_mut();
            if !rec.unwitnessed_account_read {
                if self.has_non_storage_override(address) {
                    rec.fail_closed();
                } else {
                    rec.record_touched_account(address);
                    if !rec.unwitnessed_account_read && rec.seen.insert((address, index)) {
                        if rec.slots.len() >= MAX_WITNESSED_SLOTS {
                            rec.fail_closed();
                        } else {
                            rec.slots
                                .push((address, B256::from(index.to_be_bytes::<32>())));
                        }
                    }
                }
            }
        }
        Ok(val)
    }

    #[inline]
    fn block_hash_ref(&self, number: u64) -> std::result::Result<B256, Self::Error> {
        {
            let mut rec = self.recorded.borrow_mut();
            rec.fail_closed();
        }
        self.inner.block_hash_ref(number)
    }
}

/// Pure-Rust strict witness environment key (P0-01 / EIP-3651):
/// ALL quote AND deterministic revert witnesses MUST strictly bind `fee_recipient`
/// (NEVER share across streams via static 0x41 opcode scanning).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ProbeWitnessEnvKey {
    pub parent_block_hash: B256,
    pub target_block: u64,
    pub timestamp: u64,
    pub base_fee: u64,
    pub fee_recipient: Address,
}

/// Pure-Rust deterministic witness cache entry for both `Success` and guarded `Revert` probes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeWitnessEntry {
    pub env: ProbeWitnessEnvKey,
    pub status_ok: bool,
    pub gas_used: u64,
    pub return_data: Bytes,
    pub error: Option<String>,
    /// `(address, slot, snapshot_slot_override_value)` where `None` means absent from L0 diff.
    pub witnessed_slots: Vec<(Address, U256, Option<U256>)>,
    /// Sorted unique non-harness accounts read via `basic_ref`, `code_by_hash_ref`, or `storage_ref`.
    pub touched_accounts: Vec<Address>,
}

impl ProbeWitnessEntry {
    /// Construct a deterministic witness entry enforcing all 3 Revert Guardrails + G4 Anti-Poisoning:
    /// 1. Only `ExecutionResult::Success` or `ExecutionResult::Revert` (`error == Some("revert")`),
    ///    NEVER Halt / OOG / timeout / MDBX error / EVM error (`ok == false`).
    /// 2. `!witnessed_slots.is_empty() && !unwitnessed_account_read`.
    /// 3. Binds full `touched_accounts` so any future `balance/nonce/code/state_clear` override
    ///    on ANY touched account immediately invalidates the entry.
    pub fn from_detailed_outcome(
        env: ProbeWitnessEnvKey,
        outcome: &DirtyEdgeDetailedOutcome,
        l0: &L0Overlay,
    ) -> Option<Self> {
        let r = &outcome.wire;
        if !r.ok || r.unwitnessed_account_read || r.witnessed_slots.is_empty() {
            return None;
        }
        // Guardrail 1: ONLY Success or authentic Revert (never Halt/OOG/timeout/error).
        if !r.status_ok && !outcome.revert_witness_eligible {
            return None;
        }
        // Guardrail 3: Reject if any touched account already had a non-storage override.
        for &addr in &outcome.touched_accounts {
            if l0.accounts.get(&addr).is_some_and(|ov| {
                ov.balance.is_some()
                    || ov.nonce.is_some()
                    || ov.code.is_some()
                    || ov.state_clear
            }) {
                return None;
            }
        }
        let witnessed_slots = r
            .witnessed_slots
            .iter()
            .map(|&(addr, slot_b256)| {
                let slot = U256::from_be_bytes(slot_b256.0);
                let val = l0
                    .accounts
                    .get(&addr)
                    .and_then(|ov| ov.state_diff.get(&slot).copied());
                (addr, slot, val)
            })
            .collect();
        Some(Self {
            env,
            status_ok: r.status_ok,
            gas_used: r.gas_used,
            return_data: r.return_data.clone(),
            error: r.error.clone(),
            witnessed_slots,
            touched_accounts: outcome.touched_accounts.clone(),
        })
    }

    /// Construct a deterministic witness entry directly from a decoded MVW1 binary wire
    /// `WireMdbxDirtyEdgeOutcome`, enforcing the exact same 3 Revert Guardrails + G4 anti-poisoning.
    pub fn from_wire_outcome(
        env: ProbeWitnessEnvKey,
        r: &WireMdbxDirtyEdgeOutcome,
        l0: &L0Overlay,
    ) -> Option<Self> {
        if !r.ok || r.unwitnessed_account_read || r.witnessed_slots.is_empty() {
            return None;
        }
        // Guardrail 1 & 3: Reverts MUST be explicitly revert_witness_eligible (`error == "revert"`)
        // AND carry non-empty `touched_accounts`.
        if !r.status_ok
            && (!r.revert_witness_eligible
                || r.error.as_deref() != Some("revert")
                || r.touched_accounts.is_empty())
        {
            return None;
        }
        for &addr in &r.touched_accounts {
            if l0.accounts.get(&addr).is_some_and(|ov| {
                ov.balance.is_some()
                    || ov.nonce.is_some()
                    || ov.code.is_some()
                    || ov.state_clear
            }) {
                return None;
            }
        }
        let witnessed_slots = r
            .witnessed_slots
            .iter()
            .map(|&(addr, slot_b256)| {
                let slot = U256::from_be_bytes(slot_b256.0);
                let val = l0
                    .accounts
                    .get(&addr)
                    .and_then(|ov| ov.state_diff.get(&slot).copied());
                (addr, slot, val)
            })
            .collect();
        Some(Self {
            env,
            status_ok: r.status_ok,
            gas_used: r.gas_used,
            return_data: r.return_data.clone(),
            error: r.error.clone(),
            witnessed_slots,
            touched_accounts: r.touched_accounts.clone(),
        })
    }

    /// Verify strict environment parity (`fee_recipient` included!), storage slot parity,
    /// AND zero non-storage (`balance/nonce/code/state_clear`) overrides on any `touched_account`.
    pub fn matches(&self, env: &ProbeWitnessEnvKey, l0: &L0Overlay) -> bool {
        if &self.env != env {
            return false;
        }
        for &addr in &self.touched_accounts {
            if l0.accounts.get(&addr).is_some_and(|ov| {
                ov.balance.is_some()
                    || ov.nonce.is_some()
                    || ov.code.is_some()
                    || ov.state_clear
            }) {
                return false;
            }
        }
        for &(addr, slot, expected_override) in &self.witnessed_slots {
            if l0.accounts.get(&addr).is_some_and(|ov| ov.state_clear) {
                return false;
            }
            let current = l0
                .accounts
                .get(&addr)
                .and_then(|ov| ov.state_diff.get(&slot).copied());
            if current != expected_override {
                return false;
            }
        }
        true
    }
}

/// Detailed probe outcome preserving `touched_accounts` and `revert_witness_eligible`
/// alongside the backward-compatible `WireMdbxDirtyEdgeOutcome`.
#[derive(Debug, Clone)]
pub struct DirtyEdgeDetailedOutcome {
    pub wire: WireMdbxDirtyEdgeOutcome,
    pub touched_accounts: Vec<Address>,
    pub any_non_harness_basic_read: bool,
    pub revert_witness_eligible: bool,
}

#[derive(Debug, Clone)]
pub struct DirtyEdgeDetailedResp {
    pub ok: bool,
    pub stale_tip: bool,
    pub state_masking_active: bool,
    pub cancelled: bool,
    pub fallback_reason: Option<String>,
    pub missing_code_bundle_ids: Vec<String>,
    pub threads_used: u32,
    pub results: Vec<DirtyEdgeDetailedOutcome>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
    /// Cumulative worker thread CPU microseconds (`CLOCK_THREAD_CPUTIME_ID`), orthogonal to `exec_ms`.
    pub cpu_time_us: u64,
    /// Count of MDBX batch read transactions opened during this batch.
    pub tx_open_count: u32,
    /// Cumulative wall microseconds spent inside `open_batch_tx`.
    pub tx_open_us: u64,
}

const MAINNET_CHAIN_ID: u64 = 1;
const BALANCE_OF_SELECTOR: [u8; 4] = [0x70, 0xa0, 0x82, 0x31];
const BALANCE_OF_GAS_LIMIT: u64 = 200_000;
const DEFAULT_CALL_GAS_LIMIT: u64 = 16_777_216;
const MAX_SAFE_THREADS: usize = 8;

fn default_chain_id() -> u64 {
    MAINNET_CHAIN_ID
}

fn default_call_gas_limit() -> u64 {
    DEFAULT_CALL_GAS_LIMIT
}

fn err_msg(msg: impl Into<String>) -> String {
    msg.into()
}

// ---------------------------------------------------------------------------
// Mainnet Hardfork Profile & Parsing Helpers
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MainnetProfile {
    pub spec: SpecId,
    pub blob_fraction: u64,
    pub max_block_blobs: u64,
}

pub fn mainnet_profile(timestamp: u64) -> Result<MainnetProfile> {
    if timestamp < 1_746_612_311 {
        return Err(err_msg("unsupported pre-Prague pinned profile"));
    }
    let spec = if timestamp >= 1_764_798_551 {
        SpecId::OSAKA
    } else {
        SpecId::PRAGUE
    };
    let (blob_fraction, max_block_blobs) = if timestamp >= 1_767_747_671 {
        (11_684_671, 21)
    } else if timestamp >= 1_765_290_071 {
        (8_346_193, 15)
    } else {
        (5_007_716, 9)
    };
    Ok(MainnetProfile {
        spec,
        blob_fraction,
        max_block_blobs,
    })
}

fn pinned_blob_price(excess: u64, fraction: u64) -> Result<u128> {
    let denominator = u128::from(fraction);
    let mut term = denominator;
    let mut output = 0u128;
    let mut i = 1u128;
    while term > 0 {
        output = output
            .checked_add(term)
            .ok_or_else(|| err_msg("blob fee overflow"))?;
        term = term
            .checked_mul(u128::from(excess))
            .ok_or_else(|| err_msg("blob fee overflow"))?
            / denominator
                .checked_mul(i)
                .ok_or_else(|| err_msg("blob fee overflow"))?;
        i += 1;
    }
    Ok(output / denominator)
}

fn parse_address(value: &str) -> Result<Address> {
    Address::from_str(value.trim()).map_err(|e| err_msg(format!("invalid address {value}: {e}")))
}

fn parse_b256(value: &str) -> Result<B256> {
    let bytes = parse_hex_bytes(value)?;
    if bytes.len() > 32 {
        return Err(err_msg(format!("b256 hex exceeds 32 bytes: {value}")));
    }
    let mut padded = [0u8; 32];
    padded[32 - bytes.len()..].copy_from_slice(&bytes);
    Ok(B256::from(padded))
}

fn parse_hex_bytes(value: &str) -> Result<Vec<u8>> {
    let s = value
        .trim()
        .strip_prefix("0x")
        .or_else(|| value.trim().strip_prefix("0X"))
        .unwrap_or(value.trim());
    if s.is_empty() {
        return Ok(Vec::new());
    }
    let owned;
    let normalized = if s.len() % 2 == 1 {
        owned = format!("0{s}");
        owned.as_str()
    } else {
        s
    };
    hex::decode(normalized).map_err(|e| err_msg(format!("invalid hex bytes {value}: {e}")))
}

fn parse_u256(value: &str) -> Result<U256> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed == "0x" || trimmed == "0X" {
        return Ok(U256::ZERO);
    }
    if trimmed.starts_with("0x") || trimmed.starts_with("0X") {
        let bytes = parse_hex_bytes(trimmed)?;
        if bytes.len() > 32 {
            return Err(err_msg(format!("u256 hex exceeds 32 bytes: {value}")));
        }
        Ok(U256::from_be_slice(&bytes))
    } else {
        U256::from_str(trimmed).map_err(|e| err_msg(format!("invalid decimal u256 {value}: {e}")))
    }
}

fn parse_u64_qty(value: &str) -> Result<u64> {
    let v = parse_u256(value)?;
    u64::try_from(v).map_err(|_| err_msg(format!("u64 overflow: {value}")))
}

fn parse_u128_qty(value: &str) -> Result<u128> {
    let v = parse_u256(value)?;
    u128::try_from(v).map_err(|_| err_msg(format!("u128 overflow: {value}")))
}

fn build_bytecode_with_hash(bytes: &[u8]) -> Result<(B256, Bytecode)> {
    global_immutable_bytecode_cache()
        .get_or_build_raw(bytes)
        .map_err(|e| err_msg(format!("invalid bytecode: {e}")))
}

fn build_bytecode(bytes: Vec<u8>) -> Result<Bytecode> {
    build_bytecode_with_hash(&bytes).map(|(_, bc)| bc)
}

#[inline]
fn tx_intrinsic_gas(data: &[u8]) -> u64 {
    let mut zeros = 0u64;
    let mut nonzeros = 0u64;
    for &b in data {
        if b == 0 {
            zeros += 1;
        } else {
            nonzeros += 1;
        }
    }
    21_000 + zeros * 4 + nonzeros * 16
}

fn format_signed_profit_parts(negative: bool, abs: U256) -> String {
    if negative {
        format!("-{abs}")
    } else {
        format!("{abs:#x}")
    }
}

fn format_wire_r3a_amount(amount: &WireR3aAmount) -> String {
    match amount {
        WireR3aAmount::U256(a) => format!("{a:#x}"),
        WireR3aAmount::Text(s) => s.clone(),
    }
}

// ---------------------------------------------------------------------------
// JSON Wire Schemas (Cleanly Compatible with TS Runtime)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetBlockEnvInput {
    pub number: u64,
    pub timestamp: u64,
    pub gas_limit: u64,
    pub base_fee_per_gas: u64,
    pub fee_recipient: String,
    #[serde(default)]
    pub prevrandao: Option<String>,
    #[serde(default)]
    pub excess_blob_gas: u64,
    #[serde(default)]
    pub blob_base_fee: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountOverrideInput {
    pub address: String,
    #[serde(default)]
    pub balance: Option<String>,
    #[serde(default)]
    pub nonce: Option<u64>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub code_bundle_id: Option<String>,
    #[serde(default)]
    pub state_clear: Option<bool>,
    #[serde(default)]
    pub state_diff: Vec<(String, String)>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessListEntryInput {
    pub address: String,
    #[serde(default)]
    pub storage_keys: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizationInput {
    pub chain_id: String,
    pub address: String,
    pub nonce: String,
    #[serde(default)]
    pub y_parity: Option<String>,
    #[serde(default)]
    pub v: Option<String>,
    pub r: String,
    pub s: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimCallInput {
    pub from: String,
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub data: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub gas: Option<String>,
    #[serde(default)]
    pub gas_limit: Option<u64>,
    #[serde(default)]
    pub gas_price: Option<String>,
    #[serde(default)]
    pub max_fee_per_gas: Option<String>,
    #[serde(default)]
    pub max_priority_fee_per_gas: Option<String>,
    #[serde(default)]
    pub nonce: Option<String>,
    #[serde(default, rename = "type")]
    pub tx_type: Option<String>,
    #[serde(default)]
    pub access_list: Vec<AccessListEntryInput>,
    #[serde(default)]
    pub authorization_list: Vec<AuthorizationInput>,
    #[serde(default)]
    pub blob_versioned_hashes: Vec<String>,
    #[serde(default)]
    pub max_fee_per_blob_gas: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R1SimulateRequest {
    #[serde(default = "default_chain_id")]
    pub chain_id: u64,
    pub parent_hash: String,
    pub target_env: TargetBlockEnvInput,
    pub calls: Vec<SimCallInput>,
    #[serde(default)]
    pub fetch_sender_nonce_for: Option<String>,
    #[serde(default)]
    pub state_overrides: Vec<AccountOverrideInput>,
    #[serde(default)]
    pub required_code_bundle_ids: Vec<String>,
    #[serde(default)]
    pub emit_state_diff: bool,
    #[serde(default)]
    pub validation: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmittedLogOut {
    pub address: String,
    pub topics: Vec<String>,
    pub data: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R1CallResultOut {
    pub status: String,
    pub gas_used: String,
    pub return_data: String,
    pub logs: Vec<EmittedLogOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountStateDiffOut {
    pub address: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub balance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nonce: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_clear: Option<bool>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub state_diff: Vec<(String, String)>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R1SimulateResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale_tip: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_masking_active: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verified_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on_chain_nonce: Option<String>,
    pub calls: Vec<R1CallResultOut>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub state_diff: Vec<AccountStateDiffOut>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub touched_addresses: Vec<String>,
    pub l2_mdbx_reads: u64,
    pub exec_us: f64,
}

// --- R2 Probing Types ---

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R2CallInput {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub data: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default = "default_call_gas_limit")]
    pub gas_limit: u64,
    #[serde(default)]
    pub gas_price: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R2EnvelopeInput {
    pub id: String,
    #[serde(default)]
    pub state_overrides: Vec<AccountOverrideInput>,
    pub calls: Vec<R2CallInput>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R2ProbesRequest {
    #[serde(default = "default_chain_id")]
    pub chain_id: u64,
    pub parent_hash: String,
    pub target_env: TargetBlockEnvInput,
    #[serde(default)]
    pub required_code_bundle_ids: Vec<String>,
    #[serde(default)]
    pub shared_state_overrides: Vec<AccountOverrideInput>,
    pub envelopes: Vec<R2EnvelopeInput>,
    #[serde(default)]
    pub max_threads: Option<usize>,
    #[serde(default)]
    pub deadline_ms_from_now: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R2CallOutcomeOut {
    pub status: String,
    pub gas_used: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_refund_inner_gas_used: Option<String>,
    pub return_data: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R2EnvelopeOutcomeOut {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evm_error: Option<String>,
    pub calls: Vec<R2CallOutcomeOut>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R2ProbesResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale_tip: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_masking_active: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub missing_code_bundle_ids: Vec<String>,
    pub outcomes: Vec<R2EnvelopeOutcomeOut>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
    pub cpu_time_us: u64,
    pub tx_open_count: u32,
    pub tx_open_us: u64,
}

// --- R3a Parametric Sizing Types ---

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aExplicitCallInput {
    #[serde(default)]
    pub amount_hex: Option<String>,
    pub data: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub gas_limit: Option<u64>,
    #[serde(default)]
    pub gas_price: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aTwoStageConfigInput {
    #[serde(default)]
    pub enabled: bool,
    pub weth_address: String,
    #[serde(default)]
    pub min_net_profit_wei: Option<String>,
    #[serde(default)]
    pub fine_top_k: Option<u32>,
    #[serde(default)]
    pub fine_count: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aCycleSizingInput {
    pub id: String,
    pub profit_token: String,
    pub executor: String,
    pub owner: String,
    #[serde(default)]
    pub template_calldata_hex: Option<String>,
    #[serde(default)]
    pub patch_offsets16: Vec<usize>,
    #[serde(default)]
    pub patch_offsets32: Vec<usize>,
    #[serde(default, alias = "minReturnOffsets32")]
    pub min_return_offsets: Vec<usize>,
    #[serde(default)]
    pub amounts_hex: Vec<String>,
    #[serde(default)]
    pub max_amount_in: Option<String>,
    #[serde(default)]
    pub calls: Vec<R3aExplicitCallInput>,
    #[serde(default)]
    pub pre_balance_slot: Option<String>,
    #[serde(default = "default_call_gas_limit")]
    pub gas_limit: u64,
    #[serde(default)]
    pub gas_price: Option<u64>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub state_overrides: Vec<AccountOverrideInput>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aSizingRequest {
    #[serde(default = "default_chain_id")]
    pub chain_id: u64,
    pub parent_hash: String,
    pub target_env: TargetBlockEnvInput,
    #[serde(default)]
    pub required_code_bundle_ids: Vec<String>,
    #[serde(default)]
    pub state_overrides: Vec<AccountOverrideInput>,
    pub cycles: Vec<R3aCycleSizingInput>,
    #[serde(default)]
    pub max_threads: Option<usize>,
    #[serde(default)]
    pub deadline_ms_from_now: Option<u64>,
    #[serde(default)]
    pub two_stage: Option<R3aTwoStageConfigInput>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aTrialOutcomeOut {
    pub amount_hex: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub not_run: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub evm_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gas_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_refund_inner_gas_used: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_balance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_balance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gross_profit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub return_data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aCycleOutcomeOut {
    pub id: String,
    pub ok: bool,
    pub trials: Vec<R3aTrialOutcomeOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pruned_stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub best_amount_hex: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub best_gross_profit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub best_gas_used: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub best_pre_balance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub best_post_balance: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fine_probes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x_vertex: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trials_run: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct R3aSizingResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale_tip: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_masking_active: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub missing_code_bundle_ids: Vec<String>,
    pub cycles: Vec<R3aCycleOutcomeOut>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
    pub cpu_time_us: u64,
    pub tx_open_count: u32,
    pub tx_open_us: u64,
}

// --- 8-Core New-Block Dirty-Edge Pricing Types ---

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyEdgeProbeInput {
    pub id: String,
    pub from: String,
    pub to: String,
    pub data: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default = "default_call_gas_limit")]
    pub gas_limit: u64,
    #[serde(default)]
    pub gas_price: Option<u64>,
    #[serde(default)]
    pub recorder: Option<String>,
    #[serde(default)]
    pub recorder_code_bundle_id: Option<String>,
    #[serde(default)]
    pub extra_overrides: Vec<AccountOverrideInput>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyEdgeBatchRequest {
    #[serde(default = "default_chain_id")]
    pub chain_id: u64,
    pub parent_hash: String,
    pub target_env: TargetBlockEnvInput,
    #[serde(default)]
    pub required_code_bundle_ids: Vec<String>,
    #[serde(default)]
    pub shared_state_overrides: Vec<AccountOverrideInput>,
    #[serde(default)]
    pub default_recorder_code_bundle_id: Option<String>,
    #[serde(default)]
    pub harness_addresses: Vec<String>,
    pub edges: Vec<DirtyEdgeProbeInput>,
    #[serde(default)]
    pub max_threads: Option<usize>,
    #[serde(default)]
    pub deadline_ms_from_now: Option<u64>,
    #[serde(default)]
    pub skip_witness: Option<bool>,
    /// When `true`, caller verifies `touchedAccounts` against any non-storage override
    /// (`balance/nonce/code/stateClear`), unlocking deterministic `ExecutionResult::Revert`
    /// witnesses guarded by all 3 guardrails. When `false`/omitted, Reverts touching any
    /// non-harness account's `basic_ref` fail closed (`unwitnessedAccountRead = true`) for G4 safety.
    #[serde(default)]
    pub touched_accounts_aware: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyEdgeProbeOutcomeOut {
    pub id: String,
    pub ok: bool,
    pub status: String,
    pub gas_used: String,
    pub return_data: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub witnessed_slots: Option<Vec<(String, String)>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub touched_accounts: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unwitnessed_account_read: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revert_witness_eligible: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirtyEdgeBatchResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale_tip: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_masking_active: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub missing_code_bundle_ids: Vec<String>,
    pub threads_used: usize,
    pub results: Vec<DirtyEdgeProbeOutcomeOut>,
    pub l2_mdbx_reads: u64,
    pub exec_ms: f64,
    pub cpu_time_us: u64,
    pub tx_open_count: u32,
    pub tx_open_us: u64,
}

// --- Seed & Tip-Delta Input Schemas ---

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedAccountInput {
    pub address: String,
    #[serde(default)]
    pub exists: Option<bool>,
    #[serde(default)]
    pub balance: Option<String>,
    #[serde(default)]
    pub nonce: Option<u64>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub code_hash: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedBlockStateInput {
    pub parent_number: u64,
    pub parent_hash: String,
    #[serde(default)]
    pub accounts: Vec<SeedAccountInput>,
    #[serde(default)]
    pub storages: Vec<(String, String, String)>,
    #[serde(default)]
    pub block_hashes: Vec<(u64, String)>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TipDeltaBlockInput {
    pub block_number: u64,
    pub block_hash: String,
    pub parent_hash: String,
    #[serde(default)]
    pub accounts: Vec<SeedAccountInput>,
    #[serde(default)]
    pub storages: Vec<(String, String, String)>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyTipDeltaInput {
    pub base_block_number: u64,
    pub base_block_hash: String,
    pub blocks: Vec<TipDeltaBlockInput>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetBlockHeadInput {
    pub parent_number: u64,
    pub parent_hash: String,
    #[serde(default)]
    pub recent_block_hashes: Vec<(u64, String)>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum FlexibleU64Input {
    Num(u64),
    Str(String),
}

impl FlexibleU64Input {
    fn parse(&self) -> Result<u64> {
        match self {
            Self::Num(n) => Ok(*n),
            Self::Str(s) => parse_u64_qty(s),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreAccountPatchInput {
    pub address: String,
    #[serde(default)]
    pub deleted: bool,
    #[serde(default)]
    pub balance: Option<String>,
    #[serde(default)]
    pub nonce: Option<FlexibleU64Input>,
    #[serde(default)]
    pub code_hash: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreStorageEntryInput {
    pub address: String,
    pub slot: String,
    pub value: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushBlockPrestateUnwindInput {
    pub block_number: u64,
    pub block_hash: String,
    pub parent_hash: String,
    #[serde(default)]
    pub pre_accounts: Vec<PreAccountPatchInput>,
    #[serde(default)]
    pub pre_storages: Vec<PreStorageEntryInput>,
}

fn parse_block_prestate_unwind_json(payload_json: &str) -> Result<BlockPrestateUnwind> {
    let req: PushBlockPrestateUnwindInput = serde_json::from_str(payload_json)
        .map_err(|e| err_msg(format!("invalid PushBlockPrestateUnwindInput: {e}")))?;
    let block_hash = parse_b256(&req.block_hash)?;
    let parent_hash = parse_b256(&req.parent_hash)?;
    let mut pre_accounts = HashMap::with_capacity(req.pre_accounts.len());
    let mut pre_bytecodes = HashMap::new();
    for acc in &req.pre_accounts {
        let addr = parse_address(&acc.address)?;
        if acc.deleted {
            pre_accounts.insert(
                addr,
                PreAccountPatch {
                    deleted: true,
                    ..Default::default()
                },
            );
            continue;
        }
        let balance = acc.balance.as_deref().map(parse_u256).transpose()?;
        let nonce = acc.nonce.as_ref().map(|n| n.parse()).transpose()?;
        let (code, code_hash) = if let Some(ref code_hex) = acc.code {
            let bytes = parse_hex_bytes(code_hex)?;
            if bytes.is_empty() {
                (Some(Bytecode::default()), Some(KECCAK_EMPTY))
            } else {
                let bc = build_bytecode(bytes)?;
                let h = bc.hash_slow();
                pre_bytecodes.insert(h, bc.clone());
                (Some(bc), Some(h))
            }
        } else if let Some(ref ch_hex) = acc.code_hash {
            if ch_hex.trim().is_empty() {
                (None, None)
            } else {
                (None, Some(parse_b256(ch_hex)?))
            }
        } else {
            (None, None)
        };
        pre_accounts.insert(
            addr,
            PreAccountPatch {
                deleted: false,
                balance,
                nonce,
                code,
                code_hash,
            },
        );
    }
    let mut pre_storages = HashMap::with_capacity(req.pre_storages.len());
    for st in &req.pre_storages {
        let addr = parse_address(&st.address)?;
        let slot = parse_u256(&st.slot)?;
        let val = parse_u256(&st.value)?;
        pre_storages.insert((addr, slot), val);
    }
    Ok(BlockPrestateUnwind {
        block_number: req.block_number,
        block_hash,
        parent_hash,
        pre_accounts,
        pre_storages,
        pre_bytecodes,
    })
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MdbxEngineOptions {
    #[serde(default)]
    pub open_mode: Option<String>,
    #[serde(default)]
    pub max_threads: Option<usize>,
    #[serde(default)]
    pub l1_max_accounts: Option<usize>,
    #[serde(default)]
    pub l1_max_slots: Option<usize>,
    #[serde(default)]
    pub l1_max_bytecode_bytes: Option<usize>,
}

// ---------------------------------------------------------------------------
// Core BlockEnv, TxEnv, Overlay, and Execution Helpers
// ---------------------------------------------------------------------------

pub fn build_block_env(env: &TargetBlockEnvInput) -> Result<(BlockEnv, MainnetProfile)> {
    let profile = mainnet_profile(env.timestamp)?;
    let mut block = BlockEnv::default();
    block.number = U256::from(env.number);
    block.timestamp = U256::from(env.timestamp);
    block.gas_limit = env.gas_limit;
    block.basefee = env.base_fee_per_gas;
    block.beneficiary = parse_address(&env.fee_recipient)?;
    block.prevrandao = match &env.prevrandao {
        Some(raw) => Some(parse_b256(raw)?),
        None => Some(B256::ZERO),
    };
    let blob_gasprice = match &env.blob_base_fee {
        Some(raw) => parse_u128_qty(raw)?,
        None => pinned_blob_price(env.excess_blob_gas, profile.blob_fraction)?,
    };
    block.blob_excess_gas_and_price = Some(BlobExcessGasAndPrice {
        excess_blob_gas: env.excess_blob_gas,
        blob_gasprice,
    });
    Ok((block, profile))
}

fn build_block_env_wire(
    env: &WireTargetEnv,
    blob_base_fee: Option<u128>,
) -> Result<(BlockEnv, MainnetProfile)> {
    let profile = mainnet_profile(env.timestamp)?;
    let mut block = BlockEnv::default();
    block.number = U256::from(env.number);
    block.timestamp = U256::from(env.timestamp);
    block.gas_limit = env.gas_limit;
    block.basefee = env.base_fee_per_gas;
    block.beneficiary = env.fee_recipient;
    block.prevrandao = Some(env.prevrandao.unwrap_or(B256::ZERO));
    let blob_gasprice = match blob_base_fee {
        Some(v) => v,
        None => pinned_blob_price(env.excess_blob_gas, profile.blob_fraction)?,
    };
    block.blob_excess_gas_and_price = Some(BlobExcessGasAndPrice {
        excess_blob_gas: env.excess_blob_gas,
        blob_gasprice,
    });
    Ok((block, profile))
}

fn json_target_env_to_wire(env: &TargetBlockEnvInput) -> Result<(WireTargetEnv, Option<u128>)> {
    let fee_recipient = parse_address(&env.fee_recipient)?;
    let prevrandao = env.prevrandao.as_deref().map(parse_b256).transpose()?;
    let blob_base_fee = env.blob_base_fee.as_deref().map(parse_u128_qty).transpose()?;
    Ok((
        WireTargetEnv {
            number: env.number,
            timestamp: env.timestamp,
            gas_limit: env.gas_limit,
            base_fee_per_gas: env.base_fee_per_gas,
            fee_recipient,
            prevrandao,
            excess_blob_gas: env.excess_blob_gas,
        },
        blob_base_fee,
    ))
}

fn json_bundle_id_to_wire(id: &str) -> WireBundleId {
    let norm = id.trim().to_ascii_lowercase();
    if norm.len() == 66 && norm.starts_with("0x") {
        if let Ok(h) = B256::from_str(&norm) {
            return WireBundleId::Hash(h);
        }
    }
    WireBundleId::Text(norm)
}

fn json_override_to_wire(ov: &AccountOverrideInput) -> Result<WireMdbxAccountOverride> {
    let address = parse_address(&ov.address)?;
    let balance = ov.balance.as_deref().map(parse_u256).transpose()?;
    let (inline_code, code_bundle_id) = if let Some(ref bid) = ov.code_bundle_id {
        (None, Some(json_bundle_id_to_wire(bid)))
    } else if let Some(ref code_hex) = ov.code {
        (Some(parse_hex_bytes(code_hex)?), None)
    } else {
        (None, None)
    };
    let mut state_diff = Vec::with_capacity(ov.state_diff.len());
    for (slot_hex, val_hex) in &ov.state_diff {
        state_diff.push((parse_u256(slot_hex)?, parse_u256(val_hex)?));
    }
    Ok(WireMdbxAccountOverride {
        address,
        balance,
        nonce: ov.nonce,
        inline_code,
        code_bundle_id,
        state_clear: ov.state_clear == Some(true),
        state_diff,
    })
}

fn apply_wire_overrides_to_l0(
    l0: &mut L0Overlay,
    overrides: &[WireMdbxAccountOverride],
    code_bundles: &HashMap<String, (B256, Bytecode)>,
    missing_bundles: &mut Vec<String>,
) -> Result<()> {
    for ov in overrides {
        let entry = l0.accounts.entry(ov.address).or_default();
        if ov.state_clear {
            entry.state_clear = true;
        }
        if let Some(b) = ov.balance {
            entry.balance = Some(b);
        }
        if let Some(n) = ov.nonce {
            entry.nonce = Some(n);
        }
        if let Some(ref bid) = ov.code_bundle_id {
            let norm = bid.normalized_string();
            if let Some((h, bc)) = code_bundles.get(&norm) {
                entry.set_code(bc.clone(), *h);
                l0.codes_by_hash.insert(*h, bc.clone());
            } else {
                missing_bundles.push(norm);
            }
        } else if let Some(ref code_bytes) = ov.inline_code {
            let (h, bc) = build_bytecode_with_hash(code_bytes)?;
            entry.set_code(bc.clone(), h);
            l0.codes_by_hash.insert(h, bc);
        }
        for &(slot, val) in &ov.state_diff {
            entry.state_diff.insert(slot, val);
        }
    }
    Ok(())
}

fn build_tx_env_from_sim_call(
    call: &SimCallInput,
    chain_id: u64,
    block_basefee: u64,
) -> Result<TxEnv> {
    let caller = parse_address(&call.from)?;
    let kind = match &call.to {
        Some(t) if !t.trim().is_empty() => TxKind::Call(parse_address(t)?),
        _ => TxKind::Create,
    };
    let data = Bytes::from(parse_hex_bytes(&call.data)?);
    let value = match &call.value {
        Some(v) => parse_u256(v)?,
        None => U256::ZERO,
    };
    let gas_limit = match (call.gas_limit, &call.gas) {
        (Some(gl), _) => gl,
        (None, Some(g)) => parse_u64_qty(g)?,
        (None, None) => DEFAULT_CALL_GAS_LIMIT,
    };

    let mut tx_type_opt: Option<u8> = match &call.tx_type {
        Some(t) => Some(parse_u64_qty(t)? as u8),
        None => None,
    };

    let (gas_price, gas_priority_fee) = if let Some(ref max_fee) = call.max_fee_per_gas {
        let mf = parse_u128_qty(max_fee)?;
        let mp = match &call.max_priority_fee_per_gas {
            Some(p) => parse_u128_qty(p)?,
            None => 0u128,
        };
        if tx_type_opt.is_none() {
            tx_type_opt = Some(2);
        }
        (mf, Some(mp))
    } else if let Some(ref gp) = call.gas_price {
        (parse_u128_qty(gp)?, None)
    } else {
        (u128::from(block_basefee), None)
    };

    let nonce = match &call.nonce {
        Some(n) => parse_u64_qty(n)?,
        None => 0u64,
    };

    let mut al_items = Vec::with_capacity(call.access_list.len());
    for entry in &call.access_list {
        let address = parse_address(&entry.address)?;
        let mut keys = Vec::with_capacity(entry.storage_keys.len());
        for k in &entry.storage_keys {
            keys.push(parse_b256(k)?);
        }
        al_items.push(AccessListItem {
            address,
            storage_keys: keys,
        });
    }

    let mut auth_list = Vec::with_capacity(call.authorization_list.len());
    for a in &call.authorization_list {
        let cid = parse_u256(&a.chain_id)?;
        let addr = parse_address(&a.address)?;
        let anonce = parse_u64_qty(&a.nonce)?;
        let r = parse_u256(&a.r)?;
        let s = parse_u256(&a.s)?;
        let y_parity_raw = match (&a.y_parity, &a.v) {
            (Some(yp), _) => parse_u64_qty(yp)?,
            (None, Some(v)) => parse_u64_qty(v)?,
            (None, None) => 0,
        };
        // Pass y_parity unmasked so alloy_eip7702 enforces y_parity <= 1 identically to Reth.
        let y_parity = u8::try_from(y_parity_raw).unwrap_or(u8::MAX);
        let signed = SignedAuthorization::new_unchecked(
            Authorization {
                chain_id: cid,
                address: addr,
                nonce: anonce,
            },
            y_parity,
            r,
            s,
        );
        auth_list.push(Either::Left(signed));
    }

    let mut blob_hashes = Vec::with_capacity(call.blob_versioned_hashes.len());
    for bh in &call.blob_versioned_hashes {
        blob_hashes.push(parse_b256(bh)?);
    }
    let max_fee_per_blob_gas = match &call.max_fee_per_blob_gas {
        Some(m) => parse_u128_qty(m)?,
        None => 0u128,
    };

    if !auth_list.is_empty() {
        tx_type_opt = Some(4);
    } else if !blob_hashes.is_empty() {
        tx_type_opt = Some(3);
    } else if tx_type_opt.is_none() && !al_items.is_empty() {
        tx_type_opt = Some(1);
    }
    let final_tx_type = tx_type_opt.unwrap_or(0);

    // For type 2/3/4 txs, revm requires gas_priority_fee to be Some(...) and computes
    // GASPRICE as min(max_fee, basefee + priority_fee). When the caller supplies only an
    // effective `gasPrice` (as eth_simulateV1 / buildVictimSimCall does), set priority fee
    // to `gas_price` (<= max_fee) so GASPRICE matches `gas_price` bit-for-bit.
    let final_prio = if final_tx_type >= 2 && gas_priority_fee.is_none() {
        Some(if call.max_fee_per_gas.is_some() { 0u128 } else { gas_price })
    } else {
        gas_priority_fee
    };

    let mut builder = TxEnv::builder()
        .tx_type(Some(final_tx_type))
        .caller(caller)
        .kind(kind)
        .gas_limit(gas_limit)
        .gas_price(gas_price)
        .gas_priority_fee(final_prio)
        .value(value)
        .data(data)
        .nonce(nonce)
        .chain_id(Some(chain_id))
        .access_list(AccessList(al_items))
        .blob_hashes(blob_hashes)
        .max_fee_per_blob_gas(max_fee_per_blob_gas);
    if !auth_list.is_empty() {
        builder = builder.authorization_list(auth_list);
    }
    Ok(builder.build_fill())
}

fn apply_overrides_to_l0(
    l0: &mut L0Overlay,
    overrides: &[AccountOverrideInput],
    code_bundles: &HashMap<String, (B256, Bytecode)>,
    missing_bundles: &mut Vec<String>,
) -> Result<()> {
    for ov in overrides {
        let addr = parse_address(&ov.address)?;
        let entry = l0.accounts.entry(addr).or_default();
        if ov.state_clear == Some(true) {
            entry.state_clear = true;
        }
        if let Some(ref b) = ov.balance {
            entry.balance = Some(parse_u256(b)?);
        }
        if let Some(n) = ov.nonce {
            entry.nonce = Some(n);
        }
        if let Some(ref bid) = ov.code_bundle_id {
            let norm = bid.trim().to_ascii_lowercase();
            if let Some((h, bc)) = code_bundles.get(&norm) {
                entry.set_code(bc.clone(), *h);
                l0.codes_by_hash.insert(*h, bc.clone());
            } else {
                missing_bundles.push(norm);
            }
        } else if let Some(ref code_hex) = ov.code {
            let bytes = parse_hex_bytes(code_hex)?;
            let (h, bc) = build_bytecode_with_hash(&bytes)?;
            entry.set_code(bc.clone(), h);
            l0.codes_by_hash.insert(h, bc);
        }
        for (slot_hex, val_hex) in &ov.state_diff {
            let slot = parse_u256(slot_hex)?;
            let val = parse_u256(val_hex)?;
            entry.state_diff.insert(slot, val);
        }
    }
    Ok(())
}

#[derive(Debug)]
enum BalanceReadError {
    ConcurrentMutation(String),
    FatalInfra(String),
    Other(String),
}

impl BalanceReadError {
    fn from_state_db(err: StateDbError) -> Self {
        match err {
            StateDbError::ConcurrentMutation(m) => Self::ConcurrentMutation(m),
            other if is_fatal_state_db_infra_err(&other) => {
                Self::FatalInfra(format_state_db_err(&other))
            }
            other => Self::Other(other.to_string()),
        }
    }

    fn is_concurrent_mutation(&self) -> bool {
        matches!(self, Self::ConcurrentMutation(_))
    }

    fn fatal_infra(&self) -> Option<&str> {
        match self {
            Self::FatalInfra(m) => Some(m.as_str()),
            _ => None,
        }
    }

    fn into_message(self) -> String {
        match self {
            Self::ConcurrentMutation(m) => format!("concurrent_mdbx_commit:{m}"),
            Self::FatalInfra(m) => m,
            Self::Other(m) => m,
        }
    }
}

fn read_profit_token_balance_generic<DB: DatabaseRef<Error = StateDbError>>(
    db: &mut CacheDB<DB>,
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    profit_token: Address,
    executor: Address,
    owner: Address,
    pre_balance_slot: Option<U256>,
) -> std::result::Result<U256, BalanceReadError> {
    if let Some(slot) = pre_balance_slot {
        db.basic(profit_token).map_err(BalanceReadError::from_state_db)?;
        return db
            .storage(profit_token, slot)
            .map_err(BalanceReadError::from_state_db);
    }
    if profit_token == Address::ZERO {
        let acc = db.basic(executor).map_err(BalanceReadError::from_state_db)?;
        return Ok(acc.map(|a| a.balance).unwrap_or(U256::ZERO));
    }

    let mut calldata = [0u8; 36];
    calldata[0..4].copy_from_slice(&BALANCE_OF_SELECTOR);
    calldata[16..36].copy_from_slice(executor.as_slice());

    let tx = TxEnv::builder()
        .tx_type(Some(0))
        .caller(owner)
        .to(profit_token)
        .gas_limit(BALANCE_OF_GAS_LIMIT)
        .gas_price(u128::from(block_env.basefee))
        .gas_priority_fee(None)
        .value(U256::ZERO)
        .data(Bytes::copy_from_slice(&calldata))
        .chain_id(Some(chain_id))
        .build_fill();

    let ctx = Context::mainnet()
        .modify_cfg_chained(|cfg| {
            cfg.chain_id = chain_id;
            cfg.set_spec_and_mainnet_gas_params(profile.spec);
            cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
            cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
            cfg.disable_eip3607 = true;
            cfg.disable_nonce_check = true;
            cfg.disable_balance_check = true;
            cfg.disable_base_fee = true;
            cfg.disable_block_gas_limit = true;
            cfg.tx_chain_id_check = false;
        })
        .with_block(block_env.clone())
        .with_db(&mut *db);
    let mut evm = ctx.build_mainnet();
    match evm.transact(tx) {
        Ok(res_and_state) => match &res_and_state.result {
            ExecutionResult::Success { output, .. } => {
                let bytes = output.data().as_ref();
                if bytes.len() < 32 {
                    return Err(BalanceReadError::Other(format!(
                        "balanceOf({executor:#x}) on {profit_token:#x} returned {} bytes (< 32)",
                        bytes.len()
                    )));
                }
                Ok(U256::from_be_slice(&bytes[0..32]))
            }
            ExecutionResult::Revert { .. } => Err(BalanceReadError::Other(format!(
                "balanceOf({executor:#x}) on {profit_token:#x} reverted"
            ))),
            ExecutionResult::Halt { reason, .. } => Err(BalanceReadError::Other(format!(
                "balanceOf({executor:#x}) on {profit_token:#x} halted: {reason:?}"
            ))),
        },
        Err(EVMError::Database(db_err)) => Err(BalanceReadError::from_state_db(db_err)),
        Err(err) => Err(BalanceReadError::Other(format!("balanceOf evm-error: {err}"))),
    }
}

/// Zero-`CacheDB` read-only overlay of post-tx `EvmState` over an immutable `DatabaseRef` (`C11`).
/// Used ONLY for rare non-standard / proxy / rebasing `pre_balance_slot.is_none()` `Success` trials
/// to execute `balanceOf(executor)` against post-tx state without cloning or committing `EvmState`.
struct EvmStateOverlayDb<'a, DB> {
    base: &'a DB,
    state: &'a EvmState,
}

impl<DB: DatabaseRef<Error = StateDbError>> DatabaseRef for EvmStateOverlayDb<'_, DB> {
    type Error = StateDbError;

    #[inline]
    fn basic_ref(&self, address: Address) -> std::result::Result<Option<AccountInfo>, Self::Error> {
        if let Some(acc) = self.state.get(&address) {
            if acc.is_touched() {
                if acc.is_selfdestructed() {
                    return Ok(None);
                }
                return Ok(Some(acc.info.clone()));
            }
        }
        self.base.basic_ref(address)
    }

    #[inline]
    fn code_by_hash_ref(&self, code_hash: B256) -> std::result::Result<Bytecode, Self::Error> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Bytecode::default());
        }
        for acc in self.state.values() {
            if acc.is_touched() && !acc.is_selfdestructed() && acc.info.code_hash == code_hash {
                if let Some(ref code) = acc.info.code {
                    return Ok(code.clone());
                }
            }
        }
        self.base.code_by_hash_ref(code_hash)
    }

    #[inline]
    fn storage_ref(&self, address: Address, index: U256) -> std::result::Result<U256, Self::Error> {
        if let Some(acc) = self.state.get(&address) {
            if acc.is_touched() {
                if acc.is_selfdestructed() {
                    return Ok(U256::ZERO);
                }
                if let Some(sv) = acc.storage.get(&index) {
                    return Ok(sv.present_value);
                }
                if acc.is_created() {
                    return Ok(U256::ZERO);
                }
            }
        }
        self.base.storage_ref(address, index)
    }

    #[inline]
    fn block_hash_ref(&self, number: u64) -> std::result::Result<B256, Self::Error> {
        self.base.block_hash_ref(number)
    }
}

/// Zero-`CacheDB` variant of [`read_profit_token_balance_generic`] reading directly from `&DB`
/// (with `NotExisting` short-circuit identical to `CacheDB::storage`).
fn read_profit_token_balance_ref<DB: DatabaseRef<Error = StateDbError>>(
    read_db: &DB,
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    profit_token: Address,
    executor: Address,
    owner: Address,
    pre_balance_slot: Option<U256>,
) -> std::result::Result<U256, BalanceReadError> {
    if let Some(slot) = pre_balance_slot {
        if read_db
            .basic_ref(profit_token)
            .map_err(BalanceReadError::from_state_db)?
            .is_none()
        {
            return Ok(U256::ZERO);
        }
        return read_db
            .storage_ref(profit_token, slot)
            .map_err(BalanceReadError::from_state_db);
    }
    if profit_token == Address::ZERO {
        let acc = read_db
            .basic_ref(executor)
            .map_err(BalanceReadError::from_state_db)?;
        return Ok(acc.map(|a| a.balance).unwrap_or(U256::ZERO));
    }

    let mut calldata = [0u8; 36];
    calldata[0..4].copy_from_slice(&BALANCE_OF_SELECTOR);
    calldata[16..36].copy_from_slice(executor.as_slice());

    let tx = TxEnv::builder()
        .tx_type(Some(0))
        .caller(owner)
        .to(profit_token)
        .gas_limit(BALANCE_OF_GAS_LIMIT)
        .gas_price(u128::from(block_env.basefee))
        .gas_priority_fee(None)
        .value(U256::ZERO)
        .data(Bytes::copy_from_slice(&calldata))
        .chain_id(Some(chain_id))
        .build_fill();

    let ctx = Context::mainnet()
        .modify_cfg_chained(|cfg| {
            cfg.chain_id = chain_id;
            cfg.set_spec_and_mainnet_gas_params(profile.spec);
            cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
            cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
            cfg.disable_eip3607 = true;
            cfg.disable_nonce_check = true;
            cfg.disable_balance_check = true;
            cfg.disable_base_fee = true;
            cfg.disable_block_gas_limit = true;
            cfg.tx_chain_id_check = false;
        })
        .with_block(block_env.clone())
        .with_db(WrapDatabaseRef(read_db));
    let mut evm = ctx.build_mainnet();
    match evm.transact(tx) {
        Ok(res_and_state) => match &res_and_state.result {
            ExecutionResult::Success { output, .. } => {
                let bytes = output.data().as_ref();
                if bytes.len() < 32 {
                    return Err(BalanceReadError::Other(format!(
                        "balanceOf({executor:#x}) on {profit_token:#x} returned {} bytes (< 32)",
                        bytes.len()
                    )));
                }
                Ok(U256::from_be_slice(&bytes[0..32]))
            }
            ExecutionResult::Revert { .. } => Err(BalanceReadError::Other(format!(
                "balanceOf({executor:#x}) on {profit_token:#x} reverted"
            ))),
            ExecutionResult::Halt { reason, .. } => Err(BalanceReadError::Other(format!(
                "balanceOf({executor:#x}) on {profit_token:#x} halted: {reason:?}"
            ))),
        },
        Err(EVMError::Database(db_err)) => Err(BalanceReadError::from_state_db(db_err)),
        Err(err) => Err(BalanceReadError::Other(format!("balanceOf evm-error: {err}"))),
    }
}

fn patch_u128_u256_and_min_return(
    template: &[u8],
    offsets16: &[usize],
    offsets32: &[usize],
    min_return_offsets32: &[usize],
    amount: U256,
) -> Result<Bytes> {
    if min_return_offsets32.is_empty() {
        return patch_u128_and_u256_amounts(template, offsets16, offsets32, amount);
    }
    if !offsets16.is_empty() && amount > U256::from(u128::MAX) {
        return Err(err_msg(format!(
            "r3a patch_offsets16 amount overflow: {amount:#x} exceeds u128::MAX"
        )));
    }
    let min_ret = amount.checked_add(U256::from(1u64)).ok_or_else(|| {
        err_msg(format!(
            "r3a min_return_offsets32 overflow: {amount:#x} + 1 exceeds U256::MAX"
        ))
    })?;
    let mut buf = template.to_vec();
    let be32 = amount.to_be_bytes::<32>();
    let min_be32 = min_ret.to_be_bytes::<32>();
    for &off in offsets16 {
        if off + 16 > buf.len() {
            return Err(err_msg(format!("patch_offsets16 OOB: {off}+16 > {}", buf.len())));
        }
        buf[off..off + 16].copy_from_slice(&be32[16..32]);
    }
    for &off in offsets32 {
        if off + 32 > buf.len() {
            return Err(err_msg(format!("patch_offsets32 OOB: {off}+32 > {}", buf.len())));
        }
        buf[off..off + 32].copy_from_slice(&be32);
    }
    for &off in min_return_offsets32 {
        if off + 32 > buf.len() {
            return Err(err_msg(format!(
                "min_return_offsets32 OOB: {off}+32 > {}",
                buf.len()
            )));
        }
        buf[off..off + 32].copy_from_slice(&min_be32);
    }
    Ok(Bytes::from(buf))
}

fn patch_u128_and_u256_amounts(
    template: &[u8],
    offsets16: &[usize],
    offsets32: &[usize],
    amount: U256,
) -> Result<Bytes> {
    if !offsets16.is_empty() && amount > U256::from(u128::MAX) {
        return Err(err_msg(format!(
            "r3a patch_offsets16 amount overflow: {amount:#x} exceeds u128::MAX"
        )));
    }
    let mut buf = template.to_vec();
    let be32 = amount.to_be_bytes::<32>();
    for &off in offsets16 {
        if off + 16 > buf.len() {
            return Err(err_msg(format!("patch_offsets16 OOB: {off}+16 > {}", buf.len())));
        }
        buf[off..off + 16].copy_from_slice(&be32[16..32]);
    }
    for &off in offsets32 {
        if off + 32 > buf.len() {
            return Err(err_msg(format!("patch_offsets32 OOB: {off}+32 > {}", buf.len())));
        }
        buf[off..off + 32].copy_from_slice(&be32);
    }
    Ok(Bytes::from(buf))
}

// ---------------------------------------------------------------------------
// Two-Stage R3a Sizing Math Helpers (Zero-Float Exact U256/U512)
// ---------------------------------------------------------------------------

const R3A_TWO_STAGE_DEFAULT_FINE_TOP_K: usize = 3;
const R3A_TWO_STAGE_DEFAULT_FINE_COUNT: usize = 4;
const R3A_TWO_STAGE_MAX_FINE_COUNT: usize = 8;
const R3A_PARABOLIC_SCALE: u128 = 1_000_000_000_000;
const WETH_CANONICAL_HEX_LOWER: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const NON_WETH_PLACEHOLDER_HEX: &str = "0x0000000000000000000000000000000000000000";

/// Delegates to `/rust-anything`-gated `deadline_grid_abi::build_whale_extrapolation_grid` (`P0-B1`),
/// preserving 100% parity with `eth-simulate-v1.ts:L442` (`amountToken == WETH && top >= 32 WETH`,
/// non-WETH `top >= seed * 500`, `[top, 4x, 16x, min(cap, 32x)]` up to `2048 WETH`).
fn build_whale_extrapolation_grid(
    is_weth_profit: bool,
    coarse_amounts: &[U256],
    max_amount_in: Option<U256>,
    _has_p16: bool,
    best_amount: U256,
) -> Option<(U256, U256, Vec<U256>)> {
    let top_coarse = *coarse_amounts.last()?;
    let token_tag = if is_weth_profit {
        WETH_CANONICAL_HEX_LOWER
    } else {
        NON_WETH_PLACEHOLDER_HEX
    };
    let grid = mev_contracts::whale_grid::build_whale_extrapolation_grid(
        token_tag,
        coarse_amounts,
        max_amount_in,
        true,
        U256::ZERO,
        U256::from(1u64),
        best_amount,
    )?;
    Some((top_coarse, grid.eff_cap, grid.whale_grid))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum R3aTrialClass {
    /// `status_ok == true && !gross_profit_negative && gross_profit_abs > 0`
    Positive(U256),
    /// `status_ok == true && (gross_profit_negative || gross_profit_abs == 0)`
    NonPositive,
    /// `status_ok == false && error == Some("revert")`
    AuthenticRevert,
    /// `timed_out || !ok || evm_error.is_some() || exec.is_none() || non-revert Halt`
    InfraOrHaltError,
}

#[inline]
fn make_not_run_trial(amount: WireR3aAmount) -> WireMdbxR3aTrialOutcome {
    WireMdbxR3aTrialOutcome {
        amount,
        ok: true,
        timed_out: false,
        not_run: true,
        evm_error: None,
        exec: None,
    }
}

#[inline]
fn make_timed_out_not_run_trial(amount: WireR3aAmount) -> WireMdbxR3aTrialOutcome {
    WireMdbxR3aTrialOutcome {
        amount,
        ok: false,
        timed_out: true,
        not_run: true,
        evm_error: None,
        exec: None,
    }
}

#[inline]
fn classify_r3a_trial(t: &WireMdbxR3aTrialOutcome) -> R3aTrialClass {
    if !t.ok || t.timed_out || t.not_run || t.evm_error.is_some() {
        return R3aTrialClass::InfraOrHaltError;
    }
    let Some(ex) = &t.exec else {
        return R3aTrialClass::InfraOrHaltError;
    };
    if ex.status_ok {
        if !ex.gross_profit_negative && !ex.gross_profit_abs.is_zero() {
            R3aTrialClass::Positive(ex.gross_profit_abs)
        } else {
            R3aTrialClass::NonPositive
        }
    } else if ex.error.as_deref() == Some("revert") {
        R3aTrialClass::AuthenticRevert
    } else {
        // Non-revert Halt (e.g. OutOfGas, InvalidFEOpcode) must fail closed.
        R3aTrialClass::InfraOrHaltError
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SignedU256 {
    neg: bool,
    abs: U256,
}

impl SignedU256 {
    #[inline]
    fn diff(pos: U256, sub: U256) -> Self {
        if pos >= sub {
            Self {
                neg: false,
                abs: pos - sub,
            }
        } else {
            Self {
                neg: true,
                abs: sub - pos,
            }
        }
    }
}

impl Ord for SignedU256 {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self.neg, other.neg) {
            (false, true) => std::cmp::Ordering::Greater,
            (true, false) => std::cmp::Ordering::Less,
            (false, false) => self.abs.cmp(&other.abs),
            (true, true) => other.abs.cmp(&self.abs),
        }
    }
}

impl PartialOrd for SignedU256 {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[inline]
fn u512_to_u256(v: U512) -> Option<U256> {
    let limbs = v.as_limbs();
    if limbs[4] != 0 || limbs[5] != 0 || limbs[6] != 0 || limbs[7] != 0 {
        return None;
    }
    Some(U256::from_limbs([limbs[0], limbs[1], limbs[2], limbs[3]]))
}

/// Exact `ceil((a * b) / d)` using 512-bit integer arithmetic.
/// Returns `None` on zero denominator or if the quotient overflows `U256::MAX`.
#[inline]
fn mul_ceil_div_u256(a: U256, b: U256, d: U256) -> Option<U256> {
    if d.is_zero() {
        return None;
    }
    if a.is_zero() || b.is_zero() {
        return Some(U256::ZERO);
    }
    let prod: U512 = a.widening_mul(b);
    let denom = U512::from(d);
    let (q, rem) = prod.div_rem(denom);
    let q_ceil = if rem.is_zero() {
        q
    } else {
        q.checked_add(U512::from(1u64))?
    };
    u512_to_u256(q_ceil)
}

/// Exact `floor((a * b) / d)` using 512-bit integer arithmetic.
#[inline]
fn mul_floor_div_u256(a: U256, b: U256, d: U256) -> Option<U256> {
    if d.is_zero() {
        return None;
    }
    if a.is_zero() || b.is_zero() {
        return Some(U256::ZERO);
    }
    let prod: U512 = a.widening_mul(b);
    let q = prod / U512::from(d);
    u512_to_u256(q)
}

/// Step B-2 exact integer ceiling concave-envelope upper bound `u_concave` over `[0, infinity)`.
///
/// Returns `None` (caller MUST fail open) whenever:
/// - `best_idx + 1 >= trials.len()` (curve is still rising / unbracketed at top of coarse grid),
/// - coarse amounts in `0..=best_idx + 1` are non-numeric or not strictly positive increasing,
/// - any coarse point `<= best_idx` is not strictly positive,
/// - `trials[best_idx + 1]` beat `best_idx` or hit `InfraOrHaltError`,
/// - `best_idx == 0` and `trials[1]` reverted (concave curve is unbounded above on `(0, x_0)`), or
/// - any bound overflows `U256::MAX`.
fn compute_concave_upper_bound(
    trials: &[WireMdbxR3aTrialOutcome],
    best_idx: usize,
) -> Option<U256> {
    if best_idx + 1 >= trials.len() {
        return None;
    }
    let mut xs = Vec::with_capacity(best_idx + 2);
    for (i, t) in trials.iter().enumerate().take(best_idx + 2) {
        let WireR3aAmount::U256(x) = t.amount else {
            return None;
        };
        if x.is_zero() {
            return None;
        }
        if i > 0 && x <= xs[i - 1] {
            return None;
        }
        xs.push(x);
    }
    let mut fs = Vec::with_capacity(best_idx + 1);
    for t in trials.iter().take(best_idx + 1) {
        let R3aTrialClass::Positive(f) = classify_r3a_trial(t) else {
            return None;
        };
        fs.push(f);
    }
    let k = best_idx;
    let x_k = xs[k];
    let f_k = fs[k];
    let x_next = xs[k + 1];
    let dx_right = x_next - x_k;

    let diff_k_next: Option<U256> = match classify_r3a_trial(&trials[k + 1]) {
        R3aTrialClass::InfraOrHaltError => return None,
        R3aTrialClass::AuthenticRevert => None,
        R3aTrialClass::Positive(next_f) => {
            if next_f > f_k {
                // Point k+1 actually beat k -> not peaked -> fail open.
                return None;
            }
            Some(f_k - next_f)
        }
        R3aTrialClass::NonPositive => {
            let ex = trials[k + 1].exec.as_ref()?;
            if ex.gross_profit_negative {
                Some(f_k.checked_add(ex.gross_profit_abs)?)
            } else if f_k >= ex.gross_profit_abs {
                Some(f_k - ex.gross_profit_abs)
            } else {
                return None;
            }
        }
    };

    // Right side `[x_k, x_{k+1}]`: bounded above by left secant slope `s_curr` into `x_k`.
    let (sc_num, sc_den) = if k == 0 {
        (f_k, x_k)
    } else if f_k > fs[k - 1] {
        (f_k - fs[k - 1], x_k - xs[k - 1])
    } else {
        (U256::ZERO, U256::from(1u64))
    };

    // Empirical concavity check: if `k >= 1` and observed secant slopes increased
    // (`s_curr > s_prev`, e.g., fixed fee `f(0) < 0` or UniV3 liquidity tick jump),
    // the curve violates concavity -> MUST fail open (`None`)!
    let prev_slope = if k >= 1 {
        let (sp_num, sp_den) = if k == 1 {
            (fs[0], xs[0])
        } else if fs[k - 1] > fs[k - 2] {
            (fs[k - 1] - fs[k - 2], xs[k - 1] - xs[k - 2])
        } else {
            (U256::ZERO, U256::from(1u64))
        };
        if f_k > fs[k - 1] {
            let lhs: U512 = sc_num.widening_mul(sp_den);
            let rhs: U512 = sp_num.widening_mul(sc_den);
            if lhs > rhs {
                return None;
            }
        }
        Some((sp_num, sp_den))
    } else {
        None
    };

    let u_right = f_k.checked_add(mul_ceil_div_u256(sc_num, dx_right, sc_den)?)?;

    // Left side `[x_{k-1}, x_k]` (with `(x_{-1}, f_{-1}) = (0, 0)`).
    let u_left = if k == 0 {
        // With only `(0, 0)`, `(x_0, f_0 > 0)`, and a revert at `x_1` (`diff_k_next == None`),
        // a concave curve `f` (`f(0) = 0`) is unbounded above on `(0, x_0)` -> MUST fail open!
        let diff = diff_k_next?;
        // Exact right-backward concave secant bound on `[0, x_0]`:
        // `f(x) <= f_0 + ((f_0 - f_1) / (x_1 - x_0)) * (x_0 - x) <= f_0 + ceil((f_0 - f_1) * x_0 / (x_1 - x_0))`.
        f_k.checked_add(mul_ceil_div_u256(diff, x_k, dx_right)?)?
    } else {
        let dx_left = x_k - xs[k - 1];
        let (sp_num, sp_den) = prev_slope.expect("k >= 1 has prev_slope");
        let u_left_l = fs[k - 1].checked_add(mul_ceil_div_u256(sp_num, dx_left, sp_den)?)?;
        if let Some(diff) = diff_k_next {
            let u_left_r = f_k.checked_add(mul_ceil_div_u256(diff, dx_left, dx_right)?)?;
            u_left_l.min(u_left_r)
        } else {
            u_left_l
        }
    };

    Some(u_left.max(u_right).max(f_k))
}

/// Conservative Step B-2 `gas_floor` using `min(gas_used)` across positive coarse trials `0..=best_idx`
/// with diagnostic overhead (`-10_000`) and 20% EIP-3529 refund margin (`* 4 / 5`), matching
/// `eth-simulate-v1.ts` so smaller-`x*` tick savings + standalone execution never cause false kills.
#[inline]
fn compute_conservative_gas_floor_wei(
    trials: &[WireMdbxR3aTrialOutcome],
    best_idx: usize,
    fallback_gas_used: u64,
    basefee: U256,
    min_net_profit_wei: U256,
) -> U256 {
    let min_pos_gas = trials
        .iter()
        .take(best_idx + 1)
        .filter_map(|t| {
            if matches!(classify_r3a_trial(t), R3aTrialClass::Positive(_)) {
                t.exec.as_ref().map(|ex| ex.gas_used)
            } else {
                None
            }
        })
        .min()
        .unwrap_or(fallback_gas_used);
    let conservative_gas_units = min_pos_gas.saturating_sub(10_000).saturating_mul(4) / 5;
    U256::from(conservative_gas_units)
        .saturating_mul(basefee)
        .saturating_add(min_net_profit_wei)
}

/// Exact 1e12 fixed-point concave parabolic vertex + interior peak profit estimator
/// matching `solver-batch-probe.ts` (`L791-901`) and `sim-amount-search.ts` (`estimateParabolicVertex`).
/// Returning `(x_vertex, y_peak)` in exact U512 arithmetic enables Step B-3 Top-K to rank
/// by concave/parabolic interior peak potential so a cycle with a lower coarse grid point
/// but a higher interior peak is never falsely dropped before fine search.
fn estimate_parabolic_vertex_and_peak_u256(
    positives: &[(U256, U256)],
    cur_lo: U256,
    cur_hi: U256,
    cur_best: U256,
) -> Option<(U256, U256)> {
    if cur_hi <= cur_lo.saturating_add(U256::from(1u64))
        || cur_best.is_zero()
        || positives.len() < 2
    {
        return None;
    }
    let pos_best_idx = positives.iter().position(|(a, _)| *a == cur_best)?;
    let s = U512::from(R3A_PARABOLIC_SCALE);
    let s_sq = s * s;
    let two = U512::from(2u64);

    // Case 1: 3-point interior parabola bracketing `pos_best_idx`.
    if pos_best_idx > 0 && pos_best_idx + 1 < positives.len() {
        let (x0, y0) = positives[pos_best_idx - 1];
        let (x1, y1) = positives[pos_best_idx];
        let (x2, y2) = positives[pos_best_idx + 1];
        let x0w = U512::from(x0);
        let x1w = U512::from(x1);
        let x2w = U512::from(x2);
        let y0w = U512::from(y0);
        let y1w = U512::from(y1);
        let y2w = U512::from(y2);
        if x1w > x0w && x2w > x1w && y1w > U512::ZERO {
            let dx0 = ((x1w - x0w) * s) / x2w;
            let dx2 = ((x2w - x1w) * s) / x2w;
            let dy10 = s.saturating_sub((y0w * s) / y1w);
            let dy12 = s.saturating_sub((y2w * s) / y1w);
            let denom = two * (dx0 * dy12 + dx2 * dy10);
            if denom > s {
                let term_a = dx0 * dx0 * dy12;
                let term_b = dx2 * dx2 * dy10;
                let x1s = (x1w * s) / x2w;
                let (diff_t, delta, cand_w) = if term_a >= term_b {
                    let diff_t = term_a - term_b;
                    let delta = (diff_t + denom / two) / denom;
                    let cw = if x1s > delta {
                        Some((x2w * (x1s - delta)) / s)
                    } else {
                        None
                    };
                    (diff_t, delta, cw)
                } else {
                    let diff_t = term_b - term_a;
                    let delta = (diff_t + denom / two) / denom;
                    (diff_t, delta, Some((x2w * (x1s + delta)) / s))
                };
                if let Some(cw) = cand_w {
                    if let Some(cand) = u512_to_u256(cw) {
                        if cand > cur_lo && cand < cur_hi {
                            let extra_den = two * dx0 * dx2 * (dx0 + dx2) * s;
                            let y_peak = if !extra_den.is_zero() {
                                y1w.checked_mul(diff_t)
                                    .and_then(|v| v.checked_mul(delta))
                                    .and_then(|num| u512_to_u256(num / extra_den))
                                    .map(|extra| y1.saturating_add(extra))
                                    .unwrap_or(y1)
                            } else {
                                y1
                            };
                            return Some((cand, y_peak.max(y1)));
                        }
                    }
                }
            }
        }
    }

    // Case 2: Zero-anchored AMM parabola through `(0, 0), (x1, y1), (x2, y2)`.
    let ((x1, y1), (x2, y2)) = if pos_best_idx > 0 {
        (positives[pos_best_idx - 1], positives[pos_best_idx])
    } else {
        (positives[0], positives[1])
    };
    let scale_y = y1.max(y2);
    if x1.is_zero() || x2 <= x1 || scale_y.is_zero() {
        return None;
    }
    let x1w = U512::from(x1);
    let x2w = U512::from(x2);
    let y1w = U512::from(y1);
    let y2w = U512::from(y2);
    let syw = U512::from(scale_y);

    let x1s = (x1w * s) / x2w;
    if x1s > U512::ZERO && x1s < s {
        let y1s = (y1w * s) / syw;
        let y2s = (y2w * s) / syw;
        let term_a = y1s * s;
        let term_b = y2s * x1s;
        if term_a > term_b + x1s {
            let denom = two * (term_a - term_b);
            let num2 = y1s * s_sq - y2s * (x1s * x1s);
            let delta = (num2 + denom / two) / denom;
            let cand_w = (x2w * delta) / s;
            if let Some(cand) = u512_to_u256(cand_w) {
                if cand > cur_lo && cand < cur_hi {
                    let y_den = two * s_sq * x1s * (s - x1s);
                    let y_peak = if !y_den.is_zero() {
                        syw.checked_mul(num2)
                            .and_then(|v| v.checked_mul(delta))
                            .and_then(|num| u512_to_u256(num / y_den))
                            .unwrap_or(scale_y)
                    } else {
                        scale_y
                    };
                    return Some((cand, y_peak.max(scale_y)));
                }
            }
        }
    }
    None
}

/// Zero-anchored signed parabola through `(0, 0), (x1, +y1), (x2, -neg_y2_abs)` when only
/// one positive coarse point exists and its right coarse neighbor returned a clean non-positive
/// profit (not a revert). Returns `(x_vertex, y_peak)` in exact U512 arithmetic.
fn estimate_signed_zero_anchored_peak_u256(
    x1: U256,
    y1: U256,
    x2: U256,
    neg_y2_abs: U256,
    cur_lo: U256,
    cur_hi: U256,
) -> Option<(U256, U256)> {
    if cur_hi <= cur_lo.saturating_add(U256::from(1u64))
        || x1.is_zero()
        || y1.is_zero()
        || x2 <= x1
    {
        return None;
    }
    let scale_y = y1.max(neg_y2_abs);
    if scale_y.is_zero() {
        return None;
    }
    let s = U512::from(R3A_PARABOLIC_SCALE);
    let s_sq = s * s;
    let two = U512::from(2u64);
    let x1w = U512::from(x1);
    let x2w = U512::from(x2);
    let y1w = U512::from(y1);
    let y2w = U512::from(neg_y2_abs);
    let syw = U512::from(scale_y);

    let x1s = (x1w * s) / x2w;
    if x1s == U512::ZERO || x1s >= s {
        return None;
    }
    let y1s = (y1w * s) / syw;
    // Require >= 3 significant digits in normalized `y1s` to avoid precision loss when `neg_y2_abs >> y1`.
    if y1s < U512::from(1_000u64) {
        return None;
    }
    let y2n = (y2w * s) / syw;
    let denom = two * (y1s * s + y2n * x1s);
    if denom == U512::ZERO {
        return None;
    }
    let num2 = y1s * s_sq + y2n * (x1s * x1s);
    let delta = (num2 + denom / two) / denom;
    let cand = u512_to_u256((x2w * delta) / s)?;
    if cand > cur_lo && cand < cur_hi {
        let y_den = two * s_sq * x1s * (s - x1s);
        let y_peak = if !y_den.is_zero() {
            syw.checked_mul(num2)
                .and_then(|v| v.checked_mul(delta))
                .and_then(|num| u512_to_u256(num / y_den))
                .unwrap_or(y1)
        } else {
            y1
        };
        return Some((cand, y_peak.max(y1)));
    }
    None
}

#[allow(dead_code)]
fn estimate_parabolic_vertex_u256(
    positives: &[(U256, U256)],
    cur_lo: U256,
    cur_hi: U256,
    cur_best: U256,
) -> Option<U256> {
    estimate_parabolic_vertex_and_peak_u256(positives, cur_lo, cur_hi, cur_best).map(|(v, _)| v)
}

/// Parabolic-guided + parallel-section fine-probe selector matching `solver-batch-probe.ts`
/// (`L903-1020`) and `sim-amount-search.ts` (`selectParabolicGuidedProbes`).
fn select_parabolic_guided_probes_u256(
    positives: &[(U256, U256)],
    evaluated: &HashSet<U256>,
    cur_lo: U256,
    cur_hi: U256,
    cur_best: U256,
    fine_count: usize,
    vertex_override: Option<U256>,
) -> (Option<U256>, Vec<U256>) {
    if fine_count == 0 || cur_hi <= cur_lo.saturating_add(U256::from(1u64)) {
        return (None, Vec::new());
    }
    let mut chosen = Vec::with_capacity(fine_count);
    let try_add = |x: U256, chosen: &mut Vec<U256>| {
        if x > cur_lo
            && x < cur_hi
            && !evaluated.contains(&x)
            && !chosen.contains(&x)
            && chosen.len() < fine_count
        {
            chosen.push(x);
        }
    };

    let wide_right = U512::from(cur_hi) >= U512::from(cur_best) * U512::from(4u64);
    let x_vertex = vertex_override
        .filter(|&v| v > cur_lo && v < cur_hi)
        .or_else(|| estimate_parabolic_vertex_u256(positives, cur_lo, cur_hi, cur_best));

    if let Some(v) = x_vertex {
        try_add(v, &mut chosen);
        if let Some(v_lo) = mul_floor_div_u256(v, U256::from(88u64), U256::from(100u64)) {
            try_add(v_lo, &mut chosen);
        }
        if let Some(v_hi) = mul_floor_div_u256(v, U256::from(112u64), U256::from(100u64)) {
            try_add(v_hi, &mut chosen);
        }
        if v < cur_best && cur_hi > cur_best {
            let right_span = cur_hi - cur_best;
            let step = if wide_right {
                right_span / U256::from(6u64)
            } else {
                right_span / U256::from(3u64)
            };
            try_add(cur_best.saturating_add(step), &mut chosen);
        } else if cur_best > cur_lo {
            let left_span = cur_best - cur_lo;
            try_add(cur_lo.saturating_add(left_span / U256::from(2u64)), &mut chosen);
        }
    } else if cur_lo < cur_best && cur_best < cur_hi && wide_right && fine_count >= 4 {
        let hi_is_positive = positives.iter().any(|(a, _)| *a == cur_hi);
        if positives.len() == 1 && !hi_is_positive {
            let left_span = cur_best - cur_lo;
            let right_span = cur_hi - cur_best;
            try_add(cur_lo.saturating_add(left_span / U256::from(2u64)), &mut chosen);
            try_add(cur_best.saturating_add(right_span / U256::from(8u64)), &mut chosen);
            try_add(cur_best.saturating_add(right_span / U256::from(4u64)), &mut chosen);
            if let Some(s7) = mul_floor_div_u256(right_span, U256::from(7u64), U256::from(16u64)) {
                try_add(cur_best.saturating_add(s7), &mut chosen);
            }
        }
    }

    // Fallback to `selectParallelSectionProbes` for any remaining slots.
    if chosen.len() < fine_count {
        if cur_lo < cur_best && cur_best < cur_hi && fine_count >= 4 {
            let left_span = cur_best - cur_lo;
            try_add(cur_lo.saturating_add(left_span / U256::from(3u64)), &mut chosen);
            if let Some(l2) = mul_floor_div_u256(left_span, U256::from(2u64), U256::from(3u64)) {
                try_add(cur_lo.saturating_add(l2), &mut chosen);
            }
            let right_span = cur_hi - cur_best;
            if wide_right {
                try_add(cur_best.saturating_add(right_span / U256::from(6u64)), &mut chosen);
                try_add(cur_best.saturating_add(right_span / U256::from(2u64)), &mut chosen);
            } else {
                try_add(cur_best.saturating_add(right_span / U256::from(3u64)), &mut chosen);
                if let Some(r2) = mul_floor_div_u256(right_span, U256::from(2u64), U256::from(3u64)) {
                    try_add(cur_best.saturating_add(r2), &mut chosen);
                }
            }
        }
        if chosen.len() < fine_count {
            let span = cur_hi - cur_lo;
            let parts = U256::from((fine_count + 1) as u64);
            for k in 1..=fine_count {
                if chosen.len() >= fine_count {
                    break;
                }
                if let Some(step) = mul_floor_div_u256(span, U256::from(k as u64), parts) {
                    try_add(cur_lo.saturating_add(step), &mut chosen);
                }
            }
        }
        if chosen.len() < fine_count
            && (cur_hi - cur_lo) <= U256::from((fine_count * 4 + 4) as u64)
        {
            let mut x = cur_lo.saturating_add(U256::from(1u64));
            while x < cur_hi && chosen.len() < fine_count {
                try_add(x, &mut chosen);
                x = x.saturating_add(U256::from(1u64));
            }
        }
    }

    (x_vertex, chosen)
}

fn mode_label(mode: &VerifiedReadMode) -> String {
    match mode {
        VerifiedReadMode::DirectMdbxTip { mdbx_persisted_block, .. } => {
            format!("direct-mdbx-tip@{mdbx_persisted_block}")
        }
        VerifiedReadMode::MdbxPlusTipDelta { mdbx_persisted_block, .. } => {
            format!("mdbx-tip-delta@{mdbx_persisted_block}")
        }
        VerifiedReadMode::MdbxWithUnwind {
            mdbx_persisted_block,
            overlay,
            ..
        } => {
            format!(
                "mdbx-unwind@{}->{}",
                mdbx_persisted_block, overlay.target_block_number
            )
        }
        VerifiedReadMode::VerifiedSeedOnly => "verified-seed-l1".to_string(),
        VerifiedReadMode::OfflineSqlite { block_number, .. } => {
            format!("offline-sqlite@{block_number}")
        }
    }
}

/// Legacy P1-01 `CancelCheckInspector` retained strictly under `#[cfg(test)]` for direct
/// `0 wei` differential parity verification against zero-Inspector `CancelAwareMainnetHandler`.
#[cfg(test)]
const R3A_CANCEL_CHECK_STEP_MASK: u32 = 255;

#[cfg(test)]
struct CancelCheckInspector<'a> {
    cancel_flag: &'a AtomicBool,
    steps: u32,
    cancelled: bool,
}

#[cfg(test)]
impl<'a> CancelCheckInspector<'a> {
    #[inline]
    fn new(cancel_flag: &'a AtomicBool) -> Self {
        Self {
            cancel_flag,
            steps: 0,
            cancelled: false,
        }
    }

    #[inline]
    fn check_and_halt<INTR: InterpreterTypes>(&mut self, interp: &mut Interpreter<INTR>) {
        if self.cancelled || self.cancel_flag.load(Ordering::Acquire) {
            self.cancelled = true;
            interp.halt(InstructionResult::OutOfGas);
        }
    }
}

#[cfg(test)]
impl<CTX, INTR: InterpreterTypes> Inspector<CTX, INTR> for CancelCheckInspector<'_> {
    #[inline]
    fn initialize_interp(&mut self, interp: &mut Interpreter<INTR>, _context: &mut CTX) {
        self.check_and_halt(interp);
    }

    #[inline]
    fn step(&mut self, interp: &mut Interpreter<INTR>, _context: &mut CTX) {
        let step = self.steps;
        self.steps = step.wrapping_add(1);
        if self.cancelled || (step & R3A_CANCEL_CHECK_STEP_MASK) == 0 {
            self.check_and_halt(interp);
        }
    }

    #[inline]
    fn call(&mut self, _context: &mut CTX, inputs: &mut CallInputs) -> Option<CallOutcome> {
        if self.cancelled || self.cancel_flag.load(Ordering::Acquire) {
            self.cancelled = true;
            return Some(CallOutcome::new(
                InterpreterResult::new(
                    InstructionResult::OutOfGas,
                    Bytes::new(),
                    Gas::new(inputs.gas_limit),
                ),
                inputs.return_memory_offset.clone(),
            ));
        }
        None
    }
}

/// Zero-Inspector, zero-`unsafe` R3a cancellation state stored in `Context::chain` (`C11`).
///
/// Checked:
/// 1. At EVERY frame / `CALL` boundary inside `CancelAwareMainnetHandler::run_exec_loop`;
/// 2. Every `64` executions of BOTH `opcode::JUMP` (`0x56`) AND `opcode::JUMPI` (`0x57`) via
///    wrapped instructions inserted into `EthInstructions`, while running native `run_plain()`
///    for all 256 opcodes with zero `Inspector` / `step_end` / `CallInputs::clone` overhead!
const R3A_CANCEL_JUMP_CHECK_MASK: u32 = 63;

struct R3aCancelState<'a> {
    cancel_flag: Option<&'a AtomicBool>,
    jump_steps: u32,
    cancelled: bool,
}

impl<'a> R3aCancelState<'a> {
    #[inline]
    fn new(cancel_flag: Option<&'a AtomicBool>) -> Self {
        Self {
            cancel_flag,
            jump_steps: 0,
            cancelled: false,
        }
    }

    #[inline]
    fn reset(&mut self, cancel_flag: Option<&'a AtomicBool>) {
        self.cancel_flag = cancel_flag;
        self.jump_steps = 0;
        self.cancelled = false;
    }

    #[inline(always)]
    fn check_boundary_cancel(&mut self) -> bool {
        if self.cancelled {
            return true;
        }
        if let Some(flag) = self.cancel_flag {
            if flag.load(Ordering::Relaxed) {
                self.cancelled = true;
                return true;
            }
        }
        false
    }

    #[inline(always)]
    fn check_jump_cancel(&mut self) -> bool {
        if self.cancelled {
            return true;
        }
        let Some(flag) = self.cancel_flag else {
            return false;
        };
        let step = self.jump_steps;
        self.jump_steps = step.wrapping_add(1);
        if (step & R3A_CANCEL_JUMP_CHECK_MASK) == 0 && flag.load(Ordering::Relaxed) {
            self.cancelled = true;
            return true;
        }
        false
    }
}

/// Dedicated handler error separating cooperative cancellation from genuine EVM errors so
/// a cancelled trial can NEVER be misclassified as `Revert` or `OutOfGas` (`C11`).
#[derive(Debug)]
enum R3aCancelError {
    Cancelled,
    Evm(EVMError<StateDbError>),
}

impl From<InvalidTransaction> for R3aCancelError {
    #[inline]
    fn from(e: InvalidTransaction) -> Self {
        Self::Evm(EVMError::Transaction(e))
    }
}

impl From<InvalidHeader> for R3aCancelError {
    #[inline]
    fn from(e: InvalidHeader) -> Self {
        Self::Evm(EVMError::Header(e))
    }
}

impl From<StateDbError> for R3aCancelError {
    #[inline]
    fn from(e: StateDbError) -> Self {
        Self::Evm(EVMError::Database(e))
    }
}

impl From<ContextError<StateDbError>> for R3aCancelError {
    #[inline]
    fn from(e: ContextError<StateDbError>) -> Self {
        Self::Evm(EVMError::from(e))
    }
}

impl FromStringError for R3aCancelError {
    #[inline]
    fn from_string(value: String) -> Self {
        Self::Evm(EVMError::Custom(value))
    }
}

type R3aContext<'a, DB> = Context<BlockEnv, TxEnv, CfgEnv, DB, Journal<DB>, R3aCancelState<'a>>;

type R3aEvm<'a, DB> = Evm<
    R3aContext<'a, DB>,
    (),
    EthInstructions<EthInterpreter, R3aContext<'a, DB>>,
    EthPrecompiles,
    EthFrame<EthInterpreter>,
>;

#[inline]
fn cancel_aware_jump<DB: Database>(
    context: InstructionContext<'_, R3aContext<'_, DB>, EthInterpreter>,
) -> InstructionExecResult {
    if context.host.chain.check_jump_cancel() {
        return Err(InstructionResult::OutOfGas);
    }
    revm::interpreter::instructions::control::jump(context)
}

#[inline]
fn cancel_aware_jumpi<DB: Database>(
    context: InstructionContext<'_, R3aContext<'_, DB>, EthInterpreter>,
) -> InstructionExecResult {
    if context.host.chain.check_jump_cancel() {
        return Err(InstructionResult::OutOfGas);
    }
    revm::interpreter::instructions::control::jumpi(context)
}

/// Zero-Inspector Mainnet handler checking `cancel_flag.load(Ordering::Relaxed)` at every
/// frame / `CALL` boundary (complementing wrapped `JUMP`/`JUMPI` opcodes in `EthInstructions`).
struct CancelAwareMainnetHandler<EVM, FRAME> {
    _phantom: std::marker::PhantomData<(EVM, FRAME)>,
}

impl<EVM, FRAME> Default for CancelAwareMainnetHandler<EVM, FRAME> {
    #[inline]
    fn default() -> Self {
        Self {
            _phantom: std::marker::PhantomData,
        }
    }
}

impl<'a, EVM, FRAME> Handler for CancelAwareMainnetHandler<EVM, FRAME>
where
    EVM: EvmTr<
        Context: ContextTr<
            Db: Database<Error = StateDbError>,
            Journal: JournalTr<State = EvmState>,
            Chain = R3aCancelState<'a>,
        >,
        Frame = FRAME,
    >,
    FRAME: FrameTr<FrameResult = FrameResult, FrameInit = FrameInit>,
{
    type Evm = EVM;
    type Error = R3aCancelError;
    type HaltReason = HaltReason;

    #[inline]
    fn run_exec_loop(
        &mut self,
        evm: &mut Self::Evm,
        first_frame_input: <<Self::Evm as EvmTr>::Frame as FrameTr>::FrameInit,
    ) -> std::result::Result<FrameResult, Self::Error> {
        if evm.ctx().chain_mut().check_boundary_cancel() {
            return Err(R3aCancelError::Cancelled);
        }
        let res = evm.frame_init(first_frame_input)?;
        if let ItemOrResult::Result(frame_result) = res {
            if evm.ctx().chain_mut().check_boundary_cancel() {
                return Err(R3aCancelError::Cancelled);
            }
            return Ok(frame_result);
        }

        loop {
            if evm.ctx().chain_mut().check_boundary_cancel() {
                return Err(R3aCancelError::Cancelled);
            }
            let call_or_result = evm.frame_run()?;
            if evm.ctx().chain_mut().check_boundary_cancel() {
                return Err(R3aCancelError::Cancelled);
            }

            let result = match call_or_result {
                ItemOrResult::Item(init) => match evm.frame_init(init)? {
                    ItemOrResult::Item(_) => continue,
                    ItemOrResult::Result(result) => result,
                },
                ItemOrResult::Result(result) => result,
            };

            if let Some(result) = evm.frame_return_result(result)? {
                if evm.ctx().chain_mut().check_boundary_cancel() {
                    return Err(R3aCancelError::Cancelled);
                }
                return Ok(result);
            }
        }
    }
}

/// Resets `JournalInner` completely between independent read-only transactions while keeping
/// all HashMap / Vec heap capacities hot (`C11` — zero `EvmState` materialization / drop churn).
#[inline]
fn reset_journal_keep_capacity(inner: &mut JournalInner<JournalEntry>) {
    inner.warm_addresses.clear_coinbase_and_access_list();
    inner.selfdestructed_addresses.clear();
    inner.state.clear();
    inner.logs.clear();
    inner.transient_storage.clear();
    inner.journal.clear();
    inner.depth = 0;
    inner.transaction_id = TransactionId::ZERO;
}

/// Resets a reusable `Evm` between independent trials, guaranteeing zero cross-trial state,
/// transient storage, log, access-list, coinbase warming, or frame-stack bleed while keeping
/// preallocated `FrameStack` + `JournalInner` + `LocalContext` buffers warm (`C11`).
#[inline]
fn reset_evm_for_reuse<DB: Database, CHAIN>(
    evm: &mut Evm<
        Context<BlockEnv, TxEnv, CfgEnv, DB, Journal<DB>, CHAIN>,
        (),
        EthInstructions<EthInterpreter, Context<BlockEnv, TxEnv, CfgEnv, DB, Journal<DB>, CHAIN>>,
        EthPrecompiles,
        EthFrame<EthInterpreter>,
    >,
) {
    reset_journal_keep_capacity(&mut evm.ctx.journaled_state.inner);
    evm.ctx.local.clear();
    evm.frame_stack.clear();
    evm.ctx.error = Ok(());
}

/// Builds ONE worker-local reusable zero-Inspector R3a `Evm` with wrapped `JUMP` + `JUMPI`
/// opcodes (`C11`).
fn build_r3a_reusable_evm<'a, DB: Database>(
    db: DB,
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    cancel_flag: Option<&'a AtomicBool>,
) -> R3aEvm<'a, DB> {
    let ctx = Context::mainnet()
        .modify_cfg_chained(|cfg| {
            cfg.chain_id = chain_id;
            cfg.set_spec_and_mainnet_gas_params(profile.spec);
            cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
            cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
            cfg.disable_eip3607 = true;
            cfg.disable_nonce_check = true;
            cfg.tx_chain_id_check = false;
        })
        .with_block(block_env.clone())
        .with_db(db)
        .with_chain(R3aCancelState::new(cancel_flag));
    let mut evm = ctx.build_mainnet();
    let jump_gas = evm.instruction.gas_table()[opcode::JUMP as usize];
    let jumpi_gas = evm.instruction.gas_table()[opcode::JUMPI as usize];
    evm.instruction.insert_instruction(
        opcode::JUMP,
        Instruction::new(cancel_aware_jump::<DB>),
        jump_gas,
    );
    evm.instruction.insert_instruction(
        opcode::JUMPI,
        Instruction::new(cancel_aware_jumpi::<DB>),
        jumpi_gas,
    );
    evm
}

#[inline]
fn is_cancelled(cancel_flag: Option<&AtomicBool>) -> bool {
    cancel_flag.is_some_and(|f| f.load(Ordering::Acquire))
}

#[inline]
fn is_fatal_state_db_infra_err(err: &StateDbError) -> bool {
    matches!(
        err,
        StateDbError::ThreadDisciplineViolation(_)
            | StateDbError::MdbxUnavailable(_)
            | StateDbError::StateMaskingActive { .. }
            | StateDbError::Io(_)
            | StateDbError::DecodeError(_)
            | StateDbError::MissingBlockHash(_)
            | StateDbError::MissingSeededState { .. }
    )
}

struct FatalInfraTracker {
    triggered: AtomicBool,
    first_error: Mutex<Option<String>>,
}

impl FatalInfraTracker {
    fn new() -> Self {
        Self {
            triggered: AtomicBool::new(false),
            first_error: Mutex::new(None),
        }
    }

    #[inline]
    fn is_triggered(&self) -> bool {
        self.triggered.load(Ordering::Acquire)
    }

    fn record_state_db_err(&self, err: &StateDbError) -> bool {
        if is_fatal_state_db_infra_err(err) {
            self.record_msg(format_state_db_err(err));
            true
        } else {
            false
        }
    }

    fn record_msg(&self, msg: String) {
        let mut slot = self.first_error.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
            *slot = Some(msg);
        }
        self.triggered.store(true, Ordering::Release);
    }

    fn take_error(&self) -> Option<String> {
        self.first_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
    }
}

/// Run `f(&worker_state, idx)` for `0..len` on `pool` using AT MOST `max_workers` concurrent
/// worker tasks via dynamic `AtomicUsize` work-stealing. Each worker invokes `init()` ONCE
/// upon entry (e.g. opening ONE short-lived `MdbxBatchTx`) and drops it immediately upon exit
/// so MDBX freelist reclamation is never pinned.
fn run_bounded_parallel_with_init<S, T, Init, F>(
    pool: &rayon::ThreadPool,
    len: usize,
    max_workers: usize,
    init: Init,
    f: F,
) -> Vec<T>
where
    T: Send,
    Init: Fn() -> S + Sync,
    F: Fn(&S, usize) -> T + Sync,
{
    run_bounded_parallel_with_init_cancellable(pool, len, max_workers, None, init, f)
        .expect("uncancellable parallel runner cannot cancel")
}

/// Partial-preserving cancellable variant of [`run_bounded_parallel_with_init`]: stops grabbing
/// new indices immediately when `cancel_flag` flips `true` while preserving ALL already-completed
/// slot outcomes so R2 callers still commit completed witnesses before preempting (`C11`).
fn run_bounded_parallel_with_init_cancellable_partial<S, T, Init, F>(
    pool: &rayon::ThreadPool,
    len: usize,
    max_workers: usize,
    cancel_flag: Option<&AtomicBool>,
    init: Init,
    f: F,
) -> (Vec<Option<T>>, bool)
where
    T: Send,
    Init: Fn() -> S + Sync,
    F: Fn(&S, usize) -> T + Sync,
{
    if is_cancelled(cancel_flag) {
        return (Vec::new(), true);
    }
    if len == 0 {
        return (Vec::new(), false);
    }
    let workers = max_workers.clamp(1, len);
    if workers == 1 {
        return pool.install(|| {
            let state = init();
            let mut out: Vec<Option<T>> = Vec::with_capacity(len);
            let mut cancelled = false;
            for idx in 0..len {
                if is_cancelled(cancel_flag) {
                    cancelled = true;
                    break;
                }
                out.push(Some(f(&state, idx)));
                if is_cancelled(cancel_flag) {
                    cancelled = true;
                    break;
                }
            }
            if cancelled {
                out.resize_with(len, || None);
            }
            (out, cancelled)
        });
    }
    let next_idx = AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<T>>> = (0..len).map(|_| Mutex::new(None)).collect();
    pool.install(|| {
        rayon::scope(|s| {
            for _ in 0..workers {
                s.spawn(|_| {
                    if is_cancelled(cancel_flag) {
                        return;
                    }
                    let state = init();
                    loop {
                        if is_cancelled(cancel_flag) {
                            break;
                        }
                        let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                        if idx >= len {
                            break;
                        }
                        let val = f(&state, idx);
                        *slots[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(val);
                    }
                });
            }
        });
    });
    let cancelled = is_cancelled(cancel_flag);
    let out: Vec<Option<T>> = slots
        .into_iter()
        .map(|m| m.into_inner().unwrap_or_else(|e| e.into_inner()))
        .collect();
    let any_missing = out.iter().any(Option::is_none);
    (out, cancelled || any_missing)
}

/// Cancellable variant of [`run_bounded_parallel_with_init`]: stops grabbing new indices
/// immediately when `cancel_flag` flips `true` and returns `None` so callers can abort in `< 1 ms`.
fn run_bounded_parallel_with_init_cancellable<S, T, Init, F>(
    pool: &rayon::ThreadPool,
    len: usize,
    max_workers: usize,
    cancel_flag: Option<&AtomicBool>,
    init: Init,
    f: F,
) -> Option<Vec<T>>
where
    T: Send,
    Init: Fn() -> S + Sync,
    F: Fn(&S, usize) -> T + Sync,
{
    let (slots, cancelled) = run_bounded_parallel_with_init_cancellable_partial(
        pool,
        len,
        max_workers,
        cancel_flag,
        init,
        f,
    );
    if cancelled {
        return None;
    }
    let mut out = Vec::with_capacity(slots.len());
    for slot in slots {
        out.push(slot?);
    }
    Some(out)
}

/// Chunked background bulk runner executing on `shared_bulk_pool()` (max 2 threads) that checks
/// `HOT_IN_FLIGHT` at chunk and probe boundaries, parks cleanly on `HOT_IDLE_CV` while any hot
/// frame runs, and drops/releases its per-chunk `init()` state (short-lived MDBX RO txn) BEFORE
/// every yield wait and at the end of every small chunk so MDBX readers are NEVER held across
/// sleeps or whole bulk batches (ARCH-07).
fn run_bulk_parallel_with_init<S, T, Init, F>(
    pool: &rayon::ThreadPool,
    len: usize,
    max_workers: usize,
    deadline: Option<Instant>,
    init: Init,
    f: F,
) -> Vec<T>
where
    T: Send,
    Init: Fn() -> S + Sync,
    F: Fn(&S, usize) -> T + Sync,
{
    if len == 0 {
        return Vec::new();
    }
    let workers = max_workers.clamp(1, bulk_pool_threads()).min(len);
    let next_idx = AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<T>>> = (0..len).map(|_| Mutex::new(None)).collect();
    pool.install(|| {
        rayon::scope(|s| {
            for _ in 0..workers {
                s.spawn(|_| {
                    loop {
                        pause_bulk_if_hot_in_flight(deadline);
                        let start = next_idx.fetch_add(BULK_YIELD_CHUNK_SIZE, Ordering::Relaxed);
                        if start >= len {
                            break;
                        }
                        let end = (start + BULK_YIELD_CHUNK_SIZE).min(len);
                        let mut state_opt: Option<S> = None;
                        for (offset, slot) in slots[start..end].iter().enumerate() {
                            let idx = start + offset;
                            if is_hot_in_flight() {
                                // Release MDBX RO txn BEFORE parking on HOT_IDLE_CV!
                                state_opt = None;
                                pause_bulk_if_hot_in_flight(deadline);
                            }
                            let state = state_opt.get_or_insert_with(&init);
                            let val = f(state, idx);
                            *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(val);
                        }
                        // `state_opt` drops at the end of every small chunk (<= 4 probes).
                    }
                });
            }
        });
    });
    slots
        .into_iter()
        .map(|m| m.into_inner().unwrap_or_else(|e| e.into_inner()).expect("missing bulk slot"))
        .collect()
}

/// Thread-local per-cycle pre-tx read-only cache shared across ALL trials of a single R3a cycle
/// (Step A probes + Step B-1 coarse grid), backed by fast `foldhash` maps (`C11`).
struct CycleReadCache<'a> {
    inner: StateDbView<'a>,
    accounts: RefCell<AddressHashMap<Option<AccountInfo>>>,
    storages: RefCell<FastHashMap<(Address, U256), U256>>,
    bytecodes: RefCell<B256HashMap<Bytecode>>,
    block_hashes: RefCell<FastHashMap<u64, B256>>,
}

impl<'a> CycleReadCache<'a> {
    #[inline]
    fn new(inner: StateDbView<'a>) -> Self {
        Self {
            inner,
            accounts: RefCell::new(AddressHashMap::with_capacity_and_hasher(
                32,
                Default::default(),
            )),
            storages: RefCell::new(FastHashMap::with_capacity_and_hasher(
                64,
                Default::default(),
            )),
            bytecodes: RefCell::new(B256HashMap::with_capacity_and_hasher(
                16,
                Default::default(),
            )),
            block_hashes: RefCell::new(FastHashMap::with_capacity_and_hasher(
                4,
                Default::default(),
            )),
        }
    }

    /// Freeze accumulated pre-tx reads into an immutable `Send + Sync` snapshot so parallel
    /// Step B-3 fine probes for the same cycle reuse every warm account/slot/bytecode lock-free.
    #[inline]
    fn into_snapshot(self) -> SnapshotReadCache {
        SnapshotReadCache {
            accounts: self.accounts.into_inner(),
            storages: self.storages.into_inner(),
            bytecodes: self.bytecodes.into_inner(),
            block_hashes: self.block_hashes.into_inner(),
        }
    }
}

impl<'a> DatabaseRef for &CycleReadCache<'a> {
    type Error = StateDbError;

    #[inline]
    fn basic_ref(&self, address: Address) -> std::result::Result<Option<AccountInfo>, Self::Error> {
        if let Some(hit) = self.accounts.borrow().get(&address) {
            return Ok(hit.clone());
        }
        let val = self.inner.basic_ref(address)?;
        self.accounts.borrow_mut().insert(address, val.clone());
        Ok(val)
    }

    #[inline]
    fn code_by_hash_ref(&self, code_hash: B256) -> std::result::Result<Bytecode, Self::Error> {
        if let Some(hit) = self.bytecodes.borrow().get(&code_hash) {
            return Ok(hit.clone());
        }
        let val = self.inner.code_by_hash_ref(code_hash)?;
        self.bytecodes.borrow_mut().insert(code_hash, val.clone());
        Ok(val)
    }

    #[inline]
    fn storage_ref(&self, address: Address, index: U256) -> std::result::Result<U256, Self::Error> {
        if let Some(&hit) = self.storages.borrow().get(&(address, index)) {
            return Ok(hit);
        }
        let val = self.inner.storage_ref(address, index)?;
        self.storages.borrow_mut().insert((address, index), val);
        Ok(val)
    }

    #[inline]
    fn block_hash_ref(&self, number: u64) -> std::result::Result<B256, Self::Error> {
        if let Some(&hit) = self.block_hashes.borrow().get(&number) {
            return Ok(hit);
        }
        let val = self.inner.block_hash_ref(number)?;
        self.block_hashes.borrow_mut().insert(number, val);
        Ok(val)
    }
}

/// Immutable `Send + Sync` read snapshot captured from `WorkerFxCache` / `CycleReadCache` (`C11`).
/// Strictly caches immutable pre-tx base+`shared_l0` reads ONLY — NEVER post-tx dirty writes
/// and NEVER per-cycle override reads!
#[derive(Clone, Default)]
struct SnapshotReadCache {
    accounts: AddressHashMap<Option<AccountInfo>>,
    storages: FastHashMap<(Address, U256), U256>,
    bytecodes: B256HashMap<Bytecode>,
    block_hashes: FastHashMap<u64, B256>,
}

/// Alias matching the per-frame shared immutable snapshot reused across Coarse -> Fine -> Whale -> Settlement.
type FrameReadSnapshot = SnapshotReadCache;

/// Per-worker persistent fast `foldhash` cache strictly caching immutable pre-tx `shared_l0`
/// reads across all seats executed by a Rayon worker, merged into `Arc<FrameReadSnapshot>` at
/// stage completion (`C11`).
struct WorkerFxCache {
    accounts: AddressHashMap<Option<AccountInfo>>,
    storages: FastHashMap<(Address, U256), U256>,
    bytecodes: B256HashMap<Bytecode>,
    block_hashes: FastHashMap<u64, B256>,
}

impl WorkerFxCache {
    #[inline]
    fn with_default_capacity() -> Self {
        Self {
            accounts: AddressHashMap::with_capacity_and_hasher(64, Default::default()),
            storages: FastHashMap::with_capacity_and_hasher(256, Default::default()),
            bytecodes: B256HashMap::with_capacity_and_hasher(32, Default::default()),
            block_hashes: FastHashMap::with_capacity_and_hasher(4, Default::default()),
        }
    }

    #[inline]
    fn is_empty(&self) -> bool {
        self.accounts.is_empty()
            && self.storages.is_empty()
            && self.bytecodes.is_empty()
            && self.block_hashes.is_empty()
    }

    #[inline]
    fn clear(&mut self) {
        self.accounts.clear();
        self.storages.clear();
        self.bytecodes.clear();
        self.block_hashes.clear();
    }
}

impl FrameReadSnapshot {
    fn merge_worker_deltas(&mut self, deltas: Vec<WorkerFxCache>) {
        for delta in deltas {
            self.accounts.extend(delta.accounts);
            self.storages.extend(delta.storages);
            self.bytecodes.extend(delta.bytecodes);
            self.block_hashes.extend(delta.block_hashes);
        }
    }
}

/// Worker-local zero-`unsafe` `DatabaseRef` backing a reusable `R3aEvm` across all cycles & trials
/// processed by one Rayon worker (`C11`).
///
/// - When `active_cycle_l0_idx == None` (100% of standard seats sharing `shared_l0`):
///   reads `worker_cache -> frame_snapshot -> StateDbView(shared_l0)` and caches misses into
///   `worker_cache` (strictly immutable pre-tx base snapshot reads ONLY!).
/// - When `active_cycle_l0_idx == Some(idx)` (rare cycle with per-cycle `state_overrides`):
///   bypasses `worker_cache` & `frame_snapshot` completely, reading via a per-cycle
///   `custom_cycle_cache -> StateDbView(cycle_l0s[idx])` cleared whenever `idx` changes!
struct R3aWorkerDb<'a> {
    state_db: &'a StateDb,
    parent_hash: B256,
    mode: VerifiedReadMode,
    shared_l0: &'a L0Overlay,
    cycle_l0s: &'a [Option<L0Overlay>],
    batch_tx: Option<&'a MdbxBatchTx<'a>>,
    block_cache: Option<Arc<BlockReadCache>>,
    frame_snapshot: Option<Arc<FrameReadSnapshot>>,
    worker_cache: RefCell<WorkerFxCache>,
    active_cycle_l0_idx: Cell<Option<usize>>,
    custom_cycle_cache: RefCell<WorkerFxCache>,
}

impl<'a> R3aWorkerDb<'a> {
    #[inline]
    fn new(
        state_db: &'a StateDb,
        parent_hash: B256,
        mode: VerifiedReadMode,
        shared_l0: &'a L0Overlay,
        cycle_l0s: &'a [Option<L0Overlay>],
        batch_tx: Option<&'a MdbxBatchTx<'a>>,
        block_cache: Option<Arc<BlockReadCache>>,
        frame_snapshot: Option<Arc<FrameReadSnapshot>>,
    ) -> Self {
        Self {
            state_db,
            parent_hash,
            mode,
            shared_l0,
            cycle_l0s,
            batch_tx,
            block_cache,
            frame_snapshot,
            worker_cache: RefCell::new(WorkerFxCache::with_default_capacity()),
            active_cycle_l0_idx: Cell::new(None),
            custom_cycle_cache: RefCell::new(WorkerFxCache {
                accounts: AddressHashMap::default(),
                storages: FastHashMap::default(),
                bytecodes: B256HashMap::default(),
                block_hashes: FastHashMap::default(),
            }),
        }
    }

    /// Selects the active cycle overlay (`None` for shared `shared_l0`, `Some(c_idx)` when
    /// `cycle_l0s[c_idx].is_some()`), clearing `custom_cycle_cache` whenever the custom cycle changes.
    #[inline]
    fn set_active_cycle(&self, c_idx: usize) {
        let next = self.cycle_l0s.get(c_idx).and_then(|opt| opt.as_ref().map(|_| c_idx));
        if self.active_cycle_l0_idx.get() != next {
            self.active_cycle_l0_idx.set(next);
            self.custom_cycle_cache.borrow_mut().clear();
        }
    }

    #[inline]
    fn active_custom_l0(&self) -> Option<&'a L0Overlay> {
        let idx = self.active_cycle_l0_idx.get()?;
        self.cycle_l0s.get(idx)?.as_ref()
    }

    #[inline]
    fn view_for<'b>(&'b self, l0: &'b L0Overlay) -> StateDbView<'b> {
        self.state_db.view_with_verified_mode_tx_and_cache(
            self.parent_hash,
            self.mode.clone(),
            l0,
            self.batch_tx,
            self.block_cache.clone(),
        )
    }

    #[inline]
    fn into_worker_cache(self) -> WorkerFxCache {
        self.worker_cache.into_inner()
    }
}

impl DatabaseRef for R3aWorkerDb<'_> {
    type Error = StateDbError;

    #[inline]
    fn basic_ref(&self, address: Address) -> std::result::Result<Option<AccountInfo>, Self::Error> {
        if let Some(custom_l0) = self.active_custom_l0() {
            if let Some(hit) = self.custom_cycle_cache.borrow().accounts.get(&address) {
                return Ok(hit.clone());
            }
            let val = self.view_for(custom_l0).basic_ref(address)?;
            self.custom_cycle_cache
                .borrow_mut()
                .accounts
                .insert(address, val.clone());
            return Ok(val);
        }
        if let Some(hit) = self.worker_cache.borrow().accounts.get(&address) {
            return Ok(hit.clone());
        }
        if let Some(ref snap) = self.frame_snapshot {
            if let Some(hit) = snap.accounts.get(&address) {
                return Ok(hit.clone());
            }
        }
        let val = self.view_for(self.shared_l0).basic_ref(address)?;
        self.worker_cache
            .borrow_mut()
            .accounts
            .insert(address, val.clone());
        Ok(val)
    }

    #[inline]
    fn code_by_hash_ref(&self, code_hash: B256) -> std::result::Result<Bytecode, Self::Error> {
        if code_hash == KECCAK_EMPTY || code_hash == B256::ZERO {
            return Ok(Bytecode::default());
        }
        if let Some(custom_l0) = self.active_custom_l0() {
            if let Some(hit) = self.custom_cycle_cache.borrow().bytecodes.get(&code_hash) {
                return Ok(hit.clone());
            }
            let val = self.view_for(custom_l0).code_by_hash_ref(code_hash)?;
            self.custom_cycle_cache
                .borrow_mut()
                .bytecodes
                .insert(code_hash, val.clone());
            return Ok(val);
        }
        if let Some(hit) = self.worker_cache.borrow().bytecodes.get(&code_hash) {
            return Ok(hit.clone());
        }
        if let Some(ref snap) = self.frame_snapshot {
            if let Some(hit) = snap.bytecodes.get(&code_hash) {
                return Ok(hit.clone());
            }
        }
        let val = self.view_for(self.shared_l0).code_by_hash_ref(code_hash)?;
        self.worker_cache
            .borrow_mut()
            .bytecodes
            .insert(code_hash, val.clone());
        Ok(val)
    }

    #[inline]
    fn storage_ref(&self, address: Address, index: U256) -> std::result::Result<U256, Self::Error> {
        if let Some(custom_l0) = self.active_custom_l0() {
            if let Some(&hit) = self
                .custom_cycle_cache
                .borrow()
                .storages
                .get(&(address, index))
            {
                return Ok(hit);
            }
            let val = self.view_for(custom_l0).storage_ref(address, index)?;
            self.custom_cycle_cache
                .borrow_mut()
                .storages
                .insert((address, index), val);
            return Ok(val);
        }
        if let Some(&hit) = self.worker_cache.borrow().storages.get(&(address, index)) {
            return Ok(hit);
        }
        if let Some(ref snap) = self.frame_snapshot {
            if let Some(&hit) = snap.storages.get(&(address, index)) {
                return Ok(hit);
            }
        }
        let val = self.view_for(self.shared_l0).storage_ref(address, index)?;
        self.worker_cache
            .borrow_mut()
            .storages
            .insert((address, index), val);
        Ok(val)
    }

    #[inline]
    fn block_hash_ref(&self, number: u64) -> std::result::Result<B256, Self::Error> {
        if let Some(custom_l0) = self.active_custom_l0() {
            if let Some(&hit) = self.custom_cycle_cache.borrow().block_hashes.get(&number) {
                return Ok(hit);
            }
            let val = self.view_for(custom_l0).block_hash_ref(number)?;
            self.custom_cycle_cache
                .borrow_mut()
                .block_hashes
                .insert(number, val);
            return Ok(val);
        }
        if let Some(&hit) = self.worker_cache.borrow().block_hashes.get(&number) {
            return Ok(hit);
        }
        if let Some(ref snap) = self.frame_snapshot {
            if let Some(&hit) = snap.block_hashes.get(&number) {
                return Ok(hit);
            }
        }
        let val = self.view_for(self.shared_l0).block_hash_ref(number)?;
        self.worker_cache
            .borrow_mut()
            .block_hashes
            .insert(number, val);
        Ok(val)
    }
}

struct R3aSessionUnavailable {
    stale_tip: bool,
    state_masking_active: bool,
    fallback_reason: String,
    missing_code_bundle_ids: Vec<String>,
}

/// Per-frame R3a + Settlement execution session (`C11`).
///
/// Opened ONCE at the start of a frame (`RevmCoreInner::open_r3a_frame_session`) and reused
/// across Coarse -> Fine -> Whale -> Settlement (including parallel `0x16`/`0x17` final tx
/// verifications!). Holds:
/// - ONE verified `VerifiedReadMode` pinned to exact `meta_txnid` (short-lived `MdbxBatchTx`
///   handles are opened per worker inside each stage and dropped immediately on stage exit so
///   MDBX freelist reclamation is never pinned!);
/// - ONE hoisted `Option<Arc<BlockReadCache>>`;
/// - ONE `Arc<L0Overlay>` built ONCE per frame (zero cloning across 9–16 stages!);
/// - ONE `Arc<CodeBundleMap>` snapshot;
/// - Pre-read `owner_eth_balance_wei` (eliminating separate settlement `read_owner_eth_balance_inproc`);
/// - Cached `pre_balances` across `(profit_token, executor, owner, pre_balance_slot)`;
/// - Shared immutable `Arc<FrameReadSnapshot>` accumulated strictly from pre-tx base reads
///   (NEVER post-tx dirty writes!) and reused lock-free across Coarse -> Fine -> Whale -> Settlement.
pub struct R3aFrameSession {
    chain_id: u64,
    parent_hash: B256,
    block_env: BlockEnv,
    profile: MainnetProfile,
    mode: Option<VerifiedReadMode>,
    block_cache: Option<Arc<BlockReadCache>>,
    shared_l0: Arc<L0Overlay>,
    bundle_snapshot: Arc<CodeBundleMap>,
    owner_eth_balance_wei: Option<U256>,
    pre_balances: Mutex<FastHashMap<PreBalanceKey, U256>>,
    frame_read_snapshot: RwLock<Arc<FrameReadSnapshot>>,
    unavailable: Option<R3aSessionUnavailable>,
    accounting: BatchExecAccumulator,
    reuse_count: AtomicU64,
}

impl R3aFrameSession {
    /// Returns the cumulative thread CPU time and MDBX `tx_open` accounting recorded across
    /// all operations executed on this session (`C12.1`).
    #[inline]
    pub fn accounting_snapshot(&self) -> BatchExecAccounting {
        self.accounting.snapshot()
    }

    /// Returns how many times this frame session has been reused by sizing / final-tx calls (`C12.1`).
    #[inline]
    pub fn reuse_count(&self) -> u32 {
        u32::try_from(self.reuse_count.load(Ordering::Relaxed)).unwrap_or(u32::MAX)
    }

    /// Returns the owner's base on-chain ETH balance captured once when the session opened.
    #[inline]
    pub fn owner_eth_balance_wei(&self) -> Option<U256> {
        self.owner_eth_balance_wei
    }

    /// Returns `true` iff tip verification & required code bundle validation succeeded.
    #[inline]
    pub fn is_ready(&self) -> bool {
        self.unavailable.is_none() && self.mode.is_some()
    }

    #[inline]
    pub fn stale_tip(&self) -> bool {
        self.unavailable.as_ref().is_some_and(|u| u.stale_tip)
    }

    #[inline]
    pub fn state_masking_active(&self) -> bool {
        self.unavailable
            .as_ref()
            .is_some_and(|u| u.state_masking_active)
    }

    #[inline]
    pub fn fallback_reason(&self) -> Option<&str> {
        self.unavailable
            .as_ref()
            .map(|u| u.fallback_reason.as_str())
    }

    #[inline]
    pub fn missing_code_bundle_ids(&self) -> &[String] {
        self.unavailable
            .as_ref()
            .map(|u| u.missing_code_bundle_ids.as_slice())
            .unwrap_or(&[])
    }

    #[inline]
    pub fn parent_hash(&self) -> B256 {
        self.parent_hash
    }

    #[inline]
    pub fn chain_id(&self) -> u64 {
        self.chain_id
    }

    #[inline]
    pub fn shared_l0(&self) -> &Arc<L0Overlay> {
        &self.shared_l0
    }

    #[inline]
    fn snapshot_reads(&self) -> Arc<FrameReadSnapshot> {
        Arc::clone(
            &*self
                .frame_read_snapshot
                .read()
                .unwrap_or_else(|e| e.into_inner()),
        )
    }

    fn merge_worker_read_deltas(&self, deltas: Vec<WorkerFxCache>) {
        if deltas.is_empty() || deltas.iter().all(WorkerFxCache::is_empty) {
            return;
        }
        let mut guard = self
            .frame_read_snapshot
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let snap = Arc::make_mut(&mut *guard);
        snap.merge_worker_deltas(deltas);
    }

    fn unavailable_r3a_resp(&self, started: Instant) -> WireMdbxR3aResp {
        let u = self
            .unavailable
            .as_ref()
            .expect("called unavailable_r3a_resp on ready session");
        WireMdbxR3aResp {
            ok: false,
            stale_tip: u.stale_tip,
            state_masking_active: u.state_masking_active,
            cancelled: false,
            fallback_reason: Some(u.fallback_reason.clone()),
            missing_code_bundle_ids: u.missing_code_bundle_ids.clone(),
            cycles: Vec::new(),
            l2_mdbx_reads: 0,
            exec_ms: started.elapsed().as_secs_f64() * 1000.0,
        }
    }
}

struct SnapshotBackedView<'a> {
    snapshot: &'a SnapshotReadCache,
    fallback: StateDbView<'a>,
}

impl<'a> DatabaseRef for SnapshotBackedView<'a> {
    type Error = StateDbError;

    #[inline]
    fn basic_ref(&self, address: Address) -> std::result::Result<Option<AccountInfo>, Self::Error> {
        if let Some(hit) = self.snapshot.accounts.get(&address) {
            return Ok(hit.clone());
        }
        self.fallback.basic_ref(address)
    }

    #[inline]
    fn code_by_hash_ref(&self, code_hash: B256) -> std::result::Result<Bytecode, Self::Error> {
        if let Some(hit) = self.snapshot.bytecodes.get(&code_hash) {
            return Ok(hit.clone());
        }
        self.fallback.code_by_hash_ref(code_hash)
    }

    #[inline]
    fn storage_ref(&self, address: Address, index: U256) -> std::result::Result<U256, Self::Error> {
        if let Some(&hit) = self.snapshot.storages.get(&(address, index)) {
            return Ok(hit);
        }
        self.fallback.storage_ref(address, index)
    }

    #[inline]
    fn block_hash_ref(&self, number: u64) -> std::result::Result<B256, Self::Error> {
        if let Some(&hit) = self.snapshot.block_hashes.get(&number) {
            return Ok(hit);
        }
        self.fallback.block_hash_ref(number)
    }
}

type PreBalanceKey = (Address, Address, Address, Option<U256>);

/// Precompute missing `pre_balance` entries ONCE per unique
/// `(profit_token, executor, owner, pre_balance_slot)` across cycles sharing `session.shared_l0`
/// (`cycle_l0s[c_idx].is_none()`), reusing any entries already cached on `session.pre_balances`
/// across Coarse -> Fine -> Whale -> Settlement (`C11`).
#[allow(clippy::too_many_arguments)]
fn precompute_shared_pre_balances_for_session(
    state_db: &StateDb,
    session: &R3aFrameSession,
    mode: &VerifiedReadMode,
    concurrent_mutation: &AtomicBool,
    cancel_flag: Option<&AtomicBool>,
    cycles: &[WireMdbxR3aCycleInput],
    cycle_l0s: &[Option<L0Overlay>],
    cycle_has_trials: &[bool],
    acc: &BatchExecAccumulator,
) -> Result<FastHashMap<PreBalanceKey, U256>> {
    let _cpu_guard = WorkerCpuGuard::enter(acc);
    if is_cancelled(cancel_flag) {
        return Ok(FastHashMap::default());
    }
    let mut out: FastHashMap<PreBalanceKey, U256> = FastHashMap::default();
    let mut missing_keys: Vec<PreBalanceKey> = Vec::new();
    let mut seen: FastHashSet<PreBalanceKey> = FastHashSet::default();
    {
        let cache = session
            .pre_balances
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for (c_idx, cyc) in cycles.iter().enumerate() {
            if cycle_l0s[c_idx].is_none() && cycle_has_trials[c_idx] {
                let key = (cyc.profit_token, cyc.executor, cyc.owner, cyc.pre_balance_slot);
                if seen.insert(key) {
                    if let Some(&bal) = cache.get(&key) {
                        out.insert(key, bal);
                    } else {
                        missing_keys.push(key);
                    }
                }
            }
        }
    }
    if missing_keys.is_empty() {
        return Ok(out);
    }
    let batch_tx = match open_batch_tx_accounted(state_db, mode, acc) {
        Ok(opt) => opt,
        Err(StateDbError::ConcurrentMutation(_)) => {
            concurrent_mutation.store(true, Ordering::Relaxed);
            return Ok(FastHashMap::default());
        }
        Err(err) if is_fatal_state_db_infra_err(&err) => {
            return Err(format_state_db_err(&err));
        }
        Err(_) => return Ok(out),
    };
    let snap = session.snapshot_reads();
    let mut newly_computed: Vec<(PreBalanceKey, U256)> = Vec::with_capacity(missing_keys.len());
    for key in missing_keys {
        if is_cancelled(cancel_flag) {
            break;
        }
        let (profit_token, executor, owner, pre_balance_slot) = key;
        let view = state_db.view_with_verified_mode_tx_and_cache(
            session.parent_hash,
            mode.clone(),
            session.shared_l0.as_ref(),
            batch_tx.as_ref(),
            session.block_cache.clone(),
        );
        let backed = SnapshotBackedView {
            snapshot: snap.as_ref(),
            fallback: view,
        };
        match read_profit_token_balance_ref(
            &backed,
            session.chain_id,
            &session.block_env,
            session.profile,
            profit_token,
            executor,
            owner,
            pre_balance_slot,
        ) {
            Ok(bal) => {
                out.insert(key, bal);
                newly_computed.push((key, bal));
            }
            Err(err) if err.is_concurrent_mutation() => {
                concurrent_mutation.store(true, Ordering::Relaxed);
                return Ok(FastHashMap::default());
            }
            Err(BalanceReadError::FatalInfra(msg)) => {
                return Err(msg);
            }
            Err(_) => {
                // Leave absent so the trial computes pre_balance itself and emits the exact per-trial error.
            }
        }
    }
    if !newly_computed.is_empty() {
        let mut cache = session
            .pre_balances
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for (k, v) in newly_computed {
            cache.insert(k, v);
        }
    }
    Ok(out)
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn precompute_shared_pre_balances(
    state_db: &StateDb,
    parent_hash: B256,
    mode: &VerifiedReadMode,
    shared_l0: &L0Overlay,
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
    concurrent_mutation: &AtomicBool,
    cancel_flag: Option<&AtomicBool>,
    cycles: &[WireMdbxR3aCycleInput],
    cycle_l0s: &[Option<L0Overlay>],
    cycle_has_trials: &[bool],
) -> Result<HashMap<PreBalanceKey, U256>> {
    if is_cancelled(cancel_flag) {
        return Ok(HashMap::new());
    }
    let mut keys: Vec<PreBalanceKey> = Vec::new();
    let mut seen: HashSet<PreBalanceKey> = HashSet::new();
    for (c_idx, cyc) in cycles.iter().enumerate() {
        if cycle_l0s[c_idx].is_none() && cycle_has_trials[c_idx] {
            let key = (cyc.profit_token, cyc.executor, cyc.owner, cyc.pre_balance_slot);
            if seen.insert(key) {
                keys.push(key);
            }
        }
    }
    if keys.is_empty() {
        return Ok(HashMap::new());
    }
    let batch_tx = match state_db.open_batch_tx(mode) {
        Ok(opt) => opt,
        Err(StateDbError::ConcurrentMutation(_)) => {
            concurrent_mutation.store(true, Ordering::Relaxed);
            return Ok(HashMap::new());
        }
        Err(err) if is_fatal_state_db_infra_err(&err) => {
            return Err(format_state_db_err(&err));
        }
        Err(_) => return Ok(HashMap::new()),
    };
    let mut out = HashMap::with_capacity(keys.len());
    for key in keys {
        if is_cancelled(cancel_flag) {
            return Ok(out);
        }
        let (profit_token, executor, owner, pre_balance_slot) = key;
        let view = state_db.view_with_verified_mode_and_tx(
            parent_hash,
            mode.clone(),
            shared_l0,
            batch_tx.as_ref(),
        );
        match read_profit_token_balance_ref(
            &view,
            chain_id,
            block_env,
            profile,
            profit_token,
            executor,
            owner,
            pre_balance_slot,
        ) {
            Ok(bal) => {
                out.insert(key, bal);
            }
            Err(err) if err.is_concurrent_mutation() => {
                concurrent_mutation.store(true, Ordering::Relaxed);
                return Ok(HashMap::new());
            }
            Err(BalanceReadError::FatalInfra(msg)) => {
                return Err(msg);
            }
            Err(_) => {}
        }
    }
    Ok(out)
}

/// Mainnet handler for read-only witness-tracked R2 probes (ARCH-07):
/// executes 100% standard Mainnet EVM validation, caller deduction, bytecode execution, and
/// caller reimbursement, while skipping ONLY post-execution `reward_beneficiary` (which runs
/// strictly after all bytecode has completed). This prevents REVM from unconditionally calling
/// `TrackingDb::basic_ref(fee_recipient)` on every probe and busting the witness cache whenever
/// a Builder pre-tx tips coinbase, while still recording `fee_recipient` in `touched_accounts`
/// (and failing closed on overrides) whenever contract bytecode actually reads `COINBASE`/`BALANCE`.
struct WitnessSafeMainnetHandler<EVM, ERROR, FRAME> {
    _phantom: std::marker::PhantomData<(EVM, ERROR, FRAME)>,
}

impl<EVM, ERROR, FRAME> Default for WitnessSafeMainnetHandler<EVM, ERROR, FRAME> {
    #[inline]
    fn default() -> Self {
        Self {
            _phantom: std::marker::PhantomData,
        }
    }
}

impl<EVM, ERROR, FRAME> Handler for WitnessSafeMainnetHandler<EVM, ERROR, FRAME>
where
    EVM: EvmTr<Context: ContextTr<Journal: JournalTr<State = EvmState>>, Frame = FRAME>,
    ERROR: EvmTrError<EVM>,
    FRAME: FrameTr<FrameResult = FrameResult, FrameInit = FrameInit>,
{
    type Evm = EVM;
    type Error = ERROR;
    type HaltReason = HaltReason;

    #[inline]
    fn reward_beneficiary(
        &self,
        _evm: &mut Self::Evm,
        _exec_result: &mut <<Self::Evm as EvmTr>::Frame as FrameTr>::FrameResult,
    ) -> std::result::Result<(), Self::Error> {
        Ok(())
    }
}

type DirtyContext<DB> = Context<BlockEnv, TxEnv, CfgEnv, DB, Journal<DB>, ()>;
type DirtyEvm<DB> = Evm<
    DirtyContext<DB>,
    (),
    EthInstructions<EthInterpreter, DirtyContext<DB>>,
    EthPrecompiles,
    EthFrame<EthInterpreter>,
>;

#[inline]
fn reset_cache_db_keep_capacity<DB>(db: &mut CacheDB<DB>) {
    db.cache.accounts.clear();
    db.cache.logs.clear();
    db.cache.block_hashes.clear();
    if db.cache.contracts.len() > 2 {
        db.cache.contracts.clear();
        db.cache
            .contracts
            .insert(KECCAK_EMPTY, Bytecode::default());
        db.cache.contracts.insert(B256::ZERO, Bytecode::default());
    }
}

fn build_dirty_reusable_evm<DB: Database>(
    db: DB,
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
) -> DirtyEvm<DB> {
    Context::mainnet()
        .modify_cfg_chained(|cfg| {
            cfg.chain_id = chain_id;
            cfg.set_spec_and_mainnet_gas_params(profile.spec);
            cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
            cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
            cfg.disable_eip3607 = true;
            cfg.disable_nonce_check = true;
            cfg.tx_chain_id_check = false;
        })
        .with_block(block_env.clone())
        .with_db(db)
        .build_mainnet()
}

/// Executes one R2 dirty-edge probe on a worker-local reusable `DirtyEvm<CacheDB<DB>>` (`C11`):
/// drops unused `let state = evm.finalize();` materialization completely and resets `JournalInner`,
/// `LocalContext`, `FrameStack`, and `CacheDB` in place while retaining all heap capacities!
#[allow(clippy::too_many_arguments)]
fn execute_dirty_edge_tx_reused<DB: DatabaseRef<Error = StateDbError>>(
    evm: &mut DirtyEvm<CacheDB<DB>>,
    recorder_code: Option<(Address, B256, &Bytecode)>,
    edge: &WireMdbxDirtyEdgeInput,
    gas_price: u128,
    chain_id: u64,
) -> std::result::Result<ExecutionResult, EVMError<StateDbError>> {
    reset_cache_db_keep_capacity(&mut evm.ctx.journaled_state.database);
    // Inject counterfactual recorder directly into reused CacheDB without cloning shared_l0 or re-hashing!
    if let Some((rec_addr, ch, rec_bc)) = recorder_code {
        evm.ctx.journaled_state.database.insert_account_info(
            rec_addr,
            AccountInfo {
                balance: U256::ZERO,
                nonce: 0,
                code_hash: ch,
                code: Some(rec_bc.clone()),
                account_id: None,
            },
        );
    }
    let tx = TxEnv::builder()
        .tx_type(Some(0))
        .caller(edge.from)
        .to(edge.to)
        .gas_limit(edge.gas_limit)
        .gas_price(gas_price)
        .gas_priority_fee(None)
        .value(edge.value)
        .data(edge.data.clone())
        .chain_id(Some(chain_id))
        .build_fill();
    evm.ctx.set_tx(tx);
    evm.ctx.error = Ok(());
    let result_or_err: std::result::Result<ExecutionResult, EVMError<StateDbError>> =
        WitnessSafeMainnetHandler::default().run(evm);
    // Clear journal/local/frame_stack in place (ZERO `EvmState` materialization / drop!).
    reset_evm_for_reuse(evm);
    result_or_err
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn execute_dirty_edge_tx<DB: DatabaseRef<Error = StateDbError>>(
    db: &mut CacheDB<DB>,
    recorder_code: Option<&(Address, B256, Bytecode)>,
    edge: &WireMdbxDirtyEdgeInput,
    gas_price: u128,
    chain_id: u64,
    block_env: &BlockEnv,
    profile: MainnetProfile,
) -> std::result::Result<ResultAndState, EVMError<StateDbError>> {
    // Inject counterfactual recorder directly into CacheDB without cloning shared_l0 or re-hashing!
    if let Some((rec_addr, ch, rec_bc)) = recorder_code {
        db.insert_account_info(
            *rec_addr,
            AccountInfo {
                balance: U256::ZERO,
                nonce: 0,
                code_hash: *ch,
                code: Some(rec_bc.clone()),
                account_id: None,
            },
        );
    }
    let tx = TxEnv::builder()
        .tx_type(Some(0))
        .caller(edge.from)
        .to(edge.to)
        .gas_limit(edge.gas_limit)
        .gas_price(gas_price)
        .gas_priority_fee(None)
        .value(edge.value)
        .data(edge.data.clone())
        .chain_id(Some(chain_id))
        .build_fill();
    let ctx = Context::mainnet()
        .modify_cfg_chained(|cfg| {
            cfg.chain_id = chain_id;
            cfg.set_spec_and_mainnet_gas_params(profile.spec);
            cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
            cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
            cfg.disable_eip3607 = true;
            cfg.disable_nonce_check = true;
            cfg.tx_chain_id_check = false;
        })
        .with_block(block_env.clone())
        .with_db(db);
    let mut evm = ctx.build_mainnet();
    evm.ctx.set_tx(tx);
    let result_or_err: std::result::Result<ExecutionResult, EVMError<StateDbError>> =
        WitnessSafeMainnetHandler::default().run(&mut evm);
    reset_evm_for_reuse(&mut evm);
    let result = result_or_err?;
    Ok(ResultAndState::new(result, EvmState::default()))
}

#[inline]
fn ensure_non_empty_reason(fallback: &'static str, msg: String) -> String {
    if msg.trim().is_empty() {
        fallback.to_string()
    } else {
        msg
    }
}

#[inline]
fn format_state_db_err(err: &StateDbError) -> String {
    ensure_non_empty_reason("mdbx_read_txn_error", err.structured_reason())
}

#[inline]
fn state_db_error_to_wire_miss(err: &StateDbError) -> Option<WireMissInfo> {
    match err {
        StateDbError::MissingSeededState {
            kind,
            address,
            slot,
        } => {
            let kind_tag = match *kind {
                "account" => MISS_KIND_ACCOUNT,
                "code" => MISS_KIND_CODE,
                "storage" => MISS_KIND_STORAGE,
                "block_hash" => MISS_KIND_BLOCK_HASH,
                _ => return None,
            };
            Some(WireMissInfo {
                kind: kind_tag,
                message: err.to_string(),
                address: *address,
                slot: *slot,
            })
        }
        StateDbError::MissingBlockHash(number) => Some(WireMissInfo {
            kind: MISS_KIND_BLOCK_HASH,
            message: format!("missing block hash for block {number}"),
            address: None,
            slot: Some(U256::from(*number)),
        }),
        _ => None,
    }
}

#[inline]
fn format_evm_err(err: &EVMError<StateDbError>) -> String {
    match err {
        EVMError::Database(db_err) => format_state_db_err(db_err),
        other => ensure_non_empty_reason("evm_execution_error", format!("{other}")),
    }
}

fn classify_verify_err(err: StateDbError) -> (Option<bool>, Option<bool>, String) {
    let reason = err.structured_reason();
    match err {
        StateDbError::StateMaskingActive { .. } => (None, Some(true), reason),
        StateDbError::StaleTip { .. } => (Some(true), None, reason),
        StateDbError::ConcurrentMutation(_) => (Some(true), None, reason),
        _ => (None, None, ensure_non_empty_reason("parent_state_unavailable", reason)),
    }
}

// ---------------------------------------------------------------------------
// Core Engine State (Shared Across Sync & Async N-API Calls)
// ---------------------------------------------------------------------------

type CodeBundleMap = HashMap<String, (B256, Bytecode)>;

pub struct RevmCoreInner {
    state_db: Arc<StateDb>,
    code_bundles: RwLock<Arc<CodeBundleMap>>,
    hot_threads: usize,
    bulk_threads: usize,
    max_threads: usize,
    r2_accounting: BatchExecAccumulator,
    r3a_accounting: BatchExecAccumulator,
}

impl RevmCoreInner {
    fn new(state_db: Arc<StateDb>, max_threads: usize) -> Result<Self> {
        let hot_threads = max_threads.clamp(1, hot_pool_threads());
        let bulk_threads = max_threads.clamp(1, bulk_pool_threads());
        // Ensure the unified process-wide 4+2 thread pools are initialized once and shared
        // across Closure + MDBX (never spawning duplicate `mdbx-hot-*` / `mdbx-bulk-*` pools!).
        let _ = shared_hot_pool();
        let _ = shared_bulk_pool();
        Ok(Self {
            state_db,
            code_bundles: RwLock::new(Arc::new(HashMap::new())),
            hot_threads,
            bulk_threads,
            max_threads: hot_threads,
            r2_accounting: BatchExecAccumulator::default(),
            r3a_accounting: BatchExecAccumulator::default(),
        })
    }

    /// Cumulative R2 thread CPU time and MDBX `tx_open` totals across this engine (`C12.1`).
    #[inline]
    pub fn r2_accounting_totals(&self) -> BatchExecAccounting {
        self.r2_accounting.snapshot()
    }

    /// Cumulative R3a thread CPU time and MDBX `tx_open` totals across this engine (`C12.1`).
    #[inline]
    pub fn r3a_accounting_totals(&self) -> BatchExecAccounting {
        self.r3a_accounting.snapshot()
    }

    #[inline]
    fn snapshot_code_bundles(&self) -> Arc<CodeBundleMap> {
        Arc::clone(&*self.code_bundles.read().unwrap_or_else(|e| e.into_inner()))
    }

    fn simulate_victim_r1(&self, req: &R1SimulateRequest) -> Result<R1SimulateResponse> {
        let _hot_guard = HotInFlightGuard::enter();
        // P0-02 / P0-05: Run single-tx R1 victim simulation (including `verify_tip_for_parent` +
        // `open_batch_tx` + REVM) strictly inside `shared_hot_pool()` (`mev-hot-*`).
        run_on_hot_pool(|| self.simulate_victim_r1_inner(req))
    }

    fn simulate_victim_r1_inner(&self, req: &R1SimulateRequest) -> Result<R1SimulateResponse> {
        #[cfg(test)]
        {
            let name = std::thread::current().name().unwrap_or("").to_string();
            let cell = LAST_R1_WORKER_THREAD.get_or_init(|| Mutex::new(String::new()));
            *cell.lock().unwrap_or_else(|e| e.into_inner()) = name;
        }
        let started = Instant::now();
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (block_env, profile) = build_block_env(&req.target_env)?;
        let l2_before = self.state_db.metrics.load_l2_mdbx_reads();

        let mode = match self.state_db.verify_tip_for_parent(parent_hash) {
            Ok(m) => m,
            Err(e) if is_fatal_state_db_infra_err(&e) => {
                return Err(format_state_db_err(&e));
            }
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok(R1SimulateResponse {
                    ok: false,
                    stale_tip,
                    state_masking_active,
                    fallback_reason: Some(reason),
                    verified_mode: None,
                    on_chain_nonce: None,
                    calls: Vec::new(),
                    state_diff: Vec::new(),
                    touched_addresses: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
                });
            }
        };

        let mut l0 = L0Overlay::new();
        let mut missing_bundles = Vec::new();
        {
            let bundles = self.snapshot_code_bundles();
            for req_id in &req.required_code_bundle_ids {
                let norm = req_id.trim().to_ascii_lowercase();
                if !bundles.contains_key(&norm) {
                    missing_bundles.push(norm);
                }
            }
            apply_overrides_to_l0(&mut l0, &req.state_overrides, &bundles, &mut missing_bundles)?;
        }
        if !missing_bundles.is_empty() {
            return Ok(R1SimulateResponse {
                ok: false,
                stale_tip: None,
                state_masking_active: None,
                fallback_reason: Some(format!("missing_code_bundles:{}", missing_bundles.join(","))),
                verified_mode: Some(mode_label(&mode)),
                on_chain_nonce: None,
                calls: Vec::new(),
                state_diff: Vec::new(),
                touched_addresses: Vec::new(),
                l2_mdbx_reads: 0,
                exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
            });
        }

        let batch_tx = match self.state_db.open_batch_tx(&mode) {
            Ok(tx) => tx,
            Err(e) if is_fatal_state_db_infra_err(&e) => {
                return Err(format_state_db_err(&e));
            }
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok(R1SimulateResponse {
                    ok: false,
                    stale_tip,
                    state_masking_active,
                    fallback_reason: Some(reason),
                    verified_mode: Some(mode_label(&mode)),
                    on_chain_nonce: None,
                    calls: Vec::new(),
                    state_diff: Vec::new(),
                    touched_addresses: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
                });
            }
        };
        let view = self.state_db.view_with_verified_mode_and_tx(
            parent_hash,
            mode.clone(),
            &l0,
            batch_tx.as_ref(),
        );
        let mut db = CacheDB::new(view);

        // Optional pre-tx sender nonce read directly from StateDb (replaces eth_getTransactionCount!)
        let on_chain_nonce = if let Some(ref sender_str) = req.fetch_sender_nonce_for {
            let sender = parse_address(sender_str)?;
            let acct = match db.basic(sender) {
                Ok(a) => a,
                Err(e) => {
                    let is_concurrent = matches!(e, StateDbError::ConcurrentMutation(_));
                    return Ok(R1SimulateResponse {
                        ok: false,
                        stale_tip: is_concurrent.then_some(true),
                        state_masking_active: None,
                        fallback_reason: Some(if is_concurrent {
                            format!("concurrent_mdbx_commit:{e}")
                        } else {
                            format!("state_read_error:{e}")
                        }),
                        verified_mode: Some(mode_label(&mode)),
                        on_chain_nonce: None,
                        calls: Vec::new(),
                        state_diff: Vec::new(),
                        touched_addresses: Vec::new(),
                        l2_mdbx_reads: self
                            .state_db
                            .metrics
                            .load_l2_mdbx_reads()
                            .saturating_sub(l2_before),
                        exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
                    });
                }
            };
            Some(format!("{:#x}", acct.map(|a| a.nonce).unwrap_or(0)))
        } else {
            None
        };

        let mut call_results = Vec::with_capacity(req.calls.len());
        let mut touched_set: HashSet<Address> = HashSet::new();
        // Track cumulative state diff across sequential calls: (balance, nonce, code, state_clear, slots)
        let mut diff_accounts: BTreeMap<
            Address,
            (Option<U256>, Option<u64>, Option<Bytes>, bool, BTreeMap<U256, U256>),
        > = BTreeMap::new();

        for call_in in &req.calls {
            let tx = build_tx_env_from_sim_call(call_in, req.chain_id, block_env.basefee)?;
            let disable_validation = !req.validation;
            let ctx = Context::mainnet()
                .modify_cfg_chained(|cfg| {
                    cfg.chain_id = req.chain_id;
                    cfg.set_spec_and_mainnet_gas_params(profile.spec);
                    cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
                    cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
                    cfg.disable_eip3607 = true;
                    cfg.disable_nonce_check = disable_validation;
                    cfg.disable_balance_check = disable_validation;
                    cfg.disable_base_fee = disable_validation;
                    cfg.disable_block_gas_limit = disable_validation;
                    cfg.tx_chain_id_check = false;
                })
                .with_block(block_env.clone())
                .with_db(&mut db);
            let mut evm = ctx.build_mainnet();

            match evm.transact(tx) {
                Ok(res_and_state) => {
                    let gas_used = res_and_state.result.tx_gas_used();
                    let (status, return_data, logs_raw, error) = match &res_and_state.result {
                        ExecutionResult::Success { output, logs, .. } => (
                            "0x1".to_string(),
                            format!("0x{}", hex::encode(output.data().as_ref())),
                            logs.as_slice(),
                            None,
                        ),
                        ExecutionResult::Revert { output, .. } => (
                            "0x0".to_string(),
                            format!("0x{}", hex::encode(output.as_ref())),
                            &[][..],
                            Some("revert".to_string()),
                        ),
                        ExecutionResult::Halt { reason, .. } => (
                            "0x0".to_string(),
                            "0x".to_string(),
                            &[][..],
                            Some(format!("halt: {reason:?}")),
                        ),
                    };

                    let mut logs_out = Vec::with_capacity(logs_raw.len());
                    for l in logs_raw {
                        touched_set.insert(l.address);
                        logs_out.push(EmittedLogOut {
                            address: format!("{:#x}", l.address),
                            topics: l.data.topics().iter().map(|t| format!("{t:#x}")).collect(),
                            data: format!("0x{}", hex::encode(l.data.data.as_ref())),
                        });
                    }

                    if req.emit_state_diff {
                        for (&addr, acc) in &res_and_state.state {
                            if !acc.is_touched() {
                                continue;
                            }
                            let entry = diff_accounts
                                .entry(addr)
                                .or_insert_with(|| (None, None, None, false, BTreeMap::new()));
                            if acc.is_selfdestructed() {
                                touched_set.insert(addr);
                                entry.0 = Some(U256::ZERO);
                                entry.1 = Some(0);
                                entry.2 = Some(Bytes::new());
                                entry.3 = true;
                                entry.4.clear();
                                continue;
                            }
                            entry.0 = Some(acc.info.balance);
                            entry.1 = Some(acc.info.nonce);
                            if acc.is_created() || acc.original_info().code_hash != acc.info.code_hash {
                                if acc.info.code_hash == KECCAK_EMPTY {
                                    entry.2 = Some(Bytes::new());
                                } else if let Some(ref code) = acc.info.code {
                                    entry.2 = Some(code.original_bytes());
                                }
                            }
                            for (&slot, slot_val) in &acc.storage {
                                if slot_val.is_changed() {
                                    touched_set.insert(addr);
                                    entry.4.insert(slot, slot_val.present_value);
                                }
                            }
                        }
                    } else {
                        for (&addr, acc) in &res_and_state.state {
                            if acc.is_touched()
                                && (acc.is_selfdestructed()
                                    || acc.storage.values().any(|s| s.is_changed()))
                            {
                                touched_set.insert(addr);
                            }
                        }
                    }

                    db.commit(res_and_state.state);
                    call_results.push(R1CallResultOut {
                        status,
                        gas_used: format!("{gas_used:#x}"),
                        return_data,
                        logs: logs_out,
                        error,
                    });
                }
                Err(EVMError::Database(db_err)) => {
                    let is_concurrent = matches!(db_err, StateDbError::ConcurrentMutation(_));
                    return Ok(R1SimulateResponse {
                        ok: false,
                        stale_tip: is_concurrent.then_some(true),
                        state_masking_active: None,
                        fallback_reason: Some(if is_concurrent {
                            format!("concurrent_mdbx_commit:{db_err}")
                        } else {
                            format!("db_error:{db_err}")
                        }),
                        verified_mode: Some(mode_label(&mode)),
                        on_chain_nonce,
                        calls: call_results,
                        state_diff: Vec::new(),
                        touched_addresses: Vec::new(),
                        l2_mdbx_reads: self
                            .state_db
                            .metrics
                            .load_l2_mdbx_reads()
                            .saturating_sub(l2_before),
                        exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
                    });
                }
                Err(evm_err) => {
                    return Ok(R1SimulateResponse {
                        ok: false,
                        stale_tip: None,
                        state_masking_active: None,
                        fallback_reason: Some(format!("evm_error:{evm_err}")),
                        verified_mode: Some(mode_label(&mode)),
                        on_chain_nonce,
                        calls: call_results,
                        state_diff: Vec::new(),
                        touched_addresses: Vec::new(),
                        l2_mdbx_reads: self
                            .state_db
                            .metrics
                            .load_l2_mdbx_reads()
                            .saturating_sub(l2_before),
                        exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
                    });
                }
            }
        }

        let state_diff = if req.emit_state_diff {
            diff_accounts
                .into_iter()
                .map(|(addr, (bal, nonce, code, state_clear, slots))| AccountStateDiffOut {
                    address: format!("{addr:#x}"),
                    balance: bal.map(|b| format!("{b:#x}")),
                    nonce,
                    code: code.map(|c| format!("0x{}", hex::encode(c.as_ref()))),
                    state_clear: state_clear.then_some(true),
                    state_diff: slots
                        .into_iter()
                        .map(|(s, v)| (format!("{s:#066x}"), format!("{v:#066x}")))
                        .collect(),
                })
                .collect()
        } else {
            Vec::new()
        };

        let mut touched_addresses: Vec<String> =
            touched_set.into_iter().map(|a| format!("{a:#x}")).collect();
        touched_addresses.sort();

        let l2_reads = self
            .state_db
            .metrics
            .load_l2_mdbx_reads()
            .saturating_sub(l2_before);

        Ok(R1SimulateResponse {
            ok: true,
            stale_tip: None,
            state_masking_active: None,
            fallback_reason: None,
            verified_mode: Some(mode_label(&mode)),
            on_chain_nonce,
            calls: call_results,
            state_diff,
            touched_addresses,
            l2_mdbx_reads: l2_reads,
            exec_us: started.elapsed().as_secs_f64() * 1_000_000.0,
        })
    }

    fn execute_r2_probes(&self, req: &R2ProbesRequest) -> Result<R2ProbesResponse> {
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (target_env, blob_base_fee) = json_target_env_to_wire(&req.target_env)?;
        let required_code_bundle_ids = req
            .required_code_bundle_ids
            .iter()
            .map(|id| json_bundle_id_to_wire(id))
            .collect();
        let mut shared_state_overrides = Vec::with_capacity(req.shared_state_overrides.len());
        for ov in &req.shared_state_overrides {
            shared_state_overrides.push(json_override_to_wire(ov)?);
        }
        let mut envelopes = Vec::with_capacity(req.envelopes.len());
        for env in &req.envelopes {
            let mut state_overrides = Vec::with_capacity(env.state_overrides.len());
            for ov in &env.state_overrides {
                state_overrides.push(json_override_to_wire(ov)?);
            }
            let mut calls = Vec::with_capacity(env.calls.len());
            for c in &env.calls {
                calls.push(WireMdbxR2CallInput {
                    from: parse_address(&c.from)?,
                    to: parse_address(&c.to)?,
                    data: Bytes::from(parse_hex_bytes(&c.data)?),
                    value: c
                        .value
                        .as_deref()
                        .map(parse_u256)
                        .transpose()?
                        .unwrap_or(U256::ZERO),
                    gas_limit: c.gas_limit,
                    gas_price: c.gas_price,
                });
            }
            envelopes.push(WireMdbxR2EnvelopeInput {
                id: if env.id.is_empty() { None } else { Some(env.id.clone()) },
                state_overrides,
                calls,
            });
        }
        let wire_req = WireMdbxR2Req {
            chain_id: req.chain_id,
            parent_hash,
            target_env,
            blob_base_fee,
            required_code_bundle_ids,
            shared_state_overrides,
            envelopes,
            max_threads: req.max_threads,
            deadline_ms_from_now: req.deadline_ms_from_now,
        };
        let (resp, acc) = self.execute_r2_probes_core_with_accounting(&wire_req)?;
        Ok(R2ProbesResponse {
            ok: resp.ok,
            stale_tip: resp.stale_tip.then_some(true),
            state_masking_active: resp.state_masking_active.then_some(true),
            fallback_reason: resp.fallback_reason,
            missing_code_bundle_ids: resp.missing_code_bundle_ids,
            outcomes: resp
                .outcomes
                .into_iter()
                .map(|o| R2EnvelopeOutcomeOut {
                    id: o.id.unwrap_or_default(),
                    ok: o.ok,
                    timed_out: o.timed_out.then_some(true),
                    evm_error: o.evm_error,
                    calls: o
                        .calls
                        .into_iter()
                        .map(|c| R2CallOutcomeOut {
                            status: if c.status_ok {
                                "0x1".to_string()
                            } else {
                                "0x0".to_string()
                            },
                            gas_used: format!("{:#x}", c.gas_used),
                            pre_refund_inner_gas_used: c
                                .pre_refund_inner_gas_used
                                .map(|g| format!("{g:#x}")),
                            return_data: format!("0x{}", hex::encode(c.return_data.as_ref())),
                            error: c.error,
                        })
                        .collect(),
                })
                .collect(),
            l2_mdbx_reads: resp.l2_mdbx_reads,
            exec_ms: resp.exec_ms,
            cpu_time_us: acc.cpu_time_us,
            tx_open_count: acc.tx_open_count,
            tx_open_us: acc.tx_open_us,
        })
    }

    pub fn execute_r2_probes_core(&self, req: &WireMdbxR2Req) -> Result<WireMdbxR2Resp> {
        self.execute_r2_probes_core_with_accounting(req)
            .map(|(resp, _)| resp)
    }

    /// Executes R2 probes and returns orthogonal worker-thread CPU time & MDBX `tx_open`
    /// accounting alongside the response (`C12.1`).
    pub fn execute_r2_probes_core_with_accounting(
        &self,
        req: &WireMdbxR2Req,
    ) -> Result<(WireMdbxR2Resp, BatchExecAccounting)> {
        let _hot_guard = HotInFlightGuard::enter();
        run_on_hot_pool(|| self.execute_r2_probes_core_inner(req))
    }

    fn execute_r2_probes_core_inner(
        &self,
        req: &WireMdbxR2Req,
    ) -> Result<(WireMdbxR2Resp, BatchExecAccounting)> {
        let started = Instant::now();
        let batch_acc = BatchExecAccumulator::default();
        let parent_hash = req.parent_hash;
        let (block_env, profile) = build_block_env_wire(&req.target_env, req.blob_base_fee)?;
        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms));
        let l2_before = self.state_db.metrics.load_l2_mdbx_reads();

        let mode = match self.state_db.verify_tip_for_parent(parent_hash) {
            Ok(m) => m,
            Err(e) if is_fatal_state_db_infra_err(&e) => {
                return Err(format_state_db_err(&e));
            }
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok((
                    WireMdbxR2Resp {
                        ok: false,
                        stale_tip: stale_tip.unwrap_or(false),
                        state_masking_active: state_masking_active.unwrap_or(false),
                        fallback_reason: Some(reason),
                        missing_code_bundle_ids: Vec::new(),
                        outcomes: Vec::new(),
                        l2_mdbx_reads: 0,
                        exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    },
                    BatchExecAccounting::default(),
                ));
            }
        };

        let mut shared_l0 = L0Overlay::new();
        let mut missing_bundles = Vec::new();
        let bundle_snapshot = self.snapshot_code_bundles();
        for req_id in &req.required_code_bundle_ids {
            let norm = req_id.normalized_string();
            if !bundle_snapshot.contains_key(&norm) {
                missing_bundles.push(norm);
            }
        }
        apply_wire_overrides_to_l0(
            &mut shared_l0,
            &req.shared_state_overrides,
            &bundle_snapshot,
            &mut missing_bundles,
        )?;

        // Pre-prepare per-envelope overlays & check missing code bundles before spawning rayon work
        let mut parsed_envs = Vec::with_capacity(req.envelopes.len());
        for env in &req.envelopes {
            let env_l0 = if env.state_overrides.is_empty() {
                None
            } else {
                let mut l0 = shared_l0.clone();
                apply_wire_overrides_to_l0(
                    &mut l0,
                    &env.state_overrides,
                    &bundle_snapshot,
                    &mut missing_bundles,
                )?;
                Some(l0)
            };
            parsed_envs.push((env, env_l0));
        }

        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Ok((
                WireMdbxR2Resp {
                    ok: false,
                    stale_tip: false,
                    state_masking_active: false,
                    fallback_reason: Some("missing_code_bundle".to_string()),
                    missing_code_bundle_ids: missing_bundles,
                    outcomes: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                },
                BatchExecAccounting::default(),
            ));
        }

        let chain_id = req.chain_id;
        let state_db = Arc::clone(&self.state_db);
        let threads_used = req
            .max_threads
            .unwrap_or(self.max_threads)
            .clamp(1, self.max_threads);
        let concurrent_mutation = AtomicBool::new(false);
        let fatal_infra = FatalInfraTracker::new();
        let outcomes: Vec<WireMdbxR2EnvelopeOutcome> = run_bounded_parallel_with_init(
            shared_hot_pool(),
            parsed_envs.len(),
            threads_used,
            || {
                let cpu_guard = WorkerCpuGuard::enter(&batch_acc);
                let batch_tx_res = open_batch_tx_accounted(&state_db, &mode, &batch_acc);
                (batch_tx_res, cpu_guard)
            },
            |(batch_tx_res, _cpu_guard), env_idx| {
                let (env, env_l0) = &parsed_envs[env_idx];
                if concurrent_mutation.load(Ordering::Relaxed) {
                    return WireMdbxR2EnvelopeOutcome {
                        id: env.id.clone(),
                        ok: false,
                        timed_out: false,
                        evm_error: Some("concurrent_mdbx_commit".to_string()),
                        calls: Vec::new(),
                    };
                }
                if fatal_infra.is_triggered() {
                    return WireMdbxR2EnvelopeOutcome {
                        id: env.id.clone(),
                        ok: false,
                        timed_out: false,
                        evm_error: Some("mdbx_infra_error".to_string()),
                        calls: Vec::new(),
                    };
                }
                let batch_tx = match batch_tx_res {
                    Ok(opt) => opt.as_ref(),
                    Err(err) => {
                        if matches!(err, StateDbError::ConcurrentMutation(_)) {
                            concurrent_mutation.store(true, Ordering::Relaxed);
                        } else {
                            fatal_infra.record_state_db_err(err);
                        }
                        return WireMdbxR2EnvelopeOutcome {
                            id: env.id.clone(),
                            ok: false,
                            timed_out: false,
                            evm_error: Some(format_state_db_err(err)),
                            calls: Vec::new(),
                        };
                    }
                };
                if deadline.is_some_and(|d| Instant::now() >= d) {
                    return WireMdbxR2EnvelopeOutcome {
                        id: env.id.clone(),
                        ok: false,
                        timed_out: true,
                        evm_error: None,
                        calls: Vec::new(),
                    };
                }
                let base_l0 = env_l0.as_ref().unwrap_or(&shared_l0);
                let view = state_db.view_with_verified_mode_and_tx(
                    parent_hash,
                    mode.clone(),
                    base_l0,
                    batch_tx,
                );
                let mut db = CacheDB::new(view);
                let mut out_calls = Vec::with_capacity(env.calls.len());
                for c in &env.calls {
                    let intrinsic_gas = tx_intrinsic_gas(c.data.as_ref());
                    let gas_price = u128::from(c.gas_price.unwrap_or(block_env.basefee));
                    let tx = TxEnv::builder()
                        .tx_type(Some(0))
                        .caller(c.from)
                        .to(c.to)
                        .gas_limit(c.gas_limit)
                        .gas_price(gas_price)
                        .gas_priority_fee(None)
                        .value(c.value)
                        .data(c.data.clone())
                        .chain_id(Some(chain_id))
                        .build_fill();
                    let ctx = Context::mainnet()
                        .modify_cfg_chained(|cfg| {
                            cfg.chain_id = chain_id;
                            cfg.set_spec_and_mainnet_gas_params(profile.spec);
                            cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
                            cfg.max_blobs_per_tx =
                                Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
                            cfg.disable_eip3607 = true;
                            cfg.disable_nonce_check = true;
                            cfg.tx_chain_id_check = false;
                        })
                        .with_block(block_env.clone())
                        .with_db(&mut db);
                    let mut evm = ctx.build_mainnet();
                    match evm.transact(tx) {
                        Ok(res_and_state) => {
                            let gas_used = res_and_state.result.tx_gas_used();
                            let pre_refund_inner = res_and_state
                                .result
                                .gas()
                                .total_gas_spent()
                                .saturating_sub(intrinsic_gas);
                            let co = match &res_and_state.result {
                                ExecutionResult::Success { output, .. } => WireCallOutcome {
                                    status_ok: true,
                                    gas_used,
                                    pre_refund_inner_gas_used: Some(pre_refund_inner),
                                    return_data: output.data().clone(),
                                    error: None,
                                },
                                ExecutionResult::Revert { output, .. } => WireCallOutcome {
                                    status_ok: false,
                                    gas_used,
                                    pre_refund_inner_gas_used: Some(pre_refund_inner),
                                    return_data: output.clone(),
                                    error: Some("revert".to_string()),
                                },
                                ExecutionResult::Halt { reason, .. } => WireCallOutcome {
                                    status_ok: false,
                                    gas_used,
                                    pre_refund_inner_gas_used: Some(pre_refund_inner),
                                    return_data: Bytes::new(),
                                    error: Some(format!("halt: {reason:?}")),
                                },
                            };
                            db.commit(res_and_state.state);
                            out_calls.push(co);
                        }
                        Err(err) => {
                            if matches!(
                                err,
                                EVMError::Database(StateDbError::ConcurrentMutation(_))
                            ) {
                                concurrent_mutation.store(true, Ordering::Relaxed);
                            } else if let EVMError::Database(ref db_err) = err {
                                fatal_infra.record_state_db_err(db_err);
                            }
                            return WireMdbxR2EnvelopeOutcome {
                                id: env.id.clone(),
                                ok: false,
                                timed_out: false,
                                evm_error: Some(format_evm_err(&err)),
                                calls: out_calls,
                            };
                        }
                    }
                }
                WireMdbxR2EnvelopeOutcome {
                    id: env.id.clone(),
                    ok: true,
                    timed_out: false,
                    evm_error: None,
                    calls: out_calls,
                }
            });

        let l2_reads = self
            .state_db
            .metrics
            .load_l2_mdbx_reads()
            .saturating_sub(l2_before);
        let acc_snap = batch_acc.snapshot();
        self.r2_accounting.add_snapshot(acc_snap);
        if let Some(fatal_err) = fatal_infra.take_error() {
            return Err(fatal_err);
        }
        if concurrent_mutation.load(Ordering::Relaxed) {
            return Ok((
                WireMdbxR2Resp {
                    ok: false,
                    stale_tip: true,
                    state_masking_active: false,
                    fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                    missing_code_bundle_ids: Vec::new(),
                    outcomes: Vec::new(),
                    l2_mdbx_reads: l2_reads,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                },
                acc_snap,
            ));
        }
        Ok((
            WireMdbxR2Resp {
                ok: true,
                stale_tip: false,
                state_masking_active: false,
                fallback_reason: None,
                missing_code_bundle_ids: Vec::new(),
                outcomes,
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            },
            acc_snap,
        ))
    }

    fn execute_r3a_sizing(&self, req: &R3aSizingRequest) -> Result<R3aSizingResponse> {
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (target_env, blob_base_fee) = json_target_env_to_wire(&req.target_env)?;
        let required_code_bundle_ids = req
            .required_code_bundle_ids
            .iter()
            .map(|id| json_bundle_id_to_wire(id))
            .collect();
        let mut state_overrides = Vec::with_capacity(req.state_overrides.len());
        for ov in &req.state_overrides {
            state_overrides.push(json_override_to_wire(ov)?);
        }
        let mut cycles = Vec::with_capacity(req.cycles.len());
        for cyc in &req.cycles {
            let mut loc_overrides = Vec::with_capacity(cyc.state_overrides.len());
            for ov in &cyc.state_overrides {
                loc_overrides.push(json_override_to_wire(ov)?);
            }
            let body = if !cyc.calls.is_empty() {
                let mut calls = Vec::with_capacity(cyc.calls.len());
                for ec in &cyc.calls {
                    let amount = match &ec.amount_hex {
                        Some(s) => match parse_u256(s) {
                            Ok(u) if s.trim() == format!("{u:#x}") => Some(WireR3aAmount::U256(u)),
                            _ => Some(WireR3aAmount::Text(s.clone())),
                        },
                        None => None,
                    };
                    calls.push(WireR3aExplicitCall {
                        amount,
                        value: ec.value.as_deref().map(parse_u256).transpose()?,
                        gas_limit: ec.gas_limit,
                        gas_price: ec.gas_price,
                        data: Bytes::from(parse_hex_bytes(&ec.data)?),
                    });
                }
                WireMdbxR3aCycleBody::ExplicitCalls(calls)
            } else if let Some(ref tmpl_hex) = cyc.template_calldata_hex {
                let template_calldata = parse_hex_bytes(tmpl_hex)?;
                let mut amounts = Vec::with_capacity(cyc.amounts_hex.len());
                for a in &cyc.amounts_hex {
                    amounts.push(parse_u256(a)?);
                }
                WireMdbxR3aCycleBody::InlineTemplate {
                    patch_offsets16: cyc.patch_offsets16.iter().map(|&o| o as u32).collect(),
                    patch_offsets32: cyc.patch_offsets32.iter().map(|&o| o as u32).collect(),
                    min_return_offsets32: cyc
                        .min_return_offsets
                        .iter()
                        .map(|&o| o as u32)
                        .collect(),
                    template_calldata,
                    amounts,
                }
            } else {
                WireMdbxR3aCycleBody::Empty
            };
            cycles.push(WireMdbxR3aCycleInput {
                id: if cyc.id.is_empty() {
                    None
                } else {
                    Some(cyc.id.clone())
                },
                profit_token: parse_address(&cyc.profit_token)?,
                executor: parse_address(&cyc.executor)?,
                owner: parse_address(&cyc.owner)?,
                pre_balance_slot: cyc.pre_balance_slot.as_deref().map(parse_u256).transpose()?,
                gas_limit: cyc.gas_limit,
                gas_price: cyc.gas_price,
                value: cyc
                    .value
                    .as_deref()
                    .map(parse_u256)
                    .transpose()?
                    .unwrap_or(U256::ZERO),
                max_amount_in: cyc.max_amount_in.as_deref().map(parse_u256).transpose()?,
                state_overrides: loc_overrides,
                conflict_resources: Vec::new(),
                run_full_coarse_grid: None,
                body,
            });
        }
        let two_stage = match &req.two_stage {
            Some(ts) => Some(WireMdbxR3aTwoStageConfig {
                enabled: ts.enabled,
                weth_address: parse_address(&ts.weth_address)?,
                min_net_profit_wei: ts
                    .min_net_profit_wei
                    .as_deref()
                    .map(parse_u256)
                    .transpose()?,
                fine_top_k: ts.fine_top_k.map(|v| v.min(u16::MAX as u32) as u16),
                fine_count: ts.fine_count.map(|v| v.min(u16::MAX as u32) as u16),
            }),
            None => None,
        };
        let wire_req = WireMdbxR3aReq {
            chain_id: req.chain_id,
            parent_hash,
            target_env,
            blob_base_fee,
            required_code_bundle_ids,
            state_overrides,
            cycles,
            max_threads: req.max_threads,
            deadline_ms_from_now: req.deadline_ms_from_now,
            two_stage,
        };
        let (resp, acc) = self.execute_r3a_sizing_core_with_cancel_and_accounting(&wire_req, None)?;
        Ok(R3aSizingResponse {
            ok: resp.ok,
            stale_tip: resp.stale_tip.then_some(true),
            state_masking_active: resp.state_masking_active.then_some(true),
            fallback_reason: resp.fallback_reason,
            missing_code_bundle_ids: resp.missing_code_bundle_ids,
            cycles: resp
                .cycles
                .into_iter()
                .map(|c| {
                    let ts = c.two_stage;
                    let pruned_stage = ts
                        .as_ref()
                        .and_then(|s| s.pruned_stage)
                        .map(|p| p.as_str().to_string());
                    let best = ts.as_ref().and_then(|s| s.best.as_ref());
                    let best_amount_hex = best.map(|b| format!("{:#x}", b.best_amount));
                    let best_gross_profit = best.map(|b| {
                        format_signed_profit_parts(b.best_gross_negative, b.best_gross_abs)
                    });
                    let best_gas_used = best.map(|b| b.best_gas_used);
                    let best_pre_balance = best.map(|b| format!("{:#x}", b.best_pre_balance));
                    let best_post_balance = best.map(|b| format!("{:#x}", b.best_post_balance));
                    let fine_probes = ts.as_ref().and_then(|s| {
                        if s.fine_probes.is_empty() {
                            None
                        } else {
                            Some(s.fine_probes.iter().map(|a| format!("{a:#x}")).collect())
                        }
                    });
                    let x_vertex = ts.as_ref().and_then(|s| s.x_vertex).map(|v| format!("{v:#x}"));
                    let trials_run = ts.as_ref().and_then(|s| s.trials_run);
                    R3aCycleOutcomeOut {
                        id: c.id.unwrap_or_default(),
                        ok: c.ok,
                        trials: c
                            .trials
                            .into_iter()
                            .map(|t| {
                                let amount_hex = format_wire_r3a_amount(&t.amount);
                                if t.not_run {
                                    return R3aTrialOutcomeOut {
                                        amount_hex,
                                        ok: t.ok,
                                        timed_out: t.timed_out.then_some(true),
                                        not_run: Some(true),
                                        evm_error: t.evm_error,
                                        status: Some("not_run".to_string()),
                                        gas_used: None,
                                        pre_refund_inner_gas_used: None,
                                        pre_balance: None,
                                        post_balance: None,
                                        gross_profit: None,
                                        return_data: None,
                                        error: None,
                                    };
                                }
                                match t.exec {
                                    Some(ex) => R3aTrialOutcomeOut {
                                        amount_hex,
                                        ok: t.ok,
                                        timed_out: t.timed_out.then_some(true),
                                        not_run: None,
                                        evm_error: t.evm_error,
                                        status: Some(if ex.status_ok {
                                            "0x1".to_string()
                                        } else {
                                            "0x0".to_string()
                                        }),
                                        gas_used: Some(format!("{:#x}", ex.gas_used)),
                                        pre_refund_inner_gas_used: ex
                                            .pre_refund_inner_gas_used
                                            .map(|g| format!("{g:#x}")),
                                        pre_balance: Some(format!("{:#x}", ex.pre_balance)),
                                        post_balance: Some(format!("{:#x}", ex.post_balance)),
                                        gross_profit: Some(format_signed_profit_parts(
                                            ex.gross_profit_negative,
                                            ex.gross_profit_abs,
                                        )),
                                        return_data: Some(format!(
                                            "0x{}",
                                            hex::encode(ex.return_data.as_ref())
                                        )),
                                        error: ex.error,
                                    },
                                    None => R3aTrialOutcomeOut {
                                        amount_hex,
                                        ok: t.ok,
                                        timed_out: t.timed_out.then_some(true),
                                        not_run: None,
                                        evm_error: t.evm_error,
                                        status: None,
                                        gas_used: None,
                                        pre_refund_inner_gas_used: None,
                                        pre_balance: None,
                                        post_balance: None,
                                        gross_profit: None,
                                        return_data: None,
                                        error: None,
                                    },
                                }
                            })
                            .collect(),
                        pruned_stage,
                        best_amount_hex,
                        best_gross_profit,
                        best_gas_used,
                        best_pre_balance,
                        best_post_balance,
                        fine_probes,
                        x_vertex,
                        trials_run,
                    }
                })
                .collect(),
            l2_mdbx_reads: resp.l2_mdbx_reads,
            exec_ms: resp.exec_ms,
            cpu_time_us: acc.cpu_time_us,
            tx_open_count: acc.tx_open_count,
            tx_open_us: acc.tx_open_us,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn run_single_r3a_trial(
        state_db: &StateDb,
        parent_hash: B256,
        mode: &VerifiedReadMode,
        batch_tx: Option<&MdbxBatchTx<'_>>,
        base_l0: &L0Overlay,
        precomputed_pre_balance: Option<U256>,
        chain_id: u64,
        block_env: &BlockEnv,
        profile: MainnetProfile,
        deadline: Option<Instant>,
        concurrent_mutation: &AtomicBool,
        cancel_flag: Option<&AtomicBool>,
        fatal_infra: &FatalInfraTracker,
        amount: &WireR3aAmount,
        profit_token: Address,
        executor: Address,
        owner: Address,
        pre_balance_slot: Option<U256>,
        calldata: &Bytes,
        value: U256,
        gas_limit: u64,
        gas_price: u128,
    ) -> WireMdbxR3aTrialOutcome {
        let view = state_db.view_with_verified_mode_and_tx(
            parent_hash,
            mode.clone(),
            base_l0,
            batch_tx,
        );
        Self::run_single_r3a_trial_on_db(
            view,
            precomputed_pre_balance,
            chain_id,
            block_env,
            profile,
            deadline,
            concurrent_mutation,
            cancel_flag,
            fatal_infra,
            amount,
            profit_token,
            executor,
            owner,
            pre_balance_slot,
            calldata,
            value,
            gas_limit,
            gas_price,
        )
    }

    /// Execute one R3a sizing trial on a worker-local reusable zero-Inspector `R3aEvm` (`C11`):
    /// - Zero `Inspector` overhead (runs native `interpreter.run_plain()` via `CancelAwareMainnetHandler`
    ///   checking `cancel_flag` on every frame/CALL boundary AND every 64 `JUMP`/`JUMPI` opcodes).
    /// - Zero per-trial `CacheDB` / `Evm` / `FrameStack` churn (`WrapDatabaseRef` + `reset_evm_for_reuse`).
    /// - Dedicated `R3aCancelError::Cancelled` outcome (NEVER `Revert` or `OutOfGas`).
    /// - Rare non-WETH `pre_balance_slot.is_none()` `Success` trials overlay `&evm.ctx.journaled_state.inner.state`
    ///   over `&read_db` via zero-copy `EvmStateOverlayDb` for post-tx `balanceOf`.
    #[allow(clippy::too_many_arguments)]
    fn run_single_r3a_trial_on_reused_evm_with_eth<'a, DB: DatabaseRef<Error = StateDbError>>(
        evm: &mut R3aEvm<'a, WrapDatabaseRef<DB>>,
        precomputed_pre_balance: Option<U256>,
        chain_id: u64,
        block_env: &BlockEnv,
        profile: MainnetProfile,
        deadline: Option<Instant>,
        concurrent_mutation: &AtomicBool,
        cancel_flag: Option<&'a AtomicBool>,
        fatal_infra: &FatalInfraTracker,
        amount: &WireR3aAmount,
        profit_token: Address,
        executor: Address,
        owner: Address,
        pre_balance_slot: Option<U256>,
        calldata: &Bytes,
        value: U256,
        gas_limit: u64,
        gas_price: u128,
        capture_eth_balances: bool,
    ) -> (WireMdbxR3aTrialOutcome, Option<WireEthBalanceSnapshot>) {
        if is_cancelled(cancel_flag) {
            return (
                WireMdbxR3aTrialOutcome {
                    amount: amount.clone(),
                    ok: false,
                    timed_out: false,
                    not_run: true,
                    evm_error: Some("cancelled".to_string()),
                    exec: None,
                },
                None,
            );
        }
        if fatal_infra.is_triggered() {
            return (
                WireMdbxR3aTrialOutcome {
                    amount: amount.clone(),
                    ok: false,
                    timed_out: false,
                    not_run: true,
                    evm_error: Some("mdbx_infra_error".to_string()),
                    exec: None,
                },
                None,
            );
        }
        if concurrent_mutation.load(Ordering::Relaxed) {
            return (
                WireMdbxR3aTrialOutcome {
                    amount: amount.clone(),
                    ok: false,
                    timed_out: false,
                    not_run: true,
                    evm_error: Some("concurrent_mdbx_commit".to_string()),
                    exec: None,
                },
                None,
            );
        }
        if deadline.is_some_and(|d| Instant::now() >= d) {
            return (
                WireMdbxR3aTrialOutcome {
                    amount: amount.clone(),
                    ok: false,
                    timed_out: true,
                    not_run: true,
                    evm_error: None,
                    exec: None,
                },
                None,
            );
        }

        // Item #5: Capture pre-tx native ETH balances of `(owner, executor)` directly from
        // `read_db.basic_ref` BEFORE tx execution (honoring `L0Overlay` overrides over MDBX).
        let pre_eth_pair: Option<(U256, U256)> = if capture_eth_balances {
            let read_db = &evm.ctx.journaled_state.database.0;
            let pre_owner = match read_db.basic_ref(owner) {
                Ok(Some(info)) => info.balance,
                Ok(None) => U256::ZERO,
                Err(err) => {
                    if matches!(err, StateDbError::ConcurrentMutation(_)) {
                        concurrent_mutation.store(true, Ordering::Relaxed);
                    } else {
                        fatal_infra.record_state_db_err(&err);
                    }
                    return (
                        WireMdbxR3aTrialOutcome {
                            amount: amount.clone(),
                            ok: false,
                            timed_out: false,
                            not_run: true,
                            evm_error: Some(format_state_db_err(&err)),
                            exec: None,
                        },
                        None,
                    );
                }
            };
            let pre_exec = if executor == owner {
                pre_owner
            } else {
                match read_db.basic_ref(executor) {
                    Ok(Some(info)) => info.balance,
                    Ok(None) => U256::ZERO,
                    Err(err) => {
                        if matches!(err, StateDbError::ConcurrentMutation(_)) {
                            concurrent_mutation.store(true, Ordering::Relaxed);
                        } else {
                            fatal_infra.record_state_db_err(&err);
                        }
                        return (
                            WireMdbxR3aTrialOutcome {
                                amount: amount.clone(),
                                ok: false,
                                timed_out: false,
                                not_run: true,
                                evm_error: Some(format_state_db_err(&err)),
                                exec: None,
                            },
                            None,
                        );
                    }
                }
            };
            Some((pre_owner, pre_exec))
        } else {
            None
        };

        let pre_balance = match precomputed_pre_balance {
            Some(b) => b,
            None => match read_profit_token_balance_ref(
                &evm.ctx.journaled_state.database.0,
                chain_id,
                block_env,
                profile,
                profit_token,
                executor,
                owner,
                pre_balance_slot,
            ) {
                Ok(b) => b,
                Err(err) => {
                    if err.is_concurrent_mutation() {
                        concurrent_mutation.store(true, Ordering::Relaxed);
                    } else if let Some(msg) = err.fatal_infra() {
                        fatal_infra.record_msg(msg.to_string());
                    }
                    return (
                        WireMdbxR3aTrialOutcome {
                            amount: amount.clone(),
                            ok: false,
                            timed_out: false,
                            not_run: true,
                            evm_error: Some(ensure_non_empty_reason(
                                "balance_read_error",
                                err.into_message(),
                            )),
                            exec: None,
                        },
                        None,
                    );
                }
            },
        };

        if is_cancelled(cancel_flag) {
            return (
                WireMdbxR3aTrialOutcome {
                    amount: amount.clone(),
                    ok: false,
                    timed_out: false,
                    not_run: true,
                    evm_error: Some("cancelled".to_string()),
                    exec: None,
                },
                None,
            );
        }

        let intrinsic_gas = tx_intrinsic_gas(calldata.as_ref());
        let tx = TxEnv::builder()
            .tx_type(Some(0))
            .caller(owner)
            .to(executor)
            .gas_limit(gas_limit)
            .gas_price(gas_price)
            .gas_priority_fee(None)
            .value(value)
            .data(calldata.clone())
            .chain_id(Some(chain_id))
            .build_fill();

        evm.ctx.set_tx(tx);
        evm.ctx.chain.reset(cancel_flag);
        evm.ctx.error = Ok(());

        let run_res = CancelAwareMainnetHandler::default().run(evm);

        let was_cancelled = matches!(run_res, Err(R3aCancelError::Cancelled))
            || evm.ctx.chain.cancelled
            || is_cancelled(cancel_flag);
        if was_cancelled {
            reset_evm_for_reuse(evm);
            return (
                WireMdbxR3aTrialOutcome {
                    amount: amount.clone(),
                    ok: false,
                    timed_out: false,
                    not_run: true,
                    evm_error: Some("cancelled".to_string()),
                    exec: None,
                },
                None,
            );
        }

        match run_res {
            Ok(exec_result) => {
                // Fused gas measurement: exact post-refund `gas_used` and pre-refund inner gas
                // captured directly from the single EVM execution without any separate estimateGas call.
                let gas_used = exec_result.tx_gas_used();
                let pre_refund_inner = exec_result
                    .gas()
                    .total_gas_spent()
                    .saturating_sub(intrinsic_gas);
                let out = match &exec_result {
                    ExecutionResult::Success { output, .. } => {
                        let ret_bytes = output.data().clone();
                        let state = &evm.ctx.journaled_state.inner.state;
                        let eth_snapshot = pre_eth_pair.map(|(pre_owner_eth, pre_exec_eth)| {
                            let post_owner_eth = match state.get(&owner) {
                                Some(acc) if acc.is_selfdestructed() => U256::ZERO,
                                Some(acc) => acc.info.balance,
                                None => pre_owner_eth,
                            };
                            let post_exec_eth = match state.get(&executor) {
                                Some(acc) if acc.is_selfdestructed() => U256::ZERO,
                                Some(acc) => acc.info.balance,
                                None => pre_exec_eth,
                            };
                            WireEthBalanceSnapshot {
                                pre_owner_eth,
                                post_owner_eth,
                                pre_exec_eth,
                                post_exec_eth,
                            }
                        });
                        let post_res = if let Some(slot) = pre_balance_slot {
                            // Direct O(1) slot extraction from post-tx journal state (zero `finalize` / zero `db.commit`).
                            let bal = match state.get(&profit_token) {
                                Some(acc) if acc.is_selfdestructed() => U256::ZERO,
                                Some(acc) => acc
                                    .storage
                                    .get(&slot)
                                    .map(|sv| sv.present_value)
                                    .unwrap_or(pre_balance),
                                None => pre_balance,
                            };
                            Ok(bal)
                        } else if profit_token == Address::ZERO {
                            let bal = match state.get(&executor) {
                                Some(acc) if acc.is_selfdestructed() => U256::ZERO,
                                Some(acc) => acc.info.balance,
                                None => pre_balance,
                            };
                            Ok(bal)
                        } else {
                            // Non-standard / proxy / rebasing token: overlay `&state` directly over
                            // `read_db` (zero `CacheDB` / zero `EvmState` clone!) and invoke `balanceOf`.
                            let overlay_db = EvmStateOverlayDb {
                                base: &evm.ctx.journaled_state.database.0,
                                state,
                            };
                            read_profit_token_balance_ref(
                                &overlay_db,
                                chain_id,
                                block_env,
                                profile,
                                profit_token,
                                executor,
                                owner,
                                None,
                            )
                        };
                        match post_res {
                            Ok(post_balance) => {
                                let (gross_profit_negative, gross_profit_abs) =
                                    if post_balance >= pre_balance {
                                        (false, post_balance - pre_balance)
                                    } else {
                                        (true, pre_balance - post_balance)
                                    };
                                (
                                    WireMdbxR3aTrialOutcome {
                                        amount: amount.clone(),
                                        ok: true,
                                        timed_out: false,
                                        not_run: false,
                                        evm_error: None,
                                        exec: Some(WireR3aExecFields {
                                            status_ok: true,
                                            gas_used,
                                            pre_refund_inner_gas_used: Some(pre_refund_inner),
                                            pre_balance,
                                            post_balance,
                                            gross_profit_negative,
                                            gross_profit_abs,
                                            return_data: ret_bytes,
                                            error: None,
                                        }),
                                    },
                                    eth_snapshot,
                                )
                            }
                            Err(err) => {
                                if err.is_concurrent_mutation() {
                                    concurrent_mutation.store(true, Ordering::Relaxed);
                                } else if let Some(msg) = err.fatal_infra() {
                                    fatal_infra.record_msg(msg.to_string());
                                }
                                (
                                    WireMdbxR3aTrialOutcome {
                                        amount: amount.clone(),
                                        ok: false,
                                        timed_out: false,
                                        not_run: false,
                                        evm_error: Some(ensure_non_empty_reason(
                                            "balance_read_error",
                                            err.into_message(),
                                        )),
                                        exec: None,
                                    },
                                    None,
                                )
                            }
                        }
                    }
                    ExecutionResult::Revert { output, .. } => (
                        WireMdbxR3aTrialOutcome {
                            amount: amount.clone(),
                            ok: true,
                            timed_out: false,
                            not_run: false,
                            evm_error: None,
                            exec: Some(WireR3aExecFields {
                                status_ok: false,
                                gas_used,
                                pre_refund_inner_gas_used: Some(pre_refund_inner),
                                pre_balance,
                                post_balance: pre_balance,
                                gross_profit_negative: false,
                                gross_profit_abs: U256::ZERO,
                                return_data: output.clone(),
                                error: Some("revert".to_string()),
                            }),
                        },
                        None,
                    ),
                    ExecutionResult::Halt { reason, .. } => (
                        WireMdbxR3aTrialOutcome {
                            amount: amount.clone(),
                            ok: true,
                            timed_out: false,
                            not_run: false,
                            evm_error: None,
                            exec: Some(WireR3aExecFields {
                                status_ok: false,
                                gas_used,
                                pre_refund_inner_gas_used: Some(pre_refund_inner),
                                pre_balance,
                                post_balance: pre_balance,
                                gross_profit_negative: false,
                                gross_profit_abs: U256::ZERO,
                                return_data: Bytes::new(),
                                error: Some(format!("halt: {reason:?}")),
                            }),
                        },
                        None,
                    ),
                };
                reset_evm_for_reuse(evm);
                out
            }
            Err(R3aCancelError::Cancelled) => {
                reset_evm_for_reuse(evm);
                (
                    WireMdbxR3aTrialOutcome {
                        amount: amount.clone(),
                        ok: false,
                        timed_out: false,
                        not_run: true,
                        evm_error: Some("cancelled".to_string()),
                        exec: None,
                    },
                    None,
                )
            }
            Err(R3aCancelError::Evm(err)) => {
                reset_evm_for_reuse(evm);
                if matches!(err, EVMError::Database(StateDbError::ConcurrentMutation(_))) {
                    concurrent_mutation.store(true, Ordering::Relaxed);
                } else if let EVMError::Database(ref db_err) = err {
                    fatal_infra.record_state_db_err(db_err);
                }
                (
                    WireMdbxR3aTrialOutcome {
                        amount: amount.clone(),
                        ok: false,
                        timed_out: false,
                        not_run: false,
                        evm_error: Some(format_evm_err(&err)),
                        exec: None,
                    },
                    None,
                )
            }
        }
    }

    /// Execute one R3a sizing trial against any static-dispatch `DatabaseRef`, internally using
    /// the zero-Inspector `CancelAwareMainnetHandler` + `WrapDatabaseRef` path (`C11`).
    #[allow(clippy::too_many_arguments)]
    fn run_single_r3a_trial_on_db<DB: DatabaseRef<Error = StateDbError>>(
        read_db: DB,
        precomputed_pre_balance: Option<U256>,
        chain_id: u64,
        block_env: &BlockEnv,
        profile: MainnetProfile,
        deadline: Option<Instant>,
        concurrent_mutation: &AtomicBool,
        cancel_flag: Option<&AtomicBool>,
        fatal_infra: &FatalInfraTracker,
        amount: &WireR3aAmount,
        profit_token: Address,
        executor: Address,
        owner: Address,
        pre_balance_slot: Option<U256>,
        calldata: &Bytes,
        value: U256,
        gas_limit: u64,
        gas_price: u128,
    ) -> WireMdbxR3aTrialOutcome {
        Self::run_single_r3a_trial_on_db_with_eth(
            read_db,
            precomputed_pre_balance,
            chain_id,
            block_env,
            profile,
            deadline,
            concurrent_mutation,
            cancel_flag,
            fatal_infra,
            amount,
            profit_token,
            executor,
            owner,
            pre_balance_slot,
            calldata,
            value,
            gas_limit,
            gas_price,
            false,
        )
        .0
    }

    #[allow(clippy::too_many_arguments)]
    fn run_single_r3a_trial_on_db_with_eth<DB: DatabaseRef<Error = StateDbError>>(
        read_db: DB,
        precomputed_pre_balance: Option<U256>,
        chain_id: u64,
        block_env: &BlockEnv,
        profile: MainnetProfile,
        deadline: Option<Instant>,
        concurrent_mutation: &AtomicBool,
        cancel_flag: Option<&AtomicBool>,
        fatal_infra: &FatalInfraTracker,
        amount: &WireR3aAmount,
        profit_token: Address,
        executor: Address,
        owner: Address,
        pre_balance_slot: Option<U256>,
        calldata: &Bytes,
        value: U256,
        gas_limit: u64,
        gas_price: u128,
        capture_eth_balances: bool,
    ) -> (WireMdbxR3aTrialOutcome, Option<WireEthBalanceSnapshot>) {
        if is_cancelled(cancel_flag) {
            return (
                WireMdbxR3aTrialOutcome {
                    amount: amount.clone(),
                    ok: false,
                    timed_out: false,
                    not_run: true,
                    evm_error: Some("cancelled".to_string()),
                    exec: None,
                },
                None,
            );
        }
        let mut evm = build_r3a_reusable_evm(
            WrapDatabaseRef(read_db),
            chain_id,
            block_env,
            profile,
            cancel_flag,
        );
        Self::run_single_r3a_trial_on_reused_evm_with_eth(
            &mut evm,
            precomputed_pre_balance,
            chain_id,
            block_env,
            profile,
            deadline,
            concurrent_mutation,
            cancel_flag,
            fatal_infra,
            amount,
            profit_token,
            executor,
            owner,
            pre_balance_slot,
            calldata,
            value,
            gas_limit,
            gas_price,
            capture_eth_balances,
        )
    }

    /// Opens a reusable per-frame [`R3aFrameSession`] (`C11`) strictly on `shared_hot_pool()`
    /// (`MdbxThreadPolicy::StrictPoolOnly` safe!).
    ///
    /// Performs ONCE per frame:
    /// - `verify_tip_for_parent(parent_hash)`
    /// - `block_cache` resolution
    /// - `CodeBundleMap` snapshot + `Arc<L0Overlay>` construction
    /// - Optional `owner` base ETH balance read via a single short-lived `MdbxBatchTx`
    ///   (immediately dropped before returning so MDBX freelist reclamation is never pinned).
    #[allow(clippy::too_many_arguments)]
    pub fn open_r3a_frame_session(
        &self,
        chain_id: u64,
        parent_hash: B256,
        target_env: &WireTargetEnv,
        blob_base_fee: Option<u128>,
        required_code_bundle_ids: &[WireBundleId],
        state_overrides: &[WireMdbxAccountOverride],
        owner: Option<Address>,
    ) -> Result<R3aFrameSession> {
        run_on_hot_pool(|| {
            self.open_r3a_frame_session_inner(
                chain_id,
                parent_hash,
                target_env,
                blob_base_fee,
                required_code_bundle_ids,
                state_overrides,
                owner,
            )
        })
    }

    /// Convenience helper opening an [`R3aFrameSession`] directly from a [`WireMdbxR3aReq`].
    pub fn open_r3a_frame_session_from_req(
        &self,
        req: &WireMdbxR3aReq,
        owner: Option<Address>,
    ) -> Result<R3aFrameSession> {
        self.open_r3a_frame_session(
            req.chain_id,
            req.parent_hash,
            &req.target_env,
            req.blob_base_fee,
            &req.required_code_bundle_ids,
            &req.state_overrides,
            owner,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn open_r3a_frame_session_inner(
        &self,
        chain_id: u64,
        parent_hash: B256,
        target_env: &WireTargetEnv,
        blob_base_fee: Option<u128>,
        required_code_bundle_ids: &[WireBundleId],
        state_overrides: &[WireMdbxAccountOverride],
        owner: Option<Address>,
    ) -> Result<R3aFrameSession> {
        let (block_env, profile) = build_block_env_wire(target_env, blob_base_fee)?;
        let bundle_snapshot = self.snapshot_code_bundles();

        let mode = match self.state_db.verify_tip_for_parent(parent_hash) {
            Ok(m) => m,
            Err(e) if is_fatal_state_db_infra_err(&e) => {
                return Err(format_state_db_err(&e));
            }
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok(R3aFrameSession {
                    chain_id,
                    parent_hash,
                    block_env,
                    profile,
                    mode: None,
                    block_cache: None,
                    shared_l0: Arc::new(L0Overlay::new()),
                    bundle_snapshot,
                    owner_eth_balance_wei: None,
                    pre_balances: Mutex::new(FastHashMap::default()),
                    frame_read_snapshot: RwLock::new(Arc::new(FrameReadSnapshot::default())),
                    unavailable: Some(R3aSessionUnavailable {
                        stale_tip: stale_tip.unwrap_or(false),
                        state_masking_active: state_masking_active.unwrap_or(false),
                        fallback_reason: reason,
                        missing_code_bundle_ids: Vec::new(),
                    }),
                    accounting: BatchExecAccumulator::default(),
                    reuse_count: AtomicU64::new(0),
                });
            }
        };

        let block_cache = self
            .state_db
            .block_cache_for_verified_mode(parent_hash, &mode);
        let mut shared_l0 = L0Overlay::with_capacity(state_overrides.len());
        let mut missing_bundles = Vec::new();
        for req_id in required_code_bundle_ids {
            let norm = req_id.normalized_string();
            if !bundle_snapshot.contains_key(&norm) {
                missing_bundles.push(norm);
            }
        }
        apply_wire_overrides_to_l0(
            &mut shared_l0,
            state_overrides,
            &bundle_snapshot,
            &mut missing_bundles,
        )?;
        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Ok(R3aFrameSession {
                chain_id,
                parent_hash,
                block_env,
                profile,
                mode: Some(mode),
                block_cache,
                shared_l0: Arc::new(shared_l0),
                bundle_snapshot,
                owner_eth_balance_wei: None,
                pre_balances: Mutex::new(FastHashMap::default()),
                frame_read_snapshot: RwLock::new(Arc::new(FrameReadSnapshot::default())),
                unavailable: Some(R3aSessionUnavailable {
                    stale_tip: false,
                    state_masking_active: false,
                    fallback_reason: "missing_code_bundle".to_string(),
                    missing_code_bundle_ids: missing_bundles,
                }),
                accounting: BatchExecAccumulator::default(),
                reuse_count: AtomicU64::new(0),
            });
        }

        let open_acc = BatchExecAccumulator::default();
        let owner_eth_balance_wei = if let Some(owner_addr) = owner {
            let _cpu_guard = WorkerCpuGuard::enter(&open_acc);
            match open_batch_tx_accounted(&self.state_db, &mode, &open_acc) {
                Ok(batch_tx) => {
                    let empty_l0 = L0Overlay::new();
                    let view = self.state_db.view_with_verified_mode_tx_and_cache(
                        parent_hash,
                        mode.clone(),
                        &empty_l0,
                        batch_tx.as_ref(),
                        block_cache.clone(),
                    );
                    match DatabaseRef::basic_ref(&view, owner_addr) {
                        Ok(Some(info)) => Some(info.balance),
                        Ok(None) => Some(U256::ZERO),
                        Err(StateDbError::ConcurrentMutation(_)) => None,
                        Err(e) if is_fatal_state_db_infra_err(&e) => {
                            return Err(format_state_db_err(&e));
                        }
                        Err(_) => None,
                    }
                }
                Err(StateDbError::ConcurrentMutation(_)) => None,
                Err(e) if is_fatal_state_db_infra_err(&e) => {
                    return Err(format_state_db_err(&e));
                }
                Err(_) => None,
            }
        } else {
            None
        };

        Ok(R3aFrameSession {
            chain_id,
            parent_hash,
            block_env,
            profile,
            mode: Some(mode),
            block_cache,
            shared_l0: Arc::new(shared_l0),
            bundle_snapshot,
            owner_eth_balance_wei,
            pre_balances: Mutex::new(FastHashMap::default()),
            frame_read_snapshot: RwLock::new(Arc::new(FrameReadSnapshot::default())),
            unavailable: None,
            accounting: open_acc,
            reuse_count: AtomicU64::new(0),
        })
    }

    /// Executes R3a sizing (single-stage or two-stage) on an already-opened [`R3aFrameSession`]
    /// (`C11`), reusing the session's verified mode, `Arc<L0Overlay>`, `pre_balances`, and shared
    /// `Arc<FrameReadSnapshot>` across Coarse -> Fine -> Whale -> Settlement.
    pub fn run_r3a_sizing_on_session(
        &self,
        session: &R3aFrameSession,
        req: &WireMdbxR3aReq,
        cancel_flag: Option<&AtomicBool>,
    ) -> Result<WireMdbxR3aResp> {
        self.run_r3a_sizing_on_session_with_accounting(session, req, cancel_flag)
            .map(|(resp, _)| resp)
    }

    /// Executes R3a sizing on an existing [`R3aFrameSession`] and returns orthogonal thread CPU
    /// & MDBX `tx_open` accounting (`C12.1`).
    pub fn run_r3a_sizing_on_session_with_accounting(
        &self,
        session: &R3aFrameSession,
        req: &WireMdbxR3aReq,
        cancel_flag: Option<&AtomicBool>,
    ) -> Result<(WireMdbxR3aResp, BatchExecAccounting)> {
        let started = Instant::now();
        if is_cancelled(cancel_flag) {
            return Ok((
                WireMdbxR3aResp {
                    ok: false,
                    stale_tip: false,
                    state_masking_active: false,
                    cancelled: true,
                    fallback_reason: Some("cancelled".to_string()),
                    missing_code_bundle_ids: Vec::new(),
                    cycles: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                },
                BatchExecAccounting::default(),
            ));
        }
        if req.parent_hash != session.parent_hash || req.chain_id != session.chain_id {
            return Err(format!(
                "r3a session mismatch: req=(chain={}, parent={:#x}) vs session=(chain={}, parent={:#x})",
                req.chain_id, req.parent_hash, session.chain_id, session.parent_hash
            ));
        }
        if !session.is_ready() {
            return Ok((
                session.unavailable_r3a_resp(started),
                BatchExecAccounting::default(),
            ));
        }
        session.reuse_count.fetch_add(1, Ordering::Relaxed);
        let _hot_guard = HotInFlightGuard::enter();
        if let Some(ts_cfg) = req.two_stage.as_ref().filter(|cfg| cfg.enabled) {
            run_on_hot_pool(|| {
                self.execute_r3a_sizing_two_stage_on_session_inner(
                    session,
                    req,
                    ts_cfg,
                    cancel_flag,
                    started,
                )
            })
        } else {
            run_on_hot_pool(|| {
                self.execute_r3a_sizing_single_stage_on_session_inner_opt_eth(
                    session,
                    req,
                    cancel_flag,
                    started,
                    false,
                )
                .map(|(r, acc)| (r.r3a, acc))
            })
        }
    }

    /// Executes a final-tx verification (capturing pre/post `(owner, executor)` native ETH balances)
    /// on an already-opened [`R3aFrameSession`] (`C11`), safe for concurrent parallel `0x16`/`0x17`
    /// settlement verification on `shared_hot_pool()`.
    pub fn verify_final_tx_on_session(
        &self,
        session: &R3aFrameSession,
        req: &WireMdbxR3aReq,
        cancel_flag: Option<&AtomicBool>,
    ) -> Result<WireFinalTxVerifyResp> {
        let started = Instant::now();
        if is_cancelled(cancel_flag) {
            return Ok(WireFinalTxVerifyResp {
                r3a: WireMdbxR3aResp {
                    ok: false,
                    stale_tip: false,
                    state_masking_active: false,
                    cancelled: true,
                    fallback_reason: Some("cancelled".to_string()),
                    missing_code_bundle_ids: Vec::new(),
                    cycles: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                },
                eth_balances: None,
            });
        }
        if req.parent_hash != session.parent_hash || req.chain_id != session.chain_id {
            return Err(format!(
                "r3a session mismatch: req=(chain={}, parent={:#x}) vs session=(chain={}, parent={:#x})",
                req.chain_id, req.parent_hash, session.chain_id, session.parent_hash
            ));
        }
        if !session.is_ready() {
            return Ok(WireFinalTxVerifyResp {
                r3a: session.unavailable_r3a_resp(started),
                eth_balances: None,
            });
        }
        session.reuse_count.fetch_add(1, Ordering::Relaxed);
        let _hot_guard = HotInFlightGuard::enter();
        run_on_hot_pool(|| {
            self.execute_r3a_sizing_single_stage_on_session_inner_opt_eth(
                session,
                req,
                cancel_flag,
                started,
                true,
            )
            .map(|(r, _)| r)
        })
    }

    pub fn execute_r3a_sizing_core(&self, req: &WireMdbxR3aReq) -> Result<WireMdbxR3aResp> {
        self.execute_r3a_sizing_core_with_cancel(req, None)
    }

    /// Executes R3a sizing (single-stage or two-stage) strictly on `shared_hot_pool()` (`mev-hot-*`),
    /// using the zero-Inspector `CancelAwareMainnetHandler` + worker-local reused `R3aEvm` +
    /// persistent `WorkerFxCache` (`C11`) for `< 0.5 ms` cancellation and `0 wei` exact parity.
    pub fn execute_r3a_sizing_core_with_cancel(
        &self,
        req: &WireMdbxR3aReq,
        cancel_flag: Option<&AtomicBool>,
    ) -> Result<WireMdbxR3aResp> {
        self.execute_r3a_sizing_core_with_cancel_and_accounting(req, cancel_flag)
            .map(|(resp, _)| resp)
    }

    /// Executes R3a sizing with cancellation and returns orthogonal worker-thread CPU time & MDBX
    /// `tx_open` accounting alongside the response (`C12.1`).
    pub fn execute_r3a_sizing_core_with_cancel_and_accounting(
        &self,
        req: &WireMdbxR3aReq,
        cancel_flag: Option<&AtomicBool>,
    ) -> Result<(WireMdbxR3aResp, BatchExecAccounting)> {
        let started = Instant::now();
        if is_cancelled(cancel_flag) {
            return Ok((
                WireMdbxR3aResp {
                    ok: false,
                    stale_tip: false,
                    state_masking_active: false,
                    cancelled: true,
                    fallback_reason: Some("cancelled".to_string()),
                    missing_code_bundle_ids: Vec::new(),
                    cycles: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                },
                BatchExecAccounting::default(),
            ));
        }
        let _hot_guard = HotInFlightGuard::enter();
        run_on_hot_pool(|| {
            let session = self.open_r3a_frame_session_inner(
                req.chain_id,
                req.parent_hash,
                &req.target_env,
                req.blob_base_fee,
                &req.required_code_bundle_ids,
                &req.state_overrides,
                None,
            )?;
            if !session.is_ready() {
                return Ok((
                    session.unavailable_r3a_resp(started),
                    BatchExecAccounting::default(),
                ));
            }
            if let Some(ts_cfg) = req.two_stage.as_ref().filter(|cfg| cfg.enabled) {
                self.execute_r3a_sizing_two_stage_on_session_inner(
                    &session,
                    req,
                    ts_cfg,
                    cancel_flag,
                    started,
                )
            } else {
                self.execute_r3a_sizing_single_stage_on_session_inner_opt_eth(
                    &session,
                    req,
                    cancel_flag,
                    started,
                    false,
                )
                .map(|(r, acc)| (r.r3a, acc))
            }
        })
    }

    fn execute_r3a_sizing_single_stage_inner_opt_eth(
        &self,
        req: &WireMdbxR3aReq,
        cancel_flag: Option<&AtomicBool>,
        started: Instant,
        capture_eth_balances: bool,
    ) -> Result<WireFinalTxVerifyResp> {
        if is_cancelled(cancel_flag) {
            return Ok(WireFinalTxVerifyResp {
                r3a: WireMdbxR3aResp {
                    ok: false,
                    stale_tip: false,
                    state_masking_active: false,
                    cancelled: true,
                    fallback_reason: Some("cancelled".to_string()),
                    missing_code_bundle_ids: Vec::new(),
                    cycles: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                },
                eth_balances: None,
            });
        }
        let session = self.open_r3a_frame_session_inner(
            req.chain_id,
            req.parent_hash,
            &req.target_env,
            req.blob_base_fee,
            &req.required_code_bundle_ids,
            &req.state_overrides,
            None,
        )?;
        if !session.is_ready() {
            return Ok(WireFinalTxVerifyResp {
                r3a: session.unavailable_r3a_resp(started),
                eth_balances: None,
            });
        }
        self.execute_r3a_sizing_single_stage_on_session_inner_opt_eth(
            &session,
            req,
            cancel_flag,
            started,
            capture_eth_balances,
        )
        .map(|(r, _)| r)
    }

    fn execute_r3a_sizing_single_stage_on_session_inner_opt_eth(
        &self,
        session: &R3aFrameSession,
        req: &WireMdbxR3aReq,
        cancel_flag: Option<&AtomicBool>,
        started: Instant,
        capture_eth_balances: bool,
    ) -> Result<(WireFinalTxVerifyResp, BatchExecAccounting)> {
        let batch_acc = BatchExecAccumulator::default();
        if is_cancelled(cancel_flag) {
            return Ok((
                WireFinalTxVerifyResp {
                    r3a: WireMdbxR3aResp {
                        ok: false,
                        stale_tip: false,
                        state_masking_active: false,
                        cancelled: true,
                        fallback_reason: Some("cancelled".to_string()),
                        missing_code_bundle_ids: Vec::new(),
                        cycles: Vec::new(),
                        l2_mdbx_reads: 0,
                        exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    },
                    eth_balances: None,
                },
                BatchExecAccounting::default(),
            ));
        }
        let parent_hash = session.parent_hash;
        let block_env = &session.block_env;
        let profile = session.profile;
        let mode = session
            .mode
            .as_ref()
            .expect("ready session has verified mode");
        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms));
        let l2_before = self.state_db.metrics.load_l2_mdbx_reads();

        let shared_l0 = session.shared_l0.as_ref();
        let bundle_snapshot = session.bundle_snapshot.as_ref();
        let mut missing_bundles = Vec::new();

        struct PreparedTrial {
            cycle_idx: usize,
            trial_idx: usize,
            amount: WireR3aAmount,
            profit_token: Address,
            executor: Address,
            owner: Address,
            pre_balance_slot: Option<U256>,
            calldata: Bytes,
            value: U256,
            gas_limit: u64,
            gas_price: u128,
        }

        let mut cycle_l0s: Vec<Option<L0Overlay>> = Vec::with_capacity(req.cycles.len());
        let mut flat_trials: Vec<PreparedTrial> = Vec::new();
        let mut trial_counts = Vec::with_capacity(req.cycles.len());

        for (c_idx, cyc) in req.cycles.iter().enumerate() {
            let cyc_l0 = if cyc.state_overrides.is_empty() {
                None
            } else {
                let mut l0 = shared_l0.clone();
                apply_wire_overrides_to_l0(
                    &mut l0,
                    &cyc.state_overrides,
                    bundle_snapshot,
                    &mut missing_bundles,
                )?;
                Some(l0)
            };
            cycle_l0s.push(cyc_l0);

            let default_val = cyc.value;
            let default_gp = u128::from(cyc.gas_price.unwrap_or(block_env.basefee));

            let mut count = 0usize;
            match &cyc.body {
                WireMdbxR3aCycleBody::ExplicitCalls(calls) => {
                    for (t_idx, ec) in calls.iter().enumerate() {
                        flat_trials.push(PreparedTrial {
                            cycle_idx: c_idx,
                            trial_idx: t_idx,
                            amount: ec
                                .amount
                                .clone()
                                .unwrap_or_else(|| WireR3aAmount::U256(U256::from(t_idx as u64))),
                            profit_token: cyc.profit_token,
                            executor: cyc.executor,
                            owner: cyc.owner,
                            pre_balance_slot: cyc.pre_balance_slot,
                            calldata: ec.data.clone(),
                            value: ec.value.unwrap_or(default_val),
                            gas_limit: ec.gas_limit.unwrap_or(cyc.gas_limit),
                            gas_price: ec.gas_price.map(u128::from).unwrap_or(default_gp),
                        });
                        count += 1;
                    }
                }
                WireMdbxR3aCycleBody::InlineTemplate {
                    patch_offsets16,
                    patch_offsets32,
                    min_return_offsets32,
                    template_calldata,
                    amounts,
                } => {
                    let p16: Vec<usize> = patch_offsets16.iter().map(|&o| o as usize).collect();
                    let p32: Vec<usize> = patch_offsets32.iter().map(|&o| o as usize).collect();
                    let min32: Vec<usize> =
                        min_return_offsets32.iter().map(|&o| o as usize).collect();
                    for (t_idx, &amt) in amounts.iter().enumerate() {
                        let cd = patch_u128_u256_and_min_return(
                            template_calldata,
                            &p16,
                            &p32,
                            &min32,
                            amt,
                        )?;
                        flat_trials.push(PreparedTrial {
                            cycle_idx: c_idx,
                            trial_idx: t_idx,
                            amount: WireR3aAmount::U256(amt),
                            profit_token: cyc.profit_token,
                            executor: cyc.executor,
                            owner: cyc.owner,
                            pre_balance_slot: cyc.pre_balance_slot,
                            calldata: cd,
                            value: default_val,
                            gas_limit: cyc.gas_limit,
                            gas_price: default_gp,
                        });
                        count += 1;
                    }
                }
                WireMdbxR3aCycleBody::Empty => {}
            }
            trial_counts.push(count);
        }

        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Ok((
                WireFinalTxVerifyResp {
                    r3a: WireMdbxR3aResp {
                        ok: false,
                        stale_tip: false,
                        state_masking_active: false,
                        cancelled: false,
                        fallback_reason: Some("missing_code_bundle".to_string()),
                        missing_code_bundle_ids: missing_bundles,
                        cycles: Vec::new(),
                        l2_mdbx_reads: 0,
                        exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    },
                    eth_balances: None,
                },
                BatchExecAccounting::default(),
            ));
        }

        let finalize_acc = |acc: &BatchExecAccumulator| -> BatchExecAccounting {
            let snap = acc.snapshot();
            session.accounting.add_snapshot(snap);
            self.r3a_accounting.add_snapshot(snap);
            snap
        };

        let make_cancelled_resp = || {
            let l2_reads = self
                .state_db
                .metrics
                .load_l2_mdbx_reads()
                .saturating_sub(l2_before);
            let snap = finalize_acc(&batch_acc);
            (
                WireFinalTxVerifyResp {
                    r3a: WireMdbxR3aResp {
                        ok: false,
                        stale_tip: false,
                        state_masking_active: false,
                        cancelled: true,
                        fallback_reason: Some("cancelled".to_string()),
                        missing_code_bundle_ids: Vec::new(),
                        cycles: Vec::new(),
                        l2_mdbx_reads: l2_reads,
                        exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    },
                    eth_balances: None,
                },
                snap,
            )
        };

        if is_cancelled(cancel_flag) {
            return Ok(make_cancelled_resp());
        }

        let chain_id = session.chain_id;
        let state_db = Arc::clone(&self.state_db);
        let threads_used = req
            .max_threads
            .unwrap_or(self.max_threads)
            .clamp(1, self.max_threads);
        let concurrent_mutation = AtomicBool::new(false);
        let fatal_infra = FatalInfraTracker::new();
        let frame_snapshot = session.snapshot_reads();

        // Item #5 fused fast path: single-trial final-tx verification reuses `session`'s warm
        // `FrameReadSnapshot`, `shared_l0`, `block_cache`, and cached `pre_balances`!
        if capture_eth_balances && flat_trials.len() == 1 {
            let tr = &flat_trials[0];
            let (out, eth_balances) = {
                let _cpu_guard = WorkerCpuGuard::enter(&batch_acc);
                let batch_tx = match open_batch_tx_accounted(&state_db, mode, &batch_acc) {
                    Ok(opt) => opt,
                    Err(StateDbError::ConcurrentMutation(_)) => {
                        concurrent_mutation.store(true, Ordering::Relaxed);
                        None
                    }
                    Err(err) => {
                        fatal_infra.record_state_db_err(&err);
                        None
                    }
                };
                if let Some(fatal_err) = fatal_infra.take_error() {
                    return Err(fatal_err);
                }
                if concurrent_mutation.load(Ordering::Relaxed) {
                    drop(_cpu_guard);
                    let snap = finalize_acc(&batch_acc);
                    let l2_reads = self
                        .state_db
                        .metrics
                        .load_l2_mdbx_reads()
                        .saturating_sub(l2_before);
                    return Ok((
                        WireFinalTxVerifyResp {
                            r3a: WireMdbxR3aResp {
                                ok: false,
                                stale_tip: true,
                                state_masking_active: false,
                                cancelled: false,
                                fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                                missing_code_bundle_ids: Vec::new(),
                                cycles: Vec::new(),
                                l2_mdbx_reads: l2_reads,
                                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                            },
                            eth_balances: None,
                        },
                        snap,
                    ));
                }
                let cached_pre_bal = if cycle_l0s[tr.cycle_idx].is_none() {
                    session
                        .pre_balances
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .get(&(tr.profit_token, tr.executor, tr.owner, tr.pre_balance_slot))
                        .copied()
                } else {
                    None
                };
                let worker_db = R3aWorkerDb::new(
                    &state_db,
                    parent_hash,
                    mode.clone(),
                    shared_l0,
                    &cycle_l0s,
                    batch_tx.as_ref(),
                    session.block_cache.clone(),
                    Some(Arc::clone(&frame_snapshot)),
                );
                worker_db.set_active_cycle(tr.cycle_idx);
                let mut evm = build_r3a_reusable_evm(
                    WrapDatabaseRef(worker_db),
                    chain_id,
                    block_env,
                    profile,
                    cancel_flag,
                );
                let res_pair = Self::run_single_r3a_trial_on_reused_evm_with_eth(
                    &mut evm,
                    cached_pre_bal,
                    chain_id,
                    block_env,
                    profile,
                    deadline,
                    &concurrent_mutation,
                    cancel_flag,
                    &fatal_infra,
                    &tr.amount,
                    tr.profit_token,
                    tr.executor,
                    tr.owner,
                    tr.pre_balance_slot,
                    &tr.calldata,
                    tr.value,
                    tr.gas_limit,
                    tr.gas_price,
                    true,
                );
                let delta = evm.ctx.journaled_state.database.0.into_worker_cache();
                if !delta.is_empty() && !concurrent_mutation.load(Ordering::Relaxed) {
                    session.merge_worker_read_deltas(vec![delta]);
                }
                res_pair
            };
            let l2_reads = self
                .state_db
                .metrics
                .load_l2_mdbx_reads()
                .saturating_sub(l2_before);
            if is_cancelled(cancel_flag) || out.evm_error.as_deref() == Some("cancelled") {
                return Ok(make_cancelled_resp());
            }
            if let Some(fatal_err) = fatal_infra.take_error() {
                return Err(fatal_err);
            }
            let snap = finalize_acc(&batch_acc);
            if concurrent_mutation.load(Ordering::Relaxed) {
                return Ok((
                    WireFinalTxVerifyResp {
                        r3a: WireMdbxR3aResp {
                            ok: false,
                            stale_tip: true,
                            state_masking_active: false,
                            cancelled: false,
                            fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                            missing_code_bundle_ids: Vec::new(),
                            cycles: Vec::new(),
                            l2_mdbx_reads: l2_reads,
                            exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                        },
                        eth_balances: None,
                    },
                    snap,
                ));
            }
            let mut grouped: Vec<Vec<Option<WireMdbxR3aTrialOutcome>>> = trial_counts
                .iter()
                .map(|&n| vec![None; n])
                .collect();
            grouped[tr.cycle_idx][tr.trial_idx] = Some(out);
            let cycles: Vec<WireMdbxR3aCycleOutcome> = req
                .cycles
                .iter()
                .enumerate()
                .map(|(idx, cyc)| {
                    let trials: Vec<WireMdbxR3aTrialOutcome> = grouped[idx]
                        .drain(..)
                        .map(|opt| opt.expect("missing r3a trial slot"))
                        .collect();
                    let cyc_ok = trials.iter().all(|t| t.ok);
                    WireMdbxR3aCycleOutcome {
                        id: cyc.id.clone(),
                        ok: cyc_ok,
                        trials,
                        two_stage: None,
                    }
                })
                .collect();
            return Ok((
                WireFinalTxVerifyResp {
                    r3a: WireMdbxR3aResp {
                        ok: true,
                        stale_tip: false,
                        state_masking_active: false,
                        cancelled: false,
                        fallback_reason: None,
                        missing_code_bundle_ids: Vec::new(),
                        cycles,
                        l2_mdbx_reads: l2_reads,
                        exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    },
                    eth_balances,
                },
                snap,
            ));
        }

        let cycle_has_trials: Vec<bool> = trial_counts.iter().map(|&n| n > 0).collect();
        let precomputed_pre_balances = precompute_shared_pre_balances_for_session(
            &state_db,
            session,
            mode,
            &concurrent_mutation,
            cancel_flag,
            &req.cycles,
            &cycle_l0s,
            &cycle_has_trials,
            &batch_acc,
        )?;
        if is_cancelled(cancel_flag) {
            return Ok(make_cancelled_resp());
        }
        if concurrent_mutation.load(Ordering::Relaxed) {
            let l2_reads = self
                .state_db
                .metrics
                .load_l2_mdbx_reads()
                .saturating_sub(l2_before);
            let snap = finalize_acc(&batch_acc);
            return Ok((
                WireFinalTxVerifyResp {
                    r3a: WireMdbxR3aResp {
                        ok: false,
                        stale_tip: true,
                        state_masking_active: false,
                        cancelled: false,
                        fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                        missing_code_bundle_ids: Vec::new(),
                        cycles: Vec::new(),
                        l2_mdbx_reads: l2_reads,
                        exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    },
                    eth_balances: None,
                },
                snap,
            ));
        }

        let worker_deltas: Mutex<Vec<WorkerFxCache>> = Mutex::new(Vec::new());
        let flat_outcomes: Option<Vec<(usize, usize, WireMdbxR3aTrialOutcome)>> =
            if flat_trials.is_empty() {
                Some(Vec::new())
            } else {
                let workers = threads_used.clamp(1, flat_trials.len());
                let next_idx = AtomicUsize::new(0);
                let slots: Vec<Mutex<Option<(usize, usize, WireMdbxR3aTrialOutcome)>>> =
                    (0..flat_trials.len()).map(|_| Mutex::new(None)).collect();
                shared_hot_pool().install(|| {
                    rayon::scope(|s| {
                        for _ in 0..workers {
                            s.spawn(|_| {
                                let _cpu_guard = WorkerCpuGuard::enter(&batch_acc);
                                if is_cancelled(cancel_flag) {
                                    return;
                                }
                                let batch_tx_res =
                                    open_batch_tx_accounted(&state_db, mode, &batch_acc);
                                let mut evm_opt = match &batch_tx_res {
                                    Ok(opt) => {
                                        let worker_db = R3aWorkerDb::new(
                                            &state_db,
                                            parent_hash,
                                            mode.clone(),
                                            shared_l0,
                                            &cycle_l0s,
                                            opt.as_ref(),
                                            session.block_cache.clone(),
                                            Some(Arc::clone(&frame_snapshot)),
                                        );
                                        Some(build_r3a_reusable_evm(
                                            WrapDatabaseRef(worker_db),
                                            chain_id,
                                            block_env,
                                            profile,
                                            cancel_flag,
                                        ))
                                    }
                                    Err(_) => None,
                                };
                                loop {
                                    if is_cancelled(cancel_flag) {
                                        break;
                                    }
                                    let flat_idx = next_idx.fetch_add(1, Ordering::Relaxed);
                                    if flat_idx >= flat_trials.len() {
                                        break;
                                    }
                                    let tr = &flat_trials[flat_idx];
                                    let out = match evm_opt.as_mut() {
                                        Some(evm) => {
                                            evm.ctx
                                                .journaled_state
                                                .database
                                                .0
                                                .set_active_cycle(tr.cycle_idx);
                                            let pre_bal = if cycle_l0s[tr.cycle_idx].is_none() {
                                                precomputed_pre_balances
                                                    .get(&(
                                                        tr.profit_token,
                                                        tr.executor,
                                                        tr.owner,
                                                        tr.pre_balance_slot,
                                                    ))
                                                    .copied()
                                            } else {
                                                None
                                            };
                                            Self::run_single_r3a_trial_on_reused_evm_with_eth(
                                                evm,
                                                pre_bal,
                                                chain_id,
                                                block_env,
                                                profile,
                                                deadline,
                                                &concurrent_mutation,
                                                cancel_flag,
                                                &fatal_infra,
                                                &tr.amount,
                                                tr.profit_token,
                                                tr.executor,
                                                tr.owner,
                                                tr.pre_balance_slot,
                                                &tr.calldata,
                                                tr.value,
                                                tr.gas_limit,
                                                tr.gas_price,
                                                false,
                                            )
                                            .0
                                        }
                                        None => {
                                            let err = batch_tx_res
                                                .as_ref()
                                                .err()
                                                .expect("evm_opt is None only on batch_tx err");
                                            if matches!(err, StateDbError::ConcurrentMutation(_)) {
                                                concurrent_mutation
                                                    .store(true, Ordering::Relaxed);
                                            } else {
                                                fatal_infra.record_state_db_err(err);
                                            }
                                            WireMdbxR3aTrialOutcome {
                                                amount: tr.amount.clone(),
                                                ok: false,
                                                timed_out: false,
                                                not_run: true,
                                                evm_error: Some(format_state_db_err(err)),
                                                exec: None,
                                            }
                                        }
                                    };
                                    *slots[flat_idx].lock().unwrap_or_else(|e| e.into_inner()) =
                                        Some((tr.cycle_idx, tr.trial_idx, out));
                                }
                                if let Some(evm) = evm_opt {
                                    let delta =
                                        evm.ctx.journaled_state.database.0.into_worker_cache();
                                    if !delta.is_empty() {
                                        worker_deltas
                                            .lock()
                                            .unwrap_or_else(|e| e.into_inner())
                                            .push(delta);
                                    }
                                }
                            });
                        }
                    });
                });
                if is_cancelled(cancel_flag) {
                    None
                } else {
                    let mut out = Vec::with_capacity(flat_trials.len());
                    let mut complete = true;
                    for m in slots {
                        match m.into_inner().unwrap_or_else(|e| e.into_inner()) {
                            Some(v) => out.push(v),
                            None => {
                                complete = false;
                                break;
                            }
                        }
                    }
                    complete.then_some(out)
                }
            };
        if !concurrent_mutation.load(Ordering::Relaxed) {
            let deltas = worker_deltas
                .into_inner()
                .unwrap_or_else(|e| e.into_inner());
            session.merge_worker_read_deltas(deltas);
        }
        let Some(flat_outcomes) = flat_outcomes else {
            return Ok(make_cancelled_resp());
        };

        let l2_reads = self
            .state_db
            .metrics
            .load_l2_mdbx_reads()
            .saturating_sub(l2_before);
        if is_cancelled(cancel_flag) {
            return Ok(make_cancelled_resp());
        }
        if let Some(fatal_err) = fatal_infra.take_error() {
            return Err(fatal_err);
        }
        let acc_snap = finalize_acc(&batch_acc);
        if concurrent_mutation.load(Ordering::Relaxed) {
            return Ok((
                WireFinalTxVerifyResp {
                    r3a: WireMdbxR3aResp {
                        ok: false,
                        stale_tip: true,
                        state_masking_active: false,
                        cancelled: false,
                        fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                        missing_code_bundle_ids: Vec::new(),
                        cycles: Vec::new(),
                        l2_mdbx_reads: l2_reads,
                        exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    },
                    eth_balances: None,
                },
                acc_snap,
            ));
        }

        let mut grouped: Vec<Vec<Option<WireMdbxR3aTrialOutcome>>> = trial_counts
            .iter()
            .map(|&n| vec![None; n])
            .collect();
        for (c_idx, t_idx, out) in flat_outcomes {
            grouped[c_idx][t_idx] = Some(out);
        }
        let cycles: Vec<WireMdbxR3aCycleOutcome> = req
            .cycles
            .iter()
            .enumerate()
            .map(|(idx, cyc)| {
                let trials: Vec<WireMdbxR3aTrialOutcome> = grouped[idx]
                    .drain(..)
                    .map(|opt| opt.expect("missing r3a trial slot"))
                    .collect();
                let cyc_ok = trials.iter().all(|t| t.ok);
                WireMdbxR3aCycleOutcome {
                    id: cyc.id.clone(),
                    ok: cyc_ok,
                    trials,
                    two_stage: None,
                }
            })
            .collect();

        Ok((
            WireFinalTxVerifyResp {
                r3a: WireMdbxR3aResp {
                    ok: true,
                    stale_tip: false,
                    state_masking_active: false,
                    cancelled: false,
                    fallback_reason: None,
                    missing_code_bundle_ids: Vec::new(),
                    cycles,
                    l2_mdbx_reads: l2_reads,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                },
                eth_balances: None,
            },
            acc_snap,
        ))
    }

    /// Per-Cycle Two-Stage R3a Sizing (`C11` zero-Inspector reused-Evm + persistent `WorkerFxCache`
    /// + merged `Arc<FrameReadSnapshot>` across Coarse -> Fine -> Whale -> Settlement!).
    fn execute_r3a_sizing_two_stage_on_session_inner(
        &self,
        session: &R3aFrameSession,
        req: &WireMdbxR3aReq,
        ts_cfg: &WireMdbxR3aTwoStageConfig,
        cancel_flag: Option<&AtomicBool>,
        started: Instant,
    ) -> Result<(WireMdbxR3aResp, BatchExecAccounting)> {
        let batch_acc = BatchExecAccumulator::default();
        if is_cancelled(cancel_flag) {
            return Ok((
                WireMdbxR3aResp {
                    ok: false,
                    stale_tip: false,
                    state_masking_active: false,
                    cancelled: true,
                    fallback_reason: Some("cancelled".to_string()),
                    missing_code_bundle_ids: Vec::new(),
                    cycles: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                },
                BatchExecAccounting::default(),
            ));
        }
        let parent_hash = session.parent_hash;
        let block_env = &session.block_env;
        let profile = session.profile;
        let mode = session
            .mode
            .as_ref()
            .expect("ready session has verified mode");
        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms));
        let l2_before = self.state_db.metrics.load_l2_mdbx_reads();

        let shared_l0 = session.shared_l0.as_ref();
        let bundle_snapshot = session.bundle_snapshot.as_ref();
        let mut missing_bundles = Vec::new();

        enum PreparedCycleBody {
            Empty,
            Explicit(Vec<(WireR3aAmount, Bytes, U256, u64, u128)>),
            Template {
                p16: Vec<usize>,
                p32: Vec<usize>,
                min32: Vec<usize>,
                template: Vec<u8>,
                amounts: Vec<U256>,
                default_val: U256,
                default_gl: u64,
                default_gp: u128,
            },
        }

        impl PreparedCycleBody {
            fn coarse_len(&self) -> usize {
                match self {
                    Self::Empty => 0,
                    Self::Explicit(calls) => calls.len(),
                    Self::Template { amounts, .. } => amounts.len(),
                }
            }

            fn amount_at(&self, t_idx: usize) -> WireR3aAmount {
                match self {
                    Self::Empty => WireR3aAmount::U256(U256::ZERO),
                    Self::Explicit(calls) => calls[t_idx].0.clone(),
                    Self::Template { amounts, .. } => WireR3aAmount::U256(amounts[t_idx]),
                }
            }

            fn trial_spec(&self, t_idx: usize) -> Result<(WireR3aAmount, Bytes, U256, u64, u128)> {
                match self {
                    Self::Empty => Err(err_msg("empty cycle body")),
                    Self::Explicit(calls) => Ok(calls[t_idx].clone()),
                    Self::Template {
                        p16,
                        p32,
                        min32,
                        template,
                        amounts,
                        default_val,
                        default_gl,
                        default_gp,
                    } => {
                        let amt = amounts[t_idx];
                        let cd = patch_u128_u256_and_min_return(template, p16, p32, min32, amt)?;
                        Ok((
                            WireR3aAmount::U256(amt),
                            cd,
                            *default_val,
                            *default_gl,
                            *default_gp,
                        ))
                    }
                }
            }
        }

        struct PreparedCycleMeta {
            body: PreparedCycleBody,
        }

        let mut cycle_l0s: Vec<Option<L0Overlay>> = Vec::with_capacity(req.cycles.len());
        let mut prepared_cycles: Vec<PreparedCycleMeta> = Vec::with_capacity(req.cycles.len());

        for cyc in &req.cycles {
            let cyc_l0 = if cyc.state_overrides.is_empty() {
                None
            } else {
                let mut l0 = shared_l0.clone();
                apply_wire_overrides_to_l0(
                    &mut l0,
                    &cyc.state_overrides,
                    bundle_snapshot,
                    &mut missing_bundles,
                )?;
                Some(l0)
            };
            cycle_l0s.push(cyc_l0);

            let default_val = cyc.value;
            let default_gp = u128::from(cyc.gas_price.unwrap_or(block_env.basefee));
            let body = match &cyc.body {
                WireMdbxR3aCycleBody::Empty => PreparedCycleBody::Empty,
                WireMdbxR3aCycleBody::ExplicitCalls(calls) => {
                    let mut specs = Vec::with_capacity(calls.len());
                    for (t_idx, ec) in calls.iter().enumerate() {
                        specs.push((
                            ec.amount
                                .clone()
                                .unwrap_or_else(|| WireR3aAmount::U256(U256::from(t_idx as u64))),
                            ec.data.clone(),
                            ec.value.unwrap_or(default_val),
                            ec.gas_limit.unwrap_or(cyc.gas_limit),
                            ec.gas_price.map(u128::from).unwrap_or(default_gp),
                        ));
                    }
                    PreparedCycleBody::Explicit(specs)
                }
                WireMdbxR3aCycleBody::InlineTemplate {
                    patch_offsets16,
                    patch_offsets32,
                    min_return_offsets32,
                    template_calldata,
                    amounts,
                } => {
                    let p16: Vec<usize> = patch_offsets16.iter().map(|&o| o as usize).collect();
                    let p32: Vec<usize> = patch_offsets32.iter().map(|&o| o as usize).collect();
                    let min32: Vec<usize> =
                        min_return_offsets32.iter().map(|&o| o as usize).collect();
                    for &off in &p16 {
                        if off + 16 > template_calldata.len() {
                            return Err(err_msg(format!(
                                "patch_offsets16 OOB: {off}+16 > {}",
                                template_calldata.len()
                            )));
                        }
                    }
                    for &off in &p32 {
                        if off + 32 > template_calldata.len() {
                            return Err(err_msg(format!(
                                "patch_offsets32 OOB: {off}+32 > {}",
                                template_calldata.len()
                            )));
                        }
                    }
                    for &off in &min32 {
                        if off + 32 > template_calldata.len() {
                            return Err(err_msg(format!(
                                "min_return_offsets32 OOB: {off}+32 > {}",
                                template_calldata.len()
                            )));
                        }
                    }
                    if !p16.is_empty() {
                        for &amt in amounts {
                            if amt > U256::from(u128::MAX) {
                                return Err(err_msg(format!(
                                    "r3a patch_offsets16 amount overflow: {amt:#x} exceeds u128::MAX"
                                )));
                            }
                        }
                    }
                    PreparedCycleBody::Template {
                        p16,
                        p32,
                        min32,
                        template: template_calldata.clone(),
                        amounts: amounts.clone(),
                        default_val,
                        default_gl: cyc.gas_limit,
                        default_gp,
                    }
                }
            };
            prepared_cycles.push(PreparedCycleMeta { body });
        }

        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Ok((
                WireMdbxR3aResp {
                    ok: false,
                    stale_tip: false,
                    state_masking_active: false,
                    cancelled: false,
                    fallback_reason: Some("missing_code_bundle".to_string()),
                    missing_code_bundle_ids: missing_bundles,
                    cycles: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                },
                BatchExecAccounting::default(),
            ));
        }

        let chain_id = session.chain_id;
        let state_db = Arc::clone(&self.state_db);
        let threads_used = req
            .max_threads
            .unwrap_or(self.hot_threads)
            .clamp(1, self.hot_threads);
        let concurrent_mutation = AtomicBool::new(false);
        let fatal_infra = FatalInfraTracker::new();

        let finalize_acc = |acc: &BatchExecAccumulator| -> BatchExecAccounting {
            let snap = acc.snapshot();
            session.accounting.add_snapshot(snap);
            self.r3a_accounting.add_snapshot(snap);
            snap
        };

        let make_concurrent_abort = || {
            let l2_reads = self
                .state_db
                .metrics
                .load_l2_mdbx_reads()
                .saturating_sub(l2_before);
            let snap = finalize_acc(&batch_acc);
            (
                WireMdbxR3aResp {
                    ok: false,
                    stale_tip: true,
                    state_masking_active: false,
                    cancelled: false,
                    fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                    missing_code_bundle_ids: Vec::new(),
                    cycles: Vec::new(),
                    l2_mdbx_reads: l2_reads,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                },
                snap,
            )
        };

        let make_cancelled_abort = || {
            let l2_reads = self
                .state_db
                .metrics
                .load_l2_mdbx_reads()
                .saturating_sub(l2_before);
            let snap = finalize_acc(&batch_acc);
            (
                WireMdbxR3aResp {
                    ok: false,
                    stale_tip: false,
                    state_masking_active: false,
                    cancelled: true,
                    fallback_reason: Some("cancelled".to_string()),
                    missing_code_bundle_ids: Vec::new(),
                    cycles: Vec::new(),
                    l2_mdbx_reads: l2_reads,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                },
                snap,
            )
        };

        if is_cancelled(cancel_flag) {
            return Ok(make_cancelled_abort());
        }

        let cycle_has_trials: Vec<bool> = prepared_cycles
            .iter()
            .map(|m| m.body.coarse_len() >= 1)
            .collect();
        let precomputed_pre_balances = precompute_shared_pre_balances_for_session(
            &state_db,
            session,
            mode,
            &concurrent_mutation,
            cancel_flag,
            &req.cycles,
            &cycle_l0s,
            &cycle_has_trials,
            &batch_acc,
        )?;
        if is_cancelled(cancel_flag) {
            return Ok(make_cancelled_abort());
        }
        if concurrent_mutation.load(Ordering::Relaxed) {
            return Ok(make_concurrent_abort());
        }

        struct FineBracketPlan {
            cur_lo: U256,
            cur_hi: U256,
            cur_best: U256,
            evaluated: HashSet<U256>,
            positives: Vec<(U256, U256)>,
            vertex_and_peak: Option<(U256, U256)>,
        }

        struct PerCycleCoarseResult {
            ok: bool,
            trials: Vec<WireMdbxR3aTrialOutcome>,
            pruned_stage: Option<WireMdbxR3aPrunedStage>,
            best: Option<WireMdbxR3aBestSummary>,
            fine_probes: Vec<U256>,
            x_vertex: Option<U256>,
            ev_rank: Option<(SignedU256, U256)>,
            non_weth_fine_eligible: bool,
            fine_plan: Option<FineBracketPlan>,
        }

        let weth_address = ts_cfg.weth_address;
        let min_net_profit_wei = ts_cfg.min_net_profit_wei.unwrap_or(U256::ZERO);
        let basefee = U256::from(block_env.basefee);
        let default_run_full_coarse_grid = req.cycles.len() <= 2;
        let fine_top_k = ts_cfg
            .fine_top_k
            .map(usize::from)
            .unwrap_or(R3A_TWO_STAGE_DEFAULT_FINE_TOP_K);
        let fine_count = ts_cfg
            .fine_count
            .map(usize::from)
            .unwrap_or(R3A_TWO_STAGE_DEFAULT_FINE_COUNT)
            .min(R3A_TWO_STAGE_MAX_FINE_COUNT);
        let need_fine_plan = fine_count > 0;

        // -------------------------------------------------------------------
        // Single Per-Cycle Parallel Pass (`C11`):
        // Each worker holds ONE short-lived `MdbxBatchTx`, ONE reusable zero-Inspector `R3aEvm`
        // (`WrapDatabaseRef`), and ONE persistent `WorkerFxCache` across ALL seats it steals!
        // At pass completion, worker caches merge into `session.frame_read_snapshot` so Fine,
        // Whale, and Settlement reuse 100% of warmed accounts/slots/bytecodes lock-free!
        // -------------------------------------------------------------------
        let coarse_snapshot = session.snapshot_reads();
        let coarse_deltas: Mutex<Vec<WorkerFxCache>> = Mutex::new(Vec::new());
        let results_opt: Option<Vec<PerCycleCoarseResult>> = if prepared_cycles.is_empty() {
            Some(Vec::new())
        } else {
            let workers = threads_used.clamp(1, prepared_cycles.len());
            let next_idx = AtomicUsize::new(0);
            let slots: Vec<Mutex<Option<PerCycleCoarseResult>>> = (0..prepared_cycles.len())
                .map(|_| Mutex::new(None))
                .collect();
            shared_hot_pool().install(|| {
                rayon::scope(|s| {
                    for _ in 0..workers {
                        s.spawn(|_| {
                            let _cpu_guard = WorkerCpuGuard::enter(&batch_acc);
                            if is_cancelled(cancel_flag) {
                                return;
                            }
                            let batch_tx_res =
                                open_batch_tx_accounted(&state_db, mode, &batch_acc);
                            let mut evm_opt = match &batch_tx_res {
                                Ok(opt) => {
                                    let worker_db = R3aWorkerDb::new(
                                        &state_db,
                                        parent_hash,
                                        mode.clone(),
                                        shared_l0,
                                        &cycle_l0s,
                                        opt.as_ref(),
                                        session.block_cache.clone(),
                                        Some(Arc::clone(&coarse_snapshot)),
                                    );
                                    Some(build_r3a_reusable_evm(
                                        WrapDatabaseRef(worker_db),
                                        chain_id,
                                        block_env,
                                        profile,
                                        cancel_flag,
                                    ))
                                }
                                Err(_) => None,
                            };

                            loop {
                                if is_cancelled(cancel_flag) {
                                    break;
                                }
                                let c_idx = next_idx.fetch_add(1, Ordering::Relaxed);
                                if c_idx >= prepared_cycles.len() {
                                    break;
                                }
                                #[cfg(test)]
                                if c_idx == 0 {
                                    let name =
                                        std::thread::current().name().unwrap_or("").to_string();
                                    let cell = LAST_R3A_WORKER_THREAD
                                        .get_or_init(|| Mutex::new(String::new()));
                                    *cell.lock().unwrap_or_else(|e| e.into_inner()) = name;
                                }
                                let meta = &prepared_cycles[c_idx];
                                let cyc = &req.cycles[c_idx];
                                let k = meta.body.coarse_len();
                                if k == 0 || is_cancelled(cancel_flag) || fatal_infra.is_triggered()
                                {
                                    *slots[c_idx].lock().unwrap_or_else(|e| e.into_inner()) =
                                        Some(PerCycleCoarseResult {
                                            ok: k == 0
                                                && !is_cancelled(cancel_flag)
                                                && !fatal_infra.is_triggered(),
                                            trials: Vec::new(),
                                            pruned_stage: None,
                                            best: None,
                                            fine_probes: Vec::new(),
                                            x_vertex: None,
                                            ev_rank: None,
                                            non_weth_fine_eligible: false,
                                            fine_plan: None,
                                        });
                                    continue;
                                }
                                let Some(evm) = evm_opt.as_mut() else {
                                    let err = batch_tx_res
                                        .as_ref()
                                        .err()
                                        .expect("evm_opt is None only on batch_tx err");
                                    if matches!(err, StateDbError::ConcurrentMutation(_)) {
                                        concurrent_mutation.store(true, Ordering::Relaxed);
                                    } else {
                                        fatal_infra.record_state_db_err(err);
                                    }
                                    let mut trials = Vec::with_capacity(k);
                                    for t_idx in 0..k {
                                        trials.push(WireMdbxR3aTrialOutcome {
                                            amount: meta.body.amount_at(t_idx),
                                            ok: false,
                                            timed_out: false,
                                            not_run: true,
                                            evm_error: Some(format_state_db_err(err)),
                                            exec: None,
                                        });
                                    }
                                    *slots[c_idx].lock().unwrap_or_else(|e| e.into_inner()) =
                                        Some(PerCycleCoarseResult {
                                            ok: false,
                                            trials,
                                            pruned_stage: None,
                                            best: None,
                                            fine_probes: Vec::new(),
                                            x_vertex: None,
                                            ev_rank: None,
                                            non_weth_fine_eligible: false,
                                            fine_plan: None,
                                        });
                                    continue;
                                };

                                evm.ctx
                                    .journaled_state
                                    .database
                                    .0
                                    .set_active_cycle(c_idx);

                                let mut pre_bal = if cycle_l0s[c_idx].is_none() {
                                    precomputed_pre_balances
                                        .get(&(
                                            cyc.profit_token,
                                            cyc.executor,
                                            cyc.owner,
                                            cyc.pre_balance_slot,
                                        ))
                                        .copied()
                                } else {
                                    None
                                };

                                let mut exec_slot = |t_idx: usize,
                                                     pre_bal_slot: &mut Option<U256>|
                                 -> WireMdbxR3aTrialOutcome {
                                    let (amt, cd, val, gl, gp) = match meta.body.trial_spec(t_idx) {
                                        Ok(spec) => spec,
                                        Err(e) => {
                                            return WireMdbxR3aTrialOutcome {
                                                amount: meta.body.amount_at(t_idx),
                                                ok: false,
                                                timed_out: false,
                                                not_run: true,
                                                evm_error: Some(ensure_non_empty_reason(
                                                    "trial_spec_error",
                                                    e.to_string(),
                                                )),
                                                exec: None,
                                            };
                                        }
                                    };
                                    let out = Self::run_single_r3a_trial_on_reused_evm_with_eth(
                                        evm,
                                        *pre_bal_slot,
                                        chain_id,
                                        block_env,
                                        profile,
                                        deadline,
                                        &concurrent_mutation,
                                        cancel_flag,
                                        &fatal_infra,
                                        &amt,
                                        cyc.profit_token,
                                        cyc.executor,
                                        cyc.owner,
                                        cyc.pre_balance_slot,
                                        &cd,
                                        val,
                                        gl,
                                        gp,
                                        false,
                                    )
                                    .0;
                                    if pre_bal_slot.is_none() {
                                        if let Some(ref ex) = out.exec {
                                            *pre_bal_slot = Some(ex.pre_balance);
                                        }
                                    }
                                    out
                                };

                                let mut coarse_slots: Vec<Option<WireMdbxR3aTrialOutcome>> =
                                    vec![None; k];
                                let mut cyc_ok = true;
                                let mut pruned_stage: Option<WireMdbxR3aPrunedStage> = None;
                                let mut survived_step_a = false;
                                let mut saw_nonpos = false;
                                let mut highest_known_pos = 0usize;

                                // Step A (all 5 adaptive probe steps contiguously on worker-local reused EVM):
                                let mut probe_step_a = |idx: usize,
                                                        slots_arr: &mut [Option<
                                                            WireMdbxR3aTrialOutcome,
                                                        >],
                                                        ok_flag: &mut bool,
                                                        survived: &mut bool,
                                                        saw_np: &mut bool,
                                                        max_pos: &mut usize|
                                 -> bool {
                                    let out = exec_slot(idx, &mut pre_bal);
                                    let class = classify_r3a_trial(&out);
                                    slots_arr[idx] = Some(out);
                                    match class {
                                        R3aTrialClass::InfraOrHaltError => {
                                            *ok_flag = false;
                                            true
                                        }
                                        R3aTrialClass::Positive(_) => {
                                            *survived = true;
                                            if idx > *max_pos {
                                                *max_pos = idx;
                                            }
                                            true
                                        }
                                        R3aTrialClass::NonPositive => {
                                            *saw_np = true;
                                            false
                                        }
                                        R3aTrialClass::AuthenticRevert => false,
                                    }
                                };

                                let mut step_a_done = probe_step_a(
                                    0,
                                    &mut coarse_slots,
                                    &mut cyc_ok,
                                    &mut survived_step_a,
                                    &mut saw_nonpos,
                                    &mut highest_known_pos,
                                );
                                if !step_a_done {
                                    if k >= 2 {
                                        let mid_idx = k / 2;
                                        step_a_done = probe_step_a(
                                            mid_idx,
                                            &mut coarse_slots,
                                            &mut cyc_ok,
                                            &mut survived_step_a,
                                            &mut saw_nonpos,
                                            &mut highest_known_pos,
                                        );
                                        if !step_a_done {
                                            let last_idx = k - 1;
                                            if k >= 3 && last_idx != mid_idx {
                                                step_a_done = probe_step_a(
                                                    last_idx,
                                                    &mut coarse_slots,
                                                    &mut cyc_ok,
                                                    &mut survived_step_a,
                                                    &mut saw_nonpos,
                                                    &mut highest_known_pos,
                                                );
                                                if !step_a_done {
                                                    if saw_nonpos
                                                        && k >= 4
                                                        && coarse_slots[1].is_none()
                                                    {
                                                        step_a_done = probe_step_a(
                                                            1,
                                                            &mut coarse_slots,
                                                            &mut cyc_ok,
                                                            &mut survived_step_a,
                                                            &mut saw_nonpos,
                                                            &mut highest_known_pos,
                                                        );
                                                        if !step_a_done {
                                                            if k >= 5 && coarse_slots[2].is_none() {
                                                                step_a_done = probe_step_a(
                                                                    2,
                                                                    &mut coarse_slots,
                                                                    &mut cyc_ok,
                                                                    &mut survived_step_a,
                                                                    &mut saw_nonpos,
                                                                    &mut highest_known_pos,
                                                                );
                                                                if !step_a_done {
                                                                    pruned_stage = Some(
                                                                        WireMdbxR3aPrunedStage::StageA,
                                                                    );
                                                                }
                                                            } else {
                                                                pruned_stage = Some(
                                                                    WireMdbxR3aPrunedStage::StageA,
                                                                );
                                                            }
                                                        }
                                                    } else {
                                                        pruned_stage =
                                                            Some(WireMdbxR3aPrunedStage::StageA);
                                                    }
                                                }
                                            } else {
                                                pruned_stage = Some(WireMdbxR3aPrunedStage::StageA);
                                            }
                                        }
                                    } else {
                                        pruned_stage = Some(WireMdbxR3aPrunedStage::StageA);
                                    }
                                }

                                // Step B-1: Coarse grid scan immediately on same worker & warm `WorkerFxCache`!
                                let cyc_run_full_coarse_grid = cyc
                                    .run_full_coarse_grid
                                    .unwrap_or(default_run_full_coarse_grid);
                                if survived_step_a
                                    && cyc_ok
                                    && k > 1
                                    && !is_cancelled(cancel_flag)
                                    && !fatal_infra.is_triggered()
                                {
                                    let mut seen_positive = false;
                                    for t_idx in 0..k {
                                        if is_cancelled(cancel_flag) || fatal_infra.is_triggered() {
                                            break;
                                        }
                                        if let Some(ref existing) = coarse_slots[t_idx] {
                                            if matches!(
                                                classify_r3a_trial(existing),
                                                R3aTrialClass::Positive(_)
                                            ) {
                                                seen_positive = true;
                                            }
                                            continue;
                                        }
                                        let out = exec_slot(t_idx, &mut pre_bal);
                                        let class = classify_r3a_trial(&out);
                                        coarse_slots[t_idx] = Some(out);
                                        match class {
                                            R3aTrialClass::InfraOrHaltError => {
                                                cyc_ok = false;
                                                if !cyc_run_full_coarse_grid
                                                    || is_cancelled(cancel_flag)
                                                    || fatal_infra.is_triggered()
                                                {
                                                    break;
                                                }
                                            }
                                            R3aTrialClass::AuthenticRevert
                                            | R3aTrialClass::NonPositive => {
                                                if !cyc_run_full_coarse_grid
                                                    && seen_positive
                                                    && t_idx > highest_known_pos
                                                {
                                                    break;
                                                }
                                            }
                                            R3aTrialClass::Positive(_) => {
                                                seen_positive = true;
                                            }
                                        }
                                    }
                                }

                                // Materialize coarse trials & compute best coarse trial.
                                let hit_timeout = coarse_slots
                                    .iter()
                                    .any(|slot| slot.as_ref().is_some_and(|t| t.timed_out));
                                let mut trials = Vec::with_capacity(k);
                                let mut best_coarse_idx: Option<usize> = None;
                                let mut best: Option<WireMdbxR3aBestSummary> = None;
                                for (t_idx, slot) in coarse_slots.into_iter().enumerate() {
                                    let out = match slot {
                                        Some(t) => t,
                                        None => {
                                            let amt = meta.body.amount_at(t_idx);
                                            if hit_timeout {
                                                make_timed_out_not_run_trial(amt)
                                            } else {
                                                make_not_run_trial(amt)
                                            }
                                        }
                                    };
                                    if let R3aTrialClass::Positive(g) = classify_r3a_trial(&out) {
                                        let is_better = match &best {
                                            Some(prev) => g > prev.best_gross_abs,
                                            None => true,
                                        };
                                        if is_better {
                                            let ex =
                                                out.exec.as_ref().expect("positive trial has exec");
                                            let best_amt = match &out.amount {
                                                WireR3aAmount::U256(a) => *a,
                                                WireR3aAmount::Text(_) => U256::ZERO,
                                            };
                                            best_coarse_idx = Some(t_idx);
                                            best = Some(WireMdbxR3aBestSummary {
                                                best_amount: best_amt,
                                                best_gross_negative: false,
                                                best_gross_abs: g,
                                                best_gas_used: ex.gas_used,
                                                best_pre_balance: ex.pre_balance,
                                                best_post_balance: ex.post_balance,
                                            });
                                        }
                                    }
                                    trials.push(out);
                                }

                                // Step B-2: Concave-envelope EV gate & (only if `fine_count > 0`) Parabolic peak estimation!
                                let mut ev_rank: Option<(SignedU256, U256)> = None;
                                let mut non_weth_fine_eligible = false;
                                let mut fine_plan: Option<FineBracketPlan> = None;

                                let build_local_fine_plan = |best_idx: usize,
                                                             best_sum: &WireMdbxR3aBestSummary,
                                                             trs: &[WireMdbxR3aTrialOutcome]|
                                 -> Option<FineBracketPlan> {
                                    let PreparedCycleBody::Template { ref p16, .. } = meta.body
                                    else {
                                        return None;
                                    };
                                    let cur_best = best_sum.best_amount;
                                    if cur_best.is_zero() || k == 0 {
                                        return None;
                                    }
                                    let cur_lo = if best_idx > 0 {
                                        match trs[best_idx - 1].amount {
                                            WireR3aAmount::U256(a) => a,
                                            WireR3aAmount::Text(_) => cur_best / U256::from(3u64),
                                        }
                                    } else {
                                        cur_best / U256::from(3u64)
                                    };
                                    let mut cur_hi = if best_idx + 1 < k {
                                        match trs[best_idx + 1].amount {
                                            WireR3aAmount::U256(a) => a,
                                            WireR3aAmount::Text(_) => {
                                                cur_best.saturating_mul(U256::from(3u64))
                                            }
                                        }
                                    } else {
                                        cur_best.saturating_mul(U256::from(3u64))
                                    };
                                    if !p16.is_empty() && cur_hi > U256::from(u128::MAX) {
                                        cur_hi = U256::from(u128::MAX);
                                    }
                                    if let Some(max_amt) = cyc.max_amount_in {
                                        if !max_amt.is_zero() && cur_hi > max_amt {
                                            cur_hi = max_amt;
                                        }
                                    }
                                    let mut evaluated: HashSet<U256> = HashSet::with_capacity(k);
                                    let mut by_amt: BTreeMap<U256, U256> = BTreeMap::new();
                                    for t in trs.iter().take(k) {
                                        if t.not_run {
                                            continue;
                                        }
                                        if let WireR3aAmount::U256(a) = t.amount {
                                            evaluated.insert(a);
                                            if !a.is_zero() {
                                                if let R3aTrialClass::Positive(p) =
                                                    classify_r3a_trial(t)
                                                {
                                                    by_amt
                                                        .entry(a)
                                                        .and_modify(|prev| {
                                                            if p > *prev {
                                                                *prev = p;
                                                            }
                                                        })
                                                        .or_insert(p);
                                                }
                                            }
                                        }
                                    }
                                    let positives: Vec<(U256, U256)> = by_amt.into_iter().collect();
                                    let mut vertex_and_peak =
                                        estimate_parabolic_vertex_and_peak_u256(
                                            &positives, cur_lo, cur_hi, cur_best,
                                        );
                                    if vertex_and_peak.is_none()
                                        && positives.len() == 1
                                        && best_idx + 1 < k
                                        && matches!(
                                            classify_r3a_trial(&trs[best_idx + 1]),
                                            R3aTrialClass::NonPositive
                                        )
                                    {
                                        if let (WireR3aAmount::U256(x2), Some(ex2)) = (
                                            &trs[best_idx + 1].amount,
                                            trs[best_idx + 1].exec.as_ref(),
                                        ) {
                                            let neg_y2_abs = if ex2.gross_profit_negative {
                                                ex2.gross_profit_abs
                                            } else {
                                                U256::ZERO
                                            };
                                            vertex_and_peak =
                                                estimate_signed_zero_anchored_peak_u256(
                                                    cur_best,
                                                    best_sum.best_gross_abs,
                                                    *x2,
                                                    neg_y2_abs,
                                                    cur_lo,
                                                    cur_hi,
                                                );
                                        }
                                    }
                                    Some(FineBracketPlan {
                                        cur_lo,
                                        cur_hi,
                                        cur_best,
                                        evaluated,
                                        positives,
                                        vertex_and_peak,
                                    })
                                };

                                if survived_step_a && cyc_ok {
                                    if let (Some(best_idx), Some(ref best_sum)) =
                                        (best_coarse_idx, best.as_ref())
                                    {
                                        let is_weth = cyc.profit_token == weth_address;
                                        if is_weth {
                                            let gas_floor = compute_conservative_gas_floor_wei(
                                                &trials,
                                                best_idx,
                                                best_sum.best_gas_used,
                                                basefee,
                                                min_net_profit_wei,
                                            );
                                            let u_concave =
                                                compute_concave_upper_bound(&trials, best_idx);
                                            if let Some(u) = u_concave {
                                                if u < gas_floor {
                                                    pruned_stage =
                                                        Some(WireMdbxR3aPrunedStage::StageBEv);
                                                }
                                            }
                                            if need_fine_plan
                                                && pruned_stage.is_none()
                                                && matches!(
                                                    meta.body,
                                                    PreparedCycleBody::Template { .. }
                                                )
                                            {
                                                let plan = build_local_fine_plan(
                                                    best_idx, best_sum, &trials,
                                                );
                                                let est_peak = plan
                                                    .as_ref()
                                                    .and_then(|p| {
                                                        p.vertex_and_peak.map(|(_, yp)| yp)
                                                    })
                                                    .map(|yp| match u_concave {
                                                        Some(u) => yp.min(u),
                                                        None => yp,
                                                    })
                                                    .unwrap_or(best_sum.best_gross_abs);
                                                let rank_gross =
                                                    best_sum.best_gross_abs.max(est_peak);
                                                let rank = SignedU256::diff(rank_gross, gas_floor);
                                                fine_plan = plan;
                                                ev_rank = Some((rank, best_sum.best_gross_abs));
                                            }
                                        } else if need_fine_plan
                                            && matches!(
                                                meta.body,
                                                PreparedCycleBody::Template { .. }
                                            )
                                        {
                                            non_weth_fine_eligible = true;
                                            fine_plan =
                                                build_local_fine_plan(best_idx, best_sum, &trials);
                                        }
                                    }
                                }

                                *slots[c_idx].lock().unwrap_or_else(|e| e.into_inner()) =
                                    Some(PerCycleCoarseResult {
                                        ok: cyc_ok,
                                        trials,
                                        pruned_stage,
                                        best,
                                        fine_probes: Vec::new(),
                                        x_vertex: None,
                                        ev_rank,
                                        non_weth_fine_eligible,
                                        fine_plan,
                                    });
                            }

                            if let Some(evm) = evm_opt {
                                let delta = evm.ctx.journaled_state.database.0.into_worker_cache();
                                if !delta.is_empty() {
                                    coarse_deltas
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .push(delta);
                                }
                            }
                        });
                    }
                });
            });
            if is_cancelled(cancel_flag) {
                None
            } else {
                let mut out = Vec::with_capacity(prepared_cycles.len());
                let mut complete = true;
                for m in slots {
                    match m.into_inner().unwrap_or_else(|e| e.into_inner()) {
                        Some(v) => out.push(v),
                        None => {
                            complete = false;
                            break;
                        }
                    }
                }
                complete.then_some(out)
            }
        };

        if !concurrent_mutation.load(Ordering::Relaxed) {
            let deltas = coarse_deltas
                .into_inner()
                .unwrap_or_else(|e| e.into_inner());
            session.merge_worker_read_deltas(deltas);
        }

        let Some(mut results) = results_opt else {
            return Ok(make_cancelled_abort());
        };

        if is_cancelled(cancel_flag) {
            return Ok(make_cancelled_abort());
        }
        if let Some(fatal_err) = fatal_infra.take_error() {
            return Err(fatal_err);
        }
        if concurrent_mutation.load(Ordering::Relaxed) {
            return Ok(make_concurrent_abort());
        }

        // Helper executing a flat parallel batch of `(c_idx, sub_idx, amt, cd, val, gl, gp)`
        // trials reusing ONE `R3aEvm` per worker + `session.frame_read_snapshot` (`C11`).
        let run_flat_stage_trials =
            |items: &[(usize, usize, WireR3aAmount, Bytes, U256, u64, u128)],
             results_ref: &[PerCycleCoarseResult]|
             -> Option<Vec<(usize, usize, WireMdbxR3aTrialOutcome)>> {
                if items.is_empty() {
                    return Some(Vec::new());
                }
                let stage_snapshot = session.snapshot_reads();
                let stage_deltas: Mutex<Vec<WorkerFxCache>> = Mutex::new(Vec::new());
                let workers = threads_used.clamp(1, items.len());
                let next_idx = AtomicUsize::new(0);
                let slots: Vec<Mutex<Option<(usize, usize, WireMdbxR3aTrialOutcome)>>> =
                    (0..items.len()).map(|_| Mutex::new(None)).collect();
                shared_hot_pool().install(|| {
                    rayon::scope(|s| {
                        for _ in 0..workers {
                            s.spawn(|_| {
                                let _cpu_guard = WorkerCpuGuard::enter(&batch_acc);
                                if is_cancelled(cancel_flag) {
                                    return;
                                }
                                let batch_tx_res =
                                    open_batch_tx_accounted(&state_db, mode, &batch_acc);
                                let mut evm_opt = match &batch_tx_res {
                                    Ok(opt) => {
                                        let worker_db = R3aWorkerDb::new(
                                            &state_db,
                                            parent_hash,
                                            mode.clone(),
                                            shared_l0,
                                            &cycle_l0s,
                                            opt.as_ref(),
                                            session.block_cache.clone(),
                                            Some(Arc::clone(&stage_snapshot)),
                                        );
                                        Some(build_r3a_reusable_evm(
                                            WrapDatabaseRef(worker_db),
                                            chain_id,
                                            block_env,
                                            profile,
                                            cancel_flag,
                                        ))
                                    }
                                    Err(_) => None,
                                };
                                loop {
                                    if is_cancelled(cancel_flag) {
                                        break;
                                    }
                                    let idx = next_idx.fetch_add(1, Ordering::Relaxed);
                                    if idx >= items.len() {
                                        break;
                                    }
                                    let (c_idx, sub_idx, ref amt, ref cd, val, gl, gp) = items[idx];
                                    let out = match evm_opt.as_mut() {
                                        Some(evm) => {
                                            let cyc = &req.cycles[c_idx];
                                            evm.ctx
                                                .journaled_state
                                                .database
                                                .0
                                                .set_active_cycle(c_idx);
                                            let pre_bal = results_ref[c_idx]
                                                .best
                                                .as_ref()
                                                .map(|b| b.best_pre_balance)
                                                .or_else(|| {
                                                    if cycle_l0s[c_idx].is_none() {
                                                        precomputed_pre_balances
                                                            .get(&(
                                                                cyc.profit_token,
                                                                cyc.executor,
                                                                cyc.owner,
                                                                cyc.pre_balance_slot,
                                                            ))
                                                            .copied()
                                                    } else {
                                                        None
                                                    }
                                                });
                                            Self::run_single_r3a_trial_on_reused_evm_with_eth(
                                                evm,
                                                pre_bal,
                                                chain_id,
                                                block_env,
                                                profile,
                                                deadline,
                                                &concurrent_mutation,
                                                cancel_flag,
                                                &fatal_infra,
                                                amt,
                                                cyc.profit_token,
                                                cyc.executor,
                                                cyc.owner,
                                                cyc.pre_balance_slot,
                                                cd,
                                                val,
                                                gl,
                                                gp,
                                                false,
                                            )
                                            .0
                                        }
                                        None => {
                                            let err = batch_tx_res
                                                .as_ref()
                                                .err()
                                                .expect("evm_opt is None only on batch_tx err");
                                            if matches!(err, StateDbError::ConcurrentMutation(_)) {
                                                concurrent_mutation
                                                    .store(true, Ordering::Relaxed);
                                            } else {
                                                fatal_infra.record_state_db_err(err);
                                            }
                                            WireMdbxR3aTrialOutcome {
                                                amount: amt.clone(),
                                                ok: false,
                                                timed_out: false,
                                                not_run: true,
                                                evm_error: Some(format_state_db_err(err)),
                                                exec: None,
                                            }
                                        }
                                    };
                                    *slots[idx].lock().unwrap_or_else(|e| e.into_inner()) =
                                        Some((c_idx, sub_idx, out));
                                }
                                if let Some(evm) = evm_opt {
                                    let delta =
                                        evm.ctx.journaled_state.database.0.into_worker_cache();
                                    if !delta.is_empty() {
                                        stage_deltas
                                            .lock()
                                            .unwrap_or_else(|e| e.into_inner())
                                            .push(delta);
                                    }
                                }
                            });
                        }
                    });
                });
                if !concurrent_mutation.load(Ordering::Relaxed) {
                    let deltas = stage_deltas
                        .into_inner()
                        .unwrap_or_else(|e| e.into_inner());
                    session.merge_worker_read_deltas(deltas);
                }
                if is_cancelled(cancel_flag) {
                    return None;
                }
                let mut out = Vec::with_capacity(items.len());
                for m in slots {
                    out.push(m.into_inner().unwrap_or_else(|e| e.into_inner())?);
                }
                Some(out)
            };

        // -------------------------------------------------------------------
        // Step B-3: Exact Global Top-K Selection & Parallel Parabolic Fine Search
        //           (reusing merged `session.frame_read_snapshot` + worker-local `R3aEvm`!)
        // -------------------------------------------------------------------
        if fine_count > 0 {
            let mut b2_weth_candidates: Vec<(usize, SignedU256, U256)> = Vec::new();
            let mut selected_for_fine: Vec<usize> = Vec::new();
            for (c_idx, res) in results.iter().enumerate() {
                if res.non_weth_fine_eligible {
                    selected_for_fine.push(c_idx);
                } else if let Some((rank, best_gross)) = res.ev_rank {
                    b2_weth_candidates.push((c_idx, rank, best_gross));
                }
            }
            if fine_top_k > 0 && !b2_weth_candidates.is_empty() {
                b2_weth_candidates.sort_by(|(ia, eva, ra), (ib, evb, rb)| {
                    evb.cmp(eva).then_with(|| rb.cmp(ra)).then_with(|| ia.cmp(ib))
                });
                let sorted_indices: Vec<usize> =
                    b2_weth_candidates.iter().map(|(c_idx, _, _)| *c_idx).collect();
                let picked =
                    select_conflict_aware_weth_fine_indices(&sorted_indices, &req.cycles, fine_top_k);
                let picked_set: HashSet<usize> = picked.iter().copied().collect();
                selected_for_fine.extend(picked);
                for (c_idx, _, _) in b2_weth_candidates {
                    if !picked_set.contains(&c_idx) {
                        results[c_idx].pruned_stage = Some(WireMdbxR3aPrunedStage::StageBTopk);
                    }
                }
            }

            let mut flat_fine: Vec<(usize, usize, WireR3aAmount, Bytes, U256, u64, u128)> =
                Vec::new();
            for &c_idx in &selected_for_fine {
                let PreparedCycleBody::Template {
                    ref p16,
                    ref p32,
                    ref min32,
                    ref template,
                    default_val,
                    default_gl,
                    default_gp,
                    ..
                } = prepared_cycles[c_idx].body
                else {
                    continue;
                };
                let Some(plan) = results[c_idx].fine_plan.take() else {
                    continue;
                };
                let (x_vertex, probes) = select_parabolic_guided_probes_u256(
                    &plan.positives,
                    &plan.evaluated,
                    plan.cur_lo,
                    plan.cur_hi,
                    plan.cur_best,
                    fine_count,
                    plan.vertex_and_peak.map(|(v, _)| v),
                );
                results[c_idx].x_vertex = x_vertex;
                results[c_idx].fine_probes = probes.clone();
                for (f_idx, amt) in probes.into_iter().enumerate() {
                    let cd = patch_u128_u256_and_min_return(template, p16, p32, min32, amt)?;
                    flat_fine.push((
                        c_idx,
                        f_idx,
                        WireR3aAmount::U256(amt),
                        cd,
                        default_val,
                        default_gl,
                        default_gp,
                    ));
                }
            }

            if !flat_fine.is_empty() {
                let Some(fine_outcomes) = run_flat_stage_trials(&flat_fine, &results) else {
                    return Ok(make_cancelled_abort());
                };

                if is_cancelled(cancel_flag) {
                    return Ok(make_cancelled_abort());
                }
                if let Some(fatal_err) = fatal_infra.take_error() {
                    return Err(fatal_err);
                }
                if concurrent_mutation.load(Ordering::Relaxed) {
                    return Ok(make_concurrent_abort());
                }

                let mut per_cyc_fine: FastHashMap<usize, Vec<(usize, WireMdbxR3aTrialOutcome)>> =
                    FastHashMap::default();
                for (c_idx, f_idx, out) in fine_outcomes {
                    per_cyc_fine.entry(c_idx).or_default().push((f_idx, out));
                }
                for (c_idx, mut list) in per_cyc_fine {
                    list.sort_by_key(|(f_idx, _)| *f_idx);
                    let st = &mut results[c_idx];
                    for (_, out) in list {
                        match classify_r3a_trial(&out) {
                            R3aTrialClass::InfraOrHaltError => {
                                st.ok = false;
                            }
                            R3aTrialClass::Positive(g) => {
                                if let Some(ref mut best) = st.best {
                                    if g > best.best_gross_abs {
                                        let ex = out.exec.as_ref().expect("positive has exec");
                                        let best_amt = match &out.amount {
                                            WireR3aAmount::U256(a) => *a,
                                            WireR3aAmount::Text(_) => U256::ZERO,
                                        };
                                        *best = WireMdbxR3aBestSummary {
                                            best_amount: best_amt,
                                            best_gross_negative: false,
                                            best_gross_abs: g,
                                            best_gas_used: ex.gas_used,
                                            best_pre_balance: ex.pre_balance,
                                            best_post_balance: ex.post_balance,
                                        };
                                    }
                                }
                            }
                            R3aTrialClass::AuthenticRevert | R3aTrialClass::NonPositive => {}
                        }
                        st.trials.push(out);
                    }
                }
            }
        }

        // -------------------------------------------------------------------
        // Step B-4 (P0-B1): `> 64 WETH` 2-Stage Whale Extrapolation
        // -------------------------------------------------------------------
        if is_cancelled(cancel_flag) {
            return Ok(make_cancelled_abort());
        }
        if !deadline.is_some_and(|d| Instant::now() >= d) {
            let mut whale_targets: Vec<(usize, U256, U256, Vec<U256>)> = Vec::new();
            let mut flat_whale_coarse: Vec<(usize, usize, WireR3aAmount, Bytes, U256, u64, u128)> =
                Vec::new();
            for (c_idx, st) in results.iter().enumerate() {
                if !st.ok || st.pruned_stage.is_some() {
                    continue;
                }
                let Some(ref best) = st.best else {
                    continue;
                };
                if best.best_gross_negative || best.best_gross_abs.is_zero() {
                    continue;
                }
                let PreparedCycleBody::Template {
                    ref p16,
                    ref p32,
                    ref min32,
                    ref template,
                    ref amounts,
                    default_val,
                    default_gl,
                    default_gp,
                } = prepared_cycles[c_idx].body
                else {
                    continue;
                };
                let cyc = &req.cycles[c_idx];
                let Some((top_coarse, eff_cap, whale_grid)) = build_whale_extrapolation_grid(
                    cyc.profit_token == weth_address,
                    amounts,
                    cyc.max_amount_in,
                    !p16.is_empty(),
                    best.best_amount,
                ) else {
                    continue;
                };
                let evaluated_so_far: HashSet<U256> = st
                    .trials
                    .iter()
                    .filter(|t| !t.not_run)
                    .filter_map(|t| match t.amount {
                        WireR3aAmount::U256(a) => Some(a),
                        WireR3aAmount::Text(_) => None,
                    })
                    .collect();
                let mut added_any = false;
                for (w_idx, &amt) in whale_grid.iter().enumerate() {
                    if evaluated_so_far.contains(&amt) {
                        continue;
                    }
                    let cd = patch_u128_u256_and_min_return(template, p16, p32, min32, amt)?;
                    flat_whale_coarse.push((
                        c_idx,
                        w_idx,
                        WireR3aAmount::U256(amt),
                        cd,
                        default_val,
                        default_gl,
                        default_gp,
                    ));
                    added_any = true;
                }
                if added_any {
                    whale_targets.push((c_idx, top_coarse, eff_cap, whale_grid));
                }
            }

            if !flat_whale_coarse.is_empty() {
                let Some(whale_coarse_outcomes) =
                    run_flat_stage_trials(&flat_whale_coarse, &results)
                else {
                    return Ok(make_cancelled_abort());
                };

                if is_cancelled(cancel_flag) {
                    return Ok(make_cancelled_abort());
                }
                if let Some(fatal_err) = fatal_infra.take_error() {
                    return Err(fatal_err);
                }
                if concurrent_mutation.load(Ordering::Relaxed) {
                    return Ok(make_concurrent_abort());
                }

                let mut per_cyc_whale: FastHashMap<usize, Vec<(usize, WireMdbxR3aTrialOutcome)>> =
                    FastHashMap::default();
                for (c_idx, w_idx, out) in whale_coarse_outcomes {
                    per_cyc_whale.entry(c_idx).or_default().push((w_idx, out));
                }
                for (c_idx, mut list) in per_cyc_whale {
                    list.sort_by_key(|(w_idx, _)| *w_idx);
                    let st = &mut results[c_idx];
                    for (_, out) in list {
                        match classify_r3a_trial(&out) {
                            R3aTrialClass::InfraOrHaltError => {
                                st.ok = false;
                            }
                            R3aTrialClass::Positive(g) => {
                                if let Some(ref mut best) = st.best {
                                    if g > best.best_gross_abs {
                                        let ex = out.exec.as_ref().expect("positive has exec");
                                        let best_amt = match &out.amount {
                                            WireR3aAmount::U256(a) => *a,
                                            WireR3aAmount::Text(_) => U256::ZERO,
                                        };
                                        *best = WireMdbxR3aBestSummary {
                                            best_amount: best_amt,
                                            best_gross_negative: false,
                                            best_gross_abs: g,
                                            best_gas_used: ex.gas_used,
                                            best_pre_balance: ex.pre_balance,
                                            best_post_balance: ex.post_balance,
                                        };
                                    }
                                }
                            }
                            R3aTrialClass::AuthenticRevert | R3aTrialClass::NonPositive => {}
                        }
                        st.trials.push(out);
                    }
                }

                // Whale parabolic refinement around the whale winner inside `[top_coarse, eff_cap]`.
                if fine_count > 0 && !deadline.is_some_and(|d| Instant::now() >= d) {
                    let mut flat_whale_fine: Vec<(
                        usize,
                        usize,
                        WireR3aAmount,
                        Bytes,
                        U256,
                        u64,
                        u128,
                    )> = Vec::new();
                    for &(c_idx, top_coarse, eff_cap, ref whale_grid) in &whale_targets {
                        let st = &mut results[c_idx];
                        if !st.ok {
                            continue;
                        }
                        let Some(ref best) = st.best else {
                            continue;
                        };
                        let cur_best = best.best_amount;
                        if cur_best <= top_coarse {
                            continue;
                        }
                        let rem_fine_cap =
                            revm_types::MAX_R3A_FINE_PROBES.saturating_sub(st.fine_probes.len());
                        let whale_fine_count = fine_count.min(rem_fine_cap);
                        if whale_fine_count == 0 {
                            continue;
                        }
                        let PreparedCycleBody::Template {
                            ref p16,
                            ref p32,
                            ref min32,
                            ref template,
                            default_val,
                            default_gl,
                            default_gp,
                            ..
                        } = prepared_cycles[c_idx].body
                        else {
                            continue;
                        };

                        let mut evaluated: HashSet<U256> = HashSet::with_capacity(st.trials.len());
                        let mut by_amt: BTreeMap<U256, U256> = BTreeMap::new();
                        for t in &st.trials {
                            if t.not_run {
                                continue;
                            }
                            if let WireR3aAmount::U256(a) = t.amount {
                                evaluated.insert(a);
                                if !a.is_zero() {
                                    if let R3aTrialClass::Positive(p) = classify_r3a_trial(t) {
                                        by_amt
                                            .entry(a)
                                            .and_modify(|prev| {
                                                if p > *prev {
                                                    *prev = p;
                                                }
                                            })
                                            .or_insert(p);
                                    }
                                }
                            }
                        }
                        let mut grid_pts: Vec<U256> = whale_grid.clone();
                        if !grid_pts.contains(&cur_best) {
                            grid_pts.push(cur_best);
                            grid_pts.sort();
                        }
                        let cur_lo = grid_pts
                            .iter()
                            .copied()
                            .filter(|&a| a < cur_best)
                            .max()
                            .unwrap_or(top_coarse);
                        let cur_hi = grid_pts
                            .iter()
                            .copied()
                            .filter(|&a| a > cur_best)
                            .min()
                            .unwrap_or(eff_cap);
                        let positives: Vec<(U256, U256)> = by_amt.into_iter().collect();
                        let (whale_x_vertex, whale_probes) = select_parabolic_guided_probes_u256(
                            &positives,
                            &evaluated,
                            cur_lo,
                            cur_hi,
                            cur_best,
                            whale_fine_count,
                            None,
                        );
                        if whale_x_vertex.is_some() {
                            st.x_vertex = whale_x_vertex;
                        }
                        st.fine_probes.extend_from_slice(&whale_probes);
                        for (f_idx, amt) in whale_probes.into_iter().enumerate() {
                            let cd =
                                patch_u128_u256_and_min_return(template, p16, p32, min32, amt)?;
                            flat_whale_fine.push((
                                c_idx,
                                f_idx,
                                WireR3aAmount::U256(amt),
                                cd,
                                default_val,
                                default_gl,
                                default_gp,
                            ));
                        }
                    }

                    if !flat_whale_fine.is_empty() {
                        let Some(whale_fine_outcomes) =
                            run_flat_stage_trials(&flat_whale_fine, &results)
                        else {
                            return Ok(make_cancelled_abort());
                        };

                        if is_cancelled(cancel_flag) {
                            return Ok(make_cancelled_abort());
                        }
                        if let Some(fatal_err) = fatal_infra.take_error() {
                            return Err(fatal_err);
                        }
                        if concurrent_mutation.load(Ordering::Relaxed) {
                            return Ok(make_concurrent_abort());
                        }

                        let mut per_cyc_wf: FastHashMap<
                            usize,
                            Vec<(usize, WireMdbxR3aTrialOutcome)>,
                        > = FastHashMap::default();
                        for (c_idx, f_idx, out) in whale_fine_outcomes {
                            per_cyc_wf.entry(c_idx).or_default().push((f_idx, out));
                        }
                        for (c_idx, mut list) in per_cyc_wf {
                            list.sort_by_key(|(f_idx, _)| *f_idx);
                            let st = &mut results[c_idx];
                            for (_, out) in list {
                                match classify_r3a_trial(&out) {
                                    R3aTrialClass::InfraOrHaltError => {
                                        st.ok = false;
                                    }
                                    R3aTrialClass::Positive(g) => {
                                        if let Some(ref mut best) = st.best {
                                            if g > best.best_gross_abs {
                                                let ex =
                                                    out.exec.as_ref().expect("positive has exec");
                                                let best_amt = match &out.amount {
                                                    WireR3aAmount::U256(a) => *a,
                                                    WireR3aAmount::Text(_) => U256::ZERO,
                                                };
                                                *best = WireMdbxR3aBestSummary {
                                                    best_amount: best_amt,
                                                    best_gross_negative: false,
                                                    best_gross_abs: g,
                                                    best_gas_used: ex.gas_used,
                                                    best_pre_balance: ex.pre_balance,
                                                    best_post_balance: ex.post_balance,
                                                };
                                            }
                                        }
                                    }
                                    R3aTrialClass::AuthenticRevert
                                    | R3aTrialClass::NonPositive => {}
                                }
                                st.trials.push(out);
                            }
                        }
                    }
                }
            }
        }

        let l2_reads = self
            .state_db
            .metrics
            .load_l2_mdbx_reads()
            .saturating_sub(l2_before);
        let cycles: Vec<WireMdbxR3aCycleOutcome> = req
            .cycles
            .iter()
            .zip(results)
            .map(|(cyc, st)| {
                let trials_run = st.trials.iter().filter(|t| !t.not_run).count() as u32;
                WireMdbxR3aCycleOutcome {
                    id: cyc.id.clone(),
                    ok: st.ok,
                    trials: st.trials,
                    two_stage: Some(WireMdbxR3aTwoStageSummary {
                        pruned_stage: st.pruned_stage,
                        best: st.best,
                        fine_probes: st.fine_probes,
                        x_vertex: st.x_vertex,
                        trials_run: Some(trials_run),
                    }),
                }
            })
            .collect();
        let acc_snap = finalize_acc(&batch_acc);
        Ok((
            WireMdbxR3aResp {
                ok: true,
                stale_tip: false,
                state_masking_active: false,
                cancelled: false,
                fallback_reason: None,
                missing_code_bundle_ids: Vec::new(),
                cycles,
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            },
            acc_snap,
        ))
    }

    #[cfg(test)]
    fn execute_r3a_sizing_two_stage(
        &self,
        req: &WireMdbxR3aReq,
        ts_cfg: &WireMdbxR3aTwoStageConfig,
        cancel_flag: Option<&AtomicBool>,
    ) -> Result<WireMdbxR3aResp> {
        let started = Instant::now();
        run_on_hot_pool(|| {
            let session = self.open_r3a_frame_session_inner(
                req.chain_id,
                req.parent_hash,
                &req.target_env,
                req.blob_base_fee,
                &req.required_code_bundle_ids,
                &req.state_overrides,
                None,
            )?;
            if !session.is_ready() {
                return Ok(session.unavailable_r3a_resp(started));
            }
            self.execute_r3a_sizing_two_stage_on_session_inner(
                &session,
                req,
                ts_cfg,
                cancel_flag,
                started,
            )
            .map(|(resp, _)| resp)
        })
    }

    /// Legacy 7-barrier reference implementation retained strictly under `#[cfg(test)]`
    /// for A16 direct parity verification against Per-Cycle R3a.
    #[cfg(test)]
    fn execute_r3a_sizing_two_stage_legacy(
        &self,
        req: &WireMdbxR3aReq,
        ts_cfg: &WireMdbxR3aTwoStageConfig,
    ) -> Result<WireMdbxR3aResp> {
        run_on_hot_pool(|| self.execute_r3a_sizing_two_stage_legacy_inner(req, ts_cfg))
    }

    #[cfg(test)]
    fn execute_r3a_sizing_two_stage_legacy_inner(
        &self,
        req: &WireMdbxR3aReq,
        ts_cfg: &WireMdbxR3aTwoStageConfig,
    ) -> Result<WireMdbxR3aResp> {
        let started = Instant::now();
        let parent_hash = req.parent_hash;
        let (block_env, profile) = build_block_env_wire(&req.target_env, req.blob_base_fee)?;
        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms));
        let l2_before = self.state_db.metrics.load_l2_mdbx_reads();

        // 1. Shared setup ONCE per call: tip verify + L0 + code bundles.
        let mode = match self.state_db.verify_tip_for_parent(parent_hash) {
            Ok(m) => m,
            Err(e) if is_fatal_state_db_infra_err(&e) => {
                return Err(format_state_db_err(&e));
            }
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok(WireMdbxR3aResp {
                    ok: false,
                    stale_tip: stale_tip.unwrap_or(false),
                    state_masking_active: state_masking_active.unwrap_or(false),
                    cancelled: false,
                    fallback_reason: Some(reason),
                    missing_code_bundle_ids: Vec::new(),
                    cycles: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                });
            }
        };

        let mut shared_l0 = L0Overlay::new();
        let mut missing_bundles = Vec::new();
        let bundle_snapshot = self.snapshot_code_bundles();
        for req_id in &req.required_code_bundle_ids {
            let norm = req_id.normalized_string();
            if !bundle_snapshot.contains_key(&norm) {
                missing_bundles.push(norm);
            }
        }
        apply_wire_overrides_to_l0(
            &mut shared_l0,
            &req.state_overrides,
            &bundle_snapshot,
            &mut missing_bundles,
        )?;

        enum PreparedCycleBody {
            Empty,
            Explicit(Vec<(WireR3aAmount, Bytes, U256, u64, u128)>),
            Template {
                p16: Vec<usize>,
                p32: Vec<usize>,
                min32: Vec<usize>,
                template: Vec<u8>,
                amounts: Vec<U256>,
                default_val: U256,
                default_gl: u64,
                default_gp: u128,
            },
        }

        impl PreparedCycleBody {
            fn coarse_len(&self) -> usize {
                match self {
                    Self::Empty => 0,
                    Self::Explicit(calls) => calls.len(),
                    Self::Template { amounts, .. } => amounts.len(),
                }
            }

            fn amount_at(&self, t_idx: usize) -> WireR3aAmount {
                match self {
                    Self::Empty => WireR3aAmount::U256(U256::ZERO),
                    Self::Explicit(calls) => calls[t_idx].0.clone(),
                    Self::Template { amounts, .. } => WireR3aAmount::U256(amounts[t_idx]),
                }
            }

            fn trial_spec(&self, t_idx: usize) -> Result<(WireR3aAmount, Bytes, U256, u64, u128)> {
                match self {
                    Self::Empty => Err(err_msg("empty cycle body")),
                    Self::Explicit(calls) => Ok(calls[t_idx].clone()),
                    Self::Template {
                        p16,
                        p32,
                        min32,
                        template,
                        amounts,
                        default_val,
                        default_gl,
                        default_gp,
                    } => {
                        let amt = amounts[t_idx];
                        let cd = patch_u128_u256_and_min_return(template, p16, p32, min32, amt)?;
                        Ok((
                            WireR3aAmount::U256(amt),
                            cd,
                            *default_val,
                            *default_gl,
                            *default_gp,
                        ))
                    }
                }
            }
        }

        struct PreparedCycleMeta {
            body: PreparedCycleBody,
        }

        let mut cycle_l0s: Vec<Option<L0Overlay>> = Vec::with_capacity(req.cycles.len());
        let mut prepared_cycles: Vec<PreparedCycleMeta> = Vec::with_capacity(req.cycles.len());

        for cyc in &req.cycles {
            let cyc_l0 = if cyc.state_overrides.is_empty() {
                None
            } else {
                let mut l0 = shared_l0.clone();
                apply_wire_overrides_to_l0(
                    &mut l0,
                    &cyc.state_overrides,
                    &bundle_snapshot,
                    &mut missing_bundles,
                )?;
                Some(l0)
            };
            cycle_l0s.push(cyc_l0);

            let default_val = cyc.value;
            let default_gp = u128::from(cyc.gas_price.unwrap_or(block_env.basefee));
            let body = match &cyc.body {
                WireMdbxR3aCycleBody::Empty => PreparedCycleBody::Empty,
                WireMdbxR3aCycleBody::ExplicitCalls(calls) => {
                    let mut specs = Vec::with_capacity(calls.len());
                    for (t_idx, ec) in calls.iter().enumerate() {
                        specs.push((
                            ec.amount
                                .clone()
                                .unwrap_or_else(|| WireR3aAmount::U256(U256::from(t_idx as u64))),
                            ec.data.clone(),
                            ec.value.unwrap_or(default_val),
                            ec.gas_limit.unwrap_or(cyc.gas_limit),
                            ec.gas_price.map(u128::from).unwrap_or(default_gp),
                        ));
                    }
                    PreparedCycleBody::Explicit(specs)
                }
                WireMdbxR3aCycleBody::InlineTemplate {
                    patch_offsets16,
                    patch_offsets32,
                    min_return_offsets32,
                    template_calldata,
                    amounts,
                } => {
                    let p16: Vec<usize> = patch_offsets16.iter().map(|&o| o as usize).collect();
                    let p32: Vec<usize> = patch_offsets32.iter().map(|&o| o as usize).collect();
                    let min32: Vec<usize> =
                        min_return_offsets32.iter().map(|&o| o as usize).collect();
                    // Validate patch offsets & coarse amounts upfront for deterministic error Parity.
                    for &off in &p16 {
                        if off + 16 > template_calldata.len() {
                            return Err(err_msg(format!(
                                "patch_offsets16 OOB: {off}+16 > {}",
                                template_calldata.len()
                            )));
                        }
                    }
                    for &off in &p32 {
                        if off + 32 > template_calldata.len() {
                            return Err(err_msg(format!(
                                "patch_offsets32 OOB: {off}+32 > {}",
                                template_calldata.len()
                            )));
                        }
                    }
                    for &off in &min32 {
                        if off + 32 > template_calldata.len() {
                            return Err(err_msg(format!(
                                "min_return_offsets32 OOB: {off}+32 > {}",
                                template_calldata.len()
                            )));
                        }
                    }
                    if !p16.is_empty() {
                        for &amt in amounts {
                            if amt > U256::from(u128::MAX) {
                                return Err(err_msg(format!(
                                    "r3a patch_offsets16 amount overflow: {amt:#x} exceeds u128::MAX"
                                )));
                            }
                        }
                    }
                    PreparedCycleBody::Template {
                        p16,
                        p32,
                        min32,
                        template: template_calldata.clone(),
                        amounts: amounts.clone(),
                        default_val,
                        default_gl: cyc.gas_limit,
                        default_gp,
                    }
                }
            };
            prepared_cycles.push(PreparedCycleMeta { body });
        }

        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Ok(WireMdbxR3aResp {
                ok: false,
                stale_tip: false,
                state_masking_active: false,
                cancelled: false,
                fallback_reason: Some("missing_code_bundle".to_string()),
                missing_code_bundle_ids: missing_bundles,
                cycles: Vec::new(),
                l2_mdbx_reads: 0,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            });
        }

        let chain_id = req.chain_id;
        let state_db = Arc::clone(&self.state_db);
        let threads_used = req
            .max_threads
            .unwrap_or(self.max_threads)
            .clamp(1, self.max_threads);
        let concurrent_mutation = AtomicBool::new(false);
        let fatal_infra = FatalInfraTracker::new();

        let make_concurrent_abort = || {
            let l2_reads = self
                .state_db
                .metrics
                .load_l2_mdbx_reads()
                .saturating_sub(l2_before);
            WireMdbxR3aResp {
                ok: false,
                stale_tip: true,
                state_masking_active: false,
                cancelled: false,
                fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                missing_code_bundle_ids: Vec::new(),
                cycles: Vec::new(),
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            }
        };

        struct CycleState {
            ok: bool,
            coarse_slots: Vec<Option<WireMdbxR3aTrialOutcome>>,
            trials: Vec<WireMdbxR3aTrialOutcome>,
            pruned_stage: Option<WireMdbxR3aPrunedStage>,
            best_coarse_idx: Option<usize>,
            best: Option<WireMdbxR3aBestSummary>,
            fine_probes: Vec<U256>,
            x_vertex: Option<U256>,
        }

        let mut states: Vec<CycleState> = prepared_cycles
            .iter()
            .map(|meta| CycleState {
                ok: true,
                coarse_slots: vec![None; meta.body.coarse_len()],
                trials: Vec::new(),
                pruned_stage: None,
                best_coarse_idx: None,
                best: None,
                fine_probes: Vec::new(),
                x_vertex: None,
            })
            .collect();

        // Precompute `pre_balance` ONCE per unique `(profit_token, executor, owner, pre_balance_slot)`
        // on `shared_l0` before Step A (cycles with custom `cycle_l0` still compute their own!).
        let cycle_has_trials: Vec<bool> = prepared_cycles
            .iter()
            .map(|m| m.body.coarse_len() >= 1)
            .collect();
        let precomputed_pre_balances = precompute_shared_pre_balances(
            &state_db,
            parent_hash,
            &mode,
            &shared_l0,
            chain_id,
            &block_env,
            profile,
            &concurrent_mutation,
            None,
            &req.cycles,
            &cycle_l0s,
            &cycle_has_trials,
        )?;
        if concurrent_mutation.load(Ordering::Relaxed) {
            return Ok(make_concurrent_abort());
        }

        // Shared parallel trial runner using per-worker scoped `MdbxBatchTx`.
        let run_trial_batch = |specs: &[(usize, usize, WireR3aAmount, Bytes, U256, u64, u128)]|
         -> Vec<(usize, usize, WireMdbxR3aTrialOutcome)> {
            if specs.is_empty() {
                return Vec::new();
            }
            run_bounded_parallel_with_init(
                shared_hot_pool(),
                specs.len(),
                threads_used,
                || state_db.open_batch_tx(&mode),
                |batch_tx_res, idx| {
                    let (c_idx, t_idx, ref amt, ref cd, val, gl, gp) = specs[idx];
                    let batch_tx = match batch_tx_res {
                        Ok(opt) => opt.as_ref(),
                        Err(err) => {
                            if matches!(err, StateDbError::ConcurrentMutation(_)) {
                                concurrent_mutation.store(true, Ordering::Relaxed);
                            } else {
                                fatal_infra.record_state_db_err(err);
                            }
                            return (
                                c_idx,
                                t_idx,
                                WireMdbxR3aTrialOutcome {
                                    amount: amt.clone(),
                                    ok: false,
                                    timed_out: false,
                                    not_run: true,
                                    evm_error: Some(format!("{err}")),
                                    exec: None,
                                },
                            );
                        }
                    };
                    let cyc = &req.cycles[c_idx];
                    let base_l0 = cycle_l0s[c_idx].as_ref().unwrap_or(&shared_l0);
                    let pre_bal = if cycle_l0s[c_idx].is_none() {
                        precomputed_pre_balances
                            .get(&(
                                cyc.profit_token,
                                cyc.executor,
                                cyc.owner,
                                cyc.pre_balance_slot,
                            ))
                            .copied()
                    } else {
                        None
                    };
                    let out = Self::run_single_r3a_trial(
                        &state_db,
                        parent_hash,
                        &mode,
                        batch_tx,
                        base_l0,
                        pre_bal,
                        chain_id,
                        &block_env,
                        profile,
                        deadline,
                        &concurrent_mutation,
                        None,
                        &fatal_infra,
                        amt,
                        cyc.profit_token,
                        cyc.executor,
                        cyc.owner,
                        cyc.pre_balance_slot,
                        cd,
                        val,
                        gl,
                        gp,
                    );
                    (c_idx, t_idx, out)
                },
            )
        };

        // Materializes `st.coarse_slots[0..K]` into ascending `st.trials[0..K]`, replacing any
        // unexecuted coarse slots with explicit `not_run` outcomes (never `gross = 0`), and
        // computes `st.best_coarse_idx` / `st.best` across all executed positive coarse trials.
        let materialize_coarse_trials =
            |states: &mut [CycleState], prepared: &[PreparedCycleMeta]| {
                for (c_idx, st) in states.iter_mut().enumerate() {
                    let k = st.coarse_slots.len();
                    let hit_timeout = st
                        .coarse_slots
                        .iter()
                        .any(|slot| slot.as_ref().is_some_and(|t| t.timed_out));
                    let mut trials = Vec::with_capacity(k);
                    let mut best_coarse_idx: Option<usize> = None;
                    let mut best: Option<WireMdbxR3aBestSummary> = None;
                    for (t_idx, slot) in st.coarse_slots.iter_mut().enumerate() {
                        let out = match slot.take() {
                            Some(t) => t,
                            None => {
                                let amt = prepared[c_idx].body.amount_at(t_idx);
                                if hit_timeout {
                                    make_timed_out_not_run_trial(amt)
                                } else {
                                    make_not_run_trial(amt)
                                }
                            }
                        };
                        if let R3aTrialClass::Positive(g) = classify_r3a_trial(&out) {
                            let is_better = match &best {
                                Some(prev) => g > prev.best_gross_abs,
                                None => true,
                            };
                            if is_better {
                                let ex = out.exec.as_ref().expect("positive trial has exec");
                                let best_amt = match &out.amount {
                                    WireR3aAmount::U256(a) => *a,
                                    WireR3aAmount::Text(_) => U256::ZERO,
                                };
                                best_coarse_idx = Some(t_idx);
                                best = Some(WireMdbxR3aBestSummary {
                                    best_amount: best_amt,
                                    best_gross_negative: false,
                                    best_gross_abs: g,
                                    best_gas_used: ex.gas_used,
                                    best_pre_balance: ex.pre_balance,
                                    best_post_balance: ex.post_balance,
                                });
                            }
                        }
                        trials.push(out);
                    }
                    st.trials = trials;
                    st.best_coarse_idx = best_coarse_idx;
                    st.best = best;
                }
            };

        // -------------------------------------------------------------------
        // Step A: Smart Multi-Probe Screen (`a0`, fallback `a_{len/2}`, fallback `a_{len-1}`,
        //         plus interior `[1]` / `[2]` recovery ONLY if a Step A probe returned
        //         clean `NonPositive`, never on statically all-revert dead pools!)
        //         inside a single N-API call!
        //
        // Fast path: cycles whose `a0` yields `gross > 0` survive immediately with 1 probe.
        // Anti-explosion static-dead path: cycles where ALL 3 probes (`0, len/2, len-1`)
        // are `AuthenticRevert` prune immediately after 3 probes (0 extra trials!).
        // Smart recovery path (P0-05): if at least one Step A probe executed cleanly as
        // `NonPositive` (`gross <= 0`, proving the route is NOT a statically broken pool)
        // and no positive was found yet, probe unprobed interior index `1` (and `2` if
        // `len >= 5` and index `1` is still not positive) before pruning!
        // -------------------------------------------------------------------
        let mut step_a_saw_nonpos: Vec<bool> = vec![false; req.cycles.len()];
        let mut step_a1_specs: Vec<(usize, usize, WireR3aAmount, Bytes, U256, u64, u128)> =
            Vec::with_capacity(req.cycles.len());
        for (c_idx, meta) in prepared_cycles.iter().enumerate() {
            if meta.body.coarse_len() >= 1 {
                let (amt, cd, val, gl, gp) = meta.body.trial_spec(0)?;
                step_a1_specs.push((c_idx, 0, amt, cd, val, gl, gp));
            }
        }
        let step_a1_results = run_trial_batch(&step_a1_specs);
        if concurrent_mutation.load(Ordering::Relaxed) {
            return Ok(make_concurrent_abort());
        }

        let mut b_survivors: Vec<usize> = Vec::new();
        let mut step_a2_specs: Vec<(usize, usize, WireR3aAmount, Bytes, U256, u64, u128)> =
            Vec::new();
        for (c_idx, t_idx, trial0) in step_a1_results {
            let k = prepared_cycles[c_idx].body.coarse_len();
            let class = classify_r3a_trial(&trial0);
            let st = &mut states[c_idx];
            st.coarse_slots[t_idx] = Some(trial0);
            match class {
                R3aTrialClass::InfraOrHaltError => {
                    st.ok = false;
                }
                R3aTrialClass::Positive(_) => {
                    // NEVER check EV > 0 at probe `p`; any strictly positive gross survives Step A!
                    st.ok = true;
                    b_survivors.push(c_idx);
                }
                R3aTrialClass::AuthenticRevert | R3aTrialClass::NonPositive => {
                    if matches!(class, R3aTrialClass::NonPositive) {
                        step_a_saw_nonpos[c_idx] = true;
                    }
                    st.ok = true;
                    if k >= 2 {
                        let mid_idx = k / 2;
                        let (amt, cd, val, gl, gp) =
                            prepared_cycles[c_idx].body.trial_spec(mid_idx)?;
                        step_a2_specs.push((c_idx, mid_idx, amt, cd, val, gl, gp));
                    } else {
                        st.pruned_stage = Some(WireMdbxR3aPrunedStage::StageA);
                    }
                }
            }
        }

        // Step A-2: fallback probe at `mid_idx = len / 2` for cycles whose `a0` reverted/non-positive.
        let mut step_a3_specs: Vec<(usize, usize, WireR3aAmount, Bytes, U256, u64, u128)> =
            Vec::new();
        if !step_a2_specs.is_empty() {
            let step_a2_results = run_trial_batch(&step_a2_specs);
            if concurrent_mutation.load(Ordering::Relaxed) {
                return Ok(make_concurrent_abort());
            }
            for (c_idx, mid_idx, trial_mid) in step_a2_results {
                let k = prepared_cycles[c_idx].body.coarse_len();
                let class = classify_r3a_trial(&trial_mid);
                let st = &mut states[c_idx];
                st.coarse_slots[mid_idx] = Some(trial_mid);
                match class {
                    R3aTrialClass::InfraOrHaltError => {
                        st.ok = false;
                    }
                    R3aTrialClass::Positive(_) => {
                        st.ok = true;
                        b_survivors.push(c_idx);
                    }
                    R3aTrialClass::AuthenticRevert | R3aTrialClass::NonPositive => {
                        if matches!(class, R3aTrialClass::NonPositive) {
                            step_a_saw_nonpos[c_idx] = true;
                        }
                        st.ok = true;
                        let last_idx = k - 1;
                        if k >= 3 && last_idx != mid_idx {
                            let (amt, cd, val, gl, gp) =
                                prepared_cycles[c_idx].body.trial_spec(last_idx)?;
                            step_a3_specs.push((c_idx, last_idx, amt, cd, val, gl, gp));
                        } else {
                            st.pruned_stage = Some(WireMdbxR3aPrunedStage::StageA);
                        }
                    }
                }
            }
        }

        // Step A-3: fallback probe at `last_idx = len - 1` for cycles with `len >= 3` where
        // both `a0` and `a_{len/2}` reverted/non-positive.
        let mut step_a4_specs: Vec<(usize, usize, WireR3aAmount, Bytes, U256, u64, u128)> =
            Vec::new();
        if !step_a3_specs.is_empty() {
            let step_a3_results = run_trial_batch(&step_a3_specs);
            if concurrent_mutation.load(Ordering::Relaxed) {
                return Ok(make_concurrent_abort());
            }
            for (c_idx, last_idx, trial_last) in step_a3_results {
                let k = prepared_cycles[c_idx].body.coarse_len();
                let class = classify_r3a_trial(&trial_last);
                let st = &mut states[c_idx];
                st.coarse_slots[last_idx] = Some(trial_last);
                match class {
                    R3aTrialClass::InfraOrHaltError => {
                        st.ok = false;
                    }
                    R3aTrialClass::Positive(_) => {
                        st.ok = true;
                        b_survivors.push(c_idx);
                    }
                    R3aTrialClass::AuthenticRevert | R3aTrialClass::NonPositive => {
                        if matches!(class, R3aTrialClass::NonPositive) {
                            step_a_saw_nonpos[c_idx] = true;
                        }
                        st.ok = true;
                        // Smart P0-05 recovery: ONLY when at least one Step A probe executed cleanly
                        // as `NonPositive`, probe unprobed interior index `1` (never on static all-revert!).
                        if step_a_saw_nonpos[c_idx] && k >= 4 && st.coarse_slots[1].is_none() {
                            let (amt, cd, val, gl, gp) =
                                prepared_cycles[c_idx].body.trial_spec(1)?;
                            step_a4_specs.push((c_idx, 1, amt, cd, val, gl, gp));
                        } else {
                            st.pruned_stage = Some(WireMdbxR3aPrunedStage::StageA);
                        }
                    }
                }
            }
        }

        // Step A-4 (P0-05): interior recovery at index `1` for cycles that saw `NonPositive`.
        let mut step_a5_specs: Vec<(usize, usize, WireR3aAmount, Bytes, U256, u64, u128)> =
            Vec::new();
        if !step_a4_specs.is_empty() {
            let step_a4_results = run_trial_batch(&step_a4_specs);
            if concurrent_mutation.load(Ordering::Relaxed) {
                return Ok(make_concurrent_abort());
            }
            for (c_idx, idx1, trial1) in step_a4_results {
                let k = prepared_cycles[c_idx].body.coarse_len();
                let class = classify_r3a_trial(&trial1);
                let st = &mut states[c_idx];
                st.coarse_slots[idx1] = Some(trial1);
                match class {
                    R3aTrialClass::InfraOrHaltError => {
                        st.ok = false;
                    }
                    R3aTrialClass::Positive(_) => {
                        st.ok = true;
                        b_survivors.push(c_idx);
                    }
                    R3aTrialClass::AuthenticRevert | R3aTrialClass::NonPositive => {
                        st.ok = true;
                        if k >= 5 && st.coarse_slots[2].is_none() {
                            let (amt, cd, val, gl, gp) =
                                prepared_cycles[c_idx].body.trial_spec(2)?;
                            step_a5_specs.push((c_idx, 2, amt, cd, val, gl, gp));
                        } else {
                            st.pruned_stage = Some(WireMdbxR3aPrunedStage::StageA);
                        }
                    }
                }
            }
        }

        // Step A-5 (P0-05): interior recovery at index `2` (for `len >= 5` where `2` was unprobed
        // and index `1` was still not positive).
        if !step_a5_specs.is_empty() {
            let step_a5_results = run_trial_batch(&step_a5_specs);
            if concurrent_mutation.load(Ordering::Relaxed) {
                return Ok(make_concurrent_abort());
            }
            for (c_idx, idx2, trial2) in step_a5_results {
                let class = classify_r3a_trial(&trial2);
                let st = &mut states[c_idx];
                st.coarse_slots[idx2] = Some(trial2);
                match class {
                    R3aTrialClass::InfraOrHaltError => {
                        st.ok = false;
                    }
                    R3aTrialClass::Positive(_) => {
                        st.ok = true;
                        b_survivors.push(c_idx);
                    }
                    R3aTrialClass::AuthenticRevert | R3aTrialClass::NonPositive => {
                        st.ok = true;
                        st.pruned_stage = Some(WireMdbxR3aPrunedStage::StageA);
                    }
                }
            }
        }

        b_survivors.sort_unstable();

        // Dead frame fast return: NO cycle passed Step A -> return immediately!
        let finalize_resp = |states: Vec<CycleState>| {
            let l2_reads = self
                .state_db
                .metrics
                .load_l2_mdbx_reads()
                .saturating_sub(l2_before);
            let cycles: Vec<WireMdbxR3aCycleOutcome> = req
                .cycles
                .iter()
                .zip(states)
                .map(|(cyc, st)| {
                    // `trials_run` counts ONLY actually executed trials (excludes `not_run` placeholders).
                    let trials_run = st.trials.iter().filter(|t| !t.not_run).count() as u32;
                    WireMdbxR3aCycleOutcome {
                        id: cyc.id.clone(),
                        ok: st.ok,
                        trials: st.trials,
                        two_stage: Some(WireMdbxR3aTwoStageSummary {
                            pruned_stage: st.pruned_stage,
                            best: st.best,
                            fine_probes: st.fine_probes,
                            x_vertex: st.x_vertex,
                            trials_run: Some(trials_run),
                        }),
                    }
                })
                .collect();
            WireMdbxR3aResp {
                ok: true,
                stale_tip: false,
                state_masking_active: false,
                cancelled: false,
                fallback_reason: None,
                missing_code_bundle_ids: Vec::new(),
                cycles,
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
            }
        };

        if b_survivors.is_empty() {
            materialize_coarse_trials(&mut states, &prepared_cycles);
            return Ok(finalize_resp(states));
        }

        // -------------------------------------------------------------------
        // Step B-1: Surviving Cycles Coarse Grid + Adaptive Parallelism & Early-Break
        //           (Reuses every slot already executed in Step A; never re-runs them!)
        // -------------------------------------------------------------------
        let b1_cycles: Vec<usize> = b_survivors
            .iter()
            .copied()
            .filter(|&c_idx| {
                prepared_cycles[c_idx].body.coarse_len() > 1
                    && states[c_idx].coarse_slots.iter().any(|s| s.is_none())
            })
            .collect();

        if !b1_cycles.is_empty() {
            if b1_cycles.len() <= 2 {
                // Intra-cycle parallelism: fan out ONLY missing coarse amounts across Rayon cores
                // so 1-2 surviving cycles pay ~1 REVM round-trip without duplicating Step A work.
                let mut flat_b1: Vec<(usize, usize, WireR3aAmount, Bytes, U256, u64, u128)> =
                    Vec::new();
                for &c_idx in &b1_cycles {
                    let k = prepared_cycles[c_idx].body.coarse_len();
                    for t_idx in 0..k {
                        if states[c_idx].coarse_slots[t_idx].is_none() {
                            let (amt, cd, val, gl, gp) =
                                prepared_cycles[c_idx].body.trial_spec(t_idx)?;
                            flat_b1.push((c_idx, t_idx, amt, cd, val, gl, gp));
                        }
                    }
                }
                let flat_b1_out = run_trial_batch(&flat_b1);
                if concurrent_mutation.load(Ordering::Relaxed) {
                    return Ok(make_concurrent_abort());
                }

                // P0-06: Consume EVERY already-executed outcome from `ran_map` into `coarse_slots`!
                // Never discard an already-computed parallel trial or mislabel it as `not_run`
                // (still fail closed on infra/halt errors).
                let mut per_cyc: HashMap<usize, HashMap<usize, WireMdbxR3aTrialOutcome>> =
                    HashMap::with_capacity(b1_cycles.len());
                for (c_idx, t_idx, out) in flat_b1_out {
                    per_cyc.entry(c_idx).or_default().insert(t_idx, out);
                }
                for &c_idx in &b1_cycles {
                    let mut ran_map = per_cyc.remove(&c_idx).unwrap_or_default();
                    let st = &mut states[c_idx];
                    let k = st.coarse_slots.len();
                    for t_idx in 0..k {
                        if st.coarse_slots[t_idx].is_some() {
                            continue;
                        }
                        let Some(out) = ran_map.remove(&t_idx) else {
                            continue;
                        };
                        if matches!(classify_r3a_trial(&out), R3aTrialClass::InfraOrHaltError) {
                            st.ok = false;
                        }
                        st.coarse_slots[t_idx] = Some(out);
                    }
                }
            } else {
                // `b1_cycles.len() >= 3`: parallel across surviving cycles, serial ascending
                // scan inside each cycle (reusing Step A slots + post-peak early-break!).
                let existing_flags: Vec<(usize, Vec<Option<bool>>)> = b1_cycles
                    .iter()
                    .map(|&c_idx| {
                        let flags = states[c_idx]
                            .coarse_slots
                            .iter()
                            .map(|slot| {
                                slot.as_ref().map(|t| {
                                    matches!(classify_r3a_trial(t), R3aTrialClass::Positive(_))
                                })
                            })
                            .collect::<Vec<_>>();
                        let highest_known_pos = flags
                            .iter()
                            .enumerate()
                            .filter_map(|(i, f)| (*f == Some(true)).then_some(i))
                            .max()
                            .unwrap_or(0);
                        (highest_known_pos, flags)
                    })
                    .collect();

                let cyc_results: Vec<(usize, bool, Vec<(usize, WireMdbxR3aTrialOutcome)>)> =
                    run_bounded_parallel_with_init(
                        shared_hot_pool(),
                        b1_cycles.len(),
                        threads_used,
                        || state_db.open_batch_tx(&mode),
                        |batch_tx_res, idx| {
                            let c_idx = b1_cycles[idx];
                            let (highest_known_pos, ref known) = existing_flags[idx];
                            let meta = &prepared_cycles[c_idx];
                            let k = meta.body.coarse_len();
                            let batch_tx = match batch_tx_res {
                                Ok(opt) => opt.as_ref(),
                                Err(err) => {
                                    if matches!(err, StateDbError::ConcurrentMutation(_)) {
                                        concurrent_mutation.store(true, Ordering::Relaxed);
                                    }
                                    let first_missing =
                                        known.iter().position(|f| f.is_none()).unwrap_or(0);
                                    return (
                                        c_idx,
                                        false,
                                        vec![(
                                            first_missing,
                                            WireMdbxR3aTrialOutcome {
                                                amount: meta.body.amount_at(first_missing),
                                                ok: false,
                                                timed_out: false,
                                                not_run: true,
                                                evm_error: Some(format!("{err}")),
                                                exec: None,
                                            },
                                        )],
                                    );
                                }
                            };
                            let cyc = &req.cycles[c_idx];
                            let base_l0 = cycle_l0s[c_idx].as_ref().unwrap_or(&shared_l0);
                            let pre_bal = if cycle_l0s[c_idx].is_none() {
                                precomputed_pre_balances
                                    .get(&(
                                        cyc.profit_token,
                                        cyc.executor,
                                        cyc.owner,
                                        cyc.pre_balance_slot,
                                    ))
                                    .copied()
                            } else {
                                None
                            };
                            let mut cyc_ok = true;
                            let mut seen_positive = false;
                            let mut ran = Vec::with_capacity(k);
                            for t_idx in 0..k {
                                if let Some(is_pos) = known[t_idx] {
                                    if is_pos {
                                        seen_positive = true;
                                    }
                                    continue;
                                }
                                let (amt, cd, val, gl, gp) = match meta.body.trial_spec(t_idx) {
                                    Ok(spec) => spec,
                                    Err(e) => {
                                        cyc_ok = false;
                                        ran.push((
                                            t_idx,
                                            WireMdbxR3aTrialOutcome {
                                                amount: meta.body.amount_at(t_idx),
                                                ok: false,
                                                timed_out: false,
                                                not_run: true,
                                                evm_error: Some(e.to_string()),
                                                exec: None,
                                            },
                                        ));
                                        break;
                                    }
                                };
                                let out = Self::run_single_r3a_trial(
                                    &state_db,
                                    parent_hash,
                                    &mode,
                                    batch_tx,
                                    base_l0,
                                    pre_bal,
                                    chain_id,
                                    &block_env,
                                    profile,
                                    deadline,
                                    &concurrent_mutation,
                                    None,
                                    &fatal_infra,
                                    &amt,
                                    cyc.profit_token,
                                    cyc.executor,
                                    cyc.owner,
                                    cyc.pre_balance_slot,
                                    &cd,
                                    val,
                                    gl,
                                    gp,
                                );
                                match classify_r3a_trial(&out) {
                                    R3aTrialClass::InfraOrHaltError => {
                                        cyc_ok = false;
                                        ran.push((t_idx, out));
                                        break;
                                    }
                                    R3aTrialClass::AuthenticRevert | R3aTrialClass::NonPositive => {
                                        ran.push((t_idx, out));
                                        if seen_positive && t_idx > highest_known_pos {
                                            break;
                                        }
                                    }
                                    R3aTrialClass::Positive(_) => {
                                        seen_positive = true;
                                        ran.push((t_idx, out));
                                    }
                                }
                            }
                            (c_idx, cyc_ok, ran)
                        },
                    );

                if concurrent_mutation.load(Ordering::Relaxed) {
                    return Ok(make_concurrent_abort());
                }

                for (c_idx, cyc_ok, ran) in cyc_results {
                    let st = &mut states[c_idx];
                    if !cyc_ok {
                        st.ok = false;
                    }
                    for (t_idx, out) in ran {
                        st.coarse_slots[t_idx] = Some(out);
                    }
                }
            }
        }

        // Materialize all `0..K` coarse slots into ascending `st.trials` (with explicit
        // `not_run` outcomes for unexecuted tiers) and recompute `st.best_coarse_idx`/`st.best`.
        materialize_coarse_trials(&mut states, &prepared_cycles);

        // Helper computing Step B-2/B-3 bracket, executed set, positive points, and parabolic
        // `(x_vertex, y_peak)` estimate for any InlineTemplate survivor.
        struct FineBracketPlan {
            cur_lo: U256,
            cur_hi: U256,
            cur_best: U256,
            evaluated: HashSet<U256>,
            positives: Vec<(U256, U256)>,
            vertex_and_peak: Option<(U256, U256)>,
        }

        let build_fine_plan = |c_idx: usize, st: &CycleState| -> Option<FineBracketPlan> {
            let (Some(best_idx), Some(ref best)) = (st.best_coarse_idx, st.best.as_ref()) else {
                return None;
            };
            let PreparedCycleBody::Template { ref p16, .. } = prepared_cycles[c_idx].body else {
                return None;
            };
            let cyc = &req.cycles[c_idx];
            let coarse_len = prepared_cycles[c_idx].body.coarse_len();
            let cur_best = best.best_amount;
            if cur_best.is_zero() || coarse_len == 0 {
                return None;
            }
            let cur_lo = if best_idx > 0 {
                match st.trials[best_idx - 1].amount {
                    WireR3aAmount::U256(a) => a,
                    WireR3aAmount::Text(_) => cur_best / U256::from(3u64),
                }
            } else {
                cur_best / U256::from(3u64)
            };
            let mut cur_hi = if best_idx + 1 < coarse_len {
                match st.trials[best_idx + 1].amount {
                    WireR3aAmount::U256(a) => a,
                    WireR3aAmount::Text(_) => cur_best.saturating_mul(U256::from(3u64)),
                }
            } else {
                cur_best.saturating_mul(U256::from(3u64))
            };
            if !p16.is_empty() && cur_hi > U256::from(u128::MAX) {
                cur_hi = U256::from(u128::MAX);
            }
            if let Some(max_amt) = cyc.max_amount_in {
                if !max_amt.is_zero() && cur_hi > max_amt {
                    cur_hi = max_amt;
                }
            }

            let mut evaluated: HashSet<U256> = HashSet::with_capacity(coarse_len);
            let mut by_amt: BTreeMap<U256, U256> = BTreeMap::new();
            for t in st.trials.iter().take(coarse_len) {
                if t.not_run {
                    continue;
                }
                if let WireR3aAmount::U256(a) = t.amount {
                    evaluated.insert(a);
                    if !a.is_zero() {
                        if let R3aTrialClass::Positive(p) = classify_r3a_trial(t) {
                            by_amt
                                .entry(a)
                                .and_modify(|prev| {
                                    if p > *prev {
                                        *prev = p;
                                    }
                                })
                                .or_insert(p);
                        }
                    }
                }
            }
            let positives: Vec<(U256, U256)> = by_amt.into_iter().collect();
            let mut vertex_and_peak =
                estimate_parabolic_vertex_and_peak_u256(&positives, cur_lo, cur_hi, cur_best);
            if vertex_and_peak.is_none()
                && positives.len() == 1
                && best_idx + 1 < coarse_len
                && matches!(
                    classify_r3a_trial(&st.trials[best_idx + 1]),
                    R3aTrialClass::NonPositive
                )
            {
                if let (WireR3aAmount::U256(x2), Some(ex2)) = (
                    &st.trials[best_idx + 1].amount,
                    st.trials[best_idx + 1].exec.as_ref(),
                ) {
                    let neg_y2_abs = if ex2.gross_profit_negative {
                        ex2.gross_profit_abs
                    } else {
                        U256::ZERO
                    };
                    vertex_and_peak = estimate_signed_zero_anchored_peak_u256(
                        cur_best,
                        best.best_gross_abs,
                        *x2,
                        neg_y2_abs,
                        cur_lo,
                        cur_hi,
                    );
                }
            }
            Some(FineBracketPlan {
                cur_lo,
                cur_hi,
                cur_best,
                evaluated,
                positives,
                vertex_and_peak,
            })
        };

        // -------------------------------------------------------------------
        // Step B-2: Mathematically Proven Concave-Envelope Upper-Bound EV Gate
        //           + Parabolic Peak Potential Ranking for Step B-3 Top-K
        // -------------------------------------------------------------------
        let weth_address = ts_cfg.weth_address;
        let min_net_profit_wei = ts_cfg.min_net_profit_wei.unwrap_or(U256::ZERO);
        let basefee = U256::from(block_env.basefee);

        let mut b2_weth_candidates: Vec<(usize, SignedU256, U256)> = Vec::new();
        let mut b2_non_weth_candidates: Vec<usize> = Vec::new();
        let mut cached_fine_plans: HashMap<usize, FineBracketPlan> = HashMap::new();

        for &c_idx in &b_survivors {
            let st = &mut states[c_idx];
            if !st.ok {
                continue;
            }
            let (Some(best_idx), Some(ref best)) = (st.best_coarse_idx, st.best.as_ref()) else {
                continue;
            };
            let cyc = &req.cycles[c_idx];
            let is_weth = cyc.profit_token == weth_address;
            if is_weth {
                let gas_floor = compute_conservative_gas_floor_wei(
                    &st.trials,
                    best_idx,
                    best.best_gas_used,
                    basefee,
                    min_net_profit_wei,
                );
                let u_concave = compute_concave_upper_bound(&st.trials, best_idx);
                if let Some(u) = u_concave {
                    if u < gas_floor {
                        st.pruned_stage = Some(WireMdbxR3aPrunedStage::StageBEv);
                        continue;
                    }
                }
                if matches!(prepared_cycles[c_idx].body, PreparedCycleBody::Template { .. }) {
                    let plan = build_fine_plan(c_idx, st);
                    let est_peak = plan
                        .as_ref()
                        .and_then(|p| p.vertex_and_peak.map(|(_, yp)| yp))
                        .map(|yp| match u_concave {
                            Some(u) => yp.min(u),
                            None => yp,
                        })
                        .unwrap_or(best.best_gross_abs);
                    let rank_gross = best.best_gross_abs.max(est_peak);
                    let ev_rank = SignedU256::diff(rank_gross, gas_floor);
                    if let Some(p) = plan {
                        cached_fine_plans.insert(c_idx, p);
                    }
                    b2_weth_candidates.push((c_idx, ev_rank, best.best_gross_abs));
                }
            } else if matches!(prepared_cycles[c_idx].body, PreparedCycleBody::Template { .. }) {
                // Non-WETH profit tokens MUST fail open through Step B-2 AND Step B-3 top-K!
                b2_non_weth_candidates.push(c_idx);
            }
        }

        // -------------------------------------------------------------------
        // Step B-3: Cross-Cycle Top-K Parabolic Fine Search inside Rust (Same Call!)
        // -------------------------------------------------------------------
        let fine_top_k = ts_cfg
            .fine_top_k
            .map(usize::from)
            .unwrap_or(R3A_TWO_STAGE_DEFAULT_FINE_TOP_K);
        let fine_count = ts_cfg
            .fine_count
            .map(usize::from)
            .unwrap_or(R3A_TWO_STAGE_DEFAULT_FINE_COUNT)
            .min(R3A_TWO_STAGE_MAX_FINE_COUNT);

        if fine_count > 0 {
            let mut selected_for_fine: Vec<usize> = Vec::new();
            // Non-WETH surviving cycles NEVER get dropped by WETH top-K!
            selected_for_fine.extend(b2_non_weth_candidates);

            if fine_top_k > 0 && !b2_weth_candidates.is_empty() {
                b2_weth_candidates.sort_by(|(ia, eva, ra), (ib, evb, rb)| {
                    evb.cmp(eva).then_with(|| rb.cmp(ra)).then_with(|| ia.cmp(ib))
                });
                let sorted_indices: Vec<usize> =
                    b2_weth_candidates.iter().map(|(c_idx, _, _)| *c_idx).collect();
                let picked =
                    select_conflict_aware_weth_fine_indices(&sorted_indices, &req.cycles, fine_top_k);
                let picked_set: HashSet<usize> = picked.iter().copied().collect();
                selected_for_fine.extend(picked);
                for (c_idx, _, _) in b2_weth_candidates {
                    if !picked_set.contains(&c_idx) {
                        states[c_idx].pruned_stage = Some(WireMdbxR3aPrunedStage::StageBTopk);
                    }
                }
            }

            // Build fine probes for every selected InlineTemplate cycle.
            let mut flat_fine: Vec<(usize, usize, WireR3aAmount, Bytes, U256, u64, u128)> =
                Vec::new();
            for &c_idx in &selected_for_fine {
                let st = &mut states[c_idx];
                let PreparedCycleBody::Template {
                    ref p16,
                    ref p32,
                    ref min32,
                    ref template,
                    default_val,
                    default_gl,
                    default_gp,
                    ..
                } = prepared_cycles[c_idx].body
                else {
                    continue;
                };
                let Some(plan) = cached_fine_plans
                    .remove(&c_idx)
                    .or_else(|| build_fine_plan(c_idx, st))
                else {
                    continue;
                };

                let (x_vertex, probes) = select_parabolic_guided_probes_u256(
                    &plan.positives,
                    &plan.evaluated,
                    plan.cur_lo,
                    plan.cur_hi,
                    plan.cur_best,
                    fine_count,
                    plan.vertex_and_peak.map(|(v, _)| v),
                );
                st.x_vertex = x_vertex;
                st.fine_probes = probes.clone();

                for (f_idx, amt) in probes.into_iter().enumerate() {
                    let cd = patch_u128_u256_and_min_return(template, p16, p32, min32, amt)?;
                    flat_fine.push((
                        c_idx,
                        f_idx,
                        WireR3aAmount::U256(amt),
                        cd,
                        default_val,
                        default_gl,
                        default_gp,
                    ));
                }
            }

            if !flat_fine.is_empty() {
                let fine_outcomes = run_trial_batch(&flat_fine);
                if concurrent_mutation.load(Ordering::Relaxed) {
                    return Ok(make_concurrent_abort());
                }

                let mut per_cyc_fine: HashMap<usize, Vec<(usize, WireMdbxR3aTrialOutcome)>> =
                    HashMap::new();
                for (c_idx, f_idx, out) in fine_outcomes {
                    per_cyc_fine.entry(c_idx).or_default().push((f_idx, out));
                }
                for (c_idx, mut list) in per_cyc_fine {
                    list.sort_by_key(|(f_idx, _)| *f_idx);
                    let st = &mut states[c_idx];
                    for (_, out) in list {
                        match classify_r3a_trial(&out) {
                            R3aTrialClass::InfraOrHaltError => {
                                st.ok = false;
                            }
                            R3aTrialClass::Positive(g) => {
                                if let Some(ref mut best) = st.best {
                                    if g > best.best_gross_abs {
                                        let ex = out.exec.as_ref().expect("positive has exec");
                                        let best_amt = match &out.amount {
                                            WireR3aAmount::U256(a) => *a,
                                            WireR3aAmount::Text(_) => U256::ZERO,
                                        };
                                        *best = WireMdbxR3aBestSummary {
                                            best_amount: best_amt,
                                            best_gross_negative: false,
                                            best_gross_abs: g,
                                            best_gas_used: ex.gas_used,
                                            best_pre_balance: ex.pre_balance,
                                            best_post_balance: ex.post_balance,
                                        };
                                    }
                                }
                            }
                            R3aTrialClass::AuthenticRevert | R3aTrialClass::NonPositive => {}
                        }
                        st.trials.push(out);
                    }
                }
            }
        }

        Ok(finalize_resp(states))
    }

    fn price_dirty_edges_parallel(
        &self,
        req: &DirtyEdgeBatchRequest,
    ) -> Result<DirtyEdgeBatchResponse> {
        let parent_hash = parse_b256(&req.parent_hash)?;
        let (target_env, blob_base_fee) = json_target_env_to_wire(&req.target_env)?;
        let required_code_bundle_ids = req
            .required_code_bundle_ids
            .iter()
            .map(|id| json_bundle_id_to_wire(id))
            .collect();
        let mut shared_state_overrides = Vec::with_capacity(req.shared_state_overrides.len());
        for ov in &req.shared_state_overrides {
            shared_state_overrides.push(json_override_to_wire(ov)?);
        }
        let default_recorder_code_bundle_id = req
            .default_recorder_code_bundle_id
            .as_deref()
            .map(json_bundle_id_to_wire);
        let mut harness_addresses = Vec::with_capacity(req.harness_addresses.len());
        for a in &req.harness_addresses {
            harness_addresses.push(parse_address(a)?);
        }
        let mut edges = Vec::with_capacity(req.edges.len());
        for e in &req.edges {
            let mut extra_overrides = Vec::with_capacity(e.extra_overrides.len());
            for ov in &e.extra_overrides {
                extra_overrides.push(json_override_to_wire(ov)?);
            }
            edges.push(WireMdbxDirtyEdgeInput {
                id: if e.id.is_empty() {
                    None
                } else {
                    Some(e.id.clone())
                },
                from: parse_address(&e.from)?,
                to: parse_address(&e.to)?,
                data: Bytes::from(parse_hex_bytes(&e.data)?),
                value: e
                    .value
                    .as_deref()
                    .map(parse_u256)
                    .transpose()?
                    .unwrap_or(U256::ZERO),
                gas_limit: e.gas_limit,
                gas_price: e.gas_price,
                recorder: e.recorder.as_deref().map(parse_address).transpose()?,
                recorder_code_bundle_id: e
                    .recorder_code_bundle_id
                    .as_deref()
                    .map(json_bundle_id_to_wire),
                extra_overrides,
            });
        }
        let touched_accounts_aware = req.touched_accounts_aware.unwrap_or(false);
        let wire_req = WireMdbxDirtyEdgeReq {
            chain_id: req.chain_id,
            parent_hash,
            target_env,
            blob_base_fee,
            required_code_bundle_ids,
            shared_state_overrides,
            default_recorder_code_bundle_id,
            harness_addresses,
            edges,
            max_threads: req.max_threads,
            deadline_ms_from_now: req.deadline_ms_from_now,
            skip_witness: req.skip_witness.unwrap_or(false),
            touched_accounts_aware,
        };
        let resp = self.price_dirty_edges_parallel_detailed(&wire_req, touched_accounts_aware)?;
        Ok(DirtyEdgeBatchResponse {
            ok: resp.ok,
            stale_tip: resp.stale_tip.then_some(true),
            state_masking_active: resp.state_masking_active.then_some(true),
            fallback_reason: resp.fallback_reason,
            missing_code_bundle_ids: resp.missing_code_bundle_ids,
            threads_used: resp.threads_used as usize,
            results: resp
                .results
                .into_iter()
                .map(|det| {
                    let r = det.wire;
                    let can_emit_witness = r.ok
                        && !r.unwitnessed_account_read
                        && !r.witnessed_slots.is_empty()
                        && (r.status_ok || det.revert_witness_eligible);
                    let witnessed_slots = if can_emit_witness {
                        Some(
                            r.witnessed_slots
                                .into_iter()
                                .map(|(a, s)| (format!("{a:#x}"), format!("{s:#x}")))
                                .collect(),
                        )
                    } else {
                        None
                    };
                    let touched_accounts = if can_emit_witness && !det.touched_accounts.is_empty() {
                        Some(
                            det.touched_accounts
                                .into_iter()
                                .map(|a| format!("{a:#x}"))
                                .collect(),
                        )
                    } else {
                        None
                    };
                    DirtyEdgeProbeOutcomeOut {
                        id: r.id.unwrap_or_default(),
                        ok: r.ok,
                        status: if r.status_ok {
                            "0x1".to_string()
                        } else {
                            "0x0".to_string()
                        },
                        gas_used: format!("{:#x}", r.gas_used),
                        return_data: format!("0x{}", hex::encode(r.return_data.as_ref())),
                        error: r.error,
                        witnessed_slots,
                        touched_accounts,
                        unwitnessed_account_read: r.unwitnessed_account_read.then_some(true),
                        revert_witness_eligible: (can_emit_witness && det.revert_witness_eligible)
                            .then_some(true),
                    }
                })
                .collect(),
            l2_mdbx_reads: resp.l2_mdbx_reads,
            exec_ms: resp.exec_ms,
            cpu_time_us: resp.cpu_time_us,
            tx_open_count: resp.tx_open_count,
            tx_open_us: resp.tx_open_us,
        })
    }

    /// Binary wire core entry point respecting `req.touched_accounts_aware` (MSG 11 bit 6)
    /// and emitting `touched_accounts` + `revert_witness_eligible` on MSG 12 (P0-04).
    /// When `req.touched_accounts_aware == false`, enforces G4 fail-closed on Reverts touching
    /// any non-harness `basic_ref`.
    pub fn price_dirty_edges_parallel_core(
        &self,
        req: &WireMdbxDirtyEdgeReq,
    ) -> Result<WireMdbxDirtyEdgeResp> {
        let det = self.price_dirty_edges_parallel_detailed(req, req.touched_accounts_aware)?;
        Ok(WireMdbxDirtyEdgeResp {
            ok: det.ok,
            stale_tip: det.stale_tip,
            state_masking_active: det.state_masking_active,
            fallback_reason: det.fallback_reason,
            missing_code_bundle_ids: det.missing_code_bundle_ids,
            threads_used: det.threads_used,
            results: det.results.into_iter().map(|d| d.wire).collect(),
            l2_mdbx_reads: det.l2_mdbx_reads,
            exec_ms: det.exec_ms,
        })
    }

    /// Full dirty-edge probe execution supporting:
    /// - Zero-copy `Arc<CodeBundleMap>` & borrowed `&default_rec_bc` (zero `150x` `Bytecode` cloning)
    /// - Strict `feeRecipient` isolation (never shares across feeRecipients — P0-01)
    /// - Deterministic Revert Witness 3 Guardrails + G4 Anti-Poisoning (`touched_accounts`)
    /// - Per-worker reusable `DirtyEvm` + `CacheDB` + `RecordedSlotReads` with ZERO `evm.finalize()`
    /// - Unified 4-core co-hosted pool routing (P0-05)
    pub fn price_dirty_edges_parallel_detailed(
        &self,
        req: &WireMdbxDirtyEdgeReq,
        touched_accounts_aware: bool,
    ) -> Result<DirtyEdgeDetailedResp> {
        self.price_dirty_edges_parallel_detailed_with_cancel_and_diff(
            req,
            None,
            touched_accounts_aware,
            None,
        )
    }

    /// Cancellable variant of [`Self::price_dirty_edges_parallel_detailed`] with optional direct
    /// [`CanonicalStateDiff`] overlay (`C11`).
    ///
    /// When `cancel_flag` flips `true` mid-batch, workers stop grabbing new edges immediately and
    /// return `ok = false, cancelled = true, fallback_reason = Some("cancelled")` while preserving
    /// ALL already-completed probe outcomes at their exact edge indices in `results` (unstarted
    /// edges carry `wire.ok = false, wire.error = Some("cancelled")`) so callers can still commit
    /// every completed witness into `NativeWitnessQuoteCache` before preempting!
    pub fn price_dirty_edges_parallel_detailed_with_cancel_and_diff(
        &self,
        req: &WireMdbxDirtyEdgeReq,
        state_diff: Option<&CanonicalStateDiff>,
        touched_accounts_aware: bool,
        cancel_flag: Option<&AtomicBool>,
    ) -> Result<DirtyEdgeDetailedResp> {
        let is_bulk = req.skip_witness;
        if is_bulk {
            run_on_bulk_pool(|| {
                self.price_dirty_edges_parallel_detailed_inner(
                    req,
                    state_diff,
                    touched_accounts_aware,
                    cancel_flag,
                )
            })
        } else {
            let _hot_guard = HotInFlightGuard::enter();
            run_on_hot_pool(|| {
                self.price_dirty_edges_parallel_detailed_inner(
                    req,
                    state_diff,
                    touched_accounts_aware,
                    cancel_flag,
                )
            })
        }
    }

    fn price_dirty_edges_parallel_detailed_inner(
        &self,
        req: &WireMdbxDirtyEdgeReq,
        state_diff: Option<&CanonicalStateDiff>,
        touched_accounts_aware: bool,
        cancel_flag: Option<&AtomicBool>,
    ) -> Result<DirtyEdgeDetailedResp> {
        let is_bulk = req.skip_witness;
        let started = Instant::now();
        let batch_acc = BatchExecAccumulator::default();
        if is_cancelled(cancel_flag) {
            return Ok(DirtyEdgeDetailedResp {
                ok: false,
                stale_tip: false,
                state_masking_active: false,
                cancelled: true,
                fallback_reason: Some("cancelled".to_string()),
                missing_code_bundle_ids: Vec::new(),
                threads_used: 0,
                results: Vec::new(),
                l2_mdbx_reads: 0,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                cpu_time_us: 0,
                tx_open_count: 0,
                tx_open_us: 0,
            });
        }
        let parent_hash = req.parent_hash;
        let (block_env, profile) = build_block_env_wire(&req.target_env, req.blob_base_fee)?;
        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms));
        let l2_before = self.state_db.metrics.load_l2_mdbx_reads();

        let mode = match self.state_db.verify_tip_for_parent(parent_hash) {
            Ok(m) => m,
            Err(e) if is_fatal_state_db_infra_err(&e) => {
                return Err(format_state_db_err(&e));
            }
            Err(e) => {
                let (stale_tip, state_masking_active, reason) = classify_verify_err(e);
                return Ok(DirtyEdgeDetailedResp {
                    ok: false,
                    stale_tip: stale_tip.unwrap_or(false),
                    state_masking_active: state_masking_active.unwrap_or(false),
                    cancelled: false,
                    fallback_reason: Some(reason),
                    missing_code_bundle_ids: Vec::new(),
                    threads_used: 0,
                    results: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                    cpu_time_us: 0,
                    tx_open_count: 0,
                    tx_open_us: 0,
                });
            }
        };

        // Hoist `Arc<BlockReadCache>` ONCE per batch instead of acquiring `RwLock::read()` 150-220x (`C11`)!
        let hoisted_block_cache = self
            .state_db
            .block_cache_for_verified_mode(parent_hash, &mode);

        let initial_cap = req.shared_state_overrides.len()
            + state_diff.map_or(0, |d| d.accounts.len());
        let mut shared_l0 = L0Overlay::with_capacity(initial_cap);
        let mut missing_bundles = Vec::new();
        let bundle_snapshot = self.snapshot_code_bundles();
        for req_id in &req.required_code_bundle_ids {
            let norm = req_id.normalized_string();
            if !bundle_snapshot.contains_key(&norm) {
                missing_bundles.push(norm);
            }
        }
        if let Some(ref def_rec) = req.default_recorder_code_bundle_id {
            let norm = def_rec.normalized_string();
            if !bundle_snapshot.contains_key(&norm) {
                missing_bundles.push(norm);
            }
        }
        apply_wire_overrides_to_l0(
            &mut shared_l0,
            &req.shared_state_overrides,
            &bundle_snapshot,
            &mut missing_bundles,
        )?;
        if let Some(diff) = state_diff {
            shared_l0
                .apply_canonical_state_diff(diff)
                .map_err(|e| format_state_db_err(&e))?;
        }

        // Only explicit caller-supplied `harness_addresses` (plus per-edge `from` and `recorder`)
        // are excluded from TrackingDb; never infer harness from untrusted stateDiff slots.
        let batch_harness_addrs = &req.harness_addresses;

        struct PreparedEdge<'a> {
            edge: &'a WireMdbxDirtyEdgeInput,
            gas_price: u128,
            /// Borrowed directly from `&bundle_snapshot` (`&default_rec_bc`) — zero `Bytecode` cloning!
            recorder_code: Option<(Address, B256, &'a Bytecode)>,
            extra_l0_idx: Option<usize>,
        }

        let default_rec_bc: Option<(B256, &Bytecode)> = req
            .default_recorder_code_bundle_id
            .as_ref()
            .and_then(|id| bundle_snapshot.get(&id.normalized_string()))
            .map(|(h, bc)| (*h, bc));

        let mut prepared = Vec::with_capacity(req.edges.len());
        let mut extra_l0s: Vec<(L0Overlay, bool)> = Vec::new();
        for edge in &req.edges {
            let gas_price = u128::from(edge.gas_price.unwrap_or(block_env.basefee));

            let recorder_code = if let Some(rec_addr) = edge.recorder {
                let bc: Option<(B256, &Bytecode)> = if let Some(ref bid) = edge.recorder_code_bundle_id {
                    let norm = bid.normalized_string();
                    match bundle_snapshot.get(&norm) {
                        Some((h, bc)) => Some((*h, bc)),
                        None => {
                            missing_bundles.push(norm);
                            None
                        }
                    }
                } else {
                    default_rec_bc
                };
                bc.map(|(h, b)| (rec_addr, h, b))
            } else {
                None
            };

            let extra_l0_idx = if !edge.extra_overrides.is_empty() {
                let mut l0 = shared_l0.clone();
                apply_wire_overrides_to_l0(
                    &mut l0,
                    &edge.extra_overrides,
                    &bundle_snapshot,
                    &mut missing_bundles,
                )?;
                let has_ns = l0.accounts.values().any(|ov| {
                    ov.balance.is_some()
                        || ov.nonce.is_some()
                        || ov.code.is_some()
                        || ov.state_clear
                });
                let idx = extra_l0s.len();
                extra_l0s.push((l0, has_ns));
                Some(idx)
            } else {
                None
            };

            prepared.push(PreparedEdge {
                edge,
                gas_price,
                recorder_code,
                extra_l0_idx,
            });
        }

        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Ok(DirtyEdgeDetailedResp {
                ok: false,
                stale_tip: false,
                state_masking_active: false,
                cancelled: false,
                fallback_reason: Some("missing_code_bundle".to_string()),
                missing_code_bundle_ids: missing_bundles,
                threads_used: 0,
                results: Vec::new(),
                l2_mdbx_reads: 0,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                cpu_time_us: 0,
                tx_open_count: 0,
                tx_open_us: 0,
            });
        }

        // Hoist `l0_has_non_harness_non_storage_override` ONCE per batch (`C11`):
        // if every non-storage override in `shared_l0` is strictly on an address that is harness
        // for ALL edges in this batch, skip `shared_l0.accounts.get(&addr)` on every non-harness
        // `basic_ref` / `storage_ref` (always `false` on live WS frames!).
        let common_owner: Option<Address> = prepared
            .first()
            .map(|p| p.edge.from)
            .filter(|first| prepared.iter().all(|p| p.edge.from == *first));
        let common_recorder: Option<Address> = prepared
            .first()
            .and_then(|p| p.edge.recorder)
            .filter(|first| prepared.iter().all(|p| p.edge.recorder == Some(*first)));
        let shared_l0_has_non_harness_non_storage_override =
            shared_l0.accounts.iter().any(|(addr, ov)| {
                let always_harness = batch_harness_addrs.contains(addr)
                    || common_owner == Some(*addr)
                    || common_recorder == Some(*addr);
                !always_harness
                    && (ov.balance.is_some()
                        || ov.nonce.is_some()
                        || ov.code.is_some()
                        || ov.state_clear)
            });

        let chain_id = req.chain_id;
        let state_db = Arc::clone(&self.state_db);
        let pool_cap = if is_bulk {
            self.bulk_threads
        } else {
            self.hot_threads
        };
        let threads_used = req.max_threads.unwrap_or(pool_cap).clamp(1, pool_cap);

        /// Zero-`unsafe`, per-worker reusable `DatabaseRef` combining fast `foldhash`
        /// read-through caching (strictly BELOW witness recording!) with reusable
        /// `RecordedSlotReads` (`C11`).
        struct DirtyWorkerDb<'a> {
            state_db: &'a StateDb,
            parent_hash: B256,
            mode: VerifiedReadMode,
            shared_l0: &'a L0Overlay,
            shared_l0_has_non_harness_non_storage_override: bool,
            extra_l0s: &'a [(L0Overlay, bool)],
            batch_tx: Option<&'a MdbxBatchTx<'a>>,
            block_cache: Option<Arc<BlockReadCache>>,
            batch_harness_addrs: &'a [Address],
            skip_witness: bool,
            active_extra_l0_idx: Cell<Option<usize>>,
            active_harness_owner: Cell<Address>,
            active_harness_recorder: Cell<Option<Address>>,
            shared_accounts: RefCell<AddressHashMap<Option<AccountInfo>>>,
            shared_storages: RefCell<FastHashMap<(Address, U256), U256>>,
            shared_bytecodes: RefCell<B256HashMap<Bytecode>>,
            shared_block_hashes: RefCell<FastHashMap<u64, B256>>,
            recorded: RefCell<RecordedSlotReads>,
        }

        impl<'a> DirtyWorkerDb<'a> {
            #[inline]
            fn new(
                state_db: &'a StateDb,
                parent_hash: B256,
                mode: VerifiedReadMode,
                shared_l0: &'a L0Overlay,
                shared_l0_has_non_harness_non_storage_override: bool,
                extra_l0s: &'a [(L0Overlay, bool)],
                batch_tx: Option<&'a MdbxBatchTx<'a>>,
                block_cache: Option<Arc<BlockReadCache>>,
                batch_harness_addrs: &'a [Address],
                skip_witness: bool,
            ) -> Self {
                Self {
                    state_db,
                    parent_hash,
                    mode,
                    shared_l0,
                    shared_l0_has_non_harness_non_storage_override,
                    extra_l0s,
                    batch_tx,
                    block_cache,
                    batch_harness_addrs,
                    skip_witness,
                    active_extra_l0_idx: Cell::new(None),
                    active_harness_owner: Cell::new(Address::ZERO),
                    active_harness_recorder: Cell::new(None),
                    shared_accounts: RefCell::new(AddressHashMap::with_capacity_and_hasher(
                        64,
                        Default::default(),
                    )),
                    shared_storages: RefCell::new(FastHashMap::with_capacity_and_hasher(
                        256,
                        Default::default(),
                    )),
                    shared_bytecodes: RefCell::new(B256HashMap::with_capacity_and_hasher(
                        32,
                        Default::default(),
                    )),
                    shared_block_hashes: RefCell::new(FastHashMap::with_capacity_and_hasher(
                        4,
                        Default::default(),
                    )),
                    recorded: RefCell::new(RecordedSlotReads::new()),
                }
            }

            #[inline]
            fn prepare_edge(
                &self,
                extra_l0_idx: Option<usize>,
                harness_owner: Address,
                harness_recorder: Option<Address>,
            ) {
                self.active_extra_l0_idx.set(extra_l0_idx);
                self.active_harness_owner.set(harness_owner);
                self.active_harness_recorder.set(harness_recorder);
                if !self.skip_witness {
                    self.recorded.borrow_mut().reset();
                }
            }

            #[inline]
            fn take_recorded(&self) -> Option<TrackingOutcome> {
                if self.skip_witness {
                    None
                } else {
                    Some(self.recorded.borrow_mut().take_outcome_keep_capacity())
                }
            }

            #[inline]
            fn active_extra(&self) -> Option<&'a (L0Overlay, bool)> {
                let idx = self.active_extra_l0_idx.get()?;
                self.extra_l0s.get(idx)
            }

            #[inline]
            fn is_harness(&self, addr: Address) -> bool {
                addr == self.active_harness_owner.get()
                    || self.active_harness_recorder.get() == Some(addr)
                    || self.batch_harness_addrs.contains(&addr)
            }

            #[inline]
            fn has_non_storage_override(&self, addr: Address) -> bool {
                if let Some((extra_l0, extra_has_ns)) = self.active_extra() {
                    *extra_has_ns && l0_has_non_storage_override_for_addr(extra_l0, addr)
                } else {
                    self.shared_l0_has_non_harness_non_storage_override
                        && l0_has_non_storage_override_for_addr(self.shared_l0, addr)
                }
            }

            #[inline]
            fn view_for<'b>(&'b self, l0: &'b L0Overlay) -> StateDbView<'b> {
                self.state_db.view_with_verified_mode_tx_and_cache(
                    self.parent_hash,
                    self.mode.clone(),
                    l0,
                    self.batch_tx,
                    self.block_cache.clone(),
                )
            }
        }

        impl DatabaseRef for DirtyWorkerDb<'_> {
            type Error = StateDbError;

            #[inline]
            fn basic_ref(
                &self,
                address: Address,
            ) -> std::result::Result<Option<AccountInfo>, Self::Error> {
                let res = if let Some((extra_l0, _)) = self.active_extra() {
                    self.view_for(extra_l0).basic_ref(address)?
                } else {
                    let cached = self.shared_accounts.borrow().get(&address).cloned();
                    if let Some(hit) = cached {
                        hit
                    } else {
                        let val = self.view_for(self.shared_l0).basic_ref(address)?;
                        self.shared_accounts
                            .borrow_mut()
                            .insert(address, val.clone());
                        val
                    }
                };
                if !self.skip_witness {
                    let mut rec = self.recorded.borrow_mut();
                    if self.is_harness(address) {
                        if let Some(ref info) = res {
                            if info.code_hash != KECCAK_EMPTY && info.code_hash != B256::ZERO {
                                rec.harness_code_hashes.insert(info.code_hash);
                            }
                        }
                    } else {
                        rec.any_non_harness_basic_read = true;
                        if self.has_non_storage_override(address) {
                            rec.fail_closed();
                        } else if !rec.unwitnessed_account_read {
                            rec.record_touched_account(address);
                            if !rec.unwitnessed_account_read {
                                if let Some(ref info) = res {
                                    if info.code_hash != KECCAK_EMPTY
                                        && info.code_hash != B256::ZERO
                                    {
                                        rec.non_harness_code_hashes.insert(info.code_hash);
                                    }
                                }
                            }
                        }
                    }
                }
                Ok(res)
            }

            #[inline]
            fn code_by_hash_ref(
                &self,
                code_hash: B256,
            ) -> std::result::Result<Bytecode, Self::Error> {
                let code = if let Some((extra_l0, _)) = self.active_extra() {
                    self.view_for(extra_l0).code_by_hash_ref(code_hash)?
                } else {
                    let cached = self.shared_bytecodes.borrow().get(&code_hash).cloned();
                    if let Some(hit) = cached {
                        hit
                    } else {
                        let val = self.view_for(self.shared_l0).code_by_hash_ref(code_hash)?;
                        self.shared_bytecodes
                            .borrow_mut()
                            .insert(code_hash, val.clone());
                        val
                    }
                };
                if !self.skip_witness && code_hash != KECCAK_EMPTY && code_hash != B256::ZERO {
                    let mut rec = self.recorded.borrow_mut();
                    if !rec.unwitnessed_account_read
                        && !rec.non_harness_code_hashes.contains(&code_hash)
                        && !rec.harness_code_hashes.contains(&code_hash)
                    {
                        rec.fail_closed();
                    }
                }
                Ok(code)
            }

            #[inline]
            fn storage_ref(
                &self,
                address: Address,
                index: U256,
            ) -> std::result::Result<U256, Self::Error> {
                let val = if let Some((extra_l0, _)) = self.active_extra() {
                    self.view_for(extra_l0).storage_ref(address, index)?
                } else {
                    let cached = self
                        .shared_storages
                        .borrow()
                        .get(&(address, index))
                        .copied();
                    if let Some(hit) = cached {
                        hit
                    } else {
                        let v = self.view_for(self.shared_l0).storage_ref(address, index)?;
                        self.shared_storages
                            .borrow_mut()
                            .insert((address, index), v);
                        v
                    }
                };
                if !self.skip_witness && !self.is_harness(address) {
                    let mut rec = self.recorded.borrow_mut();
                    if !rec.unwitnessed_account_read {
                        if self.has_non_storage_override(address) {
                            rec.fail_closed();
                        } else {
                            rec.record_touched_account(address);
                            if !rec.unwitnessed_account_read && rec.seen.insert((address, index)) {
                                if rec.slots.len() >= MAX_WITNESSED_SLOTS {
                                    rec.fail_closed();
                                } else {
                                    rec.slots
                                        .push((address, B256::from(index.to_be_bytes::<32>())));
                                }
                            }
                        }
                    }
                }
                Ok(val)
            }

            #[inline]
            fn block_hash_ref(&self, number: u64) -> std::result::Result<B256, Self::Error> {
                if !self.skip_witness {
                    self.recorded.borrow_mut().fail_closed();
                }
                if let Some((extra_l0, _)) = self.active_extra() {
                    return self.view_for(extra_l0).block_hash_ref(number);
                }
                if let Some(&hit) = self.shared_block_hashes.borrow().get(&number) {
                    return Ok(hit);
                }
                let val = self.view_for(self.shared_l0).block_hash_ref(number)?;
                self.shared_block_hashes.borrow_mut().insert(number, val);
                Ok(val)
            }
        }

        let skip_witness = req.skip_witness;
        let concurrent_mutation = AtomicBool::new(false);
        let bulk_timed_out = AtomicBool::new(false);
        let fatal_infra = FatalInfraTracker::new();

        let make_fail_outcome = |edge: &WireMdbxDirtyEdgeInput, error: String| {
            DirtyEdgeDetailedOutcome {
                wire: WireMdbxDirtyEdgeOutcome {
                    id: edge.id.clone(),
                    ok: false,
                    status_ok: false,
                    gas_used: 0,
                    return_data: Bytes::new(),
                    error: Some(ensure_non_empty_reason("mdbx_read_txn_error", error)),
                    witnessed_slots: Vec::new(),
                    touched_accounts: Vec::new(),
                    unwitnessed_account_read: true,
                    revert_witness_eligible: false,
                },
                touched_accounts: Vec::new(),
                any_non_harness_basic_read: false,
                revert_witness_eligible: false,
            }
        };

        let run_edge_on_evm = |evm_opt: &mut Option<DirtyEvm<CacheDB<DirtyWorkerDb<'_>>>>,
                               batch_tx_err: Option<&StateDbError>,
                               edge_idx: usize|
         -> DirtyEdgeDetailedOutcome {
            #[cfg(test)]
            if edge_idx == 0 {
                let name = std::thread::current().name().unwrap_or("").to_string();
                if is_bulk {
                    let cell = LAST_BULK_DIRTY_EDGE_WORKER_THREAD
                        .get_or_init(|| Mutex::new(String::new()));
                    *cell.lock().unwrap_or_else(|e| e.into_inner()) = name;
                } else {
                    let cell =
                        LAST_DIRTY_EDGE_WORKER_THREAD.get_or_init(|| Mutex::new(String::new()));
                    *cell.lock().unwrap_or_else(|e| e.into_inner()) = name;
                    LAST_DIRTY_EDGE_HOT_IN_FLIGHT
                        .store(HOT_IN_FLIGHT.load(Ordering::Acquire), Ordering::Release);
                }
            }
            let prep = &prepared[edge_idx];
            let edge = prep.edge;
            if concurrent_mutation.load(Ordering::Relaxed) {
                return make_fail_outcome(edge, "concurrent_mdbx_commit".to_string());
            }
            if fatal_infra.is_triggered() {
                return make_fail_outcome(edge, "mdbx_infra_error".to_string());
            }
            if let Some(err) = batch_tx_err {
                if matches!(err, StateDbError::ConcurrentMutation(_)) {
                    concurrent_mutation.store(true, Ordering::Relaxed);
                } else {
                    fatal_infra.record_state_db_err(err);
                }
                return make_fail_outcome(edge, format_state_db_err(err));
            }
            if deadline.is_some_and(|d| Instant::now() >= d) {
                if is_bulk {
                    bulk_timed_out.store(true, Ordering::Release);
                    return make_fail_outcome(edge, "deadline_expired".to_string());
                }
                return make_fail_outcome(edge, "timeout".to_string());
            }
            let evm = evm_opt.as_mut().expect("evm initialized when batch_tx Ok");
            evm.ctx.journaled_state.database.db.prepare_edge(
                prep.extra_l0_idx,
                edge.from,
                edge.recorder,
            );
            let exec_res = execute_dirty_edge_tx_reused(
                evm,
                prep.recorder_code,
                edge,
                prep.gas_price,
                chain_id,
            );
            let recorded_opt = evm.ctx.journaled_state.database.db.take_recorded();

            match exec_res {
                Ok(exec_result) => {
                    let gas_used = exec_result.tx_gas_used();
                    match &exec_result {
                        ExecutionResult::Success { output, .. } => {
                            let (
                                witnessed_slots,
                                touched_accounts,
                                unwitnessed_account_read,
                                any_non_harness_basic_read,
                            ) = match recorded_opt {
                                Some(rec) if !rec.unwitnessed_account_read => (
                                    rec.witnessed_slots,
                                    rec.touched_accounts,
                                    false,
                                    rec.any_non_harness_basic_read,
                                ),
                                Some(rec) => (
                                    Vec::new(),
                                    Vec::new(),
                                    true,
                                    rec.any_non_harness_basic_read,
                                ),
                                None => (Vec::new(), Vec::new(), true, false),
                            };
                            let wire_touched = if !unwitnessed_account_read
                                && !witnessed_slots.is_empty()
                            {
                                touched_accounts.clone()
                            } else {
                                Vec::new()
                            };
                            DirtyEdgeDetailedOutcome {
                                wire: WireMdbxDirtyEdgeOutcome {
                                    id: edge.id.clone(),
                                    ok: true,
                                    status_ok: true,
                                    gas_used,
                                    return_data: output.data().clone(),
                                    error: None,
                                    witnessed_slots,
                                    touched_accounts: wire_touched,
                                    unwitnessed_account_read,
                                    revert_witness_eligible: false,
                                },
                                touched_accounts,
                                any_non_harness_basic_read,
                                revert_witness_eligible: false,
                            }
                        }
                        // Deterministic Revert Witness 3 Guardrails + G4 Anti-Poisoning:
                        ExecutionResult::Revert { output, .. } => {
                            let (
                                witnessed_slots,
                                touched_accounts,
                                unwitnessed_account_read,
                                any_non_harness_basic_read,
                                revert_witness_eligible,
                            ) = match recorded_opt {
                                Some(rec) => {
                                    let guardrail_2_ok = !rec.unwitnessed_account_read
                                        && !rec.witnessed_slots.is_empty();
                                    let guardrail_3_ok = if touched_accounts_aware {
                                        !rec.touched_accounts.is_empty()
                                    } else {
                                        !rec.any_non_harness_basic_read
                                    };
                                    if guardrail_2_ok && guardrail_3_ok {
                                        (
                                            rec.witnessed_slots,
                                            rec.touched_accounts,
                                            false,
                                            rec.any_non_harness_basic_read,
                                            true,
                                        )
                                    } else {
                                        (
                                            Vec::new(),
                                            Vec::new(),
                                            true,
                                            rec.any_non_harness_basic_read,
                                            false,
                                        )
                                    }
                                }
                                None => (Vec::new(), Vec::new(), true, false, false),
                            };
                            let wire_touched = touched_accounts.clone();
                            DirtyEdgeDetailedOutcome {
                                wire: WireMdbxDirtyEdgeOutcome {
                                    id: edge.id.clone(),
                                    ok: true,
                                    status_ok: false,
                                    gas_used,
                                    return_data: output.clone(),
                                    error: Some("revert".to_string()),
                                    witnessed_slots,
                                    touched_accounts: wire_touched,
                                    unwitnessed_account_read,
                                    revert_witness_eligible,
                                },
                                touched_accounts,
                                any_non_harness_basic_read,
                                revert_witness_eligible,
                            }
                        }
                        // Guardrail 1: Halt / OOG NEVER produces a cacheable witness!
                        ExecutionResult::Halt { reason, .. } => DirtyEdgeDetailedOutcome {
                            wire: WireMdbxDirtyEdgeOutcome {
                                id: edge.id.clone(),
                                ok: true,
                                status_ok: false,
                                gas_used,
                                return_data: Bytes::new(),
                                error: Some(format!("halt: {reason:?}")),
                                witnessed_slots: Vec::new(),
                                touched_accounts: Vec::new(),
                                unwitnessed_account_read: true,
                                revert_witness_eligible: false,
                            },
                            touched_accounts: Vec::new(),
                            any_non_harness_basic_read: true,
                            revert_witness_eligible: false,
                        },
                    }
                }
                Err(err) => {
                    if matches!(
                        err,
                        EVMError::Database(StateDbError::ConcurrentMutation(_))
                    ) {
                        concurrent_mutation.store(true, Ordering::Relaxed);
                    } else if let EVMError::Database(ref db_err) = err {
                        fatal_infra.record_state_db_err(db_err);
                    }
                    make_fail_outcome(edge, format_evm_err(&err))
                }
            }
        };

        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        enum BatchAbortReason {
            None,
            Cancelled,
            DeadlineExpired,
        }

        let (results, abort_reason): (Vec<DirtyEdgeDetailedOutcome>, BatchAbortReason) =
            if prepared.is_empty() {
                (
                    Vec::new(),
                    if is_cancelled(cancel_flag) {
                        BatchAbortReason::Cancelled
                    } else {
                        BatchAbortReason::None
                    },
                )
            } else if is_bulk {
                // Chunked bulk execution on `shared_bulk_pool()` (max 2 threads), releasing
                // MDBX RO txn BEFORE every `HOT_IDLE_CV` yield and every 4-probe chunk (ARCH-07).
                // C12.0: Check deadline BEFORE claiming each chunk and upon `HOT_IDLE_CV` yield
                // expiry so expired deadlines exit cleanly with ZERO busy-spin and remain strictly
                // distinct from `Cancelled`.
                let workers = threads_used.clamp(1, bulk_pool_threads()).min(prepared.len());
                let next_idx = AtomicUsize::new(0);
                let slots: Vec<Mutex<Option<DirtyEdgeDetailedOutcome>>> =
                    (0..prepared.len()).map(|_| Mutex::new(None)).collect();
                shared_bulk_pool().install(|| {
                    rayon::scope(|s| {
                        for _ in 0..workers {
                            s.spawn(|_| {
                                let _cpu_guard = WorkerCpuGuard::enter(&batch_acc);
                                'outer: loop {
                                    if is_cancelled(cancel_flag) {
                                        break 'outer;
                                    }
                                    if bulk_timed_out.load(Ordering::Acquire)
                                        || deadline.is_some_and(|d| Instant::now() >= d)
                                    {
                                        bulk_timed_out.store(true, Ordering::Release);
                                        break 'outer;
                                    }
                                    if pause_bulk_if_hot_in_flight(deadline) {
                                        bulk_timed_out.store(true, Ordering::Release);
                                        break 'outer;
                                    }
                                    if is_cancelled(cancel_flag) {
                                        break 'outer;
                                    }
                                    if bulk_timed_out.load(Ordering::Acquire)
                                        || deadline.is_some_and(|d| Instant::now() >= d)
                                    {
                                        bulk_timed_out.store(true, Ordering::Release);
                                        break 'outer;
                                    }
                                    let start = next_idx
                                        .fetch_add(BULK_YIELD_CHUNK_SIZE, Ordering::Relaxed);
                                    if start >= prepared.len() {
                                        break 'outer;
                                    }
                                    let end = (start + BULK_YIELD_CHUNK_SIZE).min(prepared.len());
                                    // Open chunk-scoped `MdbxBatchTx` + reusable `DirtyEvm`, dropping
                                    // immediately if `HOT_IN_FLIGHT` rises mid-chunk or at chunk end!
                                    let mut idx = start;
                                    while idx < end {
                                        if is_cancelled(cancel_flag) {
                                            break 'outer;
                                        }
                                        if bulk_timed_out.load(Ordering::Acquire)
                                            || deadline.is_some_and(|d| Instant::now() >= d)
                                        {
                                            bulk_timed_out.store(true, Ordering::Release);
                                            break 'outer;
                                        }
                                        if is_hot_in_flight() {
                                            if pause_bulk_if_hot_in_flight(deadline) {
                                                bulk_timed_out.store(true, Ordering::Release);
                                                break 'outer;
                                            }
                                            continue;
                                        }
                                        let batch_tx_res =
                                            open_batch_tx_accounted(&state_db, &mode, &batch_acc);
                                        let mut evm_opt = match &batch_tx_res {
                                            Ok(opt) => {
                                                let wdb = DirtyWorkerDb::new(
                                                    &state_db,
                                                    parent_hash,
                                                    mode.clone(),
                                                    &shared_l0,
                                                    shared_l0_has_non_harness_non_storage_override,
                                                    &extra_l0s,
                                                    opt.as_ref(),
                                                    hoisted_block_cache.clone(),
                                                    batch_harness_addrs,
                                                    skip_witness,
                                                );
                                                Some(build_dirty_reusable_evm(
                                                    CacheDB::new(wdb),
                                                    chain_id,
                                                    &block_env,
                                                    profile,
                                                ))
                                            }
                                            Err(_) => None,
                                        };
                                        let batch_err = batch_tx_res.as_ref().err();
                                        while idx < end {
                                            if is_cancelled(cancel_flag) {
                                                break 'outer;
                                            }
                                            if bulk_timed_out.load(Ordering::Acquire)
                                                || deadline.is_some_and(|d| Instant::now() >= d)
                                            {
                                                bulk_timed_out.store(true, Ordering::Release);
                                                break 'outer;
                                            }
                                            if is_hot_in_flight() {
                                                break;
                                            }
                                            let val =
                                                run_edge_on_evm(&mut evm_opt, batch_err, idx);
                                            *slots[idx].lock().unwrap_or_else(|e| e.into_inner()) =
                                                Some(val);
                                            idx += 1;
                                        }
                                        // `evm_opt` and `batch_tx_res` drop here BEFORE any yield!
                                    }
                                }
                            });
                        }
                    });
                });
                let cancelled = is_cancelled(cancel_flag);
                let timed_out = bulk_timed_out.load(Ordering::Acquire);
                let raw_slots: Vec<Option<DirtyEdgeDetailedOutcome>> = slots
                    .into_iter()
                    .map(|m| m.into_inner().unwrap_or_else(|e| e.into_inner()))
                    .collect();
                let any_missing = raw_slots.iter().any(Option::is_none);
                if cancelled {
                    let any_completed = raw_slots.iter().any(Option::is_some);
                    let out = if any_completed {
                        raw_slots
                            .into_iter()
                            .enumerate()
                            .map(|(i, opt)| {
                                opt.unwrap_or_else(|| {
                                    make_fail_outcome(prepared[i].edge, "cancelled".to_string())
                                })
                            })
                            .collect()
                    } else {
                        Vec::new()
                    };
                    (out, BatchAbortReason::Cancelled)
                } else if timed_out || any_missing {
                    let out = raw_slots
                        .into_iter()
                        .enumerate()
                        .map(|(i, opt)| {
                            opt.unwrap_or_else(|| {
                                make_fail_outcome(
                                    prepared[i].edge,
                                    "deadline_expired".to_string(),
                                )
                            })
                        })
                        .collect();
                    (out, BatchAbortReason::DeadlineExpired)
                } else {
                    (
                        raw_slots
                            .into_iter()
                            .map(|opt| opt.expect("missing bulk dirty edge slot"))
                            .collect(),
                        BatchAbortReason::None,
                    )
                }
            } else {
                // Hot path (`C11`): bounded parallel work-stealing on `shared_hot_pool()` with
                // ONE stack-scoped `MdbxBatchTx`, ONE reusable `DirtyEvm<CacheDB<DirtyWorkerDb>>`,
                // and cooperative mid-R2 `cancel_flag` preemption preserving ALL completed outcomes!
                let workers = threads_used.clamp(1, prepared.len());
                let next_idx = AtomicUsize::new(0);
                let slots: Vec<Mutex<Option<DirtyEdgeDetailedOutcome>>> =
                    (0..prepared.len()).map(|_| Mutex::new(None)).collect();
                shared_hot_pool().install(|| {
                    rayon::scope(|s| {
                        for _ in 0..workers {
                            s.spawn(|_| {
                                let _cpu_guard = WorkerCpuGuard::enter(&batch_acc);
                                if is_cancelled(cancel_flag) {
                                    return;
                                }
                                let batch_tx_res =
                                    open_batch_tx_accounted(&state_db, &mode, &batch_acc);
                                let mut evm_opt = match &batch_tx_res {
                                    Ok(opt) => {
                                        let wdb = DirtyWorkerDb::new(
                                            &state_db,
                                            parent_hash,
                                            mode.clone(),
                                            &shared_l0,
                                            shared_l0_has_non_harness_non_storage_override,
                                            &extra_l0s,
                                            opt.as_ref(),
                                            hoisted_block_cache.clone(),
                                            batch_harness_addrs,
                                            skip_witness,
                                        );
                                        Some(build_dirty_reusable_evm(
                                            CacheDB::new(wdb),
                                            chain_id,
                                            &block_env,
                                            profile,
                                        ))
                                    }
                                    Err(_) => None,
                                };
                                let batch_err = batch_tx_res.as_ref().err();
                                loop {
                                    if is_cancelled(cancel_flag) {
                                        break;
                                    }
                                    let edge_idx = next_idx.fetch_add(1, Ordering::Relaxed);
                                    if edge_idx >= prepared.len() {
                                        break;
                                    }
                                    let val = run_edge_on_evm(&mut evm_opt, batch_err, edge_idx);
                                    *slots[edge_idx].lock().unwrap_or_else(|e| e.into_inner()) =
                                        Some(val);
                                }
                            });
                        }
                    });
                });
                let cancelled = is_cancelled(cancel_flag);
                let raw_slots: Vec<Option<DirtyEdgeDetailedOutcome>> = slots
                    .into_iter()
                    .map(|m| m.into_inner().unwrap_or_else(|e| e.into_inner()))
                    .collect();
                let any_missing = raw_slots.iter().any(Option::is_none);
                if cancelled || any_missing {
                    let any_completed = raw_slots.iter().any(Option::is_some);
                    let out = if any_completed {
                        raw_slots
                            .into_iter()
                            .enumerate()
                            .map(|(i, opt)| {
                                opt.unwrap_or_else(|| {
                                    make_fail_outcome(prepared[i].edge, "cancelled".to_string())
                                })
                            })
                            .collect()
                    } else {
                        Vec::new()
                    };
                    (out, BatchAbortReason::Cancelled)
                } else {
                    (
                        raw_slots
                            .into_iter()
                            .map(|opt| opt.expect("missing hot dirty edge slot"))
                            .collect(),
                        BatchAbortReason::None,
                    )
                }
            };

        let l2_reads = self
            .state_db
            .metrics
            .load_l2_mdbx_reads()
            .saturating_sub(l2_before);
        let acc_snap = batch_acc.snapshot();
        self.r2_accounting.add_snapshot(acc_snap);
        if let Some(fatal_err) = fatal_infra.take_error() {
            return Err(fatal_err);
        }
        if concurrent_mutation.load(Ordering::Relaxed) {
            return Ok(DirtyEdgeDetailedResp {
                ok: false,
                stale_tip: true,
                state_masking_active: false,
                cancelled: false,
                fallback_reason: Some("concurrent_mdbx_commit".to_string()),
                missing_code_bundle_ids: Vec::new(),
                threads_used: threads_used as u32,
                results: Vec::new(),
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                cpu_time_us: acc_snap.cpu_time_us,
                tx_open_count: acc_snap.tx_open_count,
                tx_open_us: acc_snap.tx_open_us,
            });
        }
        match abort_reason {
            BatchAbortReason::Cancelled => Ok(DirtyEdgeDetailedResp {
                ok: false,
                stale_tip: false,
                state_masking_active: false,
                cancelled: true,
                fallback_reason: Some("cancelled".to_string()),
                missing_code_bundle_ids: Vec::new(),
                threads_used: threads_used as u32,
                results,
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                cpu_time_us: acc_snap.cpu_time_us,
                tx_open_count: acc_snap.tx_open_count,
                tx_open_us: acc_snap.tx_open_us,
            }),
            BatchAbortReason::DeadlineExpired => Ok(DirtyEdgeDetailedResp {
                ok: false,
                stale_tip: false,
                state_masking_active: false,
                cancelled: false,
                fallback_reason: Some("deadline_expired".to_string()),
                missing_code_bundle_ids: Vec::new(),
                threads_used: threads_used as u32,
                results,
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                cpu_time_us: acc_snap.cpu_time_us,
                tx_open_count: acc_snap.tx_open_count,
                tx_open_us: acc_snap.tx_open_us,
            }),
            BatchAbortReason::None => Ok(DirtyEdgeDetailedResp {
                ok: true,
                stale_tip: false,
                state_masking_active: false,
                cancelled: false,
                fallback_reason: None,
                missing_code_bundle_ids: Vec::new(),
                threads_used: threads_used as u32,
                results,
                l2_mdbx_reads: l2_reads,
                exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                cpu_time_us: acc_snap.cpu_time_us,
                tx_open_count: acc_snap.tx_open_count,
                tx_open_us: acc_snap.tx_open_us,
            }),
        }
    }

    // -----------------------------------------------------------------------
    // Pure-Rust In-Process Accessors for `mev-core` & `mev-streams`
    // (100% outside `mod napi_bindings` -> works under `--no-default-features`)
    // -----------------------------------------------------------------------

    pub fn new_inproc(
        state_db: Arc<StateDb>,
        max_threads: usize,
    ) -> std::result::Result<Self, String> {
        Self::new(state_db, max_threads)
    }

    pub fn new_memory_only_inproc(
        max_threads: usize,
    ) -> std::result::Result<Self, String> {
        Self::new(
            Arc::new(StateDb::new_memory_only(crate::state_db::StateDbConfig::default())),
            max_threads,
        )
    }

    #[inline]
    pub fn state_db(&self) -> &Arc<StateDb> {
        &self.state_db
    }

    pub fn register_code_bundle_inproc(
        &self,
        bundle_id: &str,
        code_hex: &str,
    ) -> std::result::Result<bool, String> {
        let bytes = parse_hex_bytes(code_hex)?;
        self.register_code_bundle_bytes_inproc(bundle_id, &bytes)?;
        Ok(true)
    }

    /// Register raw contract bytecode bytes under normalized `bundle_id` (and cache by code hash
    /// in `StateDb`).
    pub fn register_code_bundle_bytes_inproc(
        &self,
        bundle_id: &str,
        code_bytes: &[u8],
    ) -> std::result::Result<B256, String> {
        let norm = bundle_id.trim().to_ascii_lowercase();
        let (h, bc) = build_bytecode_with_hash(code_bytes)?;
        self.state_db.cache_bytecode_with_hash(h, bc.clone());
        let mut bundles = self
            .code_bundles
            .write()
            .unwrap_or_else(|e| e.into_inner());
        Arc::make_mut(&mut *bundles).insert(norm, (h, bc));
        Ok(h)
    }

    /// Execute a batch of R2 envelopes in parallel on `shared_hot_pool()` against
    /// `StrictSeededStateDbView`, reporting structured `WireMissInfo` (`MISS_KIND_ACCOUNT`,
    /// `MISS_KIND_CODE`, `MISS_KIND_STORAGE`, `MISS_KIND_BLOCK_HASH`) whenever an envelope reads
    /// state not yet seeded into `StateDb`.
    ///
    /// Reuses `RevmCoreInner`'s SINGLE `build_block_env_wire`, `SpecId`, `L0Overlay`, `CacheDB`,
    /// `shared_hot_pool()`, and EVM execution core — ZERO second REVM engine or thread pool.
    pub fn execute_envelopes_demand_fetch_inproc(
        &self,
        req: &WireMdbxR2Req,
    ) -> std::result::Result<Vec<WireEnvelopeOutcome>, String> {
        let _hot_guard = HotInFlightGuard::enter();
        let parent_hash = req.parent_hash;
        let (block_env, profile) = build_block_env_wire(&req.target_env, req.blob_base_fee)?;
        let deadline = req
            .deadline_ms_from_now
            .map(|ms| Instant::now() + Duration::from_millis(ms));

        let mut shared_l0 = L0Overlay::new();
        let mut missing_bundles = Vec::new();
        let bundle_snapshot = self.snapshot_code_bundles();
        for req_id in &req.required_code_bundle_ids {
            let norm = req_id.normalized_string();
            if !bundle_snapshot.contains_key(&norm) {
                missing_bundles.push(norm);
            }
        }
        apply_wire_overrides_to_l0(
            &mut shared_l0,
            &req.shared_state_overrides,
            &bundle_snapshot,
            &mut missing_bundles,
        )?;

        let mut parsed_envs = Vec::with_capacity(req.envelopes.len());
        for env in &req.envelopes {
            let env_l0 = if env.state_overrides.is_empty() {
                None
            } else {
                let mut l0 = shared_l0.clone();
                apply_wire_overrides_to_l0(
                    &mut l0,
                    &env.state_overrides,
                    &bundle_snapshot,
                    &mut missing_bundles,
                )?;
                Some(l0)
            };
            parsed_envs.push((env, env_l0));
        }
        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Err(format!(
                "missing_code_bundle:{}",
                missing_bundles.join(",")
            ));
        }

        // Verify strict seeded L1 snapshot exists for parent_hash before dispatching workers.
        let _ = self
            .state_db
            .strict_seeded_view(parent_hash, &shared_l0)
            .map_err(|e| classify_verify_err(e).2)?;

        let chain_id = req.chain_id;
        let state_db = Arc::clone(&self.state_db);
        let threads_used = req
            .max_threads
            .unwrap_or(self.max_threads)
            .clamp(1, self.max_threads);

        let outcomes = run_bounded_parallel_with_init(
            shared_hot_pool(),
            parsed_envs.len(),
            threads_used,
            || (),
            |_, env_idx| {
                let (env, env_l0) = &parsed_envs[env_idx];
                if deadline.is_some_and(|d| Instant::now() >= d) {
                    return WireEnvelopeOutcome {
                        id: env.id.clone(),
                        ok: false,
                        timed_out: true,
                        miss: None,
                        evm_error: None,
                        calls: Vec::new(),
                    };
                }
                let base_l0 = env_l0.as_ref().unwrap_or(&shared_l0);
                let view = match state_db.strict_seeded_view(parent_hash, base_l0) {
                    Ok(v) => v,
                    Err(err) => {
                        return WireEnvelopeOutcome {
                            id: env.id.clone(),
                            ok: false,
                            timed_out: false,
                            miss: state_db_error_to_wire_miss(&err),
                            evm_error: Some(format_state_db_err(&err)),
                            calls: Vec::new(),
                        };
                    }
                };
                let mut db = CacheDB::new(view);
                let mut out_calls = Vec::with_capacity(env.calls.len());
                for c in &env.calls {
                    let intrinsic_gas = tx_intrinsic_gas(c.data.as_ref());
                    let gas_price = u128::from(c.gas_price.unwrap_or(block_env.basefee));
                    let tx = TxEnv::builder()
                        .tx_type(Some(0))
                        .caller(c.from)
                        .to(c.to)
                        .gas_limit(c.gas_limit)
                        .gas_price(gas_price)
                        .gas_priority_fee(None)
                        .value(c.value)
                        .data(c.data.clone())
                        .chain_id(Some(chain_id))
                        .build_fill();
                    let ctx = Context::mainnet()
                        .modify_cfg_chained(|cfg| {
                            cfg.chain_id = chain_id;
                            cfg.set_spec_and_mainnet_gas_params(profile.spec);
                            cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
                            cfg.max_blobs_per_tx =
                                Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
                            cfg.disable_eip3607 = true;
                            cfg.disable_nonce_check = true;
                            cfg.tx_chain_id_check = false;
                        })
                        .with_block(block_env.clone())
                        .with_db(&mut db);
                    let mut evm = ctx.build_mainnet();
                    match evm.transact(tx) {
                        Ok(res_and_state) => {
                            let gas_used = res_and_state.result.tx_gas_used();
                            let pre_refund_inner = res_and_state
                                .result
                                .gas()
                                .total_gas_spent()
                                .saturating_sub(intrinsic_gas);
                            let co = match &res_and_state.result {
                                ExecutionResult::Success { output, .. } => WireCallOutcome {
                                    status_ok: true,
                                    gas_used,
                                    pre_refund_inner_gas_used: Some(pre_refund_inner),
                                    return_data: output.data().clone(),
                                    error: None,
                                },
                                ExecutionResult::Revert { output, .. } => WireCallOutcome {
                                    status_ok: false,
                                    gas_used,
                                    pre_refund_inner_gas_used: Some(pre_refund_inner),
                                    return_data: output.clone(),
                                    error: Some("revert".to_string()),
                                },
                                ExecutionResult::Halt { reason, .. } => WireCallOutcome {
                                    status_ok: false,
                                    gas_used,
                                    pre_refund_inner_gas_used: Some(pre_refund_inner),
                                    return_data: Bytes::new(),
                                    error: Some(format!("halt: {reason:?}")),
                                },
                            };
                            db.commit(res_and_state.state);
                            out_calls.push(co);
                        }
                        Err(EVMError::Database(db_err)) => {
                            if let Some(miss) = state_db_error_to_wire_miss(&db_err) {
                                return WireEnvelopeOutcome {
                                    id: env.id.clone(),
                                    ok: false,
                                    timed_out: false,
                                    miss: Some(miss),
                                    evm_error: None,
                                    calls: Vec::new(),
                                };
                            }
                            return WireEnvelopeOutcome {
                                id: env.id.clone(),
                                ok: false,
                                timed_out: false,
                                miss: None,
                                evm_error: Some(format_state_db_err(&db_err)),
                                calls: out_calls,
                            };
                        }
                        Err(err) => {
                            return WireEnvelopeOutcome {
                                id: env.id.clone(),
                                ok: false,
                                timed_out: false,
                                miss: None,
                                evm_error: Some(format_evm_err(&err)),
                                calls: out_calls,
                            };
                        }
                    }
                }
                WireEnvelopeOutcome {
                    id: env.id.clone(),
                    ok: true,
                    timed_out: false,
                    miss: None,
                    evm_error: None,
                    calls: out_calls,
                }
            },
        );
        Ok(outcomes)
    }

    /// Execute a single envelope iteratively against `StrictSeededStateDbView`, invoking
    /// `miss_loader(&miss, self.state_db())` on each `WireMissInfo` until all touched accounts,
    /// bytecodes, storage slots, and block hashes are seeded into `StateDb` or `max_rounds` is
    /// reached. Returns `(outcome, rounds_executed, missed_storage_slots)`.
    #[allow(clippy::too_many_arguments)]
    pub fn execute_envelope_demand_fetch<F>(
        &self,
        chain_id: u64,
        parent_hash: B256,
        target_env: &WireTargetEnv,
        blob_base_fee: Option<u128>,
        local_overrides: &[WireMdbxAccountOverride],
        calls: &[WireMdbxR2CallInput],
        max_rounds: usize,
        mut miss_loader: F,
    ) -> std::result::Result<(WireEnvelopeOutcome, usize, Vec<(Address, U256)>), String>
    where
        F: FnMut(&WireMissInfo, &StateDb) -> std::result::Result<bool, String>,
    {
        let rounds_cap = max_rounds.max(1);
        let mut missed_storage_slots = Vec::new();
        for round in 1..=rounds_cap {
            let req = WireMdbxR2Req {
                chain_id,
                parent_hash,
                target_env: target_env.clone(),
                blob_base_fee,
                required_code_bundle_ids: Vec::new(),
                shared_state_overrides: Vec::new(),
                envelopes: vec![WireMdbxR2EnvelopeInput {
                    id: Some("demand-fetch".to_string()),
                    state_overrides: local_overrides.to_vec(),
                    calls: calls.to_vec(),
                }],
                max_threads: Some(1),
                deadline_ms_from_now: None,
            };
            let outcomes = self.execute_envelopes_demand_fetch_inproc(&req)?;
            let Some(outcome) = outcomes.into_iter().next() else {
                return Err("revm_core demand-fetch returned empty outcomes".to_string());
            };
            let Some(ref miss) = outcome.miss else {
                return Ok((outcome, round, missed_storage_slots));
            };
            if miss.kind == MISS_KIND_STORAGE {
                if let (Some(addr), Some(slot)) = (miss.address, miss.slot) {
                    missed_storage_slots.push((addr, slot));
                }
            }
            let seeded = miss_loader(miss, &self.state_db)?;
            if !seeded {
                return Ok((outcome, round, missed_storage_slots));
            }
        }
        Err(format!(
            "exceeded max demand-fetch rounds ({rounds_cap})"
        ))
    }

    /// In-process R1 victim transaction simulation foundation for all 4 non-StateStream backrun
    /// modes (`PublicMempool`, `MevBlocker`, `Servo`, `MevShare`).
    ///
    /// - Decodes EIP-2718 signed raw RLP transactions (legacy, EIP-2930, EIP-1559, EIP-4844,
    ///   EIP-7702) via `alloy_rlp` + `secp256k1` sender recovery, OR executes pre-decoded
    ///   `WireVictimCallInput` when `raw_tx` is empty.
    /// - Enforces optional `enforce_hot_pool_tier` through `shared_hot_pool_dispatcher()` (R-29)
    ///   so `PublicMempool` `HotPoolTier::BestEffortMempool` never starves `HighPriority` streams.
    /// - Executes against verified `StateDb` + `L0Overlay` in `CacheDB`, capturing complete
    ///   `CanonicalStateDiff`, sorted `touched_addresses`, emitted `logs`, and exact `tx_hash`.
    pub fn simulate_victim_tx_inproc(
        &self,
        req: &WireVictimTxSimReq,
    ) -> std::result::Result<WireVictimTxSimOutcome, String> {
        self.simulate_victim_tx_with_dispatcher_and_validation(
            req,
            shared_hot_pool_dispatcher(),
            false,
        )
    }

    /// Same as [`RevmCoreInner::simulate_victim_tx_inproc`], additionally allowing callers to
    /// enforce full EVM tx validation even on pre-decoded `WireVictimCallInput` calls (P0-07).
    /// Note: full signed EIP-2718 `raw_tx` ALWAYS enforces full real EVM validation regardless
    /// of `strict_call_input_validation`.
    pub fn simulate_victim_tx_with_validation(
        &self,
        req: &WireVictimTxSimReq,
        strict_call_input_validation: bool,
    ) -> std::result::Result<WireVictimTxSimOutcome, String> {
        self.simulate_victim_tx_with_dispatcher_and_validation(
            req,
            shared_hot_pool_dispatcher(),
            strict_call_input_validation,
        )
    }

    /// Same as [`RevmCoreInner::simulate_victim_tx_inproc`] with an explicit [`HotPoolDispatcher`]
    /// (used for isolated R-29 admission control verification in tests).
    pub fn simulate_victim_tx_with_dispatcher(
        &self,
        req: &WireVictimTxSimReq,
        dispatcher: &HotPoolDispatcher,
    ) -> std::result::Result<WireVictimTxSimOutcome, String> {
        self.simulate_victim_tx_with_dispatcher_and_validation(req, dispatcher, false)
    }

    fn simulate_victim_tx_with_dispatcher_and_validation(
        &self,
        req: &WireVictimTxSimReq,
        dispatcher: &HotPoolDispatcher,
        strict_call_input_validation: bool,
    ) -> std::result::Result<WireVictimTxSimOutcome, String> {
        if let Some(tier) = req.enforce_hot_pool_tier {
            dispatcher
                .install(tier, || {
                    self.simulate_victim_tx_inproc_inner(req, strict_call_input_validation)
                })
                .map_err(|rejected| format!("hot_pool_rejected:{rejected:?}"))?
        } else {
            let _hot_guard = HotInFlightGuard::enter();
            run_on_hot_pool(|| {
                self.simulate_victim_tx_inproc_inner(req, strict_call_input_validation)
            })
        }
    }

    fn simulate_victim_tx_inproc_inner(
        &self,
        req: &WireVictimTxSimReq,
        strict_call_input_validation: bool,
    ) -> std::result::Result<WireVictimTxSimOutcome, String> {
        let (block_env, profile) = build_block_env_wire(&req.target_env, req.blob_base_fee)?;
        let (decoded, sim_kind) = if !req.raw_tx.is_empty() {
            (
                decode_signed_raw_tx(req.raw_tx.as_ref(), req.chain_id)
                    .map_err(|e| format!("malformed_raw_tx:{e}"))?,
                WireVictimSimKind::SignedRawTx,
            )
        } else if let Some(ref call_in) = req.call_input {
            (
                build_victim_call_input_tx(
                    call_in,
                    req.chain_id,
                    req.parent_hash,
                    block_env.basefee,
                ),
                WireVictimSimKind::SimulatedCall,
            )
        } else {
            return Err(
                "simulate_victim_tx_inproc: both raw_tx and call_input are empty".to_string(),
            );
        };
        // P0-07: Full signed EIP-2718 raw transactions ALWAYS enforce real EVM validation
        // (nonce, balance, basefee, block gas limit, EIP-3607, chain_id) so invalid/underfunded/
        // wrong-nonce/below-basefee mempool txs fail validation instead of producing fake state diffs.
        let strict_tx_validation =
            sim_kind == WireVictimSimKind::SignedRawTx || strict_call_input_validation;

        let mode = self
            .state_db
            .verify_tip_for_parent(req.parent_hash)
            .map_err(|e| classify_verify_err(e).2)?;

        let mut l0 = L0Overlay::new();
        let mut missing_bundles = Vec::new();
        {
            let bundles = self.snapshot_code_bundles();
            apply_wire_overrides_to_l0(&mut l0, &req.base_overrides, &bundles, &mut missing_bundles)?;
        }
        if !missing_bundles.is_empty() {
            missing_bundles.sort();
            missing_bundles.dedup();
            return Err(format!(
                "missing_code_bundle:{}",
                missing_bundles.join(",")
            ));
        }

        let batch_tx = self
            .state_db
            .open_batch_tx(&mode)
            .map_err(|e| classify_verify_err(e).2)?;
        let view = self.state_db.view_with_verified_mode_and_tx(
            req.parent_hash,
            mode,
            &l0,
            batch_tx.as_ref(),
        );
        let mut db = CacheDB::new(view);

        let ctx = Context::mainnet()
            .modify_cfg_chained(|cfg| {
                cfg.chain_id = req.chain_id;
                cfg.set_spec_and_mainnet_gas_params(profile.spec);
                cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
                cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
                if strict_tx_validation {
                    cfg.disable_eip3607 = false;
                    cfg.disable_nonce_check = false;
                    cfg.disable_balance_check = false;
                    cfg.disable_base_fee = false;
                    cfg.disable_block_gas_limit = false;
                    cfg.tx_chain_id_check = true;
                } else {
                    cfg.disable_eip3607 = true;
                    cfg.disable_nonce_check = true;
                    cfg.disable_balance_check = true;
                    cfg.disable_base_fee = true;
                    cfg.disable_block_gas_limit = false;
                    cfg.tx_chain_id_check = false;
                }
            })
            .with_block(block_env)
            .with_db(&mut db);
        let mut evm = ctx.build_mainnet();

        // P0-07: Transaction-level validation failures (`InvalidNonce`, `LackOfFundForMaxFee`,
        // `GasPriceLessThanBasefee`, `CallerGasLimitMoreThanBlock`, `RejectCallerWithCode`, etc.)
        // MUST return `Ok(WireVictimTxSimOutcome { ok: true, status: false, reverted: true, ... })`
        // with empty state_diff so a single bad mempool tx rejects ONLY that task and NEVER crashes
        // the `SearcherCore` event loop! Fatal DB / StateDb / infra errors remain `Err(...)`.
        let res_and_state = match evm.transact(decoded.tx_env) {
            Ok(rs) => rs,
            Err(EVMError::Transaction(tx_err)) => {
                return Ok(WireVictimTxSimOutcome {
                    ok: true,
                    status: false,
                    reverted: true,
                    gas_used: 0,
                    revert_reason: Some(format!("tx_validation:{tx_err}")),
                    state_diff: CanonicalStateDiff::default(),
                    touched_addresses: Vec::new(),
                    logs: Vec::new(),
                    tx_hash: decoded.tx_hash,
                    sim_kind,
                    strict_tx_validation,
                });
            }
            Err(err) => return Err(format_evm_err(&err)),
        };
        let gas_used = res_and_state.result.tx_gas_used();

        let (status, reverted, revert_reason, raw_logs) = match &res_and_state.result {
            ExecutionResult::Success { logs, .. } => (true, false, None, logs.as_slice()),
            ExecutionResult::Revert { output, .. } => (
                false,
                true,
                Some(decode_revert_reason(output.as_ref())),
                &[][..],
            ),
            ExecutionResult::Halt { reason, .. } => (
                false,
                false,
                Some(format!("halt: {reason:?}")),
                &[][..],
            ),
        };

        let mut touched_set: HashSet<Address> = HashSet::new();
        let mut logs = Vec::with_capacity(raw_logs.len());
        for l in raw_logs {
            touched_set.insert(l.address);
            logs.push(WireVictimTxLog {
                address: l.address,
                topics: l.data.topics().to_vec(),
                data: l.data.data.clone(),
            });
        }

        let mut state_diff = CanonicalStateDiff::default();
        for (&addr, acc) in &res_and_state.state {
            if !acc.is_touched() {
                continue;
            }
            if acc.is_selfdestructed() {
                touched_set.insert(addr);
                state_diff.accounts.insert(
                    addr,
                    StateDiffAccountOverride {
                        slots: BTreeMap::new(),
                        balance: Some(U256::ZERO),
                        nonce: Some(0),
                        code: Some(Vec::new()),
                        state_clear: true,
                        has_unknown_override: false,
                    },
                );
                continue;
            }

            let orig = acc.original_info();
            let bal_changed = acc.is_created() || acc.info.balance != orig.balance;
            let nonce_changed = acc.is_created() || acc.info.nonce != orig.nonce;
            let code_changed = acc.is_created() || acc.info.code_hash != orig.code_hash;

            let mut entry = StateDiffAccountOverride::default();
            if bal_changed {
                entry.balance = Some(acc.info.balance);
            }
            if nonce_changed {
                entry.nonce = Some(acc.info.nonce);
            }
            if code_changed {
                if acc.info.code_hash == KECCAK_EMPTY || acc.info.code_hash == B256::ZERO {
                    entry.code = Some(Vec::new());
                } else if let Some(ref code) = acc.info.code {
                    entry.code = Some(code.original_bytes().to_vec());
                } else if let Ok(code) = db.code_by_hash(acc.info.code_hash) {
                    entry.code = Some(code.original_bytes().to_vec());
                }
            }
            for (&slot, slot_val) in &acc.storage {
                if slot_val.is_changed() {
                    entry.slots.insert(
                        B256::from(slot.to_be_bytes::<32>()),
                        B256::from(slot_val.present_value.to_be_bytes::<32>()),
                    );
                }
            }

            if bal_changed || nonce_changed || code_changed || !entry.slots.is_empty() {
                touched_set.insert(addr);
                state_diff.accounts.insert(addr, entry);
            }
        }

        let mut touched_addresses: Vec<Address> = touched_set.into_iter().collect();
        touched_addresses.sort_unstable();

        Ok(WireVictimTxSimOutcome {
            ok: true,
            status,
            reverted,
            gas_used,
            revert_reason,
            state_diff,
            touched_addresses,
            logs,
            tx_hash: decoded.tx_hash,
            sim_kind,
            strict_tx_validation,
        })
    }

    pub fn run_dirty_edges_inproc(
        &self,
        req: &WireMdbxDirtyEdgeReq,
        touched_accounts_aware: bool,
    ) -> std::result::Result<DirtyEdgeDetailedResp, String> {
        self.price_dirty_edges_parallel_detailed_with_cancel_and_diff(
            req,
            None,
            touched_accounts_aware,
            None,
        )
    }

    /// Cooperative cancellable R2 dirty-edge execution (`C11`): stops grabbing new probes
    /// immediately when `cancel_flag` flips `true` and returns all already-completed outcomes
    /// (with their full `witnessed_slots` / `touched_accounts`) positionally in `resp.results`
    /// so callers still commit completed witnesses into `NativeWitnessQuoteCache` before preempting!
    pub fn run_dirty_edges_inproc_with_cancel(
        &self,
        req: &WireMdbxDirtyEdgeReq,
        cancel_flag: Option<&AtomicBool>,
    ) -> std::result::Result<DirtyEdgeDetailedResp, String> {
        self.price_dirty_edges_parallel_detailed_with_cancel_and_diff(
            req,
            None,
            req.touched_accounts_aware,
            cancel_flag,
        )
    }

    /// Cancellable R2 dirty-edge execution accepting an optional direct [`CanonicalStateDiff`]
    /// merged directly onto `L0Overlay` (eliminating `CanonicalStateDiff -> Vec<WireMdbxAccountOverride> -> L0Overlay` round-trip, `C11`).
    pub fn run_dirty_edges_inproc_with_state_diff_and_cancel(
        &self,
        req: &WireMdbxDirtyEdgeReq,
        state_diff: Option<&CanonicalStateDiff>,
        cancel_flag: Option<&AtomicBool>,
    ) -> std::result::Result<DirtyEdgeDetailedResp, String> {
        self.price_dirty_edges_parallel_detailed_with_cancel_and_diff(
            req,
            state_diff,
            req.touched_accounts_aware,
            cancel_flag,
        )
    }

    pub fn run_r3a_sizing_inproc(
        &self,
        req: &WireMdbxR3aReq,
    ) -> std::result::Result<WireMdbxR3aResp, String> {
        self.run_r3a_sizing_inproc_with_cancel(req, None)
    }

    /// Executes R3a sizing strictly inside `shared_hot_pool()` (`mev-hot-*`) with optional
    /// fine-grained cancellation checked per-trial and every 256 EVM steps (`< 1 ms` preemption, P1-01).
    pub fn run_r3a_sizing_inproc_with_cancel(
        &self,
        req: &WireMdbxR3aReq,
        cancel_flag: Option<&AtomicBool>,
    ) -> std::result::Result<WireMdbxR3aResp, String> {
        self.execute_r3a_sizing_core_with_cancel(req, cancel_flag)
    }

    /// Executes a single-tx final verification strictly inside `shared_hot_pool()` (`mev-hot-*`)
    /// using the exact `run_single_r3a_trial_on_db` path while ALSO capturing exact pre/post
    /// `(owner, executor)` native ETH balances from that SAME execution (Item #5).
    pub fn run_final_tx_verify_inproc_with_cancel(
        &self,
        req: &WireMdbxR3aReq,
        cancel_flag: Option<&AtomicBool>,
    ) -> std::result::Result<WireFinalTxVerifyResp, String> {
        let started = Instant::now();
        if is_cancelled(cancel_flag) {
            return Ok(WireFinalTxVerifyResp {
                r3a: WireMdbxR3aResp {
                    ok: false,
                    stale_tip: false,
                    state_masking_active: false,
                    cancelled: true,
                    fallback_reason: Some("cancelled".to_string()),
                    missing_code_bundle_ids: Vec::new(),
                    cycles: Vec::new(),
                    l2_mdbx_reads: 0,
                    exec_ms: started.elapsed().as_secs_f64() * 1000.0,
                },
                eth_balances: None,
            });
        }
        let _hot_guard = HotInFlightGuard::enter();
        run_on_hot_pool(|| {
            self.execute_r3a_sizing_single_stage_inner_opt_eth(req, cancel_flag, started, true)
        })
    }

    pub fn run_single_leg_reprobe_bulk(
        &self,
        req: &WireMdbxDirtyEdgeReq,
    ) -> std::result::Result<DirtyEdgeDetailedResp, String> {
        let mut bulk_req = req.clone();
        bulk_req.skip_witness = true;
        bulk_req.max_threads = Some(bulk_pool_threads());
        self.price_dirty_edges_parallel_detailed(&bulk_req, false)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn read_profit_balance_inproc(
        &self,
        chain_id: u64,
        parent_hash: B256,
        target_env: &WireTargetEnv,
        blob_base_fee: Option<u128>,
        profit_token: Address,
        executor: Address,
        owner: Address,
        pre_balance_slot: Option<U256>,
        overrides: &[WireMdbxAccountOverride],
    ) -> std::result::Result<Option<U256>, String> {
        run_on_allowed_mdbx_pool_or_hot(|| {
            let (block_env, profile) = build_block_env_wire(target_env, blob_base_fee)?;
            let mode = self
                .state_db
                .verify_tip_for_parent(parent_hash)
                .map_err(|e| classify_verify_err(e).2)?;
            let mut l0 = L0Overlay::new();
            let bundles = self.snapshot_code_bundles();
            let mut missing = Vec::new();
            apply_wire_overrides_to_l0(&mut l0, overrides, &bundles, &mut missing)?;
            if !missing.is_empty() {
                return Err(format!("missing_code_bundle:{}", missing.join(",")));
            }
            let batch_tx = self
                .state_db
                .open_batch_tx(&mode)
                .map_err(|e| format_state_db_err(&e))?;
            let view = self
                .state_db
                .view_with_verified_mode_and_tx(parent_hash, mode, &l0, batch_tx.as_ref());
            let mut cache_db = CacheDB::new(view);
            match read_profit_token_balance_generic(
                &mut cache_db,
                chain_id,
                &block_env,
                profile,
                profit_token,
                executor,
                owner,
                pre_balance_slot,
            ) {
                Ok(bal) => Ok(Some(bal)),
                Err(BalanceReadError::ConcurrentMutation(m)) => {
                    Err(format!("concurrent_mutation:{m}"))
                }
                Err(BalanceReadError::FatalInfra(m)) => Err(m),
                Err(BalanceReadError::Other(_)) => Ok(None),
            }
        })
    }

    /// Reads `owner`'s native ETH balance in `< 1 us` directly from verified MDBX/L1 state (`P0-B5`).
    pub fn read_owner_eth_balance_inproc(
        &self,
        parent_hash: B256,
        owner: Address,
    ) -> std::result::Result<Option<U256>, String> {
        run_on_allowed_mdbx_pool_or_hot(|| {
            let mode = self
                .state_db
                .verify_tip_for_parent(parent_hash)
                .map_err(|e| classify_verify_err(e).2)?;
            let l0 = L0Overlay::new();
            let batch_tx = self
                .state_db
                .open_batch_tx(&mode)
                .map_err(|e| format_state_db_err(&e))?;
            let view = self
                .state_db
                .view_with_verified_mode_and_tx(parent_hash, mode, &l0, batch_tx.as_ref());
            match DatabaseRef::basic_ref(&view, owner) {
                Ok(Some(info)) => Ok(Some(info.balance)),
                Ok(None) => Ok(Some(U256::ZERO)),
                Err(e) => Err(e.structured_reason()),
            }
        })
    }

    /// Computes EIP-1559 `nextBlockBaseFee` in `< 1 us` via `/rust-anything`-gated `deadline_grid_abi` (`P0-B6`).
    pub fn read_head_next_base_fee_inproc(
        &self,
        parent_base_fee_wei: u128,
        parent_gas_used: u64,
        parent_gas_limit: u64,
    ) -> Option<U256> {
        let base_i256 = alloy_primitives::I256::try_from(parent_base_fee_wei).ok()?;
        let gas_used_u256 = U256::from(parent_gas_used);
        let gas_limit_i256 = alloy_primitives::I256::try_from(parent_gas_limit).ok()?;
        let next_u512 = mev_contracts::whale_grid::next_block_base_fee(
            Some(base_i256),
            Some(gas_used_u256),
            Some(gas_limit_i256),
        )?;
        let limbs = next_u512.as_limbs();
        if limbs[4] != 0 || limbs[5] != 0 || limbs[6] != 0 || limbs[7] != 0 {
            return None;
        }
        Some(U256::from_limbs([limbs[0], limbs[1], limbs[2], limbs[3]]))
    }
}

// ---------------------------------------------------------------------------
// N-API AsyncTasks & Exported `MdbxRevmEngine`
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Unit Tests (End-to-End R1 -> R2 -> R3a & 8-Core Parallel Pricing on Real MDBX)
// ---------------------------------------------------------------------------

/// Lossless conflict-aware WETH fine-search selector (`0x16` multi-cycle pack preserving):
/// - When `fine_top_k <= 3` or no WETH candidate carries `conflict_resources` (legacy wire callers),
///   selects exact `rank < fine_top_k`.
/// - Otherwise:
///   1. Always selects overall Top 3 WETH candidates (`rank < 3`);
///   2. Within `rank < fine_top_k`, greedily selects up to 3 pairwise-disjoint `0x16` pack partners
///      for Rank #1 (forming a 4-cycle disjoint pack), AND if Rank #2's conflict resource set differs
///      from Rank #1, also greedily selects up to 3 pairwise-disjoint pack partners for Rank #2.
fn select_conflict_aware_weth_fine_indices(
    sorted_c_indices: &[usize],
    cycles: &[WireMdbxR3aCycleInput],
    fine_top_k: usize,
) -> Vec<usize> {
    if fine_top_k == 0 || sorted_c_indices.is_empty() {
        return Vec::new();
    }
    let pool_cap = fine_top_k.min(sorted_c_indices.len());
    let top_slice = &sorted_c_indices[..pool_cap];
    let has_conflict_meta = top_slice
        .iter()
        .any(|&ci| !cycles[ci].conflict_resources.is_empty());
    if fine_top_k <= 3 || !has_conflict_meta {
        return top_slice.to_vec();
    }
    let mut selected = Vec::with_capacity(top_slice.len().min(9));
    let mut selected_set = HashSet::with_capacity(top_slice.len().min(9));
    let mut push_unique = |ci: usize| {
        if selected_set.insert(ci) {
            selected.push(ci);
        }
    };
    for &ci in top_slice.iter().take(3) {
        push_unique(ci);
    }
    let mut add_pack_partners = |anchor_ci: usize| {
        let mut used: HashSet<&str> = cycles[anchor_ci]
            .conflict_resources
            .iter()
            .map(String::as_str)
            .collect();
        let mut partners_added = 0usize;
        for &ci in top_slice {
            if ci == anchor_ci {
                continue;
            }
            let res = &cycles[ci].conflict_resources;
            if res.iter().any(|r| used.contains(r.as_str())) {
                continue;
            }
            for r in res {
                used.insert(r.as_str());
            }
            push_unique(ci);
            partners_added += 1;
            if partners_added >= 3 {
                break;
            }
        }
    };
    let r1 = top_slice[0];
    add_pack_partners(r1);
    if top_slice.len() >= 2 {
        let r2 = top_slice[1];
        let r1_set: HashSet<&str> = cycles[r1]
            .conflict_resources
            .iter()
            .map(String::as_str)
            .collect();
        let r2_set: HashSet<&str> = cycles[r2]
            .conflict_resources
            .iter()
            .map(String::as_str)
            .collect();
        if r1_set != r2_set {
            add_pack_partners(r2);
        }
    }
    selected
}

#[cfg(test)]
mod tests {
    use super::*;
    use revm::primitives::keccak256;
    use crate::state_db::{
        encode_compact_account, encode_compact_bytecode, encode_compact_storage_entry, RethAccount,
    };
    use signet_libmdbx::{DatabaseFlags, Environment, WriteFlags};

    fn make_temp_mdbx(name: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!(
            "revm_core_test_{name}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&p);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    /// Tiny EVM contract:
    /// - If calldata[0..4] == 0x11111111: SSTORE(0, CALLDATALOAD(4)), LOG1(0, 0, topic=0xaa..aa), RETURN(CALLDATALOAD(4))
    /// - Else: RETURN(SLOAD(0) + CALLDATALOAD(0))
    fn sample_pool_bytecode() -> Vec<u8> {
        // Simple deterministic contract:
        // PUSH1 0x00 CALLDATALOAD PUSH1 0xe0 SHR PUSH4 0x11111111 EQ PUSH1 0x1e JUMPI
        // (read path @0x11): PUSH1 0x00 SLOAD PUSH1 0x00 CALLDATALOAD ADD PUSH1 0x00 MSTORE PUSH1 0x20 PUSH1 0x00 RETURN
        // (write path @0x1e): JUMPDEST PUSH1 0x04 CALLDATALOAD DUP1 PUSH1 0x00 SSTORE PUSH1 0x00 MSTORE
        //   PUSH1 0xaa PUSH1 0x20 PUSH1 0x00 LOG1 PUSH1 0x20 PUSH1 0x00 RETURN
        let mut code = Vec::new();
        // 0x00: 60 00 35 60 e0 1c 63 11 11 11 11 14 60 1e 57 (15 bytes)
        code.extend_from_slice(&[
            0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c, 0x63, 0x11, 0x11, 0x11, 0x11, 0x14, 0x60, 0x1e,
            0x57,
        ]);
        // 0x0f: 60 00 54 60 00 35 01 60 00 52 60 20 60 00 f3 (15 bytes -> ends at 0x1e!)
        code.extend_from_slice(&[
            0x60, 0x00, 0x54, 0x60, 0x00, 0x35, 0x01, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00,
            0xf3,
        ]);
        assert_eq!(code.len(), 0x1e);
        // 0x1e: 5b 60 04 35 80 60 00 55 60 00 52 60 aa 60 20 60 00 a1 60 20 60 00 f3
        code.extend_from_slice(&[
            0x5b, 0x60, 0x04, 0x35, 0x80, 0x60, 0x00, 0x55, 0x60, 0x00, 0x52, 0x60, 0xaa, 0x60,
            0x20, 0x60, 0x00, 0xa1, 0x60, 0x20, 0x60, 0x00, 0xf3,
        ]);
        code
    }

    #[test]
    fn r1_victim_to_r2_r3a_and_300_edge_8core_pricing_on_real_mdbx() {
        let dir = make_temp_mdbx("e2e");
        let tip_block = 26_690_900u64;
        let tip_hash = B256::repeat_byte(0x42);
        let pool = Address::repeat_byte(0x77);
        let victim = Address::repeat_byte(0x55);
        let owner = Address::repeat_byte(0x88);
        let pool_code = sample_pool_bytecode();
        let pool_ch = keccak256(&pool_code);

        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_ha = tx.create_db(Some("HashedAccounts"), DatabaseFlags::empty()).unwrap();
            let db_hs = tx.create_db(Some("HashedStorages"), DatabaseFlags::DUP_SORT).unwrap();
            let db_bc = tx.create_db(Some("Bytecodes"), DatabaseFlags::empty()).unwrap();
            let db_hn = tx.create_db(Some("HeaderNumbers"), DatabaseFlags::empty()).unwrap();
            let db_cs = tx.create_db(Some("ChainState"), DatabaseFlags::empty()).unwrap();
            let db_sc = tx.create_db(Some("StageCheckpoints"), DatabaseFlags::empty()).unwrap();

            tx.put(
                db_ha,
                keccak256(pool.as_slice()).as_slice(),
                &encode_compact_account(&RethAccount {
                    nonce: 1,
                    balance: U256::ZERO,
                    code_hash: pool_ch,
                }),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_ha,
                keccak256(victim.as_slice()).as_slice(),
                &encode_compact_account(&RethAccount {
                    nonce: 9,
                    balance: U256::from(10_000_000_000_000_000_000u128),
                    code_hash: KECCAK_EMPTY,
                }),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_ha,
                keccak256(owner.as_slice()).as_slice(),
                &encode_compact_account(&RethAccount {
                    nonce: 1,
                    balance: U256::from(10_000_000_000_000_000_000u128),
                    code_hash: KECCAK_EMPTY,
                }),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_hs,
                keccak256(pool.as_slice()).as_slice(),
                &encode_compact_storage_entry(
                    &keccak256(U256::ZERO.to_be_bytes::<32>()).0,
                    U256::from(100u64),
                ),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_bc,
                pool_ch.as_slice(),
                &encode_compact_bytecode(&pool_code),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_hn,
                tip_hash.as_slice(),
                &tip_block.to_le_bytes(),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(db_cs, &[1u8], &tip_block.to_le_bytes(), WriteFlags::empty())
                .unwrap();
            let bn_be = tip_block.to_be_bytes();
            let nz = bn_be.iter().position(|&b| b != 0).unwrap();
            let mut fin = vec![(8 - nz) as u8];
            fin.extend_from_slice(&bn_be[nz..]);
            tx.put(db_sc, b"Finish", &fin, WriteFlags::empty()).unwrap();
            tx.commit().unwrap();
        }

        let state_db = Arc::new(
            StateDb::open_mdbx(&dir, MdbxOpenMode::ReadOnlyMmap, StateDbConfig::default()).unwrap(),
        );
        state_db.set_block_head(tip_block, tip_hash, &[]);
        let core = RevmCoreInner::new(state_db, 4).unwrap();

        let target_env = TargetBlockEnvInput {
            number: tip_block + 1,
            timestamp: 1_798_000_000, // OSAKA
            gas_limit: 60_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: format!("{:#x}", Address::ZERO),
            prevrandao: None,
            excess_blob_gas: 0,
            blob_base_fee: None,
        };

        // 1. R1 Victim Simulation: writes 500 to pool slot 0 + emits LOG1!
        let mut r1_data = vec![0x11, 0x11, 0x11, 0x11];
        r1_data.extend_from_slice(&U256::from(500u64).to_be_bytes::<32>());
        let r1 = core
            .simulate_victim_r1(&R1SimulateRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: target_env.clone(),
                calls: vec![SimCallInput {
                    from: format!("{victim:#x}"),
                    to: Some(format!("{pool:#x}")),
                    data: format!("0x{}", hex::encode(&r1_data)),
                    value: Some("0x0".to_string()),
                    gas: Some("0x100000".to_string()),
                    gas_limit: None,
                    gas_price: Some("0x3b9aca00".to_string()),
                    max_fee_per_gas: None,
                    max_priority_fee_per_gas: None,
                    nonce: None,
                    tx_type: None,
                    access_list: Vec::new(),
                    authorization_list: Vec::new(),
                    blob_versioned_hashes: Vec::new(),
                    max_fee_per_blob_gas: None,
                }],
                fetch_sender_nonce_for: Some(format!("{victim:#x}")),
                state_overrides: Vec::new(),
                required_code_bundle_ids: Vec::new(),
                emit_state_diff: true,
                validation: false,
            })
            .unwrap();
        assert!(r1.ok);
        assert_eq!(r1.on_chain_nonce.as_deref(), Some("0x9"));
        assert_eq!(r1.calls.len(), 1);
        assert_eq!(r1.calls[0].status, "0x1");
        assert_eq!(r1.calls[0].logs.len(), 1);
        assert!(r1.touched_addresses.contains(&format!("{pool:#x}")));

        // 2. Chain R1 stateDiff straight into L0 for R2 probe: pool returns SLOAD(0) + 7 = 507!
        let shared_overrides: Vec<AccountOverrideInput> = r1
            .state_diff
            .iter()
            .map(|sd| AccountOverrideInput {
                address: sd.address.clone(),
                balance: sd.balance.clone(),
                nonce: sd.nonce,
                code: sd.code.clone(),
                code_bundle_id: None,
                state_clear: None,
                state_diff: sd.state_diff.clone(),
            })
            .collect();
        let r2 = core
            .execute_r2_probes(&R2ProbesRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: target_env.clone(),
                required_code_bundle_ids: Vec::new(),
                shared_state_overrides: shared_overrides,
                envelopes: vec![R2EnvelopeInput {
                    id: "edge-1".to_string(),
                    state_overrides: Vec::new(),
                    calls: vec![R2CallInput {
                        from: format!("{owner:#x}"),
                        to: format!("{pool:#x}"),
                        data: format!("0x{}", hex::encode(U256::from(7u64).to_be_bytes::<32>())),
                        value: None,
                        gas_limit: 200_000,
                        gas_price: Some(1_000_000_000),
                    }],
                }],
                max_threads: Some(4),
                deadline_ms_from_now: Some(1000),
            })
            .unwrap();
        assert!(r2.ok);
        assert_eq!(r2.outcomes.len(), 1);
        assert_eq!(r2.outcomes[0].calls[0].status, "0x1");
        let r2_val = parse_u256(&r2.outcomes[0].calls[0].return_data).unwrap();
        assert_eq!(r2_val, U256::from(507u64));

        // 3. 300-edge 8-core parallel new-block pricing against MDBX (base slot 0 == 100)!
        let edges: Vec<DirtyEdgeProbeInput> = (0u64..300)
            .map(|i| DirtyEdgeProbeInput {
                id: format!("dirty-{i}"),
                from: format!("{owner:#x}"),
                to: format!("{pool:#x}"),
                data: format!("0x{}", hex::encode(U256::from(i).to_be_bytes::<32>())),
                value: None,
                gas_limit: 200_000,
                gas_price: Some(1_000_000_000),
                recorder: None,
                recorder_code_bundle_id: None,
                extra_overrides: Vec::new(),
            })
            .collect();
        let bp = core
            .price_dirty_edges_parallel(&DirtyEdgeBatchRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: target_env.clone(),
                required_code_bundle_ids: Vec::new(),
                shared_state_overrides: Vec::new(),
                default_recorder_code_bundle_id: None,
                harness_addresses: Vec::new(),
                edges,
                max_threads: Some(8),
                deadline_ms_from_now: Some(5000),
                skip_witness: None,
                touched_accounts_aware: None,
            })
            .unwrap();
        assert!(bp.ok);
        assert_eq!(bp.results.len(), 300);
        for (i, res) in bp.results.iter().enumerate() {
            assert_eq!(res.status, "0x1");
            assert_eq!(
                parse_u256(&res.return_data).unwrap(),
                U256::from(100 + i as u64)
            );
        }

        // 4. Stale parent hash MUST fail closed on R1, R2, R3a, and DirtyEdge pricing!
        let stale_hash = format!("{:#x}", B256::repeat_byte(0x99));
        let stale_r1 = core
            .simulate_victim_r1(&R1SimulateRequest {
                chain_id: 1,
                parent_hash: stale_hash,
                target_env,
                calls: Vec::new(),
                fetch_sender_nonce_for: None,
                state_overrides: Vec::new(),
                required_code_bundle_ids: Vec::new(),
                emit_state_diff: false,
                validation: false,
            })
            .unwrap();
        assert!(!stale_r1.ok);
        assert_eq!(stale_r1.stale_tip, Some(true));

        // 5. Pinned meta_txnid snapshot isolation MUST fail closed with ConcurrentMutation if MDBX advances mid-execution!
        let pinned_mode = core
            .state_db
            .verify_tip_for_parent(tip_hash)
            .expect("tip verified before commit");
        let l0_empty = L0Overlay::new();
        {
            // Commit a new MDBX write transaction advancing meta_txnid while pinned_mode holds the older txnid.
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_hs = tx.open_db(Some("HashedStorages")).unwrap();
            tx.put(
                db_hs,
                keccak256(pool.as_slice()).as_slice(),
                &encode_compact_storage_entry(
                    &keccak256(U256::from(1u64).to_be_bytes::<32>()).0,
                    U256::from(999u64),
                ),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.commit().unwrap();
        }
        let stale_snap_view = core.state_db.view_with_verified_mode(tip_hash, pinned_mode, &l0_empty);
        let err = stale_snap_view
            .storage_ref(pool, U256::from(1u64))
            .expect_err("mid-batch MDBX commit must trigger ConcurrentMutation");
        assert!(
            matches!(err, StateDbError::ConcurrentMutation(_)),
            "expected ConcurrentMutation, got {err:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// EVM contract for `TrackingDb` tests, dispatched by calldata[0]:
    /// - mode 0: SLOAD(slot 0) + SLOAD(slot 42 [zero]) + SSTORE(slot 99, 123) + STATICCALL(feeder @ slot 1, 0B) -> RETURN(sum)
    /// - mode 1: loop `count = calldataload(32)` times reading SLOAD(i) for i = 0..count -> RETURN(count)
    /// - mode 2: BLOCKHASH(number - 1) -> RETURN(hash)
    /// - mode 3: REVERT(0xdead)
    fn tracking_test_contract_bytecode(feeder: Address) -> Vec<u8> {
        let mut ops = Vec::new();
        // Read selector byte: PUSH1 0 CALLDATALOAD PUSH1 248 SHR
        ops.extend_from_slice(&[0x60, 0x00, 0x35, 0x60, 0xf8, 0x1c]);
        // mode == 0 -> jump to mode0
        ops.extend_from_slice(&[0x80, 0x60, 0x00, 0x14, 0x61, 0x00, 0x00, 0x57]);
        let j_m0 = ops.len() - 3;
        // mode == 1 -> jump to mode1
        ops.extend_from_slice(&[0x80, 0x60, 0x01, 0x14, 0x61, 0x00, 0x00, 0x57]);
        let j_m1 = ops.len() - 3;
        // mode == 2 -> jump to mode2
        ops.extend_from_slice(&[0x80, 0x60, 0x02, 0x14, 0x61, 0x00, 0x00, 0x57]);
        let j_m2 = ops.len() - 3;
        // default (mode 3): REVERT with 2 bytes 0xdead
        ops.extend_from_slice(&[0x61, 0xde, 0xad, 0x60, 0x00, 0x52, 0x60, 0x02, 0x60, 0x1e, 0xfd]);

        // mode0: JUMPDEST
        let off_m0 = ops.len();
        ops.push(0x5b);
        // SLOAD(0), SLOAD(42), ADD
        ops.extend_from_slice(&[0x60, 0x00, 0x54, 0x60, 0x2a, 0x54, 0x01]);
        // SSTORE(99, 123)
        ops.extend_from_slice(&[0x60, 0x7b, 0x60, 0x63, 0x55]);
        // STATICCALL(gas, feeder, 0, 0, 0, 32)
        ops.extend_from_slice(&[0x60, 0x20, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00]);
        ops.push(0x73); // PUSH20 feeder
        ops.extend_from_slice(feeder.as_slice());
        ops.extend_from_slice(&[0x5a, 0xfa, 0x50]); // GAS STATICCALL POP
        // ADD MLOAD(0) -> MSTORE(0) -> RETURN(0, 32)
        ops.extend_from_slice(&[0x60, 0x00, 0x51, 0x01, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        // mode1: JUMPDEST
        // count = calldataload(32), i = 0; while i < count { SLOAD(i); POP; i++ } RETURN(count)
        let off_m1 = ops.len();
        ops.push(0x5b);
        ops.extend_from_slice(&[0x60, 0x20, 0x35, 0x60, 0x00]); // stack: [count, i=0]
        let loop_head = ops.len();
        ops.push(0x5b); // JUMPDEST
        // if !(i < count) -> break
        ops.extend_from_slice(&[0x81, 0x81, 0x10]); // DUP2(count), DUP2(i), LT => i < count
        ops.extend_from_slice(&[0x15, 0x61, 0x00, 0x00, 0x57]); // ISZERO JUMPI done
        let j_done = ops.len() - 3;
        // DUP1 SLOAD POP PUSH1 1 ADD
        ops.extend_from_slice(&[0x80, 0x54, 0x50, 0x60, 0x01, 0x01]);
        // JUMP loop_head
        ops.extend_from_slice(&[0x61, (loop_head >> 8) as u8, (loop_head & 0xff) as u8, 0x56]);
        let off_done = ops.len();
        ops.push(0x5b); // JUMPDEST done: stack [count, i]
        ops.extend_from_slice(&[0x50, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        // mode2: JUMPDEST BLOCKHASH(NUMBER - 1) -> RETURN(32)
        let off_m2 = ops.len();
        ops.push(0x5b);
        ops.extend_from_slice(&[0x60, 0x01, 0x43, 0x03, 0x40, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        // Patch jump targets
        ops[j_m0] = (off_m0 >> 8) as u8;
        ops[j_m0 + 1] = (off_m0 & 0xff) as u8;
        ops[j_m1] = (off_m1 >> 8) as u8;
        ops[j_m1 + 1] = (off_m1 & 0xff) as u8;
        ops[j_m2] = (off_m2 >> 8) as u8;
        ops[j_m2 + 1] = (off_m2 & 0xff) as u8;
        ops[j_done] = (off_done >> 8) as u8;
        ops[j_done + 1] = (off_done & 0xff) as u8;
        ops
    }

    /// Feeder contract: returns SLOAD(7)
    fn feeder_contract_bytecode() -> Vec<u8> {
        vec![0x60, 0x07, 0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]
    }

    fn test_hop_diagnostic_slot() -> U256 {
        let hash = keccak256(b"BotVM.runtime.hop.diagnostic.key.v1");
        U256::from_be_bytes(hash.0)
    }

    /// Synthetic harness executor: reads HOP_DIAGNOSTIC_SLOT on self, calls recorder (which SSTOREs),
    /// then forwards calldata to `target` and returns target's output.
    fn harness_executor_bytecode(target: Address, recorder: Address) -> Vec<u8> {
        let diag_bytes = test_hop_diagnostic_slot().to_be_bytes::<32>();
        let mut ops = Vec::new();
        // SLOAD(HOP_DIAGNOSTIC_SLOT) POP
        ops.push(0x7f); // PUSH32
        ops.extend_from_slice(&diag_bytes);
        ops.extend_from_slice(&[0x54, 0x50]);
        // CALL(gas, recorder, 0, 0, 0, 0, 0) POP
        ops.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00]);
        ops.push(0x73);
        ops.extend_from_slice(recorder.as_slice());
        ops.extend_from_slice(&[0x5a, 0xf1, 0x50]);
        // CALLDATACOPY(0, 0, CALLDATASIZE)
        ops.extend_from_slice(&[0x36, 0x60, 0x00, 0x60, 0x00, 0x37]);
        // CALL(gas, target, 0, 0, CALLDATASIZE, 0, 32)
        ops.extend_from_slice(&[0x60, 0x20, 0x60, 0x00, 0x36, 0x60, 0x00, 0x60, 0x00]);
        ops.push(0x73);
        ops.extend_from_slice(target.as_slice());
        ops.extend_from_slice(&[0x5a, 0xf1, 0x15, 0x61, 0x00, 0x00, 0x57]);
        let j_rev = ops.len() - 3;
        ops.extend_from_slice(&[0x60, 0x20, 0x60, 0x00, 0xf3]);
        let off_rev = ops.len();
        ops.extend_from_slice(&[0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd]);
        ops[j_rev] = (off_rev >> 8) as u8;
        ops[j_rev + 1] = (off_rev & 0xff) as u8;
        ops
    }

    /// Synthetic recorder contract: SSTORE(5, 777), SLOAD(5) POP, STOP
    fn recorder_bytecode() -> Vec<u8> {
        vec![0x61, 0x03, 0x09, 0x60, 0x05, 0x55, 0x60, 0x05, 0x54, 0x50, 0x00]
    }

    #[test]
    fn tracking_db_captures_zero_sload_non_statediff_sstore_excludes_harness_and_fails_closed() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_691_000u64;
        let tip_hash = B256::repeat_byte(0x42);
        let owner = Address::repeat_byte(0x10);
        let executor = Address::repeat_byte(0x20);
        let recorder = Address::repeat_byte(0x30);
        let pool = Address::repeat_byte(0x77);
        let feeder = Address::repeat_byte(0x88);

        let pool_code = tracking_test_contract_bytecode(feeder);
        let pool_bc = build_bytecode(pool_code).unwrap();
        let pool_ch = pool_bc.hash_slow();

        let feeder_code = feeder_contract_bytecode();
        let feeder_bc = build_bytecode(feeder_code).unwrap();
        let feeder_ch = feeder_bc.hash_slow();

        let exec_code = harness_executor_bytecode(pool, recorder);
        let exec_bc = build_bytecode(exec_code.clone()).unwrap();
        let exec_ch = exec_bc.hash_slow();

        let rec_code = recorder_bytecode();
        let rec_bc = build_bytecode(rec_code.clone()).unwrap();
        let rec_ch = rec_bc.hash_slow();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: pool_ch,
                        code: Some(pool_bc.clone()),
                        account_id: None,
                    }),
                ),
                (
                    feeder,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: feeder_ch,
                        code: Some(feeder_bc.clone()),
                        account_id: None,
                    }),
                ),
            ],
            vec![
                ((pool, U256::ZERO), U256::from(100u64)),
                // NOTE: (pool, 42) is intentionally absent (= 0) to verify zero-value SLOAD capture!
                // NOTE: (feeder, 7) is on an address ABSENT from shared_state_overrides!
                ((feeder, U256::from(7u64)), U256::from(55u64)),
            ],
            vec![(pool_ch, pool_bc), (feeder_ch, feeder_bc)],
            &[(tip_num, tip_hash)],
        );

        let core = RevmCoreInner::new(state_db, 4).unwrap();
        {
            let mut bundles = core.code_bundles.write().unwrap();
            let map = Arc::make_mut(&mut *bundles);
            map.insert("b_exec".to_string(), (exec_ch, exec_bc));
            map.insert("b_rec".to_string(), (rec_ch, rec_bc));
        }

        let target_env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_000_000,
            gas_limit: 60_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        let shared_harness = vec![
            WireMdbxAccountOverride {
                address: owner,
                balance: Some(U256::from(10_000_000_000_000_000_000u128)),
                nonce: None,
                inline_code: None,
                code_bundle_id: None,
                state_clear: false,
                state_diff: vec![],
            },
            WireMdbxAccountOverride {
                address: executor,
                balance: Some(U256::ZERO),
                nonce: None,
                inline_code: None,
                code_bundle_id: Some(WireBundleId::Text("b_exec".to_string())),
                state_clear: false,
                state_diff: vec![(test_hop_diagnostic_slot(), U256::from(0x1234u64))],
            },
        ];

        // (a)+(b)+(c)+(d): mode 0 through harness (owner -> executor -> recorder + pool -> feeder)
        let mut cd_256 = vec![0x01u8; 1];
        cd_256.resize(32, 0);
        cd_256.extend_from_slice(&U256::from(256u64).to_be_bytes::<32>());

        let mut cd_257 = vec![0x01u8; 1];
        cd_257.resize(32, 0);
        cd_257.extend_from_slice(&U256::from(257u64).to_be_bytes::<32>());

        let resp = core
            .price_dirty_edges_parallel_core(&WireMdbxDirtyEdgeReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![
                    WireBundleId::Text("b_exec".to_string()),
                    WireBundleId::Text("b_rec".to_string()),
                ],
                shared_state_overrides: shared_harness.clone(),
                default_recorder_code_bundle_id: Some(WireBundleId::Text("b_rec".to_string())),
                harness_addresses: vec![owner, executor],
                edges: vec![
                    // Edge 0: mode 0 (SLOAD 0, SLOAD 42 [zero], SSTORE 99, STATICCALL feeder SLOAD 7; harness excluded!)
                    WireMdbxDirtyEdgeInput {
                        id: Some("e-normal".to_string()),
                        from: owner,
                        to: executor,
                        data: Bytes::from_static(&[0x00]),
                        value: U256::ZERO,
                        gas_limit: 2_000_000,
                        gas_price: Some(1_000_000_000),
                        recorder: Some(recorder),
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                    // Edge 1: mode 1 with exactly 256 unique SLOADs -> at cap, MUST still be witnessed!
                    WireMdbxDirtyEdgeInput {
                        id: Some("e-256".to_string()),
                        from: owner,
                        to: pool,
                        data: Bytes::from(cd_256),
                        value: U256::ZERO,
                        gas_limit: 5_000_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                    // Edge 2: mode 1 with 257 unique SLOADs -> overflow cap (>256), MUST fail closed!
                    WireMdbxDirtyEdgeInput {
                        id: Some("e-257-overflow".to_string()),
                        from: owner,
                        to: pool,
                        data: Bytes::from(cd_257),
                        value: U256::ZERO,
                        gas_limit: 5_000_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                    // Edge 3: mode 2 calls BLOCKHASH -> MUST fail closed!
                    WireMdbxDirtyEdgeInput {
                        id: Some("e-blockhash".to_string()),
                        from: owner,
                        to: pool,
                        data: Bytes::from_static(&[0x02]),
                        value: U256::ZERO,
                        gas_limit: 500_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                    // Edge 4: mode 3 reverts -> MUST fail closed!
                    WireMdbxDirtyEdgeInput {
                        id: Some("e-revert".to_string()),
                        from: owner,
                        to: pool,
                        data: Bytes::from_static(&[0x03]),
                        value: U256::ZERO,
                        gas_limit: 500_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                ],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
                skip_witness: false,
                touched_accounts_aware: false,
            })
            .unwrap();
        assert!(resp.ok);
        assert_eq!(resp.results.len(), 5);

        // Edge 0 assertions
        let r0 = &resp.results[0];
        assert!(r0.ok && r0.status_ok);
        assert!(!r0.unwitnessed_account_read);
        assert_eq!(U256::from_be_slice(r0.return_data.as_ref()), U256::from(155u64));
        // Must contain (pool, 0), (pool, 42 [zero!]), (pool, 99 [SSTORE!]), (feeder, 7 [non-stateDiff!])
        assert!(r0.witnessed_slots.contains(&(pool, B256::ZERO)));
        assert!(r0.witnessed_slots.contains(&(pool, B256::from(U256::from(42u64).to_be_bytes::<32>()))));
        assert!(r0.witnessed_slots.contains(&(pool, B256::from(U256::from(99u64).to_be_bytes::<32>()))));
        assert!(r0.witnessed_slots.contains(&(feeder, B256::from(U256::from(7u64).to_be_bytes::<32>()))));
        // Must NOT contain any harness address (owner, executor, recorder)!
        assert!(r0.witnessed_slots.iter().all(|(a, _)| *a != owner && *a != executor && *a != recorder));
        assert_eq!(r0.witnessed_slots.len(), 4);

        // Edge 1: exact 256 cap succeeds and emits all 256 slots
        let r1 = &resp.results[1];
        assert!(r1.ok && r1.status_ok);
        assert!(!r1.unwitnessed_account_read);
        assert_eq!(r1.witnessed_slots.len(), MAX_WITNESSED_SLOTS);

        // Edge 2: 257 slots -> overflow cap -> unwitnessed_account_read = true, empty witnessed_slots
        let r2 = &resp.results[2];
        assert!(r2.ok && r2.status_ok);
        assert!(r2.unwitnessed_account_read);
        assert!(r2.witnessed_slots.is_empty());

        // Edge 3: BLOCKHASH -> unwitnessed_account_read = true, empty witnessed_slots
        let r3 = &resp.results[3];
        assert!(r3.ok && r3.status_ok);
        assert!(r3.unwitnessed_account_read);
        assert!(r3.witnessed_slots.is_empty());

        // Edge 4: Revert -> unwitnessed_account_read = true, empty witnessed_slots
        let r4 = &resp.results[4];
        assert!(r4.ok && !r4.status_ok);
        assert!(r4.unwitnessed_account_read);
        assert!(r4.witnessed_slots.is_empty());

        // (g): Non-storage override (`balance`) on non-harness address `feeder` -> fail closed!
        let mut with_non_storage_ov = shared_harness.clone();
        with_non_storage_ov.push(WireMdbxAccountOverride {
            address: feeder,
            balance: Some(U256::from(1u64)),
            nonce: None,
            inline_code: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: vec![],
        });
        let resp_ov = core
            .price_dirty_edges_parallel_core(&WireMdbxDirtyEdgeReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                shared_state_overrides: with_non_storage_ov,
                default_recorder_code_bundle_id: Some(WireBundleId::Text("b_rec".to_string())),
                harness_addresses: vec![owner, executor],
                edges: vec![WireMdbxDirtyEdgeInput {
                    id: Some("e-nonstorage-ov".to_string()),
                    from: owner,
                    to: executor,
                    data: Bytes::from_static(&[0x00]),
                    value: U256::ZERO,
                    gas_limit: 2_000_000,
                    gas_price: Some(1_000_000_000),
                    recorder: Some(recorder),
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
                skip_witness: false,
                touched_accounts_aware: false,
            })
            .unwrap();
        assert!(resp_ov.ok);
        assert!(resp_ov.results[0].ok && resp_ov.results[0].status_ok);
        assert!(resp_ov.results[0].unwitnessed_account_read);
        assert!(resp_ov.results[0].witnessed_slots.is_empty());

        // (h) Astra P0 #1 regression: untrusted external WS stateDiff writing HOP_DIAGNOSTIC_SLOT
        // onto a real pool/feeder MUST NOT classify that contract as harness or suppress its slots!
        let mut with_spoofed_diag = shared_harness;
        with_spoofed_diag.push(WireMdbxAccountOverride {
            address: feeder,
            balance: None,
            nonce: None,
            inline_code: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: vec![(test_hop_diagnostic_slot(), U256::from(1u64))],
        });
        with_spoofed_diag.push(WireMdbxAccountOverride {
            address: pool,
            balance: None,
            nonce: None,
            inline_code: None,
            code_bundle_id: None,
            state_clear: false,
            state_diff: vec![(test_hop_diagnostic_slot(), U256::from(1u64))],
        });
        let resp_spoof = core
            .price_dirty_edges_parallel_core(&WireMdbxDirtyEdgeReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env,
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                shared_state_overrides: with_spoofed_diag,
                default_recorder_code_bundle_id: Some(WireBundleId::Text("b_rec".to_string())),
                harness_addresses: vec![owner, executor],
                edges: vec![WireMdbxDirtyEdgeInput {
                    id: Some("e-spoof-diag".to_string()),
                    from: owner,
                    to: executor,
                    data: Bytes::from_static(&[0x00]),
                    value: U256::ZERO,
                    gas_limit: 2_000_000,
                    gas_price: Some(1_000_000_000),
                    recorder: Some(recorder),
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
                skip_witness: false,
                touched_accounts_aware: false,
            })
            .unwrap();
        assert!(resp_spoof.ok);
        let rs = &resp_spoof.results[0];
        assert!(rs.ok && rs.status_ok);
        assert!(!rs.unwitnessed_account_read);
        assert!(rs.witnessed_slots.contains(&(pool, B256::ZERO)));
        assert!(rs.witnessed_slots.contains(&(feeder, B256::from(U256::from(7u64).to_be_bytes::<32>()))));
        assert_eq!(rs.witnessed_slots.len(), 4);
    }

    #[test]
    fn json_vs_binary_byte_identical_parity_across_dirty_edge_r2_and_r3a() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_692_000u64;
        let tip_hash = B256::repeat_byte(0x71);
        let owner = Address::repeat_byte(0x11);
        let pool = Address::repeat_byte(0x22);
        let profit_token = Address::repeat_byte(0x33);

        let pool_code = sample_pool_bytecode();
        let pool_bc = build_bytecode(pool_code).unwrap();
        let pool_ch = pool_bc.hash_slow();

        // Contract that adds/subtracts executor balance at `profit_token` slot 0?
        // Simpler: use `profit_token = Address::ZERO` (native ETH balance) or `pre_balance_slot = Some(0)` on `pool`!
        // With `profit_token = pool`, `executor = pool`, `pre_balance_slot = Some(0)`:
        // calling `0x11111111 || new_val` SSTOREs `new_val` into `pool` slot 0 -> post_balance = new_val!
        // So `new_val = 250` gives positive profit +150, `new_val = 40` gives negative profit -60!
        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: pool_ch,
                        code: Some(pool_bc.clone()),
                        account_id: None,
                    }),
                ),
                (
                    profit_token,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![((pool, U256::ZERO), U256::from(100u64))],
            vec![(pool_ch, pool_bc)],
            &[(tip_num, tip_hash)],
        );
        let core = RevmCoreInner::new(state_db, 4).unwrap();

        let target_env_json = TargetBlockEnvInput {
            number: tip_num + 1,
            timestamp: 1_798_000_000,
            gas_limit: 60_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: format!("{:#x}", Address::ZERO),
            prevrandao: None,
            excess_blob_gas: 0,
            blob_base_fee: None,
        };
        let target_env_wire = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_000_000,
            gas_limit: 60_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        // 1. DirtyEdge JSON vs Binary parity (including witnessedSlots!)
        let de_json = core
            .price_dirty_edges_parallel(&DirtyEdgeBatchRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: target_env_json.clone(),
                required_code_bundle_ids: vec![],
                shared_state_overrides: vec![],
                default_recorder_code_bundle_id: None,
                harness_addresses: vec![],
                edges: vec![DirtyEdgeProbeInput {
                    id: "de-0".to_string(),
                    from: format!("{owner:#x}"),
                    to: format!("{pool:#x}"),
                    data: format!("0x{}", hex::encode(U256::from(23u64).to_be_bytes::<32>())),
                    value: None,
                    gas_limit: 200_000,
                    gas_price: Some(1_000_000_000),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
                skip_witness: None,
                touched_accounts_aware: None,
            })
            .unwrap();
        let de_bin_bytes = core
            .price_dirty_edges_parallel_core(
                &WireMdbxDirtyEdgeReq {
                    chain_id: 1,
                    parent_hash: tip_hash,
                    target_env: target_env_wire.clone(),
                    blob_base_fee: None,
                    required_code_bundle_ids: vec![],
                    shared_state_overrides: vec![],
                    default_recorder_code_bundle_id: None,
                    harness_addresses: vec![],
                    edges: vec![WireMdbxDirtyEdgeInput {
                        id: Some("de-0".to_string()),
                        from: owner,
                        to: pool,
                        data: Bytes::copy_from_slice(&U256::from(23u64).to_be_bytes::<32>()),
                        value: U256::ZERO,
                        gas_limit: 200_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    }],
                    max_threads: Some(2),
                    deadline_ms_from_now: Some(5_000),
                    skip_witness: false,
                    touched_accounts_aware: false,
                },
            )
            .unwrap();
        let de_bin = de_bin_bytes;
        assert_eq!(de_json.ok, de_bin.ok);
        assert_eq!(de_json.threads_used, de_bin.threads_used as usize);
        assert_eq!(de_json.results.len(), de_bin.results.len());
        assert_eq!(de_json.results[0].id, de_bin.results[0].id.clone().unwrap());
        assert_eq!(de_json.results[0].status, if de_bin.results[0].status_ok { "0x1" } else { "0x0" });
        assert_eq!(de_json.results[0].gas_used, format!("{:#x}", de_bin.results[0].gas_used));
        assert_eq!(
            de_json.results[0].return_data,
            format!("0x{}", hex::encode(de_bin.results[0].return_data.as_ref()))
        );
        let bin_slots: Vec<(String, String)> = de_bin.results[0]
            .witnessed_slots
            .iter()
            .map(|(a, s)| (format!("{a:#x}"), format!("{s:#x}")))
            .collect();
        assert_eq!(de_json.results[0].witnessed_slots.as_ref(), Some(&bin_slots));
        assert_eq!(bin_slots, vec![(format!("{pool:#x}"), format!("{:#x}", B256::ZERO))]);

        // 2. R2Envelopes JSON vs Binary parity (including state_clear!)
        let r2_json = core
            .execute_r2_probes(&R2ProbesRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: target_env_json.clone(),
                required_code_bundle_ids: vec![],
                shared_state_overrides: vec![AccountOverrideInput {
                    address: format!("{pool:#x}"),
                    balance: None,
                    nonce: None,
                    code: None,
                    code_bundle_id: None,
                    state_clear: Some(true),
                    state_diff: vec![],
                }],
                envelopes: vec![R2EnvelopeInput {
                    id: "r2-0".to_string(),
                    state_overrides: vec![],
                    calls: vec![R2CallInput {
                        from: format!("{owner:#x}"),
                        to: format!("{pool:#x}"),
                        data: format!("0x{}", hex::encode(U256::from(19u64).to_be_bytes::<32>())),
                        value: None,
                        gas_limit: 200_000,
                        gas_price: Some(1_000_000_000),
                    }],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
            })
            .unwrap();
        let r2_bin_bytes = core
            .execute_r2_probes_core(&WireMdbxR2Req {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env_wire.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                shared_state_overrides: vec![WireMdbxAccountOverride {
                    address: pool,
                    balance: None,
                    nonce: None,
                    inline_code: None,
                    code_bundle_id: None,
                    state_clear: true,
                    state_diff: vec![],
                }],
                envelopes: vec![WireMdbxR2EnvelopeInput {
                    id: Some("r2-0".to_string()),
                    state_overrides: vec![],
                    calls: vec![WireMdbxR2CallInput {
                        from: owner,
                        to: pool,
                        data: Bytes::copy_from_slice(&U256::from(19u64).to_be_bytes::<32>()),
                        value: U256::ZERO,
                        gas_limit: 200_000,
                        gas_price: Some(1_000_000_000),
                    }],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
            })
            .unwrap();
        let r2_bin = r2_bin_bytes;
        assert!(r2_json.ok && r2_bin.ok);
        assert_eq!(r2_json.outcomes[0].calls[0].status, "0x1");
        assert!(r2_bin.outcomes[0].calls[0].status_ok);
        assert_eq!(
            r2_json.outcomes[0].calls[0].gas_used,
            format!("{:#x}", r2_bin.outcomes[0].calls[0].gas_used)
        );
        assert_eq!(
            r2_json.outcomes[0].calls[0].pre_refund_inner_gas_used,
            r2_bin.outcomes[0].calls[0]
                .pre_refund_inner_gas_used
                .map(|g| format!("{g:#x}"))
        );
        assert_eq!(
            r2_json.outcomes[0].calls[0].return_data,
            format!("0x{}", hex::encode(r2_bin.outcomes[0].calls[0].return_data.as_ref()))
        );
        // state_clear zeroed slot 0 (100 -> 0), so return value is 0 + 19 = 19!
        assert_eq!(U256::from_be_slice(r2_bin.outcomes[0].calls[0].return_data.as_ref()), U256::from(19u64));

        // 3. R3aSizing JSON vs Binary parity (template patch with positive + negative signed grossProfit!)
        let mut tmpl = vec![0x11, 0x11, 0x11, 0x11];
        tmpl.extend_from_slice(&[0u8; 32]);
        let r3a_json = core
            .execute_r3a_sizing(&R3aSizingRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: target_env_json,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![R3aCycleSizingInput {
                    id: "c-0".to_string(),
                    profit_token: format!("{pool:#x}"),
                    executor: format!("{pool:#x}"),
                    owner: format!("{owner:#x}"),
                    template_calldata_hex: Some(format!("0x{}", hex::encode(&tmpl))),
                    patch_offsets16: vec![20],
                    patch_offsets32: vec![],
                    min_return_offsets: vec![],
                    amounts_hex: vec!["0xfa".to_string(), "0x28".to_string()], // 250 (+150), 40 (-60)
                    max_amount_in: None,
                    calls: vec![],
                    pre_balance_slot: Some("0x0".to_string()),
                    gas_limit: 300_000,
                    gas_price: Some(1_000_000_000),
                    value: None,
                    state_overrides: vec![],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
                two_stage: None,
            })
            .unwrap();
        let r3a_bin_bytes = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env_wire,
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![WireMdbxR3aCycleInput {
                    id: Some("c-0".to_string()),
                    profit_token: pool,
                    executor: pool,
                    owner,
                    pre_balance_slot: Some(U256::ZERO),
                    gas_limit: 300_000,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    max_amount_in: None,
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    state_overrides: vec![],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![],
                        min_return_offsets32: vec![],
                        template_calldata: tmpl,
                        amounts: vec![U256::from(250u64), U256::from(40u64)],
                    },
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
                two_stage: None,
            })
            .unwrap();
        let r3a_bin = r3a_bin_bytes;
        assert!(r3a_json.ok && r3a_bin.ok);
        assert_eq!(r3a_json.cycles.len(), 1);
        assert_eq!(r3a_bin.cycles.len(), 1);
        assert_eq!(r3a_json.cycles[0].ok, r3a_bin.cycles[0].ok);
        for t in 0..2 {
            let tj = &r3a_json.cycles[0].trials[t];
            let tb = &r3a_bin.cycles[0].trials[t];
            let ex = tb.exec.as_ref().unwrap();
            assert_eq!(tj.amount_hex, format_wire_r3a_amount(&tb.amount));
            assert_eq!(tj.ok, tb.ok);
            assert_eq!(tj.status.as_deref(), Some(if ex.status_ok { "0x1" } else { "0x0" }));
            assert_eq!(tj.gas_used.as_deref(), Some(format!("{:#x}", ex.gas_used).as_str()));
            assert_eq!(
                tj.pre_refund_inner_gas_used,
                ex.pre_refund_inner_gas_used.map(|g| format!("{g:#x}"))
            );
            assert_eq!(tj.pre_balance.as_deref(), Some(format!("{:#x}", ex.pre_balance).as_str()));
            assert_eq!(tj.post_balance.as_deref(), Some(format!("{:#x}", ex.post_balance).as_str()));
            assert_eq!(
                tj.gross_profit.as_deref(),
                Some(format_signed_profit_parts(ex.gross_profit_negative, ex.gross_profit_abs).as_str())
            );
            assert_eq!(
                tj.return_data.as_deref(),
                Some(format!("0x{}", hex::encode(ex.return_data.as_ref())).as_str())
            );
        }
        assert_eq!(r3a_json.cycles[0].trials[0].gross_profit.as_deref(), Some("0x96")); // +150
        assert_eq!(r3a_json.cycles[0].trials[1].gross_profit.as_deref(), Some("-60"));  // -60
    }

    /// Parameterized concave curve contract for Two-Stage R3a REVM tests.
    ///
    /// Storage layout on `pool` (which also serves as `profit_token` + `executor` with `pre_balance_slot = Some(0)`):
    /// - slot 0: `balance` (initialized to e.g. `10e18` wei)
    /// - slot 1: `mode`:
    ///     - `0` => authentic REVERT with 4-byte sentinel `0xdeadc0de`
    ///     - `1` => `INVALID` opcode (0xfe -> `ExecutionResult::Halt`)
    ///     - `2` => concave parabola: reads `x = CALLDATALOAD(4)`, computes:
    ///              `lin = SLOAD(2) * x`, `quad = (SLOAD(3) * x * x) / SLOAD(4)`.
    ///              If `lin >= quad`: `SSTORE(0, SLOAD(0) + (lin - quad))` and returns `lin - quad`.
    ///              Else if `SLOAD(5) != 0`: REVERT with `0xdeadc0de`.
    ///              Else: `SSTORE(0, SLOAD(0) - (quad - lin))` and returns `0`.
    fn concave_r3a_test_contract_bytecode() -> Vec<u8> {
        let mut ops = Vec::new();
        // mode = SLOAD(1)
        ops.extend_from_slice(&[0x60, 0x01, 0x54]);
        // if mode == 0 -> jump revert_lbl
        ops.extend_from_slice(&[0x80, 0x15, 0x61, 0x00, 0x00, 0x57]);
        let j_rev0 = ops.len() - 3;
        // if mode == 1 -> jump halt_lbl
        ops.extend_from_slice(&[0x80, 0x60, 0x01, 0x14, 0x61, 0x00, 0x00, 0x57]);
        let j_halt = ops.len() - 3;
        // POP mode; mode == 2 parabola:
        ops.push(0x50);
        // x = CALLDATALOAD(4); MSTORE(0x40, x)
        ops.extend_from_slice(&[0x60, 0x04, 0x35, 0x60, 0x40, 0x52]);
        // lin = SLOAD(2) * x; MSTORE(0x60, lin)
        ops.extend_from_slice(&[0x60, 0x40, 0x51, 0x60, 0x02, 0x54, 0x02, 0x60, 0x60, 0x52]);
        // quad = (SLOAD(3) * x * x) / SLOAD(4); MSTORE(0x80, quad)
        // Stack for DIV: DIV pops a (top), b (second) -> a / b.
        // Push SLOAD(4) first (denom), then SLOAD(3)*x*x on top -> DIV computes (SLOAD(3)*x*x) / SLOAD(4).
        ops.extend_from_slice(&[
            0x60, 0x04, 0x54, // denom
            0x60, 0x40, 0x51, // x
            0x80, 0x02, // x * x
            0x60, 0x03, 0x54, 0x02, // SLOAD(3) * x * x
            0x04, // DIV -> quad
            0x60, 0x80, 0x52, // MSTORE(0x80, quad)
        ]);
        // Check if lin < quad -> jump neg_lbl. LT pops a (top=lin), b (second=quad) -> lin < quad
        ops.extend_from_slice(&[
            0x60, 0x80, 0x51, // quad
            0x60, 0x60, 0x51, // lin
            0x10, // lin < quad
            0x61, 0x00, 0x00, 0x57, // JUMPI neg_lbl
        ]);
        let j_neg = ops.len() - 3;

        // Positive/zero profit: profit = lin - quad. SUB pops a (top=lin), b (second=quad) -> lin - quad
        ops.extend_from_slice(&[
            0x60, 0x80, 0x51, // quad
            0x60, 0x60, 0x51, // lin
            0x03, // profit = lin - quad
            0x80, // dup profit
            0x60, 0x00, 0x54, 0x01, // pre + profit
            0x60, 0x00, 0x55, // SSTORE(0, pre + profit)
            0x60, 0x00, 0x52, // MSTORE(0, profit)
            0x60, 0x20, 0x60, 0x00, 0xf3, // RETURN(0, 32)
        ]);

        // neg_lbl:
        let off_neg = ops.len();
        ops.push(0x5b); // JUMPDEST
        // if SLOAD(5) != 0 -> jump revert_lbl
        ops.extend_from_slice(&[0x60, 0x05, 0x54, 0x61, 0x00, 0x00, 0x57]);
        let j_rev_neg = ops.len() - 3;
        // loss = quad - lin; SSTORE(0, SLOAD(0) - loss); RETURN(0, 32) with 0
        ops.extend_from_slice(&[
            0x60, 0x60, 0x51, // lin
            0x60, 0x80, 0x51, // quad
            0x03, // loss = quad - lin
            0x60, 0x00, 0x54, // pre (top), loss (second)
            0x03, // pre - loss
            0x60, 0x00, 0x55, // SSTORE(0, pre - loss)
            0x60, 0x00, 0x60, 0x00, 0x52, // MSTORE(0, 0)
            0x60, 0x20, 0x60, 0x00, 0xf3, // RETURN(0, 32)
        ]);

        // revert_lbl: MSTORE(0, 0xdeadc0de << 224); REVERT(0, 4)
        let off_rev = ops.len();
        ops.push(0x5b); // JUMPDEST
        ops.extend_from_slice(&[
            0x63, 0xde, 0xad, 0xc0, 0xde, // PUSH4 0xdeadc0de
            0x60, 0xe0, 0x1b, // SHL 224
            0x60, 0x00, 0x52, // MSTORE(0)
            0x60, 0x04, 0x60, 0x00, 0xfd, // REVERT(0, 4)
        ]);

        // halt_lbl: INVALID (0xfe)
        let off_halt = ops.len();
        ops.push(0x5b); // JUMPDEST
        ops.push(0xfe); // INVALID

        ops[j_rev0] = (off_rev >> 8) as u8;
        ops[j_rev0 + 1] = (off_rev & 0xff) as u8;
        ops[j_rev_neg] = (off_rev >> 8) as u8;
        ops[j_rev_neg + 1] = (off_rev & 0xff) as u8;
        ops[j_halt] = (off_halt >> 8) as u8;
        ops[j_halt + 1] = (off_halt & 0xff) as u8;
        ops[j_neg] = (off_neg >> 8) as u8;
        ops[j_neg + 1] = (off_neg & 0xff) as u8;
        ops
    }

    fn make_curve_template() -> Vec<u8> {
        let mut tmpl = vec![0xaa, 0xbb, 0xcc, 0xdd];
        tmpl.extend_from_slice(&[0u8; 32]);
        tmpl
    }

    fn make_trial_ok(amt: u128, profit: i128) -> WireMdbxR3aTrialOutcome {
        let (neg, abs) = if profit < 0 {
            (true, U256::from((-profit) as u128))
        } else {
            (false, U256::from(profit as u128))
        };
        WireMdbxR3aTrialOutcome {
            amount: WireR3aAmount::U256(U256::from(amt)),
            ok: true,
            timed_out: false,
            not_run: false,
            evm_error: None,
            exec: Some(WireR3aExecFields {
                status_ok: true,
                gas_used: 150_000,
                pre_refund_inner_gas_used: Some(120_000),
                pre_balance: U256::from(10_000_000_000_000_000_000u128),
                post_balance: U256::from(10_000_000_000_000_000_000u128),
                gross_profit_negative: neg,
                gross_profit_abs: abs,
                return_data: Bytes::new(),
                error: None,
            }),
        }
    }

    fn make_trial_revert(amt: u128) -> WireMdbxR3aTrialOutcome {
        WireMdbxR3aTrialOutcome {
            amount: WireR3aAmount::U256(U256::from(amt)),
            ok: true,
            timed_out: false,
            not_run: false,
            evm_error: None,
            exec: Some(WireR3aExecFields {
                status_ok: false,
                gas_used: 50_000,
                pre_refund_inner_gas_used: Some(30_000),
                pre_balance: U256::from(10_000_000_000_000_000_000u128),
                post_balance: U256::from(10_000_000_000_000_000_000u128),
                gross_profit_negative: false,
                gross_profit_abs: U256::ZERO,
                return_data: Bytes::from_static(&[0xde, 0xad, 0xc0, 0xde]),
                error: Some("revert".to_string()),
            }),
        }
    }

    #[test]
    fn concave_upper_bound_zero_false_kills_property_and_edge_cases() {
        // 1. Worked thin-pool example: k=0, f(0.01)=4uETH, f(0.06)=1uETH => u_concave = 24uETH
        let t_thin = vec![
            make_trial_ok(10_000_000_000_000_000, 4_000_000_000_000),
            make_trial_ok(60_000_000_000_000_000, 1_000_000_000_000),
        ];
        assert_eq!(
            compute_concave_upper_bound(&t_thin, 0),
            Some(U256::from(24_000_000_000_000u128))
        );

        // 2. Adversarial steep plunge at k=0: f(x) = 100*x - 99*x^2 => true peak f(0.505) = 25.25
        // Measured at x0=100 (f=100) and x1=200 (f=-19600): right-backward bound protects (0, x0)!
        let t_steep = vec![make_trial_ok(100, 100), make_trial_ok(200, -19_600)];
        let u_steep = compute_concave_upper_bound(&t_steep, 0).unwrap();
        assert!(
            u_steep >= U256::from(2_526u64),
            "u_concave ({u_steep}) must upper-bound true peak 2525 on (0, x0)"
        );

        // 3. Rising/unpeaked curve (`best_idx == trials.len() - 1`) MUST return None (fail open).
        let t_rising = vec![make_trial_ok(100, 10), make_trial_ok(500, 40)];
        assert_eq!(compute_concave_upper_bound(&t_rising, 1), None);

        // 4. Exhaustive sweep across 60 concave quadratics `f(x) = a*x - b*x^2 / 1_000_000`:
        //    Verify `u_concave >= true_peak` for EVERY single bracketed curve (ZERO false kills!).
        let grids: [&[u128]; 3] = [
            &[10, 60, 250, 1_000, 4_000, 16_000],
            &[50, 200, 800, 3_200, 12_800],
            &[100, 150, 400, 1_500, 6_000],
        ];
        for grid in grids {
            for a in [20u128, 100, 500, 2_000, 10_000] {
                for b in [50u128, 400, 2_000, 20_000] {
                    // True continuous peak x* = (a * 1_000_000) / (2 * b), f(x*) = a^2 * 1_000_000 / (4 * b)
                    let true_peak = (a * a * 1_000_000) / (4 * b);
                    let mut trials = Vec::new();
                    let mut best_idx = None;
                    let mut best_val = 0i128;
                    for (idx, &x) in grid.iter().enumerate() {
                        let lin = (a * x) as i128;
                        let quad = ((b * x * x) / 1_000_000) as i128;
                        let prof = lin - quad;
                        trials.push(make_trial_ok(x, prof));
                        if prof > best_val {
                            best_val = prof;
                            best_idx = Some(idx);
                        }
                        if idx > 0 && prof <= 0 {
                            break;
                        }
                    }
                    if let Some(k) = best_idx {
                        if let Some(u) = compute_concave_upper_bound(&trials, k) {
                            assert!(
                                u >= U256::from(true_peak),
                                "FALSE KILL! grid={grid:?} a={a} b={b} k={k} u={u} < true_peak={true_peak}"
                            );
                        }
                    }
                }
            }
        }

        // 5. Also verify `trial_{k+1}` revert at k >= 1 STILL upper-bounds true_peak!
        // f(x) = 1000*x - x^2 => peak at x=500, f(500) = 250_000
        let t_rev_after = vec![
            make_trial_ok(100, 90_000),
            make_trial_ok(300, 210_000),
            make_trial_revert(1_200),
        ];
        let u_rev = compute_concave_upper_bound(&t_rev_after, 1).unwrap();
        assert!(u_rev >= U256::from(250_000u64), "u_rev={u_rev} < 250_000");

        // 6. P0 #1 Regression (Astra exact UniV2 counterexample):
        //    f(x) = 0.01503 * x / (0.00501 + x) - x
        //    At x_0 = 0.01 WETH (1e16): f(0.01) = 13_324_450_366_422 wei (~13.32 uETH > 0)
        //    At x_1 = 0.05 WETH (5e16): f(0.05) < 0 -> BotVM authentic revert!
        //    True peak x* = 0.003667 WETH yields 2_685 uETH >> 200 uETH gas_floor!
        //    compute_concave_upper_bound MUST return None (fail open) when k == 0 and trials[1] reverts!
        let t_univ2_k0_revert = vec![
            make_trial_ok(10_000_000_000_000_000, 13_324_450_366_422),
            make_trial_revert(50_000_000_000_000_000),
        ];
        assert_eq!(
            compute_concave_upper_bound(&t_univ2_k0_revert, 0),
            None,
            "k==0 with trials[1] revert MUST fail open (unbounded above on (0, x_0))"
        );

        // 7. P0 #1 Regression: InfraOrHaltError at trials[k+1] MUST fail open (return None).
        let mut t_halt_next = make_trial_revert(1_200);
        t_halt_next.exec.as_mut().unwrap().error = Some("halt: OutOfGas".to_string());
        let t_with_halt = vec![
            make_trial_ok(100, 90_000),
            make_trial_ok(300, 210_000),
            t_halt_next,
        ];
        assert_eq!(
            compute_concave_upper_bound(&t_with_halt, 1),
            None,
            "InfraOrHaltError at trials[k+1] MUST fail open"
        );

        // 8. P0 #2 Regression: conservative gas_floor uses min_pos_gas over 0..=best_idx with (g - 10_000)*4/5.
        let mut g_small = make_trial_ok(100, 50_000_000_000_000);
        g_small.exec.as_mut().unwrap().gas_used = 150_000;
        let mut g_large = make_trial_ok(300, 120_000_000_000_000);
        g_large.exec.as_mut().unwrap().gas_used = 260_000;
        let basefee = U256::from(1_000_000_000u64); // 1 gwei
        let gas_floor = compute_conservative_gas_floor_wei(
            &[g_small, g_large],
            1,
            260_000,
            basefee,
            U256::ZERO,
        );
        // min_pos_gas = 150_000 => conservative_gas_units = (150_000 - 10_000) * 4 / 5 = 112_000 => 112 uETH
        assert_eq!(gas_floor, U256::from(112_000_000_000_000u128));
        // A curve with u_concave = 180 uETH satisfies: best_gas_used*basefee (260 uETH) > u_concave >= gas_floor (112 uETH)
        let u_mid = U256::from(180_000_000_000_000u128);
        assert!(U256::from(260_000u64) * basefee > u_mid);
        assert!(gas_floor <= u_mid);
    }

    /// Exact UniV2 counterexample contract from Astra P0 #1:
    /// `out = (1503 * 1e13 * x) / (501 * 1e13 + x)`:
    /// - If `out > x`: `SSTORE(0, SLOAD(0) + (out - x))` and returns `out - x`.
    /// - Else: authentic REVERT (`0xdeadc0de`) matching BotVM `minimumReturn = amountIn + 1`.
    fn univ2_k0_revert_counterexample_bytecode() -> Vec<u8> {
        let mut ops = Vec::new();
        // x = CALLDATALOAD(4); MSTORE(0x40, x)
        ops.extend_from_slice(&[0x60, 0x04, 0x35, 0x60, 0x40, 0x52]);
        // denom = 5_010_000_000_000_000 + x (0x0011cca4d6f82000 + x)
        // num   = 15_030_000_000_000_000 * x (0x003565ee84e86000 * x)
        // Stack for DIV: push denom first, then num on top -> num / denom
        ops.push(0x67); // PUSH8 5_010_000_000_000_000
        ops.extend_from_slice(&5_010_000_000_000_000u64.to_be_bytes());
        ops.extend_from_slice(&[0x60, 0x40, 0x51, 0x01]); // denom = 5.01e15 + x
        ops.push(0x67); // PUSH8 15_030_000_000_000_000
        ops.extend_from_slice(&15_030_000_000_000_000u64.to_be_bytes());
        ops.extend_from_slice(&[0x60, 0x40, 0x51, 0x02]); // num = 15.03e15 * x
        ops.push(0x04); // out = num / denom
        ops.extend_from_slice(&[0x60, 0x60, 0x52]); // MSTORE(0x60, out)
        // If !(out > x) -> jump rev (i.e. GT(out, x) == 0 -> JUMPI rev). GT pops a(top=out), b(second=x) -> out > x
        ops.extend_from_slice(&[
            0x60, 0x40, 0x51, // x
            0x60, 0x60, 0x51, // out
            0x11, // out > x
            0x15, // ISZERO
            0x61, 0x00, 0x00, 0x57, // JUMPI rev
        ]);
        let j_rev = ops.len() - 3;
        // profit = out - x; SSTORE(0, SLOAD(0) + profit); RETURN(profit)
        ops.extend_from_slice(&[
            0x60, 0x40, 0x51, // x
            0x60, 0x60, 0x51, // out
            0x03, // profit = out - x
            0x80,
            0x60, 0x00, 0x54, 0x01,
            0x60, 0x00, 0x55,
            0x60, 0x00, 0x52,
            0x60, 0x20, 0x60, 0x00, 0xf3,
        ]);
        let off_rev = ops.len();
        ops.push(0x5b); // JUMPDEST
        ops.extend_from_slice(&[
            0x63, 0xde, 0xad, 0xc0, 0xde,
            0x60, 0xe0, 0x1b,
            0x60, 0x00, 0x52,
            0x60, 0x04, 0x60, 0x00, 0xfd,
        ]);
        ops[j_rev] = (off_rev >> 8) as u8;
        ops[j_rev + 1] = (off_rev & 0xff) as u8;
        ops
    }

    #[test]
    fn two_stage_r3a_p0_regressions_univ2_k0_revert_and_conservative_gas_floor() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_696_000u64;
        let tip_hash = B256::repeat_byte(0x95);
        let owner = Address::repeat_byte(0x11);
        let weth = Address::repeat_byte(0xc0);
        let pre_bal = U256::from(10_000_000_000_000_000_000u128);
        let base_fee = 1_000_000_000u64; // 1 gwei

        let univ2_code = univ2_k0_revert_counterexample_bytecode();
        let curve_code = concave_r3a_test_contract_bytecode();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![(
                owner,
                Some(AccountInfo {
                    balance: U256::from(100_000_000_000_000_000_000u128),
                    nonce: 1,
                    code_hash: KECCAK_EMPTY,
                    code: None,
                    account_id: None,
                }),
            )],
            vec![],
            vec![],
            &[(tip_num, tip_hash)],
        );
        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let tmpl = make_curve_template();
        let target_env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_200_000,
            gas_limit: 60_000_000,
            base_fee_per_gas: base_fee,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        // 1. P0 #1 E2E REVM Regression: Exact UniV2 counterexample at x_0 = 0.01 WETH, x_1 = 0.05 WETH (reverts!)
        //    with gas_floor ~ 200 uETH (min_net_profit_wei = 175 uETH).
        //    MUST fail open in Step B-2 (pruned_stage == None) and Step B-3 MUST find profit > 2_500 uETH!
        let resp_p0_1 = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![WireMdbxR3aCycleInput {
                    id: Some("univ2-k0-rev".to_string()),
                    profit_token: weth,
                    executor: weth,
                    owner,
                    pre_balance_slot: Some(U256::ZERO),
                    gas_limit: 400_000,
                    gas_price: Some(base_fee),
                    value: U256::ZERO,
                    max_amount_in: None,
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    state_overrides: vec![WireMdbxAccountOverride {
                        address: weth,
                        balance: None,
                        nonce: None,
                        inline_code: Some(univ2_code),
                        code_bundle_id: None,
                        state_clear: false,
                        state_diff: vec![(U256::ZERO, pre_bal)],
                    }],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![],
                        min_return_offsets32: vec![],
                        template_calldata: tmpl.clone(),
                        amounts: vec![
                            U256::from(10_000_000_000_000_000u128), // 0.01 WETH -> +13.32 uETH
                            U256::from(50_000_000_000_000_000u128), // 0.05 WETH -> reverts!
                        ],
                    },
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: weth,
                    min_net_profit_wei: Some(U256::from(175_000_000_000_000u128)),
                    fine_top_k: Some(3),
                    fine_count: Some(4),
                }),
            })
            .unwrap();
        assert!(resp_p0_1.ok);
        let c1 = &resp_p0_1.cycles[0];
        assert!(c1.ok);
        let ts1 = c1.two_stage.as_ref().unwrap();
        assert_eq!(ts1.pruned_stage, None, "UniV2 k==0 revert MUST survive Step B-2!");
        assert!(!ts1.fine_probes.is_empty(), "UniV2 k==0 revert MUST enter Step B-3!");
        // Coarse trial 0 = ~13.32 uETH, trial 1 = revert; Step B-3 probes left midpoint 0.00667 WETH -> ~1_914.5 uETH (>> 200 uETH gas_floor)!
        assert_eq!(c1.trials[1].exec.as_ref().unwrap().error.as_deref(), Some("revert"));
        let best1 = ts1.best.as_ref().unwrap();
        assert!(
            best1.best_gross_abs > U256::from(1_900_000_000_000_000u128),
            "Step B-3 must discover profitable peak > 1900 uETH (>> 200 uETH gas_floor), got {}",
            best1.best_gross_abs
        );

        // 2. P0 #2 E2E REVM Regression: conservative gas_floor `(min_pos_gas - 10_000) * 4 / 5`
        //    prevents pruning a cycle where `best_gas_used * basefee > u_concave >= conservative_gas_units * basefee`.
        //    Our curve contract executes in ~31_000 gas -> at basefee = 10 gwei:
        //      - raw best_gas_used * basefee ~ 310 uETH
        //      - conservative_gas_units = (31_000 - 10_000) * 4 / 5 ~ 16_800 -> ~168 uETH!
        //    Pick curve f(x) = 800_000_000_000 * x - 800_000_000 * x^2 (peak at x=500 -> 200 uETH)
        //    with coarse grid [200, 500, 800]:
        //      f(200) = 128 uETH, f(500) = 200 uETH, f(800) = 128 uETH
        //      u_concave = 200 + ceil((200 - 128) * 300 / 300) = 272 uETH!
        //    Notice: raw gas (~310 uETH) > u_concave (272 uETH) >= conservative gas_floor (~168 uETH)!
        let high_base_fee = 10_000_000_000u64; // 10 gwei
        let mut target_env_hi = target_env;
        target_env_hi.base_fee_per_gas = high_base_fee;
        let resp_p0_2 = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env_hi,
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![WireMdbxR3aCycleInput {
                    id: Some("margin-survive".to_string()),
                    profit_token: weth,
                    executor: weth,
                    owner,
                    pre_balance_slot: Some(U256::ZERO),
                    gas_limit: 400_000,
                    gas_price: Some(high_base_fee),
                    value: U256::ZERO,
                    max_amount_in: None,
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    state_overrides: vec![WireMdbxAccountOverride {
                        address: weth,
                        balance: None,
                        nonce: None,
                        inline_code: Some(curve_code),
                        code_bundle_id: None,
                        state_clear: false,
                        state_diff: vec![
                            (U256::ZERO, pre_bal),
                            (U256::from(1u64), U256::from(2u64)),
                            (U256::from(2u64), U256::from(800_000_000_000u128)),
                            (U256::from(3u64), U256::from(800_000_000u128)),
                            (U256::from(4u64), U256::from(1u64)),
                            (U256::from(5u64), U256::ZERO),
                        ],
                    }],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![],
                        min_return_offsets32: vec![],
                        template_calldata: tmpl,
                        amounts: vec![U256::from(200u64), U256::from(500u64), U256::from(800u64)],
                    },
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: weth,
                    min_net_profit_wei: Some(U256::ZERO),
                    fine_top_k: Some(3),
                    fine_count: Some(4),
                }),
            })
            .unwrap();
        assert!(resp_p0_2.ok);
        let c2 = &resp_p0_2.cycles[0];
        assert!(c2.ok);
        let ts2 = c2.two_stage.as_ref().unwrap();
        let raw_best_gas_cost = U256::from(ts2.best.as_ref().unwrap().best_gas_used) * U256::from(high_base_fee);
        let cons_gas_cost = compute_conservative_gas_floor_wei(
            &c2.trials[..3],
            1,
            ts2.best.as_ref().unwrap().best_gas_used,
            U256::from(high_base_fee),
            U256::ZERO,
        );
        let u_conc = compute_concave_upper_bound(&c2.trials[..3], 1).unwrap();
        assert!(
            raw_best_gas_cost > u_conc && cons_gas_cost <= u_conc,
            "test precondition: raw={raw_best_gas_cost} > u={u_conc} >= cons={cons_gas_cost}"
        );
        assert_eq!(ts2.pruned_stage, None, "cycle must survive Step B-2 under conservative gas_floor!");
        assert!(!ts2.fine_probes.is_empty());
    }

    #[test]
    fn two_stage_r3a_step_a_pruning_deep_pool_early_break_concave_gate_and_fine_search() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_695_000u64;
        let tip_hash = B256::repeat_byte(0x91);
        let owner = Address::repeat_byte(0x11);
        let weth_pool = Address::repeat_byte(0xaa);
        let non_weth_pool = Address::repeat_byte(0xbb);

        let curve_bc = build_bytecode(concave_r3a_test_contract_bytecode()).unwrap();
        let curve_ch = curve_bc.hash_slow();

        let pre_bal = U256::from(10_000_000_000_000_000_000u128); // 10 WETH
        let base_fee = 1_000_000_000u64; // 1 gwei => ~55k gas = ~55 uETH gas_floor

        // Helper to seed an address with our parameterized curve bytecode + slots.
        let mut accounts = vec![(
            owner,
            Some(AccountInfo {
                balance: U256::from(100_000_000_000_000_000_000u128),
                nonce: 1,
                code_hash: KECCAK_EMPTY,
                code: None,
                account_id: None,
            }),
        )];
        let mut storages: Vec<((Address, U256), U256)> = Vec::new();
        let mut add_pool = |addr: Address, mode: u64, a: u128, b: u128, d: u128, rev_neg: u64| {
            accounts.push((
                addr,
                Some(AccountInfo {
                    balance: U256::ZERO,
                    nonce: 1,
                    code_hash: curve_ch,
                    code: Some(curve_bc.clone()),
                    account_id: None,
                }),
            ));
            storages.push(((addr, U256::ZERO), pre_bal));
            storages.push(((addr, U256::from(1u64)), U256::from(mode)));
            storages.push(((addr, U256::from(2u64)), U256::from(a)));
            storages.push(((addr, U256::from(3u64)), U256::from(b)));
            storages.push(((addr, U256::from(4u64)), U256::from(d)));
            storages.push(((addr, U256::from(5u64)), U256::from(rev_neg)));
        };

        // Pools for Test 1 (Step A: revert, gross<=0, halt) + Test 2 (deep-pool winner)
        let p_rev = Address::repeat_byte(0x31);
        let p_zero = Address::repeat_byte(0x32);
        let p_halt = Address::repeat_byte(0x33);
        let p_deep = Address::repeat_byte(0x34);
        // Pools for Test 3 (Step B-1 early-break across 3+ cycles)
        let p_eb1 = Address::repeat_byte(0x41);
        let p_eb2 = Address::repeat_byte(0x42);
        let p_eb3 = Address::repeat_byte(0x43);
        // Pools for Test 4 (Step B-2: thin WETH, borderline concave WETH, thin non-WETH, rising WETH)
        let p_thin_weth = Address::repeat_byte(0x51);
        let p_borderline = Address::repeat_byte(0x52);
        let p_thin_nonweth = Address::repeat_byte(0x53);
        let p_rising = Address::repeat_byte(0x54);
        // Pools for Test 5 (Step B-3 top-K ranking across 5 WETH + 1 non-WETH)
        let p_tk1 = Address::repeat_byte(0x61);
        let p_tk2 = Address::repeat_byte(0x62);
        let p_tk3 = Address::repeat_byte(0x63);
        let p_tk4 = Address::repeat_byte(0x64);
        let p_tk5 = Address::repeat_byte(0x65);

        // Mode 0: authentic revert (0xdeadc0de)
        add_pool(p_rev, 0, 0, 0, 1, 0);
        // Mode 2: gross(x) <= 0 for all x >= 1 (A=0, B=1, D=1)
        add_pool(p_zero, 2, 0, 1, 1, 0);
        // Mode 1: INVALID opcode (Halt)
        add_pool(p_halt, 1, 0, 0, 1, 0);

        // Deep-pool winner: f(x) = 200_000_000_000 * x - 20_000_000 * x^2 / 1
        // With x in [10, 600, 2_000, 8_000, 20_000]:
        //   x=10: f(10) = 2e12 - 2e9 = 1.998e12 wei (~2 uETH << gas_floor ~ 50 uETH!)
        //   Peak at x* = 2e11 / 4e7 = 5_000! f(5_000) = 500e12 (500 uETH >> gas_floor!)
        //   Coarse at x=2_000: 320 uETH; at x=8_000: 320 uETH; at x=20_000: -4_000 uETH!
        add_pool(p_deep, 2, 200_000_000_000, 20_000_000, 1, 0);

        // Early-break pools (3 cycles): f(x) = 200_000_000 * x - 200_000 * x^2
        //   Peak at x* = 500, zero at x = 1_000.
        //   Grid: [100, 400, 1_200, 3_000, 6_000, 12_000]
        //   x=100 (+18e9), x=400 (+48e9), x=1200 (-48e9 <= 0 => EARLY BREAK! 3000/6000/12000 skipped!)
        add_pool(p_eb1, 2, 200_000_000, 200_000, 1, 0); // negative profit early-break
        add_pool(p_eb2, 2, 200_000_000, 200_000, 1, 1); // revert early-break
        add_pool(p_eb3, 2, 200_000_000, 200_000, 1, 0);

        // Hopeless thin WETH: f(x) = 1_000_000 * x - 1_000 * x^2 (peak at x=500, f(500) = 250e6 wei = 0.00025 uETH << 50 uETH gas_floor!)
        add_pool(p_thin_weth, 2, 1_000_000, 1_000, 1, 0);
        // Same thin curve for non-WETH profit_token (MUST fail open through Step B-2!)
        add_pool(p_thin_nonweth, 2, 1_000_000, 1_000, 1, 0);

        // Borderline concave WETH winner:
        // Gas ~ 55_000 * 1 gwei = ~55 uETH (55e12 wei). Set min_net_profit_wei = 100e12 => gas_floor ~ 155 uETH!
        // Curve: f(x) = 1_000_000_000 * x - 1_000_000 * x^2
        //   Peak at x* = 500, f(500) = 250_000_000_000_000 (250 uETH > 155 uETH gas_floor!)
        //   Coarse grid: [10, 80, 900, 1_200]
        //     f(10)  =  9.9e12 ( 9.9 uETH < 155 uETH)
        //     f(80)  = 73.6e12 (73.6 uETH < 155 uETH)
        //     f(900) = 90.0e12 (90.0 uETH < 155 uETH)  <-- ALL coarse points < gas_floor!
        //     f(1200)= -240e12 (< 0)
        //   Concave upper bound at k=2 (x=900) covers peak 250 uETH > 155 uETH -> MUST NOT PRUNE!
        //   Step B-3 parabolic fine search finds x* ~ 500 -> profit ~ 250 uETH > gas_floor!
        add_pool(p_borderline, 2, 1_000_000_000, 1_000_000, 1, 0);

        // Rising / unpeaked WETH curve: f(x) = 100_000_000 * x - 1 * x^2
        // On grid [10, 50, 200]: still rising at x=200 with f(200) = 20e9 << gas_floor,
        // MUST fail open in Step B-2 (not bracketed!) and run Step B-3!
        add_pool(p_rising, 2, 100_000_000, 1, 1, 0);

        // Top-K WETH cycles with distinct peaks (500, 400, 300, 200, 180 uETH):
        add_pool(p_tk1, 2, 2_000_000_000, 2_000_000, 1, 0); // peak 500 uETH at x=500
        add_pool(p_tk2, 2, 1_600_000_000, 1_600_000, 1, 0); // peak 400 uETH at x=500
        add_pool(p_tk3, 2, 1_200_000_000, 1_200_000, 1, 0); // peak 300 uETH at x=500
        add_pool(p_tk4, 2, 800_000_000, 800_000, 1, 0); // peak 200 uETH at x=500
        add_pool(p_tk5, 2, 720_000_000, 720_000, 1, 0); // peak 180 uETH at x=500

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            accounts,
            storages,
            vec![(curve_ch, curve_bc)],
            &[(tip_num, tip_hash)],
        );
        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let tmpl = make_curve_template();
        let target_env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_100_000,
            gas_limit: 60_000_000,
            base_fee_per_gas: base_fee,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        let mk_cyc = |id: &str, pool: Address, profit_token: Address, amounts: &[u128], max_in: Option<u128>| {
            WireMdbxR3aCycleInput {
                id: Some(id.to_string()),
                profit_token,
                executor: pool,
                owner,
                pre_balance_slot: Some(U256::ZERO),
                gas_limit: 400_000,
                gas_price: Some(base_fee),
                value: U256::ZERO,
                max_amount_in: max_in.map(U256::from),
                conflict_resources: Vec::new(),
                run_full_coarse_grid: None,
                state_overrides: vec![],
                body: WireMdbxR3aCycleBody::InlineTemplate {
                    patch_offsets16: vec![20],
                    patch_offsets32: vec![],
                    min_return_offsets32: vec![],
                    template_calldata: tmpl.clone(),
                    amounts: amounts.iter().copied().map(U256::from).collect(),
                },
            }
        };

        // --- Case A: Dead frame (Step A prunes revert + gross<=0, Halt fails closed) ---
        let resp_a = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![
                    mk_cyc("rev", p_rev, p_rev, &[10, 100, 1_000], None),
                    mk_cyc("zero", p_zero, p_zero, &[10, 100, 1_000], None),
                    mk_cyc("halt", p_halt, p_halt, &[10, 100, 1_000], None),
                ],
                max_threads: Some(4),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: p_rev,
                    min_net_profit_wei: None,
                    fine_top_k: Some(3),
                    fine_count: Some(4),
                }),
            })
            .unwrap();
        assert!(resp_a.ok);
        // Revert cycle on 3 tiers: Step A probes a0, a_mid (1), a_last (2) -> all revert -> StageA!
        let c_rev = &resp_a.cycles[0];
        assert!(c_rev.ok);
        assert_eq!(c_rev.trials.len(), 3);
        assert_eq!(c_rev.two_stage.as_ref().unwrap().pruned_stage, Some(WireMdbxR3aPrunedStage::StageA));
        assert_eq!(c_rev.two_stage.as_ref().unwrap().trials_run, Some(3));
        assert!(c_rev.trials.iter().all(|t| !t.not_run));
        let rev_ex = c_rev.trials[0].exec.as_ref().unwrap();
        assert!(!rev_ex.status_ok);
        assert_eq!(rev_ex.error.as_deref(), Some("revert"));
        assert_eq!(rev_ex.return_data.as_ref(), &[0xde, 0xad, 0xc0, 0xde]);
        // Non-positive cycle on 3 tiers: probes a0, a_mid (1), a_last (2) -> StageA!
        let c_zero = &resp_a.cycles[1];
        assert!(c_zero.ok);
        assert_eq!(c_zero.trials.len(), 3);
        assert_eq!(c_zero.two_stage.as_ref().unwrap().pruned_stage, Some(WireMdbxR3aPrunedStage::StageA));
        assert_eq!(c_zero.two_stage.as_ref().unwrap().trials_run, Some(3));
        // Halt cycle: fails closed IMMEDIATELY on a0 (ok=false, pruned_stage=None, a1/a2 explicitly `not_run`!)
        let c_halt = &resp_a.cycles[2];
        assert!(!c_halt.ok);
        assert_eq!(c_halt.trials.len(), 3);
        assert_eq!(c_halt.two_stage.as_ref().unwrap().pruned_stage, None);
        assert_eq!(c_halt.two_stage.as_ref().unwrap().trials_run, Some(1));
        assert!(!c_halt.trials[0].not_run);
        assert!(c_halt.trials[1].not_run && c_halt.trials[1].exec.is_none());
        assert!(c_halt.trials[2].not_run && c_halt.trials[2].exec.is_none());

        // --- Case B: Deep-pool winner passes Step A even when gross(p) << gas_floor, then fine-searches to peak! ---
        let resp_deep = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![mk_cyc("deep", p_deep, p_deep, &[10, 600, 2_000, 8_000, 20_000], None)],
                max_threads: Some(4),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: p_deep,
                    min_net_profit_wei: Some(U256::ZERO),
                    fine_top_k: Some(3),
                    fine_count: Some(4),
                }),
            })
            .unwrap();
        assert!(resp_deep.ok);
        let cd = &resp_deep.cycles[0];
        assert!(cd.ok);
        let cd_ts = cd.two_stage.as_ref().unwrap();
        assert_eq!(cd_ts.pruned_stage, None);
        // Probe p=10 had gross = 1.998e12 (~2 uETH) << gas_floor (~50 uETH), yet MUST survive Step A!
        assert_eq!(
            cd.trials[0].exec.as_ref().unwrap().gross_profit_abs,
            U256::from(1_998_000_000_000u128)
        );
        // Parabolic vertex must land right on true peak x* = 5_000!
        let xv = cd_ts.x_vertex.expect("x_vertex computed");
        assert!(
            xv >= U256::from(4_990u64) && xv <= U256::from(5_010u64),
            "expected x_vertex ~ 5000, got {xv}"
        );
        assert!(!cd_ts.fine_probes.is_empty());
        // Best gross from Step B-3 (~500 uETH) MUST strictly beat coarse best (320 uETH at x=2000/8000)!
        let best = cd_ts.best.as_ref().unwrap();
        assert!(
            best.best_gross_abs > U256::from(499_000_000_000_000u128),
            "fine search must find true peak ~500 uETH > 320 uETH coarse best, got {}",
            best.best_gross_abs
        );

        // --- Case C: Step B-1 Early-Break across >= 3 surviving cycles ---
        let resp_eb = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![
                    mk_cyc("eb1", p_eb1, p_eb1, &[100, 400, 1_200, 3_000, 6_000, 12_000], None),
                    mk_cyc("eb2", p_eb2, p_eb2, &[100, 400, 1_200, 3_000, 6_000, 12_000], None),
                    mk_cyc("eb3", p_eb3, p_eb3, &[100, 400, 1_200, 3_000, 6_000, 12_000], None),
                ],
                max_threads: Some(4),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: weth_pool, // non-WETH -> skip B-2; fine_count=0 -> skip B-3
                    min_net_profit_wei: None,
                    fine_top_k: Some(3),
                    fine_count: Some(0),
                }),
            })
            .unwrap();
        assert!(resp_eb.ok);
        for c in &resp_eb.cycles {
            assert!(c.ok);
            // Must have executed only 3 trials (100, 400, 1200) and marked 3000, 6000, 12000 as explicit `not_run`!
            assert_eq!(c.trials.len(), 6, "cycle {:?} must emit all 6 coarse tiers", c.id);
            assert_eq!(c.two_stage.as_ref().unwrap().trials_run, Some(3));
            assert!(c.trials[..3].iter().all(|t| !t.not_run && t.exec.is_some()));
            assert!(c.trials[3..].iter().all(|t| t.not_run && t.ok && !t.timed_out && t.exec.is_none()));
            assert_eq!(c.two_stage.as_ref().unwrap().best.as_ref().unwrap().best_amount, U256::from(400u64));
        }

        // --- Case D: Step B-2 Concave EV Gate (thin WETH pruned, borderline concave SURVIVES, non-WETH fails open, rising fails open + maxAmountIn clamping) ---
        // Note: all WETH cycles here use `profit_token = p_*`, so set `weth_address` by using a shared WETH storage override?
        // Instead, give each test cycle `profit_token = weth_pool`? Wait: our test contract writes slot 0 on SELF (`executor`).
        // So set `weth_address = p_thin_weth` for thin test, OR even better: use `state_overrides` on `weth_pool` per cycle!
        // Look: `cyc.state_overrides` supports per-cycle storage overrides on `weth_pool`!
        let mk_shared_token_cyc = |id: &str, token_addr: Address, a: u128, b: u128, amounts: &[u128], max_in: Option<u128>| {
            WireMdbxR3aCycleInput {
                id: Some(id.to_string()),
                profit_token: token_addr,
                executor: token_addr,
                owner,
                pre_balance_slot: Some(U256::ZERO),
                gas_limit: 400_000,
                gas_price: Some(base_fee),
                value: U256::ZERO,
                max_amount_in: max_in.map(U256::from),
                conflict_resources: Vec::new(),
                run_full_coarse_grid: None,
                state_overrides: vec![WireMdbxAccountOverride {
                    address: token_addr,
                    balance: None,
                    nonce: None,
                    inline_code: Some(concave_r3a_test_contract_bytecode()),
                    code_bundle_id: None,
                    state_clear: false,
                    state_diff: vec![
                        (U256::ZERO, pre_bal),
                        (U256::from(1u64), U256::from(2u64)),
                        (U256::from(2u64), U256::from(a)),
                        (U256::from(3u64), U256::from(b)),
                        (U256::from(4u64), U256::from(1u64)),
                        (U256::from(5u64), U256::ZERO),
                    ],
                }],
                body: WireMdbxR3aCycleBody::InlineTemplate {
                    patch_offsets16: vec![20],
                    patch_offsets32: vec![],
                    min_return_offsets32: vec![],
                    template_calldata: tmpl.clone(),
                    amounts: amounts.iter().copied().map(U256::from).collect(),
                },
            }
        };

        let b2_req = WireMdbxR3aReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env: target_env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: vec![],
            state_overrides: vec![],
            cycles: vec![
                // 0. Hopeless thin WETH: peak 0.25 uETH << 155 uETH -> MUST prune at StageBEv
                mk_shared_token_cyc("thin-weth", weth_pool, 1_000_000_000, 1_000_000, &[10, 80, 900, 1_200], None),
                // 1. Borderline concave WETH: all coarse points < 155 uETH (9.9, 73.6, 90 uETH), true peak 250 uETH > 155 uETH -> MUST survive & find ~250 uETH!
                mk_shared_token_cyc("borderline-weth", weth_pool, 1_000_000_000_000, 1_000_000_000, &[10, 80, 900, 1_200], None),
                // 2. Non-WETH thin curve: MUST fail open (never pruned at StageBEv, runs fine search!)
                mk_shared_token_cyc("thin-nonweth", non_weth_pool, 1_000_000_000, 1_000_000, &[10, 80, 900, 1_200], None),
                // 3. Rising WETH curve with max_amount_in = 350: MUST fail open in B-2 and clamp fine probes <= 350!
                mk_shared_token_cyc("rising-weth", weth_pool, 100_000_000, 1, &[10, 50, 200], Some(350)),
            ],
            max_threads: Some(4),
            deadline_ms_from_now: Some(5_000),
            two_stage: Some(WireMdbxR3aTwoStageConfig {
                enabled: true,
                weth_address: weth_pool,
                min_net_profit_wei: Some(U256::from(100_000_000_000_000u128)), // +100 uETH => gas_floor ~ 155 uETH
                fine_top_k: Some(3),
                fine_count: Some(4),
            }),
        };
        let resp_b2 = core.execute_r3a_sizing_core(&b2_req).unwrap();
        assert!(resp_b2.ok);
        // 0: thin WETH pruned at StageBEv with 0 fine probes
        let ts0 = resp_b2.cycles[0].two_stage.as_ref().unwrap();
        assert_eq!(ts0.pruned_stage, Some(WireMdbxR3aPrunedStage::StageBEv));
        assert!(ts0.fine_probes.is_empty());
        // 1: borderline concave WETH SURVIVES Step B-2 and finds peak ~250 uETH > 155 uETH!
        let ts1 = resp_b2.cycles[1].two_stage.as_ref().unwrap();
        assert_eq!(ts1.pruned_stage, None);
        assert!(!ts1.fine_probes.is_empty());
        assert!(
            ts1.best.as_ref().unwrap().best_gross_abs > U256::from(240_000_000_000_000u128),
            "borderline concave winner must reach ~250 uETH in B-3, got {}",
            ts1.best.as_ref().unwrap().best_gross_abs
        );
        // 2: non-WETH thin curve fails open through Step B-2 AND enters Step B-3!
        let ts2 = resp_b2.cycles[2].two_stage.as_ref().unwrap();
        assert_eq!(ts2.pruned_stage, None);
        assert!(!ts2.fine_probes.is_empty());
        // 3: rising WETH curve fails open through Step B-2 AND respects max_amount_in = 350!
        let ts3 = resp_b2.cycles[3].two_stage.as_ref().unwrap();
        assert_eq!(ts3.pruned_stage, None);
        assert!(!ts3.fine_probes.is_empty());
        assert!(
            ts3.fine_probes.iter().all(|&p| p <= U256::from(350u64)),
            "all fine probes must respect max_amount_in=350, got {:?}",
            ts3.fine_probes
        );

        // --- Case E: Step B-3 Top-K ranking (5 WETH + 1 non-WETH with fine_top_k = 2) + Binary/JSON parity ---
        let topk_req = WireMdbxR3aReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env: target_env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: vec![],
            state_overrides: vec![],
            cycles: vec![
                mk_shared_token_cyc("w-low", weth_pool, 720_000_000_000, 720_000_000, &[10, 200, 800, 1_100], None),
                mk_shared_token_cyc("w-best", weth_pool, 2_000_000_000_000, 2_000_000_000, &[10, 200, 800, 1_100], None),
                mk_shared_token_cyc("w-mid", weth_pool, 1_200_000_000_000, 1_200_000_000, &[10, 200, 800, 1_100], None),
                mk_shared_token_cyc("w-2nd", weth_pool, 1_600_000_000_000, 1_600_000_000, &[10, 200, 800, 1_100], None),
                mk_shared_token_cyc("w-4th", weth_pool, 800_000_000_000, 800_000_000, &[10, 200, 800, 1_100], None),
                mk_shared_token_cyc("non-weth", non_weth_pool, 1_000_000_000, 1_000_000, &[10, 200, 800, 1_100], None),
            ],
            max_threads: Some(4),
            deadline_ms_from_now: Some(5_000),
            two_stage: Some(WireMdbxR3aTwoStageConfig {
                enabled: true,
                weth_address: weth_pool,
                min_net_profit_wei: None,
                fine_top_k: Some(2),
                fine_count: Some(4),
            }),
        };
        let topk_bin_bytes = core
            .execute_r3a_sizing_core(&topk_req)
            .unwrap();
        let topk_resp = topk_bin_bytes;
        assert!(topk_resp.ok);
        // Only w-best (#1) and w-2nd (#3) + non-weth (#5) enter Step B-3; #0, #2, #4 are StageBTopk!
        assert_eq!(topk_resp.cycles[0].two_stage.as_ref().unwrap().pruned_stage, Some(WireMdbxR3aPrunedStage::StageBTopk));
        assert!(topk_resp.cycles[0].two_stage.as_ref().unwrap().fine_probes.is_empty());
        assert_eq!(topk_resp.cycles[1].two_stage.as_ref().unwrap().pruned_stage, None);
        assert!(!topk_resp.cycles[1].two_stage.as_ref().unwrap().fine_probes.is_empty());
        assert_eq!(topk_resp.cycles[2].two_stage.as_ref().unwrap().pruned_stage, Some(WireMdbxR3aPrunedStage::StageBTopk));
        assert_eq!(topk_resp.cycles[3].two_stage.as_ref().unwrap().pruned_stage, None);
        assert!(!topk_resp.cycles[3].two_stage.as_ref().unwrap().fine_probes.is_empty());
        assert_eq!(topk_resp.cycles[4].two_stage.as_ref().unwrap().pruned_stage, Some(WireMdbxR3aPrunedStage::StageBTopk));
        // Non-WETH NEVER dropped by WETH top-K!
        assert_eq!(topk_resp.cycles[5].two_stage.as_ref().unwrap().pruned_stage, None);
        assert!(!topk_resp.cycles[5].two_stage.as_ref().unwrap().fine_probes.is_empty());

        // Verify JSON (`execute_r3a_sizing`) vs Binary (`execute_r3a_sizing_bin`) parity on two-stage!
        let topk_json = core
            .execute_r3a_sizing(&R3aSizingRequest {
                chain_id: 1,
                parent_hash: format!("{tip_hash:#x}"),
                target_env: TargetBlockEnvInput {
                    number: target_env.number,
                    timestamp: target_env.timestamp,
                    gas_limit: target_env.gas_limit,
                    base_fee_per_gas: target_env.base_fee_per_gas,
                    fee_recipient: format!("{:#x}", target_env.fee_recipient),
                    prevrandao: None,
                    excess_blob_gas: 0,
                    blob_base_fee: None,
                },
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: topk_req
                    .cycles
                    .iter()
                    .map(|c| {
                        let WireMdbxR3aCycleBody::InlineTemplate {
                            ref patch_offsets16,
                            ref template_calldata,
                            ref amounts,
                            ..
                        } = c.body
                        else {
                            unreachable!()
                        };
                        R3aCycleSizingInput {
                            id: c.id.clone().unwrap_or_default(),
                            profit_token: format!("{:#x}", c.profit_token),
                            executor: format!("{:#x}", c.executor),
                            owner: format!("{:#x}", c.owner),
                            template_calldata_hex: Some(format!("0x{}", hex::encode(template_calldata))),
                            patch_offsets16: patch_offsets16.iter().map(|&o| o as usize).collect(),
                            patch_offsets32: vec![],
                            min_return_offsets: vec![],
                            amounts_hex: amounts.iter().map(|a| format!("{a:#x}")).collect(),
                            max_amount_in: c.max_amount_in.map(|m| format!("{m:#x}")),
                            calls: vec![],
                            pre_balance_slot: c.pre_balance_slot.map(|s| format!("{s:#x}")),
                            gas_limit: c.gas_limit,
                            gas_price: c.gas_price,
                            value: None,
                            state_overrides: c
                                .state_overrides
                                .iter()
                                .map(|ov| AccountOverrideInput {
                                    address: format!("{:#x}", ov.address),
                                    balance: None,
                                    nonce: None,
                                    code: ov.inline_code.as_ref().map(|b| format!("0x{}", hex::encode(b))),
                                    code_bundle_id: None,
                                    state_clear: None,
                                    state_diff: ov
                                        .state_diff
                                        .iter()
                                        .map(|(k, v)| (format!("{k:#x}"), format!("{v:#x}")))
                                        .collect(),
                                })
                                .collect(),
                        }
                    })
                    .collect(),
                max_threads: Some(4),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(R3aTwoStageConfigInput {
                    enabled: true,
                    weth_address: format!("{weth_pool:#x}"),
                    min_net_profit_wei: None,
                    fine_top_k: Some(2),
                    fine_count: Some(4),
                }),
            })
            .unwrap();
        assert!(topk_json.ok);
        assert_eq!(topk_json.cycles.len(), topk_resp.cycles.len());
        for (cj, cb) in topk_json.cycles.iter().zip(topk_resp.cycles.iter()) {
            let ts = cb.two_stage.as_ref().unwrap();
            assert_eq!(cj.id, cb.id.clone().unwrap());
            assert_eq!(cj.ok, cb.ok);
            assert_eq!(cj.pruned_stage.as_deref(), ts.pruned_stage.map(|p| p.as_str()));
            assert_eq!(cj.trials_run, ts.trials_run);
            assert_eq!(cj.x_vertex, ts.x_vertex.map(|v| format!("{v:#x}")));
            let bin_probes: Option<Vec<String>> = (!ts.fine_probes.is_empty())
                .then(|| ts.fine_probes.iter().map(|a| format!("{a:#x}")).collect());
            assert_eq!(cj.fine_probes, bin_probes);
            let best = ts.best.as_ref().unwrap();
            assert_eq!(cj.best_amount_hex.as_deref(), Some(format!("{:#x}", best.best_amount).as_str()));
            assert_eq!(cj.best_gas_used, Some(best.best_gas_used));
            assert_eq!(
                cj.best_gross_profit.as_deref(),
                Some(format_signed_profit_parts(best.best_gross_negative, best.best_gross_abs).as_str())
            );
        }

        // --- Case F: `two_stage.enabled = false` behaves 100% identically to legacy 1-stage ---
        let mut legacy_req = topk_req;
        legacy_req.cycles.truncate(1);
        legacy_req.two_stage = Some(WireMdbxR3aTwoStageConfig {
            enabled: false,
            weth_address: weth_pool,
            min_net_profit_wei: None,
            fine_top_k: Some(2),
            fine_count: Some(4),
        });
        let legacy_resp = core.execute_r3a_sizing_core(&legacy_req).unwrap();
        assert!(legacy_resp.ok);
        assert_eq!(legacy_resp.cycles[0].two_stage, None);
        assert_eq!(legacy_resp.cycles[0].trials.len(), 4);

        // Keep helper pools referenced to avoid unused warnings
        let _ = (p_thin_weth, p_borderline, p_thin_nonweth, p_rising, p_tk1, p_tk2, p_tk3, p_tk4, p_tk5);
    }

    /// Minimal ERC-20 token contract supporting:
    /// - `balanceOf(address)` (`0x70a08231`): returns `SLOAD(CALLDATALOAD(4))` (keyed directly by address word!)
    /// - `mintProfit(uint256)` (`0xaaaaaaaa`): adds `CALLDATALOAD(4)` to `SLOAD(CALLER)` (for executor balance delta!)
    /// - If `SLOAD(0xffff) != 0` on `balanceOf`: REVERT (tests per-cycle balanceOf error isolation).
    fn mock_erc20_token_bytecode() -> Vec<u8> {
        let mut ops = Vec::new();
        // selector = CALLDATALOAD(0) >> 224
        ops.extend_from_slice(&[0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c]);
        // if selector == 0x70a08231 -> jump bal_lbl
        ops.extend_from_slice(&[0x80, 0x63, 0x70, 0xa0, 0x82, 0x31, 0x14, 0x61, 0x00, 0x00, 0x57]);
        let j_bal = ops.len() - 3;
        // else: mintProfit(delta = calldataload(4)) to caller's slot:
        // SSTORE(CALLER, SLOAD(CALLER) + CALLDATALOAD(4)); RETURN(0, 32)
        ops.extend_from_slice(&[
            0x50, // pop selector
            0x60, 0x04, 0x35, // delta
            0x33, 0x54, // SLOAD(caller)
            0x01, // new_bal
            0x80, // dup new_bal
            0x33, 0x55, // SSTORE(caller, new_bal)
            0x60, 0x00, 0x52, // MSTORE(0, new_bal)
            0x60, 0x20, 0x60, 0x00, 0xf3,
        ]);
        // bal_lbl: JUMPDEST
        let off_bal = ops.len();
        ops.push(0x5b);
        ops.push(0x50); // pop selector
        // if SLOAD(0xffff) != 0 -> REVERT
        ops.extend_from_slice(&[0x61, 0xff, 0xff, 0x54, 0x61, 0x00, 0x00, 0x57]);
        let j_rev = ops.len() - 3;
        // acct = CALLDATALOAD(4); RETURN(SLOAD(acct))
        ops.extend_from_slice(&[
            0x60, 0x04, 0x35, 0x54, // SLOAD(acct)
            0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3,
        ]);
        let off_rev = ops.len();
        ops.extend_from_slice(&[0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd]);
        ops[j_bal] = (off_bal >> 8) as u8;
        ops[j_bal + 1] = (off_bal & 0xff) as u8;
        ops[j_rev] = (off_rev >> 8) as u8;
        ops[j_rev + 1] = (off_rev & 0xff) as u8;
        ops
    }

    /// Executor contract that calls `token.mintProfit(calldataload(4))` so `balanceOf(executor)` increases by `amount`.
    fn mock_erc20_executor_bytecode(token: Address) -> Vec<u8> {
        let mut ops = Vec::new();
        // MSTORE(0, 0xaaaaaaaa << 224)
        ops.extend_from_slice(&[0x63, 0xaa, 0xaa, 0xaa, 0xaa, 0x60, 0xe0, 0x1b, 0x60, 0x00, 0x52]);
        // MSTORE(4, CALLDATALOAD(4))
        ops.extend_from_slice(&[0x60, 0x04, 0x35, 0x60, 0x04, 0x52]);
        // CALL(gas, token, 0, 0, 36, 0, 32)
        ops.extend_from_slice(&[0x60, 0x20, 0x60, 0x00, 0x60, 0x24, 0x60, 0x00, 0x60, 0x00]);
        ops.push(0x73);
        ops.extend_from_slice(token.as_slice());
        ops.extend_from_slice(&[0x5a, 0xf1, 0x50, 0x60, 0x20, 0x60, 0x00, 0xf3]);
        ops
    }

    #[test]
    fn r3a_pre_balance_dedup_shared_and_per_cycle_l0_parity() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_697_000u64;
        let tip_hash = B256::repeat_byte(0x83);
        let owner = Address::repeat_byte(0x11);
        let executor = Address::repeat_byte(0x22);
        let token_good = Address::repeat_byte(0x33);
        let token_bad = Address::repeat_byte(0x44);

        let tok_bc = build_bytecode(mock_erc20_token_bytecode()).unwrap();
        let tok_ch = tok_bc.hash_slow();
        let exec_good_bc = build_bytecode(mock_erc20_executor_bytecode(token_good)).unwrap();
        let exec_good_ch = exec_good_bc.hash_slow();

        let exec_slot = U256::from_be_slice(executor.as_slice());
        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    executor,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: exec_good_ch,
                        code: Some(exec_good_bc.clone()),
                        account_id: None,
                    }),
                ),
                (
                    token_good,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: tok_ch,
                        code: Some(tok_bc.clone()),
                        account_id: None,
                    }),
                ),
                (
                    token_bad,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: tok_ch,
                        code: Some(tok_bc.clone()),
                        account_id: None,
                    }),
                ),
            ],
            vec![
                ((token_good, exec_slot), U256::from(1_000u64)),
                // token_bad reverts on balanceOf!
                ((token_bad, U256::from(0xffffu64)), U256::from(1u64)),
            ],
            vec![(tok_ch, tok_bc), (exec_good_ch, exec_good_bc)],
            &[(tip_num, tip_hash)],
        );

        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let tmpl = make_curve_template();
        let target_env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_200_000,
            gas_limit: 60_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        // 3 cycles:
        // - c0 & c1 share `shared_l0` (`state_overrides = []`) & `pre_balance_slot = None` -> hit deduped pre_balance = 1000!
        // - c2 has per-cycle `state_overrides` setting `(token_good, exec_slot) = 5000` -> MUST compute its own pre_balance = 5000!
        // - c3 uses `token_bad` whose `balanceOf` reverts -> MUST emit per-trial evm_error without poisoning c0/c1/c2!
        let make_cycles = || {
            vec![
                WireMdbxR3aCycleInput {
                    id: Some("shared-0".to_string()),
                    profit_token: token_good,
                    executor,
                    owner,
                    pre_balance_slot: None,
                    gas_limit: 400_000,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    max_amount_in: None,
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    state_overrides: vec![],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![],
                        min_return_offsets32: vec![],
                        template_calldata: tmpl.clone(),
                        amounts: vec![U256::from(50u64), U256::from(120u64)],
                    },
                },
                WireMdbxR3aCycleInput {
                    id: Some("shared-1".to_string()),
                    profit_token: token_good,
                    executor,
                    owner,
                    pre_balance_slot: None,
                    gas_limit: 400_000,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    max_amount_in: None,
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    state_overrides: vec![],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![],
                        min_return_offsets32: vec![],
                        template_calldata: tmpl.clone(),
                        amounts: vec![U256::from(75u64), U256::from(200u64)],
                    },
                },
                WireMdbxR3aCycleInput {
                    id: Some("custom-l0".to_string()),
                    profit_token: token_good,
                    executor,
                    owner,
                    pre_balance_slot: None,
                    gas_limit: 400_000,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    max_amount_in: None,
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    state_overrides: vec![WireMdbxAccountOverride {
                        address: token_good,
                        balance: None,
                        nonce: None,
                        inline_code: None,
                        code_bundle_id: None,
                        state_clear: false,
                        state_diff: vec![(exec_slot, U256::from(5_000u64))],
                    }],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![],
                        min_return_offsets32: vec![],
                        template_calldata: tmpl.clone(),
                        amounts: vec![U256::from(30u64), U256::from(90u64)],
                    },
                },
                WireMdbxR3aCycleInput {
                    id: Some("bad-bal".to_string()),
                    profit_token: token_bad,
                    executor,
                    owner,
                    pre_balance_slot: None,
                    gas_limit: 400_000,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    max_amount_in: None,
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    state_overrides: vec![],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![],
                        min_return_offsets32: vec![],
                        template_calldata: tmpl.clone(),
                        amounts: vec![U256::from(10u64)],
                    },
                },
            ]
        };

        // Test BOTH 1-stage (`two_stage: None`) and two-stage (`two_stage: Some(enabled=true)`)!
        for ts in [
            None,
            Some(WireMdbxR3aTwoStageConfig {
                enabled: true,
                weth_address: Address::repeat_byte(0xc0), // non-WETH so all positive cycles finish coarse
                min_net_profit_wei: None,
                fine_top_k: Some(3),
                fine_count: Some(0),
            }),
        ] {
            let resp = core
                .execute_r3a_sizing_core(&WireMdbxR3aReq {
                    chain_id: 1,
                    parent_hash: tip_hash,
                    target_env: target_env.clone(),
                    blob_base_fee: None,
                    required_code_bundle_ids: vec![],
                    state_overrides: vec![],
                    cycles: make_cycles(),
                    max_threads: Some(4),
                    deadline_ms_from_now: Some(5_000),
                    two_stage: ts,
                })
                .unwrap();
            assert!(resp.ok);
            assert_eq!(resp.cycles.len(), 4);

            // c0: pre=1000, post=1050 (+50), 1120 (+120)
            let ex0_0 = resp.cycles[0].trials[0].exec.as_ref().unwrap();
            let ex0_1 = resp.cycles[0].trials[1].exec.as_ref().unwrap();
            assert_eq!(ex0_0.pre_balance, U256::from(1_000u64));
            assert_eq!(ex0_0.post_balance, U256::from(1_050u64));
            assert_eq!(ex0_0.gross_profit_abs, U256::from(50u64));
            assert_eq!(ex0_1.pre_balance, U256::from(1_000u64));
            assert_eq!(ex0_1.post_balance, U256::from(1_120u64));

            // c1: pre=1000, post=1075 (+75), 1200 (+200)
            let ex1_0 = resp.cycles[1].trials[0].exec.as_ref().unwrap();
            let ex1_1 = resp.cycles[1].trials[1].exec.as_ref().unwrap();
            assert_eq!(ex1_0.pre_balance, U256::from(1_000u64));
            assert_eq!(ex1_0.gross_profit_abs, U256::from(75u64));
            assert_eq!(ex1_1.gross_profit_abs, U256::from(200u64));

            // c2 (per-cycle L0 override): pre=5000, post=5030 (+30), 5090 (+90)
            let ex2_0 = resp.cycles[2].trials[0].exec.as_ref().unwrap();
            let ex2_1 = resp.cycles[2].trials[1].exec.as_ref().unwrap();
            assert_eq!(ex2_0.pre_balance, U256::from(5_000u64));
            assert_eq!(ex2_0.post_balance, U256::from(5_030u64));
            assert_eq!(ex2_0.gross_profit_abs, U256::from(30u64));
            assert_eq!(ex2_1.pre_balance, U256::from(5_000u64));
            assert_eq!(ex2_1.post_balance, U256::from(5_090u64));

            // c3 (reverted balanceOf): isolated error, ok=false
            assert!(!resp.cycles[3].ok);
            assert!(!resp.cycles[3].trials[0].ok);
            assert!(resp.cycles[3].trials[0]
                .evm_error
                .as_deref()
                .unwrap_or("")
                .contains("reverted"));
        }
    }

    #[test]
    fn dirty_edge_skip_witness_bypasses_tracking_db_and_fails_closed() {
        let _hot_test_lock = HOT_IN_FLIGHT_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_697_500u64;
        let tip_hash = B256::repeat_byte(0x9a);
        let owner = Address::repeat_byte(0x10);
        let pool = Address::repeat_byte(0x77);
        let feeder = Address::repeat_byte(0x88);

        let pool_bc = build_bytecode(tracking_test_contract_bytecode(feeder)).unwrap();
        let pool_ch = pool_bc.hash_slow();
        let feeder_bc = build_bytecode(feeder_contract_bytecode()).unwrap();
        let feeder_ch = feeder_bc.hash_slow();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: pool_ch,
                        code: Some(pool_bc.clone()),
                        account_id: None,
                    }),
                ),
                (
                    feeder,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: feeder_ch,
                        code: Some(feeder_bc.clone()),
                        account_id: None,
                    }),
                ),
            ],
            vec![
                ((pool, U256::ZERO), U256::from(100u64)),
                ((feeder, U256::from(7u64)), U256::from(55u64)),
            ],
            vec![(pool_ch, pool_bc), (feeder_ch, feeder_bc)],
            &[(tip_num, tip_hash)],
        );
        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let target_env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_200_000,
            gas_limit: 60_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        let base_req = WireMdbxDirtyEdgeReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env,
            blob_base_fee: None,
            required_code_bundle_ids: vec![],
            shared_state_overrides: vec![],
            default_recorder_code_bundle_id: None,
            harness_addresses: vec![owner],
            edges: vec![WireMdbxDirtyEdgeInput {
                id: Some("e-skip".to_string()),
                from: owner,
                to: pool,
                data: Bytes::from_static(&[0x00]),
                value: U256::ZERO,
                gas_limit: 2_000_000,
                gas_price: Some(1_000_000_000),
                recorder: None,
                recorder_code_bundle_id: None,
                extra_overrides: vec![],
            }],
            max_threads: Some(2),
            deadline_ms_from_now: Some(5_000),
            skip_witness: false,
            touched_accounts_aware: false,
        };

        // 1. With `skip_witness = false`: full TrackingDb capture (4 slots, unwitnessed = false)
        let r_tracked = core
                .price_dirty_edges_parallel_core(&base_req)
                .unwrap();
        assert!(r_tracked.ok && r_tracked.results[0].status_ok);
        assert!(!r_tracked.results[0].unwitnessed_account_read);
        assert_eq!(r_tracked.results[0].witnessed_slots.len(), 4);

        // 2. With `skip_witness = true` over MVW1 MSG 11: identical execution result, unwitnessed = true, 0 slots!
        let mut skip_req = base_req.clone();
        skip_req.skip_witness = true;
        let r_skipped = core
                .price_dirty_edges_parallel_core(&skip_req)
                .unwrap();
        assert!(r_skipped.ok && r_skipped.results[0].status_ok);
        assert_eq!(r_skipped.results[0].gas_used, r_tracked.results[0].gas_used);
        assert_eq!(r_skipped.results[0].return_data, r_tracked.results[0].return_data);
        assert!(r_skipped.results[0].unwitnessed_account_read);
        assert!(r_skipped.results[0].witnessed_slots.is_empty());

        // 3. JSON fallback with `"skipWitness": true` also bypasses TrackingDb!
        let json_payload = serde_json::json!({
            "chainId": 1,
            "parentHash": format!("{tip_hash:#x}"),
            "targetEnv": {
                "number": tip_num + 1,
                "timestamp": 1_798_200_000u64,
                "gasLimit": 60_000_000u64,
                "baseFeePerGas": 1_000_000_000u64,
                "feeRecipient": format!("{:#x}", Address::ZERO),
            },
            "harnessAddresses": [format!("{owner:#x}")],
            "edges": [{
                "id": "e-skip-json",
                "from": format!("{owner:#x}"),
                "to": format!("{pool:#x}"),
                "data": "0x00",
                "gasLimit": 2_000_000u64,
                "gasPrice": 1_000_000_000u64,
            }],
            "skipWitness": true,
        })
        .to_string();
        let req_json: DirtyEdgeBatchRequest = serde_json::from_str(&json_payload).unwrap();
        let r_json = core.price_dirty_edges_parallel(&req_json).unwrap();
        assert!(r_json.ok);
        assert_eq!(r_json.results[0].status, "0x1");
        assert_eq!(r_json.results[0].unwitnessed_account_read, Some(true));
        assert_eq!(r_json.results[0].witnessed_slots, None);
    }

    #[test]
    fn push_block_prestate_unwind_json_parsing_and_e2e_revm_execution() {
        let _hot_test_lock = HOT_IN_FLIGHT_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = make_temp_mdbx("unwind_e2e");
        let b_anchor = 26_698_000u64;
        let b_tip = 26_698_001u64;
        let h_anchor = B256::repeat_byte(0xc0);
        let h_tip = B256::repeat_byte(0xc1);

        let owner = Address::repeat_byte(0x11);
        let pool = Address::repeat_byte(0x77);
        let new_acct = Address::repeat_byte(0x99);
        let pool_code = sample_pool_bytecode();
        let pool_ch = keccak256(&pool_code);

        // MDBX is at b_tip where `pool` slot 0 == 999 (was 100 at b_anchor!) and `new_acct` exists.
        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_ha = tx.create_db(Some("HashedAccounts"), DatabaseFlags::empty()).unwrap();
            let db_hs = tx.create_db(Some("HashedStorages"), DatabaseFlags::DUP_SORT).unwrap();
            let db_bc = tx.create_db(Some("Bytecodes"), DatabaseFlags::empty()).unwrap();
            let db_hn = tx.create_db(Some("HeaderNumbers"), DatabaseFlags::empty()).unwrap();
            let db_cs = tx.create_db(Some("ChainState"), DatabaseFlags::empty()).unwrap();
            let db_sc = tx.create_db(Some("StageCheckpoints"), DatabaseFlags::empty()).unwrap();

            for (addr, acct) in [
                (
                    pool,
                    RethAccount {
                        nonce: 2,
                        balance: U256::from(500u64),
                        code_hash: pool_ch,
                    },
                ),
                (
                    owner,
                    RethAccount {
                        nonce: 10,
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        code_hash: KECCAK_EMPTY,
                    },
                ),
                (
                    new_acct,
                    RethAccount {
                        nonce: 1,
                        balance: U256::from(42u64),
                        code_hash: KECCAK_EMPTY,
                    },
                ),
            ] {
                tx.put(
                    db_ha,
                    keccak256(addr.as_slice()).as_slice(),
                    &encode_compact_account(&acct),
                    WriteFlags::empty(),
                )
                .unwrap();
            }
            tx.put(
                db_hs,
                keccak256(pool.as_slice()).as_slice(),
                &encode_compact_storage_entry(
                    &keccak256(U256::ZERO.to_be_bytes::<32>()).0,
                    U256::from(999u64),
                ),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_bc,
                pool_ch.as_slice(),
                &encode_compact_bytecode(&pool_code),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(db_hn, h_anchor.as_slice(), &b_anchor.to_le_bytes(), WriteFlags::empty())
                .unwrap();
            tx.put(db_hn, h_tip.as_slice(), &b_tip.to_le_bytes(), WriteFlags::empty())
                .unwrap();
            tx.put(db_cs, &[1u8], &b_tip.to_le_bytes(), WriteFlags::empty()).unwrap();
            let bn_be = b_tip.to_be_bytes();
            let nz = bn_be.iter().position(|&b| b != 0).unwrap();
            let mut fin = vec![(8 - nz) as u8];
            fin.extend_from_slice(&bn_be[nz..]);
            tx.put(db_sc, b"Finish", &fin, WriteFlags::empty()).unwrap();
            tx.commit().unwrap();
        }

        let state_db = Arc::new(
            StateDb::open_mdbx(&dir, MdbxOpenMode::CooperativeLibMdbx, StateDbConfig::default())
                .unwrap(),
        );
        let core = RevmCoreInner::new(Arc::clone(&state_db), 4).unwrap();

        // Parse & push JSON payload matching exact N-API `pushBlockPrestateUnwind` schema!
        let unwind_json = serde_json::json!({
            "blockNumber": b_tip,
            "blockHash": format!("{h_tip:#x}"),
            "parentHash": format!("{h_anchor:#x}"),
            "preAccounts": [
                { "address": format!("{new_acct:#x}"), "deleted": true },
                { "address": format!("{owner:#x}"), "nonce": 9 },
                { "address": format!("{pool:#x}"), "balance": "0x64", "nonce": "0x1" }
            ],
            "preStorages": [
                { "address": format!("{pool:#x}"), "slot": "0x0", "value": "0x64" }
            ]
        })
        .to_string();
        let parsed = parse_block_prestate_unwind_json(&unwind_json).unwrap();
        assert_eq!(parsed.block_number, b_tip);
        assert!(parsed.pre_accounts[&new_acct].deleted);
        assert_eq!(parsed.pre_accounts[&owner].nonce, Some(9));
        assert_eq!(parsed.pre_accounts[&pool].balance, Some(U256::from(100u64)));
        assert_eq!(parsed.pre_accounts[&pool].nonce, Some(1));
        assert_eq!(parsed.pre_accounts[&pool].code_hash, None); // preserves MDBX code_hash!
        assert_eq!(parsed.pre_storages[&(pool, U256::ZERO)], U256::from(100u64));
        state_db.push_block_prestate_unwind(parsed);

        // Execute DirtyEdge probe at `h_anchor` while MDBX is at `h_tip`:
        // `pool` reads slot 0 (100 unwound, NOT 999!) + calldata 7 = 107, preserving pool bytecode from MDBX!
        let resp = core
            .price_dirty_edges_parallel_core(&WireMdbxDirtyEdgeReq {
                chain_id: 1,
                parent_hash: h_anchor,
                target_env: WireTargetEnv {
                    number: b_anchor + 1,
                    timestamp: 1_798_200_000,
                    gas_limit: 60_000_000,
                    base_fee_per_gas: 1_000_000_000,
                    fee_recipient: Address::ZERO,
                    prevrandao: None,
                    excess_blob_gas: 0,
                },
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                shared_state_overrides: vec![],
                default_recorder_code_bundle_id: None,
                harness_addresses: vec![],
                edges: vec![WireMdbxDirtyEdgeInput {
                    id: Some("unwind-probe".to_string()),
                    from: owner,
                    to: pool,
                    data: Bytes::copy_from_slice(&U256::from(7u64).to_be_bytes::<32>()),
                    value: U256::ZERO,
                    gas_limit: 200_000,
                    gas_price: Some(1_000_000_000),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                }],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
                skip_witness: true,
                touched_accounts_aware: false,
            })
            .unwrap();
        assert!(resp.ok, "expected unwind probe ok, got {:?}", resp.fallback_reason);
        assert!(resp.results[0].status_ok);
        assert_eq!(
            U256::from_be_slice(resp.results[0].return_data.as_ref()),
            U256::from(107u64)
        );

        // Also check R1 on_chain_nonce at `h_anchor` reports unwound nonce = 9 (NOT 10!)
        let r1 = core
            .simulate_victim_r1(&R1SimulateRequest {
                chain_id: 1,
                parent_hash: format!("{h_anchor:#x}"),
                target_env: TargetBlockEnvInput {
                    number: b_anchor + 1,
                    timestamp: 1_798_200_000,
                    gas_limit: 60_000_000,
                    base_fee_per_gas: 1_000_000_000,
                    fee_recipient: format!("{:#x}", Address::ZERO),
                    prevrandao: None,
                    excess_blob_gas: 0,
                    blob_base_fee: None,
                },
                calls: vec![],
                fetch_sender_nonce_for: Some(format!("{owner:#x}")),
                state_overrides: vec![],
                required_code_bundle_ids: vec![],
                emit_state_diff: false,
                validation: false,
            })
            .unwrap();
        assert!(r1.ok);
        assert_eq!(r1.on_chain_nonce.as_deref(), Some("0x9"));
        assert!(r1
            .verified_mode
            .as_deref()
            .unwrap_or("")
            .starts_with("mdbx-unwind@"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Parameterized test contract for Wave 5B Step A multi-probe (`minTradeSize` revert
    /// and fixed-fee zero-gross at `a0`, with strictly positive profit at higher tiers):
    /// - `SLOAD(0)`: WETH balance (incremented by `profit` when positive)
    /// - `SLOAD(1)`: `min_x` threshold (`x < min_x` -> revert if `SLOAD(6) != 0`, else 0 gross)
    /// - `SLOAD(2)`: `A` (linear coeff)
    /// - `SLOAD(3)`: `B` (quadratic coeff)
    /// - `SLOAD(4)`: `fixed_fee` (`cost = B * x^2 + fixed_fee`)
    /// - `SLOAD(5)`: `revert_on_nonpos` (`1` -> REVERT `0xdeadc0de`, `0` -> return `0` / zero gross)
    /// - `SLOAD(6)`: `revert_below_min_x` (`1` -> REVERT `0xdeadc0de`, `0` -> return `0` / zero gross)
    fn min_size_or_fixed_fee_r3a_contract_bytecode() -> Vec<u8> {
        let mut ops = Vec::new();
        // x = CALLDATALOAD(4); MSTORE(0x40, x)
        ops.extend_from_slice(&[0x60, 0x04, 0x35, 0x60, 0x40, 0x52]);
        // if x < SLOAD(1) -> JUMPI below_min_lbl
        ops.extend_from_slice(&[0x60, 0x01, 0x54, 0x60, 0x40, 0x51, 0x10, 0x61, 0x00, 0x00, 0x57]);
        let j_below_min = ops.len() - 3;
        // lin = SLOAD(2) * x; MSTORE(0x60, lin)
        ops.extend_from_slice(&[0x60, 0x40, 0x51, 0x60, 0x02, 0x54, 0x02, 0x60, 0x60, 0x52]);
        // cost = SLOAD(3) * x * x + SLOAD(4); MSTORE(0xa0, cost)
        ops.extend_from_slice(&[
            0x60, 0x40, 0x51, 0x80, 0x02, 0x60, 0x03, 0x54, 0x02, 0x60, 0x04, 0x54, 0x01, 0x60,
            0xa0, 0x52,
        ]);
        // if !(lin > cost) -> JUMPI nonpos_lbl
        ops.extend_from_slice(&[
            0x60, 0xa0, 0x51, 0x60, 0x60, 0x51, 0x11, 0x15, 0x61, 0x00, 0x00, 0x57,
        ]);
        let j_nonpos = ops.len() - 3;
        // profit = lin - cost; SSTORE(0, SLOAD(0) + profit); RETURN(profit)
        ops.extend_from_slice(&[
            0x60, 0xa0, 0x51, 0x60, 0x60, 0x51, 0x03, 0x80, 0x60, 0x00, 0x54, 0x01, 0x60, 0x00,
            0x55, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3,
        ]);

        // below_min_lbl:
        let off_below_min = ops.len();
        ops.push(0x5b);
        ops.extend_from_slice(&[0x60, 0x06, 0x54, 0x61, 0x00, 0x00, 0x57]);
        let j_rev_min = ops.len() - 3;
        ops.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        // nonpos_lbl:
        let off_nonpos = ops.len();
        ops.push(0x5b);
        ops.extend_from_slice(&[0x60, 0x05, 0x54, 0x61, 0x00, 0x00, 0x57]);
        let j_rev_nonpos = ops.len() - 3;
        ops.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        // revert_lbl:
        let off_rev = ops.len();
        ops.push(0x5b);
        ops.extend_from_slice(&[
            0x63, 0xde, 0xad, 0xc0, 0xde, 0x60, 0xe0, 0x1b, 0x60, 0x00, 0x52, 0x60, 0x04, 0x60,
            0x00, 0xfd,
        ]);

        ops[j_below_min] = (off_below_min >> 8) as u8;
        ops[j_below_min + 1] = (off_below_min & 0xff) as u8;
        ops[j_nonpos] = (off_nonpos >> 8) as u8;
        ops[j_nonpos + 1] = (off_nonpos & 0xff) as u8;
        ops[j_rev_min] = (off_rev >> 8) as u8;
        ops[j_rev_min + 1] = (off_rev & 0xff) as u8;
        ops[j_rev_nonpos] = (off_rev >> 8) as u8;
        ops[j_rev_nonpos + 1] = (off_rev & 0xff) as u8;
        ops
    }

    #[test]
    fn wave5b_step_a_multi_probe_recovers_after_a0_revert_and_zero_gross() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_697_000u64;
        let tip_hash = B256::repeat_byte(0x9a);
        let owner = Address::repeat_byte(0x11);
        let weth = Address::repeat_byte(0xc0);
        let pre_bal = U256::from(10_000_000_000_000_000_000u128);
        let base_fee = 1_000_000_000u64; // 1 gwei
        let code = min_size_or_fixed_fee_r3a_contract_bytecode();
        let tmpl = make_curve_template();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![(
                owner,
                Some(AccountInfo {
                    balance: U256::from(100_000_000_000_000_000_000u128),
                    nonce: 1,
                    code_hash: KECCAK_EMPTY,
                    code: None,
                    account_id: None,
                }),
            )],
            vec![],
            vec![],
            &[(tip_num, tip_hash)],
        );
        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let target_env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_300_000,
            gas_limit: 60_000_000,
            base_fee_per_gas: base_fee,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        let mk_cyc = |id: &str,
                      min_x: u128,
                      a: u128,
                      b: u128,
                      fixed_fee: u128,
                      rev_nonpos: u64,
                      rev_min: u64,
                      amounts: &[u128]| {
            WireMdbxR3aCycleInput {
                id: Some(id.to_string()),
                profit_token: weth,
                executor: weth,
                owner,
                pre_balance_slot: Some(U256::ZERO),
                gas_limit: 400_000,
                gas_price: Some(base_fee),
                value: U256::ZERO,
                max_amount_in: None,
                conflict_resources: Vec::new(),
                run_full_coarse_grid: None,
                state_overrides: vec![WireMdbxAccountOverride {
                    address: weth,
                    balance: None,
                    nonce: None,
                    inline_code: Some(code.clone()),
                    code_bundle_id: None,
                    state_clear: false,
                    state_diff: vec![
                        (U256::ZERO, pre_bal),
                        (U256::from(1u64), U256::from(min_x)),
                        (U256::from(2u64), U256::from(a)),
                        (U256::from(3u64), U256::from(b)),
                        (U256::from(4u64), U256::from(fixed_fee)),
                        (U256::from(5u64), U256::from(rev_nonpos)),
                        (U256::from(6u64), U256::from(rev_min)),
                    ],
                }],
                body: WireMdbxR3aCycleBody::InlineTemplate {
                    patch_offsets16: vec![20],
                    patch_offsets32: vec![],
                    min_return_offsets32: vec![],
                    template_calldata: tmpl.clone(),
                    amounts: amounts.iter().copied().map(U256::from).collect(),
                },
            }
        };

        // Run 4 surviving cycles together (>= 3 cycles exercises the parallel-cycle B-1 path!)
        // PLUS 1 dead cycle to verify dead cycles still prune cleanly in the same single N-API call!
        let resp = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![
                    // 0. a0 REVERTS (< min_x=400), a_mid=500 (+250 uETH) SURVIVES Step A-2!
                    mk_cyc(
                        "a0-rev-amid-win",
                        400,
                        1_000_000_000_000,
                        1_000_000_000,
                        0,
                        1,
                        1,
                        &[10, 100, 300, 500, 800, 1_200],
                    ),
                    // 1. a0 & a_mid REVERT (< min_x=700), a_last=1000 (+1000 uETH) SURVIVES Step A-3!
                    mk_cyc(
                        "a0-amid-rev-alast-win",
                        700,
                        2_000_000_000_000,
                        1_000_000_000,
                        0,
                        1,
                        1,
                        &[10, 100, 300, 500, 800, 1_000],
                    ),
                    // 2. a0 ZERO-GROSS (fixed fee 200 uETH), a_mid=600 (+220 uETH) SURVIVES Step A-2 & peaks at 1000 (+300 uETH)!
                    mk_cyc(
                        "a0-zero-amid-win",
                        0,
                        1_000_000_000_000,
                        500_000_000,
                        200_000_000_000_000,
                        0,
                        0,
                        &[10, 100, 300, 600, 1_000, 2_000],
                    ),
                    // 3. a0 & a_mid ZERO-GROSS (fixed fee 360 uETH), a_last=1000 (+140 uETH) SURVIVES Step A-3!
                    mk_cyc(
                        "a0-amid-zero-alast-win",
                        0,
                        1_000_000_000_000,
                        500_000_000,
                        360_000_000_000_000,
                        0,
                        0,
                        &[10, 100, 200, 400, 700, 1_000],
                    ),
                    // 4. Completely dead 6-tier revert cycle -> probes only [0, 3, 5], skips [1, 2, 4] as `not_run`!
                    mk_cyc(
                        "dead-6-rev",
                        99_999,
                        0,
                        0,
                        0,
                        1,
                        1,
                        &[10, 100, 300, 500, 800, 1_200],
                    ),
                ],
                max_threads: Some(4),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: weth,
                    min_net_profit_wei: Some(U256::ZERO),
                    fine_top_k: Some(4),
                    fine_count: Some(4),
                }),
            })
            .unwrap();
        assert!(resp.ok);

        // 0: a0 reverted, a_mid survived and won!
        let c0 = &resp.cycles[0];
        assert!(c0.ok);
        let ts0 = c0.two_stage.as_ref().unwrap();
        assert_eq!(ts0.pruned_stage, None);
        assert_eq!(c0.trials[0].exec.as_ref().unwrap().error.as_deref(), Some("revert"));
        assert!(!c0.trials[0].not_run);
        assert!(ts0.best.as_ref().unwrap().best_gross_abs >= U256::from(250_000_000_000_000u128));
        assert!(!ts0.fine_probes.is_empty());

        // 1: a0 and a_mid reverted, a_last survived and won!
        let c1 = &resp.cycles[1];
        assert!(c1.ok);
        let ts1 = c1.two_stage.as_ref().unwrap();
        assert_eq!(ts1.pruned_stage, None);
        assert_eq!(c1.trials[0].exec.as_ref().unwrap().error.as_deref(), Some("revert"));
        assert_eq!(c1.trials[3].exec.as_ref().unwrap().error.as_deref(), Some("revert"));
        assert!(ts1.best.as_ref().unwrap().best_gross_abs >= U256::from(1_000_000_000_000_000u128));

        // 2: a0 had exact gross = 0 (status_ok = true), a_mid survived and found peak >= 300 uETH!
        let c2 = &resp.cycles[2];
        assert!(c2.ok);
        let ts2 = c2.two_stage.as_ref().unwrap();
        assert_eq!(ts2.pruned_stage, None);
        let ex2_0 = c2.trials[0].exec.as_ref().unwrap();
        assert!(ex2_0.status_ok && ex2_0.gross_profit_abs.is_zero() && !ex2_0.gross_profit_negative);
        assert!(ts2.best.as_ref().unwrap().best_gross_abs >= U256::from(300_000_000_000_000u128));

        // 3: a0 and a_mid had exact gross = 0, a_last survived and won (>= 140 uETH)!
        let c3 = &resp.cycles[3];
        assert!(c3.ok);
        let ts3 = c3.two_stage.as_ref().unwrap();
        assert_eq!(ts3.pruned_stage, None);
        assert!(c3.trials[0].exec.as_ref().unwrap().gross_profit_abs.is_zero());
        assert!(c3.trials[3].exec.as_ref().unwrap().gross_profit_abs.is_zero());
        assert!(ts3.best.as_ref().unwrap().best_gross_abs >= U256::from(140_000_000_000_000u128));

        // 4: dead 6-tier cycle probed ONLY [0, 3, 5] and emitted [1, 2, 4] as explicit `not_run`!
        let c4 = &resp.cycles[4];
        assert!(c4.ok);
        let ts4 = c4.two_stage.as_ref().unwrap();
        assert_eq!(ts4.pruned_stage, Some(WireMdbxR3aPrunedStage::StageA));
        assert_eq!(ts4.trials_run, Some(3));
        assert_eq!(c4.trials.len(), 6);
        for idx in [0usize, 3, 5] {
            assert!(!c4.trials[idx].not_run);
            assert_eq!(c4.trials[idx].exec.as_ref().unwrap().error.as_deref(), Some("revert"));
        }
        for idx in [1usize, 2, 4] {
            assert!(c4.trials[idx].not_run && c4.trials[idx].ok && !c4.trials[idx].timed_out);
            assert!(c4.trials[idx].exec.is_none());
        }

        // Also test the intra-cycle (`b1_cycles.len() <= 2`) path with a single `a0`-revert survivor!
        let resp_single = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env,
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![mk_cyc(
                    "single-a0-rev",
                    400,
                    1_000_000_000_000,
                    1_000_000_000,
                    0,
                    1,
                    1,
                    &[10, 100, 300, 500, 800, 1_200, 2_000],
                )],
                max_threads: Some(4),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: weth,
                    min_net_profit_wei: Some(U256::ZERO),
                    fine_top_k: Some(1),
                    fine_count: Some(4),
                }),
            })
            .unwrap();
        assert!(resp_single.ok);
        let cs = &resp_single.cycles[0];
        assert!(cs.ok);
        let tss = cs.two_stage.as_ref().unwrap();
        assert_eq!(tss.pruned_stage, None);
        assert!(tss.best.as_ref().unwrap().best_gross_abs >= U256::from(250_000_000_000_000u128));
        // P0-06: in the 1-cycle parallel Step B-1 path, ALL 7 coarse tiers were actually executed
        // in parallel, so coarse index 6 (2_000) MUST retain its real executed revert outcome (NOT `not_run`!).
        assert!(!cs.trials[6].not_run);
        assert_eq!(cs.trials[6].exec.as_ref().unwrap().error.as_deref(), Some("revert"));
    }

    #[test]
    fn wave5b_fine_search_overtakes_coarse_winner() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_697_100u64;
        let tip_hash = B256::repeat_byte(0x9b);
        let owner = Address::repeat_byte(0x11);
        let weth = Address::repeat_byte(0xc0);
        let pre_bal = U256::from(10_000_000_000_000_000_000u128);
        let base_fee = 1_000_000_000u64; // 1 gwei
        let curve_code = concave_r3a_test_contract_bytecode();
        let tmpl = make_curve_template();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![(
                owner,
                Some(AccountInfo {
                    balance: U256::from(100_000_000_000_000_000_000u128),
                    nonce: 1,
                    code_hash: KECCAK_EMPTY,
                    code: None,
                    account_id: None,
                }),
            )],
            vec![],
            vec![],
            &[(tip_num, tip_hash)],
        );
        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let target_env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_300_100,
            gas_limit: 60_000_000,
            base_fee_per_gas: base_fee,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        let mk_quad = |id: &str, a: u128, b: u128, amounts: &[u128]| WireMdbxR3aCycleInput {
            id: Some(id.to_string()),
            profit_token: weth,
            executor: weth,
            owner,
            pre_balance_slot: Some(U256::ZERO),
            gas_limit: 400_000,
            gas_price: Some(base_fee),
            value: U256::ZERO,
            max_amount_in: None,
            conflict_resources: Vec::new(),
            run_full_coarse_grid: None,
            state_overrides: vec![WireMdbxAccountOverride {
                address: weth,
                balance: None,
                nonce: None,
                inline_code: Some(curve_code.clone()),
                code_bundle_id: None,
                state_clear: false,
                state_diff: vec![
                    (U256::ZERO, pre_bal),
                    (U256::from(1u64), U256::from(2u64)),
                    (U256::from(2u64), U256::from(a)),
                    (U256::from(3u64), U256::from(b)),
                    (U256::from(4u64), U256::from(1u64)),
                    (U256::from(5u64), U256::ZERO),
                ],
            }],
            body: WireMdbxR3aCycleBody::InlineTemplate {
                patch_offsets16: vec![20],
                patch_offsets32: vec![],
                min_return_offsets32: vec![],
                template_calldata: tmpl.clone(),
                amounts: amounts.iter().copied().map(U256::from).collect(),
            },
        };

        // Scenario 1 (`fine_top_k = 1`):
        // - Cycle A: f_A(x) = 800e9*x - 800e6*x^2 (true peak = 200 uETH at x=500), grid [10, 200, 500, 800, 1200]
        //            => coarse max = 200 uETH!
        // - Cycle B: f_B(x) = 1000e9*x - 1000e6*x^2 (true peak = 250 uETH at x=500), grid [10, 80, 900, 1200]
        //            => coarse max = 90 uETH (< 200 uETH!), interior peak = 250 uETH (> 200 uETH!)
        let resp1 = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![
                    mk_quad("cyc-A-high-coarse", 800_000_000_000, 800_000_000, &[10, 200, 500, 800, 1_200]),
                    mk_quad("cyc-B-higher-peak", 1_000_000_000_000, 1_000_000_000, &[10, 80, 900, 1_200]),
                ],
                max_threads: Some(4),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: weth,
                    min_net_profit_wei: Some(U256::from(100_000_000_000_000u128)),
                    fine_top_k: Some(1),
                    fine_count: Some(4),
                }),
            })
            .unwrap();
        assert!(resp1.ok);
        let ca = &resp1.cycles[0];
        let cb = &resp1.cycles[1];
        // Precondition: B's coarse max (90 uETH) < A's coarse max (200 uETH)!
        let b_coarse_max = cb.trials[..4]
            .iter()
            .filter_map(|t| t.exec.as_ref().filter(|e| e.status_ok && !e.gross_profit_negative).map(|e| e.gross_profit_abs))
            .max()
            .unwrap();
        let a_coarse_max = ca.trials[..5]
            .iter()
            .filter_map(|t| t.exec.as_ref().filter(|e| e.status_ok && !e.gross_profit_negative).map(|e| e.gross_profit_abs))
            .max()
            .unwrap();
        assert_eq!(b_coarse_max, U256::from(90_000_000_000_000u128));
        assert_eq!(a_coarse_max, U256::from(200_000_000_000_000u128));
        assert!(b_coarse_max < a_coarse_max);

        // Cycle B MUST NOT be pruned at Step B-2 or Step B-3 Top-K, enters fine search, and OVERTAKES Cycle A!
        let tsb = cb.two_stage.as_ref().unwrap();
        let tsa = ca.two_stage.as_ref().unwrap();
        assert_eq!(tsb.pruned_stage, None, "Cycle B must survive B-2 and win Top-K slot!");
        assert!(!tsb.fine_probes.is_empty());
        let b_final = tsb.best.as_ref().unwrap().best_gross_abs;
        let a_final = tsa.best.as_ref().unwrap().best_gross_abs;
        assert!(
            b_final >= U256::from(249_000_000_000_000u128) && b_final > a_final,
            "Cycle B final ({b_final}) must overtake Cycle A ({a_final}) via fine search!"
        );

        // Scenario 2 (`fine_top_k = 3` with 3 higher-coarse decoy cycles ahead of Cycle B):
        // Previously Cycle B (90 uETH coarse) ranked #4 behind A1/A2/A3 (200/190/180 uETH) and was dropped as StageBTopk!
        let resp2 = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![
                    mk_quad("decoy-200", 800_000_000_000, 800_000_000, &[10, 200, 500, 800, 1_200]),
                    mk_quad("decoy-190", 760_000_000_000, 760_000_000, &[10, 200, 500, 800, 1_200]),
                    mk_quad("decoy-180", 720_000_000_000, 720_000_000, &[10, 200, 500, 800, 1_200]),
                    mk_quad("cyc-B-overtake", 1_000_000_000_000, 1_000_000_000, &[10, 80, 900, 1_200]),
                ],
                max_threads: Some(4),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: weth,
                    min_net_profit_wei: Some(U256::from(100_000_000_000_000u128)),
                    fine_top_k: Some(3),
                    fine_count: Some(4),
                }),
            })
            .unwrap();
        assert!(resp2.ok);
        let ts_b2 = resp2.cycles[3].two_stage.as_ref().unwrap();
        assert_eq!(ts_b2.pruned_stage, None, "Cycle B must not be dropped by Top-3!");
        assert!(!ts_b2.fine_probes.is_empty());
        assert!(ts_b2.best.as_ref().unwrap().best_gross_abs >= U256::from(249_000_000_000_000u128));
        // Decoy-180 (lowest peak) is the one pruned at StageBTopk!
        assert_eq!(
            resp2.cycles[2].two_stage.as_ref().unwrap().pruned_stage,
            Some(WireMdbxR3aPrunedStage::StageBTopk)
        );

        // Scenario 3 (1-positive + 1-non-positive signed parabola overtake under `fine_top_k = 1`):
        // Cycle B3 on [200, 1100, 2000]: f(200)=160 uETH (only 1 positive!), f(1100)=-110 uETH, 2000 not_run.
        // Signed zero-anchored parabola predicts x*=500, y_peak=250 uETH > Cycle A (200 uETH)!
        let resp3 = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env,
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![
                    mk_quad("cyc-A", 800_000_000_000, 800_000_000, &[10, 200, 500, 800, 1_200]),
                    mk_quad("cyc-B-signed", 1_000_000_000_000, 1_000_000_000, &[200, 1_100, 2_000]),
                ],
                max_threads: Some(4),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: weth,
                    min_net_profit_wei: Some(U256::ZERO),
                    fine_top_k: Some(1),
                    fine_count: Some(4),
                }),
            })
            .unwrap();
        assert!(resp3.ok);
        let ts_b3 = resp3.cycles[1].two_stage.as_ref().unwrap();
        assert_eq!(ts_b3.pruned_stage, None);
        assert!(ts_b3.best.as_ref().unwrap().best_gross_abs >= U256::from(249_000_000_000_000u128));
        // P0-06: 2 surviving cycles run parallel Step B-1, so index 2 was actually executed (never discarded as `not_run`!).
        assert!(!resp3.cycles[1].trials[2].not_run);
    }

    #[test]
    fn wave5b_not_run_vs_revert_vs_ok_binary_and_json_distinction() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_697_200u64;
        let tip_hash = B256::repeat_byte(0x9c);
        let owner = Address::repeat_byte(0x11);
        let weth = Address::repeat_byte(0xc0);
        let pre_bal = U256::from(10_000_000_000_000_000_000u128);
        let base_fee = 1_000_000_000u64;
        let code = min_size_or_fixed_fee_r3a_contract_bytecode();
        let tmpl = make_curve_template();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![(
                owner,
                Some(AccountInfo {
                    balance: U256::from(100_000_000_000_000_000_000u128),
                    nonce: 1,
                    code_hash: KECCAK_EMPTY,
                    code: None,
                    account_id: None,
                }),
            )],
            vec![],
            vec![],
            &[(tip_num, tip_hash)],
        );
        let core = RevmCoreInner::new(Arc::clone(&state_db), 4).unwrap();
        let target_env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_300_200,
            gas_limit: 60_000_000,
            base_fee_per_gas: base_fee,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        let mk_wire_cyc = |id: &str,
                           min_x: u128,
                           a: u128,
                           b: u128,
                           rev_nonpos: u64,
                           rev_min: u64,
                           amounts: &[u128]| {
            WireMdbxR3aCycleInput {
                id: Some(id.to_string()),
                profit_token: weth,
                executor: weth,
                owner,
                pre_balance_slot: Some(U256::ZERO),
                gas_limit: 400_000,
                gas_price: Some(base_fee),
                value: U256::ZERO,
                max_amount_in: None,
                conflict_resources: Vec::new(),
                run_full_coarse_grid: None,
                state_overrides: vec![WireMdbxAccountOverride {
                    address: weth,
                    balance: None,
                    nonce: None,
                    inline_code: Some(code.clone()),
                    code_bundle_id: None,
                    state_clear: false,
                    state_diff: vec![
                        (U256::ZERO, pre_bal),
                        (U256::from(1u64), U256::from(min_x)),
                        (U256::from(2u64), U256::from(a)),
                        (U256::from(3u64), U256::from(b)),
                        (U256::from(4u64), U256::ZERO),
                        (U256::from(5u64), U256::from(rev_nonpos)),
                        (U256::from(6u64), U256::from(rev_min)),
                    ],
                }],
                body: WireMdbxR3aCycleBody::InlineTemplate {
                    patch_offsets16: vec![20],
                    patch_offsets32: vec![],
                    min_return_offsets32: vec![],
                    template_calldata: tmpl.clone(),
                    amounts: amounts.iter().copied().map(U256::from).collect(),
                },
            }
        };

        // 1. Binary MVW1 MSG 16 round-trip across dead-revert, dead-zero, and early-break 6-tier cycles!
        let wire_req = WireMdbxR3aReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env: target_env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: vec![],
            state_overrides: vec![],
            cycles: vec![
                // 0. Dead 6-tier all-revert: [0, 3, 5] revert, [1, 2, 4] not_run (fast 3-probe stop!)
                mk_wire_cyc("dead-rev", 99_999, 0, 0, 1, 1, &[10, 50, 100, 500, 1_000, 5_000]),
                // 1. Dead 6-tier zero-gross: P0-05 probes [0, 3, 5] + interior [1, 2] -> [4] remains not_run (NEVER gross=0!)
                mk_wire_cyc("dead-zero", 99_999, 0, 0, 0, 0, &[10, 50, 100, 500, 1_000, 5_000]),
                // 2..=4. Three surviving early-break 6-tier cycles (`b1_cycles.len() == 3` -> serial early-break):
                //        [0, 1] ok positive, [2] revert, [3, 4, 5] genuinely never executed (`not_run`)!
                mk_wire_cyc(
                    "eb-rev-1",
                    0,
                    200_000_000,
                    200_000,
                    1,
                    0,
                    &[100, 400, 1_200, 3_000, 6_000, 12_000],
                ),
                mk_wire_cyc(
                    "eb-rev-2",
                    0,
                    200_000_000,
                    200_000,
                    1,
                    0,
                    &[100, 400, 1_200, 3_000, 6_000, 12_000],
                ),
                mk_wire_cyc(
                    "eb-rev-3",
                    0,
                    200_000_000,
                    200_000,
                    1,
                    0,
                    &[100, 400, 1_200, 3_000, 6_000, 12_000],
                ),
            ],
            max_threads: Some(4),
            deadline_ms_from_now: Some(5_000),
            two_stage: Some(WireMdbxR3aTwoStageConfig {
                enabled: true,
                weth_address: Address::repeat_byte(0xdd), // non-WETH so B-2 won't prune eb-rev
                min_net_profit_wei: None,
                fine_top_k: Some(3),
                fine_count: Some(0),
            }),
        };
        let bin_bytes = core
            .execute_r3a_sizing_core(&wire_req)
            .unwrap();
        let bin_resp = bin_bytes;
        assert!(bin_resp.ok);

        // dead-rev checks (binary)
        let b_rev = &bin_resp.cycles[0];
        assert_eq!(b_rev.trials.len(), 6);
        assert_eq!(b_rev.two_stage.as_ref().unwrap().trials_run, Some(3));
        for i in [0, 3, 5] {
            assert!(!b_rev.trials[i].not_run);
            let ex = b_rev.trials[i].exec.as_ref().unwrap();
            assert!(!ex.status_ok && ex.error.as_deref() == Some("revert"));
        }
        for i in [1, 2, 4] {
            assert!(b_rev.trials[i].not_run && b_rev.trials[i].ok && !b_rev.trials[i].timed_out);
            assert!(b_rev.trials[i].exec.is_none());
        }

        // dead-zero checks (binary): P0-05 probed [0, 1, 2, 3, 5] as ok with gross=0 vs [4] not_run with exec=None!
        let b_zero = &bin_resp.cycles[1];
        assert_eq!(b_zero.trials.len(), 6);
        assert_eq!(b_zero.two_stage.as_ref().unwrap().trials_run, Some(5));
        for i in [0, 1, 2, 3, 5] {
            assert!(!b_zero.trials[i].not_run);
            let ex = b_zero.trials[i].exec.as_ref().unwrap();
            assert!(ex.status_ok && ex.gross_profit_abs.is_zero());
        }
        assert!(b_zero.trials[4].not_run && b_zero.trials[4].exec.is_none());

        // eb-rev checks (binary): [0, 1] ok positive, [2] revert, [3, 4, 5] not_run
        let b_eb = &bin_resp.cycles[2];
        assert_eq!(b_eb.trials.len(), 6);
        assert_eq!(b_eb.two_stage.as_ref().unwrap().trials_run, Some(3));
        assert!(!b_eb.trials[0].not_run && b_eb.trials[0].exec.as_ref().unwrap().status_ok);
        assert!(!b_eb.trials[1].not_run && b_eb.trials[1].exec.as_ref().unwrap().status_ok);
        assert!(
            !b_eb.trials[2].not_run
                && !b_eb.trials[2].exec.as_ref().unwrap().status_ok
                && b_eb.trials[2].exec.as_ref().unwrap().error.as_deref() == Some("revert")
        );
        for i in 3..6 {
            assert!(b_eb.trials[i].not_run && b_eb.trials[i].exec.is_none());
        }

        // 2. JSON (`execute_r3a_sizing`) verification of exact camelCase schema!
        let json_req = R3aSizingRequest {
            chain_id: 1,
            parent_hash: format!("{tip_hash:#x}"),
            target_env: TargetBlockEnvInput {
                number: target_env.number,
                timestamp: target_env.timestamp,
                gas_limit: target_env.gas_limit,
                base_fee_per_gas: target_env.base_fee_per_gas,
                fee_recipient: format!("{:#x}", target_env.fee_recipient),
                prevrandao: None,
                excess_blob_gas: 0,
                blob_base_fee: None,
            },
            required_code_bundle_ids: vec![],
            state_overrides: vec![],
            cycles: wire_req
                .cycles
                .iter()
                .map(|c| {
                    let WireMdbxR3aCycleBody::InlineTemplate {
                        ref patch_offsets16,
                        ref template_calldata,
                        ref amounts,
                        ..
                    } = c.body
                    else {
                        unreachable!()
                    };
                    R3aCycleSizingInput {
                        id: c.id.clone().unwrap_or_default(),
                        profit_token: format!("{:#x}", c.profit_token),
                        executor: format!("{:#x}", c.executor),
                        owner: format!("{:#x}", c.owner),
                        template_calldata_hex: Some(format!("0x{}", hex::encode(template_calldata))),
                        patch_offsets16: patch_offsets16.iter().map(|&o| o as usize).collect(),
                        patch_offsets32: vec![],
                        min_return_offsets: vec![],
                        amounts_hex: amounts.iter().map(|a| format!("{a:#x}")).collect(),
                        max_amount_in: None,
                        calls: vec![],
                        pre_balance_slot: Some("0x0".to_string()),
                        gas_limit: c.gas_limit,
                        gas_price: c.gas_price,
                        value: None,
                        state_overrides: c
                            .state_overrides
                            .iter()
                            .map(|ov| AccountOverrideInput {
                                address: format!("{:#x}", ov.address),
                                balance: None,
                                nonce: None,
                                code: ov.inline_code.as_ref().map(|b| format!("0x{}", hex::encode(b))),
                                code_bundle_id: None,
                                state_clear: None,
                                state_diff: ov
                                    .state_diff
                                    .iter()
                                    .map(|(k, v)| (format!("{k:#x}"), format!("{v:#x}")))
                                    .collect(),
                            })
                            .collect(),
                    }
                })
                .collect(),
            max_threads: Some(4),
            deadline_ms_from_now: Some(5_000),
            two_stage: Some(R3aTwoStageConfigInput {
                enabled: true,
                weth_address: format!("{:#x}", Address::repeat_byte(0xdd)),
                min_net_profit_wei: None,
                fine_top_k: Some(3),
                fine_count: Some(0),
            }),
        };
        let json_resp = core.execute_r3a_sizing(&json_req).unwrap();
        let json_val = serde_json::to_value(&json_resp).unwrap();

        // dead-zero[0] is executed ok with grossProfit="0x0", notRun omitted;
        // dead-zero[4] is status="not_run", notRun=true, grossProfit omitted!
        let j_zero_0 = &json_val["cycles"][1]["trials"][0];
        assert_eq!(j_zero_0["status"], "0x1");
        assert_eq!(j_zero_0["grossProfit"], "0x0");
        assert!(j_zero_0.get("notRun").is_none());

        let j_zero_4 = &json_val["cycles"][1]["trials"][4];
        assert_eq!(j_zero_4["status"], "not_run");
        assert_eq!(j_zero_4["notRun"], true);
        assert!(j_zero_4.get("grossProfit").is_none());
        assert!(j_zero_4.get("error").is_none());
        assert!(j_zero_4.get("gasUsed").is_none());

        // eb-rev[2] is executed revert (status="0x0", error="revert", notRun omitted);
        // eb-rev[3] is status="not_run", notRun=true, grossProfit omitted!
        let j_eb_2 = &json_val["cycles"][2]["trials"][2];
        assert_eq!(j_eb_2["status"], "0x0");
        assert_eq!(j_eb_2["error"], "revert");
        assert!(j_eb_2.get("notRun").is_none());

        let j_eb_3 = &json_val["cycles"][2]["trials"][3];
        assert_eq!(j_eb_3["status"], "not_run");
        assert_eq!(j_eb_3["notRun"], true);
        assert!(j_eb_3.get("grossProfit").is_none());

        // 3. Deadline-expired trial MUST emit `ok=false, timed_out=true, not_run=true, exec=None`!
        let (block_env, profile) = build_block_env_wire(&target_env, None).unwrap();
        let mode = state_db.verify_tip_for_parent(tip_hash).unwrap();
        let expired = Instant::now().checked_sub(Duration::from_millis(10)).unwrap_or_else(Instant::now);
        let cm = AtomicBool::new(false);
        let fi = FatalInfraTracker::new();
        let timed_out_trial = RevmCoreInner::run_single_r3a_trial(
            &state_db,
            tip_hash,
            &mode,
            None,
            &L0Overlay::new(),
            Some(pre_bal),
            1,
            &block_env,
            profile,
            Some(expired),
            &cm,
            None,
            &fi,
            &WireR3aAmount::U256(U256::from(100u64)),
            weth,
            weth,
            owner,
            Some(U256::ZERO),
            &Bytes::from(tmpl),
            U256::ZERO,
            400_000,
            u128::from(base_fee),
        );
        assert!(!timed_out_trial.ok);
        assert!(timed_out_trial.timed_out);
        assert!(timed_out_trial.not_run);
        assert!(timed_out_trial.exec.is_none());
    }

    /// Exact table-lookup EVM contract keyed by input amount `x = CALLDATALOAD(4)` (`x >= 1`):
    /// - `SLOAD(0)`: WETH balance
    /// - `SLOAD(x) == 0`: authentic REVERT `0xdeadc0de`
    /// - `SLOAD(x) == 1`: clean execution with exact `gross = 0`
    /// - `SLOAD(x) & (1 << 255) != 0`: clean execution with negative loss `val ^ (1 << 255)`
    /// - Otherwise (`val >= 2`): clean execution with positive profit `val` (`SSTORE(0, SLOAD(0) + val)`)
    fn table_lookup_r3a_contract_bytecode() -> Vec<u8> {
        let mut ops = Vec::new();
        // val = SLOAD(CALLDATALOAD(4)); MSTORE(0x40, val)
        ops.extend_from_slice(&[0x60, 0x04, 0x35, 0x54, 0x60, 0x40, 0x52]);
        // if val == 0 -> JUMPI rev_lbl
        ops.extend_from_slice(&[0x60, 0x40, 0x51, 0x15, 0x61, 0x00, 0x00, 0x57]);
        let j_rev = ops.len() - 3;
        // if val == 1 -> JUMPI zero_lbl
        ops.extend_from_slice(&[0x60, 0x40, 0x51, 0x60, 0x01, 0x14, 0x61, 0x00, 0x00, 0x57]);
        let j_zero = ops.len() - 3;
        // if (val >> 255) != 0 -> JUMPI neg_lbl
        ops.extend_from_slice(&[0x60, 0x40, 0x51, 0x60, 0xff, 0x1c, 0x61, 0x00, 0x00, 0x57]);
        let j_neg = ops.len() - 3;

        // Positive profit: SSTORE(0, SLOAD(0) + val); RETURN(val)
        ops.extend_from_slice(&[
            0x60, 0x40, 0x51, 0x80, 0x60, 0x00, 0x54, 0x01, 0x60, 0x00, 0x55, 0x60, 0x00, 0x52,
            0x60, 0x20, 0x60, 0x00, 0xf3,
        ]);

        // neg_lbl: loss = val ^ (1 << 255); SSTORE(0, SLOAD(0) - loss); RETURN(0)
        let off_neg = ops.len();
        ops.push(0x5b);
        ops.extend_from_slice(&[
            0x60, 0x01, 0x60, 0xff, 0x1b, 0x60, 0x40, 0x51, 0x18, 0x60, 0x00, 0x54, 0x03, 0x60,
            0x00, 0x55, 0x60, 0x00, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3,
        ]);

        // zero_lbl: RETURN(0) without modifying balance
        let off_zero = ops.len();
        ops.push(0x5b);
        ops.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        // rev_lbl: REVERT(0xdeadc0de)
        let off_rev = ops.len();
        ops.push(0x5b);
        ops.extend_from_slice(&[
            0x63, 0xde, 0xad, 0xc0, 0xde, 0x60, 0xe0, 0x1b, 0x60, 0x00, 0x52, 0x60, 0x04, 0x60,
            0x00, 0xfd,
        ]);

        ops[j_rev] = (off_rev >> 8) as u8;
        ops[j_rev + 1] = (off_rev & 0xff) as u8;
        ops[j_zero] = (off_zero >> 8) as u8;
        ops[j_zero + 1] = (off_zero & 0xff) as u8;
        ops[j_neg] = (off_neg >> 8) as u8;
        ops[j_neg + 1] = (off_neg & 0xff) as u8;
        ops
    }

    #[test]
    fn p0_06_parallel_step_b1_consumes_all_ran_map_without_dropping_winners() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_698_000u64;
        let tip_hash = B256::repeat_byte(0x9d);
        let owner = Address::repeat_byte(0x11);
        let weth = Address::repeat_byte(0xc0);
        let pre_bal = U256::from(10_000_000_000_000_000_000u128);
        let base_fee = 1_000_000_000u64;
        let code = table_lookup_r3a_contract_bytecode();
        let tmpl = make_curve_template();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![(
                owner,
                Some(AccountInfo {
                    balance: U256::from(100_000_000_000_000_000_000u128),
                    nonce: 1,
                    code_hash: KECCAK_EMPTY,
                    code: None,
                    account_id: None,
                }),
            )],
            vec![],
            vec![],
            &[(tip_num, tip_hash)],
        );
        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let target_env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_400_000,
            gas_limit: 60_000_000,
            base_fee_per_gas: base_fee,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        // Astra exact P0-06 counterexample on 1 surviving cycle (`b1_cycles.len() == 1`, intra-cycle parallel):
        //   idx 0 (x=10): +1 uETH   (Step A survives)
        //   idx 1 (x=20):  0        (clean zero gross -> previously triggered premature break!)
        //   idx 2 (x=30): +100 uETH (TRUE WINNER -> previously discarded & turned into fake `not_run`!)
        //   idx 3 (x=40): +50 uETH
        //   idx 4 (x=50): -1 uETH   (negative loss)
        //   idx 5 (x=60): revert
        let neg_bit = U256::from(1u64) << 255;
        let ueth = 1_000_000_000_000u128;
        let resp = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env,
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![WireMdbxR3aCycleInput {
                    id: Some("p0-06-nonmonotone".to_string()),
                    profit_token: weth,
                    executor: weth,
                    owner,
                    pre_balance_slot: Some(U256::ZERO),
                    gas_limit: 400_000,
                    gas_price: Some(base_fee),
                    value: U256::ZERO,
                    max_amount_in: None,
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    state_overrides: vec![WireMdbxAccountOverride {
                        address: weth,
                        balance: None,
                        nonce: None,
                        inline_code: Some(code),
                        code_bundle_id: None,
                        state_clear: false,
                        state_diff: vec![
                            (U256::ZERO, pre_bal),
                            (U256::from(10u64), U256::from(ueth)),
                            (U256::from(20u64), U256::from(1u64)), // exact 0 gross
                            (U256::from(30u64), U256::from(100 * ueth)),
                            (U256::from(40u64), U256::from(50 * ueth)),
                            (U256::from(50u64), neg_bit | U256::from(ueth)),
                            (U256::from(60u64), U256::ZERO), // revert
                        ],
                    }],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![],
                        min_return_offsets32: vec![],
                        template_calldata: tmpl,
                        amounts: [10u64, 20, 30, 40, 50, 60]
                            .into_iter()
                            .map(U256::from)
                            .collect(),
                    },
                }],
                max_threads: Some(4),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: weth,
                    min_net_profit_wei: Some(U256::ZERO),
                    fine_top_k: Some(1),
                    fine_count: Some(0), // inspect pure coarse Step B-1 results
                }),
            })
            .unwrap();
        assert!(resp.ok);
        let cyc = &resp.cycles[0];
        assert!(cyc.ok);
        assert_eq!(cyc.trials.len(), 6);
        // Every single one of the 6 parallel-executed tiers MUST be preserved (ZERO fabricated `not_run`!)
        assert!(cyc.trials.iter().all(|t| !t.not_run && t.exec.is_some()));
        let ts = cyc.two_stage.as_ref().unwrap();
        assert_eq!(ts.pruned_stage, None);
        assert_eq!(ts.trials_run, Some(6));
        // Winner MUST be index 2 (amount=30, gross=+100 uETH) matching the executed trial!
        let best = ts.best.as_ref().unwrap();
        assert_eq!(best.best_amount, U256::from(30u64));
        assert_eq!(best.best_gross_abs, U256::from(100 * ueth));
        assert!(!best.best_gross_negative);
        // Verify exact recorded outcomes across all 6 tiers!
        assert!(cyc.trials[1].exec.as_ref().unwrap().status_ok);
        assert!(cyc.trials[1].exec.as_ref().unwrap().gross_profit_abs.is_zero());
        assert_eq!(cyc.trials[2].exec.as_ref().unwrap().gross_profit_abs, U256::from(100 * ueth));
        assert_eq!(cyc.trials[3].exec.as_ref().unwrap().gross_profit_abs, U256::from(50 * ueth));
        assert!(cyc.trials[4].exec.as_ref().unwrap().gross_profit_negative);
        assert_eq!(cyc.trials[4].exec.as_ref().unwrap().gross_profit_abs, U256::from(ueth));
        assert_eq!(cyc.trials[5].exec.as_ref().unwrap().error.as_deref(), Some("revert"));
    }

    #[test]
    fn p0_05_smart_step_a_recovers_interior_winners_without_expanding_static_all_revert() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_698_100u64;
        let tip_hash = B256::repeat_byte(0x9e);
        let owner = Address::repeat_byte(0x11);
        let weth = Address::repeat_byte(0xc0);
        let pre_bal = U256::from(10_000_000_000_000_000_000u128);
        let base_fee = 1_000_000_000u64;
        let code = table_lookup_r3a_contract_bytecode();
        let tmpl = make_curve_template();
        let neg_bit = U256::from(1u64) << 255;
        let ueth = 1_000_000_000_000u128;

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![(
                owner,
                Some(AccountInfo {
                    balance: U256::from(100_000_000_000_000_000_000u128),
                    nonce: 1,
                    code_hash: KECCAK_EMPTY,
                    code: None,
                    account_id: None,
                }),
            )],
            vec![],
            vec![],
            &[(tip_num, tip_hash)],
        );
        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let target_env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_400_100,
            gas_limit: 60_000_000,
            base_fee_per_gas: base_fee,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        let mk_tbl_cyc = |id: &str, vals: [U256; 6]| WireMdbxR3aCycleInput {
            id: Some(id.to_string()),
            profit_token: weth,
            executor: weth,
            owner,
            pre_balance_slot: Some(U256::ZERO),
            gas_limit: 400_000,
            gas_price: Some(base_fee),
            value: U256::ZERO,
            max_amount_in: None,
            conflict_resources: Vec::new(),
            run_full_coarse_grid: None,
            state_overrides: vec![WireMdbxAccountOverride {
                address: weth,
                balance: None,
                nonce: None,
                inline_code: Some(code.clone()),
                code_bundle_id: None,
                state_clear: false,
                state_diff: vec![
                    (U256::ZERO, pre_bal),
                    (U256::from(10u64), vals[0]),
                    (U256::from(20u64), vals[1]),
                    (U256::from(30u64), vals[2]),
                    (U256::from(40u64), vals[3]),
                    (U256::from(50u64), vals[4]),
                    (U256::from(60u64), vals[5]),
                ],
            }],
            body: WireMdbxR3aCycleBody::InlineTemplate {
                patch_offsets16: vec![20],
                patch_offsets32: vec![],
                min_return_offsets32: vec![],
                template_calldata: tmpl.clone(),
                amounts: [10u64, 20, 30, 40, 50, 60]
                    .into_iter()
                    .map(U256::from)
                    .collect(),
            },
        };

        let resp = core
            .execute_r3a_sizing_core(&WireMdbxR3aReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env,
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                state_overrides: vec![],
                cycles: vec![
                    // 0. Astra exact P0-05 counterexample: [revert, +150 uETH, +80 uETH, 0, -20 uETH, revert]
                    mk_tbl_cyc(
                        "p0-05-recover-idx1",
                        [
                            U256::ZERO,
                            U256::from(150 * ueth),
                            U256::from(80 * ueth),
                            U256::from(1u64),
                            neg_bit | U256::from(20 * ueth),
                            U256::ZERO,
                        ],
                    ),
                    // 1. Interior index 2 recovery: [revert, revert, +120 uETH, 0, -20 uETH, revert]
                    mk_tbl_cyc(
                        "p0-05-recover-idx2",
                        [
                            U256::ZERO,
                            U256::ZERO,
                            U256::from(120 * ueth),
                            U256::from(1u64),
                            neg_bit | U256::from(20 * ueth),
                            U256::ZERO,
                        ],
                    ),
                    // 2. Statically reverting dead pool: [revert, revert, revert, revert, revert, revert]
                    //    MUST stay on fast 3-probe stop (`[0, 3, 5]`, `trials_run == 3`, `[1, 2, 4]` = `not_run`)!
                    mk_tbl_cyc("static-all-revert-dead", [U256::ZERO; 6]),
                ],
                max_threads: Some(4),
                deadline_ms_from_now: Some(5_000),
                two_stage: Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: weth,
                    min_net_profit_wei: Some(U256::ZERO),
                    fine_top_k: Some(3),
                    fine_count: Some(0),
                }),
            })
            .unwrap();
        assert!(resp.ok);

        // 0: Astra exact counterexample RECOVERS index 1 (+150 uETH) and wins!
        let c0 = &resp.cycles[0];
        assert!(c0.ok);
        let ts0 = c0.two_stage.as_ref().unwrap();
        assert_eq!(ts0.pruned_stage, None);
        let b0 = ts0.best.as_ref().unwrap();
        assert_eq!(b0.best_amount, U256::from(20u64));
        assert_eq!(b0.best_gross_abs, U256::from(150 * ueth));
        assert_eq!(
            ts0.trials_run,
            Some(c0.trials.iter().filter(|t| !t.not_run).count() as u32)
        );
        assert!(c0.trials.iter().any(|t| !t.not_run
            && t.amount == WireR3aAmount::U256(b0.best_amount)
            && t.exec.as_ref().is_some_and(|e| e.status_ok && e.gross_profit_abs == b0.best_gross_abs)));

        // 1: Interior index 2 (+120 uETH) ALSO recovers and wins!
        let c1 = &resp.cycles[1];
        assert!(c1.ok);
        let ts1 = c1.two_stage.as_ref().unwrap();
        assert_eq!(ts1.pruned_stage, None);
        let b1 = ts1.best.as_ref().unwrap();
        assert_eq!(b1.best_amount, U256::from(30u64));
        assert_eq!(b1.best_gross_abs, U256::from(120 * ueth));
        assert_eq!(
            ts1.trials_run,
            Some(c1.trials.iter().filter(|t| !t.not_run).count() as u32)
        );

        // 2: Statically all-revert dead cycle MUST still prune in ONLY 3 probes (`[0, 3, 5]`)!
        let c2 = &resp.cycles[2];
        assert!(c2.ok);
        let ts2 = c2.two_stage.as_ref().unwrap();
        assert_eq!(ts2.pruned_stage, Some(WireMdbxR3aPrunedStage::StageA));
        assert_eq!(ts2.trials_run, Some(3));
        assert!(ts2.best.is_none());
        for i in [0usize, 3, 5] {
            assert!(!c2.trials[i].not_run);
            assert_eq!(c2.trials[i].exec.as_ref().unwrap().error.as_deref(), Some("revert"));
        }
        for i in [1usize, 2, 4] {
            assert!(c2.trials[i].not_run && c2.trials[i].exec.is_none());
        }
    }

    #[test]
    fn a07_coinbase_direct_and_indirect_strict_fee_recipient_isolation() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_700_000u64;
        let tip_hash = B256::repeat_byte(0xa7);
        let caller = Address::repeat_byte(0x11);
        let fee_a = Address::repeat_byte(0xaa);
        let fee_b = Address::repeat_byte(0xbb);
        let direct_addr = Address::repeat_byte(0x21);
        let child_addr = Address::repeat_byte(0x22);
        let outer_addr = Address::repeat_byte(0x23);

        // Direct COINBASE contract: SLOAD(0); if COINBASE == SLOAD(1) RETURN(COINBASE) else REVERT(0,0).
        let direct_code: Vec<u8> = vec![
            0x60, 0x00, 0x54, 0x50, // SLOAD(0); POP
            0x41, // COINBASE
            0x60, 0x01, 0x54, // SLOAD(1)
            0x14, // EQ
            0x60, 0x11, 0x57, // PUSH1 0x11; JUMPI
            0x60, 0x00, 0x60, 0x00, 0xfd, // REVERT(0, 0)
            0x5b, // JUMPDEST (0x11)
            0x41, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3, // RETURN(COINBASE)
        ];

        // Child contract executes COINBASE (`0x41`) and returns it.
        let child_code: Vec<u8> = vec![0x41, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3];

        // Outer contract has ZERO `0x41` opcodes in bytecode; delegates COINBASE read to `child_addr` via STATICCALL.
        let mut outer_code: Vec<u8> = vec![
            0x60, 0x00, 0x54, 0x50, // SLOAD(0); POP
            0x60, 0x20, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00, // retSize=32, retOff=0, argSize=0, argOff=0
            0x73, // PUSH20 child_addr
        ];
        outer_code.extend_from_slice(child_addr.as_slice());
        outer_code.extend_from_slice(&[
            0x5a, 0xfa, 0x50, // GAS; STATICCALL; POP
            0x60, 0x00, 0x51, // MLOAD(0)
            0x60, 0x01, 0x54, // SLOAD(1)
            0x14, // EQ
            0x61, 0x00, 0x00, 0x57, // PUSH2 ok_pc; JUMPI
        ]);
        let j_ok = outer_code.len() - 3;
        outer_code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]); // REVERT(0, 0)
        let ok_pc = outer_code.len() as u16;
        outer_code[j_ok] = (ok_pc >> 8) as u8;
        outer_code[j_ok + 1] = (ok_pc & 0xff) as u8;
        outer_code.extend_from_slice(&[0x5b, 0x60, 0x20, 0x60, 0x00, 0xf3]); // JUMPDEST; RETURN(0, 32)
        assert!(
            !outer_code.contains(&0x41),
            "indirect outer bytecode must not contain raw 0x41 opcode"
        );

        let direct_bc = build_bytecode(direct_code).unwrap();
        let child_bc = build_bytecode(child_code).unwrap();
        let outer_bc = build_bytecode(outer_code).unwrap();
        let direct_h = direct_bc.hash_slow();
        let child_h = child_bc.hash_slow();
        let outer_h = outer_bc.hash_slow();
        let fee_a_word = U256::from_be_slice(fee_a.into_word().as_slice());

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    caller,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    direct_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: direct_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    child_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: child_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    outer_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: outer_h,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![
                ((direct_addr, U256::ZERO), U256::from(7u64)),
                ((direct_addr, U256::from(1u64)), fee_a_word),
                ((outer_addr, U256::ZERO), U256::from(7u64)),
                ((outer_addr, U256::from(1u64)), fee_a_word),
            ],
            vec![
                (direct_h, direct_bc),
                (child_h, child_bc),
                (outer_h, outer_bc),
            ],
            &[(tip_num, tip_hash)],
        );

        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let run_for_fee = |fee_recipient: Address| {
            let env = WireTargetEnv {
                number: tip_num + 1,
                timestamp: 1_798_500_000,
                gas_limit: 30_000_000,
                base_fee_per_gas: 1_000_000_000,
                fee_recipient,
                prevrandao: None,
                excess_blob_gas: 0,
            };
            let req = WireMdbxDirtyEdgeReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                shared_state_overrides: vec![],
                default_recorder_code_bundle_id: None,
                harness_addresses: vec![],
                edges: vec![
                    WireMdbxDirtyEdgeInput {
                        id: Some("direct-coinbase".into()),
                        from: caller,
                        to: direct_addr,
                        data: Bytes::new(),
                        value: U256::ZERO,
                        gas_limit: 200_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                    WireMdbxDirtyEdgeInput {
                        id: Some("indirect-coinbase".into()),
                        from: caller,
                        to: outer_addr,
                        data: Bytes::new(),
                        value: U256::ZERO,
                        gas_limit: 200_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                ],
                max_threads: Some(2),
                deadline_ms_from_now: Some(5_000),
                skip_witness: false,
                touched_accounts_aware: false,
            };
            let key = ProbeWitnessEnvKey {
                parent_block_hash: tip_hash,
                target_block: env.number,
                timestamp: env.timestamp,
                base_fee: env.base_fee_per_gas,
                fee_recipient,
            };
            (
                key,
                core.price_dirty_edges_parallel_detailed(&req, true).unwrap(),
            )
        };

        let (key_a, resp_a) = run_for_fee(fee_a);
        let (key_b, resp_b) = run_for_fee(fee_b);
        let empty_l0 = L0Overlay::default();

        // Both direct & indirect succeed under fee_a and revert under fee_b!
        for idx in 0..2 {
            assert!(resp_a.results[idx].wire.status_ok);
            assert_eq!(
                U256::from_be_slice(resp_a.results[idx].wire.return_data.as_ref()),
                fee_a_word
            );
            assert!(!resp_b.results[idx].wire.status_ok);
            assert_eq!(resp_b.results[idx].wire.error.as_deref(), Some("revert"));

            // Positive witness from fee_a MUST match fee_a and MUST NEVER match fee_b.
            let pos_entry = ProbeWitnessEntry::from_detailed_outcome(
                key_a.clone(),
                &resp_a.results[idx],
                &empty_l0,
            )
            .expect("positive witness must be cacheable");
            assert!(pos_entry.matches(&key_a, &empty_l0));
            assert!(
                !pos_entry.matches(&key_b, &empty_l0),
                "positive witness must NEVER cross feeRecipient boundary"
            );

            // Revert witness from fee_b MUST match fee_b and MUST NEVER match fee_a!
            assert!(resp_b.results[idx].revert_witness_eligible);
            let rev_entry = ProbeWitnessEntry::from_detailed_outcome(
                key_b.clone(),
                &resp_b.results[idx],
                &empty_l0,
            )
            .expect("deterministic revert witness must be cacheable when touched_accounts_aware");
            assert!(rev_entry.matches(&key_b, &empty_l0));
            assert!(
                !rev_entry.matches(&key_a, &empty_l0),
                "negative revert witness must NEVER cross feeRecipient boundary (direct or indirect COINBASE)"
            );
        }
    }

    #[test]
    fn a08_eip3651_warm_coinbase_without_0x41_strict_fee_recipient_isolation() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_700_100u64;
        let tip_hash = B256::repeat_byte(0xa8);
        let caller = Address::repeat_byte(0x11);
        let warm_target = Address::repeat_byte(0x33);
        let other_fee = Address::repeat_byte(0x77);
        let probe_addr = Address::repeat_byte(0x34);

        // Contract with ZERO `0x41` (COINBASE) opcode: reads SLOAD(0), then measures gas cost
        // of `BALANCE(warm_target)` (100 gas when fee_recipient == warm_target under EIP-3651
        // vs 2600 gas when cold = 2500 gas difference!).
        let mut code: Vec<u8> = vec![
            0x60, 0x00, 0x54, 0x50, // SLOAD(0); POP
            0x5a, // GAS (before)
            0x73, // PUSH20 warm_target
        ];
        code.extend_from_slice(warm_target.as_slice());
        code.extend_from_slice(&[
            0x31, 0x50, // BALANCE; POP
            0x5a, // GAS (after)
            0x90, 0x03, // SWAP1; SUB (gas_before - gas_after)
            0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3, // RETURN(delta_gas)
        ]);
        assert!(
            !code.contains(&0x41),
            "EIP-3651 test contract must contain ZERO 0x41 opcodes"
        );

        let bc = build_bytecode(code).unwrap();
        let bc_h = bc.hash_slow();
        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    caller,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    probe_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: bc_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    warm_target,
                    Some(AccountInfo {
                        balance: U256::from(123_456u64),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![((probe_addr, U256::ZERO), U256::from(1u64))],
            vec![(bc_h, bc)],
            &[(tip_num, tip_hash)],
        );

        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let run_probe = |fee_recipient: Address, gas_limit: u64| {
            let env = WireTargetEnv {
                number: tip_num + 1,
                timestamp: 1_798_500_100,
                gas_limit: 30_000_000,
                base_fee_per_gas: 1_000_000_000,
                fee_recipient,
                prevrandao: None,
                excess_blob_gas: 0,
            };
            let req = WireMdbxDirtyEdgeReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                shared_state_overrides: vec![],
                default_recorder_code_bundle_id: None,
                harness_addresses: vec![],
                edges: vec![WireMdbxDirtyEdgeInput {
                    id: Some("eip3651-balance".into()),
                    from: caller,
                    to: probe_addr,
                    data: Bytes::new(),
                    value: U256::ZERO,
                    gas_limit,
                    gas_price: Some(1_000_000_000),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                }],
                max_threads: Some(1),
                deadline_ms_from_now: Some(5_000),
                skip_witness: false,
                touched_accounts_aware: false,
            };
            let key = ProbeWitnessEnvKey {
                parent_block_hash: tip_hash,
                target_block: env.number,
                timestamp: env.timestamp,
                base_fee: env.base_fee_per_gas,
                fee_recipient,
            };
            (
                key,
                core.price_dirty_edges_parallel_detailed(&req, true).unwrap(),
            )
        };

        let (key_warm, warm_resp) = run_probe(warm_target, 100_000);
        let (key_cold, cold_resp) = run_probe(other_fee, 100_000);
        assert!(warm_resp.results[0].wire.status_ok);
        assert!(cold_resp.results[0].wire.status_ok);
        let warm_delta = U256::from_be_slice(warm_resp.results[0].wire.return_data.as_ref());
        let cold_delta = U256::from_be_slice(cold_resp.results[0].wire.return_data.as_ref());
        assert_eq!(
            cold_delta - warm_delta,
            U256::from(2_500u64),
            "EIP-3651 warm coinbase must reduce BALANCE gas by exactly 2500 without any 0x41 opcode"
        );
        assert_eq!(
            cold_resp.results[0].wire.gas_used - warm_resp.results[0].wire.gas_used,
            2_500
        );

        // Tight gas limit sits between warm_gas_used and cold_gas_used -> succeeds warm, OOG cold!
        let tight_gas = warm_resp.results[0].wire.gas_used + 500;
        let (_, tight_warm) = run_probe(warm_target, tight_gas);
        let (_, tight_cold) = run_probe(other_fee, tight_gas);
        assert!(tight_warm.results[0].wire.status_ok);
        assert!(!tight_cold.results[0].wire.status_ok);
        assert!(tight_cold.results[0]
            .wire
            .error
            .as_deref()
            .unwrap_or("")
            .starts_with("halt:"));

        // Witness strictly isolates feeRecipient even though bytecode has ZERO 0x41!
        let empty_l0 = L0Overlay::default();
        let warm_entry = ProbeWitnessEntry::from_detailed_outcome(
            key_warm.clone(),
            &warm_resp.results[0],
            &empty_l0,
        )
        .unwrap();
        assert!(warm_entry.matches(&key_warm, &empty_l0));
        assert!(
            !warm_entry.matches(&key_cold, &empty_l0),
            "EIP-3651 warm coinbase witness must NEVER match a different feeRecipient"
        );
    }

    #[test]
    fn a09_deterministic_revert_witness_reuse_invalidation_and_g4_fail_closed() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_700_200u64;
        let tip_hash = B256::repeat_byte(0xa9);
        let caller = Address::repeat_byte(0x11);
        let pool_addr = Address::repeat_byte(0x44);
        let callee_addr = Address::repeat_byte(0x55);
        let nosload_addr = Address::repeat_byte(0x66);
        let unrelated_addr = Address::repeat_byte(0x99);

        // Callee returns 1 (loaded via basic_ref + code_by_hash_ref).
        let callee_code = vec![0x60, 0x01, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3];

        // Pool STATICCALLs callee, then checks SLOAD(0): if == 0 REVERT(0,0) else RETURN(0,32).
        let mut pool_code: Vec<u8> = vec![
            0x60, 0x20, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00, // retSize=32, retOff=0, argSize=0, argOff=0
            0x73,
        ];
        pool_code.extend_from_slice(callee_addr.as_slice());
        pool_code.extend_from_slice(&[
            0x5a, 0xfa, 0x50, // GAS; STATICCALL; POP
            0x60, 0x00, 0x54, // SLOAD(0)
            0x61, 0x00, 0x00, 0x57, // PUSH2 ok_pc; JUMPI
        ]);
        let j_ok = pool_code.len() - 3;
        pool_code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]); // REVERT
        let ok_pc = pool_code.len() as u16;
        pool_code[j_ok] = (ok_pc >> 8) as u8;
        pool_code[j_ok + 1] = (ok_pc & 0xff) as u8;
        pool_code.extend_from_slice(&[0x5b, 0x60, 0x20, 0x60, 0x00, 0xf3]); // JUMPDEST; RETURN

        // Immediate revert with ZERO SLOADs (Guardrail 2 must fail-closed!).
        let nosload_code = vec![0x60, 0x00, 0x60, 0x00, 0xfd];

        let callee_bc = build_bytecode(callee_code).unwrap();
        let pool_bc = build_bytecode(pool_code).unwrap();
        let nosload_bc = build_bytecode(nosload_code).unwrap();
        let callee_h = callee_bc.hash_slow();
        let pool_h = pool_bc.hash_slow();
        let nosload_h = nosload_bc.hash_slow();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    caller,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: pool_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    callee_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: callee_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    nosload_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: nosload_h,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![((pool_addr, U256::ZERO), U256::ZERO)],
            vec![
                (callee_h, callee_bc),
                (pool_h, pool_bc),
                (nosload_h, nosload_bc),
            ],
            &[(tip_num, tip_hash)],
        );

        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_500_200,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::repeat_byte(0xfe),
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let req = WireMdbxDirtyEdgeReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env: env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: vec![],
            shared_state_overrides: vec![],
            default_recorder_code_bundle_id: None,
            harness_addresses: vec![],
            edges: vec![
                WireMdbxDirtyEdgeInput {
                    id: Some("storage-revert".into()),
                    from: caller,
                    to: pool_addr,
                    data: Bytes::new(),
                    value: U256::ZERO,
                    gas_limit: 200_000,
                    gas_price: Some(1_000_000_000),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                },
                WireMdbxDirtyEdgeInput {
                    id: Some("nosload-revert".into()),
                    from: caller,
                    to: nosload_addr,
                    data: Bytes::new(),
                    value: U256::ZERO,
                    gas_limit: 200_000,
                    gas_price: Some(1_000_000_000),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                },
            ],
            max_threads: Some(2),
            deadline_ms_from_now: Some(5_000),
            skip_witness: false,
            touched_accounts_aware: false,
        };
        let env_key = ProbeWitnessEnvKey {
            parent_block_hash: tip_hash,
            target_block: env.number,
            timestamp: env.timestamp,
            base_fee: env.base_fee_per_gas,
            fee_recipient: env.fee_recipient,
        };

        // 1. Caller aware of touched_accounts: deterministic storage revert IS cacheable!
        let aware = core.price_dirty_edges_parallel_detailed(&req, true).unwrap();
        let r0 = &aware.results[0];
        assert!(r0.wire.ok && !r0.wire.status_ok);
        assert_eq!(r0.wire.error.as_deref(), Some("revert"));
        assert!(r0.revert_witness_eligible);
        assert!(!r0.wire.unwitnessed_account_read);
        assert_eq!(r0.wire.witnessed_slots, vec![(pool_addr, B256::ZERO)]);
        assert!(
            r0.touched_accounts.contains(&pool_addr) && r0.touched_accounts.contains(&callee_addr),
            "touched_accounts must capture both caller target and sub-called callee via basic_ref + code_by_hash_ref: {:?}",
            r0.touched_accounts
        );

        let empty_l0 = L0Overlay::default();
        let entry = ProbeWitnessEntry::from_detailed_outcome(env_key.clone(), r0, &empty_l0)
            .expect("deterministic revert witness must build cleanly");

        // Reuse on identical L0 and on unrelated slot / unrelated account overrides!
        assert!(entry.matches(&env_key, &empty_l0));
        let mut l0_unrelated = L0Overlay::default();
        l0_unrelated
            .accounts
            .entry(pool_addr)
            .or_default()
            .state_diff
            .insert(U256::from(99u64), U256::from(123u64));
        l0_unrelated.accounts.entry(unrelated_addr).or_default().balance =
            Some(U256::from(999u64));
        assert!(
            entry.matches(&env_key, &l0_unrelated),
            "unrelated slot and untouched account overrides must reuse revert witness"
        );

        // Invalidation #1: storage slot 0 changes!
        let mut l0_slot = L0Overlay::default();
        l0_slot
            .accounts
            .entry(pool_addr)
            .or_default()
            .state_diff
            .insert(U256::ZERO, U256::from(1u64));
        assert!(!entry.matches(&env_key, &l0_slot));

        // Invalidation #2: balance override on touched account!
        let mut l0_bal = L0Overlay::default();
        l0_bal.accounts.entry(pool_addr).or_default().balance = Some(U256::from(1u64));
        assert!(!entry.matches(&env_key, &l0_bal));

        // Invalidation #3: nonce override on touched account!
        let mut l0_nonce = L0Overlay::default();
        l0_nonce.accounts.entry(pool_addr).or_default().nonce = Some(99);
        assert!(!entry.matches(&env_key, &l0_nonce));

        // Invalidation #4: code override on callee touched via basic_ref + code_by_hash_ref!
        let mut l0_code = L0Overlay::default();
        let alt_bc = build_bytecode(vec![0x60, 0x02, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3])
            .unwrap();
        l0_code.accounts.entry(callee_addr).or_default().code = Some(alt_bc);
        assert!(!entry.matches(&env_key, &l0_code));

        // Invalidation #5: state_clear override on touched account!
        let mut l0_clear = L0Overlay::default();
        l0_clear.accounts.entry(callee_addr).or_default().state_clear = true;
        assert!(!entry.matches(&env_key, &l0_clear));

        // 2. Guardrail 2: Revert with zero witnessed SLOADs fails closed even when aware!
        let r1 = &aware.results[1];
        assert!(r1.wire.ok && !r1.wire.status_ok);
        assert!(!r1.revert_witness_eligible);
        assert!(r1.wire.unwitnessed_account_read);
        assert!(r1.wire.witnessed_slots.is_empty());
        assert!(ProbeWitnessEntry::from_detailed_outcome(env_key.clone(), r1, &empty_l0).is_none());

        // 3. G4 fail-closed: legacy / binary callers (`touched_accounts_aware = false`) MUST fail closed
        //    whenever a non-harness basic_ref was read on Revert!
        let unaware = core.price_dirty_edges_parallel_detailed(&req, false).unwrap();
        assert!(unaware.results[0].any_non_harness_basic_read);
        assert!(!unaware.results[0].revert_witness_eligible);
        assert!(unaware.results[0].wire.unwitnessed_account_read);
        assert!(unaware.results[0].wire.witnessed_slots.is_empty());
        assert!(
            ProbeWitnessEntry::from_detailed_outcome(env_key, &unaware.results[0], &empty_l0)
                .is_none()
        );

        // 4. JSON endpoint respects `touchedAccountsAware` flag and emits `touchedAccounts`!
        let make_json_req = |aware_flag: Option<bool>| DirtyEdgeBatchRequest {
            chain_id: 1,
            parent_hash: format!("{tip_hash:#x}"),
            target_env: TargetBlockEnvInput {
                number: env.number,
                timestamp: env.timestamp,
                gas_limit: env.gas_limit,
                base_fee_per_gas: env.base_fee_per_gas,
                fee_recipient: format!("{:#x}", env.fee_recipient),
                prevrandao: None,
                excess_blob_gas: 0,
                blob_base_fee: None,
            },
            required_code_bundle_ids: vec![],
            shared_state_overrides: vec![],
            default_recorder_code_bundle_id: None,
            harness_addresses: vec![],
            edges: vec![DirtyEdgeProbeInput {
                id: "json-revert".into(),
                from: format!("{caller:#x}"),
                to: format!("{pool_addr:#x}"),
                data: "0x".into(),
                value: None,
                gas_limit: 200_000,
                gas_price: Some(1_000_000_000),
                recorder: None,
                recorder_code_bundle_id: None,
                extra_overrides: vec![],
            }],
            max_threads: Some(1),
            deadline_ms_from_now: Some(5_000),
            skip_witness: Some(false),
            touched_accounts_aware: aware_flag,
        };
        let json_aware = core
            .price_dirty_edges_parallel(&make_json_req(Some(true)))
            .unwrap();
        assert!(!json_aware.results[0].unwitnessed_account_read.unwrap_or(false));
        assert_eq!(
            json_aware.results[0]
                .witnessed_slots
                .as_ref()
                .map(|v| v.len()),
            Some(1)
        );
        let touched_hex = json_aware.results[0].touched_accounts.as_ref().unwrap();
        assert!(touched_hex.contains(&format!("{pool_addr:#x}")));
        assert!(touched_hex.contains(&format!("{callee_addr:#x}")));

        let json_legacy = core
            .price_dirty_edges_parallel(&make_json_req(None))
            .unwrap();
        assert_eq!(json_legacy.results[0].unwitnessed_account_read, Some(true));
        assert!(json_legacy.results[0]
            .witnessed_slots
            .as_ref()
            .is_none_or(|v| v.is_empty()));
    }

    #[test]
    fn a10_halt_oog_timeout_and_mdbx_errors_zero_negative_cache_pollution_and_g5_reasons() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_700_300u64;
        let tip_hash = B256::repeat_byte(0xaa);
        let caller = Address::repeat_byte(0x11);
        let invalid_addr = Address::repeat_byte(0x71);
        let oog_addr = Address::repeat_byte(0x72);

        // Executes SLOAD(0) BEFORE hitting INVALID opcode (0xfe) -> ExecutionResult::Halt!
        let invalid_code = vec![0x60, 0x00, 0x54, 0x50, 0xfe];
        // Executes SLOAD(0) BEFORE burning all gas in tight loop -> ExecutionResult::Halt(OutOfGas)!
        let oog_code = vec![
            0x60, 0x00, 0x54, 0x50, // SLOAD(0); POP
            0x5b, // JUMPDEST (offset 4)
            0x60, 0x00, 0x54, 0x50, // SLOAD(0); POP
            0x60, 0x04, 0x56, // PUSH1 4; JUMP
        ];

        let invalid_bc = build_bytecode(invalid_code).unwrap();
        let oog_bc = build_bytecode(oog_code).unwrap();
        let invalid_h = invalid_bc.hash_slow();
        let oog_h = oog_bc.hash_slow();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    caller,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    invalid_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: invalid_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    oog_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: oog_h,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![
                ((invalid_addr, U256::ZERO), U256::from(42u64)),
                ((oog_addr, U256::ZERO), U256::from(42u64)),
            ],
            vec![(invalid_h, invalid_bc), (oog_h, oog_bc)],
            &[(tip_num, tip_hash)],
        );

        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_500_300,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::repeat_byte(0xee),
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let env_key = ProbeWitnessEnvKey {
            parent_block_hash: tip_hash,
            target_block: env.number,
            timestamp: env.timestamp,
            base_fee: env.base_fee_per_gas,
            fee_recipient: env.fee_recipient,
        };
        let empty_l0 = L0Overlay::default();

        // 1. Halt(InvalidFEOpcode) & Halt(OutOfGas) MUST produce ZERO negative cache witness!
        let req = WireMdbxDirtyEdgeReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env: env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: vec![],
            shared_state_overrides: vec![],
            default_recorder_code_bundle_id: None,
            harness_addresses: vec![],
            edges: vec![
                WireMdbxDirtyEdgeInput {
                    id: Some("halt-invalid".into()),
                    from: caller,
                    to: invalid_addr,
                    data: Bytes::new(),
                    value: U256::ZERO,
                    gas_limit: 100_000,
                    gas_price: Some(1_000_000_000),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                },
                WireMdbxDirtyEdgeInput {
                    id: Some("halt-oog".into()),
                    from: caller,
                    to: oog_addr,
                    data: Bytes::new(),
                    value: U256::ZERO,
                    gas_limit: 50_000,
                    gas_price: Some(1_000_000_000),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                },
            ],
            max_threads: Some(2),
            deadline_ms_from_now: Some(5_000),
            skip_witness: false,
            touched_accounts_aware: false,
        };
        let resp = core.price_dirty_edges_parallel_detailed(&req, true).unwrap();
        assert!(resp.ok);
        for res in &resp.results {
            assert!(res.wire.ok && !res.wire.status_ok);
            assert!(
                res.wire
                    .error
                    .as_deref()
                    .unwrap_or("")
                    .starts_with("halt:"),
                "expected halt error, got {:?}",
                res.wire.error
            );
            assert!(!res.revert_witness_eligible);
            assert!(res.wire.unwitnessed_account_read);
            assert!(res.wire.witnessed_slots.is_empty());
            assert!(res.touched_accounts.is_empty());
            assert!(
                ProbeWitnessEntry::from_detailed_outcome(env_key.clone(), res, &empty_l0).is_none(),
                "Halt/OOG must NEVER produce a cacheable negative witness"
            );
        }

        // 2. Deadline timeout MUST produce ZERO negative cache witness and explicit non-empty reason!
        let mut timeout_req = req.clone();
        timeout_req.deadline_ms_from_now = Some(0);
        let t_resp = core
            .price_dirty_edges_parallel_detailed(&timeout_req, true)
            .unwrap();
        assert!(t_resp.ok);
        for res in &t_resp.results {
            assert!(!res.wire.ok && !res.wire.status_ok);
            assert_eq!(res.wire.error.as_deref(), Some("timeout"));
            assert!(!res.revert_witness_eligible);
            assert!(res.wire.unwitnessed_account_read);
            assert!(res.wire.witnessed_slots.is_empty());
            assert!(
                ProbeWitnessEntry::from_detailed_outcome(env_key.clone(), res, &empty_l0).is_none()
            );
        }

        // 3. G5 structured error reasons: NEVER empty string "" on MDBX read txn or parent state errors!
        assert_eq!(
            StateDbError::Io(String::new()).structured_reason(),
            "mdbx_read_txn_error"
        );
        assert_eq!(
            StateDbError::Io("   ".into()).structured_reason(),
            "mdbx_read_txn_error"
        );
        assert!(StateDbError::Io("MDBX_MAP_FULL".into())
            .structured_reason()
            .starts_with("mdbx_read_txn_error:"));
        assert_eq!(
            StateDbError::MdbxUnavailable(String::new()).structured_reason(),
            "parent_state_unavailable"
        );
        assert_eq!(
            StateDbError::ConcurrentMutation(String::new()).structured_reason(),
            "concurrent_mdbx_commit"
        );
        assert!(StateDbError::StateMaskingActive {
            finish_block: 101,
            unmasked_block: 100,
        }
        .structured_reason()
        .starts_with("state_masking_active"));
        assert!(StateDbError::StaleTip {
            requested_hash: tip_hash,
            mdbx_persisted_block: tip_num,
            tip_delta_head: None,
        }
        .structured_reason()
        .starts_with("stale_tip"));
        assert_eq!(
            StateDbError::DecodeError(String::new()).structured_reason(),
            "mdbx_decode_error"
        );
        assert_eq!(
            ensure_non_empty_reason("mdbx_read_txn_error", "   ".into()),
            "mdbx_read_txn_error"
        );

        // Unknown parent hash fails with explicit non-empty fallback_reason (never "").
        let mut stale_req = req.clone();
        stale_req.parent_hash = B256::repeat_byte(0xff);
        let stale_resp = core
            .price_dirty_edges_parallel_detailed(&stale_req, true)
            .unwrap();
        assert!(!stale_resp.ok);
        let parent_err_reason = stale_resp
            .fallback_reason
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_string();
        assert!(
            !parent_err_reason.is_empty(),
            "parent state error must NEVER emit empty fallback_reason"
        );

        // Real MDBX read_txn fault path through execute_dirty_edge_tx -> format_evm_err.
        struct MdbxReadTxnFaultDb;
        impl DatabaseRef for MdbxReadTxnFaultDb {
            type Error = StateDbError;
            fn basic_ref(&self, _address: Address) -> std::result::Result<Option<AccountInfo>, Self::Error> {
                Err(StateDbError::Io("begin_ro_sync: MDBX_READERS_FULL".into()))
            }
            fn code_by_hash_ref(&self, _code_hash: B256) -> std::result::Result<Bytecode, Self::Error> {
                Err(StateDbError::Io("begin_ro_sync: MDBX_READERS_FULL".into()))
            }
            fn storage_ref(&self, _address: Address, _index: U256) -> std::result::Result<U256, Self::Error> {
                Err(StateDbError::Io("begin_ro_sync: MDBX_READERS_FULL".into()))
            }
            fn block_hash_ref(&self, _number: u64) -> std::result::Result<B256, Self::Error> {
                Err(StateDbError::Io("begin_ro_sync: MDBX_READERS_FULL".into()))
            }
        }
        let mut fault_db = CacheDB::new(MdbxReadTxnFaultDb);
        let (block_env, profile) = build_block_env_wire(&env, None).unwrap();
        let mdbx_err = execute_dirty_edge_tx(
            &mut fault_db,
            None,
            &req.edges[0],
            1_000_000_000,
            1,
            &block_env,
            profile,
        )
        .unwrap_err();
        let mdbx_err_reason = format_evm_err(&mdbx_err);
        assert!(mdbx_err_reason.starts_with("mdbx_read_txn_error:"));
        assert_ne!(
            mdbx_err_reason.split(':').next().unwrap_or(""),
            parent_err_reason.split(':').next().unwrap_or("")
        );
        let g5a_evidence = serde_json::json!([
            { "outcome": "rpc_error", "reason": mdbx_err_reason },
            { "outcome": "rpc_error", "reason": parent_err_reason },
        ]);
        println!(
            "ABC_EVIDENCE g5a {}",
            serde_json::to_string(&g5a_evidence).unwrap()
        );
    }

    #[test]
    fn a16_per_cycle_r3a_parity_vs_legacy_and_pool_budget_yielding() {
        // 1. Verify 4-core co-hosted thread pool budgets & atomic HOT_IN_FLIGHT RAII nesting
        //    (delta-safe under parallel cargo test threads).
        assert_eq!(shared_hot_pool().current_num_threads(), hot_pool_threads());
        assert_eq!(shared_bulk_pool().current_num_threads(), bulk_pool_threads());
        assert_eq!(HOT_POOL_THREADS, 4);
        assert_eq!(BULK_POOL_THREADS, 2);
        {
            let _g1 = HotInFlightGuard::enter();
            assert!(is_hot_in_flight());
            assert!(HOT_IN_FLIGHT.load(Ordering::Relaxed) >= 1);
            {
                let _g2 = HotInFlightGuard::enter();
                assert!(is_hot_in_flight());
                assert!(HOT_IN_FLIGHT.load(Ordering::Relaxed) >= 2);
            }
            assert!(is_hot_in_flight());
            assert!(HOT_IN_FLIGHT.load(Ordering::Relaxed) >= 1);
        }

        // 2. Comprehensive Per-Cycle R3a vs Legacy parity test covering:
        //    - dead all-revert (Stage A fast 3-probe stop)
        //    - P0-05 interior recovery
        //    - coarse winner decoy + fine search overtake (`cyc-B` overtaking `decoy`)
        //    - monotonic early-break cycle
        //    - non-standard / proxy token (`pre_balance_slot = None` -> `balanceOf` staticcall fallback!)
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_700_400u64;
        let tip_hash = B256::repeat_byte(0xa6);
        let owner = Address::repeat_byte(0x11);
        let weth = Address::repeat_byte(0xc0);
        let proxy_token = Address::repeat_byte(0xd0);
        let proxy_exec = Address::repeat_byte(0xd1);
        let pre_bal = U256::from(10_000_000_000_000_000_000u128);
        let base_fee = 1_000_000_000u64;
        let ueth = 1_000_000_000_000u128;
        let neg_bit = U256::from(1u64) << 255;

        // Non-standard ERC20 contract where `balanceOf(address)` reads slot 7 (NOT standard slot 0),
        // and any other call increments slot 7 by CALLDATALOAD(4) * 1e12!
        let proxy_token_code: Vec<u8> = {
            // Check 4-byte selector == 0x70a08231 (`balanceOf(address)`)
            let mut ops = vec![
                0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c, // CALLDATALOAD(0) >> 224
                0x63, 0x70, 0xa0, 0x82, 0x31, // PUSH4 0x70a08231
                0x14, // EQ
                0x61, 0x00, 0x00, 0x57, // PUSH2 bal_pc; JUMPI
            ];
            let j_bal = ops.len() - 3;
            // Credit branch: slot[7] += CALLDATALOAD(4) * 1e12
            ops.extend_from_slice(&[
                0x60, 0x04, 0x35, // CALLDATALOAD(4)
                0x64, 0xe8, 0xd4, 0xa5, 0x10, 0x00, // PUSH5 1_000_000_000_000 (1e12)
                0x02, // MUL
                0x60, 0x07, 0x54, 0x01, // SLOAD(7) + delta
                0x60, 0x07, 0x55, // SSTORE(7)
                0x00, // STOP
            ]);
            let bal_pc = ops.len() as u16;
            ops[j_bal] = (bal_pc >> 8) as u8;
            ops[j_bal + 1] = (bal_pc & 0xff) as u8;
            ops.extend_from_slice(&[
                0x5b, // JUMPDEST
                0x60, 0x07, 0x54, // SLOAD(7)
                0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3, // RETURN(slot 7)
            ]);
            ops
        };
        // Proxy executor forwards calldata directly to `proxy_token`.
        let proxy_exec_code: Vec<u8> = {
            let mut ops = vec![
                0x36, 0x60, 0x00, 0x60, 0x00, 0x37, // CALLDATACOPY(0, 0, CALLDATASIZE)
                0x60, 0x00, 0x60, 0x00, 0x36, 0x60, 0x00, 0x60, 0x00, // retSize=0, retOff=0, argSize=CALLDATASIZE, argOff=0, value=0
                0x73, // PUSH20 proxy_token
            ];
            ops.extend_from_slice(proxy_token.as_slice());
            ops.extend_from_slice(&[0x5a, 0xf1, 0x50, 0x00]); // GAS; CALL; POP; STOP
            ops
        };

        let proxy_tok_bc = build_bytecode(proxy_token_code).unwrap();
        let proxy_exec_bc = build_bytecode(proxy_exec_code).unwrap();
        let proxy_tok_h = proxy_tok_bc.hash_slow();
        let proxy_exec_h = proxy_exec_bc.hash_slow();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(100_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    proxy_token,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: proxy_tok_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    proxy_exec,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: proxy_exec_h,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![((proxy_token, U256::from(7u64)), pre_bal)],
            vec![(proxy_tok_h, proxy_tok_bc), (proxy_exec_h, proxy_exec_bc)],
            &[(tip_num, tip_hash)],
        );

        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let target_env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_500_400,
            gas_limit: 60_000_000,
            base_fee_per_gas: base_fee,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let tbl_code = table_lookup_r3a_contract_bytecode();
        let curve_code = min_size_or_fixed_fee_r3a_contract_bytecode();
        let tmpl = make_curve_template();

        let mk_tbl = |id: &str, vals: [U256; 6]| WireMdbxR3aCycleInput {
            id: Some(id.into()),
            profit_token: weth,
            executor: weth,
            owner,
            pre_balance_slot: Some(U256::ZERO),
            gas_limit: 400_000,
            gas_price: Some(base_fee),
            value: U256::ZERO,
            max_amount_in: None,
            conflict_resources: Vec::new(),
            run_full_coarse_grid: None,
            state_overrides: vec![WireMdbxAccountOverride {
                address: weth,
                balance: None,
                nonce: None,
                inline_code: Some(tbl_code.clone()),
                code_bundle_id: None,
                state_clear: false,
                state_diff: vec![
                    (U256::ZERO, pre_bal),
                    (U256::from(10u64), vals[0]),
                    (U256::from(20u64), vals[1]),
                    (U256::from(30u64), vals[2]),
                    (U256::from(40u64), vals[3]),
                    (U256::from(50u64), vals[4]),
                    (U256::from(60u64), vals[5]),
                ],
            }],
            body: WireMdbxR3aCycleBody::InlineTemplate {
                patch_offsets16: vec![20],
                patch_offsets32: vec![],
                min_return_offsets32: vec![],
                template_calldata: tmpl.clone(),
                amounts: [10u64, 20, 30, 40, 50, 60]
                    .into_iter()
                    .map(U256::from)
                    .collect(),
            },
        };
        let mk_curve = |id: &str, a: u128, b: u128, amounts: &[u128]| WireMdbxR3aCycleInput {
            id: Some(id.into()),
            profit_token: weth,
            executor: weth,
            owner,
            pre_balance_slot: Some(U256::ZERO),
            gas_limit: 400_000,
            gas_price: Some(base_fee),
            value: U256::ZERO,
            max_amount_in: None,
            conflict_resources: Vec::new(),
            run_full_coarse_grid: None,
            state_overrides: vec![WireMdbxAccountOverride {
                address: weth,
                balance: None,
                nonce: None,
                inline_code: Some(curve_code.clone()),
                code_bundle_id: None,
                state_clear: false,
                state_diff: vec![
                    (U256::ZERO, pre_bal),
                    (U256::from(1u64), U256::ZERO),
                    (U256::from(2u64), U256::from(a)),
                    (U256::from(3u64), U256::from(b)),
                    (U256::from(4u64), U256::ZERO),
                    (U256::from(5u64), U256::from(1u64)),
                    (U256::from(6u64), U256::ZERO),
                ],
            }],
            body: WireMdbxR3aCycleBody::InlineTemplate {
                patch_offsets16: vec![20],
                patch_offsets32: vec![],
                min_return_offsets32: vec![],
                template_calldata: tmpl.clone(),
                amounts: amounts.iter().copied().map(U256::from).collect(),
            },
        };
        let proxy_cycle = WireMdbxR3aCycleInput {
            id: Some("proxy-balanceof-fallback".into()),
            profit_token: proxy_token,
            executor: proxy_exec,
            owner,
            pre_balance_slot: None, // Forces read_profit_token_balance_generic (`balanceOf` fallback)!
            gas_limit: 400_000,
            gas_price: Some(base_fee),
            value: U256::ZERO,
            max_amount_in: None,
            conflict_resources: Vec::new(),
            run_full_coarse_grid: None,
            state_overrides: vec![],
            body: WireMdbxR3aCycleBody::InlineTemplate {
                patch_offsets16: vec![20],
                patch_offsets32: vec![],
                min_return_offsets32: vec![],
                template_calldata: tmpl.clone(),
                amounts: [100u64, 200, 300, 400, 500, 600]
                    .into_iter()
                    .map(U256::from)
                    .collect(),
            },
        };

        let assert_parity = |req: &WireMdbxR3aReq| {
            let two_stage = req.two_stage.as_ref().unwrap();
            let new_resp = core.execute_r3a_sizing_two_stage(req, two_stage, None).unwrap();
            let legacy_resp = core
                .execute_r3a_sizing_two_stage_legacy(req, two_stage)
                .unwrap();

            assert_eq!(new_resp.ok, legacy_resp.ok);
            assert_eq!(new_resp.cycles.len(), legacy_resp.cycles.len());
            for (nc, lc) in new_resp.cycles.iter().zip(legacy_resp.cycles.iter()) {
                assert_eq!(nc.id, lc.id);
                assert_eq!(nc.ok, lc.ok, "cycle {:?} ok mismatch", nc.id);
                assert_eq!(nc.two_stage, lc.two_stage, "cycle {:?} two_stage summary mismatch", nc.id);
                assert_eq!(nc.trials.len(), lc.trials.len(), "cycle {:?} trial count mismatch", nc.id);
                for (nt, lt) in nc.trials.iter().zip(lc.trials.iter()) {
                    assert_eq!(nt.amount, lt.amount, "cycle {:?} amount mismatch", nc.id);
                    assert_eq!(nt.ok, lt.ok, "cycle {:?} trial ok mismatch", nc.id);
                    assert_eq!(nt.not_run, lt.not_run, "cycle {:?} trial not_run mismatch", nc.id);
                    assert_eq!(nt.exec, lt.exec, "cycle {:?} trial exec mismatch", nc.id);
                }
            }
            new_resp
        };

        // 6-cycle full batch parity (dead, interior recovery, decoy, overtake, early-break, proxy balanceOf!)
        let full_req = WireMdbxR3aReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env: target_env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: vec![],
            state_overrides: vec![],
            cycles: vec![
                mk_tbl("dead-rev", [U256::ZERO; 6]),
                mk_tbl(
                    "p0-05-interior",
                    [
                        U256::ZERO,
                        U256::from(150 * ueth),
                        U256::from(80 * ueth),
                        U256::from(1u64),
                        neg_bit | U256::from(20 * ueth),
                        U256::ZERO,
                    ],
                ),
                // Decoy: peaks near coarse point 2000 -> ~2.0e14
                mk_curve(
                    "decoy",
                    200_000_000_000,
                    50_000_000,
                    &[500, 1_000, 2_000, 3_500, 4_500, 6_000],
                ),
                // Sharp interior peak between coarse 1_000 and 5_000 (true peak at x=3_000 -> 4.5e14!)
                mk_curve(
                    "overtaker",
                    300_000_000_000,
                    50_000_000,
                    &[200, 1_000, 5_000, 7_000, 9_000, 11_000],
                ),
                // Early-break monotonic pool
                mk_curve(
                    "eb-mono",
                    400_000_000_000,
                    400_000_000,
                    &[100, 400, 1_200, 3_000, 6_000, 12_000],
                ),
                proxy_cycle,
            ],
            max_threads: Some(4),
            deadline_ms_from_now: Some(5_000),
            two_stage: Some(WireMdbxR3aTwoStageConfig {
                enabled: true,
                weth_address: weth,
                min_net_profit_wei: Some(U256::ZERO),
                fine_top_k: Some(3),
                fine_count: Some(4),
            }),
        };
        let full_resp = assert_parity(&full_req);
        // Verify proxy balanceOf cycle produced exact profit via balanceOf staticcall fallback
        // (linear profit curve causes Step B-3 fine search to extrapolate beyond coarse 600 -> 1400,
        //  matching execute_r3a_sizing_two_stage_legacy bit-for-bit!).
        let proxy_res = &full_resp.cycles[5];
        assert!(proxy_res.ok);
        let proxy_best = proxy_res
            .two_stage
            .as_ref()
            .unwrap()
            .best
            .as_ref()
            .unwrap();
        assert!(proxy_best.best_gross_abs >= U256::from(600 * ueth));
        assert_eq!(proxy_best.best_gross_abs, proxy_best.best_amount * U256::from(ueth));

        // 1-cycle (P0-06 full coarse grid) and 2-cycle batches parity vs legacy!
        let single_req = WireMdbxR3aReq {
            cycles: vec![full_req.cycles[1].clone()],
            ..full_req.clone()
        };
        assert_parity(&single_req);
        let pair_req = WireMdbxR3aReq {
            cycles: vec![full_req.cycles[2].clone(), full_req.cycles[3].clone()],
            ..full_req
        };
        assert_parity(&pair_req);
    }

    #[test]
    fn p0_04_default_binary_wire_touched_accounts_revert_reuse_and_invalidation() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_710_100u64;
        let tip_hash = B256::repeat_byte(0xb4);
        let caller = Address::repeat_byte(0x11);
        let pool_addr = Address::repeat_byte(0x44);
        let callee_addr = Address::repeat_byte(0x55);
        let nosload_addr = Address::repeat_byte(0x66);
        let oog_addr = Address::repeat_byte(0x77);
        let fee_a = Address::repeat_byte(0xfe);
        let fee_b = Address::repeat_byte(0xfd);

        // Callee returns 1 (loaded via basic_ref + code_by_hash_ref)
        let callee_code = vec![0x60, 0x01, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3];

        // Pool STATICCALLs callee, reads SLOAD(0): if == 0 REVERT(0,0), else RETURN(0,32)
        let mut pool_code: Vec<u8> = vec![
            0x60, 0x20, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00, 0x73,
        ];
        pool_code.extend_from_slice(callee_addr.as_slice());
        pool_code.extend_from_slice(&[
            0x5a, 0xfa, 0x50, // GAS; STATICCALL; POP
            0x60, 0x00, 0x54, // SLOAD(0)
            0x61, 0x00, 0x00, 0x57, // PUSH2 ok_pc; JUMPI
        ]);
        let j_ok = pool_code.len() - 3;
        pool_code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0xfd]); // REVERT
        let ok_pc = pool_code.len() as u16;
        pool_code[j_ok] = (ok_pc >> 8) as u8;
        pool_code[j_ok + 1] = (ok_pc & 0xff) as u8;
        pool_code.extend_from_slice(&[0x5b, 0x60, 0x20, 0x60, 0x00, 0xf3]); // JUMPDEST; RETURN

        let nosload_code = vec![0x60, 0x00, 0x60, 0x00, 0xfd]; // immediate revert, 0 SLOADs
        let oog_code = vec![0x60, 0x00, 0x54, 0x50, 0x5b, 0x60, 0x00, 0x54, 0x50, 0x60, 0x04, 0x56];

        let callee_bc = build_bytecode(callee_code).unwrap();
        let pool_bc = build_bytecode(pool_code).unwrap();
        let nosload_bc = build_bytecode(nosload_code).unwrap();
        let oog_bc = build_bytecode(oog_code).unwrap();
        let callee_h = callee_bc.hash_slow();
        let pool_h = pool_bc.hash_slow();
        let nosload_h = nosload_bc.hash_slow();
        let oog_h = oog_bc.hash_slow();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    caller,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: pool_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    callee_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: callee_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    nosload_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: nosload_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    oog_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: oog_h,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![
                ((pool_addr, U256::ZERO), U256::ZERO),
                ((oog_addr, U256::ZERO), U256::from(1u64)),
            ],
            vec![
                (callee_h, callee_bc),
                (pool_h, pool_bc),
                (nosload_h, nosload_bc),
                (oog_h, oog_bc),
            ],
            &[(tip_num, tip_hash)],
        );

        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_600_000,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: fee_a,
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let make_bin_req = |touched_accounts_aware: bool, shared_overrides: Vec<WireMdbxAccountOverride>| {
            WireMdbxDirtyEdgeReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: vec![],
                shared_state_overrides: shared_overrides,
                default_recorder_code_bundle_id: None,
                harness_addresses: vec![caller],
                edges: vec![
                    WireMdbxDirtyEdgeInput {
                        id: Some("bin-det-revert".into()),
                        from: caller,
                        to: pool_addr,
                        data: Bytes::new(),
                        value: U256::ZERO,
                        gas_limit: 200_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                    WireMdbxDirtyEdgeInput {
                        id: Some("bin-nosload-revert".into()),
                        from: caller,
                        to: nosload_addr,
                        data: Bytes::new(),
                        value: U256::ZERO,
                        gas_limit: 200_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                    WireMdbxDirtyEdgeInput {
                        id: Some("bin-halt-oog".into()),
                        from: caller,
                        to: oog_addr,
                        data: Bytes::new(),
                        value: U256::ZERO,
                        gas_limit: 50_000,
                        gas_price: Some(1_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: vec![],
                    },
                ],
                max_threads: Some(4),
                deadline_ms_from_now: Some(5_000),
                skip_witness: false,
                touched_accounts_aware,
            }
        };

        // 1. Default binary entry point (`price_dirty_edges_parallel_bin`) with touched_accounts_aware=true
        let aware_bytes = core
            .price_dirty_edges_parallel_core(
                &make_bin_req(true, vec![]),
            )
            .unwrap();
        let aware = aware_bytes;
        assert!(aware.ok);
        assert_eq!(aware.results.len(), 3);

        // Edge 0: deterministic Revert -> eligible with witnessed_slots + touched_accounts!
        let r0 = &aware.results[0];
        assert!(r0.ok && !r0.status_ok);
        assert_eq!(r0.error.as_deref(), Some("revert"));
        assert!(r0.revert_witness_eligible);
        assert!(!r0.unwitnessed_account_read);
        assert_eq!(r0.witnessed_slots, vec![(pool_addr, B256::ZERO)]);
        assert!(r0.touched_accounts.contains(&pool_addr));
        assert!(r0.touched_accounts.contains(&callee_addr));
        assert!(!r0.touched_accounts.contains(&caller), "harness caller excluded");

        // Build cache entry directly from decoded binary wire outcome & verify Frame 2 reuse + invalidations!
        let env_key_a = ProbeWitnessEnvKey {
            parent_block_hash: tip_hash,
            target_block: env.number,
            timestamp: env.timestamp,
            base_fee: env.base_fee_per_gas,
            fee_recipient: fee_a,
        };
        let env_key_b = ProbeWitnessEnvKey {
            fee_recipient: fee_b,
            ..env_key_a.clone()
        };
        let empty_l0 = L0Overlay::default();
        let entry = ProbeWitnessEntry::from_wire_outcome(env_key_a.clone(), r0, &empty_l0)
            .expect("binary wire deterministic revert must produce cacheable witness");
        assert!(entry.matches(&env_key_a, &empty_l0), "frame 2 identical state must reuse");
        assert!(!entry.matches(&env_key_b, &empty_l0), "feeRecipient boundary must strictly isolate");

        // Non-storage overrides on ANY touched account MUST immediately invalidate!
        let mut l0_bal = L0Overlay::default();
        l0_bal.accounts.entry(pool_addr).or_default().balance = Some(U256::from(1u64));
        assert!(!entry.matches(&env_key_a, &l0_bal));

        let mut l0_nonce = L0Overlay::default();
        l0_nonce.accounts.entry(pool_addr).or_default().nonce = Some(77);
        assert!(!entry.matches(&env_key_a, &l0_nonce));

        let mut l0_code = L0Overlay::default();
        l0_code.accounts.entry(callee_addr).or_default().code =
            Some(build_bytecode(vec![0x60, 0x02, 0x00]).unwrap());
        assert!(!entry.matches(&env_key_a, &l0_code));

        let mut l0_clear = L0Overlay::default();
        l0_clear.accounts.entry(callee_addr).or_default().state_clear = true;
        assert!(!entry.matches(&env_key_a, &l0_clear));

        // Re-executing binary probe with a balance override on touched callee MUST fail closed on G4!
        let ov_bytes = core
            .price_dirty_edges_parallel_core(
                &make_bin_req(
                    true,
                    vec![WireMdbxAccountOverride {
                        address: callee_addr,
                        balance: Some(U256::from(999u64)),
                        nonce: None,
                        inline_code: None,
                        code_bundle_id: None,
                        state_clear: false,
                        state_diff: vec![],
                    }],
                ),
            )
            .unwrap();
        let ov_resp = ov_bytes;
        assert!(ov_resp.results[0].unwitnessed_account_read);
        assert!(!ov_resp.results[0].revert_witness_eligible);
        assert!(ov_resp.results[0].witnessed_slots.is_empty());
        assert!(ov_resp.results[0].touched_accounts.is_empty());

        // Edge 1 (zero SLOAD revert) and Edge 2 (Halt OOG) MUST NEVER cache over binary wire!
        for idx in [1usize, 2usize] {
            let rx = &aware.results[idx];
            assert!(!rx.revert_witness_eligible);
            assert!(rx.unwitnessed_account_read);
            assert!(rx.witnessed_slots.is_empty());
            assert!(rx.touched_accounts.is_empty());
            assert!(ProbeWitnessEntry::from_wire_outcome(env_key_a.clone(), rx, &empty_l0).is_none());
        }

        // 2. Legacy binary caller (`touched_accounts_aware = false`) MUST still fail closed on Revert!
        let legacy_bytes = core
            .price_dirty_edges_parallel_core(
                &make_bin_req(false, vec![]),
            )
            .unwrap();
        let legacy = legacy_bytes;
        assert!(!legacy.results[0].revert_witness_eligible);
        assert!(legacy.results[0].unwitnessed_account_read);
        assert!(legacy.results[0].witnessed_slots.is_empty());
        assert!(legacy.results[0].touched_accounts.is_empty());
    }

    #[test]
    fn p0_05_unified_4_plus_2_pool_budget_and_large_live_r2_hot_routing() {
        let _hot_test_lock = HOT_IN_FLIGHT_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_710_200u64;
        let tip_hash = B256::repeat_byte(0xb5);
        let caller = Address::repeat_byte(0x11);
        let pool_addr = Address::repeat_byte(0x44);

        // Simple contract: SLOAD(0) -> RETURN(32)
        let pool_code = vec![0x60, 0x00, 0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3];
        let pool_bc = build_bytecode(pool_code).unwrap();
        let pool_h = pool_bc.hash_slow();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    caller,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: pool_h,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![((pool_addr, U256::ZERO), U256::from(42u64))],
            vec![(pool_h, pool_bc)],
            &[(tip_num, tip_hash)],
        );

        let core = RevmCoreInner::new(state_db, 8).unwrap();
        assert_eq!(core.hot_threads, 8usize.clamp(1, hot_pool_threads()));
        assert_eq!(core.bulk_threads, 8usize.clamp(1, bulk_pool_threads()));
        assert_eq!(shared_hot_pool().current_num_threads(), hot_pool_threads());
        assert_eq!(shared_bulk_pool().current_num_threads(), bulk_pool_threads());

        // Verify Closure and MDBX use the exact same unified `mev-hot-*` pool (never `mdbx-hot-*`)
        let closure_hot_thread = shared_hot_pool().install(|| {
            std::thread::current().name().unwrap_or("").to_string()
        });
        assert!(
            closure_hot_thread.starts_with("mev-hot-"),
            "shared_hot_pool must use mev-hot-* threads, got {closure_hot_thread}"
        );
        let shared_bulk_thread = shared_bulk_pool().install(|| {
            std::thread::current().name().unwrap_or("").to_string()
        });
        assert!(
            shared_bulk_thread.starts_with("mev-bulk-"),
            "shared_bulk_pool must use mev-bulk-* threads, got {shared_bulk_thread}"
        );

        // 1. Live `!skip_witness` batch with 80 edges (> old 64 threshold!) MUST route to
        //    `shared_hot_pool()` (`mev-hot-*`, 4 threads) with `HOT_IN_FLIGHT >= 1`!
        let edges_80: Vec<WireMdbxDirtyEdgeInput> = (0..80)
            .map(|i| WireMdbxDirtyEdgeInput {
                id: Some(format!("live-e-{i}")),
                from: caller,
                to: pool_addr,
                data: Bytes::new(),
                value: U256::ZERO,
                gas_limit: 100_000,
                gas_price: Some(1_000_000_000),
                recorder: None,
                recorder_code_bundle_id: None,
                extra_overrides: vec![],
            })
            .collect();
        let env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_600_100,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::repeat_byte(0xfe),
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let live_req = WireMdbxDirtyEdgeReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env: env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: vec![],
            shared_state_overrides: vec![],
            default_recorder_code_bundle_id: None,
            harness_addresses: vec![caller],
            edges: edges_80.clone(),
            max_threads: Some(4),
            deadline_ms_from_now: Some(5_000),
            skip_witness: false,
            touched_accounts_aware: true,
        };
        let live_resp = core.price_dirty_edges_parallel_core(&live_req).unwrap();
        assert!(live_resp.ok);
        assert_eq!(live_resp.results.len(), 80);
        assert_eq!(
            live_resp.threads_used as usize, HOT_POOL_THREADS,
            "live !skip_witness batch >64 edges must use hot pool (4 threads), not bulk (2)"
        );
        let live_worker = LAST_DIRTY_EDGE_WORKER_THREAD
            .get()
            .unwrap()
            .lock()
            .unwrap()
            .clone();
        assert!(
            live_worker.starts_with("mev-hot-"),
            "live 80-edge batch must execute on unified mev-hot-* pool (never mdbx-hot-* or mev-bulk-*), got {live_worker}"
        );
        assert!(
            LAST_DIRTY_EDGE_HOT_IN_FLIGHT.load(Ordering::Acquire) >= 1,
            "live 80-edge batch must hold HotInFlightGuard"
        );

        // 2. Background `skip_witness: true` batch MUST route to unified `shared_bulk_pool()` (`mev-bulk-*`, clamped to dynamic `bulk_pool_threads()`)!
        let bulk_req = WireMdbxDirtyEdgeReq {
            skip_witness: true,
            max_threads: Some(6),
            ..live_req
        };
        let bulk_resp = core.price_dirty_edges_parallel_core(&bulk_req).unwrap();
        assert!(bulk_resp.ok);
        assert_eq!(bulk_resp.results.len(), 80);
        assert_eq!(
            bulk_resp.threads_used as usize,
            6usize.clamp(1, core.bulk_threads),
            "skip_witness bulk batch must clamp to dynamic bulk_pool_threads()"
        );
        let bulk_worker = LAST_BULK_DIRTY_EDGE_WORKER_THREAD
            .get()
            .unwrap()
            .lock()
            .unwrap()
            .clone();
        assert!(
            bulk_worker.starts_with("mev-bulk-"),
            "skip_witness bulk batch must execute on unified mev-bulk-* pool (never mdbx-bulk-*), got {bulk_worker}"
        );

        // 3. Condvar-backed `pause_bulk_if_hot_in_flight` wakes promptly when HotInFlightGuard drops!
        let hot_guard = HotInFlightGuard::enter();
        let bulk_started = Instant::now();
        let wake_handle = std::thread::spawn(|| {
            let t0 = Instant::now();
            pause_bulk_if_hot_in_flight(None);
            t0.elapsed()
        });
        std::thread::sleep(Duration::from_millis(1));
        drop(hot_guard);
        let parked_for = wake_handle.join().unwrap();
        assert!(
            parked_for < Duration::from_millis(50) && bulk_started.elapsed() < Duration::from_millis(100),
            "bulk worker must wake promptly after HotInFlightGuard drops (parked {parked_for:?})"
        );
    }

    #[test]
    fn p0_05_single_worker_hot_tasks_and_closure_stay_inside_shared_hot_pool() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_710_300u64;
        let tip_hash = B256::repeat_byte(0xb6);
        let caller = Address::repeat_byte(0x11);
        let exec_addr = Address::repeat_byte(0x22);
        let pool_addr = Address::repeat_byte(0x44);
        let token_addr = Address::repeat_byte(0xc0);

        // Simple pool: SLOAD(0) -> RETURN(32)
        let pool_code = vec![0x60, 0x00, 0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3];
        let pool_bc = build_bytecode(pool_code).unwrap();
        let pool_h = pool_bc.hash_slow();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    caller,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    exec_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: pool_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: pool_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    token_addr,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![
                ((pool_addr, U256::ZERO), U256::from(42u64)),
                ((token_addr, U256::ZERO), U256::from(1_000_000u64)),
            ],
            vec![(pool_h, pool_bc)],
            &[(tip_num, tip_hash)],
        );

        let core = Arc::new(RevmCoreInner::new(state_db, 4).unwrap());
        let env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_600_200,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::repeat_byte(0xfe),
            prevrandao: None,
            excess_blob_gas: 0,
        };

        // Run a concurrent 4-thread task on `shared_hot_pool()` while an external caller thread
        // (simulating N-API libuv worker thread "napi-async-caller") dispatches:
        //   (1) 1-edge DirtyEdge probe (`edges.len() == 1`, `workers == 1`)
        //   (2) 1-cycle R3a two-stage call (`cycles.len() == 1`, `workers == 1`)
        //   (3) 1-call R1 victim simulation
        // Every single compute closure MUST execute on `mev-hot-*` (NEVER "napi-async-caller")!
        let hold_done = Arc::new(AtomicBool::new(false));
        let hold_done_bg = Arc::clone(&hold_done);
        let bg_closure = std::thread::spawn(move || {
            shared_hot_pool().install(|| {
                rayon::scope(|s| {
                    for _ in 0..HOT_POOL_THREADS {
                        let flag = Arc::clone(&hold_done_bg);
                        s.spawn(move |_| {
                            let name = std::thread::current().name().unwrap_or("").to_string();
                            assert!(name.starts_with("mev-hot-"), "expected mev-hot-*, got {name}");
                            while !flag.load(Ordering::Acquire) {
                                std::thread::sleep(Duration::from_millis(1));
                            }
                        });
                    }
                });
            });
        });

        let core_for_caller = Arc::clone(&core);
        let hold_done_release = Arc::clone(&hold_done);
        let caller_handle = std::thread::Builder::new()
            .name("napi-async-caller".to_string())
            .spawn(move || {
                // Release the 4-thread holder shortly after launching so our 1-worker tasks must
                // actually queue onto `shared_hot_pool()` instead of escaping to `napi-async-caller`!
                let flag = Arc::clone(&hold_done_release);
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(5));
                    flag.store(true, Ordering::Release);
                });

                // (1) 1-edge live DirtyEdge probe (`workers == 1`)
                let de_resp = core_for_caller
                    .price_dirty_edges_parallel_core(&WireMdbxDirtyEdgeReq {
                        chain_id: 1,
                        parent_hash: tip_hash,
                        target_env: env.clone(),
                        blob_base_fee: None,
                        required_code_bundle_ids: vec![],
                        shared_state_overrides: vec![],
                        default_recorder_code_bundle_id: None,
                        harness_addresses: vec![caller],
                        edges: vec![WireMdbxDirtyEdgeInput {
                            id: Some("single-edge".into()),
                            from: caller,
                            to: pool_addr,
                            data: Bytes::new(),
                            value: U256::ZERO,
                            gas_limit: 100_000,
                            gas_price: Some(1_000_000_000),
                            recorder: None,
                            recorder_code_bundle_id: None,
                            extra_overrides: vec![],
                        }],
                        max_threads: Some(1),
                        deadline_ms_from_now: Some(5_000),
                        skip_witness: false,
                        touched_accounts_aware: true,
                    })
                    .unwrap();
                assert!(de_resp.ok && de_resp.results[0].status_ok);
                let de_thread = LAST_DIRTY_EDGE_WORKER_THREAD
                    .get()
                    .unwrap()
                    .lock()
                    .unwrap()
                    .clone();
                assert!(
                    de_thread.starts_with("mev-hot-"),
                    "1-edge hot dirty-edge probe must run on mev-hot-* (NOT caller thread), got {de_thread}"
                );

                // (2) 1-cycle R3a two-stage call (`workers == 1`)
                let r3a_resp = core_for_caller
                    .execute_r3a_sizing_core(&WireMdbxR3aReq {
                        chain_id: 1,
                        parent_hash: tip_hash,
                        target_env: env.clone(),
                        blob_base_fee: None,
                        required_code_bundle_ids: vec![],
                        state_overrides: vec![],
                        cycles: vec![WireMdbxR3aCycleInput {
                            id: Some("single-cycle".into()),
                            profit_token: token_addr,
                            executor: exec_addr,
                            owner: caller,
                            pre_balance_slot: Some(U256::ZERO),
                            gas_limit: 100_000,
                            gas_price: Some(1_000_000_000),
                            value: U256::ZERO,
                            max_amount_in: None,
                            conflict_resources: Vec::new(),
                            run_full_coarse_grid: None,
                            state_overrides: vec![],
                            body: WireMdbxR3aCycleBody::InlineTemplate {
                                template_calldata: vec![0u8; 36],
                                patch_offsets16: vec![4],
                                patch_offsets32: vec![],
                                min_return_offsets32: vec![],
                                amounts: vec![U256::from(100u64)],
                            },
                        }],
                        max_threads: Some(1),
                        deadline_ms_from_now: Some(5_000),
                        two_stage: Some(WireMdbxR3aTwoStageConfig {
                            enabled: true,
                            weth_address: token_addr,
                            min_net_profit_wei: Some(U256::ZERO),
                            fine_top_k: Some(1),
                            fine_count: Some(2),
                        }),
                    })
                    .unwrap();
                assert!(r3a_resp.ok && r3a_resp.cycles.len() == 1);
                let r3a_thread = LAST_R3A_WORKER_THREAD
                    .get()
                    .unwrap()
                    .lock()
                    .unwrap()
                    .clone();
                assert!(
                    r3a_thread.starts_with("mev-hot-"),
                    "1-cycle R3a sizing must run on mev-hot-* (NOT caller thread), got {r3a_thread}"
                );

                // (3) 1-call R1 victim simulation
                let r1_resp = core_for_caller
                    .simulate_victim_r1(&R1SimulateRequest {
                        chain_id: 1,
                        parent_hash: format!("{tip_hash:#x}"),
                        target_env: TargetBlockEnvInput {
                            number: env.number,
                            timestamp: env.timestamp,
                            gas_limit: env.gas_limit,
                            base_fee_per_gas: env.base_fee_per_gas,
                            fee_recipient: format!("{:#x}", env.fee_recipient),
                            prevrandao: None,
                            excess_blob_gas: 0,
                            blob_base_fee: None,
                        },
                        validation: false,
                        required_code_bundle_ids: vec![],
                        state_overrides: vec![],
                        calls: vec![SimCallInput {
                            from: format!("{caller:#x}"),
                            to: Some(format!("{pool_addr:#x}")),
                            data: "0x".to_string(),
                            value: None,
                            gas: None,
                            gas_limit: Some(100_000),
                            gas_price: Some("0x3b9aca00".to_string()),
                            max_fee_per_gas: None,
                            max_priority_fee_per_gas: None,
                            max_fee_per_blob_gas: None,
                            nonce: None,
                            tx_type: None,
                            access_list: vec![],
                            blob_versioned_hashes: vec![],
                            authorization_list: vec![],
                        }],
                        fetch_sender_nonce_for: None,
                        emit_state_diff: false,
                    })
                    .unwrap();
                assert!(r1_resp.ok);
                let r1_thread = LAST_R1_WORKER_THREAD
                    .get()
                    .unwrap()
                    .lock()
                    .unwrap()
                    .clone();
                assert!(
                    r1_thread.starts_with("mev-hot-"),
                    "R1 victim simulation must run on mev-hot-* (NOT caller thread), got {r1_thread}"
                );
            })
            .unwrap();

        caller_handle.join().unwrap();
        bg_closure.join().unwrap();
    }

    #[test]
    fn arch07_r2_reward_beneficiary_isolated_from_tracking_db() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_720_000u64;
        let tip_hash = B256::repeat_byte(0xc1);
        let caller = Address::repeat_byte(0x11);
        let plain_pool = Address::repeat_byte(0x44);
        let coinbase_pool = Address::repeat_byte(0x55);
        let fee_recipient = Address::repeat_byte(0xfe);

        // Plain pool: SLOAD(0) -> RETURN(32). Never touches COINBASE/fee_recipient.
        let plain_code = vec![0x60, 0x00, 0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3];
        // Coinbase-reading pool: COINBASE; BALANCE; POP; SLOAD(0) -> RETURN(32).
        let coinbase_code = vec![
            0x41, 0x31, 0x50, 0x60, 0x00, 0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3,
        ];
        let plain_bc = build_bytecode(plain_code).unwrap();
        let coinbase_bc = build_bytecode(coinbase_code).unwrap();
        let plain_h = plain_bc.hash_slow();
        let coinbase_h = coinbase_bc.hash_slow();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    caller,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    plain_pool,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: plain_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    coinbase_pool,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: coinbase_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    fee_recipient,
                    Some(AccountInfo {
                        balance: U256::from(1_000u64),
                        nonce: 0,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![
                ((plain_pool, U256::ZERO), U256::from(777u64)),
                ((coinbase_pool, U256::ZERO), U256::from(888u64)),
            ],
            vec![(plain_h, plain_bc), (coinbase_h, coinbase_bc)],
            &[(tip_num, tip_hash)],
        );

        let core = RevmCoreInner::new(state_db, 2).unwrap();
        let env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_600_000,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient,
            prevrandao: None,
            excess_blob_gas: 0,
        };
        let make_req = |shared_overrides: Vec<WireMdbxAccountOverride>| WireMdbxDirtyEdgeReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env: env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: vec![],
            shared_state_overrides: shared_overrides,
            default_recorder_code_bundle_id: None,
            harness_addresses: vec![caller],
            edges: vec![
                WireMdbxDirtyEdgeInput {
                    id: Some("plain-pool".into()),
                    from: caller,
                    to: plain_pool,
                    data: Bytes::new(),
                    value: U256::ZERO,
                    gas_limit: 200_000,
                    // Non-zero priority fee so standard REVM reward_beneficiary would credit coinbase!
                    gas_price: Some(3_000_000_000),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                },
                WireMdbxDirtyEdgeInput {
                    id: Some("coinbase-pool".into()),
                    from: caller,
                    to: coinbase_pool,
                    data: Bytes::new(),
                    value: U256::ZERO,
                    gas_limit: 200_000,
                    gas_price: Some(3_000_000_000),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides: vec![],
                },
            ],
            max_threads: Some(2),
            deadline_ms_from_now: Some(5_000),
            skip_witness: false,
            touched_accounts_aware: true,
        };

        // 1. Without fee_recipient override: plain_pool must NOT touch fee_recipient, while
        //    coinbase_pool (which executed `COINBASE; BALANCE`) MUST record fee_recipient!
        let resp1 = core
                .price_dirty_edges_parallel_core(
                    &make_req(vec![]),
                )
                .unwrap();
        assert!(resp1.ok && resp1.results.len() == 2);
        let r_plain = &resp1.results[0];
        let r_cb = &resp1.results[1];
        assert!(r_plain.ok && r_plain.status_ok && !r_plain.unwitnessed_account_read);
        assert!(r_plain.touched_accounts.contains(&plain_pool));
        assert!(
            !r_plain.touched_accounts.contains(&fee_recipient),
            "ARCH-07: probe without COINBASE/BALANCE must NOT pollute touched_accounts with fee_recipient: {:?}",
            r_plain.touched_accounts
        );
        assert!(r_cb.ok && r_cb.status_ok && !r_cb.unwitnessed_account_read);
        assert!(r_cb.touched_accounts.contains(&coinbase_pool));
        assert!(
            r_cb.touched_accounts.contains(&fee_recipient),
            "ARCH-07: probe executing COINBASE; BALANCE MUST record fee_recipient in touched_accounts: {:?}",
            r_cb.touched_accounts
        );

        // 2. With a Builder pre-tx balance override on fee_recipient:
        //    plain_pool stays 100% cacheable (no witness cache busting!), while coinbase_pool
        //    fails closed because it genuinely read the overridden fee_recipient!
        let resp2 = core
                .price_dirty_edges_parallel_core(
                    &make_req(vec![WireMdbxAccountOverride {
                        address: fee_recipient,
                        balance: Some(U256::from(999_999_999u64)),
                        nonce: None,
                        inline_code: None,
                        code_bundle_id: None,
                        state_clear: false,
                        state_diff: vec![],
                    }]),
                )
                .unwrap();
        assert!(resp2.ok && resp2.results.len() == 2);
        assert!(
            !resp2.results[0].unwitnessed_account_read
                && !resp2.results[0].witnessed_slots.is_empty()
                && !resp2.results[0].touched_accounts.contains(&fee_recipient),
            "ARCH-07: Builder coinbase balance override must NOT bust witness on plain pool probe"
        );
        assert!(
            resp2.results[1].unwitnessed_account_read
                && resp2.results[1].witnessed_slots.is_empty(),
            "ARCH-07: coinbase-reading probe MUST fail closed when fee_recipient has a balance override"
        );
    }

    #[test]
    fn arch07_bulk_pool_true_yield_across_long_hot_frame_and_drops_mdbx_tx() {
        let _hot_test_lock = HOT_IN_FLIGHT_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // 1. `pause_bulk_if_hot_in_flight` MUST truly yield across a >20ms hot frame (> 4x 5ms slice)
        //    rather than waking early after one 5ms timeout!
        let hot_guard = HotInFlightGuard::enter();
        let woke = Arc::new(AtomicBool::new(false));
        let woke_clone = Arc::clone(&woke);
        let waiter = std::thread::spawn(move || {
            let t0 = Instant::now();
            pause_bulk_if_hot_in_flight(None);
            woke_clone.store(true, Ordering::SeqCst);
            t0.elapsed()
        });
        std::thread::sleep(Duration::from_millis(22));
        assert!(
            !woke.load(Ordering::SeqCst),
            "ARCH-07: bulk worker must NOT resume while HOT_IN_FLIGHT > 0 even after >20ms"
        );
        let drop_time = Instant::now();
        drop(hot_guard);
        let parked_dur = waiter.join().unwrap();
        let wake_lag = drop_time.elapsed();
        assert!(
            parked_dur >= Duration::from_millis(20),
            "expected bulk worker to stay parked >= 20ms, got {parked_dur:?}"
        );
        assert!(
            wake_lag < Duration::from_millis(50),
            "expected prompt wakeup on HotInFlightGuard drop, lag={wake_lag:?}"
        );

        // 2. `run_bulk_parallel_with_init` MUST drop its MDBX RO txn (`init()` guard) BEFORE parking
        //    on HOT_IDLE_CV AND at the end of every small chunk (never held across sleep or whole batch!).
        struct FakeRoTxn {
            live: Arc<AtomicUsize>,
        }
        impl Drop for FakeRoTxn {
            fn drop(&mut self) {
                self.live.fetch_sub(1, Ordering::SeqCst);
            }
        }
        let live_txns = Arc::new(AtomicUsize::new(0));
        let opened_txns = Arc::new(AtomicUsize::new(0));
        let saw_zero_live_during_hot = Arc::new(AtomicBool::new(false));
        let hot_holder_handle: Arc<Mutex<Option<std::thread::JoinHandle<()>>>> =
            Arc::new(Mutex::new(None));

        let live_for_init = Arc::clone(&live_txns);
        let opened_for_init = Arc::clone(&opened_txns);
        let live_for_f = Arc::clone(&live_txns);
        let saw_zero_for_f = Arc::clone(&saw_zero_live_during_hot);
        let holder_for_f = Arc::clone(&hot_holder_handle);

        let out = run_bulk_parallel_with_init(
            shared_bulk_pool(),
            16,
            1,
            Some(Instant::now() + Duration::from_secs(2)),
            || {
                opened_for_init.fetch_add(1, Ordering::SeqCst);
                live_for_init.fetch_add(1, Ordering::SeqCst);
                FakeRoTxn {
                    live: Arc::clone(&live_for_init),
                }
            },
            |_tx, idx| {
                if idx == 1 {
                    // Enter hot frame right before idx == 2 forces a mid-chunk yield!
                    let g = HotInFlightGuard::enter();
                    let live_check = Arc::clone(&live_for_f);
                    let saw_zero = Arc::clone(&saw_zero_for_f);
                    let h = std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(12));
                        if live_check.load(Ordering::SeqCst) == 0 {
                            saw_zero.store(true, Ordering::SeqCst);
                        }
                        drop(g);
                    });
                    *holder_for_f.lock().unwrap() = Some(h);
                }
                idx * 2
            },
        );
        if let Some(h) = hot_holder_handle.lock().unwrap().take() {
            h.join().unwrap();
        }
        assert_eq!(out, (0..16).map(|i| i * 2).collect::<Vec<_>>());
        assert_eq!(
            live_txns.load(Ordering::SeqCst),
            0,
            "all MDBX RO txns must be dropped upon exit"
        );
        assert!(
            saw_zero_live_during_hot.load(Ordering::SeqCst),
            "ARCH-07: bulk worker MUST drop its MDBX RO txn BEFORE sleeping on HOT_IDLE_CV"
        );
        assert!(
            opened_txns.load(Ordering::SeqCst) >= 5,
            "ARCH-07: 16 bulk probes with chunk=4 + 1 mid-chunk yield must open >= 5 short-lived RO txns, got {}",
            opened_txns.load(Ordering::SeqCst)
        );
    }

    #[test]
    fn p0_b1_two_stage_r3a_whale_extrapolation_beyond_192_weth_and_min_return_patching() {
        let state_db = Arc::new(StateDb::new_memory_only(StateDbConfig::default()));
        let tip_num = 26_720_100u64;
        let tip_hash = B256::repeat_byte(0xc2);
        let owner = Address::repeat_byte(0x10);
        let weth = Address::repeat_byte(0xc0);
        let exec_mono = Address::repeat_byte(0x21);
        let exec_concave = Address::repeat_byte(0x22);
        let one_weth = 1_000_000_000_000_000_000u128;

        // Shared bytecode helper:
        // Calldata layout (68 bytes):
        //   [0..4]   selector
        //   [4..36]  word0 = amountIn (patched via patch_offsets16=[20])
        //   [36..68] word1 = minReturn (patched via min_return_offsets32=[36] = amountIn + 1)
        // Verifies word1 == word0 + 1 (reverts otherwise!), then writes `pre + profit(x)` to slot 0
        // of `profit_token` (using `self` as both executor & profit_token with pre_balance_slot=0).
        //
        // exec_mono: linear monotonic profit `x / 100` (1% return all the way up to 2048 WETH!).
        //   CALLDATALOAD(4) [x]
        //   DUP1 PUSH1 1 ADD CALLDATALOAD(36) EQ PUSH2 ok_pc JUMPI PUSH1 0 PUSH1 0 REVERT
        //   JUMPDEST [x] PUSH1 100 SWAP1 DIV  // x / 100
        //   PUSH1 0 SLOAD ADD PUSH1 0 SSTORE STOP
        let mut mono_code: Vec<u8> = vec![
            0x60, 0x04, 0x35, // x = calldataload(4)
            0x80, 0x60, 0x01, 0x01, // x, x + 1
            0x60, 0x24, 0x35, // x, x + 1, calldataload(36)
            0x14, // x, eq
            0x61, 0x00, 0x00, 0x57, // JUMPI ok
            0x60, 0x00, 0x60, 0x00, 0xfd, // REVERT
        ];
        let mono_ok_pc = mono_code.len() as u16;
        mono_code[12] = (mono_ok_pc >> 8) as u8;
        mono_code[13] = (mono_ok_pc & 0xff) as u8;
        mono_code.extend_from_slice(&[
            0x5b, // JUMPDEST [x]
            0x60, 0x64, 0x90, 0x04, // x / 100
            0x60, 0x00, 0x54, 0x01, // sload(0) + x / 100
            0x60, 0x00, 0x55, // sstore(0, ...)
            0x00, // STOP
        ]);

        // exec_concave: concave parabola peaking at 500 WETH!
        //   if x >= 1000 WETH -> profit = 0
        //   else profit = (1000 WETH - x) * x / (1000 WETH * 100)
        //   (at x=64 -> 0.599 WETH; x=192 -> 1.551 WETH; x=256 -> 1.905 WETH; x=500 -> 2.500 WETH; x=1024 -> 0!)
        let cap_1000 = U256::from(1_000u128 * one_weth).to_be_bytes::<32>();
        let denom_100k = U256::from(100_000u128 * one_weth).to_be_bytes::<32>();
        let mut concave_code: Vec<u8> = vec![
            0x60, 0x04, 0x35, // [x]
            0x80, // [x, x]
            0x7f, // PUSH32 1000 WETH
        ];
        concave_code.extend_from_slice(&cap_1000);
        concave_code.extend_from_slice(&[
            0x11, // [x, x < 1000 WETH ?]  (GT(1000 WETH, x) -> 1000 WETH > x)
            0x61, 0x00, 0x00, 0x57, // JUMPI pos_pc
            0x50, 0x00, // POP; STOP (profit = 0)
        ]);
        let j_pos_idx = concave_code.len() - 5;
        let pos_pc = concave_code.len() as u16;
        concave_code[j_pos_idx] = (pos_pc >> 8) as u8;
        concave_code[j_pos_idx + 1] = (pos_pc & 0xff) as u8;
        concave_code.extend_from_slice(&[
            0x5b, // JUMPDEST [x]
            0x80, // [x, x]
            0x7f, // PUSH32 1000 WETH
        ]);
        concave_code.extend_from_slice(&cap_1000);
        concave_code.extend_from_slice(&[
            0x03, // [x, 1000 WETH - x]
            0x02, // [(1000 WETH - x) * x]
            0x7f, // PUSH32 100_000 WETH
        ]);
        concave_code.extend_from_slice(&denom_100k);
        concave_code.extend_from_slice(&[
            0x90, 0x04, // profit = ((1000 WETH - x) * x) / (100_000 WETH)
            0x60, 0x00, 0x54, 0x01, // sload(0) + profit
            0x60, 0x00, 0x55, // sstore(0, ...)
            0x00, // STOP
        ]);

        let mono_bc = build_bytecode(mono_code).unwrap();
        let concave_bc = build_bytecode(concave_code).unwrap();
        let mono_h = mono_bc.hash_slow();
        let concave_h = concave_bc.hash_slow();

        state_db.seed_verified_block_state(
            tip_num,
            tip_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(100u128 * one_weth),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    exec_mono,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: mono_h,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    exec_concave,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: concave_h,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![
                ((exec_mono, U256::ZERO), U256::from(one_weth)),
                ((exec_concave, U256::ZERO), U256::from(one_weth)),
            ],
            vec![(mono_h, mono_bc), (concave_h, concave_bc)],
            &[(tip_num, tip_hash)],
        );

        let core = RevmCoreInner::new(state_db, 4).unwrap();
        let coarse_grid: Vec<U256> = [
            10_000_000_000_000_000u128,      // 0.01 WETH
            60_000_000_000_000_000u128,      // 0.06 WETH
            350_000_000_000_000_000u128,     // 0.35 WETH
            2_000_000_000_000_000_000u128,   // 2 WETH
            11_000_000_000_000_000_000u128,  // 11 WETH
            64_000_000_000_000_000_000u128,  // 64 WETH
        ]
        .into_iter()
        .map(U256::from)
        .collect();
        let cap_2048 = U256::from(2_048u128 * one_weth);

        let req = WireMdbxR3aReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env: WireTargetEnv {
                number: tip_num + 1,
                timestamp: 1_798_600_000,
                gas_limit: 30_000_000,
                base_fee_per_gas: 1_000_000_000,
                fee_recipient: Address::repeat_byte(0xfe),
                prevrandao: None,
                excess_blob_gas: 0,
            },
            blob_base_fee: None,
            required_code_bundle_ids: vec![],
            state_overrides: vec![],
            cycles: vec![
                // Cycle 0: Monotonic whale up to 2048 WETH + requires min_return_offsets32=[36] == amount + 1!
                WireMdbxR3aCycleInput {
                    id: Some("whale-mono-2048".into()),
                    profit_token: exec_mono,
                    executor: exec_mono,
                    owner,
                    pre_balance_slot: Some(U256::ZERO),
                    gas_limit: 400_000,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    max_amount_in: Some(cap_2048),
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    state_overrides: vec![],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![],
                        min_return_offsets32: vec![36],
                        template_calldata: vec![0u8; 68],
                        amounts: coarse_grid.clone(),
                    },
                },
                // Cycle 1: Concave whale peaking at 500 WETH (between 256 and 1024 WETH)!
                WireMdbxR3aCycleInput {
                    id: Some("whale-concave-500".into()),
                    profit_token: exec_concave,
                    executor: exec_concave,
                    owner,
                    pre_balance_slot: Some(U256::ZERO),
                    gas_limit: 400_000,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    max_amount_in: Some(cap_2048),
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    state_overrides: vec![],
                    body: WireMdbxR3aCycleBody::InlineTemplate {
                        patch_offsets16: vec![20],
                        patch_offsets32: vec![],
                        min_return_offsets32: vec![],
                        template_calldata: vec![0u8; 68],
                        amounts: coarse_grid,
                    },
                },
            ],
            max_threads: Some(4),
            deadline_ms_from_now: Some(5_000),
            two_stage: Some(WireMdbxR3aTwoStageConfig {
                enabled: true,
                weth_address: weth,
                min_net_profit_wei: Some(U256::ZERO),
                fine_top_k: Some(4),
                fine_count: Some(4),
            }),
        };

        // Round-trip through binary MSG 15 -> execute_r3a_sizing_bin -> MSG 16!
        let resp = core.execute_r3a_sizing_core(&req).unwrap();
        assert!(resp.ok && resp.cycles.len() == 2);

        // Cycle 0: Monotonic whale MUST extrapolate past 192 WETH (3x) all the way to 2048 WETH (32x)
        // AND every single trial succeeded (proving min_return_offsets32=[36] patched `amount + 1`)!
        let c0 = &resp.cycles[0];
        assert!(c0.ok);
        let b0 = c0
            .two_stage
            .as_ref()
            .and_then(|ts| ts.best.as_ref())
            .expect("whale-mono-2048 must find positive whale best");
        assert!(
            b0.best_amount > U256::from(192u128 * one_weth),
            "P0-B1: monotonic whale must extrapolate beyond 192 WETH, got {}",
            b0.best_amount
        );
        assert_eq!(
            b0.best_amount, cap_2048,
            "P0-B1: monotonic whale with cap=2048 WETH must reach 2048 WETH"
        );
        assert_eq!(b0.best_gross_abs, cap_2048 / U256::from(100u64));

        // Cycle 1: Concave whale peaking at 500 WETH MUST extrapolate beyond 192 WETH & 256 WETH
        // and parabolic-refine close to 500 WETH!
        let c1 = &resp.cycles[1];
        assert!(c1.ok);
        let b1 = c1
            .two_stage
            .as_ref()
            .and_then(|ts| ts.best.as_ref())
            .expect("whale-concave-500 must find positive whale best");
        assert!(
            b1.best_amount >= U256::from(400u128 * one_weth)
                && b1.best_amount <= U256::from(600u128 * one_weth),
            "P0-B1: concave whale peak at 500 WETH must refine into [400, 600] WETH, got {}",
            b1.best_amount
        );
        assert!(
            b1.best_gross_abs > U256::from(2_300_000_000_000_000_000u128),
            "expected > 2.3 WETH gross near 500 WETH peak, got {}",
            b1.best_gross_abs
        );
    }

    #[test]
    fn p0_conflict_aware_weth_fine_selection_and_hot_pool_threads() {
        let mk_cyc = |id: &str, res: &[&str]| WireMdbxR3aCycleInput {
            id: Some(id.to_string()),
            profit_token: Address::repeat_byte(0xc0),
            executor: Address::repeat_byte(0x20),
            owner: Address::repeat_byte(0x10),
            pre_balance_slot: Some(U256::ZERO),
            gas_limit: 400_000,
            gas_price: Some(1_000_000_000),
            value: U256::ZERO,
            max_amount_in: None,
            state_overrides: vec![],
            conflict_resources: res.iter().map(|s| (*s).to_string()).collect(),
            run_full_coarse_grid: None,
            body: WireMdbxR3aCycleBody::Empty,
        };

        // (a) 17 same-pool WETH clones -> only Top 3 selected!
        let clones: Vec<WireMdbxR3aCycleInput> = (0..17)
            .map(|i| mk_cyc(&format!("clone-{i}"), &["pool-a034"]))
            .collect();
        let idx17: Vec<usize> = (0..17).collect();
        assert_eq!(
            select_conflict_aware_weth_fine_indices(&idx17, &clones, 28),
            vec![0, 1, 2]
        );

        // (b) 4 pairwise-disjoint WETH cycles -> all 4 selected for 0x16 pack!
        let disjoint = vec![
            mk_cyc("d0", &["pool-0"]),
            mk_cyc("d1", &["pool-1"]),
            mk_cyc("d2", &["pool-2"]),
            mk_cyc("d3", &["pool-3"]),
        ];
        assert_eq!(
            select_conflict_aware_weth_fine_indices(&[0, 1, 2, 3], &disjoint, 28),
            vec![0, 1, 2, 3]
        );

        // (c) Rank #2 has different conflict set from Rank #1: #3 conflicts with #0 (p1)
        //     but is disjoint from #1 (p2, x), so #3 MUST be selected for #1's 0x16 pack!
        let dual_anchor = vec![
            mk_cyc("r1", &["p1", "shared-x"]),
            mk_cyc("r2", &["p2", "shared-x"]),
            mk_cyc("r3", &["p1", "shared-x"]),
            mk_cyc("p2-partner", &["p1"]),
            mk_cyc("common-partner-a", &["p3"]),
            mk_cyc("common-partner-b", &["p4"]),
            mk_cyc("extra-clone", &["p1", "shared-x"]),
        ];
        let picked = select_conflict_aware_weth_fine_indices(
            &[0, 1, 2, 3, 4, 5, 6],
            &dual_anchor,
            28,
        );
        assert_eq!(picked, vec![0, 1, 2, 4, 5, 3]);

        // (d) Empty conflict_resources (legacy binary wire callers) -> exact rank < fine_top_k
        let legacy: Vec<WireMdbxR3aCycleInput> =
            (0..6).map(|i| mk_cyc(&format!("leg-{i}"), &[])).collect();
        assert_eq!(
            select_conflict_aware_weth_fine_indices(&[0, 1, 2, 3, 4, 5], &legacy, 5),
            vec![0, 1, 2, 3, 4]
        );

        // (e) hot_pool_threads() returns >= 4 (and == 4 on <= 8-thread hosts unless overridden)
        assert!(hot_pool_threads() >= HOT_POOL_THREADS);
    }

    #[test]
    fn r29_hot_pool_tier_bounds_best_effort_mempool_and_never_starves_high_priority() {
        let disp = HotPoolDispatcher::new_isolated(HotPoolAdmissionConfig {
            best_effort_max_in_flight: 2,
            drop_best_effort_when_high_priority_active: true,
        });

        // 1. Up to best_effort_max_in_flight permits succeed; 3rd drops immediately (non-blocking).
        let p1 = disp.try_acquire(HotPoolTier::BestEffortMempool).unwrap();
        let p2 = disp.try_acquire(HotPoolTier::BestEffortMempool).unwrap();
        assert_eq!(disp.best_effort_in_flight(), 2);
        assert_eq!(
            disp.try_acquire(HotPoolTier::BestEffortMempool).err(),
            Some(HotPoolRejected::BestEffortSaturated)
        );
        assert_eq!(disp.best_effort_dropped_total(), 1);

        // 2. HighPriority is NEVER blocked even when BestEffortMempool is saturated,
        //    and executes strictly on `mev-hot-*`.
        let hp_thread = disp
            .install(HotPoolTier::HighPriority, || {
                assert!(is_hot_in_flight());
                std::thread::current().name().unwrap_or("").to_string()
            })
            .expect("HighPriority must never be rejected");
        assert!(
            hp_thread.starts_with("mev-hot-"),
            "HighPriority ran on unexpected thread: {hp_thread}"
        );

        drop(p1);
        drop(p2);
        assert_eq!(disp.best_effort_in_flight(), 0);

        // 3. While HighPriority holds a permit, BestEffortMempool drops immediately with HighPriorityActive.
        let hp = disp.try_acquire(HotPoolTier::HighPriority).unwrap();
        assert_eq!(
            disp.try_acquire(HotPoolTier::BestEffortMempool).err(),
            Some(HotPoolRejected::HighPriorityActive)
        );
        assert_eq!(disp.best_effort_dropped_total(), 2);
        drop(hp);

        // 4. After HighPriority releases, BestEffortMempool recovers immediately.
        let p3 = disp.try_acquire(HotPoolTier::BestEffortMempool).unwrap();
        assert_eq!(p3.tier(), HotPoolTier::BestEffortMempool);
        drop(p3);
    }

    #[test]
    fn a1_revm_core_demand_fetch_miss_learning_parity() {
        let parent_num = 26_700_000u64;
        let parent_hash = B256::repeat_byte(0x55);
        let lookback_num = parent_num - 1;
        let lookback_hash = B256::repeat_byte(0x77);

        let caller = Address::repeat_byte(0x11);
        let contract = Address::repeat_byte(0x22);
        let coinbase = Address::repeat_byte(0x33);

        // Contract bytecode:
        //   slot0 = SLOAD(0)
        //   slot1 = SLOAD(1)
        //   bh    = BLOCKHASH(NUMBER - 1)   // reads lookback_num
        //   sum   = slot0 + slot1 + (bh & 0xffff)
        //   MSTORE(0, sum); RETURN(0, 32)
        let mut code = Vec::new();
        code.extend_from_slice(&[
            0x60, 0x00, 0x54, // PUSH1 0; SLOAD -> [s0]
            0x60, 0x01, 0x54, // PUSH1 1; SLOAD -> [s1, s0]
            0x01,             // ADD            -> [s0+s1]
            0x60, 0x01, 0x43, 0x03, // PUSH1 1; NUMBER; SUB -> [number-1, s0+s1]
            0x40,             // BLOCKHASH      -> [bh, s0+s1]
            0x61, 0xff, 0xff, // PUSH2 0xffff   -> [0xffff, bh, s0+s1]
            0x16,             // AND            -> [bh&0xffff, s0+s1]
            0x01,             // ADD            -> [sum]
            0x60, 0x00, 0x52, // PUSH1 0; MSTORE
            0x60, 0x20, 0x60, 0x00, 0xf3, // PUSH1 32; PUSH1 0; RETURN
        ]);
        let contract_bc = build_bytecode(code.clone()).unwrap();
        let contract_code_hash = contract_bc.hash_slow();

        // Backing offline store (only discovered on demand via miss_loader!).
        let mut backing_accounts: HashMap<Address, Option<(AccountInfo, Option<Bytecode>)>> =
            HashMap::new();
        backing_accounts.insert(
            caller,
            Some((
                AccountInfo {
                    balance: U256::from(10_000_000_000_000_000_000u128),
                    nonce: 3,
                    code_hash: KECCAK_EMPTY,
                    code: None,
                    account_id: None,
                },
                None,
            )),
        );
        backing_accounts.insert(
            contract,
            Some((
                AccountInfo {
                    balance: U256::ZERO,
                    nonce: 1,
                    code_hash: contract_code_hash,
                    code: None,
                    account_id: None,
                },
                Some(contract_bc.clone()),
            )),
        );
        backing_accounts.insert(coinbase, None);

        let mut backing_storage: HashMap<(Address, U256), U256> = HashMap::new();
        backing_storage.insert((contract, U256::from(0u64)), U256::from(1_000u64));
        backing_storage.insert((contract, U256::from(1u64)), U256::from(2_500u64));

        let mut backing_hashes: HashMap<u64, B256> = HashMap::new();
        backing_hashes.insert(lookback_num, lookback_hash);

        let target_env = WireTargetEnv {
            number: parent_num,
            timestamp: 1_798_000_000,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: coinbase,
            prevrandao: Some(B256::ZERO),
            excess_blob_gas: 0,
        };
        let call = WireMdbxR2CallInput {
            from: caller,
            to: contract,
            data: Bytes::new(),
            value: U256::ZERO,
            gas_limit: 200_000,
            gas_price: Some(1_000_000_000),
        };

        // 1. Run demand-fetch miss-learning on an EMPTY memory-only RevmCoreInner!
        let demand_core = RevmCoreInner::new_memory_only_inproc(2).unwrap();
        demand_core
            .state_db()
            .init_memory_block_state(parent_num, parent_hash, &[]);

        let mut acct_misses = Vec::new();
        let mut slot_misses = Vec::new();
        let mut bh_misses = Vec::new();

        let (outcome, rounds, observed_slots) = demand_core
            .execute_envelope_demand_fetch(
                1,
                parent_hash,
                &target_env,
                None,
                &[],
                std::slice::from_ref(&call),
                32,
                |miss, state_db| match miss.kind {
                    MISS_KIND_ACCOUNT => {
                        let addr = miss.address.expect("account miss address");
                        acct_misses.push(addr);
                        let (info_opt, bc_opt) = backing_accounts
                            .get(&addr)
                            .and_then(|v| v.clone())
                            .map(|(i, b)| (Some(i), b))
                            .unwrap_or((None, None));
                        state_db
                            .insert_memory_account(parent_hash, addr, info_opt, bc_opt)
                            .map_err(|e| e.to_string())?;
                        Ok(true)
                    }
                    MISS_KIND_STORAGE => {
                        let addr = miss.address.expect("storage miss addr");
                        let slot = miss.slot.expect("storage miss slot");
                        slot_misses.push((addr, slot));
                        let val = backing_storage.get(&(addr, slot)).copied().unwrap_or(U256::ZERO);
                        state_db
                            .insert_memory_storage(parent_hash, addr, slot, val)
                            .map_err(|e| e.to_string())?;
                        Ok(true)
                    }
                    MISS_KIND_BLOCK_HASH => {
                        let bn = u64::try_from(miss.slot.expect("block hash number")).unwrap();
                        bh_misses.push(bn);
                        let h = backing_hashes.get(&bn).copied().unwrap_or(B256::ZERO);
                        state_db
                            .insert_memory_block_hash(parent_hash, bn, h)
                            .map_err(|e| e.to_string())?;
                        Ok(true)
                    }
                    other => Err(format!("unexpected miss kind {other}")),
                },
            )
            .expect("demand-fetch must succeed");

        assert!(outcome.ok);
        assert!(outcome.miss.is_none());
        assert!(rounds >= 5, "expected multi-round miss-learning, got {rounds}");
        assert!(acct_misses.contains(&caller));
        assert!(acct_misses.contains(&contract));
        assert_eq!(
            slot_misses,
            vec![(contract, U256::from(0u64)), (contract, U256::from(1u64))]
        );
        assert_eq!(observed_slots, slot_misses);
        assert_eq!(bh_misses, vec![lookback_num]);

        let expected_sum = U256::from(1_000u64 + 2_500u64 + 0x7777u64);
        assert_eq!(outcome.calls.len(), 1);
        assert!(outcome.calls[0].status_ok);
        assert_eq!(
            U256::from_be_slice(&outcome.calls[0].return_data[..32]),
            expected_sum
        );

        // 2. Re-running on the same demand_core finishes in 1 round with 0 new misses.
        let (outcome2, rounds2, observed2) = demand_core
            .execute_envelope_demand_fetch(
                1,
                parent_hash,
                &target_env,
                None,
                &[],
                std::slice::from_ref(&call),
                8,
                |_miss, _| Err("expected zero misses on warm StateDb".to_string()),
            )
            .expect("warm re-run must finish with zero misses");
        assert_eq!(rounds2, 1);
        assert!(observed2.is_empty());
        assert_eq!(outcome2.calls[0].return_data, outcome.calls[0].return_data);

        // 3. Exact parity against RevmCoreInner::execute_r2_probes_core on fully pre-seeded StateDb.
        let full_core = RevmCoreInner::new_memory_only_inproc(2).unwrap();
        full_core.state_db().seed_verified_block_state(
            parent_num,
            parent_hash,
            backing_accounts
                .iter()
                .map(|(&a, v)| (a, v.as_ref().map(|(i, _)| i.clone()))),
            backing_storage.iter().map(|(&k, &v)| (k, v)),
            vec![(contract_code_hash, contract_bc)],
            &[(lookback_num, lookback_hash)],
        );
        let full_resp = full_core
            .execute_r2_probes_core(&WireMdbxR2Req {
                chain_id: 1,
                parent_hash,
                target_env,
                blob_base_fee: None,
                required_code_bundle_ids: Vec::new(),
                shared_state_overrides: Vec::new(),
                envelopes: vec![WireMdbxR2EnvelopeInput {
                    id: Some("parity".to_string()),
                    state_overrides: Vec::new(),
                    calls: vec![call],
                }],
                max_threads: Some(1),
                deadline_ms_from_now: None,
            })
            .expect("full_core execute_r2_probes_core must succeed");
        assert!(full_resp.ok);
        assert_eq!(
            full_resp.outcomes[0].calls[0].return_data,
            outcome.calls[0].return_data
        );
        assert_eq!(
            full_resp.outcomes[0].calls[0].gas_used,
            outcome.calls[0].gas_used
        );
    }

    #[test]
    fn r1_simulate_victim_tx_inproc_eip1559_diff_logs_touched_and_revert() {
        use alloy_primitives::{address, b256};

        let parent_num = 26_700_100u64;
        let parent_hash = B256::repeat_byte(0x99);
        let sender = address!("f39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
        let pool = Address::repeat_byte(0x22);
        let reverter = Address::repeat_byte(0x33);
        let coinbase = Address::repeat_byte(0x44);
        let log_topic = B256::repeat_byte(0xaa);

        // Pool bytecode:
        //   val = CALLDATALOAD(4); SSTORE(0, val); MSTORE(0, val);
        //   LOG1(0, 32, 0xaa..aa); RETURN(0, 32)
        let mut pool_code = vec![
            0x60, 0x04, 0x35, // PUSH1 4; CALLDATALOAD
            0x80, 0x60, 0x00, 0x55, // DUP1; PUSH1 0; SSTORE
            0x80, 0x60, 0x00, 0x52, // DUP1; PUSH1 0; MSTORE
            0x7f, // PUSH32 log_topic
        ];
        pool_code.extend_from_slice(log_topic.as_slice());
        pool_code.extend_from_slice(&[
            0x60, 0x20, 0x60, 0x00, 0xa1, // PUSH1 32; PUSH1 0; LOG1
            0x60, 0x20, 0x60, 0x00, 0xf3, // PUSH1 32; PUSH1 0; RETURN
        ]);
        let pool_bc = build_bytecode(pool_code).unwrap();
        let pool_ch = pool_bc.hash_slow();

        // Reverter bytecode: CODECOPY(0, 12, 100) + REVERT(0, 100) with Error("INSUFFICIENT_OUTPUT")
        let mut rev_code = vec![
            0x60, 0x64, 0x60, 0x0c, 0x60, 0x00, 0x39, // CODECOPY
            0x60, 0x64, 0x60, 0x00, 0xfd, // REVERT
            0x08, 0xc3, 0x79, 0xa0, // Error(string) selector
        ];
        rev_code.extend_from_slice(&U256::from(32u64).to_be_bytes::<32>());
        rev_code.extend_from_slice(&U256::from(19u64).to_be_bytes::<32>());
        let mut msg_word = [0u8; 32];
        msg_word[..19].copy_from_slice(b"INSUFFICIENT_OUTPUT");
        rev_code.extend_from_slice(&msg_word);
        let rev_bc = build_bytecode(rev_code).unwrap();
        let rev_ch = rev_bc.hash_slow();

        let core = RevmCoreInner::new_memory_only_inproc(2).unwrap();
        core.state_db().seed_verified_block_state(
            parent_num,
            parent_hash,
            vec![
                (
                    sender,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 7,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: pool_ch,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    reverter,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: rev_ch,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![((pool, U256::ZERO), U256::from(1u64))],
            vec![(pool_ch, pool_bc), (rev_ch, rev_bc)],
            &[],
        );

        let target_env = WireTargetEnv {
            number: parent_num + 1,
            timestamp: 1_798_000_012,
            gas_limit: 30_000_000,
            base_fee_per_gas: 10_000_000_000,
            fee_recipient: coinbase,
            prevrandao: Some(B256::ZERO),
            excess_blob_gas: 0,
        };

        // 1. Real signed EIP-1559 tx calling `pool` with value 0x123456.
        let raw_ok = Bytes::from(
            hex::decode("02f8c9010784773594008506fc23ac0083030d4094222222222222222222222222222222222222222280a4111111110000000000000000000000000000000000000000000000000000000000123456f838f7942222222222222222222222222222222222222222e1a0000000000000000000000000000000000000000000000000000000000000000001a092135b29beeabb8f354e78167f2172569bfd00f054b531c101b026e0d7ca50c7a01f4f169498a8712ebd8292f87a21f3dad56946e93b900a2af62dee9a3b25ad99")
                .unwrap(),
        );
        let out = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                raw_tx: raw_ok,
                call_input: None,
                base_overrides: Vec::new(),
                enforce_hot_pool_tier: Some(HotPoolTier::HighPriority),
            })
            .expect("signed EIP-1559 victim tx simulation must succeed");

        assert!(out.ok);
        assert!(out.status);
        assert!(!out.reverted);
        assert!(out.revert_reason.is_none());
        assert_eq!(out.sim_kind, WireVictimSimKind::SignedRawTx);
        assert!(out.strict_tx_validation);
        assert!(out.gas_used > 21_000);
        assert_eq!(
            out.tx_hash,
            b256!("ea886ebf57a61ae04ef61526ccf31ce459c7f93685f3c4698a4f04a647e21e71")
        );

        let expected_slot_val = B256::from(U256::from(0x123456u64).to_be_bytes::<32>());
        let pool_diff = out
            .state_diff
            .accounts
            .get(&pool)
            .expect("pool storage mutation must be captured in CanonicalStateDiff");
        assert_eq!(pool_diff.slots.get(&B256::ZERO), Some(&expected_slot_val));
        assert!(
            !pool_diff.has_non_storage_override(),
            "pool only mutated storage; balance/nonce/code must remain None for witness compatibility"
        );
        let sender_diff = out
            .state_diff
            .accounts
            .get(&sender)
            .expect("sender nonce/balance mutation must be captured");
        assert_eq!(sender_diff.nonce, Some(8));
        assert!(sender_diff.balance.is_some());

        assert_eq!(out.logs.len(), 1);
        assert_eq!(out.logs[0].address, pool);
        assert_eq!(out.logs[0].topics, vec![log_topic]);
        assert_eq!(out.logs[0].data.as_ref(), expected_slot_val.as_slice());

        assert!(out.touched_addresses.contains(&pool));
        assert!(out.touched_addresses.contains(&sender));
        assert!(out.touched_addresses.windows(2).all(|w| w[0] < w[1]));

        // 2. Real signed reverting EIP-1559 tx (nonce=8) calling `reverter`.
        //    First prove P0-07 rejects it against stale state nonce=7; then pass base_overrides
        //    setting sender nonce=8 (post-tx-7) so it executes and reverts cleanly.
        let raw_rev = Bytes::from(
            hex::decode("02f8700108843b9aca008506fc23ac0083030d409433333333333333333333333333333333333333338084deadbeefc080a04f375c4fba2ce5f5f8c18367d16e4019ed6f7a4465702a0f4c8f95c30dbd6856a04647b2ebdd445786cf5862c8c2da25e58af6ab80b48cad75634bfa046b9d34fd")
                .unwrap(),
        );
        let nonce_mismatch_out = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                raw_tx: raw_rev.clone(),
                call_input: None,
                base_overrides: Vec::new(),
                enforce_hot_pool_tier: None,
            })
            .expect("P0-07: tx validation mismatch must return Ok(reverted=true), never fatal Err");
        assert!(nonce_mismatch_out.ok && !nonce_mismatch_out.status && nonce_mismatch_out.reverted);
        assert_eq!(nonce_mismatch_out.gas_used, 0);
        assert!(nonce_mismatch_out.state_diff.accounts.is_empty());
        assert!(nonce_mismatch_out.touched_addresses.is_empty());
        assert!(nonce_mismatch_out.logs.is_empty());
        let nonce_reason = nonce_mismatch_out
            .revert_reason
            .as_deref()
            .unwrap_or_default();
        assert!(
            nonce_reason.starts_with("tx_validation:")
                && nonce_reason.to_ascii_lowercase().contains("nonce"),
            "expected tx_validation nonce rejection, got: {nonce_reason}"
        );
        let rev_out = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                raw_tx: raw_rev,
                call_input: None,
                base_overrides: vec![WireMdbxAccountOverride {
                    address: sender,
                    balance: None,
                    nonce: Some(8),
                    inline_code: None,
                    code_bundle_id: None,
                    state_clear: false,
                    state_diff: Vec::new(),
                }],
                enforce_hot_pool_tier: None,
            })
            .expect("reverting victim tx with valid nonce=8 must simulate cleanly");
        assert!(rev_out.ok);
        assert!(!rev_out.status);
        assert!(rev_out.reverted);
        assert_eq!(rev_out.sim_kind, WireVictimSimKind::SignedRawTx);
        assert!(rev_out.strict_tx_validation);
        assert_eq!(
            rev_out.revert_reason.as_deref(),
            Some("revert: INSUFFICIENT_OUTPUT")
        );
        assert!(rev_out.logs.is_empty());

        // 3. Pre-decoded WireVictimCallInput fallback (MEV-Share / simulated hint) with base_overrides.
        let mut hint_cd = vec![0x11, 0x11, 0x11, 0x11];
        hint_cd.extend_from_slice(&U256::from(0xabcdefu64).to_be_bytes::<32>());
        let hint_out = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash,
                target_env,
                blob_base_fee: None,
                raw_tx: Bytes::new(),
                call_input: Some(revm_types::WireVictimCallInput {
                    from: sender,
                    to: Some(pool),
                    data: Bytes::from(hint_cd),
                    value: U256::ZERO,
                    gas_limit: 200_000,
                    gas_price: Some(15_000_000_000),
                    nonce: Some(7),
                }),
                base_overrides: Vec::new(),
                enforce_hot_pool_tier: Some(HotPoolTier::HighPriority),
            })
            .expect("WireVictimCallInput fallback must succeed");
        assert!(hint_out.ok && hint_out.status && !hint_out.reverted);
        assert_eq!(hint_out.sim_kind, WireVictimSimKind::SimulatedCall);
        assert!(!hint_out.strict_tx_validation);
        assert_eq!(
            hint_out
                .state_diff
                .accounts
                .get(&pool)
                .and_then(|a| a.slots.get(&B256::ZERO)),
            Some(&B256::from(U256::from(0xabcdefu64).to_be_bytes::<32>()))
        );
        assert_eq!(hint_out.logs.len(), 1);
    }

    #[test]
    fn r29_simulate_victim_tx_inproc_best_effort_rejection_when_saturated() {
        let parent_num = 26_700_200u64;
        let parent_hash = B256::repeat_byte(0xab);
        let sender = Address::repeat_byte(0x11);
        let target = Address::repeat_byte(0x22);
        let stop_bc = build_bytecode(vec![0x00]).unwrap();
        let stop_ch = stop_bc.hash_slow();

        let core = RevmCoreInner::new_memory_only_inproc(2).unwrap();
        core.state_db().seed_verified_block_state(
            parent_num,
            parent_hash,
            vec![
                (
                    sender,
                    Some(AccountInfo {
                        balance: U256::from(1_000_000_000_000_000_000u128),
                        nonce: 0,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    target,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: stop_ch,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            Vec::new(),
            vec![(stop_ch, stop_bc)],
            &[],
        );

        let mk_req = |tier: HotPoolTier| WireVictimTxSimReq {
            chain_id: 1,
            parent_hash,
            target_env: WireTargetEnv {
                number: parent_num + 1,
                timestamp: 1_798_000_012,
                gas_limit: 30_000_000,
                base_fee_per_gas: 1_000_000_000,
                fee_recipient: Address::ZERO,
                prevrandao: Some(B256::ZERO),
                excess_blob_gas: 0,
            },
            blob_base_fee: None,
            raw_tx: Bytes::new(),
            call_input: Some(revm_types::WireVictimCallInput {
                from: sender,
                to: Some(target),
                data: Bytes::new(),
                value: U256::ZERO,
                gas_limit: 100_000,
                gas_price: Some(1_000_000_000),
                nonce: Some(0),
            }),
            base_overrides: Vec::new(),
            enforce_hot_pool_tier: Some(tier),
        };

        let disp = HotPoolDispatcher::new_isolated(HotPoolAdmissionConfig {
            best_effort_max_in_flight: 1,
            drop_best_effort_when_high_priority_active: true,
        });

        // 1. Occupy the sole BestEffortMempool permit -> next BestEffort simulation MUST reject immediately!
        let p_be = disp.try_acquire(HotPoolTier::BestEffortMempool).unwrap();
        let sat_err = core
            .simulate_victim_tx_with_dispatcher(&mk_req(HotPoolTier::BestEffortMempool), &disp)
            .expect_err("saturated BestEffortMempool must reject immediately");
        assert!(
            sat_err.contains("BestEffortSaturated"),
            "expected BestEffortSaturated error, got: {sat_err}"
        );

        // 2. HighPriority is NEVER starved while BestEffortMempool is saturated.
        let hp_out = core
            .simulate_victim_tx_with_dispatcher(&mk_req(HotPoolTier::HighPriority), &disp)
            .expect("HighPriority must succeed even when BestEffortMempool is saturated");
        assert!(hp_out.ok && hp_out.status);
        drop(p_be);

        // 3. While HighPriority is active, BestEffortMempool MUST reject with HighPriorityActive!
        let p_hp = disp.try_acquire(HotPoolTier::HighPriority).unwrap();
        let hp_err = core
            .simulate_victim_tx_with_dispatcher(&mk_req(HotPoolTier::BestEffortMempool), &disp)
            .expect_err("BestEffortMempool must reject while HighPriority is active");
        assert!(
            hp_err.contains("HighPriorityActive"),
            "expected HighPriorityActive error, got: {hp_err}"
        );
        drop(p_hp);

        // 4. Once idle, BestEffortMempool succeeds again.
        let be_out = core
            .simulate_victim_tx_with_dispatcher(&mk_req(HotPoolTier::BestEffortMempool), &disp)
            .expect("BestEffortMempool must succeed when permits are available");
        assert!(be_out.ok && be_out.status);

        // 5. Verify simulate_victim_tx_inproc wires into shared_hot_pool_dispatcher():
        //    occupying all BestEffortMempool permits (without touching global HOT_IN_FLIGHT)
        //    causes immediate non-blocking rejection.
        let cap = shared_hot_pool_dispatcher().config().best_effort_max_in_flight;
        let mut held = Vec::with_capacity(cap);
        for _ in 0..cap {
            if let Ok(p) = try_acquire_hot_pool_permit(HotPoolTier::BestEffortMempool) {
                held.push(p);
            }
        }
        let global_err = core
            .simulate_victim_tx_inproc(&mk_req(HotPoolTier::BestEffortMempool))
            .expect_err("simulate_victim_tx_inproc must reject BestEffortMempool when saturated");
        assert!(
            global_err.contains("BestEffortSaturated") || global_err.contains("HighPriorityActive"),
            "expected R-29 HotPoolRejected error from shared dispatcher, got: {global_err}"
        );
        drop(held);
    }

    #[test]
    fn p0_02_strict_pool_only_from_tokio_thread_routes_mdbx_to_pools_and_propagates_fatal_errors() {
        let _hot_test_lock = HOT_IN_FLIGHT_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        use alloy_primitives::address;
        use crate::state_db::RethAccount;

        let dir = std::env::temp_dir().join(format!(
            "mev_revm_p0_02_strict_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let tip_num = 26_720_000u64;
        let tip_hash = B256::repeat_byte(0x91);
        let sender = address!("f39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
        let pool = Address::repeat_byte(0x22);
        let weth = Address::repeat_byte(0xc0);
        let executor = Address::repeat_byte(0xee);

        // Pool bytecode: SLOAD(0) -> MSTORE(0) -> RETURN(0, 32)
        let pool_code = vec![0x60, 0x00, 0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3];
        let pool_ch = build_bytecode(pool_code.clone()).unwrap().hash_slow();
        // Executor bytecode: STOP
        let exec_code = vec![0x00];
        let exec_ch = build_bytecode(exec_code.clone()).unwrap().hash_slow();

        crate::state_db::tests::build_synthetic_reth_v2_mdbx(
            &dir,
            tip_num,
            tip_hash,
            false,
            &[
                (
                    sender,
                    RethAccount {
                        nonce: 7,
                        balance: U256::from(5_000_000_000_000_000_000u128),
                        code_hash: KECCAK_EMPTY,
                    },
                ),
                (
                    pool,
                    RethAccount {
                        nonce: 1,
                        balance: U256::ZERO,
                        code_hash: pool_ch,
                    },
                ),
                (
                    weth,
                    RethAccount {
                        nonce: 1,
                        balance: U256::ZERO,
                        code_hash: KECCAK_EMPTY,
                    },
                ),
                (
                    executor,
                    RethAccount {
                        nonce: 1,
                        balance: U256::ZERO,
                        code_hash: exec_ch,
                    },
                ),
            ],
            &[
                (pool, U256::ZERO, U256::from(777u64)),
                (weth, U256::ZERO, U256::from(1_000_000u64)),
            ],
            &[(pool_ch, pool_code.clone()), (exec_ch, exec_code.clone())],
        );

        let state_db = Arc::new(
            StateDb::open_mdbx(
                &dir,
                MdbxOpenMode::CooperativeLibMdbx,
                StateDbConfig::production_strict(),
            )
            .expect("open StrictPoolOnly cooperative MDBX"),
        );
        let core = Arc::new(RevmCoreInner::new_inproc(Arc::clone(&state_db), 4).unwrap());

        let env = WireTargetEnv {
            number: tip_num + 1,
            timestamp: 1_798_700_000,
            gas_limit: 30_000_000,
            base_fee_per_gas: 10_000_000_000,
            fee_recipient: Address::repeat_byte(0xfe),
            prevrandao: Some(B256::ZERO),
            excess_blob_gas: 0,
        };

        let raw_ok = Bytes::from(
            hex::decode("02f8c9010784773594008506fc23ac0083030d4094222222222222222222222222222222222222222280a4111111110000000000000000000000000000000000000000000000000000000000123456f838f7942222222222222222222222222222222222222222e1a0000000000000000000000000000000000000000000000000000000000000000001a092135b29beeabb8f354e78167f2172569bfd00f054b531c101b026e0d7ca50c7a01f4f169498a8712ebd8292f87a21f3dad56946e93b900a2af62dee9a3b25ad99")
                .unwrap(),
        );

        let core_t = Arc::clone(&core);
        let db_t = Arc::clone(&state_db);
        let env_t = env.clone();
        std::thread::Builder::new()
            .name("tokio-runtime-worker".to_string())
            .spawn(move || {
                // Confirm direct StateDb access on tokio thread STILL fails under StrictPoolOnly!
                assert!(matches!(
                    db_t.verify_tip_for_parent(tip_hash),
                    Err(StateDbError::ThreadDisciplineViolation(_))
                ));

                // 1. run_r3a_sizing_inproc (single-stage)
                let r3a_req = WireMdbxR3aReq {
                    chain_id: 1,
                    parent_hash: tip_hash,
                    target_env: env_t.clone(),
                    blob_base_fee: None,
                    required_code_bundle_ids: Vec::new(),
                    state_overrides: Vec::new(),
                    cycles: vec![WireMdbxR3aCycleInput {
                        id: Some("c-single".to_string()),
                        profit_token: weth,
                        executor,
                        owner: sender,
                        pre_balance_slot: Some(U256::ZERO),
                        gas_limit: 200_000,
                        gas_price: Some(10_000_000_000),
                        value: U256::ZERO,
                        max_amount_in: None,
                        state_overrides: Vec::new(),
                        conflict_resources: Vec::new(),
                        run_full_coarse_grid: None,
                        body: WireMdbxR3aCycleBody::ExplicitCalls(vec![WireR3aExplicitCall {
                            amount: Some(WireR3aAmount::U256(U256::from(100u64))),
                            value: None,
                            gas_limit: None,
                            gas_price: None,
                            data: Bytes::new(),
                        }]),
                    }],
                    max_threads: Some(2),
                    deadline_ms_from_now: Some(5_000),
                    two_stage: None,
                };
                let r3a_single = core_t
                    .run_r3a_sizing_inproc(&r3a_req)
                    .expect("single-stage R3a from tokio thread must route to HOT_POOL");
                assert!(r3a_single.ok && !r3a_single.stale_tip && !r3a_single.cancelled);
                assert_eq!(r3a_single.cycles.len(), 1);
                assert!(r3a_single.cycles[0].ok);

                // 2. run_r3a_sizing_inproc (two-stage)
                let mut r3a_ts_req = r3a_req.clone();
                r3a_ts_req.two_stage = Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: weth,
                    min_net_profit_wei: Some(U256::ZERO),
                    fine_top_k: Some(2),
                    fine_count: Some(2),
                });
                let r3a_ts = core_t
                    .run_r3a_sizing_inproc(&r3a_ts_req)
                    .expect("two-stage R3a from tokio thread must route to HOT_POOL");
                assert!(r3a_ts.ok && !r3a_ts.stale_tip && !r3a_ts.cancelled);
                assert_eq!(r3a_ts.cycles.len(), 1);
                assert!(r3a_ts.cycles[0].ok);

                // 3. run_dirty_edges_inproc (live -> HOT_POOL)
                let de_req = WireMdbxDirtyEdgeReq {
                    chain_id: 1,
                    parent_hash: tip_hash,
                    target_env: env_t.clone(),
                    blob_base_fee: None,
                    required_code_bundle_ids: Vec::new(),
                    shared_state_overrides: Vec::new(),
                    default_recorder_code_bundle_id: None,
                    harness_addresses: vec![sender],
                    edges: vec![WireMdbxDirtyEdgeInput {
                        id: Some("e0".to_string()),
                        from: sender,
                        to: pool,
                        data: Bytes::new(),
                        value: U256::ZERO,
                        gas_limit: 100_000,
                        gas_price: Some(10_000_000_000),
                        recorder: None,
                        recorder_code_bundle_id: None,
                        extra_overrides: Vec::new(),
                    }],
                    max_threads: Some(2),
                    deadline_ms_from_now: Some(5_000),
                    skip_witness: false,
                    touched_accounts_aware: true,
                };
                let de_resp = core_t
                    .run_dirty_edges_inproc(&de_req, true)
                    .expect("run_dirty_edges_inproc from tokio thread must route to HOT_POOL");
                assert!(de_resp.ok && de_resp.results.len() == 1 && de_resp.results[0].wire.status_ok);

                // 4. run_single_leg_reprobe_bulk (bulk -> BULK_POOL)
                let bulk_resp = core_t
                    .run_single_leg_reprobe_bulk(&de_req)
                    .expect("run_single_leg_reprobe_bulk from tokio thread must route to BULK_POOL");
                assert!(bulk_resp.ok && bulk_resp.results.len() == 1 && bulk_resp.results[0].wire.status_ok);

                // 5. execute_r2_probes_core (-> HOT_POOL)
                let r2_resp = core_t
                    .execute_r2_probes_core(&WireMdbxR2Req {
                        chain_id: 1,
                        parent_hash: tip_hash,
                        target_env: env_t.clone(),
                        blob_base_fee: None,
                        required_code_bundle_ids: Vec::new(),
                        shared_state_overrides: Vec::new(),
                        envelopes: vec![WireMdbxR2EnvelopeInput {
                            id: Some("env-0".to_string()),
                            state_overrides: Vec::new(),
                            calls: vec![WireMdbxR2CallInput {
                                from: sender,
                                to: pool,
                                data: Bytes::new(),
                                value: U256::ZERO,
                                gas_limit: 100_000,
                                gas_price: Some(10_000_000_000),
                            }],
                        }],
                        max_threads: Some(1),
                        deadline_ms_from_now: Some(5_000),
                    })
                    .expect("execute_r2_probes_core from tokio thread must route to HOT_POOL");
                assert!(r2_resp.ok && r2_resp.outcomes.len() == 1 && r2_resp.outcomes[0].ok);

                // 6. read_profit_balance_inproc (-> HOT_POOL)
                let profit_bal = core_t
                    .read_profit_balance_inproc(
                        1,
                        tip_hash,
                        &env_t,
                        None,
                        weth,
                        executor,
                        sender,
                        Some(U256::ZERO),
                        &[],
                    )
                    .expect("read_profit_balance_inproc from tokio thread must route to HOT_POOL");
                assert_eq!(profit_bal, Some(U256::from(1_000_000u64)));

                // 7. read_owner_eth_balance_inproc (-> HOT_POOL)
                let owner_bal = core_t
                    .read_owner_eth_balance_inproc(tip_hash, sender)
                    .expect("read_owner_eth_balance_inproc from tokio thread must route to HOT_POOL");
                assert_eq!(owner_bal, Some(U256::from(5_000_000_000_000_000_000u128)));

                // 8. simulate_victim_tx_inproc (-> HOT_POOL)
                let sim_out = core_t
                    .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                        chain_id: 1,
                        parent_hash: tip_hash,
                        target_env: env_t.clone(),
                        blob_base_fee: None,
                        raw_tx: raw_ok,
                        call_input: None,
                        base_overrides: Vec::new(),
                        enforce_hot_pool_tier: Some(HotPoolTier::HighPriority),
                    })
                    .expect("simulate_victim_tx_inproc from tokio thread must route to HOT_POOL");
                assert!(sim_out.ok && sim_out.status);
                assert_eq!(sim_out.sim_kind, WireVictimSimKind::SignedRawTx);

                // 9. StaleTip classification is preserved cleanly (Ok with stale_tip=true).
                let mut stale_r3a = r3a_ts_req;
                stale_r3a.parent_hash = B256::repeat_byte(0xee);
                let stale_resp = core_t
                    .run_r3a_sizing_inproc(&stale_r3a)
                    .expect("stale tip must return Ok(stale_tip=true)");
                assert!(!stale_resp.ok && stale_resp.stale_tip);
            })
            .unwrap()
            .join()
            .unwrap();

        // 10. Fatal StateDbError (e.g., StateMaskingActive) MUST return explicit Err(...) instead
        //     of silently producing Ok(resp { ok: false, cycles: [] })!
        let dir_masked = std::env::temp_dir().join(format!(
            "mev_revm_p0_02_masked_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir_masked);
        std::fs::create_dir_all(&dir_masked).unwrap();
        crate::state_db::tests::build_synthetic_reth_v2_mdbx(
            &dir_masked,
            tip_num,
            tip_hash,
            true, // state_masking_active = true!
            &[],
            &[],
            &[],
        );
        let masked_db = Arc::new(
            StateDb::open_mdbx(
                &dir_masked,
                MdbxOpenMode::CooperativeLibMdbx,
                StateDbConfig::production_strict(),
            )
            .unwrap(),
        );
        let masked_core = RevmCoreInner::new_inproc(masked_db, 2).unwrap();
        let r3a_masked_req = WireMdbxR3aReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env: env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: Vec::new(),
            state_overrides: Vec::new(),
            cycles: Vec::new(),
            max_threads: Some(1),
            deadline_ms_from_now: Some(1_000),
            two_stage: Some(WireMdbxR3aTwoStageConfig {
                enabled: true,
                weth_address: weth,
                min_net_profit_wei: None,
                fine_top_k: Some(1),
                fine_count: Some(1),
            }),
        };
        let err_r3a_ts = masked_core
            .run_r3a_sizing_inproc(&r3a_masked_req)
            .expect_err("fatal StateMaskingActive must return Err on two-stage R3a");
        assert!(err_r3a_ts.contains("state_masking_active"), "got: {err_r3a_ts}");
        let mut r3a_single_masked = r3a_masked_req;
        r3a_single_masked.two_stage = None;
        let err_r3a_single = masked_core
            .run_r3a_sizing_inproc(&r3a_single_masked)
            .expect_err("fatal StateMaskingActive must return Err on single-stage R3a");
        assert!(
            err_r3a_single.contains("state_masking_active"),
            "got: {err_r3a_single}"
        );
        let err_de = masked_core
            .run_dirty_edges_inproc(
                &WireMdbxDirtyEdgeReq {
                    chain_id: 1,
                    parent_hash: tip_hash,
                    target_env: env.clone(),
                    blob_base_fee: None,
                    required_code_bundle_ids: Vec::new(),
                    shared_state_overrides: Vec::new(),
                    default_recorder_code_bundle_id: None,
                    harness_addresses: Vec::new(),
                    edges: Vec::new(),
                    max_threads: Some(1),
                    deadline_ms_from_now: Some(1_000),
                    skip_witness: false,
                    touched_accounts_aware: true,
                },
                true,
            )
            .expect_err("fatal StateMaskingActive must return Err on run_dirty_edges_inproc");
        assert!(err_de.contains("state_masking_active"), "got: {err_de}");
        let err_bulk = masked_core
            .run_single_leg_reprobe_bulk(&WireMdbxDirtyEdgeReq {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: Vec::new(),
                shared_state_overrides: Vec::new(),
                default_recorder_code_bundle_id: None,
                harness_addresses: Vec::new(),
                edges: Vec::new(),
                max_threads: Some(1),
                deadline_ms_from_now: Some(1_000),
                skip_witness: true,
                touched_accounts_aware: false,
            })
            .expect_err("fatal StateMaskingActive must return Err on run_single_leg_reprobe_bulk");
        assert!(err_bulk.contains("state_masking_active"), "got: {err_bulk}");
        let err_r2 = masked_core
            .execute_r2_probes_core(&WireMdbxR2Req {
                chain_id: 1,
                parent_hash: tip_hash,
                target_env: env,
                blob_base_fee: None,
                required_code_bundle_ids: Vec::new(),
                shared_state_overrides: Vec::new(),
                envelopes: Vec::new(),
                max_threads: Some(1),
                deadline_ms_from_now: Some(1_000),
            })
            .expect_err("fatal StateMaskingActive must return Err on execute_r2_probes_core");
        assert!(err_r2.contains("state_masking_active"), "got: {err_r2}");

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir_masked);
    }

    #[test]
    fn p0_07_simulate_victim_tx_rejects_invalid_signed_raw_tx_and_tags_sim_kind() {
        use alloy_primitives::address;

        let parent_num = 26_720_100u64;
        let parent_hash = B256::repeat_byte(0x7c);
        let sender = address!("f39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
        let pool = Address::repeat_byte(0x22);
        let stop_bc = build_bytecode(vec![0x00]).unwrap();
        let stop_ch = stop_bc.hash_slow();
        // Signed EIP-1559 tx: chain_id=1, nonce=7, max_priority_fee=2 gwei, max_fee=30 gwei,
        // gas_limit=200_000, to=pool.
        let raw_eip1559 = Bytes::from(
            hex::decode("02f8c9010784773594008506fc23ac0083030d4094222222222222222222222222222222222222222280a4111111110000000000000000000000000000000000000000000000000000000000123456f838f7942222222222222222222222222222222222222222e1a0000000000000000000000000000000000000000000000000000000000000000001a092135b29beeabb8f354e78167f2172569bfd00f054b531c101b026e0d7ca50c7a01f4f169498a8712ebd8292f87a21f3dad56946e93b900a2af62dee9a3b25ad99")
                .unwrap(),
        );

        let core = RevmCoreInner::new_memory_only_inproc(2).unwrap();
        core.state_db().seed_verified_block_state(
            parent_num,
            parent_hash,
            vec![
                (
                    sender,
                    Some(AccountInfo {
                        balance: U256::from(1_000_000_000_000_000_000u128),
                        nonce: 7,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: stop_ch,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            Vec::new(),
            vec![(stop_ch, stop_bc)],
            &[],
        );

        let base_env = WireTargetEnv {
            number: parent_num + 1,
            timestamp: 1_798_700_012,
            gas_limit: 30_000_000,
            base_fee_per_gas: 10_000_000_000, // 10 gwei <= 30 gwei max_fee
            fee_recipient: Address::repeat_byte(0xfe),
            prevrandao: Some(B256::ZERO),
            excess_blob_gas: 0,
        };

        // 1. Valid signed raw tx succeeds with SignedRawTx + strict_tx_validation=true.
        let valid = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash,
                target_env: base_env.clone(),
                blob_base_fee: None,
                raw_tx: raw_eip1559.clone(),
                call_input: None,
                base_overrides: Vec::new(),
                enforce_hot_pool_tier: None,
            })
            .expect("valid signed raw tx must succeed");
        assert!(valid.ok && valid.status);
        assert_eq!(valid.sim_kind, WireVictimSimKind::SignedRawTx);
        assert!(valid.strict_tx_validation);

        let assert_tx_validation_rejection = |out: WireVictimTxSimOutcome, label: &str| -> String {
            assert!(out.ok, "{label}: ok must be true (non-fatal single-tx rejection)");
            assert!(!out.status, "{label}: status must be false");
            assert!(out.reverted, "{label}: reverted must be true");
            assert_eq!(out.gas_used, 0, "{label}: gas_used must be 0");
            assert!(
                out.state_diff.accounts.is_empty(),
                "{label}: invalid tx must produce empty state_diff"
            );
            assert!(
                out.touched_addresses.is_empty(),
                "{label}: invalid tx must produce empty touched_addresses"
            );
            assert!(out.logs.is_empty(), "{label}: invalid tx must produce empty logs");
            assert!(out.strict_tx_validation, "{label}: strict_tx_validation must be true");
            let reason = out
                .revert_reason
                .expect("tx validation rejection must set revert_reason");
            assert!(
                reason.starts_with("tx_validation:"),
                "{label}: revert_reason must start with tx_validation:, got: {reason}"
            );
            reason
        };

        // 2. Wrong nonce (state nonce=6, tx nonce=7 -> NonceTooHigh) MUST return Ok(reverted=true, tx_validation:...)!
        let out_nonce_hi = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash,
                target_env: base_env.clone(),
                blob_base_fee: None,
                raw_tx: raw_eip1559.clone(),
                call_input: None,
                base_overrides: vec![WireMdbxAccountOverride {
                    address: sender,
                    balance: None,
                    nonce: Some(6),
                    inline_code: None,
                    code_bundle_id: None,
                    state_clear: false,
                    state_diff: Vec::new(),
                }],
                enforce_hot_pool_tier: None,
            })
            .expect("P0-07: wrong nonce (too high) must return Ok(reverted=true), not fatal Err");
        let reason_nonce_hi = assert_tx_validation_rejection(out_nonce_hi, "nonce_too_high");
        assert!(
            reason_nonce_hi.to_ascii_lowercase().contains("nonce"),
            "got: {reason_nonce_hi}"
        );

        // 3. Wrong nonce (state nonce=8, tx nonce=7 -> NonceTooLow) MUST return Ok(reverted=true, tx_validation:...)!
        let out_nonce_lo = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash,
                target_env: base_env.clone(),
                blob_base_fee: None,
                raw_tx: raw_eip1559.clone(),
                call_input: None,
                base_overrides: vec![WireMdbxAccountOverride {
                    address: sender,
                    balance: None,
                    nonce: Some(8),
                    inline_code: None,
                    code_bundle_id: None,
                    state_clear: false,
                    state_diff: Vec::new(),
                }],
                enforce_hot_pool_tier: None,
            })
            .expect("P0-07: wrong nonce (too low) must return Ok(reverted=true), not fatal Err");
        let reason_nonce_lo = assert_tx_validation_rejection(out_nonce_lo, "nonce_too_low");
        assert!(
            reason_nonce_lo.to_ascii_lowercase().contains("nonce"),
            "got: {reason_nonce_lo}"
        );

        // 4. Insufficient ETH balance (1 wei < 200_000 * 30 gwei) MUST return Ok(reverted=true, tx_validation:...)!
        let out_bal = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash,
                target_env: base_env.clone(),
                blob_base_fee: None,
                raw_tx: raw_eip1559.clone(),
                call_input: None,
                base_overrides: vec![WireMdbxAccountOverride {
                    address: sender,
                    balance: Some(U256::from(1u64)),
                    nonce: None,
                    inline_code: None,
                    code_bundle_id: None,
                    state_clear: false,
                    state_diff: Vec::new(),
                }],
                enforce_hot_pool_tier: None,
            })
            .expect("P0-07: underfunded tx must return Ok(reverted=true), not fatal Err");
        let reason_bal = assert_tx_validation_rejection(out_bal, "insufficient_funds");
        assert!(
            reason_bal.to_ascii_lowercase().contains("fund")
                || reason_bal.to_ascii_lowercase().contains("balance"),
            "got: {reason_bal}"
        );

        // 5. max_fee_per_gas (30 gwei) < block.base_fee_per_gas (50 gwei) MUST return Ok(reverted=true, tx_validation:...)!
        let mut high_basefee_env = base_env.clone();
        high_basefee_env.base_fee_per_gas = 50_000_000_000;
        let out_basefee = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash,
                target_env: high_basefee_env,
                blob_base_fee: None,
                raw_tx: raw_eip1559.clone(),
                call_input: None,
                base_overrides: Vec::new(),
                enforce_hot_pool_tier: None,
            })
            .expect("P0-07: below-basefee tx must return Ok(reverted=true), not fatal Err");
        let reason_basefee = assert_tx_validation_rejection(out_basefee, "below_basefee");
        assert!(
            reason_basefee.to_ascii_lowercase().contains("basefee")
                || reason_basefee.to_ascii_lowercase().contains("gas price"),
            "got: {reason_basefee}"
        );

        // 6. tx.gas_limit (200_000) > block.gas_limit (100_000) MUST return Ok(reverted=true, tx_validation:...)!
        let mut small_block_env = base_env.clone();
        small_block_env.gas_limit = 100_000;
        let out_gas_cap = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash,
                target_env: small_block_env,
                blob_base_fee: None,
                raw_tx: raw_eip1559.clone(),
                call_input: None,
                base_overrides: Vec::new(),
                enforce_hot_pool_tier: None,
            })
            .expect("P0-07: gas-limit-exceeded tx must return Ok(reverted=true), not fatal Err");
        let reason_gas_cap = assert_tx_validation_rejection(out_gas_cap, "gas_limit");
        assert!(
            reason_gas_cap.to_ascii_lowercase().contains("gas")
                || reason_gas_cap.to_ascii_lowercase().contains("block"),
            "got: {reason_gas_cap}"
        );

        // 7. EIP-3607: sender account with non-7702 contract code MUST return Ok(reverted=true, tx_validation:...)!
        let out_eip3607 = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash,
                target_env: base_env.clone(),
                blob_base_fee: None,
                raw_tx: raw_eip1559.clone(),
                call_input: None,
                base_overrides: vec![WireMdbxAccountOverride {
                    address: sender,
                    balance: None,
                    nonce: None,
                    inline_code: Some(vec![0x60, 0x00, 0x60, 0x00, 0xf3]),
                    code_bundle_id: None,
                    state_clear: false,
                    state_diff: Vec::new(),
                }],
                enforce_hot_pool_tier: None,
            })
            .expect("P0-07: EIP-3607 tx must return Ok(reverted=true), not fatal Err");
        let reason_eip3607 = assert_tx_validation_rejection(out_eip3607, "eip3607");
        assert!(
            reason_eip3607.to_ascii_lowercase().contains("code")
                || reason_eip3607.to_ascii_lowercase().contains("caller"),
            "got: {reason_eip3607}"
        );

        // 7b. Malformed RLP raw_tx still returns `Err("malformed_raw_tx:...")` AND missing/stale
        //     parent state (StateDb infra error) still returns `Err(...)`!
        let malformed_err = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash,
                target_env: base_env.clone(),
                blob_base_fee: None,
                raw_tx: Bytes::from_static(&[0x02, 0xff, 0xde, 0xad]),
                call_input: None,
                base_overrides: Vec::new(),
                enforce_hot_pool_tier: None,
            })
            .expect_err("malformed RLP raw_tx must return Err(malformed_raw_tx:...)");
        assert!(
            malformed_err.starts_with("malformed_raw_tx:"),
            "expected malformed_raw_tx: prefix, got: {malformed_err}"
        );
        let stale_parent_err = core
            .simulate_victim_tx_inproc(&WireVictimTxSimReq {
                chain_id: 1,
                parent_hash: B256::repeat_byte(0xee),
                target_env: base_env.clone(),
                blob_base_fee: None,
                raw_tx: raw_eip1559,
                call_input: None,
                base_overrides: Vec::new(),
                enforce_hot_pool_tier: None,
            })
            .expect_err("StateDb/parent state error must remain Err(...)");
        assert!(
            stale_parent_err.contains("stale_tip")
                || stale_parent_err.contains("parent_state_unavailable"),
            "expected StateDb infra error, got: {stale_parent_err}"
        );

        // 8. WireVictimCallInput (empty raw_tx) is explicitly tagged SimulatedCall & relaxed by default,
        //    and can opt into strict validation via `simulate_victim_tx_with_validation(..., true)`.
        let sim_call_req = WireVictimTxSimReq {
            chain_id: 1,
            parent_hash,
            target_env: base_env,
            blob_base_fee: None,
            raw_tx: Bytes::new(),
            call_input: Some(revm_types::WireVictimCallInput {
                from: Address::repeat_byte(0x99), // zero balance, nonce 0
                to: Some(pool),
                data: Bytes::new(),
                value: U256::ZERO,
                gas_limit: 100_000,
                gas_price: Some(1_000_000_000), // below 10 gwei basefee
                nonce: Some(42),
            }),
            base_overrides: Vec::new(),
            enforce_hot_pool_tier: None,
        };
        let sim_call_out = core
            .simulate_victim_tx_inproc(&sim_call_req)
            .expect("SimulatedCall fallback succeeds while explicitly flagged");
        assert_eq!(sim_call_out.sim_kind, WireVictimSimKind::SimulatedCall);
        assert!(!sim_call_out.strict_tx_validation);
        let strict_sim_out = core
            .simulate_victim_tx_with_validation(&sim_call_req, true)
            .expect("strict_call_input_validation=true must return Ok(reverted=true, tx_validation:...)");
        assert_eq!(strict_sim_out.sim_kind, WireVictimSimKind::SimulatedCall);
        let _ = assert_tx_validation_rejection(strict_sim_out, "strict_simulated_call");
    }

    #[test]
    fn p1_01_r3a_sizing_inproc_with_cancel_preempts_long_evm_loop_sub_ms() {
        let parent_num = 26_720_200u64;
        let parent_hash = B256::repeat_byte(0x55);
        let owner = Address::repeat_byte(0x11);
        let weth = Address::repeat_byte(0xc0);
        let looper = Address::repeat_byte(0x44);

        // Tight long-running EVM loop (~517k iterations / ~4.1M opcodes at 15M gas):
        //   0x00: PUSH1 0
        //   0x02: JUMPDEST
        //   0x03: PUSH1 1
        //   0x05: ADD
        //   0x06: DUP1
        //   0x07: PUSH3 0x0f4240 (1_000_000)
        //   0x0b: GT
        //   0x0c: PUSH1 0x02
        //   0x0e: JUMPI
        //   0x0f: STOP
        let loop_code = vec![
            0x60, 0x00, 0x5b, 0x60, 0x01, 0x01, 0x80, 0x62, 0x0f, 0x42, 0x40, 0x11, 0x60, 0x02,
            0x57, 0x00,
        ];
        let loop_bc = build_bytecode(loop_code).unwrap();
        let loop_ch = loop_bc.hash_slow();

        let core = Arc::new(RevmCoreInner::new_memory_only_inproc(2).unwrap());
        core.state_db().seed_verified_block_state(
            parent_num,
            parent_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    weth,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    looper,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: loop_ch,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![((weth, U256::ZERO), U256::from(1_000_000u64))],
            vec![(loop_ch, loop_bc)],
            &[],
        );

        let base_req = WireMdbxR3aReq {
            chain_id: 1,
            parent_hash,
            target_env: WireTargetEnv {
                number: parent_num + 1,
                timestamp: 1_798_700_024,
                gas_limit: 30_000_000,
                base_fee_per_gas: 1_000_000_000,
                fee_recipient: Address::ZERO,
                prevrandao: Some(B256::ZERO),
                excess_blob_gas: 0,
            },
            blob_base_fee: None,
            required_code_bundle_ids: Vec::new(),
            state_overrides: Vec::new(),
            cycles: vec![WireMdbxR3aCycleInput {
                id: Some("long-loop".to_string()),
                profit_token: weth,
                executor: looper,
                owner,
                pre_balance_slot: Some(U256::ZERO),
                gas_limit: 15_000_000,
                gas_price: Some(1_000_000_000),
                value: U256::ZERO,
                max_amount_in: None,
                state_overrides: Vec::new(),
                conflict_resources: Vec::new(),
                run_full_coarse_grid: None,
                body: WireMdbxR3aCycleBody::ExplicitCalls(vec![
                    WireR3aExplicitCall {
                        amount: Some(WireR3aAmount::U256(U256::from(1u64))),
                        value: None,
                        gas_limit: None,
                        gas_price: None,
                        data: Bytes::new(),
                    },
                    WireR3aExplicitCall {
                        amount: Some(WireR3aAmount::U256(U256::from(2u64))),
                        value: None,
                        gas_limit: None,
                        gas_price: None,
                        data: Bytes::new(),
                    },
                ]),
            }],
            max_threads: Some(1),
            deadline_ms_from_now: Some(30_000),
            two_stage: None,
        };

        // 1. Pre-cancelled flag returns immediately in < 1 ms.
        let pre_flag = AtomicBool::new(true);
        let t0 = Instant::now();
        let pre_resp = core
            .run_r3a_sizing_inproc_with_cancel(&base_req, Some(&pre_flag))
            .expect("pre-cancelled R3a returns Ok(cancelled=true)");
        assert!(t0.elapsed() < Duration::from_millis(1));
        assert!(pre_resp.cancelled && !pre_resp.ok);
        assert_eq!(pre_resp.fallback_reason.as_deref(), Some("cancelled"));

        // 2. Mid-execution cancellation of a long-running EVM loop in BOTH single-stage
        //    and two-stage R3a sizing MUST abort in < 1 ms after `cancel_flag` flips true!
        for two_stage_enabled in [false, true] {
            let mut req = base_req.clone();
            if two_stage_enabled {
                req.two_stage = Some(WireMdbxR3aTwoStageConfig {
                    enabled: true,
                    weth_address: weth,
                    min_net_profit_wei: Some(U256::ZERO),
                    fine_top_k: Some(1),
                    fine_count: Some(1),
                });
            }
            let cancel_flag = Arc::new(AtomicBool::new(false));
            let started_flag = Arc::new(AtomicBool::new(false));
            let core_w = Arc::clone(&core);
            let cancel_w = Arc::clone(&cancel_flag);
            let started_w = Arc::clone(&started_flag);
            let handle = std::thread::spawn(move || {
                started_w.store(true, Ordering::Release);
                let resp = core_w
                    .run_r3a_sizing_inproc_with_cancel(&req, Some(cancel_w.as_ref()))
                    .expect("cancelled R3a must return Ok(cancelled=true)");
                (resp, Instant::now())
            });
            while !started_flag.load(Ordering::Acquire) {
                std::hint::spin_loop();
            }
            // Wait 3 ms so the EVM interpreter is actively iterating inside the 4.1M-opcode loop.
            std::thread::sleep(Duration::from_millis(3));
            let t_cancel = Instant::now();
            cancel_flag.store(true, Ordering::Release);
            let (resp, finished_at) = handle.join().unwrap();
            let cancel_latency = finished_at.saturating_duration_since(t_cancel);

            assert!(
                resp.cancelled && !resp.ok,
                "two_stage={two_stage_enabled}: expected cancelled=true, ok=false, got {resp:?}"
            );
            assert_eq!(resp.fallback_reason.as_deref(), Some("cancelled"));
            assert!(
                cancel_latency < Duration::from_millis(1),
                "two_stage={two_stage_enabled}: R3a EVM cancellation latency {:?} exceeded 1 ms!",
                cancel_latency
            );
        }
    }

    #[test]
    fn u3_item9_dynamic_bulk_pool_threads_and_item3_inline_code_cache() {
        // 1. Dynamic bulk_pool_threads() sizing rules (Item #9):
        //    env override clamped 1..=32, else (avail / 2).clamp(2, 16).
        assert_eq!(resolve_bulk_pool_threads_from(None, 1), 2);
        assert_eq!(resolve_bulk_pool_threads_from(None, 2), 2);
        assert_eq!(resolve_bulk_pool_threads_from(None, 4), 2);
        assert_eq!(resolve_bulk_pool_threads_from(None, 8), 4);
        assert_eq!(resolve_bulk_pool_threads_from(None, 16), 8);
        assert_eq!(resolve_bulk_pool_threads_from(None, 32), 16);
        assert_eq!(resolve_bulk_pool_threads_from(None, 64), 16);
        assert_eq!(resolve_bulk_pool_threads_from(Some("0"), 16), 1);
        assert_eq!(resolve_bulk_pool_threads_from(Some("1"), 16), 1);
        assert_eq!(resolve_bulk_pool_threads_from(Some("12"), 16), 12);
        assert_eq!(resolve_bulk_pool_threads_from(Some("99"), 16), 32);
        assert_eq!(resolve_bulk_pool_threads_from(Some("invalid"), 16), 8);

        assert!((1..=32).contains(&bulk_pool_threads()));
        assert_eq!(shared_bulk_pool().current_num_threads(), bulk_pool_threads());

        // 2. Item #3: `apply_wire_overrides_to_l0` caches `inline_code` in `ImmutableBytecodeCache`
        //    by `keccak256(code_bytes)` AND pre-populates `L0AccountOverride.code_hash`.
        let mut inline_code = vec![0x7f];
        inline_code.extend_from_slice(b"u3_item3_inline_override_marker!");
        inline_code.extend_from_slice(&[0x50, 0x00]);
        let expected_hash = alloy_primitives::keccak256(&inline_code);
        let target = Address::repeat_byte(0x9a);

        let mut l0 = L0Overlay::new();
        let bundles = HashMap::new();
        let mut missing = Vec::new();
        apply_wire_overrides_to_l0(
            &mut l0,
            &[WireMdbxAccountOverride {
                address: target,
                balance: Some(U256::from(777u64)),
                nonce: Some(3),
                inline_code: Some(inline_code.clone()),
                code_bundle_id: None,
                state_clear: false,
                state_diff: Vec::new(),
            }],
            &bundles,
            &mut missing,
        )
        .expect("apply_wire_overrides_to_l0 succeeds");
        assert!(missing.is_empty());
        let ov = l0.accounts.get(&target).expect("override entry");
        assert_eq!(ov.code_hash, Some(expected_hash));
        assert_eq!(ov.resolved_code_hash(), Some(expected_hash));
        let cached = global_immutable_bytecode_cache()
            .get(expected_hash)
            .expect("inline_code must be inserted into process-wide ImmutableBytecodeCache");
        assert_eq!(cached.original_bytes().as_ref(), inline_code.as_slice());
    }

    #[test]
    fn c8_block_read_cache_below_tracking_db_bit_identical_witness_and_touched_accounts() {
        let dir = make_temp_mdbx("c8_block_cache_below_tracking");
        let tip_block = 26_719_300u64;
        let tip_hash = B256::repeat_byte(0x7c);
        let owner = Address::repeat_byte(0x11);
        let pool = Address::repeat_byte(0x77);
        let revert_pool = Address::repeat_byte(0x78);
        let feeder = Address::repeat_byte(0x88);

        let feeder_code = feeder_contract_bytecode();
        let feeder_ch = keccak256(&feeder_code);
        let pool_code = tracking_test_contract_bytecode(feeder);
        let pool_ch = keccak256(&pool_code);
        // Reads slot 0 (witnessed!) then deterministically reverts with 0xdead.
        let revert_pool_code = vec![
            0x60, 0x00, 0x54, 0x50, 0x61, 0xde, 0xad, 0x60, 0x00, 0x52, 0x60, 0x02, 0x60, 0x1e,
            0xfd,
        ];
        let revert_pool_ch = keccak256(&revert_pool_code);

        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_ha = tx
                .create_db(Some("HashedAccounts"), DatabaseFlags::empty())
                .unwrap();
            let db_hs = tx
                .create_db(Some("HashedStorages"), DatabaseFlags::DUP_SORT)
                .unwrap();
            let db_bc = tx
                .create_db(Some("Bytecodes"), DatabaseFlags::empty())
                .unwrap();
            let db_hn = tx
                .create_db(Some("HeaderNumbers"), DatabaseFlags::empty())
                .unwrap();
            let db_cs = tx
                .create_db(Some("ChainState"), DatabaseFlags::empty())
                .unwrap();
            let db_sc = tx
                .create_db(Some("StageCheckpoints"), DatabaseFlags::empty())
                .unwrap();

            for (addr, nonce, balance, code_hash) in [
                (
                    owner,
                    1u64,
                    U256::from(10_000_000_000_000_000_000u128),
                    KECCAK_EMPTY,
                ),
                (pool, 1u64, U256::ZERO, pool_ch),
                (revert_pool, 1u64, U256::ZERO, revert_pool_ch),
                (feeder, 1u64, U256::ZERO, feeder_ch),
            ] {
                tx.put(
                    db_ha,
                    keccak256(addr.as_slice()).as_slice(),
                    &encode_compact_account(&RethAccount {
                        nonce,
                        balance,
                        code_hash,
                    }),
                    WriteFlags::empty(),
                )
                .unwrap();
            }
            for (addr, slot, val) in [
                (pool, U256::from(0u64), U256::from(100u64)),
                (pool, U256::from(42u64), U256::from(200u64)),
                (revert_pool, U256::from(0u64), U256::from(77u64)),
                (feeder, U256::from(7u64), U256::from(1234u64)),
            ] {
                tx.put(
                    db_hs,
                    keccak256(addr.as_slice()).as_slice(),
                    &encode_compact_storage_entry(
                        &keccak256(slot.to_be_bytes::<32>()).0,
                        val,
                    ),
                    WriteFlags::empty(),
                )
                .unwrap();
            }
            tx.put(
                db_bc,
                pool_ch.as_slice(),
                &encode_compact_bytecode(&pool_code),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_bc,
                revert_pool_ch.as_slice(),
                &encode_compact_bytecode(&revert_pool_code),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_bc,
                feeder_ch.as_slice(),
                &encode_compact_bytecode(&feeder_code),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_hn,
                tip_hash.as_slice(),
                &tip_block.to_le_bytes(),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(db_cs, &[1u8], &tip_block.to_le_bytes(), WriteFlags::empty())
                .unwrap();
            let bn_be = tip_block.to_be_bytes();
            let nz = bn_be.iter().position(|&b| b != 0).unwrap();
            let mut fin = vec![(8 - nz) as u8];
            fin.extend_from_slice(&bn_be[nz..]);
            tx.put(db_sc, b"Finish", &fin, WriteFlags::empty()).unwrap();
            tx.commit().unwrap();
        }

        let state_db = Arc::new(
            StateDb::open_mdbx(&dir, MdbxOpenMode::ReadOnlyMmap, StateDbConfig::default()).unwrap(),
        );
        state_db.set_block_head(tip_block, tip_hash, &[]);
        state_db.register_canonical_block_hash(tip_block, tip_hash);
        let core = RevmCoreInner::new(Arc::clone(&state_db), 2).unwrap();

        let target_env = WireTargetEnv {
            number: tip_block + 1,
            timestamp: 1_798_000_000,
            gas_limit: 36_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::ZERO,
            prevrandao: None,
            excess_blob_gas: 0,
        };

        let mk_edge =
            |id: &str, to: Address, mode_byte: u8, extra_overrides: Vec<WireMdbxAccountOverride>| {
                WireMdbxDirtyEdgeInput {
                    id: Some(id.to_string()),
                    from: owner,
                    to,
                    data: Bytes::from(vec![mode_byte]),
                    value: U256::ZERO,
                    gas_limit: 500_000,
                    gas_price: Some(1_000_000_000),
                    recorder: None,
                    recorder_code_bundle_id: None,
                    extra_overrides,
                }
            };

        // Mix positive, deterministic revert, BLOCKHASH fail-closed, and per-edge extra_overrides
        // on the SAME worker thread (`max_threads = 1`) AND across threads (`max_threads = 2`)!
        let edges = vec![
            mk_edge("pos-1", pool, 0, Vec::new()),
            mk_edge("pos-2-cached", pool, 0, Vec::new()),
            mk_edge("rev-1", revert_pool, 0, Vec::new()),
            mk_edge("rev-2-cached", revert_pool, 0, Vec::new()),
            mk_edge("bh-fail-closed", pool, 2, Vec::new()),
            mk_edge(
                "extra-override-isolated",
                pool,
                0,
                vec![WireMdbxAccountOverride {
                    address: pool,
                    balance: None,
                    nonce: None,
                    inline_code: None,
                    code_bundle_id: None,
                    state_clear: false,
                    state_diff: vec![(U256::from(0u64), U256::from(9_000u64))],
                }],
            ),
            mk_edge("pos-3-after-extra", pool, 0, Vec::new()),
        ];

        let req_1t = WireMdbxDirtyEdgeReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env: target_env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: Vec::new(),
            shared_state_overrides: Vec::new(),
            default_recorder_code_bundle_id: None,
            harness_addresses: vec![owner],
            edges: edges.clone(),
            max_threads: Some(1),
            deadline_ms_from_now: None,
            skip_witness: false,
            touched_accounts_aware: true,
        };

        let resp_cold = core.run_dirty_edges_inproc(&req_1t, true).unwrap();
        assert!(resp_cold.ok, "cold dirty batch failed: {:?}", resp_cold.fallback_reason);
        assert_eq!(resp_cold.results.len(), edges.len());

        // BlockReadCache MUST be populated on DirectMdbxTip after cold batch!
        let brc = state_db
            .active_block_read_cache()
            .expect("DirectMdbxTip must populate StateDb BlockReadCache");
        assert_eq!(brc.block_hash(), tip_hash);
        assert!(brc.account_len() >= 2 && brc.storage_len() >= 3);

        // Warm batch across 2 threads MUST incur ZERO additional MDBX L2 reads!
        let mut req_2t = req_1t.clone();
        req_2t.max_threads = Some(2);
        let resp_warm = core.run_dirty_edges_inproc(&req_2t, true).unwrap();
        assert!(resp_warm.ok);
        assert_eq!(
            resp_warm.l2_mdbx_reads, 0,
            "warm batch on same block_hash must serve 100% from BlockReadCache + BlockCachedDirtyView with 0 extra MDBX reads"
        );

        // Direct uncached `TrackingDb::new(StateDbView)` baseline over a fresh StateDb on the same MDBX!
        let ref_state_db = Arc::new(
            StateDb::open_mdbx(&dir, MdbxOpenMode::ReadOnlyMmap, StateDbConfig::default()).unwrap(),
        );
        ref_state_db.set_block_head(tip_block, tip_hash, &[]);
        ref_state_db.register_canonical_block_hash(tip_block, tip_hash);
        let (block_env, profile) = build_block_env_wire(&target_env, None).unwrap();
        let ref_mode = ref_state_db.verify_tip_for_parent(tip_hash).unwrap();
        let empty_bundles = HashMap::new();

        for (idx, edge) in edges.iter().enumerate() {
            let mut l0 = L0Overlay::new();
            let mut missing = Vec::new();
            apply_wire_overrides_to_l0(&mut l0, &edge.extra_overrides, &empty_bundles, &mut missing)
                .unwrap();
            let view = ref_state_db.view_with_verified_mode(tip_hash, ref_mode.clone(), &l0);
            let harness = [owner];
            let tracking = TrackingDb::new(view, &l0, edge.from, edge.recorder, &harness);
            let mut db = CacheDB::new(tracking);
            let res = execute_dirty_edge_tx(
                &mut db,
                None,
                edge,
                1_000_000_000,
                1,
                &block_env,
                profile,
            )
            .unwrap();
            let rec = db.db.take_recorded();

            for (label, batch_resp) in [("cold_1t", &resp_cold), ("warm_2t", &resp_warm)] {
                let actual = &batch_resp.results[idx];
                assert!(actual.wire.ok, "{label} edge {idx} ok");
                match &res.result {
                    ExecutionResult::Success { output, .. } => {
                        assert!(actual.wire.status_ok, "{label} edge {idx} status_ok");
                        assert_eq!(
                            actual.wire.return_data,
                            output.data().clone(),
                            "{label} edge {idx} return_data (amount_out) must be 100% bit-identical"
                        );
                        assert_eq!(actual.wire.gas_used, res.result.tx_gas_used());
                        assert_eq!(actual.wire.unwitnessed_account_read, rec.unwitnessed_account_read);
                        assert_eq!(actual.wire.witnessed_slots, rec.witnessed_slots);
                        assert_eq!(actual.touched_accounts, rec.touched_accounts);
                    }
                    ExecutionResult::Revert { output, .. } => {
                        assert!(!actual.wire.status_ok, "{label} edge {idx} revert status");
                        assert_eq!(actual.wire.return_data, output.clone());
                        assert_eq!(actual.wire.gas_used, res.result.tx_gas_used());
                        assert_eq!(actual.wire.unwitnessed_account_read, rec.unwitnessed_account_read);
                        assert_eq!(actual.wire.witnessed_slots, rec.witnessed_slots);
                        assert_eq!(actual.touched_accounts, rec.touched_accounts);
                    }
                    other => panic!("unexpected result {other:?}"),
                }
            }
        }

        // Verify exact semantics of special edges:
        // - pos-1 & pos-2 & pos-3 return identical amount_out (slot0=100 + slot42=200 + feeder.slot7=1234 = 1534),
        //   while extra-override-isolated returns 9000 + 200 + 1234 = 10434 (zero cache leak!).
        let expected_base = U256::from(1534u64).to_be_bytes::<32>();
        let expected_extra = U256::from(10_434u64).to_be_bytes::<32>();
        assert_eq!(resp_cold.results[0].wire.return_data.as_ref(), &expected_base);
        assert_eq!(resp_cold.results[1].wire.return_data.as_ref(), &expected_base);
        assert_eq!(resp_cold.results[5].wire.return_data.as_ref(), &expected_extra);
        assert_eq!(resp_cold.results[6].wire.return_data.as_ref(), &expected_base);
        // - rev-1 & rev-2 are both revert_witness_eligible with non-empty slots & touched_accounts!
        assert!(resp_cold.results[2].revert_witness_eligible);
        assert!(resp_cold.results[3].revert_witness_eligible);
        assert!(!resp_cold.results[3].wire.witnessed_slots.is_empty());
        // - bh-fail-closed MUST still fail closed (`unwitnessed_account_read == true`)!
        assert!(resp_cold.results[4].wire.unwitnessed_account_read);
        assert!(resp_warm.results[4].wire.unwitnessed_account_read);
        assert!(resp_cold.results[4].wire.witnessed_slots.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn c11_cancel_aware_handler_preempts_tight_jump_and_jumpi_loops_sub_ms_without_polluting_revert_or_oog() {
        let parent_num = 26_721_000u64;
        let parent_hash = B256::repeat_byte(0x91);
        let owner = Address::repeat_byte(0x11);
        let weth = Address::repeat_byte(0xc0);
        let jump_looper = Address::repeat_byte(0x41);
        let jumpi_looper = Address::repeat_byte(0x42);
        let parent_catcher = Address::repeat_byte(0x43);

        // 1. Tight UNCONDITIONAL `JUMP` (`0x56`) infinite loop:
        //    0x00: JUMPDEST
        //    0x01: PUSH1 0x00
        //    0x03: JUMP
        let jump_code = vec![0x5b, 0x60, 0x00, 0x56];
        let jump_bc = build_bytecode(jump_code).unwrap();
        let jump_ch = jump_bc.hash_slow();

        // 2. Tight CONDITIONAL `JUMPI` (`0x57`) loop:
        //    0x00: PUSH1 0
        //    0x02: JUMPDEST
        //    0x03: PUSH1 1
        //    0x05: ADD
        //    0x06: DUP1
        //    0x07: PUSH3 0x3d0900 (4_000_000)
        //    0x0b: GT
        //    0x0c: PUSH1 0x02
        //    0x0e: JUMPI
        //    0x0f: STOP
        let jumpi_code = vec![
            0x60, 0x00, 0x5b, 0x60, 0x01, 0x01, 0x80, 0x62, 0x3d, 0x09, 0x00, 0x11, 0x60, 0x02,
            0x57, 0x00,
        ];
        let jumpi_bc = build_bytecode(jumpi_code).unwrap();
        let jumpi_ch = jumpi_bc.hash_slow();

        // 3. Parent contract that `CALL`s `jump_looper` and catches sub-call failure (normally
        //    returning `Success` or `Revert` if sub-call ran out of gas!).
        //    CRITICAL RED-TEAM GUARD: When `cancel_flag` halts the sub-call, `CancelAwareMainnetHandler`
        //    MUST abort immediately with `cancelled = true` and NEVER let the parent return `Success`
        //    or `Revert`!
        //    CALL(gas=10_000_000, addr=jump_looper, val=0, inOff=0, inSize=0, outOff=0, outSize=0)
        //    POP ; PUSH1 0x00 ; PUSH1 0x00 ; REVERT  (would revert if parent resumed!)
        let mut parent_code = Vec::new();
        parent_code.extend_from_slice(&[0x60, 0x00, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00]);
        parent_code.push(0x73); // PUSH20 jump_looper
        parent_code.extend_from_slice(jump_looper.as_slice());
        parent_code.extend_from_slice(&[0x62, 0x98, 0x96, 0x80]); // PUSH3 10_000_000
        parent_code.push(0xf1); // CALL
        parent_code.extend_from_slice(&[0x50, 0x60, 0x00, 0x60, 0x00, 0xfd]); // POP; REVERT(0,0)
        let parent_bc = build_bytecode(parent_code).unwrap();
        let parent_ch = parent_bc.hash_slow();

        let core = Arc::new(RevmCoreInner::new_memory_only_inproc(2).unwrap());
        core.state_db().seed_verified_block_state(
            parent_num,
            parent_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    weth,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    jump_looper,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: jump_ch,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    jumpi_looper,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: jumpi_ch,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    parent_catcher,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: parent_ch,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![((weth, U256::ZERO), U256::from(1_000_000u64))],
            vec![(jump_ch, jump_bc), (jumpi_ch, jumpi_bc), (parent_ch, parent_bc)],
            &[],
        );

        // Part A: Direct `CancelAwareMainnetHandler` preemption latency on a dedicated OS thread
        // (zero `HOT_POOL` queueing noise from parallel unit tests) — MUST halt ALL THREE tight
        // loops in strictly `< 0.5 ms` (`500 µs`) with dedicated `R3aCancelError::Cancelled`!
        let mode = core.state_db().verify_tip_for_parent(parent_hash).unwrap();
        let empty_l0 = Arc::new(L0Overlay::default());
        for (label, target) in [
            ("unconditional_JUMP", jump_looper),
            ("conditional_JUMPI", jumpi_looper),
            ("nested_CALL_catching_JUMP_loop", parent_catcher),
        ] {
            let cancel_flag = Arc::new(AtomicBool::new(false));
            let started_flag = Arc::new(AtomicBool::new(false));
            let core_w = Arc::clone(&core);
            let mode_w = mode.clone();
            let l0_w = Arc::clone(&empty_l0);
            let cancel_w = Arc::clone(&cancel_flag);
            let started_w = Arc::clone(&started_flag);
            let handle = std::thread::spawn(move || {
                let view = core_w.state_db().view_with_verified_mode_tx_and_cache(
                    parent_hash,
                    mode_w,
                    l0_w.as_ref(),
                    None,
                    None,
                );
                let block_env = BlockEnv {
                    number: U256::from(parent_num + 1),
                    timestamp: U256::from(1_798_700_024u64),
                    gas_limit: 30_000_000,
                    basefee: 1_000_000_000,
                    ..Default::default()
                };
                let tx_env = TxEnv {
                    caller: owner,
                    kind: TxKind::Call(target),
                    gas_limit: 15_000_000,
                    gas_price: 1_000_000_000,
                    ..Default::default()
                };
                let profile = mainnet_profile(1_798_700_024).unwrap();
                let mut evm = build_r3a_reusable_evm(
                    WrapDatabaseRef(&view),
                    1,
                    &block_env,
                    profile,
                    Some(cancel_w.as_ref()),
                );
                evm.ctx.tx = tx_env;
                started_w.store(true, Ordering::Release);
                let res = CancelAwareMainnetHandler::default().run(&mut evm);
                (res, Instant::now())
            });
            while !started_flag.load(Ordering::Acquire) {
                std::hint::spin_loop();
            }
            std::thread::sleep(Duration::from_millis(2));
            let t_cancel = Instant::now();
            cancel_flag.store(true, Ordering::Release);
            let (res, finished_at) = handle.join().unwrap();
            let latency = finished_at.saturating_duration_since(t_cancel);
            assert!(
                matches!(res, Err(R3aCancelError::Cancelled)),
                "direct {label}: MUST return R3aCancelError::Cancelled, got {res:?}"
            );
            assert!(
                latency < Duration::from_micros(500),
                "direct {label}: cancel latency {latency:?} exceeded 0.5 ms!"
            );
        }

        // Part B: Full end-to-end `run_r3a_sizing_inproc_with_cancel` across ALL THREE loops —
        // MUST return dedicated cancelled outcome, NEVER `Revert` or `OutOfGas`!
        for (label, target) in [
            ("unconditional_JUMP", jump_looper),
            ("conditional_JUMPI", jumpi_looper),
            ("nested_CALL_catching_JUMP_loop", parent_catcher),
        ] {
            let req = WireMdbxR3aReq {
                chain_id: 1,
                parent_hash,
                target_env: WireTargetEnv {
                    number: parent_num + 1,
                    timestamp: 1_798_700_024,
                    gas_limit: 30_000_000,
                    base_fee_per_gas: 1_000_000_000,
                    fee_recipient: Address::ZERO,
                    prevrandao: Some(B256::ZERO),
                    excess_blob_gas: 0,
                },
                blob_base_fee: None,
                required_code_bundle_ids: Vec::new(),
                state_overrides: Vec::new(),
                cycles: vec![WireMdbxR3aCycleInput {
                    id: Some(label.to_string()),
                    profit_token: weth,
                    executor: target,
                    owner,
                    pre_balance_slot: Some(U256::ZERO),
                    gas_limit: 15_000_000,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    max_amount_in: None,
                    state_overrides: Vec::new(),
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    body: WireMdbxR3aCycleBody::ExplicitCalls(vec![WireR3aExplicitCall {
                        amount: Some(WireR3aAmount::U256(U256::from(1u64))),
                        value: None,
                        gas_limit: None,
                        gas_price: None,
                        data: Bytes::new(),
                    }]),
                }],
                max_threads: Some(1),
                deadline_ms_from_now: Some(30_000),
                two_stage: None,
            };

            let cancel_flag = Arc::new(AtomicBool::new(false));
            let started_flag = Arc::new(AtomicBool::new(false));
            let core_w = Arc::clone(&core);
            let cancel_w = Arc::clone(&cancel_flag);
            let started_w = Arc::clone(&started_flag);
            let handle = std::thread::spawn(move || {
                started_w.store(true, Ordering::Release);
                let resp = core_w
                    .run_r3a_sizing_inproc_with_cancel(&req, Some(cancel_w.as_ref()))
                    .expect("cancelled R3a must return Ok(cancelled=true)");
                (resp, Instant::now())
            });
            while !started_flag.load(Ordering::Acquire) {
                std::hint::spin_loop();
            }
            std::thread::sleep(Duration::from_millis(2));
            let t_cancel = Instant::now();
            cancel_flag.store(true, Ordering::Release);
            let (resp, finished_at) = handle.join().unwrap();
            let latency = finished_at.saturating_duration_since(t_cancel);

            assert!(
                resp.cancelled && !resp.ok,
                "{label}: MUST return dedicated cancelled outcome, never Revert/OutOfGas! got {resp:?}"
            );
            assert_eq!(resp.fallback_reason.as_deref(), Some("cancelled"));
            assert!(
                resp.cycles.is_empty(),
                "{label}: cancelled batch must not emit polluted Revert/OutOfGas cycle outcomes"
            );
            assert!(
                latency < Duration::from_millis(25),
                "{label}: end-to-end cancel latency {latency:?} exceeded 25 ms!"
            );
        }
    }

    #[test]
    fn c11_cancel_aware_handler_zero_wei_exact_parity_vs_cancel_check_inspector() {
        // Direct differential parity comparing `CancelAwareMainnetHandler` (zero-Inspector,
        // wrapped JUMP+JUMPI + reused `R3aEvm` + `WrapDatabaseRef`) vs legacy `CancelCheckInspector`
        // across: (1) profitable WETH swap with loops + SSTORE, (2) authentic Revert,
        // (3) Halt/OOG, (4) non-WETH `pre_balance_slot = None` `balanceOf` fallback!
        let parent_num = 26_721_100u64;
        let parent_hash = B256::repeat_byte(0x92);
        let owner = Address::repeat_byte(0x11);
        let executor = Address::repeat_byte(0x22);
        let token = Address::repeat_byte(0x33);

        // Mock ERC20 token:
        // - If selector == 0x70a08231 (`balanceOf`): RETURN(SLOAD(0))
        // - Else: SSTORE(0, SLOAD(0) + CALLDATALOAD(0)); RETURN(SLOAD(0))
        let mut token_code = Vec::new();
        // PUSH1 0 ; CALLDATALOAD ; PUSH1 0xe0 ; SHR ; PUSH4 0x70a08231 ; EQ ; PUSH1 0x20 ; JUMPI
        token_code.extend_from_slice(&[
            0x60, 0x00, 0x35, 0x60, 0xe0, 0x1c, 0x63, 0x70, 0xa0, 0x82, 0x31, 0x14, 0x60, 0x20,
            0x57,
        ]);
        // Non-balanceOf: SSTORE(0, SLOAD(0) + CALLDATALOAD(0)); MSTORE(0, SLOAD(0)); RETURN(0, 32)
        // offset = 15 (0x0f)
        token_code.extend_from_slice(&[
            0x60, 0x00, 0x54, 0x60, 0x00, 0x35, 0x01, 0x80, 0x60, 0x00, 0x55, 0x60, 0x00, 0x52,
            0x60, 0x20, 0x60, 0x00, 0xf3,
        ]);
        // Pad to offset 0x20 (32) if needed: 15 + 19 = 34 -> patch JUMPI target to 34 (0x22)!
        assert_eq!(token_code.len(), 34);
        token_code[13] = 0x22;
        // 0x22: JUMPDEST ; PUSH1 0 ; SLOAD ; PUSH1 0 ; MSTORE ; PUSH1 32 ; PUSH1 0 ; RETURN
        token_code.extend_from_slice(&[0x5b, 0x60, 0x00, 0x54, 0x60, 0x00, 0x52, 0x60, 0x20, 0x60, 0x00, 0xf3]);

        // Executor contract:
        // - calldata[0..32] == 0 -> REVERT(0, 0)
        // - calldata[0..32] == 999 -> INVALID (Halt)
        // - else: runs a 20-iter JUMP/JUMPI loop, then CALLs `token` passing calldata[0..32] to credit balance!
        let mut exec_code = Vec::new();
        // Check == 0 -> REVERT
        exec_code.extend_from_slice(&[0x60, 0x00, 0x35, 0x15, 0x60, 0x00, 0x57]); // patch [5] = rev_off
        let rev_patch_idx = 5;
        // Check == 999 (0x03e7) -> INVALID
        exec_code.extend_from_slice(&[0x60, 0x00, 0x35, 0x61, 0x03, 0xe7, 0x14, 0x60, 0x00, 0x57]);
        let inv_patch_idx = exec_code.len() - 2;
        // Small loop of 20 iterations exercising BOTH JUMPI & JUMP
        exec_code.extend_from_slice(&[0x60, 0x00]); // counter = 0
        let loop_head = exec_code.len() as u8;
        exec_code.extend_from_slice(&[0x5b, 0x60, 0x01, 0x01, 0x80, 0x60, 0x14, 0x11]); // JUMPDEST; +1; DUP1; 20 > counter?
        let loop_exit_patch = exec_code.len() + 1;
        exec_code.extend_from_slice(&[0x60, 0x00, 0x57]); // if 20 > counter jump to next? Wait: GT pops a=20, b=counter -> 20>counter
        // Actually use LT: if counter < 20 -> continue via JUMP!
        exec_code[loop_exit_patch - 2] = 0x10; // LT: 20 < counter (0 when counter<=20, 1 when counter>20) -> jump to exit!
        exec_code.extend_from_slice(&[0x60, loop_head, 0x56]); // unconditional JUMP back to loop_head!
        let after_loop = exec_code.len() as u8;
        exec_code[loop_exit_patch] = after_loop;
        exec_code.push(0x5b); // JUMPDEST (after_loop)
        exec_code.push(0x50); // POP counter
        // Copy calldata[0..32] to memory[0..32] and CALL `token`
        exec_code.extend_from_slice(&[0x60, 0x00, 0x35, 0x60, 0x00, 0x52]);
        exec_code.extend_from_slice(&[
            0x60, 0x20, // retSize
            0x60, 0x00, // retOff
            0x60, 0x20, // argSize
            0x60, 0x00, // argOff
            0x60, 0x00, // value
        ]);
        exec_code.push(0x73); // PUSH20 token
        exec_code.extend_from_slice(token.as_slice());
        exec_code.extend_from_slice(&[0x62, 0x03, 0x0d, 0x40, 0xf1]); // PUSH3 200_000 ; CALL
        exec_code.extend_from_slice(&[0x50, 0x60, 0x20, 0x60, 0x00, 0xf3]); // POP; RETURN(0, 32)
        // rev_off:
        let rev_off = exec_code.len() as u8;
        exec_code[rev_patch_idx] = rev_off;
        exec_code.extend_from_slice(&[0x5b, 0x60, 0x00, 0x60, 0x00, 0xfd]); // JUMPDEST; REVERT(0,0)
        // inv_off:
        let inv_off = exec_code.len() as u8;
        exec_code[inv_patch_idx] = inv_off;
        exec_code.extend_from_slice(&[0x5b, 0xfe]); // JUMPDEST; INVALID

        let token_bc = build_bytecode(token_code).unwrap();
        let token_ch = token_bc.hash_slow();
        let exec_bc = build_bytecode(exec_code).unwrap();
        let exec_ch = exec_bc.hash_slow();

        let core = RevmCoreInner::new_memory_only_inproc(2).unwrap();
        core.state_db().seed_verified_block_state(
            parent_num,
            parent_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    token,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: token_ch,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    executor,
                    Some(AccountInfo {
                        balance: U256::from(777u64),
                        nonce: 1,
                        code_hash: exec_ch,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![((token, U256::ZERO), U256::from(1_000_000u64))],
            vec![(token_ch, token_bc), (exec_ch, exec_bc)],
            &[],
        );

        let target_env = WireTargetEnv {
            number: parent_num + 1,
            timestamp: 1_798_700_024,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::repeat_byte(0xf1),
            prevrandao: Some(B256::ZERO),
            excess_blob_gas: 0,
        };
        let (block_env, profile) = build_block_env_wire(&target_env, None).unwrap();
        let never_cancel = AtomicBool::new(false);

        let cases: Vec<(&str, U256, Option<U256>)> = vec![
            ("weth_slot_success_1", U256::from(12_345u64), Some(U256::ZERO)),
            ("non_weth_balanceOf_fallback", U256::from(54_321u64), None),
            ("authentic_revert", U256::ZERO, Some(U256::ZERO)),
            ("invalid_opcode_halt", U256::from(999u64), Some(U256::ZERO)),
        ];

        // Run all 4 cases through BOTH our new `R3aFrameSession` (reused zero-Inspector EVM)
        // AND legacy `CancelCheckInspector` (`evm.inspect_tx`) and assert 0-wei exact bit parity!
        let session = core
            .open_r3a_frame_session(
                1,
                parent_hash,
                &target_env,
                None,
                &[],
                &[],
                Some(owner),
            )
            .unwrap();
        assert_eq!(
            session.owner_eth_balance_wei(),
            Some(U256::from(10_000_000_000_000_000_000u128))
        );

        for (label, arg, slot_opt) in cases {
            let cd = Bytes::copy_from_slice(&arg.to_be_bytes::<32>());
            let req = WireMdbxR3aReq {
                chain_id: 1,
                parent_hash,
                target_env: target_env.clone(),
                blob_base_fee: None,
                required_code_bundle_ids: Vec::new(),
                state_overrides: Vec::new(),
                cycles: vec![WireMdbxR3aCycleInput {
                    id: Some(label.to_string()),
                    profit_token: token,
                    executor,
                    owner,
                    pre_balance_slot: slot_opt,
                    gas_limit: 500_000,
                    gas_price: Some(1_000_000_000),
                    value: U256::ZERO,
                    max_amount_in: None,
                    state_overrides: Vec::new(),
                    conflict_resources: Vec::new(),
                    run_full_coarse_grid: None,
                    body: WireMdbxR3aCycleBody::ExplicitCalls(vec![WireR3aExplicitCall {
                        amount: Some(WireR3aAmount::U256(arg)),
                        value: None,
                        gas_limit: None,
                        gas_price: None,
                        data: cd.clone(),
                    }]),
                }],
                max_threads: Some(1),
                deadline_ms_from_now: Some(30_000),
                two_stage: None,
            };

            let fast_resp = core
                .verify_final_tx_on_session(&session, &req, Some(&never_cancel))
                .unwrap();
            let fast_trial = &fast_resp.r3a.cycles[0].trials[0];

            // Reference run via legacy `CancelCheckInspector` + `CacheDB`
            let l0 = L0Overlay::new();
            let view = core.state_db().view(parent_hash, &l0).unwrap();
            let mut ref_db = CacheDB::new(view);
            let pre_bal = read_profit_token_balance_generic(
                &mut ref_db,
                1,
                &block_env,
                profile,
                token,
                executor,
                owner,
                slot_opt,
            )
            .unwrap();
            let tx = TxEnv::builder()
                .tx_type(Some(0))
                .caller(owner)
                .to(executor)
                .gas_limit(500_000)
                .gas_price(1_000_000_000)
                .gas_priority_fee(None)
                .value(U256::ZERO)
                .data(cd.clone())
                .chain_id(Some(1))
                .build_fill();
            let ctx = Context::mainnet()
                .modify_cfg_chained(|cfg| {
                    cfg.chain_id = 1;
                    cfg.set_spec_and_mainnet_gas_params(profile.spec);
                    cfg.blob_base_fee_update_fraction = Some(profile.blob_fraction);
                    cfg.max_blobs_per_tx = Some(if profile.spec == SpecId::OSAKA { 6 } else { 9 });
                    cfg.disable_eip3607 = true;
                    cfg.disable_nonce_check = true;
                    cfg.tx_chain_id_check = false;
                })
                .with_block(block_env.clone())
                .with_db(&mut ref_db);
            let mut inspector = CancelCheckInspector::new(&never_cancel);
            let mut ref_evm = ctx.build_mainnet_with_inspector(&mut inspector);
            let ref_res = ref_evm.inspect_tx(tx).unwrap();
            drop(ref_evm);

            let fast_ex = fast_trial.exec.as_ref().expect("exec present");
            assert_eq!(
                fast_ex.gas_used,
                ref_res.result.tx_gas_used(),
                "{label}: gas_used mismatch vs CancelCheckInspector"
            );
            assert_eq!(fast_ex.pre_balance, pre_bal, "{label}: pre_balance mismatch");
            match &ref_res.result {
                ExecutionResult::Success { output, .. } => {
                    assert!(fast_ex.status_ok, "{label}: expected status_ok");
                    assert_eq!(fast_ex.return_data, output.data().clone());
                    ref_db.commit(ref_res.state);
                    let ref_post = read_profit_token_balance_generic(
                        &mut ref_db,
                        1,
                        &block_env,
                        profile,
                        token,
                        executor,
                        owner,
                        slot_opt,
                    )
                    .unwrap();
                    assert_eq!(
                        fast_ex.post_balance, ref_post,
                        "{label}: 0-wei post_balance mismatch vs CancelCheckInspector"
                    );
                    assert_eq!(fast_ex.gross_profit_abs, arg);
                    assert!(!fast_ex.gross_profit_negative);
                    assert!(fast_resp.eth_balances.is_some());
                }
                ExecutionResult::Revert { output, .. } => {
                    assert!(!fast_ex.status_ok);
                    assert_eq!(fast_ex.return_data, output.clone());
                    assert_eq!(fast_ex.error.as_deref(), Some("revert"));
                }
                ExecutionResult::Halt { reason, .. } => {
                    assert!(!fast_ex.status_ok);
                    assert_eq!(fast_ex.error.as_deref(), Some(format!("halt: {reason:?}").as_str()));
                }
            }
        }
    }

    #[test]
    fn c11_r2_run_dirty_edges_inproc_with_cancel_preserves_partial_witnesses_and_direct_state_diff() {
        let parent_num = 26_721_200u64;
        let parent_hash = B256::repeat_byte(0x93);
        let owner = Address::repeat_byte(0x11);
        let pool = Address::repeat_byte(0x55);

        // Pool bytecode: SLOAD(0), run ~20k loop iters so mid-batch cancel reliably fires between edges,
        // then RETURN(SLOAD(0) + CALLDATALOAD(0)).
        let mut code = Vec::new();
        code.extend_from_slice(&[0x60, 0x00]); // counter = 0
        let head = code.len() as u8;
        code.extend_from_slice(&[0x5b, 0x60, 0x01, 0x01, 0x80, 0x61, 0x4e, 0x20, 0x10]); // 20_000 < counter
        let exit_patch = code.len() + 1;
        code.extend_from_slice(&[0x60, 0x00, 0x57, 0x60, head, 0x56]);
        let after = code.len() as u8;
        code[exit_patch] = after;
        code.extend_from_slice(&[
            0x5b, 0x50, 0x60, 0x00, 0x54, 0x60, 0x00, 0x35, 0x01, 0x60, 0x00, 0x52, 0x60, 0x20,
            0x60, 0x00, 0xf3,
        ]);
        let bc = build_bytecode(code).unwrap();
        let ch = bc.hash_slow();

        let core = Arc::new(RevmCoreInner::new_memory_only_inproc(2).unwrap());
        core.state_db().seed_verified_block_state(
            parent_num,
            parent_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: ch,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            vec![((pool, U256::ZERO), U256::from(100u64))],
            vec![(ch, bc)],
            &[],
        );

        let edges: Vec<WireMdbxDirtyEdgeInput> = (0u64..40)
            .map(|i| WireMdbxDirtyEdgeInput {
                id: Some(format!("edge-{i}")),
                from: owner,
                to: pool,
                data: Bytes::copy_from_slice(&U256::from(i).to_be_bytes::<32>()),
                value: U256::ZERO,
                gas_limit: 5_000_000,
                gas_price: Some(1_000_000_000),
                recorder: None,
                recorder_code_bundle_id: None,
                extra_overrides: Vec::new(),
            })
            .collect();

        let base_req = WireMdbxDirtyEdgeReq {
            chain_id: 1,
            parent_hash,
            target_env: WireTargetEnv {
                number: parent_num + 1,
                timestamp: 1_798_700_024,
                gas_limit: 30_000_000,
                base_fee_per_gas: 1_000_000_000,
                fee_recipient: Address::repeat_byte(0xf2),
                prevrandao: Some(B256::ZERO),
                excess_blob_gas: 0,
            },
            blob_base_fee: None,
            required_code_bundle_ids: Vec::new(),
            shared_state_overrides: Vec::new(),
            default_recorder_code_bundle_id: None,
            harness_addresses: vec![owner],
            edges,
            max_threads: Some(1),
            deadline_ms_from_now: Some(30_000),
            skip_witness: false,
            touched_accounts_aware: true,
        };

        // 1. Pre-cancelled returns immediately with empty results.
        let pre = AtomicBool::new(true);
        let pre_resp = core
            .run_dirty_edges_inproc_with_cancel(&base_req, Some(&pre))
            .unwrap();
        assert!(pre_resp.cancelled && !pre_resp.ok);
        assert!(pre_resp.results.is_empty());

        // 2. Direct `CanonicalStateDiff` path matches `WireMdbxAccountOverride` path bit-for-bit!
        let mut diff = CanonicalStateDiff::default();
        diff.accounts.entry(pool).or_default().slots.insert(
            B256::ZERO,
            B256::from(U256::from(5_000u64).to_be_bytes::<32>()),
        );
        let mut short_req = base_req.clone();
        short_req.edges.truncate(3);
        let direct_resp = core
            .run_dirty_edges_inproc_with_state_diff_and_cancel(&short_req, Some(&diff), None)
            .unwrap();
        assert!(direct_resp.ok && !direct_resp.cancelled);
        assert_eq!(direct_resp.results.len(), 3);
        for (i, det) in direct_resp.results.iter().enumerate() {
            assert!(det.wire.ok && det.wire.status_ok);
            assert_eq!(
                U256::from_be_slice(det.wire.return_data.as_ref()),
                U256::from(5_000u64 + i as u64)
            );
            assert_eq!(det.wire.witnessed_slots, vec![(pool, B256::ZERO)]);
            assert_eq!(det.touched_accounts, vec![pool]);
        }

        // 3. Mid-batch cancellation stops early AND preserves already-completed witnesses!
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let started = Arc::new(AtomicBool::new(false));
        let core_w = Arc::clone(&core);
        let cancel_w = Arc::clone(&cancel_flag);
        let started_w = Arc::clone(&started);
        let req_w = base_req.clone();
        let handle = std::thread::spawn(move || {
            started_w.store(true, Ordering::Release);
            core_w
                .run_dirty_edges_inproc_with_cancel(&req_w, Some(cancel_w.as_ref()))
                .unwrap()
        });
        while !started.load(Ordering::Acquire) {
            std::hint::spin_loop();
        }
        std::thread::sleep(Duration::from_millis(3));
        cancel_flag.store(true, Ordering::Release);
        let partial = handle.join().unwrap();
        assert!(partial.cancelled && !partial.ok);
        assert_eq!(partial.fallback_reason.as_deref(), Some("cancelled"));
        if !partial.results.is_empty() {
            assert_eq!(partial.results.len(), base_req.edges.len());
            let completed = partial.results.iter().filter(|d| d.wire.ok).count();
            let unstarted = partial
                .results
                .iter()
                .filter(|d| !d.wire.ok && d.wire.error.as_deref() == Some("cancelled"))
                .count();
            assert!(
                completed >= 1 && unstarted >= 1,
                "expected partial completion + early cancel, got completed={completed}, unstarted={unstarted}"
            );
            for (idx, det) in partial.results.iter().enumerate() {
                if det.wire.ok {
                    assert_eq!(
                        U256::from_be_slice(det.wire.return_data.as_ref()),
                        U256::from(100u64 + idx as u64)
                    );
                    assert_eq!(det.wire.witnessed_slots, vec![(pool, B256::ZERO)]);
                    assert_eq!(det.touched_accounts, vec![pool]);
                }
            }
        }
    }

    #[test]
    fn c11_r3a_frame_session_reuses_snapshot_pre_balances_and_owner_eth_across_stages_and_parallel_verify() {
        let dir = make_temp_mdbx("c11_r3a_frame_session");
        let tip_block = 26_721_500u64;
        let tip_hash = B256::repeat_byte(0x95);
        let owner = Address::repeat_byte(0x11);
        let executor = Address::repeat_byte(0x22);
        let weth = Address::repeat_byte(0xc0);
        let owner_eth = U256::from(7_123_456_789_012_345_678u128);

        // Mock WETH token: SSTORE(0, SLOAD(0) + CALLDATALOAD(0)); RETURN(SLOAD(0))
        let weth_code = vec![
            0x60, 0x00, 0x54, // SLOAD(0)
            0x60, 0x00, 0x35, // CALLDATALOAD(0)
            0x01, // ADD
            0x80, // DUP1
            0x60, 0x00, 0x55, // SSTORE(0, new)
            0x60, 0x00, 0x52, // MSTORE(0, new)
            0x60, 0x20, 0x60, 0x00, 0xf3, // RETURN(0, 32)
        ];
        let weth_ch = keccak256(&weth_code);

        // Executor contract: reads own storage slot 7 (`bonus`) + CALLDATALOAD(0), calls `weth`
        // with `profit = CALLDATALOAD(0) + SLOAD(7)` so Coarse warms both `weth` and `executor`
        // slots/bytecodes into `FrameReadSnapshot`, then Fine and parallel Settlement hit 0 L2 reads!
        let mut exec_code = Vec::new();
        // MSTORE(0, CALLDATALOAD(0) + SLOAD(7))
        exec_code.extend_from_slice(&[0x60, 0x00, 0x35, 0x60, 0x07, 0x54, 0x01, 0x60, 0x00, 0x52]);
        // CALL(gas=100000, addr=weth, val=0, inOff=0, inSize=32, outOff=0, outSize=32)
        exec_code.extend_from_slice(&[0x60, 0x20, 0x60, 0x00, 0x60, 0x20, 0x60, 0x00, 0x60, 0x00]);
        exec_code.push(0x73);
        exec_code.extend_from_slice(weth.as_slice());
        exec_code.extend_from_slice(&[0x62, 0x01, 0x86, 0xa0, 0xf1, 0x50]);
        // RETURN(0, 32)
        exec_code.extend_from_slice(&[0x60, 0x20, 0x60, 0x00, 0xf3]);
        let exec_ch = keccak256(&exec_code);

        {
            let env = Environment::builder().set_max_dbs(16).open(&dir).unwrap();
            let tx = env.begin_rw_sync().unwrap();
            let db_ha = tx
                .create_db(Some("HashedAccounts"), DatabaseFlags::empty())
                .unwrap();
            let db_hs = tx
                .create_db(Some("HashedStorages"), DatabaseFlags::DUP_SORT)
                .unwrap();
            let db_bc = tx
                .create_db(Some("Bytecodes"), DatabaseFlags::empty())
                .unwrap();
            let db_hn = tx
                .create_db(Some("HeaderNumbers"), DatabaseFlags::empty())
                .unwrap();
            let db_cs = tx
                .create_db(Some("ChainState"), DatabaseFlags::empty())
                .unwrap();
            let db_sc = tx
                .create_db(Some("StageCheckpoints"), DatabaseFlags::empty())
                .unwrap();

            tx.put(
                db_ha,
                keccak256(owner.as_slice()).as_slice(),
                &encode_compact_account(&RethAccount {
                    nonce: 3,
                    balance: owner_eth,
                    code_hash: KECCAK_EMPTY,
                }),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_ha,
                keccak256(weth.as_slice()).as_slice(),
                &encode_compact_account(&RethAccount {
                    nonce: 1,
                    balance: U256::ZERO,
                    code_hash: weth_ch,
                }),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_ha,
                keccak256(executor.as_slice()).as_slice(),
                &encode_compact_account(&RethAccount {
                    nonce: 1,
                    balance: U256::ZERO,
                    code_hash: exec_ch,
                }),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_hs,
                keccak256(weth.as_slice()).as_slice(),
                &encode_compact_storage_entry(
                    &keccak256(U256::ZERO.to_be_bytes::<32>()).0,
                    U256::from(1_000_000u64),
                ),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_hs,
                keccak256(executor.as_slice()).as_slice(),
                &encode_compact_storage_entry(
                    &keccak256(U256::from(7u64).to_be_bytes::<32>()).0,
                    U256::from(250u64),
                ),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_bc,
                weth_ch.as_slice(),
                &encode_compact_bytecode(&weth_code),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_bc,
                exec_ch.as_slice(),
                &encode_compact_bytecode(&exec_code),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(
                db_hn,
                tip_hash.as_slice(),
                &tip_block.to_le_bytes(),
                WriteFlags::empty(),
            )
            .unwrap();
            tx.put(db_cs, &[1u8], &tip_block.to_le_bytes(), WriteFlags::empty())
                .unwrap();
            let bn_be = tip_block.to_be_bytes();
            let nz = bn_be.iter().position(|&b| b != 0).unwrap();
            let mut fin = vec![(8 - nz) as u8];
            fin.extend_from_slice(&bn_be[nz..]);
            tx.put(db_sc, b"Finish", &fin, WriteFlags::empty()).unwrap();
            tx.commit().unwrap();
        }

        // Disable L1 cache so L2 MDBX read savings come strictly from `R3aFrameSession`'s
        // merged `Arc<FrameReadSnapshot>` + precomputed `pre_balances`!
        let cfg = StateDbConfig {
            l1_max_accounts: 0,
            l1_max_slots: 0,
            ..Default::default()
        };
        let state_db = Arc::new(StateDb::open_mdbx(&dir, MdbxOpenMode::ReadOnlyMmap, cfg).unwrap());
        let core = RevmCoreInner::new(state_db, 4).unwrap();

        let target_env = WireTargetEnv {
            number: tip_block + 1,
            timestamp: 1_798_700_024,
            gas_limit: 30_000_000,
            base_fee_per_gas: 1_000_000_000,
            fee_recipient: Address::ZERO,
            prevrandao: Some(B256::ZERO),
            excess_blob_gas: 0,
        };

        let make_req = |amounts: &[u64]| WireMdbxR3aReq {
            chain_id: 1,
            parent_hash: tip_hash,
            target_env: target_env.clone(),
            blob_base_fee: None,
            required_code_bundle_ids: Vec::new(),
            state_overrides: Vec::new(),
            cycles: vec![WireMdbxR3aCycleInput {
                id: Some("session-cycle".to_string()),
                profit_token: weth,
                executor,
                owner,
                pre_balance_slot: Some(U256::ZERO),
                gas_limit: 500_000,
                gas_price: Some(1_000_000_000),
                value: U256::ZERO,
                max_amount_in: None,
                state_overrides: Vec::new(),
                conflict_resources: Vec::new(),
                run_full_coarse_grid: None,
                body: WireMdbxR3aCycleBody::ExplicitCalls(
                    amounts
                        .iter()
                        .map(|&a| WireR3aExplicitCall {
                            amount: Some(WireR3aAmount::U256(U256::from(a))),
                            value: None,
                            gas_limit: None,
                            gas_price: None,
                            data: Bytes::from(U256::from(a).to_be_bytes::<32>().to_vec()),
                        })
                        .collect(),
                ),
            }],
            max_threads: Some(2),
            deadline_ms_from_now: Some(10_000),
            two_stage: None,
        };

        // 1. Open ONE per-frame `R3aFrameSession` with `owner` ETH balance pre-read.
        let session = core
            .open_r3a_frame_session(
                1,
                tip_hash,
                &target_env,
                None,
                &[],
                &[],
                Some(owner),
            )
            .unwrap();
        assert!(session.is_ready());
        assert_eq!(session.owner_eth_balance_wei(), Some(owner_eth));

        // 2. Coarse stage on session populates `FrameReadSnapshot` + `pre_balances`.
        let coarse_req = make_req(&[1_000, 2_000, 3_000]);
        let coarse_session = core
            .run_r3a_sizing_on_session(&session, &coarse_req, None)
            .unwrap();
        assert!(coarse_session.ok);
        assert!(
            coarse_session.l2_mdbx_reads > 0,
            "Coarse stage should populate FrameReadSnapshot from MDBX"
        );

        // 3. Fine stage on SAME session MUST hit 0 L2 MDBX reads and match standalone bit-for-bit!
        let fine_req = make_req(&[2_500, 2_750, 3_250]);
        let fine_session = core
            .run_r3a_sizing_on_session(&session, &fine_req, None)
            .unwrap();
        assert!(fine_session.ok);
        assert_eq!(
            fine_session.l2_mdbx_reads, 0,
            "Fine stage MUST reuse FrameReadSnapshot + pre_balances with 0 L2 MDBX reads!"
        );

        // 4. Parallel Settlement `verify_final_tx_on_session` across 2 concurrent threads MUST
        //    both hit 0 L2 MDBX reads and match standalone `run_final_tx_verify_inproc_with_cancel`!
        let settle_req_a = make_req(&[3_250]);
        let settle_req_b = make_req(&[4_000]);
        let (ver_a, ver_b) = std::thread::scope(|s| {
            let h1 = s.spawn(|| {
                core.verify_final_tx_on_session(&session, &settle_req_a, None)
                    .unwrap()
            });
            let h2 = s.spawn(|| {
                core.verify_final_tx_on_session(&session, &settle_req_b, None)
                    .unwrap()
            });
            (h1.join().unwrap(), h2.join().unwrap())
        });
        assert!(ver_a.r3a.ok && ver_b.r3a.ok);
        assert_eq!(ver_a.r3a.l2_mdbx_reads, 0);
        assert_eq!(ver_b.r3a.l2_mdbx_reads, 0);
        assert_eq!(
            ver_a.eth_balances.as_ref().map(|e| e.pre_owner_eth),
            Some(owner_eth)
        );
        assert_eq!(
            ver_b.eth_balances.as_ref().map(|e| e.pre_owner_eth),
            Some(owner_eth)
        );

        // 5. Standalone `0 wei` exact parity check against `run_r3a_sizing_inproc` & `verify_final_tx`.
        let standalone_fine = core.run_r3a_sizing_inproc(&fine_req).unwrap();
        assert_eq!(fine_session.cycles.len(), standalone_fine.cycles.len());
        for (sc, lc) in fine_session.cycles.iter().zip(standalone_fine.cycles.iter()) {
            assert_eq!(sc.trials.len(), lc.trials.len());
            for (st, lt) in sc.trials.iter().zip(lc.trials.iter()) {
                assert_eq!(st.ok, lt.ok);
                assert_eq!(st.exec, lt.exec, "0 wei exact parity mismatch on fine trial");
                let exec = st.exec.as_ref().unwrap();
                let amt_u256 = match &st.amount {
                    WireR3aAmount::U256(v) => *v,
                    WireR3aAmount::Text(s) => U256::from_str_radix(s, 10).unwrap(),
                };
                let expected_gross = amt_u256 + U256::from(250u64);
                assert!(!exec.gross_profit_negative);
                assert_eq!(exec.gross_profit_abs, expected_gross);
            }
        }
        let standalone_ver = core
            .run_final_tx_verify_inproc_with_cancel(&settle_req_b, None)
            .unwrap();
        assert_eq!(ver_b.eth_balances, standalone_ver.eth_balances);
        assert_eq!(
            ver_b.r3a.cycles[0].trials[0].exec,
            standalone_ver.r3a.cycles[0].trials[0].exec
        );

        // 6. Cancelled `verify_final_tx_on_session` returns dedicated cancelled response.
        let cancelled_flag = AtomicBool::new(true);
        let cancelled_ver = core
            .verify_final_tx_on_session(&session, &settle_req_a, Some(&cancelled_flag))
            .unwrap();
        assert!(cancelled_ver.r3a.cancelled && !cancelled_ver.r3a.ok);
        assert_eq!(
            cancelled_ver.r3a.fallback_reason.as_deref(),
            Some("cancelled")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    static HOT_IN_FLIGHT_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn c12_0_bulk_deadline_exits_without_spin() {
        let _hot_test_lock = HOT_IN_FLIGHT_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let parent_num = 26_730_200u64;
        let parent_hash = B256::repeat_byte(0xc2);
        let owner = Address::repeat_byte(0x11);
        let pool = Address::repeat_byte(0x55);

        // Pool bytecode: SLOAD(CALLDATALOAD(0)) first so `state_db` L1 hit fires immediately at
        // edge start, then a brief ~15k loop so mid-batch HotInFlightGuard reliably intersects
        // between edges, then RETURN(32).
        let mut code = Vec::new();
        code.extend_from_slice(&[0x60, 0x00, 0x35, 0x54, 0x60, 0x00, 0x52]); // MSTORE(0, SLOAD(CALLDATALOAD(0)))
        code.extend_from_slice(&[0x60, 0x00]); // counter = 0
        let head = code.len() as u8;
        code.extend_from_slice(&[0x5b, 0x60, 0x01, 0x01, 0x80, 0x61, 0x3a, 0x98, 0x10]); // 15_000 < counter
        let exit_patch = code.len() + 1;
        code.extend_from_slice(&[0x60, 0x00, 0x57, 0x60, head, 0x56]);
        let after = code.len() as u8;
        code[exit_patch] = after;
        code.extend_from_slice(&[0x5b, 0x50, 0x60, 0x20, 0x60, 0x00, 0xf3]); // POP; RETURN(0, 32)
        let bc = build_bytecode(code).unwrap();
        let ch = bc.hash_slow();

        let num_edges = 64usize;
        let mut storages = Vec::with_capacity(num_edges);
        for i in 0..num_edges {
            storages.push(((pool, U256::from(i as u64)), U256::from(1_000u64 + i as u64)));
        }
        let core = Arc::new(RevmCoreInner::new_memory_only_inproc(2).unwrap());
        core.state_db().seed_verified_block_state(
            parent_num,
            parent_hash,
            vec![
                (
                    owner,
                    Some(AccountInfo {
                        balance: U256::from(10_000_000_000_000_000_000u128),
                        nonce: 1,
                        code_hash: KECCAK_EMPTY,
                        code: None,
                        account_id: None,
                    }),
                ),
                (
                    pool,
                    Some(AccountInfo {
                        balance: U256::ZERO,
                        nonce: 1,
                        code_hash: ch,
                        code: None,
                        account_id: None,
                    }),
                ),
            ],
            storages,
            vec![(ch, bc)],
            &[],
        );

        let edges: Vec<WireMdbxDirtyEdgeInput> = (0..num_edges)
            .map(|i| WireMdbxDirtyEdgeInput {
                id: Some(format!("bulk-edge-{i}")),
                from: owner,
                to: pool,
                data: Bytes::copy_from_slice(&U256::from(i as u64).to_be_bytes::<32>()),
                value: U256::ZERO,
                gas_limit: 5_000_000,
                gas_price: Some(1_000_000_000),
                recorder: None,
                recorder_code_bundle_id: None,
                extra_overrides: Vec::new(),
            })
            .collect();

        let make_bulk_req = |deadline_ms: Option<u64>| WireMdbxDirtyEdgeReq {
            chain_id: 1,
            parent_hash,
            target_env: WireTargetEnv {
                number: parent_num + 1,
                timestamp: 1_798_700_024,
                gas_limit: 30_000_000,
                base_fee_per_gas: 1_000_000_000,
                fee_recipient: Address::repeat_byte(0xf2),
                prevrandao: Some(B256::ZERO),
                excess_blob_gas: 0,
            },
            blob_base_fee: None,
            required_code_bundle_ids: Vec::new(),
            shared_state_overrides: Vec::new(),
            default_recorder_code_bundle_id: None,
            harness_addresses: vec![owner],
            edges: edges.clone(),
            max_threads: Some(1),
            deadline_ms_from_now: deadline_ms,
            skip_witness: true, // BULK path!
            touched_accounts_aware: false,
        };

        // 1. `pause_bulk_if_hot_in_flight` returns `true` promptly on expired deadline while hot is active.
        {
            let _hot = HotInFlightGuard::enter();
            let t0 = Instant::now();
            assert!(pause_bulk_if_hot_in_flight(Some(Instant::now())));
            assert!(t0.elapsed() < Duration::from_millis(50));

            let t1 = Instant::now();
            assert!(pause_bulk_if_hot_in_flight(Some(
                Instant::now() + Duration::from_millis(12)
            )));
            let elapsed = t1.elapsed();
            assert!(
                elapsed >= Duration::from_millis(10) && elapsed < Duration::from_millis(200),
                "pause_bulk_if_hot_in_flight should park cleanly until deadline without spinning, elapsed={elapsed:?}"
            );
        }

        // 2. Already-expired deadline (`0 ms`) with `HotInFlightGuard` active exits immediately
        //    with `deadline_expired` (NOT `cancelled`, ZERO busy-spin!).
        {
            let _hot = HotInFlightGuard::enter();
            let t0 = Instant::now();
            let resp = core
                .run_dirty_edges_inproc_with_state_diff_and_cancel(
                    &make_bulk_req(Some(0)),
                    None,
                    None,
                )
                .unwrap();
            let elapsed = t0.elapsed();
            assert!(
                elapsed < Duration::from_millis(200),
                "expired bulk batch with HotInFlightGuard must exit immediately, elapsed={elapsed:?}"
            );
            assert!(!resp.ok);
            assert!(
                !resp.cancelled,
                "deadline expiry MUST NOT be conflated with cancelled"
            );
            assert_eq!(resp.fallback_reason.as_deref(), Some("deadline_expired"));
            assert_eq!(resp.results.len(), num_edges);
            assert!(resp
                .results
                .iter()
                .all(|d| !d.wire.ok && d.wire.error.as_deref() == Some("deadline_expired")));
        }

        // 3. Partial completion + mid-batch `HotInFlightGuard` + short deadline (`45 ms`):
        //    `HotInFlightGuard` remains held UNTIL AFTER the bulk worker returns — proving ZERO
        //    livelock/spin, preservation of all completed slots, and exact `"deadline_expired"`
        //    classification (never `"cancelled"`).
        //    Retry briefly if an unrelated concurrent unit test held global `HOT_IN_FLIGHT`
        //    across the entire launch window before edge 0 could execute.
        {
            let mut verified_partial = false;
            for _attempt in 0..8 {
                let wait_idle_start = Instant::now();
                while is_hot_in_flight() && wait_idle_start.elapsed() < Duration::from_millis(250) {
                    std::thread::sleep(Duration::from_millis(2));
                }

                let baseline_hits = core.state_db().metrics.load_l1_hits();
                let core_w = Arc::clone(&core);
                let req_w = make_bulk_req(Some(45));
                let t0 = Instant::now();
                let handle = std::thread::spawn(move || {
                    core_w
                        .run_dirty_edges_inproc_with_state_diff_and_cancel(&req_w, None, None)
                        .unwrap()
                });

                // Edge 0 causes at most 4 L1 hits (`owner`, `pool`, `code`, `slot 0`), so hit #5
                // proves Edge 0 already completed and stored `slots[0]` before Edge 1 began!
                while core.state_db().metrics.load_l1_hits() < baseline_hits + 5
                    && t0.elapsed() < Duration::from_millis(35)
                {
                    std::thread::sleep(Duration::from_micros(200));
                }

                // Hold `HotInFlightGuard` across `handle.join()` — old code busy-spun FOREVER here!
                let hot_guard = HotInFlightGuard::enter();
                let partial = handle.join().unwrap();
                drop(hot_guard);
                let elapsed = t0.elapsed();

                assert!(
                    elapsed < Duration::from_millis(500),
                    "BULK batch must exit promptly on deadline while HotInFlightGuard is active, elapsed={elapsed:?}"
                );
                assert!(!partial.ok);
                assert!(
                    !partial.cancelled,
                    "deadline expiry MUST NOT set cancelled=true"
                );
                assert_eq!(partial.fallback_reason.as_deref(), Some("deadline_expired"));
                assert_eq!(partial.results.len(), num_edges);

                let completed = partial.results.iter().filter(|d| d.wire.ok).count();
                let expired = partial
                    .results
                    .iter()
                    .filter(|d| !d.wire.ok && d.wire.error.as_deref() == Some("deadline_expired"))
                    .count();
                let falsely_cancelled = partial
                    .results
                    .iter()
                    .filter(|d| d.wire.error.as_deref() == Some("cancelled"))
                    .count();
                assert_eq!(falsely_cancelled, 0);
                assert_eq!(completed + expired, num_edges);

                if completed >= 1 && expired >= 1 {
                    for (idx, det) in partial.results.iter().enumerate() {
                        if det.wire.ok {
                            assert!(det.wire.status_ok);
                            assert_eq!(
                                U256::from_be_slice(det.wire.return_data.as_ref()),
                                U256::from(1_000u64 + idx as u64)
                            );
                        }
                    }
                    verified_partial = true;
                    break;
                }
            }
            assert!(
                verified_partial,
                "expected partial completion + deadline_expired remainder within retry window"
            );
        }

        // 4. Contrast: `cancel_flag == true` classifies strictly as `"cancelled"` (NOT `"deadline_expired"`).
        {
            let cancel_flag = AtomicBool::new(true);
            let resp = core
                .run_dirty_edges_inproc_with_state_diff_and_cancel(
                    &make_bulk_req(Some(5_000)),
                    None,
                    Some(&cancel_flag),
                )
                .unwrap();
            assert!(!resp.ok);
            assert!(resp.cancelled);
            assert_eq!(resp.fallback_reason.as_deref(), Some("cancelled"));
        }
    }

    #[test]
    fn c12_1_thread_cpu_time_helper_and_bench() {
        // 1. Verify Linux `CLOCK_THREAD_CPUTIME_ID` helper returns `Some` and advances
        //    monotonically under real CPU work (and pure-safe `process_rss_kb` returns > 0).
        #[cfg(target_os = "linux")]
        {
            let rss_kb = process_rss_kb().expect("process_rss_kb must return Some on Linux");
            assert!(rss_kb > 0, "VmRSS must be > 0 KiB, got {rss_kb}");

            let t0 = thread_cpu_time_ns().expect("thread_cpu_time_ns must return Some on Linux");
            let mut acc: u64 = 1;
            for i in 1..=250_000u64 {
                acc = acc
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(i ^ 0x9e37_79b9_7f4a_7c15);
            }
            std::hint::black_box(acc);
            let t1 = thread_cpu_time_ns().expect("second thread_cpu_time_ns call");
            assert!(
                t1 > t0,
                "thread_cpu_time_ns must advance monotonically under CPU work: t0={t0}, t1={t1}"
            );

            // 2. Micro-benchmark 10,000 consecutive calls confirming low overhead.
            const ITERS: usize = 10_000;
            let wall_start = Instant::now();
            let mut prev = t1;
            for _ in 0..ITERS {
                let cur = std::hint::black_box(
                    thread_cpu_time_ns().expect("thread_cpu_time_ns bench call"),
                );
                assert!(
                    cur >= prev,
                    "thread_cpu_time_ns regressed: prev={prev} cur={cur}"
                );
                prev = cur;
            }
            let wall_elapsed = wall_start.elapsed();
            let ns_per_call = wall_elapsed.as_nanos() as f64 / (ITERS as f64);
            eprintln!(
                "[c12_1_bench] thread_cpu_time_ns: {ITERS} calls in {:?} ({ns_per_call:.1} ns/call), rss_kb={rss_kb}",
                wall_elapsed
            );
            // Generous CI bound (< 200 ms total, i.e., < 20 us/call even on noisy VMs; typically ~200-600 ns/call).
            assert!(
                wall_elapsed < Duration::from_millis(200),
                "thread_cpu_time_ns 10k bench exceeded 200ms budget: {wall_elapsed:?} ({ns_per_call:.1} ns/call)"
            );
        }

        // 3. Verify BatchExecAccumulator + WorkerCpuGuard + RevmCoreInner R2/R3a accounting totals.
        let batch_acc = BatchExecAccumulator::default();
        {
            let _guard = WorkerCpuGuard::enter(&batch_acc);
            let mut v = 0u64;
            for i in 1..=500_000u64 {
                v = v.wrapping_add(i.wrapping_mul(31));
            }
            std::hint::black_box(v);
            batch_acc.record_tx_open(Duration::from_micros(42));
        }
        let snap = batch_acc.snapshot();
        assert_eq!(snap.tx_open_count, 1);
        assert_eq!(snap.tx_open_us, 42);
        #[cfg(target_os = "linux")]
        assert!(
            snap.cpu_time_us > 0,
            "WorkerCpuGuard must record positive cpu_time_us under CPU work, got {snap:?}"
        );

        let core = RevmCoreInner::new_memory_only_inproc(2).expect("memory core");
        assert_eq!(core.r2_accounting_totals(), BatchExecAccounting::default());
        assert_eq!(core.r3a_accounting_totals(), BatchExecAccounting::default());
    }
}
