#![forbid(unsafe_code)]
#![allow(dead_code, clippy::too_many_arguments, clippy::type_complexity, clippy::needless_range_loop, clippy::needless_borrows_for_generic_args, clippy::assertions_on_constants)]
use std::cell::{Cell, RefCell};
use std::cmp::Ordering;
use std::collections::{HashSet, VecDeque};
use std::ops::Deref;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Arc, Condvar, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

use alloy_primitives::Address;
use mev_contracts::clock::RuntimeClock;
use mev_contracts::{ComputePoolError, ComputePoolKind, ComputePriorityTier, ComputeStage};
use mev_revm::{
    current_flat_exec_hint, is_current_thread_in_any_flat_pool, shared_flat_bulk_pool,
    shared_flat_hot_pool, FlatComputePool, FlatExecHint,
};
use num_bigint::BigUint;

use crate::joint_dfs::{
    fast_positive_ratio_float, validate_joint_options, CompactJointOverlaySlices, FxHashMap,
    FxHashSet, JointEdge, JointSessionReadSnapshot, JointSessionState, RouteKey, WordRange,
};
use crate::{
    above_spread, deadline_expired_with_clock, integer_bytes, route_key_bytes, EnumerationStats,
};

static TOTAL_BASE_DEEP_WAIT_US: AtomicU64 = AtomicU64::new(0);
static TOTAL_ENUM_WORKER_WAIT_US: AtomicU64 = AtomicU64::new(0);

thread_local! {
    static LAST_BASE_DEEP_WAIT_US: Cell<u64> = const { Cell::new(0) };
    static LAST_ENUM_WORKER_WAIT_US: Cell<u64> = const { Cell::new(0) };
}

#[inline]
fn record_base_deep_wait_us(wait_us: u64) {
    LAST_BASE_DEEP_WAIT_US.with(|c| c.set(c.get().saturating_add(wait_us)));
    TOTAL_BASE_DEEP_WAIT_US.fetch_add(wait_us, AtomicOrdering::Relaxed);
}

#[inline]
fn reset_last_enum_telemetry_counters() {
    LAST_BASE_DEEP_WAIT_US.with(|c| c.set(0));
    LAST_ENUM_WORKER_WAIT_US.with(|c| c.set(0));
}

#[inline]
fn record_enum_worker_wait_us(wait_us: u64) {
    LAST_ENUM_WORKER_WAIT_US.with(|c| c.set(c.get().saturating_add(wait_us)));
    TOTAL_ENUM_WORKER_WAIT_US.fetch_add(wait_us, AtomicOrdering::Relaxed);
}

/// Returns the accumulated `BaseDeepTargetBounds` single-flight wait duration (µs) observed
/// on the calling coordinator thread during the most recent enumeration call (`C12.2C`).
#[inline]
pub fn last_base_deep_wait_us() -> u64 {
    LAST_BASE_DEEP_WAIT_US.with(Cell::get)
}

/// Returns the accumulated `FlatComputePool` worker queue wait duration (µs) observed on the
/// calling coordinator thread during the most recent enumeration call (`C12.2C`).
#[inline]
pub fn last_enum_worker_wait_us() -> u64 {
    LAST_ENUM_WORKER_WAIT_US.with(Cell::get)
}

/// Process-wide cumulative `BaseDeepTargetBounds` single-flight wait duration (µs) (`C12.2C`).
#[inline]
pub fn total_base_deep_wait_us() -> u64 {
    TOTAL_BASE_DEEP_WAIT_US.load(AtomicOrdering::Relaxed)
}

/// Process-wide cumulative `FlatComputePool` enum worker queue wait duration (µs) (`C12.2C`).
#[inline]
pub fn total_enum_worker_wait_us() -> u64 {
    TOTAL_ENUM_WORKER_WAIT_US.load(AtomicOrdering::Relaxed)
}

/// Resolves the caller's thread-local [`FlatExecHint`] (preserving caller `tier` and
/// `stream_weight`), falling back to `FlatExecHint::r2()`, and upgrades `stage` to
/// [`ComputeStage::Enum`] (`C12.2C`).
#[inline]
fn resolve_enum_exec_hint() -> FlatExecHint {
    current_flat_exec_hint()
        .unwrap_or_else(FlatExecHint::r2)
        .with_stage(ComputeStage::Enum)
}

#[inline]
fn compute_deadline_instant(
    deadline_at_ms: f64,
    clock: Option<&dyn RuntimeClock>,
) -> Option<Instant> {
    if !deadline_at_ms.is_finite() {
        return None;
    }
    let now_ms = crate::now_unix_ms_with_clock(clock);
    let rem_ms = (deadline_at_ms - now_ms).clamp(0.0, 86_400_000.0);
    Instant::now().checked_add(Duration::from_secs_f64(rem_ms / 1000.0))
}

#[inline]
fn is_flat_nested_caller(pool: &Arc<FlatComputePool>) -> bool {
    pool.is_current_thread_in_pool() || is_current_thread_in_any_flat_pool()
}

#[cfg(test)]
#[inline]
fn record_last_closure_build_thread() {
    let name = std::thread::current().name().unwrap_or("").to_string();
    let cell = LAST_CLOSURE_BUILD_THREAD.get_or_init(|| Mutex::new(String::new()));
    *cell.lock().unwrap_or_else(|e| e.into_inner()) = name;
}

#[cfg(test)]
#[inline]
fn record_last_closure_query_thread() {
    let name = std::thread::current().name().unwrap_or("").to_string();
    let cell = LAST_CLOSURE_QUERY_THREAD.get_or_init(|| Mutex::new(String::new()));
    *cell.lock().unwrap_or_else(|e| e.into_inner()) = name;
}

/// Submits bounded flat chunks over `items` onto `pool` (returning deterministic input-ordered
/// `Vec<R>`), falling back to inline scheduler-free execution when the caller is ALREADY on a
/// flat worker thread (ZERO `NestedSubmissionForbidden`, ZERO `HOT=1, BULK=1` deadlock!).
#[allow(clippy::too_many_arguments)]
fn flat_map_items_on_pool<T, R, F>(
    pool: &Arc<FlatComputePool>,
    hint: FlatExecHint,
    label: &'static str,
    items: Vec<T>,
    chunk_size: usize,
    max_concurrency: usize,
    cancel_arc: Arc<AtomicBool>,
    external_cancel: Option<&AtomicBool>,
    deadline: Option<Instant>,
    record_enum_wait: bool,
    work_fn: F,
) -> std::result::Result<Vec<R>, String>
where
    T: Send + Sync + 'static,
    R: Send + 'static,
    F: Fn(usize, &T) -> R + Send + Sync + 'static,
{
    if external_cancel.is_some_and(|c| c.load(AtomicOrdering::Acquire)) {
        cancel_arc.store(true, AtomicOrdering::Release);
    }
    if cancel_arc.load(AtomicOrdering::Acquire) {
        return Err("cancelled".to_string());
    }
    if items.is_empty() {
        return Ok(Vec::new());
    }
    if is_flat_nested_caller(pool) {
        let mut out = Vec::with_capacity(items.len());
        for (idx, item) in items.iter().enumerate() {
            if external_cancel.is_some_and(|c| c.load(AtomicOrdering::Acquire))
                || cancel_arc.load(AtomicOrdering::Acquire)
            {
                cancel_arc.store(true, AtomicOrdering::Release);
                return Err("cancelled".to_string());
            }
            if deadline.is_some_and(|d| Instant::now() >= d) {
                break;
            }
            out.push(work_fn(idx, item));
        }
        return Ok(out);
    }

    let spec = hint
        .to_job_spec(label)
        .with_max_concurrency(max_concurrency.max(1));
    match pool.submit_flat_items_with_external_cancel(
        spec,
        items,
        chunk_size.max(1),
        Arc::clone(&cancel_arc),
        external_cancel,
        deadline,
        work_fn,
    ) {
        Ok(output) => {
            if record_enum_wait {
                record_enum_worker_wait_us(output.summary.worker_wait_us);
            }
            if output.summary.cancelled || cancel_arc.load(AtomicOrdering::Acquire) {
                return Err("cancelled".to_string());
            }
            Ok(output.results.into_iter().flatten().collect())
        }
        Err(ComputePoolError::Cancelled) => Err("cancelled".to_string()),
        Err(err) => Err(format!("flat compute pool error ({label}): {err:?}")),
    }
}

/// Executes contiguous flat range chunks `[0..total_units)` on `pool`, producing one
/// `CollectorOutput` per chunk in exact ascending chunk-index order (`0..num_chunks`) so
/// merging preserves 100% bit-exact deterministic candidate ordering across `1/2/4/8` threads.
#[allow(clippy::too_many_arguments)]
fn flat_run_collectors_on_pool<F>(
    pool: &Arc<FlatComputePool>,
    hint: FlatExecHint,
    label: &'static str,
    ctx: &Arc<ClosureQueryCtx>,
    total_units: usize,
    chunk_size: usize,
    max_concurrency: usize,
    external_cancel: Option<&AtomicBool>,
    work_fn: F,
) -> std::result::Result<Vec<CollectorOutput>, String>
where
    F: Fn(&mut LocalClosureCollector<'_>, usize) + Send + Sync + 'static,
{
    if external_cancel.is_some_and(|c| c.load(AtomicOrdering::Acquire)) {
        ctx.shared.cancel_flag.store(true, AtomicOrdering::Release);
    }
    if ctx.shared.cancel_flag.load(AtomicOrdering::Acquire) {
        return Err("cancelled".to_string());
    }
    if total_units == 0 {
        return Ok(Vec::new());
    }
    let step = chunk_size.max(1);
    if is_flat_nested_caller(pool) {
        #[cfg(test)]
        if pool.kind() == ComputePoolKind::Hot {
            record_last_closure_query_thread();
        }
        let mut local = LocalClosureCollector::new(ctx);
        for idx in 0..total_units {
            if external_cancel.is_some_and(|c| c.load(AtomicOrdering::Acquire))
                || ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
            {
                ctx.shared.cancel_flag.store(true, AtomicOrdering::Release);
                local.return_deep_scratch();
                return Err("cancelled".to_string());
            }
            if local.local_deadline_hit || ctx.check_deadline_now() {
                local.local_deadline_hit = true;
                break;
            }
            work_fn(&mut local, idx);
        }
        return Ok(vec![local.into_output()]);
    }

    let num_chunks = total_units.div_ceil(step);
    let slots: Arc<Vec<Mutex<Option<CollectorOutput>>>> =
        Arc::new((0..num_chunks).map(|_| Mutex::new(None)).collect());
    let slots_for_work = Arc::clone(&slots);
    let ctx_for_work = Arc::clone(ctx);
    let cancel_for_work = Arc::clone(&ctx.shared.cancel_flag);
    let deadline = ctx.deadline_instant;
    #[cfg(test)]
    let is_hot_pool = pool.kind() == ComputePoolKind::Hot;

    let spec = hint
        .to_job_spec(label)
        .with_max_concurrency(max_concurrency.max(1));
    let summary = match pool.submit_flat_range_with_external_cancel(
        spec,
        total_units,
        step,
        Arc::clone(&ctx.shared.cancel_flag),
        external_cancel,
        deadline,
        move |start, end| {
            #[cfg(test)]
            if is_hot_pool {
                record_last_closure_query_thread();
            }
            if cancel_for_work.load(AtomicOrdering::Acquire) {
                return;
            }
            let mut local = LocalClosureCollector::new(&ctx_for_work);
            for idx in start..end {
                if cancel_for_work.load(AtomicOrdering::Acquire) {
                    break;
                }
                if local.local_deadline_hit || ctx_for_work.check_deadline_now() {
                    local.local_deadline_hit = true;
                    break;
                }
                work_fn(&mut local, idx);
            }
            let output = local.into_output();
            let chunk_idx = start / step;
            if let Some(slot) = slots_for_work.get(chunk_idx) {
                *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(output);
            }
        },
    ) {
        Ok(s) => s,
        Err(ComputePoolError::Cancelled) => return Err("cancelled".to_string()),
        Err(err) => return Err(format!("flat compute pool error ({label}): {err:?}")),
    };

    record_enum_worker_wait_us(summary.worker_wait_us);
    if summary.deadline_expired {
        ctx.shared
            .deadline_hit_flag
            .store(true, AtomicOrdering::Release);
    }
    if summary.cancelled || ctx.shared.cancel_flag.load(AtomicOrdering::Acquire) {
        return Err("cancelled".to_string());
    }
    let mut out = Vec::with_capacity(num_chunks);
    for slot in slots.iter() {
        if let Some(local) = slot.lock().unwrap_or_else(|e| e.into_inner()).take() {
            out.push(local);
        }
    }
    Ok(out)
}

#[inline]
fn try_charge_mem(
    mem_used: &AtomicUsize,
    mem_limit: usize,
    hit_flag: &AtomicBool,
    deadline_flag: &AtomicBool,
    bytes: usize,
) -> bool {
    if bytes == 0 {
        return !hit_flag.load(AtomicOrdering::Relaxed);
    }
    let prev = mem_used.fetch_add(bytes, AtomicOrdering::Relaxed);
    if prev.saturating_add(bytes) > mem_limit {
        mem_used.fetch_sub(bytes, AtomicOrdering::Relaxed);
        hit_flag.store(true, AtomicOrdering::Release);
        deadline_flag.store(true, AtomicOrdering::Release);
        false
    } else {
        true
    }
}

#[inline]
fn release_mem(mem_used: &AtomicUsize, bytes: usize) {
    if bytes > 0 {
        let _ = mem_used.try_update(AtomicOrdering::Relaxed, AtomicOrdering::Relaxed, |cur| {
            Some(cur.saturating_sub(bytes))
        });
    }
}

/// Default maximum number of ranked core counterparty pool indices returned for block-start prewarm.
#[allow(dead_code)]
pub(crate) const DEFAULT_CORE_POOLS_LIMIT: usize = 80;

#[cfg(test)]
static LAST_CLOSURE_QUERY_THREAD: OnceLock<Mutex<String>> = OnceLock::new();
#[cfg(test)]
static LAST_CLOSURE_BUILD_THREAD: OnceLock<Mutex<String>> = OnceLock::new();

/// Float pre-filter safety slack so IEEE-754 rounding never drops an exact `BigUint` match.
const FLOAT_SPREAD_SLACK: f64 = 1.0 - 1e-8;

/// Conservative safety cushion applied to upper-bound branch-and-bound early breaks so no
/// exact-tie or floating-point-boundary candidate can ever be falsely pruned (A13/A14).
/// Relative rounding error across <= 6 Johnson-reweighted IEEE-754 f64 multiplies is < 5e-15;
/// `1 - 1e-8` keeps a >1,000,000x safety margin while pruning sub-threshold branches cleanly.
const FLOAT_EARLY_BREAK_MARGIN: f64 = 1.0 - 1e-8;

/// Safety cushion applied to per-bucket top-K floor ratios so every exact tie reaches
/// `best_by_pool_set` for deterministic exact `BigUint` + lexicographic ordering (A14).
const TOP_K_FLOOR_MARGIN: f64 = 1.0 - 1e-8;

/// Number of hop buckets kept by `LocalClosureCollector` (`[2-hop, 3-hop, 4-hop, 5..=6-hop]`).
const HOP_BUCKET_COUNT: usize = 4;

/// Maximum number of hub/high-in-degree targets precomputed with exact Top-2 witness 2-hop
/// upper-bound tables during block-start `FrozenClosureTable::build`.
const PRECOMPUTED_UB2_MAX_HUBS: usize = 48;
const PRECOMPUTED_UB2_MIN_TARGETS: usize = 24;
/// Targets with `in_deg >= 48` store a compact L2-resident 12-byte `Vec<Ub2Entry>` indexed by
/// `live_out_id`; lower-degree hubs store a tiny sparse `FxHashMap`.
const DENSE_UB2_IN_DEG_THRESHOLD: u32 = 48;
/// Maximum number of highest-degree hub rows stored in L1/L2 dense direct-indexed lookup tables
/// (`dense_out_idx` / `dense_in_idx` / `dense_in_ub1`) to eliminate 99% of `pair_map` HashMap probes.
const DENSE_HUB_INDEX_MAX_SLOTS: usize = 32;
const DENSE_HUB_INDEX_MIN_DEG: u32 = 16;

/// Exact admissible conversion from positive `f64` to `f32` upper bound:
/// mathematically guarantees `(to_f32_upper(x) as f64) >= x` for every `x >= 0.0` (0 false pruning).
#[inline]
fn to_f32_upper(x: f64) -> f32 {
    if x <= 0.0 {
        return 0.0;
    }
    if !x.is_finite() {
        return f32::INFINITY;
    }
    let f = x as f32;
    if !f.is_finite() {
        return f32::INFINITY;
    }
    if (f as f64) >= x {
        f
    } else {
        f32::from_bits(f.to_bits().saturating_add(1))
    }
}

#[inline]
fn pair_key(from: u32, to: u32) -> u64 {
    ((from as u64) << 32) | (to as u64)
}

/// Exact admissible Johnson-potential reweighting of positive edge rate `r` for `(from -> to)`.
/// Because `scale[to] / scale[from]` cancels telescopically to `1.0` around EVERY closed cycle,
/// cycle products are invariant while open-path upper bounds become scale-invariant (`~1.0`)
/// across heterogeneous token decimals (WBTC 8d, USDC 6d, WETH/SHIB 18d).
#[inline]
pub(crate) fn norm_rate(r: f64, scale_from: f64, scale_to: f64) -> f64 {
    if r <= 0.0 {
        return 0.0;
    }
    if !r.is_finite() {
        return f64::INFINITY;
    }
    let p = (r * scale_to) / scale_from;
    if p.is_finite() && p > 0.0 {
        p
    } else {
        let p2 = r * (scale_to / scale_from);
        if p2.is_finite() && p2 > 0.0 {
            p2
        } else {
            f64::INFINITY
        }
    }
}

/// Number of Gauss-Seidel bidirectional minimax log-potential rounds (`C12.3C-1` `P3`).
/// Benchmarked on real 178k-edge Stage 0 mainnet graphs (25 blocks): collapses `max_global_edge_ub1`
/// from `1.31e22` down to `1.387` (`<< 10.0`) in `~3.8 ms` using L1-resident compact `f32` potentials
/// (vs `1.266` in `4.8 ms` at 16 rounds and `1.266` in `5.7 ms` at 20 rounds).
const MINIMAX_POTENTIAL_ROUNDS: usize = 12;

/// Log-potential clamp keeping `token_scale = exp(phi)` strictly inside `[1e-100, 1e100]`
/// (`exp(±230.0) ≈ 7.72e99 / 1.29e-100`) so `scale[to] / scale[from]` never overflows `f64`.
const MINIMAX_PHI_CLAMP: f32 = 230.0;

/// Bidirectional minimax log-potential relaxation (`C12.3C-1` `P3`).
///
/// Minimizes `max_{(u -> v)} (ln(r_{uv}) + phi[v] - phi[u])` via deterministic coordinate descent
/// over an L1-cache-resident compact `f32` potential array (`~28 KB` on 178k-edge mainnet graphs):
/// for each active token `t`, `lo[t] = max_{t->v} (ln(r_{tv}) + phi[v])` and
/// `hi[t] = min_{w->t} (phi[w] - ln(r_{wt}))`, with exact local minimax optimum
/// `phi[t] = 0.5 * (lo[t] + hi[t])`. Every closed cycle product remains mathematically invariant
/// (`prod (scale[to] / scale[from]) == 1.0`).
fn relax_minimax_token_scales(
    token_scale: &mut [f64],
    out_offsets: &[u32],
    out_pairs: &[OutPairEntry],
    in_offsets: &[u32],
    in_pairs: &[InPairEntry],
    rounds: usize,
) {
    let tokens_len = token_scale.len();
    if tokens_len == 0 || out_pairs.is_empty() || rounds == 0 {
        return;
    }

    let mut raw_to_compact: Vec<u32> = vec![u32::MAX; tokens_len];
    let mut active_toks: Vec<usize> = Vec::new();
    let mut phi: Vec<f32> = Vec::new();
    for t in 0..tokens_len {
        let has_edges = out_offsets[t + 1] > out_offsets[t] || in_offsets[t + 1] > in_offsets[t];
        if has_edges {
            let cid = active_toks.len() as u32;
            raw_to_compact[t] = cid;
            active_toks.push(t);
            let s = token_scale[t];
            let p = if s.is_finite() && s > 0.0 {
                (s.ln() as f32).clamp(-MINIMAX_PHI_CLAMP, MINIMAX_PHI_CLAMP)
            } else {
                0.0
            };
            phi.push(p);
        }
    }
    let active_n = active_toks.len();
    if active_n <= 1 {
        return;
    }

    // Fast exit: if the initial BFS/seed potentials ALREADY bound every single edge strictly
    // inside `<= 2.0`, the graph is already tightly normalized with zero outlier scales.
    let mut init_max_norm = 0.0_f64;
    for &u in &active_toks {
        let su = token_scale[u];
        let os = out_offsets[u] as usize;
        let oe = out_offsets[u + 1] as usize;
        for e in &out_pairs[os..oe] {
            let r = e.span.ub1_f64;
            if r > 0.0 && r.is_finite() {
                let nr = norm_rate(r, su, token_scale[e.to as usize]);
                if !nr.is_finite() {
                    init_max_norm = f64::INFINITY;
                    break;
                }
                if nr > init_max_norm {
                    init_max_norm = nr;
                }
            }
        }
        if init_max_norm > 2.0 {
            break;
        }
    }
    if init_max_norm <= 2.0 {
        return;
    }

    // Compact L1-friendly `(compact_nbr, ln_rate_f32)` CSRs for active tokens only!
    let mut out_c_offsets: Vec<u32> = Vec::with_capacity(active_n + 1);
    let mut out_c_nbr: Vec<u32> = Vec::with_capacity(out_pairs.len());
    let mut out_c_ln: Vec<f32> = Vec::with_capacity(out_pairs.len());
    let mut in_c_offsets: Vec<u32> = Vec::with_capacity(active_n + 1);
    let mut in_c_nbr: Vec<u32> = Vec::with_capacity(in_pairs.len());
    let mut in_c_ln: Vec<f32> = Vec::with_capacity(in_pairs.len());
    out_c_offsets.push(0);
    in_c_offsets.push(0);
    for (cid, &u) in active_toks.iter().enumerate() {
        let os = out_offsets[u] as usize;
        let oe = out_offsets[u + 1] as usize;
        for e in &out_pairs[os..oe] {
            let dst_c = raw_to_compact[e.to as usize];
            let r = e.span.ub1_f64;
            if dst_c != u32::MAX && dst_c as usize != cid && r.is_finite() && r > 0.0 {
                out_c_nbr.push(dst_c);
                out_c_ln.push(r.ln() as f32);
            }
        }
        out_c_offsets.push(out_c_nbr.len() as u32);

        let is = in_offsets[u] as usize;
        let ie = in_offsets[u + 1] as usize;
        for e in &in_pairs[is..ie] {
            let src_c = raw_to_compact[e.from as usize];
            let r = e.span.ub1_f64;
            if src_c != u32::MAX && src_c as usize != cid && r.is_finite() && r > 0.0 {
                in_c_nbr.push(src_c);
                in_c_ln.push(r.ln() as f32);
            }
        }
        in_c_offsets.push(in_c_nbr.len() as u32);
    }

    for _round in 0..rounds {
        let mut max_delta = 0.0_f32;
        for cid in 0..active_n {
            let os = out_c_offsets[cid] as usize;
            let oe = out_c_offsets[cid + 1] as usize;
            let mut lo = f32::NEG_INFINITY;
            for p in os..oe {
                let v = out_c_ln[p] + phi[out_c_nbr[p] as usize];
                if v > lo {
                    lo = v;
                }
            }

            let is = in_c_offsets[cid] as usize;
            let ie = in_c_offsets[cid + 1] as usize;
            let mut hi = f32::INFINITY;
            for p in is..ie {
                let v = phi[in_c_nbr[p] as usize] - in_c_ln[p];
                if v < hi {
                    hi = v;
                }
            }

            let target = match (lo.is_finite(), hi.is_finite()) {
                (true, true) => 0.5 * (lo + hi),
                (true, false) => lo,
                (false, true) => hi,
                (false, false) => continue,
            };
            let clamped = target.clamp(-MINIMAX_PHI_CLAMP, MINIMAX_PHI_CLAMP);
            let delta = (clamped - phi[cid]).abs();
            if delta > max_delta {
                max_delta = delta;
            }
            phi[cid] = clamped;
        }
        if max_delta < 1e-4 {
            break;
        }
    }

    for (cid, &t) in active_toks.iter().enumerate() {
        let s = (phi[cid] as f64).exp();
        if s.is_finite() && s > 0.0 {
            token_scale[t] = s.clamp(1e-100, 1e100);
        }
    }
}

/// Compact 12-byte Top-2 distinct middle-token witness upper bound for 2-hop paths
/// `a -> m2 -> target` (`best`/`second` stored as exact admissible `f32` upper bounds via
/// `to_f32_upper`, cutting L2 cache footprint in half with 0 false pruning).
#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct Ub2Entry {
    best: f32,
    second: f32,
    best_mid: u32,
}

impl Default for Ub2Entry {
    #[inline]
    fn default() -> Self {
        Self {
            best: 0.0,
            second: 0.0,
            best_mid: u32::MAX,
        }
    }
}

impl Ub2Entry {
    #[inline]
    fn update(&mut self, mid: u32, val_f64: f64) {
        if val_f64 <= 0.0 {
            return;
        }
        if mid == self.best_mid {
            if val_f64 <= (self.best as f64) {
                return;
            }
            self.best = to_f32_upper(val_f64);
            return;
        }
        if val_f64 <= (self.second as f64) {
            return;
        }
        let val = to_f32_upper(val_f64);
        if val > self.best {
            if self.best_mid != u32::MAX {
                self.second = self.best;
            }
            self.best = val;
            self.best_mid = mid;
        } else if val > self.second {
            self.second = val;
        }
    }

    #[inline]
    fn get_avoiding(&self, forbid_mid: u32) -> f64 {
        if self.best_mid == forbid_mid {
            self.second as f64
        } else {
            self.best as f64
        }
    }
}

enum PrecomputedUb2 {
    Dense {
        /// Indexed by `FrozenClosureTable::live_out_id[tok]` (`0..live_out_count`).
        entries: Arc<Vec<Ub2Entry>>,
        /// Flat `best` upper bounds indexed by `FrozenClosureTable::live_tok_id[tok]`
        /// (`0..live_tok_count`, `0.0` for dead-end sink tokens), enabling branchless unit-stride
        /// SIMD relaxation against `live_slice: &mut [f64]`.
        best_by_tok_lid: Vec<f32>,
        /// Exact admissible base 3-hop upper bounds `(ub3_avoid_v, ub3_any)` from each dense-out
        /// hub `v` (`dense_out_slot[v]`) to this target `u`, enabling 1-nanosecond O(1) pruning
        /// of low-spread 4-hop root groups even when stale dust pools inflate `max_ub2`!
        ub3_from_dense_out: Arc<Vec<(f32, f32)>>,
        max_ub2: f64,
    },
    Sparse {
        entries: Arc<FxHashMap<u32, Ub2Entry>>,
        max_ub2: f64,
    },
}

#[inline]
fn hop_bucket_index(hops: usize) -> usize {
    match hops {
        0..=2 => 0,
        3 => 1,
        4 => 2,
        _ => 3,
    }
}

/// Maximum per-block cached dense-hub 2-hop middle-token lists (`C12.3C-1` `P2-6HopSafe`).
const BASE_2HOP_CACHE_MAX_ENTRIES: usize = 1024;

/// Hit threshold before promoting a per-frame dense-hub successor row to `OnceLock` (`C12.3C-1` `P2-6HopSafe`).
const ADAPTIVE_ROW_PROMOTE_HITS: u32 = 4;

/// Maximum number of per-block cached `BaseDeepTargetBounds` entries retained on a single
/// `FrozenClosureTable` (on mainnet, unique State-Stream root targets per 12s block are ~20–64
/// at ~96–160 KB each -> < 10 MB; cap prevents unbounded growth on adversarial synthetic scans).
const BASE_DEEP_CACHE_MAX_ENTRIES: usize = 256;

/// Admissible upper-bound multiplication on positive `f64` rates:
/// - `0.0` (absent path) annihilates (`0.0`).
/// - Any non-finite operand (`INFINITY`/`NaN`), overflow, or positive subnormal underflow to `0.0`
///   promotes conservatively to `f64::INFINITY` so exact-only or extreme-exponent rational paths
///   are NEVER falsely pruned.
#[inline]
pub(crate) fn mul_ub_admissible(a: f64, b: f64) -> f64 {
    if a <= 0.0 || b <= 0.0 {
        return 0.0;
    }
    if !a.is_finite() || !b.is_finite() {
        return f64::INFINITY;
    }
    let p = a * b;
    if p.is_finite() && p > 0.0 {
        p
    } else {
        f64::INFINITY
    }
}

/// Admissible reassociation-safe upper-bound multiplication used when factoring multi-hop products
/// `(a * b) * c` vs `a * (b * c)` across precomputed `ub2` / `base_ub3` slices (`1e-12` >> `6 * f64::EPSILON`,
/// guaranteeing mathematically `>=` for 100% of IEEE-754 inputs while remaining `10,000x` tighter
/// than `FLOAT_EARLY_BREAK_MARGIN`).
#[inline]
fn mul_ub_reassoc_admissible(a: f64, b: f64) -> f64 {
    let p = mul_ub_admissible(a, b);
    if p.is_finite() && p > 0.0 {
        mul_ub_admissible(p, 1.0 + 1e-12)
    } else {
        p
    }
}

/// Red-team hardened unit-stride SIMD relaxation: `dst[i] = max(dst[i], mul_ub_reassoc_admissible(src[i], r))`.
/// Uses branchless `(b2_f32 as f64) * r_hi` (`r_hi = r * (1.0 + 2e-12)`) ONLY when
/// `r.is_finite() && (1e-200..=1e200).contains(&r)` (where any positive `f32 >= 1.4e-45` times `r_hi`
/// is guaranteed normal `>= 1.4e-245 >> f64::MIN_POSITIVE` and finite `<= 3.41e238 << f64::MAX`,
/// strictly `>= mul_ub_reassoc_admissible(b2, r)`), falling back to exact `mul_ub_reassoc_admissible`
/// for subnormal, extreme-exponent, or non-finite `r`.
#[inline]
fn relax_dense_f32_slice(src: &[f32], r: f64, dst: &mut [f64], max_val: &mut f64) {
    if r <= 0.0 {
        return;
    }
    debug_assert_eq!(src.len(), dst.len());
    if r.is_finite() && (1e-200..=1e200).contains(&r) {
        let r_hi = r * (1.0 + 2e-12);
        let mut local_max = *max_val;
        for (slot, &b2_f32) in dst.iter_mut().zip(src.iter()) {
            let cand = (b2_f32 as f64) * r_hi;
            let cur = *slot;
            let next = if cand > cur { cand } else { cur };
            *slot = next;
            local_max = if next > local_max { next } else { local_max };
        }
        *max_val = local_max;
    } else {
        let mut local_max = *max_val;
        for (slot, &b2_f32) in dst.iter_mut().zip(src.iter()) {
            let b2 = b2_f32 as f64;
            if b2 <= 0.0 {
                continue;
            }
            let cand = mul_ub_reassoc_admissible(b2, r);
            if cand > *slot {
                *slot = cand;
                if cand > local_max {
                    local_max = cand;
                }
            }
        }
        *max_val = local_max;
    }
}

/// Red-team hardened unit-stride SIMD relaxation over `f64` base_ub3 slices:
/// `dst[i] = max(dst[i], mul_ub_reassoc_admissible(src[i], r))`, promoting any positive product
/// falling below `f64::MIN_POSITIVE` (subnormal or underflow) conservatively to `f64::INFINITY`
/// and falling back to exact `mul_ub_reassoc_admissible` outside `r ∈ [1e-200, 1e200]`.
#[inline]
fn relax_dense_f64_slice(src: &[f64], r: f64, dst: &mut [f64], max_val: &mut f64) {
    if r <= 0.0 {
        return;
    }
    debug_assert_eq!(src.len(), dst.len());
    if r.is_finite() && (1e-200..=1e200).contains(&r) {
        let r_hi = r * (1.0 + 2e-12);
        let mut local_max = *max_val;
        for (slot, &b3) in dst.iter_mut().zip(src.iter()) {
            let prod = b3 * r_hi;
            let cand = if b3 > 0.0 {
                if prod >= f64::MIN_POSITIVE {
                    prod
                } else {
                    f64::INFINITY
                }
            } else {
                0.0
            };
            let cur = *slot;
            let next = if cand > cur { cand } else { cur };
            *slot = next;
            local_max = if next > local_max { next } else { local_max };
        }
        *max_val = local_max;
    } else {
        let mut local_max = *max_val;
        for (slot, &b3) in dst.iter_mut().zip(src.iter()) {
            if b3 <= 0.0 {
                continue;
            }
            let cand = mul_ub_reassoc_admissible(b3, r);
            if cand > *slot {
                *slot = cand;
                if cand > local_max {
                    local_max = cand;
                }
            }
        }
        *max_val = local_max;
    }
}

/// Strict admissible early-prune test: returns `true` ONLY when `upper` is strictly finite,
/// strictly positive, and strictly `< break_floor` (NEVER `<=`, NEVER prunes `f64::INFINITY`).
#[inline]
pub(crate) fn should_prune(upper: f64, break_floor: f64) -> bool {
    upper.is_finite() && upper > 0.0 && upper < break_floor
}

/// Exact lossless base edge entry stored contiguously in `FrozenClosureTable::pair_edges`,
/// sorted descending by exact rate per ordered `(from, to)` pair (`exact_only` first).
#[derive(Clone, Copy, Debug)]
pub(crate) struct IndexedBaseEdge {
    pub(crate) edge_idx: u32,
    pub(crate) pool: u32,
    /// `f64::INFINITY` when `exact_only` is true; otherwise finite positive rate `num / den`.
    pub(crate) ratio_f64: f64,
    pub(crate) exact_only: bool,
    pub(crate) is_protocol: bool,
    pub(crate) has_extra_resources: bool,
}

/// Contiguous slice metadata in `FrozenClosureTable::pair_edges` for one ordered `(from, to)` pair.
#[derive(Clone, Copy, Debug)]
pub(crate) struct PairSpan {
    pub(crate) start: u32,
    pub(crate) len: u32,
    /// Admissible 1-hop base upper bound for `(from, to)` (`f64::INFINITY` if ANY edge in the
    /// pair is `exact_only`, otherwise the highest edge's `ratio_f64`).
    pub(crate) ub1_f64: f64,
    /// `true` if ANY base edge in `(from, to)` has `is_protocol == true`.
    pub(crate) has_proto: bool,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct OutPairEntry {
    pub(crate) to: u32,
    pub(crate) span: PairSpan,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct InPairEntry {
    pub(crate) from: u32,
    pub(crate) span: PairSpan,
}

/// Summary statistics returned after building or reusing a `FrozenClosureTable`.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug)]
pub struct FrozenClosureStats {
    pub(crate) base_revision: u64,
    pub(crate) hub_count: u32,
    pub(crate) bucket_count: u32,
    pub(crate) total_paths: u32,
    pub(crate) build_ms: f64,
}

/// Single authoritative effective graph & closure generation shared via ONE `ArcSwap`
/// between `JointSessionState` and `UnifiedEnumTable` (`P0-04`, `P0-06`).
///
/// Bundles the active self-heal `disabled_slots`, `patched_quotes`, the 2-pool-core filtered
/// `FrozenClosureTable` (`allow_repeated_pools == false`), and a lazily-built full-topology
/// `FrozenClosureTable` (`allow_repeated_pools == true`) so anchor discovery, 2-hop, 3–6 hop DFS,
/// and final exact `BigUint` ratio computation ALWAYS read the exact same generation.
pub struct EffectiveClosureState {
    pub(crate) generation: u64,
    pub(crate) base_revision: u64,
    pub(crate) allow_protocol_repeats: bool,
    pub(crate) max_base_hops: u8,
    pub(crate) disabled_slots: Arc<FxHashSet<u32>>,
    pub(crate) patched_quotes: Arc<FxHashMap<u32, (BigUint, BigUint)>>,
    pub(crate) closure_two_pool_core: Arc<FrozenClosureTable>,
    pub(crate) closure_full_topology: OnceLock<Arc<FrozenClosureTable>>,
}

impl EffectiveClosureState {
    pub(crate) fn new(
        generation: u64,
        base_revision: u64,
        closure_two_pool_core: Arc<FrozenClosureTable>,
        disabled_slots: Arc<FxHashSet<u32>>,
        patched_quotes: Arc<FxHashMap<u32, (BigUint, BigUint)>>,
    ) -> Self {
        Self {
            generation,
            base_revision,
            allow_protocol_repeats: closure_two_pool_core.allow_protocol_repeats(),
            max_base_hops: closure_two_pool_core.max_base_hops(),
            disabled_slots,
            patched_quotes,
            closure_two_pool_core,
            closure_full_topology: OnceLock::new(),
        }
    }

    /// Returns the authoritative `FrozenClosureTable` for `allow_repeated_pools` (`P0-04`):
    /// - `!allow_repeated_pools`: returns the 2-pool-core filtered table in O(1);
    /// - `allow_repeated_pools`: lazily builds and caches the full unfiltered topology table
    ///   using this exact generation's `disabled_slots` & `patched_quotes` (`P0-06`).
    pub(crate) fn closure_for_query(
        &self,
        session: &JointSessionState,
        allow_repeated_pools: bool,
    ) -> std::result::Result<Arc<FrozenClosureTable>, String> {
        if !allow_repeated_pools
            || !self.closure_two_pool_core.two_pool_core_filtered()
            || session.two_pool_core_alive().is_none()
        {
            return Ok(Arc::clone(&self.closure_two_pool_core));
        }
        if let Some(existing) = self.closure_full_topology.get() {
            return Ok(Arc::clone(existing));
        }
        let built = Arc::new(FrozenClosureTable::build_with_self_heal_hot(
            session,
            self.closure_two_pool_core.hub_tokens(),
            self.allow_protocol_repeats,
            self.max_base_hops,
            &self.disabled_slots,
            &self.patched_quotes,
            false,
        )?);
        let stored = self.closure_full_topology.get_or_init(|| built);
        Ok(Arc::clone(stored))
    }
}

/// First-principles lossless factored CSR index + Johnson-reweighted exact admissible 1-hop /
/// Top-2-witness 2-hop upper-bound oracle over 100% of active base-graph edges (ZERO edge caps,
/// ZERO bucket truncation caps, ZERO hub-count caps).
///
/// Backed by an internal `Arc<FrozenClosureTableInner>` so flat `FlatComputePool` tasks clone
/// immutable handles in O(1) (~3 ns, zero copying, `#![forbid(unsafe_code)]`).
pub struct FrozenClosureTable {
    inner: Arc<FrozenClosureTableInner>,
}

impl Deref for FrozenClosureTable {
    type Target = FrozenClosureTableInner;

    #[inline]
    fn deref(&self) -> &Self::Target {
        &self.inner
    }
}

pub struct FrozenClosureTableInner {
    base_revision: u64,
    tokens_len: usize,
    hub_tokens: Vec<u32>,
    hub_set: FxHashSet<u32>,
    allow_protocol_repeats: bool,
    graph_has_protocol: bool,
    max_base_hops: u8,
    /// `true` iff this table applied `JointSessionState::two_pool_core_alive` (`P0-04`).
    two_pool_core_filtered: bool,
    /// Maximum Johnson-reweighted `ratio_f64` across all edges in `pair_edges` (`INFINITY` if any `exact_only`).
    max_global_edge_ub1: f64,
    /// Authoritative self-heal disabled base slots masked out of this table (`P0-06`).
    disabled_slots: FxHashSet<u32>,
    /// Authoritative self-heal patched/downgraded exact `(rate_num, rate_den)` quotes (`P0-06`).
    patched_quotes: FxHashMap<u32, (BigUint, BigUint)>,
    /// Strict positive finite Johnson potential per token (`[1e-100, 1e100]`), cancelling
    /// telescopically around every closed cycle.
    token_scale: Vec<f64>,
    /// Compact dense index (`0..live_out_count`) for tokens with >= 1 active base outgoing edge;
    /// `u32::MAX` for pure dead-end sink tokens (`base_out_deg == 0`).
    live_out_id: Vec<u32>,
    /// Reverse map (`0..live_out_count -> raw tok: u32`) enabling O(`live_out_count`) iteration
    /// over `PrecomputedUb2::Dense` without scanning unquoted catalog tokens (`80k+`).
    live_out_to_raw: Vec<u32>,
    /// Direct map (`0..live_out_count -> live_tok_id[raw]`) avoiding random lookups into the
    /// `tokens_len`-sized `live_tok_id` array inside hot mega-hub relaxation loops.
    live_out_to_tok_lid: Vec<u32>,
    /// Compact dense index (`0..live_tok_count`) for tokens with `base_out_deg > 0 || base_in_deg > 0`;
    /// `u32::MAX` for unquoted tokens (0 base edges). Restores `dense_cap = 32` & L2-resident
    /// `BaseDeepTargetBounds` on 80k-token mainnet catalogs (`live_tok_count ~ 6k–10k`).
    live_tok_id: Vec<u32>,
    /// Reverse map (`0..live_tok_count -> raw tok: u32`).
    live_tok_to_raw: Vec<u32>,
    /// Number of tokens with at least one active base incoming or outgoing edge.
    live_tok_count: usize,
    /// `1` iff token has >= 1 active base outgoing edge with `is_protocol == true`.
    token_has_out_proto: Vec<u8>,
    /// All token IDs with `token_has_out_proto[tok] != 0`.
    proto_out_tokens: Vec<u32>,
    /// Compact reverse index mapping destination token `dst` -> sorted unique source tokens `src`
    /// having >= 1 active base protocol edge `src -> dst` (`span.has_proto == true`).
    proto_in_srcs: FxHashMap<u32, Vec<u32>>,
    /// All active base edges grouped contiguously by ordered `(from, to)` pair, descending by exact
    /// rate, with `ratio_f64` stored in Johnson-reweighted coordinates (`INFINITY` if `exact_only`).
    pair_edges: Vec<IndexedBaseEdge>,
    /// CSR outgoing pairs per token (`tokens_len + 1` offsets). For each token `u`:
    /// - `[out_offsets[u] .. live_out_ends[u]]`: non-dead-end neighbors (`live_out_id[to] != MAX`),
    ///   sorted descending by Johnson-reweighted `ub1_f64`.
    /// - `[live_out_ends[u] .. out_offsets[u + 1]]`: base dead-end sink neighbors (`base_out_deg == 0`).
    out_offsets: Vec<u32>,
    live_out_ends: Vec<u32>,
    out_pairs: Vec<OutPairEntry>,
    /// Max Johnson-reweighted `ub1_f64` over ALL `out_pairs_of(u)`.
    max_any_out_ub1: Vec<f64>,
    /// CSR incoming pairs per token (`tokens_len + 1` offsets), sorted descending by Johnson-reweighted `ub1_f64`.
    in_offsets: Vec<u32>,
    in_pairs: Vec<InPairEntry>,
    /// Max Johnson-reweighted `ub1_f64` over `in_pairs_of(v)`.
    max_in_ub1: Vec<f64>,
    /// Total number of unique ordered `(from, to)` base pairs (across dense hub index + `pair_map`).
    total_pair_count: usize,
    /// Number of dense-out hub slots (`<= DENSE_HUB_INDEX_MAX_SLOTS`), governing `DeepTargetBounds::successors`.
    dense_out_hub_count: usize,
    /// Direct O(1) dense lookup slots for top-K highest-out-degree & highest-in-degree hubs
    /// (`u8::MAX` if non-dense), indexed by compact `live_tok_id` (`[slot * live_tok_count + live_id]`).
    dense_out_slot: Vec<u8>,
    dense_out_idx: Vec<u32>,
    dense_in_slot: Vec<u8>,
    dense_in_idx: Vec<u32>,
    /// Direct 4-byte admissible `f32` upper bound `ub1(from, hub)` indexed by `[in_slot * live_tok_count + live_tok_id[from]]`.
    dense_in_ub1: Vec<f32>,
    /// O(1) HashMap fallback ONLY for non-hub-to-non-hub pairs (`dense_out_slot[u] == MAX && dense_in_slot[v] == MAX`).
    pair_map: FxHashMap<u64, PairSpan>,
    /// Precomputed exact admissible Top-2-witness 2-hop upper bounds for top hub/high-in-degree targets.
    precomputed_ub2: FxHashMap<u32, PrecomputedUb2>,
    /// Per-block lazily cached exact pure-`f64` base-graph `ub3`/`ub4` reverse bounds (`BaseDeepTargetBounds`),
    /// stored directly inside `FrozenClosureTable` so every block cutover & `R-22` self-heal rebuild
    /// starts with a fresh empty cache (zero cross-block or reorg staleness).
    base_deep_cache: RwLock<FxHashMap<u32, Arc<BaseDeepTargetBounds>>>,
    /// Per-block lazily cached sorted base-graph 2-hop bridges `(m2, upper, span1, span2, r2)`
    /// keyed by `pair_key(src, dst)` for dense hub pairs (`C12.3C-1` `P2-6HopSafe`).
    base_2hop_cache: RwLock<FxHashMap<u64, Arc<[Mid2Cand]>>>,
    base_2hop_cache_len: AtomicUsize,
    /// Cancel-safe per-`(target_u, need_ub4)` single-flight coordination (`P1-1 ①`) so concurrent
    /// State-Stream threads missing on the same `(target_u, need_ub4)` compute `base_ub3`/`base_ub4`
    /// exactly once and share the resulting `Arc<BaseDeepTargetBounds>`.
    base_deep_inflight: Mutex<FxHashMap<(u32, bool), Arc<InFlightBaseDeep>>>,
    /// Counts actual `base_ub3`/`base_ub4` compute executions on cache misses/upgrades.
    base_deep_compute_count: AtomicU64,
}

impl FrozenClosureTable {
    #[inline]
    pub(crate) fn shallow_clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
        }
    }

    #[inline]
    pub(crate) fn base_revision(&self) -> u64 {
        self.base_revision
    }

    #[inline]
    pub fn hub_tokens(&self) -> &[u32] {
        &self.hub_tokens
    }

    /// Returns the number of actual `BaseDeepTargetBounds` (`base_ub3`/`base_ub4`) compute
    /// executions performed on this `FrozenClosureTable`.
    #[inline]
    pub fn base_deep_compute_count(&self) -> u64 {
        self.base_deep_compute_count.load(AtomicOrdering::Relaxed)
    }

    #[inline]
    #[allow(dead_code)]
    pub(crate) fn contains_hub(&self, tok: u32) -> bool {
        self.hub_set.contains(&tok)
    }

    #[inline]
    #[allow(dead_code)]
    pub(crate) fn covers_all_hubs(&self, required_hubs: &[u32], tokens_len: usize) -> bool {
        if tokens_len > self.tokens_len {
            // Note: dormant standby allocations may extend token_names without bumping base_revision;
            // any token strictly inside `hub_set` is still covered, while brand-new tokens trigger
            // a fast (< 5ms) lossless rebuild preserving all prior + new hubs (A12).
        }
        for &tok in required_hubs {
            if (tok as usize) < tokens_len && !self.hub_set.contains(&tok) {
                return false;
            }
        }
        true
    }

    #[inline]
    pub(crate) fn allow_protocol_repeats(&self) -> bool {
        self.allow_protocol_repeats
    }

    #[inline]
    pub(crate) fn max_base_hops(&self) -> u8 {
        self.max_base_hops
    }

    #[inline]
    #[allow(dead_code)]
    pub(crate) fn bucket_count(&self) -> usize {
        self.total_pair_count
    }

    #[inline]
    #[allow(dead_code)]
    pub(crate) fn total_path_count(&self) -> usize {
        self.pair_edges.len()
    }

    #[allow(dead_code)]
    pub(crate) fn stats(&self, build_ms: f64) -> FrozenClosureStats {
        FrozenClosureStats {
            base_revision: self.base_revision,
            hub_count: self.hub_tokens.len() as u32,
            bucket_count: self.total_pair_count as u32,
            total_paths: self.pair_edges.len() as u32,
            build_ms,
        }
    }

    #[inline]
    pub(crate) fn scale_of(&self, tok: u32) -> f64 {
        self.token_scale
            .get(tok as usize)
            .copied()
            .filter(|s| s.is_finite() && *s > 0.0)
            .unwrap_or(1.0)
    }

    #[inline]
    pub(crate) fn tokens_len(&self) -> usize {
        self.tokens_len
    }

    #[inline]
    pub(crate) fn graph_has_protocol(&self) -> bool {
        self.graph_has_protocol
    }

    #[inline]
    pub(crate) fn two_pool_core_filtered(&self) -> bool {
        self.two_pool_core_filtered
    }

    #[inline]
    pub(crate) fn is_slot_disabled(&self, slot: u32) -> bool {
        !self.disabled_slots.is_empty() && self.disabled_slots.contains(&slot)
    }

    #[inline]
    pub(crate) fn patched_quote(&self, slot: u32) -> Option<&(BigUint, BigUint)> {
        if self.patched_quotes.is_empty() {
            None
        } else {
            self.patched_quotes.get(&slot)
        }
    }

    #[inline]
    pub fn max_global_edge_ub1(&self) -> f64 {
        self.max_global_edge_ub1
    }

    /// Exact O(1) mathematically admissible upper bound on ANY closing return path
    /// `from_v -> ... -> target_u` of length `1..=(max_hops - 1)` in Johnson-reweighted coordinates.
    #[inline]
    pub(crate) fn best_closing_return_ub(
        &self,
        from_v: u32,
        target_u: u32,
        max_hops: usize,
    ) -> f64 {
        let mut best = self.pair_ub1(from_v, target_u);
        if from_v == target_u && best < 1.0 {
            best = 1.0;
        }
        if !best.is_finite() || max_hops <= 2 {
            return best;
        }
        let max_out_v = self.max_any_out_ub1(from_v);
        let max_in_u = self.max_in_ub1(target_u);
        if max_out_v <= 0.0 || max_in_u <= 0.0 {
            return best;
        }
        // k = 2 return hops (3-hop cycle)
        let ub2 = self
            .base_ub2_avoiding_precomputed(from_v, target_u, u32::MAX)
            .unwrap_or_else(|| mul_ub_admissible(max_out_v, max_in_u));
        if !ub2.is_finite() {
            return f64::INFINITY;
        }
        if ub2 > best {
            best = ub2;
        }
        if max_hops <= 3 {
            return best;
        }
        // k = 3 return hops (4-hop cycle): use precomputed dense `ub3_any` when available!
        let mut ub3_opt = None;
        let v_slot = self.dense_out_slot_of(from_v);
        if v_slot != u8::MAX {
            if let Some(PrecomputedUb2::Dense {
                ub3_from_dense_out, ..
            }) = self.precomputed_ub2.get(&target_u)
            {
                let (_, ub3_any) = ub3_from_dense_out[v_slot as usize];
                ub3_opt = Some(ub3_any as f64);
            }
        }
        let ends_prod = mul_ub_admissible(max_out_v, max_in_u);
        let ub3 = ub3_opt.unwrap_or_else(|| mul_ub_admissible(ends_prod, self.max_global_edge_ub1));
        if !ub3.is_finite() {
            return f64::INFINITY;
        }
        if ub3 > best {
            best = ub3;
        }
        if max_hops <= 4 {
            return best;
        }
        // k = 4..=(max_hops - 1) return hops (5-hop / 6-hop cycles)
        let mut g_pow = self.max_global_edge_ub1;
        for _ in 5..=max_hops {
            g_pow = mul_ub_admissible(g_pow, self.max_global_edge_ub1);
            let ub_k = mul_ub_admissible(ends_prod, g_pow);
            if !ub_k.is_finite() {
                return f64::INFINITY;
            }
            if ub_k > best {
                best = ub_k;
            }
        }
        best
    }

    #[inline]
    pub(crate) fn all_out_pairs(&self) -> &[OutPairEntry] {
        &self.out_pairs
    }

    #[inline]
    pub(crate) fn all_in_pairs(&self) -> &[InPairEntry] {
        &self.in_pairs
    }

    #[inline]
    pub(crate) fn live_out_id(&self, tok: u32) -> u32 {
        self.live_out_id
            .get(tok as usize)
            .copied()
            .unwrap_or(u32::MAX)
    }

    #[inline]
    pub(crate) fn live_tok_id(&self, tok: u32) -> u32 {
        self.live_tok_id
            .get(tok as usize)
            .copied()
            .unwrap_or(u32::MAX)
    }

    #[inline]
    pub(crate) fn live_tok_count(&self) -> usize {
        self.live_tok_count
    }

    #[inline]
    pub(crate) fn dense_out_hub_count(&self) -> usize {
        self.dense_out_hub_count
    }

    #[inline]
    pub(crate) fn token_has_base_out_proto(&self, tok: u32) -> bool {
        self.token_has_out_proto
            .get(tok as usize)
            .is_some_and(|&b| b != 0)
    }

    #[inline]
    pub(crate) fn proto_in_srcs_of(&self, dst: u32) -> &[u32] {
        self.proto_in_srcs.get(&dst).map_or(&[], Vec::as_slice)
    }

    #[inline]
    pub(crate) fn max_any_out_ub1(&self, tok: u32) -> f64 {
        self.max_any_out_ub1
            .get(tok as usize)
            .copied()
            .unwrap_or(0.0)
    }

    #[inline]
    pub(crate) fn max_in_ub1(&self, tok: u32) -> f64 {
        self.max_in_ub1
            .get(tok as usize)
            .copied()
            .unwrap_or(0.0)
    }

    #[inline]
    #[allow(dead_code)]
    pub(crate) fn out_pairs_of(&self, u: u32) -> &[OutPairEntry] {
        let idx = u as usize;
        if idx >= self.tokens_len {
            return &[];
        }
        let s = self.out_offsets[idx] as usize;
        let e = self.out_offsets[idx + 1] as usize;
        &self.out_pairs[s..e]
    }

    #[inline]
    pub(crate) fn live_out_pairs_of(&self, u: u32) -> &[OutPairEntry] {
        let idx = u as usize;
        if idx >= self.tokens_len {
            return &[];
        }
        let s = self.out_offsets[idx] as usize;
        let e = self.live_out_ends[idx] as usize;
        &self.out_pairs[s..e]
    }

    #[inline]
    pub(crate) fn in_pairs_of(&self, v: u32) -> &[InPairEntry] {
        let idx = v as usize;
        if idx >= self.tokens_len {
            return &[];
        }
        let s = self.in_offsets[idx] as usize;
        let e = self.in_offsets[idx + 1] as usize;
        &self.in_pairs[s..e]
    }

    /// Returns direct-indexed dense outgoing row for `from`, indexed by `self.live_tok_id(to)`.
    #[inline]
    pub(crate) fn dense_out_row(&self, from: u32) -> Option<&[u32]> {
        let slot = *self.dense_out_slot.get(from as usize)?;
        if slot == u8::MAX || self.live_tok_count == 0 {
            return None;
        }
        let start = (slot as usize) * self.live_tok_count;
        Some(&self.dense_out_idx[start..start + self.live_tok_count])
    }

    /// Returns direct-indexed dense incoming row for `to`, indexed by `self.live_tok_id(from)`.
    #[inline]
    pub(crate) fn dense_in_row(&self, to: u32) -> Option<&[u32]> {
        let slot = *self.dense_in_slot.get(to as usize)?;
        if slot == u8::MAX || self.live_tok_count == 0 {
            return None;
        }
        let start = (slot as usize) * self.live_tok_count;
        Some(&self.dense_in_idx[start..start + self.live_tok_count])
    }

    #[inline]
    pub(crate) fn dense_out_slot_of(&self, from: u32) -> u8 {
        self.dense_out_slot
            .get(from as usize)
            .copied()
            .unwrap_or(u8::MAX)
    }

    #[inline]
    pub(crate) fn base_ub2_avoiding_precomputed(
        &self,
        from: u32,
        target: u32,
        forbid_mid: u32,
    ) -> Option<f64> {
        match self.precomputed_ub2.get(&target)? {
            PrecomputedUb2::Dense { entries, .. } => {
                let lid = self.live_out_id(from);
                Some(if lid != u32::MAX {
                    entries[lid as usize].get_avoiding(forbid_mid)
                } else {
                    0.0
                })
            }
            PrecomputedUb2::Sparse { entries, .. } => Some(
                entries
                    .get(&from)
                    .map_or(0.0, |e| e.get_avoiding(forbid_mid)),
            ),
        }
    }

    #[inline]
    pub(crate) fn dense_in_slot_of(&self, to: u32) -> u8 {
        self.dense_in_slot
            .get(to as usize)
            .copied()
            .unwrap_or(u8::MAX)
    }

    #[inline]
    pub(crate) fn dense_in_ub1_by_slot(&self, in_slot: u8, from: u32) -> f64 {
        let f_lid = self.live_tok_id(from);
        if f_lid == u32::MAX {
            return 0.0;
        }
        self.dense_in_ub1[(in_slot as usize) * self.live_tok_count + (f_lid as usize)] as f64
    }

    #[inline]
    pub(crate) fn pair_span(&self, from: u32, to: u32) -> Option<PairSpan> {
        let f = from as usize;
        let t = to as usize;
        if f >= self.tokens_len || t >= self.tokens_len {
            return None;
        }
        let os = self.dense_out_slot[f];
        if os != u8::MAX {
            let t_lid = self.live_tok_id[t];
            if t_lid == u32::MAX {
                return None;
            }
            let idx = self.dense_out_idx[(os as usize) * self.live_tok_count + (t_lid as usize)];
            return if idx != u32::MAX {
                Some(self.out_pairs[idx as usize].span)
            } else {
                None
            };
        }
        let is = self.dense_in_slot[t];
        if is != u8::MAX {
            let f_lid = self.live_tok_id[f];
            if f_lid == u32::MAX {
                return None;
            }
            let idx = self.dense_in_idx[(is as usize) * self.live_tok_count + (f_lid as usize)];
            return if idx != u32::MAX {
                Some(self.in_pairs[idx as usize].span)
            } else {
                None
            };
        }
        self.pair_map.get(&pair_key(from, to)).copied()
    }

    #[inline]
    pub(crate) fn pair_ub1(&self, from: u32, to: u32) -> f64 {
        let f = from as usize;
        let t = to as usize;
        if f >= self.tokens_len || t >= self.tokens_len {
            return 0.0;
        }
        let is = self.dense_in_slot[t];
        if is != u8::MAX {
            let f_lid = self.live_tok_id[f];
            if f_lid == u32::MAX {
                return 0.0;
            }
            return self.dense_in_ub1[(is as usize) * self.live_tok_count + (f_lid as usize)]
                as f64;
        }
        self.pair_span(from, to).map_or(0.0, |sp| sp.ub1_f64)
    }

    /// Exact pure-`f64` 1-hop base upper bound without `f32` rounding from `dense_in_ub1`.
    #[inline]
    pub(crate) fn pair_ub1_exact(&self, from: u32, to: u32) -> f64 {
        self.pair_span(from, to).map_or(0.0, |sp| sp.ub1_f64)
    }

    #[inline]
    pub(crate) fn span_edges(&self, span: PairSpan) -> &[IndexedBaseEdge] {
        let s = span.start as usize;
        let e = s + span.len as usize;
        &self.pair_edges[s..e]
    }

    /// Build the lossless factored CSR index + Johnson-reweighted exact admissible `ub1`/`ub2`
    /// oracle over 100% of active base edges strictly via `shared_flat_hot_pool()` (`mev-hot-*`,
    /// `ComputePriorityTier::CriticalCutover`, `ComputeStage::Cutover`). Imposes ZERO edge caps,
    /// ZERO bucket caps, and ZERO hub caps (A12).
    pub(crate) fn build(
        session: &JointSessionState,
        hub_tokens: &[u32],
        allow_protocol_repeats: bool,
        max_base_hops: u8,
    ) -> std::result::Result<Self, String> {
        let (pool, hint) = match current_flat_exec_hint() {
            Some(h) if h.tier == ComputePriorityTier::BackgroundBulk => (
                shared_flat_bulk_pool(),
                FlatExecHint::bulk().with_stage(ComputeStage::Cutover),
            ),
            _ => (shared_flat_hot_pool(), FlatExecHint::cutover()),
        };
        Self::build_inner_on_pool(
            session,
            hub_tokens,
            allow_protocol_repeats,
            max_base_hops,
            None,
            None,
            true,
            pool,
            hint,
        )
    }

    /// Builds on `shared_flat_hot_pool()` (`CriticalCutover`, `Cutover`) with explicit self-heal
    /// overrides and optional 2-pool-core mask (`P0-04`, `P0-06`, `C12.2C`).
    pub(crate) fn build_with_self_heal_hot(
        session: &JointSessionState,
        hub_tokens: &[u32],
        allow_protocol_repeats: bool,
        max_base_hops: u8,
        disabled_slots: &FxHashSet<u32>,
        patched_quotes: &FxHashMap<u32, (BigUint, BigUint)>,
        apply_two_pool_core: bool,
    ) -> std::result::Result<Self, String> {
        Self::build_inner_on_pool(
            session,
            hub_tokens,
            allow_protocol_repeats,
            max_base_hops,
            (!disabled_slots.is_empty()).then_some(disabled_slots),
            (!patched_quotes.is_empty()).then_some(patched_quotes),
            apply_two_pool_core,
            shared_flat_hot_pool(),
            FlatExecHint::cutover(),
        )
    }

    /// Rebuilds the lossless closure index strictly on `shared_flat_bulk_pool()` (`mev-bulk-*`,
    /// `ComputePriorityTier::BackgroundBulk`, `ComputeStage::BulkMaintenance`, with automatic
    /// bounded yield + min progress guarantee) masking self-healed disabled slots and clamping
    /// downward-drifted quotes (ZERO `HOT_POOL` theft).
    pub(crate) fn build_with_self_heal_on_bulk_pool(
        session: &JointSessionState,
        hub_tokens: &[u32],
        allow_protocol_repeats: bool,
        max_base_hops: u8,
        disabled_slots: &FxHashSet<u32>,
        patched_quotes: &FxHashMap<u32, (BigUint, BigUint)>,
    ) -> std::result::Result<Self, String> {
        Self::build_inner_on_pool(
            session,
            hub_tokens,
            allow_protocol_repeats,
            max_base_hops,
            (!disabled_slots.is_empty()).then_some(disabled_slots),
            (!patched_quotes.is_empty()).then_some(patched_quotes),
            true,
            shared_flat_bulk_pool(),
            FlatExecHint::bulk(),
        )
    }

    #[cfg(test)]
    pub(crate) fn build_on_pool(
        session: &JointSessionState,
        hub_tokens: &[u32],
        allow_protocol_repeats: bool,
        max_base_hops: u8,
        pool: &Arc<FlatComputePool>,
        hint: FlatExecHint,
    ) -> std::result::Result<Self, String> {
        Self::build_inner_on_pool(
            session,
            hub_tokens,
            allow_protocol_repeats,
            max_base_hops,
            None,
            None,
            true,
            pool,
            hint,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn build_inner_on_pool(
        session: &JointSessionState,
        hub_tokens: &[u32],
        allow_protocol_repeats: bool,
        max_base_hops: u8,
        disabled_slots: Option<&FxHashSet<u32>>,
        patched_quotes: Option<&FxHashMap<u32, (BigUint, BigUint)>>,
        apply_two_pool_core: bool,
        pool: &Arc<FlatComputePool>,
        hint: FlatExecHint,
    ) -> std::result::Result<Self, String> {
        if !session.is_valid() {
            return Err(
                "joint graph session must be initialized before building frozen closure"
                    .to_string(),
            );
        }

        let snap = session.read_snapshot();
        let tokens_len = snap.tokens_len;
        let edges = snap.edges();
        let all_out = snap.all_out();
        let two_pool_core_filtered = apply_two_pool_core && snap.two_pool_core_alive().is_some();
        let owned_disabled = disabled_slots.cloned().unwrap_or_default();
        let owned_patched = patched_quotes.cloned().unwrap_or_default();

        // Deduplicate valid requested hub tokens preserving deterministic caller order (no cap!).
        let mut hubs: Vec<u32> = Vec::with_capacity(hub_tokens.len());
        let mut hub_set: FxHashSet<u32> =
            FxHashSet::with_capacity_and_hasher(hub_tokens.len() + 8, Default::default());
        for &t in hub_tokens {
            if (t as usize) < tokens_len && hub_set.insert(t) {
                hubs.push(t);
            }
        }

        // Lossless index supports ANY hop depth 1..=5 at identical build cost; store at least 5
        // so queries at max_hops=5/6 never trigger spurious hop-depth rebuilds!
        let stored_max_base_hops = max_base_hops.clamp(1, 5).max(5);

        if tokens_len == 0 || edges.is_empty() {
            return Ok(Self {
                inner: Arc::new(FrozenClosureTableInner {
                    base_revision: session.base_revision(),
                    tokens_len,
                    hub_tokens: hubs,
                    hub_set,
                    allow_protocol_repeats,
                    graph_has_protocol: false,
                    max_base_hops: stored_max_base_hops,
                    two_pool_core_filtered,
                    max_global_edge_ub1: 0.0,
                    disabled_slots: owned_disabled,
                    patched_quotes: owned_patched,
                    token_scale: vec![1.0; tokens_len],
                    live_out_id: vec![u32::MAX; tokens_len],
                    live_out_to_raw: Vec::new(),
                    live_out_to_tok_lid: Vec::new(),
                    live_tok_id: vec![u32::MAX; tokens_len],
                    live_tok_to_raw: Vec::new(),
                    live_tok_count: 0,
                    token_has_out_proto: vec![0u8; tokens_len],
                    proto_out_tokens: Vec::new(),
                    proto_in_srcs: FxHashMap::default(),
                    pair_edges: Vec::new(),
                    out_offsets: vec![0u32; tokens_len + 1],
                    live_out_ends: vec![0u32; tokens_len],
                    out_pairs: Vec::new(),
                    max_any_out_ub1: vec![0.0; tokens_len],
                    in_offsets: vec![0u32; tokens_len + 1],
                    in_pairs: Vec::new(),
                    max_in_ub1: vec![0.0; tokens_len],
                    total_pair_count: 0,
                    dense_out_hub_count: 0,
                    dense_out_slot: vec![u8::MAX; tokens_len],
                    dense_out_idx: Vec::new(),
                    dense_in_slot: vec![u8::MAX; tokens_len],
                    dense_in_idx: Vec::new(),
                    dense_in_ub1: Vec::new(),
                    pair_map: FxHashMap::default(),
                    precomputed_ub2: FxHashMap::default(),
                    base_deep_cache: RwLock::new(FxHashMap::default()),
                    base_2hop_cache: RwLock::new(FxHashMap::default()),
                    base_2hop_cache_len: AtomicUsize::new(0),
                    base_deep_inflight: Mutex::new(FxHashMap::default()),
                    base_deep_compute_count: AtomicU64::new(0),
                }),
            });
        }

        // Pass 1: Edge-balanced flat per-non-empty-source-token lossless grouping & exact
        // descending rate sorting on `FlatComputePool` (ZERO nesting, ZERO Rayon!).
        let non_empty_srcs: Vec<u32> = (0..tokens_len)
            .filter(|&u| !all_out[u].is_empty())
            .map(|u| u as u32)
            .collect();

        let mut src_ranges: Vec<(usize, usize)> =
            Vec::with_capacity(non_empty_srcs.len() / 16 + 16);
        {
            let mut start = 0usize;
            while start < non_empty_srcs.len() {
                let mut end = start;
                let mut acc_edges = 0usize;
                while end < non_empty_srcs.len()
                    && (end == start || (end - start < 128 && acc_edges < 512))
                {
                    acc_edges += all_out[non_empty_srcs[end] as usize].len();
                    end += 1;
                }
                src_ranges.push((start, end));
                start = end;
            }
        }

        struct ChunkBuild {
            /// `(src, local_pair_start, local_pair_len, any_proto)`
            srcs: Vec<(u32, u32, u32, bool)>,
            edges: Vec<IndexedBaseEdge>,
            /// Sorted ascending by `to` within each `src` for O(log d) reverse-edge lookup during Johnson BFS!
            pairs: Vec<(u32, u32, u32, f64, bool)>, // (to, chunk_edge_start, len, raw_ub1_f64, has_proto)
        }

        let non_empty_srcs_arc = Arc::new(non_empty_srcs);
        let disabled_arc = Arc::new(owned_disabled);
        let patched_arc = Arc::new(owned_patched);
        let build_cancel = Arc::new(AtomicBool::new(false));
        let pool_threads = pool.thread_count();

        let chunks: Vec<ChunkBuild> = {
            let snap_c = snap.clone();
            let srcs_c = Arc::clone(&non_empty_srcs_arc);
            let dis_c = Arc::clone(&disabled_arc);
            let pat_c = Arc::clone(&patched_arc);
            #[cfg(test)]
            let is_hot_pool = pool.kind() == ComputePoolKind::Hot;
            flat_map_items_on_pool(
                pool,
                hint,
                "closure-build-pass1",
                src_ranges,
                1,
                pool_threads,
                Arc::clone(&build_cancel),
                None,
                None,
                false,
                move |_idx, &(r_start, r_end)| {
                    #[cfg(test)]
                    if is_hot_pool {
                        record_last_closure_build_thread();
                    }
                    let edges = snap_c.edges();
                    let slot_active = snap_c.slot_active();
                    let words = snap_c.bigint_words();
                    let all_out = snap_c.all_out();
                    let has_extra_global = snap_c.has_extra_resources();
                    let core_mask = if apply_two_pool_core {
                        snap_c.two_pool_core_alive()
                    } else {
                        None
                    };
                    let ds_opt = (!dis_c.is_empty()).then_some(dis_c.as_ref());
                    let pq_opt = (!pat_c.is_empty()).then_some(pat_c.as_ref());
                    let src_chunk = &srcs_c[r_start..r_end];
                    let mut c_srcs: Vec<(u32, u32, u32, bool)> =
                        Vec::with_capacity(src_chunk.len());
                    let mut c_edges: Vec<IndexedBaseEdge> = Vec::new();
                    let mut c_pairs: Vec<(u32, u32, u32, f64, bool)> = Vec::new();
                    let mut tmp: Vec<(u32, IndexedBaseEdge)> = Vec::new();
                    for &u_u32 in src_chunk {
                        let u = u_u32 as usize;
                        let raw_out = &all_out[u];
                        tmp.clear();
                        let mut any_proto = false;
                        for &eid in raw_out {
                            let idx = eid as usize;
                            if idx >= edges.len()
                                || !slot_active[idx]
                                || core_mask.is_some_and(|m| !m[idx])
                                || ds_opt.is_some_and(|ds| ds.contains(&eid))
                            {
                                continue;
                            }
                            let e = &edges[idx];
                            if !e.has_value
                                || (e.to as usize) >= tokens_len
                                || e.rate_n.start == e.rate_n.end
                                || e.rate_d.start == e.rate_d.end
                            {
                                continue;
                            }
                            let (ratio_f64, exact_only) = resolve_base_edge_rate(eid, e, pq_opt);
                            if e.is_protocol {
                                any_proto = true;
                            }
                            let has_extra_resources =
                                has_extra_global && !snap_c.extra_resources_of(idx).is_empty();
                            tmp.push((
                                e.to,
                                IndexedBaseEdge {
                                    edge_idx: eid,
                                    pool: e.pool,
                                    ratio_f64,
                                    exact_only,
                                    is_protocol: e.is_protocol,
                                    has_extra_resources,
                                },
                            ));
                        }
                        if tmp.is_empty() {
                            continue;
                        }
                        if tmp.len() > 1 {
                            tmp.sort_unstable_by(|a, b| {
                                a.0.cmp(&b.0).then_with(|| {
                                    cmp_indexed_edge_desc(edges, words, pq_opt, &a.1, &b.1)
                                })
                            });
                        }
                        let local_pair_start = c_pairs.len() as u32;
                        let mut i = 0usize;
                        while i < tmp.len() {
                            let to = tmp[i].0;
                            let start = c_edges.len() as u32;
                            let mut has_proto = false;
                            while i < tmp.len() && tmp[i].0 == to {
                                let ie = tmp[i].1;
                                has_proto |= ie.is_protocol;
                                c_edges.push(ie);
                                i += 1;
                            }
                            let len = (c_edges.len() as u32) - start;
                            let ub1_f64 = c_edges[start as usize].ratio_f64;
                            c_pairs.push((to, start, len, ub1_f64, has_proto));
                        }
                        let local_pair_len = (c_pairs.len() as u32) - local_pair_start;
                        c_srcs.push((u_u32, local_pair_start, local_pair_len, any_proto));
                    }
                    ChunkBuild {
                        srcs: c_srcs,
                        edges: c_edges,
                        pairs: c_pairs,
                    }
                },
            )?
        };
        let owned_disabled = Arc::try_unwrap(disabled_arc).unwrap_or_else(|a| (*a).clone());
        let owned_patched = Arc::try_unwrap(patched_arc).unwrap_or_else(|a| (*a).clone());
        let non_empty_srcs_len = non_empty_srcs_arc.len();
        drop(non_empty_srcs_arc);

        // Pass 2a: Flatten chunks into compact CSR (`pair_edges`, `out_offsets`, `out_pairs`,
        // `in_offsets`, `in_pairs`), assign dense `live_out_id` ONLY to tokens with >= 1 outgoing
        // active base edge, and record `proto_out_tokens`.
        let total_edges: usize = chunks.iter().map(|c| c.edges.len()).sum();
        let total_pairs: usize = chunks.iter().map(|c| c.pairs.len()).sum();
        let mut graph_has_protocol = false;

        let mut pair_edges: Vec<IndexedBaseEdge> = Vec::with_capacity(total_edges);
        let mut out_offsets: Vec<u32> = vec![0u32; tokens_len + 1];
        let mut out_pairs: Vec<OutPairEntry> = Vec::with_capacity(total_pairs);
        let mut in_counts: Vec<u32> = vec![0u32; tokens_len];
        let mut live_out_id: Vec<u32> = vec![u32::MAX; tokens_len];
        let mut live_out_to_raw: Vec<u32> = Vec::with_capacity(non_empty_srcs_len);
        let mut live_out_count = 0usize;
        let mut token_has_out_proto: Vec<u8> = vec![0u8; tokens_len];
        let mut proto_out_tokens: Vec<u32> = Vec::new();
        let mut proto_in_srcs: FxHashMap<u32, Vec<u32>> = FxHashMap::default();

        let mut cursor_u = 0usize;
        for chunk in chunks {
            let chunk_edge_base = pair_edges.len() as u32;
            pair_edges.extend(chunk.edges);
            for (u_u32, p_start, p_len, any_proto) in chunk.srcs {
                let u = u_u32 as usize;
                while cursor_u < u {
                    out_offsets[cursor_u + 1] = out_pairs.len() as u32;
                    cursor_u += 1;
                }
                live_out_id[u] = live_out_count as u32;
                live_out_to_raw.push(u_u32);
                live_out_count += 1;
                if any_proto {
                    token_has_out_proto[u] = 1;
                    proto_out_tokens.push(u_u32);
                    graph_has_protocol = true;
                }
                let ps = p_start as usize;
                let pe = ps + p_len as usize;
                for &(to, local_edge_start, len, ub1_f64, has_proto) in &chunk.pairs[ps..pe] {
                    let span = PairSpan {
                        start: chunk_edge_base + local_edge_start,
                        len,
                        ub1_f64,
                        has_proto,
                    };
                    out_pairs.push(OutPairEntry { to, span });
                    if has_proto {
                        proto_in_srcs.entry(to).or_default().push(u_u32);
                    }
                    in_counts[to as usize] += 1;
                }
                out_offsets[u + 1] = out_pairs.len() as u32;
                cursor_u = u + 1;
            }
        }
        while cursor_u < tokens_len {
            out_offsets[cursor_u + 1] = out_pairs.len() as u32;
            cursor_u += 1;
        }

        // Scatter incoming pairs CSR (`in_offsets`, `in_pairs`) in O(P).
        let mut in_offsets: Vec<u32> = Vec::with_capacity(tokens_len + 1);
        let mut acc = 0u32;
        in_offsets.push(0);
        for &c in &in_counts {
            acc += c;
            in_offsets.push(acc);
        }
        let mut in_pairs: Vec<InPairEntry> = vec![
            InPairEntry {
                from: 0,
                span: PairSpan {
                    start: 0,
                    len: 0,
                    ub1_f64: 0.0,
                    has_proto: false,
                },
            };
            total_pairs
        ];
        let mut in_write_pos = in_offsets[..tokens_len].to_vec();
        for u in 0..tokens_len {
            let s = out_offsets[u] as usize;
            let e = out_offsets[u + 1] as usize;
            if s == e {
                continue;
            }
            let u32_u = u as u32;
            for entry in &out_pairs[s..e] {
                let dst = entry.to as usize;
                let pos = in_write_pos[dst] as usize;
                in_write_pos[dst] += 1;
                in_pairs[pos] = InPairEntry {
                    from: u32_u,
                    span: entry.span,
                };
            }
        }

        // Pass 2b: Telescoping forward + backward BFS scales (`P0-03`):
        // Seed WETH = 1.0 and all known finite positive `token_seed_scales` (known WETH marks),
        // then propagate via forward + backward BFS across ALL active directed edges
        // (`scale(to) = scale(from) / raw_rate(from->to)` or geometric mean when bidirectional;
        // `scale(from) = scale(to) * raw_rate(from->to)`). Any remaining disconnected components
        // seed their highest-degree token to 1.0 and BFS across the component; isolated tokens
        // fall back to 1.0. Along EVERY closed cycle, `scale(to) / scale(from)` telescopes
        // identically to 1.0, preserving 100% lossless 5-6 hop unvalued cycles AND tight f64 B&B!
        let mut token_scale: Vec<f64> = vec![0.0_f64; tokens_len];
        let mut queue: VecDeque<usize> = VecDeque::with_capacity(live_out_count.min(16_384));
        let seed_scales = session.token_seed_scales();

        let bfs_expand = |token_scale: &mut [f64], queue: &mut VecDeque<usize>| {
            while let Some(a) = queue.pop_front() {
                let sa = token_scale[a];
                let a_u32 = a as u32;
                let os = out_offsets[a] as usize;
                let oe = out_offsets[a + 1] as usize;
                for ent in &out_pairs[os..oe] {
                    let b = ent.to as usize;
                    if token_scale[b] != 0.0 {
                        continue;
                    }
                    let r_ab = ent.span.ub1_f64;
                    if !r_ab.is_finite() || r_ab <= 0.0 {
                        continue;
                    }
                    let bs = out_offsets[b] as usize;
                    let be = out_offsets[b + 1] as usize;
                    let r_ba_opt = out_pairs[bs..be]
                        .binary_search_by_key(&a_u32, |x| x.to)
                        .ok()
                        .map(|idx| out_pairs[bs + idx].span.ub1_f64)
                        .filter(|&r| r.is_finite() && r > 0.0);
                    let sb = if let Some(r_ba) = r_ba_opt {
                        let ratio = r_ba / r_ab;
                        if ratio.is_finite() && ratio > 0.0 {
                            sa * ratio.sqrt()
                        } else {
                            sa / r_ab
                        }
                    } else {
                        sa / r_ab
                    };
                    if sb.is_finite() && (1e-100..=1e100).contains(&sb) {
                        token_scale[b] = sb;
                        queue.push_back(b);
                    }
                }
                let is = in_offsets[a] as usize;
                let ie = in_offsets[a + 1] as usize;
                for ent in &in_pairs[is..ie] {
                    let b = ent.from as usize;
                    if token_scale[b] != 0.0 {
                        continue;
                    }
                    let r_ba = ent.span.ub1_f64;
                    if !r_ba.is_finite() || r_ba <= 0.0 {
                        continue;
                    }
                    let sb = sa * r_ba;
                    if sb.is_finite() && (1e-100..=1e100).contains(&sb) {
                        token_scale[b] = sb;
                        queue.push_back(b);
                    }
                }
            }
        };

        // Seed primary unit-scale anchors first (WETH / native ETH with `seed_scale == 1.0`),
        // falling back to the highest-degree token in the graph when none is marked 1.0.
        // Expanding live Johnson geometric-mean potentials from WETH first prevents stale
        // `token_marks` from skewing `norm_rate(WETH <-> t)` above `1.0`, while forward + backward
        // BFS covers ALL 5-6 hop unvalued long-tail tokens (`P0-03`). Disconnected components then
        // seed their highest-degree token from known `token_marks` (or `1.0`) and BFS across it.
        let mut unit_anchors: Vec<(usize, usize)> = Vec::new();
        for t in 0..tokens_len.min(seed_scales.len()) {
            if (seed_scales[t] - 1.0).abs() < 1e-12 {
                let deg = (out_offsets[t + 1] - out_offsets[t]) as usize + (in_counts[t] as usize);
                if deg > 0 {
                    unit_anchors.push((deg, t));
                }
            }
        }
        if !unit_anchors.is_empty() {
            unit_anchors.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            for (_, t) in unit_anchors {
                if token_scale[t] == 0.0 {
                    token_scale[t] = 1.0;
                    queue.push_back(t);
                }
            }
            bfs_expand(&mut token_scale, &mut queue);
        }

        // Cover any remaining unvisited connected components (or entire graph when no unit seed
        // was supplied), starting from highest-degree unvisited anchor per component (seeding from
        // `token_seed_scales` when available, otherwise `1.0`).
        let mut unvisited_by_deg: Vec<(usize, usize)> = (0..tokens_len)
            .filter_map(|t| {
                if token_scale[t] != 0.0 {
                    return None;
                }
                let deg = (out_offsets[t + 1] - out_offsets[t]) as usize + (in_counts[t] as usize);
                (deg > 0).then_some((deg, t))
            })
            .collect();
        unvisited_by_deg.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        for (_, t) in unvisited_by_deg {
            if token_scale[t] != 0.0 {
                continue;
            }
            let init_s = seed_scales
                .get(t)
                .copied()
                .filter(|s| s.is_finite() && (1e-100..=1e100).contains(s))
                .unwrap_or(1.0);
            token_scale[t] = init_s;
            queue.push_back(t);
            bfs_expand(&mut token_scale, &mut queue);
        }
        for (t, s) in token_scale.iter_mut().enumerate() {
            if *s == 0.0 {
                *s = seed_scales
                    .get(t)
                    .copied()
                    .filter(|v| v.is_finite() && (1e-100..=1e100).contains(v))
                    .unwrap_or(1.0);
            }
        }

        // Pass 2b-ii (`C12.3C-1` `P3`): Bidirectional Minimax Log-Potential Relaxation.
        // Single-pass BFS fixes each token's scale from its first discovered path, which can
        // leave `max_global_edge_ub1 ~ 1e22` on graphs with dust/inconsistent pools. Running
        // coordinate-descent minimax relaxation in log-space (`phi[t] = 0.5 * (lo[t] + hi[t])`,
        // where `lo[t] = max_{t->v} (ln r_{tv} + phi[v])` and `hi[t] = min_{w->t} (phi[w] - ln r_{wt})`)
        // collapses `max_global_edge_ub1` to near-optimal while preserving the exact telescopic
        // cycle-product invariant (`prod (scale[to] / scale[from]) == 1.0`, 100% lossless!).
        relax_minimax_token_scales(
            &mut token_scale,
            &out_offsets,
            &out_pairs,
            &in_offsets,
            &in_pairs,
            MINIMAX_POTENTIAL_ROUNDS,
        );

        // Parallel 4-thread reweighting of `pair_edges`, partitioned+sorted `out_pairs`, sorted
        // `in_pairs`, and O(1) dense hub index + small non-hub `pair_map` construction!
        let mut live_out_ends: Vec<u32> = vec![0u32; tokens_len];
        let mut max_any_out_ub1: Vec<f64> = vec![0.0_f64; tokens_len];
        let mut max_in_ub1: Vec<f64> = vec![0.0_f64; tokens_len];

        // Assign compact `live_tok_id` (`0..live_tok_count`) ONLY to tokens with at least one
        // active base incoming or outgoing edge (`base_out_deg > 0 || base_in_deg > 0`).
        // On 80k-token mainnet catalogs with ~44k quoted edges, `live_tok_count ~ 6k–10k`
        // (8x–13x smaller than `tokens_len`), restoring `dense_cap = 32` & L2-resident deep bounds!
        let mut live_tok_id: Vec<u32> = vec![u32::MAX; tokens_len];
        let mut live_tok_to_raw: Vec<u32> = Vec::with_capacity(live_out_count + 256);
        for t in 0..tokens_len {
            if out_offsets[t + 1] > out_offsets[t] || in_counts[t] > 0 {
                live_tok_id[t] = live_tok_to_raw.len() as u32;
                live_tok_to_raw.push(t as u32);
            }
        }
        let live_tok_count = live_tok_to_raw.len();
        let live_out_to_tok_lid: Vec<u32> = live_out_to_raw
            .iter()
            .map(|&raw| live_tok_id[raw as usize])
            .collect();

        // Build direct-indexed O(1) lookup slot assignments from CSR degrees, gated on
        // compact `live_tok_count` (`<= 32_768` -> full 32 hub slots, `<= 65_536` -> 8, `> 65_536` -> 0).
        let dense_cap = if live_tok_count <= 32_768 {
            DENSE_HUB_INDEX_MAX_SLOTS
        } else if live_tok_count <= 65_536 {
            8
        } else {
            0
        };
        let mut dense_out_slot: Vec<u8> = vec![u8::MAX; tokens_len];
        let mut dense_in_slot: Vec<u8> = vec![u8::MAX; tokens_len];
        let mut dense_out_hubs: Vec<usize> = Vec::new();
        let mut dense_in_hubs: Vec<usize> = Vec::new();
        if dense_cap > 0 {
            let mut out_rank: Vec<(u32, usize)> = (0..tokens_len)
                .filter_map(|u| {
                    let deg = out_offsets[u + 1] - out_offsets[u];
                    if deg >= DENSE_HUB_INDEX_MIN_DEG {
                        Some((deg, u))
                    } else {
                        None
                    }
                })
                .collect();
            out_rank.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            out_rank.truncate(dense_cap);
            for (slot, &(_, u)) in out_rank.iter().enumerate() {
                dense_out_slot[u] = slot as u8;
                dense_out_hubs.push(u);
            }

            let mut in_rank: Vec<(u32, usize)> = (0..tokens_len)
                .filter_map(|v| {
                    let deg = in_counts[v];
                    if deg >= DENSE_HUB_INDEX_MIN_DEG {
                        Some((deg, v))
                    } else {
                        None
                    }
                })
                .collect();
            in_rank.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            in_rank.truncate(dense_cap);
            for (slot, &(_, v)) in in_rank.iter().enumerate() {
                dense_in_slot[v] = slot as u8;
                dense_in_hubs.push(v);
            }
        }

        let dense_out_hub_count = dense_out_hubs.len();
        // Pass 2c: Reweight `pair_edges` into Johnson-reweighted coordinates, then run pair-balanced
        // parallel CSR partition/sort for BOTH `out_pairs` and `in_pairs` in ONE flat wave on `pool`!
        for pe in &mut pair_edges {
            if !pe.exact_only {
                let e = &edges[pe.edge_idx as usize];
                let nr = norm_rate(
                    pe.ratio_f64,
                    token_scale[e.from as usize],
                    token_scale[e.to as usize],
                );
                if nr.is_finite() && nr > 0.0 {
                    pe.ratio_f64 = nr;
                } else {
                    pe.ratio_f64 = f64::INFINITY;
                    pe.exact_only = true;
                }
            }
        }

        let pair_edges_arc = Arc::new(pair_edges);
        let out_offsets_arc = Arc::new(out_offsets);
        let in_offsets_arc = Arc::new(in_offsets);
        let live_out_id_arc = Arc::new(live_out_id);
        let live_tok_id_arc = Arc::new(live_tok_id);

        enum SortTask {
            Out {
                t_start: usize,
                t_end: usize,
                pairs: Mutex<Vec<OutPairEntry>>,
            },
            In {
                t_start: usize,
                t_end: usize,
                pairs: Mutex<Vec<InPairEntry>>,
            },
        }
        enum SortResult {
            Out {
                t_start: usize,
                pairs: Vec<OutPairEntry>,
                ends: Vec<u32>,
                maxs: Vec<f64>,
            },
            In {
                t_start: usize,
                pairs: Vec<InPairEntry>,
                maxs: Vec<f64>,
            },
        }

        let pair_step = (total_pairs / 16).max(256);
        let mut out_ranges: Vec<(usize, usize)> = Vec::with_capacity(24);
        {
            let mut t_start = 0usize;
            while t_start < tokens_len {
                let base_off = out_offsets_arc[t_start] as usize;
                let mut t_end = t_start + 1;
                while t_end < tokens_len
                    && ((out_offsets_arc[t_end] as usize) - base_off) < pair_step
                {
                    t_end += 1;
                }
                out_ranges.push((t_start, t_end));
                t_start = t_end;
            }
        }
        let mut in_ranges: Vec<(usize, usize)> = Vec::with_capacity(24);
        {
            let mut t_start = 0usize;
            while t_start < tokens_len {
                let base_off = in_offsets_arc[t_start] as usize;
                let mut t_end = t_start + 1;
                while t_end < tokens_len
                    && ((in_offsets_arc[t_end] as usize) - base_off) < pair_step
                {
                    t_end += 1;
                }
                in_ranges.push((t_start, t_end));
                t_start = t_end;
            }
        }

        // Extract owned contiguous chunks via O(N) reverse `split_off` (zero extra copies!).
        let mut out_tasks: Vec<SortTask> = Vec::with_capacity(out_ranges.len());
        for &(t_start, t_end) in out_ranges.iter().rev() {
            let p_start = out_offsets_arc[t_start] as usize;
            let chunk_pairs = out_pairs.split_off(p_start);
            out_tasks.push(SortTask::Out {
                t_start,
                t_end,
                pairs: Mutex::new(chunk_pairs),
            });
        }
        out_tasks.reverse();

        let mut in_tasks: Vec<SortTask> = Vec::with_capacity(in_ranges.len());
        for &(t_start, t_end) in in_ranges.iter().rev() {
            let p_start = in_offsets_arc[t_start] as usize;
            let chunk_pairs = in_pairs.split_off(p_start);
            in_tasks.push(SortTask::In {
                t_start,
                t_end,
                pairs: Mutex::new(chunk_pairs),
            });
        }
        in_tasks.reverse();

        let mut sort_tasks: Vec<SortTask> =
            Vec::with_capacity(out_tasks.len() + in_tasks.len());
        sort_tasks.extend(out_tasks);
        sort_tasks.extend(in_tasks);

        let sort_results: Vec<SortResult> = {
            let pe_c = Arc::clone(&pair_edges_arc);
            let oo_c = Arc::clone(&out_offsets_arc);
            let io_c = Arc::clone(&in_offsets_arc);
            let lo_c = Arc::clone(&live_out_id_arc);
            flat_map_items_on_pool(
                pool,
                hint,
                "closure-build-sort",
                sort_tasks,
                1,
                pool_threads,
                Arc::clone(&build_cancel),
                None,
                None,
                false,
                move |_idx, task| match task {
                    SortTask::Out {
                        t_start,
                        t_end,
                        pairs,
                    } => {
                        let t_start = *t_start;
                        let t_end = *t_end;
                        let mut p_slice = std::mem::take(
                            &mut *pairs.lock().unwrap_or_else(|e| e.into_inner()),
                        );
                        let t_cnt = t_end - t_start;
                        let mut e_slice = vec![0u32; t_cnt];
                        let mut m_slice = vec![0.0_f64; t_cnt];
                        let base_off = oo_c[t_start] as usize;
                        for local_i in 0..t_cnt {
                            let u = t_start + local_i;
                            let s = oo_c[u] as usize;
                            let e = oo_c[u + 1] as usize;
                            if s == e {
                                e_slice[local_i] = s as u32;
                                continue;
                            }
                            let slice = &mut p_slice[(s - base_off)..(e - base_off)];
                            let mut max_any = 0.0_f64;
                            for ent in slice.iter_mut() {
                                ent.span.ub1_f64 = pe_c[ent.span.start as usize].ratio_f64;
                                if ent.span.ub1_f64 > max_any {
                                    max_any = ent.span.ub1_f64;
                                }
                            }
                            m_slice[local_i] = max_any;
                            let mut live_len = 0usize;
                            for idx in 0..slice.len() {
                                if lo_c[slice[idx].to as usize] != u32::MAX {
                                    if idx != live_len {
                                        slice.swap(idx, live_len);
                                    }
                                    live_len += 1;
                                }
                            }
                            if live_len > 1 {
                                slice[..live_len].sort_unstable_by(|a, b| {
                                    cmp_ub_desc(a.span.ub1_f64, b.span.ub1_f64)
                                        .then_with(|| a.to.cmp(&b.to))
                                });
                            }
                            e_slice[local_i] = (s + live_len) as u32;
                        }
                        SortResult::Out {
                            t_start,
                            pairs: p_slice,
                            ends: e_slice,
                            maxs: m_slice,
                        }
                    }
                    SortTask::In {
                        t_start,
                        t_end,
                        pairs,
                    } => {
                        let t_start = *t_start;
                        let t_end = *t_end;
                        let mut p_slice = std::mem::take(
                            &mut *pairs.lock().unwrap_or_else(|e| e.into_inner()),
                        );
                        let t_cnt = t_end - t_start;
                        let mut m_slice = vec![0.0_f64; t_cnt];
                        let base_off = io_c[t_start] as usize;
                        for (local_i, max_slot) in m_slice.iter_mut().enumerate() {
                            let v = t_start + local_i;
                            let s = io_c[v] as usize;
                            let e = io_c[v + 1] as usize;
                            if s == e {
                                continue;
                            }
                            let slice = &mut p_slice[(s - base_off)..(e - base_off)];
                            for ent in slice.iter_mut() {
                                ent.span.ub1_f64 = pe_c[ent.span.start as usize].ratio_f64;
                            }
                            if slice.len() > 1 {
                                slice.sort_unstable_by(|a, b| {
                                    cmp_ub_desc(a.span.ub1_f64, b.span.ub1_f64)
                                        .then_with(|| a.from.cmp(&b.from))
                                });
                            }
                            *max_slot = slice[0].span.ub1_f64;
                        }
                        SortResult::In {
                            t_start,
                            pairs: p_slice,
                            maxs: m_slice,
                        }
                    }
                },
            )?
        };

        out_pairs = Vec::with_capacity(total_pairs);
        in_pairs = Vec::with_capacity(total_pairs);
        for res in sort_results {
            match res {
                SortResult::Out {
                    t_start,
                    pairs,
                    ends,
                    maxs,
                } => {
                    let len = ends.len();
                    out_pairs.extend(pairs);
                    live_out_ends[t_start..t_start + len].copy_from_slice(&ends);
                    max_any_out_ub1[t_start..t_start + len].copy_from_slice(&maxs);
                }
                SortResult::In {
                    t_start,
                    pairs,
                    maxs,
                } => {
                    let len = maxs.len();
                    in_pairs.extend(pairs);
                    max_in_ub1[t_start..t_start + len].copy_from_slice(&maxs);
                }
            }
        }

        // Pass 2d: Populate direct-indexed dense hub rows and non-hub `pair_map` tail concurrently
        // on `FlatComputePool` (zero nested joins!).
        let out_pairs_arc = Arc::new(out_pairs);
        let in_pairs_arc = Arc::new(in_pairs);
        let dense_out_slot_arc = Arc::new(dense_out_slot);
        let dense_in_slot_arc = Arc::new(dense_in_slot);
        let dense_out_hubs_arc = Arc::new(dense_out_hubs);
        let dense_in_hubs_arc = Arc::new(dense_in_hubs);

        enum DenseTask {
            DenseOut,
            DenseIn,
            PairMap,
        }
        enum DenseResult {
            DenseOut(Vec<u32>),
            DenseIn(Vec<u32>, Vec<f32>),
            PairMap(FxHashMap<u64, PairSpan>),
        }

        let dense_results: Vec<DenseResult> = {
            let op_c = Arc::clone(&out_pairs_arc);
            let ip_c = Arc::clone(&in_pairs_arc);
            let oo_c = Arc::clone(&out_offsets_arc);
            let io_c = Arc::clone(&in_offsets_arc);
            let lti_c = Arc::clone(&live_tok_id_arc);
            let dos_c = Arc::clone(&dense_out_slot_arc);
            let dis_c = Arc::clone(&dense_in_slot_arc);
            let doh_c = Arc::clone(&dense_out_hubs_arc);
            let dih_c = Arc::clone(&dense_in_hubs_arc);
            flat_map_items_on_pool(
                pool,
                hint,
                "closure-build-dense",
                vec![DenseTask::DenseOut, DenseTask::DenseIn, DenseTask::PairMap],
                1,
                pool_threads,
                Arc::clone(&build_cancel),
                None,
                None,
                false,
                move |_idx, task| match task {
                    DenseTask::DenseOut => {
                        let mut out_idx = vec![u32::MAX; doh_c.len() * live_tok_count];
                        if live_tok_count > 0 {
                            for (slot, &u) in doh_c.iter().enumerate() {
                                let row =
                                    &mut out_idx[slot * live_tok_count..(slot + 1) * live_tok_count];
                                let s = oo_c[u] as usize;
                                let e = oo_c[u + 1] as usize;
                                for pos in s..e {
                                    let to_lid = lti_c[op_c[pos].to as usize];
                                    debug_assert_ne!(to_lid, u32::MAX);
                                    row[to_lid as usize] = pos as u32;
                                }
                            }
                        }
                        DenseResult::DenseOut(out_idx)
                    }
                    DenseTask::DenseIn => {
                        let mut in_idx = vec![u32::MAX; dih_c.len() * live_tok_count];
                        let mut in_ub1 = vec![0.0_f32; dih_c.len() * live_tok_count];
                        if live_tok_count > 0 {
                            for (slot, &v) in dih_c.iter().enumerate() {
                                let idx_row =
                                    &mut in_idx[slot * live_tok_count..(slot + 1) * live_tok_count];
                                let ub_row =
                                    &mut in_ub1[slot * live_tok_count..(slot + 1) * live_tok_count];
                                let s = io_c[v] as usize;
                                let e = io_c[v + 1] as usize;
                                for (pos, ent) in ip_c.iter().enumerate().take(e).skip(s) {
                                    let f_lid = lti_c[ent.from as usize];
                                    debug_assert_ne!(f_lid, u32::MAX);
                                    idx_row[f_lid as usize] = pos as u32;
                                    ub_row[f_lid as usize] = to_f32_upper(ent.span.ub1_f64);
                                }
                            }
                        }
                        DenseResult::DenseIn(in_idx, in_ub1)
                    }
                    DenseTask::PairMap => {
                        let mut pm: FxHashMap<u64, PairSpan> = FxHashMap::with_capacity_and_hasher(
                            (total_pairs / 4).max(64),
                            Default::default(),
                        );
                        for u in 0..tokens_len {
                            if dos_c[u] != u8::MAX {
                                continue;
                            }
                            let s = oo_c[u] as usize;
                            let e = oo_c[u + 1] as usize;
                            if s == e {
                                continue;
                            }
                            let u_u32 = u as u32;
                            for ent in &op_c[s..e] {
                                if dis_c[ent.to as usize] == u8::MAX {
                                    pm.insert(pair_key(u_u32, ent.to), ent.span);
                                }
                            }
                        }
                        DenseResult::PairMap(pm)
                    }
                },
            )?
        };

        let mut dense_out_idx: Vec<u32> = Vec::new();
        let mut dense_in_idx: Vec<u32> = Vec::new();
        let mut dense_in_ub1: Vec<f32> = Vec::new();
        let mut pair_map: FxHashMap<u64, PairSpan> = FxHashMap::default();
        for res in dense_results {
            match res {
                DenseResult::DenseOut(v) => dense_out_idx = v,
                DenseResult::DenseIn(i, u) => {
                    dense_in_idx = i;
                    dense_in_ub1 = u;
                }
                DenseResult::PairMap(pm) => pair_map = pm,
            }
        }

        // Pass 3: Precompute exact admissible 12-byte Top-2-witness 2-hop upper bounds + sorted
        // descending `(tok, best)` tables for all active `hub_tokens` (up to `PRECOMPUTED_UB2_MAX_HUBS`),
        // padded with top-degree hubs to at least `PRECOMPUTED_UB2_MIN_TARGETS` in parallel on
        // `FlatComputePool` using an 8-byte compact incoming edge array (zero FxHashMap on mainnet!).
        let mut hub_targets: Vec<(u32, u32)> = Vec::with_capacity(hubs.len());
        let mut other_targets: Vec<(u32, u32)> = Vec::new();
        for (t, &deg) in in_counts.iter().enumerate().take(tokens_len) {
            if deg > 0 {
                let t_u32 = t as u32;
                if hub_set.contains(&t_u32) {
                    hub_targets.push((deg, t_u32));
                } else {
                    other_targets.push((deg, t_u32));
                }
            }
        }
        hub_targets.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        hub_targets.truncate(PRECOMPUTED_UB2_MAX_HUBS);
        let mut target_rank: Vec<(u32, u32)> = hub_targets;
        if target_rank.len() < PRECOMPUTED_UB2_MIN_TARGETS {
            let need = PRECOMPUTED_UB2_MIN_TARGETS - target_rank.len();
            other_targets.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            other_targets.truncate(need);
            target_rank.extend(other_targets);
        }

        #[repr(C)]
        #[derive(Clone, Copy)]
        struct CompactInEdge {
            from_lid: u32,
            ub1_f32: f32,
        }
        let compact_in: Arc<Vec<CompactInEdge>> = Arc::new(
            in_pairs_arc
                .iter()
                .map(|e| CompactInEdge {
                    from_lid: live_out_id_arc[e.from as usize],
                    ub1_f32: to_f32_upper(e.span.ub1_f64),
                })
                .collect(),
        );

        #[repr(C)]
        #[derive(Clone, Copy)]
        struct CompactDenseOutEdge {
            to_lid: u32,
            ub1_hi: f32,
        }
        let compact_dense_out: Arc<Vec<(u32, u32, Vec<CompactDenseOutEdge>)>> = Arc::new(
            dense_out_hubs_arc
                .iter()
                .map(|&v_usize| {
                    let v = v_usize as u32;
                    let v_lid = live_out_id_arc[v_usize];
                    let s = out_offsets_arc[v_usize] as usize;
                    let e = live_out_ends[v_usize] as usize;
                    let mut vec = Vec::with_capacity(e - s);
                    for ent in &out_pairs_arc[s..e] {
                        let lid = live_out_id_arc[ent.to as usize];
                        if lid != u32::MAX {
                            let ub1_hi = if !ent.span.ub1_f64.is_finite() {
                                f32::INFINITY
                            } else {
                                to_f32_upper(ent.span.ub1_f64 * (1.0 + 1e-6))
                            };
                            vec.push(CompactDenseOutEdge { to_lid: lid, ub1_hi });
                        }
                    }
                    (v, v_lid, vec)
                })
                .collect(),
        );
        let live_out_to_tok_lid_arc = Arc::new(live_out_to_tok_lid);
        let use_dense_all = live_out_count <= 32_768;

        let precomputed_entries: Vec<(u32, PrecomputedUb2)> = {
            let io_c = Arc::clone(&in_offsets_arc);
            let ip_c = Arc::clone(&in_pairs_arc);
            let cin_c = Arc::clone(&compact_in);
            let cdo_c = Arc::clone(&compact_dense_out);
            let lo_c = Arc::clone(&live_out_id_arc);
            let lotl_c = Arc::clone(&live_out_to_tok_lid_arc);
            flat_map_items_on_pool(
                pool,
                hint,
                "closure-build-ub2",
                target_rank,
                1,
                pool_threads,
                Arc::clone(&build_cancel),
                None,
                None,
                false,
                move |_idx, &(deg, target)| {
                    let t_s = io_c[target as usize] as usize;
                    let t_e = io_c[target as usize + 1] as usize;
                    let mut max_ub2 = 0.0_f64;
                    if use_dense_all || deg >= DENSE_UB2_IN_DEG_THRESHOLD {
                        let mut entries = vec![Ub2Entry::default(); live_out_count];
                        let mut max_ub2_f32 = 0.0_f32;
                        for in_m_u in &ip_c[t_s..t_e] {
                            let m = in_m_u.from;
                            let r2 = in_m_u.span.ub1_f64;
                            let m_s = io_c[m as usize] as usize;
                            let m_e = io_c[m as usize + 1] as usize;
                            if m_s == m_e || r2 <= 0.0 {
                                continue;
                            }
                            let r2_hi: f32 = if !r2.is_finite() {
                                f32::INFINITY
                            } else {
                                to_f32_upper(r2 * (1.0 + 1e-6))
                            };
                            if r2_hi.is_finite() && r2_hi > 0.0 {
                                for &ce in &cin_c[m_s..m_e] {
                                    let lid = ce.from_lid as usize;
                                    if lid < live_out_count {
                                        let p = ce.ub1_f32 * r2_hi;
                                        let val = if p > 0.0 { p } else { f32::INFINITY };
                                        let ent = &mut entries[lid];
                                        if val > ent.second {
                                            if val > ent.best {
                                                ent.second = ent.best;
                                                ent.best = val;
                                                ent.best_mid = m;
                                            } else {
                                                ent.second = val;
                                            }
                                            if val > max_ub2_f32 {
                                                max_ub2_f32 = val;
                                            }
                                        }
                                    }
                                }
                            } else {
                                max_ub2_f32 = f32::INFINITY;
                                for &ce in &cin_c[m_s..m_e] {
                                    let lid = ce.from_lid as usize;
                                    if lid < live_out_count {
                                        let ent = &mut entries[lid];
                                        if ent.best_mid != u32::MAX {
                                            ent.second = ent.best;
                                        }
                                        ent.best = f32::INFINITY;
                                        ent.best_mid = m;
                                    }
                                }
                            }
                        }
                        max_ub2 = max_ub2_f32 as f64;
                        let target_lid = lo_c[target as usize];
                        let mut ub3_from_dense_out: Vec<(f32, f32)> =
                            Vec::with_capacity(cdo_c.len());
                        for &(v, v_lid, ref out_vec) in cdo_c.iter() {
                            let mut max_av = 0.0_f32;
                            let mut max_any = 0.0_f32;
                            for &oe in out_vec {
                                let ent = entries[oe.to_lid as usize];
                                if ent.best > 0.0 {
                                    let b_any = oe.ub1_hi * ent.best;
                                    let v_any = if b_any > 0.0 { b_any } else { f32::INFINITY };
                                    if v_any > max_any {
                                        max_any = v_any;
                                    }
                                    if oe.to_lid != v_lid && oe.to_lid != target_lid {
                                        let av_rhs =
                                            if ent.best_mid == v { ent.second } else { ent.best };
                                        if av_rhs > 0.0 {
                                            let b_av = oe.ub1_hi * av_rhs;
                                            let v_av = if b_av > 0.0 { b_av } else { f32::INFINITY };
                                            if v_av > max_av {
                                                max_av = v_av;
                                            }
                                        }
                                    }
                                }
                            }
                            ub3_from_dense_out.push((max_av, max_any));
                        }
                        let mut best_by_tok_lid = vec![0.0_f32; live_tok_count];
                        for (out_lid, ent) in entries.iter().enumerate() {
                            let tok_lid = lotl_c[out_lid] as usize;
                            best_by_tok_lid[tok_lid] = ent.best;
                        }
                        (
                            target,
                            PrecomputedUb2::Dense {
                                entries: Arc::new(entries),
                                best_by_tok_lid,
                                ub3_from_dense_out: Arc::new(ub3_from_dense_out),
                                max_ub2,
                            },
                        )
                    } else {
                        let mut entries: FxHashMap<u32, Ub2Entry> = FxHashMap::default();
                        for in_m_u in &ip_c[t_s..t_e] {
                            let m = in_m_u.from;
                            let r2 = in_m_u.span.ub1_f64;
                            let m_s = io_c[m as usize] as usize;
                            let m_e = io_c[m as usize + 1] as usize;
                            for in_a_m in &ip_c[m_s..m_e] {
                                let prod = mul_ub_admissible(in_a_m.span.ub1_f64, r2);
                                entries.entry(in_a_m.from).or_default().update(m, prod);
                                if prod > max_ub2 {
                                    max_ub2 = prod;
                                }
                            }
                        }
                        (
                            target,
                            PrecomputedUb2::Sparse {
                                entries: Arc::new(entries),
                                max_ub2,
                            },
                        )
                    }
                },
            )?
        };
        drop(compact_in);
        drop(compact_dense_out);
        drop(dense_out_hubs_arc);
        drop(dense_in_hubs_arc);

        let pair_edges = Arc::try_unwrap(pair_edges_arc).unwrap_or_else(|a| (*a).clone());
        let out_offsets = Arc::try_unwrap(out_offsets_arc).unwrap_or_else(|a| (*a).clone());
        let in_offsets = Arc::try_unwrap(in_offsets_arc).unwrap_or_else(|a| (*a).clone());
        let out_pairs = Arc::try_unwrap(out_pairs_arc).unwrap_or_else(|a| (*a).clone());
        let in_pairs = Arc::try_unwrap(in_pairs_arc).unwrap_or_else(|a| (*a).clone());
        let live_out_id = Arc::try_unwrap(live_out_id_arc).unwrap_or_else(|a| (*a).clone());
        let live_tok_id = Arc::try_unwrap(live_tok_id_arc).unwrap_or_else(|a| (*a).clone());
        let live_out_to_tok_lid =
            Arc::try_unwrap(live_out_to_tok_lid_arc).unwrap_or_else(|a| (*a).clone());
        let dense_out_slot = Arc::try_unwrap(dense_out_slot_arc).unwrap_or_else(|a| (*a).clone());
        let dense_in_slot = Arc::try_unwrap(dense_in_slot_arc).unwrap_or_else(|a| (*a).clone());

        let mut precomputed_ub2: FxHashMap<u32, PrecomputedUb2> =
            FxHashMap::with_capacity_and_hasher(precomputed_entries.len() + 4, Default::default());
        for (target, pre) in precomputed_entries {
            precomputed_ub2.insert(target, pre);
        }

        let mut max_global_edge_ub1 = 0.0_f64;
        for &m in &max_any_out_ub1 {
            if !m.is_finite() {
                max_global_edge_ub1 = f64::INFINITY;
                break;
            }
            if m > max_global_edge_ub1 {
                max_global_edge_ub1 = m;
            }
        }

        Ok(Self {
            inner: Arc::new(FrozenClosureTableInner {
                base_revision: session.base_revision(),
                tokens_len,
                hub_tokens: hubs,
                hub_set,
                allow_protocol_repeats,
                graph_has_protocol,
                max_base_hops: stored_max_base_hops,
                two_pool_core_filtered,
                max_global_edge_ub1,
                disabled_slots: owned_disabled,
                patched_quotes: owned_patched,
                token_scale,
                live_out_id,
                live_out_to_raw,
                live_out_to_tok_lid,
                live_tok_id,
                live_tok_to_raw,
                live_tok_count,
                token_has_out_proto,
                proto_out_tokens,
                proto_in_srcs,
                pair_edges,
                out_offsets,
                live_out_ends,
                out_pairs,
                max_any_out_ub1,
                in_offsets,
                in_pairs,
                max_in_ub1,
                total_pair_count: total_pairs,
                dense_out_hub_count,
                dense_out_slot,
                dense_out_idx,
                dense_in_slot,
                dense_in_idx,
                dense_in_ub1,
                pair_map,
                precomputed_ub2,
                base_deep_cache: RwLock::new(FxHashMap::default()),
                base_2hop_cache: RwLock::new(FxHashMap::default()),
                base_2hop_cache_len: AtomicUsize::new(0),
                base_deep_inflight: Mutex::new(FxHashMap::default()),
                base_deep_compute_count: AtomicU64::new(0),
            }),
        })
    }

    /// Rank up to `max_pools` core counterparty pool indices deterministically from the lossless
    /// base-graph index, weighting hub-to-hub edges highest and hub-incident edges second.
    #[allow(dead_code)]
    pub(crate) fn core_pool_indices(&self, max_pools: usize) -> Vec<u32> {
        if max_pools == 0 || self.pair_edges.is_empty() {
            return Vec::new();
        }
        // Score `(hub_to_hub_weight, top_rank_hits, pool_id)`.
        let mut scores: FxHashMap<u32, (u64, u32)> = FxHashMap::default();
        let scan_tokens: &[u32] = if !self.hub_tokens.is_empty() {
            &self.hub_tokens
        } else {
            &[]
        };

        let add_from_token = |scores: &mut FxHashMap<u32, (u64, u32)>, u: u32, u_is_hub: bool| {
            for entry in self.out_pairs_of(u) {
                let dst_is_hub = self.hub_set.contains(&entry.to);
                let base_w: u64 = match (u_is_hub, dst_is_hub) {
                    (true, true) => 16,
                    (true, false) | (false, true) => 4,
                    (false, false) => 1,
                };
                for (rank, edge) in self.span_edges(entry.span).iter().take(6).enumerate() {
                    let rank_bonus = (6 - rank) as u64;
                    let ent = scores.entry(edge.pool).or_insert((0, 0));
                    ent.0 = ent.0.saturating_add(base_w * rank_bonus);
                    ent.1 = ent.1.saturating_add(1);
                }
            }
        };

        if !scan_tokens.is_empty() {
            for &h in scan_tokens {
                add_from_token(&mut scores, h, true);
            }
        }
        if scores.is_empty() {
            for u in 0..self.tokens_len {
                add_from_token(&mut scores, u as u32, false);
            }
        }

        let mut ranked: Vec<(u32, u64, u32)> = scores
            .into_iter()
            .map(|(pool, (w, cnt))| (pool, w, cnt))
            .collect();
        ranked.sort_unstable_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| b.2.cmp(&a.2))
                .then_with(|| a.0.cmp(&b.0))
        });
        ranked.into_iter().take(max_pools).map(|(p, _, _)| p).collect()
    }
}

#[inline]
pub(crate) fn cmp_ub_desc(a: f64, b: f64) -> Ordering {
    match (!a.is_finite(), !b.is_finite()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => b.partial_cmp(&a).unwrap_or(Ordering::Equal),
    }
}

#[inline]
fn resolve_base_edge_rate(
    eid: u32,
    e: &crate::joint_dfs::JointEdge,
    patched_quotes: Option<&FxHashMap<u32, (BigUint, BigUint)>>,
) -> (f64, bool) {
    if let Some((num, den)) = patched_quotes.and_then(|pq| pq.get(&eid)) {
        if den.bits() > 0 && num.bits() > 0 {
            let f = fast_positive_ratio_float(num, den);
            return if f.is_finite() && f > 0.0 { (f, false) } else { (f64::INFINITY, true) };
        }
    }
    let exact_only = e.quote_exact_only || !e.quote_float.is_finite() || e.quote_float <= 0.0;
    (if exact_only { f64::INFINITY } else { e.quote_float }, exact_only)
}

fn cmp_indexed_edge_desc(
    edges: &[crate::joint_dfs::JointEdge],
    words: &[u32],
    patched_quotes: Option<&FxHashMap<u32, (BigUint, BigUint)>>,
    a: &IndexedBaseEdge,
    b: &IndexedBaseEdge,
) -> Ordering {
    match (a.exact_only, b.exact_only) {
        (true, false) => return Ordering::Less,
        (false, true) => return Ordering::Greater,
        (false, false) => {
            let diff = a.ratio_f64 - b.ratio_f64;
            let tol = (a.ratio_f64 + b.ratio_f64) * 1e-11;
            if diff > tol {
                return Ordering::Less;
            }
            if diff < -tol {
                return Ordering::Greater;
            }
        }
        (true, true) => {}
    }
    let ea = &edges[a.edge_idx as usize];
    let eb = &edges[b.edge_idx as usize];
    let pa = patched_quotes.and_then(|pq| pq.get(&a.edge_idx));
    let pb = patched_quotes.and_then(|pq| pq.get(&b.edge_idx));
    if pa.is_none()
        && pb.is_none()
        && words[ea.rate_n.start as usize..ea.rate_n.end as usize]
            == words[eb.rate_n.start as usize..eb.rate_n.end as usize]
        && words[ea.rate_d.start as usize..ea.rate_d.end as usize]
            == words[eb.rate_d.start as usize..eb.rate_d.end as usize]
    {
        return a.edge_idx.cmp(&b.edge_idx);
    }
    let (an, ad) = match pa { Some((n, d)) => (n.clone(), d.clone()), None => (ea.rate_n.load(words), ea.rate_d.load(words)) };
    let (bn, bd) = match pb { Some((n, d)) => (n.clone(), d.clone()), None => (eb.rate_n.load(words), eb.rate_d.load(words)) };
    let lhs = an * bd;
    let rhs = bn * ad;
    rhs.cmp(&lhs).then_with(|| a.edge_idx.cmp(&b.edge_idx))
}

/// Read-only edge/resource view implemented for both `&JointSessionState` and owned
/// `JointSessionReadSnapshot` so conflict/protocol-repeat helpers stay zero-copy across
/// `FlatComputePool` worker threads (`C12.2C`).
pub(crate) trait SessionEdgeView {
    fn edges_slice(&self) -> &[crate::joint_dfs::JointEdge];
    fn has_extra_resources_flag(&self) -> bool;
    fn extra_resources_slice(&self, id: usize) -> &[u32];
}

impl SessionEdgeView for JointSessionState {
    #[inline]
    fn edges_slice(&self) -> &[crate::joint_dfs::JointEdge] {
        self.edges()
    }
    #[inline]
    fn has_extra_resources_flag(&self) -> bool {
        self.has_extra_resources()
    }
    #[inline]
    fn extra_resources_slice(&self, id: usize) -> &[u32] {
        self.extra_resources_of(id)
    }
}

impl SessionEdgeView for JointSessionReadSnapshot {
    #[inline]
    fn edges_slice(&self) -> &[crate::joint_dfs::JointEdge] {
        self.edges()
    }
    #[inline]
    fn has_extra_resources_flag(&self) -> bool {
        self.has_extra_resources()
    }
    #[inline]
    fn extra_resources_slice(&self, id: usize) -> &[u32] {
        self.extra_resources_of(id)
    }
}

#[inline]
pub(crate) fn edges_conflict(session: &impl SessionEdgeView, a_idx: u32, b_idx: u32) -> bool {
    let edges = session.edges_slice();
    let pa = edges[a_idx as usize].pool;
    let pb = edges[b_idx as usize].pool;
    if pa == pb {
        return true;
    }
    if !session.has_extra_resources_flag() {
        return false;
    }
    let ea = session.extra_resources_slice(a_idx as usize);
    let eb = session.extra_resources_slice(b_idx as usize);
    if ea.contains(&pb) || eb.contains(&pa) {
        return true;
    }
    for &r in ea {
        if eb.contains(&r) {
            return true;
        }
    }
    false
}

#[inline]
#[allow(clippy::too_many_arguments)]
pub(crate) fn edge_conflicts_with_path(
    session: &impl SessionEdgeView,
    cand_idx: u32,
    cand_pool: u32,
    cand_has_extra: bool,
    path_edges: &[u32],
    path_pools: &[u32],
    path_has_extra: bool,
    allow_repeated_pools: bool,
) -> bool {
    for i in 0..path_edges.len() {
        if path_edges[i] == cand_idx {
            return true;
        }
        if !allow_repeated_pools {
            if path_pools[i] == cand_pool {
                return true;
            }
            if (cand_has_extra || path_has_extra)
                && edges_conflict(session, cand_idx, path_edges[i])
            {
                return true;
            }
        }
    }
    false
}

/// Exact protocol-reentry validator matching `joint_dfs.rs` verbatim:
/// when `allow_repeated_tokens == false` and `allow_protocol_repeats == true`, a token may appear
/// at most twice in a rotated cycle and ONLY if the edge entering the repeated occurrence is a
/// protocol edge (`is_protocol == true`) that shares no pool/resource with any earlier edge.
pub(crate) fn is_protocol_repeat_eligible_closure(
    session: &impl SessionEdgeView,
    rotated: &[usize],
) -> bool {
    let k = rotated.len();
    if k == 0 {
        return false;
    }
    let edges = session.edges_slice();
    let mut has_repeat = false;
    for i in 0..k {
        let ti = edges[rotated[i]].from;
        let mut count = 1u32;
        for j in (i + 1)..k {
            if edges[rotated[j]].from == ti {
                count += 1;
                has_repeat = true;
                if count > 2 {
                    return false;
                }
            }
        }
    }
    if !has_repeat {
        return true;
    }
    for i in 1..k {
        let ti = edges[rotated[i]].from;
        let mut seen_before = false;
        for j in 0..i {
            if edges[rotated[j]].from == ti {
                seen_before = true;
                break;
            }
        }
        if seen_before {
            let entering_id = rotated[i - 1];
            let entering = &edges[entering_id];
            if !entering.is_protocol {
                return false;
            }
            for &prev_id in &rotated[0..(i - 1)] {
                if edges_conflict(session, prev_id as u32, entering_id as u32) {
                    return false;
                }
            }
        }
    }
    true
}

struct OverlayEdge {
    idx: u32,
    from: u32,
    to: u32,
    role: u8,
    pool: u32,
    is_protocol: bool,
    has_extra_resources: bool,
    num: BigUint,
    den: BigUint,
    has_val: bool,
    val_num: BigUint,
    val_den: BigUint,
    val_float: f64,
    val_exact_only: bool,
    /// `f64::INFINITY` if `quote_exact_only` is true; otherwise finite positive rate.
    quote_ub_f64: f64,
    quote_exact_only: bool,
}

/// Ordered token-pair `(from, to)` group of active overlay edges sorted descending by exact rate.
struct OverlayPairGroup {
    from: u32,
    to: u32,
    edges: Vec<usize>,
    top_ub_f64: f64,
    /// Exact max `quote_ub_f64` among edges in this group eligible as a canonical search root.
    root_top_ub_f64: f64,
    /// Exact max `quote_ub_f64` among edges in this group with `is_protocol == true` (`0.0` if none).
    proto_top_ub_f64: f64,
    any_role_mask: u8,
    /// `true` iff any active overlay edge in this `(from, to)` group has `is_protocol == true`.
    any_proto: bool,
}

#[inline]
fn cmp_overlay_edge_desc(active: &[OverlayEdge], a_pos: usize, b_pos: usize) -> Ordering {
    let ea = &active[a_pos];
    let eb = &active[b_pos];
    match (ea.quote_exact_only, eb.quote_exact_only) {
        (true, false) => return Ordering::Less,
        (false, true) => return Ordering::Greater,
        (false, false) => {
            let diff = ea.quote_ub_f64 - eb.quote_ub_f64;
            let tol = (ea.quote_ub_f64 + eb.quote_ub_f64) * 1e-11;
            if diff > tol {
                return Ordering::Less;
            }
            if diff < -tol {
                return Ordering::Greater;
            }
        }
        (true, true) => {}
    }
    let lhs = &ea.num * &eb.den;
    let rhs = &eb.num * &ea.den;
    rhs.cmp(&lhs).then_with(|| ea.idx.cmp(&eb.idx))
}

#[inline]
fn is_better_cycle_exact(
    a_path: &[usize],
    a_num: &BigUint,
    a_den: &BigUint,
    b_path: &[usize],
    b_num: &BigUint,
    b_den: &BigUint,
) -> bool {
    let lhs = a_num * b_den;
    let rhs = b_num * a_den;
    match lhs.cmp(&rhs) {
        Ordering::Greater => true,
        Ordering::Less => false,
        Ordering::Equal => (a_path.len(), a_path) < (b_path.len(), b_path),
    }
}

/// Lightweight capped-bucket entry that defers exact `BigUint` multiplication until either a
/// floating-point tie/boundary occurs or the cycle actually survives into the final top-K emit.
struct KeptCycleEntry {
    path: Vec<usize>,
    ratio_f64: f64,
    exact_only: bool,
    exact: Option<(BigUint, BigUint)>,
}

#[inline]
fn cmp_kept_exact_cached_desc(a: &KeptCycleEntry, b: &KeptCycleEntry) -> Ordering {
    if !a.exact_only && !b.exact_only && a.ratio_f64.is_finite() && b.ratio_f64.is_finite() {
        let diff = a.ratio_f64 - b.ratio_f64;
        let tol = (a.ratio_f64 + b.ratio_f64) * 1e-12;
        if diff > tol {
            return Ordering::Less;
        }
        if diff < -tol {
            return Ordering::Greater;
        }
    }
    let (Some((an, ad)), Some((bn, bd))) = (a.exact.as_ref(), b.exact.as_ref()) else {
        return cmp_ub_desc(a.ratio_f64, b.ratio_f64)
            .then_with(|| a.path.len().cmp(&b.path.len()))
            .then_with(|| a.path.cmp(&b.path));
    };
    if an == bn && ad == bd {
        return a
            .path
            .len()
            .cmp(&b.path.len())
            .then_with(|| a.path.cmp(&b.path));
    }
    let lhs = an * bd;
    let rhs = bn * ad;
    rhs.cmp(&lhs)
        .then_with(|| a.path.len().cmp(&b.path.len()))
        .then_with(|| a.path.cmp(&b.path))
}

/// Exact lossless descending sort for `KeptCycleEntry` slices: sorts purely in `f64` first, then
/// materializes exact `BigUint` AT MOST ONCE per entry inside any contiguous near-tie run
/// (`|r_a - r_b| <= (r_a + r_b) * 1e-12`) and sorts each tied run using the cached `BigUint`!
fn sort_kept_entries_exact(ctx: &ClosureQueryCtx, entries: &mut [KeptCycleEntry]) {
    if entries.len() <= 1 {
        return;
    }
    let any_exact_only = entries
        .iter()
        .any(|e| e.exact_only || !e.ratio_f64.is_finite() || e.ratio_f64 <= 0.0);
    if any_exact_only {
        for e in entries.iter_mut() {
            e.exact
                .get_or_insert_with(|| ctx.compute_exact_cycle_ratio_usize(&e.path));
        }
        entries.sort_unstable_by(cmp_kept_exact_cached_desc);
        return;
    }
    entries.sort_unstable_by(|a, b| b.ratio_f64.total_cmp(&a.ratio_f64));
    let mut i = 0usize;
    while i < entries.len() {
        let mut j = i + 1;
        while j < entries.len() {
            let prev_r = entries[j - 1].ratio_f64;
            let cur_r = entries[j].ratio_f64;
            if (prev_r - cur_r) <= (prev_r + cur_r) * 1e-12 {
                j += 1;
            } else {
                break;
            }
        }
        if j - i > 1 {
            for e in &mut entries[i..j] {
                e.exact
                    .get_or_insert_with(|| ctx.compute_exact_cycle_ratio_usize(&e.path));
            }
            entries[i..j].sort_unstable_by(cmp_kept_exact_cached_desc);
        }
        i = j;
    }
}

/// Exact lossless O(N) top-`cap` bucket compaction: partitions purely in `f64`, materializes exact
/// `BigUint` AT MOST ONCE ONLY for entries inside the `pivot * [1 - 1e-12, 1 + 1e-12]` boundary band,
/// and returns the exact finite floor ratio of the surviving top-`cap` entries (`0.0` if uncapped or
/// any survivor is `exact_only`).
fn compact_bucket_exact(
    ctx: &ClosureQueryCtx,
    bucket: &mut FxHashMap<Vec<u32>, KeptCycleEntry>,
    cap: usize,
) -> f64 {
    if bucket.len() > cap {
        let mut entries: Vec<(Vec<u32>, KeptCycleEntry)> = bucket.drain().collect();
        let any_exact_only = entries
            .iter()
            .any(|(_, e)| e.exact_only || !e.ratio_f64.is_finite() || e.ratio_f64 <= 0.0);
        if any_exact_only {
            for (_, e) in &mut entries {
                e.exact
                    .get_or_insert_with(|| ctx.compute_exact_cycle_ratio_usize(&e.path));
            }
            let nth = cap - 1;
            entries.select_nth_unstable_by(nth, |a, b| cmp_kept_exact_cached_desc(&a.1, &b.1));
            entries.truncate(cap);
            for (pk, v) in entries {
                bucket.insert(pk, v);
            }
        } else {
            let nth = cap - 1;
            entries.select_nth_unstable_by(nth, |a, b| b.1.ratio_f64.total_cmp(&a.1.ratio_f64));
            let pivot = entries[nth].1.ratio_f64;
            let hi = pivot * (1.0 + 1e-12);
            let lo = pivot * (1.0 - 1e-12);
            let mut above: Vec<(Vec<u32>, KeptCycleEntry)> = Vec::with_capacity(cap);
            let mut band: Vec<(Vec<u32>, KeptCycleEntry)> = Vec::new();
            for item in entries {
                let r = item.1.ratio_f64;
                if r > hi {
                    above.push(item);
                } else if r >= lo {
                    band.push(item);
                }
            }
            if above.len() < cap {
                let need = cap - above.len();
                if band.len() > need {
                    for (_, e) in &mut band {
                        e.exact
                            .get_or_insert_with(|| ctx.compute_exact_cycle_ratio_usize(&e.path));
                    }
                    band.select_nth_unstable_by(need - 1, |a, b| {
                        cmp_kept_exact_cached_desc(&a.1, &b.1)
                    });
                    band.truncate(need);
                }
                above.extend(band);
            } else if above.len() > cap {
                above.truncate(cap);
            }
            for (pk, v) in above {
                bucket.insert(pk, v);
            }
        }
    }
    if bucket.len() < cap {
        return 0.0;
    }
    let mut min_r = f64::INFINITY;
    for v in bucket.values() {
        if v.exact_only || !v.ratio_f64.is_finite() || v.ratio_f64 <= 0.0 {
            return 0.0;
        }
        if v.ratio_f64 < min_r {
            min_r = v.ratio_f64;
        }
    }
    if min_r.is_finite() && min_r > 0.0 {
        min_r
    } else {
        0.0
    }
}

#[inline]
fn is_better_kept(
    ctx: &ClosureQueryCtx,
    a_path: &[usize],
    a_ratio_f64: f64,
    a_exact_only: bool,
    a_exact: &mut Option<(BigUint, BigUint)>,
    b: &mut KeptCycleEntry,
) -> bool {
    if !a_exact_only && !b.exact_only && a_ratio_f64.is_finite() && b.ratio_f64.is_finite() {
        let diff = a_ratio_f64 - b.ratio_f64;
        let tol = (a_ratio_f64 + b.ratio_f64) * 1e-10;
        if diff > tol {
            return true;
        }
        if diff < -tol {
            return false;
        }
    }
    let (an, ad) = a_exact.get_or_insert_with(|| ctx.compute_exact_cycle_ratio_usize(a_path));
    let (bn, bd) = b
        .exact
        .get_or_insert_with(|| ctx.compute_exact_cycle_ratio_usize(&b.path));
    is_better_cycle_exact(a_path, an, ad, &b.path, bn, bd)
}

/// Frame-specific exact admissible Top-2-witness 2-hop upper bound to target `u` over
/// `(base ∪ active_overlays)`.
/// Reuses `FrozenClosureTable::precomputed_ub2[u]` with ZERO cloning and avoids scanning
/// mega-hub `in_pairs` (like `in_pairs_of(WETH)`) on every frame by factoring mega-hub
/// incoming improved overlays into `mega_in_ov` (0..4 entries).
enum BaseUb2Ref {
    Dense {
        entries: Arc<Vec<Ub2Entry>>,
        ub3_from_dense_out: Arc<Vec<(f32, f32)>>,
    },
    BorrowedSparse(Arc<FxHashMap<u32, Ub2Entry>>),
    OwnedSparse(FxHashMap<u32, Ub2Entry>),
}

/// Incoming improved overlay threshold separating eager `ov_patch` folding from on-the-fly
/// factored lookup (only mega-hubs like WETH/USDC/USDT exceed 256 in-degree).
const MEGA_IN_OV_DEG_THRESHOLD: usize = 256;

struct FrameUb2 {
    base: BaseUb2Ref,
    ov_patch: FxHashMap<u32, Ub2Entry>,
    /// 1-KB L1 bitset marking tokens present in `ov_patch` (skips 98%+ of `ov_patch` hash probes!).
    ov_patch_bits: Vec<u64>,
    /// Improved incoming overlay edges `(m2, norm_r2, dense_in_slot_of_m2, m2_has_ov_in)` into
    /// `target_u` whose `in_deg(m2) > 256` (sorted descending by `norm_r2`; typically 0..4 mega-hubs).
    mega_in_ov: Vec<(u32, f64, u8, bool)>,
    /// Exact admissible upper bound across all tokens `a` for `ub2_to_u(a)`.
    max_ub2: f64,
}

impl FrameUb2 {
    #[inline]
    fn get_base_entry(&self, table: &FrozenClosureTable, tok: u32) -> Ub2Entry {
        match &self.base {
            BaseUb2Ref::Dense { entries, .. } => {
                let lid = table.live_out_id(tok);
                if lid != u32::MAX {
                    entries[lid as usize]
                } else {
                    Ub2Entry::default()
                }
            }
            BaseUb2Ref::BorrowedSparse(m) => m.get(&tok).copied().unwrap_or_default(),
            BaseUb2Ref::OwnedSparse(m) => m.get(&tok).copied().unwrap_or_default(),
        }
    }

    /// Exact admissible 2-hop upper bound `a -> m2 -> target_u` with `m2 != forbid_mid`.
    #[inline]
    fn get_avoiding(&self, ctx: &ClosureQueryCtx, tok: u32, forbid_mid: u32) -> f64 {
        let mut best = self.get_base_entry(&ctx.table, tok).get_avoiding(forbid_mid);
        if !self.ov_patch_bits.is_empty() {
            let w = (tok as usize) >> 6;
            let b = 1u64 << ((tok as usize) & 63);
            if self.ov_patch_bits.get(w).is_some_and(|&bits| (bits & b) != 0) {
                if let Some(pe) = self.ov_patch.get(&tok) {
                    let pv = pe.get_avoiding(forbid_mid);
                    if pv > best {
                        best = pv;
                    }
                }
            }
        }
        if !self.mega_in_ov.is_empty() && best.is_finite() {
            let max_out_tok = ctx.frame_max_any_out_ub1(tok);
            if max_out_tok > 0.0 {
                let tok_has_ov = ctx.has_out_ov(tok);
                for &(m2, r2, m2_in_slot, m2_has_ov_in) in &self.mega_in_ov {
                    if m2 == forbid_mid {
                        continue;
                    }
                    if mul_ub_admissible(max_out_tok, r2) <= best {
                        break;
                    }
                    let base_r1 = if m2_in_slot != u8::MAX {
                        ctx.table.dense_in_ub1_by_slot(m2_in_slot, tok)
                    } else {
                        ctx.table.pair_ub1(tok, m2)
                    };
                    let r1 = if tok_has_ov && m2_has_ov_in {
                        if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(tok, m2)) {
                            let ov = ctx.pair_groups[g_idx].top_ub_f64;
                            if !base_r1.is_finite() || !ov.is_finite() {
                                f64::INFINITY
                            } else {
                                base_r1.max(ov)
                            }
                        } else {
                            base_r1
                        }
                    } else {
                        base_r1
                    };
                    if r1 > 0.0 {
                        let prod = mul_ub_admissible(r1, r2);
                        if prod > best {
                            best = prod;
                            if !best.is_finite() {
                                break;
                            }
                        }
                    }
                }
            }
        }
        best
    }

    /// Exact admissible 2-hop upper bound `a -> m2 -> target_u` over all `m2`.
    #[inline]
    fn get_any(&self, ctx: &ClosureQueryCtx, tok: u32) -> f64 {
        self.get_avoiding(ctx, tok, u32::MAX)
    }

    /// Raw lookup used only by `DeepTargetBounds::build` (before `ClosureQueryCtx` is constructed).
    #[inline]
    fn get_any_raw(
        &self,
        table: &FrozenClosureTable,
        pair_groups: &[OverlayPairGroup],
        group_by_pair: &FxHashMap<u64, usize>,
        tok: u32,
    ) -> f64 {
        let mut best = self.get_base_entry(table, tok).best as f64;
        if !self.ov_patch_bits.is_empty() {
            let w = (tok as usize) >> 6;
            let b = 1u64 << ((tok as usize) & 63);
            if self.ov_patch_bits.get(w).is_some_and(|&bits| (bits & b) != 0) {
                if let Some(pe) = self.ov_patch.get(&tok) {
                    let pv = pe.best as f64;
                    if pv > best {
                        best = pv;
                    }
                }
            }
        }
        for &(m2, r2, m2_in_slot, m2_has_ov_in) in &self.mega_in_ov {
            let base_r1 = if m2_in_slot != u8::MAX {
                table.dense_in_ub1_by_slot(m2_in_slot, tok)
            } else {
                table.pair_ub1(tok, m2)
            };
            let r1 = if m2_has_ov_in {
                if let Some(&g_idx) = group_by_pair.get(&pair_key(tok, m2)) {
                    let ov = pair_groups[g_idx].top_ub_f64;
                    if !base_r1.is_finite() || !ov.is_finite() {
                        f64::INFINITY
                    } else {
                        base_r1.max(ov)
                    }
                } else {
                    base_r1
                }
            } else {
                base_r1
            };
            if r1 > 0.0 {
                let prod = mul_ub_admissible(r1, r2);
                if prod > best {
                    best = prod;
                }
            }
        }
        best
    }

    /// Build exact frame-specific Top-2-witness `ub2_to_u` over `(base ∪ active_overlays)`
    /// with R-21 inner-loop cancel/deadline checks and `memory_limit_bytes` tracking (`P0-05`).
    #[allow(clippy::too_many_arguments)]
    fn build(
        table: &FrozenClosureTable,
        target_u: u32,
        pair_groups: &[OverlayPairGroup],
        improved_ov_groups: &[usize],
        in_ov_groups_by_token: &FxHashMap<u32, Vec<usize>>,
        ov_max_in_ub1: &FxHashMap<u32, f64>,
        cancel_flag: Option<&AtomicBool>,
        deadline_at_ms: f64,
        deadline_hit_flag: &AtomicBool,
        clock: Option<&dyn RuntimeClock>,
        mem_used: &AtomicUsize,
        mem_limit: usize,
        memory_limit_hit_flag: &AtomicBool,
    ) -> Option<Self> {
        Self::build_with_deadline_check(
            table,
            target_u,
            pair_groups,
            improved_ov_groups,
            in_ov_groups_by_token,
            ov_max_in_ub1,
            cancel_flag,
            deadline_hit_flag,
            mem_used,
            mem_limit,
            memory_limit_hit_flag,
            || deadline_expired_with_clock(deadline_at_ms, clock),
        )
    }

    /// Monotonic-`Instant` variant executed inside `'static` `FlatComputePool` tasks (`C12.2C`).
    #[allow(clippy::too_many_arguments)]
    fn build_flat(
        table: &FrozenClosureTable,
        target_u: u32,
        pair_groups: &[OverlayPairGroup],
        improved_ov_groups: &[usize],
        in_ov_groups_by_token: &FxHashMap<u32, Vec<usize>>,
        ov_max_in_ub1: &FxHashMap<u32, f64>,
        cancel_flag: &AtomicBool,
        deadline_instant: Option<Instant>,
        deadline_hit_flag: &AtomicBool,
        mem_used: &AtomicUsize,
        mem_limit: usize,
        memory_limit_hit_flag: &AtomicBool,
    ) -> Option<Self> {
        Self::build_with_deadline_check(
            table,
            target_u,
            pair_groups,
            improved_ov_groups,
            in_ov_groups_by_token,
            ov_max_in_ub1,
            Some(cancel_flag),
            deadline_hit_flag,
            mem_used,
            mem_limit,
            memory_limit_hit_flag,
            || deadline_instant.is_some_and(|d| Instant::now() >= d),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn build_with_deadline_check<F>(
        table: &FrozenClosureTable,
        target_u: u32,
        pair_groups: &[OverlayPairGroup],
        improved_ov_groups: &[usize],
        in_ov_groups_by_token: &FxHashMap<u32, Vec<usize>>,
        ov_max_in_ub1: &FxHashMap<u32, f64>,
        cancel_flag: Option<&AtomicBool>,
        deadline_hit_flag: &AtomicBool,
        mem_used: &AtomicUsize,
        mem_limit: usize,
        memory_limit_hit_flag: &AtomicBool,
        deadline_expired_fn: F,
    ) -> Option<Self>
    where
        F: Fn() -> bool,
    {
        let mut ticks = 0u32;
        let check_abort_now = || -> bool {
            if cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                || deadline_hit_flag.load(AtomicOrdering::Relaxed)
                || memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
            {
                return true;
            }
            if deadline_expired_fn() {
                deadline_hit_flag.store(true, AtomicOrdering::Relaxed);
                return true;
            }
            false
        };
        let check_abort = |ticks: &mut u32| -> bool {
            *ticks = ticks.wrapping_add(1);
            if (*ticks & 127) != 0 {
                return false;
            }
            check_abort_now()
        };
        if cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed))
            || deadline_hit_flag.load(AtomicOrdering::Relaxed)
            || memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
        {
            return None;
        }
        let mut mega_in_ov: Vec<(u32, f64, u8, bool)> = Vec::new();
        let (base, mut max_ub2) = match table.precomputed_ub2.get(&target_u) {
            Some(PrecomputedUb2::Dense {
                entries,
                ub3_from_dense_out,
                max_ub2,
                ..
            }) => (
                BaseUb2Ref::Dense {
                    entries: Arc::clone(entries),
                    ub3_from_dense_out: Arc::clone(ub3_from_dense_out),
                },
                *max_ub2,
            ),
            Some(PrecomputedUb2::Sparse { entries, max_ub2 }) => {
                (BaseUb2Ref::BorrowedSparse(Arc::clone(entries)), *max_ub2)
            }
            None => {
                let mut sparse: FxHashMap<u32, Ub2Entry> = FxHashMap::default();
                let mut m_ub2 = 0.0_f64;
                let mut charged_entries = 0usize;
                for in_m_u in table.in_pairs_of(target_u) {
                    if check_abort(&mut ticks) {
                        return None;
                    }
                    let m = in_m_u.from;
                    let r2 = in_m_u.span.ub1_f64;
                    let in_m = table.in_pairs_of(m);
                    if in_m.len() <= MEGA_IN_OV_DEG_THRESHOLD {
                        for in_a_m in in_m {
                            if check_abort(&mut ticks) {
                                return None;
                            }
                            let prod = mul_ub_admissible(in_a_m.span.ub1_f64, r2);
                            let prev_len = sparse.len();
                            sparse.entry(in_a_m.from).or_default().update(m, prod);
                            if sparse.len() > prev_len && sparse.len() - charged_entries >= 64 {
                                let delta = (sparse.len() - charged_entries) * 32;
                                charged_entries = sparse.len();
                                if !try_charge_mem(
                                    mem_used,
                                    mem_limit,
                                    memory_limit_hit_flag,
                                    deadline_hit_flag,
                                    delta,
                                ) {
                                    return None;
                                }
                            }
                            if prod > m_ub2 {
                                m_ub2 = prod;
                            }
                        }
                    } else {
                        // Factor mega-hub base predecessor `m` (e.g., WETH/USDC with >256 in-degree)
                        // into `mega_in_ov` for O(1) zero-allocation exact lookup via `dense_in_ub1`!
                        let m_has_ov_in = in_ov_groups_by_token.contains_key(&m);
                        mega_in_ov.push((m, r2, table.dense_in_slot_of(m), m_has_ov_in));
                        let max_in_m = table
                            .max_in_ub1(m)
                            .max(ov_max_in_ub1.get(&m).copied().unwrap_or(0.0));
                        let ub = mul_ub_admissible(max_in_m, r2);
                        if ub > m_ub2 {
                            m_ub2 = ub;
                        }
                    }
                }
                if sparse.len() > charged_entries
                    && !try_charge_mem(
                        mem_used,
                        mem_limit,
                        memory_limit_hit_flag,
                        deadline_hit_flag,
                        (sparse.len() - charged_entries) * 32,
                    )
                {
                    return None;
                }
                (BaseUb2Ref::OwnedSparse(sparse), m_ub2)
            }
        };

        let mut ov_patch: FxHashMap<u32, Ub2Entry> = FxHashMap::default();
        let mut charged_patch = 0usize;

        // Case 1: hop 2 is an overlay edge `m2 -ov-> target_u`.
        if let Some(in_g2s) = in_ov_groups_by_token.get(&target_u) {
            for &g2_idx in in_g2s {
                if check_abort(&mut ticks) {
                    return None;
                }
                let g2 = &pair_groups[g2_idx];
                let m2 = g2.from;
                let r2 = g2.top_ub_f64;
                let m2_has_ov_in = in_ov_groups_by_token.contains_key(&m2);
                if r2 > table.pair_ub1_exact(m2, target_u) {
                    let in_m2 = table.in_pairs_of(m2);
                    if in_m2.len() <= MEGA_IN_OV_DEG_THRESHOLD {
                        for in_a_m in in_m2 {
                            if check_abort(&mut ticks) {
                                return None;
                            }
                            let prod = mul_ub_admissible(in_a_m.span.ub1_f64, r2);
                            ov_patch.entry(in_a_m.from).or_default().update(m2, prod);
                            if prod > max_ub2 {
                                max_ub2 = prod;
                            }
                        }
                    } else {
                        if let Some(existing) = mega_in_ov.iter_mut().find(|x| x.0 == m2) {
                            if !r2.is_finite() || r2 > existing.1 {
                                existing.1 = r2;
                            }
                            existing.3 |= m2_has_ov_in;
                        } else {
                            mega_in_ov.push((m2, r2, table.dense_in_slot_of(m2), m2_has_ov_in));
                        }
                        let max_in_m2 = table
                            .max_in_ub1(m2)
                            .max(ov_max_in_ub1.get(&m2).copied().unwrap_or(0.0));
                        let ub = mul_ub_admissible(max_in_m2, r2);
                        if ub > max_ub2 {
                            max_ub2 = ub;
                        }
                    }
                }
                // (overlay hop 1) `a -ov-> m2 -ov-> target_u`
                if let Some(in_g1s) = in_ov_groups_by_token.get(&m2) {
                    for &g1_idx in in_g1s {
                        if check_abort(&mut ticks) {
                            return None;
                        }
                        let g1 = &pair_groups[g1_idx];
                        let prod = mul_ub_admissible(g1.top_ub_f64, r2);
                        ov_patch.entry(g1.from).or_default().update(m2, prod);
                        if prod > max_ub2 {
                            max_ub2 = prod;
                        }
                    }
                }
                if ov_patch.len() - charged_patch >= 64 {
                    let delta = (ov_patch.len() - charged_patch) * 32;
                    charged_patch = ov_patch.len();
                    if !try_charge_mem(
                        mem_used,
                        mem_limit,
                        memory_limit_hit_flag,
                        deadline_hit_flag,
                        delta,
                    ) {
                        return None;
                    }
                }
            }
        }
        if mega_in_ov.len() > 1 {
            mega_in_ov.sort_unstable_by(|a, b| cmp_ub_desc(a.1, b.1).then_with(|| a.0.cmp(&b.0)));
        }

        // Case 2: hop 1 is an improved overlay edge `a -ov-> m2 -base-> target_u`.
        for &g1_idx in improved_ov_groups {
            if check_abort(&mut ticks) {
                return None;
            }
            let g1 = &pair_groups[g1_idx];
            let r2 = table.pair_ub1(g1.to, target_u);
            if r2 > 0.0 {
                let prod = mul_ub_admissible(g1.top_ub_f64, r2);
                ov_patch.entry(g1.from).or_default().update(g1.to, prod);
                if prod > max_ub2 {
                    max_ub2 = prod;
                }
            }
        }
        if ov_patch.len() > charged_patch
            && !try_charge_mem(
                mem_used,
                mem_limit,
                memory_limit_hit_flag,
                deadline_hit_flag,
                (ov_patch.len() - charged_patch) * 32,
            )
        {
            return None;
        }

        let ov_patch_bits = if ov_patch.is_empty() {
            Vec::new()
        } else {
            let max_tok = ov_patch.keys().copied().max().unwrap_or(0) as usize;
            let words_n = (max_tok >> 6) + 1;
            if !try_charge_mem(
                mem_used,
                mem_limit,
                memory_limit_hit_flag,
                deadline_hit_flag,
                words_n * 8,
            ) {
                return None;
            }
            let mut bits = vec![0u64; words_n];
            for &tok in ov_patch.keys() {
                bits[(tok as usize) >> 6] |= 1u64 << ((tok as usize) & 63);
            }
            bits
        };

        Some(Self {
            base,
            ov_patch,
            ov_patch_bits,
            mega_in_ov,
            max_ub2,
        })
    }
}

// Successors only depend on this frame, the target, the current token and
// remaining length. Prefix-dependent tests must stay on the consuming side.
// Tuple: `(nxt, base_out_pair_idx, upper, tail_ub)` (32B cache-aligned).
// `base_out_pair_idx < BASE_PAIR_FALLBACK` indexes `FrozenClosureTable::out_pairs` directly;
// `BASE_PAIR_NONE` proves no base pair `(curr, nxt)` exists; `BASE_PAIR_FALLBACK` falls back
// to `table.pair_span(curr, nxt)`.
const BASE_PAIR_NONE: u32 = u32::MAX;
const BASE_PAIR_FALLBACK: u32 = u32::MAX - 1;
type DeepSuccessor = (u32, u32, f64, f64);
type DeepRow = std::sync::OnceLock<Box<[DeepSuccessor]>>;

impl FrozenClosureTable {
    /// Returns `true` iff every structural field, CSR array, Johnson `token_scale`,
    /// `pair_edges`, `pair_map`, and `precomputed_ub2` entry matches `other` bit-for-bit.
    pub fn is_bit_identical(&self, other: &Self) -> bool {
        let span_eq = |a: PairSpan, b: PairSpan| -> bool {
            a.start == b.start
                && a.len == b.len
                && a.ub1_f64.to_bits() == b.ub1_f64.to_bits()
                && a.has_proto == b.has_proto
        };
        let ub2_entry_eq = |a: Ub2Entry, b: Ub2Entry| -> bool {
            a.best.to_bits() == b.best.to_bits()
                && a.second.to_bits() == b.second.to_bits()
                && a.best_mid == b.best_mid
        };

        if self.base_revision != other.base_revision
            || self.tokens_len != other.tokens_len
            || self.hub_tokens != other.hub_tokens
            || self.hub_set != other.hub_set
            || self.allow_protocol_repeats != other.allow_protocol_repeats
            || self.graph_has_protocol != other.graph_has_protocol
            || self.max_base_hops != other.max_base_hops
            || self.two_pool_core_filtered != other.two_pool_core_filtered
            || self.max_global_edge_ub1.to_bits() != other.max_global_edge_ub1.to_bits()
            || self.disabled_slots != other.disabled_slots
            || self.patched_quotes != other.patched_quotes
            || self.live_out_id != other.live_out_id
            || self.live_out_to_raw != other.live_out_to_raw
            || self.live_out_to_tok_lid != other.live_out_to_tok_lid
            || self.live_tok_id != other.live_tok_id
            || self.live_tok_to_raw != other.live_tok_to_raw
            || self.live_tok_count != other.live_tok_count
            || self.token_has_out_proto != other.token_has_out_proto
            || self.proto_out_tokens != other.proto_out_tokens
            || self.proto_in_srcs != other.proto_in_srcs
            || self.out_offsets != other.out_offsets
            || self.live_out_ends != other.live_out_ends
            || self.in_offsets != other.in_offsets
            || self.total_pair_count != other.total_pair_count
            || self.dense_out_hub_count != other.dense_out_hub_count
            || self.dense_out_slot != other.dense_out_slot
            || self.dense_out_idx != other.dense_out_idx
            || self.dense_in_slot != other.dense_in_slot
            || self.dense_in_idx != other.dense_in_idx
            || self.token_scale.len() != other.token_scale.len()
            || self.pair_edges.len() != other.pair_edges.len()
            || self.out_pairs.len() != other.out_pairs.len()
            || self.max_any_out_ub1.len() != other.max_any_out_ub1.len()
            || self.in_pairs.len() != other.in_pairs.len()
            || self.max_in_ub1.len() != other.max_in_ub1.len()
            || self.dense_in_ub1.len() != other.dense_in_ub1.len()
            || self.pair_map.len() != other.pair_map.len()
            || self.precomputed_ub2.len() != other.precomputed_ub2.len()
        {
            return false;
        }
        if !self
            .token_scale
            .iter()
            .zip(&other.token_scale)
            .all(|(a, b)| a.to_bits() == b.to_bits())
        {
            return false;
        }
        if !self.pair_edges.iter().zip(&other.pair_edges).all(|(a, b)| {
            a.edge_idx == b.edge_idx
                && a.pool == b.pool
                && a.ratio_f64.to_bits() == b.ratio_f64.to_bits()
                && a.exact_only == b.exact_only
                && a.is_protocol == b.is_protocol
                && a.has_extra_resources == b.has_extra_resources
        }) {
            return false;
        }
        if !self
            .out_pairs
            .iter()
            .zip(&other.out_pairs)
            .all(|(a, b)| a.to == b.to && span_eq(a.span, b.span))
        {
            return false;
        }
        if !self
            .max_any_out_ub1
            .iter()
            .zip(&other.max_any_out_ub1)
            .all(|(a, b)| a.to_bits() == b.to_bits())
        {
            return false;
        }
        if !self
            .in_pairs
            .iter()
            .zip(&other.in_pairs)
            .all(|(a, b)| a.from == b.from && span_eq(a.span, b.span))
        {
            return false;
        }
        if !self
            .max_in_ub1
            .iter()
            .zip(&other.max_in_ub1)
            .all(|(a, b)| a.to_bits() == b.to_bits())
        {
            return false;
        }
        if !self
            .dense_in_ub1
            .iter()
            .zip(&other.dense_in_ub1)
            .all(|(a, b)| a.to_bits() == b.to_bits())
        {
            return false;
        }
        for (k, &sa) in &self.pair_map {
            let Some(&sb) = other.pair_map.get(k) else {
                return false;
            };
            if !span_eq(sa, sb) {
                return false;
            }
        }
        for (k, pa) in &self.precomputed_ub2 {
            let Some(pb) = other.precomputed_ub2.get(k) else {
                return false;
            };
            match (pa, pb) {
                (
                    PrecomputedUb2::Dense {
                        entries: ea,
                        best_by_tok_lid: ba,
                        ub3_from_dense_out: ua,
                        max_ub2: ma,
                    },
                    PrecomputedUb2::Dense {
                        entries: eb,
                        best_by_tok_lid: bb,
                        ub3_from_dense_out: ub,
                        max_ub2: mb,
                    },
                ) => {
                    if ma.to_bits() != mb.to_bits()
                        || ea.len() != eb.len()
                        || ba.len() != bb.len()
                        || ua.len() != ub.len()
                        || !ea.iter().zip(eb.iter()).all(|(&x, &y)| ub2_entry_eq(x, y))
                        || !ba.iter().zip(bb.iter()).all(|(x, y)| x.to_bits() == y.to_bits())
                        || !ua.iter().zip(ub.iter()).all(|(&(a0, a1), &(b0, b1))| {
                            a0.to_bits() == b0.to_bits() && a1.to_bits() == b1.to_bits()
                        })
                    {
                        return false;
                    }
                }
                (
                    PrecomputedUb2::Sparse {
                        entries: ea,
                        max_ub2: ma,
                    },
                    PrecomputedUb2::Sparse {
                        entries: eb,
                        max_ub2: mb,
                    },
                ) => {
                    if ma.to_bits() != mb.to_bits() || ea.len() != eb.len() {
                        return false;
                    }
                    for (tk, &xa) in ea.iter() {
                        let Some(&xb) = eb.get(tk) else {
                            return false;
                        };
                        if !ub2_entry_eq(xa, xb) {
                            return false;
                        }
                    }
                }
                _ => return false,
            }
        }
        true
    }
}

struct BaseDeepRow {
    row: DeepRow,
    hits: AtomicU32,
}

impl BaseDeepRow {
    #[inline]
    fn new() -> Self {
        Self {
            row: DeepRow::new(),
            hits: AtomicU32::new(0),
        }
    }
}

/// Per-block immutable pure-`f64` base-graph 3-hop & 4-hop reverse bounds for a single target `u`,
/// plus exact lossless protocol-closing reverse bounds `base_proto_ub1..3` (`C12.3C-1` `P1-Exact`),
/// indexed by compact `FrozenClosureTable::live_tok_id` (`0..live_tok_count`, ~6k–10k on mainnet).
/// Stored directly inside `FrozenClosureTable::base_deep_cache` so every block cutover & `R-22`
/// self-heal rebuild starts cleanly with an empty cache.
pub struct BaseDeepTargetBounds {
    /// Exact pure-`f64` base 3-hop reverse bound `base_ub3(x -> u)` indexed by `live_tok_id[x]`.
    base_ub3: Vec<f64>,
    /// Exact pure-`f64` base 4-hop reverse bound `base_ub4(x -> u)` indexed by `live_tok_id[x]`.
    base_ub4: Option<Vec<f64>>,
    max_base_ub3: f64,
    max_base_ub4: f64,
    /// Exact pure-`f64` 1-hop protocol-closing reverse bound `base_proto_ub1(x -> u)` (empty if none).
    base_proto_ub1: Vec<f64>,
    /// Exact pure-`f64` 2-hop protocol-closing reverse bound `base_proto_ub2(x -> u)` (empty if none).
    base_proto_ub2: Vec<f64>,
    /// Exact pure-`f64` 3-hop protocol-closing reverse bound `base_proto_ub3(x -> u)` (empty if none).
    base_proto_ub3: Vec<f64>,
    /// Exact pure-`f64` 4-hop protocol-closing reverse bound from `target_u` back to `target_u`.
    base_proto_ub4_at_target: f64,
    max_base_proto_ub1: f64,
    max_base_proto_ub2: f64,
    max_base_proto_ub3: f64,
    /// Per-block lazily computed pre-sorted base-graph successors for each dense-out hub
    /// (`0..table.dense_out_hub_count`) and slot `0..5` (`C12.3C-1` `P2-6HopSafe`), reused across
    /// all frames within the block (slots 0/1/2/4 shared via `Arc` across `ub3 -> ub4` upgrades!).
    base_successors: Vec<[Arc<BaseDeepRow>; 5]>,
}

impl BaseDeepTargetBounds {
    #[inline]
    fn new_empty_base_successors(dense_out_hub_count: usize) -> Vec<[Arc<BaseDeepRow>; 5]> {
        (0..dense_out_hub_count)
            .map(|_| std::array::from_fn(|_| Arc::new(BaseDeepRow::new())))
            .collect()
    }

    #[inline]
    fn clone_base_successors_for_ub4_upgrade(&self) -> Vec<[Arc<BaseDeepRow>; 5]> {
        self.base_successors
            .iter()
            .map(|rows| {
                [
                    Arc::clone(&rows[0]),
                    Arc::clone(&rows[1]),
                    Arc::clone(&rows[2]),
                    Arc::new(BaseDeepRow::new()),
                    Arc::clone(&rows[4]),
                ]
            })
            .collect()
    }

    /// Lazily populates and returns the block-level pre-sorted base-graph successors for
    /// `(target_u, curr, row_idx)`. Computed AT MOST ONCE per block per `(target_u, slot, row_idx)`.
    fn get_or_init_base_successors(
        &self,
        table: &FrozenClosureTable,
        target_u: u32,
        curr: u32,
        slot: usize,
        row_idx: usize,
    ) -> &[DeepSuccessor] {
        self.base_successors[slot][row_idx]
            .row
            .get_or_init(|| populate_base_deep_successors(table, self, curr, target_u, row_idx))
            .as_ref()
    }
    #[inline]
    pub fn max_base_ub3(&self) -> f64 {
        self.max_base_ub3
    }

    #[inline]
    pub fn max_base_ub4(&self) -> f64 {
        self.max_base_ub4
    }

    #[inline]
    pub fn base_ub3(&self) -> &[f64] {
        &self.base_ub3
    }

    #[inline]
    pub fn base_ub4(&self) -> Option<&[f64]> {
        self.base_ub4.as_deref()
    }

    #[inline]
    pub fn base_proto_ub1(&self) -> &[f64] {
        &self.base_proto_ub1
    }

    #[inline]
    pub fn base_proto_ub2(&self) -> &[f64] {
        &self.base_proto_ub2
    }

    #[inline]
    pub fn base_proto_ub3(&self) -> &[f64] {
        &self.base_proto_ub3
    }

    #[inline]
    pub fn base_proto_ub4_at_target(&self) -> f64 {
        self.base_proto_ub4_at_target
    }

    #[inline]
    pub fn max_base_proto_ub1(&self) -> f64 {
        self.max_base_proto_ub1
    }

    #[inline]
    pub fn max_base_proto_ub2(&self) -> f64 {
        self.max_base_proto_ub2
    }

    #[inline]
    pub fn max_base_proto_ub3(&self) -> f64 {
        self.max_base_proto_ub3
    }

    #[inline]
    fn proto_ub1_of(&self, table: &FrozenClosureTable, tok: u32) -> f64 {
        if self.base_proto_ub1.is_empty() {
            return 0.0;
        }
        let lid = table.live_tok_id(tok);
        if lid != u32::MAX {
            self.base_proto_ub1[lid as usize]
        } else {
            0.0
        }
    }

    #[inline]
    fn proto_ub2_of(&self, table: &FrozenClosureTable, tok: u32) -> f64 {
        if self.base_proto_ub2.is_empty() {
            return 0.0;
        }
        let lid = table.live_tok_id(tok);
        if lid != u32::MAX {
            self.base_proto_ub2[lid as usize]
        } else {
            0.0
        }
    }

    #[inline]
    fn proto_ub3_of(&self, table: &FrozenClosureTable, tok: u32) -> f64 {
        if self.base_proto_ub3.is_empty() {
            return 0.0;
        }
        let lid = table.live_tok_id(tok);
        if lid != u32::MAX {
            self.base_proto_ub3[lid as usize]
        } else {
            0.0
        }
    }

    #[inline]
    fn ub3_of(&self, table: &FrozenClosureTable, tok: u32) -> f64 {
        let lid = table.live_tok_id(tok);
        if lid != u32::MAX {
            self.base_ub3[lid as usize]
        } else {
            0.0
        }
    }

    #[inline]
    fn ub4_of(&self, table: &FrozenClosureTable, tok: u32) -> f64 {
        let Some(ref u4) = self.base_ub4 else {
            return 0.0;
        };
        let lid = table.live_tok_id(tok);
        if lid != u32::MAX {
            u4[lid as usize]
        } else {
            0.0
        }
    }
}

struct BaseProtoBoundsData {
    base_proto_ub1: Vec<f64>,
    base_proto_ub2: Vec<f64>,
    base_proto_ub3: Vec<f64>,
    base_proto_ub4_at_target: f64,
    max_base_proto_ub1: f64,
    max_base_proto_ub2: f64,
    max_base_proto_ub3: f64,
}

impl BaseProtoBoundsData {
    #[inline]
    fn empty() -> Self {
        Self {
            base_proto_ub1: Vec::new(),
            base_proto_ub2: Vec::new(),
            base_proto_ub3: Vec::new(),
            base_proto_ub4_at_target: 0.0,
            max_base_proto_ub1: 0.0,
            max_base_proto_ub2: 0.0,
            max_base_proto_ub3: 0.0,
        }
    }
}

struct InFlightBaseDeepState {
    done: bool,
    result: Option<Arc<BaseDeepTargetBounds>>,
}

struct InFlightBaseDeep {
    completed: AtomicBool,
    state: Mutex<InFlightBaseDeepState>,
    cvar: Condvar,
}

impl InFlightBaseDeep {
    fn new() -> Self {
        Self {
            completed: AtomicBool::new(false),
            state: Mutex::new(InFlightBaseDeepState {
                done: false,
                result: None,
            }),
            cvar: Condvar::new(),
        }
    }
}

/// Drop guard guaranteeing cancel- and panic-safe single-flight cleanup: on early return (`?` from
/// cancel/deadline/memory abort) or panic unwind, removes the `(target_u, need_ub4)` entry from
/// `base_deep_inflight`, marks completion with `None` (never poisoning `base_deep_cache`), and wakes
/// all waiting followers via `notify_all()` so a surviving follower cleanly takes over leadership.
struct InFlightBaseDeepGuard<'a> {
    table: &'a FrozenClosureTable,
    key: (u32, bool),
    flight: Arc<InFlightBaseDeep>,
    result: Option<Arc<BaseDeepTargetBounds>>,
    finished: bool,
}

impl<'a> InFlightBaseDeepGuard<'a> {
    fn finish(mut self, result: Option<Arc<BaseDeepTargetBounds>>) {
        self.result = result;
        self.complete();
        self.finished = true;
    }

    fn complete(&mut self) {
        {
            let mut inflight = self
                .table
                .base_deep_inflight
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if inflight
                .get(&self.key)
                .is_some_and(|cur| Arc::ptr_eq(cur, &self.flight))
            {
                inflight.remove(&self.key);
            }
        }
        {
            let mut st = self
                .flight
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.result = self.result.take();
            st.done = true;
            self.flight.completed.store(true, AtomicOrdering::Release);
        }
        self.flight.cvar.notify_all();
    }
}

impl Drop for InFlightBaseDeepGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.complete();
            self.finished = true;
        }
    }
}

impl FrozenClosureTable {
    /// Compute exact pure-`f64` `base_ub4` (length `live_tok_count`) by 1-step backward base relaxation
    /// from `base_ub3`. Returns `None` on cancel/deadline/memory abort.
    #[allow(clippy::too_many_arguments)]
    fn compute_base_ub4_from_ub3(
        &self,
        base_ub3: &[f64],
        cancel_flag: Option<&AtomicBool>,
        deadline_at_ms: f64,
        deadline_hit_flag: &AtomicBool,
        clock: Option<&dyn RuntimeClock>,
        memory_limit_hit_flag: &AtomicBool,
    ) -> Option<(Vec<f64>, f64)> {
        let live_n = self.live_tok_count;
        let mut base_ub4 = vec![0.0_f64; live_n];
        let mut max_base_ub4 = 0.0_f64;
        let mut ticks = 0u32;
        let check_abort_now = || -> bool {
            if cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                || deadline_hit_flag.load(AtomicOrdering::Relaxed)
                || memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
            {
                return true;
            }
            if deadline_expired_with_clock(deadline_at_ms, clock) {
                deadline_hit_flag.store(true, AtomicOrdering::Relaxed);
                return true;
            }
            false
        };
        let check_abort = |ticks: &mut u32| -> bool {
            *ticks = ticks.wrapping_add(1);
            if (*ticks & 127) != 0 {
                return false;
            }
            check_abort_now()
        };
        for (m_lid, &r_tail) in base_ub3.iter().enumerate() {
            if r_tail <= 0.0 {
                continue;
            }
            if check_abort(&mut ticks) {
                return None;
            }
            let m = self.live_tok_to_raw[m_lid];
            for in_a_m in self.in_pairs_of(m) {
                if check_abort(&mut ticks) {
                    return None;
                }
                let a_lid = self.live_tok_id[in_a_m.from as usize];
                debug_assert_ne!(a_lid, u32::MAX);
                let prod = mul_ub_admissible(in_a_m.span.ub1_f64, r_tail);
                let slot = &mut base_ub4[a_lid as usize];
                if prod > *slot {
                    *slot = prod;
                    if prod > max_base_ub4 {
                        max_base_ub4 = prod;
                    }
                }
            }
        }
        Some((base_ub4, max_base_ub4))
    }

    /// Compute exact pure-`f64` `base_ub3` (length `live_tok_count`) for `target_u`.
    /// Returns `None` on cancel/deadline/memory abort.
    #[allow(clippy::too_many_arguments)]
    fn compute_base_ub3(
        &self,
        target_u: u32,
        cancel_flag: Option<&AtomicBool>,
        deadline_at_ms: f64,
        deadline_hit_flag: &AtomicBool,
        clock: Option<&dyn RuntimeClock>,
        memory_limit_hit_flag: &AtomicBool,
    ) -> Option<(Vec<f64>, f64)> {
        let live_n = self.live_tok_count;
        let mut ticks = 0u32;
        let check_abort_now = || -> bool {
            if cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                || deadline_hit_flag.load(AtomicOrdering::Relaxed)
                || memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
            {
                return true;
            }
            if deadline_expired_with_clock(deadline_at_ms, clock) {
                deadline_hit_flag.store(true, AtomicOrdering::Relaxed);
                return true;
            }
            false
        };
        let check_abort = |ticks: &mut u32| -> bool {
            *ticks = ticks.wrapping_add(1);
            if (*ticks & 127) != 0 {
                return false;
            }
            check_abort_now()
        };
        if check_abort(&mut ticks) {
            return None;
        }

        let mut base_ub3 = vec![0.0_f64; live_n];
        let mut max_base_ub3 = 0.0_f64;
        match self.precomputed_ub2.get(&target_u) {
            Some(PrecomputedUb2::Dense { entries, .. }) => {
                for (out_lid, ent) in entries.iter().enumerate() {
                    let r_tail = ent.best as f64;
                    if r_tail <= 0.0 {
                        continue;
                    }
                    if check_abort(&mut ticks) {
                        return None;
                    }
                    let m = self.live_out_to_raw[out_lid];
                    for in_a_m in self.in_pairs_of(m) {
                        if check_abort(&mut ticks) {
                            return None;
                        }
                        let a_lid = self.live_tok_id[in_a_m.from as usize];
                        debug_assert_ne!(a_lid, u32::MAX);
                        let prod = mul_ub_admissible(in_a_m.span.ub1_f64, r_tail);
                        let slot = &mut base_ub3[a_lid as usize];
                        if prod > *slot {
                            *slot = prod;
                            if prod > max_base_ub3 {
                                max_base_ub3 = prod;
                            }
                        }
                    }
                }
            }
            Some(PrecomputedUb2::Sparse { entries, .. }) => {
                for (&m, ent) in entries.iter() {
                    let r_tail = ent.best as f64;
                    if r_tail <= 0.0 {
                        continue;
                    }
                    if check_abort(&mut ticks) {
                        return None;
                    }
                    for in_a_m in self.in_pairs_of(m) {
                        if check_abort(&mut ticks) {
                            return None;
                        }
                        let a_lid = self.live_tok_id[in_a_m.from as usize];
                        debug_assert_ne!(a_lid, u32::MAX);
                        let prod = mul_ub_admissible(in_a_m.span.ub1_f64, r_tail);
                        let slot = &mut base_ub3[a_lid as usize];
                        if prod > *slot {
                            *slot = prod;
                            if prod > max_base_ub3 {
                                max_base_ub3 = prod;
                            }
                        }
                    }
                }
            }
            None => {
                // Non-precomputed target `target_u`: for any precomputed predecessor `m2`
                // (WETH/USDC/USDT/ETH0/...), relax `base_ub3[x] = max(base_ub2(x -> m2) * r2)`
                // directly in one O(live_out_count) pass; for small predecessors `m2`, accumulate
                // exact `small_ub2[m1]` and relax 1 step backward!
                let mut small_ub2: FxHashMap<u32, f64> = FxHashMap::default();
                for in_m2_u in self.in_pairs_of(target_u) {
                    if check_abort(&mut ticks) {
                        return None;
                    }
                    let m2 = in_m2_u.from;
                    let r2 = in_m2_u.span.ub1_f64;
                    if r2 <= 0.0 {
                        continue;
                    }
                    if let Some(pre_m2) = self.precomputed_ub2.get(&m2) {
                        match pre_m2 {
                            PrecomputedUb2::Dense {
                                best_by_tok_lid, ..
                            } => {
                                if check_abort_now() {
                                    return None;
                                }
                                relax_dense_f32_slice(
                                    best_by_tok_lid,
                                    r2,
                                    &mut base_ub3,
                                    &mut max_base_ub3,
                                );
                            }
                            PrecomputedUb2::Sparse { entries, .. } => {
                                for (&x, ent) in entries.iter() {
                                    let b2 = ent.best as f64;
                                    if b2 <= 0.0 {
                                        continue;
                                    }
                                    if check_abort(&mut ticks) {
                                        return None;
                                    }
                                    let x_lid = self.live_tok_id(x);
                                    if x_lid != u32::MAX {
                                        let prod = mul_ub_reassoc_admissible(b2, r2);
                                        let slot = &mut base_ub3[x_lid as usize];
                                        if prod > *slot {
                                            *slot = prod;
                                            if prod > max_base_ub3 {
                                                max_base_ub3 = prod;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    } else {
                        for in_m1_m2 in self.in_pairs_of(m2) {
                            if check_abort(&mut ticks) {
                                return None;
                            }
                            let prod = mul_ub_admissible(in_m1_m2.span.ub1_f64, r2);
                            if prod > 0.0 {
                                let eff_p = if prod.is_finite() { prod } else { f64::INFINITY };
                                let e = small_ub2.entry(in_m1_m2.from).or_insert(0.0);
                                if eff_p > *e {
                                    *e = eff_p;
                                }
                            }
                        }
                    }
                }
                for (&m1, &r_tail) in &small_ub2 {
                    if r_tail <= 0.0 {
                        continue;
                    }
                    if check_abort(&mut ticks) {
                        return None;
                    }
                    for in_a_m1 in self.in_pairs_of(m1) {
                        if check_abort(&mut ticks) {
                            return None;
                        }
                        let a_lid = self.live_tok_id[in_a_m1.from as usize];
                        debug_assert_ne!(a_lid, u32::MAX);
                        let prod = mul_ub_admissible(in_a_m1.span.ub1_f64, r_tail);
                        let slot = &mut base_ub3[a_lid as usize];
                        if prod > *slot {
                            *slot = prod;
                            if prod > max_base_ub3 {
                                max_base_ub3 = prod;
                            }
                        }
                    }
                }
            }
        }
        Some((base_ub3, max_base_ub3))
    }

    /// Computes block-level exact lossless protocol-closing reverse bounds `base_proto_ub1..3`
    /// and `base_proto_ub4_at_target` for `target_u` (`C12.3C-1` `P1-Exact`), seeded strictly
    /// from `in_pairs_of(target_u)` where `pair.has_proto == true` (zero work / empty vectors
    /// if `target_u` has no incoming base protocol pairs).
    #[allow(clippy::too_many_arguments)]
    fn compute_base_proto_bounds(
        &self,
        target_u: u32,
        cancel_flag: Option<&AtomicBool>,
        deadline_at_ms: f64,
        deadline_hit_flag: &AtomicBool,
        clock: Option<&dyn RuntimeClock>,
        memory_limit_hit_flag: &AtomicBool,
    ) -> Option<BaseProtoBoundsData> {
        let live_n = self.live_tok_count;
        if live_n == 0 || (target_u as usize) >= self.tokens_len || !self.graph_has_protocol {
            return Some(BaseProtoBoundsData::empty());
        }
        let mut proto_in: Vec<(u32, f64)> = Vec::new();
        for in_p in self.in_pairs_of(target_u) {
            if !in_p.span.has_proto {
                continue;
            }
            if let Some(be) = self.span_edges(in_p.span).iter().find(|be| be.is_protocol) {
                if !be.ratio_f64.is_finite() || be.ratio_f64 > 0.0 {
                    proto_in.push((in_p.from, be.ratio_f64));
                }
            }
        }
        if proto_in.is_empty() {
            return Some(BaseProtoBoundsData::empty());
        }

        let mut ticks = 0u32;
        let check_abort = |ticks: &mut u32| -> bool {
            *ticks = ticks.wrapping_add(1);
            if (*ticks & 127) != 0 {
                return false;
            }
            if cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                || deadline_hit_flag.load(AtomicOrdering::Relaxed)
                || memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
            {
                return true;
            }
            if deadline_expired_with_clock(deadline_at_ms, clock) {
                deadline_hit_flag.store(true, AtomicOrdering::Relaxed);
                return true;
            }
            false
        };

        let mut base_proto_ub1 = vec![0.0_f64; live_n];
        let mut max_base_proto_ub1 = 0.0_f64;
        for &(m1, r1) in &proto_in {
            let lid = self.live_tok_id[m1 as usize];
            if lid != u32::MAX {
                let slot = &mut base_proto_ub1[lid as usize];
                if !r1.is_finite() {
                    *slot = f64::INFINITY;
                    max_base_proto_ub1 = f64::INFINITY;
                } else if r1 > *slot {
                    *slot = r1;
                    if r1 > max_base_proto_ub1 {
                        max_base_proto_ub1 = r1;
                    }
                }
            }
        }

        let mut base_proto_ub2 = vec![0.0_f64; live_n];
        let mut max_base_proto_ub2 = 0.0_f64;
        for &(m1, r1) in &proto_in {
            if check_abort(&mut ticks) {
                return None;
            }
            for in_x_m1 in self.in_pairs_of(m1) {
                if check_abort(&mut ticks) {
                    return None;
                }
                let x_lid = self.live_tok_id[in_x_m1.from as usize];
                debug_assert_ne!(x_lid, u32::MAX);
                let prod = mul_ub_reassoc_admissible(in_x_m1.span.ub1_f64, r1);
                let slot = &mut base_proto_ub2[x_lid as usize];
                if prod > *slot {
                    *slot = prod;
                    if prod > max_base_proto_ub2 {
                        max_base_proto_ub2 = prod;
                    }
                }
            }
        }

        let mut base_proto_ub3 = vec![0.0_f64; live_n];
        let mut max_base_proto_ub3 = 0.0_f64;
        for (x_lid, &r2) in base_proto_ub2.iter().enumerate() {
            if r2 <= 0.0 {
                continue;
            }
            if check_abort(&mut ticks) {
                return None;
            }
            let x = self.live_tok_to_raw[x_lid];
            for in_y_x in self.in_pairs_of(x) {
                if check_abort(&mut ticks) {
                    return None;
                }
                let y_lid = self.live_tok_id[in_y_x.from as usize];
                debug_assert_ne!(y_lid, u32::MAX);
                let prod = mul_ub_reassoc_admissible(in_y_x.span.ub1_f64, r2);
                let slot = &mut base_proto_ub3[y_lid as usize];
                if prod > *slot {
                    *slot = prod;
                    if prod > max_base_proto_ub3 {
                        max_base_proto_ub3 = prod;
                    }
                }
            }
        }

        let mut base_proto_ub4_at_target = 0.0_f64;
        if max_base_proto_ub3 > 0.0 {
            for e in self.out_pairs_of(target_u) {
                let to_lid = self.live_tok_id(e.to);
                if to_lid != u32::MAX {
                    let r3 = base_proto_ub3[to_lid as usize];
                    if r3 > 0.0 {
                        let prod = mul_ub_reassoc_admissible(e.span.ub1_f64, r3);
                        if prod > base_proto_ub4_at_target {
                            base_proto_ub4_at_target = prod;
                        }
                    }
                }
            }
        }

        Some(BaseProtoBoundsData {
            base_proto_ub1,
            base_proto_ub2,
            base_proto_ub3,
            base_proto_ub4_at_target,
            max_base_proto_ub1,
            max_base_proto_ub2,
            max_base_proto_ub3,
        })
    }

    /// Lazily build and cache per-block exact pure-`f64` base-graph 3-hop & 4-hop reverse bounds
    /// (`BaseDeepTargetBounds`) for `target_u` directly inside `self.base_deep_cache`, using
    /// cancel- and panic-safe per-`(target_u, need_ub4)` single-flight coordination (`P1-1 ①`).
    #[allow(clippy::too_many_arguments)]
    pub fn get_or_build_base_deep_bounds(
        &self,
        target_u: u32,
        need_ub4: bool,
        cancel_flag: Option<&AtomicBool>,
        deadline_at_ms: f64,
        deadline_hit_flag: &AtomicBool,
        clock: Option<&dyn RuntimeClock>,
        memory_limit_hit_flag: &AtomicBool,
    ) -> Option<Arc<BaseDeepTargetBounds>> {
        // Fast read-lock hit (~20ns on frames 2..120 of the block!).
        if let Some(existing) = self
            .base_deep_cache
            .read()
            .ok()
            .and_then(|guard| guard.get(&target_u).cloned())
        {
            if !need_ub4 || existing.base_ub4.is_some() {
                return Some(existing);
            }
        }

        let live_n = self.live_tok_count;
        if live_n == 0
            || (target_u as usize) >= self.tokens_len
            || self.in_pairs_of(target_u).is_empty()
        {
            let empty = Arc::new(BaseDeepTargetBounds {
                base_ub3: vec![0.0_f64; live_n],
                base_ub4: need_ub4.then(|| vec![0.0_f64; live_n]),
                max_base_ub3: 0.0,
                max_base_ub4: 0.0,
                base_proto_ub1: Vec::new(),
                base_proto_ub2: Vec::new(),
                base_proto_ub3: Vec::new(),
                base_proto_ub4_at_target: 0.0,
                max_base_proto_ub1: 0.0,
                max_base_proto_ub2: 0.0,
                max_base_proto_ub3: 0.0,
                base_successors: BaseDeepTargetBounds::new_empty_base_successors(
                    self.dense_out_hub_count,
                ),
            });
            if let Ok(mut guard) = self.base_deep_cache.write() {
                if let Some(cur) = guard.get(&target_u) {
                    if !need_ub4 || cur.base_ub4.is_some() {
                        return Some(Arc::clone(cur));
                    }
                    guard.insert(target_u, Arc::clone(&empty));
                } else if guard.len() < BASE_DEEP_CACHE_MAX_ENTRIES {
                    guard.insert(target_u, Arc::clone(&empty));
                }
            }
            return Some(empty);
        }

        let caller_aborted = || -> bool {
            if cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                || deadline_hit_flag.load(AtomicOrdering::Relaxed)
                || memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
            {
                return true;
            }
            if deadline_expired_with_clock(deadline_at_ms, clock) {
                deadline_hit_flag.store(true, AtomicOrdering::Relaxed);
                return true;
            }
            false
        };

        let flight_key = (target_u, need_ub4);

        loop {
            if caller_aborted() {
                return None;
            }

            // Strict lock order: `base_deep_inflight` -> `base_deep_cache` (read).
            // Re-checking `base_deep_cache` under `base_deep_inflight` closes the race window
            // where a leader inserts into `base_deep_cache` and removes itself from
            // `base_deep_inflight` between our fast-path check and mutex acquisition.
            let (flight_to_wait, existing_for_upgrade, leader_flight) = {
                let mut inflight = self
                    .base_deep_inflight
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());

                let existing_opt = self
                    .base_deep_cache
                    .read()
                    .ok()
                    .and_then(|guard| guard.get(&target_u).cloned());
                if let Some(ref existing) = existing_opt {
                    if !need_ub4 || existing.base_ub4.is_some() {
                        return Some(Arc::clone(existing));
                    }
                }

                if let Some(existing_flight) = inflight.get(&flight_key) {
                    (Some(Arc::clone(existing_flight)), None, None)
                } else {
                    let flight = Arc::new(InFlightBaseDeep::new());
                    inflight.insert(flight_key, Arc::clone(&flight));
                    (None, existing_opt, Some(flight))
                }
            };

            // Follower path:
            // - External coordinator thread (`!is_current_thread_in_any_flat_pool()`): wait cleanly
            //   on the single-flight `Condvar` (ZERO `mev-hot-*` worker thread is ever parked!) and
            //   record `last_base_deep_wait_us` telemetry.
            // - Flat worker thread (`is_current_thread_in_any_flat_pool()`): NEVER park a compute
            //   worker on a `Condvar` (prevents `HOT=1` deadlock and worker starvation). Compute
            //   locally non-blockingly and publish into `base_deep_cache` if still absent/upgrading.
            if let Some(flight) = flight_to_wait {
                if is_current_thread_in_any_flat_pool() {
                    let existing_for_upgrade_local = self
                        .base_deep_cache
                        .read()
                        .ok()
                        .and_then(|guard| guard.get(&target_u).cloned());
                    if let Some(ref existing) = existing_for_upgrade_local {
                        if !need_ub4 || existing.base_ub4.is_some() {
                            return Some(Arc::clone(existing));
                        }
                    }
                    self.base_deep_compute_count
                        .fetch_add(1, AtomicOrdering::Relaxed);
                    let built_local = if let Some(existing) = existing_for_upgrade_local {
                        let (u4, max4) = self.compute_base_ub4_from_ub3(
                            &existing.base_ub3,
                            cancel_flag,
                            deadline_at_ms,
                            deadline_hit_flag,
                            clock,
                            memory_limit_hit_flag,
                        )?;
                        Arc::new(BaseDeepTargetBounds {
                            base_ub3: existing.base_ub3.clone(),
                            base_ub4: Some(u4),
                            max_base_ub3: existing.max_base_ub3,
                            max_base_ub4: max4,
                            base_proto_ub1: existing.base_proto_ub1.clone(),
                            base_proto_ub2: existing.base_proto_ub2.clone(),
                            base_proto_ub3: existing.base_proto_ub3.clone(),
                            base_proto_ub4_at_target: existing.base_proto_ub4_at_target,
                            max_base_proto_ub1: existing.max_base_proto_ub1,
                            max_base_proto_ub2: existing.max_base_proto_ub2,
                            max_base_proto_ub3: existing.max_base_proto_ub3,
                            base_successors: existing.clone_base_successors_for_ub4_upgrade(),
                        })
                    } else {
                        let (base_ub3, max_base_ub3) = self.compute_base_ub3(
                            target_u,
                            cancel_flag,
                            deadline_at_ms,
                            deadline_hit_flag,
                            clock,
                            memory_limit_hit_flag,
                        )?;
                        let (base_ub4, max_base_ub4) = if need_ub4 {
                            let (u4, max4) = self.compute_base_ub4_from_ub3(
                                &base_ub3,
                                cancel_flag,
                                deadline_at_ms,
                                deadline_hit_flag,
                                clock,
                                memory_limit_hit_flag,
                            )?;
                            (Some(u4), max4)
                        } else {
                            (None, 0.0)
                        };
                        let proto = self.compute_base_proto_bounds(
                            target_u,
                            cancel_flag,
                            deadline_at_ms,
                            deadline_hit_flag,
                            clock,
                            memory_limit_hit_flag,
                        )?;
                        Arc::new(BaseDeepTargetBounds {
                            base_ub3,
                            base_ub4,
                            max_base_ub3,
                            max_base_ub4,
                            base_proto_ub1: proto.base_proto_ub1,
                            base_proto_ub2: proto.base_proto_ub2,
                            base_proto_ub3: proto.base_proto_ub3,
                            base_proto_ub4_at_target: proto.base_proto_ub4_at_target,
                            max_base_proto_ub1: proto.max_base_proto_ub1,
                            max_base_proto_ub2: proto.max_base_proto_ub2,
                            max_base_proto_ub3: proto.max_base_proto_ub3,
                            base_successors: BaseDeepTargetBounds::new_empty_base_successors(
                                self.dense_out_hub_count,
                            ),
                        })
                    };
                    let final_arc = if let Ok(mut cache) = self.base_deep_cache.write() {
                        if let Some(cur) = cache.get(&target_u) {
                            if !need_ub4 || cur.base_ub4.is_some() {
                                Arc::clone(cur)
                            } else {
                                cache.insert(target_u, Arc::clone(&built_local));
                                built_local
                            }
                        } else if cache.len() < BASE_DEEP_CACHE_MAX_ENTRIES {
                            cache.insert(target_u, Arc::clone(&built_local));
                            built_local
                        } else {
                            built_local
                        }
                    } else {
                        built_local
                    };
                    return Some(final_arc);
                }

                let wait_started = Instant::now();
                let mut st = flight.state.lock().unwrap_or_else(|e| e.into_inner());
                let wait_res = loop {
                    if caller_aborted() {
                        break Some(None);
                    }
                    if st.done {
                        if let Some(res) = st.result.as_ref() {
                            break Some(Some(Arc::clone(res)));
                        }
                        // Leader aborted or panicked without publishing; retry outer loop so a
                        // surviving follower cleanly takes over leadership.
                        break None;
                    }
                    let (next_st, _) = flight
                        .cvar
                        .wait_timeout(st, Duration::from_micros(200))
                        .unwrap_or_else(|e| e.into_inner());
                    st = next_st;
                };
                drop(st);
                let waited_us =
                    u64::try_from(wait_started.elapsed().as_micros()).unwrap_or(u64::MAX);
                record_base_deep_wait_us(waited_us);
                if let Some(res_opt) = wait_res {
                    return res_opt;
                }
                continue;
            }

            // Leader path: install Drop guard immediately so any early return (`?`) or panic
            // removes the inflight entry and notifies all followers with `None`.
            let leader_flight = leader_flight.expect("leader_flight present on leader path");
            let guard = InFlightBaseDeepGuard {
                table: self,
                key: flight_key,
                flight: leader_flight,
                result: None,
                finished: false,
            };

            self.base_deep_compute_count
                .fetch_add(1, AtomicOrdering::Relaxed);

            let built = if let Some(existing) = existing_for_upgrade {
                // Upgrade an existing `ub3`-only entry by computing `base_ub4` once without
                // redoing `base_ub3`.
                let (u4, max4) = self.compute_base_ub4_from_ub3(
                    &existing.base_ub3,
                    cancel_flag,
                    deadline_at_ms,
                    deadline_hit_flag,
                    clock,
                    memory_limit_hit_flag,
                )?;
                Arc::new(BaseDeepTargetBounds {
                    base_ub3: existing.base_ub3.clone(),
                    base_ub4: Some(u4),
                    max_base_ub3: existing.max_base_ub3,
                    max_base_ub4: max4,
                    base_proto_ub1: existing.base_proto_ub1.clone(),
                    base_proto_ub2: existing.base_proto_ub2.clone(),
                    base_proto_ub3: existing.base_proto_ub3.clone(),
                    base_proto_ub4_at_target: existing.base_proto_ub4_at_target,
                    max_base_proto_ub1: existing.max_base_proto_ub1,
                    max_base_proto_ub2: existing.max_base_proto_ub2,
                    max_base_proto_ub3: existing.max_base_proto_ub3,
                    base_successors: existing.clone_base_successors_for_ub4_upgrade(),
                })
            } else {
                let (base_ub3, max_base_ub3) = self.compute_base_ub3(
                    target_u,
                    cancel_flag,
                    deadline_at_ms,
                    deadline_hit_flag,
                    clock,
                    memory_limit_hit_flag,
                )?;
                let (base_ub4, max_base_ub4) = if need_ub4 {
                    let (u4, max4) = self.compute_base_ub4_from_ub3(
                        &base_ub3,
                        cancel_flag,
                        deadline_at_ms,
                        deadline_hit_flag,
                        clock,
                        memory_limit_hit_flag,
                    )?;
                    (Some(u4), max4)
                } else {
                    (None, 0.0)
                };
                let proto = self.compute_base_proto_bounds(
                    target_u,
                    cancel_flag,
                    deadline_at_ms,
                    deadline_hit_flag,
                    clock,
                    memory_limit_hit_flag,
                )?;
                Arc::new(BaseDeepTargetBounds {
                    base_ub3,
                    base_ub4,
                    max_base_ub3,
                    max_base_ub4,
                    base_proto_ub1: proto.base_proto_ub1,
                    base_proto_ub2: proto.base_proto_ub2,
                    base_proto_ub3: proto.base_proto_ub3,
                    base_proto_ub4_at_target: proto.base_proto_ub4_at_target,
                    max_base_proto_ub1: proto.max_base_proto_ub1,
                    max_base_proto_ub2: proto.max_base_proto_ub2,
                    max_base_proto_ub3: proto.max_base_proto_ub3,
                    base_successors: BaseDeepTargetBounds::new_empty_base_successors(
                        self.dense_out_hub_count,
                    ),
                })
            };

            // Publish into `base_deep_cache` BEFORE releasing the single-flight entry so new
            // callers arriving after removal hit `base_deep_cache` directly.
            let final_arc = if let Ok(mut cache) = self.base_deep_cache.write() {
                if let Some(cur) = cache.get(&target_u) {
                    if !need_ub4 || cur.base_ub4.is_some() {
                        Arc::clone(cur)
                    } else {
                        cache.insert(target_u, Arc::clone(&built));
                        built
                    }
                } else if cache.len() < BASE_DEEP_CACHE_MAX_ENTRIES {
                    cache.insert(target_u, Arc::clone(&built));
                    built
                } else {
                    built
                }
            } else {
                built
            };

            guard.finish(Some(Arc::clone(&final_arc)));
            return Some(final_arc);
        }
    }
}

struct PooledF64Buf(Vec<f64>);

impl PooledF64Buf {
    #[inline]
    fn acquire(n: usize) -> Self {
        Self(acquire_deep_bounds_f64_buf(n))
    }

    #[inline]
    fn as_slice(&self) -> &[f64] {
        &self.0
    }

    #[inline]
    fn as_mut_slice(&mut self) -> &mut [f64] {
        &mut self.0
    }

    #[inline]
    fn len(&self) -> usize {
        self.0.len()
    }

    #[cfg(test)]
    #[inline]
    fn capacity(&self) -> usize {
        self.0.capacity()
    }
}

impl Drop for PooledF64Buf {
    fn drop(&mut self) {
        let buf = std::mem::take(&mut self.0);
        release_deep_bounds_f64_buf(buf);
    }
}

/// Strictly admissible monotonic per-frame overlay delta layered over `BaseDeepTargetBounds`.
/// Uses sparse `FxHashMap` + L1 bitset for O(dirty) overhead on typical frames (skipping 98%+ of
/// hash probes), and promotes seamlessly to a pooled L2-resident `Vec<f64>` (length `live_tok_count`)
/// when a mega-hub overlay updates thousands of live tokens (zero hash probes in `dfs_deep_rec`!).
enum DeltaBounds {
    Sparse {
        map: FxHashMap<u32, f64>,
        bits: Vec<u64>,
    },
    Dense {
        live_vals: PooledF64Buf,
        ov_only: FxHashMap<u32, f64>,
    },
}

impl DeltaBounds {
    #[inline]
    fn empty() -> Self {
        Self::Sparse {
            map: FxHashMap::default(),
            bits: Vec::new(),
        }
    }

    #[inline]
    fn is_empty(&self) -> bool {
        match self {
            DeltaBounds::Sparse { map, .. } => map.is_empty(),
            DeltaBounds::Dense { .. } => false,
        }
    }

    #[inline]
    fn sparse_map(&self) -> Option<&FxHashMap<u32, f64>> {
        match self {
            DeltaBounds::Sparse { map, .. } => Some(map),
            DeltaBounds::Dense { .. } => None,
        }
    }

    #[inline]
    fn get(&self, table: &FrozenClosureTable, base_live: &[f64], tok: u32) -> f64 {
        match self {
            DeltaBounds::Sparse { map, bits } => {
                if !bits.is_empty() {
                    let w = (tok as usize) >> 6;
                    let b = 1u64 << ((tok as usize) & 63);
                    if bits.get(w).is_some_and(|&word| (word & b) != 0) {
                        if let Some(&v) = map.get(&tok) {
                            return v;
                        }
                    }
                }
                let lid = table.live_tok_id(tok);
                if lid != u32::MAX {
                    base_live[lid as usize]
                } else {
                    0.0
                }
            }
            DeltaBounds::Dense { live_vals, ov_only } => {
                let lid = table.live_tok_id(tok);
                if lid != u32::MAX {
                    live_vals.as_slice()[lid as usize]
                } else if !ov_only.is_empty() {
                    ov_only.get(&tok).copied().unwrap_or(0.0)
                } else {
                    0.0
                }
            }
        }
    }

    #[allow(dead_code)]
    fn approx_bytes(&self) -> usize {
        match self {
            DeltaBounds::Sparse { map, bits } => {
                map.len().saturating_mul(24).saturating_add(bits.len().saturating_mul(8))
            }
            DeltaBounds::Dense { live_vals, ov_only } => live_vals
                .len()
                .saturating_mul(8)
                .saturating_add(ov_only.len().saturating_mul(24)),
        }
    }
}

enum DeltaBuilder {
    Sparse(FxHashMap<u32, f64>),
    Dense {
        live_vals: PooledF64Buf,
        ov_only: FxHashMap<u32, f64>,
    },
}

impl DeltaBuilder {
    #[inline]
    fn new() -> Self {
        Self::Sparse(FxHashMap::default())
    }

    fn promote_to_dense(&mut self, table: &FrozenClosureTable, base_live: &[f64]) {
        if matches!(self, DeltaBuilder::Dense { .. }) || base_live.is_empty() {
            return;
        }
        let mut live_vals = PooledF64Buf::acquire(base_live.len());
        live_vals.as_mut_slice().copy_from_slice(base_live);
        let mut ov_only: FxHashMap<u32, f64> = FxHashMap::default();
        if let DeltaBuilder::Sparse(old_map) =
            std::mem::replace(self, DeltaBuilder::Sparse(FxHashMap::default()))
        {
            let slice = live_vals.as_mut_slice();
            for (tok, val) in old_map {
                let lid = table.live_tok_id(tok);
                if lid != u32::MAX {
                    let slot = &mut slice[lid as usize];
                    if val > *slot {
                        *slot = val;
                    }
                } else {
                    ov_only.insert(tok, val);
                }
            }
        }
        *self = DeltaBuilder::Dense { live_vals, ov_only };
    }

    /// Updates bound for `tok` with `cand` (pure `f64`). Returns `true` iff `cand` strictly
    /// exceeded both `base_live[tok]` AND any previously stored value for `tok`.
    #[inline]
    fn update(
        &mut self,
        table: &FrozenClosureTable,
        base_live: &[f64],
        max_val: &mut f64,
        tok: u32,
        cand: f64,
    ) -> bool {
        if cand <= 0.0 {
            return false;
        }
        let eff_cand = if cand.is_finite() { cand } else { f64::INFINITY };
        match self {
            DeltaBuilder::Sparse(map) => {
                let lid = table.live_tok_id(tok);
                let base_v = if lid != u32::MAX {
                    base_live[lid as usize]
                } else {
                    0.0
                };
                if eff_cand > base_v {
                    let entry = map.entry(tok).or_insert(base_v);
                    if eff_cand > *entry {
                        *entry = eff_cand;
                        if eff_cand > *max_val {
                            *max_val = eff_cand;
                        }
                        if map.len() >= 512 && !base_live.is_empty() {
                            self.promote_to_dense(table, base_live);
                        }
                        return true;
                    }
                }
                false
            }
            DeltaBuilder::Dense { live_vals, ov_only } => {
                let lid = table.live_tok_id(tok);
                if lid != u32::MAX {
                    let slot = &mut live_vals.as_mut_slice()[lid as usize];
                    if eff_cand > *slot {
                        *slot = eff_cand;
                        if eff_cand > *max_val {
                            *max_val = eff_cand;
                        }
                        return true;
                    }
                } else {
                    let entry = ov_only.entry(tok).or_insert(0.0);
                    if eff_cand > *entry {
                        *entry = eff_cand;
                        if eff_cand > *max_val {
                            *max_val = eff_cand;
                        }
                        return true;
                    }
                }
                false
            }
        }
    }

    /// Fast direct update for a known live token index `lid` (`0..live_tok_count`) in Dense mode.
    #[inline]
    fn update_dense_lid(&mut self, max_val: &mut f64, lid: usize, cand: f64) {
        if cand <= 0.0 {
            return;
        }
        let eff_cand = if cand.is_finite() { cand } else { f64::INFINITY };
        if let DeltaBuilder::Dense { live_vals, .. } = self {
            let slot = &mut live_vals.as_mut_slice()[lid];
            if eff_cand > *slot {
                *slot = eff_cand;
                if eff_cand > *max_val {
                    *max_val = eff_cand;
                }
            }
        }
    }

    /// Returns mutable slice of `live_vals` when already in Dense mode (for zero-overhead inner loops).
    #[inline]
    fn dense_slice_mut(&mut self) -> Option<&mut [f64]> {
        match self {
            DeltaBuilder::Dense { live_vals, .. } => Some(live_vals.as_mut_slice()),
            DeltaBuilder::Sparse(_) => None,
        }
    }

    /// Sparse-first relaxation of `src: &[f32]` multiplied by `r` against `base_live` (`C12.3C-1` `P2-6HopSafe`):
    /// avoids `56 KB` `Dense` promotion whenever `<= 128` live tokens actually improve over `base_live`
    /// (and returns `improved_in_deg_sum` so caller only uses `mega_ub4` when cheaper than sparse step).
    #[allow(clippy::too_many_arguments)]
    fn relax_f32_sparse_first(
        &mut self,
        table: &FrozenClosureTable,
        base_live: &[f64],
        max_val: &mut f64,
        src: &[f32],
        r: f64,
        mut record_step: Option<&mut FxHashMap<u32, f64>>,
        in_deg_budget: usize,
    ) -> usize {
        if r <= 0.0 || src.is_empty() {
            return 0;
        }
        if let Some(live_slice) = self.dense_slice_mut() {
            relax_dense_f32_slice(src, r, live_slice, max_val);
            return in_deg_budget;
        }
        let fast_range = r.is_finite() && (1e-200..=1e200).contains(&r);
        let r_hi = if fast_range { r * (1.0 + 2e-12) } else { 0.0 };
        let live_to_raw = &table.live_tok_to_raw;
        let mut improved_in_deg = 0usize;
        let mut improved_cnt = 0usize;
        for (lid, &b2_f32) in src.iter().enumerate() {
            let b2 = b2_f32 as f64;
            if b2 <= 0.0 {
                continue;
            }
            let cand = if fast_range {
                b2 * r_hi
            } else {
                mul_ub_reassoc_admissible(b2, r)
            };
            if cand > base_live[lid] {
                let raw_tok = live_to_raw[lid];
                if self.update(table, base_live, max_val, raw_tok, cand) {
                    improved_cnt += 1;
                    improved_in_deg = improved_in_deg
                        .saturating_add(table.in_pairs_of(raw_tok).len().max(1));
                    if let Some(ref mut step_map) = record_step {
                        if improved_in_deg < in_deg_budget {
                            let eff_c = if cand.is_finite() { cand } else { f64::INFINITY };
                            let e = step_map.entry(raw_tok).or_insert(0.0);
                            if eff_c > *e {
                                *e = eff_c;
                            }
                        }
                    }
                    if improved_cnt >= 64 && !base_live.is_empty() {
                        self.promote_to_dense(table, base_live);
                    }
                    if let Some(live_slice) = self.dense_slice_mut() {
                        if lid + 1 < src.len() {
                            relax_dense_f32_slice(
                                &src[lid + 1..],
                                r,
                                &mut live_slice[lid + 1..],
                                max_val,
                            );
                        }
                        return in_deg_budget;
                    }
                }
            }
        }
        improved_in_deg
    }

    /// Sparse-first relaxation of `src: &[f64]` multiplied by `r` against `base_live` (`C12.3C-1` `P2-6HopSafe`):
    /// avoids `56 KB` `Dense` promotion whenever `< 128` live tokens actually improve over `base_live`.
    fn relax_f64_sparse_first(
        &mut self,
        table: &FrozenClosureTable,
        base_live: &[f64],
        max_val: &mut f64,
        src: &[f64],
        r: f64,
    ) {
        if r <= 0.0 || src.is_empty() {
            return;
        }
        if let Some(live_slice) = self.dense_slice_mut() {
            relax_dense_f64_slice(src, r, live_slice, max_val);
            return;
        }
        let fast_range = r.is_finite() && (1e-200..=1e200).contains(&r);
        let r_hi = if fast_range { r * (1.0 + 2e-12) } else { 0.0 };
        let live_to_raw = &table.live_tok_to_raw;
        let mut improved_cnt = 0usize;
        for (lid, &b3) in src.iter().enumerate() {
            if b3 <= 0.0 {
                continue;
            }
            let cand = if fast_range {
                let prod = b3 * r_hi;
                if prod >= f64::MIN_POSITIVE {
                    prod
                } else {
                    f64::INFINITY
                }
            } else {
                mul_ub_reassoc_admissible(b3, r)
            };
            if cand > base_live[lid] {
                let raw_tok = live_to_raw[lid];
                if self.update(table, base_live, max_val, raw_tok, cand) {
                    improved_cnt += 1;
                    if improved_cnt >= 64 && !base_live.is_empty() {
                        self.promote_to_dense(table, base_live);
                    }
                    if let Some(live_slice) = self.dense_slice_mut() {
                        if lid + 1 < src.len() {
                            relax_dense_f64_slice(
                                &src[lid + 1..],
                                r,
                                &mut live_slice[lid + 1..],
                                max_val,
                            );
                        }
                        return;
                    }
                }
            }
        }
    }

    fn finish(self) -> DeltaBounds {
        match self {
            DeltaBuilder::Sparse(map) => {
                let bits = if map.is_empty() {
                    Vec::new()
                } else {
                    let max_tok = map.keys().copied().max().unwrap_or(0) as usize;
                    let mut b = vec![0u64; (max_tok >> 6) + 1];
                    for &tok in map.keys() {
                        b[(tok as usize) >> 6] |= 1u64 << ((tok as usize) & 63);
                    }
                    b
                };
                DeltaBounds::Sparse { map, bits }
            }
            DeltaBuilder::Dense { live_vals, ov_only } => {
                DeltaBounds::Dense { live_vals, ov_only }
            }
        }
    }
}

/// Per-frame strictly admissible overlay delta layered over block-level `BaseDeepTargetBounds::base_proto_ub1..3`
/// (`C12.3C-1` `P1-Exact`). Zero per-frame DP cost when no protocol edge enters `target_u` (`< 20 ns`).
struct FrameProtoBounds {
    has_proto_close: bool,
    delta_proto_ub1: FxHashMap<u32, f64>,
    delta_proto_ub2: FxHashMap<u32, f64>,
    mega_proto_ub2: Vec<(u32, f64, u8)>,
    delta_proto_ub3: FxHashMap<u32, f64>,
    mega_proto_ub3_from_ub2: Vec<(u32, f64, u8)>,
    max_proto_ub1: f64,
    max_proto_ub2: f64,
    max_proto_ub3: f64,
    proto_ub4_at_target: f64,
}

impl FrameProtoBounds {
    #[inline]
    fn empty() -> Self {
        Self {
            has_proto_close: false,
            delta_proto_ub1: FxHashMap::default(),
            delta_proto_ub2: FxHashMap::default(),
            mega_proto_ub2: Vec::new(),
            delta_proto_ub3: FxHashMap::default(),
            mega_proto_ub3_from_ub2: Vec::new(),
            max_proto_ub1: 0.0,
            max_proto_ub2: 0.0,
            max_proto_ub3: 0.0,
            proto_ub4_at_target: 0.0,
        }
    }

    #[inline]
    fn from_base(base: &BaseDeepTargetBounds) -> Self {
        let has_proto_close = base.max_base_proto_ub1 > 0.0 || !base.max_base_proto_ub1.is_finite();
        Self {
            has_proto_close,
            delta_proto_ub1: FxHashMap::default(),
            delta_proto_ub2: FxHashMap::default(),
            mega_proto_ub2: Vec::new(),
            delta_proto_ub3: FxHashMap::default(),
            mega_proto_ub3_from_ub2: Vec::new(),
            max_proto_ub1: base.max_base_proto_ub1,
            max_proto_ub2: base.max_base_proto_ub2,
            max_proto_ub3: base.max_base_proto_ub3,
            proto_ub4_at_target: base.base_proto_ub4_at_target,
        }
    }

    fn build(
        table: &FrozenClosureTable,
        base: &BaseDeepTargetBounds,
        target_u: u32,
        pair_groups: &[OverlayPairGroup],
        group_by_pair: &FxHashMap<u64, usize>,
        in_ov_groups_by_token: &FxHashMap<u32, Vec<usize>>,
    ) -> Self {
        let mut ov_proto_in: Vec<(u32, f64)> = Vec::new();
        if let Some(in_gs) = in_ov_groups_by_token.get(&target_u) {
            for &g_idx in in_gs {
                let g = &pair_groups[g_idx];
                if g.any_proto && (!g.proto_top_ub_f64.is_finite() || g.proto_top_ub_f64 > 0.0) {
                    ov_proto_in.push((g.from, g.proto_top_ub_f64));
                }
            }
        }
        let has_base_proto = base.max_base_proto_ub1 > 0.0 || !base.max_base_proto_ub1.is_finite();
        if !has_base_proto && ov_proto_in.is_empty() {
            return Self::empty();
        }

        let mut delta_proto_ub1: FxHashMap<u32, f64> = FxHashMap::default();
        let mut delta_proto_ub2: FxHashMap<u32, f64> = FxHashMap::default();
        let mut mega_proto_ub2: Vec<(u32, f64, u8)> = Vec::new();
        let mut delta_proto_ub3: FxHashMap<u32, f64> = FxHashMap::default();
        let mut mega_proto_ub3_from_ub2: Vec<(u32, f64, u8)> = Vec::new();
        let mut max_proto_ub1 = base.max_base_proto_ub1;
        let mut max_proto_ub2 = base.max_base_proto_ub2;
        let mut max_proto_ub3 = base.max_base_proto_ub3;

        let update_map = |map: &mut FxHashMap<u32, f64>,
                          base_val: f64,
                          max_val: &mut f64,
                          tok: u32,
                          cand: f64| {
            if cand <= 0.0 {
                return;
            }
            let eff = if cand.is_finite() { cand } else { f64::INFINITY };
            if !eff.is_finite() || eff > base_val {
                let e = map.entry(tok).or_insert(base_val);
                if !eff.is_finite() || eff > *e {
                    *e = eff;
                }
                if !eff.is_finite() {
                    *max_val = f64::INFINITY;
                } else if eff > *max_val {
                    *max_val = eff;
                }
            }
        };

        // 1. Improved overlay protocol edges `m1 -ov(proto)-> target_u`
        for &(m1, r1_proto) in &ov_proto_in {
            let b1 = base.proto_ub1_of(table, m1);
            if !r1_proto.is_finite() || r1_proto > b1 {
                update_map(&mut delta_proto_ub1, b1, &mut max_proto_ub1, m1, r1_proto);
                let in_m1 = table.in_pairs_of(m1);
                if in_m1.len() > MEGA_IN_OV_DEG_THRESHOLD {
                    mega_proto_ub2.push((m1, r1_proto, table.dense_in_slot_of(m1)));
                    let ub2_m = mul_ub_reassoc_admissible(table.max_in_ub1(m1), r1_proto);
                    if !ub2_m.is_finite() {
                        max_proto_ub2 = f64::INFINITY;
                    } else if ub2_m > max_proto_ub2 {
                        max_proto_ub2 = ub2_m;
                    }
                    let ub3_m = match table.precomputed_ub2.get(&m1) {
                        Some(PrecomputedUb2::Dense { max_ub2, .. })
                        | Some(PrecomputedUb2::Sparse { max_ub2, .. }) => {
                            mul_ub_reassoc_admissible(*max_ub2, r1_proto)
                        }
                        None => mul_ub_reassoc_admissible(
                            mul_ub_reassoc_admissible(table.max_global_edge_ub1(), table.max_in_ub1(m1)),
                            r1_proto,
                        ),
                    };
                    if !ub3_m.is_finite() {
                        max_proto_ub3 = f64::INFINITY;
                    } else if ub3_m > max_proto_ub3 {
                        max_proto_ub3 = ub3_m;
                    }
                } else {
                    for in_x_m1 in in_m1 {
                        let cand2 = mul_ub_reassoc_admissible(in_x_m1.span.ub1_f64, r1_proto);
                        let b2 = base.proto_ub2_of(table, in_x_m1.from);
                        update_map(&mut delta_proto_ub2, b2, &mut max_proto_ub2, in_x_m1.from, cand2);
                    }
                }
                // Cover overlay hop 1 into `m1`: `x -ov-> m1 -ov(proto)-> target_u`
                if let Some(in_g1s) = in_ov_groups_by_token.get(&m1) {
                    for &g1_idx in in_g1s {
                        let g1 = &pair_groups[g1_idx];
                        let cand2 = mul_ub_reassoc_admissible(g1.top_ub_f64, r1_proto);
                        let b2 = base.proto_ub2_of(table, g1.from);
                        update_map(&mut delta_proto_ub2, b2, &mut max_proto_ub2, g1.from, cand2);
                    }
                }
            }
        }

        // 2. Hop-1 overlay into `eff_proto_ub1`: `g.from -ov-> g.to -proto-> target_u`
        for g in pair_groups {
            if g.top_ub_f64 <= 0.0 {
                continue;
            }
            let p1 = delta_proto_ub1
                .get(&g.to)
                .copied()
                .unwrap_or_else(|| base.proto_ub1_of(table, g.to));
            if p1 > 0.0 || !p1.is_finite() {
                let cand2 = mul_ub_reassoc_admissible(g.top_ub_f64, p1);
                let b2 = base.proto_ub2_of(table, g.from);
                update_map(&mut delta_proto_ub2, b2, &mut max_proto_ub2, g.from, cand2);
            }
        }

        // 3. Relax `delta_proto_ub2` 1 step backward into `delta_proto_ub3` / `mega_proto_ub3_from_ub2`
        for (&x, &r2) in &delta_proto_ub2 {
            if r2 <= 0.0 {
                continue;
            }
            let in_x = table.in_pairs_of(x);
            if in_x.len() > MEGA_IN_OV_DEG_THRESHOLD {
                mega_proto_ub3_from_ub2.push((x, r2, table.dense_in_slot_of(x)));
                let ub3_m = mul_ub_reassoc_admissible(table.max_in_ub1(x), r2);
                if !ub3_m.is_finite() {
                    max_proto_ub3 = f64::INFINITY;
                } else if ub3_m > max_proto_ub3 {
                    max_proto_ub3 = ub3_m;
                }
            } else {
                for in_y_x in in_x {
                    let cand3 = mul_ub_reassoc_admissible(in_y_x.span.ub1_f64, r2);
                    let b3 = base.proto_ub3_of(table, in_y_x.from);
                    update_map(&mut delta_proto_ub3, b3, &mut max_proto_ub3, in_y_x.from, cand3);
                }
            }
        }

        // Helper for raw `eff_proto_ub2(tok)` before `ClosureQueryCtx` is constructed
        let raw_eff_proto_ub2 = |tok: u32| -> f64 {
            let mut best = delta_proto_ub2
                .get(&tok)
                .copied()
                .unwrap_or_else(|| base.proto_ub2_of(table, tok));
            if !best.is_finite() {
                return f64::INFINITY;
            }
            for &(m1, r1_proto, m1_in_slot) in &mega_proto_ub2 {
                let r_in = if m1_in_slot != u8::MAX {
                    table.dense_in_ub1_by_slot(m1_in_slot, tok)
                } else {
                    table.pair_ub1(tok, m1)
                };
                if r_in > 0.0 || !r_in.is_finite() {
                    let cand = mul_ub_reassoc_admissible(r_in, r1_proto);
                    if !cand.is_finite() {
                        return f64::INFINITY;
                    }
                    if cand > best {
                        best = cand;
                    }
                }
            }
            best
        };

        // 4. Hop-1 overlay into `eff_proto_ub2`: `g.from -ov-> g.to -any-> m1 -proto-> target_u`
        for g in pair_groups {
            if g.top_ub_f64 <= 0.0 {
                continue;
            }
            let p2 = raw_eff_proto_ub2(g.to);
            if p2 > 0.0 || !p2.is_finite() {
                let cand3 = mul_ub_reassoc_admissible(g.top_ub_f64, p2);
                let b3 = base.proto_ub3_of(table, g.from);
                update_map(&mut delta_proto_ub3, b3, &mut max_proto_ub3, g.from, cand3);
            }
        }

        // 5. Compute exact admissible `proto_ub4_at_target` (`target_u -> x -> y -> m1 -proto-> target_u`)
        let mut proto_ub4_at_target = base.base_proto_ub4_at_target;
        let frame_ub1_raw = |a: u32, b: u32| -> f64 {
            let base_r = table.pair_ub1(a, b);
            if let Some(&g_idx) = group_by_pair.get(&pair_key(a, b)) {
                let ov = pair_groups[g_idx].top_ub_f64;
                if !base_r.is_finite() || !ov.is_finite() {
                    f64::INFINITY
                } else {
                    base_r.max(ov)
                }
            } else {
                base_r
            }
        };
        for (&x, &r3) in &delta_proto_ub3 {
            let r1 = frame_ub1_raw(target_u, x);
            if r1 > 0.0 || !r1.is_finite() {
                let cand4 = mul_ub_reassoc_admissible(r1, r3);
                if !cand4.is_finite() {
                    proto_ub4_at_target = f64::INFINITY;
                } else if cand4 > proto_ub4_at_target {
                    proto_ub4_at_target = cand4;
                }
            }
        }
        for &(x_hub, r2_hub, _) in &mega_proto_ub3_from_ub2 {
            let u2_tx = table
                .base_ub2_avoiding_precomputed(target_u, x_hub, u32::MAX)
                .unwrap_or_else(|| {
                    mul_ub_reassoc_admissible(table.max_any_out_ub1(target_u), table.max_in_ub1(x_hub))
                });
            let cand4 = mul_ub_reassoc_admissible(u2_tx, r2_hub);
            if !cand4.is_finite() {
                proto_ub4_at_target = f64::INFINITY;
            } else if cand4 > proto_ub4_at_target {
                proto_ub4_at_target = cand4;
            }
        }
        if !mega_proto_ub2.is_empty() {
            let mut max_out_t = table.max_any_out_ub1(target_u);
            for g in pair_groups {
                if g.from == target_u {
                    if !g.top_ub_f64.is_finite() {
                        max_out_t = f64::INFINITY;
                    } else if g.top_ub_f64 > max_out_t {
                        max_out_t = g.top_ub_f64;
                    }
                }
            }
            let cand4 = mul_ub_reassoc_admissible(max_out_t, max_proto_ub3);
            if !cand4.is_finite() {
                proto_ub4_at_target = f64::INFINITY;
            } else if cand4 > proto_ub4_at_target {
                proto_ub4_at_target = cand4;
            }
        }
        for g in pair_groups {
            if g.from != target_u || g.top_ub_f64 <= 0.0 {
                continue;
            }
            let mut p3 = delta_proto_ub3
                .get(&g.to)
                .copied()
                .unwrap_or_else(|| base.proto_ub3_of(table, g.to));
            if p3.is_finite() {
                for &(x_hub, r2_hub, x_slot) in &mega_proto_ub3_from_ub2 {
                    let r_in = if x_slot != u8::MAX {
                        table.dense_in_ub1_by_slot(x_slot, g.to)
                    } else {
                        table.pair_ub1(g.to, x_hub)
                    };
                    if r_in > 0.0 || !r_in.is_finite() {
                        let c = mul_ub_reassoc_admissible(r_in, r2_hub);
                        if !c.is_finite() {
                            p3 = f64::INFINITY;
                            break;
                        } else if c > p3 {
                            p3 = c;
                        }
                    }
                }
            }
            if p3 > 0.0 || !p3.is_finite() {
                let cand4 = mul_ub_reassoc_admissible(g.top_ub_f64, p3);
                if !cand4.is_finite() {
                    proto_ub4_at_target = f64::INFINITY;
                } else if cand4 > proto_ub4_at_target {
                    proto_ub4_at_target = cand4;
                }
            }
        }

        Self {
            has_proto_close: true,
            delta_proto_ub1,
            delta_proto_ub2,
            mega_proto_ub2,
            delta_proto_ub3,
            mega_proto_ub3_from_ub2,
            max_proto_ub1,
            max_proto_ub2,
            max_proto_ub3,
            proto_ub4_at_target,
        }
    }
}

/// Adaptive per-frame dense-hub successor row (`C12.3C-1` `P2-6HopSafe`):
/// - Clean hubs store `UseBaseDirect` (zero copy, zero sort, zero allocation, borrowing block-level
///   `BaseDeepTargetBounds::base_successors` directly!);
/// - Dirty hubs run `floor_break`-pruned merge on hits `1..3`, then promote to `OnceLock` at hit `4`
///   so hot 6-hop hubs incur ONE atomic load and ZERO inner-loop branches!
enum AdaptiveRowCache {
    UseBaseDirect,
    Owned(Box<[DeepSuccessor]>),
}

struct AdaptiveDeepRow {
    cached: OnceLock<AdaptiveRowCache>,
    hits: AtomicU32,
}

impl AdaptiveDeepRow {
    #[inline]
    fn new() -> Self {
        Self {
            cached: OnceLock::new(),
            hits: AtomicU32::new(0),
        }
    }
}

/// Optional exact higher-hop reverse bounds (`ub3`, `ub4`) built ONLY when `max_hops >= 5`.
/// Layers a per-frame strictly admissible monotonic overlay delta (`delta_ub3`, `delta_ub4`) over
/// the per-block lazily cached pure-`f64` `BaseDeepTargetBounds` inside `FrozenClosureTable`.
struct DeepTargetBounds {
    base: Arc<BaseDeepTargetBounds>,
    delta_ub3: DeltaBounds,
    delta_ub4: Option<DeltaBounds>,
    max_ub3: f64,
    max_ub4: f64,
    proto: FrameProtoBounds,
    /// Precomputed 1-cycle bitmasks for `dfs_deep_rec` (`C12.3C-1` `P2-6HopSafe`, ZERO inner HashMap lookups!):
    dense_hub_has_out_ov_mask: u32,
    dense_hub_has_in_proto_ov_mask: u32,
    target_row_clean_mask: u8,
    target_row_sparse_mask: u8,
    target_row_full_merge_mask: u8,
    // Share only the graph's dense rows between workers. Sparse rows use
    // stack-depth scratch space. Neither path limits the number of edges.
    // Slots 0..=3 correspond to `rem = 2..=5` (`rem = 3` slot 1 = `!entering_is_proto`);
    // Slot 4 is the rare `rem == 3 && entering_is_proto` row under protocol repeats (Theorem 2).
    successors: Vec<[AdaptiveDeepRow; 5]>,
    charged_delta_bytes: usize,
}

const DEEP_BOUNDS_F64_TL_CAP: usize = 8;
const DEEP_BOUNDS_F64_SHARED_CAP: usize = 32;

thread_local! {
    static DEEP_BOUNDS_F64_POOL: RefCell<Vec<Vec<f64>>> = const { RefCell::new(Vec::new()) };
}

static DEEP_BOUNDS_F64_SHARED_POOL: OnceLock<std::sync::Mutex<Vec<Vec<f64>>>> = OnceLock::new();

#[inline]
fn acquire_deep_bounds_f64_buf(n: usize) -> Vec<f64> {
    let mut buf = DEEP_BOUNDS_F64_POOL
        .with(|cell| cell.borrow_mut().pop())
        .or_else(|| {
            let shared =
                DEEP_BOUNDS_F64_SHARED_POOL.get_or_init(|| std::sync::Mutex::new(Vec::new()));
            shared.lock().ok().and_then(|mut g| g.pop())
        })
        .unwrap_or_else(|| Vec::with_capacity(n));
    buf.clear();
    buf.resize(n, 0.0_f64);
    buf
}

#[inline]
fn release_deep_bounds_f64_buf(mut buf: Vec<f64>) {
    if buf.capacity() == 0 {
        return;
    }
    buf.clear();
    let spilled = DEEP_BOUNDS_F64_POOL.with(|cell| {
        let mut pool = cell.borrow_mut();
        if pool.len() < DEEP_BOUNDS_F64_TL_CAP {
            pool.push(buf);
            None
        } else {
            Some(buf)
        }
    });
    if let Some(buf) = spilled {
        let shared = DEEP_BOUNDS_F64_SHARED_POOL.get_or_init(|| std::sync::Mutex::new(Vec::new()));
        if let Ok(mut g) = shared.lock() {
            if g.len() < DEEP_BOUNDS_F64_SHARED_CAP {
                g.push(buf);
            }
        }
    }
}

impl DeepTargetBounds {
    #[inline]
    fn eff_ub3(&self, table: &FrozenClosureTable, tok: u32) -> f64 {
        self.delta_ub3.get(table, &self.base.base_ub3, tok)
    }

    #[inline]
    fn eff_ub4(&self, table: &FrozenClosureTable, tok: u32) -> f64 {
        let (Some(d4), Some(b4)) = (self.delta_ub4.as_ref(), self.base.base_ub4.as_ref()) else {
            return 0.0;
        };
        d4.get(table, b4, tok)
    }

    #[inline]
    fn has_ub4(&self) -> bool {
        self.delta_ub4.is_some() && self.base.base_ub4.is_some()
    }

    #[inline]
    fn eff_proto_ub1(&self, table: &FrozenClosureTable, tok: u32) -> f64 {
        if !self.proto.has_proto_close {
            return 0.0;
        }
        if !self.proto.delta_proto_ub1.is_empty() {
            if let Some(&v) = self.proto.delta_proto_ub1.get(&tok) {
                return v;
            }
        }
        self.base.proto_ub1_of(table, tok)
    }

    #[inline]
    fn eff_proto_ub2(&self, table: &FrozenClosureTable, tok: u32) -> f64 {
        if !self.proto.has_proto_close {
            return 0.0;
        }
        let mut best = if !self.proto.delta_proto_ub2.is_empty() {
            self.proto
                .delta_proto_ub2
                .get(&tok)
                .copied()
                .unwrap_or_else(|| self.base.proto_ub2_of(table, tok))
        } else {
            self.base.proto_ub2_of(table, tok)
        };
        if !best.is_finite() {
            return f64::INFINITY;
        }
        for &(m1, r1_proto, m1_in_slot) in &self.proto.mega_proto_ub2 {
            let r_in = if m1_in_slot != u8::MAX {
                table.dense_in_ub1_by_slot(m1_in_slot, tok)
            } else {
                table.pair_ub1(tok, m1)
            };
            if r_in > 0.0 || !r_in.is_finite() {
                let cand = mul_ub_reassoc_admissible(r_in, r1_proto);
                if !cand.is_finite() {
                    return f64::INFINITY;
                }
                if cand > best {
                    best = cand;
                }
            }
        }
        best
    }

    #[inline]
    fn eff_proto_ub3(&self, table: &FrozenClosureTable, tok: u32) -> f64 {
        if !self.proto.has_proto_close {
            return 0.0;
        }
        let mut best = if !self.proto.delta_proto_ub3.is_empty() {
            self.proto
                .delta_proto_ub3
                .get(&tok)
                .copied()
                .unwrap_or_else(|| self.base.proto_ub3_of(table, tok))
        } else {
            self.base.proto_ub3_of(table, tok)
        };
        if !best.is_finite() {
            return f64::INFINITY;
        }
        for &(x_hub, r2_hub, x_slot) in &self.proto.mega_proto_ub3_from_ub2 {
            let r_in = if x_slot != u8::MAX {
                table.dense_in_ub1_by_slot(x_slot, tok)
            } else {
                table.pair_ub1(tok, x_hub)
            };
            if r_in > 0.0 || !r_in.is_finite() {
                let cand = mul_ub_reassoc_admissible(r_in, r2_hub);
                if !cand.is_finite() {
                    return f64::INFINITY;
                }
                if cand > best {
                    best = cand;
                }
            }
        }
        for &(m1, r1_proto, _) in &self.proto.mega_proto_ub2 {
            let u2 = table
                .base_ub2_avoiding_precomputed(tok, m1, u32::MAX)
                .unwrap_or_else(|| {
                    mul_ub_reassoc_admissible(table.max_any_out_ub1(tok), table.max_in_ub1(m1))
                });
            if u2 > 0.0 || !u2.is_finite() {
                let cand = mul_ub_reassoc_admissible(u2, r1_proto);
                if !cand.is_finite() {
                    return f64::INFINITY;
                }
                if cand > best {
                    best = cand;
                }
            }
        }
        best
    }

    #[inline]
    fn eff_proto_ub_for_rem(
        &self,
        ctx: &ClosureQueryCtx,
        tok: u32,
        target_u: u32,
        rem: usize,
    ) -> f64 {
        if !self.proto.has_proto_close {
            return 0.0;
        }
        match rem {
            1 => self.eff_proto_ub1(&ctx.table, tok),
            2 => self.eff_proto_ub2(&ctx.table, tok),
            3 => self.eff_proto_ub3(&ctx.table, tok),
            4 => {
                if tok == target_u {
                    self.proto.proto_ub4_at_target
                } else {
                    mul_ub_reassoc_admissible(
                        ctx.frame_max_any_out_ub1(tok),
                        self.proto.max_proto_ub3,
                    )
                }
            }
            _ => f64::INFINITY,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn build(
        table: &FrozenClosureTable,
        target_u: u32,
        ub2: &FrameUb2,
        pair_groups: &[OverlayPairGroup],
        group_by_pair: &FxHashMap<u64, usize>,
        in_ov_groups_by_token: &FxHashMap<u32, Vec<usize>>,
        need_ub4: bool,
        cancel_flag: Option<&AtomicBool>,
        deadline_at_ms: f64,
        deadline_hit_flag: &AtomicBool,
        clock: Option<&dyn RuntimeClock>,
        mem_used: &AtomicUsize,
        mem_limit: usize,
        memory_limit_hit_flag: &AtomicBool,
    ) -> Option<Self> {
        Self::build_with_pre_resolved_bases(
            table,
            target_u,
            ub2,
            pair_groups,
            group_by_pair,
            in_ov_groups_by_token,
            need_ub4,
            cancel_flag,
            deadline_at_ms,
            None,
            deadline_hit_flag,
            clock,
            mem_used,
            mem_limit,
            memory_limit_hit_flag,
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn build_with_pre_resolved_bases(
        table: &FrozenClosureTable,
        target_u: u32,
        ub2: &FrameUb2,
        pair_groups: &[OverlayPairGroup],
        group_by_pair: &FxHashMap<u64, usize>,
        in_ov_groups_by_token: &FxHashMap<u32, Vec<usize>>,
        need_ub4: bool,
        cancel_flag: Option<&AtomicBool>,
        deadline_at_ms: f64,
        deadline_instant: Option<Instant>,
        deadline_hit_flag: &AtomicBool,
        clock: Option<&dyn RuntimeClock>,
        mem_used: &AtomicUsize,
        mem_limit: usize,
        memory_limit_hit_flag: &AtomicBool,
        pre_resolved_base: Option<Arc<BaseDeepTargetBounds>>,
        pre_resolved_mega_bases: Option<&FxHashMap<u32, Arc<BaseDeepTargetBounds>>>,
    ) -> Option<Self> {
        let check_abort_now = || -> bool {
            if cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                || deadline_hit_flag.load(AtomicOrdering::Relaxed)
                || memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
            {
                return true;
            }
            let expired = if let Some(d) = deadline_instant {
                Instant::now() >= d
            } else {
                deadline_expired_with_clock(deadline_at_ms, clock)
            };
            if expired {
                deadline_hit_flag.store(true, AtomicOrdering::Relaxed);
                return true;
            }
            false
        };
        let check_abort = |ticks: &mut u32| -> bool {
            *ticks = ticks.wrapping_add(1);
            if (*ticks & 127) != 0 {
                return false;
            }
            check_abort_now()
        };
        let mut ticks = 0u32;
        if check_abort(&mut ticks) {
            return None;
        }

        // Charge compact working-set bytes upfront (respects tight `memory_limit_bytes` budgets).
        let live_n = table.live_tok_count;
        let working_bytes = live_n
            .saturating_mul(if need_ub4 { 16 } else { 8 })
            .max(64);
        if !try_charge_mem(
            mem_used,
            mem_limit,
            memory_limit_hit_flag,
            deadline_hit_flag,
            working_bytes,
        ) {
            return None;
        }

        let Some(base) = pre_resolved_base.or_else(|| {
            table.get_or_build_base_deep_bounds(
                target_u,
                need_ub4,
                cancel_flag,
                deadline_at_ms,
                deadline_hit_flag,
                clock,
                memory_limit_hit_flag,
            )
        }) else {
            release_mem(mem_used, working_bytes);
            return None;
        };

        // Zero-overlay fast path (BlockScan & base-only frames): `BaseDeepTargetBounds` is ALREADY exact!
        if pair_groups.is_empty() && ub2.ov_patch.is_empty() {
            let proto = FrameProtoBounds::from_base(&base);
            let ub2_pre = matches!(
                ub2.base,
                BaseUb2Ref::Dense { .. } | BaseUb2Ref::BorrowedSparse(_)
            );
            let mut clean_mask = (1u8 << 0) | (1u8 << 2);
            if need_ub4 {
                clean_mask |= 1u8 << 3;
            }
            if ub2_pre && ub2.mega_in_ov.is_empty() {
                clean_mask |= (1u8 << 1) | (1u8 << 4);
            }
            let successors = (0..table.dense_out_hub_count)
                .map(|_| std::array::from_fn(|_| AdaptiveDeepRow::new()))
                .collect();
            return Some(Self {
                max_ub3: base.max_base_ub3,
                max_ub4: if need_ub4 { base.max_base_ub4 } else { 0.0 },
                base,
                delta_ub3: DeltaBounds::empty(),
                delta_ub4: need_ub4.then(DeltaBounds::empty),
                proto,
                dense_hub_has_out_ov_mask: 0,
                dense_hub_has_in_proto_ov_mask: 0,
                target_row_clean_mask: clean_mask,
                target_row_sparse_mask: clean_mask,
                target_row_full_merge_mask: clean_mask,
                successors,
                charged_delta_bytes: working_bytes,
            });
        }

        let mut max_ub3 = base.max_base_ub3;
        let mut ub3_builder = DeltaBuilder::new();
        let mut delta_ub3_for_ub4_step: FxHashMap<u32, f64> = FxHashMap::default();
        let mut mega_ub4_from_ub3_base: Vec<(u32, f64)> = Vec::new();
        let mut mega_ub4_from_ub2_base: Vec<(u32, f64)> = Vec::new();

        let ub2_is_precomputed = matches!(
            ub2.base,
            BaseUb2Ref::Dense { .. } | BaseUb2Ref::BorrowedSparse(_)
        );

        let record_for_ub4_step = |step_map: &mut FxHashMap<u32, f64>, tok: u32, cand: f64| {
            let eff_c = if cand.is_finite() { cand } else { f64::INFINITY };
            let e = step_map.entry(tok).or_insert(0.0);
            if eff_c > *e {
                *e = eff_c;
            }
        };

        // ---------------------------------------------------------------------
        // Delta for `ub3`:
        //   Rule 1: `ub2.ov_patch` (`a -base-> m1 -...-> target_u`)
        //   Rule 2: `ub2.mega_in_ov` (precomputed `base_ub2(x -> m2) * r2` + `in_ov[m2]`)
        //   Rule 3: Hop-1 overlay edges (`g ∈ pair_groups`: `g.top_ub_f64 * ub2.get_any_raw(g.to)`)
        // ---------------------------------------------------------------------

        // Rule 1: `ub2.ov_patch`
        for (&m1, pe) in &ub2.ov_patch {
            if check_abort(&mut ticks) {
                release_mem(mem_used, working_bytes);
                return None;
            }
            let r_tail = pe.best as f64;
            if r_tail <= 0.0 {
                continue;
            }
            let base_m1_ub2 = ub2.get_base_entry(table, m1).best as f64;
            if (ub2_is_precomputed && r_tail <= base_m1_ub2)
                || (!ub2_is_precomputed
                    && r_tail.is_finite()
                    && base_m1_ub2 > 0.0
                    && (!base_m1_ub2.is_finite() || r_tail < base_m1_ub2 * (1.0 - 1e-6)))
            {
                continue;
            }
            let in_m1 = table.in_pairs_of(m1);
            let can_mega_ub4 = need_ub4
                && in_m1.len() > MEGA_IN_OV_DEG_THRESHOLD
                && table.precomputed_ub2.contains_key(&m1);
            const MEGA_UB4_IN_DEG_BUDGET: usize = 256;
            let mut improved_in_deg = 0usize;
            for in_a_m1 in in_m1 {
                if check_abort(&mut ticks) {
                    release_mem(mem_used, working_bytes);
                    return None;
                }
                let cand = mul_ub_admissible(in_a_m1.span.ub1_f64, r_tail);
                if ub3_builder.update(table, &base.base_ub3, &mut max_ub3, in_a_m1.from, cand)
                    && need_ub4
                {
                    improved_in_deg = improved_in_deg
                        .saturating_add(table.in_pairs_of(in_a_m1.from).len().max(1));
                    if !can_mega_ub4 || improved_in_deg < MEGA_UB4_IN_DEG_BUDGET {
                        record_for_ub4_step(&mut delta_ub3_for_ub4_step, in_a_m1.from, cand);
                    }
                }
            }
            if can_mega_ub4 && improved_in_deg >= MEGA_UB4_IN_DEG_BUDGET {
                mega_ub4_from_ub2_base.push((m1, r_tail));
            }
        }

        // Rule 2: `ub2.mega_in_ov` (relax base 2-hop into `m2` via `table.precomputed_ub2[m2]`;
        // overlay incoming chains `a -ov-> m2 -ov-> target_u` are already 100% covered in
        // `ub2.ov_patch` by `FrameUb2::build` Case 1/2 and relaxed by Rule 1 above).
        for &(m2, r2, _, _) in &ub2.mega_in_ov {
            if check_abort(&mut ticks) {
                release_mem(mem_used, working_bytes);
                return None;
            }
            if r2 <= 0.0 {
                continue;
            }
            let base_r2 = table.pair_ub1_exact(m2, target_u);
            if r2 > base_r2 {
                if let Some(pre_m2) = table.precomputed_ub2.get(&m2) {
                    const MEGA_UB4_IN_DEG_BUDGET: usize = 256;
                    let mut improved_in_deg = 0usize;
                    match pre_m2 {
                        PrecomputedUb2::Dense {
                            best_by_tok_lid, ..
                        } => {
                            if check_abort_now() {
                                release_mem(mem_used, working_bytes);
                                return None;
                            }
                            improved_in_deg = ub3_builder.relax_f32_sparse_first(
                                table,
                                &base.base_ub3,
                                &mut max_ub3,
                                best_by_tok_lid,
                                r2,
                                need_ub4.then_some(&mut delta_ub3_for_ub4_step),
                                MEGA_UB4_IN_DEG_BUDGET,
                            );
                        }
                        PrecomputedUb2::Sparse { entries, .. } => {
                            for (&x, ent) in entries.iter() {
                                let b2 = ent.best as f64;
                                if b2 <= 0.0 {
                                    continue;
                                }
                                if check_abort(&mut ticks) {
                                    release_mem(mem_used, working_bytes);
                                    return None;
                                }
                                let cand = mul_ub_reassoc_admissible(b2, r2);
                                if ub3_builder.update(table, &base.base_ub3, &mut max_ub3, x, cand)
                                    && need_ub4
                                {
                                    improved_in_deg = improved_in_deg
                                        .saturating_add(table.in_pairs_of(x).len().max(1));
                                    if improved_in_deg < MEGA_UB4_IN_DEG_BUDGET {
                                        record_for_ub4_step(&mut delta_ub3_for_ub4_step, x, cand);
                                    }
                                }
                            }
                        }
                    }
                    if need_ub4 && improved_in_deg >= MEGA_UB4_IN_DEG_BUDGET {
                        mega_ub4_from_ub3_base.push((m2, r2));
                    }
                } else {
                    // Fallback when a mega-hub `m2` is not in `table.precomputed_ub2`:
                    // exact 2-step backward relaxation `in_pairs(m2)` + `in_pairs(m1)`.
                    for in_m1_m2 in table.in_pairs_of(m2) {
                        if check_abort(&mut ticks) {
                            release_mem(mem_used, working_bytes);
                            return None;
                        }
                        let r_m1 = mul_ub_admissible(in_m1_m2.span.ub1_f64, r2);
                        if r_m1 <= 0.0 {
                            continue;
                        }
                        for in_x_m1 in table.in_pairs_of(in_m1_m2.from) {
                            if check_abort(&mut ticks) {
                                release_mem(mem_used, working_bytes);
                                return None;
                            }
                            let cand = mul_ub_admissible(in_x_m1.span.ub1_f64, r_m1);
                            if ub3_builder.update(
                                table,
                                &base.base_ub3,
                                &mut max_ub3,
                                in_x_m1.from,
                                cand,
                            ) && need_ub4
                            {
                                record_for_ub4_step(&mut delta_ub3_for_ub4_step, in_x_m1.from, cand);
                            }
                        }
                    }
                }
            }
        }

        // Rule 3: Overlay edge at hop 1 of `ub3` (`g.from -ov-> g.to -> ... -> target_u`).
        // Iterates all active `pair_groups` (~30–170 on mainnet) to cover EVERY overlay pair
        // including rare overlay-only tokens (`live_tok_id == u32::MAX`) and unvalued `+Inf` edges.
        for g in pair_groups {
            if check_abort(&mut ticks) {
                release_mem(mem_used, working_bytes);
                return None;
            }
            if g.top_ub_f64 <= 0.0 {
                continue;
            }
            let tail2 = ub2.get_any_raw(table, pair_groups, group_by_pair, g.to);
            if tail2 <= 0.0 {
                continue;
            }
            let cand = mul_ub_admissible(g.top_ub_f64, tail2);
            if ub3_builder.update(table, &base.base_ub3, &mut max_ub3, g.from, cand) && need_ub4 {
                record_for_ub4_step(&mut delta_ub3_for_ub4_step, g.from, cand);
            }
        }

        let delta_ub3 = ub3_builder.finish();

        // ---------------------------------------------------------------------
        // Delta for `ub4` (ONLY when `need_ub4 == true`):
        //   Rule 1: `mega_ub4_from_ub3_base` (`base_ub3(x -> m2) * r2`)
        //   Rule 2: `mega_ub4_from_ub2_base` (`base_ub2(x -> m1) * r_m1`)
        //   Rule 3: `delta_ub3_for_ub4_step` (`a -base-> m` 1-step relaxation)
        //   Rule 4: Hop-1 overlay edges (`g ∈ pair_groups`: `g.top_ub_f64 * eff_ub3(g.to)`)
        // ---------------------------------------------------------------------
        let (delta_ub4, max_ub4) = if need_ub4 {
            let base_ub4_slice = base.base_ub4.as_deref().unwrap_or(&[]);
            let mut max_u4 = base.max_base_ub4;
            let mut ub4_builder = DeltaBuilder::new();

            // Rule 1: `a -base-> x -base-> m1 -base-> m2 -ov-> target_u` = `base_ub3(a -> m2) * r2`
            // Uses sparse-first check so `56 KB` Dense promotion only occurs when >= 512 tokens improve.
            for &(m2, r2) in &mega_ub4_from_ub3_base {
                if check_abort_now() {
                    release_mem(mem_used, working_bytes);
                    return None;
                }
                let Some(base_m2) = pre_resolved_mega_bases
                    .and_then(|map| map.get(&m2).cloned())
                    .or_else(|| {
                        table.get_or_build_base_deep_bounds(
                            m2,
                            false,
                            cancel_flag,
                            deadline_at_ms,
                            deadline_hit_flag,
                            clock,
                            memory_limit_hit_flag,
                        )
                    })
                else {
                    release_mem(mem_used, working_bytes);
                    return None;
                };
                ub4_builder.relax_f64_sparse_first(
                    table,
                    base_ub4_slice,
                    &mut max_u4,
                    &base_m2.base_ub3,
                    r2,
                );
            }

            // Rule 2: `b -base-> a -base-> m1 -...-> target_u` = `base_ub2(b -> m1) * r_m1`
            for &(m1, r_m1) in &mega_ub4_from_ub2_base {
                if let Some(pre_m1) = table.precomputed_ub2.get(&m1) {
                    match pre_m1 {
                        PrecomputedUb2::Dense {
                            best_by_tok_lid, ..
                        } => {
                            if check_abort_now() {
                                release_mem(mem_used, working_bytes);
                                return None;
                            }
                            let _ = ub4_builder.relax_f32_sparse_first(
                                table,
                                base_ub4_slice,
                                &mut max_u4,
                                best_by_tok_lid,
                                r_m1,
                                None,
                                0,
                            );
                        }
                        PrecomputedUb2::Sparse { entries, .. } => {
                            for (&b, ent) in entries.iter() {
                                let b2 = ent.best as f64;
                                if b2 <= 0.0 {
                                    continue;
                                }
                                if check_abort(&mut ticks) {
                                    release_mem(mem_used, working_bytes);
                                    return None;
                                }
                                let cand = mul_ub_reassoc_admissible(b2, r_m1);
                                ub4_builder.update(table, base_ub4_slice, &mut max_u4, b, cand);
                            }
                        }
                    }
                }
            }

            // Rule 3: 1-step backward base relaxation from non-mega `delta_ub3` keys
            for (&m, &r_tail) in &delta_ub3_for_ub4_step {
                if r_tail <= 0.0 {
                    continue;
                }
                if check_abort(&mut ticks) {
                    release_mem(mem_used, working_bytes);
                    return None;
                }
                for in_a_m in table.in_pairs_of(m) {
                    if check_abort(&mut ticks) {
                        release_mem(mem_used, working_bytes);
                        return None;
                    }
                    let cand = mul_ub_admissible(in_a_m.span.ub1_f64, r_tail);
                    ub4_builder.update(table, base_ub4_slice, &mut max_u4, in_a_m.from, cand);
                }
            }

            // Rule 4: Overlay edge at hop 1 of `ub4` (`g.from -ov-> g.to -> ... -> target_u`)
            for g in pair_groups {
                if check_abort(&mut ticks) {
                    release_mem(mem_used, working_bytes);
                    return None;
                }
                if g.top_ub_f64 <= 0.0 {
                    continue;
                }
                let tail3 = delta_ub3.get(table, &base.base_ub3, g.to);
                if tail3 <= 0.0 {
                    continue;
                }
                let cand = mul_ub_admissible(g.top_ub_f64, tail3);
                ub4_builder.update(table, base_ub4_slice, &mut max_u4, g.from, cand);
            }

            (Some(ub4_builder.finish()), max_u4)
        } else {
            (None, 0.0)
        };

        let proto = FrameProtoBounds::build(
            table,
            &base,
            target_u,
            pair_groups,
            group_by_pair,
            in_ov_groups_by_token,
        );
        let mut dense_hub_has_out_ov_mask = 0u32;
        let mut dense_hub_has_in_proto_ov_mask = 0u32;
        for g in pair_groups {
            let os = table.dense_out_slot_of(g.from);
            if os != u8::MAX && (os as usize) < 32 {
                dense_hub_has_out_ov_mask |= 1u32 << os;
            }
            if g.any_proto {
                let ts = table.dense_out_slot_of(g.to);
                if ts != u8::MAX && (ts as usize) < 32 {
                    dense_hub_has_in_proto_ov_mask |= 1u32 << ts;
                }
            }
        }
        let target_has_in_ov = in_ov_groups_by_token
            .get(&target_u)
            .is_some_and(|v| !v.is_empty());
        let mut target_row_clean_mask = 0u8;
        let mut target_row_sparse_mask = 1u8 << 0;
        let mut target_row_full_merge_mask = 1u8 << 0;
        if !target_has_in_ov {
            target_row_clean_mask |= 1u8 << 0;
        }
        if ub2_is_precomputed {
            if ub2.ov_patch.is_empty() && ub2.mega_in_ov.is_empty() {
                target_row_clean_mask |= (1u8 << 1) | (1u8 << 4);
            }
            if ub2.ov_patch.len() <= 64 {
                target_row_sparse_mask |= (1u8 << 1) | (1u8 << 4);
                if ub2.mega_in_ov.is_empty() {
                    target_row_full_merge_mask |= (1u8 << 1) | (1u8 << 4);
                }
            }
        }
        if delta_ub3.is_empty() {
            target_row_clean_mask |= 1u8 << 2;
        }
        if delta_ub3.sparse_map().is_some_and(|m| m.len() <= 64) {
            target_row_sparse_mask |= 1u8 << 2;
            target_row_full_merge_mask |= 1u8 << 2;
        }
        if let Some(d4) = delta_ub4.as_ref() {
            if d4.is_empty() {
                target_row_clean_mask |= 1u8 << 3;
            }
            if d4.sparse_map().is_some_and(|m| m.len() <= 64) {
                target_row_sparse_mask |= 1u8 << 3;
                target_row_full_merge_mask |= 1u8 << 3;
            }
        }
        let successors = (0..table.dense_out_hub_count)
            .map(|_| std::array::from_fn(|_| AdaptiveDeepRow::new()))
            .collect();
        Some(Self {
            base,
            delta_ub3,
            delta_ub4,
            max_ub3,
            max_ub4,
            proto,
            dense_hub_has_out_ov_mask,
            dense_hub_has_in_proto_ov_mask,
            target_row_clean_mask,
            target_row_sparse_mask,
            target_row_full_merge_mask,
            successors,
            charged_delta_bytes: working_bytes,
        })
    }

    fn charged_bytes(&self) -> usize {
        let mut bytes = self.charged_delta_bytes;
        for rows in &self.successors {
            for cell in rows {
                if let Some(AdaptiveRowCache::Owned(boxed)) = cell.cached.get() {
                    bytes = bytes.saturating_add(
                        boxed
                            .len()
                            .saturating_mul(std::mem::size_of::<DeepSuccessor>()),
                    );
                }
            }
        }
        bytes
    }

    /// Test-only uncached brute-force reference `ub3`/`ub4` builder over `0..tokens_len`
    /// used for exact differential admissibility verification (`eff_ub3 >= ref_ub3`, `eff_ub4 >= ref_ub4`).
    #[cfg(test)]
    fn build_uncached_reference(
        table: &FrozenClosureTable,
        ub2: &FrameUb2,
        pair_groups: &[OverlayPairGroup],
        in_ov_groups_by_token: &FxHashMap<u32, Vec<usize>>,
        need_ub4: bool,
    ) -> (Vec<f64>, Option<Vec<f64>>) {
        let n = table.tokens_len;
        let mut ub2_map: FxHashMap<u32, f64> = FxHashMap::default();
        let mut insert_ub2 = |tok: u32, val: f64| {
            if val <= 0.0 {
                return;
            }
            let entry = ub2_map.entry(tok).or_insert(0.0);
            if !val.is_finite() {
                *entry = f64::INFINITY;
            } else if val > *entry {
                *entry = val;
            }
        };
        match &ub2.base {
            BaseUb2Ref::Dense { entries, .. } => {
                for t in 0..n {
                    let lid = table.live_out_id[t];
                    if lid != u32::MAX {
                        let v = entries[lid as usize].best as f64;
                        if v > 0.0 {
                            insert_ub2(t as u32, v);
                        }
                    }
                }
            }
            BaseUb2Ref::BorrowedSparse(entries) => {
                for (&tok, e) in entries.iter() {
                    insert_ub2(tok, e.best as f64);
                }
            }
            BaseUb2Ref::OwnedSparse(entries) => {
                for (&tok, e) in entries.iter() {
                    insert_ub2(tok, e.best as f64);
                }
            }
        }
        for (&tok, e) in &ub2.ov_patch {
            insert_ub2(tok, e.best as f64);
        }
        for &(m2, r2, _, m2_has_ov_in) in &ub2.mega_in_ov {
            if r2 <= 0.0 {
                continue;
            }
            for in_a_m2 in table.in_pairs_of(m2) {
                insert_ub2(in_a_m2.from, mul_ub_admissible(in_a_m2.span.ub1_f64, r2));
            }
            if m2_has_ov_in {
                if let Some(in_gs) = in_ov_groups_by_token.get(&m2) {
                    for &g_idx in in_gs {
                        let g = &pair_groups[g_idx];
                        insert_ub2(g.from, mul_ub_admissible(g.top_ub_f64, r2));
                    }
                }
            }
        }

        let mut ub3 = vec![0.0_f64; n];
        for (&m, &r_tail) in &ub2_map {
            if r_tail <= 0.0 {
                continue;
            }
            for in_a_m in table.in_pairs_of(m) {
                let prod = mul_ub_admissible(in_a_m.span.ub1_f64, r_tail);
                let a = in_a_m.from as usize;
                if prod > ub3[a] {
                    ub3[a] = prod;
                }
            }
            if let Some(in_gs) = in_ov_groups_by_token.get(&m) {
                for &g_idx in in_gs {
                    let g = &pair_groups[g_idx];
                    let prod = mul_ub_admissible(g.top_ub_f64, r_tail);
                    let a = g.from as usize;
                    if a < n && prod > ub3[a] {
                        ub3[a] = prod;
                    }
                }
            }
        }

        let ub4 = if need_ub4 {
            let mut out4 = vec![0.0_f64; n];
            for (m_usize, &r_tail) in ub3.iter().enumerate() {
                if r_tail <= 0.0 {
                    continue;
                }
                let m = m_usize as u32;
                for in_a_m in table.in_pairs_of(m) {
                    let prod = mul_ub_admissible(in_a_m.span.ub1_f64, r_tail);
                    let a = in_a_m.from as usize;
                    if prod > out4[a] {
                        out4[a] = prod;
                    }
                }
                if let Some(in_gs) = in_ov_groups_by_token.get(&m) {
                    for &g_idx in in_gs {
                        let g = &pair_groups[g_idx];
                        let prod = mul_ub_admissible(g.top_ub_f64, r_tail);
                        let a = g.from as usize;
                        if a < n && prod > out4[a] {
                            out4[a] = prod;
                        }
                    }
                }
            }
            Some(out4)
        } else {
            None
        };
        (ub3, ub4)
    }
}

/// Shared atomic coordination flags & floors across flat worker chunks of a single query.
struct SharedQueryAtomics {
    bucket_caps: [AtomicUsize; HOP_BUCKET_COUNT],
    shared_floors: [AtomicU64; HOP_BUCKET_COUNT],
    mem_used: AtomicUsize,
    deadline_hit_flag: AtomicBool,
    memory_limit_hit_flag: AtomicBool,
    cancel_flag: Arc<AtomicBool>,
}

impl SharedQueryAtomics {
    fn new(init_bcap: usize, cancel_flag: Arc<AtomicBool>) -> Arc<Self> {
        Arc::new(Self {
            bucket_caps: std::array::from_fn(|_| AtomicUsize::new(init_bcap)),
            shared_floors: std::array::from_fn(|_| AtomicU64::new(0.0_f64.to_bits())),
            mem_used: AtomicUsize::new(0),
            deadline_hit_flag: AtomicBool::new(false),
            memory_limit_hit_flag: AtomicBool::new(false),
            cancel_flag,
        })
    }
}

/// Reusable bitset with O(|dirty|) dirty-word reset on `Drop` (`C12.3C-1` `P4`), eliminating
/// `~42 KB` per-frame zero-fill allocations for `masked_base_bits`, `out_ov_bits`, `in_ov_bits`.
struct PooledBitset {
    words: Vec<u64>,
    dirty_words: Vec<u32>,
}

const POOLED_BITSET_TL_CAP: usize = 8;
const POOLED_BITSET_SHARED_CAP: usize = 32;

thread_local! {
    static BITSET_TL_POOL: RefCell<Vec<(Vec<u64>, Vec<u32>)>> = const { RefCell::new(Vec::new()) };
}

static BITSET_SHARED_POOL: OnceLock<Mutex<Vec<(Vec<u64>, Vec<u32>)>>> = OnceLock::new();

impl PooledBitset {
    #[inline]
    fn empty() -> Self {
        Self {
            words: Vec::new(),
            dirty_words: Vec::new(),
        }
    }

    #[inline]
    fn acquire(word_len: usize) -> Self {
        if word_len == 0 {
            return Self::empty();
        }
        let popped = BITSET_TL_POOL
            .with(|cell| {
                let mut pool = cell.borrow_mut();
                if let Some(pos) = pool.iter().position(|(w, _)| w.len() >= word_len) {
                    Some(pool.swap_remove(pos))
                } else {
                    pool.pop()
                }
            })
            .or_else(|| {
                let shared = BITSET_SHARED_POOL.get_or_init(|| Mutex::new(Vec::new()));
                shared.lock().ok().and_then(|mut g| {
                    if let Some(pos) = g.iter().position(|(w, _)| w.len() >= word_len) {
                        Some(g.swap_remove(pos))
                    } else {
                        g.pop()
                    }
                })
            });
        let (mut words, mut dirty_words) = popped.unwrap_or_else(|| (Vec::new(), Vec::new()));
        if words.len() < word_len {
            words.resize(word_len, 0u64);
        }
        dirty_words.clear();
        Self { words, dirty_words }
    }

    #[inline]
    fn set(&mut self, bit_idx: usize) {
        let w = bit_idx >> 6;
        if let Some(slot) = self.words.get_mut(w) {
            let prev = *slot;
            if prev == 0 {
                self.dirty_words.push(w as u32);
            }
            *slot = prev | (1u64 << (bit_idx & 63));
        }
    }

    #[inline]
    fn contains(&self, bit_idx: usize) -> bool {
        let w = bit_idx >> 6;
        let b = 1u64 << (bit_idx & 63);
        self.words.get(w).is_some_and(|&bits| (bits & b) != 0)
    }
}

impl Drop for PooledBitset {
    fn drop(&mut self) {
        if self.words.capacity() == 0 {
            return;
        }
        for &w in &self.dirty_words {
            if let Some(slot) = self.words.get_mut(w as usize) {
                *slot = 0;
            }
        }
        self.dirty_words.clear();
        let words = std::mem::take(&mut self.words);
        let dirty_words = std::mem::take(&mut self.dirty_words);
        let spilled = BITSET_TL_POOL.with(|cell| {
            let mut pool = cell.borrow_mut();
            if pool.len() < POOLED_BITSET_TL_CAP {
                pool.push((words, dirty_words));
                None
            } else {
                Some((words, dirty_words))
            }
        });
        if let Some(pair) = spilled {
            let shared = BITSET_SHARED_POOL.get_or_init(|| Mutex::new(Vec::new()));
            if let Ok(mut g) = shared.lock() {
                if g.len() < POOLED_BITSET_SHARED_CAP {
                    g.push(pair);
                }
            }
        }
    }
}

const MAINNET_WETH_HEX_LOWER: &str = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

#[inline]
fn is_weth_token_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("weth") || name.eq_ignore_ascii_case(MAINNET_WETH_HEX_LOWER)
}

#[inline]
fn resolve_weth_token_id(
    token_names: &[String],
    funding_tokens: &[u32],
    funding_empty: bool,
) -> Option<u32> {
    if !funding_empty {
        for &tid in funding_tokens {
            if token_names
                .get(tid as usize)
                .is_some_and(|name| is_weth_token_name(name))
            {
                return Some(tid);
            }
        }
        None
    } else {
        for (idx, name) in token_names.iter().enumerate() {
            if is_weth_token_name(name) {
                return u32::try_from(idx).ok();
            }
        }
        None
    }
}

/// Selects the single canonical preferred rotation index from `valid_starts` (`len >= 1`)
/// for a directed cycle `raw_edges` (`2 <= k <= 6`) in O(k) stack-only work (ZERO heap
/// allocations, ZERO inner DFS overhead):
/// 1. Prefer a rotation starting at `preferred_start_token` (WETH), avoiding profit-tail swaps;
/// 2. Otherwise prefer the smallest starting `token_id` (`edges[raw_edges[s]].from`);
/// 3. Tie-break identically-starting rotations (e.g. protocol-repeat cycles visiting the same
///    starting token twice) by lexicographically smallest rotated directed edge-slot sequence.
///
/// Purely a function of the physical directed cycle (100% invariant to cyclic shifts of
/// `raw_edges`), ensuring identical physical cycles always collapse to the same canonical
/// rotation across DFS discovery orders and thread counts.
#[inline]
fn select_canonical_preferred_start(
    raw_edges: &[u32],
    edges: &[JointEdge],
    valid_starts: &[usize],
    preferred_start_token: Option<u32>,
) -> usize {
    let Some(&first) = valid_starts.first() else {
        return 0;
    };
    if valid_starts.len() == 1 {
        return first;
    }
    let k = raw_edges.len();
    let mut best = first;
    let mut best_tok = edges[raw_edges[best] as usize].from;
    let mut best_is_pref = preferred_start_token == Some(best_tok);

    for &cand in &valid_starts[1..] {
        let cand_tok = edges[raw_edges[cand] as usize].from;
        let cand_is_pref = preferred_start_token == Some(cand_tok);
        let better = match (cand_is_pref, best_is_pref) {
            (true, false) => true,
            (false, true) => false,
            _ => match cand_tok.cmp(&best_tok) {
                Ordering::Less => true,
                Ordering::Greater => false,
                Ordering::Equal => {
                    let mut lex_less = false;
                    for step in 0..k {
                        let c_edge = raw_edges[(cand + step) % k];
                        let b_edge = raw_edges[(best + step) % k];
                        if c_edge != b_edge {
                            lex_less = c_edge < b_edge;
                            break;
                        }
                    }
                    lex_less
                }
            },
        };
        if better {
            best = cand;
            best_tok = cand_tok;
            best_is_pref = cand_is_pref;
        }
    }
    best
}

/// Owned, `Arc`-shareable (`'static + Send + Sync`) read-only query context across flat
/// `FlatComputePool` worker chunks (`C12.2C`, zero unsafe code!).
struct ClosureQueryCtx {
    session: JointSessionReadSnapshot,
    table: FrozenClosureTable,
    active_overlays: Vec<OverlayEdge>,
    /// `suffix_role_mask[pos]` = bitwise OR of `active_overlays[j].role` for all `j > pos`
    /// that belong to the canonical anchor set (`anchor_role_bit == 0 || (role & anchor_role_bit) != 0`).
    suffix_role_mask: Vec<u8>,
    /// Single-bit anchor role chosen from `effective_required_mask` (sparsest required bit, or 0 if unconstrained).
    anchor_role_bit: u8,
    /// Bitwise OR of `role` across all non-anchor (passive) overlays when `anchor_role_bit != 0`.
    non_anchor_role_mask: u8,
    pair_groups: Vec<OverlayPairGroup>,
    group_by_pair: FxHashMap<u64, usize>,
    out_ov_groups_by_token: FxHashMap<u32, Vec<usize>>,
    in_ov_groups_by_token: FxHashMap<u32, Vec<usize>>,
    /// Per-token max Johnson-reweighted `top_ub_f64` over outgoing / incoming active overlays.
    ov_max_out_ub1: FxHashMap<u32, f64>,
    ov_max_in_ub1: FxHashMap<u32, f64>,
    /// 1-KB L1 pooled bitsets marking tokens with >= 1 active outgoing / incoming overlay (`P4` dirty-word reset!).
    out_ov_bits: PooledBitset,
    in_ov_bits: PooledBitset,
    /// Tokens with >= 1 active outgoing overlay edge that has `is_protocol == true`.
    ov_out_proto_tokens: FxHashSet<u32>,
    /// Base dead-end sink tokens (`table.live_out_id(t) == MAX`) that received an active outgoing overlay.
    out_ov_dead_ends: Vec<u32>,
    /// Flat L1-cache-resident pooled bitset masking every base edge present in `overlay.indices`
    /// (both disabled `has_value == 0` AND active overrides `has_value == 1`, satisfying A13, `P4` dirty-word reset!).
    masked_base_bits: PooledBitset,
    overlay_by_idx: FxHashMap<u32, usize>,
    victim_tokens: FxHashSet<u32>,
    funding_set: FxHashSet<u32>,
    funding_empty: bool,
    /// Preferred starting token (WETH) when deduplicating cyclic rotations of a physical cycle.
    preferred_start_token: Option<u32>,
    /// When `true`, collapse all valid cyclic rotations of the same physical directed cycle to
    /// a single canonical preferred rotation BEFORE inserting into `emitted_keys` /
    /// `best_by_pool_set` / counting against `max_results_cap`.
    dedup_cyclic_rotations: bool,
    max_hops: usize,
    threshold: BigUint,
    spread_reject_f64: f64,
    spread_accept_f64: f64,
    float_break_threshold: f64,
    prefix_pruning_enabled: bool,
    prefix_floor: BigUint,
    prefix_floor_f64: f64,
    allow_repeated_pools: bool,
    allow_repeated_tokens: bool,
    allow_protocol_repeats: bool,
    effective_required_mask: u8,
    max_results_cap: Option<usize>,
    /// Monotonic deadline instant converted from `(deadline_at_ms, clock)` at query start.
    deadline_instant: Option<Instant>,
    mem_limit: usize,
    /// When `true` (BlockScan cold/seeded mode), prefix pruning allows ANY positive 2-hop seed
    /// around the cycle rather than restricting to victim-touched seeds.
    blockscan_any_seed: bool,
    shared: Arc<SharedQueryAtomics>,
    /// Exact frame-specific Top-2-witness `ub2` for every unique canonical root source token `u`.
    ub2_by_target: FxHashMap<u32, Arc<FrameUb2>>,
}

impl ClosureQueryCtx {
    #[inline]
    fn is_aborted_flags(&self) -> bool {
        self.shared.deadline_hit_flag.load(AtomicOrdering::Relaxed)
            || self
                .shared
                .memory_limit_hit_flag
                .load(AtomicOrdering::Relaxed)
            || self.shared.cancel_flag.load(AtomicOrdering::Relaxed)
    }

    #[inline]
    fn check_deadline_now(&self) -> bool {
        if self.is_aborted_flags() {
            return true;
        }
        if self.deadline_instant.is_some_and(|d| Instant::now() >= d) {
            self.shared
                .deadline_hit_flag
                .store(true, AtomicOrdering::Relaxed);
            return true;
        }
        false
    }
    #[inline]
    fn is_base_masked(&self, edge_idx: u32) -> bool {
        self.masked_base_bits.contains(edge_idx as usize)
    }

    #[inline]
    fn is_root_overlay(&self, role: u8) -> bool {
        self.anchor_role_bit == 0 || (role & self.anchor_role_bit) != 0
    }

    #[inline]
    fn root_can_reach_required_roles(&self, e0_pos: usize, e0_role: u8) -> bool {
        ((e0_role | self.non_anchor_role_mask | self.suffix_role_mask[e0_pos])
            & self.effective_required_mask)
            == self.effective_required_mask
    }

    #[inline]
    fn overlay_allowed_after_root(&self, ov_idx: u32, ov_role: u8, root_ov_idx: u32) -> bool {
        if self.anchor_role_bit == 0 || (ov_role & self.anchor_role_bit) != 0 {
            ov_idx > root_ov_idx
        } else {
            true
        }
    }

    #[inline]
    fn token_has_out_proto(&self, tok: u32) -> bool {
        self.table.token_has_base_out_proto(tok)
            || (!self.ov_out_proto_tokens.is_empty() && self.ov_out_proto_tokens.contains(&tok))
    }

    #[inline]
    fn token_has_in_proto(&self, tok: u32) -> bool {
        self.session
            .token_in_protocol_count()
            .get(tok as usize)
            .copied()
            .unwrap_or(0)
            > 0
    }

    /// Returns `true` iff there is at least one base or active overlay edge `from -> to`
    /// with `is_protocol == true`.
    #[inline]
    fn pair_has_proto(&self, from: u32, to: u32) -> bool {
        if self.table.pair_span(from, to).is_some_and(|s| s.has_proto) {
            return true;
        }
        if self.has_out_ov(from) && self.has_in_ov(to) {
            if let Some(&g_idx) = self.group_by_pair.get(&pair_key(from, to)) {
                return self.pair_groups[g_idx].any_proto;
            }
        }
        false
    }

    #[inline]
    fn bucket_cap(&self, bucket_idx: usize) -> usize {
        self.shared.bucket_caps[bucket_idx].load(AtomicOrdering::Relaxed)
    }

    #[inline]
    fn shared_floor(&self, bucket_idx: usize) -> f64 {
        f64::from_bits(self.shared.shared_floors[bucket_idx].load(AtomicOrdering::Relaxed))
    }

    #[inline]
    fn raise_shared_floor(&self, bucket_idx: usize, val: f64) {
        if !val.is_finite() || val <= 0.0 {
            return;
        }
        let slot = &self.shared.shared_floors[bucket_idx];
        let new_bits = val.to_bits();
        let mut cur_bits = slot.load(AtomicOrdering::Relaxed);
        while f64::from_bits(cur_bits) < val {
            match slot.compare_exchange_weak(
                cur_bits,
                new_bits,
                AtomicOrdering::Relaxed,
                AtomicOrdering::Relaxed,
            ) {
                Ok(_) => break,
                Err(actual) => cur_bits = actual,
            }
        }
    }

    #[inline]
    fn has_out_ov(&self, tok: u32) -> bool {
        self.out_ov_bits.contains(tok as usize)
    }

    #[inline]
    fn has_in_ov(&self, tok: u32) -> bool {
        self.in_ov_bits.contains(tok as usize)
    }

    /// Exact admissible Johnson-reweighted 1-hop upper bound for `(a, b)` in `(base ∪ active_overlays)`.
    #[inline]
    fn frame_ub1(&self, a: u32, b: u32) -> f64 {
        let base = self.table.pair_ub1(a, b);
        if self.has_out_ov(a) && self.has_in_ov(b) {
            if let Some(&g_idx) = self.group_by_pair.get(&pair_key(a, b)) {
                let ov = self.pair_groups[g_idx].top_ub_f64;
                return if !base.is_finite() || !ov.is_finite() {
                    f64::INFINITY
                } else {
                    base.max(ov)
                };
            }
        }
        base
    }

    #[inline]
    fn frame_max_any_out_ub1(&self, tok: u32) -> f64 {
        let base = self.table.max_any_out_ub1(tok);
        if self.has_out_ov(tok) {
            if let Some(&ov) = self.ov_max_out_ub1.get(&tok) {
                return if !base.is_finite() || !ov.is_finite() {
                    f64::INFINITY
                } else {
                    base.max(ov)
                };
            }
        }
        base
    }

    #[inline]
    fn frame_max_in_ub1(&self, tok: u32) -> f64 {
        let base = self.table.max_in_ub1(tok);
        if self.has_in_ov(tok) {
            if let Some(&ov) = self.ov_max_in_ub1.get(&tok) {
                return if !base.is_finite() || !ov.is_finite() {
                    f64::INFINITY
                } else {
                    base.max(ov)
                };
            }
        }
        base
    }

    #[inline]
    fn mul_word_range_in_place(acc: &mut BigUint, range: WordRange, words: &[u32]) {
        let slice = &words[range.start as usize..range.end as usize];
        match slice.len() {
            0 => *acc = BigUint::from(0u32),
            1 => *acc *= slice[0],
            2 => *acc *= (slice[0] as u64) | ((slice[1] as u64) << 32),
            3 => {
                let lo = (slice[0] as u128) | ((slice[1] as u128) << 32) | ((slice[2] as u128) << 64);
                *acc *= lo;
            }
            4 => {
                let v = (slice[0] as u128)
                    | ((slice[1] as u128) << 32)
                    | ((slice[2] as u128) << 64)
                    | ((slice[3] as u128) << 96);
                *acc *= v;
            }
            _ => *acc *= BigUint::new(slice.to_vec()),
        }
    }

    /// Compute exact `(num, den)` `BigUint` product for `raw_edges` ONLY when actually needed,
    /// reading authoritative frame overlays -> self-heal patched quotes (`P0-06`) -> base edges.
    fn compute_exact_cycle_ratio(&self, raw_edges: &[u32]) -> (BigUint, BigUint) {
        let edges = self.session.edges();
        let words = self.session.bigint_words();
        if raw_edges.is_empty() {
            return (BigUint::from(1u32), BigUint::from(1u32));
        }
        let first = raw_edges[0];
        let (mut num, mut den) = if let Some(&ov_pos) = self.overlay_by_idx.get(&first) {
            let ov = &self.active_overlays[ov_pos];
            (ov.num.clone(), ov.den.clone())
        } else if let Some((pn, pd)) = self.table.patched_quote(first) {
            (pn.clone(), pd.clone())
        } else {
            let e = &edges[first as usize];
            (e.rate_n.load(words), e.rate_d.load(words))
        };
        for &eid in &raw_edges[1..] {
            if let Some(&ov_pos) = self.overlay_by_idx.get(&eid) {
                let ov = &self.active_overlays[ov_pos];
                num *= &ov.num;
                den *= &ov.den;
            } else if let Some((pn, pd)) = self.table.patched_quote(eid) {
                num *= pn;
                den *= pd;
            } else {
                let e = &edges[eid as usize];
                Self::mul_word_range_in_place(&mut num, e.rate_n, words);
                Self::mul_word_range_in_place(&mut den, e.rate_d, words);
            }
        }
        (num, den)
    }

    fn compute_exact_cycle_ratio_usize(&self, path: &[usize]) -> (BigUint, BigUint) {
        let edges = self.session.edges();
        let words = self.session.bigint_words();
        if path.is_empty() {
            return (BigUint::from(1u32), BigUint::from(1u32));
        }
        let first = path[0];
        let (mut num, mut den) = if let Some(&ov_pos) = self.overlay_by_idx.get(&(first as u32)) {
            let ov = &self.active_overlays[ov_pos];
            (ov.num.clone(), ov.den.clone())
        } else if let Some((pn, pd)) = self.table.patched_quote(first as u32) {
            (pn.clone(), pd.clone())
        } else {
            let e = &edges[first];
            (e.rate_n.load(words), e.rate_d.load(words))
        };
        for &eid in &path[1..] {
            if let Some(&ov_pos) = self.overlay_by_idx.get(&(eid as u32)) {
                let ov = &self.active_overlays[ov_pos];
                num *= &ov.num;
                den *= &ov.den;
            } else if let Some((pn, pd)) = self.table.patched_quote(eid as u32) {
                num *= pn;
                den *= pd;
            } else {
                let e = &edges[eid];
                Self::mul_word_range_in_place(&mut num, e.rate_n, words);
                Self::mul_word_range_in_place(&mut den, e.rate_d, words);
            }
        }
        (num, den)
    }

    #[inline]
    fn charge_mem(&self, bytes: usize) -> bool {
        try_charge_mem(
            &self.shared.mem_used,
            self.mem_limit,
            &self.shared.memory_limit_hit_flag,
            &self.shared.deadline_hit_flag,
            bytes,
        )
    }

    #[inline]
    fn release_mem(&self, bytes: usize) {
        release_mem(&self.shared.mem_used, bytes);
    }
}

/// Owned `'static + Send` per-chunk result moved out of a `LocalClosureCollector` after returning
/// thread-local scratch buffers directly on the worker thread (`C12.2C`).
struct CollectorOutput {
    best_by_pool_set: [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT],
    uncapped_emitted: Vec<(Vec<usize>, BigUint, BigUint)>,
    expanded: u64,
    joins: u64,
    prefix_pruned_joint: u64,
    final_hop_unclosed_pruned: u64,
    local_deadline_hit: bool,
}

/// Candidate middle token entry `(m2, ub1_src_m2 * ub1_m2_dst, base_span_src_m2, base_span_m2_dst, ub1_m2_dst)`.
type Mid2Cand = (u32, f64, Option<PairSpan>, Option<PairSpan>, f64);

/// Per-worker lock-free collector & factored branch-and-bound searcher.
struct LocalClosureCollector<'a> {
    ctx: &'a ClosureQueryCtx,
    emitted_keys: FxHashSet<RouteKey>,
    best_by_pool_set: [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT],
    min_kept_ratio: [f64; HOP_BUCKET_COUNT],
    uncapped_emitted: Vec<(Vec<usize>, BigUint, BigUint)>,
    scratch_pool_key: Vec<u32>,
    scratch_rotated: Vec<usize>,
    /// Reusable per-worker scratch vector for candidate middle tokens (zero inner allocations).
    scratch_m2: Vec<Mid2Cand>,
    scratch_seen: FxHashSet<u32>,
    /// Reusable per-worker dirty-successor scratch for zero-alloc low-hit base merges (`P2-6HopSafe`).
    scratch_dirty_succ: Vec<DeepSuccessor>,
    /// Per-thread reusable deep-search successor scratch rows (zero per-root-group `Vec` allocs!).
    deep_scratch: [Vec<DeepSuccessor>; 4],
    expanded: u64,
    deadline_ticks: u32,
    joins: u64,
    closed: u64,
    prefix_pruned_joint: u64,
    final_hop_unclosed_pruned: u64,
    local_deadline_hit: bool,
}

thread_local! {
    static CLOSURE_DEEP_SCRATCH_POOL: RefCell<Vec<[Vec<DeepSuccessor>; 4]>> =
        const { RefCell::new(Vec::new()) };
}

impl<'a> LocalClosureCollector<'a> {
    fn new(ctx: &'a ClosureQueryCtx) -> Self {
        let deep_scratch = CLOSURE_DEEP_SCRATCH_POOL
            .with(|cell| cell.borrow_mut().pop())
            .unwrap_or_else(|| std::array::from_fn(|_| Vec::with_capacity(64)));
        Self {
            ctx,
            emitted_keys: FxHashSet::default(),
            best_by_pool_set: std::array::from_fn(|_| FxHashMap::default()),
            min_kept_ratio: [0.0; HOP_BUCKET_COUNT],
            uncapped_emitted: Vec::new(),
            scratch_pool_key: Vec::with_capacity(16),
            scratch_rotated: Vec::with_capacity(6),
            scratch_m2: Vec::new(),
            scratch_seen: FxHashSet::default(),
            scratch_dirty_succ: Vec::new(),
            deep_scratch,
            expanded: 0,
            deadline_ticks: 0,
            joins: 0,
            closed: 0,
            prefix_pruned_joint: 0,
            final_hop_unclosed_pruned: 0,
            local_deadline_hit: false,
        }
    }

    fn return_deep_scratch(mut self) {
        for row in &mut self.deep_scratch {
            row.clear();
        }
        CLOSURE_DEEP_SCRATCH_POOL.with(|cell| {
            let mut pool = cell.borrow_mut();
            if pool.len() < 16 {
                pool.push(self.deep_scratch);
            }
        });
    }

    fn into_output(mut self) -> CollectorOutput {
        let out = CollectorOutput {
            best_by_pool_set: std::mem::replace(
                &mut self.best_by_pool_set,
                std::array::from_fn(|_| FxHashMap::default()),
            ),
            uncapped_emitted: std::mem::take(&mut self.uncapped_emitted),
            expanded: self.expanded,
            joins: self.joins,
            prefix_pruned_joint: self.prefix_pruned_joint,
            final_hop_unclosed_pruned: self.final_hop_unclosed_pruned,
            local_deadline_hit: self.local_deadline_hit,
        };
        self.return_deep_scratch();
        out
    }

    #[inline]
    fn check_deadline(&mut self) -> bool {
        if self.local_deadline_hit {
            return true;
        }
        if self.ctx.is_aborted_flags() {
            self.ctx
                .shared
                .deadline_hit_flag
                .store(true, AtomicOrdering::Relaxed);
            self.local_deadline_hit = true;
            return true;
        }
        // A deep subtree can reject all prefixes before a final join.
        self.deadline_ticks += 1;
        if self.deadline_ticks >= 128 {
            self.deadline_ticks = 0;
            if self.ctx.check_deadline_now() {
                self.local_deadline_hit = true;
                return true;
            }
        }
        false
    }

    #[inline]
    fn break_floor_for_hops(&self, hops: usize) -> f64 {
        let mut floor = self.ctx.float_break_threshold;
        if self.ctx.max_results_cap.is_some() {
            let b = hop_bucket_index(hops);
            let kept = self.min_kept_ratio[b].max(self.ctx.shared_floor(b));
            if kept > 0.0 {
                let kept_floor = kept * TOP_K_FLOOR_MARGIN;
                if kept_floor > floor {
                    floor = kept_floor;
                }
            }
        }
        floor
    }

    /// Two-tier prefix-pruning check:
    /// 1. Conservative pass if ANY leg of the already-profitable closed cycle lacks reliable WETH
    ///    valuation (`!has_val`, `P0-03`) so unvalued 5–6 hop long-tail cycles are NEVER pruned!
    /// 2. Stack-only `[f64; 6]` optimistic/pessimistic DP with `±1e-7` safety band.
    /// 3. Exact `BigUint` DP on critical boundary, self-heal patched legs (`P0-06`), or `val_exact_only` (A13).
    fn passes_prefix_pruning(&self, raw_edges: &[u32]) -> bool {
        if !self.ctx.prefix_pruning_enabled {
            return true;
        }
        let k = raw_edges.len();
        if k <= 2 || k > 6 {
            return true;
        }
        let edges = self.ctx.session.edges();
        let mut vf = [1.0_f64; 6];
        let mut is_active_victim = [false; 6];
        let mut all_f64_clean = true;

        for (i, &eid) in raw_edges.iter().enumerate() {
            if let Some(&ov_pos) = self.ctx.overlay_by_idx.get(&eid) {
                let ov = &self.ctx.active_overlays[ov_pos];
                is_active_victim[i] = (ov.role & 1) != 0;
                if !ov.has_val {
                    // Missing WETH valuation evidence on an active leg -> conservative pass (`P0-03`).
                    return true;
                }
                if ov.val_exact_only || !ov.val_float.is_finite() || ov.val_float <= 0.0 {
                    all_f64_clean = false;
                } else {
                    vf[i] = ov.val_float;
                }
            } else {
                let e = &edges[eid as usize];
                if !e.has_val {
                    // Missing WETH valuation evidence on a base leg -> conservative pass (`P0-03`).
                    return true;
                }
                if self.ctx.table.patched_quote(eid).is_some()
                    || e.val_exact_only
                    || !e.val_float.is_finite()
                    || e.val_float <= 0.0
                {
                    all_f64_clean = false;
                } else {
                    vf[i] = e.val_float;
                }
            }
        }

        if all_f64_clean {
            let run_f64_dp = |seed_bound: f64, floor_bound: f64| -> bool {
                let mut victim_seeds = [0usize; 6];
                let mut vs_len = 0usize;
                let mut any_seeds = [0usize; 6];
                let mut as_len = 0usize;
                for s in 0..k {
                    let s2 = (s + 1) % k;
                    let prod = vf[s] * vf[s2];
                    if !prod.is_finite() || prod <= seed_bound {
                        continue;
                    }
                    any_seeds[as_len] = s;
                    as_len += 1;
                    if !self.ctx.blockscan_any_seed {
                        let open_start = edges[raw_edges[s] as usize].from;
                        let open_end = edges[raw_edges[s2] as usize].to;
                        if is_active_victim[s]
                            || is_active_victim[s2]
                            || self.ctx.victim_tokens.contains(&open_start)
                            || self.ctx.victim_tokens.contains(&open_end)
                        {
                            victim_seeds[vs_len] = s;
                            vs_len += 1;
                        }
                    }
                }
                let (seeds, slen) = if !self.ctx.blockscan_any_seed && vs_len > 0 {
                    (&victim_seeds, vs_len)
                } else {
                    (&any_seeds, as_len)
                };
                if slen == 0 {
                    return false;
                }
                let mut memo = [[0u8; 7]; 6];
                fn can_expand_f64(
                    start: usize,
                    len: usize,
                    k: usize,
                    vf: &[f64; 6],
                    floor_bound: f64,
                    memo: &mut [[u8; 7]; 6],
                ) -> bool {
                    if memo[start][len] != 0 {
                        return memo[start][len] == 2;
                    }
                    let mut prod = 1.0_f64;
                    for off in 0..len {
                        prod *= vf[(start + off) % k];
                    }
                    if !prod.is_finite() || prod < floor_bound {
                        memo[start][len] = 1;
                        return false;
                    }
                    if len == k {
                        memo[start][len] = 2;
                        return true;
                    }
                    let left_start = (start + k - 1) % k;
                    let ok = can_expand_f64(left_start, len + 1, k, vf, floor_bound, memo)
                        || can_expand_f64(start, len + 1, k, vf, floor_bound, memo);
                    memo[start][len] = if ok { 2 } else { 1 };
                    ok
                }
                for &s in &seeds[..slen] {
                    if can_expand_f64(s, 2, k, &vf, floor_bound, &mut memo) {
                        return true;
                    }
                }
                false
            };

            let opt_floor = self.ctx.prefix_floor_f64 * (1.0 - 1e-7);
            if !run_f64_dp(1.0 - 1e-9, opt_floor) {
                return false;
            }
            let pess_floor = self.ctx.prefix_floor_f64 * (1.0 + 1e-7);
            if run_f64_dp(1.0 + 1e-9, pess_floor) {
                return true;
            }
        }

        self.passes_prefix_pruning_exact(raw_edges, &is_active_victim)
    }

    fn passes_prefix_pruning_exact(&self, raw_edges: &[u32], is_active_victim: &[bool; 6]) -> bool {
        let k = raw_edges.len();
        let edges = self.ctx.session.edges();
        let words = self.ctx.session.bigint_words();
        let mut vn: Vec<BigUint> = Vec::with_capacity(k);
        let mut vd: Vec<BigUint> = Vec::with_capacity(k);

        for &eid in raw_edges {
            if let Some(&ov_pos) = self.ctx.overlay_by_idx.get(&eid) {
                let ov = &self.ctx.active_overlays[ov_pos];
                if !ov.has_val {
                    return true;
                }
                vn.push(ov.val_num.clone());
                vd.push(ov.val_den.clone());
            } else {
                let e = &edges[eid as usize];
                if !e.has_val {
                    return true;
                }
                let mut evn = e.val_n.load(words);
                let mut evd = e.val_d.load(words);
                // P0-06: scale base valuation by authoritative self-heal downgraded quote!
                if let Some((pn, pd)) = self.ctx.table.patched_quote(eid) {
                    let orig_rn = e.rate_n.load(words);
                    let orig_rd = e.rate_d.load(words);
                    if orig_rn.bits() > 0 && orig_rd.bits() > 0 {
                        evn *= pn;
                        evn *= orig_rd;
                        evd *= pd;
                        evd *= orig_rn;
                    }
                }
                vn.push(evn);
                vd.push(evd);
            }
        }

        let mut victim_seeds: Vec<usize> = Vec::with_capacity(k);
        let mut any_pos_seeds: Vec<usize> = Vec::with_capacity(k);
        for s in 0..k {
            let s2 = (s + 1) % k;
            let seed_vn = &vn[s] * &vn[s2];
            let seed_vd = &vd[s] * &vd[s2];
            if seed_vn <= seed_vd {
                continue;
            }
            any_pos_seeds.push(s);
            if !self.ctx.blockscan_any_seed {
                let open_start = edges[raw_edges[s] as usize].from;
                let open_end = edges[raw_edges[s2] as usize].to;
                if is_active_victim[s]
                    || is_active_victim[s2]
                    || self.ctx.victim_tokens.contains(&open_start)
                    || self.ctx.victim_tokens.contains(&open_end)
                {
                    victim_seeds.push(s);
                }
            }
        }
        let seeds = if !self.ctx.blockscan_any_seed && !victim_seeds.is_empty() {
            &victim_seeds
        } else {
            &any_pos_seeds
        };
        if seeds.is_empty() {
            return false;
        }

        let mut memo = [[0u8; 7]; 6];
        fn can_expand(
            start: usize,
            len: usize,
            k: usize,
            vn: &[BigUint],
            vd: &[BigUint],
            prefix_floor: &BigUint,
            memo: &mut [[u8; 7]; 6],
        ) -> bool {
            if memo[start][len] != 0 {
                return memo[start][len] == 2;
            }
            let mut prod_n = BigUint::from(1u32);
            let mut prod_d = BigUint::from(1u32);
            for off in 0..len {
                let idx = (start + off) % k;
                prod_n *= &vn[idx];
                prod_d *= &vd[idx];
            }
            if &prod_n * 10_000u32 < &prod_d * prefix_floor {
                memo[start][len] = 1;
                return false;
            }
            if len == k {
                memo[start][len] = 2;
                return true;
            }
            let left_start = (start + k - 1) % k;
            let ok = can_expand(left_start, len + 1, k, vn, vd, prefix_floor, memo)
                || can_expand(start, len + 1, k, vn, vd, prefix_floor, memo);
            memo[start][len] = if ok { 2 } else { 1 };
            ok
        }

        for &s in seeds {
            if can_expand(s, 2, k, &vn, &vd, &self.ctx.prefix_floor, &mut memo) {
                return true;
            }
        }
        false
    }

    /// Admit a closed cycle with lazy `BigUint` materialization, exact spread/prefix checks,
    /// ordered per-hop `best_by_pool_set` deduplication, and shared atomic top-K floor publishing.
    fn admit_cycle(&mut self, raw_edges: &[u32], role_mask: u8, ratio_f64: f64) {
        if (role_mask & self.ctx.effective_required_mask) != self.ctx.effective_required_mask {
            return;
        }
        self.joins += 1;

        let k = raw_edges.len();
        if k < 2 {
            return;
        }

        let mut exact_pair: Option<(BigUint, BigUint)> = None;
        let f64_valid = ratio_f64.is_finite() && ratio_f64 > 0.0;

        if f64_valid {
            if ratio_f64 < self.ctx.spread_reject_f64 {
                return;
            }
            if ratio_f64 <= self.ctx.spread_accept_f64 {
                let (n, d) = exact_pair
                    .get_or_insert_with(|| self.ctx.compute_exact_cycle_ratio(raw_edges));
                if !above_spread(n, d, &self.ctx.threshold) {
                    return;
                }
            }
        } else {
            let (n, d) =
                exact_pair.get_or_insert_with(|| self.ctx.compute_exact_cycle_ratio(raw_edges));
            if !above_spread(n, d, &self.ctx.threshold) {
                return;
            }
        }

        // Fast zero-alloc early drop before prefix pruning / key hashing / BigUint allocation!
        if self.ctx.max_results_cap.is_some() && f64_valid {
            let bucket_idx = hop_bucket_index(k);
            let active_floor =
                self.min_kept_ratio[bucket_idx].max(self.ctx.shared_floor(bucket_idx));
            if active_floor > 0.0 && ratio_f64 < active_floor * TOP_K_FLOOR_MARGIN {
                return;
            }
        }

        if !self.passes_prefix_pruning(raw_edges) {
            self.prefix_pruned_joint += 1;
            return;
        }

        let edges = self.ctx.session.edges();
        let mut has_token_repeat = false;
        if !self.ctx.allow_repeated_tokens {
            'repeat_scan: for i in 0..k {
                let ti = edges[raw_edges[i] as usize].from;
                for j in (i + 1)..k {
                    if edges[raw_edges[j] as usize].from == ti {
                        has_token_repeat = true;
                        break 'repeat_scan;
                    }
                }
            }
            if has_token_repeat && !self.ctx.allow_protocol_repeats {
                return;
            }
        }

        let mut valid_starts = [0usize; 6];
        let mut valid_starts_len = 0usize;
        if self.ctx.funding_empty {
            if self.ctx.dedup_cyclic_rotations {
                for start in 0..k {
                    if has_token_repeat {
                        self.scratch_rotated.clear();
                        for step in 0..k {
                            self.scratch_rotated
                                .push(raw_edges[(start + step) % k] as usize);
                        }
                        if !is_protocol_repeat_eligible_closure(
                            &self.ctx.session,
                            &self.scratch_rotated,
                        ) {
                            continue;
                        }
                    }
                    valid_starts[valid_starts_len] = start;
                    valid_starts_len += 1;
                }
            } else {
                let mut best_start = 0usize;
                for s in 1..k {
                    if raw_edges[s] < raw_edges[best_start] {
                        best_start = s;
                    }
                }
                let try_starts = if has_token_repeat {
                    0..k
                } else {
                    best_start..(best_start + 1)
                };
                for offset_idx in try_starts {
                    let start = if has_token_repeat {
                        (best_start + offset_idx) % k
                    } else {
                        offset_idx
                    };
                    self.scratch_rotated.clear();
                    for step in 0..k {
                        self.scratch_rotated
                            .push(raw_edges[(start + step) % k] as usize);
                    }
                    if has_token_repeat
                        && !is_protocol_repeat_eligible_closure(
                            &self.ctx.session,
                            &self.scratch_rotated,
                        )
                    {
                        continue;
                    }
                    valid_starts[valid_starts_len] = start;
                    valid_starts_len += 1;
                    if has_token_repeat {
                        break;
                    }
                }
            }
        } else {
            for start in 0..k {
                let start_tok = edges[raw_edges[start] as usize].from;
                if !self.ctx.funding_set.contains(&start_tok) {
                    continue;
                }
                if has_token_repeat {
                    self.scratch_rotated.clear();
                    for step in 0..k {
                        self.scratch_rotated
                            .push(raw_edges[(start + step) % k] as usize);
                    }
                    if !is_protocol_repeat_eligible_closure(
                        &self.ctx.session,
                        &self.scratch_rotated,
                    ) {
                        continue;
                    }
                }
                valid_starts[valid_starts_len] = start;
                valid_starts_len += 1;
            }
        }

        if valid_starts_len == 0 {
            return;
        }

        // C14.1: Deduplicate cyclic rotations of the same physical cycle BEFORE counting against
        // `max_results_cap` (or emitting in `UnifiedEnumKernel`), preferring the WETH-starting
        // rotation when eligible or the deterministic canonical smallest start otherwise.
        let starts_slice: &[usize] = if self.ctx.dedup_cyclic_rotations && valid_starts_len > 1 {
            let best_start = select_canonical_preferred_start(
                raw_edges,
                edges,
                &valid_starts[..valid_starts_len],
                self.ctx.preferred_start_token,
            );
            valid_starts[0] = best_start;
            &valid_starts[..1]
        } else {
            &valid_starts[..valid_starts_len]
        };

        for &start in starts_slice {
            self.scratch_rotated.clear();
            for step in 0..k {
                self.scratch_rotated
                    .push(raw_edges[(start + step) % k] as usize);
            }
            let Some(_cap) = self.ctx.max_results_cap else {
                let key = RouteKey::from_slice(&self.scratch_rotated);
                if !self.emitted_keys.insert(key) {
                    continue;
                }
                let (n, d) = exact_pair
                    .get_or_insert_with(|| self.ctx.compute_exact_cycle_ratio(raw_edges));
                let entry_bytes =
                    route_key_bytes(k) + integer_bytes(n.bits()) + integer_bytes(d.bits());
                if !self.ctx.charge_mem(entry_bytes) {
                    self.local_deadline_hit = true;
                    return;
                }
                self.closed += 1;
                self.uncapped_emitted
                    .push((self.scratch_rotated.clone(), n.clone(), d.clone()));
                continue;
            };

            let bucket_idx = hop_bucket_index(k);
            let bucket_cap = self.ctx.bucket_cap(bucket_idx).max(1);
            let active_floor =
                self.min_kept_ratio[bucket_idx].max(self.ctx.shared_floor(bucket_idx));
            if f64_valid && active_floor > 0.0 && ratio_f64 < active_floor * TOP_K_FLOOR_MARGIN {
                continue;
            }

            // Capped mode deduplicates idempotently in `best_by_pool_set` (and `merge_collector`
            // never reads `emitted_keys` when `max_results_cap.is_some()`), so skip dead
            // `emitted_keys.insert` + atomic `charge_mem(64)` STRICTLY in capped mode!
            self.closed += 1;

            self.scratch_pool_key.clear();
            for &idx in &self.scratch_rotated {
                let e = &edges[idx];
                // Ordered per-hop `(from_token, primary_pool, sorted_extra_resources)` preserves
                // distinct multi-token PropAMM swap orders and distinct directions while
                // deduplicating duplicate adapters on the same directed pool (cyclic rotations
                // are already canonically collapsed above when `dedup_cyclic_rotations` is set).
                self.scratch_pool_key.push(e.from | 0x8000_0000);
                self.scratch_pool_key.push(e.pool);
                if self.ctx.session.has_extra_resources() {
                    let extra = self.ctx.session.extra_resources_of(idx);
                    if !extra.is_empty() {
                        let start_pos = self.scratch_pool_key.len();
                        self.scratch_pool_key.extend_from_slice(extra);
                        self.scratch_pool_key[start_pos..].sort_unstable();
                    }
                }
            }

            let (r_f64, r_ex) = if f64_valid {
                (ratio_f64, false)
            } else {
                let (n, d) = exact_pair
                    .get_or_insert_with(|| self.ctx.compute_exact_cycle_ratio(raw_edges));
                let rf = fast_positive_ratio_float(n, d);
                if rf.is_finite() && rf > 0.0 {
                    (rf, false)
                } else {
                    (f64::NAN, true)
                }
            };

            let bucket = &mut self.best_by_pool_set[bucket_idx];
            if let Some(prev) = bucket.get_mut(&self.scratch_pool_key) {
                if !r_ex && !prev.exact_only && r_f64 < prev.ratio_f64 * FLOAT_SPREAD_SLACK {
                    continue;
                }
                if is_better_kept(
                    self.ctx,
                    &self.scratch_rotated,
                    r_f64,
                    r_ex,
                    &mut exact_pair,
                    prev,
                ) {
                    *prev = KeptCycleEntry {
                        path: self.scratch_rotated.clone(),
                        ratio_f64: r_f64,
                        exact_only: r_ex,
                        exact: exact_pair.clone(),
                    };
                }
            } else {
                let entry_bytes = route_key_bytes(k) + self.scratch_pool_key.len() * 4 + 64;
                if !self.ctx.charge_mem(entry_bytes) {
                    self.local_deadline_hit = true;
                    return;
                }
                bucket.insert(
                    self.scratch_pool_key.clone(),
                    KeptCycleEntry {
                        path: self.scratch_rotated.clone(),
                        ratio_f64: r_f64,
                        exact_only: r_ex,
                        exact: exact_pair.clone(),
                    },
                );
                let compact_at = bucket_cap + (bucket_cap >> 2).max(16);
                if (bucket.len() == bucket_cap && self.min_kept_ratio[bucket_idx] == 0.0)
                    || bucket.len() >= compact_at
                {
                    let before_len = bucket.len();
                    let new_floor = compact_bucket_exact(self.ctx, bucket, bucket_cap);
                    let evicted = before_len.saturating_sub(bucket.len());
                    if evicted > 0 {
                        self.ctx.release_mem(evicted * (route_key_bytes(k) + 80));
                    }
                    if new_floor > self.min_kept_ratio[bucket_idx] {
                        self.min_kept_ratio[bucket_idx] = new_floor;
                        self.ctx.raise_shared_floor(bucket_idx, new_floor);
                    }
                }
            }
        }
    }

    /// Close the final hop `curr -> target_u` over `(overlay_edges(curr, target_u) ∪ unmasked base_edges(curr, target_u))`
    /// in strict descending rate order with admissible early break.
    #[allow(clippy::too_many_arguments)]
    fn close_final_hop(
        &mut self,
        curr: u32,
        target_u: u32,
        root_ov_idx: u32,
        prefix_edges: &[u32],
        prefix_pools: &[u32],
        prefix_has_extra: bool,
        prefix_role: u8,
        prefix_has_proto: bool,
        must_close_proto: bool,
        has_token_repeat: bool,
        prefix_f: f64,
        total_hops: usize,
        base_span_hint: Option<Option<PairSpan>>,
        target_has_ov: bool,
    ) {
        let ctx = self.ctx;
        let mut floor_break = self.break_floor_for_hops(total_hops);
        let need_more_role =
            (prefix_role & ctx.effective_required_mask) != ctx.effective_required_mask;
        let must_have_proto = must_close_proto
            || (has_token_repeat && !ctx.allow_repeated_tokens && !prefix_has_proto);

        // Pass 1: Overlay closing edges `curr -> target_u` (skip hash lookup when `target_u` has no incoming overlays!).
        if target_has_ov {
            if let Some(&g_close_idx) = ctx.group_by_pair.get(&pair_key(curr, target_u)) {
                let g_close = &ctx.pair_groups[g_close_idx];
                if (!must_have_proto || g_close.any_proto)
                    && !should_prune(mul_ub_admissible(prefix_f, g_close.top_ub_f64), floor_break)
                    && (!need_more_role
                        || ((prefix_role | g_close.any_role_mask) & ctx.effective_required_mask)
                            == ctx.effective_required_mask)
                {
                    for &ov_pos in &g_close.edges {
                        self.expanded += 1;
                        if self.check_deadline() {
                            return;
                        }
                        let ov = &ctx.active_overlays[ov_pos];
                        let prod = mul_ub_admissible(prefix_f, ov.quote_ub_f64);
                        if should_prune(prod, floor_break) {
                            break;
                        }
                        if !ctx.overlay_allowed_after_root(ov.idx, ov.role, root_ov_idx) {
                            continue;
                        }
                        if must_have_proto && !ov.is_protocol {
                            continue;
                        }
                        let role = prefix_role | ov.role;
                        if (role & ctx.effective_required_mask) != ctx.effective_required_mask {
                            continue;
                        }
                        if edge_conflicts_with_path(
                            &ctx.session,
                            ov.idx,
                            ov.pool,
                            ov.has_extra_resources,
                            prefix_edges,
                            prefix_pools,
                            prefix_has_extra,
                            ctx.allow_repeated_pools,
                        ) {
                            continue;
                        }
                        let mut cycle = [0u32; 6];
                        cycle[..prefix_edges.len()].copy_from_slice(prefix_edges);
                        cycle[prefix_edges.len()] = ov.idx;
                        self.admit_cycle(&cycle[..total_hops], role, prod);
                        floor_break = self.break_floor_for_hops(total_hops);
                    }
                }
            }
        }

        // Pass 2: Base closing edges `curr -> target_u` (skip completely if missing a required overlay role!).
        if need_more_role {
            return;
        }
        let span_opt = match base_span_hint {
            Some(opt) => opt,
            None => ctx.table.pair_span(curr, target_u),
        };
        let total_out_pairs = ctx.table.out_pairs_of(curr).len() as u64;
        if total_out_pairs > 0 {
            let matched = u64::from(span_opt.is_some());
            self.final_hop_unclosed_pruned = self
                .final_hop_unclosed_pruned
                .saturating_add(total_out_pairs.saturating_sub(matched));
        }
        if let Some(span) = span_opt {
            if must_have_proto && !span.has_proto {
                return;
            }
            if should_prune(mul_ub_admissible(prefix_f, span.ub1_f64), floor_break) {
                return;
            }
            for be in ctx.table.span_edges(span) {
                self.expanded += 1;
                if self.check_deadline() {
                    return;
                }
                let prod = mul_ub_admissible(prefix_f, be.ratio_f64);
                if should_prune(prod, floor_break) {
                    break;
                }
                if ctx.is_base_masked(be.edge_idx) {
                    continue;
                }
                if must_have_proto && !be.is_protocol {
                    continue;
                }
                if edge_conflicts_with_path(
                    &ctx.session,
                    be.edge_idx,
                    be.pool,
                    be.has_extra_resources,
                    prefix_edges,
                    prefix_pools,
                    prefix_has_extra,
                    ctx.allow_repeated_pools,
                ) {
                    continue;
                }
                let mut cycle = [0u32; 6];
                cycle[..prefix_edges.len()].copy_from_slice(prefix_edges);
                cycle[prefix_edges.len()] = be.edge_idx;
                self.admit_cycle(&cycle[..total_hops], prefix_role, prod);
                floor_break = self.break_floor_for_hops(total_hops);
            }
        }
    }

    /// Collect candidate middle tokens `m` bridging `src -> m -> dst` using O(log D) Johnson-reweighted
    /// adaptive intersection over `(base ∪ overlay)` adjacency, caching `PairSpan` handles to eliminate
    /// inner hash lookups, filtered by `prefix_ub * ub1(src, m) * ub1(m, dst) >= floor_break`,
    /// sorted descending by upper bound.
    #[allow(clippy::too_many_arguments)]
    fn collect_2hop_mids(
        &mut self,
        src: u32,
        dst: u32,
        prefix_ub: f64,
        floor_break: f64,
        already_funded: bool,
        forbid_u: u32,
        forbid_v: u32,
        forbid_m1: u32,
    ) {
        let ctx = self.ctx;
        let strict_no_repeat = !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats;
        let proto_no_self = !ctx.allow_repeated_tokens;
        self.scratch_m2.clear();

        let base_out = ctx.table.live_out_pairs_of(src);
        let base_in = ctx.table.in_pairs_of(dst);
        let src_has_ov = ctx.has_out_ov(src);
        let dst_has_ov = ctx.has_in_ov(dst);
        let has_dead_end_ov = !ctx.out_ov_dead_ends.is_empty();
        let need_dedup = src_has_ov || dst_has_ov || has_dead_end_ov;
        if need_dedup {
            self.scratch_seen.clear();
        }

        // Exact O(log D) admissible break prefixes on BOTH Johnson-reweighted descending CSR slices!
        let floor_guard = floor_break * (1.0 - 1e-12);
        let max_r2 = ctx.frame_max_in_ub1(dst);
        let max_r1 = ctx.frame_max_any_out_ub1(src);
        let n_out = if max_r2 <= 0.0 {
            0
        } else {
            let factor = mul_ub_admissible(prefix_ub, max_r2);
            base_out.partition_point(|e| {
                !should_prune(mul_ub_admissible(factor, e.span.ub1_f64), floor_guard)
            })
        };
        let n_in = if max_r1 <= 0.0 {
            0
        } else {
            let factor = mul_ub_admissible(prefix_ub, max_r1);
            base_in.partition_point(|e| {
                !should_prune(mul_ub_admissible(factor, e.span.ub1_f64), floor_guard)
            })
        };

        // Per-block `base_2hop_cache` fast path (`C12.3C-1` `P2-6HopSafe`):
        // - ONLY build/insert a full sorted intersection when the pruned scan itself is large
        //   (`n_out.min(n_in) >= 96 && base_out.len() >= 128 && base_in.len() >= 128`) so tiny
        //   30-element intersections never trigger a 3,000-pair full build+sort;
        // - If the cache is already non-empty for this block (`base_2hop_cache_len > 0`), medium
        //   scans (`n_out.min(n_in) >= 24`) also check read-only for an instant cache hit!
        let min_scan = n_out.min(n_in);
        let should_build_2hop = min_scan >= 96 && base_out.len() >= 128 && base_in.len() >= 128;
        let should_probe_2hop = should_build_2hop
            || (min_scan >= 24
                && base_out.len() >= 128
                && base_in.len() >= 128
                && ctx.table.base_2hop_cache_len.load(AtomicOrdering::Relaxed) > 0);
        if should_probe_2hop {
            let cache_key = pair_key(src, dst);
            let cached_opt = ctx
                .table
                .base_2hop_cache
                .read()
                .ok()
                .and_then(|g| g.get(&cache_key).cloned())
                .or_else(|| {
                    if !should_build_2hop {
                        return None;
                    }
                    let built = build_base_2hop_mids(&ctx.table, src, dst);
                    if let Ok(mut wg) = ctx.table.base_2hop_cache.write() {
                        if let Some(existing) = wg.get(&cache_key) {
                            Some(Arc::clone(existing))
                        } else if wg.len() < BASE_2HOP_CACHE_MAX_ENTRIES {
                            wg.insert(cache_key, Arc::clone(&built));
                            ctx.table
                                .base_2hop_cache_len
                                .store(wg.len(), AtomicOrdering::Relaxed);
                            Some(built)
                        } else {
                            Some(built)
                        }
                    } else {
                        Some(built)
                    }
                });

            if let Some(cached_arc) = cached_opt {
                let cached = &cached_arc;
                let k = cached.partition_point(|e| {
                    !should_prune(mul_ub_admissible(prefix_ub, e.1), floor_guard)
                });
                if !need_dedup {
                    // Zero overlays touch `src`, `dst`, or dead-ends: `cached[..k]` is ALREADY sorted!
                    for &(m, upper, s1, s2, r2) in &cached[..k] {
                        if !already_funded && !ctx.funding_set.contains(&m) {
                            continue;
                        }
                        if strict_no_repeat {
                            if m == forbid_u || m == forbid_v || m == forbid_m1 {
                                continue;
                            }
                        } else if proto_no_self && (m == src || m == dst) {
                            continue;
                        }
                        if should_prune(mul_ub_admissible(prefix_ub, upper), floor_break) {
                            break;
                        }
                        self.scratch_m2.push((m, upper, s1, s2, r2));
                    }
                    return;
                }
                let mut any_ov_modified = false;
                for &(m, _base_upper, s1, s2, base_r2) in &cached[..k] {
                    let base_r1 = s1.map_or(0.0, |s| s.ub1_f64);
                    let r1 = if src_has_ov && ctx.has_in_ov(m) {
                        if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(src, m)) {
                            let ov = ctx.pair_groups[g_idx].top_ub_f64;
                            if !base_r1.is_finite() || !ov.is_finite() {
                                any_ov_modified = true;
                                f64::INFINITY
                            } else if ov > base_r1 {
                                any_ov_modified = true;
                                ov
                            } else {
                                base_r1
                            }
                        } else {
                            base_r1
                        }
                    } else {
                        base_r1
                    };
                    let r2 = if dst_has_ov && ctx.has_out_ov(m) {
                        if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(m, dst)) {
                            let ov = ctx.pair_groups[g_idx].top_ub_f64;
                            if !base_r2.is_finite() || !ov.is_finite() {
                                any_ov_modified = true;
                                f64::INFINITY
                            } else if ov > base_r2 {
                                any_ov_modified = true;
                                ov
                            } else {
                                base_r2
                            }
                        } else {
                            base_r2
                        }
                    } else {
                        base_r2
                    };
                    if r1 <= 0.0 || r2 <= 0.0 {
                        continue;
                    }
                    if !already_funded && !ctx.funding_set.contains(&m) {
                        continue;
                    }
                    if strict_no_repeat {
                        if m == forbid_u || m == forbid_v || m == forbid_m1 {
                            continue;
                        }
                    } else if proto_no_self && (m == src || m == dst) {
                        continue;
                    }
                    let upper = mul_ub_admissible(r1, r2);
                    if should_prune(mul_ub_admissible(prefix_ub, upper), floor_break) {
                        continue;
                    }
                    if self.scratch_seen.insert(m) {
                        self.scratch_m2.push((m, upper, s1, s2, r2));
                    }
                }
                let before_ov_len = self.scratch_m2.len();
                for &m in &ctx.out_ov_dead_ends {
                    if self.scratch_seen.contains(&m) {
                        continue;
                    }
                    if let Some(s1) = ctx.table.pair_span(src, m) {
                        let s2 = ctx.table.pair_span(m, dst);
                        let r1 = ctx.frame_ub1(src, m);
                        let r2 = ctx.frame_ub1(m, dst);
                        if r1 > 0.0 && r2 > 0.0 {
                            let ok_tok = (already_funded || ctx.funding_set.contains(&m))
                                && if strict_no_repeat {
                                    m != forbid_u && m != forbid_v && m != forbid_m1
                                } else {
                                    !proto_no_self || (m != src && m != dst)
                                };
                            if ok_tok {
                                let upper = mul_ub_admissible(r1, r2);
                                if !should_prune(mul_ub_admissible(prefix_ub, upper), floor_break)
                                    && self.scratch_seen.insert(m)
                                {
                                    self.scratch_m2.push((m, upper, Some(s1), s2, r2));
                                }
                            }
                        }
                    }
                }
                if let Some(ov_outs) = ctx.out_ov_groups_by_token.get(&src) {
                    for &g_idx in ov_outs {
                        let m = ctx.pair_groups[g_idx].to;
                        if self.scratch_seen.contains(&m) {
                            continue;
                        }
                        let s1 = ctx.table.pair_span(src, m);
                        let s2 = ctx.table.pair_span(m, dst);
                        let r1 = ctx.frame_ub1(src, m);
                        let r2 = ctx.frame_ub1(m, dst);
                        if r1 > 0.0 && r2 > 0.0 {
                            let ok_tok = (already_funded || ctx.funding_set.contains(&m))
                                && if strict_no_repeat {
                                    m != forbid_u && m != forbid_v && m != forbid_m1
                                } else {
                                    !proto_no_self || (m != src && m != dst)
                                };
                            if ok_tok {
                                let upper = mul_ub_admissible(r1, r2);
                                if !should_prune(mul_ub_admissible(prefix_ub, upper), floor_break)
                                    && self.scratch_seen.insert(m)
                                {
                                    self.scratch_m2.push((m, upper, s1, s2, r2));
                                }
                            }
                        }
                    }
                }
                if let Some(ov_ins) = ctx.in_ov_groups_by_token.get(&dst) {
                    for &g_idx in ov_ins {
                        let m = ctx.pair_groups[g_idx].from;
                        if self.scratch_seen.contains(&m) {
                            continue;
                        }
                        let s1 = ctx.table.pair_span(src, m);
                        let s2 = ctx.table.pair_span(m, dst);
                        let r1 = ctx.frame_ub1(src, m);
                        let r2 = ctx.frame_ub1(m, dst);
                        if r1 > 0.0 && r2 > 0.0 {
                            let ok_tok = (already_funded || ctx.funding_set.contains(&m))
                                && if strict_no_repeat {
                                    m != forbid_u && m != forbid_v && m != forbid_m1
                                } else {
                                    !proto_no_self || (m != src && m != dst)
                                };
                            if ok_tok {
                                let upper = mul_ub_admissible(r1, r2);
                                if !should_prune(mul_ub_admissible(prefix_ub, upper), floor_break)
                                    && self.scratch_seen.insert(m)
                                {
                                    self.scratch_m2.push((m, upper, s1, s2, r2));
                                }
                            }
                        }
                    }
                }
                if any_ov_modified || self.scratch_m2.len() > before_ov_len {
                    self.scratch_m2
                        .sort_unstable_by(|a, b| cmp_ub_desc(a.1, b.1).then_with(|| a.0.cmp(&b.0)));
                }
                return;
            }
        }

        let push_mid = |m: u32,
                        r1: f64,
                        r2: f64,
                        s1: Option<PairSpan>,
                        s2: Option<PairSpan>,
                        seen: &mut FxHashSet<u32>,
                        out_vec: &mut Vec<Mid2Cand>| {
            if r1 <= 0.0 || r2 <= 0.0 {
                return;
            }
            if !already_funded && !ctx.funding_set.contains(&m) {
                return;
            }
            if strict_no_repeat {
                if m == forbid_u || m == forbid_v || m == forbid_m1 {
                    return;
                }
            } else if proto_no_self && (m == src || m == dst) {
                return;
            }
            let upper = mul_ub_admissible(r1, r2);
            let tot = mul_ub_admissible(prefix_ub, upper);
            if should_prune(tot, floor_break) {
                return;
            }
            if need_dedup && !seen.insert(m) {
                return;
            }
            out_vec.push((m, upper, s1, s2, r2));
        };

        // Scan whichever admissible prefix is strictly smaller, hoisting direct L1/L2 dense hub rows
        // outside the loop so non-adjacent tokens reject in 1 memory load (`u32::MAX`)!
        let mut scan_ticks = 0u32;
        if n_out <= n_in {
            if let Some(in_row) = ctx.table.dense_in_row(dst) {
                for e in &base_out[..n_out] {
                    scan_ticks = scan_ticks.wrapping_add(1);
                    if (scan_ticks & 127) == 0 && self.check_deadline() {
                        self.scratch_m2.clear();
                        return;
                    }
                    let m = e.to;
                    let m_lid = ctx.table.live_tok_id(m);
                    let idx = if m_lid != u32::MAX {
                        in_row[m_lid as usize]
                    } else {
                        u32::MAX
                    };
                    let m_has_ov2 = dst_has_ov && ctx.has_out_ov(m);
                    if idx == u32::MAX && !m_has_ov2 {
                        continue;
                    }
                    let s2 = if idx != u32::MAX {
                        Some(ctx.table.in_pairs[idx as usize].span)
                    } else {
                        None
                    };
                    let base_r2 = s2.map_or(0.0, |s| s.ub1_f64);
                    let r2 = if m_has_ov2 {
                        if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(m, dst)) {
                            let ov = ctx.pair_groups[g_idx].top_ub_f64;
                            if !base_r2.is_finite() || !ov.is_finite() {
                                f64::INFINITY
                            } else {
                                base_r2.max(ov)
                            }
                        } else {
                            base_r2
                        }
                    } else {
                        base_r2
                    };
                    let r1 = if src_has_ov && ctx.has_in_ov(m) {
                        if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(src, m)) {
                            let ov = ctx.pair_groups[g_idx].top_ub_f64;
                            if !e.span.ub1_f64.is_finite() || !ov.is_finite() {
                                f64::INFINITY
                            } else {
                                e.span.ub1_f64.max(ov)
                            }
                        } else {
                            e.span.ub1_f64
                        }
                    } else {
                        e.span.ub1_f64
                    };
                    push_mid(
                        m,
                        r1,
                        r2,
                        Some(e.span),
                        s2,
                        &mut self.scratch_seen,
                        &mut self.scratch_m2,
                    );
                }
            } else {
                for e in &base_out[..n_out] {
                    scan_ticks = scan_ticks.wrapping_add(1);
                    if (scan_ticks & 127) == 0 && self.check_deadline() {
                        self.scratch_m2.clear();
                        return;
                    }
                    let m = e.to;
                    let s2 = ctx.table.pair_span(m, dst);
                    let m_has_ov2 = dst_has_ov && ctx.has_out_ov(m);
                    if s2.is_none() && !m_has_ov2 {
                        continue;
                    }
                    let base_r2 = s2.map_or(0.0, |s| s.ub1_f64);
                    let r2 = if m_has_ov2 {
                        if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(m, dst)) {
                            let ov = ctx.pair_groups[g_idx].top_ub_f64;
                            if !base_r2.is_finite() || !ov.is_finite() {
                                f64::INFINITY
                            } else {
                                base_r2.max(ov)
                            }
                        } else {
                            base_r2
                        }
                    } else {
                        base_r2
                    };
                    let r1 = if src_has_ov && ctx.has_in_ov(m) {
                        if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(src, m)) {
                            let ov = ctx.pair_groups[g_idx].top_ub_f64;
                            if !e.span.ub1_f64.is_finite() || !ov.is_finite() {
                                f64::INFINITY
                            } else {
                                e.span.ub1_f64.max(ov)
                            }
                        } else {
                            e.span.ub1_f64
                        }
                    } else {
                        e.span.ub1_f64
                    };
                    push_mid(
                        m,
                        r1,
                        r2,
                        Some(e.span),
                        s2,
                        &mut self.scratch_seen,
                        &mut self.scratch_m2,
                    );
                }
            }
            // Lossless cover for any base dead-end sink token that gained an active outgoing overlay.
            for &m in &ctx.out_ov_dead_ends {
                if let Some(s1) = ctx.table.pair_span(src, m) {
                    let s2 = ctx.table.pair_span(m, dst);
                    let r1 = ctx.frame_ub1(src, m);
                    let r2 = ctx.frame_ub1(m, dst);
                    push_mid(
                        m,
                        r1,
                        r2,
                        Some(s1),
                        s2,
                        &mut self.scratch_seen,
                        &mut self.scratch_m2,
                    );
                }
            }
        } else if let Some(out_row) = ctx.table.dense_out_row(src) {
            for e in &base_in[..n_in] {
                scan_ticks = scan_ticks.wrapping_add(1);
                if (scan_ticks & 127) == 0 && self.check_deadline() {
                    self.scratch_m2.clear();
                    return;
                }
                let m = e.from;
                let m_lid = ctx.table.live_tok_id(m);
                let idx = if m_lid != u32::MAX {
                    out_row[m_lid as usize]
                } else {
                    u32::MAX
                };
                let m_has_ov1 = src_has_ov && ctx.has_in_ov(m);
                if idx == u32::MAX && !m_has_ov1 {
                    continue;
                }
                let s1 = if idx != u32::MAX {
                    Some(ctx.table.out_pairs[idx as usize].span)
                } else {
                    None
                };
                let base_r1 = s1.map_or(0.0, |s| s.ub1_f64);
                let r1 = if m_has_ov1 {
                    if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(src, m)) {
                        let ov = ctx.pair_groups[g_idx].top_ub_f64;
                        if !base_r1.is_finite() || !ov.is_finite() {
                            f64::INFINITY
                        } else {
                            base_r1.max(ov)
                        }
                    } else {
                        base_r1
                    }
                } else {
                    base_r1
                };
                let r2 = if dst_has_ov && ctx.has_out_ov(m) {
                    if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(m, dst)) {
                        let ov = ctx.pair_groups[g_idx].top_ub_f64;
                        if !e.span.ub1_f64.is_finite() || !ov.is_finite() {
                            f64::INFINITY
                        } else {
                            e.span.ub1_f64.max(ov)
                        }
                    } else {
                        e.span.ub1_f64
                    }
                } else {
                    e.span.ub1_f64
                };
                push_mid(
                    m,
                    r1,
                    r2,
                    s1,
                    Some(e.span),
                    &mut self.scratch_seen,
                    &mut self.scratch_m2,
                );
            }
        } else {
            for e in &base_in[..n_in] {
                scan_ticks = scan_ticks.wrapping_add(1);
                if (scan_ticks & 127) == 0 && self.check_deadline() {
                    self.scratch_m2.clear();
                    return;
                }
                let m = e.from;
                let s1 = ctx.table.pair_span(src, m);
                let m_has_ov1 = src_has_ov && ctx.has_in_ov(m);
                if s1.is_none() && !m_has_ov1 {
                    continue;
                }
                let base_r1 = s1.map_or(0.0, |s| s.ub1_f64);
                let r1 = if m_has_ov1 {
                    if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(src, m)) {
                        let ov = ctx.pair_groups[g_idx].top_ub_f64;
                        if !base_r1.is_finite() || !ov.is_finite() {
                            f64::INFINITY
                        } else {
                            base_r1.max(ov)
                        }
                    } else {
                        base_r1
                    }
                } else {
                    base_r1
                };
                let r2 = if dst_has_ov && ctx.has_out_ov(m) {
                    if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(m, dst)) {
                        let ov = ctx.pair_groups[g_idx].top_ub_f64;
                        if !e.span.ub1_f64.is_finite() || !ov.is_finite() {
                            f64::INFINITY
                        } else {
                            e.span.ub1_f64.max(ov)
                        }
                    } else {
                        e.span.ub1_f64
                    }
                } else {
                    e.span.ub1_f64
                };
                push_mid(
                    m,
                    r1,
                    r2,
                    s1,
                    Some(e.span),
                    &mut self.scratch_seen,
                    &mut self.scratch_m2,
                );
            }
        }
        // Always include overlay outgoing neighbors of `src` and overlay incoming neighbors of `dst`.
        if let Some(ov_outs) = ctx.out_ov_groups_by_token.get(&src) {
            for &g_idx in ov_outs {
                let m = ctx.pair_groups[g_idx].to;
                if self.scratch_seen.contains(&m) {
                    continue;
                }
                let s1 = ctx.table.pair_span(src, m);
                let s2 = ctx.table.pair_span(m, dst);
                let r1 = ctx.frame_ub1(src, m);
                let r2 = ctx.frame_ub1(m, dst);
                push_mid(m, r1, r2, s1, s2, &mut self.scratch_seen, &mut self.scratch_m2);
            }
        }
        if let Some(ov_ins) = ctx.in_ov_groups_by_token.get(&dst) {
            for &g_idx in ov_ins {
                let m = ctx.pair_groups[g_idx].from;
                if self.scratch_seen.contains(&m) {
                    continue;
                }
                let s1 = ctx.table.pair_span(src, m);
                let s2 = ctx.table.pair_span(m, dst);
                let r1 = ctx.frame_ub1(src, m);
                let r2 = ctx.frame_ub1(m, dst);
                push_mid(m, r1, r2, s1, s2, &mut self.scratch_seen, &mut self.scratch_m2);
            }
        }

        self.scratch_m2
            .sort_unstable_by(|a, b| cmp_ub_desc(a.1, b.1).then_with(|| a.0.cmp(&b.0)));
    }

    // -------------------------------------------------------------------------
    // Phase 1: Exact 2-hop Cycles (`u -e0-> v -e1-> u`) rooted at overlay group `g`
    // -------------------------------------------------------------------------
    fn run_2hop_group(&mut self, g_idx: usize) {
        let ctx = self.ctx;
        let g = &ctx.pair_groups[g_idx];
        let u = g.from;
        let v = g.to;
        if !ctx.funding_empty && !ctx.funding_set.contains(&u) && !ctx.funding_set.contains(&v) {
            return;
        }
        let ub1_vu = ctx.frame_ub1(v, u);
        if ub1_vu <= 0.0 {
            return;
        }
        let mut floor_break = self.break_floor_for_hops(2);
        if should_prune(mul_ub_admissible(g.root_top_ub_f64, ub1_vu), floor_break) {
            return;
        }
        let u_has_ov = ctx.in_ov_groups_by_token.contains_key(&u);
        let span_vu = ctx.table.pair_span(v, u);
        for &e0_pos in &g.edges {
            if self.check_deadline() {
                return;
            }
            let e0 = &ctx.active_overlays[e0_pos];
            if should_prune(mul_ub_admissible(e0.quote_ub_f64, ub1_vu), floor_break) {
                break;
            }
            if !ctx.is_root_overlay(e0.role) || !ctx.root_can_reach_required_roles(e0_pos, e0.role)
            {
                continue;
            }
            let has_rep = u == v;
            self.close_final_hop(
                v,
                u,
                e0.idx,
                &[e0.idx],
                &[e0.pool],
                e0.has_extra_resources,
                e0.role,
                e0.is_protocol,
                false,
                has_rep,
                e0.quote_ub_f64,
                2,
                Some(span_vu),
                u_has_ov,
            );
            floor_break = self.break_floor_for_hops(2);
        }
    }

    // -------------------------------------------------------------------------
    // Phase 2: Exact 3-hop Cycles (`u -e0-> v -e1-> m -e2-> u`) rooted at overlay group `g`
    // -------------------------------------------------------------------------
    fn run_3hop_group(&mut self, g_idx: usize) {
        let ctx = self.ctx;
        if ctx.max_hops < 3 {
            return;
        }
        let g = &ctx.pair_groups[g_idx];
        let u = g.from;
        let v = g.to;
        let uv_funded =
            ctx.funding_empty || ctx.funding_set.contains(&u) || ctx.funding_set.contains(&v);
        let mut floor_break = self.break_floor_for_hops(3);
        if let Some(ub2_u) = ctx.ub2_by_target.get(&u) {
            let ub_vu2 = ub2_u.get_any(ctx, v);
            if ub_vu2 <= 0.0 || should_prune(mul_ub_admissible(g.root_top_ub_f64, ub_vu2), floor_break)
            {
                return;
            }
        }

        self.collect_2hop_mids(
            v,
            u,
            g.root_top_ub_f64,
            floor_break,
            uv_funded,
            u,
            v,
            u32::MAX,
        );
        if self.scratch_m2.is_empty() {
            return;
        }
        let mids = std::mem::take(&mut self.scratch_m2);
        let v_has_ov = ctx.out_ov_groups_by_token.contains_key(&v);
        let u_has_ov = ctx.in_ov_groups_by_token.contains_key(&u);

        for &(m, upper_m, span_vm_opt, span_mu_opt, ub1_mu) in &mids {
            if self.check_deadline() {
                break;
            }
            floor_break = self.break_floor_for_hops(3);
            if should_prune(mul_ub_admissible(g.root_top_ub_f64, upper_m), floor_break) {
                break;
            }
            let has_rep = u == v || m == u || m == v;
            let ov_vm_opt = if v_has_ov {
                ctx.group_by_pair.get(&pair_key(v, m)).copied()
            } else {
                None
            };

            for &e0_pos in &g.edges {
                if self.check_deadline() {
                    break;
                }
                let e0 = &ctx.active_overlays[e0_pos];
                if should_prune(mul_ub_admissible(e0.quote_ub_f64, upper_m), floor_break) {
                    break;
                }
                if !ctx.is_root_overlay(e0.role)
                    || !ctx.root_can_reach_required_roles(e0_pos, e0.role)
                {
                    continue;
                }

                // Hop 1 (`v -> m`): Pass A overlay edges, Pass B unmasked base edges.
                if let Some(ov_vm_idx) = ov_vm_opt {
                    let g_vm = &ctx.pair_groups[ov_vm_idx];
                    if !should_prune(
                        mul_ub_admissible(mul_ub_admissible(e0.quote_ub_f64, g_vm.top_ub_f64), ub1_mu),
                        floor_break,
                    ) {
                        for &e1_pos in &g_vm.edges {
                            if self.check_deadline() {
                                break;
                            }
                            let e1 = &ctx.active_overlays[e1_pos];
                            let p01 = mul_ub_admissible(e0.quote_ub_f64, e1.quote_ub_f64);
                            if should_prune(mul_ub_admissible(p01, ub1_mu), floor_break) {
                                break;
                            }
                            if !ctx.overlay_allowed_after_root(e1.idx, e1.role, e0.idx) {
                                continue;
                            }
                            if edge_conflicts_with_path(
                                &ctx.session,
                                e1.idx,
                                e1.pool,
                                e1.has_extra_resources,
                                &[e0.idx],
                                &[e0.pool],
                                e0.has_extra_resources,
                                ctx.allow_repeated_pools,
                            ) {
                                continue;
                            }
                            self.close_final_hop(
                                m,
                                u,
                                e0.idx,
                                &[e0.idx, e1.idx],
                                &[e0.pool, e1.pool],
                                e0.has_extra_resources || e1.has_extra_resources,
                                e0.role | e1.role,
                                e0.is_protocol || e1.is_protocol,
                                false,
                                has_rep,
                                p01,
                                3,
                                Some(span_mu_opt),
                                u_has_ov,
                            );
                            floor_break = self.break_floor_for_hops(3);
                        }
                    }
                }
                if let Some(span_vm) = span_vm_opt {
                    if !should_prune(
                        mul_ub_admissible(mul_ub_admissible(e0.quote_ub_f64, span_vm.ub1_f64), ub1_mu),
                        floor_break,
                    ) {
                        for be1 in ctx.table.span_edges(span_vm) {
                            if self.check_deadline() {
                                break;
                            }
                            let p01 = mul_ub_admissible(e0.quote_ub_f64, be1.ratio_f64);
                            if should_prune(mul_ub_admissible(p01, ub1_mu), floor_break) {
                                break;
                            }
                            if ctx.is_base_masked(be1.edge_idx) {
                                continue;
                            }
                            if edge_conflicts_with_path(
                                &ctx.session,
                                be1.edge_idx,
                                be1.pool,
                                be1.has_extra_resources,
                                &[e0.idx],
                                &[e0.pool],
                                e0.has_extra_resources,
                                ctx.allow_repeated_pools,
                            ) {
                                continue;
                            }
                            self.close_final_hop(
                                m,
                                u,
                                e0.idx,
                                &[e0.idx, be1.edge_idx],
                                &[e0.pool, be1.pool],
                                e0.has_extra_resources || be1.has_extra_resources,
                                e0.role,
                                e0.is_protocol || be1.is_protocol,
                                false,
                                has_rep,
                                p01,
                                3,
                                Some(span_mu_opt),
                                u_has_ov,
                            );
                            floor_break = self.break_floor_for_hops(3);
                        }
                    }
                }
            }
        }
        self.scratch_m2 = mids;
    }

    // -------------------------------------------------------------------------
    // Phase 3: Exact 4-hop Cycles (`u -e0-> v -e1-> m1 -e2-> m2 -e3-> u`)
    // Split into parallel Pass A (`prepare_4hop_group`: computes exact Top-2-witness
    // avoiding `m2 == v` bounds + sorted `m1_cands`) and Pass B (`expand_4hop_prepared`:
    // expands groups in descending exact-UB order so tight `shared_floors[2]` prunes
    // low-spread groups in nanoseconds!).
    // -------------------------------------------------------------------------
    fn expand_4hop_prepared(&mut self, prep: &Prepared4HopGroup) {
        let ctx = self.ctx;
        let g = &ctx.pair_groups[prep.g_idx];
        let u = g.from;
        let v = g.to;
        let mut floor_break = self.break_floor_for_hops(4);
        if should_prune(prep.exact_ub4, floor_break) {
            return;
        }
        let uv_funded =
            ctx.funding_empty || ctx.funding_set.contains(&u) || ctx.funding_set.contains(&v);
        let v_has_ov = ctx.out_ov_groups_by_token.contains_key(&v);
        let u_has_ov = ctx.in_ov_groups_by_token.contains_key(&u);

        for &(m1, upper_m1, ub1_vm1, base_vm1_opt) in &prep.m1_cands {
            if self.check_deadline() {
                break;
            }
            floor_break = self.break_floor_for_hops(4);
            if should_prune(mul_ub_admissible(g.root_top_ub_f64, upper_m1), floor_break) {
                break;
            }
            let uvm1_funded = uv_funded || ctx.funding_set.contains(&m1);
            let max_prefix_01 = mul_ub_admissible(g.root_top_ub_f64, ub1_vm1);

            // Compute surviving `m2` candidates ONCE for `(m1, u)` and reuse across all `(e0, e1)`!
            self.collect_2hop_mids(
                m1,
                u,
                max_prefix_01,
                floor_break,
                uvm1_funded,
                u,
                v,
                m1,
            );
            if self.scratch_m2.is_empty() {
                continue;
            }
            let m2_cands = std::mem::take(&mut self.scratch_m2);
            let eff_ub2_m1 = m2_cands[0].1;

            let ov_vm1_opt = if v_has_ov {
                ctx.group_by_pair.get(&pair_key(v, m1)).copied()
            } else {
                None
            };
            let m1_has_ov = ctx.out_ov_groups_by_token.contains_key(&m1);
            let rep_01 = u == v || m1 == u || m1 == v;

            for &e0_pos in &g.edges {
                if self.check_deadline() {
                    break;
                }
                let e0 = &ctx.active_overlays[e0_pos];
                let e0_max =
                    mul_ub_admissible(mul_ub_admissible(e0.quote_ub_f64, ub1_vm1), eff_ub2_m1);
                if should_prune(e0_max, floor_break) {
                    break;
                }
                if !ctx.is_root_overlay(e0.role)
                    || !ctx.root_can_reach_required_roles(e0_pos, e0.role)
                {
                    continue;
                }

                // Helper body to expand `(m2, e2, e3)` for a fixed `(e0, e1)` with zero inner hash lookups!
                let expand_m2 = |this: &mut Self,
                                 e1_idx: u32,
                                 e1_pool: u32,
                                 e1_has_extra: bool,
                                 e1_role: u8,
                                 e1_proto: bool,
                                 p01: f64,
                                 floor_break: &mut f64| {
                    let role01 = e0.role | e1_role;
                    let proto01 = e0.is_protocol || e1_proto;
                    let extra01 = e0.has_extra_resources || e1_has_extra;
                    for &(m2, upper_m2, span_12_opt, span_2u_opt, ub1_m2u) in &m2_cands {
                        if this.check_deadline() {
                            return;
                        }
                        if should_prune(mul_ub_admissible(p01, upper_m2), *floor_break) {
                            break;
                        }
                        let has_rep = rep_01 || m2 == u || m2 == v || m2 == m1;

                        // Hop 2 (`m1 -> m2`): Pass A overlay edges, Pass B unmasked base edges.
                        if m1_has_ov {
                            if let Some(&ov_12_idx) = ctx.group_by_pair.get(&pair_key(m1, m2)) {
                                let g_12 = &ctx.pair_groups[ov_12_idx];
                                if !should_prune(
                                    mul_ub_admissible(
                                        mul_ub_admissible(p01, g_12.top_ub_f64),
                                        ub1_m2u,
                                    ),
                                    *floor_break,
                                ) {
                                    for &e2_pos in &g_12.edges {
                                        if this.check_deadline() {
                                            return;
                                        }
                                        let e2 = &ctx.active_overlays[e2_pos];
                                        let p012 = mul_ub_admissible(p01, e2.quote_ub_f64);
                                        if should_prune(
                                            mul_ub_admissible(p012, ub1_m2u),
                                            *floor_break,
                                        ) {
                                            break;
                                        }
                                        if !ctx.overlay_allowed_after_root(e2.idx, e2.role, e0.idx)
                                        {
                                            continue;
                                        }
                                        if edge_conflicts_with_path(
                                            &ctx.session,
                                            e2.idx,
                                            e2.pool,
                                            e2.has_extra_resources,
                                            &[e0.idx, e1_idx],
                                            &[e0.pool, e1_pool],
                                            extra01,
                                            ctx.allow_repeated_pools,
                                        ) {
                                            continue;
                                        }
                                        this.close_final_hop(
                                            m2,
                                            u,
                                            e0.idx,
                                            &[e0.idx, e1_idx, e2.idx],
                                            &[e0.pool, e1_pool, e2.pool],
                                            extra01 || e2.has_extra_resources,
                                            role01 | e2.role,
                                            proto01 || e2.is_protocol,
                                            false,
                                            has_rep,
                                            p012,
                                            4,
                                            Some(span_2u_opt),
                                            u_has_ov,
                                        );
                                        *floor_break = this.break_floor_for_hops(4);
                                    }
                                }
                            }
                        }
                        if let Some(span_12) = span_12_opt {
                            if !should_prune(
                                mul_ub_admissible(mul_ub_admissible(p01, span_12.ub1_f64), ub1_m2u),
                                *floor_break,
                            ) {
                                for be2 in ctx.table.span_edges(span_12) {
                                    if this.check_deadline() {
                                        return;
                                    }
                                    let p012 = mul_ub_admissible(p01, be2.ratio_f64);
                                    if should_prune(mul_ub_admissible(p012, ub1_m2u), *floor_break)
                                    {
                                        break;
                                    }
                                    if ctx.is_base_masked(be2.edge_idx) {
                                        continue;
                                    }
                                    if edge_conflicts_with_path(
                                        &ctx.session,
                                        be2.edge_idx,
                                        be2.pool,
                                        be2.has_extra_resources,
                                        &[e0.idx, e1_idx],
                                        &[e0.pool, e1_pool],
                                        extra01,
                                        ctx.allow_repeated_pools,
                                    ) {
                                        continue;
                                    }
                                    this.close_final_hop(
                                        m2,
                                        u,
                                        e0.idx,
                                        &[e0.idx, e1_idx, be2.edge_idx],
                                        &[e0.pool, e1_pool, be2.pool],
                                        extra01 || be2.has_extra_resources,
                                        role01,
                                        proto01 || be2.is_protocol,
                                        false,
                                        has_rep,
                                        p012,
                                        4,
                                        Some(span_2u_opt),
                                        u_has_ov,
                                    );
                                    *floor_break = this.break_floor_for_hops(4);
                                }
                            }
                        }
                    }
                };

                // Hop 1 (`v -> m1`): Pass A overlay edges, Pass B unmasked base edges.
                if let Some(ov_vm1_idx) = ov_vm1_opt {
                    let g_vm1 = &ctx.pair_groups[ov_vm1_idx];
                    if !should_prune(
                        mul_ub_admissible(
                            mul_ub_admissible(e0.quote_ub_f64, g_vm1.top_ub_f64),
                            eff_ub2_m1,
                        ),
                        floor_break,
                    ) {
                        for &e1_pos in &g_vm1.edges {
                            if self.check_deadline() {
                                break;
                            }
                            let e1 = &ctx.active_overlays[e1_pos];
                            let p01 = mul_ub_admissible(e0.quote_ub_f64, e1.quote_ub_f64);
                            if should_prune(mul_ub_admissible(p01, eff_ub2_m1), floor_break) {
                                break;
                            }
                            if !ctx.overlay_allowed_after_root(e1.idx, e1.role, e0.idx) {
                                continue;
                            }
                            if edge_conflicts_with_path(
                                &ctx.session,
                                e1.idx,
                                e1.pool,
                                e1.has_extra_resources,
                                &[e0.idx],
                                &[e0.pool],
                                e0.has_extra_resources,
                                ctx.allow_repeated_pools,
                            ) {
                                continue;
                            }
                            expand_m2(
                                self,
                                e1.idx,
                                e1.pool,
                                e1.has_extra_resources,
                                e1.role,
                                e1.is_protocol,
                                p01,
                                &mut floor_break,
                            );
                        }
                    }
                }
                if let Some(span_vm1) = base_vm1_opt {
                    if !should_prune(
                        mul_ub_admissible(
                            mul_ub_admissible(e0.quote_ub_f64, span_vm1.ub1_f64),
                            eff_ub2_m1,
                        ),
                        floor_break,
                    ) {
                        for be1 in ctx.table.span_edges(span_vm1) {
                            if self.check_deadline() {
                                break;
                            }
                            let p01 = mul_ub_admissible(e0.quote_ub_f64, be1.ratio_f64);
                            if should_prune(mul_ub_admissible(p01, eff_ub2_m1), floor_break) {
                                break;
                            }
                            if ctx.is_base_masked(be1.edge_idx) {
                                continue;
                            }
                            if edge_conflicts_with_path(
                                &ctx.session,
                                be1.edge_idx,
                                be1.pool,
                                be1.has_extra_resources,
                                &[e0.idx],
                                &[e0.pool],
                                e0.has_extra_resources,
                                ctx.allow_repeated_pools,
                            ) {
                                continue;
                            }
                            expand_m2(
                                self,
                                be1.edge_idx,
                                be1.pool,
                                be1.has_extra_resources,
                                0,
                                be1.is_protocol,
                                p01,
                                &mut floor_break,
                            );
                        }
                    }
                }
            }
            self.scratch_m2 = m2_cands;
        }
    }

    // -------------------------------------------------------------------------
    // Phase 4: Exact 5-hop & 6-hop Factored B&B (ONLY when `max_hops >= 5`)
    // -------------------------------------------------------------------------
    fn run_deep_hop_edge(
        &mut self,
        g_idx: usize,
        e0_pos: usize,
        total_hops: usize,
        deep_u: &DeepTargetBounds,
    ) {
        let ctx = self.ctx;
        if ctx.max_hops < total_hops || !(5..=6).contains(&total_hops) || self.check_deadline() {
            return;
        }
        let g = &ctx.pair_groups[g_idx];
        let u = g.from;
        let v = g.to;
        let e0 = &ctx.active_overlays[e0_pos];
        if !ctx.is_root_overlay(e0.role) || !ctx.root_can_reach_required_roles(e0_pos, e0.role) {
            return;
        }
        let mut must_close_proto = false;
        if u == v && !ctx.allow_repeated_tokens {
            if !ctx.allow_protocol_repeats {
                return;
            }
            if !e0.is_protocol {
                if !deep_u.proto.has_proto_close {
                    return;
                }
                let proto_tail = deep_u.eff_proto_ub_for_rem(ctx, v, u, total_hops - 1);
                if proto_tail <= 0.0
                    || should_prune(
                        mul_ub_admissible(e0.quote_ub_f64, proto_tail),
                        self.break_floor_for_hops(total_hops),
                    )
                {
                    return;
                }
                must_close_proto = true;
            }
        }
        let uv_funded =
            ctx.funding_empty || ctx.funding_set.contains(&u) || ctx.funding_set.contains(&v);
        let target_has_in_ov = ctx.has_in_ov(u);

        let mut path_edges = [0u32; 6];
        let mut path_pools = [0u32; 6];
        let mut path_tokens = [0u32; 6];
        path_edges[0] = e0.idx;
        path_pools[0] = e0.pool;
        path_tokens[0] = u;
        path_tokens[1] = v;

        let mut scratch = std::mem::replace(
            &mut self.deep_scratch,
            std::array::from_fn(|_| Vec::new()),
        );
        self.dfs_deep_rec(
            &mut scratch[..total_hops - 2],
            deep_u,
            v,
            u,
            target_has_in_ov,
            e0.idx,
            1,
            total_hops,
            &mut path_edges,
            &mut path_pools,
            &mut path_tokens,
            e0.has_extra_resources,
            e0.role,
            u8::from(e0.is_protocol),
            must_close_proto,
            u == v,
            uv_funded,
            e0.quote_ub_f64,
        );
        self.deep_scratch = scratch;
    }

    #[allow(clippy::too_many_arguments)]
    fn dfs_deep_rec(
        &mut self,
        scratch: &mut [Vec<DeepSuccessor>],
        deep_u: &DeepTargetBounds,
        curr: u32,
        target_u: u32,
        target_has_in_ov: bool,
        root_ov_idx: u32,
        depth: usize,
        total_hops: usize,
        path_edges: &mut [u32; 6],
        path_pools: &mut [u32; 6],
        path_tokens: &mut [u32; 6],
        path_has_extra: bool,
        path_role: u8,
        path_proto_mask: u8,
        must_close_proto: bool,
        has_token_repeat: bool,
        already_funded: bool,
        prefix_f: f64,
    ) {
        if self.check_deadline() {
            return;
        }
        let ctx = self.ctx;
        let rem = total_hops - depth;
        if rem == 1 {
            if !already_funded {
                return;
            }
            self.close_final_hop(
                curr,
                target_u,
                root_ov_idx,
                &path_edges[..depth],
                &path_pools[..depth],
                path_has_extra,
                path_role,
                path_proto_mask != 0,
                must_close_proto,
                has_token_repeat,
                prefix_f,
                total_hops,
                None,
                target_has_in_ov,
            );
            return;
        }

        let floor_break = self.break_floor_for_hops(total_hops);
        if must_close_proto {
            if !deep_u.proto.has_proto_close {
                return;
            }
            let proto_cur = deep_u.eff_proto_ub_for_rem(ctx, curr, target_u, rem);
            if proto_cur <= 0.0
                || should_prune(mul_ub_admissible(prefix_f, proto_cur), floor_break)
            {
                return;
            }
        }
        let strict_no_repeat = !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats;
        let proto_no_self = !ctx.allow_repeated_tokens;
        let curr_has_out_ov = ctx.has_out_ov(curr);
        let entering_is_proto = (path_proto_mask & (1u8 << (depth - 1))) != 0;

        let Some((row, rest)) = scratch.split_last_mut() else {
            return;
        };
        let slot = ctx.table.dense_out_slot_of(curr) as usize;
        let cands: &[DeepSuccessor] = if must_close_proto {
            if !populate_deep_successors_proto(
                ctx,
                deep_u,
                curr,
                target_u,
                rem,
                prefix_f,
                floor_break,
                row,
            ) {
                self.local_deadline_hit = true;
                return;
            }
            row.as_slice()
        } else {
            match deep_u.successors.get(slot) {
                Some(rows) => {
                    // Theorem 2: slot 1 (`rem == 3`, `!entering_is_proto`) uses `u2.get_avoiding(curr)`
                    // whenever `!pair_has_proto(nxt, curr)`; slot 4 handles `entering_is_proto` or
                    // `allow_repeated_tokens`.
                    let row_idx = if rem == 3
                        && (ctx.allow_repeated_tokens
                            || (entering_is_proto && ctx.allow_protocol_repeats))
                    {
                        4
                    } else {
                        rem - 2
                    };
                    let row_entering_proto = row_idx == 4;
                    let hub_bit = 1u32 << slot;
                    let row_bit = 1u8 << row_idx;
                    let is_clean = (deep_u.target_row_clean_mask & row_bit) != 0
                        && (deep_u.dense_hub_has_out_ov_mask & hub_bit) == 0
                        && ctx.out_ov_dead_ends.is_empty()
                        && (row_idx != 1
                            || !ctx.allow_protocol_repeats
                            || (deep_u.dense_hub_has_in_proto_ov_mask & hub_bit) == 0);
                    if is_clean {
                        // Direct block-level pre-sorted `base_successors` reuse: ZERO per-frame
                        // `OnceLock`, ZERO per-frame allocation, ZERO HashMap lookups!
                        let base_cell = &deep_u.base.base_successors[slot][row_idx];
                        if let Some(base_row_box) = base_cell.row.get() {
                            base_row_box.as_ref()
                        } else {
                            let hits = base_cell
                                .hits
                                .fetch_add(1, AtomicOrdering::Relaxed)
                                .wrapping_add(1);
                            if hits < 2 && prefix_f.is_finite() && floor_break > 0.0 {
                                if !populate_deep_successors(
                                    ctx,
                                    deep_u,
                                    curr,
                                    target_u,
                                    rem,
                                    false,
                                    prefix_f,
                                    floor_break,
                                    row_entering_proto,
                                    row,
                                ) {
                                    self.local_deadline_hit = true;
                                    return;
                                }
                                row.as_slice()
                            } else {
                                deep_u.base.get_or_init_base_successors(
                                    &ctx.table, target_u, curr, slot, row_idx,
                                )
                            }
                        }
                    } else {
                        let adaptive_row = &rows[row_idx];
                        // Fast hot path: ONE atomic load, ZERO inner-loop branches!
                        if let Some(cache_state) = adaptive_row.cached.get() {
                            match cache_state {
                                AdaptiveRowCache::UseBaseDirect => deep_u.base.base_successors
                                    [slot][row_idx]
                                    .row
                                    .get()
                                    .map_or(&[], Box::as_ref),
                                AdaptiveRowCache::Owned(boxed) => boxed.as_ref(),
                            }
                        } else {
                            let hits = adaptive_row
                                .hits
                                .fetch_add(1, AtomicOrdering::Relaxed)
                                .wrapping_add(1);
                            let existing_base_opt =
                                if (deep_u.target_row_sparse_mask & row_bit) != 0 {
                                    deep_u.base.base_successors[slot][row_idx]
                                        .row
                                        .get()
                                        .map(Box::as_ref)
                                } else {
                                    None
                                };
                            // Adaptive promotion threshold:
                            // - When block-level `base_row` ALREADY exists: hits 1..3 execute an
                            //   O(log N + d) zero-alloc low-hit merge (~200ns!) and promote to
                            //   per-frame `OnceLock` at hit 4 (`ADAPTIVE_ROW_PROMOTE_HITS`).
                            // - When `base_row` is not yet built (cold frame / dense delta): hit 1
                            //   uses fast `floor_break`-pruned scan (zero wasted full sort on 1-hit
                            //   hubs), and hit 2 promotes immediately (avoiding 3x redundant scans!).
                            if let Some(base_row) = existing_base_opt {
                                if hits < ADAPTIVE_ROW_PROMOTE_HITS
                                    && prefix_f.is_finite()
                                    && floor_break > 0.0
                                {
                                    match merge_base_with_dirty_successors_low_hit(
                                        ctx,
                                        deep_u,
                                        base_row,
                                        curr,
                                        target_u,
                                        rem,
                                        row_idx,
                                        prefix_f,
                                        floor_break,
                                        &mut self.scratch_dirty_succ,
                                        &mut self.scratch_seen,
                                        row,
                                    ) {
                                        LowHitMerge::Abort => {
                                            self.local_deadline_hit = true;
                                            return;
                                        }
                                        LowHitMerge::BasePrefix(k) => &base_row[..k],
                                        LowHitMerge::MergedInScratch => row.as_slice(),
                                    }
                                } else {
                                    let cache_state = adaptive_row.cached.get_or_init(|| {
                                        if (deep_u.target_row_full_merge_mask & row_bit) != 0 {
                                            if let Some(merged_opt) =
                                                merge_base_with_dirty_successors_full(
                                                    ctx, deep_u, base_row, curr, target_u, rem,
                                                    row_idx,
                                                )
                                            {
                                                match merged_opt {
                                                    None => return AdaptiveRowCache::UseBaseDirect,
                                                    Some(out) => {
                                                        let boxed = out.into_boxed_slice();
                                                        let _ = ctx.charge_mem(
                                                            boxed.len()
                                                                * std::mem::size_of::<
                                                                    DeepSuccessor,
                                                                >(),
                                                        );
                                                        return AdaptiveRowCache::Owned(boxed);
                                                    }
                                                }
                                            } else {
                                                return AdaptiveRowCache::Owned(Box::default());
                                            }
                                        }
                                        let mut out = Vec::new();
                                        if !populate_deep_successors(
                                            ctx,
                                            deep_u,
                                            curr,
                                            target_u,
                                            rem,
                                            true,
                                            1.0,
                                            0.0,
                                            row_entering_proto,
                                            &mut out,
                                        ) {
                                            return AdaptiveRowCache::Owned(Box::default());
                                        }
                                        let boxed = out.into_boxed_slice();
                                        let _ = ctx.charge_mem(
                                            boxed.len() * std::mem::size_of::<DeepSuccessor>(),
                                        );
                                        AdaptiveRowCache::Owned(boxed)
                                    });
                                    match cache_state {
                                        AdaptiveRowCache::UseBaseDirect => base_row,
                                        AdaptiveRowCache::Owned(boxed) => boxed.as_ref(),
                                    }
                                }
                            } else if hits < 2 && prefix_f.is_finite() && floor_break > 0.0 {
                                if !populate_deep_successors(
                                    ctx,
                                    deep_u,
                                    curr,
                                    target_u,
                                    rem,
                                    false,
                                    prefix_f,
                                    floor_break,
                                    row_entering_proto,
                                    row,
                                ) {
                                    self.local_deadline_hit = true;
                                    return;
                                }
                                row.as_slice()
                            } else {
                                let cache_state = adaptive_row.cached.get_or_init(|| {
                                    if (deep_u.target_row_full_merge_mask & row_bit) != 0 {
                                        let base_row = deep_u.base.get_or_init_base_successors(
                                            &ctx.table,
                                            target_u,
                                            curr,
                                            slot,
                                            row_idx,
                                        );
                                        if let Some(merged_opt) =
                                            merge_base_with_dirty_successors_full(
                                                ctx, deep_u, base_row, curr, target_u, rem,
                                                row_idx,
                                            )
                                        {
                                            match merged_opt {
                                                None => return AdaptiveRowCache::UseBaseDirect,
                                                Some(out) => {
                                                    let boxed = out.into_boxed_slice();
                                                    let _ = ctx.charge_mem(
                                                        boxed.len()
                                                            * std::mem::size_of::<DeepSuccessor>(),
                                                    );
                                                    return AdaptiveRowCache::Owned(boxed);
                                                }
                                            }
                                        } else {
                                            return AdaptiveRowCache::Owned(Box::default());
                                        }
                                    }
                                    let mut out = Vec::new();
                                    if !populate_deep_successors(
                                        ctx,
                                        deep_u,
                                        curr,
                                        target_u,
                                        rem,
                                        true,
                                        1.0,
                                        0.0,
                                        row_entering_proto,
                                        &mut out,
                                    ) {
                                        return AdaptiveRowCache::Owned(Box::default());
                                    }
                                    let boxed = out.into_boxed_slice();
                                    let _ = ctx.charge_mem(
                                        boxed.len() * std::mem::size_of::<DeepSuccessor>(),
                                    );
                                    AdaptiveRowCache::Owned(boxed)
                                });
                                match cache_state {
                                    AdaptiveRowCache::UseBaseDirect => deep_u.base.base_successors
                                        [slot][row_idx]
                                        .row
                                        .get()
                                        .map_or(&[], Box::as_ref),
                                    AdaptiveRowCache::Owned(boxed) => boxed.as_ref(),
                                }
                            }
                        }
                    }
                }
                None => {
                    if !populate_deep_successors(
                        ctx,
                        deep_u,
                        curr,
                        target_u,
                        rem,
                        false,
                        prefix_f,
                        floor_break,
                        entering_is_proto,
                        row,
                    ) {
                        self.local_deadline_hit = true;
                        return;
                    }
                    row.as_slice()
                }
            }
        };

        let step_bit = 1u8 << depth;
        for &(nxt, base_pair_idx, upper, tail_ub) in cands {
            if self.check_deadline() {
                return;
            }
            let cur_floor = self.break_floor_for_hops(total_hops);
            if should_prune(mul_ub_admissible(prefix_f, upper), cur_floor) {
                break;
            }
            if rem == 2 && !already_funded && !ctx.funding_set.contains(&nxt) {
                continue;
            }
            // Theorem 1 (`a == 0`, closing requirement): if an earlier non-protocol edge entered
            // `target_u`, the closing edge `nxt -> target_u` MUST be protocol!
            if rem == 2 && must_close_proto && !ctx.pair_has_proto(nxt, target_u) {
                continue;
            }
            let mut require_proto_step = false;
            let mut set_close_proto_if_non_proto = false;
            let mut next_rep = has_token_repeat;
            if strict_no_repeat {
                if path_tokens[..=depth].contains(&nxt) {
                    continue;
                }
            } else if proto_no_self {
                if nxt == curr || (rem == 2 && nxt == target_u) {
                    continue;
                }
                // Token can appear at most twice in protocol-repeat cycles (`is_protocol_repeat_eligible_closure`).
                let mut repeat_pos: Option<usize> = None;
                let mut cnt = 0u32;
                for (idx, &t) in path_tokens[..=depth].iter().enumerate() {
                    if t == nxt {
                        cnt += 1;
                        if repeat_pos.is_none() {
                            repeat_pos = Some(idx);
                        }
                    }
                }
                if cnt >= 2 {
                    continue;
                }
                if let Some(a) = repeat_pos {
                    next_rep = true;
                    if a == 0 {
                        // Theorem 1 (`a == 0`, `nxt == target_u`): at least one of `curr -> target_u`
                        // or the closing edge `e_{k-1} -> target_u` must be protocol. If `target_u`
                        // has NO live base or overlay incoming protocol edge (`!has_proto_close`),
                        // neither can be protocol -> prune immediately (`P1-Exact`)!
                        if !deep_u.proto.has_proto_close {
                            continue;
                        }
                        set_close_proto_if_non_proto = true;
                    } else if (path_proto_mask & (1u8 << (a - 1))) == 0 {
                        // Theorem 1 (`1 <= a <= depth`): entering edge `e_{a-1}` was NOT protocol ->
                        // ONLY protocol edges `curr -> nxt` are legal!
                        require_proto_step = true;
                    }
                }
            } else if !next_rep {
                next_rep = path_tokens[..=depth].contains(&nxt);
            }

            // P1-Exact: When `nxt == target_u` (`set_close_proto_if_non_proto`), non-protocol edges
            // entering `target_u` must close via a protocol edge in `rem - 1` hops. Hoist the exact
            // `proto_rem_tail` ONCE outside both overlay and base edge loops so dead `WETH -> DEX -> WETH`
            // spans prune in O(1) without expanding any edges or recursing!
            let proto_rem_tail = if set_close_proto_if_non_proto && !must_close_proto {
                deep_u.eff_proto_ub_for_rem(ctx, nxt, target_u, rem - 1)
            } else {
                tail_ub
            };

            let next_funded = already_funded || ctx.funding_set.contains(&nxt);
            path_tokens[depth + 1] = nxt;

            if curr_has_out_ov && ctx.has_in_ov(nxt) {
                if let Some(&ov_g_idx) = ctx.group_by_pair.get(&pair_key(curr, nxt)) {
                    let g_ov = &ctx.pair_groups[ov_g_idx];
                    let eff_group_tail = if set_close_proto_if_non_proto
                        && !must_close_proto
                        && !g_ov.any_proto
                    {
                        proto_rem_tail
                    } else {
                        tail_ub
                    };
                    if (!require_proto_step || g_ov.any_proto)
                        && eff_group_tail > 0.0
                        && !should_prune(
                            mul_ub_admissible(
                                mul_ub_admissible(prefix_f, g_ov.top_ub_f64),
                                eff_group_tail,
                            ),
                            cur_floor,
                        )
                    {
                        for &ov_pos in &g_ov.edges {
                            if self.check_deadline() {
                                return;
                            }
                            let ov = &ctx.active_overlays[ov_pos];
                            let next_f = mul_ub_admissible(prefix_f, ov.quote_ub_f64);
                            let edge_floor = self.break_floor_for_hops(total_hops);
                            if should_prune(mul_ub_admissible(next_f, tail_ub), edge_floor) {
                                break;
                            }
                            if require_proto_step && !ov.is_protocol {
                                continue;
                            }
                            if set_close_proto_if_non_proto
                                && !must_close_proto
                                && !ov.is_protocol
                                && (proto_rem_tail <= 0.0
                                    || should_prune(
                                        mul_ub_admissible(next_f, proto_rem_tail),
                                        edge_floor,
                                    ))
                            {
                                continue;
                            }
                            if !ctx.overlay_allowed_after_root(ov.idx, ov.role, root_ov_idx) {
                                continue;
                            }
                            if edge_conflicts_with_path(
                                &ctx.session,
                                ov.idx,
                                ov.pool,
                                ov.has_extra_resources,
                                &path_edges[..depth],
                                &path_pools[..depth],
                                path_has_extra,
                                ctx.allow_repeated_pools,
                            ) {
                                continue;
                            }
                            path_edges[depth] = ov.idx;
                            path_pools[depth] = ov.pool;
                            let next_proto_mask = if ov.is_protocol {
                                path_proto_mask | step_bit
                            } else {
                                path_proto_mask
                            };
                            let next_must_close_proto = must_close_proto
                                || (set_close_proto_if_non_proto && !ov.is_protocol);
                            self.dfs_deep_rec(
                                rest,
                                deep_u,
                                nxt,
                                target_u,
                                target_has_in_ov,
                                root_ov_idx,
                                depth + 1,
                                total_hops,
                                path_edges,
                                path_pools,
                                path_tokens,
                                path_has_extra || ov.has_extra_resources,
                                path_role | ov.role,
                                next_proto_mask,
                                next_must_close_proto,
                                next_rep,
                                next_funded,
                                next_f,
                            );
                        }
                    }
                }
            }

            let base_span = if base_pair_idx < BASE_PAIR_FALLBACK {
                Some(ctx.table.out_pairs[base_pair_idx as usize].span)
            } else if base_pair_idx == BASE_PAIR_NONE {
                None
            } else {
                ctx.table.pair_span(curr, nxt)
            };
            if let Some(span) = base_span {
                let eff_span_tail =
                    if set_close_proto_if_non_proto && !must_close_proto && !span.has_proto {
                        proto_rem_tail
                    } else {
                        tail_ub
                    };
                if (!require_proto_step || span.has_proto)
                    && eff_span_tail > 0.0
                    && !should_prune(
                        mul_ub_admissible(mul_ub_admissible(prefix_f, span.ub1_f64), eff_span_tail),
                        self.break_floor_for_hops(total_hops),
                    )
                {
                    for be in ctx.table.span_edges(span) {
                        if self.check_deadline() {
                            return;
                        }
                        let next_f = mul_ub_admissible(prefix_f, be.ratio_f64);
                        let edge_floor = self.break_floor_for_hops(total_hops);
                        if should_prune(mul_ub_admissible(next_f, tail_ub), edge_floor) {
                            break;
                        }
                        if require_proto_step && !be.is_protocol {
                            continue;
                        }
                        if set_close_proto_if_non_proto
                            && !must_close_proto
                            && !be.is_protocol
                            && (proto_rem_tail <= 0.0
                                || should_prune(
                                    mul_ub_admissible(next_f, proto_rem_tail),
                                    edge_floor,
                                ))
                        {
                            continue;
                        }
                        if ctx.is_base_masked(be.edge_idx) {
                            continue;
                        }
                        if edge_conflicts_with_path(
                            &ctx.session,
                            be.edge_idx,
                            be.pool,
                            be.has_extra_resources,
                            &path_edges[..depth],
                            &path_pools[..depth],
                            path_has_extra,
                            ctx.allow_repeated_pools,
                        ) {
                            continue;
                        }
                        path_edges[depth] = be.edge_idx;
                        path_pools[depth] = be.pool;
                        let next_proto_mask = if be.is_protocol {
                            path_proto_mask | step_bit
                        } else {
                            path_proto_mask
                        };
                        let next_must_close_proto = must_close_proto
                            || (set_close_proto_if_non_proto && !be.is_protocol);
                        self.dfs_deep_rec(
                            rest,
                            deep_u,
                            nxt,
                            target_u,
                            target_has_in_ov,
                            root_ov_idx,
                            depth + 1,
                            total_hops,
                            path_edges,
                            path_pools,
                            path_tokens,
                            path_has_extra || be.has_extra_resources,
                            path_role,
                            next_proto_mask,
                            next_must_close_proto,
                            next_rep,
                            next_funded,
                            next_f,
                        );
                    }
                }
            }
        }
    }
}

/// Builds the full sorted block-level base-graph 2-hop middle-token bridge list `src -base-> m -base-> dst`
/// for caching inside `FrozenClosureTable::base_2hop_cache` (`C12.3C-1` `P2-6HopSafe`).
fn build_base_2hop_mids(table: &FrozenClosureTable, src: u32, dst: u32) -> Arc<[Mid2Cand]> {
    let base_out = table.live_out_pairs_of(src);
    let base_in = table.in_pairs_of(dst);
    let mut out: Vec<Mid2Cand> = Vec::with_capacity(base_out.len().min(base_in.len()).min(256));
    if base_out.len() <= base_in.len() {
        if let Some(in_row) = table.dense_in_row(dst) {
            for e in base_out {
                let m = e.to;
                let m_lid = table.live_tok_id(m);
                if m_lid == u32::MAX {
                    continue;
                }
                let idx = in_row[m_lid as usize];
                if idx == u32::MAX {
                    continue;
                }
                let s2 = table.in_pairs[idx as usize].span;
                let r1 = e.span.ub1_f64;
                let r2 = s2.ub1_f64;
                if r1 > 0.0 && r2 > 0.0 {
                    out.push((m, mul_ub_admissible(r1, r2), Some(e.span), Some(s2), r2));
                }
            }
        } else {
            for e in base_out {
                let m = e.to;
                if let Some(s2) = table.pair_span(m, dst) {
                    let r1 = e.span.ub1_f64;
                    let r2 = s2.ub1_f64;
                    if r1 > 0.0 && r2 > 0.0 {
                        out.push((m, mul_ub_admissible(r1, r2), Some(e.span), Some(s2), r2));
                    }
                }
            }
        }
    } else if let Some(out_row) = table.dense_out_row(src) {
        for e in base_in {
            let m = e.from;
            let m_lid = table.live_tok_id(m);
            if m_lid == u32::MAX {
                continue;
            }
            let idx = out_row[m_lid as usize];
            if idx == u32::MAX {
                continue;
            }
            let s1 = table.out_pairs[idx as usize].span;
            let r1 = s1.ub1_f64;
            let r2 = e.span.ub1_f64;
            if r1 > 0.0 && r2 > 0.0 {
                out.push((m, mul_ub_admissible(r1, r2), Some(s1), Some(e.span), r2));
            }
        }
    } else {
        for e in base_in {
            let m = e.from;
            if let Some(s1) = table.pair_span(src, m) {
                let r1 = s1.ub1_f64;
                let r2 = e.span.ub1_f64;
                if r1 > 0.0 && r2 > 0.0 {
                    out.push((m, mul_ub_admissible(r1, r2), Some(s1), Some(e.span), r2));
                }
            }
        }
    }
    out.sort_unstable_by(|a, b| cmp_ub_desc(a.1, b.1).then_with(|| a.0.cmp(&b.0)));
    Arc::from(out.into_boxed_slice())
}

/// Populates block-level pre-sorted pure base-graph successors for dense-out hub `curr` and
/// target `target_u` (`C12.3C-1` `P2-6HopSafe`), cached ONCE per block on `BaseDeepTargetBounds`.
fn populate_base_deep_successors(
    table: &FrozenClosureTable,
    base: &BaseDeepTargetBounds,
    curr: u32,
    target_u: u32,
    row_idx: usize,
) -> Box<[DeepSuccessor]> {
    let mut out: Vec<DeepSuccessor> = Vec::new();
    let curr_out_row = table.dense_out_row(curr);
    let live_out_curr = table.live_out_pairs_of(curr);
    let base_s = table.out_offsets.get(curr as usize).copied().unwrap_or(0) as usize;

    match row_idx {
        0 => {
            // `rem == 2`: `curr -base-> nxt -base-> target_u`
            let base_in_u = table.in_pairs_of(target_u);
            if base_in_u.len() < live_out_curr.len() {
                if let Some(row) = curr_out_row {
                    out.reserve(base_in_u.len().min(256));
                    for e in base_in_u {
                        let nxt = e.from;
                        let lid = table.live_tok_id(nxt);
                        if lid == u32::MAX {
                            continue;
                        }
                        let idx = row[lid as usize];
                        if idx == u32::MAX {
                            continue;
                        }
                        let r1 = table.out_pairs[idx as usize].span.ub1_f64;
                        let tail_ub = e.span.ub1_f64;
                        if r1 > 0.0 && tail_ub > 0.0 {
                            out.push((nxt, idx, mul_ub_admissible(r1, tail_ub), tail_ub));
                        }
                    }
                }
            } else if let Some(in_row) = table.dense_in_row(target_u) {
                out.reserve(live_out_curr.len().min(256));
                for (offset, e) in live_out_curr.iter().enumerate() {
                    let lid = table.live_tok_id(e.to);
                    if lid == u32::MAX {
                        continue;
                    }
                    let in_idx = in_row[lid as usize];
                    if in_idx == u32::MAX {
                        continue;
                    }
                    let r1 = e.span.ub1_f64;
                    let tail_ub = table.in_pairs[in_idx as usize].span.ub1_f64;
                    if r1 > 0.0 && tail_ub > 0.0 {
                        out.push((
                            e.to,
                            (base_s + offset) as u32,
                            mul_ub_admissible(r1, tail_ub),
                            tail_ub,
                        ));
                    }
                }
            } else {
                out.reserve(live_out_curr.len().min(256));
                for (offset, e) in live_out_curr.iter().enumerate() {
                    let r1 = e.span.ub1_f64;
                    let tail_ub = table.pair_ub1(e.to, target_u);
                    if r1 > 0.0 && tail_ub > 0.0 {
                        out.push((
                            e.to,
                            (base_s + offset) as u32,
                            mul_ub_admissible(r1, tail_ub),
                            tail_ub,
                        ));
                    }
                }
            }
        }
        1 | 4 => {
            // `rem == 3`: `curr -base-> nxt -base2-> target_u` using precomputed base `ub2[target_u]`
            let Some(pre) = table.precomputed_ub2.get(&target_u) else {
                return Box::default();
            };
            let use_any = row_idx == 4;
            let curr_has_base_in_proto =
                !use_any && table.allow_protocol_repeats && !table.proto_in_srcs_of(curr).is_empty();
            out.reserve(live_out_curr.len());
            for (offset, e) in live_out_curr.iter().enumerate() {
                let r1 = e.span.ub1_f64;
                if r1 <= 0.0 {
                    continue;
                }
                let ent = match pre {
                    PrecomputedUb2::Dense { entries, .. } => {
                        let lid = table.live_out_id(e.to);
                        if lid != u32::MAX {
                            entries[lid as usize]
                        } else {
                            Ub2Entry::default()
                        }
                    }
                    PrecomputedUb2::Sparse { entries, .. } => {
                        entries.get(&e.to).copied().unwrap_or_default()
                    }
                };
                let tail_ub = if use_any
                    || (curr_has_base_in_proto
                        && table.pair_span(e.to, curr).is_some_and(|s| s.has_proto))
                {
                    ent.best as f64
                } else {
                    ent.get_avoiding(curr)
                };
                if tail_ub > 0.0 {
                    out.push((
                        e.to,
                        (base_s + offset) as u32,
                        mul_ub_admissible(r1, tail_ub),
                        tail_ub,
                    ));
                }
            }
        }
        2 => {
            // `rem == 4`: `curr -base-> nxt -base3-> target_u`
            if base.max_base_ub3 > 0.0 {
                out.reserve(live_out_curr.len());
                for (offset, e) in live_out_curr.iter().enumerate() {
                    let r1 = e.span.ub1_f64;
                    if r1 <= 0.0 {
                        continue;
                    }
                    let tail_ub = base.ub3_of(table, e.to);
                    if tail_ub > 0.0 {
                        out.push((
                            e.to,
                            (base_s + offset) as u32,
                            mul_ub_admissible(r1, tail_ub),
                            tail_ub,
                        ));
                    }
                }
            }
        }
        3 => {
            // `rem == 5`: `curr -base-> nxt -base4-> target_u`
            if base.max_base_ub4 > 0.0 && base.base_ub4.is_some() {
                out.reserve(live_out_curr.len());
                for (offset, e) in live_out_curr.iter().enumerate() {
                    let r1 = e.span.ub1_f64;
                    if r1 <= 0.0 {
                        continue;
                    }
                    let tail_ub = base.ub4_of(table, e.to);
                    if tail_ub > 0.0 {
                        out.push((
                            e.to,
                            (base_s + offset) as u32,
                            mul_ub_admissible(r1, tail_ub),
                            tail_ub,
                        ));
                    }
                }
            }
        }
        _ => return Box::default(),
    }

    out.sort_unstable_by(|a, b| {
        cmp_ub_desc(a.2, b.2)
            .then_with(|| a.0.cmp(&b.0))
            .then_with(|| a.1.cmp(&b.1))
    });
    out.into_boxed_slice()
}

enum LowHitMerge {
    Abort,
    BasePrefix(usize),
    MergedInScratch,
}

/// Collects ONLY the frame-dirty successors `(nxt, pair_idx, upper, tail_ub)` for dense hub `curr`
/// relative to block-level `base_row`, deduplicated in `seen_dirty`.
#[allow(clippy::too_many_arguments)]
fn collect_dirty_over_base(
    ctx: &ClosureQueryCtx,
    deep_u: &DeepTargetBounds,
    curr: u32,
    target_u: u32,
    rem: usize,
    row_idx: usize,
    full: bool,
    prefix_f: f64,
    floor_break: f64,
    dirty: &mut Vec<DeepSuccessor>,
    seen_dirty: &mut FxHashSet<u32>,
) -> bool {
    let curr_has_out_ov = ctx.has_out_ov(curr);
    let curr_out_row = ctx.table.dense_out_row(curr);
    let ub2_u = if rem == 3 {
        ctx.ub2_by_target.get(&target_u)
    } else {
        None
    };
    let entering_is_proto = row_idx == 4;
    let curr_has_in_proto = rem == 3 && ctx.token_has_in_proto(curr);

    let exact_r1_and_idx = |nxt: u32| -> (f64, u32) {
        let (base_r1, pair_idx) = if let Some(row) = curr_out_row {
            let lid = ctx.table.live_tok_id(nxt);
            if lid != u32::MAX {
                let idx = row[lid as usize];
                if idx != u32::MAX {
                    (ctx.table.out_pairs[idx as usize].span.ub1_f64, idx)
                } else {
                    (0.0, BASE_PAIR_NONE)
                }
            } else {
                (0.0, BASE_PAIR_NONE)
            }
        } else if let Some(sp) = ctx.table.pair_span(curr, nxt) {
            (sp.ub1_f64, BASE_PAIR_FALLBACK)
        } else {
            (0.0, BASE_PAIR_NONE)
        };
        if curr_has_out_ov && ctx.has_in_ov(nxt) {
            if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(curr, nxt)) {
                let ov = ctx.pair_groups[g_idx].top_ub_f64;
                let r1 = if !base_r1.is_finite() || !ov.is_finite() {
                    f64::INFINITY
                } else {
                    base_r1.max(ov)
                };
                return (r1, pair_idx);
            }
        }
        (base_r1, pair_idx)
    };

    let next_tail_ub = |nxt: u32| -> f64 {
        match rem - 1 {
            1 => ctx.frame_ub1(nxt, target_u),
            2 => ub2_u.map_or(0.0, |u2| {
                let forbid_curr = !ctx.allow_repeated_tokens
                    && (!ctx.allow_protocol_repeats
                        || (!entering_is_proto
                            && (!curr_has_in_proto || !ctx.pair_has_proto(nxt, curr))));
                if forbid_curr {
                    u2.get_avoiding(ctx, nxt, curr)
                } else {
                    u2.get_any(ctx, nxt)
                }
            }),
            3 => deep_u.eff_ub3(&ctx.table, nxt),
            4 => deep_u.eff_ub4(&ctx.table, nxt),
            _ => f64::INFINITY,
        }
    };

    let mut consider = |nxt: u32| {
        if seen_dirty.contains(&nxt) {
            return;
        }
        let (r1, pair_idx) = exact_r1_and_idx(nxt);
        if r1 <= 0.0 {
            return;
        }
        let tail_ub = next_tail_ub(nxt);
        if tail_ub <= 0.0 {
            return;
        }
        let upper = mul_ub_admissible(r1, tail_ub);
        if full || !should_prune(mul_ub_admissible(prefix_f, upper), floor_break) {
            seen_dirty.insert(nxt);
            dirty.push((nxt, pair_idx, upper, tail_ub));
        }
    };

    // 1. Outgoing overlay edges of `curr` and dead-end tokens that gained outgoing overlays.
    if let Some(groups) = ctx.out_ov_groups_by_token.get(&curr) {
        for &idx in groups {
            consider(ctx.pair_groups[idx].to);
        }
    }
    for &m in &ctx.out_ov_dead_ends {
        consider(m);
    }

    // 2. Frame-dirty tail sources for `rem - 1`.
    match row_idx {
        0 => {
            if let Some(in_gs) = ctx.in_ov_groups_by_token.get(&target_u) {
                for &g_idx in in_gs {
                    consider(ctx.pair_groups[g_idx].from);
                }
            }
        }
        1 | 4 => {
            if let Some(u2) = ub2_u {
                let max_out_curr = ctx.frame_max_any_out_ub1(curr);
                for (&nxt, pe) in &u2.ov_patch {
                    if !full
                        && should_prune(
                            mul_ub_admissible(
                                prefix_f,
                                mul_ub_admissible(max_out_curr, pe.best as f64),
                            ),
                            floor_break,
                        )
                    {
                        continue;
                    }
                    consider(nxt);
                }
                if row_idx == 1 && ctx.allow_protocol_repeats && ctx.has_in_ov(curr) {
                    if let Some(in_gs) = ctx.in_ov_groups_by_token.get(&curr) {
                        for &g_idx in in_gs {
                            let g = &ctx.pair_groups[g_idx];
                            if g.any_proto {
                                consider(g.from);
                            }
                        }
                    }
                }
                if !u2.mega_in_ov.is_empty() && !full {
                    let can_early_break =
                        prefix_f.is_finite() && max_out_curr.is_finite() && floor_break > 0.0;
                    let mut ticks = 0u32;
                    for &(m2, r2, _, _) in &u2.mega_in_ov {
                        if r2 <= 0.0 {
                            continue;
                        }
                        let factor =
                            mul_ub_admissible(prefix_f, mul_ub_admissible(max_out_curr, r2));
                        for e in ctx.table.in_pairs_of(m2) {
                            ticks = ticks.wrapping_add(1);
                            if (ticks & 127) == 0
                                && (ctx.is_aborted_flags()
                                    || ((ticks & 511) == 0 && ctx.check_deadline_now()))
                            {
                                return false;
                            }
                            if can_early_break
                                && e.span.ub1_f64.is_finite()
                                && should_prune(
                                    mul_ub_admissible(factor, e.span.ub1_f64),
                                    floor_break,
                                )
                            {
                                break;
                            }
                            consider(e.from);
                        }
                    }
                }
            }
        }
        2 => {
            if let Some(dmap) = deep_u.delta_ub3.sparse_map() {
                for &nxt in dmap.keys() {
                    consider(nxt);
                }
            }
        }
        3 => {
            if let Some(dmap) = deep_u.delta_ub4.as_ref().and_then(DeltaBounds::sparse_map) {
                for &nxt in dmap.keys() {
                    consider(nxt);
                }
            }
        }
        _ => {}
    }

    !ctx.is_aborted_flags()
}

/// Linear O(k + d) two-pointer merge of pre-sorted `base_slice` (skipping entries superseded by
/// `dirty`) and sorted `dirty` into `out` — ZERO `O(N log N)` full re-sort, using a 1-cycle
/// 64-bit bloom mask (and zero-hash register scan when `dirty.len() <= 8`)!
#[inline]
fn linear_merge_base_and_dirty(
    base_slice: &[DeepSuccessor],
    dirty: &[DeepSuccessor],
    seen_dirty: &FxHashSet<u32>,
    out: &mut Vec<DeepSuccessor>,
) {
    out.clear();
    out.reserve(base_slice.len() + dirty.len());
    let mut dirty_bloom = 0u64;
    let small_dirty = dirty.len() <= 8;
    let mut small_toks = [u32::MAX; 8];
    for (idx, d) in dirty.iter().enumerate() {
        dirty_bloom |= 1u64 << (d.0 & 63);
        if small_dirty {
            small_toks[idx] = d.0;
        }
    }
    let small_slice = &small_toks[..dirty.len().min(8)];
    let is_dirty_tok = |tok: u32| -> bool {
        if (dirty_bloom & (1u64 << (tok & 63))) == 0 {
            return false;
        }
        if small_dirty {
            small_slice.contains(&tok)
        } else {
            seen_dirty.contains(&tok)
        }
    };
    let mut i = 0usize;
    let mut j = 0usize;
    let bn = base_slice.len();
    let dn = dirty.len();
    while i < bn || j < dn {
        while i < bn && is_dirty_tok(base_slice[i].0) {
            i += 1;
        }
        if i >= bn {
            out.extend_from_slice(&dirty[j..]);
            break;
        }
        if j >= dn {
            for &be in &base_slice[i..] {
                if !is_dirty_tok(be.0) {
                    out.push(be);
                }
            }
            break;
        }
        let be = base_slice[i];
        let de = dirty[j];
        let ord = cmp_ub_desc(be.2, de.2)
            .then_with(|| be.0.cmp(&de.0))
            .then_with(|| be.1.cmp(&de.1));
        if ord != Ordering::Greater {
            out.push(be);
            i += 1;
        } else {
            out.push(de);
            j += 1;
        }
    }
}

/// Low-hit (`hits < 4`) `floor_break`-pruned merge against block-level pre-sorted `base_row`:
/// returns `BasePrefix(k)` zero-copy when no dirty entry survives `floor_break`!
/// Reuses per-worker `dirty` and `seen_dirty` scratch buffers (ZERO per-call heap allocations).
#[allow(clippy::too_many_arguments)]
fn merge_base_with_dirty_successors_low_hit(
    ctx: &ClosureQueryCtx,
    deep_u: &DeepTargetBounds,
    base_row: &[DeepSuccessor],
    curr: u32,
    target_u: u32,
    rem: usize,
    row_idx: usize,
    prefix_f: f64,
    floor_break: f64,
    dirty: &mut Vec<DeepSuccessor>,
    seen_dirty: &mut FxHashSet<u32>,
    out: &mut Vec<DeepSuccessor>,
) -> LowHitMerge {
    let k = if prefix_f.is_finite() && floor_break > 0.0 {
        base_row.partition_point(|e| !should_prune(mul_ub_admissible(prefix_f, e.2), floor_break))
    } else {
        base_row.len()
    };
    dirty.clear();
    seen_dirty.clear();
    if !collect_dirty_over_base(
        ctx,
        deep_u,
        curr,
        target_u,
        rem,
        row_idx,
        false,
        prefix_f,
        floor_break,
        dirty,
        seen_dirty,
    ) {
        out.clear();
        return LowHitMerge::Abort;
    }
    if dirty.is_empty() {
        return LowHitMerge::BasePrefix(k);
    }
    dirty.sort_unstable_by(|a, b| {
        cmp_ub_desc(a.2, b.2)
            .then_with(|| a.0.cmp(&b.0))
            .then_with(|| a.1.cmp(&b.1))
    });
    linear_merge_base_and_dirty(&base_row[..k], dirty, seen_dirty, out);
    LowHitMerge::MergedInScratch
}

/// Hit-4 `OnceLock` promotion merge against block-level pre-sorted `base_row`:
/// returns `Some(None)` (`UseBaseDirect`, zero copy!) when `dirty` is empty, `Some(Some(vec))`
/// via O(N + d log d) linear merge when dirty entries exist, or `None` on abort.
#[allow(clippy::too_many_arguments)]
fn merge_base_with_dirty_successors_full(
    ctx: &ClosureQueryCtx,
    deep_u: &DeepTargetBounds,
    base_row: &[DeepSuccessor],
    curr: u32,
    target_u: u32,
    rem: usize,
    row_idx: usize,
) -> Option<Option<Vec<DeepSuccessor>>> {
    let mut dirty: Vec<DeepSuccessor> = Vec::new();
    let mut seen_dirty: FxHashSet<u32> = FxHashSet::default();
    if !collect_dirty_over_base(
        ctx,
        deep_u,
        curr,
        target_u,
        rem,
        row_idx,
        true,
        1.0,
        0.0,
        &mut dirty,
        &mut seen_dirty,
    ) {
        return None;
    }
    if dirty.is_empty() {
        return Some(None);
    }
    dirty.sort_unstable_by(|a, b| {
        cmp_ub_desc(a.2, b.2)
            .then_with(|| a.0.cmp(&b.0))
            .then_with(|| a.1.cmp(&b.1))
    });
    let mut out = Vec::with_capacity(base_row.len() + dirty.len());
    linear_merge_base_and_dirty(base_row, &dirty, &seen_dirty, &mut out);
    Some(Some(out))
}

/// Protocol-closing specialized successor generator for `must_close_proto == true` (`C12.3C-1` `P1-Exact`).
/// Uses exact admissible `eff_proto_ub1..3` (and exact `proto_in_srcs` intersection at `rem == 2`)
/// instead of all-DEX bounds so dead `WETH -> DEX -> WETH` branches collapse while remaining 100%
/// mathematically lossless even uncapped!
#[allow(clippy::too_many_arguments)]
fn populate_deep_successors_proto(
    ctx: &ClosureQueryCtx,
    deep_u: &DeepTargetBounds,
    curr: u32,
    target_u: u32,
    rem: usize,
    prefix_f: f64,
    floor_break: f64,
    out: &mut Vec<DeepSuccessor>,
) -> bool {
    out.clear();
    if !deep_u.proto.has_proto_close {
        return true;
    }
    let curr_has_out_ov = ctx.has_out_ov(curr);
    let curr_out_row = ctx.table.dense_out_row(curr);

    let exact_r1_and_idx = |nxt: u32| -> (f64, u32) {
        let (base_r1, pair_idx) = if let Some(row) = curr_out_row {
            let lid = ctx.table.live_tok_id(nxt);
            if lid != u32::MAX {
                let idx = row[lid as usize];
                if idx != u32::MAX {
                    (ctx.table.out_pairs[idx as usize].span.ub1_f64, idx)
                } else {
                    (0.0, BASE_PAIR_NONE)
                }
            } else {
                (0.0, BASE_PAIR_NONE)
            }
        } else if let Some(sp) = ctx.table.pair_span(curr, nxt) {
            (sp.ub1_f64, BASE_PAIR_FALLBACK)
        } else {
            (0.0, BASE_PAIR_NONE)
        };
        if curr_has_out_ov && ctx.has_in_ov(nxt) {
            if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(curr, nxt)) {
                let ov = ctx.pair_groups[g_idx].top_ub_f64;
                let r1 = if !base_r1.is_finite() || !ov.is_finite() {
                    f64::INFINITY
                } else {
                    base_r1.max(ov)
                };
                return (r1, pair_idx);
            }
        }
        (base_r1, pair_idx)
    };

    // Fast protocol-only reverse intersection at `rem == 2`: ONLY tokens with a live base or
    // overlay protocol edge into `target_u` (`proto_in_srcs_of(target_u)` ∪ proto `in_ov[target_u]`)!
    if rem == 2 {
        for &nxt in ctx.table.proto_in_srcs_of(target_u) {
            let tail_ub = deep_u.eff_proto_ub1(&ctx.table, nxt);
            if tail_ub <= 0.0 {
                continue;
            }
            let (r1, pair_idx) = exact_r1_and_idx(nxt);
            if r1 <= 0.0 {
                continue;
            }
            let upper = mul_ub_admissible(r1, tail_ub);
            if !should_prune(mul_ub_admissible(prefix_f, upper), floor_break) {
                out.push((nxt, pair_idx, upper, tail_ub));
            }
        }
        if let Some(in_gs) = ctx.in_ov_groups_by_token.get(&target_u) {
            for &g_idx in in_gs {
                let g = &ctx.pair_groups[g_idx];
                if !g.any_proto {
                    continue;
                }
                let nxt = g.from;
                let tail_ub = deep_u.eff_proto_ub1(&ctx.table, nxt);
                if tail_ub <= 0.0 {
                    continue;
                }
                let (r1, pair_idx) = exact_r1_and_idx(nxt);
                if r1 <= 0.0 {
                    continue;
                }
                let upper = mul_ub_admissible(r1, tail_ub);
                if !should_prune(mul_ub_admissible(prefix_f, upper), floor_break) {
                    out.push((nxt, pair_idx, upper, tail_ub));
                }
            }
        }
        out.sort_unstable_by(|a, b| {
            cmp_ub_desc(a.2, b.2)
                .then_with(|| a.0.cmp(&b.0))
                .then_with(|| a.1.cmp(&b.1))
        });
        out.dedup_by_key(|e| e.0);
        return true;
    }

    let max_tail = match rem - 1 {
        2 => deep_u.proto.max_proto_ub2,
        3 => deep_u.proto.max_proto_ub3,
        _ => f64::INFINITY,
    };
    if max_tail <= 0.0 {
        return true;
    }

    let mut add = |nxt: u32, pair_idx: u32, r1: f64| {
        if r1 <= 0.0 {
            return;
        }
        let tail_ub = deep_u.eff_proto_ub_for_rem(ctx, nxt, target_u, rem - 1);
        if tail_ub <= 0.0 {
            return;
        }
        let upper = mul_ub_admissible(r1, tail_ub);
        if !should_prune(mul_ub_admissible(prefix_f, upper), floor_break) {
            out.push((nxt, pair_idx, upper, tail_ub));
        }
    };

    let can_early_break = prefix_f.is_finite() && max_tail.is_finite() && floor_break > 0.0;
    let base_s = ctx
        .table
        .out_offsets
        .get(curr as usize)
        .copied()
        .unwrap_or(0) as usize;
    let mut pop_ticks = 0u32;
    for (offset, e) in ctx.table.live_out_pairs_of(curr).iter().enumerate() {
        pop_ticks = pop_ticks.wrapping_add(1);
        if (pop_ticks & 127) == 0
            && (ctx.is_aborted_flags() || ((pop_ticks & 511) == 0 && ctx.check_deadline_now()))
        {
            out.clear();
            return false;
        }
        let base_r1 = e.span.ub1_f64;
        if can_early_break
            && base_r1.is_finite()
            && should_prune(
                mul_ub_admissible(prefix_f, mul_ub_admissible(base_r1, max_tail)),
                floor_break,
            )
        {
            break;
        }
        let r1 = if curr_has_out_ov && ctx.has_in_ov(e.to) {
            if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(curr, e.to)) {
                let ov = ctx.pair_groups[g_idx].top_ub_f64;
                if !base_r1.is_finite() || !ov.is_finite() {
                    f64::INFINITY
                } else {
                    base_r1.max(ov)
                }
            } else {
                base_r1
            }
        } else {
            base_r1
        };
        add(e.to, (base_s + offset) as u32, r1);
    }
    for &m in &ctx.out_ov_dead_ends {
        let (r1, pair_idx) = exact_r1_and_idx(m);
        if pair_idx != BASE_PAIR_NONE {
            add(m, pair_idx, r1);
        }
    }
    if let Some(groups) = ctx.out_ov_groups_by_token.get(&curr) {
        for &idx in groups {
            let g = &ctx.pair_groups[idx];
            let (r1, pair_idx) = exact_r1_and_idx(g.to);
            add(g.to, pair_idx, r1);
        }
    }
    if ctx.is_aborted_flags() {
        out.clear();
        return false;
    }
    out.sort_unstable_by(|a, b| {
        cmp_ub_desc(a.2, b.2)
            .then_with(|| a.0.cmp(&b.0))
            .then_with(|| a.1.cmp(&b.1))
    });
    out.dedup_by_key(|e| e.0);
    true
}

/// Populates sorted descending `(nxt, base_out_pair_idx, upper = r1 * tail_ub, tail_ub)` successors
/// for `dfs_deep_rec`:
/// - Passes `e.span.ub1_f64` and `base_out_pair_idx` directly from `live_out_pairs_of(curr)`
///   (ZERO `pair_map` / `pair_span` lookups on base edges in `dfs_deep_rec`!).
/// - At `rem == 2` (`curr -> nxt -> target_u`), scans `min(out_deg(curr), in_deg(target_u))` using
///   direct-indexed `dense_out_row(curr)` when `in_deg(target_u) < out_deg(curr)` (up to 400x faster!).
/// - Uses admissible early `break` on descending-sorted CSR edges when `!shared`
///   (never breaking on `NaN`/`INFINITY`; always visiting overlay edges separately!).
/// - At `rem == 3` (`rem - 1 == 2`, querying `ub2_u`), uses `u2.get_avoiding(curr)` whenever
///   `!allow_repeated_tokens && (!allow_protocol_repeats || (!entering_is_proto && !pair_has_proto(nxt, curr)))`
///   (Theorem 2 — 100% strictly lossless!).
#[allow(clippy::too_many_arguments)]
fn populate_deep_successors(
    ctx: &ClosureQueryCtx,
    deep_u: &DeepTargetBounds,
    curr: u32,
    target_u: u32,
    rem: usize,
    shared: bool,
    prefix_f: f64,
    floor_break: f64,
    entering_is_proto: bool,
    out: &mut Vec<DeepSuccessor>,
) -> bool {
    out.clear();
    let curr_has_out_ov = ctx.has_out_ov(curr);
    let curr_out_row = ctx.table.dense_out_row(curr);

    // Fast bidirectional intersection for `rem == 2` (`curr -> nxt -> target_u`):
    // when `in_deg(target_u) < out_deg(curr)`, scan `in_pairs_of(target_u)` + `in_ov[target_u]`
    // and probe `(curr, nxt)` via hoisted `dense_out_row(curr)` (1 L2 read!).
    if rem == 2 {
        let base_out_len = ctx.table.live_out_pairs_of(curr).len();
        let base_in_u = ctx.table.in_pairs_of(target_u);
        if base_in_u.len() < base_out_len {
            let max_out_curr = ctx.frame_max_any_out_ub1(curr);
            if max_out_curr <= 0.0 {
                return true;
            }
            let target_has_in_ov = ctx.has_in_ov(target_u);
            let exact_r1_and_idx = |nxt: u32| -> (f64, u32) {
                let (base_r1, pair_idx) = if let Some(row) = curr_out_row {
                    let lid = ctx.table.live_tok_id(nxt);
                    if lid != u32::MAX {
                        let idx = row[lid as usize];
                        if idx != u32::MAX {
                            (ctx.table.out_pairs[idx as usize].span.ub1_f64, idx)
                        } else {
                            (0.0, BASE_PAIR_NONE)
                        }
                    } else {
                        (0.0, BASE_PAIR_NONE)
                    }
                } else if let Some(sp) = ctx.table.pair_span(curr, nxt) {
                    (sp.ub1_f64, BASE_PAIR_FALLBACK)
                } else {
                    (0.0, BASE_PAIR_NONE)
                };
                if curr_has_out_ov && ctx.has_in_ov(nxt) {
                    if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(curr, nxt)) {
                        let ov = ctx.pair_groups[g_idx].top_ub_f64;
                        let r1 = if !base_r1.is_finite() || !ov.is_finite() {
                            f64::INFINITY
                        } else {
                            base_r1.max(ov)
                        };
                        return (r1, pair_idx);
                    }
                }
                (base_r1, pair_idx)
            };
            let can_early_break =
                !shared && prefix_f.is_finite() && max_out_curr.is_finite() && floor_break > 0.0;
            let mut pop_ticks = 0u32;
            for e in base_in_u {
                pop_ticks = pop_ticks.wrapping_add(1);
                if (pop_ticks & 127) == 0
                    && (ctx.is_aborted_flags()
                        || ((pop_ticks & 511) == 0 && ctx.check_deadline_now()))
                {
                    out.clear();
                    return false;
                }
                let base_r2 = e.span.ub1_f64;
                if can_early_break
                    && base_r2.is_finite()
                    && should_prune(
                        mul_ub_admissible(prefix_f, mul_ub_admissible(max_out_curr, base_r2)),
                        floor_break,
                    )
                {
                    break;
                }
                let nxt = e.from;
                let (r1, pair_idx) = exact_r1_and_idx(nxt);
                if r1 <= 0.0 {
                    continue;
                }
                let tail_ub = if target_has_in_ov && ctx.has_out_ov(nxt) {
                    if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(nxt, target_u)) {
                        let ov = ctx.pair_groups[g_idx].top_ub_f64;
                        if !base_r2.is_finite() || !ov.is_finite() {
                            f64::INFINITY
                        } else {
                            base_r2.max(ov)
                        }
                    } else {
                        base_r2
                    }
                } else {
                    base_r2
                };
                if tail_ub <= 0.0 {
                    continue;
                }
                let upper = mul_ub_admissible(r1, tail_ub);
                if shared || !should_prune(mul_ub_admissible(prefix_f, upper), floor_break) {
                    out.push((nxt, pair_idx, upper, tail_ub));
                }
            }
            if let Some(in_gs) = ctx.in_ov_groups_by_token.get(&target_u) {
                for &g_idx in in_gs {
                    let g = &ctx.pair_groups[g_idx];
                    let nxt = g.from;
                    let (r1, pair_idx) = exact_r1_and_idx(nxt);
                    if r1 <= 0.0 {
                        continue;
                    }
                    let base_r2 = ctx.table.pair_ub1_exact(nxt, target_u);
                    let ov = g.top_ub_f64;
                    let tail_ub = if !base_r2.is_finite() || !ov.is_finite() {
                        f64::INFINITY
                    } else {
                        base_r2.max(ov)
                    };
                    if tail_ub <= 0.0 {
                        continue;
                    }
                    let upper = mul_ub_admissible(r1, tail_ub);
                    if shared || !should_prune(mul_ub_admissible(prefix_f, upper), floor_break) {
                        out.push((nxt, pair_idx, upper, tail_ub));
                    }
                }
            }
            if ctx.is_aborted_flags() {
                out.clear();
                return false;
            }
            out.sort_unstable_by(|a, b| {
                cmp_ub_desc(a.2, b.2)
                    .then_with(|| a.0.cmp(&b.0))
                    .then_with(|| a.1.cmp(&b.1))
            });
            out.dedup_by_key(|e| e.0);
            return true;
        }
    }

    let ub2_u = ctx.ub2_by_target.get(&target_u);
    let curr_has_in_proto = rem == 3 && ctx.token_has_in_proto(curr);

    let max_tail = match rem - 1 {
        1 => ctx.frame_max_in_ub1(target_u),
        2 => ub2_u.map_or(0.0, |u2| {
            if u2.max_ub2.is_finite() && u2.max_ub2 > 0.0 {
                // Absorb 1 f32 ULP (`to_f32_upper` on Ub2Entry) with >100x safety margin.
                mul_ub_admissible(u2.max_ub2, 1.0 + 1e-5)
            } else {
                u2.max_ub2
            }
        }),
        3 => deep_u.max_ub3,
        4 => deep_u.max_ub4,
        _ => f64::INFINITY,
    };
    if max_tail <= 0.0 {
        return true;
    }

    let next_tail_ub = |nxt: u32| -> f64 {
        match rem - 1 {
            1 => ctx.frame_ub1(nxt, target_u),
            2 => ub2_u.map_or(0.0, |u2| {
                // Theorem 2: `m2 == curr` is legal ONLY if `allow_repeated_tokens`, or
                // `allow_protocol_repeats && (entering_is_proto || pair_has_proto(nxt, curr))`.
                let forbid_curr = !ctx.allow_repeated_tokens
                    && (!ctx.allow_protocol_repeats
                        || (!entering_is_proto
                            && (!curr_has_in_proto || !ctx.pair_has_proto(nxt, curr))));
                if forbid_curr {
                    u2.get_avoiding(ctx, nxt, curr)
                } else {
                    u2.get_any(ctx, nxt)
                }
            }),
            3 => deep_u.eff_ub3(&ctx.table, nxt),
            4 => deep_u.eff_ub4(&ctx.table, nxt),
            _ => f64::INFINITY,
        }
    };

    let mut add = |nxt: u32, pair_idx: u32, r1: f64| {
        if r1 <= 0.0 {
            return;
        }
        let tail_ub = next_tail_ub(nxt);
        if tail_ub <= 0.0 {
            return;
        }
        let upper = mul_ub_admissible(r1, tail_ub);
        if shared || !should_prune(mul_ub_admissible(prefix_f, upper), floor_break) {
            out.push((nxt, pair_idx, upper, tail_ub));
        }
    };

    let can_early_break =
        !shared && prefix_f.is_finite() && max_tail.is_finite() && floor_break > 0.0;
    let base_s = ctx
        .table
        .out_offsets
        .get(curr as usize)
        .copied()
        .unwrap_or(0) as usize;
    let mut pop_ticks = 0u32;
    for (offset, e) in ctx.table.live_out_pairs_of(curr).iter().enumerate() {
        pop_ticks = pop_ticks.wrapping_add(1);
        if (pop_ticks & 127) == 0
            && (ctx.is_aborted_flags() || ((pop_ticks & 511) == 0 && ctx.check_deadline_now()))
        {
            out.clear();
            return false;
        }
        let base_r1 = e.span.ub1_f64;
        if can_early_break
            && base_r1.is_finite()
            && should_prune(
                mul_ub_admissible(prefix_f, mul_ub_admissible(base_r1, max_tail)),
                floor_break,
            )
        {
            // Safe admissible early break on descending-sorted base edges; outgoing overlay edges
            // from `curr` are handled independently in the `out_ov_groups_by_token` loop below.
            break;
        }
        let r1 = if curr_has_out_ov && ctx.has_in_ov(e.to) {
            if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(curr, e.to)) {
                let ov = ctx.pair_groups[g_idx].top_ub_f64;
                if !base_r1.is_finite() || !ov.is_finite() {
                    f64::INFINITY
                } else {
                    base_r1.max(ov)
                }
            } else {
                base_r1
            }
        } else {
            base_r1
        };
        add(e.to, (base_s + offset) as u32, r1);
    }
    for &m in &ctx.out_ov_dead_ends {
        let (base_r1, pair_idx) = if let Some(row) = curr_out_row {
            let lid = ctx.table.live_tok_id(m);
            if lid != u32::MAX {
                let idx = row[lid as usize];
                if idx != u32::MAX {
                    (ctx.table.out_pairs[idx as usize].span.ub1_f64, idx)
                } else {
                    (0.0, BASE_PAIR_NONE)
                }
            } else {
                (0.0, BASE_PAIR_NONE)
            }
        } else if let Some(sp) = ctx.table.pair_span(curr, m) {
            (sp.ub1_f64, BASE_PAIR_FALLBACK)
        } else {
            (0.0, BASE_PAIR_NONE)
        };
        if pair_idx != BASE_PAIR_NONE {
            let r1 = if curr_has_out_ov && ctx.has_in_ov(m) {
                if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(curr, m)) {
                    let ov = ctx.pair_groups[g_idx].top_ub_f64;
                    if !base_r1.is_finite() || !ov.is_finite() {
                        f64::INFINITY
                    } else {
                        base_r1.max(ov)
                    }
                } else {
                    base_r1
                }
            } else {
                base_r1
            };
            add(m, pair_idx, r1);
        }
    }
    if let Some(groups) = ctx.out_ov_groups_by_token.get(&curr) {
        for &idx in groups {
            let g = &ctx.pair_groups[idx];
            let (base_r1, pair_idx) = if let Some(row) = curr_out_row {
                let lid = ctx.table.live_tok_id(g.to);
                if lid != u32::MAX {
                    let out_idx = row[lid as usize];
                    if out_idx != u32::MAX {
                        (ctx.table.out_pairs[out_idx as usize].span.ub1_f64, out_idx)
                    } else {
                        (0.0, BASE_PAIR_NONE)
                    }
                } else {
                    (0.0, BASE_PAIR_NONE)
                }
            } else if let Some(sp) = ctx.table.pair_span(curr, g.to) {
                (sp.ub1_f64, BASE_PAIR_FALLBACK)
            } else {
                (0.0, BASE_PAIR_NONE)
            };
            let ov = g.top_ub_f64;
            let r1 = if !base_r1.is_finite() || !ov.is_finite() {
                f64::INFINITY
            } else {
                base_r1.max(ov)
            };
            add(g.to, pair_idx, r1);
        }
    }
    if ctx.is_aborted_flags() {
        out.clear();
        return false;
    }
    // Duplicate base/overlay pairs share bit-identical exact `r1`, `tail_ub`, and `upper`;
    // sorting `a.1.cmp(&b.1)` prefers exact `base_out_pair_idx` over `BASE_PAIR_FALLBACK`.
    out.sort_unstable_by(|a, b| {
        cmp_ub_desc(a.2, b.2)
            .then_with(|| a.0.cmp(&b.0))
            .then_with(|| a.1.cmp(&b.1))
    });
    out.dedup_by_key(|e| e.0);
    true
}

/// Exact admissible per-root 5-hop tail bound `ub5(v -> target_u) = max_{nxt ∈ out(v)} r1(v, nxt) * eff_ub4(nxt)`.
/// Reuses `deep_u.successors[dense_slot(v)][3]` (`rem = 5`) ONLY if already initialized; otherwise
/// runs a zero-allocation descending `live_out_pairs_of(v)` max loop with exact admissible early
/// break on BOTH `edge_upper <= best` AND `should_prune(root_top_ub * edge_upper, cur_floor6)`
/// (scanning overlay edges and dead ends separately -> bit-exact for every surviving task!).
fn compute_exact_ub5_tail(
    ctx: &ClosureQueryCtx,
    deep_u: &DeepTargetBounds,
    v: u32,
    root_top_ub: f64,
    cur_floor6: f64,
) -> f64 {
    if deep_u.max_ub4 <= 0.0 || !deep_u.has_ub4() {
        return 0.0;
    }
    let slot = ctx.table.dense_out_slot_of(v) as usize;
    if let Some(rows) = deep_u.successors.get(slot) {
        if (deep_u.target_row_clean_mask & (1u8 << 3)) != 0
            && (deep_u.dense_hub_has_out_ov_mask & (1u32 << slot)) == 0
            && ctx.out_ov_dead_ends.is_empty()
        {
            if let Some(boxed) = deep_u.base.base_successors[slot][3].row.get() {
                return boxed.first().map_or(0.0, |c| c.2);
            }
        }
        if let Some(cache_state) = rows[3].cached.get() {
            let cands: &[DeepSuccessor] = match cache_state {
                AdaptiveRowCache::UseBaseDirect => deep_u.base.base_successors[slot][3]
                    .row
                    .get()
                    .map_or(&[], Box::as_ref),
                AdaptiveRowCache::Owned(boxed) => boxed.as_ref(),
            };
            return cands.first().map_or(0.0, |c| c.2);
        }
    }

    let mut best = 0.0_f64;
    let max_u4 = deep_u.max_ub4;
    let v_has_out_ov = ctx.has_out_ov(v);
    let can_floor_break = root_top_ub.is_finite() && max_u4.is_finite() && cur_floor6 > 0.0;
    let mut ticks = 0u32;
    for e in ctx.table.live_out_pairs_of(v) {
        ticks = ticks.wrapping_add(1);
        if (ticks & 127) == 0
            && (ctx.is_aborted_flags() || ((ticks & 511) == 0 && ctx.check_deadline_now()))
        {
            return 0.0;
        }
        let base_r1 = e.span.ub1_f64;
        let edge_upper = mul_ub_admissible(base_r1, max_u4);
        if edge_upper <= 0.0 {
            break;
        }
        if best.is_finite() && best > 0.0 && edge_upper.is_finite() && edge_upper <= best {
            break;
        }
        if can_floor_break
            && edge_upper.is_finite()
            && should_prune(mul_ub_admissible(root_top_ub, edge_upper), cur_floor6)
        {
            break;
        }
        let tail4 = deep_u.eff_ub4(&ctx.table, e.to);
        if tail4 <= 0.0 {
            continue;
        }
        let r1 = if v_has_out_ov && ctx.has_in_ov(e.to) {
            if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(v, e.to)) {
                let ov = ctx.pair_groups[g_idx].top_ub_f64;
                if !base_r1.is_finite() || !ov.is_finite() {
                    f64::INFINITY
                } else {
                    base_r1.max(ov)
                }
            } else {
                base_r1
            }
        } else {
            base_r1
        };
        let u = mul_ub_admissible(r1, tail4);
        if !u.is_finite() {
            return f64::INFINITY;
        }
        if u > best {
            best = u;
        }
    }
    for &m in &ctx.out_ov_dead_ends {
        if let Some(sp) = ctx.table.pair_span(v, m) {
            let tail4 = deep_u.eff_ub4(&ctx.table, m);
            if tail4 <= 0.0 {
                continue;
            }
            let base_r1 = sp.ub1_f64;
            let r1 = if v_has_out_ov && ctx.has_in_ov(m) {
                if let Some(&g_idx) = ctx.group_by_pair.get(&pair_key(v, m)) {
                    let ov = ctx.pair_groups[g_idx].top_ub_f64;
                    if !base_r1.is_finite() || !ov.is_finite() {
                        f64::INFINITY
                    } else {
                        base_r1.max(ov)
                    }
                } else {
                    base_r1
                }
            } else {
                base_r1
            };
            let u = mul_ub_admissible(r1, tail4);
            if !u.is_finite() {
                return f64::INFINITY;
            }
            if u > best {
                best = u;
            }
        }
    }
    if let Some(groups) = ctx.out_ov_groups_by_token.get(&v) {
        for &idx in groups {
            let g = &ctx.pair_groups[idx];
            let tail4 = deep_u.eff_ub4(&ctx.table, g.to);
            if tail4 <= 0.0 {
                continue;
            }
            let base_r1 = ctx.table.pair_ub1_exact(v, g.to);
            let ov = g.top_ub_f64;
            let r1 = if !base_r1.is_finite() || !ov.is_finite() {
                f64::INFINITY
            } else {
                base_r1.max(ov)
            };
            let u = mul_ub_admissible(r1, tail4);
            if !u.is_finite() {
                return f64::INFINITY;
            }
            if u > best {
                best = u;
            }
        }
    }
    best
}

/// Enumerate all overlay-anchored profitable cycles via Lossless Factored Admissible
/// Branch-and-Bound over `FrozenClosureTable` + active frame overlays.
///
/// Guarantees:
/// - ZERO heuristic pruning constants (100.00% exact parity with full exhaustive DFS).
/// - Strict `< floor * 0.9999` admissible bounds + `f64::INFINITY` propagation for `exact_only` (A13).
/// - Deterministic parallel merge & exact `BigUint` + lexicographic ordering across repeated runs (A14).
pub(crate) fn enumerate_with_frozen_closure_slices<F>(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    overlay: CompactJointOverlaySlices<'_>,
    emit: F,
) -> std::result::Result<EnumerationStats, String>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> std::result::Result<(), String>,
{
    enumerate_with_frozen_closure_slices_with_clock(session, table, overlay, None, emit)
}

pub(crate) fn enumerate_with_frozen_closure_slices_with_clock<F>(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    overlay: CompactJointOverlaySlices<'_>,
    clock: Option<&dyn RuntimeClock>,
    emit: F,
) -> std::result::Result<EnumerationStats, String>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> std::result::Result<(), String>,
{
    enumerate_with_frozen_closure_slices_with_clock_and_mode(
        session, table, overlay, clock, false, None, false, emit,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn enumerate_with_frozen_closure_slices_with_clock_and_mode<F>(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    overlay: CompactJointOverlaySlices<'_>,
    clock: Option<&dyn RuntimeClock>,
    blockscan_any_seed: bool,
    preferred_start_token: Option<u32>,
    dedup_cyclic_rotations: bool,
    emit: F,
) -> std::result::Result<EnumerationStats, String>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> std::result::Result<(), String>,
{
    let hint = resolve_enum_exec_hint();
    enumerate_with_frozen_closure_slices_on_pool_per_hop(
        session,
        table,
        overlay,
        clock,
        blockscan_any_seed,
        preferred_start_token,
        dedup_cyclic_rotations,
        shared_flat_hot_pool(),
        hint,
        emit,
        None::<&mut fn(u8, &[(Vec<usize>, BigUint, BigUint)]) -> bool>,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn enumerate_with_frozen_closure_slices_with_clock_and_mode_per_hop<F, H>(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    overlay: CompactJointOverlaySlices<'_>,
    clock: Option<&dyn RuntimeClock>,
    blockscan_any_seed: bool,
    preferred_start_token: Option<u32>,
    dedup_cyclic_rotations: bool,
    emit: F,
    on_hop_completed: &mut H,
) -> std::result::Result<EnumerationStats, String>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> std::result::Result<(), String>,
    H: FnMut(u8, &[(Vec<usize>, BigUint, BigUint)]) -> bool,
{
    let hint = resolve_enum_exec_hint();
    enumerate_with_frozen_closure_slices_on_pool_per_hop(
        session,
        table,
        overlay,
        clock,
        blockscan_any_seed,
        preferred_start_token,
        dedup_cyclic_rotations,
        shared_flat_hot_pool(),
        hint,
        emit,
        Some(on_hop_completed),
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn enumerate_with_frozen_closure_slices_on_pool<F>(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    overlay: CompactJointOverlaySlices<'_>,
    clock: Option<&dyn RuntimeClock>,
    blockscan_any_seed: bool,
    pool: &Arc<FlatComputePool>,
    hint: FlatExecHint,
    emit: F,
) -> std::result::Result<EnumerationStats, String>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> std::result::Result<(), String>,
{
    enumerate_with_frozen_closure_slices_on_pool_per_hop(
        session,
        table,
        overlay,
        clock,
        blockscan_any_seed,
        None,
        false,
        pool,
        hint,
        emit,
        None::<&mut fn(u8, &[(Vec<usize>, BigUint, BigUint)]) -> bool>,
    )
}

#[allow(clippy::too_many_arguments)]
fn enumerate_with_frozen_closure_slices_on_pool_per_hop<F, H>(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    overlay: CompactJointOverlaySlices<'_>,
    clock: Option<&dyn RuntimeClock>,
    blockscan_any_seed: bool,
    preferred_start_token: Option<u32>,
    dedup_cyclic_rotations: bool,
    pool: &Arc<FlatComputePool>,
    hint: FlatExecHint,
    mut emit: F,
    on_hop_completed: Option<&mut H>,
) -> std::result::Result<EnumerationStats, String>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> std::result::Result<(), String>,
    H: FnMut(u8, &[(Vec<usize>, BigUint, BigUint)]) -> bool,
{
    reset_last_enum_telemetry_counters();
    // Track hot activity on `pool`'s tracker strictly for Tier 0 (`CriticalCutover`) and
    // Tier 1 (`HighPriority`) so Tier 2 (`BestEffort`) & Tier 3 (`BlockScan`) never self-shed.
    let _hot_guard = if pool.kind() == ComputePoolKind::Hot
        && hint.tier.rank() <= ComputePriorityTier::HighPriority.rank()
    {
        Some(pool.hot_activity_tracker().enter_guard())
    } else {
        None
    };
    // C12.2C: Coordinator thread stays OUTSIDE `FlatComputePool` and submits flat bounded-chunk
    // work descriptors onto `pool` (NEVER wrapping the outer frame in `pool.install(...)`, NEVER
    // parking a `mev-hot-*` worker on a `Condvar`!).
    let (stats, emitted) = enumerate_with_frozen_closure_slices_compute_on_pool(
        session,
        table,
        overlay,
        clock,
        blockscan_any_seed,
        preferred_start_token,
        dedup_cyclic_rotations,
        pool,
        hint,
        on_hop_completed,
    )?;
    for (path, n, d) in emitted {
        emit(&path, &n, &d)?;
    }
    Ok(stats)
}

#[allow(clippy::type_complexity, clippy::too_many_arguments)]
fn enumerate_with_frozen_closure_slices_compute_on_pool<H>(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    overlay: CompactJointOverlaySlices<'_>,
    clock: Option<&dyn RuntimeClock>,
    blockscan_any_seed: bool,
    preferred_start_token: Option<u32>,
    dedup_cyclic_rotations: bool,
    pool: &Arc<FlatComputePool>,
    hint: FlatExecHint,
    mut on_hop_completed: Option<&mut H>,
) -> std::result::Result<(EnumerationStats, Vec<(Vec<usize>, BigUint, BigUint)>), String>
where
    H: FnMut(u8, &[(Vec<usize>, BigUint, BigUint)]) -> bool,
{
    if !session.is_valid() {
        return Err(
            "joint graph session must be initialized with reset before closure enumeration"
                .to_string(),
        );
    }
    validate_joint_options(
        overlay.hop_tokens_per_step,
        overlay.min_spread_bps,
        overlay.max_hops,
        overlay.max_prefix_drawdown_bps,
        overlay.threads,
        overlay.memory_limit_bytes,
    )?;

    let mut stats = EnumerationStats::new_joint_fields(
        overlay.prefix_pruning_enabled,
        overlay.max_prefix_drawdown_bps,
        overlay.allow_repeated_tokens,
        overlay.hop_tokens_per_step,
    );
    stats.traversal = "frozen-closure".into();
    stats.gate_rule = "frozen-base-graph-closure".into();

    if overlay.cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed)) {
        return Err("cancelled".to_string());
    }
    if deadline_expired_with_clock(overlay.deadline_at_ms, clock) {
        stats.deadline_hit = true;
        stats.phase = "interrupted".into();
        return Ok((stats, Vec::new()));
    }
    let deadline_instant = compute_deadline_instant(overlay.deadline_at_ms, clock);

    let ov_count = overlay.indices.len();
    if overlay.has_value.len() != ov_count
        || overlay.val_float.len() != ov_count
        || overlay.quote_float.len() != ov_count
        || overlay.bigint_offsets.len() != ov_count * 4 + 1
        || overlay.signal_buys.len() != overlay.signal_sells.len()
        || overlay.overlay_role_mask.is_some_and(|m| m.len() != ov_count)
    {
        return Err("malformed compact joint overlay input".to_string());
    }

    let edges = session.edges();
    let slot_active = session.slot_active();
    let quote_count = edges.len();
    let tokens_len = session.token_names().len();
    let words_len = overlay.bigint_words.len();
    let has_extra_global = session.has_extra_resources();
    let mem_limit = (overlay.memory_limit_bytes as usize).max(1);
    let max_results_cap_early = overlay.max_results.filter(|&k| k > 0).map(|k| k as usize);
    let init_bcap = max_results_cap_early.unwrap_or(usize::MAX).max(1);
    let cancel_arc = Arc::new(AtomicBool::new(
        overlay
            .cancel_flag
            .is_some_and(|f| f.load(AtomicOrdering::Acquire)),
    ));
    let shared = SharedQueryAtomics::new(init_bcap, Arc::clone(&cancel_arc));

    // Charge initial per-query index structures (`masked_base_bits` + `active_overlays`) against `memory_limit_bytes` (`P0-05`).
    let init_bytes = ((quote_count + 63) >> 6).saturating_mul(8)
        .saturating_add(ov_count.saturating_mul(std::mem::size_of::<OverlayEdge>()));
    if !try_charge_mem(
        &shared.mem_used,
        mem_limit,
        &shared.memory_limit_hit_flag,
        &shared.deadline_hit_flag,
        init_bytes,
    ) {
        stats.phase = "memory_limit".into();
        return Ok((stats, Vec::new()));
    }

    // L1-cache-resident pooled flat bitset masking every base edge slot touched by `overlay.indices`
    // (O(|dirty|) word reset on `Drop`, `C12.3C-1` `P4`).
    let mut masked_base_bits = PooledBitset::acquire((quote_count + 63) >> 6);
    let mut active_by_idx: FxHashMap<u32, OverlayEdge> =
        FxHashMap::with_capacity_and_hasher(ov_count + 4, Default::default());

    for i in 0..ov_count {
        if (i & 255) == 0 {
            if overlay.cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed)) {
                return Err("cancelled".to_string());
            }
            if deadline_expired_with_clock(overlay.deadline_at_ms, clock) {
                stats.deadline_hit = true;
                stats.phase = "interrupted".into();
                return Ok((stats, Vec::new()));
            }
        }
        let idx_u32 = overlay.indices[i];
        let idx = idx_u32 as usize;
        if idx >= quote_count || !slot_active[idx] {
            return Err(
                "compact joint overlay targets inactive or out-of-bounds slot".to_string(),
            );
        }
        let base = i * 4;
        let o0 = overlay.bigint_offsets[base];
        let o1 = overlay.bigint_offsets[base + 1];
        let o2 = overlay.bigint_offsets[base + 2];
        let o3 = overlay.bigint_offsets[base + 3];
        let o4 = overlay.bigint_offsets[base + 4];
        if o0 > o1 || o1 > o2 || o2 > o3 || o3 > o4 || (o4 as usize) > words_len {
            return Err("compact joint overlay bigint offsets out of bounds".to_string());
        }

        masked_base_bits.set(idx);
        if overlay.has_value[i] == 0 {
            active_by_idx.remove(&idx_u32);
            continue;
        }

        let prev = &edges[idx];
        if !overlay.allow_repeated_tokens && prev.from == prev.to {
            active_by_idx.remove(&idx_u32);
            continue;
        }
        let num = WordRange { start: o0, end: o1 }.load(overlay.bigint_words);
        let den = WordRange { start: o1, end: o2 }.load(overlay.bigint_words);
        if num.bits() == 0 || den.bits() == 0 {
            active_by_idx.remove(&idx_u32);
            continue;
        }
        let val_num = if o2 < o3 {
            WordRange { start: o2, end: o3 }.load(overlay.bigint_words)
        } else {
            BigUint::from(0u32)
        };
        let val_den = if o3 < o4 {
            WordRange { start: o3, end: o4 }.load(overlay.bigint_words)
        } else {
            BigUint::from(0u32)
        };
        let has_val = val_num.bits() > 0 && val_den.bits() > 0;
        let vf_in = overlay.val_float[i];
        let resolved_vf = if !has_val {
            1.0
        } else if vf_in.is_finite() && vf_in > 0.0 {
            vf_in
        } else {
            fast_positive_ratio_float(&val_num, &val_den)
        };
        let val_exact_only = has_val && (!resolved_vf.is_finite() || resolved_vf <= 0.0);

        let role = overlay.overlay_role_mask.map(|m| m[i]).unwrap_or(1);
        let qf = overlay.quote_float[i];
        let qf_exact = !qf.is_finite() || qf <= 0.0;
        let resolved_qf = if qf_exact {
            fast_positive_ratio_float(&num, &den)
        } else {
            qf
        };
        let raw_exact_only = !resolved_qf.is_finite() || resolved_qf <= 0.0;
        let raw_norm = if raw_exact_only {
            f64::INFINITY
        } else {
            norm_rate(
                resolved_qf,
                table.scale_of(prev.from),
                table.scale_of(prev.to),
            )
        };
        let quote_exact_only = raw_exact_only || !raw_norm.is_finite() || raw_norm <= 0.0;
        let quote_ub_f64 = if quote_exact_only {
            f64::INFINITY
        } else {
            raw_norm
        };
        let has_extra_resources = has_extra_global && !session.extra_resources_of(idx).is_empty();

        active_by_idx.insert(
            idx_u32,
            OverlayEdge {
                idx: idx_u32,
                from: prev.from,
                to: prev.to,
                role,
                pool: prev.pool,
                is_protocol: prev.is_protocol,
                has_extra_resources,
                num,
                den,
                has_val,
                val_num,
                val_den,
                val_float: if val_exact_only { f64::NAN } else { resolved_vf },
                val_exact_only,
                quote_ub_f64,
                quote_exact_only,
            },
        );
    }

    let mut active_overlays: Vec<OverlayEdge> = active_by_idx.into_values().collect();
    active_overlays.sort_unstable_by_key(|e| e.idx);

    let mut funding_set: FxHashSet<u32> =
        FxHashSet::with_capacity_and_hasher(overlay.funding_tokens.len() + 4, Default::default());
    for &tid in overlay.funding_tokens {
        if (tid as usize) < tokens_len {
            funding_set.insert(tid);
        }
    }

    if active_overlays.is_empty() || (!overlay.funding_empty && funding_set.is_empty()) {
        if let Some(cb) = on_hop_completed.as_mut() {
            let max_h = (overlay.max_hops as usize).clamp(2, 6) as u8;
            for h in 2..=max_h {
                if !cb(h, &[]) {
                    break;
                }
            }
        }
        stats.phase = "complete".into();
        return Ok((stats, Vec::new()));
    }

    let effective_required_mask: u8 = if overlay.required_role_mask != 0 {
        overlay.required_role_mask
    } else if overlay.require_overlay_edge {
        1
    } else {
        0
    };

    // Lossless canonical anchor-role selection:
    // Every valid cycle must contain >= 1 overlay edge for EVERY bit set in `effective_required_mask`.
    // Pick the single required bit with the fewest active overlays as `anchor_role_bit`; then ONLY
    // overlays matching `anchor_role_bit` serve as canonical cycle roots (skipping all passive role-2
    // overlays as roots and skipping `FrameUb2` construction for passive-only source tokens!).
    let anchor_role_bit: u8 = if effective_required_mask == 0 {
        0
    } else {
        let mut best_bit = 0u8;
        let mut best_cnt = usize::MAX;
        for shift in 0..8u8 {
            let bit = 1u8 << shift;
            if (effective_required_mask & bit) != 0 {
                let cnt = active_overlays.iter().filter(|e| (e.role & bit) != 0).count();
                if cnt == 0 {
                    if let Some(cb) = on_hop_completed.as_mut() {
                        let max_h = (overlay.max_hops as usize).clamp(2, 6) as u8;
                        for h in 2..=max_h {
                            if !cb(h, &[]) {
                                break;
                            }
                        }
                    }
                    stats.phase = "complete".into();
                    return Ok((stats, Vec::new()));
                }
                if cnt < best_cnt {
                    best_cnt = cnt;
                    best_bit = bit;
                }
            }
        }
        best_bit
    };

    // Suffix role mask over canonical anchor overlays + union of non-anchor (passive) roles.
    let mut non_anchor_role_mask = 0u8;
    let mut suffix_role_mask = vec![0u8; active_overlays.len()];
    let mut running_anchor_mask = 0u8;
    for pos in (0..active_overlays.len()).rev() {
        let role = active_overlays[pos].role;
        suffix_role_mask[pos] = running_anchor_mask;
        if anchor_role_bit == 0 || (role & anchor_role_bit) != 0 {
            running_anchor_mask |= role;
        } else {
            non_anchor_role_mask |= role;
        }
    }

    let mut overlay_by_idx: FxHashMap<u32, usize> =
        FxHashMap::with_capacity_and_hasher(active_overlays.len() + 4, Default::default());
    let mut victim_tokens: FxHashSet<u32> =
        FxHashSet::with_capacity_and_hasher(active_overlays.len() * 2 + 4, Default::default());
    let has_role1 = active_overlays.iter().any(|ov| (ov.role & 1) != 0);
    let mut any_overlay_proto = false;
    for (pos, ov) in active_overlays.iter().enumerate() {
        overlay_by_idx.insert(ov.idx, pos);
        any_overlay_proto |= ov.is_protocol;
        if !has_role1 || (ov.role & 1) != 0 {
            victim_tokens.insert(ov.from);
            victim_tokens.insert(ov.to);
        }
    }

    // Group active overlays by ordered `(from, to)`, sorted descending by exact rate.
    let mut raw_groups: FxHashMap<(u32, u32), Vec<usize>> =
        FxHashMap::with_capacity_and_hasher(active_overlays.len(), Default::default());
    for (pos, e) in active_overlays.iter().enumerate() {
        raw_groups.entry((e.from, e.to)).or_default().push(pos);
    }
    let mut pair_keys: Vec<(u32, u32)> = raw_groups.keys().copied().collect();
    pair_keys.sort_unstable();

    let mut pair_groups: Vec<OverlayPairGroup> = Vec::with_capacity(pair_keys.len());
    let mut group_by_pair: FxHashMap<u64, usize> =
        FxHashMap::with_capacity_and_hasher(pair_keys.len() + 4, Default::default());
    let mut out_ov_groups_by_token: FxHashMap<u32, Vec<usize>> = FxHashMap::default();
    let mut in_ov_groups_by_token: FxHashMap<u32, Vec<usize>> = FxHashMap::default();
    let mut ov_max_out_ub1: FxHashMap<u32, f64> = FxHashMap::default();
    let mut ov_max_in_ub1: FxHashMap<u32, f64> = FxHashMap::default();
    let mut ov_out_proto_tokens: FxHashSet<u32> = FxHashSet::default();
    let mut improved_ov_groups: Vec<usize> = Vec::with_capacity(pair_keys.len());
    let mut root_group_indices: Vec<usize> = Vec::with_capacity(pair_keys.len());

    for (from, to) in pair_keys {
        let Some(mut edge_positions) = raw_groups.remove(&(from, to)) else {
            continue;
        };
        edge_positions.sort_by(|&a, &b| cmp_overlay_edge_desc(&active_overlays, a, b));
        let top_ub_f64 = active_overlays[edge_positions[0]].quote_ub_f64;
        let mut root_top_ub_f64 = 0.0_f64;
        let mut proto_top_ub_f64 = 0.0_f64;
        let mut any_role_mask = 0u8;
        let mut any_proto = false;
        for &pos in &edge_positions {
            let e = &active_overlays[pos];
            any_role_mask |= e.role;
            if e.is_protocol {
                any_proto = true;
                if !e.quote_ub_f64.is_finite() {
                    proto_top_ub_f64 = f64::INFINITY;
                } else if e.quote_ub_f64 > proto_top_ub_f64 {
                    proto_top_ub_f64 = e.quote_ub_f64;
                }
            }
            if anchor_role_bit == 0 || (e.role & anchor_role_bit) != 0 {
                if !e.quote_ub_f64.is_finite() {
                    root_top_ub_f64 = f64::INFINITY;
                } else if e.quote_ub_f64 > root_top_ub_f64 {
                    root_top_ub_f64 = e.quote_ub_f64;
                }
            }
        }
        let g_idx = pair_groups.len();
        group_by_pair.insert(pair_key(from, to), g_idx);
        out_ov_groups_by_token.entry(from).or_default().push(g_idx);
        in_ov_groups_by_token.entry(to).or_default().push(g_idx);
        let mo = ov_max_out_ub1.entry(from).or_insert(0.0);
        if !top_ub_f64.is_finite() {
            *mo = f64::INFINITY;
        } else if top_ub_f64 > *mo {
            *mo = top_ub_f64;
        }
        let mi = ov_max_in_ub1.entry(to).or_insert(0.0);
        if !top_ub_f64.is_finite() {
            *mi = f64::INFINITY;
        } else if top_ub_f64 > *mi {
            *mi = top_ub_f64;
        }
        if any_proto {
            ov_out_proto_tokens.insert(from);
        }
        if top_ub_f64 > table.pair_ub1_exact(from, to) {
            improved_ov_groups.push(g_idx);
        }
        if anchor_role_bit == 0 || (any_role_mask & anchor_role_bit) != 0 {
            root_group_indices.push(g_idx);
        }
        pair_groups.push(OverlayPairGroup {
            from,
            to,
            edges: edge_positions,
            top_ub_f64,
            root_top_ub_f64,
            proto_top_ub_f64,
            any_role_mask,
            any_proto,
        });
    }

    let mut out_ov_dead_ends: Vec<u32> = out_ov_groups_by_token
        .keys()
        .copied()
        .filter(|&tok| table.live_out_id(tok) == u32::MAX)
        .collect();
    out_ov_dead_ends.sort_unstable();

    let ov_bit_words = (tokens_len + 63) >> 6;
    let mut out_ov_bits = PooledBitset::acquire(ov_bit_words);
    for &tok in out_ov_groups_by_token.keys() {
        let idx = tok as usize;
        if idx < tokens_len {
            out_ov_bits.set(idx);
        }
    }
    let mut in_ov_bits = PooledBitset::acquire(ov_bit_words);
    for &tok in in_ov_groups_by_token.keys() {
        let idx = tok as usize;
        if idx < tokens_len {
            in_ov_bits.set(idx);
        }
    }

    let max_hops = (overlay.max_hops as usize).min(6);
    let threshold = BigUint::from((10_000.0 + overlay.min_spread_bps) as u64);
    let prefix_floor_u64 = (10_000.0 - overlay.max_prefix_drawdown_bps).max(0.0) as u64;
    let prefix_floor = BigUint::from(prefix_floor_u64);
    let min_ratio_f64 = (10_000.0 + overlay.min_spread_bps) / 10_000.0;
    let max_results_cap = overlay.max_results.filter(|&k| k > 0).map(|k| k as usize);
    let effective_allow_protocol_repeats =
        overlay.allow_protocol_repeats && (table.graph_has_protocol || any_overlay_proto);

    let root_groups_len = root_group_indices.len();
    let eff_threads = (overlay.threads as usize).clamp(1, pool.thread_count());

    // Pre-build exact frame-specific Top-2-witness `ub2` once per unique canonical ROOT source
    // token `u = g.from` (used by BOTH Hop3 and Hop4!). Phase 4 `DeepTargetBounds` (`ub3`/`ub4`)
    // is built lazily in memory-bounded streaming target chunks ONLY on entering Phase 4!
    let mut ub2_by_target: FxHashMap<u32, Arc<FrameUb2>> = FxHashMap::default();
    let mut unique_root_srcs: Vec<u32> = Vec::new();
    let (pair_groups, in_ov_groups_by_token, ov_max_in_ub1) = if max_hops >= 3 {
        unique_root_srcs.reserve(root_groups_len);
        let mut seen_src: FxHashSet<u32> = FxHashSet::default();
        for &g_idx in &root_group_indices {
            let u = pair_groups[g_idx].from;
            if seen_src.insert(u) {
                unique_root_srcs.push(u);
            }
        }
        if eff_threads > 1 && unique_root_srcs.len() >= 8 {
            let pg_arc = Arc::new(pair_groups);
            let imp_arc = Arc::new(improved_ov_groups);
            let in_ov_arc = Arc::new(in_ov_groups_by_token);
            let max_in_arc = Arc::new(ov_max_in_ub1);
            let table_c = table.shallow_clone();
            let shared_c = Arc::clone(&shared);
            let pg_c = Arc::clone(&pg_arc);
            let imp_c = Arc::clone(&imp_arc);
            let in_ov_c = Arc::clone(&in_ov_arc);
            let max_in_c = Arc::clone(&max_in_arc);
            let chunk_sz = (unique_root_srcs.len() / (eff_threads * 4)).clamp(1, 4);
            let built_opt: Vec<Option<(u32, Arc<FrameUb2>)>> = flat_map_items_on_pool(
                pool,
                hint,
                "enum-frame-ub2",
                unique_root_srcs.clone(),
                chunk_sz,
                eff_threads,
                Arc::clone(&shared.cancel_flag),
                overlay.cancel_flag,
                deadline_instant,
                true,
                move |_idx, &u| {
                    let u2 = FrameUb2::build_flat(
                        &table_c,
                        u,
                        &pg_c,
                        &imp_c,
                        &in_ov_c,
                        &max_in_c,
                        &shared_c.cancel_flag,
                        deadline_instant,
                        &shared_c.deadline_hit_flag,
                        &shared_c.mem_used,
                        mem_limit,
                        &shared_c.memory_limit_hit_flag,
                    )?;
                    Some((u, Arc::new(u2)))
                },
            )?;
            for item in built_opt.into_iter().flatten() {
                ub2_by_target.insert(item.0, item.1);
            }
            drop(imp_arc);
            let pg = Arc::try_unwrap(pg_arc).unwrap_or_else(|a| {
                a.iter()
                    .map(|g| OverlayPairGroup {
                        from: g.from,
                        to: g.to,
                        edges: g.edges.clone(),
                        top_ub_f64: g.top_ub_f64,
                        root_top_ub_f64: g.root_top_ub_f64,
                        proto_top_ub_f64: g.proto_top_ub_f64,
                        any_role_mask: g.any_role_mask,
                        any_proto: g.any_proto,
                    })
                    .collect()
            });
            let in_ov = Arc::try_unwrap(in_ov_arc).unwrap_or_else(|a| (*a).clone());
            let max_in = Arc::try_unwrap(max_in_arc).unwrap_or_else(|a| (*a).clone());
            (pg, in_ov, max_in)
        } else {
            for &u in &unique_root_srcs {
                if let Some(u2) = FrameUb2::build(
                    table,
                    u,
                    &pair_groups,
                    &improved_ov_groups,
                    &in_ov_groups_by_token,
                    &ov_max_in_ub1,
                    overlay.cancel_flag,
                    overlay.deadline_at_ms,
                    &shared.deadline_hit_flag,
                    clock,
                    &shared.mem_used,
                    mem_limit,
                    &shared.memory_limit_hit_flag,
                ) {
                    ub2_by_target.insert(u, Arc::new(u2));
                }
            }
            (pair_groups, in_ov_groups_by_token, ov_max_in_ub1)
        }
    } else {
        (pair_groups, in_ov_groups_by_token, ov_max_in_ub1)
    };
    if overlay.cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed))
        || shared.cancel_flag.load(AtomicOrdering::Acquire)
    {
        return Err("cancelled".to_string());
    }
    if shared.memory_limit_hit_flag.load(AtomicOrdering::Acquire) {
        stats.phase = "memory_limit".into();
        return Ok((stats, Vec::new()));
    }
    if shared.deadline_hit_flag.load(AtomicOrdering::Relaxed)
        || deadline_expired_with_clock(overlay.deadline_at_ms, clock)
    {
        stats.deadline_hit = true;
        stats.phase = "interrupted".into();
        return Ok((stats, Vec::new()));
    }

    let resolved_preferred_start = preferred_start_token.or_else(|| {
        resolve_weth_token_id(
            session.token_names(),
            overlay.funding_tokens,
            overlay.funding_empty,
        )
    });
    let effective_dedup_cyclic_rotations = dedup_cyclic_rotations || max_results_cap.is_some();

    let ctx = Arc::new(ClosureQueryCtx {
        session: session.read_snapshot(),
        table: table.shallow_clone(),
        active_overlays,
        suffix_role_mask,
        anchor_role_bit,
        non_anchor_role_mask,
        pair_groups,
        group_by_pair,
        out_ov_groups_by_token,
        in_ov_groups_by_token,
        ov_max_out_ub1,
        ov_max_in_ub1,
        out_ov_bits,
        in_ov_bits,
        ov_out_proto_tokens,
        out_ov_dead_ends,
        masked_base_bits,
        overlay_by_idx,
        victim_tokens,
        funding_set,
        funding_empty: overlay.funding_empty,
        preferred_start_token: resolved_preferred_start,
        dedup_cyclic_rotations: effective_dedup_cyclic_rotations,
        max_hops,
        threshold,
        spread_reject_f64: min_ratio_f64 * FLOAT_SPREAD_SLACK,
        spread_accept_f64: min_ratio_f64 * (1.0 + 1e-8),
        float_break_threshold: min_ratio_f64 * FLOAT_EARLY_BREAK_MARGIN,
        prefix_pruning_enabled: overlay.prefix_pruning_enabled,
        prefix_floor,
        prefix_floor_f64: (prefix_floor_u64 as f64) / 10_000.0,
        allow_repeated_pools: overlay.allow_repeated_pools,
        allow_repeated_tokens: overlay.allow_repeated_tokens,
        allow_protocol_repeats: effective_allow_protocol_repeats,
        effective_required_mask,
        max_results_cap,
        deadline_instant,
        mem_limit,
        blockscan_any_seed,
        shared: Arc::clone(&shared),
        ub2_by_target,
    });

    let mut total_expanded = 0u64;
    let mut total_joins = 0u64;
    let total_prefix_pruned_joint = AtomicU64::new(0);
    let total_final_hop_unclosed = AtomicU64::new(0);
    let mut deadline_hit = false;
    let mut merged_keys: FxHashSet<RouteKey> = FxHashSet::default();
    let mut merged_buckets: [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT] =
        std::array::from_fn(|_| FxHashMap::default());
    let mut merged_uncapped: Vec<(Vec<usize>, BigUint, BigUint)> = Vec::new();

    let merge_collector = |local: CollectorOutput,
                           total_expanded: &mut u64,
                           total_joins: &mut u64,
                           deadline_hit: &mut bool,
                           merged_buckets: &mut [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT],
                           merged_keys: &mut FxHashSet<RouteKey>,
                           merged_uncapped: &mut Vec<(Vec<usize>, BigUint, BigUint)>| {
        *total_expanded += local.expanded;
        *total_joins += local.joins;
        total_prefix_pruned_joint.fetch_add(local.prefix_pruned_joint, AtomicOrdering::Relaxed);
        total_final_hop_unclosed
            .fetch_add(local.final_hop_unclosed_pruned, AtomicOrdering::Relaxed);
        if local.local_deadline_hit {
            *deadline_hit = true;
        }
        if max_results_cap.is_some() {
            for (b_idx, bucket_map) in local.best_by_pool_set.into_iter().enumerate() {
                if bucket_map.is_empty() {
                    continue;
                }
                let dst_map = &mut merged_buckets[b_idx];
                for (pool_key, mut cand) in bucket_map {
                    match dst_map.get_mut(&pool_key) {
                        Some(prev) => {
                            if is_better_kept(
                                &ctx,
                                &cand.path,
                                cand.ratio_f64,
                                cand.exact_only,
                                &mut cand.exact,
                                prev,
                            ) {
                                *prev = cand;
                            }
                        }
                        None => {
                            dst_map.insert(pool_key, cand);
                        }
                    }
                }
            }
        } else {
            for (path, n, d) in local.uncapped_emitted {
                if merged_keys.insert(RouteKey::from_slice(&path)) {
                    merged_uncapped.push((path, n, d));
                }
            }
        }
    };

    // Helper: compact `merged_buckets[b_idx]` to `bcap` and publish exact top-`bcap` ratio to `shared_floors[b_idx]`.
    let publish_merged_floor = |b_idx: usize,
                                bcap: usize,
                                merged_buckets: &mut [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT]| {
        let new_floor = compact_bucket_exact(&ctx, &mut merged_buckets[b_idx], bcap);
        if new_floor > 0.0 {
            ctx.raise_shared_floor(b_idx, new_floor);
        }
    };

    // -------------------------------------------------------------------------
    // Phase 1: Exact 2-hop Cycles (sorted descending by exact UB; 1 flat task on `pool`)
    // -------------------------------------------------------------------------
    {
        let mut hop2_groups: Vec<(usize, f64)> = root_group_indices
            .iter()
            .filter_map(|&g_idx| {
                let g = &ctx.pair_groups[g_idx];
                let ub1_vu = ctx.frame_ub1(g.to, g.from);
                if ub1_vu <= 0.0 {
                    return None;
                }
                let ub = mul_ub_admissible(g.root_top_ub_f64, ub1_vu);
                if should_prune(ub, ctx.float_break_threshold) {
                    return None;
                }
                Some((g_idx, ub))
            })
            .collect();
        hop2_groups.sort_unstable_by(|a, b| cmp_ub_desc(a.1, b.1).then_with(|| a.0.cmp(&b.0)));

        if !hop2_groups.is_empty() {
            let h2_len = hop2_groups.len();
            let h2_arc = Arc::new(hop2_groups);
            let h2_c = Arc::clone(&h2_arc);
            let locals = flat_run_collectors_on_pool(
                pool,
                hint,
                "enum-h2",
                &ctx,
                h2_len,
                h2_len,
                1,
                overlay.cancel_flag,
                move |local, idx| {
                    let (g_idx, ub2_g) = h2_c[idx];
                    if !local.local_deadline_hit
                        && !should_prune(ub2_g, local.break_floor_for_hops(2))
                    {
                        local.run_2hop_group(g_idx);
                    }
                },
            )?;
            for local in locals {
                merge_collector(
                    local,
                    &mut total_expanded,
                    &mut total_joins,
                    &mut deadline_hit,
                    &mut merged_buckets,
                    &mut merged_keys,
                    &mut merged_uncapped,
                );
            }
        }
    }

    if deadline_expired_with_clock(overlay.deadline_at_ms, clock) {
        deadline_hit = true;
        ctx.shared
            .deadline_hit_flag
            .store(true, AtomicOrdering::Relaxed);
    }

    let mut early_stop_emitted: Option<Vec<(Vec<usize>, BigUint, BigUint)>> = None;

    if !deadline_hit
        && !ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Acquire)
        && !overlay
            .cancel_flag
            .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
        && !ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
        && max_hops > 2
    {
        if let Some(cb) = on_hop_completed.as_mut() {
            let snap = if let Some(cap) = max_results_cap {
                snapshot_capped_buckets_up_to(
                    pool,
                    hint,
                    &ctx,
                    &mut merged_buckets,
                    0,
                    cap,
                    eff_threads,
                    overlay.cancel_flag,
                )?
            } else {
                merged_uncapped
                    .iter()
                    .filter(|(p, _, _)| p.len() <= 2)
                    .cloned()
                    .collect()
            };
            if !cb(2, &snap) {
                early_stop_emitted = Some(snap);
            }
        }
    }

    let n2_final = merged_buckets[0].len();

    // -------------------------------------------------------------------------
    // Mutually Co-Tightened Phase 2 (3-hop) & Phase 3 (4-hop) on `FlatComputePool`
    // -------------------------------------------------------------------------
    let mut hop3_groups: Vec<(usize, f64)> = Vec::new();
    let mut h3_seed_n = 0usize;
    if early_stop_emitted.is_none() && !deadline_hit && max_hops >= 3 {
        if let Some(cap) = max_results_cap {
            ctx.shared.bucket_caps[1].store(
                exact_round_robin_max_for_b1_with_n4(cap, n2_final, 0),
                AtomicOrdering::Relaxed,
            );
        }
        hop3_groups = root_group_indices
            .iter()
            .filter_map(|&g_idx| {
                let g = &ctx.pair_groups[g_idx];
                let ub_vu2 = ctx
                    .ub2_by_target
                    .get(&g.from)
                    .map_or(0.0, |u2| u2.get_any(&ctx, g.to));
                if ub_vu2 <= 0.0 {
                    return None;
                }
                let ub = mul_ub_admissible(g.root_top_ub_f64, ub_vu2);
                if should_prune(ub, ctx.float_break_threshold) {
                    return None;
                }
                Some((g_idx, ub))
            })
            .collect();
        hop3_groups.sort_unstable_by(|a, b| cmp_ub_desc(a.1, b.1).then_with(|| a.0.cmp(&b.0)));

        if max_hops >= 4 && max_results_cap.is_some() && hop3_groups.len() > 4 {
            h3_seed_n = 4;
            let seed_arc = Arc::new(hop3_groups[..h3_seed_n].to_vec());
            let seed_c = Arc::clone(&seed_arc);
            let chunk_sz = if eff_threads > 1 { 1 } else { h3_seed_n };
            let seed_locals = flat_run_collectors_on_pool(
                pool,
                hint,
                "enum-h3-seed",
                &ctx,
                h3_seed_n,
                chunk_sz,
                eff_threads,
                overlay.cancel_flag,
                move |local, idx| {
                    let (g_idx, ub3_g) = seed_c[idx];
                    if !local.local_deadline_hit
                        && !should_prune(ub3_g, local.break_floor_for_hops(3))
                    {
                        local.run_3hop_group(g_idx);
                    }
                },
            )?;
            for local in seed_locals {
                merge_collector(
                    local,
                    &mut total_expanded,
                    &mut total_joins,
                    &mut deadline_hit,
                    &mut merged_buckets,
                    &mut merged_keys,
                    &mut merged_uncapped,
                );
            }
        }
    }
    let mut h4_ordered_roots: Vec<usize> = Vec::new();
    let mut h4_stage1_split = 0usize;
    let mut h4_stage1_prep: Vec<Prepared4HopGroup> = Vec::new();
    let mut h4_seed_n = 0usize;

    if early_stop_emitted.is_none() && !deadline_hit && max_hops >= 4 {
        if let Some(cap) = max_results_cap {
            let n3_lower = merged_buckets[1].len();
            ctx.shared.bucket_caps[2].store(
                exact_round_robin_max_for_b2(cap, n2_final, n3_lower),
                AtomicOrdering::Relaxed,
            );
        }
        // Exact 1-nanosecond scale-invariant 4-hop priority score combining precomputed
        // `ub3_avoid(v -> u)`, mega-hub `ub2_base(v -> m2) * r2`, and `ub1/ub2` loop bounds!
        let mut scored_roots: Vec<(usize, f64)> = root_group_indices
            .iter()
            .map(|&g_idx| {
                let g = &ctx.pair_groups[g_idx];
                let u = g.from;
                let v = g.to;
                let mut rev_max = ctx.frame_ub1(v, u);
                if let Some(u2) = ctx.ub2_by_target.get(&u) {
                    let ub2_v = u2.get_any(&ctx, v);
                    if !ub2_v.is_finite() {
                        rev_max = f64::INFINITY;
                    } else if ub2_v > rev_max {
                        rev_max = ub2_v;
                    }
                    if let BaseUb2Ref::Dense {
                        ub3_from_dense_out, ..
                    } = &u2.base
                    {
                        let vs = ctx.table.dense_out_slot_of(v);
                        if vs != u8::MAX {
                            let (ub3_av, ub3_any) = ub3_from_dense_out[vs as usize];
                            let u3 = if ctx.allow_repeated_tokens
                                || (ctx.allow_protocol_repeats && g.any_proto)
                            {
                                ub3_any as f64
                            } else {
                                ub3_av as f64
                            };
                            if !u3.is_finite() {
                                rev_max = f64::INFINITY;
                            } else if u3 > rev_max {
                                rev_max = u3;
                            }
                        }
                    }
                    let forbid_u_m1 = if ctx.allow_repeated_tokens
                        || (ctx.allow_protocol_repeats && g.any_proto)
                    {
                        u32::MAX
                    } else {
                        u
                    };
                    for &(m2, r2, _, _) in &u2.mega_in_ov {
                        if m2 == v && !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats {
                            continue;
                        }
                        if let Some(ub2_vm2) =
                            ctx.table.base_ub2_avoiding_precomputed(v, m2, forbid_u_m1)
                        {
                            let u3m = mul_ub_admissible(ub2_vm2, r2);
                            if !u3m.is_finite() {
                                rev_max = f64::INFINITY;
                            } else if u3m > rev_max {
                                rev_max = u3m;
                            }
                        }
                    }
                }
                let score = mul_ub_admissible(g.root_top_ub_f64, rev_max);
                (g_idx, score)
            })
            .collect();
        scored_roots.sort_unstable_by(|a, b| cmp_ub_desc(a.1, b.1).then_with(|| a.0.cmp(&b.0)));
        h4_ordered_roots = scored_roots.into_iter().map(|(g_idx, _)| g_idx).collect();

        let init_floor4 = ctx.float_break_threshold;
        h4_stage1_split = if max_results_cap.is_some() && h4_ordered_roots.len() > 4 {
            4
        } else {
            h4_ordered_roots.len()
        };

        // When `h4_stage1_split <= 4`, fuse Stage 1 `prepare_4hop_group` + `expand_4hop_prepared`
        // into ONE flat wave on `pool` (zero double barrier, L1-hot `m1_cands` per core!).
        if h4_stage1_split > 0 && h4_stage1_split <= 4 {
            let roots_arc = Arc::new(h4_ordered_roots[..h4_stage1_split].to_vec());
            let roots_c = Arc::clone(&roots_arc);
            let chunk_sz = if eff_threads > 1 { 1 } else { h4_stage1_split };
            let seed_locals = flat_run_collectors_on_pool(
                pool,
                hint,
                "enum-h4-seed-fused",
                &ctx,
                h4_stage1_split,
                chunk_sz,
                eff_threads,
                overlay.cancel_flag,
                move |local, idx| {
                    if local.local_deadline_hit {
                        return;
                    }
                    let g_idx = roots_c[idx];
                    let floor_now = local.break_floor_for_hops(4);
                    if let Some(prep) = prepare_4hop_group(local.ctx, g_idx, floor_now) {
                        local.expand_4hop_prepared(&prep);
                    }
                },
            )?;
            for local in seed_locals {
                merge_collector(
                    local,
                    &mut total_expanded,
                    &mut total_joins,
                    &mut deadline_hit,
                    &mut merged_buckets,
                    &mut merged_keys,
                    &mut merged_uncapped,
                );
            }
        } else if h4_stage1_split > 0 {
            let prep_opt: Vec<Option<Prepared4HopGroup>> = {
                let ctx_c = Arc::clone(&ctx);
                let chunk_sz = (h4_stage1_split / (eff_threads * 4)).clamp(1, 4);
                flat_map_items_on_pool(
                    pool,
                    hint,
                    "enum-h4-prep",
                    h4_ordered_roots[..h4_stage1_split].to_vec(),
                    chunk_sz,
                    eff_threads,
                    Arc::clone(&ctx.shared.cancel_flag),
                    overlay.cancel_flag,
                    ctx.deadline_instant,
                    true,
                    move |_idx, &g_idx| prepare_4hop_group(&ctx_c, g_idx, init_floor4),
                )?
            };
            h4_stage1_prep = prep_opt.into_iter().flatten().collect();
            h4_stage1_prep.sort_unstable_by(|a, b| {
                cmp_ub_desc(a.exact_ub4, b.exact_ub4).then_with(|| a.g_idx.cmp(&b.g_idx))
            });

            h4_seed_n = h4_stage1_prep.len().min(4);
            if h4_seed_n > 0 {
                let seed_preps: Vec<Prepared4HopGroup> =
                    h4_stage1_prep.drain(..h4_seed_n).collect();
                h4_seed_n = 0;
                let seed_len = seed_preps.len();
                let seed_arc = Arc::new(seed_preps);
                let seed_c = Arc::clone(&seed_arc);
                let chunk_sz = if eff_threads > 1 { 1 } else { seed_len };
                let seed_locals = flat_run_collectors_on_pool(
                    pool,
                    hint,
                    "enum-h4-seed",
                    &ctx,
                    seed_len,
                    chunk_sz,
                    eff_threads,
                    overlay.cancel_flag,
                    move |local, idx| {
                        let prep = &seed_c[idx];
                        if !local.local_deadline_hit
                            && !should_prune(prep.exact_ub4, local.break_floor_for_hops(4))
                        {
                            local.expand_4hop_prepared(prep);
                        }
                    },
                )?;
                for local in seed_locals {
                    merge_collector(
                        local,
                        &mut total_expanded,
                        &mut total_joins,
                        &mut deadline_hit,
                        &mut merged_buckets,
                        &mut merged_keys,
                        &mut merged_uncapped,
                    );
                }
            }
        }
    }

    // Now tighten `b1_cap` using `n4_lower` AND publish `shared_floor(1)` from `h3_stage1`!
    if let Some(cap) = max_results_cap {
        let n4_lower = merged_buckets[2].len();
        let b1_cap = exact_round_robin_max_for_b1_with_n4(cap, n2_final, n4_lower);
        ctx.shared.bucket_caps[1].store(b1_cap, AtomicOrdering::Relaxed);
        if h3_seed_n > 0 {
            publish_merged_floor(1, b1_cap, &mut merged_buckets);
        }
    }

    if deadline_expired_with_clock(overlay.deadline_at_ms, clock) {
        deadline_hit = true;
        ctx.shared
            .deadline_hit_flag
            .store(true, AtomicOrdering::Relaxed);
    }

    // -------------------------------------------------------------------------
    // Phase 2 Stage 2: Complete 3-hop Cycles against tightened `b1_cap` & `shared_floor(1)`
    // -------------------------------------------------------------------------
    if early_stop_emitted.is_none() && !deadline_hit && max_hops >= 3 && h3_seed_n < hop3_groups.len() {
        let rem_all = &hop3_groups[h3_seed_n..];
        if h3_seed_n > 0 {
            let floor3 = ctx.float_break_threshold.max(if max_results_cap.is_some() {
                ctx.shared_floor(1) * TOP_K_FLOOR_MARGIN
            } else {
                0.0
            });
            let rem_end = rem_all.partition_point(|&(_, ub)| !should_prune(ub, floor3));
            if rem_end > 0 {
                let rem_arc = Arc::new(rem_all[..rem_end].to_vec());
                let rem_c = Arc::clone(&rem_arc);
                let chunk_sz = (rem_end / (eff_threads * 4)).clamp(1, 4);
                let rem_locals = flat_run_collectors_on_pool(
                    pool,
                    hint,
                    "enum-h3-rem",
                    &ctx,
                    rem_end,
                    chunk_sz,
                    eff_threads,
                    overlay.cancel_flag,
                    move |local, idx| {
                        let (g_idx, ub) = rem_c[idx];
                        if !local.local_deadline_hit
                            && !should_prune(ub, local.break_floor_for_hops(3))
                        {
                            local.run_3hop_group(g_idx);
                        }
                    },
                )?;
                for local in rem_locals {
                    merge_collector(
                        local,
                        &mut total_expanded,
                        &mut total_joins,
                        &mut deadline_hit,
                        &mut merged_buckets,
                        &mut merged_keys,
                        &mut merged_uncapped,
                    );
                }
            }
        } else if eff_threads > 1 && hop3_groups.len() >= 6 {
            let seed_n = hop3_groups.len().min(4);
            let seed_arc = Arc::new(hop3_groups[..seed_n].to_vec());
            let seed_c = Arc::clone(&seed_arc);
            let seed_locals = flat_run_collectors_on_pool(
                pool,
                hint,
                "enum-h3-seed-only",
                &ctx,
                seed_n,
                1,
                eff_threads,
                overlay.cancel_flag,
                move |local, idx| {
                    let (g_idx, _) = seed_c[idx];
                    local.run_3hop_group(g_idx);
                },
            )?;
            for local in seed_locals {
                merge_collector(
                    local,
                    &mut total_expanded,
                    &mut total_joins,
                    &mut deadline_hit,
                    &mut merged_buckets,
                    &mut merged_keys,
                    &mut merged_uncapped,
                );
            }
            if max_results_cap.is_some() {
                publish_merged_floor(1, ctx.bucket_cap(1), &mut merged_buckets);
            }
            if !deadline_hit && seed_n < hop3_groups.len() {
                let floor3 = ctx.float_break_threshold.max(if max_results_cap.is_some() {
                    ctx.shared_floor(1) * TOP_K_FLOOR_MARGIN
                } else {
                    0.0
                });
                let rem = &hop3_groups[seed_n..];
                let rem_end = rem.partition_point(|&(_, ub)| !should_prune(ub, floor3));
                if rem_end > 0 {
                    let rem_arc = Arc::new(rem[..rem_end].to_vec());
                    let rem_c = Arc::clone(&rem_arc);
                    let chunk_sz = (rem_end / (eff_threads * 4)).clamp(1, 4);
                    let rem_locals = flat_run_collectors_on_pool(
                        pool,
                        hint,
                        "enum-h3-tail",
                        &ctx,
                        rem_end,
                        chunk_sz,
                        eff_threads,
                        overlay.cancel_flag,
                        move |local, idx| {
                            let (g_idx, ub) = rem_c[idx];
                            if !local.local_deadline_hit
                                && !should_prune(ub, local.break_floor_for_hops(3))
                            {
                                local.run_3hop_group(g_idx);
                            }
                        },
                    )?;
                    for local in rem_locals {
                        merge_collector(
                            local,
                            &mut total_expanded,
                            &mut total_joins,
                            &mut deadline_hit,
                            &mut merged_buckets,
                            &mut merged_keys,
                            &mut merged_uncapped,
                        );
                    }
                }
            }
        } else {
            let h3_len = hop3_groups.len();
            let h3_arc = Arc::new(hop3_groups);
            let h3_c = Arc::clone(&h3_arc);
            let chunk_sz = (h3_len / 4).clamp(1, 8);
            let locals = flat_run_collectors_on_pool(
                pool,
                hint,
                "enum-h3-serial",
                &ctx,
                h3_len,
                chunk_sz,
                eff_threads,
                overlay.cancel_flag,
                move |local, idx| {
                    let (g_idx, ub3_g) = h3_c[idx];
                    if !local.local_deadline_hit
                        && !should_prune(ub3_g, local.break_floor_for_hops(3))
                    {
                        local.run_3hop_group(g_idx);
                    }
                },
            )?;
            for local in locals {
                merge_collector(
                    local,
                    &mut total_expanded,
                    &mut total_joins,
                    &mut deadline_hit,
                    &mut merged_buckets,
                    &mut merged_keys,
                    &mut merged_uncapped,
                );
            }
        }
        if max_results_cap.is_some() {
            publish_merged_floor(1, ctx.bucket_cap(1), &mut merged_buckets);
        }
    }

    if deadline_expired_with_clock(overlay.deadline_at_ms, clock) {
        deadline_hit = true;
        ctx.shared
            .deadline_hit_flag
            .store(true, AtomicOrdering::Relaxed);
    }

    if early_stop_emitted.is_none()
        && !deadline_hit
        && !ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Acquire)
        && !overlay
            .cancel_flag
            .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
        && !ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
        && max_hops > 3
    {
        if let Some(cb) = on_hop_completed.as_mut() {
            // Snapshot buckets `0..=1` ONLY (`2..=3` hop) so Phase 2/3 co-tightening stays 100%
            // intact while NEVER leaking seeded 4-hop cycles into the `h = 3` callback!
            let snap = if let Some(cap) = max_results_cap {
                snapshot_capped_buckets_up_to(
                    pool,
                    hint,
                    &ctx,
                    &mut merged_buckets,
                    1,
                    cap,
                    eff_threads,
                    overlay.cancel_flag,
                )?
            } else {
                merged_uncapped
                    .iter()
                    .filter(|(p, _, _)| p.len() <= 3)
                    .cloned()
                    .collect()
            };
            if !cb(3, &snap) {
                early_stop_emitted = Some(snap);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Phase 3 Stage 2: Tighten `b2_cap` using exact `(n2, n3)`, publish tight `shared_floors[2]`,
    // prepare ALL remaining 4-hop roots against that tight floor, and expand any survivors.
    // -------------------------------------------------------------------------
    if early_stop_emitted.is_none() && !deadline_hit && max_hops >= 4 {
        if let Some(cap) = max_results_cap {
            let n3 = merged_buckets[1].len();
            let b2_cap = exact_round_robin_max_for_b2(cap, n2_final, n3);
            ctx.shared.bucket_caps[2].store(b2_cap, AtomicOrdering::Relaxed);
            publish_merged_floor(2, b2_cap, &mut merged_buckets);
        }

        if !deadline_hit
            && (h4_stage1_split < h4_ordered_roots.len() || h4_seed_n < h4_stage1_prep.len())
        {
            let floor4 = ctx.float_break_threshold.max(if max_results_cap.is_some() {
                ctx.shared_floor(2) * TOP_K_FLOOR_MARGIN
            } else {
                0.0
            });
            let mut rem_prep: Vec<Prepared4HopGroup> = if h4_stage1_split < h4_ordered_roots.len() {
                let tail = h4_ordered_roots[h4_stage1_split..].to_vec();
                let ctx_c = Arc::clone(&ctx);
                let chunk_sz = (tail.len() / (eff_threads * 4)).clamp(1, 4);
                let prep_opt: Vec<Option<Prepared4HopGroup>> = flat_map_items_on_pool(
                    pool,
                    hint,
                    "enum-h4-prep-rem",
                    tail,
                    chunk_sz,
                    eff_threads,
                    Arc::clone(&ctx.shared.cancel_flag),
                    overlay.cancel_flag,
                    ctx.deadline_instant,
                    true,
                    move |_idx, &g_idx| prepare_4hop_group(&ctx_c, g_idx, floor4),
                )?;
                prep_opt.into_iter().flatten().collect()
            } else {
                Vec::new()
            };
            if h4_seed_n < h4_stage1_prep.len() {
                for prep in h4_stage1_prep.drain(h4_seed_n..) {
                    if !should_prune(prep.exact_ub4, floor4) {
                        rem_prep.push(prep);
                    }
                }
            }
            rem_prep.sort_unstable_by(|a, b| {
                cmp_ub_desc(a.exact_ub4, b.exact_ub4).then_with(|| a.g_idx.cmp(&b.g_idx))
            });
            let rem_end = rem_prep.partition_point(|p| !should_prune(p.exact_ub4, floor4));
            if rem_end > 0 {
                rem_prep.truncate(rem_end);
                let rem_arc = Arc::new(rem_prep);
                let rem_c = Arc::clone(&rem_arc);
                let chunk_sz = (rem_end / (eff_threads * 4)).clamp(1, 4);
                let rem_locals = flat_run_collectors_on_pool(
                    pool,
                    hint,
                    "enum-h4-expand-rem",
                    &ctx,
                    rem_end,
                    chunk_sz,
                    eff_threads,
                    overlay.cancel_flag,
                    move |local, idx| {
                        let prep = &rem_c[idx];
                        if !local.local_deadline_hit
                            && !should_prune(prep.exact_ub4, local.break_floor_for_hops(4))
                        {
                            local.expand_4hop_prepared(prep);
                        }
                    },
                )?;
                for local in rem_locals {
                    merge_collector(
                        local,
                        &mut total_expanded,
                        &mut total_joins,
                        &mut deadline_hit,
                        &mut merged_buckets,
                        &mut merged_keys,
                        &mut merged_uncapped,
                    );
                }
            }
        }
        if max_results_cap.is_some() {
            publish_merged_floor(2, ctx.bucket_cap(2), &mut merged_buckets);
        }
    }

    if deadline_expired_with_clock(overlay.deadline_at_ms, clock) {
        deadline_hit = true;
        ctx.shared
            .deadline_hit_flag
            .store(true, AtomicOrdering::Relaxed);
    }

    if early_stop_emitted.is_none()
        && !deadline_hit
        && !ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Acquire)
        && !overlay
            .cancel_flag
            .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
        && !ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
        && max_hops > 4
    {
        if let Some(cb) = on_hop_completed.as_mut() {
            let snap = if let Some(cap) = max_results_cap {
                snapshot_capped_buckets_up_to(
                    pool,
                    hint,
                    &ctx,
                    &mut merged_buckets,
                    2,
                    cap,
                    eff_threads,
                    overlay.cancel_flag,
                )?
            } else {
                merged_uncapped
                    .iter()
                    .filter(|(p, _, _)| p.len() <= 4)
                    .cloned()
                    .collect()
            };
            if !cb(4, &snap) {
                early_stop_emitted = Some(snap);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Phase 4: Exact 5-hop & 6-hop Cycles (ONLY when `max_hops >= 5`)
    // -------------------------------------------------------------------------
    if early_stop_emitted.is_none()
        && !deadline_hit
        && max_hops >= 5
        && !overlay
            .cancel_flag
            .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
        && !ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
    {
        if let Some(cap) = max_results_cap {
            let n2 = merged_buckets[0].len();
            let n3 = merged_buckets[1].len();
            let n4 = merged_buckets[2].len();
            ctx.shared.bucket_caps[3].store(
                exact_round_robin_max_for_b3(cap, n2, n3, n4),
                AtomicOrdering::Relaxed,
            );
        }

        // Group Phase 4 root groups by target `u` and order targets descending by best admissible
        // root UB so hot targets tighten `shared_floors[3]` in the very first batch. Build and
        // release `DeepTargetBounds` (`ub3`/`ub4`) in memory-bounded streaming batches (`<= mem_limit/4`,
        // max 32 targets/batch) so even 6-hop cold BlockScan over thousands of targets NEVER OOMs (`P0-05`)!
        let mut roots_by_src: FxHashMap<u32, Vec<usize>> = FxHashMap::default();
        for &g_idx in &root_group_indices {
            roots_by_src
                .entry(ctx.pair_groups[g_idx].from)
                .or_default()
                .push(g_idx);
        }
        let mut deep_target_order: Vec<(f64, u32)> = unique_root_srcs
            .iter()
            .filter_map(|&u| {
                let u2 = ctx.ub2_by_target.get(&u)?;
                let best_root = roots_by_src
                    .get(&u)?
                    .iter()
                    .map(|&g_idx| ctx.pair_groups[g_idx].root_top_ub_f64)
                    .fold(0.0_f64, |acc, r| {
                        if !r.is_finite() {
                            f64::INFINITY
                        } else {
                            acc.max(r)
                        }
                    });
                Some((mul_ub_admissible(best_root, u2.max_ub2), u))
            })
            .collect();
        deep_target_order.sort_unstable_by(|a, b| cmp_ub_desc(a.0, b.0).then_with(|| a.1.cmp(&b.1)));
        let ordered_targets: Vec<u32> = deep_target_order.into_iter().map(|(_, u)| u).collect();

        let per_target_bytes = ctx
            .table
            .live_tok_count()
            .saturating_mul(if max_hops >= 6 { 16 } else { 8 })
            .max(1);
        let target_batch_size = ((mem_limit / 4) / per_target_bytes).clamp(1, 32);
        let need_ub4 = max_hops >= 6;
        // Uniform per-hop streaming (#930): when `on_hop_completed` is provided and `max_hops == 6`,
        // execute ALL 5-hop tasks first, fire `on_hop_completed(5, ...)`, and ONLY then resume into
        // 6-hop tasks on the EXACT SAME `DeepTargetBounds` (single-batch common path) or block-cached
        // `BaseDeepTargetBounds` (multi-batch cold path) — ZERO rebuild between hop 5 and hop 6!
        let split_h5_h6_stream = on_hop_completed.is_some() && max_hops >= 6;
        let multi_batch_split = split_h5_h6_stream && ordered_targets.len() > target_batch_size;
        let phase4_passes: &[(bool, bool, bool)] = if multi_batch_split {
            &[(false, true, false), (true, false, true)]
        } else {
            &[(need_ub4, true, max_hops >= 6)]
        };

        'phase4_outer: for &(pass_need_ub4, run_h5, run_h6) in phase4_passes {
            if early_stop_emitted.is_some()
                || deadline_hit
                || ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                || overlay
                    .cancel_flag
                    .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                || ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
            {
                break;
            }
        for target_chunk in ordered_targets.chunks(target_batch_size) {
            if early_stop_emitted.is_some()
                || deadline_hit
                || ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                || overlay
                    .cancel_flag
                    .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                || ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
            {
                break;
            }
            if deadline_expired_with_clock(overlay.deadline_at_ms, clock) {
                deadline_hit = true;
                ctx.shared
                    .deadline_hit_flag
                    .store(true, AtomicOrdering::Relaxed);
                break;
            }

            // C12.2C: Resolve single-flight `BaseDeepTargetBounds` strictly on the external
            // coordinator thread BEFORE submitting flat tasks to `FlatComputePool` so ZERO
            // `mev-hot-*` worker thread EVER parks on a `Condvar`!
            let mut pre_base_by_u: FxHashMap<u32, Arc<BaseDeepTargetBounds>> =
                FxHashMap::with_capacity_and_hasher(target_chunk.len(), Default::default());
            let mut pre_mega_bases: FxHashMap<u32, Arc<BaseDeepTargetBounds>> =
                FxHashMap::default();
            for &u in target_chunk {
                if overlay
                    .cancel_flag
                    .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                    || ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
                {
                    return Err("cancelled".to_string());
                }
                if ctx.shared.deadline_hit_flag.load(AtomicOrdering::Relaxed)
                    || ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                {
                    break;
                }
                let Some(u2) = ctx.ub2_by_target.get(&u) else {
                    continue;
                };
                let Some(base_u) = table.get_or_build_base_deep_bounds(
                    u,
                    pass_need_ub4,
                    overlay.cancel_flag,
                    overlay.deadline_at_ms,
                    &ctx.shared.deadline_hit_flag,
                    clock,
                    &ctx.shared.memory_limit_hit_flag,
                ) else {
                    break;
                };
                pre_base_by_u.insert(u, base_u);
                if pass_need_ub4 {
                    for &(m2, _, _, _) in &u2.mega_in_ov {
                        if pre_mega_bases.contains_key(&m2) {
                            continue;
                        }
                        if table.in_pairs_of(m2).len() > MEGA_IN_OV_DEG_THRESHOLD
                            && table.precomputed_ub2.contains_key(&m2)
                        {
                            let Some(base_m2) = table.get_or_build_base_deep_bounds(
                                m2,
                                false,
                                overlay.cancel_flag,
                                overlay.deadline_at_ms,
                                &ctx.shared.deadline_hit_flag,
                                clock,
                                &ctx.shared.memory_limit_hit_flag,
                            ) else {
                                break;
                            };
                            pre_mega_bases.insert(m2, base_m2);
                        }
                    }
                }
            }

            if overlay
                .cancel_flag
                .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                || ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
            {
                return Err("cancelled".to_string());
            }

            let built_deep: Vec<(u32, DeepTargetBounds)> =
                if eff_threads > 1 && target_chunk.len() >= 4 {
                    let pre_base_arc = Arc::new(pre_base_by_u);
                    let pre_mega_arc = Arc::new(pre_mega_bases);
                    let ctx_c = Arc::clone(&ctx);
                    let pb_c = Arc::clone(&pre_base_arc);
                    let pm_c = Arc::clone(&pre_mega_arc);
                    let built_opt: Vec<Option<(u32, DeepTargetBounds)>> = flat_map_items_on_pool(
                        pool,
                        hint,
                        "enum-deep-bounds",
                        target_chunk.to_vec(),
                        1,
                        eff_threads,
                        Arc::clone(&ctx.shared.cancel_flag),
                        overlay.cancel_flag,
                        ctx.deadline_instant,
                        true,
                        move |_idx, &u| {
                            let u2 = ctx_c.ub2_by_target.get(&u)?;
                            let pre_b = pb_c.get(&u).cloned();
                            let d = DeepTargetBounds::build_with_pre_resolved_bases(
                                &ctx_c.table,
                                u,
                                u2,
                                &ctx_c.pair_groups,
                                &ctx_c.group_by_pair,
                                &ctx_c.in_ov_groups_by_token,
                                pass_need_ub4,
                                Some(&ctx_c.shared.cancel_flag),
                                f64::INFINITY,
                                ctx_c.deadline_instant,
                                &ctx_c.shared.deadline_hit_flag,
                                None,
                                &ctx_c.shared.mem_used,
                                mem_limit,
                                &ctx_c.shared.memory_limit_hit_flag,
                                pre_b,
                                Some(&pm_c),
                            )?;
                            Some((u, d))
                        },
                    )?;
                    built_opt.into_iter().flatten().collect()
                } else {
                    target_chunk
                        .iter()
                        .filter_map(|&u| {
                            let u2 = ctx.ub2_by_target.get(&u)?;
                            let pre_b = pre_base_by_u.get(&u).cloned();
                            let d = DeepTargetBounds::build_with_pre_resolved_bases(
                                &ctx.table,
                                u,
                                u2,
                                &ctx.pair_groups,
                                &ctx.group_by_pair,
                                &ctx.in_ov_groups_by_token,
                                pass_need_ub4,
                                overlay.cancel_flag,
                                overlay.deadline_at_ms,
                                ctx.deadline_instant,
                                &ctx.shared.deadline_hit_flag,
                                clock,
                                &ctx.shared.mem_used,
                                mem_limit,
                                &ctx.shared.memory_limit_hit_flag,
                                pre_b,
                                Some(&pre_mega_bases),
                            )?;
                            Some((u, d))
                        })
                        .collect()
                };
            let mut batch_deep_map: FxHashMap<u32, DeepTargetBounds> =
                FxHashMap::with_capacity_and_hasher(built_deep.len(), Default::default());
            for (u, d) in built_deep {
                batch_deep_map.insert(u, d);
            }
            let batch_deep = Arc::new(batch_deep_map);

            if ctx.shared.deadline_hit_flag.load(AtomicOrdering::Relaxed) {
                deadline_hit = true;
            }

            if !deadline_hit
                && !overlay
                    .cancel_flag
                    .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                && !ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
            {
                let b0 = eff_threads.max(1);
                let b1 = b0.saturating_mul(2);
                let b2 = b0.saturating_mul(4);
                let mut run_deep_tasks =
                    |tasks: &[(f64, usize, usize, usize)],
                     deadline_hit: &mut bool,
                     merged_buckets: &mut [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT],
                     merged_uncapped: &mut Vec<(Vec<usize>, BigUint, BigUint)>|
                     -> std::result::Result<(), String> {
                        let mut cursor = 0usize;
                        while cursor < tasks.len()
                            && !*deadline_hit
                            && !overlay
                                .cancel_flag
                                .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                            && !ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
                        {
                            if deadline_expired_with_clock(overlay.deadline_at_ms, clock) {
                                *deadline_hit = true;
                                ctx.shared
                                    .deadline_hit_flag
                                    .store(true, AtomicOrdering::Relaxed);
                                break;
                            }
                            let cur_floor =
                                ctx.float_break_threshold.max(if max_results_cap.is_some() {
                                    ctx.shared_floor(3) * TOP_K_FLOOR_MARGIN
                                } else {
                                    0.0
                                });
                            if should_prune(tasks[cursor].0, cur_floor) {
                                break;
                            }
                            let batch_size = if cursor == 0 {
                                b0
                            } else if cursor < b0 + b1 {
                                b1
                            } else {
                                b2
                            };
                            let end = (cursor + batch_size).min(tasks.len());
                            let slice_vec = tasks[cursor..end].to_vec();
                            let slice_len = slice_vec.len();
                            let slice_arc = Arc::new(slice_vec);
                            let slice_c = Arc::clone(&slice_arc);
                            let bd_c = Arc::clone(&batch_deep);
                            let locals = flat_run_collectors_on_pool(
                                pool,
                                hint,
                                "enum-deep-wave",
                                &ctx,
                                slice_len,
                                1,
                                eff_threads,
                                overlay.cancel_flag,
                                move |local, idx| {
                                    let (task_ub, g_idx, e0_pos, h) = slice_c[idx];
                                    if !local.local_deadline_hit
                                        && !should_prune(
                                            task_ub,
                                            local.break_floor_for_hops(h),
                                        )
                                    {
                                        if let Some(deep_u) =
                                            bd_c.get(&local.ctx.pair_groups[g_idx].from)
                                        {
                                            local.run_deep_hop_edge(g_idx, e0_pos, h, deep_u);
                                        }
                                    }
                                },
                            )?;
                            for local in locals {
                                merge_collector(
                                    local,
                                    &mut total_expanded,
                                    &mut total_joins,
                                    deadline_hit,
                                    merged_buckets,
                                    &mut merged_keys,
                                    merged_uncapped,
                                );
                            }
                            if max_results_cap.is_some() {
                                publish_merged_floor(3, ctx.bucket_cap(3), merged_buckets);
                            }
                            cursor = end;
                        }
                        if max_results_cap.is_some() {
                            publish_merged_floor(3, ctx.bucket_cap(3), merged_buckets);
                        }
                        Ok(())
                    };

                const DEEP_TASK_BYTES: usize = std::mem::size_of::<(f64, usize, usize, usize)>();
                const RAW_6_CAND_BYTES: usize = std::mem::size_of::<(u32, usize)>();
                const SURV_6_GROUP_BYTES: usize = std::mem::size_of::<(usize, f64)>();
                let mut tasks_5: Vec<(f64, usize, usize, usize)> = Vec::new();
                let mut tasks_5_charged_bytes = 0usize;
                let mut h5_seed_n = 0usize;
                if run_h5 {
                    let cur_floor5 = ctx.float_break_threshold.max(if max_results_cap.is_some() {
                        ctx.shared_floor(3) * TOP_K_FLOOR_MARGIN
                    } else {
                        0.0
                    });
                    'build_tasks_5: for &u in target_chunk {
                        let Some(d) = batch_deep.get(&u) else {
                            continue;
                        };
                        let Some(g_list) = roots_by_src.get(&u) else {
                            continue;
                        };
                        for &g_idx in g_list {
                            let g = &ctx.pair_groups[g_idx];
                            let tail_ub = if d.has_ub4() {
                                d.eff_ub4(&ctx.table, g.to)
                            } else {
                                mul_ub_admissible(ctx.frame_max_any_out_ub1(g.to), d.max_ub3)
                            };
                            if tail_ub <= 0.0 {
                                continue;
                            }
                            if should_prune(
                                mul_ub_admissible(g.root_top_ub_f64, tail_ub),
                                cur_floor5,
                            ) {
                                continue;
                            }
                            for &e0_pos in &g.edges {
                                let e0 = &ctx.active_overlays[e0_pos];
                                let e0_ub = mul_ub_admissible(e0.quote_ub_f64, tail_ub);
                                if should_prune(e0_ub, cur_floor5) {
                                    break;
                                }
                                if !ctx.is_root_overlay(e0.role)
                                    || !ctx.root_can_reach_required_roles(e0_pos, e0.role)
                                {
                                    continue;
                                }
                                if !ctx.charge_mem(DEEP_TASK_BYTES) {
                                    deadline_hit = true;
                                    break 'build_tasks_5;
                                }
                                tasks_5_charged_bytes =
                                    tasks_5_charged_bytes.saturating_add(DEEP_TASK_BYTES);
                                tasks_5.push((e0_ub, g_idx, e0_pos, 5));
                            }
                        }
                    }
                    tasks_5.sort_unstable_by(|a, b| {
                        cmp_ub_desc(a.0, b.0)
                            .then_with(|| a.1.cmp(&b.1))
                            .then_with(|| a.2.cmp(&b.2))
                    });
                    h5_seed_n = if run_h6 && !split_h5_h6_stream {
                        let seed_target = if max_results_cap.is_some() {
                            eff_threads.max(4)
                        } else {
                            4
                        };
                        tasks_5.len().min(seed_target)
                    } else {
                        tasks_5.len()
                    };
                    if h5_seed_n > 0
                        && !deadline_hit
                        && !ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                    {
                        run_deep_tasks(
                            &tasks_5[..h5_seed_n],
                            &mut deadline_hit,
                            &mut merged_buckets,
                            &mut merged_uncapped,
                        )?;
                    }
                }

                // Single-batch `h = 5 -> h = 6` streaming callback: fire `on_hop_completed(5, ...)`
                // right after ALL 5-hop tasks finish, BEFORE running 6-hop tasks on the SAME `batch_deep`!
                if split_h5_h6_stream
                    && !multi_batch_split
                    && !deadline_hit
                    && !ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Acquire)
                    && !overlay
                        .cancel_flag
                        .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                    && !ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
                {
                    if let Some(cb) = on_hop_completed.as_mut() {
                        let snap = if let Some(cap) = max_results_cap {
                            snapshot_capped_buckets_up_to(
                                pool,
                                hint,
                                &ctx,
                                &mut merged_buckets,
                                3,
                                cap,
                                eff_threads,
                                overlay.cancel_flag,
                            )?
                        } else {
                            merged_uncapped
                                .iter()
                                .filter(|(p, _, _)| p.len() <= 5)
                                .cloned()
                                .collect()
                        };
                        if !cb(5, &snap) {
                            early_stop_emitted = Some(snap);
                        }
                    }
                }

                if early_stop_emitted.is_none()
                    && run_h6
                    && !deadline_hit
                    && !ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                    && !overlay
                        .cancel_flag
                        .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                    && !ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
                {
                    let cur_floor6 = ctx.float_break_threshold.max(if max_results_cap.is_some() {
                        ctx.shared_floor(3) * TOP_K_FLOOR_MARGIN
                    } else {
                        0.0
                    });
                    let mut raw_6_cands: Vec<(u32, usize)> = Vec::new();
                    let mut raw_6_charged_bytes = 0usize;
                    'build_raw_6: for &u in target_chunk {
                        let Some(d) = batch_deep.get(&u) else {
                            continue;
                        };
                        if d.max_ub4 <= 0.0 {
                            continue;
                        }
                        let Some(g_list) = roots_by_src.get(&u) else {
                            continue;
                        };
                        for &g_idx in g_list {
                            let g = &ctx.pair_groups[g_idx];
                            let loose_tail =
                                mul_ub_admissible(ctx.frame_max_any_out_ub1(g.to), d.max_ub4);
                            if loose_tail <= 0.0
                                || should_prune(
                                    mul_ub_admissible(g.root_top_ub_f64, loose_tail),
                                    cur_floor6,
                                )
                            {
                                continue;
                            }
                            if !ctx.charge_mem(RAW_6_CAND_BYTES) {
                                deadline_hit = true;
                                break 'build_raw_6;
                            }
                            raw_6_charged_bytes =
                                raw_6_charged_bytes.saturating_add(RAW_6_CAND_BYTES);
                            raw_6_cands.push((u, g_idx));
                        }
                    }

                    let surviving_6_groups: Vec<(usize, f64)> = if deadline_hit
                        || ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                    {
                        Vec::new()
                    } else if eff_threads > 1 && raw_6_cands.len() >= 4 {
                        let ctx_c = Arc::clone(&ctx);
                        let bd_c = Arc::clone(&batch_deep);
                        let chunk_sz = (raw_6_cands.len() / (eff_threads * 4)).clamp(1, 4);
                        let surv_opt: Vec<Option<(usize, f64)>> = flat_map_items_on_pool(
                            pool,
                            hint,
                            "enum-ub5-screen",
                            raw_6_cands,
                            chunk_sz,
                            eff_threads,
                            Arc::clone(&ctx.shared.cancel_flag),
                            overlay.cancel_flag,
                            ctx.deadline_instant,
                            true,
                            move |_idx, &(u, g_idx)| {
                                let d = bd_c.get(&u)?;
                                let g = &ctx_c.pair_groups[g_idx];
                                let tail_ub5 = compute_exact_ub5_tail(
                                    &ctx_c,
                                    d,
                                    g.to,
                                    g.root_top_ub_f64,
                                    cur_floor6,
                                );
                                if tail_ub5 <= 0.0 {
                                    return None;
                                }
                                if should_prune(
                                    mul_ub_admissible(g.root_top_ub_f64, tail_ub5),
                                    cur_floor6,
                                ) {
                                    return None;
                                }
                                Some((g_idx, tail_ub5))
                            },
                        )?;
                        surv_opt.into_iter().flatten().collect()
                    } else {
                        raw_6_cands
                            .iter()
                            .filter_map(|&(u, g_idx)| {
                                let d = batch_deep.get(&u)?;
                                let g = &ctx.pair_groups[g_idx];
                                let tail_ub5 = compute_exact_ub5_tail(
                                    &ctx,
                                    d,
                                    g.to,
                                    g.root_top_ub_f64,
                                    cur_floor6,
                                );
                                if tail_ub5 <= 0.0 {
                                    return None;
                                }
                                if should_prune(
                                    mul_ub_admissible(g.root_top_ub_f64, tail_ub5),
                                    cur_floor6,
                                ) {
                                    return None;
                                }
                                Some((g_idx, tail_ub5))
                            })
                            .collect()
                    };
                    ctx.release_mem(raw_6_charged_bytes);

                    let surv_6_charged_bytes =
                        surviving_6_groups.len().saturating_mul(SURV_6_GROUP_BYTES);
                    let surv_6_charged = if surv_6_charged_bytes > 0 {
                        if ctx.charge_mem(surv_6_charged_bytes) {
                            true
                        } else {
                            deadline_hit = true;
                            false
                        }
                    } else {
                        false
                    };
                    if ctx.shared.deadline_hit_flag.load(AtomicOrdering::Relaxed) {
                        deadline_hit = true;
                    }
                    if !deadline_hit && !ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed) {
                        let mut remaining_tasks: Vec<(f64, usize, usize, usize)> = Vec::new();
                        let mut remaining_tasks_charged_bytes = 0usize;
                        'build_rem_6: for &(g_idx, tail_ub5) in &surviving_6_groups {
                            let g = &ctx.pair_groups[g_idx];
                            for &e0_pos in &g.edges {
                                let e0 = &ctx.active_overlays[e0_pos];
                                let e0_ub = mul_ub_admissible(e0.quote_ub_f64, tail_ub5);
                                if should_prune(e0_ub, cur_floor6) {
                                    break;
                                }
                                if !ctx.is_root_overlay(e0.role)
                                    || !ctx.root_can_reach_required_roles(e0_pos, e0.role)
                                {
                                    continue;
                                }
                                if !ctx.charge_mem(DEEP_TASK_BYTES) {
                                    deadline_hit = true;
                                    break 'build_rem_6;
                                }
                                remaining_tasks_charged_bytes =
                                    remaining_tasks_charged_bytes.saturating_add(DEEP_TASK_BYTES);
                                remaining_tasks.push((e0_ub, g_idx, e0_pos, 6));
                            }
                        }
                        if !deadline_hit
                            && !ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                        {
                            for &t5 in &tasks_5[h5_seed_n..] {
                                if !should_prune(t5.0, cur_floor6) {
                                    if !ctx.charge_mem(DEEP_TASK_BYTES) {
                                        deadline_hit = true;
                                        break;
                                    }
                                    remaining_tasks_charged_bytes = remaining_tasks_charged_bytes
                                        .saturating_add(DEEP_TASK_BYTES);
                                    remaining_tasks.push(t5);
                                }
                            }
                        }
                        if !deadline_hit
                            && !ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                        {
                            remaining_tasks.sort_unstable_by(|a, b| {
                                cmp_ub_desc(a.0, b.0)
                                    .then_with(|| a.3.cmp(&b.3))
                                    .then_with(|| a.1.cmp(&b.1))
                                    .then_with(|| a.2.cmp(&b.2))
                            });
                            run_deep_tasks(
                                &remaining_tasks,
                                &mut deadline_hit,
                                &mut merged_buckets,
                                &mut merged_uncapped,
                            )?;
                        }
                        drop(remaining_tasks);
                        ctx.release_mem(remaining_tasks_charged_bytes);
                    }
                    drop(surviving_6_groups);
                    if surv_6_charged {
                        ctx.release_mem(surv_6_charged_bytes);
                    }
                }
                drop(tasks_5);
                ctx.release_mem(tasks_5_charged_bytes);
            }

            let release_bytes: usize = batch_deep.values().map(DeepTargetBounds::charged_bytes).sum();
            drop(batch_deep);
            release_mem(&ctx.shared.mem_used, release_bytes);
        }
            // Multi-batch cold query: fire `on_hop_completed(5, ...)` after Pass 0 finishes ALL 5-hop chunks!
            if multi_batch_split
                && run_h5
                && !run_h6
                && early_stop_emitted.is_none()
                && !deadline_hit
                && !ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Acquire)
                && !overlay
                    .cancel_flag
                    .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                && !ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
            {
                if let Some(cb) = on_hop_completed.as_mut() {
                    let snap = if let Some(cap) = max_results_cap {
                        snapshot_capped_buckets_up_to(
                            pool,
                            hint,
                            &ctx,
                            &mut merged_buckets,
                            3,
                            cap,
                            eff_threads,
                            overlay.cancel_flag,
                        )?
                    } else {
                        merged_uncapped
                            .iter()
                            .filter(|(p, _, _)| p.len() <= 5)
                            .cloned()
                            .collect()
                    };
                    if !cb(5, &snap) {
                        early_stop_emitted = Some(snap);
                        break 'phase4_outer;
                    }
                }
            }
        }
        // Edge case: `ordered_targets` was empty during split `h = 5 -> h = 6` streaming -> still fire `h = 5`!
        if split_h5_h6_stream
            && ordered_targets.is_empty()
            && early_stop_emitted.is_none()
            && !deadline_hit
            && !ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Acquire)
            && !overlay
                .cancel_flag
                .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
            && !ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
        {
            if let Some(cb) = on_hop_completed.as_mut() {
                let snap = if let Some(cap) = max_results_cap {
                    snapshot_capped_buckets_up_to(
                        pool,
                        hint,
                        &ctx,
                        &mut merged_buckets,
                        3,
                        cap,
                        eff_threads,
                        overlay.cancel_flag,
                    )?
                } else {
                    merged_uncapped
                        .iter()
                        .filter(|(p, _, _)| p.len() <= 5)
                        .cloned()
                        .collect()
                };
                if !cb(5, &snap) {
                    early_stop_emitted = Some(snap);
                }
            }
        }
    }

    if overlay.cancel_flag.is_some_and(|f| f.load(AtomicOrdering::Relaxed))
        || ctx.shared.cancel_flag.load(AtomicOrdering::Acquire)
    {
        return Err("cancelled".to_string());
    }
    let mem_limit_hit = ctx.shared.memory_limit_hit_flag.load(AtomicOrdering::Acquire);
    if ctx.shared.deadline_hit_flag.load(AtomicOrdering::Relaxed) && !mem_limit_hit {
        deadline_hit = true;
    }

    let emitted: Vec<(Vec<usize>, BigUint, BigUint)> = if let Some(early) = early_stop_emitted {
        early
    } else {
        let final_out = if let Some(cap) = max_results_cap {
            let mut out = Vec::with_capacity(cap.min(4096));
            flush_capped_buckets(
                pool,
                hint,
                &ctx,
                merged_buckets,
                cap,
                eff_threads,
                overlay.cancel_flag,
                &mut |path, n, d| {
                    out.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )?;
            out
        } else {
            merged_uncapped
        };
        if !deadline_hit && !mem_limit_hit {
            if let Some(cb) = on_hop_completed.as_mut() {
                let _ = cb(max_hops as u8, &final_out);
            }
        }
        final_out
    };
    let total_closed = emitted.len() as u64;

    stats.expanded = total_expanded as f64;
    stats.joins = total_joins as f64;
    stats.signal_matched = total_joins as f64;
    stats.closed = total_closed as f64;
    let ppj = total_prefix_pruned_joint.load(AtomicOrdering::Relaxed) as f64;
    stats.prefix_pruned_joint = Some(ppj);
    stats.prefix_pruned_total = ppj;
    stats.final_hop_unclosed_pruned =
        Some(total_final_hop_unclosed.load(AtomicOrdering::Relaxed) as f64);
    stats.deadline_hit = deadline_hit && !mem_limit_hit;
    stats.phase = if mem_limit_hit {
        "memory_limit".into()
    } else if deadline_hit {
        "interrupted".into()
    } else {
        "complete".into()
    };
    Ok((stats, emitted))
}

impl<'a> LocalClosureCollector<'a> {
    /// Expands a single ordered BlockScan seed pair `(b: u -> m, s: m -> v)` across 2–4 hops
    /// reusing the EXACT SAME `admit_cycle`, `close_final_hop`, `collect_2hop_mids`, `FrameUb2`,
    /// `shared_floors`, `try_charge_mem`, and `cancel_flag` primitives as overlay-anchored search!
    #[allow(clippy::too_many_arguments)]
    fn expand_ordered_pair_short_hops(
        &mut self,
        b: u32,
        s: u32,
        u: u32,
        m: u32,
        v: u32,
        p01: f64,
        exact_only: bool,
        max_short_hop: usize,
    ) {
        if self.check_deadline() {
            return;
        }
        let ctx = self.ctx;
        let edges = ctx.session.edges();
        let eb = &edges[b as usize];
        let es = &edges[s as usize];
        let pool_b = eb.pool;
        let pool_s = es.pool;
        let has_extra_bs = ctx.session.has_extra_resources()
            && (!ctx.session.extra_resources_of(b as usize).is_empty()
                || !ctx.session.extra_resources_of(s as usize).is_empty());
        let any_proto_bs = eb.is_protocol || es.is_protocol;
        let uv_funded = ctx.funding_empty
            || ctx.funding_set.contains(&u)
            || ctx.funding_set.contains(&m)
            || ctx.funding_set.contains(&v);
        let eff_p01 = if exact_only { f64::INFINITY } else { p01 };

        // Hop 2 (`u -> m -> u`)
        if u == v {
            let floor2 = self.break_floor_for_hops(2);
            if !should_prune(eff_p01, floor2) {
                self.expanded += 1;
                self.admit_cycle(&[b, s], 0, eff_p01);
            }
        }

        // Hop 3 (`u -> m -> v -> u`)
        if max_short_hop >= 3
            && !self.local_deadline_hit
            && (u != v || ctx.allow_repeated_tokens)
            && uv_funded
        {
            let floor3 = self.break_floor_for_hops(3);
            let ub1_vu = ctx.frame_ub1(v, u);
            if ub1_vu > 0.0 && !should_prune(mul_ub_admissible(eff_p01, ub1_vu), floor3) {
                self.close_final_hop(
                    v,
                    u,
                    u32::MAX,
                    &[b, s],
                    &[pool_b, pool_s],
                    has_extra_bs,
                    0,
                    any_proto_bs,
                    false,
                    u == v,
                    eff_p01,
                    3,
                    None,
                    false,
                );
            }
        }

        // Hop 4 (`u -> m -> v -> m2 -> u`)
        let u_has_in_proto = ctx
            .session
            .token_in_protocol_count()
            .get(u as usize)
            .copied()
            .unwrap_or(0)
            > 0;
        let can_extend_u_eq_v = ctx.allow_repeated_tokens
            || (ctx.allow_protocol_repeats && (any_proto_bs || u_has_in_proto));
        if max_short_hop >= 4
            && !self.local_deadline_hit
            && (u != v || can_extend_u_eq_v)
        {
            let floor4 = self.break_floor_for_hops(4);
            let forbid_mid = if !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats {
                m
            } else {
                u32::MAX
            };
            let ub2_vu = ctx
                .ub2_by_target
                .get(&u)
                .map_or(0.0, |u2| u2.get_avoiding(ctx, v, forbid_mid));
            if ub2_vu > 0.0 && !should_prune(mul_ub_admissible(eff_p01, ub2_vu), floor4) {
                self.collect_2hop_mids(v, u, eff_p01, floor4, uv_funded, u, v, m);
                let mut m2_cands = std::mem::take(&mut self.scratch_m2);
                let prefix_edges = [b, s];
                let prefix_pools = [pool_b, pool_s];
                for &(m2, ub12, base_span_vm2, base_span_m2u, ub1_m2u) in &m2_cands {
                    if self.check_deadline() {
                        break;
                    }
                    let cur_floor4 = self.break_floor_for_hops(4);
                    if should_prune(mul_ub_admissible(eff_p01, ub12), cur_floor4) {
                        break;
                    }
                    let Some(span_vm2) = base_span_vm2 else {
                        continue;
                    };
                    let m2_rep = (u == v) || (m2 == m) || (m2 == u) || (m2 == v);
                    for be2 in ctx.table.span_edges(span_vm2) {
                        if self.check_deadline() {
                            break;
                        }
                        let p012 = mul_ub_admissible(eff_p01, be2.ratio_f64);
                        if should_prune(
                            mul_ub_admissible(p012, ub1_m2u),
                            self.break_floor_for_hops(4),
                        ) {
                            break;
                        }
                        if edge_conflicts_with_path(
                            &ctx.session,
                            be2.edge_idx,
                            be2.pool,
                            be2.has_extra_resources,
                            &prefix_edges,
                            &prefix_pools,
                            has_extra_bs,
                            ctx.allow_repeated_pools,
                        ) {
                            continue;
                        }
                        self.close_final_hop(
                            m2,
                            u,
                            u32::MAX,
                            &[b, s, be2.edge_idx],
                            &[pool_b, pool_s, be2.pool],
                            has_extra_bs || be2.has_extra_resources,
                            0,
                            any_proto_bs || be2.is_protocol,
                            false,
                            m2_rep,
                            p012,
                            4,
                            Some(base_span_m2u),
                            false,
                        );
                    }
                }
                m2_cands.clear();
                self.scratch_m2 = m2_cands;
            }
        }
    }

    /// Expands a single ordered BlockScan seed pair `(b: u -> m, s: m -> v)` at 5 or 6 hops
    /// directly through `dfs_deep_rec` + `OnceLock` shared suffix rows + `DeepScratch`!
    #[allow(clippy::too_many_arguments)]
    fn expand_ordered_pair_deep_hop(
        &mut self,
        b: u32,
        s: u32,
        u: u32,
        m: u32,
        v: u32,
        p01: f64,
        exact_only: bool,
        total_hops: usize,
        deep_u: &DeepTargetBounds,
    ) {
        if self.check_deadline() || !(5..=6).contains(&total_hops) {
            return;
        }
        let ctx = self.ctx;
        let edges = ctx.session.edges();
        let eb = &edges[b as usize];
        let es = &edges[s as usize];
        let path_proto_mask = u8::from(eb.is_protocol) | (u8::from(es.is_protocol) << 1);
        let mut must_close_proto = false;
        if !ctx.allow_repeated_tokens {
            if !ctx.allow_protocol_repeats {
                if u == m || m == v || u == v {
                    return;
                }
            } else {
                if u == m && m == v {
                    return;
                }
                if m == v && !eb.is_protocol && !es.is_protocol {
                    return;
                }
                must_close_proto = (u == m && !eb.is_protocol) || (u == v && !es.is_protocol);
                if must_close_proto && !deep_u.proto.has_proto_close {
                    return;
                }
            }
        }
        let eff_p01 = if exact_only { f64::INFINITY } else { p01 };
        let tail_ub = if must_close_proto {
            deep_u.eff_proto_ub_for_rem(ctx, v, u, total_hops - 2)
        } else if total_hops == 5 {
            deep_u.eff_ub3(&ctx.table, v)
        } else {
            deep_u.eff_ub4(&ctx.table, v)
        };
        if tail_ub <= 0.0
            || should_prune(
                mul_ub_admissible(eff_p01, tail_ub),
                self.break_floor_for_hops(total_hops),
            )
        {
            return;
        }

        let has_extra_bs = ctx.session.has_extra_resources()
            && (!ctx.session.extra_resources_of(b as usize).is_empty()
                || !ctx.session.extra_resources_of(s as usize).is_empty());
        let uv_funded = ctx.funding_empty
            || ctx.funding_set.contains(&u)
            || ctx.funding_set.contains(&m)
            || ctx.funding_set.contains(&v);

        let mut path_edges = [0u32; 6];
        let mut path_pools = [0u32; 6];
        let mut path_tokens = [0u32; 6];
        path_edges[0] = b;
        path_edges[1] = s;
        path_pools[0] = eb.pool;
        path_pools[1] = es.pool;
        path_tokens[0] = u;
        path_tokens[1] = m;
        path_tokens[2] = v;

        let mut scratch = std::mem::replace(
            &mut self.deep_scratch,
            std::array::from_fn(|_| Vec::new()),
        );
        self.dfs_deep_rec(
            &mut scratch[..total_hops - 3],
            deep_u,
            v,
            u,
            false,
            u32::MAX,
            2,
            total_hops,
            &mut path_edges,
            &mut path_pools,
            &mut path_tokens,
            has_extra_bs,
            0,
            path_proto_mask,
            must_close_proto,
            u == v || u == m || m == v,
            uv_funded,
            eff_p01,
        );
        self.deep_scratch = scratch;
    }

    /// Expands a cold BlockScan `(u -span_b-> m -span_s-> v)` pair-span seed over 2–4 hops
    /// with inner-loop `cancel_flag`, `shared_floors` early break, and ZERO Cartesian allocation!
    fn expand_span_pair_short_hops(
        &mut self,
        seed: &crate::unified::seeds::SpanSignalPairSeed,
        max_short_hop: usize,
    ) {
        if self.check_deadline() {
            return;
        }
        let ctx = self.ctx;
        let u = seed.u;
        let m = seed.m;
        let v = seed.v;
        let u_has_in_proto = ctx
            .session
            .token_in_protocol_count()
            .get(u as usize)
            .copied()
            .unwrap_or(0)
            > 0;
        let can_extend_u_eq_v = ctx.allow_repeated_tokens
            || (ctx.allow_protocol_repeats
                && (seed.span_b.has_proto || seed.span_s.has_proto || u_has_in_proto));
        let mut ret_short = if u == v { 1.0_f64 } else { 0.0_f64 };
        if max_short_hop >= 3 && (u != v || ctx.allow_repeated_tokens) {
            let r3 = ctx.frame_ub1(v, u);
            if !r3.is_finite() || r3 > ret_short {
                ret_short = r3;
            }
        }
        if max_short_hop >= 4 && (u != v || can_extend_u_eq_v) {
            let forbid_mid = if !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats {
                m
            } else {
                u32::MAX
            };
            let r4 = ctx
                .ub2_by_target
                .get(&u)
                .map_or(0.0, |u2| u2.get_avoiding(ctx, v, forbid_mid));
            if !r4.is_finite() || r4 > ret_short {
                ret_short = r4;
            }
        }
        if ret_short <= 0.0 {
            return;
        }

        let min_short_floor = |local: &Self| -> f64 {
            let mut f = f64::INFINITY;
            if u == v {
                f = f.min(local.break_floor_for_hops(2));
            }
            if max_short_hop >= 3 && (u != v || ctx.allow_repeated_tokens) {
                f = f.min(local.break_floor_for_hops(3));
            }
            if max_short_hop >= 4 && (u != v || can_extend_u_eq_v) {
                f = f.min(local.break_floor_for_hops(4));
            }
            if f.is_finite() {
                f
            } else {
                ctx.float_break_threshold
            }
        };

        let span_b_edges = ctx.table.span_edges(seed.span_b);
        let span_s_edges = ctx.table.span_edges(seed.span_s);
        let top_s = seed.span_s.ub1_f64;

        for be_b in span_b_edges {
            if self.check_deadline() {
                return;
            }
            let floor_now = min_short_floor(self);
            if should_prune(
                mul_ub_admissible(mul_ub_admissible(be_b.ratio_f64, top_s), ret_short),
                floor_now,
            ) {
                break;
            }
            let mut inner_ticks = 0u32;
            for be_s in span_s_edges {
                inner_ticks = inner_ticks.wrapping_add(1);
                if (inner_ticks & 63) == 0 && self.check_deadline() {
                    return;
                }
                if be_b.edge_idx == be_s.edge_idx {
                    continue;
                }
                let p01 = mul_ub_admissible(be_b.ratio_f64, be_s.ratio_f64);
                let cur_floor = min_short_floor(self);
                if should_prune(mul_ub_admissible(p01, ret_short), cur_floor) {
                    break;
                }
                if edge_conflicts_with_path(
                    &ctx.session,
                    be_s.edge_idx,
                    be_s.pool,
                    be_s.has_extra_resources,
                    &[be_b.edge_idx],
                    &[be_b.pool],
                    be_b.has_extra_resources,
                    ctx.allow_repeated_pools,
                ) {
                    continue;
                }
                self.expand_ordered_pair_short_hops(
                    be_b.edge_idx,
                    be_s.edge_idx,
                    u,
                    m,
                    v,
                    p01,
                    be_b.exact_only || be_s.exact_only,
                    max_short_hop,
                );
            }
        }
    }

    /// Expands a cold BlockScan `(u -span_b-> m -span_s-> v)` pair-span seed at 5 or 6 hops
    /// using exact `deep_u.ub3[v]` / `deep_u.ub4[v]` bounds with inner-loop cancel/memory guards!
    fn expand_span_pair_deep_hop(
        &mut self,
        seed: &crate::unified::seeds::SpanSignalPairSeed,
        total_hops: usize,
        deep_u: &DeepTargetBounds,
    ) {
        if self.check_deadline() || !(5..=6).contains(&total_hops) {
            return;
        }
        let ctx = self.ctx;
        let u = seed.u;
        let m = seed.m;
        let v = seed.v;
        let u_has_in_proto = ctx
            .session
            .token_in_protocol_count()
            .get(u as usize)
            .copied()
            .unwrap_or(0)
            > 0;
        let can_extend_u_eq_v = ctx.allow_repeated_tokens
            || (ctx.allow_protocol_repeats
                && (seed.span_b.has_proto || seed.span_s.has_proto || u_has_in_proto));
        if u == v && !can_extend_u_eq_v {
            return;
        }
        let tail_ub = if total_hops == 5 {
            deep_u.eff_ub3(&ctx.table, v)
        } else {
            deep_u.eff_ub4(&ctx.table, v)
        };
        if tail_ub <= 0.0 {
            return;
        }

        let span_b_edges = ctx.table.span_edges(seed.span_b);
        let span_s_edges = ctx.table.span_edges(seed.span_s);
        let top_s = seed.span_s.ub1_f64;

        for be_b in span_b_edges {
            if self.check_deadline() {
                return;
            }
            if should_prune(
                mul_ub_admissible(mul_ub_admissible(be_b.ratio_f64, top_s), tail_ub),
                self.break_floor_for_hops(total_hops),
            ) {
                break;
            }
            let mut inner_ticks = 0u32;
            for be_s in span_s_edges {
                inner_ticks = inner_ticks.wrapping_add(1);
                if (inner_ticks & 63) == 0 && self.check_deadline() {
                    return;
                }
                if be_b.edge_idx == be_s.edge_idx {
                    continue;
                }
                let p01 = mul_ub_admissible(be_b.ratio_f64, be_s.ratio_f64);
                if should_prune(
                    mul_ub_admissible(p01, tail_ub),
                    self.break_floor_for_hops(total_hops),
                ) {
                    break;
                }
                if edge_conflicts_with_path(
                    &ctx.session,
                    be_s.edge_idx,
                    be_s.pool,
                    be_s.has_extra_resources,
                    &[be_b.edge_idx],
                    &[be_b.pool],
                    be_b.has_extra_resources,
                    ctx.allow_repeated_pools,
                ) {
                    continue;
                }
                self.expand_ordered_pair_deep_hop(
                    be_b.edge_idx,
                    be_s.edge_idx,
                    u,
                    m,
                    v,
                    p01,
                    be_b.exact_only || be_s.exact_only,
                    total_hops,
                    deep_u,
                );
            }
        }
    }
}

/// Ordered BlockScan seed input stream decided exclusively by `unified::seeds::UnifiedSeedPlanner`.
pub(crate) enum BlockScanSeedInput<'a> {
    ExplicitPairs(&'a [crate::unified::seeds::OrderedSignalPairSeed]),
    ColdStream {
        cursor: &'a mut crate::unified::seeds::ColdBlockScanPairCursor,
        query: &'a crate::unified::kernel::UnifiedEnumQuery<'a>,
    },
}

/// Parameters for ordered BlockScan pair-seed enumeration on the SINGLE `closure.rs` engine.
pub(crate) struct OrderedPairSearchParams<'a> {
    pub funding_tokens: &'a [u32],
    pub funding_empty: bool,
    pub preferred_start_token: Option<u32>,
    pub dedup_cyclic_rotations: bool,
    pub min_spread_bps: f64,
    pub max_hops: usize,
    pub allow_repeated_pools: bool,
    pub allow_repeated_tokens: bool,
    pub allow_protocol_repeats: bool,
    pub prefix_pruning_enabled: bool,
    pub max_prefix_drawdown_bps: f64,
    pub max_results: Option<usize>,
    pub threads: usize,
    pub memory_limit_bytes: usize,
    pub deadline_at_ms: f64,
    pub cancel_flag: Option<&'a AtomicBool>,
    pub clock: Option<&'a dyn RuntimeClock>,
}

/// Executes BlockScan ordered `(buy, sell)` signal pairs (BOTH explicit caller-provided pairs AND
/// streaming cold `(u, m, v)` pair-spans) through **THE EXACT SAME `closure.rs` engine**
/// (`ClosureQueryCtx`, `LocalClosureCollector`, `FrameUb2`, streaming `DeepTargetBounds`,
/// `OnceLock` shared suffix rows, lock-free `shared_floors`, and `flush_capped_buckets`).
pub(crate) fn enumerate_ordered_pair_seeds_on_frozen_closure<F>(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    seeds: BlockScanSeedInput<'_>,
    params: OrderedPairSearchParams<'_>,
    emit: F,
) -> std::result::Result<EnumerationStats, String>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> std::result::Result<(), String>,
{
    let hint = resolve_enum_exec_hint();
    enumerate_ordered_pair_seeds_on_frozen_closure_on_pool(
        session,
        table,
        seeds,
        params,
        shared_flat_hot_pool(),
        hint,
        emit,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn enumerate_ordered_pair_seeds_on_frozen_closure_on_pool<F>(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    seeds: BlockScanSeedInput<'_>,
    params: OrderedPairSearchParams<'_>,
    pool: &Arc<FlatComputePool>,
    hint: FlatExecHint,
    mut emit: F,
) -> std::result::Result<EnumerationStats, String>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> std::result::Result<(), String>,
{
    reset_last_enum_telemetry_counters();
    let _hot_guard = if pool.kind() == ComputePoolKind::Hot
        && hint.tier.rank() <= ComputePriorityTier::HighPriority.rank()
    {
        Some(pool.hot_activity_tracker().enter_guard())
    } else {
        None
    };
    let (stats, emitted) = enumerate_ordered_pair_seeds_on_frozen_closure_compute_on_pool(
        session, table, seeds, params, pool, hint,
    )?;
    for (path, n, d) in &emitted {
        emit(path, n, d)?;
    }
    Ok(stats)
}

#[allow(clippy::type_complexity)]
fn enumerate_ordered_pair_seeds_on_frozen_closure_compute_on_pool(
    session: &JointSessionState,
    table: &FrozenClosureTable,
    seeds: BlockScanSeedInput<'_>,
    params: OrderedPairSearchParams<'_>,
    pool: &Arc<FlatComputePool>,
    hint: FlatExecHint,
) -> std::result::Result<(EnumerationStats, Vec<(Vec<usize>, BigUint, BigUint)>), String> {
    let max_hops = params.max_hops.clamp(2, 6);
    let mut stats = EnumerationStats::new_joint_fields(
        params.prefix_pruning_enabled,
        params.max_prefix_drawdown_bps,
        params.allow_repeated_tokens,
        0.0,
    );
    stats.traversal = "unified-frozen-closure".into();
    stats.gate_rule = "unified-lossless-bnb".into();

    if params
        .cancel_flag
        .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
    {
        return Err("cancelled".to_string());
    }
    if deadline_expired_with_clock(params.deadline_at_ms, params.clock) {
        stats.deadline_hit = true;
        stats.phase = "interrupted".into();
        return Ok((stats, Vec::new()));
    }
    let deadline_instant = compute_deadline_instant(params.deadline_at_ms, params.clock);

    let mem_limit = params.memory_limit_bytes.max(1);
    let max_results_cap = params.max_results.filter(|&k| k > 0);
    let init_bcap = max_results_cap.unwrap_or(usize::MAX).max(1);
    let cancel_arc = Arc::new(AtomicBool::new(
        params
            .cancel_flag
            .is_some_and(|f| f.load(AtomicOrdering::Acquire)),
    ));
    let shared = SharedQueryAtomics::new(init_bcap, Arc::clone(&cancel_arc));

    let mut funding_set: FxHashSet<u32> = FxHashSet::default();
    if !params.funding_empty {
        for &ft in params.funding_tokens {
            funding_set.insert(ft);
        }
    }

    let threshold = BigUint::from((10_000.0 + params.min_spread_bps) as u64);
    let prefix_floor_u64 = (10_000.0 - params.max_prefix_drawdown_bps).max(0.0) as u64;
    let prefix_floor = BigUint::from(prefix_floor_u64);
    let min_ratio_f64 = (10_000.0 + params.min_spread_bps) / 10_000.0;
    let effective_allow_protocol_repeats = params.allow_protocol_repeats && table.graph_has_protocol;
    let eff_threads = params.threads.clamp(1, pool.thread_count());
    let snap = session.read_snapshot();

    // Empty overlay maps — BlockScan reads base & self-heal patched edges directly from the SINGLE
    // authoritative `FrozenClosureTable` (`P0-06`) with zero overlay overhead!
    let empty_groups: [OverlayPairGroup; 0] = [];
    let empty_group_by_pair: FxHashMap<u64, usize> = FxHashMap::default();
    let empty_ov_by_tok: FxHashMap<u32, Vec<usize>> = FxHashMap::default();
    let empty_ov_max: FxHashMap<u32, f64> = FxHashMap::default();

    let mut total_expanded = 0u64;
    let mut total_joins = 0u64;
    let total_prefix_pruned_joint = AtomicU64::new(0);
    let total_final_hop_unclosed = AtomicU64::new(0);
    let mut deadline_hit = false;
    let mut merged_keys: FxHashSet<RouteKey> = FxHashSet::default();
    let mut merged_buckets: [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT] =
        std::array::from_fn(|_| FxHashMap::default());
    let mut merged_uncapped: Vec<(Vec<usize>, BigUint, BigUint)> = Vec::new();
    let mut pairs_processed: usize = 0;

    let resolved_preferred_start = params.preferred_start_token.or_else(|| {
        resolve_weth_token_id(
            session.token_names(),
            params.funding_tokens,
            params.funding_empty,
        )
    });
    let effective_dedup_cyclic_rotations =
        params.dedup_cyclic_rotations || max_results_cap.is_some();

    let build_ctx = |ub2_map: FxHashMap<u32, Arc<FrameUb2>>| -> Arc<ClosureQueryCtx> {
        Arc::new(ClosureQueryCtx {
            session: snap.clone(),
            table: table.shallow_clone(),
            active_overlays: Vec::new(),
            suffix_role_mask: Vec::new(),
            anchor_role_bit: 0,
            non_anchor_role_mask: 0,
            pair_groups: Vec::new(),
            group_by_pair: FxHashMap::default(),
            out_ov_groups_by_token: FxHashMap::default(),
            in_ov_groups_by_token: FxHashMap::default(),
            ov_max_out_ub1: FxHashMap::default(),
            ov_max_in_ub1: FxHashMap::default(),
            out_ov_bits: PooledBitset::empty(),
            in_ov_bits: PooledBitset::empty(),
            ov_out_proto_tokens: FxHashSet::default(),
            out_ov_dead_ends: Vec::new(),
            masked_base_bits: PooledBitset::empty(),
            overlay_by_idx: FxHashMap::default(),
            victim_tokens: FxHashSet::default(),
            funding_set: funding_set.clone(),
            funding_empty: params.funding_empty,
            preferred_start_token: resolved_preferred_start,
            dedup_cyclic_rotations: effective_dedup_cyclic_rotations,
            max_hops,
            threshold: threshold.clone(),
            spread_reject_f64: min_ratio_f64 * FLOAT_SPREAD_SLACK,
            spread_accept_f64: min_ratio_f64 * (1.0 + 1e-8),
            float_break_threshold: min_ratio_f64 * FLOAT_EARLY_BREAK_MARGIN,
            prefix_pruning_enabled: params.prefix_pruning_enabled,
            prefix_floor: prefix_floor.clone(),
            prefix_floor_f64: (prefix_floor_u64 as f64) / 10_000.0,
            allow_repeated_pools: params.allow_repeated_pools,
            allow_repeated_tokens: params.allow_repeated_tokens,
            allow_protocol_repeats: effective_allow_protocol_repeats,
            effective_required_mask: 0,
            max_results_cap,
            deadline_instant,
            mem_limit,
            blockscan_any_seed: true,
            shared: Arc::clone(&shared),
            ub2_by_target: ub2_map,
        })
    };

    let merge_into = |ctx: &ClosureQueryCtx,
                      local: CollectorOutput,
                      total_expanded: &mut u64,
                      total_joins: &mut u64,
                      deadline_hit: &mut bool,
                      merged_buckets: &mut [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT],
                      merged_keys: &mut FxHashSet<RouteKey>,
                      merged_uncapped: &mut Vec<(Vec<usize>, BigUint, BigUint)>| {
        *total_expanded += local.expanded;
        *total_joins += local.joins;
        total_prefix_pruned_joint.fetch_add(local.prefix_pruned_joint, AtomicOrdering::Relaxed);
        total_final_hop_unclosed
            .fetch_add(local.final_hop_unclosed_pruned, AtomicOrdering::Relaxed);
        if local.local_deadline_hit {
            *deadline_hit = true;
        }
        if max_results_cap.is_some() {
            for (b_idx, bucket_map) in local.best_by_pool_set.into_iter().enumerate() {
                if bucket_map.is_empty() {
                    continue;
                }
                let dst = &mut merged_buckets[b_idx];
                for (pool_key, mut cand) in bucket_map {
                    match dst.get_mut(&pool_key) {
                        Some(prev) => {
                            if is_better_kept(
                                ctx,
                                &cand.path,
                                cand.ratio_f64,
                                cand.exact_only,
                                &mut cand.exact,
                                prev,
                            ) {
                                *prev = cand;
                            }
                        }
                        None => {
                            dst.insert(pool_key, cand);
                        }
                    }
                }
            }
        } else {
            for (path, n, d) in local.uncapped_emitted {
                if merged_keys.insert(RouteKey::from_slice(&path)) {
                    merged_uncapped.push((path, n, d));
                }
            }
        }
    };

    let publish_all_floors =
        |ctx: &ClosureQueryCtx,
         merged_buckets: &mut [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT]| {
            if max_results_cap.is_some() {
                for b_idx in 0..HOP_BUCKET_COUNT {
                    let bcap = ctx.bucket_cap(b_idx);
                    let new_floor = compact_bucket_exact(ctx, &mut merged_buckets[b_idx], bcap);
                    if new_floor > 0.0 {
                        ctx.raise_shared_floor(b_idx, new_floor);
                    }
                }
            }
        };

    match seeds {
        BlockScanSeedInput::ExplicitPairs(pairs) => {
            pairs_processed = pairs.len();
            let mut ub2_by_target: FxHashMap<u32, Arc<FrameUb2>> = FxHashMap::default();
            let mut unique_srcs: Vec<u32> = Vec::new();
            if max_hops >= 4 {
                let mut seen_u: FxHashSet<u32> = FxHashSet::default();
                for p in pairs {
                    if seen_u.insert(p.u) {
                        unique_srcs.push(p.u);
                    }
                }
                for &u in &unique_srcs {
                    if let Some(u2) = FrameUb2::build(
                        table,
                        u,
                        &empty_groups,
                        &[],
                        &empty_ov_by_tok,
                        &empty_ov_max,
                        params.cancel_flag,
                        params.deadline_at_ms,
                        &shared.deadline_hit_flag,
                        params.clock,
                        &shared.mem_used,
                        mem_limit,
                        &shared.memory_limit_hit_flag,
                    ) {
                        ub2_by_target.insert(u, Arc::new(u2));
                    } else {
                        break;
                    }
                }
            }
            if params
                .cancel_flag
                .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
            {
                return Err("cancelled".to_string());
            }
            if !shared.memory_limit_hit_flag.load(AtomicOrdering::Acquire)
                && !shared.deadline_hit_flag.load(AtomicOrdering::Relaxed)
            {
                let ctx = build_ctx(ub2_by_target);
                let short_cap = max_hops.min(4);
                let pairs_arc = Arc::new(pairs.to_vec());
                for chunk_start in (0..pairs_arc.len()).step_by(16) {
                    if deadline_hit
                        || shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                        || params
                            .cancel_flag
                            .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                        || shared.cancel_flag.load(AtomicOrdering::Acquire)
                    {
                        break;
                    }
                    if deadline_expired_with_clock(params.deadline_at_ms, params.clock) {
                        deadline_hit = true;
                        shared
                            .deadline_hit_flag
                            .store(true, AtomicOrdering::Relaxed);
                        break;
                    }
                    let chunk_end = (chunk_start + 16).min(pairs_arc.len());
                    let chunk_len = chunk_end - chunk_start;
                    let chunk_sz = (chunk_len / (eff_threads * 2)).clamp(1, 4);
                    let pairs_c = Arc::clone(&pairs_arc);
                    let locals = flat_run_collectors_on_pool(
                        pool,
                        hint,
                        "enum-bs-explicit-short",
                        &ctx,
                        chunk_len,
                        chunk_sz,
                        eff_threads,
                        params.cancel_flag,
                        move |local, rel_idx| {
                            if !local.local_deadline_hit {
                                let p = &pairs_c[chunk_start + rel_idx];
                                let p01 = mul_ub_admissible(p.r_b, p.r_s);
                                local.expand_ordered_pair_short_hops(
                                    p.buy_slot,
                                    p.sell_slot,
                                    p.u,
                                    p.m,
                                    p.v,
                                    p01,
                                    p.b_exact_only || p.s_exact_only,
                                    short_cap,
                                );
                            }
                        },
                    )?;
                    for local in locals {
                        merge_into(
                            &ctx,
                            local,
                            &mut total_expanded,
                            &mut total_joins,
                            &mut deadline_hit,
                            &mut merged_buckets,
                            &mut merged_keys,
                            &mut merged_uncapped,
                        );
                    }
                    publish_all_floors(&ctx, &mut merged_buckets);
                }

                // Phase 4 (5-6 hops) in memory-bounded streaming target batches (`P0-05`).
                // `DeepTargetBounds::build` runs on the external coordinator thread BEFORE flat
                // deep-hop tasks are submitted -> ZERO Condvar inside `mev-hot-*` workers!
                if !deadline_hit
                    && !shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                    && max_hops >= 5
                    && !params
                        .cancel_flag
                        .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                    && !shared.cancel_flag.load(AtomicOrdering::Acquire)
                {
                    if let Some(cap) = max_results_cap {
                        shared.bucket_caps[3].store(
                            exact_round_robin_max_for_b3(
                                cap,
                                merged_buckets[0].len(),
                                merged_buckets[1].len(),
                                merged_buckets[2].len(),
                            ),
                            AtomicOrdering::Relaxed,
                        );
                    }
                    let mut pairs_by_u: FxHashMap<u32, Vec<usize>> = FxHashMap::default();
                    for (idx, p) in pairs_arc.iter().enumerate() {
                        pairs_by_u.entry(p.u).or_default().push(idx);
                    }
                    let per_target_bytes = table
                        .live_tok_count()
                        .saturating_mul(if max_hops >= 6 { 16 } else { 8 })
                        .max(1);
                    let target_batch = ((mem_limit / 4) / per_target_bytes).clamp(1, 32);
                    for u_chunk in unique_srcs.chunks(target_batch) {
                        if deadline_hit
                            || shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                            || params
                                .cancel_flag
                                .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                            || shared.cancel_flag.load(AtomicOrdering::Acquire)
                        {
                            break;
                        }
                        let mut batch_deep_map: FxHashMap<u32, DeepTargetBounds> =
                            FxHashMap::default();
                        for &u in u_chunk {
                            let Some(u2) = ctx.ub2_by_target.get(&u) else {
                                continue;
                            };
                            if let Some(d) = DeepTargetBounds::build(
                                table,
                                u,
                                u2,
                                &empty_groups,
                                &empty_group_by_pair,
                                &empty_ov_by_tok,
                                max_hops >= 6,
                                params.cancel_flag,
                                params.deadline_at_ms,
                                &shared.deadline_hit_flag,
                                params.clock,
                                &shared.mem_used,
                                mem_limit,
                                &shared.memory_limit_hit_flag,
                            ) {
                                batch_deep_map.insert(u, d);
                            } else {
                                break;
                            }
                        }
                        let batch_deep = Arc::new(batch_deep_map);
                        if shared.deadline_hit_flag.load(AtomicOrdering::Relaxed) {
                            deadline_hit = true;
                        }
                        for deep_h in 5..=max_hops {
                            if deadline_hit
                                || shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                                || params
                                    .cancel_flag
                                    .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                                || shared.cancel_flag.load(AtomicOrdering::Acquire)
                            {
                                break;
                            }
                            let mut chunk_tasks: Vec<usize> = Vec::new();
                            for &u in u_chunk {
                                if !batch_deep.contains_key(&u) {
                                    continue;
                                }
                                if let Some(p_idxs) = pairs_by_u.get(&u) {
                                    chunk_tasks.extend_from_slice(p_idxs);
                                }
                            }
                            if chunk_tasks.is_empty() {
                                continue;
                            }
                            let tasks_len = chunk_tasks.len();
                            let tasks_arc = Arc::new(chunk_tasks);
                            let tasks_c = Arc::clone(&tasks_arc);
                            let pairs_c = Arc::clone(&pairs_arc);
                            let bd_c = Arc::clone(&batch_deep);
                            let chunk_sz = (tasks_len / (eff_threads * 4)).clamp(1, 4);
                            let locals = flat_run_collectors_on_pool(
                                pool,
                                hint,
                                "enum-bs-explicit-deep",
                                &ctx,
                                tasks_len,
                                chunk_sz,
                                eff_threads,
                                params.cancel_flag,
                                move |local, idx| {
                                    if !local.local_deadline_hit {
                                        let pi = tasks_c[idx];
                                        let p = &pairs_c[pi];
                                        if let Some(deep_u) = bd_c.get(&p.u) {
                                            let p01 = mul_ub_admissible(p.r_b, p.r_s);
                                            local.expand_ordered_pair_deep_hop(
                                                p.buy_slot,
                                                p.sell_slot,
                                                p.u,
                                                p.m,
                                                p.v,
                                                p01,
                                                p.b_exact_only || p.s_exact_only,
                                                deep_h,
                                                deep_u,
                                            );
                                        }
                                    }
                                },
                            )?;
                            for local in locals {
                                merge_into(
                                    &ctx,
                                    local,
                                    &mut total_expanded,
                                    &mut total_joins,
                                    &mut deadline_hit,
                                    &mut merged_buckets,
                                    &mut merged_keys,
                                    &mut merged_uncapped,
                                );
                            }
                            publish_all_floors(&ctx, &mut merged_buckets);
                        }
                        let rel: usize = batch_deep
                            .values()
                            .map(DeepTargetBounds::charged_bytes)
                            .sum();
                        drop(batch_deep);
                        release_mem(&shared.mem_used, rel);
                    }
                }
            }
        }
        BlockScanSeedInput::ColdStream { cursor, query } => {
            let mut ub2_by_target: FxHashMap<u32, Arc<FrameUb2>> = FxHashMap::default();
            let short_cap = max_hops.min(4);
            let active_short_buckets = match short_cap {
                2 => 1,
                3 => 2,
                _ => 3,
            };
            let mut deep_seed_candidates: Vec<crate::unified::seeds::SpanSignalPairSeed> =
                Vec::new();
            const MAX_COLLECTED_DEEP_COLD_SEEDS: usize = 2048;

            loop {
                if deadline_hit
                    || shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                    || params
                        .cancel_flag
                        .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                    || shared.cancel_flag.load(AtomicOrdering::Acquire)
                {
                    break;
                }
                let min_short_floor = if max_results_cap.is_some() {
                    let mut min_f = f64::INFINITY;
                    let mut all_full = true;
                    for sf in shared.shared_floors.iter().take(active_short_buckets) {
                        let f = f64::from_bits(sf.load(AtomicOrdering::Relaxed));
                        if f <= 0.0 {
                            all_full = false;
                            break;
                        }
                        min_f = min_f.min(f);
                    }
                    if all_full && min_f.is_finite() {
                        min_f * TOP_K_FLOOR_MARGIN
                    } else {
                        0.0
                    }
                } else {
                    0.0
                };

                let batch = match cursor.next_batch(table, 256, min_short_floor, query) {
                    crate::unified::seeds::ColdCursorBatch::Batch(b) => b,
                    crate::unified::seeds::ColdCursorBatch::Exhausted => break,
                    crate::unified::seeds::ColdCursorBatch::Cancelled => {
                        return Err("cancelled".to_string());
                    }
                    crate::unified::seeds::ColdCursorBatch::DeadlineHit => {
                        deadline_hit = true;
                        shared
                            .deadline_hit_flag
                            .store(true, AtomicOrdering::Relaxed);
                        break;
                    }
                    crate::unified::seeds::ColdCursorBatch::MemoryLimitHit => {
                        shared
                            .memory_limit_hit_flag
                            .store(true, AtomicOrdering::Release);
                        shared
                            .deadline_hit_flag
                            .store(true, AtomicOrdering::Release);
                        break;
                    }
                };
                pairs_processed = pairs_processed.saturating_add(batch.len());

                if max_hops >= 4 {
                    for s in &batch {
                        if ub2_by_target.contains_key(&s.u) {
                            continue;
                        }
                        if let Some(u2) = FrameUb2::build(
                            table,
                            s.u,
                            &empty_groups,
                            &[],
                            &empty_ov_by_tok,
                            &empty_ov_max,
                            params.cancel_flag,
                            params.deadline_at_ms,
                            &shared.deadline_hit_flag,
                            params.clock,
                            &shared.mem_used,
                            mem_limit,
                            &shared.memory_limit_hit_flag,
                        ) {
                            ub2_by_target.insert(s.u, Arc::new(u2));
                        } else {
                            break;
                        }
                    }
                }
                if shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                    || shared.deadline_hit_flag.load(AtomicOrdering::Relaxed)
                    || params
                        .cancel_flag
                        .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                    || shared.cancel_flag.load(AtomicOrdering::Acquire)
                {
                    break;
                }

                let ctx = build_ctx(ub2_by_target.clone());
                let batch_len = batch.len();
                let batch_arc = Arc::new(batch);
                let batch_c = Arc::clone(&batch_arc);
                let chunk_sz = (batch_len / (eff_threads * 4)).clamp(1, 8);
                let short_locals = flat_run_collectors_on_pool(
                    pool,
                    hint,
                    "enum-bs-cold-short",
                    &ctx,
                    batch_len,
                    chunk_sz,
                    eff_threads,
                    params.cancel_flag,
                    move |local, idx| {
                        if !local.local_deadline_hit {
                            local.expand_span_pair_short_hops(&batch_c[idx], short_cap);
                        }
                    },
                )?;
                for local in short_locals {
                    merge_into(
                        &ctx,
                        local,
                        &mut total_expanded,
                        &mut total_joins,
                        &mut deadline_hit,
                        &mut merged_buckets,
                        &mut merged_keys,
                        &mut merged_uncapped,
                    );
                }
                publish_all_floors(&ctx, &mut merged_buckets);

                if max_hops >= 5 && deep_seed_candidates.len() < MAX_COLLECTED_DEEP_COLD_SEEDS {
                    let rem_slots = MAX_COLLECTED_DEEP_COLD_SEEDS - deep_seed_candidates.len();
                    deep_seed_candidates.extend(batch_arc.iter().take(rem_slots).cloned());
                }
            }

            // Phase 4 (5–6 hops) ONLY AFTER Phase 1–3 completes (streaming target-batched `DeepTargetBounds`)!
            if !deadline_hit
                && !shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                && max_hops >= 5
                && !deep_seed_candidates.is_empty()
                && !params
                    .cancel_flag
                    .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                && !shared.cancel_flag.load(AtomicOrdering::Acquire)
            {
                if let Some(cap) = max_results_cap {
                    shared.bucket_caps[3].store(
                        exact_round_robin_max_for_b3(
                            cap,
                            merged_buckets[0].len(),
                            merged_buckets[1].len(),
                            merged_buckets[2].len(),
                        ),
                        AtomicOrdering::Relaxed,
                    );
                }
                deep_seed_candidates.sort_unstable_by(|a, b| {
                    cmp_ub_desc(a.cycle_ub_f64, b.cycle_ub_f64)
                        .then_with(|| a.u.cmp(&b.u))
                        .then_with(|| a.m.cmp(&b.m))
                        .then_with(|| a.v.cmp(&b.v))
                });
                let mut batch_by_u: FxHashMap<u32, Vec<usize>> = FxHashMap::default();
                let mut ordered_u: Vec<u32> = Vec::new();
                for (idx, s) in deep_seed_candidates.iter().enumerate() {
                    let entry = batch_by_u.entry(s.u).or_default();
                    if entry.is_empty() {
                        ordered_u.push(s.u);
                    }
                    entry.push(idx);
                }
                let deep_cands_arc = Arc::new(deep_seed_candidates);
                let ctx = build_ctx(ub2_by_target);
                let per_target_bytes = table
                    .live_tok_count()
                    .saturating_mul(if max_hops >= 6 { 16 } else { 8 })
                    .max(1);
                let target_batch = ((mem_limit / 4) / per_target_bytes).clamp(1, 16);
                for u_chunk in ordered_u.chunks(target_batch) {
                    if deadline_hit
                        || shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                        || params
                            .cancel_flag
                            .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                        || shared.cancel_flag.load(AtomicOrdering::Acquire)
                    {
                        break;
                    }
                    let mut batch_deep_map: FxHashMap<u32, DeepTargetBounds> = FxHashMap::default();
                    for &u in u_chunk {
                        let Some(u2) = ctx.ub2_by_target.get(&u) else {
                            continue;
                        };
                        if let Some(d) = DeepTargetBounds::build(
                            table,
                            u,
                            u2,
                            &empty_groups,
                            &empty_group_by_pair,
                            &empty_ov_by_tok,
                            max_hops >= 6,
                            params.cancel_flag,
                            params.deadline_at_ms,
                            &shared.deadline_hit_flag,
                            params.clock,
                            &shared.mem_used,
                            mem_limit,
                            &shared.memory_limit_hit_flag,
                        ) {
                            batch_deep_map.insert(u, d);
                        } else {
                            break;
                        }
                    }
                    let batch_deep = Arc::new(batch_deep_map);
                    if shared.deadline_hit_flag.load(AtomicOrdering::Relaxed) {
                        deadline_hit = true;
                    }
                    for deep_h in 5..=max_hops {
                        if deadline_hit
                            || shared.memory_limit_hit_flag.load(AtomicOrdering::Relaxed)
                            || params
                                .cancel_flag
                                .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
                            || shared.cancel_flag.load(AtomicOrdering::Acquire)
                        {
                            break;
                        }
                        let mut tasks: Vec<usize> = Vec::new();
                        for &u in u_chunk {
                            if !batch_deep.contains_key(&u) {
                                continue;
                            }
                            if let Some(s_idxs) = batch_by_u.get(&u) {
                                tasks.extend_from_slice(s_idxs);
                            }
                        }
                        if tasks.is_empty() {
                            continue;
                        }
                        let tasks_len = tasks.len();
                        let tasks_arc = Arc::new(tasks);
                        let tasks_c = Arc::clone(&tasks_arc);
                        let cands_c = Arc::clone(&deep_cands_arc);
                        let bd_c = Arc::clone(&batch_deep);
                        let chunk_sz = (tasks_len / (eff_threads * 4)).clamp(1, 4);
                        let deep_locals = flat_run_collectors_on_pool(
                            pool,
                            hint,
                            "enum-bs-cold-deep",
                            &ctx,
                            tasks_len,
                            chunk_sz,
                            eff_threads,
                            params.cancel_flag,
                            move |local, idx| {
                                if !local.local_deadline_hit {
                                    let si = tasks_c[idx];
                                    let s = &cands_c[si];
                                    if let Some(deep_u) = bd_c.get(&s.u) {
                                        local.expand_span_pair_deep_hop(s, deep_h, deep_u);
                                    }
                                }
                            },
                        )?;
                        for local in deep_locals {
                            merge_into(
                                &ctx,
                                local,
                                &mut total_expanded,
                                &mut total_joins,
                                &mut deadline_hit,
                                &mut merged_buckets,
                                &mut merged_keys,
                                &mut merged_uncapped,
                            );
                        }
                        publish_all_floors(&ctx, &mut merged_buckets);
                    }
                    let rel: usize = batch_deep
                        .values()
                        .map(DeepTargetBounds::charged_bytes)
                        .sum();
                    drop(batch_deep);
                    release_mem(&shared.mem_used, rel);
                }
            }
        }
    }

    if params
        .cancel_flag
        .is_some_and(|f| f.load(AtomicOrdering::Relaxed))
        || shared.cancel_flag.load(AtomicOrdering::Acquire)
    {
        return Err("cancelled".to_string());
    }
    let mem_limit_hit = shared.memory_limit_hit_flag.load(AtomicOrdering::Acquire);
    if shared.deadline_hit_flag.load(AtomicOrdering::Relaxed) && !mem_limit_hit {
        deadline_hit = true;
    }

    let flush_ctx = build_ctx(FxHashMap::default());
    let emitted: Vec<(Vec<usize>, BigUint, BigUint)> = if let Some(cap) = max_results_cap {
        let mut out = Vec::with_capacity(cap.min(4096));
        flush_capped_buckets(
            pool,
            hint,
            &flush_ctx,
            merged_buckets,
            cap,
            eff_threads,
            params.cancel_flag,
            &mut |path, n, d| {
                out.push((path.to_vec(), n.clone(), d.clone()));
                Ok(())
            },
        )?;
        out
    } else {
        merged_uncapped
    };

    stats.expanded = total_expanded as f64;
    stats.joins = total_joins as f64;
    stats.signal_matched = total_joins as f64;
    stats.closed = emitted.len() as f64;
    stats.hop_signal_pairs_selected = Some(pairs_processed as f64);
    stats.completed_signal_pairs = Some(pairs_processed as f64);
    let ppj = total_prefix_pruned_joint.load(AtomicOrdering::Relaxed) as f64;
    stats.prefix_pruned_joint = Some(ppj);
    stats.prefix_pruned_total = ppj;
    stats.final_hop_unclosed_pruned =
        Some(total_final_hop_unclosed.load(AtomicOrdering::Relaxed) as f64);
    stats.deadline_hit = deadline_hit && !mem_limit_hit;
    stats.phase = if mem_limit_hit {
        "memory_limit".into()
    } else if deadline_hit {
        "interrupted".into()
    } else {
        "complete".into()
    };
    Ok((stats, emitted))
}

/// Prepared exact admissible 4-hop root group produced by parallel Pass A.
struct Prepared4HopGroup {
    g_idx: usize,
    /// Exact admissible 4-hop upper bound `g.root_top_ub_f64 * m1_cands[0].1` (free of phantom `m2 == v` self-bounces!).
    exact_ub4: f64,
    /// `(m1, ub1_v_m1 * ub2_u_avoiding_v(m1), ub1_v_m1, base_span_v_m1)` sorted descending by `upper_m1`.
    m1_cands: Vec<(u32, f64, f64, Option<PairSpan>)>,
}

/// Parallel Pass A for 4-hop cycles: computes exact Top-2-witness `m1_cands` avoiding phantom
/// `m2 == v` self-bounces (while preserving ERC-4626 protocol reentry whenever `token_has_out_proto(m1)`
/// or `g.any_proto`), using 1-nanosecond O(1) `ub3_from_dense_out` + O(1) `ub2_base(v -> m2)` bounds
/// to skip the entire base `live_out(v)` scan AND mega-hub `in_pairs(m2)` scans whenever a group
/// cannot beat `floor_break` (100% immune to stale dust-pool rates)!
fn prepare_4hop_group(
    ctx: &ClosureQueryCtx,
    g_idx: usize,
    floor_break: f64,
) -> Option<Prepared4HopGroup> {
    if ctx.is_aborted_flags() {
        return None;
    }
    let g = &ctx.pair_groups[g_idx];
    let u = g.from;
    let v = g.to;
    let ub2_u = ctx.ub2_by_target.get(&u)?;
    if ub2_u.max_ub2 <= 0.0 {
        return None;
    }
    let max_out_v = ctx.frame_max_any_out_ub1(v);
    if max_out_v <= 0.0 {
        return None;
    }
    let strict_no_repeat = !ctx.allow_repeated_tokens && !ctx.allow_protocol_repeats;
    let proto_no_self = !ctx.allow_repeated_tokens;
    let v_has_ov = ctx.has_out_ov(v);
    let floor_guard = floor_break * (1.0 - 1e-12);

    // O(1) exact lossless skip test for the base-graph 3-hop component `v -base-> m1 -base-> m2 -base-> u`:
    // when `v` is a dense-out hub and `g.root_top_ub * ub3_base(v -> u) < floor_guard`, NO base-only
    // `(v -base-> m1 -base-> m2 -base-> u)` candidate can beat `floor_break`, so we skip the entire
    // `live_out_pairs_of(v)` scan and inspect ONLY the tiny overlay delta (`ov_patch`, `mega_in_ov`,
    // `out_ov[v]`, and `proto_out_tokens`)!
    let mut skip_base_scan = false;
    let mut need_proto_cover = false;
    let v_out_slot = ctx.table.dense_out_slot_of(v);
    if v_out_slot != u8::MAX {
        if let BaseUb2Ref::Dense {
            ub3_from_dense_out, ..
        } = &ub2_u.base
        {
            let (ub3_av, ub3_any) = ub3_from_dense_out[v_out_slot as usize];
            let use_any =
                ctx.allow_repeated_tokens || (ctx.allow_protocol_repeats && g.any_proto);
            let ub3_bound = if use_any {
                ub3_any as f64
            } else {
                ub3_av as f64
            };
            if ub3_bound <= 0.0
                || should_prune(mul_ub_admissible(g.root_top_ub_f64, ub3_bound), floor_guard)
            {
                skip_base_scan = true;
                // If even `ub3_any` (which includes `m1 == u`, `m1 == v`, and `m2 == v` protocol
                // reentries) prunes strictly below `floor_guard`, ZERO protocol-reentry base paths
                // can survive either -> skip `proto_out_tokens` completely!
                let any_also_pruned = (ub3_any as f64) <= 0.0
                    || should_prune(
                        mul_ub_admissible(g.root_top_ub_f64, ub3_any as f64),
                        floor_guard,
                    );
                need_proto_cover = !use_any && ctx.allow_protocol_repeats && !any_also_pruned;
            }
        }
    }

    let need_dedup = if skip_base_scan {
        true
    } else {
        v_has_ov || !ctx.out_ov_dead_ends.is_empty()
    };
    let mut seen: FxHashSet<u32> = FxHashSet::default();
    let mut m1_cands: Vec<(u32, f64, f64, Option<PairSpan>)> = Vec::new();

    let mut push_m1 = |m1: u32, ub1_vm1: f64, base_span: Option<PairSpan>| {
        if ub1_vm1 <= 0.0 {
            return;
        }
        if strict_no_repeat {
            if m1 == u || m1 == v {
                return;
            }
        } else if proto_no_self && m1 == v {
            return;
        }
        let forbid_m2_eq_v = !ctx.allow_repeated_tokens
            && (!ctx.allow_protocol_repeats || (!g.any_proto && !ctx.pair_has_proto(m1, v)));
        let ub2_m1 = if forbid_m2_eq_v {
            ub2_u.get_avoiding(ctx, m1, v)
        } else {
            ub2_u.get_any(ctx, m1)
        };
        if ub2_m1 <= 0.0 {
            return;
        }
        let upper = mul_ub_admissible(ub1_vm1, ub2_m1);
        if should_prune(mul_ub_admissible(g.root_top_ub_f64, upper), floor_break) {
            return;
        }
        if need_dedup && !seen.insert(m1) {
            return;
        }
        m1_cands.push((m1, upper, ub1_vm1, base_span));
    };

    if skip_base_scan {
        // Fast O(overlay_delta) lossless path: base-only 3-hop is mathematically proven < floor_break!
        let v_out_row = ctx.table.dense_out_row(v);
        let mut try_m1 = |m1: u32| {
            let base_span = if let Some(row) = v_out_row {
                let m1_lid = ctx.table.live_tok_id(m1);
                let idx = if m1_lid != u32::MAX {
                    row[m1_lid as usize]
                } else {
                    u32::MAX
                };
                if idx != u32::MAX {
                    Some(ctx.table.out_pairs[idx as usize].span)
                } else {
                    None
                }
            } else {
                ctx.table.pair_span(v, m1)
            };
            let m1_has_ov = v_has_ov && ctx.has_in_ov(m1);
            if base_span.is_none() && !m1_has_ov {
                return;
            }
            let base_ub1 = base_span.map_or(0.0, |s| s.ub1_f64);
            let ub1_vm1 = if m1_has_ov {
                if let Some(&ov_idx) = ctx.group_by_pair.get(&pair_key(v, m1)) {
                    let ov = ctx.pair_groups[ov_idx].top_ub_f64;
                    if !base_ub1.is_finite() || !ov.is_finite() {
                        f64::INFINITY
                    } else {
                        base_ub1.max(ov)
                    }
                } else {
                    base_ub1
                }
            } else {
                base_ub1
            };
            push_m1(m1, ub1_vm1, base_span);
        };

        // Cover (E1-ov, ANY Tail): active outgoing overlay neighbors of `v`.
        if let Some(ov_outs) = ctx.out_ov_groups_by_token.get(&v) {
            for &ov_g_idx in ov_outs {
                try_m1(ctx.pair_groups[ov_g_idx].to);
            }
        }
        let factor_in = mul_ub_admissible(g.root_top_ub_f64, max_out_v);
        // Cover (E1-base, T-ov-patch): only touch entries whose own patch bound beats `floor_guard`!
        for (&m1, pe) in &ub2_u.ov_patch {
            if !should_prune(mul_ub_admissible(factor_in, pe.best as f64), floor_guard) {
                try_m1(m1);
            }
        }
        // Cover ERC-4626 protocol reentry (`m1 == u` or `m2 == v`) ONLY when `ub3_any` beat `floor_guard`.
        // Since `!use_any` (`!g.any_proto`), Theorem 1 proves `m2 == v` requires a protocol edge
        // `m1 -> v` -> scan ONLY compact `proto_in_srcs_of(v)` + overlay `in_ov[v]` with `any_proto`!
        if need_proto_cover {
            try_m1(u);
            for &m1 in ctx.table.proto_in_srcs_of(v) {
                try_m1(m1);
            }
            if let Some(in_gs) = ctx.in_ov_groups_by_token.get(&v) {
                for &g1_idx in in_gs {
                    let g1 = &ctx.pair_groups[g1_idx];
                    if g1.any_proto {
                        try_m1(g1.from);
                    }
                }
            }
        }
        // Cover (E1-base, T-mega): O(1) exact `ub2_base(v -> m2) * r2` skips `in_pairs(m2)` in 1ns!
        // P0-C7: Do NOT forbid `m1 == u` when `e1` (`v -base-> u`) is a protocol edge (or when
        // `e3` (`m2 -ov-> u`) is a protocol edge), so legitimate 4-hop ERC-4626 protocol-repeat
        // cycles `u -> v -proto-> u -> m2 -> u` are never erroneously pruned!
        let v_to_u_has_base_proto = ctx
            .table
            .pair_span(v, u)
            .is_some_and(|span| span.has_proto);
        let base_forbid_u_m1 = if ctx.allow_repeated_tokens
            || (ctx.allow_protocol_repeats && (g.any_proto || v_to_u_has_base_proto))
        {
            u32::MAX
        } else {
            u
        };
        for &(m2, r2, _, _) in &ub2_u.mega_in_ov {
            if m2 == v && !ctx.allow_repeated_tokens {
                if !ctx.allow_protocol_repeats {
                    continue;
                }
                if !g.any_proto {
                    // Cover `(m1 -ov-> v)` for protocol reentry (by Theorem 1, `m1 -> v` must be protocol).
                    if let Some(in_gs) = ctx.in_ov_groups_by_token.get(&v) {
                        for &g1_idx in in_gs {
                            let g1 = &ctx.pair_groups[g1_idx];
                            if g1.any_proto {
                                try_m1(g1.from);
                            }
                        }
                    }
                    if !need_proto_cover {
                        let base_vv_pruned = ctx
                            .table
                            .base_ub2_avoiding_precomputed(v, v, u32::MAX)
                            .is_some_and(|ub2_vv| {
                                ub2_vv <= 0.0
                                    || should_prune(
                                        mul_ub_admissible(
                                            g.root_top_ub_f64,
                                            mul_ub_admissible(ub2_vv, r2),
                                        ),
                                        floor_guard,
                                    )
                            });
                        if !base_vv_pruned {
                            for &m1 in ctx.table.proto_in_srcs_of(v) {
                                try_m1(m1);
                            }
                        }
                    }
                    continue;
                }
            }
            // Always cover `(m1 -ov-> m2)` regardless of base `ub2(v -> m2)`.
            if let Some(in_gs) = ctx.in_ov_groups_by_token.get(&m2) {
                for &g1_idx in in_gs {
                    try_m1(ctx.pair_groups[g1_idx].from);
                }
            }
            let m2_to_u_has_ov_proto = ctx.allow_protocol_repeats
                && base_forbid_u_m1 != u32::MAX
                && ctx
                    .group_by_pair
                    .get(&pair_key(m2, u))
                    .is_some_and(|&ov_idx| ctx.pair_groups[ov_idx].any_proto);
            let forbid_u_m1 = if m2_to_u_has_ov_proto {
                u32::MAX
            } else {
                base_forbid_u_m1
            };
            // Exact O(1) skip for `(v -base-> m1 -base-> m2 -ov(r2)-> u)` using precomputed `ub2[m2][v]`!
            if let Some(ub2_vm2) =
                ctx.table
                    .base_ub2_avoiding_precomputed(v, m2, forbid_u_m1)
            {
                let mega_ub4 = mul_ub_admissible(g.root_top_ub_f64, mul_ub_admissible(ub2_vm2, r2));
                if ub2_vm2 <= 0.0 || should_prune(mega_ub4, floor_guard) {
                    continue;
                }
            }
            let f_m2 = mul_ub_admissible(factor_in, r2);
            for (in_i, e) in ctx.table.in_pairs_of(m2).iter().enumerate() {
                if (in_i & 127) == 0
                    && (ctx.is_aborted_flags() || ((in_i & 511) == 0 && ctx.check_deadline_now()))
                {
                    return None;
                }
                if should_prune(mul_ub_admissible(f_m2, e.span.ub1_f64), floor_guard) {
                    break;
                }
                try_m1(e.from);
            }
        }
    } else {
        // Full outgoing-driven scan over non-dead-end base neighbors of `v` (only hit by the few
        // top groups whose exact `ub3_base(v -> u)` beats `floor_break`, or tiny non-hub `v`!).
        let live_out_v = ctx.table.live_out_pairs_of(v);
        let factor_out = mul_ub_admissible(g.root_top_ub_f64, ub2_u.max_ub2);
        let n_out = live_out_v.partition_point(|e| {
            !should_prune(mul_ub_admissible(factor_out, e.span.ub1_f64), floor_guard)
        });
        for (i, out_e) in live_out_v[..n_out].iter().enumerate() {
            if (i & 127) == 0
                && (ctx.is_aborted_flags() || ((i & 511) == 0 && ctx.check_deadline_now()))
            {
                return None;
            }
            let ub1_vm1 = if v_has_ov && ctx.has_in_ov(out_e.to) {
                if let Some(&ov_idx) = ctx.group_by_pair.get(&pair_key(v, out_e.to)) {
                    let ov = ctx.pair_groups[ov_idx].top_ub_f64;
                    if !out_e.span.ub1_f64.is_finite() || !ov.is_finite() {
                        f64::INFINITY
                    } else {
                        out_e.span.ub1_f64.max(ov)
                    }
                } else {
                    out_e.span.ub1_f64
                }
            } else {
                out_e.span.ub1_f64
            };
            push_m1(out_e.to, ub1_vm1, Some(out_e.span));
        }
        // Lossless cover for any base dead-end sink token that gained an active outgoing overlay.
        for &m1 in &ctx.out_ov_dead_ends {
            if let Some(base_span) = ctx.table.pair_span(v, m1) {
                let ub1_vm1 = ctx.frame_ub1(v, m1);
                push_m1(m1, ub1_vm1, Some(base_span));
            }
        }
        // Always include active outgoing overlay neighbors of `v`.
        if let Some(ov_outs) = ctx.out_ov_groups_by_token.get(&v) {
            for &ov_g_idx in ov_outs {
                let m1 = ctx.pair_groups[ov_g_idx].to;
                let ub1_vm1 = ctx.frame_ub1(v, m1);
                let base_span = ctx.table.pair_span(v, m1);
                push_m1(m1, ub1_vm1, base_span);
            }
        }
    }
    if m1_cands.is_empty() {
        return None;
    }
    if !ctx.charge_mem(m1_cands.len() * 48) {
        return None;
    }
    m1_cands.sort_unstable_by(|a, b| cmp_ub_desc(a.1, b.1).then_with(|| a.0.cmp(&b.0)));
    let exact_ub4 = mul_ub_admissible(g.root_top_ub_f64, m1_cands[0].1);
    Some(Prepared4HopGroup {
        g_idx,
        exact_ub4,
        m1_cands,
    })
}

/// Exact lossless maximum number of 3-hop cycles that round-robin emission can emit given
/// exact `n2` 2-hop cycles and a mathematically proven lower bound `n4_min <= n4_final` on 4-hop cycles.
#[inline]
fn exact_round_robin_max_for_b1_with_n4(cap: usize, n2: usize, n4_min: usize) -> usize {
    let mut rem = cap;
    let mut b1 = 0usize;
    let mut r = 0usize;
    while rem > 0 {
        if r < n2 {
            rem -= 1;
            if rem == 0 {
                break;
            }
        }
        b1 += 1;
        rem -= 1;
        if rem == 0 {
            break;
        }
        if r < n4_min {
            rem -= 1;
        }
        r += 1;
    }
    b1.max(1)
}

/// Exact lossless maximum number of 4-hop cycles that round-robin emission can emit given `(n2, n3)`.
#[inline]
fn exact_round_robin_max_for_b2(cap: usize, n2: usize, n3: usize) -> usize {
    let mut rem = cap;
    let mut b2 = 0usize;
    let mut r = 0usize;
    while rem > 0 {
        if r < n2 {
            rem -= 1;
            if rem == 0 {
                break;
            }
        }
        if r < n3 {
            rem -= 1;
            if rem == 0 {
                break;
            }
        }
        b2 += 1;
        rem -= 1;
        r += 1;
    }
    b2.max(1)
}

/// Exact lossless maximum number of 5..6-hop cycles that round-robin emission can emit given `(n2, n3, n4)`.
#[inline]
fn exact_round_robin_max_for_b3(cap: usize, n2: usize, n3: usize, n4: usize) -> usize {
    let mut rem = cap;
    let mut b3 = 0usize;
    let mut r = 0usize;
    while rem > 0 {
        if r < n2 {
            rem -= 1;
            if rem == 0 {
                break;
            }
        }
        if r < n3 {
            rem -= 1;
            if rem == 0 {
                break;
            }
        }
        if r < n4 {
            rem -= 1;
            if rem == 0 {
                break;
            }
        }
        b3 += 1;
        rem -= 1;
        r += 1;
    }
    b3.max(1)
}

/// Non-destructive cumulative snapshot of `merged_buckets[0..=max_b_idx]` up to `cap` in exact
/// deterministic round-robin order (`C12.3C-1` #930 uniform per-hop streaming).
/// Caches any computed exact `(BigUint, BigUint)` directly back onto `KeptCycleEntry.exact` so
/// subsequent hops and final `flush_capped_buckets` pay ZERO duplicate BigUint multiplications!
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
fn snapshot_capped_buckets_up_to(
    pool: &Arc<FlatComputePool>,
    hint: FlatExecHint,
    ctx: &Arc<ClosureQueryCtx>,
    merged_buckets: &mut [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT],
    max_b_idx: usize,
    cap: usize,
    eff_threads: usize,
    external_cancel: Option<&AtomicBool>,
) -> std::result::Result<Vec<(Vec<usize>, BigUint, BigUint)>, String> {
    let upto = max_b_idx.min(HOP_BUCKET_COUNT - 1);
    let mut sorted_buckets: Vec<Vec<(Vec<u32>, KeptCycleEntry)>> = Vec::with_capacity(upto + 1);
    for bucket_map in merged_buckets.iter_mut().take(upto + 1) {
        let mut pairs: Vec<(Vec<u32>, KeptCycleEntry)> = bucket_map.drain().collect();
        if pairs.len() > 1 {
            let any_exact_only = pairs.iter().any(|(_, e)| {
                e.exact_only || !e.ratio_f64.is_finite() || e.ratio_f64 <= 0.0
            });
            if any_exact_only {
                for (_, e) in &mut pairs {
                    e.exact
                        .get_or_insert_with(|| ctx.compute_exact_cycle_ratio_usize(&e.path));
                }
                pairs.sort_unstable_by(|a, b| cmp_kept_exact_cached_desc(&a.1, &b.1));
            } else {
                pairs.sort_unstable_by(|a, b| b.1.ratio_f64.total_cmp(&a.1.ratio_f64));
                let mut i = 0usize;
                while i < pairs.len() {
                    let mut j = i + 1;
                    while j < pairs.len() {
                        let prev_r = pairs[j - 1].1.ratio_f64;
                        let cur_r = pairs[j].1.ratio_f64;
                        if (prev_r - cur_r) <= (prev_r + cur_r) * 1e-12 {
                            j += 1;
                        } else {
                            break;
                        }
                    }
                    if j - i > 1 {
                        for (_, e) in &mut pairs[i..j] {
                            e.exact.get_or_insert_with(|| {
                                ctx.compute_exact_cycle_ratio_usize(&e.path)
                            });
                        }
                        pairs[i..j]
                            .sort_unstable_by(|a, b| cmp_kept_exact_cached_desc(&a.1, &b.1));
                    }
                    i = j;
                }
            }
        }
        sorted_buckets.push(pairs);
    }

    let mut emit_plan: Vec<(usize, usize)> = Vec::with_capacity(cap.min(4096));
    let mut rank = 0usize;
    while emit_plan.len() < cap {
        let mut progressed = false;
        for (b_idx, bucket_list) in sorted_buckets.iter().enumerate() {
            let bcap = ctx.bucket_cap(b_idx).min(cap).max(1);
            if rank < bucket_list.len().min(bcap) {
                emit_plan.push((b_idx, rank));
                progressed = true;
                if emit_plan.len() >= cap {
                    break;
                }
            }
        }
        if !progressed {
            break;
        }
        rank += 1;
    }

    if eff_threads > 1 && emit_plan.len() >= 64 {
        let to_mat: Vec<(usize, Vec<usize>)> = emit_plan
            .iter()
            .enumerate()
            .filter_map(|(plan_idx, &(b_idx, r))| {
                let entry = &sorted_buckets[b_idx][r].1;
                entry.exact.is_none().then(|| (plan_idx, entry.path.clone()))
            })
            .collect();
        if !to_mat.is_empty() {
            let chunk_sz = (to_mat.len() / (eff_threads * 4)).clamp(1, 16);
            let ctx_c = Arc::clone(ctx);
            let computed: Vec<(usize, (BigUint, BigUint))> = flat_map_items_on_pool(
                pool,
                hint,
                "enum-snap-exact",
                to_mat,
                chunk_sz,
                eff_threads,
                Arc::clone(&ctx.shared.cancel_flag),
                external_cancel,
                ctx.deadline_instant,
                true,
                move |_idx, (plan_idx, path)| {
                    (*plan_idx, ctx_c.compute_exact_cycle_ratio_usize(path))
                },
            )?;
            for (plan_idx, pair) in computed {
                let (b_idx, r) = emit_plan[plan_idx];
                sorted_buckets[b_idx][r].1.exact = Some(pair);
            }
        }
    } else {
        for &(b_idx, r) in &emit_plan {
            let entry = &mut sorted_buckets[b_idx][r].1;
            if entry.exact.is_none() {
                entry.exact = Some(ctx.compute_exact_cycle_ratio_usize(&entry.path));
            }
        }
    }

    let mut out = Vec::with_capacity(emit_plan.len());
    for &(b_idx, r) in &emit_plan {
        let entry = &sorted_buckets[b_idx][r].1;
        if let Some((n, d)) = &entry.exact {
            out.push((entry.path.clone(), n.clone(), d.clone()));
        }
    }
    // Restore all entries (now with cached `exact`!) back into `merged_buckets[0..=upto]`.
    for (b_idx, pairs) in sorted_buckets.into_iter().enumerate() {
        merged_buckets[b_idx].extend(pairs);
    }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn flush_capped_buckets<F>(
    pool: &Arc<FlatComputePool>,
    hint: FlatExecHint,
    ctx: &Arc<ClosureQueryCtx>,
    mut best_by_pool_set: [FxHashMap<Vec<u32>, KeptCycleEntry>; HOP_BUCKET_COUNT],
    cap: usize,
    eff_threads: usize,
    external_cancel: Option<&AtomicBool>,
    emit: &mut F,
) -> std::result::Result<usize, String>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> std::result::Result<(), String>,
{
    let mut sorted_buckets: [Vec<KeptCycleEntry>; HOP_BUCKET_COUNT] =
        std::array::from_fn(|_| Vec::new());
    for (b_idx, bucket_map) in best_by_pool_set.iter_mut().enumerate() {
        let bcap = ctx.bucket_cap(b_idx).min(cap).max(1);
        if bucket_map.len() > bcap {
            compact_bucket_exact(ctx, bucket_map, bcap);
        }
        let mut list: Vec<KeptCycleEntry> = std::mem::take(bucket_map).into_values().collect();
        sort_kept_entries_exact(ctx, &mut list);
        sorted_buckets[b_idx] = list;
    }

    // Collect exact deterministic round-robin `(bucket_idx, rank)` emission plan up to `cap`.
    let mut emit_plan: Vec<(usize, usize)> = Vec::with_capacity(cap.min(4096));
    let mut rank = 0usize;
    while emit_plan.len() < cap {
        let mut progressed = false;
        for (b_idx, bucket_list) in sorted_buckets.iter().enumerate() {
            if rank < bucket_list.len() {
                emit_plan.push((b_idx, rank));
                progressed = true;
                if emit_plan.len() >= cap {
                    break;
                }
            }
        }
        if !progressed {
            break;
        }
        rank += 1;
    }

    // Parallelize any remaining exact `(num, den)` materialization flatly on `FlatComputePool`!
    if eff_threads > 1 && emit_plan.len() >= 64 {
        let to_mat: Vec<(usize, Vec<usize>)> = emit_plan
            .iter()
            .enumerate()
            .filter_map(|(plan_idx, &(b_idx, r))| {
                let entry = &sorted_buckets[b_idx][r];
                entry.exact.is_none().then(|| (plan_idx, entry.path.clone()))
            })
            .collect();
        let mut materialized: Vec<Option<(BigUint, BigUint)>> = vec![None; emit_plan.len()];
        if !to_mat.is_empty() {
            let chunk_sz = (to_mat.len() / (eff_threads * 4)).clamp(1, 16);
            let ctx_c = Arc::clone(ctx);
            let computed: Vec<(usize, (BigUint, BigUint))> = flat_map_items_on_pool(
                pool,
                hint,
                "enum-flush-exact",
                to_mat,
                chunk_sz,
                eff_threads,
                Arc::clone(&ctx.shared.cancel_flag),
                external_cancel,
                ctx.deadline_instant,
                true,
                move |_idx, (plan_idx, path)| {
                    (*plan_idx, ctx_c.compute_exact_cycle_ratio_usize(path))
                },
            )?;
            for (plan_idx, pair) in computed {
                materialized[plan_idx] = Some(pair);
            }
        }
        for (&(b_idx, r), mat) in emit_plan.iter().zip(materialized.iter()) {
            let entry = &sorted_buckets[b_idx][r];
            if let Some((n, d)) = mat.as_ref().or(entry.exact.as_ref()) {
                emit(&entry.path, n, d)?;
            }
        }
    } else {
        for &(b_idx, r) in &emit_plan {
            let entry = &sorted_buckets[b_idx][r];
            if let Some((n, d)) = &entry.exact {
                emit(&entry.path, n, d)?;
            } else {
                let (n, d) = ctx.compute_exact_cycle_ratio_usize(&entry.path);
                emit(&entry.path, &n, &d)?;
            }
        }
    }
    Ok(emit_plan.len())
}

// =============================================================================
// Authoritative Pure Rust R3a Seat Selector (`SHARED_CAPABILITY_OWNERS`: `r3a-seat-selector`)
// Matches `listener/src/searcher/backrun/victim-evaluator.ts:L866-1062` & `L2847-3044` 100%.
// =============================================================================

/// Rotation-invariant canonical key for a cyclic route (`[a, b, c] == [b, c, a] == [c, a, b]`).
/// Exact parity with `canonicalCycleRouteKey` in `victim-evaluator.ts:L866-L879`.
pub fn canonical_cycle_route_key(edge_ids: &[String]) -> String {
    let n = edge_ids.len();
    if n == 0 {
        return String::new();
    }
    if n == 1 {
        return edge_ids[0].clone();
    }
    let mut best = edge_ids.join("->");
    let mut cur = String::with_capacity(best.len());
    for start in 1..n {
        cur.clear();
        cur.push_str(&edge_ids[start]);
        for k in 1..n {
            cur.push_str("->");
            cur.push_str(&edge_ids[(start + k) % n]);
        }
        if cur < best {
            best.clear();
            best.push_str(&cur);
        }
    }
    best
}

/// Exact candidate rejection reasons matching `BackrunEnumCandidateFact["filterReason"]`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum R3aFilterReason {
    ScanCap,
    DuplicatePoolSet,
    RejectCachePool,
    RejectCacheOverlayWatermark,
    RejectCacheRoute,
    SeatCap,
    DeadlineExpired,
}

impl R3aFilterReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ScanCap => "scan_cap",
            Self::DuplicatePoolSet => "duplicate_pool_set",
            Self::RejectCachePool => "reject_cache_pool",
            Self::RejectCacheOverlayWatermark => "reject_cache_overlay_watermark",
            Self::RejectCacheRoute => "reject_cache_route",
            Self::SeatCap => "seat_cap",
            Self::DeadlineExpired => "deadline_expired",
        }
    }

    pub fn from_str_opt(s: &str) -> Option<Self> {
        match s {
            "scan_cap" => Some(Self::ScanCap),
            "duplicate_pool_set" => Some(Self::DuplicatePoolSet),
            "reject_cache_pool" => Some(Self::RejectCachePool),
            "reject_cache_overlay_watermark" => Some(Self::RejectCacheOverlayWatermark),
            "reject_cache_route" => Some(Self::RejectCacheRoute),
            "seat_cap" => Some(Self::SeatCap),
            "deadline_expired" => Some(Self::DeadlineExpired),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct R3aSeatCandidateInput {
    pub edge_ids: Vec<String>,
    /// Precomputed sorted `"|"`-joined pool instance keys (if empty, derived by sorting `edge_ids`).
    pub pool_set_key: String,
    pub spread_bps: f64,
    /// Retired under `D1-F`: ignored completely; NEVER influences filtering, tie-breaking,
    /// seat admission, or ordering. Retained solely for struct/wire compatibility.
    pub capacity_weth: BigUint,
    /// Optional pre-selection rejection from reject caches (`reject_cache_pool` /
    /// `reject_cache_overlay_watermark` / `reject_cache_route`).
    pub pre_filter_reason: Option<R3aFilterReason>,
}

#[derive(Debug, Clone)]
pub struct R3aSeatSelectionConfig {
    /// Maximum R3a seats to select (e.g. production `28`).
    pub max_cycles: usize,
    /// Maximum distinct pool-set candidates retained during scan (e.g. `112`).
    /// When `0`, defaults to `usize::MAX` (no scan cap).
    pub distinct_scan_cap: usize,
    /// Retired under `D1-F`: ignored completely; capacity & depth ranking are permanently removed.
    /// Retained solely for struct/wire compatibility.
    pub has_capacity: bool,
    /// Canonical route keys of active per-block incumbent(s) pinned to Seat #1.
    pub incumbent_route_keys: Vec<String>,
    /// Optional synthesized incumbent candidate prepended if not already in `distinctPoolCandidates`.
    pub synthesized_incumbent: Option<R3aSeatCandidateInput>,
}

/// Default pure-spread 2-hop seat floor for large R3a budgets (`max_cycles >= 16`).
/// At production `max_cycles = 28`, yields `12` (`12 + 5 + 11 merged = 28`), recovering the
/// `26708661 / titan-eu / seq=970, 986` counterexample (`2hop#12`) with ZERO capacity/depth ranking.
#[inline]
pub const fn default_pure_two_hop_floor(max_cycles: usize) -> usize {
    let scaled = (max_cycles * 3) / 7;
    if scaled > 6 {
        scaled
    } else {
        6
    }
}

/// Default pure-spread 3-hop seat floor for large R3a budgets (`max_cycles >= 16`).
/// At production `max_cycles = 28`, yields `5` (`12 + 5 + 11 merged = 28`), with ZERO capacity/depth ranking.
#[inline]
pub const fn default_pure_three_hop_floor(max_cycles: usize) -> usize {
    let scaled = (max_cycles * 18) / 100;
    if scaled > 4 {
        scaled
    } else {
        4
    }
}

/// Pure-topology `D1-F` Pass-1 diversity cap on `>= 3`-hop R3a seats sharing any unordered
/// 2-pool sub-pair `(p_a, p_b)` (`p_a < p_b`).
///
/// Prevents a crowded 2-pool sub-pair (e.g., 14/28 `A + B + X_i` 3-hop variants sharing an
/// intermediate pool) from monopolizing R3a seats and evicting diverse 2-hop / `>= 3`-hop
/// unwinds, while remaining 100% pure-topology (ZERO capacity, depth, or hardcoded addresses).
/// Deferred candidates are losslessly backfilled in Pass 2 in exact pure-spread order whenever
/// Pass 1 admits `< max_cycles` seats.
pub const MAX_3HOP_SEATS_PER_POOL_PAIR: usize = 2;

/// Pure-topology `D1-F` Pass-1 diversity cap on `<= 2`-hop R3a seats touching any single
/// non-dominant pool key when all non-dominant pools in the pair already hold `>= 1` seat
/// (`C14.3` `R2-P0-4` / `C14.4` `R3-P0-4`).
///
/// Prevents crowded Cartesian 2-hop repeats (e.g., `Makers × {Curve Tricrypto1 0x8046, stale
/// V4 hooks}` on `26737105 seq=2922/2932` or `Makers × {0xd51a, V4:0xb5af, V4:0xcb81}` on
/// `26738063 seq=1688`) from monopolizing `h2` seats and evicting diverse unwinds, while
/// allowing novel-pool discovery up to [`MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL`] (`6`) whenever
/// a 2-hop cycle introduces a previously unseen (`0`-seat) counterparty pool (unlocking active
/// maker hubs' 5th–6th distinct unwinds such as `Blockzen + 0x11b8` on `26738063 seq=1688`
/// while preserving `Goliath:USDT -> Curve Tricrypto2 0xd51a` on `26737105 seq=2922/2932`).
/// Any single dominant frame hub appearing in `>= DOMINANT_2HOP_HUB_EXEMPT_PCT` (`80%`) of
/// eligible 2-hop candidates is automatically exempt so single-maker frames never starve their
/// own unwind pools. Deferred candidates are losslessly backfilled in Pass 2 (first with relaxed
/// symmetric cap `2 * MAX_2HOP_SEATS_PER_POOL`, then uncapped) in exact pure-spread order.
pub const MAX_2HOP_SEATS_PER_POOL: usize = 4;

/// Pure-topology `D1-F` Pass-1 novel-unwind cap on `<= 2`-hop R3a seats (`C14.4` `R3-P0-4`):
/// when a 2-hop cycle introduces at least one brand-new unseen non-dominant pool (`count == 0`),
/// its counterparty hub may take up to `6` Pass-1 seats (instead of being symmetrically capped
/// at `4` alongside Cartesian repeats), admitting active maker hubs' 5th–6th distinct public
/// unwinds (e.g., `Blockzen + 0x11b8` on `26738063 seq=1688`) while still strictly capping
/// 10-way crowded public pools (`Curve 0x8046`, stale V4 hooks) well below Pass-1 saturation.
pub const MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL: usize = 6;

/// Pure-topology single-dominant-hub exemption threshold (%) for Pass-1 2-hop per-pool crowding
/// caps (`C14.3` `R2-P0-4`). Because post-dedup 2-hop pool pairs are distinct, at most one pool
/// can appear in `>= 80%` of eligible 2-hop candidates whenever `>= 2` eligible 2-hop candidates
/// exist; exempting that single dominant hub prevents single-active-maker frames from starving
/// their own unwind pools.
pub const DOMINANT_2HOP_HUB_EXEMPT_PCT: usize = 80;

#[inline]
const fn novel_unwind_2hop_cap(base_cap: usize) -> usize {
    if base_cap == MAX_2HOP_SEATS_PER_POOL {
        MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL
    } else {
        base_cap.saturating_add(base_cap / 2)
    }
}

/// Extracts sorted, deduplicated pool keys for a `<= 2`-hop candidate strictly from its
/// pure-topology `pool_set_key` (falling back to `edge_ids` when `pool_set_key` is empty).
/// Returns empty for `>= 3`-hop cycles (governed by [`MAX_3HOP_SEATS_PER_POOL_PAIR`]).
fn extract_two_hop_pools<'a>(cand: &'a R3aSeatCandidateInput) -> Vec<&'a str> {
    if cand.edge_ids.len() > 2 {
        return Vec::new();
    }
    let mut pools: Vec<&'a str> = if !cand.pool_set_key.is_empty() {
        cand.pool_set_key
            .split('|')
            .filter(|s| !s.is_empty())
            .collect()
    } else {
        cand.edge_ids
            .iter()
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .collect()
    };
    pools.sort_unstable();
    pools.dedup();
    pools
}

/// Extracts sorted, deduplicated unordered 2-pool sub-pairs `(p_a, p_b)` (`p_a < p_b`) for a
/// `>= 3`-hop candidate strictly from its pure-topology `pool_set_key` (falling back to
/// `edge_ids` when `pool_set_key` is empty). Returns empty for `<= 2`-hop cycles (already unique
/// pairs after `DuplicatePoolSet` dedup) and single-component keys.
fn extract_three_plus_hop_pool_pairs<'a>(
    cand: &'a R3aSeatCandidateInput,
) -> Vec<(&'a str, &'a str)> {
    if cand.edge_ids.len() < 3 {
        return Vec::new();
    }
    let mut pools: Vec<&'a str> = if !cand.pool_set_key.is_empty() {
        cand.pool_set_key
            .split('|')
            .filter(|s| !s.is_empty())
            .collect()
    } else {
        cand.edge_ids
            .iter()
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .collect()
    };
    if pools.len() < 2 {
        return Vec::new();
    }
    pools.sort_unstable();
    pools.dedup();
    if pools.len() < 2 {
        return Vec::new();
    }
    let mut pairs = Vec::with_capacity((pools.len() * (pools.len() - 1)) / 2);
    for a in 0..pools.len() {
        for b in (a + 1)..pools.len() {
            pairs.push((pools[a], pools[b]));
        }
    }
    pairs
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct R3aSeatSelectionOutput {
    /// Selected candidate indices in final seat order (`>= 0` indexes into `candidates`;
    /// `-1` denotes the `synthesized_incumbent` was selected).
    pub selected_indices: Vec<i32>,
    /// Number of distinct non-rejected candidates before seat selection (excluding synthesized incumbent).
    pub distinct_pool_count: usize,
    /// Exact filter reason for each input candidate `0..candidates.len()` (`None` if selected).
    pub filter_reasons: Vec<Option<R3aFilterReason>>,
}

/// Authoritative Pure Rust R3a seat selector (`D1-F`: `112 -> 28` seats, deduplication,
/// reject-cache filtering, incumbent synthesis & Seat #1 pinning, pure-spread short-hop
/// protection floors, pure-topology two-pass `>= 3`-hop unordered pool-pair diversity cap
/// [`MAX_3HOP_SEATS_PER_POOL_PAIR`] + `<= 2`-hop per-pool crowding cap
/// [`MAX_2HOP_SEATS_PER_POOL`] with `>= 80%` single-dominant-hub exemption and lossless tiered
/// backfill, ZERO capacity/depth ranking, and exact per-candidate rejection reasons).
pub fn select_r3a_seats(
    candidates: &[R3aSeatCandidateInput],
    cfg: &R3aSeatSelectionConfig,
) -> R3aSeatSelectionOutput {
    select_r3a_seats_with_pure_hop_floors_and_pool_caps(
        candidates,
        cfg,
        default_pure_two_hop_floor(cfg.max_cycles),
        default_pure_three_hop_floor(cfg.max_cycles),
        Some(MAX_3HOP_SEATS_PER_POOL_PAIR),
        Some(MAX_2HOP_SEATS_PER_POOL),
    )
}

/// Pure-spread R3a seat selector with explicit `(two_hop_floor, three_hop_floor)` pure-hop floors
/// and NO pool-crowding diversity caps (legacy pure-hop-floor-only ablation mode used by
/// historical `7/5` vs `12/5` floor A/B gates; ZERO capacity, ZERO depth, ZERO `capacity * spread`;
/// `cfg.has_capacity` and `capacity_weth` are unconditionally ignored under `D1-F`).
///
/// For production two-pass pool diversity selection with explicit hop floors, call
/// [`select_r3a_seats_with_pure_hop_floors_and_pool_pair_cap`] /
/// [`select_r3a_seats_with_pure_hop_floors_and_pool_caps`] (or [`select_r3a_seats`] /
/// `UnifiedSeatSelector::select` for default `12/5` + `MAX_3HOP_SEATS_PER_POOL_PAIR = 2` +
/// `MAX_2HOP_SEATS_PER_POOL = 4`).
pub fn select_r3a_seats_with_pure_hop_floors(
    candidates: &[R3aSeatCandidateInput],
    cfg: &R3aSeatSelectionConfig,
    two_hop_floor: usize,
    three_hop_floor: usize,
) -> R3aSeatSelectionOutput {
    select_r3a_seats_with_pure_hop_floors_and_pool_caps(
        candidates,
        cfg,
        two_hop_floor,
        three_hop_floor,
        None,
        None,
    )
}

/// Pure-spread R3a seat selector with explicit `(two_hop_floor, three_hop_floor)` pure-hop floors
/// and optional two-pass pure-topology crowding caps (`max_3hop_seats_per_pool_pair`, production
/// default `Some(MAX_3HOP_SEATS_PER_POOL_PAIR)` = `2`, paired with [`MAX_2HOP_SEATS_PER_POOL`] = `4`
/// whenever `Some(_)` is enabled; `None` disables both caps for legacy uncapped ablations).
///
/// Under `D1-F`, `cfg.has_capacity` and `capacity_weth` are unconditionally ignored (ZERO capacity
/// or depth influence). For independent control of both caps, call
/// [`select_r3a_seats_with_pure_hop_floors_and_pool_caps`].
pub fn select_r3a_seats_with_pure_hop_floors_and_pool_pair_cap(
    candidates: &[R3aSeatCandidateInput],
    cfg: &R3aSeatSelectionConfig,
    two_hop_floor: usize,
    three_hop_floor: usize,
    max_3hop_seats_per_pool_pair: Option<usize>,
) -> R3aSeatSelectionOutput {
    let max_2hop_seats_per_pool = max_3hop_seats_per_pool_pair.map(|_| MAX_2HOP_SEATS_PER_POOL);
    select_r3a_seats_with_pure_hop_floors_and_pool_caps(
        candidates,
        cfg,
        two_hop_floor,
        three_hop_floor,
        max_3hop_seats_per_pool_pair,
        max_2hop_seats_per_pool,
    )
}

/// Pure-spread R3a seat selector with explicit `(two_hop_floor, three_hop_floor)` pure-hop floors
/// and independent optional pure-topology crowding caps:
/// - `max_3hop_seats_per_pool_pair` (production default `Some(MAX_3HOP_SEATS_PER_POOL_PAIR)` = `2`)
/// - `max_2hop_seats_per_pool` (production default `Some(MAX_2HOP_SEATS_PER_POOL)` = `4`)
///
/// Under `D1-F`, `cfg.has_capacity` and `capacity_weth` are unconditionally ignored (ZERO capacity
/// or depth influence):
/// - **Pass 1 (Diverse Admission)**:
///   - A `<= 2`-hop candidate is admitted only if EVERY non-dominant pool `p` in its
///     `pool_set_key` has been admitted `< max_2hop_seats_per_pool` times so far (any single
///     dominant hub appearing in `>= 80%` of eligible 2-hop candidates is exempt so single-maker
///     frames never starve their own unwind pools).
///   - A `>= 3`-hop candidate is admitted only if EVERY unordered 2-pool sub-pair `(p_a, p_b)`
///     (`p_a < p_b`) extracted from its `pool_set_key` has been admitted
///     `< max_3hop_seats_per_pool_pair` times so far.
///   - Seat #1 pinned incumbents are always admitted unconditionally.
/// - **Pass 2 (Lossless Tiered Backfill)**: if Pass 1 admitted `< max_cycles`, first backfills
///   deferred 2-hop candidates with relaxed cap `2 * max_2hop_seats_per_pool` (keeping
///   `max_3hop_seats_per_pool_pair` intact), then backfills any remaining seats uncapped in exact
///   pure-spread order so zero seats are ever wasted.
pub fn select_r3a_seats_with_pure_hop_floors_and_pool_caps(
    candidates: &[R3aSeatCandidateInput],
    cfg: &R3aSeatSelectionConfig,
    two_hop_floor: usize,
    three_hop_floor: usize,
    max_3hop_seats_per_pool_pair: Option<usize>,
    max_2hop_seats_per_pool: Option<usize>,
) -> R3aSeatSelectionOutput {
    select_r3a_seats_with_pure_hop_floors_and_pool_caps_and_token_pairs(
        candidates,
        None,
        cfg,
        None,
        two_hop_floor,
        three_hop_floor,
        max_3hop_seats_per_pool_pair,
        max_2hop_seats_per_pool,
    )
}

/// Same as [`select_r3a_seats_with_pure_hop_floors_and_pool_caps`], with optional per-candidate
/// unordered token pairs (`(min(token_in, token_out), max(token_in, token_out))`) so the 2-hop
/// per-pool crowding cap [`MAX_2HOP_SEATS_PER_POOL`] counts by `(pool_key, unordered_token_pair)`.
///
/// Keying by `(pool_key, unordered_token_pair)` ensures multi-pair PropAMM routers sharing one
/// contract address (e.g. Goliath serving `WETH/USDT`, `WETH/USDC`, and `WETH/WBTC` under the
/// same `instance_key`) never let one pair saturate 4 seats and starve sibling token pairs on the
/// same router, while single-pair Cartesian repeats stay strictly capped.
pub fn select_r3a_seats_with_pure_hop_floors_and_pool_caps_and_token_pairs(
    candidates: &[R3aSeatCandidateInput],
    two_hop_token_pairs: Option<&[Option<(Address, Address)>]>,
    cfg: &R3aSeatSelectionConfig,
    synthesized_incumbent_token_pair: Option<(Address, Address)>,
    two_hop_floor: usize,
    three_hop_floor: usize,
    max_3hop_seats_per_pool_pair: Option<usize>,
    max_2hop_seats_per_pool: Option<usize>,
) -> R3aSeatSelectionOutput {
    // D1-F: explicitly ignore retired capacity flag.
    let _ = cfg.has_capacity;

    let canonical_pair = |p: Option<(Address, Address)>| -> Option<(Address, Address)> {
        p.map(|(a, b)| if a <= b { (a, b) } else { (b, a) })
    };

    let scan_cap = if cfg.distinct_scan_cap == 0 {
        usize::MAX
    } else {
        cfg.distinct_scan_cap
    };

    let mut filter_reasons: Vec<Option<R3aFilterReason>> = vec![None; candidates.len()];
    let mut seen_pool_sets: HashSet<String> = HashSet::with_capacity(candidates.len());
    // `(orig_idx_or_neg1, candidate_ref, unordered_2hop_token_pair)`
    let mut distinct: Vec<(i32, &R3aSeatCandidateInput, Option<(Address, Address)>)> =
        Vec::with_capacity(candidates.len().min(scan_cap).saturating_add(1));

    let mut pre_seat_capped_distinct = 0usize;
    for (cand_idx, cand) in candidates.iter().enumerate() {
        if distinct.len().saturating_add(pre_seat_capped_distinct) >= scan_cap {
            filter_reasons[cand_idx] = Some(R3aFilterReason::ScanCap);
            continue;
        }
        let pool_key = if !cand.pool_set_key.is_empty() {
            cand.pool_set_key.clone()
        } else {
            let mut sorted = cand.edge_ids.clone();
            sorted.sort();
            sorted.join("|")
        };
        if !seen_pool_sets.insert(pool_key) {
            filter_reasons[cand_idx] = Some(R3aFilterReason::DuplicatePoolSet);
            continue;
        }
        if let Some(pre_reason) = cand.pre_filter_reason {
            if pre_reason == R3aFilterReason::SeatCap {
                pre_seat_capped_distinct += 1;
            }
            filter_reasons[cand_idx] = Some(pre_reason);
            continue;
        }
        let pair_opt = if cand.edge_ids.len() <= 2 {
            two_hop_token_pairs
                .and_then(|pairs| pairs.get(cand_idx).copied().flatten())
                .map(|(a, b)| if a <= b { (a, b) } else { (b, a) })
        } else {
            None
        };
        distinct.push((cand_idx as i32, cand, pair_opt));
    }
    let distinct_pool_count = distinct.len().saturating_add(pre_seat_capped_distinct);

    // Prepend synthesized incumbent if supplied and its canonical route key is not already present
    // (`victim-evaluator.ts:L3007-L3019`).
    if let Some(ref synth) = cfg.synthesized_incumbent {
        let synth_key = canonical_cycle_route_key(&synth.edge_ids);
        let already_in_distinct = distinct
            .iter()
            .any(|(_, c, _)| canonical_cycle_route_key(&c.edge_ids) == synth_key);
        if !already_in_distinct {
            let synth_pair = if synth.edge_ids.len() <= 2 {
                canonical_pair(synthesized_incumbent_token_pair)
            } else {
                None
            };
            distinct.insert(0, (-1, synth, synth_pair));
        }
    }

    let selected_distinct_positions = select_short_protected_positions(
        &distinct,
        cfg,
        two_hop_floor,
        three_hop_floor,
        max_3hop_seats_per_pool_pair,
        max_2hop_seats_per_pool,
    );
    let mut selected_orig_set: HashSet<i32> =
        HashSet::with_capacity(selected_distinct_positions.len());
    let mut selected_indices: Vec<i32> = Vec::with_capacity(selected_distinct_positions.len());
    for pos in selected_distinct_positions {
        let orig_idx = distinct[pos].0;
        selected_orig_set.insert(orig_idx);
        selected_indices.push(orig_idx);
    }

    // Mark every non-selected, non-pre-filtered input candidate with `SeatCap` (`L3033-L3038`).
    for (cand_idx, reason_slot) in filter_reasons
        .iter_mut()
        .enumerate()
        .take(candidates.len())
    {
        if !selected_orig_set.contains(&(cand_idx as i32)) && reason_slot.is_none() {
            *reason_slot = Some(R3aFilterReason::SeatCap);
        }
    }

    R3aSeatSelectionOutput {
        selected_indices,
        distinct_pool_count,
        filter_reasons,
    }
}

type TwoHopPoolPairKey<'a> = (&'a str, Option<(Address, Address)>);

/// Core pure-spread + valid incumbent #1 + pure short-hop floor seat picker operating on `distinct`
/// positions (`0..distinct.len()`) under `D1-F` (ZERO capacity, ZERO depth, ZERO `capacity * spread`):
/// 1. Valid incumbent takes Seat #1 (counts toward `max_cycles` and toward its hop floor if 2-hop/3-hop);
/// 2. Guarantee pure-spread short-hop floors if enough eligible candidates exist, applying pure-topology
///    Pass-1 diversity caps (`max_2hop_seats_per_pool` keyed by `(pool_key, unordered_token_pair)`
///    with `>= 80%` single-dominant-hub exemption + `max_3hop_seats_per_pool_pair`) and Pass-2 lossless
///    tiered backfill;
/// 3. Fill remaining seats up to `max_cycles` strictly by merged pure-spread order (automatically
///    releasing unused slots when a hop bucket has fewer eligible candidates);
/// 4. Final order preserves valid incumbent first, then original candidate spread order.
fn select_short_protected_positions<'a>(
    distinct: &[(i32, &'a R3aSeatCandidateInput, Option<(Address, Address)>)],
    cfg: &R3aSeatSelectionConfig,
    two_hop_floor: usize,
    three_hop_floor: usize,
    max_3hop_seats_per_pool_pair: Option<usize>,
    max_2hop_seats_per_pool: Option<usize>,
) -> Vec<usize> {
    let _ = cfg.has_capacity;
    let max_cycles = cfg.max_cycles;
    if max_cycles == 0 || distinct.is_empty() {
        return Vec::new();
    }

    let incumbent_keys: HashSet<&str> = cfg
        .incumbent_route_keys
        .iter()
        .map(|s| s.as_str())
        .collect();

    let mut pinned_incumbents: Vec<usize> = Vec::new();
    let mut is_pinned = vec![false; distinct.len()];
    if !incumbent_keys.is_empty() {
        for (pos, (_, c, _)) in distinct.iter().enumerate() {
            if pinned_incumbents.len() >= max_cycles {
                break;
            }
            let rkey = canonical_cycle_route_key(&c.edge_ids);
            if incumbent_keys.contains(rkey.as_str()) {
                pinned_incumbents.push(pos);
                is_pinned[pos] = true;
            }
        }
    }

    let order_with_pinned_first = |picked: &[bool]| -> Vec<usize> {
        let mut out = Vec::with_capacity(max_cycles.min(distinct.len()));
        for &pos in &pinned_incumbents {
            if out.len() >= max_cycles {
                break;
            }
            out.push(pos);
        }
        for (pos, &sel) in picked.iter().enumerate() {
            if out.len() >= max_cycles {
                break;
            }
            if sel && !is_pinned[pos] {
                out.push(pos);
            }
        }
        out
    };

    if distinct.len() <= max_cycles {
        if pinned_incumbents.is_empty() {
            return (0..distinct.len()).collect();
        }
        let all = vec![true; distinct.len()];
        return order_with_pinned_first(&all);
    }

    if max_cycles == 1 {
        if !pinned_incumbents.is_empty() {
            return vec![pinned_incumbents[0]];
        }
        let first_short = distinct
            .iter()
            .position(|(_, c, _)| c.edge_ids.len() <= 3)
            .unwrap_or(0);
        return vec![first_short];
    }

    let cand_pairs: Vec<Vec<(&'a str, &'a str)>> = if max_3hop_seats_per_pool_pair.is_some() {
        distinct
            .iter()
            .map(|&(_, c, _)| extract_three_plus_hop_pool_pairs(c))
            .collect()
    } else {
        Vec::new()
    };
    let cand_two_hop_pools: Vec<Vec<TwoHopPoolPairKey<'a>>> = if max_2hop_seats_per_pool.is_some() {
        distinct
            .iter()
            .map(|&(_, c, pair_opt)| {
                extract_two_hop_pools(c)
                    .into_iter()
                    .map(|pool| (pool, pair_opt))
                    .collect()
            })
            .collect()
    } else {
        Vec::new()
    };

    // Pure-topology single-dominant-hub detection for 2-hop cycles: if a bare `pool_key` appears
    // in `>= DOMINANT_2HOP_HUB_EXEMPT_PCT` (80%) of all eligible 2-hop candidates (`count >= 2`)
    // across all token pairs, exempt that hub from the 2-hop per-`(pool, token_pair)` cap so
    // single-active-maker multi-pair frames (e.g. Bombora `26708652 seq=59/61/72`) never starve
    // their own unwind pools.
    let mut dominant_two_hop_hubs: FxHashSet<&'a str> = FxHashSet::default();
    if max_2hop_seats_per_pool.is_some() {
        let mut two_hop_total = 0usize;
        let mut two_hop_pool_freq: FxHashMap<&'a str, usize> = FxHashMap::default();
        for (pos, &(_, c, _)) in distinct.iter().enumerate() {
            if c.edge_ids.len() <= 2 {
                two_hop_total += 1;
                for &(pool, _) in &cand_two_hop_pools[pos] {
                    *two_hop_pool_freq.entry(pool).or_insert(0) += 1;
                }
            }
        }
        if two_hop_total >= 2 {
            let rhs = (two_hop_total as u128) * (DOMINANT_2HOP_HUB_EXEMPT_PCT as u128);
            for (pool, freq) in two_hop_pool_freq {
                if (freq as u128) * 100 >= rhs {
                    dominant_two_hop_hubs.insert(pool);
                }
            }
        }
    }

    let mut pair_counts: FxHashMap<(&'a str, &'a str), usize> = FxHashMap::default();
    let mut two_hop_pool_counts: FxHashMap<TwoHopPoolPairKey<'a>, usize> = FxHashMap::default();

    let can_admit_3hop = |pos: usize,
                          counts: &FxHashMap<(&'a str, &'a str), usize>,
                          cap_opt: Option<usize>|
     -> bool {
        let Some(cap) = cap_opt else {
            return true;
        };
        if cand_pairs.is_empty() {
            return true;
        }
        cand_pairs[pos]
            .iter()
            .all(|pair| counts.get(pair).copied().unwrap_or(0) < cap)
    };
    let can_admit_2hop = |pos: usize,
                          counts: &FxHashMap<TwoHopPoolPairKey<'a>, usize>,
                          cap_opt: Option<usize>,
                          allow_novel_bonus: bool|
     -> bool {
        let Some(cap) = cap_opt else {
            return true;
        };
        if cand_two_hop_pools.is_empty() {
            return true;
        }
        let pools = &cand_two_hop_pools[pos];
        if pools.is_empty() {
            return true;
        }
        let mut introduces_unseen_pool = false;
        let mut max_non_dom_count = 0usize;
        let mut has_non_dom = false;
        for &pool_pair_key in pools {
            if dominant_two_hop_hubs.contains(pool_pair_key.0) {
                continue;
            }
            has_non_dom = true;
            let c = counts.get(&pool_pair_key).copied().unwrap_or(0);
            if c == 0 {
                introduces_unseen_pool = true;
            }
            if c > max_non_dom_count {
                max_non_dom_count = c;
            }
        }
        if !has_non_dom {
            return true;
        }
        let eff_cap = if allow_novel_bonus && introduces_unseen_pool {
            novel_unwind_2hop_cap(cap)
        } else {
            cap
        };
        max_non_dom_count < eff_cap
    };
    let record_admitted = |pos: usize,
                           p3_counts: &mut FxHashMap<(&'a str, &'a str), usize>,
                           p2_counts: &mut FxHashMap<TwoHopPoolPairKey<'a>, usize>| {
        if !cand_pairs.is_empty() {
            for &pair in &cand_pairs[pos] {
                *p3_counts.entry(pair).or_insert(0) += 1;
            }
        }
        if !cand_two_hop_pools.is_empty() {
            for &pool_pair_key in &cand_two_hop_pools[pos] {
                *p2_counts.entry(pool_pair_key).or_insert(0) += 1;
            }
        }
    };

    let short_cycles: Vec<usize> = distinct
        .iter()
        .enumerate()
        .filter_map(|(pos, (_, c, _))| (c.edge_ids.len() <= 3).then_some(pos))
        .collect();

    if short_cycles.is_empty() {
        let mut picked = vec![false; distinct.len()];
        let mut picked_count = 0usize;
        for &pos in &pinned_incumbents {
            if !picked[pos] {
                picked[pos] = true;
                picked_count += 1;
                record_admitted(pos, &mut pair_counts, &mut two_hop_pool_counts);
            }
        }
        // Pass 1 (Diverse Admission): cap crowded `>= 3`-hop 2-pool sub-pairs.
        for pos in 0..distinct.len() {
            if picked_count >= max_cycles {
                break;
            }
            if !picked[pos] && can_admit_3hop(pos, &pair_counts, max_3hop_seats_per_pool_pair) {
                picked[pos] = true;
                picked_count += 1;
                record_admitted(pos, &mut pair_counts, &mut two_hop_pool_counts);
            }
        }
        // Pass 2 (Lossless Backfill): fill remaining seats in exact pure-spread order.
        for pos in 0..distinct.len() {
            if picked_count >= max_cycles {
                break;
            }
            if !picked[pos] {
                picked[pos] = true;
                picked_count += 1;
            }
        }
        return order_with_pinned_first(&picked);
    }

    let mut picked = vec![false; distinct.len()];
    let mut picked_count = 0usize;
    for &pos in &pinned_incumbents {
        if !picked[pos] {
            picked[pos] = true;
            picked_count += 1;
            record_admitted(pos, &mut pair_counts, &mut two_hop_pool_counts);
        }
    }

    if max_cycles >= 16 {
        // Large R3a budget (e.g. production 28 seats): pure-spread short-hop floors +
        // two-pass pure-topology 2-hop per-pool cap & `>= 3`-hop pool-pair cap + lossless
        // tiered backfill (ZERO capacity/depth reservations!).
        let two_hop: Vec<usize> = short_cycles
            .iter()
            .copied()
            .filter(|&pos| distinct[pos].1.edge_ids.len() <= 2)
            .collect();
        let three_hop: Vec<usize> = short_cycles
            .iter()
            .copied()
            .filter(|&pos| distinct[pos].1.edge_ids.len() == 3)
            .collect();
        let two_hop_quota = two_hop.len().min(two_hop_floor);
        let three_hop_quota = three_hop.len().min(three_hop_floor);

        // Pass 1a: diverse 2-hop floor (caps crowded non-dominant 2-hop pools).
        let mut two_picked = two_hop.iter().filter(|&&pos| picked[pos]).count();
        for &pos in &two_hop {
            if two_picked >= two_hop_quota || picked_count >= max_cycles {
                break;
            }
            if !picked[pos]
                && can_admit_2hop(pos, &two_hop_pool_counts, max_2hop_seats_per_pool, true)
            {
                picked[pos] = true;
                picked_count += 1;
                two_picked += 1;
                record_admitted(pos, &mut pair_counts, &mut two_hop_pool_counts);
            }
        }

        // Pass 1b: diverse 3-hop floor.
        let mut three_picked = three_hop.iter().filter(|&&pos| picked[pos]).count();
        for &pos in &three_hop {
            if three_picked >= three_hop_quota || picked_count >= max_cycles {
                break;
            }
            if !picked[pos] && can_admit_3hop(pos, &pair_counts, max_3hop_seats_per_pool_pair) {
                picked[pos] = true;
                picked_count += 1;
                three_picked += 1;
                record_admitted(pos, &mut pair_counts, &mut two_hop_pool_counts);
            }
        }

        // Pass 1c: diverse merged fill in exact pure-spread order.
        for pos in 0..distinct.len() {
            if picked_count >= max_cycles {
                break;
            }
            if !picked[pos]
                && can_admit_2hop(pos, &two_hop_pool_counts, max_2hop_seats_per_pool, true)
                && can_admit_3hop(pos, &pair_counts, max_3hop_seats_per_pool_pair)
            {
                picked[pos] = true;
                picked_count += 1;
                let hops = distinct[pos].1.edge_ids.len();
                if hops <= 2 {
                    two_picked += 1;
                } else if hops == 3 {
                    three_picked += 1;
                }
                record_admitted(pos, &mut pair_counts, &mut two_hop_pool_counts);
            }
        }

        // Pass 2a (Tiered Relaxed-2-Hop Backfill): if Pass 1 admitted `< max_cycles`, first
        // backfill deferred 2-hop candidates with relaxed symmetric cap `2 * max_2hop_seats_per_pool`
        // (preserving `max_3hop_seats_per_pool_pair` so crowded 3-hop sub-pairs do not flood back
        // ahead of diverse 2-hop routes).
        if picked_count < max_cycles {
            if let Some(cap2) = max_2hop_seats_per_pool {
                let relaxed_cap2 = Some(cap2.saturating_mul(2));
                for &pos in &two_hop {
                    if two_picked >= two_hop_quota || picked_count >= max_cycles {
                        break;
                    }
                    if !picked[pos]
                        && can_admit_2hop(pos, &two_hop_pool_counts, relaxed_cap2, false)
                    {
                        picked[pos] = true;
                        picked_count += 1;
                        two_picked += 1;
                        record_admitted(pos, &mut pair_counts, &mut two_hop_pool_counts);
                    }
                }
                for pos in 0..distinct.len() {
                    if picked_count >= max_cycles {
                        break;
                    }
                    if !picked[pos]
                        && can_admit_2hop(pos, &two_hop_pool_counts, relaxed_cap2, false)
                        && can_admit_3hop(pos, &pair_counts, max_3hop_seats_per_pool_pair)
                    {
                        picked[pos] = true;
                        picked_count += 1;
                        let hops = distinct[pos].1.edge_ids.len();
                        if hops <= 2 {
                            two_picked += 1;
                        } else if hops == 3 {
                            three_picked += 1;
                        }
                        record_admitted(pos, &mut pair_counts, &mut two_hop_pool_counts);
                    }
                }
            }
        }

        // Pass 2b (Uncapped Lossless Backfill): if seats STILL remain `< max_cycles`, backfill
        // deferred 2-hop floor, then 3-hop floor, then remaining candidates in exact pure-spread
        // order so zero seats are ever wasted.
        if picked_count < max_cycles {
            for &pos in &two_hop {
                if two_picked >= two_hop_quota || picked_count >= max_cycles {
                    break;
                }
                if !picked[pos] {
                    picked[pos] = true;
                    picked_count += 1;
                    two_picked += 1;
                }
            }
            for &pos in &three_hop {
                if three_picked >= three_hop_quota || picked_count >= max_cycles {
                    break;
                }
                if !picked[pos] {
                    picked[pos] = true;
                    picked_count += 1;
                    three_picked += 1;
                }
            }
            for pos in 0..distinct.len() {
                if picked_count >= max_cycles {
                    break;
                }
                if !picked[pos] {
                    picked[pos] = true;
                    picked_count += 1;
                }
            }
        }
        return order_with_pinned_first(&picked);
    }

    // Compact R3a budget (`2 <= max_cycles < 16`): pure-spread short-hop protection +
    // two-pass 2-hop per-pool & `>= 3`-hop pool-pair diversity caps + lossless tiered backfill
    // (ZERO capacity/depth). Valid incumbent counts toward its hop floor if 2-hop or 3-hop.
    let base_short_quota = if max_cycles == 3 {
        2
    } else {
        (max_cycles / 2).clamp(1, 4)
    };
    let short_quota = short_cycles.len().min(base_short_quota);
    let mut short_picked = short_cycles.iter().filter(|&&pos| picked[pos]).count();
    let two_already_picked = short_cycles
        .iter()
        .any(|&pos| picked[pos] && distinct[pos].1.edge_ids.len() <= 2);
    let three_already_picked = short_cycles
        .iter()
        .any(|&pos| picked[pos] && distinct[pos].1.edge_ids.len() == 3);

    if short_quota >= 2 {
        if !two_already_picked {
            if let Some(&best_2hop) = short_cycles.iter().find(|&&pos| {
                distinct[pos].1.edge_ids.len() <= 2
                    && !picked[pos]
                    && can_admit_2hop(pos, &two_hop_pool_counts, max_2hop_seats_per_pool, true)
            }) {
                if short_picked < short_quota && picked_count < max_cycles {
                    picked[best_2hop] = true;
                    picked_count += 1;
                    short_picked += 1;
                    record_admitted(best_2hop, &mut pair_counts, &mut two_hop_pool_counts);
                }
            }
        }
        if !three_already_picked {
            if let Some(&best_3hop) = short_cycles.iter().find(|&&pos| {
                distinct[pos].1.edge_ids.len() == 3
                    && !picked[pos]
                    && can_admit_3hop(pos, &pair_counts, max_3hop_seats_per_pool_pair)
            }) {
                if short_picked < short_quota && picked_count < max_cycles {
                    picked[best_3hop] = true;
                    picked_count += 1;
                    short_picked += 1;
                    record_admitted(best_3hop, &mut pair_counts, &mut two_hop_pool_counts);
                }
            }
        }
    }
    for &pos in &short_cycles {
        if short_picked >= short_quota || picked_count >= max_cycles {
            break;
        }
        if !picked[pos]
            && can_admit_2hop(pos, &two_hop_pool_counts, max_2hop_seats_per_pool, true)
            && can_admit_3hop(pos, &pair_counts, max_3hop_seats_per_pool_pair)
        {
            picked[pos] = true;
            picked_count += 1;
            short_picked += 1;
            record_admitted(pos, &mut pair_counts, &mut two_hop_pool_counts);
        }
    }
    for pos in 0..distinct.len() {
        if picked_count >= max_cycles {
            break;
        }
        if !picked[pos]
            && can_admit_2hop(pos, &two_hop_pool_counts, max_2hop_seats_per_pool, true)
            && can_admit_3hop(pos, &pair_counts, max_3hop_seats_per_pool_pair)
        {
            picked[pos] = true;
            picked_count += 1;
            if distinct[pos].1.edge_ids.len() <= 3 {
                short_picked += 1;
            }
            record_admitted(pos, &mut pair_counts, &mut two_hop_pool_counts);
        }
    }
    if picked_count < max_cycles {
        if let Some(cap2) = max_2hop_seats_per_pool {
            let relaxed_cap2 = Some(cap2.saturating_mul(2));
            for &pos in &short_cycles {
                if short_picked >= short_quota || picked_count >= max_cycles {
                    break;
                }
                if !picked[pos]
                    && can_admit_2hop(pos, &two_hop_pool_counts, relaxed_cap2, false)
                    && can_admit_3hop(pos, &pair_counts, max_3hop_seats_per_pool_pair)
                {
                    picked[pos] = true;
                    picked_count += 1;
                    short_picked += 1;
                    record_admitted(pos, &mut pair_counts, &mut two_hop_pool_counts);
                }
            }
            for pos in 0..distinct.len() {
                if picked_count >= max_cycles {
                    break;
                }
                if !picked[pos]
                    && can_admit_2hop(pos, &two_hop_pool_counts, relaxed_cap2, false)
                    && can_admit_3hop(pos, &pair_counts, max_3hop_seats_per_pool_pair)
                {
                    picked[pos] = true;
                    picked_count += 1;
                    if distinct[pos].1.edge_ids.len() <= 3 {
                        short_picked += 1;
                    }
                    record_admitted(pos, &mut pair_counts, &mut two_hop_pool_counts);
                }
            }
        }
    }
    if picked_count < max_cycles {
        for &pos in &short_cycles {
            if short_picked >= short_quota || picked_count >= max_cycles {
                break;
            }
            if !picked[pos] {
                picked[pos] = true;
                picked_count += 1;
                short_picked += 1;
            }
        }
        for pos in 0..distinct.len() {
            if picked_count >= max_cycles {
                break;
            }
            if !picked[pos] {
                picked[pos] = true;
                picked_count += 1;
            }
        }
    }
    order_with_pinned_first(&picked)
}

/// Measure wall-clock elapsed time when building a `FrozenClosureTable`.
#[allow(dead_code)]
pub(crate) fn build_frozen_closure_timed(
    session: &JointSessionState,
    hub_tokens: &[u32],
    allow_protocol_repeats: bool,
    max_base_hops: u8,
) -> std::result::Result<(FrozenClosureTable, FrozenClosureStats), String> {
    let started = Instant::now();
    let table =
        FrozenClosureTable::build(session, hub_tokens, allow_protocol_repeats, max_base_hops)?;
    let build_ms = started.elapsed().as_secs_f64() * 1000.0;
    let stats = table.stats(build_ms);
    Ok((table, stats))
}

pub(crate) fn build_frozen_closure_timed_with_self_heal(
    session: &JointSessionState,
    hub_tokens: &[u32],
    allow_protocol_repeats: bool,
    max_base_hops: u8,
    disabled_slots: &FxHashSet<u32>,
    patched_quotes: &FxHashMap<u32, (BigUint, BigUint)>,
) -> std::result::Result<(FrozenClosureTable, FrozenClosureStats), String> {
    let started = Instant::now();
    let table = FrozenClosureTable::build_with_self_heal_hot(
        session,
        hub_tokens,
        allow_protocol_repeats,
        max_base_hops,
        disabled_slots,
        patched_quotes,
        true,
    )?;
    let build_ms = started.elapsed().as_secs_f64() * 1000.0;
    let stats = table.stats(build_ms);
    Ok((table, stats))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use crate::joint_dfs::{CompactJointOverlaySlices, CompactJointSlices, JointSessionState};

    fn pack_u32_words(vals: &[(u32, u32, Option<(u32, u32)>)]) -> (Vec<u32>, Vec<u32>) {
        let mut words = Vec::new();
        let mut offsets = Vec::with_capacity(vals.len() * 4 + 1);
        for &(rn, rd, v) in vals {
            offsets.push(words.len() as u32);
            words.push(rn);
            offsets.push(words.len() as u32);
            words.push(rd);
            offsets.push(words.len() as u32);
            if let Some((vn, vd)) = v {
                words.push(vn);
                offsets.push(words.len() as u32);
                words.push(vd);
            } else {
                offsets.push(words.len() as u32);
            }
        }
        offsets.push(words.len() as u32);
        (words, offsets)
    }

    fn init_session(
        edges: &[(u32, u32, u32, u32, u32, Option<(u32, u32)>)],
        token_names: &[&str],
        pools_len: u32,
        is_protocol: Option<&[u8]>,
    ) -> JointSessionState {
        let word_specs: Vec<_> = edges.iter().map(|e| (e.3, e.4, e.5)).collect();
        let (words, offsets) = pack_u32_words(&word_specs);
        let from: Vec<u32> = edges.iter().map(|e| e.0).collect();
        let to: Vec<u32> = edges.iter().map(|e| e.1).collect();
        let pool: Vec<u32> = edges.iter().map(|e| e.2).collect();
        let has_value: Vec<u8> = edges.iter().map(|e| u8::from(e.5.is_some())).collect();
        let val_float: Vec<f64> = edges
            .iter()
            .map(|e| match e.5 {
                Some((n, d)) => n as f64 / d as f64,
                None => 1.0,
            })
            .collect();
        let quote_float: Vec<f64> = edges.iter().map(|e| e.3 as f64 / e.4 as f64).collect();
        let mut session = JointSessionState::new();
        session
            .reset_slots_slices(CompactJointSlices {
                from: &from,
                to: &to,
                pool: &pool,
                has_value: &has_value,
                val_float: &val_float,
                quote_float: &quote_float,
                bigint_words: &words,
                bigint_offsets: &offsets,
                token_names: token_names.iter().map(|s| (*s).to_owned()).collect(),
                pools_len,
                signal_buys: &[],
                signal_sells: &[],
                funding_tokens: &[0],
                funding_empty: false,
                min_spread_bps: 1.0,
                max_hops: 4.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 100.0,
                hop_tokens_per_step: 0.0,
                deadline_at_ms: f64::INFINITY,
                threads: 1,
                memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                extra_resource_offsets: None,
                extra_resource_pools: None,
                is_protocol,
            })
            .unwrap();
        session
    }

    fn run_closure_overlay(
        session: &JointSessionState,
        overlays: &[(u32, bool, u32, u32, u8)],
        funding: &[u32],
        funding_empty: bool,
        min_spread_bps: f64,
        max_hops: f64,
        allow_protocol_repeats: bool,
        required_role_mask: u8,
    ) -> Vec<(Vec<usize>, BigUint, BigUint)> {
        let indices: Vec<u32> = overlays.iter().map(|o| o.0).collect();
        let has_value: Vec<u8> = overlays.iter().map(|o| u8::from(o.1)).collect();
        let val_float: Vec<f64> = overlays
            .iter()
            .map(|o| if o.1 { o.2 as f64 / o.3 as f64 } else { 0.0 })
            .collect();
        let quote_float = val_float.clone();
        let role_mask: Vec<u8> = overlays.iter().map(|o| o.4).collect();
        let word_specs: Vec<_> = overlays
            .iter()
            .map(|o| (o.2, o.3, if o.1 { Some((o.2, o.3)) } else { None }))
            .collect();
        let (words, offsets) = pack_u32_words(&word_specs);
        let mut out = Vec::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &indices,
                    has_value: &has_value,
                    val_float: &val_float,
                    quote_float: &quote_float,
                    bigint_words: &words,
                    bigint_offsets: &offsets,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: funding,
                    funding_empty,
                    min_spread_bps,
                    max_hops,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    max_results: None,
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&role_mask),
                    required_role_mask,
                    cancel_flag: None,
                },
                |path, n, d| {
                    out.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();
        out
    }

    #[test]
    fn p06_per_bucket_pool_diversity_prevents_bottleneck_starvation() {
        // Tokens: 0=WETH, 1=USDC, 2=MID_A, 3=MID_B, ...
        // One dominant bottleneck pool P0 (WETH->MID_0 at 105/100) connects to 30 distinct MID_0->USDC pools,
        // while a completely disjoint backup pool P_ALT (WETH->USDC direct at 100/100) also exists.
        // Without per-bucket pool diversity cap, top-24 would be 100% saturated by P0!
        let token_names = ["WETH", "USDC", "MID0"];
        let mut edges = vec![
            // Bottleneck edge on pool 0: WETH -> MID0
            (0, 2, 0, 105, 100, Some((105, 100))),
        ];
        // 45 edges MID0 -> USDC on distinct pools 1..=45 (lossless index keeps every pool!)
        for p in 1..=45u32 {
            edges.push((2, 1, p, 101, 100, Some((101, 100))));
        }
        // Disjoint direct WETH -> USDC on pool 46 (slightly lower rate 100/100)
        let alt_edge_idx = edges.len() as u32;
        edges.push((0, 1, 46, 100, 100, Some((100, 100))));
        // Standby PropAMM overlay edge USDC -> WETH on pool 0 (collides with bottleneck pool 0!)
        let ov_edge_p0 = edges.len() as u32;
        edges.push((1, 0, 0, 1, 1, None));

        let session = init_session(&edges, &token_names, 48, None);
        session.build_frozen_closure(&[0, 1], true).unwrap();
        let table = session.frozen_closure().unwrap();
        assert_eq!(
            table.total_path_count(),
            47,
            "lossless index must retain 100% of active base edges (zero flat-bucket truncation)"
        );
        let direct_span = table.pair_span(0, 1).expect("direct pair (0, 1) must exist");
        assert!(
            table
                .span_edges(direct_span)
                .iter()
                .any(|e| e.edge_idx == alt_edge_idx),
            "disjoint backup pool must be indexed losslessly on (0, 1)"
        );

        // Even when overlay edge collides with pool 0, disjoint backup pool closes profitably!
        let cycles = run_closure_overlay(
            &session,
            &[(ov_edge_p0, true, 103, 100, 1)],
            &[0],
            false,
            5.0,
            4.0,
            true,
            1,
        );
        assert_eq!(cycles.len(), 1);
        assert_eq!(cycles[0].0, vec![alt_edge_idx as usize, ov_edge_p0 as usize]);
    }

    #[test]
    fn p06_funding_tokens_disabled_edges_and_pure_propamm_3hop_4hop() {
        // Tokens: 0=WETH (funded), 1=USDC, 2=DAI, 3=WBTC
        let tokens = ["WETH", "USDC", "DAI", "WBTC"];
        let edges = vec![
            // Base edge 0: USDC -> WETH (pool 0)
            (1, 0, 0, 100, 100, Some((100, 100))),
            // Standby PropAMM edges:
            // 1: WETH -> USDC (pool 1)
            (0, 1, 1, 1, 1, None),
            // 2: USDC -> DAI (pool 2)
            (1, 2, 2, 1, 1, None),
            // 3: DAI -> USDC (pool 3) -- unfunded cycle [2, 3] if only WETH is funded!
            (2, 1, 3, 1, 1, None),
            // 4: DAI -> WETH (pool 4) -- completes 3-hop pure PropAMM [1, 2, 4]
            (2, 0, 4, 1, 1, None),
            // 5: DAI -> WBTC (pool 5)
            (2, 3, 5, 1, 1, None),
            // 6: WBTC -> WETH (pool 6) -- completes 4-hop pure PropAMM [1, 2, 5, 6]
            (3, 0, 6, 1, 1, None),
        ];
        let session = init_session(&edges, &tokens, 7, None);
        session.build_frozen_closure(&[0, 1, 2, 3], true).unwrap();

        // Mask out base edge 0 (`has_value = false`) so ONLY pure PropAMM cycles can close!
        // Include unfunded profitable 2-cycle USDC<->DAI (edges 2 & 3 at 110/100 each) which MUST be rejected when funding=[0 (WETH)]!
        let cycles = run_closure_overlay(
            &session,
            &[
                (0, false, 0, 1, 0),
                (1, true, 102, 100, 1),
                (2, true, 110, 100, 1),
                (3, true, 110, 100, 1),
                (4, true, 102, 100, 1),
                (5, true, 102, 100, 1),
                (6, true, 102, 100, 1),
            ],
            &[0],
            false,
            5.0,
            4.0,
            true,
            1,
        );

        let paths: Vec<Vec<usize>> = cycles.iter().map(|c| c.0.clone()).collect();
        // Disabled base edge 0 must NOT appear
        assert!(!paths.iter().any(|p| p.contains(&0)));
        // Unfunded USDC<->DAI cycle [2, 3] must NOT appear
        assert!(!paths.iter().any(|p| p == &vec![2, 3] || p == &vec![3, 2]));
        // 3-hop pure PropAMM WETH->USDC->DAI->WETH [1, 2, 4] MUST appear
        assert!(paths.contains(&vec![1, 2, 4]), "missing 3-hop pure PropAMM cycle: {paths:?}");
        // 4-hop pure PropAMM WETH->USDC->DAI->WBTC->WETH [1, 2, 5, 6] MUST appear
        assert!(paths.contains(&vec![1, 2, 5, 6]), "missing 4-hop pure PropAMM cycle: {paths:?}");
    }

    #[test]
    fn mode_b_dual_propamm_bridged_4hop_and_core_pools() {
        // Tokens: 0=WETH, 1=USDC, 2=DAI, 3=USDT
        let tokens = ["WETH", "USDC", "DAI", "USDT"];
        let edges = vec![
            // Base 1-hop bridge 0: USDC -> DAI (pool 10)
            (1, 2, 10, 100, 100, Some((100, 100))),
            // Base 1-hop bridge 1: USDT -> WETH (pool 11)
            (3, 0, 11, 100, 100, Some((100, 100))),
            // Overlay 2: WETH -> USDC (pool 20, role 1)
            (0, 1, 20, 1, 1, None),
            // Overlay 3: DAI -> USDT (pool 21, role 2)
            (2, 3, 21, 1, 1, None),
        ];
        let session = init_session(&edges, &tokens, 22, None);
        session.build_frozen_closure(&[0, 1, 2, 3], true).unwrap();

        let core_pools = session.core_closure_pool_indices(10);
        assert!(core_pools.contains(&10));
        assert!(core_pools.contains(&11));

        // Require BOTH role 1 and role 2 (`required_role_mask = 3`) -> finds bridged 4-hop `[2, 0, 3, 1]`!
        let cycles = run_closure_overlay(
            &session,
            &[(2, true, 102, 100, 1), (3, true, 102, 100, 2)],
            &[0],
            false,
            5.0,
            4.0,
            true,
            3,
        );
        assert_eq!(cycles.len(), 1);
        assert_eq!(cycles[0].0, vec![2, 0, 3, 1]);
    }

    #[test]
    fn deep_suffix_rows_keep_prefix_constraints_and_frame_isolation() {
        // Two prefixes reach the same dense hub H=3 with four hops left.
        // Each prefix forbids a different choice of return token. The first
        // overlay is weaker so caching its pruning decisions loses branches.
        let names: Vec<_> = (0..26).map(|i| format!("T{i}")).collect();
        let tokens: Vec<_> = names.iter().map(String::as_str).collect();
        let mut edges = Vec::new();
        let mut add = |from, to| {
            let idx = edges.len() as u32;
            edges.push((from, to, idx, 100, 100, Some((100, 100))));
            idx as usize
        };
        let ra = add(0, 1);
        let rb = add(0, 2);
        let ah = add(1, 3);
        let bh = add(2, 3);
        let az = add(1, 4);
        let bz = add(2, 4);
        let end = add(4, 0);
        let mut a = Vec::new();
        let mut b = Vec::new();
        for m in 5..26 {
            let hm = add(3, m);
            let ma = add(m, 1);
            let mb = add(m, 2);
            a.push(vec![ra, ah, hm, mb, bz, end]);
            b.push(vec![rb, bh, hm, ma, az, end]);
        }
        let session = init_session(&edges, &tokens, edges.len() as u32, None);
        session.build_frozen_closure_with_hops(&[0, 3], true, 6).unwrap();
        for (rate_a, rate_b) in [(99, 102), (101, 102), (102, 99)] {
            let paths = run_closure_overlay(&session, &[
                (ra as u32, true, rate_a, 100, 1),
                (rb as u32, true, rate_b, 100, 1),
            ], &[0], false, 1.0, 6.0, false, 1);
            let mut got: Vec<_> = paths.into_iter().map(|p| p.0)
                .filter(|path| path.len() == 6).collect();
            let mut expected = Vec::new();
            if rate_a > 100 { expected.extend(a.clone()); }
            if rate_b > 100 { expected.extend(b.clone()); }
            got.sort();
            expected.sort();
            assert_eq!(got, expected);
        }
    }

    #[test]
    fn c3_5hop_frozen_closure_finds_6hop_cycle_and_respects_prefix_drawdown() {
        // Tokens: 0=WETH, 1=T1, 2=T2, 3=T3, 4=T4, 5=MID
        let tokens = ["WETH", "T1", "T2", "T3", "T4", "MID"];
        let edges = vec![
            // 0: fast WETH -> MID (1:1, pool 0)
            (0, 5, 0, 100, 100, Some((100, 100))),
            // 1..=5: 5-hop base chain WETH -> T1 -> T2 -> T3 -> T4 -> MID
            (0, 1, 1, 9_940, 10_000, Some((9_940, 10_000))), // -60 bps
            (1, 2, 2, 10_010, 10_000, Some((10_010, 10_000))),
            (2, 3, 3, 10_010, 10_000, Some((10_010, 10_000))),
            (3, 4, 4, 9_940, 10_000, Some((9_940, 10_000))), // -60 bps
            (4, 5, 5, 10_070, 10_000, Some((10_070, 10_000))),
            // 6: hit MID -> WETH (base 1:1, overlay +70 bps -> 10_070/10_000, pool 6)
            (5, 0, 6, 10_000, 10_000, Some((10_000, 10_000))),
        ];
        let session = init_session(&edges, &tokens, 7, None);
        // Build closure with ONLY endpoints [0 (WETH), 5 (MID)] in H -- intermediate T1..T4 are non-hub tokens!
        session.build_frozen_closure(&[0, 5], true).unwrap();
        let table = session.frozen_closure().unwrap();
        assert_eq!(
            table.total_path_count(),
            7,
            "lossless index must include all 7 base edges including non-hub intermediates T1..T4"
        );

        // With prefix_pruning_enabled = false and max_hops = 6, BOTH 2-hop [0, 6] and 6-hop [1, 2, 3, 4, 5, 6] close!
        let all_cycles = run_closure_overlay(
            &session,
            &[(6, true, 10_070, 10_000, 1)],
            &[0],
            false,
            1.0,
            6.0,
            true,
            1,
        );
        let paths: Vec<Vec<usize>> = all_cycles.iter().map(|c| c.0.clone()).collect();
        assert!(paths.contains(&vec![0, 6]));
        assert!(paths.contains(&vec![1, 2, 3, 4, 5, 6]));

        // With prefix_pruning_enabled = true on overlay edge 2 (T1 -> T2 at +25 bps),
        // the unique positive victim seed is (e2, e3) at +35.0 bps; expanding either left (e1=-80 bps)
        // or right (e4=-80 bps) dips to -45.3 bps before e5 (+170 bps) lifts the full 6-hop cycle to +43.0 bps.
        // Thus strict 30 bps drawdown prunes the -45.3 bps dip while 100 bps drawdown admits it!
        let drawdown_edges = vec![
            (0, 5, 0, 100, 100, Some((100, 100))),
            (0, 1, 1, 9_920, 10_000, Some((9_920, 10_000))), // -80 bps
            (1, 2, 2, 10_025, 10_000, Some((10_025, 10_000))), // +25 bps
            (2, 3, 3, 10_010, 10_000, Some((10_010, 10_000))), // +10 bps
            (3, 4, 4, 9_920, 10_000, Some((9_920, 10_000))), // -80 bps
            (4, 5, 5, 10_170, 10_000, Some((10_170, 10_000))), // +170 bps
            (5, 0, 6, 10_000, 10_000, Some((10_000, 10_000))), // 0 bps
        ];
        let session_all_hubs = init_session(&drawdown_edges, &tokens, 7, None);
        session_all_hubs
            .build_frozen_closure(&[0, 1, 2, 3, 4, 5], true)
            .unwrap();
        let (words, offsets) = pack_u32_words(&[(10_025, 10_000, Some((10_025, 10_000)))]);
        let run_with_drawdown = |drawdown_bps: f64| -> Vec<Vec<usize>> {
            let mut out = Vec::new();
            session_all_hubs
                .enumerate_with_frozen_closure_slices(
                    CompactJointOverlaySlices {
                        indices: &[2],
                        has_value: &[1],
                        val_float: &[1.0025],
                        quote_float: &[1.0025],
                        bigint_words: &words,
                        bigint_offsets: &offsets,
                        signal_buys: &[],
                        signal_sells: &[],
                        funding_tokens: &[0],
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 6.0,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: true,
                        max_prefix_drawdown_bps: drawdown_bps,
                        hop_tokens_per_step: 0.0,
                        deadline_at_ms: f64::INFINITY,
                        threads: 1,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        max_results: None,
                        require_overlay_edge: true,
                        overlay_role_mask: Some(&[1]),
                        required_role_mask: 1, cancel_flag: None,
                    },
                    |p, _, _| {
                        out.push(p.to_vec());
                        Ok(())
                    },
                )
                .unwrap();
            out
        };
        assert!(
            !run_with_drawdown(30.0).contains(&vec![1, 2, 3, 4, 5, 6]),
            "30 bps drawdown must prune 6-hop branch dipping past -30 bps"
        );
        assert!(
            run_with_drawdown(100.0).contains(&vec![1, 2, 3, 4, 5, 6]),
            "100 bps drawdown must admit 6-hop branch staying within -100 bps"
        );
    }

    #[test]
    fn p02_3hop_closure_preserves_4hop_erc4626_protocol_reentry_for_m1_dst_and_m2_src() {
        // Tokens: 0=WETH, 1=USDC, 2=sUSDC
        // 0: WETH -> USDC (swap, pool 0)
        // 1: USDC -> sUSDC (swap, pool 1)
        // 2: sUSDC -> USDC (protocol redeem, pool 2, is_protocol = true)
        // 3: USDC -> WETH (swap, pool 3)
        let tokens = ["WETH", "USDC", "sUSDC"];
        let edges = vec![
            (0, 1, 0, 10_000, 10_000, Some((10_000, 10_000))),
            (1, 2, 1, 10_000, 10_000, Some((10_000, 10_000))),
            (2, 1, 2, 10_000, 10_000, Some((10_000, 10_000))),
            (1, 0, 3, 10_000, 10_000, Some((10_000, 10_000))),
        ];
        let session = init_session(&edges, &tokens, 4, Some(&[0, 0, 1, 0]));
        session.build_frozen_closure(&[0, 1, 2], true).unwrap();

        // Case A (`m1 == dst`): overlay on edge 1 (USDC -> sUSDC, +500 bps), 3-hop base path [2, 3, 0] (`sUSDC -> USDC -> WETH -> USDC`).
        let cycles_a = run_closure_overlay(
            &session,
            &[(1, true, 10_500, 10_000, 1)],
            &[0],
            false,
            10.0,
            6.0,
            true,
            1,
        );
        assert!(
            cycles_a.iter().any(|c| c.0 == vec![0, 1, 2, 3]),
            "3-hop closure must preserve 4-hop ERC-4626 cycle when overlay is on USDC->sUSDC (m1 == dst)"
        );

        // Case B (`m2 == src`): overlay on protocol edge 2 (sUSDC -> USDC, +500 bps), 3-hop base path [3, 0, 1] (`USDC -> WETH -> USDC -> sUSDC`).
        let cycles_b = run_closure_overlay(
            &session,
            &[(2, true, 10_500, 10_000, 1)],
            &[0],
            false,
            10.0,
            6.0,
            true,
            1,
        );
        assert!(
            cycles_b.iter().any(|c| c.0 == vec![0, 1, 2, 3]),
            "3-hop closure must preserve 4-hop ERC-4626 cycle when overlay is on protocol sUSDC->USDC (m2 == src)"
        );
    }

    #[test]
    fn dense_48_hub_closure_build_is_fast_and_preserves_best_3hop_path() {
        // Synthetic mainnet-like topology: 48 hubs + 400 non-hub tokens, ~6,000 edges
        // (dense hub-to-hub parallel pools + star fan-out from WETH/USDC/USDT).
        let num_tokens = 448usize;
        let token_strings: Vec<String> = (0..num_tokens).map(|i| format!("T{i}")).collect();
        let token_refs: Vec<&str> = token_strings.iter().map(|s| s.as_str()).collect();
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut pool_id = 0u32;

        // Dense parallel pools among first 24 hubs (saturating >= 96 2-hop paths per pair).
        for a in 0..24u32 {
            for b in (a + 1)..24u32 {
                for p in 0..3u32 {
                    let rate = 9_900 - p * 10;
                    edges.push((a, b, pool_id, rate, 10_000, Some((10_000, 10_000))));
                    edges.push((b, a, pool_id, rate, 10_000, Some((10_000, 10_000))));
                    pool_id += 1;
                }
            }
        }
        // Connect hubs 24..48 to hubs 0..6.
        for h in 24..48u32 {
            for core in 0..6u32 {
                edges.push((h, core, pool_id, 9_850, 10_000, Some((10_000, 10_000))));
                edges.push((core, h, pool_id, 9_850, 10_000, Some((10_000, 10_000))));
                pool_id += 1;
            }
        }
        // Fan out 400 non-hub tokens from WETH (0) and USDC (1) with low rates.
        for m in 48..(num_tokens as u32) {
            edges.push((0, m, pool_id, 8_000, 10_000, Some((100, 10_000))));
            edges.push((m, 0, pool_id, 8_000, 10_000, Some((100, 10_000))));
            pool_id += 1;
            edges.push((m, 1, pool_id, 8_000, 10_000, Some((100, 10_000))));
            edges.push((1, m, pool_id, 8_000, 10_000, Some((100, 10_000))));
            pool_id += 1;
        }
        // Plant one superior 3-hop path `0 -> 50 -> 51 -> 1` with high capacity and 1.05x product!
        let winning_e1 = edges.len();
        edges.push((0, 50, pool_id, 10_200, 10_000, Some((50_000, 10_000))));
        pool_id += 1;
        let winning_e2 = edges.len();
        edges.push((50, 51, pool_id, 10_200, 10_000, Some((50_000, 10_000))));
        pool_id += 1;
        let winning_e3 = edges.len();
        edges.push((51, 1, pool_id, 10_200, 10_000, Some((50_000, 10_000))));
        pool_id += 1;
        // Closing edge 1 -> 0 so overlay can trigger it.
        let close_edge = edges.len();
        edges.push((1, 0, pool_id, 10_000, 10_000, Some((50_000, 10_000))));
        pool_id += 1;

        let session = init_session(&edges, &token_refs, pool_id, None);
        let hubs: Vec<u32> = (0..48u32).collect();
        let stats = session
            .build_frozen_closure_with_hops(&hubs, true, 3)
            .unwrap();
        let max_allowed_ms = if cfg!(debug_assertions) { 500.0 } else { 15.0 };
        assert!(
            stats.build_ms < max_allowed_ms,
            "48-hub 3-hop closure build took too long: {:.2}ms (limit {:.0}ms)",
            stats.build_ms,
            max_allowed_ms
        );

        let indices = [close_edge as u32];
        let has_value = [1u8];
        let val_float = [1.01f64];
        let quote_float = [1.01f64];
        let role_mask = [1u8];
        let (words, offsets) = pack_u32_words(&[(10_100, 10_000, Some((10_100, 10_000)))]);
        let t_q = Instant::now();
        let mut cycles = Vec::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &indices,
                    has_value: &has_value,
                    val_float: &val_float,
                    quote_float: &quote_float,
                    bigint_words: &words,
                    bigint_offsets: &offsets,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    max_results: Some(112),
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&role_mask),
                    required_role_mask: 1, cancel_flag: None,
                },
                |path, n, d| {
                    cycles.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();
        let query_ms = t_q.elapsed().as_secs_f64() * 1000.0;
        eprintln!(
            "[dense_48_hub] edges={} build_ms={:.3} query_ms(112)={:.3} emitted={}",
            stats.total_paths,
            stats.build_ms,
            query_ms,
            cycles.len()
        );
        assert!(
            cycles
                .iter()
                .any(|c| c.0 == vec![winning_e1, winning_e2, winning_e3, close_edge]),
            "exact cutoff pruning must never drop the superior 3-hop path"
        );
    }

    #[test]
    fn hop_bucketed_collector_preserves_2hop_and_3hop_against_deep_cycles() {
        // Token 0 = WETH (funded), 1 = USDC, 2..30 = intermediate tokens.
        let token_names: Vec<String> = (0..32).map(|i| format!("t{i}")).collect();
        let token_refs: Vec<&str> = token_names.iter().map(|s| s.as_str()).collect();
        let mut edges = Vec::new();
        let mut pool_id = 0u32;

        // Active overlay trigger edge: 0 -> 1 (rate 1.005)
        let ov_edge = edges.len();
        edges.push((0, 1, pool_id, 10_000, 10_000, Some((10_000, 10_000))));
        pool_id += 1;

        // 2-hop return edge: 1 -> 0 (rate 1.002 -> 2-hop total ~1.00701, +70 bps)
        let ret_2hop = edges.len();
        edges.push((1, 0, pool_id, 10_020, 10_000, Some((10_020, 10_000))));
        pool_id += 1;

        // 3-hop return path: 1 -> 2 -> 0 (rate 1.003 * 1.003 -> 3-hop total ~1.01105, +110 bps)
        let e3_a = edges.len();
        edges.push((1, 2, pool_id, 10_030, 10_000, Some((10_030, 10_000))));
        pool_id += 1;
        let e3_b = edges.len();
        edges.push((2, 0, pool_id, 10_030, 10_000, Some((10_030, 10_000))));
        pool_id += 1;

        // Twelve distinct 4-hop paths: 1 -> m1 -> m2 -> 0 with higher raw spread (+250 bps each!)
        for k in 0..12u32 {
            let m1 = 3 + k * 2;
            let m2 = 4 + k * 2;
            edges.push((1, m1, pool_id, 10_080, 10_000, Some((10_080, 10_000))));
            pool_id += 1;
            edges.push((m1, m2, pool_id, 10_080, 10_000, Some((10_080, 10_000))));
            pool_id += 1;
            edges.push((m2, 0, pool_id, 10_080, 10_000, Some((10_080, 10_000))));
            pool_id += 1;
        }

        let session = init_session(&edges, &token_refs, pool_id, None);
        let hubs: Vec<u32> = vec![0, 1, 2];
        session
            .build_frozen_closure_with_hops(&hubs, true, 3)
            .unwrap();

        let overlays = [(ov_edge as u32, true, 10_050u32, 10_000u32, 1u8)];
        let indices: Vec<u32> = vec![overlays[0].0];
        let has_value: Vec<u8> = vec![1];
        let val_float: Vec<f64> = vec![1.005];
        let quote_float: Vec<f64> = vec![1.005];
        let role_mask: Vec<u8> = vec![1];
        let (words, offsets) = pack_u32_words(&[(10_050, 10_000, Some((10_050, 10_000)))]);
        let mut out: Vec<Vec<usize>> = Vec::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &indices,
                    has_value: &has_value,
                    val_float: &val_float,
                    quote_float: &quote_float,
                    bigint_words: &words,
                    bigint_offsets: &offsets,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    max_results: Some(8),
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&role_mask),
                    required_role_mask: 1, cancel_flag: None,
                },
                |path, _, _| {
                    out.push(path.to_vec());
                    Ok(())
                },
            )
            .unwrap();

        assert!(out.len() <= 8, "emitted cycles must obey max_results=8");
        assert!(
            out.iter().any(|p| p == &vec![ov_edge, ret_2hop]),
            "2-hop short cycle must survive despite 12 higher-spread 4-hop cycles"
        );
        assert!(
            out.iter().any(|p| p == &vec![ov_edge, e3_a, e3_b]),
            "3-hop short cycle must survive despite 12 higher-spread 4-hop cycles"
        );
    }

    #[test]
    fn a11_closure_modes_abc_parity_and_hit_query_latency() {
        // Build a rich 6-hub graph with planted cycles spanning Mode A (1 overlay),
        // Mode B1 (2 disjoint overlays + 2 base paths), Mode B2a/B2b (2 adjacent overlays + 1 base path),
        // Mode B3 (2 pure overlays), Mode C1/C2/C3 (3 overlays + 0..3 base paths)!
        // Tokens: 0=WETH(funded), 1..=5=hubs.
        let tokens = ["T0", "T1", "T2", "T3", "T4", "T5"];
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut p = 0u32;
        let mut add = |u: u32, v: u32, num: u32| -> usize {
            let idx = edges.len();
            edges.push((u, v, p, num, 10_000, Some((num, 10_000))));
            p += 1;
            idx
        };

        // Base ring + chords (all slightly below 1.000 in base graph so overlays trigger them)
        let e_01_ov = add(0, 1, 9_900); // overlay 1
        let e_12_base = add(1, 2, 9_980);
        let e_23_ov = add(2, 3, 9_900); // overlay 2
        let e_30_base = add(3, 0, 9_980);
        let e_10_ov = add(1, 0, 9_900); // overlay 3 (Mode B1 pure 2-overlay [e_01_ov, e_10_ov])
        let e_12_ov = add(1, 2, 9_900); // overlay 4 (Mode B2/C1/C2/C3)
        let e_20_base = add(2, 0, 9_980);
        let e_20_ov = add(2, 0, 9_900); // overlay 5 (Mode C1 pure 3-overlay [e_01_ov, e_12_ov, e_20_ov])
        let e_30_ov = add(3, 0, 9_900); // overlay 6 (Mode C2 pure 4-overlay [e_01_ov, e_12_ov, e_23_ov, e_30_ov])

        let session = init_session(&edges, &tokens, p, None);
        session
            .build_frozen_closure_with_hops(&[0, 1, 2, 3, 4, 5], true, 3)
            .unwrap();

        let overlays = [
            (e_01_ov as u32, true, 10_300u32, 10_000u32, 1u8),
            (e_23_ov as u32, true, 10_300u32, 10_000u32, 1u8),
            (e_10_ov as u32, true, 10_250u32, 10_000u32, 1u8),
            (e_12_ov as u32, true, 10_280u32, 10_000u32, 1u8),
            (e_20_ov as u32, true, 10_260u32, 10_000u32, 1u8),
            (e_30_ov as u32, true, 10_310u32, 10_000u32, 1u8),
        ];

        let closure_cycles = run_closure_overlay(&session, &overlays, &[0], false, 10.0, 6.0, true, 1);
        let paths: HashSet<Vec<usize>> = closure_cycles.iter().map(|c| c.0.clone()).collect();

        // Mode A (1 overlay + 2-hop base): [e_01_ov, e_12_base, e_20_base]
        assert!(paths.contains(&vec![e_01_ov, e_12_base, e_20_base]), "missing Mode A cycle");
        // Mode B1 (2 pure overlays): [e_01_ov, e_10_ov]
        assert!(paths.contains(&vec![e_01_ov, e_10_ov]), "missing Mode B1 pure-overlay cycle");
        // Mode B2 (2 adjacent overlays + 1 base): [e_01_ov, e_12_ov, e_20_base]
        assert!(
            paths.contains(&vec![e_01_ov, e_12_ov, e_20_base]),
            "missing Mode B2 adjacent 2-overlay cycle"
        );
        // Mode B3 (2 disjoint overlays + 2 base): [e_01_ov, e_12_base, e_23_ov, e_30_base]
        assert!(
            paths.contains(&vec![e_01_ov, e_12_base, e_23_ov, e_30_base]),
            "missing Mode B3 disjoint 2-overlay cycle"
        );
        // Mode C1 (3 pure overlays): [e_01_ov, e_12_ov, e_20_ov]
        assert!(
            paths.contains(&vec![e_01_ov, e_12_ov, e_20_ov]),
            "missing Mode C1 pure 3-overlay cycle"
        );
        // Mode C2 (4 pure overlays): [e_01_ov, e_12_ov, e_23_ov, e_30_ov]
        assert!(
            paths.contains(&vec![e_01_ov, e_12_ov, e_23_ov, e_30_ov]),
            "missing Mode C2 pure 4-overlay cycle"
        );
        // Mode C3 (3 contiguous overlays + 1 base): [e_01_ov, e_12_ov, e_23_ov, e_30_base]
        assert!(
            paths.contains(&vec![e_01_ov, e_12_ov, e_23_ov, e_30_base]),
            "missing Mode C3 3-overlay + base cycle"
        );

        // Verify exact mathematical product & strict > min_spread_bps on every emitted cycle!
        let ov_map: FxHashMap<usize, (u32, u32)> = overlays
            .iter()
            .map(|&(idx, _, n, d, _)| (idx as usize, (n, d)))
            .collect();
        let threshold = BigUint::from(10_010u32);
        for (path, n, d) in &closure_cycles {
            let mut exp_n = BigUint::from(1u32);
            let mut exp_d = BigUint::from(1u32);
            for &eid in path {
                let (en, ed) = ov_map
                    .get(&eid)
                    .copied()
                    .unwrap_or((edges[eid].3, edges[eid].4));
                exp_n *= en;
                exp_d *= ed;
            }
            assert_eq!(n * &exp_d, &exp_n * d, "exact ratio mismatch on path {:?}", path);
            assert!(above_spread(n, d, &threshold));
        }

        // Hit query latency sanity check on a dense 48-hub graph with 20 active overlays.
        let num_tokens = 240usize;
        let t_names: Vec<String> = (0..num_tokens).map(|i| format!("H{i}")).collect();
        let t_refs: Vec<&str> = t_names.iter().map(|s| s.as_str()).collect();
        let mut d_edges = Vec::new();
        let mut dp = 0u32;
        for a in 0..24u32 {
            for b in (a + 1)..24u32 {
                for k in 0..2u32 {
                    d_edges.push((a, b, dp, 9_920 - k * 10, 10_000, Some((9_920, 10_000))));
                    d_edges.push((b, a, dp, 9_920 - k * 10, 10_000, Some((9_920, 10_000))));
                    dp += 1;
                }
            }
        }
        for h in 24..48u32 {
            for core in 0..6u32 {
                d_edges.push((h, core, dp, 9_880, 10_000, Some((9_880, 10_000))));
                d_edges.push((core, h, dp, 9_880, 10_000, Some((9_880, 10_000))));
                dp += 1;
            }
        }
        let dense_session = init_session(&d_edges, &t_refs, dp, None);
        let hubs: Vec<u32> = (0..48u32).collect();
        dense_session
            .build_frozen_closure_with_hops(&hubs, true, 3)
            .unwrap();
        // Mix of overlays spanning distinct hub pairs (0->1, 1->2, ..., 19->20) to exercise Modes A/B/C
        // without triggering a lazy table rebuild (`max_hops = 4` matches `max_base_hops = 3`).
        let dense_overlays: Vec<(u32, bool, u32, u32, u8)> = (0..20u32)
            .map(|i| (i * 2, true, 10_200 + i * 5, 10_000, 1u8))
            .collect();
        // Hit query latency check on production-shaped dense 48-hub graph with 20 active overlays
        // (`max_results = 112`, `threads = 4`, `max_hops = 4`).
        let d_indices: Vec<u32> = dense_overlays.iter().map(|o| o.0).collect();
        let d_has: Vec<u8> = dense_overlays.iter().map(|_| 1u8).collect();
        let d_vf: Vec<f64> = dense_overlays
            .iter()
            .map(|o| o.2 as f64 / o.3 as f64)
            .collect();
        let d_qf = d_vf.clone();
        let d_role: Vec<u8> = dense_overlays.iter().map(|o| o.4).collect();
        let d_specs: Vec<_> = dense_overlays
            .iter()
            .map(|o| (o.2, o.3, Some((o.2, o.3))))
            .collect();
        let (d_words, d_offsets) = pack_u32_words(&d_specs);
        let t0 = Instant::now();
        let mut dense_hits = Vec::new();
        dense_session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &d_indices,
                    has_value: &d_has,
                    val_float: &d_vf,
                    quote_float: &d_qf,
                    bigint_words: &d_words,
                    bigint_offsets: &d_offsets,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0, 1, 2],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 4,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    max_results: Some(112),
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&d_role),
                    required_role_mask: 1, cancel_flag: None,
                },
                |path, n, d| {
                    dense_hits.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();
        let query_ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert!(!dense_hits.is_empty());
        let max_query_ms = if cfg!(debug_assertions) { 100.0 } else { 15.0 };
        assert!(
            query_ms < max_query_ms,
            "closure hit query took {:.2}ms (limit {:.1}ms)",
            query_ms,
            max_query_ms
        );
    }

    #[test]
    fn a12_closure_over_64_hubs_and_intra_block_new_hub_coverage() {
        // 1. 96 hubs (well above legacy 64-hub cap) in flat matrix mode + intra-block new hub #96!
        let num_tokens = 98usize;
        let t_names: Vec<String> = (0..num_tokens).map(|i| format!("H{i}")).collect();
        let t_refs: Vec<&str> = t_names.iter().map(|s| s.as_str()).collect();
        let mut edges = Vec::new();
        let mut p = 0u32;
        for h in 1..97u32 {
            edges.push((0, h, p, 9_950, 10_000, Some((9_950, 10_000))));
            p += 1;
            edges.push((h, 0, p, 9_950, 10_000, Some((9_950, 10_000))));
            p += 1;
        }
        // Connect intra-block brand-new hub 97 via 0 -> 96 -> 97 -> 0.
        let e_96_97 = edges.len();
        edges.push((96, 97, p, 9_980, 10_000, Some((9_980, 10_000))));
        p += 1;
        let e_97_0 = edges.len();
        edges.push((97, 0, p, 9_980, 10_000, Some((9_980, 10_000))));
        p += 1;

        let session = init_session(&edges, &t_refs, p, None);
        let initial_hubs: Vec<u32> = (0..96u32).collect();
        let stats = session
            .build_frozen_closure_with_hops(&initial_hubs, true, 3)
            .unwrap();
        assert_eq!(stats.hub_count, 96, "must NEVER cap at 64 hubs");

        // ARCH-07: Intra-block overlay touching previously unseen long-tail tokens 96 & 97 must
        // STILL emit the exact profitable 3-hop cycle `0 -> 96 -> 97 -> 0` via lossless
        // `OwnedSparse` WITHOUT triggering a wasted full FrozenClosureTable rebuild!
        let cached_before = session.frozen_closure().unwrap();
        let cycles = run_closure_overlay(
            &session,
            &[(e_96_97 as u32, true, 10_500, 10_000, 1)],
            &[0],
            false,
            10.0,
            4.0,
            true,
            1,
        );
        assert!(
            cycles.iter().any(|c| c.0.contains(&e_96_97) && c.0.contains(&e_97_0)),
            "intra-block new hub cycle must be covered losslessly via OwnedSparse without 64-hub truncation"
        );
        let cached_after = session.frozen_closure().unwrap();
        assert!(
            std::sync::Arc::ptr_eq(&cached_before, &cached_after),
            "ARCH-07: long-tail overlay token must NOT trigger wasted FrozenClosureTable rebuild"
        );
        assert_eq!(cached_after.hub_tokens().len(), 96);

        // 2. Verify 520 hubs seamlessly index and query with ZERO hub cap!
        let big_n = 520usize;
        let big_names: Vec<String> = (0..big_n).map(|i| format!("B{i}")).collect();
        let big_refs: Vec<&str> = big_names.iter().map(|s| s.as_str()).collect();
        let mut big_edges = Vec::new();
        let mut bp = 0u32;
        for h in 0..(big_n as u32) {
            let next = (h + 1) % (big_n as u32);
            big_edges.push((h, next, bp, 9_950, 10_000, Some((9_950, 10_000))));
            bp += 1;
            big_edges.push((next, h, bp, 9_950, 10_000, Some((9_950, 10_000))));
            bp += 1;
        }
        let big_session = init_session(&big_edges, &big_refs, bp, None);
        let big_hubs: Vec<u32> = (0..(big_n as u32)).collect();
        let big_stats = big_session
            .build_frozen_closure_with_hops(&big_hubs, true, 2)
            .unwrap();
        assert_eq!(big_stats.hub_count as usize, big_n);
        let last_edge = (big_edges.len() - 1) as u32;
        let big_cycles = run_closure_overlay(
            &big_session,
            &[(last_edge, true, 10_400, 10_000, 1)],
            &[0],
            false,
            10.0,
            4.0,
            true,
            1,
        );
        assert!(
            big_cycles.iter().any(|c| c.0.contains(&(last_edge as usize))),
            "520-hub FxHashMap fallback must find cycle on hub #{}",
            big_n - 1
        );
    }

    #[test]
    fn a13_closure_f64_boundary_and_exact_biguint_tiebreak_parity() {
        // Construct huge 10^40 rational rates differing by ±1 around min_spread_bps = 10.0
        // (ratio 1.001) — completely indistinguishable in IEEE-754 f64 (53-bit mantissa ~1e-16)!
        let huge = BigUint::from(10u32).pow(40);
        let exact_thresh_num = &huge * 10_010u32;
        let exact_thresh_den = &huge * 10_000u32;
        let just_above_num = &exact_thresh_num + 1u32; // strictly > 1.001 by 10^-44!
        let slightly_higher_num = &exact_thresh_num + 2u32; // strictly > just_above by 10^-44!
        let just_below_num = &exact_thresh_num - 1u32; // strictly < 1.001 by 10^-44!

        let push_big = |words: &mut Vec<u32>, offsets: &mut Vec<u32>, v: &BigUint| {
            words.extend_from_slice(&v.to_u32_digits());
            offsets.push(words.len() as u32);
        };

        // Edges:
        //   0: 0 -> 1 (rate 1/1) [overlay trigger]
        //   1: 1 -> 0 (rate just_below / den)     -> MUST BE REJECTED
        //   2: 1 -> 0 (rate exact_thresh / den)   -> MUST BE REJECTED (above_spread is strict `>`)
        //   3: 1 -> 0 (rate just_above / den)     -> MUST BE ADMITTED (#2)
        //   4: 1 -> 0 (rate slightly_higher / den)-> MUST BE ADMITTED (#1, beats #3 in exact tie-break!)
        let from = vec![0u32, 1, 1, 1, 1];
        let to = vec![1u32, 0, 0, 0, 0];
        let pool = vec![0u32, 1, 2, 3, 4];
        let has_value = vec![1u8; 5];
        let val_float = vec![1.0, 1.001, 1.001, 1.001, 1.001];
        let quote_float = vec![1.0, 1.001, 1.001, 1.001, 1.001];
        let mut words = Vec::new();
        let mut offsets = vec![0u32];
        let one = BigUint::from(1u32);
        // Edge 0: 1/1
        push_big(&mut words, &mut offsets, &one);
        push_big(&mut words, &mut offsets, &one);
        push_big(&mut words, &mut offsets, &one);
        push_big(&mut words, &mut offsets, &one);
        for num in [
            &just_below_num,
            &exact_thresh_num,
            &just_above_num,
            &slightly_higher_num,
        ] {
            push_big(&mut words, &mut offsets, num);
            push_big(&mut words, &mut offsets, &exact_thresh_den);
            push_big(&mut words, &mut offsets, &one);
            push_big(&mut words, &mut offsets, &one);
        }

        let mut session = JointSessionState::new();
        session
            .reset_slots_slices(crate::joint_dfs::CompactJointSlices {
                from: &from,
                to: &to,
                pool: &pool,
                has_value: &has_value,
                val_float: &val_float,
                quote_float: &quote_float,
                bigint_words: &words,
                bigint_offsets: &offsets,
                token_names: vec!["WETH".into(), "USDC".into()],
                pools_len: 5,
                signal_buys: &[],
                signal_sells: &[],
                funding_tokens: &[0],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 2.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                prefix_pruning_enabled: false,
                max_prefix_drawdown_bps: 100.0,
                hop_tokens_per_step: 0.0,
                deadline_at_ms: f64::INFINITY,
                threads: 1,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                extra_resource_offsets: None,
                extra_resource_pools: None,
                is_protocol: None,
            })
            .unwrap();
        session
            .build_frozen_closure_with_hops(&[0, 1], true, 2)
            .unwrap();

        // Trigger overlay on edge 0 with exact rate 1/1.
        let mut ov_words = Vec::new();
        let mut ov_offsets = vec![0u32];
        push_big(&mut ov_words, &mut ov_offsets, &one);
        push_big(&mut ov_words, &mut ov_offsets, &one);
        push_big(&mut ov_words, &mut ov_offsets, &one);
        push_big(&mut ov_words, &mut ov_offsets, &one);

        let mut out = Vec::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &[0],
                    has_value: &[1],
                    val_float: &[1.0],
                    quote_float: &[1.0],
                    bigint_words: &ov_words,
                    bigint_offsets: &ov_offsets,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 2.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 4,
                    memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                    max_results: Some(10),
                    require_overlay_edge: true,
                    overlay_role_mask: None,
                    required_role_mask: 0, cancel_flag: None,
                },
                |path, n, d| {
                    out.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();

        // ONLY edges 4 (+2) and 3 (+1) may survive, in exact descending BigUint order!
        assert_eq!(out.len(), 2, "must reject exact == threshold and -1, keep only +2 and +1");
        assert_eq!(out[0].0, vec![0, 4], "higher exact BigUint (+2) must rank first");
        assert_eq!(out[1].0, vec![0, 3], "lower exact BigUint (+1) must rank second");
        assert_eq!(out[0].1, slightly_higher_num);
        assert_eq!(out[1].1, just_above_num);
    }

    #[test]
    fn a14_closure_parallel_repeated_determinism_across_thread_counts() {
        let tokens: Vec<String> = (0..18).map(|i| format!("T{i}")).collect();
        let t_refs: Vec<&str> = tokens.iter().map(|s| s.as_str()).collect();
        let mut edges = Vec::new();
        let mut p = 0u32;
        for a in 0..12u32 {
            for b in (a + 1)..12u32 {
                let rate = 9_920 + ((a * 7 + b * 13) % 40);
                edges.push((a, b, p, rate, 10_000, Some((rate, 10_000))));
                edges.push((b, a, p, rate, 10_000, Some((rate, 10_000))));
                p += 1;
            }
        }
        for m in 12..18u32 {
            edges.push((0, m, p, 9_950, 10_000, Some((9_950, 10_000))));
            p += 1;
            edges.push((m, 1, p, 9_950, 10_000, Some((9_950, 10_000))));
            p += 1;
        }
        let session = init_session(&edges, &t_refs, p, None);
        let hubs: Vec<u32> = (0..12u32).collect();
        session
            .build_frozen_closure_with_hops(&hubs, true, 3)
            .unwrap();

        let overlays: Vec<(u32, bool, u32, u32, u8)> = (0..12u32)
            .map(|i| (i * 4, true, 10_180 + (i % 4) * 20, 10_000, 1u8))
            .collect();

        let run_with_threads = |threads: u32| -> (EnumerationStats, Vec<(Vec<usize>, BigUint, BigUint)>) {
            let indices: Vec<u32> = overlays.iter().map(|o| o.0).collect();
            let has_value: Vec<u8> = overlays.iter().map(|o| u8::from(o.1)).collect();
            let val_float: Vec<f64> = overlays
                .iter()
                .map(|o| o.2 as f64 / o.3 as f64)
                .collect();
            let quote_float = val_float.clone();
            let role_mask: Vec<u8> = overlays.iter().map(|o| o.4).collect();
            let word_specs: Vec<_> = overlays
                .iter()
                .map(|o| (o.2, o.3, Some((o.2, o.3))))
                .collect();
            let (words, offsets) = pack_u32_words(&word_specs);
            let mut out = Vec::new();
            let st = session
                .enumerate_with_frozen_closure_slices(
                    CompactJointOverlaySlices {
                        indices: &indices,
                        has_value: &has_value,
                        val_float: &val_float,
                        quote_float: &quote_float,
                        bigint_words: &words,
                        bigint_offsets: &offsets,
                        signal_buys: &[],
                        signal_sells: &[],
                        funding_tokens: &[0, 1],
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 6.0,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: false,
                        max_prefix_drawdown_bps: 100.0,
                        hop_tokens_per_step: 0.0,
                        deadline_at_ms: f64::INFINITY,
                        threads,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        max_results: Some(64),
                        require_overlay_edge: true,
                        overlay_role_mask: Some(&role_mask),
                        required_role_mask: 1, cancel_flag: None,
                    },
                    |path, n, d| {
                        out.push((path.to_vec(), n.clone(), d.clone()));
                        Ok(())
                    },
                )
                .unwrap();
            (st, out)
        };

        let (base_stats, baseline) = run_with_threads(1);
        assert!(!baseline.is_empty());

        for threads in [1u32, 2, 4] {
            for iter in 0..10 {
                let (st, actual) = run_with_threads(threads);
                assert_eq!(
                    actual, baseline,
                    "parallel closure non-determinism detected at threads={threads} iter={iter}"
                );
                assert_eq!(st.closed, base_stats.closed);
                assert_eq!(st.phase, base_stats.phase);
            }
        }
    }

    #[test]
    fn a15_select_r3a_seats_112_to_28_parity_dedup_short_incumbent_and_reasons() {
        // Canonical route key rotation invariance.
        let r1 = vec!["e3".into(), "e1".into(), "e2".into()];
        let r2 = vec!["e1".into(), "e2".into(), "e3".into()];
        let r3 = vec!["e2".into(), "e3".into(), "e1".into()];
        assert_eq!(canonical_cycle_route_key(&r1), "e1->e2->e3");
        assert_eq!(canonical_cycle_route_key(&r2), "e1->e2->e3");
        assert_eq!(canonical_cycle_route_key(&r3), "e1->e2->e3");

        // Build 150 raw candidates:
        //  - 10 duplicate pool_set_keys
        //  - 6 reject-cache filtered (2 each of pool / overlay_watermark / route)
        //  - 120 distinct clean candidates -> scan_cap=112 truncates the last 8 as `scan_cap`!
        //  - Mix of 4/5-hop high-spread, 2-hop (some deep, some shallow), 3-hop (some deep, some shallow),
        //    plus an incumbent buried at index 100 in rotated edge order!
        let mut candidates: Vec<R3aSeatCandidateInput> = Vec::new();
        let e18 = BigUint::from(1_000_000_000_000_000_000u64);

        let mut distinct_emitted = 0usize;
        // 0..40: high-spread 4-hop shallow candidates (spread 900..860 bps, low capacity 0.1 WETH)
        for i in 0..40usize {
            candidates.push(R3aSeatCandidateInput {
                edge_ids: vec![
                    format!("h4_{i}_a"),
                    format!("h4_{i}_b"),
                    format!("h4_{i}_c"),
                    format!("h4_{i}_d"),
                ],
                pool_set_key: format!("pset_h4_{i}"),
                spread_bps: 900.0 - i as f64,
                capacity_weth: &e18 / 10u32,
                pre_filter_reason: None,
            });
            distinct_emitted += 1;
            // Insert 10 duplicate pool-set entries interspersed!
            if i < 10 {
                candidates.push(R3aSeatCandidateInput {
                    edge_ids: vec![
                        format!("h4_{i}_b"),
                        format!("h4_{i}_c"),
                        format!("h4_{i}_d"),
                        format!("h4_{i}_a"),
                    ],
                    pool_set_key: format!("pset_h4_{i}"),
                    spread_bps: 899.0 - i as f64,
                    capacity_weth: &e18 / 10u32,
                    pre_filter_reason: None,
                });
            }
        }
        // Insert 6 reject-cache entries (2 pool, 2 overlay_watermark, 2 route)
        for (k, reason) in [
            R3aFilterReason::RejectCachePool,
            R3aFilterReason::RejectCachePool,
            R3aFilterReason::RejectCacheOverlayWatermark,
            R3aFilterReason::RejectCacheOverlayWatermark,
            R3aFilterReason::RejectCacheRoute,
            R3aFilterReason::RejectCacheRoute,
        ]
        .into_iter()
        .enumerate()
        {
            candidates.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("rej_{k}_a"), format!("rej_{k}_b")],
                pool_set_key: format!("pset_rej_{k}"),
                spread_bps: 950.0,
                capacity_weth: &e18 * 10u32,
                pre_filter_reason: Some(reason),
            });
        }
        // 20 distinct 2-hop candidates (first 5 high spread/shallow, next 15 lower spread/HUGE capacity 50..190 WETH)
        for i in 0..20usize {
            let cap = if i < 5 {
                &e18 / 5u32
            } else {
                &e18 * ((i as u32) * 10)
            };
            candidates.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h2_{i}_a"), format!("h2_{i}_b")],
                pool_set_key: format!("pset_h2_{i}"),
                spread_bps: 400.0 - i as f64 * 5.0,
                capacity_weth: cap,
                pre_filter_reason: None,
            });
            distinct_emitted += 1;
        }
        // 20 distinct 3-hop candidates (first 5 high spread/shallow, next 15 deep)
        for i in 0..20usize {
            let cap = if i < 5 {
                &e18 / 5u32
            } else {
                &e18 * ((i as u32) * 8)
            };
            candidates.push(R3aSeatCandidateInput {
                edge_ids: vec![
                    format!("h3_{i}_a"),
                    format!("h3_{i}_b"),
                    format!("h3_{i}_c"),
                ],
                pool_set_key: format!("pset_h3_{i}"),
                spread_bps: 300.0 - i as f64 * 4.0,
                capacity_weth: cap,
                pre_filter_reason: None,
            });
            distinct_emitted += 1;
        }
        // 40 more 4-hop candidates including our buried incumbent at distinct #95 (rotated edge IDs!)
        let mut incumbent_orig_idx = None;
        for i in 0..40usize {
            let is_inc = distinct_emitted == 95;
            if is_inc {
                incumbent_orig_idx = Some(candidates.len());
            }
            candidates.push(R3aSeatCandidateInput {
                edge_ids: if is_inc {
                    vec!["inc_b".into(), "inc_c".into(), "inc_a".into()]
                } else {
                    vec![
                        format!("h4b_{i}_a"),
                        format!("h4b_{i}_b"),
                        format!("h4b_{i}_c"),
                        format!("h4b_{i}_d"),
                    ]
                },
                pool_set_key: format!("pset_h4b_{i}"),
                spread_bps: 100.0 - i as f64,
                capacity_weth: &e18 * (if i == 10 || i == 11 { 500u32 } else { 1u32 }),
                pre_filter_reason: None,
            });
            distinct_emitted += 1;
        }
        assert_eq!(distinct_emitted, 120);
        assert_eq!(candidates.len(), 136);
        let inc_idx = incumbent_orig_idx.unwrap() as i32;

        // Case 1: Existing incumbent pinned to Seat #1 + 112 -> 28 seats!
        let cfg = R3aSeatSelectionConfig {
            max_cycles: 28,
            distinct_scan_cap: 112,
            has_capacity: true,
            incumbent_route_keys: vec!["inc_a->inc_b->inc_c".into()],
            synthesized_incumbent: None,
        };
        let out = select_r3a_seats(&candidates, &cfg);
        assert_eq!(out.distinct_pool_count, 112);
        assert_eq!(out.selected_indices.len(), 28);
        assert_eq!(
            out.selected_indices[0], inc_idx,
            "active incumbent (matched via rotated canonical_cycle_route_key) MUST pin to Seat #1"
        );

        // Verify D1-F pure-spread short-cycle protection floors (`12/5` at `max_cycles = 28`, ZERO depth seats!):
        let two_hop_selected = out
            .selected_indices
            .iter()
            .filter(|&&idx| candidates[idx as usize].edge_ids.len() == 2)
            .count();
        let three_hop_selected = out
            .selected_indices
            .iter()
            .filter(|&&idx| candidates[idx as usize].edge_ids.len() == 3)
            .count();
        assert_eq!(
            two_hop_selected, 12,
            "expected exact 12 pure-spread 2-hop seats, got {two_hop_selected}"
        );
        assert_eq!(
            three_hop_selected, 5,
            "expected exact 5 pure-spread 3-hop seats (incumbent is 3-hop + 4 more), got {three_hop_selected}"
        );
        // Verify D1-F zero-influence: toggling `has_capacity` or zeroing/maximizing `capacity_weth`
        // yields 100% IDENTICAL selection and filter reasons!
        let mut cfg_no_cap = cfg.clone();
        cfg_no_cap.has_capacity = false;
        assert_eq!(select_r3a_seats(&candidates, &cfg_no_cap), out);
        let mut perturbed = candidates.clone();
        for (i, c) in perturbed.iter_mut().enumerate() {
            c.capacity_weth = if i % 2 == 0 {
                BigUint::from(0u32)
            } else {
                BigUint::from(u128::MAX)
            };
        }
        assert_eq!(select_r3a_seats(&perturbed, &cfg), out);

        // Verify exact filter reason accounting sums to 100% of candidates!
        let mut counts: FxHashMap<Option<R3aFilterReason>, usize> = FxHashMap::default();
        for &r in &out.filter_reasons {
            *counts.entry(r).or_insert(0) += 1;
        }
        assert_eq!(counts.get(&None).copied().unwrap_or(0), 28);
        assert_eq!(
            counts
                .get(&Some(R3aFilterReason::DuplicatePoolSet))
                .copied()
                .unwrap_or(0),
            10
        );
        assert_eq!(
            counts
                .get(&Some(R3aFilterReason::RejectCachePool))
                .copied()
                .unwrap_or(0),
            2
        );
        assert_eq!(
            counts
                .get(&Some(R3aFilterReason::RejectCacheOverlayWatermark))
                .copied()
                .unwrap_or(0),
            2
        );
        assert_eq!(
            counts
                .get(&Some(R3aFilterReason::RejectCacheRoute))
                .copied()
                .unwrap_or(0),
            2
        );
        assert_eq!(
            counts
                .get(&Some(R3aFilterReason::ScanCap))
                .copied()
                .unwrap_or(0),
            8
        );
        assert_eq!(
            counts
                .get(&Some(R3aFilterReason::SeatCap))
                .copied()
                .unwrap_or(0),
            112 - 28
        );

        // Case 2: Synthesized incumbent (absent from enumerated pool) MUST prepend as `-1` at Seat #1!
        let synth = R3aSeatCandidateInput {
            edge_ids: vec!["synth_a".into(), "synth_b".into()],
            pool_set_key: "pset_synth".into(),
            spread_bps: 50.0,
            capacity_weth: &e18 * 5u32,
            pre_filter_reason: None,
        };
        let cfg_synth = R3aSeatSelectionConfig {
            max_cycles: 28,
            distinct_scan_cap: 112,
            has_capacity: true,
            incumbent_route_keys: vec!["synth_a->synth_b".into()],
            synthesized_incumbent: Some(synth),
        };
        let out_synth = select_r3a_seats(&candidates, &cfg_synth);
        assert_eq!(out_synth.selected_indices.len(), 28);
        assert_eq!(
            out_synth.selected_indices[0], -1,
            "synthesized incumbent must pin to Seat #1 with sentinel index -1"
        );
        assert_eq!(
            out_synth
                .filter_reasons
                .iter()
                .filter(|r| r.is_none())
                .count(),
            27,
            "27 input candidates + 1 synthesized incumbent = 28 seats"
        );

        // Case 3a/3b: Compact budget (`max_cycles = 3`): `has_capacity = true` and `false` MUST be
        // 100% IDENTICAL under D1-F (pure spread: best 2-hop + best 3-hop + top merged spread)!
        let cfg_compact_cap = R3aSeatSelectionConfig {
            max_cycles: 3,
            distinct_scan_cap: 112,
            has_capacity: true,
            incumbent_route_keys: vec![],
            synthesized_incumbent: None,
        };
        let out_compact_cap = select_r3a_seats(&candidates, &cfg_compact_cap);
        assert_eq!(out_compact_cap.selected_indices.len(), 3);

        let cfg_compact_nocap = R3aSeatSelectionConfig {
            max_cycles: 3,
            distinct_scan_cap: 112,
            has_capacity: false,
            incumbent_route_keys: vec![],
            synthesized_incumbent: None,
        };
        let out_compact_nocap = select_r3a_seats(&candidates, &cfg_compact_nocap);
        assert_eq!(
            out_compact_cap, out_compact_nocap,
            "D1-F: compact max_cycles=3 must be 100% invariant to has_capacity"
        );
        assert!(out_compact_nocap
            .selected_indices
            .iter()
            .any(|&idx| candidates[idx as usize].edge_ids.len() == 2));
        assert!(out_compact_nocap
            .selected_indices
            .iter()
            .any(|&idx| candidates[idx as usize].edge_ids.len() == 3));

        // Case 3c: Compact budget (`max_cycles = 6`, short_quota=3): pure spread short-hop floor +
        // merged pure-spread fill, 100% invariant to `has_capacity` and `capacity_weth`!
        let cfg_compact_6 = R3aSeatSelectionConfig {
            max_cycles: 6,
            distinct_scan_cap: 112,
            has_capacity: true,
            incumbent_route_keys: vec![],
            synthesized_incumbent: None,
        };
        let out_compact_6 = select_r3a_seats(&candidates, &cfg_compact_6);
        let mut cfg_compact_6_off = cfg_compact_6.clone();
        cfg_compact_6_off.has_capacity = false;
        assert_eq!(out_compact_6, select_r3a_seats(&candidates, &cfg_compact_6_off));
        assert_eq!(out_compact_6.selected_indices.len(), 6);
        assert_eq!(
            out_compact_6
                .selected_indices
                .iter()
                .filter(|&&idx| candidates[idx as usize].edge_ids.len() <= 3)
                .count(),
            3
        );

        // Case 4: D1-F pure-spread deterministic verification on 112-cycle benchmark (`hops = 2 + i%4`,
        //   `spreadBps = 1000 - i`, extreme varying `capacity_weth`, 5-hop incumbent `111`, `max_cycles = 28`):
        //   Seat #1 = 111 (5-hop incumbent); 12 pure-spread 2-hop (`0,4,8,..,44`); 5 pure-spread 3-hop
        //   (`1,5,9,13,17`); remaining 10 merged pure-spread (`2,3,6,7,10,11,14,15,18,19`) — ZERO depth jumps!
        let frozen_cycles: Vec<R3aSeatCandidateInput> = (0..112usize)
            .map(|i| {
                let edge_ids: Vec<String> = (0..(2 + (i % 4)))
                    .map(|j| format!("{i}-{j}"))
                    .collect();
                R3aSeatCandidateInput {
                    edge_ids,
                    pool_set_key: format!("frozen_pset_{i}"),
                    spread_bps: (1000 - i) as f64,
                    capacity_weth: BigUint::from(((i * 37) % 109) + 1),
                    pre_filter_reason: None,
                }
            })
            .collect();
        let frozen_cfg = R3aSeatSelectionConfig {
            max_cycles: 28,
            distinct_scan_cap: 112,
            has_capacity: true,
            incumbent_route_keys: vec!["111-0->111-1->111-2->111-3->111-4".into()],
            synthesized_incumbent: None,
        };
        let frozen_out = select_r3a_seats(&frozen_cycles, &frozen_cfg);
        assert_eq!(
            frozen_out.selected_indices,
            vec![
                111, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 24,
                28, 32, 36, 40, 44
            ],
            "D1-F: select_r3a_seats must pick incumbent #1 + 12 pure-spread 2-hop + 5 pure-spread 3-hop + 10 merged pure-spread with ZERO depth jumps!"
        );
        // Same benchmark with zeroed capacities and `has_capacity = false` MUST be bit-for-bit identical!
        let zero_cap_cycles: Vec<R3aSeatCandidateInput> = frozen_cycles
            .iter()
            .map(|c| R3aSeatCandidateInput {
                capacity_weth: BigUint::from(0u32),
                ..c.clone()
            })
            .collect();
        let mut frozen_cfg_off = frozen_cfg.clone();
        frozen_cfg_off.has_capacity = false;
        assert_eq!(
            select_r3a_seats(&zero_cap_cycles, &frozen_cfg_off),
            frozen_out
        );
    }

    #[test]
    fn c14_2_seat_diversity_caps_crowded_3hop_pool_pair_unlocking_tricrypto_26737105() {
        let zero = BigUint::from(0u32);

        // -------------------------------------------------------------------------
        // Case A: 14 higher-spread crowded 3-hop variants sharing `(pool_hub, pool_mid)`
        //   + 2 higher-spread unrelated 3-hop cycles (16 >=3-hop seats total ahead of 2-hop #13)
        //   + 12 higher-spread 2-hop seats (filling `two_hop_floor=12`) + target 2-hop
        //   unwind `pool_hub|pool_tri2` at 2-hop #13 + 12 diverse 3/4-hop cycles.
        //   - Uncapped (`None`): 14 crowded + 2 other 3-hop + 12 2-hop = 28 seats, evicting `pool_tri2`!
        //   - C14.2 (`MAX_3HOP_SEATS_PER_POOL_PAIR = 2`): Pass 1 caps `(pool_hub, pool_mid)` at 2,
        //     admitting `pool_tri2` AND preserving all 15 distinct 2-hop unwinds on `pool_hub`!
        // -------------------------------------------------------------------------
        let mut cands_a: Vec<R3aSeatCandidateInput> = Vec::new();
        for i in 0..14usize {
            cands_a.push(R3aSeatCandidateInput {
                edge_ids: vec![
                    format!("hub_out_{i}"),
                    format!("mid_hop_{i}"),
                    format!("leaf_back_{i}"),
                ],
                pool_set_key: format!("pool_hub|pool_leaf_{i:02}|pool_mid"),
                spread_bps: 80.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        // 2 higher-spread unrelated 3-hop cycles so `14 crowded + 2 unrelated + 12 2-hop = 28`
        // completely fills the uncapped 28-seat budget ahead of 2-hop #13 (`pool_tri2`).
        for i in 0..2usize {
            cands_a.push(R3aSeatCandidateInput {
                edge_ids: vec![
                    format!("hi3_{i}_a"),
                    format!("hi3_{i}_b"),
                    format!("hi3_{i}_c"),
                ],
                pool_set_key: format!("pool_hi_a_{i}|pool_hi_b_{i}|pool_hi_c_{i}"),
                spread_bps: 60.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        // 12 higher-spread 2-hop cycles on `pool_hub` (occupy `two_hop_floor = 12`).
        for i in 0..12usize {
            cands_a.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h2_hub_{i}"), format!("h2_pub_{i}")],
                pool_set_key: format!("pool_hub|pool_pub_{i:02}"),
                spread_bps: 50.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        // 2-hop #13: target unwind `pool_hub + pool_tri2` (below 2-hop floor, spread 30 bps).
        let tri2_idx_a = cands_a.len() as i32;
        cands_a.push(R3aSeatCandidateInput {
            edge_ids: vec!["h2_hub_tri2".into(), "h2_tri2".into()],
            pool_set_key: "pool_hub|pool_tri2".into(),
            spread_bps: 30.0,
            capacity_weth: zero.clone(),
            pre_filter_reason: None,
        });
        // 2 more distinct 2-hop cycles on `pool_hub` (2-hop #14, #15) to prove hub 2-hops are never starved.
        for i in 12..14usize {
            cands_a.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h2_hub_{i}"), format!("h2_pub_{i}")],
                pool_set_key: format!("pool_hub|pool_pub_{i:02}"),
                spread_bps: 29.0 - (i - 12) as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        // 12 diverse 3-hop & 4-hop cycles NOT containing `(pool_hub, pool_mid)`.
        for i in 0..12usize {
            let (eids, pkey) = if i < 6 {
                (
                    vec![
                        format!("div3_{i}_a"),
                        format!("div3_{i}_b"),
                        format!("div3_{i}_c"),
                    ],
                    format!("pool_alt_a_{i:02}|pool_alt_b_{i:02}|pool_alt_c_{i:02}"),
                )
            } else {
                (
                    vec![
                        format!("div4_{i}_a"),
                        format!("div4_{i}_b"),
                        format!("div4_{i}_c"),
                        format!("div4_{i}_d"),
                    ],
                    format!(
                        "pool_alt_a_{i:02}|pool_alt_b_{i:02}|pool_alt_c_{i:02}|pool_alt_d_{i:02}"
                    ),
                )
            };
            cands_a.push(R3aSeatCandidateInput {
                edge_ids: eids,
                pool_set_key: pkey,
                spread_bps: 25.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }

        let cfg_28 = R3aSeatSelectionConfig {
            max_cycles: 28,
            distinct_scan_cap: 112,
            has_capacity: false,
            incumbent_route_keys: Vec::new(),
            synthesized_incumbent: None,
        };
        let out_uncapped = select_r3a_seats_with_pure_hop_floors_and_pool_pair_cap(
            &cands_a, &cfg_28, 12, 5, None,
        );
        assert!(
            !out_uncapped.selected_indices.contains(&tri2_idx_a),
            "baseline uncapped selector must reproduce eviction of 2-hop #13 target unwind by 14 crowded 3-hop variants"
        );
        assert_eq!(
            out_uncapped
                .selected_indices
                .iter()
                .filter(|&&idx| (0..14).contains(&idx))
                .count(),
            14
        );

        let out_diverse = select_r3a_seats(&cands_a, &cfg_28);
        assert_eq!(out_diverse.selected_indices.len(), 28);
        assert!(
            out_diverse.selected_indices.contains(&tri2_idx_a),
            "C14.2 Pass-1 diversity cap MUST admit `pool_hub|pool_tri2` (index {tri2_idx_a})"
        );
        assert_eq!(
            out_diverse
                .selected_indices
                .iter()
                .filter(|&&idx| (0..14).contains(&idx))
                .count(),
            MAX_3HOP_SEATS_PER_POOL_PAIR,
            "crowded `(pool_hub, pool_mid)` 3-hop sub-pair must be capped at MAX_3HOP_SEATS_PER_POOL_PAIR=2 in Pass 1"
        );
        // All 15 distinct 2-hop unwinds sharing `pool_hub` must be admitted (ZERO hub starvation).
        let hub_2hop_admitted = out_diverse
            .selected_indices
            .iter()
            .filter(|&&idx| cands_a[idx as usize].edge_ids.len() == 2)
            .count();
        assert_eq!(
            hub_2hop_admitted, 15,
            "2-hop cycles sharing an active hub across distinct unwind pools must NEVER be starved"
        );
        // Deferred crowded candidates must carry exact `SeatCap` filter reason.
        for idx in 2..14usize {
            assert_eq!(out_diverse.filter_reasons[idx], Some(R3aFilterReason::SeatCap));
        }
        assert_eq!(out_diverse.filter_reasons[tri2_idx_a as usize], None);

        // -------------------------------------------------------------------------
        // Case B: Pass-2 Lossless Backfill when fewer than 28 diverse cycles exist!
        //   20 crowded 3-hop variants sharing `(pool_hub, pool_mid)` + 13 distinct 2-hop cycles
        //   (including `pool_hub|pool_tri2` at 2-hop #13) -> total 33 distinct candidates.
        //   Pass 1 admits 13 2-hop + 2 crowded 3-hop = 15 seats (< 28).
        //   Pass 2 MUST backfill 13 more seats from deferred crowded 3-hops in exact pure-spread
        //   order (indices 2..15) so ALL 28 seats are filled with ZERO wasted seats!
        // -------------------------------------------------------------------------
        let mut cands_b: Vec<R3aSeatCandidateInput> = Vec::new();
        for i in 0..20usize {
            cands_b.push(R3aSeatCandidateInput {
                edge_ids: vec![
                    format!("b_hub_{i}"),
                    format!("b_mid_{i}"),
                    format!("b_leaf_{i}"),
                ],
                pool_set_key: format!("pool_hub|pool_leaf_{i:02}|pool_mid"),
                spread_bps: 90.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        for i in 0..12usize {
            cands_b.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("b_h2_hub_{i}"), format!("b_h2_pub_{i}")],
                pool_set_key: format!("pool_hub|pool_pub_{i:02}"),
                spread_bps: 40.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        let tri2_idx_b = cands_b.len() as i32;
        cands_b.push(R3aSeatCandidateInput {
            edge_ids: vec!["b_h2_hub_tri2".into(), "b_h2_tri2".into()],
            pool_set_key: "pool_hub|pool_tri2".into(),
            spread_bps: 20.0,
            capacity_weth: zero.clone(),
            pre_filter_reason: None,
        });

        let out_backfill = select_r3a_seats(&cands_b, &cfg_28);
        assert_eq!(
            out_backfill.selected_indices.len(),
            28,
            "Pass 2 lossless backfill MUST fill all 28 seats when >= 28 distinct candidates exist"
        );
        assert!(
            out_backfill.selected_indices.contains(&tri2_idx_b),
            "Pass 1 MUST admit `pool_hub|pool_tri2` BEFORE Pass 2 backfills deferred crowded variants"
        );
        let expected_backfill: Vec<i32> = (0..15i32).chain(20..33i32).collect();
        assert_eq!(
            out_backfill.selected_indices, expected_backfill,
            "Pass 2 must backfill deferred candidates in exact pure-spread order (0..15 + all 13 2-hops)"
        );

        // -------------------------------------------------------------------------
        // Case C: Seat #1 pinned >=3-hop incumbent + 4-hop shared sub-pair + repeated-pool dedup
        // -------------------------------------------------------------------------
        let mut cands_c: Vec<R3aSeatCandidateInput> = Vec::new();
        // 6 crowded 4-hop cycles sharing `(pool_hub, pool_mid)` + 1 pinned 3-hop incumbent using
        // the exact same pair `(pool_hub, pool_mid)` + 1 repeated-pool 3-hop `pool_rep|pool_rep|pool_x`.
        for i in 0..6usize {
            cands_c.push(R3aSeatCandidateInput {
                edge_ids: vec![
                    format!("c4_{i}_a"),
                    format!("c4_{i}_b"),
                    format!("c4_{i}_c"),
                    format!("c4_{i}_d"),
                ],
                pool_set_key: format!("pool_hub|pool_mid|pool_x_{i:02}|pool_y_{i:02}"),
                spread_bps: 70.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        // Repeated-pool 3-hop cycle (single cycle with `pool_rep` twice must only increment
        // `(pool_rep, pool_z)` by 1, so a second cycle sharing `(pool_rep, pool_z)` still passes!).
        cands_c.push(R3aSeatCandidateInput {
            edge_ids: vec!["rep1_a".into(), "rep1_b".into(), "rep1_c".into()],
            pool_set_key: "pool_rep|pool_rep|pool_z".into(),
            spread_bps: 60.0,
            capacity_weth: zero.clone(),
            pre_filter_reason: None,
        });
        cands_c.push(R3aSeatCandidateInput {
            edge_ids: vec!["rep2_a".into(), "rep2_b".into(), "rep2_c".into()],
            pool_set_key: "pool_rep|pool_w|pool_z".into(),
            spread_bps: 59.0,
            capacity_weth: zero.clone(),
            pre_filter_reason: None,
        });
        // Buried 3-hop incumbent also containing `(pool_hub, pool_mid)`.
        let inc_idx_c = cands_c.len() as i32;
        cands_c.push(R3aSeatCandidateInput {
            edge_ids: vec!["inc3_b".into(), "inc3_c".into(), "inc3_a".into()],
            pool_set_key: "pool_hub|pool_inc|pool_mid".into(),
            spread_bps: 10.0,
            capacity_weth: zero.clone(),
            pre_filter_reason: None,
        });
        let cfg_compact_inc = R3aSeatSelectionConfig {
            max_cycles: 4,
            distinct_scan_cap: 112,
            has_capacity: false,
            incumbent_route_keys: vec!["inc3_a->inc3_b->inc3_c".into()],
            synthesized_incumbent: None,
        };
        let out_c = select_r3a_seats(&cands_c, &cfg_compact_inc);
        assert_eq!(out_c.selected_indices.len(), 4);
        assert_eq!(
            out_c.selected_indices[0], inc_idx_c,
            "pinned >=3-hop incumbent MUST always hold Seat #1"
        );
        // Incumbent took 1 of 2 `(pool_hub, pool_mid)` slots, so only `cands_c[0]` (1 more) fits in Pass 1,
        // leaving seats 3 & 4 for `rep1` (6) and `rep2` (7)!
        assert_eq!(out_c.selected_indices, vec![inc_idx_c, 0, 6, 7]);
    }

    #[test]
    fn c14_2_seat_diversity_preserves_d1_f_zero_capacity_invariant() {
        let mut base: Vec<R3aSeatCandidateInput> = Vec::new();
        for i in 0..16usize {
            base.push(R3aSeatCandidateInput {
                edge_ids: vec![
                    format!("d1f_h3_{i}_a"),
                    format!("d1f_h3_{i}_b"),
                    format!("d1f_h3_{i}_c"),
                ],
                pool_set_key: format!("pool_hub|pool_leaf_{i:02}|pool_mid"),
                spread_bps: 100.0 - (i / 2) as f64, // deliberate exact ties!
                capacity_weth: BigUint::from(0u32),
                pre_filter_reason: None,
            });
        }
        for i in 0..16usize {
            base.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("d1f_h2_{i}_a"), format!("d1f_h2_{i}_b")],
                pool_set_key: format!("pool_hub|pool_u2_{i:02}"),
                spread_bps: 60.0 - (i / 2) as f64,
                capacity_weth: BigUint::from(0u32),
                pre_filter_reason: None,
            });
        }
        for i in 0..10usize {
            base.push(R3aSeatCandidateInput {
                edge_ids: vec![
                    format!("d1f_h4_{i}_a"),
                    format!("d1f_h4_{i}_b"),
                    format!("d1f_h4_{i}_c"),
                    format!("d1f_h4_{i}_d"),
                ],
                pool_set_key: format!("pool_d4a_{i:02}|pool_d4b_{i:02}|pool_d4c_{i:02}|pool_d4d_{i:02}"),
                spread_bps: 45.0 - i as f64,
                capacity_weth: BigUint::from(0u32),
                pre_filter_reason: None,
            });
        }

        let inverted_huge: Vec<R3aSeatCandidateInput> = base
            .iter()
            .enumerate()
            .map(|(i, c)| R3aSeatCandidateInput {
                capacity_weth: if i < 16 {
                    BigUint::from(1u32)
                } else {
                    BigUint::from(u128::MAX)
                },
                ..c.clone()
            })
            .collect();
        let alternating_extreme: Vec<R3aSeatCandidateInput> = base
            .iter()
            .enumerate()
            .map(|(i, c)| R3aSeatCandidateInput {
                capacity_weth: if i.is_multiple_of(2) {
                    BigUint::from(u128::MAX)
                } else {
                    BigUint::from(0u32)
                },
                ..c.clone()
            })
            .collect();

        let synth_zero = R3aSeatCandidateInput {
            edge_ids: vec!["synth_h3_a".into(), "synth_h3_b".into(), "synth_h3_c".into()],
            pool_set_key: "pool_hub|pool_mid|pool_synth".into(),
            spread_bps: 5.0,
            capacity_weth: BigUint::from(0u32),
            pre_filter_reason: None,
        };
        let synth_max = R3aSeatCandidateInput {
            capacity_weth: BigUint::from(u128::MAX),
            ..synth_zero.clone()
        };

        for &max_cycles in &[3usize, 6, 12, 16, 28] {
            for with_inc in [false, true] {
                let inc_keys = if with_inc {
                    vec!["synth_h3_a->synth_h3_b->synth_h3_c".to_string()]
                } else {
                    Vec::new()
                };
                let cfg_off = R3aSeatSelectionConfig {
                    max_cycles,
                    distinct_scan_cap: 112,
                    has_capacity: false,
                    incumbent_route_keys: inc_keys.clone(),
                    synthesized_incumbent: with_inc.then(|| synth_zero.clone()),
                };
                let cfg_on = R3aSeatSelectionConfig {
                    max_cycles,
                    distinct_scan_cap: 112,
                    has_capacity: true,
                    incumbent_route_keys: inc_keys,
                    synthesized_incumbent: with_inc.then(|| synth_max.clone()),
                };
                let out_base = select_r3a_seats(&base, &cfg_off);
                let out_inv = select_r3a_seats(&inverted_huge, &cfg_on);
                let out_alt = select_r3a_seats(&alternating_extreme, &cfg_on);
                assert_eq!(
                    out_inv, out_base,
                    "D1-F violated under inverted huge capacity_weth + has_capacity=true (max_cycles={max_cycles}, with_inc={with_inc})"
                );
                assert_eq!(
                    out_alt, out_base,
                    "D1-F violated under alternating extreme capacity_weth (max_cycles={max_cycles}, with_inc={with_inc})"
                );
            }
        }
    }

    #[test]
    fn c14_3_two_hop_pool_diversity_caps_crowded_public_pools_unlocking_tricrypto2_26737105() {
        let zero = BigUint::from(0u32);

        // -------------------------------------------------------------------------
        // Case A: Exact `26737105 seq=2922/2932` geometry (19 3-hop + 28 2-hop):
        //   - 2 unrelated top 3-hops + 11 crowded `maker_goliath|pool_usds_df79|*` 3-hops +
        //     6 crowded `maker_wilbrr|pool_usds_df79|*` 3-hops (19 3-hops total -> C14.2 cuts
        //     to 6 diverse 3-hops, leaving 22 seats for 2-hops).
        //   - 28 distinct 2-hop candidates across 10+ makers:
        //       * 10 touching crowded public pool `pub_tri1` (Curve Tricrypto1 `0x8046`)
        //       * 7 touching stale V4 hook `pub_v4_a` (`0x58de38`)
        //       * 7 touching stale V4 hook `pub_v4_b` (`0xdd5df9`)
        //       * 2 unrelated 2-hop unwinds
        //       * #27: `maker_goliath|pub_tri2` (Goliath:USDT -> Curve Tricrypto2 `0xd51a`,
        //              10.83 bps — Goliath's 4th 2-hop cycle after `pub_tri1`, `v4_a`, `v4_b`!)
        //       * #28: `maker_wilbrr|pub_tri2` (Wilbrr:USDT -> Curve Tricrypto2 `0xd51a`, 9.01 bps)
        //   - C14.2 (`cap3=Some(2), cap2=None`): 21 of 22 h2 seats monopolized by
        //     `pub_tri1`/`pub_v4_a`/`pub_v4_b` -> BOTH `maker_goliath|pub_tri2` and
        //     `maker_wilbrr|pub_tri2` evicted (`SeatCap`)!
        //   - C14.3 (`cap3=Some(2), cap2=Some(MAX_2HOP_SEATS_PER_POOL)`): caps crowded 2-hop
        //     public pools in Pass 1 -> ADMITS BOTH `maker_goliath|pub_tri2` AND
        //     `maker_wilbrr|pub_tri2` directly into Top-28!
        // -------------------------------------------------------------------------
        let mut cands: Vec<R3aSeatCandidateInput> = Vec::new();
        // 2 unrelated high-spread 3-hop cycles
        for i in 0..2usize {
            cands.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h3_top_{i}_a"), format!("h3_top_{i}_b"), format!("h3_top_{i}_c")],
                pool_set_key: format!("pub_tri1|maker_metric|pool_extra_{i}"),
                spread_bps: 32.9 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        // 11 crowded 3-hop variants sharing `(maker_goliath, pool_usds_df79)`
        for i in 0..11usize {
            cands.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h3_g_{i}_a"), format!("h3_g_{i}_b"), format!("h3_g_{i}_c")],
                pool_set_key: format!("maker_goliath|pool_mid_g_{i:02}|pool_usds_df79"),
                spread_bps: 31.1 - i as f64 * 0.03,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        // 6 crowded 3-hop variants sharing `(maker_wilbrr, pool_usds_df79)`
        for i in 0..6usize {
            cands.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h3_w_{i}_a"), format!("h3_w_{i}_b"), format!("h3_w_{i}_c")],
                pool_set_key: format!("maker_wilbrr|pool_mid_w_{i:02}|pool_usds_df79"),
                spread_bps: 30.7 - i as f64 * 0.01,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        // 28 distinct 2-hop candidates reproducing exact `26737105 seq=2922` pool crowding!
        let h2_specs: Vec<(&str, &str, f64)> = vec![
            ("maker_goliath", "pub_tri1", 25.90),
            ("v4_maker_6ecb", "pub_tri1", 25.15),
            ("maker_blockzen", "pub_tri1", 24.62),
            ("maker_wilbrr", "pub_tri1", 24.08),
            ("maker_metric", "pub_bal_dai", 21.58),
            ("maker_b405", "pub_tri1", 21.56),
            ("maker_elzorro", "pub_tri1", 20.45),
            ("maker_metric", "pub_tri1", 19.22),
            ("maker_goliath", "pub_v4_a", 18.82),
            ("maker_goliath", "pub_v4_b", 18.82),
            ("maker_wilbrr", "pub_v4_a", 18.66),
            ("maker_wilbrr", "pub_v4_b", 18.66),
            ("maker_2086", "pub_v4_a", 18.19),
            ("maker_2086", "pub_v4_b", 18.19),
            ("maker_7704", "pub_tri1", 17.91),
            ("maker_blockzen", "pub_v4_a", 17.90),
            ("maker_blockzen", "pub_v4_b", 17.90),
            ("v4_maker_d0a8", "pub_tri1", 17.81),
            ("v4_maker_b0fc", "pub_tri1", 17.09),
            ("maker_5cdb", "pub_v4_a", 16.12),
            ("maker_5cdb", "pub_v4_b", 16.12),
            ("v4_maker_1998", "pub_v4_a", 15.61),
            ("v4_maker_1998", "pub_v4_b", 15.61),
            ("v4_maker_a313", "pub_v4_a", 15.45),
            ("v4_maker_a313", "pub_v4_b", 15.45),
            ("maker_metric", "pub_4d1a", 15.31),
            ("maker_goliath", "pub_tri2", 10.83),
            ("maker_wilbrr", "pub_tri2", 9.01),
        ];
        let mut goliath_tri2_idx = -1i32;
        let mut wilbrr_tri2_idx = -1i32;
        for (i, &(p_a, p_b, spread)) in h2_specs.iter().enumerate() {
            let idx = cands.len() as i32;
            if p_a == "maker_goliath" && p_b == "pub_tri2" {
                goliath_tri2_idx = idx;
            } else if p_a == "maker_wilbrr" && p_b == "pub_tri2" {
                wilbrr_tri2_idx = idx;
            }
            let mut ks = [p_a, p_b];
            ks.sort_unstable();
            cands.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h2_{i}_a"), format!("h2_{i}_b")],
                pool_set_key: format!("{}|{}", ks[0], ks[1]),
                spread_bps: spread,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        assert!(goliath_tri2_idx >= 0 && wilbrr_tri2_idx >= 0);

        let cfg_28 = R3aSeatSelectionConfig {
            max_cycles: 28,
            distinct_scan_cap: 112,
            has_capacity: false,
            incumbent_route_keys: Vec::new(),
            synthesized_incumbent: None,
        };

        // Baseline C14.2 (`cap3=Some(2), cap2=None`): reproduces exact Track 4 residual gap!
        let out_c14_2 = select_r3a_seats_with_pure_hop_floors_and_pool_caps(
            &cands,
            &cfg_28,
            12,
            5,
            Some(MAX_3HOP_SEATS_PER_POOL_PAIR),
            None,
        );
        assert_eq!(out_c14_2.selected_indices.len(), 28);
        assert!(
            !out_c14_2.selected_indices.contains(&goliath_tri2_idx),
            "C14.2 (cap2=None) must reproduce eviction of Goliath+Tricrypto2 by 21 crowded 2-hop public pool seats"
        );
        assert_eq!(
            out_c14_2.filter_reasons[goliath_tri2_idx as usize],
            Some(R3aFilterReason::SeatCap)
        );

        // C14.3 production `select_r3a_seats` (`cap3=2, cap2=MAX_2HOP_SEATS_PER_POOL=4`):
        let out_c14_3 = select_r3a_seats(&cands, &cfg_28);
        assert_eq!(out_c14_3.selected_indices.len(), 28);
        assert!(
            out_c14_3.selected_indices.contains(&goliath_tri2_idx),
            "C14.3 2-hop per-pool cap MUST admit Goliath:USDT -> Curve Tricrypto2 into Top-28!"
        );
        assert!(
            out_c14_3.selected_indices.contains(&wilbrr_tri2_idx),
            "C14.3 2-hop per-pool cap MUST admit Wilbrr:USDT -> Curve Tricrypto2 into Top-28!"
        );
        assert_eq!(out_c14_3.filter_reasons[goliath_tri2_idx as usize], None);
        assert_eq!(out_c14_3.filter_reasons[wilbrr_tri2_idx as usize], None);
        // USDS->0xdf79 crowded 3-hop seats MUST stay strictly at 4 (2 Goliath + 2 Wilbrr, zero regression!).
        let usds_selected = out_c14_3
            .selected_indices
            .iter()
            .filter(|&&idx| cands[idx as usize].pool_set_key.contains("pool_usds_df79"))
            .count();
        assert_eq!(
            usds_selected, 4,
            "Pass 2a relaxed 2-hop backfill must preserve C14.2's 4-seat cap on crowded 3-hop sub-pairs"
        );

        // -------------------------------------------------------------------------
        // Case B: Saturated Pass-1 check (add 6 extra unrelated diverse 3-hops so Pass 1
        // fills all 28 seats without needing Pass 2 -> `Goliath + Tricrypto2` STILL admitted
        // directly in Pass 1, and crowded `pub_tri1` stays capped at `MAX_2HOP_SEATS_PER_POOL`!).
        // -------------------------------------------------------------------------
        let mut cands_sat = cands.clone();
        for i in 0..6usize {
            cands_sat.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("sat3_{i}_a"), format!("sat3_{i}_b"), format!("sat3_{i}_c")],
                pool_set_key: format!("sat_a_{i}|sat_b_{i}|sat_c_{i}"),
                spread_bps: 8.5 - i as f64 * 0.1,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        let out_sat = select_r3a_seats(&cands_sat, &cfg_28);
        assert_eq!(out_sat.selected_indices.len(), 28);
        assert!(
            out_sat.selected_indices.contains(&goliath_tri2_idx),
            "Goliath + Tricrypto2 MUST be admitted directly in Pass 1 even when Pass 1 saturates all 28 seats"
        );
        let tri1_sat_count = out_sat
            .selected_indices
            .iter()
            .filter(|&&idx| {
                cands_sat[idx as usize].edge_ids.len() == 2
                    && cands_sat[idx as usize].pool_set_key.contains("pub_tri1")
            })
            .count();
        assert_eq!(
            tri1_sat_count, MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL,
            "crowded 2-hop `pub_tri1` must be strictly capped at MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL in Pass 1"
        );

        // -------------------------------------------------------------------------
        // Case C: Pass-2 lossless backfill when fewer than 28 diverse candidates exist
        // (15 crowded `pub_a` 2-hops + 15 crowded `pub_b` 2-hops = 30 distinct -> ALL 28 seats
        // MUST be filled via Pass 2a relaxed `2*cap2` + Pass 2b uncapped backfill, ZERO wasted!).
        // -------------------------------------------------------------------------
        let mut cands_bf: Vec<R3aSeatCandidateInput> = Vec::new();
        for i in 0..15usize {
            cands_bf.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("bfa_{i}_0"), format!("bfa_{i}_1")],
                pool_set_key: format!("maker_bf_{i:02}|pub_crowd_a"),
                spread_bps: 50.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        for i in 0..15usize {
            cands_bf.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("bfb_{i}_0"), format!("bfb_{i}_1")],
                pool_set_key: format!("maker_bf_{i:02}|pub_crowd_b"),
                spread_bps: 30.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        let out_bf = select_r3a_seats(&cands_bf, &cfg_28);
        assert_eq!(
            out_bf.selected_indices.len(),
            28,
            "Pass 2 lossless backfill MUST fill all 28 seats with zero wasted seats"
        );
    }

    #[test]
    fn c14_3_two_hop_single_dominant_hub_never_starved() {
        let zero = BigUint::from(0u32);
        let cfg_28 = R3aSeatSelectionConfig {
            max_cycles: 28,
            distinct_scan_cap: 112,
            has_capacity: false,
            incumbent_route_keys: Vec::new(),
            synthesized_incumbent: None,
        };

        // Case 1: Single active PropAMM `maker_goliath` appears in 100% (10/10) of eligible
        // 2-hop cycles paired with 10 distinct public unwind pools, alongside 25 higher-spread
        // diverse 3-hop cycles. Because `maker_goliath` appears in 100% >= 80% of eligible
        // 2-hop cycles, it MUST be exempt from `MAX_2HOP_SEATS_PER_POOL` and ALL 10 distinct
        // 2-hop unwinds MUST be admitted in Pass 1 (ZERO single-maker starvation!).
        let mut cands_100: Vec<R3aSeatCandidateInput> = Vec::new();
        for i in 0..25usize {
            cands_100.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("d3_{i}_a"), format!("d3_{i}_b"), format!("d3_{i}_c")],
                pool_set_key: format!("p3a_{i:02}|p3b_{i:02}|p3c_{i:02}"),
                spread_bps: 90.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        for i in 0..10usize {
            cands_100.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("gol_{i}_a"), format!("gol_{i}_b")],
                pool_set_key: format!("maker_goliath|pub_unwind_{i:02}"),
                spread_bps: 40.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        let out_100 = select_r3a_seats(&cands_100, &cfg_28);
        assert_eq!(out_100.selected_indices.len(), 28);
        let gol_admitted_100 = out_100
            .selected_indices
            .iter()
            .filter(|&&idx| cands_100[idx as usize].edge_ids.len() == 2)
            .count();
        assert_eq!(
            gol_admitted_100, 10,
            "single dominant hub (100% of 2-hop cycles) MUST have all 10 unwinds admitted in Pass 1"
        );

        // Case 2: Dominant hub at 90% (9/10 of eligible 2-hop cycles >= 80% threshold) +
        // 1 unrelated 2-hop cycle + 25 higher-spread diverse 3-hops -> STILL exempt, all 10
        // 2-hop cycles admitted in Pass 1!
        let mut cands_90 = cands_100.clone();
        let last_idx = cands_90.len() - 1;
        cands_90[last_idx].pool_set_key = "maker_other|pub_unwind_09".into();
        let out_90 = select_r3a_seats(&cands_90, &cfg_28);
        let h2_admitted_90 = out_90
            .selected_indices
            .iter()
            .filter(|&&idx| cands_90[idx as usize].edge_ids.len() == 2)
            .count();
        assert_eq!(
            h2_admitted_90, 10,
            "single dominant hub at 90% (>= 80%) MUST remain exempt so none of its 9 unwinds are starved"
        );

        // Case 3: Two balanced hubs at 50%/50% (8/16 each < 80%) + 25 diverse 3-hops -> NEITHER
        // is a >= 80% single dominant hub, so BOTH are capped at MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL
        // (6+6=12 in Pass 1, with Pass 1c filling the remaining 16 seats from diverse 3-hops!).
        let mut cands_50: Vec<R3aSeatCandidateInput> = Vec::new();
        for i in 0..25usize {
            cands_50.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("b3_{i}_a"), format!("b3_{i}_b"), format!("b3_{i}_c")],
                pool_set_key: format!("b3a_{i:02}|b3b_{i:02}|b3c_{i:02}"),
                spread_bps: 90.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        for i in 0..8usize {
            cands_50.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("ha_{i}_a"), format!("ha_{i}_b")],
                pool_set_key: format!("hub_a|pub_a_{i:02}"),
                spread_bps: 40.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        for i in 0..8usize {
            cands_50.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("hb_{i}_a"), format!("hb_{i}_b")],
                pool_set_key: format!("hub_b|pub_b_{i:02}"),
                spread_bps: 30.0 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        let out_50 = select_r3a_seats(&cands_50, &cfg_28);
        assert_eq!(out_50.selected_indices.len(), 28);
        let hub_a_sel = out_50
            .selected_indices
            .iter()
            .filter(|&&idx| cands_50[idx as usize].pool_set_key.starts_with("hub_a|"))
            .count();
        let hub_b_sel = out_50
            .selected_indices
            .iter()
            .filter(|&&idx| cands_50[idx as usize].pool_set_key.starts_with("hub_b|"))
            .count();
        assert_eq!(hub_a_sel, MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL);
        assert_eq!(hub_b_sel, MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL);
    }

    #[test]
    fn c14_4_two_hop_diversity_admits_both_26737105_tricrypto2_and_26738063_blockzen_6th_unwind() {
        let zero = BigUint::from(0u32);
        let cfg_28 = R3aSeatSelectionConfig {
            max_cycles: 28,
            distinct_scan_cap: 112,
            has_capacity: false,
            incumbent_route_keys: Vec::new(),
            synthesized_incumbent: None,
        };

        // -------------------------------------------------------------------------
        // Part 1: Exact `26737105 seq=2922/2932` geometry -> MUST keep BOTH
        // `Goliath:USDT -> Curve Tricrypto2 (0xd51a)` and `Wilbrr -> Tricrypto2` seated in Top-28!
        // -------------------------------------------------------------------------
        let mut cands_7105: Vec<R3aSeatCandidateInput> = Vec::new();
        for i in 0..2usize {
            cands_7105.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h3_t_{i}_a"), format!("h3_t_{i}_b"), format!("h3_t_{i}_c")],
                pool_set_key: format!("pub_tri1|maker_metric|pool_x_{i}"),
                spread_bps: 32.9 - i as f64,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        for i in 0..11usize {
            cands_7105.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h3_g_{i}_a"), format!("h3_g_{i}_b"), format!("h3_g_{i}_c")],
                pool_set_key: format!("maker_goliath|pool_mid_g_{i:02}|pool_usds_df79"),
                spread_bps: 31.1 - i as f64 * 0.03,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        for i in 0..6usize {
            cands_7105.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h3_w_{i}_a"), format!("h3_w_{i}_b"), format!("h3_w_{i}_c")],
                pool_set_key: format!("maker_wilbrr|pool_mid_w_{i:02}|pool_usds_df79"),
                spread_bps: 30.7 - i as f64 * 0.01,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        let h2_7105: Vec<(&str, &str, f64)> = vec![
            ("maker_goliath", "pub_tri1", 25.90),
            ("v4_maker_6ecb", "pub_tri1", 25.15),
            ("maker_blockzen", "pub_tri1", 24.62),
            ("maker_wilbrr", "pub_tri1", 24.08),
            ("maker_metric", "pub_bal_dai", 21.58),
            ("maker_b405", "pub_tri1", 21.56),
            ("maker_elzorro", "pub_tri1", 20.45),
            ("maker_metric", "pub_tri1", 19.22),
            ("maker_goliath", "pub_v4_a", 18.82),
            ("maker_goliath", "pub_v4_b", 18.82),
            ("maker_wilbrr", "pub_v4_a", 18.66),
            ("maker_wilbrr", "pub_v4_b", 18.66),
            ("maker_2086", "pub_v4_a", 18.19),
            ("maker_2086", "pub_v4_b", 18.19),
            ("maker_7704", "pub_tri1", 17.91),
            ("maker_blockzen", "pub_v4_a", 17.90),
            ("maker_blockzen", "pub_v4_b", 17.90),
            ("v4_maker_d0a8", "pub_tri1", 17.81),
            ("v4_maker_b0fc", "pub_tri1", 17.09),
            ("maker_5cdb", "pub_v4_a", 16.12),
            ("maker_5cdb", "pub_v4_b", 16.12),
            ("v4_maker_1998", "pub_v4_a", 15.61),
            ("v4_maker_1998", "pub_v4_b", 15.61),
            ("v4_maker_a313", "pub_v4_a", 15.45),
            ("v4_maker_a313", "pub_v4_b", 15.45),
            ("maker_metric", "pub_4d1a", 15.31),
            ("maker_goliath", "pub_tri2", 10.83),
            ("maker_wilbrr", "pub_tri2", 9.01),
        ];
        let mut goliath_tri2_idx = -1i32;
        let mut wilbrr_tri2_idx = -1i32;
        for (i, &(a, b, spread)) in h2_7105.iter().enumerate() {
            let idx = cands_7105.len() as i32;
            if a == "maker_goliath" && b == "pub_tri2" {
                goliath_tri2_idx = idx;
            } else if a == "maker_wilbrr" && b == "pub_tri2" {
                wilbrr_tri2_idx = idx;
            }
            let mut ks = [a, b];
            ks.sort_unstable();
            cands_7105.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h2_7105_{i}_a"), format!("h2_7105_{i}_b")],
                pool_set_key: format!("{}|{}", ks[0], ks[1]),
                spread_bps: spread,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        let out_7105 = select_r3a_seats(&cands_7105, &cfg_28);
        assert_eq!(out_7105.selected_indices.len(), 28);
        assert!(
            out_7105.selected_indices.contains(&goliath_tri2_idx),
            "C14.4 MUST preserve Goliath:USDT -> Curve Tricrypto2 in Top-28 on 26737105"
        );
        assert!(
            out_7105.selected_indices.contains(&wilbrr_tri2_idx),
            "C14.4 MUST preserve Wilbrr:USDT -> Curve Tricrypto2 in Top-28 on 26737105"
        );

        // -------------------------------------------------------------------------
        // Part 2: Exact `26738063 seq=1688` (after V4:0xdd5d repricing) geometry:
        //   - 25 crowded 3-hop cycles on 2 pairs -> capped to 4; plus 3 diverse 3-hops -> 7 h3 seats
        //   - 18 Cartesian `6 makers × {pub_tri2, pub_v4_b5af, pub_v4_cb81}` 2-hop cycles
        //   - Active maker `maker_blockzen` has 6 distinct public unwinds (`pub_tri2`, `pub_v4_b5af`,
        //     `pub_v4_cb81`, `pub_ba9a`, `pub_9255`, and 6th unwind `pub_11b8` @ 2.463 bps = WOULD_LAND!)
        //   - Plus lower-spread diverse makers (`maker_fe00`, `maker_973f`) at 1.77..2.27 bps that
        //     previously stole Pass-1 seats when symmetric `cap2 = 4` deferred Blockzen's 5th/6th!
        //   - C14.4 novel-unwind cap (`4` Cartesian / `6` novel) MUST seat `maker_blockzen|pub_11b8`
        //     directly in Top-28 while holding Cartesian `pub_v4_b5af` & `pub_v4_cb81` at `4`!
        // -------------------------------------------------------------------------
        let mut cands_8063: Vec<R3aSeatCandidateInput> = Vec::new();
        for i in 0..12usize {
            cands_8063.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("b63_3a_{i}_0"), format!("b63_3a_{i}_1"), format!("b63_3a_{i}_2")],
                pool_set_key: format!("maker_x_{i:02}|pool_23dd|pool_fb17"),
                spread_bps: 17.89 - i as f64 * 0.2,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        for i in 0..13usize {
            cands_8063.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("b63_3b_{i}_0"), format!("b63_3b_{i}_1"), format!("b63_3b_{i}_2")],
                pool_set_key: format!("maker_y_{i:02}|pool_ef69|pool_fb17"),
                spread_bps: 16.99 - i as f64 * 0.2,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        // 3 diverse 3-hop cycles (7 total 3-hop seats -> 21 seats for 2-hops)
        for (i, psk, sp) in [
            (0, "maker_blockzen|pool_3eb3|pub_tri2", 4.795),
            (1, "maker_elzorro|pool_3eb3|pub_tri2", 4.206),
            (2, "maker_elzorro|pool_128e|pub_tri2", 4.156),
        ] {
            cands_8063.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("b63_3d_{i}_0"), format!("b63_3d_{i}_1"), format!("b63_3d_{i}_2")],
                pool_set_key: psk.into(),
                spread_bps: sp,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        let h2_8063: Vec<(&str, &str, f64)> = vec![
            ("maker_blockzen", "pub_tri2", 4.795),
            ("maker_blockzen", "pub_v4_b5af", 4.745),
            ("maker_blockzen", "pub_v4_cb81", 4.695),
            ("maker_elzorro", "pub_tri2", 4.206),
            ("maker_elzorro", "pub_v4_b5af", 4.156),
            ("maker_elzorro", "pub_v4_cb81", 4.106),
            ("maker_goliath", "pub_tri2", 3.592),
            ("maker_goliath", "pub_v4_b5af", 3.542),
            ("maker_goliath", "pub_v4_cb81", 3.492),
            ("maker_wilbrr", "pub_tri2", 3.137),
            ("maker_bebop", "pub_tri2", 3.120),
            ("maker_wilbrr", "pub_v4_b5af", 3.087),
            ("maker_bebop", "pub_v4_b5af", 3.070),
            ("v4_maker_c646", "pub_tri2", 3.038),
            ("maker_wilbrr", "pub_v4_cb81", 3.037),
            ("maker_bebop", "pub_v4_cb81", 3.020),
            ("v4_maker_c646", "pub_v4_b5af", 2.988),
            ("v4_maker_c646", "pub_v4_cb81", 2.938),
            ("maker_blockzen", "pub_ba9a", 2.911),
            ("maker_goliath", "pub_d756", 2.721),
            ("maker_goliath", "pub_7516", 2.721),
            ("maker_blockzen", "pub_9255", 2.662),
            ("maker_elzorro", "pub_67d1", 2.537),
            ("maker_blockzen", "pub_11b8", 2.463), // 6th Blockzen unwind (+11.0 uE WOULD_LAND!)
            ("maker_goliath", "pub_5506", 2.430),
            ("maker_blockzen", "pub_414e", 2.413),
            ("maker_elzorro", "pub_ba9a", 2.322),
            ("maker_fe00", "pub_67d1", 2.274),
            ("maker_fe00", "pub_b40e", 1.798),
            ("maker_fe00", "pub_c080", 1.798),
            ("maker_fe00", "pub_6fcb", 1.798),
            ("maker_973f", "pub_67d1", 1.774),
        ];
        let mut blockzen_11b8_idx = -1i32;
        for (i, &(a, b, spread)) in h2_8063.iter().enumerate() {
            let idx = cands_8063.len() as i32;
            if a == "maker_blockzen" && b == "pub_11b8" {
                blockzen_11b8_idx = idx;
            }
            let mut ks = [a, b];
            ks.sort_unstable();
            cands_8063.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("h2_8063_{i}_a"), format!("h2_8063_{i}_b")],
                pool_set_key: format!("{}|{}", ks[0], ks[1]),
                spread_bps: spread,
                capacity_weth: zero.clone(),
                pre_filter_reason: None,
            });
        }
        assert!(blockzen_11b8_idx >= 0);

        let out_8063 = select_r3a_seats(&cands_8063, &cfg_28);
        assert_eq!(out_8063.selected_indices.len(), 28);
        assert!(
            out_8063.selected_indices.contains(&blockzen_11b8_idx),
            "C14.4 MUST seat Blockzen + 0x11b8 (6th distinct unwind) in Top-28 on 26738063 seq=1688!"
        );
        assert_eq!(out_8063.filter_reasons[blockzen_11b8_idx as usize], None);

        // Cartesian repeats (`pub_v4_b5af` & `pub_v4_cb81` paired with already-seated makers)
        // MUST remain strictly capped at `MAX_2HOP_SEATS_PER_POOL` (4)!
        let b5af_count = out_8063
            .selected_indices
            .iter()
            .filter(|&&idx| {
                cands_8063[idx as usize].edge_ids.len() == 2
                    && cands_8063[idx as usize].pool_set_key.contains("pub_v4_b5af")
            })
            .count();
        let cb81_count = out_8063
            .selected_indices
            .iter()
            .filter(|&&idx| {
                cands_8063[idx as usize].edge_ids.len() == 2
                    && cands_8063[idx as usize].pool_set_key.contains("pub_v4_cb81")
            })
            .count();
        assert_eq!(b5af_count, MAX_2HOP_SEATS_PER_POOL);
        assert_eq!(cb81_count, MAX_2HOP_SEATS_PER_POOL);

        // D1-F invariance check under extreme capacity perturbation!
        let perturbed_8063: Vec<R3aSeatCandidateInput> = cands_8063
            .iter()
            .enumerate()
            .map(|(i, c)| R3aSeatCandidateInput {
                capacity_weth: if i.is_multiple_of(2) {
                    BigUint::from(u128::MAX)
                } else {
                    BigUint::from(1u32)
                },
                ..c.clone()
            })
            .collect();
        let cfg_cap_on = R3aSeatSelectionConfig {
            has_capacity: true,
            ..cfg_28
        };
        assert_eq!(
            select_r3a_seats(&perturbed_8063, &cfg_cap_on),
            out_8063,
            "C14.4 refined 2-hop diversity cap MUST preserve D1-F zero-capacity invariance"
        );
    }

    #[test]
    fn c14_3_two_hop_diversity_preserves_d1_f_zero_capacity_invariant() {
        let mut base: Vec<R3aSeatCandidateInput> = Vec::new();
        // Multi-maker crowded 2-hop pools + exact spread ties + crowded 3-hop pairs
        for i in 0..10usize {
            base.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("c3_{i}_a"), format!("c3_{i}_b"), format!("c3_{i}_c")],
                pool_set_key: format!("maker_0|pool_leaf_{i:02}|pool_usds"),
                spread_bps: 80.0 - (i / 2) as f64,
                capacity_weth: BigUint::from(0u32),
                pre_filter_reason: None,
            });
        }
        for i in 0..10usize {
            base.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("t1_{i}_a"), format!("t1_{i}_b")],
                pool_set_key: format!("maker_{i:02}|pub_tri1"),
                spread_bps: 50.0 - (i / 2) as f64,
                capacity_weth: BigUint::from(0u32),
                pre_filter_reason: None,
            });
        }
        for i in 0..8usize {
            base.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("v4a_{i}_a"), format!("v4a_{i}_b")],
                pool_set_key: format!("maker_{i:02}|pub_v4_a"),
                spread_bps: 40.0 - (i / 2) as f64,
                capacity_weth: BigUint::from(0u32),
                pre_filter_reason: None,
            });
        }
        for i in 0..8usize {
            base.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("v4b_{i}_a"), format!("v4b_{i}_b")],
                pool_set_key: format!("maker_{i:02}|pub_v4_b"),
                spread_bps: 40.0 - (i / 2) as f64,
                capacity_weth: BigUint::from(0u32),
                pre_filter_reason: None,
            });
        }
        for i in 0..6usize {
            base.push(R3aSeatCandidateInput {
                edge_ids: vec![format!("t2_{i}_a"), format!("t2_{i}_b")],
                pool_set_key: format!("maker_{i:02}|pub_tri2"),
                spread_bps: 20.0 - (i / 2) as f64,
                capacity_weth: BigUint::from(0u32),
                pre_filter_reason: None,
            });
        }

        let inverted_huge: Vec<R3aSeatCandidateInput> = base
            .iter()
            .enumerate()
            .map(|(i, c)| R3aSeatCandidateInput {
                capacity_weth: if i < 20 {
                    BigUint::from(1u32)
                } else {
                    BigUint::from(u128::MAX)
                },
                ..c.clone()
            })
            .collect();
        let alternating_extreme: Vec<R3aSeatCandidateInput> = base
            .iter()
            .enumerate()
            .map(|(i, c)| R3aSeatCandidateInput {
                capacity_weth: if i.is_multiple_of(2) {
                    BigUint::from(u128::MAX)
                } else {
                    BigUint::from(0u32)
                },
                ..c.clone()
            })
            .collect();

        let synth_2hop_zero = R3aSeatCandidateInput {
            edge_ids: vec!["synth_h2_a".into(), "synth_h2_b".into()],
            pool_set_key: "maker_00|pub_tri1".into(),
            spread_bps: 5.0,
            capacity_weth: BigUint::from(0u32),
            pre_filter_reason: None,
        };
        let synth_2hop_max = R3aSeatCandidateInput {
            capacity_weth: BigUint::from(u128::MAX),
            ..synth_2hop_zero.clone()
        };

        for &max_cycles in &[3usize, 6, 12, 16, 28] {
            for with_inc in [false, true] {
                let inc_keys = if with_inc {
                    vec!["synth_h2_a->synth_h2_b".to_string()]
                } else {
                    Vec::new()
                };
                let cfg_off = R3aSeatSelectionConfig {
                    max_cycles,
                    distinct_scan_cap: 112,
                    has_capacity: false,
                    incumbent_route_keys: inc_keys.clone(),
                    synthesized_incumbent: with_inc.then(|| synth_2hop_zero.clone()),
                };
                let cfg_on = R3aSeatSelectionConfig {
                    max_cycles,
                    distinct_scan_cap: 112,
                    has_capacity: true,
                    incumbent_route_keys: inc_keys,
                    synthesized_incumbent: with_inc.then(|| synth_2hop_max.clone()),
                };
                let out_base = select_r3a_seats(&base, &cfg_off);
                let out_inv = select_r3a_seats(&inverted_huge, &cfg_on);
                let out_alt = select_r3a_seats(&alternating_extreme, &cfg_on);
                assert_eq!(
                    out_inv, out_base,
                    "D1-F violated under inverted huge capacity_weth + has_capacity=true (max_cycles={max_cycles}, with_inc={with_inc})"
                );
                assert_eq!(
                    out_alt, out_base,
                    "D1-F violated under alternating extreme capacity_weth (max_cycles={max_cycles}, with_inc={with_inc})"
                );
                if with_inc {
                    assert_eq!(
                        out_base.selected_indices[0], -1,
                        "pinned 2-hop incumbent must always occupy Seat #1 (max_cycles={max_cycles})"
                    );
                }
            }
        }
    }

    #[test]
    fn first_principles_lossless_bnb_exact_parity_vs_brute_oracle_and_speed() {
        // Tiny clean brute-force small-graph oracle validating our SINGLE closure engine across
        // 50 parallel pools/pair, disabled base slots, protocol reentry, mixed passive/active
        // roles, and 2..5-hop cycles!
        fn brute_oracle_cycles(
            base_edges: &[(u32, u32, u32, u32, u32, Option<(u32, u32)>)],
            is_proto: &[u8],
            overlays: &[(u32, bool, u32, u32, u8)],
            funding_tok: u32,
            min_spread_bps: u64,
            max_hops: usize,
            allow_protocol_repeats: bool,
            required_role_mask: u8,
        ) -> HashSet<Vec<usize>> {
            let mut ov_map: HashMap<usize, (bool, u32, u32, u8)> = HashMap::new();
            for &(idx, active, num, den, role) in overlays {
                ov_map.insert(idx as usize, (active, num, den, role));
            }
            struct EffEdge {
                slot: usize,
                from: u32,
                to: u32,
                pool: u32,
                is_proto: bool,
                num: BigUint,
                den: BigUint,
                role: u8,
            }
            let mut eff: Vec<EffEdge> = Vec::new();
            let mut out_adj: HashMap<u32, Vec<usize>> = HashMap::new();
            for (slot, e) in base_edges.iter().enumerate() {
                let (active, num, den, role) = match ov_map.get(&slot) {
                    Some(&(a, n, d, r)) => (a, n, d, r),
                    None => (e.5.is_some(), e.3, e.4, 0u8),
                };
                if !active {
                    continue;
                }
                let idx = eff.len();
                out_adj.entry(e.0).or_default().push(idx);
                eff.push(EffEdge {
                    slot,
                    from: e.0,
                    to: e.1,
                    pool: e.2,
                    is_proto: is_proto[slot] != 0,
                    num: BigUint::from(num),
                    den: BigUint::from(den),
                    role,
                });
            }
            let threshold = BigUint::from(10_000u64 + min_spread_bps);
            let mut out = HashSet::new();
            #[allow(clippy::too_many_arguments)]
            fn rec(
                eff: &[EffEdge],
                out_adj: &HashMap<u32, Vec<usize>>,
                start_tok: u32,
                curr_tok: u32,
                max_hops: usize,
                threshold: &BigUint,
                allow_proto: bool,
                req_mask: u8,
                path: &mut Vec<usize>,
                pools: &mut Vec<u32>,
                role_mask: u8,
                num: &BigUint,
                den: &BigUint,
                out: &mut HashSet<Vec<usize>>,
            ) {
                if path.len() >= 2
                    && curr_tok == start_tok
                    && (role_mask & req_mask) == req_mask
                    && num * 10_000u32 > den * threshold
                {
                    // Enforce strict simple/protocol-repeat rule on rotated path starting at funding_tok.
                    let mut seen: HashMap<u32, usize> = HashMap::new();
                    let mut ok = true;
                    for (pos, &ei) in path.iter().enumerate() {
                        let tok = eff[ei].from;
                        if let std::collections::hash_map::Entry::Vacant(entry) = seen.entry(tok) {
                            entry.insert(pos);
                        } else {
                            if !allow_proto || pos == 0 || !eff[path[pos - 1]].is_proto {
                                ok = false;
                                break;
                            }
                            let cnt = path.iter().filter(|&&x| eff[x].from == tok).count();
                            if cnt > 2 {
                                ok = false;
                                break;
                            }
                        }
                    }
                    if ok {
                        out.insert(path.iter().map(|&ei| eff[ei].slot).collect());
                    }
                }
                if path.len() >= max_hops {
                    return;
                }
                let Some(nexts) = out_adj.get(&curr_tok) else {
                    return;
                };
                for &ei in nexts {
                    let e = &eff[ei];
                    if e.from == e.to || pools.contains(&e.pool) {
                        continue;
                    }
                    if !allow_proto && path.iter().any(|&pi| eff[pi].from == e.to && e.to != start_tok) {
                        continue;
                    }
                    let nn = num * &e.num;
                    let nd = den * &e.den;
                    path.push(ei);
                    pools.push(e.pool);
                    rec(
                        eff,
                        out_adj,
                        start_tok,
                        e.to,
                        max_hops,
                        threshold,
                        allow_proto,
                        req_mask,
                        path,
                        pools,
                        role_mask | e.role,
                        &nn,
                        &nd,
                        out,
                    );
                    pools.pop();
                    path.pop();
                }
            }
            let one = BigUint::from(1u32);
            let mut path = Vec::new();
            let mut pools = Vec::new();
            rec(
                &eff,
                &out_adj,
                funding_tok,
                funding_tok,
                max_hops,
                &threshold,
                allow_protocol_repeats,
                required_role_mask,
                &mut path,
                &mut pools,
                0,
                &one,
                &one,
                &mut out,
            );
            out
        }

        let tokens = ["WETH", "USDC", "DAI", "USDT", "sUSDC", "T5"];
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut is_proto: Vec<u8> = Vec::new();
        let mut pid = 0u32;

        // 50 parallel pools WETH -> USDC (lossless: zero pair-edge cap!)
        for k in 0..50u32 {
            let rate = 10_050 - k; // 10050 down to 10001
            edges.push((0, 1, pid, rate, 10_000, Some((rate, 10_000))));
            is_proto.push(0);
            pid += 1;
        }
        // 12 parallel pools USDC -> DAI and DAI -> WETH
        for k in 0..12u32 {
            edges.push((1, 2, pid, 10_010 - k, 10_000, Some((10_010 - k, 10_000))));
            is_proto.push(0);
            pid += 1;
            edges.push((2, 0, pid, 10_010 - k, 10_000, Some((10_010 - k, 10_000))));
            is_proto.push(0);
            pid += 1;
        }
        // ERC-4626 protocol reentry edges: USDC -> sUSDC (swap), sUSDC -> USDC (protocol!)
        let e_usdc_susdc = edges.len();
        edges.push((1, 4, pid, 10_000, 10_000, Some((10_000, 10_000))));
        is_proto.push(0);
        pid += 1;
        let e_susdc_usdc = edges.len();
        edges.push((4, 1, pid, 10_020, 10_000, Some((10_020, 10_000))));
        is_proto.push(1);
        pid += 1;
        // 4-hop & 5-hop bridge via USDT (3) and T5 (5)
        let e_dai_usdt = edges.len();
        edges.push((2, 3, pid, 10_005, 10_000, Some((10_005, 10_000))));
        is_proto.push(0);
        pid += 1;
        let e_usdt_t5 = edges.len();
        edges.push((3, 5, pid, 10_005, 10_000, Some((10_005, 10_000))));
        is_proto.push(0);
        pid += 1;
        let e_t5_weth = edges.len();
        edges.push((5, 0, pid, 10_005, 10_000, Some((10_005, 10_000))));
        is_proto.push(0);
        pid += 1;
        // Overlay trigger edges: USDC -> WETH (slot idx) & DAI -> USDT override & disabled base slot 0!
        let ov_usdc_weth = edges.len();
        edges.push((1, 0, pid, 9_900, 10_000, Some((9_900, 10_000))));
        is_proto.push(0);
        pid += 1;

        let session = init_session(&edges, &tokens, pid, Some(&is_proto));
        let build_stats = session
            .build_frozen_closure_with_hops(&[0, 1, 2, 3, 4, 5], true, 5)
            .unwrap();
        assert_eq!(build_stats.total_paths as usize, edges.len());

        // Overlays: disable slot 0 (best WETH->USDC), boost ov_usdc_weth (+40 bps), boost e_usdc_susdc (+60 bps)
        let overlays = [
            (0u32, false, 1u32, 1u32, 0u8),
            (ov_usdc_weth as u32, true, 10_040u32, 10_000u32, 1u8),
            (e_usdc_susdc as u32, true, 10_060u32, 10_000u32, 1u8),
            (e_dai_usdt as u32, true, 10_050u32, 10_000u32, 1u8),
        ];

        let closure_out = run_closure_overlay(&session, &overlays, &[0], false, 20.0, 5.0, true, 1);
        let oracle_set = brute_oracle_cycles(&edges, &is_proto, &overlays, 0, 20, 5, true, 1);

        let closure_set: HashSet<Vec<usize>> = closure_out.iter().map(|c| c.0.clone()).collect();
        assert!(!closure_set.is_empty());
        assert!(closure_set.iter().all(|p| !p.contains(&0)));
        assert!(closure_set.contains(&vec![49, ov_usdc_weth]));
        assert!(closure_set.contains(&vec![1, e_usdc_susdc, e_susdc_usdc, ov_usdc_weth]));
        assert!(closure_set
            .iter()
            .any(|p| p.len() == 5 && p.contains(&e_usdt_t5) && p.contains(&e_t5_weth)));
        assert_eq!(
            closure_set, oracle_set,
            "First-Principles Lossless B&B must achieve 100.00% exact set parity with brute-force oracle"
        );

        // 2. Passive overlay (`role = 2`) with LOWER slot index than active overlay (`role = 1`)
        //    under BOTH `required_role_mask = 1` and `required_role_mask = 3`.
        let mixed_overlays = [
            (1u32, true, 10_055u32, 10_000u32, 2u8),
            (2u32, true, 10_045u32, 10_000u32, 2u8),
            (ov_usdc_weth as u32, true, 10_030u32, 10_000u32, 1u8),
        ];
        let m_indices: Vec<u32> = mixed_overlays.iter().map(|o| o.0).collect();
        let m_has_value: Vec<u8> = mixed_overlays.iter().map(|o| u8::from(o.1)).collect();
        let m_val_float: Vec<f64> = mixed_overlays
            .iter()
            .map(|o| o.2 as f64 / o.3 as f64)
            .collect();
        let m_quote_float = m_val_float.clone();
        let m_role_mask: Vec<u8> = mixed_overlays.iter().map(|o| o.4).collect();
        let m_word_specs: Vec<_> = mixed_overlays
            .iter()
            .map(|o| (o.2, o.3, Some((o.2, o.3))))
            .collect();
        let (m_words, m_offsets) = pack_u32_words(&m_word_specs);

        for req_mask in [1u8, 3u8] {
            let mut c_set: HashSet<Vec<usize>> = HashSet::new();
            session
                .enumerate_with_frozen_closure_slices(
                    CompactJointOverlaySlices {
                        indices: &m_indices,
                        has_value: &m_has_value,
                        val_float: &m_val_float,
                        quote_float: &m_quote_float,
                        bigint_words: &m_words,
                        bigint_offsets: &m_offsets,
                        signal_buys: &[],
                        signal_sells: &[],
                        funding_tokens: &[0],
                        funding_empty: false,
                        min_spread_bps: 20.0,
                        max_hops: 4.0,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: false,
                        max_prefix_drawdown_bps: 100.0,
                        hop_tokens_per_step: 0.0,
                        deadline_at_ms: f64::INFINITY,
                        threads: 2,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        max_results: None,
                        require_overlay_edge: true,
                        overlay_role_mask: Some(&m_role_mask),
                        required_role_mask: req_mask,
                        cancel_flag: None,
                    },
                    |path, _, _| {
                        c_set.insert(path.to_vec());
                        Ok(())
                    },
                )
                .unwrap();

            let d_set = brute_oracle_cycles(&edges, &is_proto, &mixed_overlays, 0, 20, 4, true, req_mask);
            assert!(!c_set.is_empty(), "req_mask={req_mask} must find cycles");
            assert!(
                c_set.contains(&vec![1, ov_usdc_weth]),
                "req_mask={req_mask} must find passive(lower idx) + active(higher idx) cycle"
            );
            assert_eq!(
                c_set, d_set,
                "req_mask={req_mask}: anchor_role_bit optimization must preserve 100.00% exact parity with brute-force oracle"
            );
        }
    }

    #[test]
    fn p0_05_single_thread_closure_build_and_query_execute_strictly_on_shared_hot_pool() {
        let tokens = ["WETH", "USDC", "DAI"];
        let edges = vec![
            (0u32, 1u32, 0u32, 10_000u32, 10_000u32, Some((10_000u32, 10_000u32))),
            (1u32, 2u32, 1u32, 10_000u32, 10_000u32, Some((10_000u32, 10_000u32))),
            (2u32, 0u32, 2u32, 10_500u32, 10_000u32, Some((10_500u32, 10_000u32))),
        ];
        let session = init_session(&edges, &tokens, 3, None);

        // Invoke build + single-thread (`threads: 1`) query from an external OS thread
        // ("napi-async-caller") — BOTH MUST execute on `mev-hot-*`, NEVER on the caller thread!
        let handle = std::thread::Builder::new()
            .name("napi-async-caller".to_string())
            .spawn(move || {
                let build_stats = session
                    .build_frozen_closure_with_hops(&[0, 1], false, 3)
                    .unwrap();
                assert_eq!(build_stats.total_paths as usize, 3);
                let build_thread = LAST_CLOSURE_BUILD_THREAD
                    .get()
                    .unwrap()
                    .lock()
                    .unwrap()
                    .clone();
                assert!(
                    build_thread.starts_with("mev-hot-"),
                    "closure build must execute on mev-hot-* (NOT caller thread), got {build_thread}"
                );

                let (ov_words, ov_offs) = pack_u32_words(&[(11_000, 10_000, Some((11_000, 10_000)))]);
                let ov_idx = [0u32];
                let ov_has = [1u8];
                let ov_vf = [1.10f64];
                let ov_qf = [1.10f64];
                let mut found = 0usize;
                let stats = session
                    .enumerate_with_frozen_closure_slices(
                        CompactJointOverlaySlices {
                            indices: &ov_idx,
                            has_value: &ov_has,
                            val_float: &ov_vf,
                            quote_float: &ov_qf,
                            bigint_words: &ov_words,
                            bigint_offsets: &ov_offs,
                            signal_buys: &[],
                            signal_sells: &[],
                            funding_tokens: &[0],
                            funding_empty: false,
                            hop_tokens_per_step: 1.0,
                            min_spread_bps: 10.0,
                            max_hops: 3.0,
                            max_prefix_drawdown_bps: 5000.0,
                            prefix_pruning_enabled: true,
                            allow_repeated_pools: false,
                            allow_repeated_tokens: false,
                            allow_protocol_repeats: false,
                            deadline_at_ms: f64::INFINITY,
                            threads: 1,
                            memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                            max_results: Some(16),
                            require_overlay_edge: true,
                            overlay_role_mask: None,
                            required_role_mask: 0, cancel_flag: None,
                        },
                        |_path, _, _| {
                            found += 1;
                            Ok(())
                        },
                    )
                    .unwrap();
                assert!(found >= 1 && stats.closed >= 1.0);
                let query_thread = LAST_CLOSURE_QUERY_THREAD
                    .get()
                    .unwrap()
                    .lock()
                    .unwrap()
                    .clone();
                assert!(
                    query_thread.starts_with("mev-hot-"),
                    "threads=1 closure query must execute on mev-hot-* (NOT caller thread), got {query_thread}"
                );
            })
            .unwrap();
        handle.join().unwrap();
    }

    #[test]
    fn p0_c7_4hop_erc4626_protocol_repeat_survives_skip_base_scan_mega_in_ov() {
        // Construct a graph that forces `prepare_4hop_group` into BOTH `skip_base_scan == true`
        // (`need_proto_cover == false`) AND `ub2_u.mega_in_ov` (`in_deg(m2) > 256`):
        // - u = 0 (WETH, funding), v = 1 (vault share, dense-out hub), m2 = 2 (mega-hub, in_deg > 256)
        // - e0 (0 -> 1): non-protocol overlay (g.any_proto == false), base 0.90 -> overlay 1.01
        // - e1 (1 -> 0): ERC-4626 protocol base edge (`is_protocol == true`), rate 1.01
        // - e2 (0 -> 2): non-protocol base edge, rate 1.01
        // - e3 (2 -> 0): non-protocol overlay in `mega_in_ov`, base 0.50 -> overlay 1.02
        // - 270 low-rate filler tokens 3..273 with `v -> t` (0.10) and `t -> m2` (0.10) so:
        //   * `v` is a dense-out hub, `in_deg(m2) = 271 > 256`,
        //   * base-only `ub3_any(v -> u)` <= 1.01*1.01*0.50 = 0.51 < 1.001 (`skip_base_scan = true`, `need_proto_cover = false`),
        //   * avoiding `m1 == u`, `base_ub2(v -> m2, forbid=u)` = 0.01 -> `1.01 * 0.01 * 1.02 = 0.0103 < 1.001`!
        // Before P0-C7, `forbid_u_m1 = u` erroneously pruned the legitimate 4-hop ERC-4626 cycle
        // `[e0, e1, e2, e3]` (`0 -> 1 -proto-> 0 -> 2 -> 0`, net ratio ~1.0509)!
        let n_fillers = 270usize;
        let n_tokens = 3 + n_fillers;
        let token_owned: Vec<String> = (0..n_tokens).map(|i| format!("T{i}")).collect();
        let token_refs: Vec<&str> = token_owned.iter().map(String::as_str).collect();

        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut is_proto: Vec<u8> = Vec::new();
        let mut pool_id = 1u32;

        // e0: u(0) -> v(1), non-protocol
        let e0 = edges.len();
        edges.push((0, 1, pool_id, 900, 1000, Some((900, 1000))));
        is_proto.push(0);
        pool_id += 1;

        // e1: v(1) -> u(0), ERC-4626 protocol edge!
        let e1 = edges.len();
        edges.push((1, 0, pool_id, 1010, 1000, Some((1010, 1000))));
        is_proto.push(1);
        pool_id += 1;

        // e2: u(0) -> m2(2), non-protocol
        let e2 = edges.len();
        edges.push((0, 2, pool_id, 1010, 1000, Some((1010, 1000))));
        is_proto.push(0);
        pool_id += 1;

        // e3: m2(2) -> u(0), non-protocol (low base rate 0.50 -> boosted to 1.02 in overlay)
        let e3 = edges.len();
        edges.push((2, 0, pool_id, 500, 1000, Some((500, 1000))));
        is_proto.push(0);
        pool_id += 1;

        // Filler edges making `v` dense-out and `m2` a mega-hub (`in_deg(m2) > 256`).
        for t in 3..(n_tokens as u32) {
            edges.push((1, t, pool_id, 100, 1000, Some((100, 1000))));
            is_proto.push(0);
            pool_id += 1;
            edges.push((t, 2, pool_id, 100, 1000, Some((100, 1000))));
            is_proto.push(0);
            pool_id += 1;
        }

        let session = init_session(&edges, &token_refs, pool_id + 1, Some(&is_proto));
        session
            .build_frozen_closure_with_hops(&[0, 1, 2], true, 3)
            .unwrap();

        let overlays = [
            (e0 as u32, true, 1010u32, 1000u32, 1u8),
            (e3 as u32, true, 1020u32, 1000u32, 1u8),
        ];

        // With `allow_protocol_repeats = true`, the 4-hop ERC-4626 protocol-repeat cycle MUST survive!
        let found = run_closure_overlay(&session, &overlays, &[0], false, 10.0, 4.0, true, 1);
        assert!(
            found.iter().any(|(path, _, _)| {
                path.len() == 4
                    && path.contains(&e0)
                    && path.contains(&e1)
                    && path.contains(&e2)
                    && path.contains(&e3)
            }),
            "P0-C7: 4-hop ERC-4626 protocol-repeat cycle [e0,e1,e2,e3] must survive skip_base_scan + mega_in_ov; got {found:?}"
        );

        // With `allow_protocol_repeats = false`, repeated token `u=0` MUST be rejected!
        let disallowed = run_closure_overlay(&session, &overlays, &[0], false, 10.0, 4.0, false, 1);
        assert!(
            !disallowed
                .iter()
                .any(|(path, _, _)| path.len() == 4 && path.contains(&e1)),
            "4-hop protocol-repeat cycle must be excluded when allow_protocol_repeats=false"
        );

        // Mirror case: e1 is non-protocol, e3 (`m2 -ov-> u` in mega_in_ov) IS a protocol edge ->
        // rotated cycle `[e2, e3, e0, e1]` (entering repeated `u` via protocol `e3`) MUST ALSO survive!
        let mut is_proto_e3 = vec![0u8; edges.len()];
        is_proto_e3[e3] = 1;
        let session_e3 = init_session(&edges, &token_refs, pool_id + 1, Some(&is_proto_e3));
        session_e3
            .build_frozen_closure_with_hops(&[0, 1, 2], true, 3)
            .unwrap();
        let found_e3 = run_closure_overlay(&session_e3, &overlays, &[0], false, 10.0, 4.0, true, 1);
        assert!(
            found_e3.iter().any(|(path, _, _)| {
                path.len() == 4
                    && path.contains(&e0)
                    && path.contains(&e1)
                    && path.contains(&e2)
                    && path.contains(&e3)
            }),
            "P0-C7: 4-hop protocol-repeat cycle entered via protocol mega_in_ov edge e3 must survive; got {found_e3:?}"
        );
    }

    #[test]
    fn cancel_flag_aborts_immediately_and_self_heal_refreshes_closure_bounds() {
        // 0 -> 1 (stale 10x base edge slot 0), 0 -> 1 (healthy 1.01x slot 1), 1 -> 0 (1.0x slot 2).
        let edges = vec![
            (0, 1, 10, 10_000, 1_000, Some((10_000, 1_000))),
            (0, 1, 11, 1_010, 1_000, Some((1_010, 1_000))),
            (1, 0, 12, 1_000, 1_000, Some((1_000, 1_000))),
        ];
        let session = init_session(&edges, &["T0", "T1"], 20, None);
        session.build_frozen_closure_with_hops(&[0, 1], true, 3).unwrap();
        let t_before = session.frozen_closure().unwrap();
        let cyc_ub_before = t_before.pair_ub1(0, 1) * t_before.pair_ub1(1, 0);
        assert_eq!(t_before.span_edges(t_before.pair_span(0, 1).unwrap())[0].edge_idx, 0);
        // Downward self-heal patch on slot 0 (10x -> 0.9x) MUST drop cycle ub & re-rank slot 1 first!
        let mut patched = HashMap::new();
        patched.insert(0u32, (BigUint::from(900u32), BigUint::from(1_000u32)));
        assert!(session.refresh_frozen_closure_with_self_heal(&HashSet::new(), &patched));
        let t_after = session.frozen_closure().unwrap();
        let cyc_ub_after = t_after.pair_ub1(0, 1) * t_after.pair_ub1(1, 0);
        assert!(cyc_ub_after < cyc_ub_before * 0.25, "expected cycle ub to drop from ~10x, got before={cyc_ub_before} after={cyc_ub_after}");
        assert_eq!(t_after.span_edges(t_after.pair_span(0, 1).unwrap())[0].edge_idx, 1);
        // Confirm cancel_flag aborts enumerate_with_frozen_closure_slices immediately with Err("cancelled").
        let cancel = AtomicBool::new(true);
        let (ov_w, ov_o) = pack_u32_words(&[(1_050, 1_000, Some((1_050, 1_000)))]);
        let res = session.enumerate_with_frozen_closure_slices(
            CompactJointOverlaySlices {
                indices: &[2], has_value: &[1], val_float: &[1.05], quote_float: &[1.05],
                bigint_words: &ov_w, bigint_offsets: &ov_o, signal_buys: &[], signal_sells: &[],
                funding_tokens: &[0], funding_empty: false, min_spread_bps: 1.0, max_hops: 4.0,
                allow_repeated_pools: false, allow_repeated_tokens: false, allow_protocol_repeats: true,
                prefix_pruning_enabled: false, max_prefix_drawdown_bps: 0.0, hop_tokens_per_step: 8.0,
                deadline_at_ms: f64::INFINITY, threads: 1, memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                max_results: Some(32), require_overlay_edge: true, overlay_role_mask: None,
                required_role_mask: 0, cancel_flag: Some(&cancel),
            },
            |_, _, _| Ok(()),
        );
        assert_eq!(res.unwrap_err(), "cancelled");
    }

    #[test]
    fn u3_1_deep_target_bounds_reused_tl_buffers_bit_identical_bounds_and_5_6_hop_cycles() {
        // 10-token graph with multiple profitable 5-hop and 6-hop cycles (both base and overlay).
        let tokens = ["T0", "T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9"];
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut pool_id = 1u32;

        // 5-hop cycle: 0 -> 1 -> 2 -> 3 -> 4 -> 0
        for &(u, v, n) in &[
            (0u32, 1u32, 1_010u32),
            (1, 2, 1_015),
            (2, 3, 1_020),
            (3, 4, 1_012),
            (4, 0, 1_018),
        ] {
            edges.push((u, v, pool_id, n, 1_000, Some((n, 1_000))));
            pool_id += 1;
        }
        // Second 5-hop variant via alternate pool on 2 -> 3 and 4 -> 0
        edges.push((2, 3, pool_id, 1_025, 1_000, Some((1_025, 1_000))));
        pool_id += 1;
        edges.push((4, 0, pool_id, 1_008, 1_000, Some((1_008, 1_000))));
        pool_id += 1;

        // 6-hop cycle: 0 -> 5 -> 6 -> 7 -> 8 -> 9 -> 0
        for &(u, v, n) in &[
            (0u32, 5u32, 1_005u32),
            (5, 6, 1_012),
            (6, 7, 1_014),
            (7, 8, 1_016),
            (8, 9, 1_018),
            (9, 0, 1_022),
        ] {
            edges.push((u, v, pool_id, n, 1_000, Some((n, 1_000))));
            pool_id += 1;
        }
        // Cross links so ub3 and ub4 have rich non-trivial values across all 10 tokens
        for &(u, v, n) in &[
            (1u32, 6u32, 1_004u32),
            (6, 3, 1_009),
            (5, 2, 1_007),
            (7, 4, 1_011),
            (8, 4, 1_013),
            (9, 1, 1_003),
        ] {
            edges.push((u, v, pool_id, n, 1_000, Some((n, 1_000))));
            pool_id += 1;
        }

        let session = init_session(&edges, &tokens, pool_id + 1, None);
        session
            .build_frozen_closure_with_hops(&[0, 1, 5], true, 5)
            .unwrap();
        let table = session.frozen_closure().unwrap();
        let n = table.tokens_len;

        let empty_groups: Vec<OverlayPairGroup> = Vec::new();
        let empty_group_by_pair: FxHashMap<u64, usize> = FxHashMap::default();
        let empty_in_ov: FxHashMap<u32, Vec<usize>> = FxHashMap::default();
        let empty_ov_max: FxHashMap<u32, f64> = FxHashMap::default();
        let deadline_hit = AtomicBool::new(false);
        let mem_limit_hit = AtomicBool::new(false);
        let mem_used = AtomicUsize::new(0);

        // Drain pools cleanly and compute cold reference `DeepTargetBounds` vs uncached brute-force reference.
        DEEP_BOUNDS_F64_POOL.with(|c| c.borrow_mut().clear());
        if let Some(shared) = DEEP_BOUNDS_F64_SHARED_POOL.get() {
            if let Ok(mut g) = shared.lock() {
                g.clear();
            }
        }
        let mut ref_bounds: Vec<(u32, Vec<u64>, Vec<u64>)> = Vec::new();
        for &target in &[0u32, 1u32, 5u32] {
            let ub2 = FrameUb2::build(
                &table,
                target,
                &empty_groups,
                &[],
                &empty_in_ov,
                &empty_ov_max,
                None,
                f64::INFINITY,
                &deadline_hit,
                None,
                &mem_used,
                64 * 1024 * 1024,
                &mem_limit_hit,
            )
            .expect("ub2");
            let (ref_u3, ref_u4_opt) = DeepTargetBounds::build_uncached_reference(
                &table,
                &ub2,
                &empty_groups,
                &empty_in_ov,
                true,
            );
            let ref_u4 = ref_u4_opt.expect("ref ub4");
            let d = DeepTargetBounds::build(
                &table,
                target,
                &ub2,
                &empty_groups,
                &empty_group_by_pair,
                &empty_in_ov,
                true,
                None,
                f64::INFINITY,
                &deadline_hit,
                None,
                &mem_used,
                64 * 1024 * 1024,
                &mem_limit_hit,
            )
            .expect("cold deep bounds");
            let ub3_bits: Vec<u64> = (0..n).map(|t| d.eff_ub3(&table, t as u32).to_bits()).collect();
            let ub4_bits: Vec<u64> = (0..n).map(|t| d.eff_ub4(&table, t as u32).to_bits()).collect();
            for t in 0..n {
                assert!(
                    d.eff_ub3(&table, t as u32) >= ref_u3[t],
                    "target {target} tok {t}: eff_ub3 < ref_ub3"
                );
                assert!(
                    d.eff_ub4(&table, t as u32) >= ref_u4[t],
                    "target {target} tok {t}: eff_ub4 < ref_ub4"
                );
            }
            assert!(ub3_bits.iter().any(|&b| b != 0), "expected non-zero ub3 for target {target}");
            assert!(ub4_bits.iter().any(|&b| b != 0), "expected non-zero ub4 for target {target}");
            ref_bounds.push((target, ub3_bits, ub4_bits));
        }

        // Poison the thread-local pool with dirty buffers of smaller, exact, and larger lengths
        // containing NaN, INFINITY, f64::MAX, -0.0, and arbitrary positive floats, and verify
        // `DeltaBuilder::promote_to_dense` reuses pooled capacity cleanly with bit-identical results!
        let live_n = table.live_tok_count();
        let mut big_dirty = vec![f64::NAN; live_n + 17];
        big_dirty[0] = f64::INFINITY;
        big_dirty[1] = -0.0_f64;
        big_dirty[2] = 987_654.321_f64;
        let poisoned_cap = big_dirty.capacity();
        DEEP_BOUNDS_F64_POOL.with(|c| {
            let mut pool = c.borrow_mut();
            pool.clear();
            pool.push(vec![f64::MAX; live_n.saturating_sub(3)]);
            pool.push(vec![-0.0_f64; live_n]);
            pool.push(big_dirty);
        });
        let mut saw_reused_poisoned_cap = false;
        {
            let mut db = DeltaBuilder::new();
            db.promote_to_dense(&table, &vec![0.0; live_n]);
            if let DeltaBuilder::Dense { ref live_vals, .. } = db {
                if live_vals.capacity() >= poisoned_cap {
                    saw_reused_poisoned_cap = true;
                }
                assert!(live_vals.as_slice().iter().all(|&v| v == 0.0));
            }
        }
        assert!(
            saw_reused_poisoned_cap,
            "expected DeltaBuilder::promote_to_dense to genuinely reuse pooled Vec<f64> capacity"
        );

        // Rebuild across multiple rounds so cached `BaseDeepTargetBounds` is exercised across frames!
        for _round in 0..3 {
            for (target, ref_ub3, ref_ub4) in &ref_bounds {
                let ub2 = FrameUb2::build(
                    &table,
                    *target,
                    &empty_groups,
                    &[],
                    &empty_in_ov,
                    &empty_ov_max,
                    None,
                    f64::INFINITY,
                    &deadline_hit,
                    None,
                    &mem_used,
                    64 * 1024 * 1024,
                    &mem_limit_hit,
                )
                .expect("ub2");
                let d = DeepTargetBounds::build(
                    &table,
                    *target,
                    &ub2,
                    &empty_groups,
                    &empty_group_by_pair,
                    &empty_in_ov,
                    true,
                    None,
                    f64::INFINITY,
                    &deadline_hit,
                    None,
                    &mem_used,
                    64 * 1024 * 1024,
                    &mem_limit_hit,
                )
                .expect("cached deep bounds");
                let got_ub3: Vec<u64> = (0..n).map(|t| d.eff_ub3(&table, t as u32).to_bits()).collect();
                let got_ub4: Vec<u64> = (0..n).map(|t| d.eff_ub4(&table, t as u32).to_bits()).collect();
                assert_eq!(
                    &got_ub3, ref_ub3,
                    "cached base deep bounds ub3 must be 100% bit-identical for target {target}"
                );
                assert_eq!(
                    &got_ub4, ref_ub4,
                    "cached base deep bounds ub4 must be 100% bit-identical for target {target}"
                );
            }
        }

        // End-to-end 5-hop & 6-hop cycle parity across cold vs warm/cached base bounds (1 thread & hot_pool_threads)!
        let run_overlay_threads = |threads: u32| -> Vec<(Vec<usize>, BigUint, BigUint)> {
            let indices = [0u32, 7u32];
            let has_value = [1u8, 1u8];
            let vf = [1.05f64, 1.05f64];
            let role_mask = [1u8, 1u8];
            let (words, offsets) = pack_u32_words(&[
                (1_050, 1_000, Some((1_050, 1_000))),
                (1_050, 1_000, Some((1_050, 1_000))),
            ]);
            let mut out = Vec::new();
            session
                .enumerate_with_frozen_closure_slices(
                    CompactJointOverlaySlices {
                        indices: &indices,
                        has_value: &has_value,
                        val_float: &vf,
                        quote_float: &vf,
                        bigint_words: &words,
                        bigint_offsets: &offsets,
                        signal_buys: &[],
                        signal_sells: &[],
                        funding_tokens: &[0],
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 6.0,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: false,
                        max_prefix_drawdown_bps: 100.0,
                        hop_tokens_per_step: 0.0,
                        deadline_at_ms: f64::INFINITY,
                        threads,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        max_results: Some(224),
                        require_overlay_edge: true,
                        overlay_role_mask: Some(&role_mask),
                        required_role_mask: 1,
                        cancel_flag: None,
                    },
                    |path, n, d| {
                        out.push((path.to_vec(), n.clone(), d.clone()));
                        Ok(())
                    },
                )
                .unwrap();
            out
        };
        DEEP_BOUNDS_F64_POOL.with(|c| c.borrow_mut().clear());
        let cold_cycles = run_overlay_threads(1);
        assert!(
            cold_cycles.iter().any(|(p, _, _)| p.len() == 5),
            "must discover 5-hop cycles"
        );
        assert!(
            cold_cycles.iter().any(|(p, _, _)| p.len() == 6),
            "must discover 6-hop cycles"
        );

        let warm_1t = run_overlay_threads(1);
        let warm_mt = run_overlay_threads(shared_flat_hot_pool().thread_count() as u32);
        assert_eq!(warm_1t, cold_cycles, "warm 1-thread 5–6 hop cycles must be bit-identical");
        assert_eq!(warm_mt, cold_cycles, "warm multi-thread 5–6 hop cycles must be bit-identical");
    }

    #[test]
    fn c8_fix3a_compact_live_tok_id_restores_dense_cap_32_on_70k_catalog() {
        // 70,000 interned tokens (> 65,536, where old `tokens_len`-indexed code forced `dense_cap = 0`!),
        // with only 120 live quoted tokens and 34 hubs having out_deg >= 16 and in_deg >= 16.
        let total_tokens = 70_000usize;
        let token_names: Vec<String> = (0..total_tokens).map(|i| format!("T{i}")).collect();
        let token_refs: Vec<&str> = token_names.iter().map(|s| s.as_str()).collect();
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut pool_id = 1u32;

        // 34 hubs (`0..34`) each with 20 outgoing and 20 incoming live edges to spoke tokens `34..120`
        // plus inter-hub ring links creating profitable 2..=6 hop cycles.
        for h in 0..34u32 {
            for k in 0..20u32 {
                let spoke = 34 + ((h * 3 + k) % 86);
                edges.push((h, spoke, pool_id, 1_002, 1_000, Some((1_002, 1_000))));
                pool_id += 1;
                edges.push((spoke, h, pool_id, 999, 1_000, Some((999, 1_000))));
                pool_id += 1;
            }
            let next_h = (h + 1) % 34;
            edges.push((h, next_h, pool_id, 1_005, 1_000, Some((1_005, 1_000))));
            pool_id += 1;
        }
        // Add an unquoted standby edge touching high-ID token `69_999` (no base edges for 69_999)
        let ov_in_edge = edges.len() as u32;
        edges.push((0, 69_999, pool_id, 1_000, 1_000, None));
        pool_id += 1;
        let ov_out_edge = edges.len() as u32;
        edges.push((69_999, 1, pool_id, 1_000, 1_000, None));
        pool_id += 1;

        let session = init_session(&edges, &token_refs, pool_id + 1, None);
        // `ov_in_edge` and `ov_out_edge` have `val == None` (`has_value == 0` in `init_session`),
        // so token `69_999` has ZERO base edges (`live_tok_id == u32::MAX`)!
        let hub_list: Vec<u32> = (0..34u32).collect();
        session
            .build_frozen_closure_with_hops(&hub_list, true, 5)
            .unwrap();
        let table = session.frozen_closure().unwrap();

        assert_eq!(table.tokens_len(), total_tokens);
        assert!(
            table.live_tok_count() <= 130,
            "expected compact live_tok_count <= 130, got {}",
            table.live_tok_count()
        );
        assert_eq!(
            table.dense_out_hub_count(),
            DENSE_HUB_INDEX_MAX_SLOTS,
            "Fix 3A must restore full dense_cap = 32 on 70k-token catalog!"
        );
        assert_eq!(table.live_tok_id(69_999), u32::MAX);
        assert_eq!(table.live_tok_id(50_000), u32::MAX);
        // Unquoted tokens must cleanly return None / 0.0 with zero OOB panics.
        assert!(table.pair_span(0, 69_999).is_none());
        assert!(table.pair_span(69_999, 0).is_none());
        assert_eq!(table.pair_ub1(0, 69_999), 0.0);
        assert_eq!(table.pair_ub1(69_999, 0), 0.0);
        let h0_in_slot = table.dense_in_slot_of(0);
        assert_ne!(h0_in_slot, u8::MAX);
        assert_eq!(table.dense_in_ub1_by_slot(h0_in_slot, 69_999), 0.0);

        // Now activate overlay edges through standby token `69_999` (`0 -ov-> 69_999 -ov-> 1 -> 2 -> 3 -> 0`, 5-hop,
        // and `0 -ov-> 69_999 -ov-> 1 -> 2 -> 3 -> 4 -> 0`, 6-hop) and verify 100% discovery!
        let (ov_words, ov_offsets) = pack_u32_words(&[
            (1_050, 1_000, Some((1_050, 1_000))),
            (1_050, 1_000, Some((1_050, 1_000))),
        ]);
        let mut found = Vec::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &[ov_in_edge, ov_out_edge],
                    has_value: &[1, 1],
                    val_float: &[1.05, 1.05],
                    quote_float: &[1.05, 1.05],
                    bigint_words: &ov_words,
                    bigint_offsets: &ov_offsets,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 6.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 500.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: shared_flat_hot_pool().thread_count() as u32,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    max_results: Some(224),
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&[1, 1]),
                    required_role_mask: 1,
                    cancel_flag: None,
                },
                |path, n, d| {
                    found.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();
        assert!(
            found.iter().any(|(p, _, _)| p.len() == 5
                && p.contains(&(ov_in_edge as usize))
                && p.contains(&(ov_out_edge as usize))),
            "5-hop cycle through overlay-only standby token (live_tok_id == MAX) must be found!"
        );
        assert!(
            found.iter().any(|(p, _, _)| p.len() == 6
                && p.contains(&(ov_in_edge as usize))
                && p.contains(&(ov_out_edge as usize))),
            "6-hop cycle through overlay-only standby token (live_tok_id == MAX) must be found!"
        );
    }

    #[test]
    fn c8_fix3c_delta_bounds_admissibility_mega_in_ov_p0_03_unvalued_proto_and_overlay_only() {
        // Construct a stress graph exercising EVERY critical Fix 3C soundness case simultaneously:
        // - Mega-hub `M = 1` with `in_deg(M) = 270 > MEGA_IN_OV_DEG_THRESHOLD (256)` so `M -ov-> U`
        //   enters `ub2.mega_in_ov` AND `M -ov-> X` puts `M` into `ub2.ov_patch`!
        // - Both precomputed hub target (`U = 0`) AND non-precomputed low-degree target (`U_nonpre = 280`).
        // - Unvalued P0-03 edge (`has_val == false`, `exact_only == true` / `f64::INFINITY` rate).
        // - Protocol-repeat edges (`is_protocol == true`) on 5-hop and 6-hop cycles (both entering
        //   and exiting repeated tokens) to verify Fix 3D `u2.get_avoiding(curr)` is 100% lossless!
        // - Overlay-only standby token (`T_ov_only = 295`, 0 base edges -> `live_tok_id == u32::MAX`).
        let num_tokens = 300usize;
        let token_names: Vec<String> = (0..num_tokens).map(|i| format!("T{i}")).collect();
        let token_refs: Vec<&str> = token_names.iter().map(|s| s.as_str()).collect();
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut is_proto: Vec<u8> = Vec::new();
        let mut pool_id = 1u32;

        let mut push_edge = |u: u32, v: u32, n: u32, d: u32, val: Option<(u32, u32)>, proto: bool| -> u32 {
            let id = edges.len() as u32;
            edges.push((u, v, pool_id, n, d, val));
            is_proto.push(u8::from(proto));
            pool_id += 1;
            id
        };

        // 270 base edges into Mega-hub `M = 1` (`in_deg(1) >= 270 > 256`) + chain precursors `k -> k+1`
        for src in 2u32..272u32 {
            push_edge(src, 1, 1_000, 1_000, Some((1_000, 1_000)), false);
            if src < 40 {
                push_edge(src + 1, src, 1_001, 1_000, Some((1_001, 1_000)), false);
            }
        }
        // Base paths around `U = 0`, `M = 1`, and non-precomputed target `U_np = 280`
        let e_m_to_u = push_edge(1, 0, 995, 1_000, Some((995, 1_000)), false);
        let e_m_to_unp = push_edge(1, 280, 990, 1_000, Some((990, 1_000)), false);
        let e_u_to_10 = push_edge(0, 10, 1_005, 1_000, Some((1_005, 1_000)), false);
        push_edge(10, 11, 1_004, 1_000, Some((1_004, 1_000)), false);
        push_edge(11, 12, 1_004, 1_000, Some((1_004, 1_000)), false);
        push_edge(12, 13, 1_004, 1_000, Some((1_004, 1_000)), false);
        push_edge(13, 1, 1_004, 1_000, Some((1_004, 1_000)), false);
        // Route for non-precomputed target 280: 280 -> 281 -> 282 -> 283 -> 1 -> 280 (5-hop)
        // and 280 -> 281 -> 282 -> 283 -> 284 -> 1 -> 280 (6-hop)
        let e_unp_root = push_edge(280, 281, 1_005, 1_000, Some((1_005, 1_000)), false);
        push_edge(281, 282, 1_005, 1_000, Some((1_005, 1_000)), false);
        push_edge(282, 283, 1_005, 1_000, Some((1_005, 1_000)), false);
        push_edge(283, 1, 1_005, 1_000, Some((1_005, 1_000)), false);
        push_edge(283, 284, 1_005, 1_000, Some((1_005, 1_000)), false);
        push_edge(284, 1, 1_005, 1_000, Some((1_005, 1_000)), false);

        // Overlay on `M = 1 -> 285 -> 0` so `M` enters `ub2.ov_patch` with `in_deg(M) > 256`!
        let e_m_to_285 = push_edge(1, 285, 900, 1_000, Some((900, 1_000)), false);
        push_edge(285, 0, 1_005, 1_000, Some((1_005, 1_000)), false);
        // Overlay incoming into `M` (`286 -ov-> 1`) so `m2_has_ov_in == true`!
        let e_286_to_m = push_edge(286, 1, 900, 1_000, Some((900, 1_000)), false);
        push_edge(287, 286, 1_005, 1_000, Some((1_005, 1_000)), false);
        push_edge(0, 287, 1_005, 1_000, Some((1_005, 1_000)), false);

        // Protocol-repeat 5-hop cycle: 0 -> 20 -proto-> 21 -> 22 -> 21 -> 0 (enters repeated 21 via protocol!)
        // and 6-hop: 0 -> 23 -> 24 -> 25 -proto-> 24 -> 26 -> 0 (exits 25 via protocol back to 24!)
        let e_p5_0 = push_edge(0, 20, 1_010, 1_000, Some((1_010, 1_000)), false);
        let e_p5_1 = push_edge(20, 21, 1_010, 1_000, Some((1_010, 1_000)), true);
        let e_p5_2 = push_edge(21, 22, 1_010, 1_000, Some((1_010, 1_000)), false);
        let e_p5_3 = push_edge(22, 21, 1_010, 1_000, Some((1_010, 1_000)), false);
        let e_p5_4 = push_edge(21, 0, 1_010, 1_000, Some((1_010, 1_000)), false);

        let e_p6_0 = push_edge(0, 23, 1_010, 1_000, Some((1_010, 1_000)), false);
        let e_p6_1 = push_edge(23, 24, 1_010, 1_000, Some((1_010, 1_000)), false);
        let e_p6_2 = push_edge(24, 25, 1_010, 1_000, Some((1_010, 1_000)), false);
        let e_p6_3 = push_edge(25, 24, 1_010, 1_000, Some((1_010, 1_000)), true);
        let e_p6_4 = push_edge(24, 26, 1_010, 1_000, Some((1_010, 1_000)), false);
        let e_p6_5 = push_edge(26, 0, 1_010, 1_000, Some((1_010, 1_000)), false);

        // Unvalued P0-03 edges (`has_value == 1`, `has_val == false`) on a 5-hop cycle `0 -> 288 -> 289 -> 290 -> 291 -> 0`
        let e_unval_0 = push_edge(0, 288, 1_012, 1_000, Some((1_012, 1_000)), false);
        let e_unval_1 = push_edge(288, 289, 1_012, 1_000, Some((1_012, 1_000)), false);
        let e_unval_2 = push_edge(289, 290, 1_012, 1_000, Some((1_012, 1_000)), false);
        let e_unval_3 = push_edge(290, 291, 1_012, 1_000, Some((1_012, 1_000)), false);
        let e_unval_4 = push_edge(291, 0, 1_012, 1_000, Some((1_012, 1_000)), false);

        // Overlay-only standby token `295` (`val == None` -> `has_value == 0` -> zero base edges!)
        // in 5-hop `0 -> 295 -> 296 -> 297 -> 1 -> 0`
        let e_ov_only_in = push_edge(0, 295, 1_000, 1_000, None, false);
        let e_ov_only_out = push_edge(295, 296, 1_000, 1_000, None, false);
        push_edge(296, 297, 1_010, 1_000, Some((1_010, 1_000)), false);
        push_edge(297, 1, 1_010, 1_000, Some((1_010, 1_000)), false);

        let session = init_session(&edges, &token_refs, pool_id + 1, Some(&is_proto));
        // Precompute ONLY `[0, 1]` as hubs so target `280` is genuinely non-precomputed (`None` arm)!
        session
            .build_frozen_closure_with_hops(&[0, 1], true, 5)
            .unwrap();
        let table = session.frozen_closure().unwrap();
        assert_eq!(table.live_tok_id(295), u32::MAX);
        assert!(table.precomputed_ub2.contains_key(&0));
        assert!(table.precomputed_ub2.contains_key(&1));
        assert!(!table.precomputed_ub2.contains_key(&280));

        // Build rich overlay pair groups exercising mega_in_ov (`e_m_to_u`, `e_m_to_unp`), mega ov_patch
        // (`e_m_to_285`), `m2_has_ov_in` (`e_286_to_m`), overlay-only token (`e_ov_only_in/out`),
        // and `+Inf` exact_only (`e_unval_1` with `top_ub_f64 = INFINITY`)!
        let ov_specs: Vec<(u32, u32, f64)> = vec![
            (1, 0, 1.04),        // mega_in_ov into precomputed target 0
            (1, 280, 1.04),      // mega_in_ov into non-precomputed target 280
            (1, 285, 1.08),      // mega hub in ov_patch (1 -> 285 -> 0)
            (286, 1, 1.06),      // m2_has_ov_in into mega hub 1
            (0, 295, 1.05),      // into overlay-only token 295
            (295, 296, 1.05),    // out of overlay-only token 295
            (288, 289, f64::INFINITY), // P0-03 exact_only / +Inf
        ];
        let mut pair_groups = Vec::new();
        let mut group_by_pair = FxHashMap::default();
        let mut in_ov_by_tok: FxHashMap<u32, Vec<usize>> = FxHashMap::default();
        let mut ov_max_in: FxHashMap<u32, f64> = FxHashMap::default();
        let mut improved = Vec::new();
        for (i, &(u, v, raw_r)) in ov_specs.iter().enumerate() {
            let norm_r = if raw_r.is_finite() {
                norm_rate(raw_r, table.scale_of(u), table.scale_of(v))
            } else {
                f64::INFINITY
            };
            pair_groups.push(OverlayPairGroup {
                from: u,
                to: v,
                edges: vec![i],
                top_ub_f64: norm_r,
                root_top_ub_f64: norm_r,
                proto_top_ub_f64: 0.0,
                any_role_mask: 1,
                any_proto: false,
            });
            group_by_pair.insert(pair_key(u, v), i);
            in_ov_by_tok.entry(v).or_default().push(i);
            let mi = ov_max_in.entry(v).or_insert(0.0);
            if !norm_r.is_finite() || norm_r > *mi {
                *mi = norm_r;
            }
            if norm_r > table.pair_ub1_exact(u, v) {
                improved.push(i);
            }
        }

        let deadline_hit = AtomicBool::new(false);
        let mem_limit_hit = AtomicBool::new(false);
        let mem_used = AtomicUsize::new(0);

        // Differential admissibility check across BOTH cold cache miss AND warm cache hit for
        // targets `0` (precomputed hub), `1` (mega-hub), and `280` (non-precomputed target)!
        for _pass in 0..2 {
            for &target in &[0u32, 1u32, 280u32] {
                let ub2 = FrameUb2::build(
                    &table,
                    target,
                    &pair_groups,
                    &improved,
                    &in_ov_by_tok,
                    &ov_max_in,
                    None,
                    f64::INFINITY,
                    &deadline_hit,
                    None,
                    &mem_used,
                    256 * 1024 * 1024,
                    &mem_limit_hit,
                )
                .expect("ub2");
                if target == 0 || target == 280 {
                    assert!(
                        !ub2.mega_in_ov.is_empty(),
                        "expected mega_in_ov active for target {target}"
                    );
                }
                let (ref_u3, ref_u4_opt) = DeepTargetBounds::build_uncached_reference(
                    &table,
                    &ub2,
                    &pair_groups,
                    &in_ov_by_tok,
                    true,
                );
                let ref_u4 = ref_u4_opt.expect("ref u4");
                let delta_d = DeepTargetBounds::build(
                    &table,
                    target,
                    &ub2,
                    &pair_groups,
                    &group_by_pair,
                    &in_ov_by_tok,
                    true,
                    None,
                    f64::INFINITY,
                    &deadline_hit,
                    None,
                    &mem_used,
                    256 * 1024 * 1024,
                    &mem_limit_hit,
                )
                .expect("delta deep bounds");

                for tok in 0..num_tokens as u32 {
                    let g3 = delta_d.eff_ub3(&table, tok);
                    let r3 = ref_u3[tok as usize];
                    assert!(
                        g3 >= r3,
                        "ADMISSIBILITY VIOLATION ub3 target={target} tok={tok}: eff={g3} < ref={r3}"
                    );
                    if r3.is_infinite() {
                        assert!(g3.is_infinite(), "P0-03 +Inf ub3 must be preserved for target={target} tok={tok}");
                    }
                    let g4 = delta_d.eff_ub4(&table, tok);
                    let r4 = ref_u4[tok as usize];
                    assert!(
                        g4 >= r4,
                        "ADMISSIBILITY VIOLATION ub4 target={target} tok={tok}: eff={g4} < ref={r4}"
                    );
                    if r4.is_infinite() {
                        assert!(g4.is_infinite(), "P0-03 +Inf ub4 must be preserved for target={target} tok={tok}");
                    }
                    assert!(delta_d.max_ub3 >= g3);
                    assert!(delta_d.max_ub4 >= g4);
                }
            }
        }

        // Verify R-22 self-heal rebuild starts with a fresh empty `base_deep_cache` (zero staleness)!
        assert!(
            !table.base_deep_cache.read().unwrap().is_empty(),
            "base_deep_cache should be populated"
        );
        let mut patched = HashMap::new();
        patched.insert(e_m_to_u, (BigUint::from(900u32), BigUint::from(1_000u32)));
        assert!(session.refresh_frozen_closure_with_self_heal(&HashSet::new(), &patched));
        let healed_table = session.frozen_closure().unwrap();
        assert!(
            healed_table.base_deep_cache.read().unwrap().is_empty(),
            "R-22 self-heal rebuild MUST allocate fresh FrozenClosureTable with empty base_deep_cache"
        );

        // End-to-end 5-hop & 6-hop lossless enumeration check: verify protocol-repeat 5-hop/6-hop,
        // mega_in_ov 5-hop/6-hop, overlay-only token 5-hop, and P0-03 unvalued (`has_val == false`) 5-hop ALL survive!
        let ov_specs_e2e: &[(u32, u32, u32, Option<(u32, u32)>, f64)] = &[
            (e_m_to_u, 1_040, 1_000, Some((1_040, 1_000)), 1.04),
            (e_m_to_unp, 1_040, 1_000, Some((1_040, 1_000)), 1.04),
            (e_m_to_285, 1_080, 1_000, Some((1_080, 1_000)), 1.08),
            (e_286_to_m, 1_060, 1_000, Some((1_060, 1_000)), 1.06),
            (e_ov_only_in, 1_050, 1_000, Some((1_050, 1_000)), 1.05),
            (e_ov_only_out, 1_050, 1_000, Some((1_050, 1_000)), 1.05),
            (e_p5_0, 1_030, 1_000, Some((1_030, 1_000)), 1.03),
            (e_p6_0, 1_030, 1_000, Some((1_030, 1_000)), 1.03),
            // P0-03 unvalued overlay edge (`has_value == 1`, `val == None`, `quote_float == f64::INFINITY` -> exact_only!)
            (e_unval_0, 1_020, 1_000, None, f64::INFINITY),
            (e_u_to_10, 1_020, 1_000, Some((1_020, 1_000)), 1.02),
            (e_unp_root, 1_020, 1_000, Some((1_020, 1_000)), 1.02),
        ];
        let ov_indices: Vec<u32> = ov_specs_e2e.iter().map(|x| x.0).collect();
        let ov_has_val: Vec<u8> = vec![1u8; ov_specs_e2e.len()];
        let ov_vf: Vec<f64> = ov_specs_e2e
            .iter()
            .map(|x| x.3.map_or(0.0, |(n, d)| n as f64 / d as f64))
            .collect();
        let ov_qf: Vec<f64> = ov_specs_e2e.iter().map(|x| x.4).collect();
        let ov_roles: Vec<u8> = vec![1u8; ov_specs_e2e.len()];
        let ov_word_specs: Vec<_> = ov_specs_e2e.iter().map(|x| (x.1, x.2, x.3)).collect();
        let (ov_w, ov_o) = pack_u32_words(&ov_word_specs);
        let run_e2e = |threads: u32| -> Vec<(Vec<usize>, BigUint, BigUint)> {
            let mut out = Vec::new();
            session
                .enumerate_with_frozen_closure_slices(
                    CompactJointOverlaySlices {
                        indices: &ov_indices,
                        has_value: &ov_has_val,
                        val_float: &ov_vf,
                        quote_float: &ov_qf,
                        bigint_words: &ov_w,
                        bigint_offsets: &ov_o,
                        signal_buys: &[],
                        signal_sells: &[],
                        funding_tokens: &[0, 21, 280],
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 6.0,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: true,
                        max_prefix_drawdown_bps: 500.0,
                        hop_tokens_per_step: 0.0,
                        deadline_at_ms: f64::INFINITY,
                        threads,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        max_results: None,
                        require_overlay_edge: true,
                        overlay_role_mask: Some(&ov_roles),
                        required_role_mask: 1,
                        cancel_flag: None,
                    },
                    |path, n, d| {
                        out.push((path.to_vec(), n.clone(), d.clone()));
                        Ok(())
                    },
                )
                .unwrap();
            out.sort_by(|a, b| a.0.cmp(&b.0));
            out
        };
        let found_1t = run_e2e(1);
        let found_mt = run_e2e(shared_flat_hot_pool().thread_count() as u32);
        assert_eq!(found_1t, found_mt, "1-thread vs multi-thread 5–6 hop results must be bit-identical");

        let has_edges = |req: &[u32]| {
            found_1t.iter().any(|(p, _, _)| {
                p.len() == req.len() && req.iter().all(|&e| p.contains(&(e as usize)))
            })
        };
        assert!(
            has_edges(&[e_p5_0, e_p5_1, e_p5_2, e_p5_3, e_p5_4]),
            "5-hop protocol-repeat cycle (entering repeated token via protocol) must survive!"
        );
        assert!(
            has_edges(&[e_p6_0, e_p6_1, e_p6_2, e_p6_3, e_p6_4, e_p6_5]),
            "6-hop protocol-repeat cycle (exiting via protocol to repeated token) must survive!"
        );
        assert!(
            has_edges(&[e_unval_0, e_unval_1, e_unval_2, e_unval_3, e_unval_4]),
            "5-hop P0-03 unvalued cycle must survive!"
        );
        assert!(
            found_1t
                .iter()
                .any(|(p, _, _)| p.len() == 5
                    && p.contains(&(e_ov_only_in as usize))
                    && p.contains(&(e_ov_only_out as usize))),
            "5-hop cycle via overlay-only token (live_tok_id == MAX) must survive!"
        );
        assert!(
            found_1t
                .iter()
                .any(|(p, _, _)| p.len() == 6 && p.contains(&(e_m_to_unp as usize))),
            "6-hop cycle via mega_in_ov into non-precomputed target 280 must survive!"
        );
    }

    #[test]
    fn c8_fix3d_5hop_first_and_exact_ub5_bit_identical_against_joint_dfs_oracle() {
        // Build a graph with:
        // - Multiple 2..=6 hop cycles of varying spreads (so bucket[3] mixes 5-hop & 6-hop winners!)
        // - A high-rate dead-end outlier inflating loose `max_out(v) * max_ub4`
        // - Verify 100% bit-identical parity between `FrozenClosureTable` (Fix 3A–3D) and the exact
        //   brute-force `joint_dfs` oracle across uncapped AND capped (`max_results = 12, 224`) runs!
        let tokens = [
            "T0", "T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T9", "T10", "T11", "T12",
            "T13", "T14", "T15",
        ];
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut pool_id = 1u32;
        let mut add = |u: u32, v: u32, n: u32| -> u32 {
            let id = edges.len() as u32;
            edges.push((u, v, pool_id, n, 1_000, Some((n, 1_000))));
            pool_id += 1;
            id
        };

        // 5-hop cycles from 0 -> 1 -> ... -> 0 (multiple pools / spreads)
        let r5 = add(0, 1, 1_010);
        add(1, 2, 1_012);
        add(2, 3, 1_014);
        add(3, 4, 1_016);
        add(4, 0, 1_018);
        add(2, 3, 1_025);
        add(3, 4, 1_022);

        // 6-hop cycles from 0 -> 5 -> ... -> 0 (one strictly HIGHER spread than best 5-hop, one LOWER)
        let r6 = add(0, 5, 1_008);
        add(5, 6, 1_015);
        add(6, 7, 1_015);
        add(7, 8, 1_015);
        add(8, 9, 1_015);
        add(9, 0, 1_040); // total > 1.11 (strictly beats 5-hop!)
        add(8, 9, 1_002);
        add(9, 0, 1_002);

        // High-rate outlier leaving token 5 to dead-end 14 -> 15 (inflates loose `max_out(5) * max_ub4`!)
        add(5, 14, 9_500);
        add(14, 15, 1_001);

        // 2, 3, 4-hop cycles sharing token 0 so all 4 hop buckets are populated
        add(1, 0, 1_020);
        add(1, 10, 1_015);
        add(10, 0, 1_015);
        add(5, 11, 1_012);
        add(11, 12, 1_012);
        add(12, 0, 1_012);
        add(10, 13, 1_005);
        add(13, 4, 1_005);

        let session = init_session(&edges, &tokens, pool_id + 1, None);
        session
            .build_frozen_closure_with_hops(&[0, 1, 5], true, 5)
            .unwrap();

        let (words, offsets) = pack_u32_words(&[
            (1_030, 1_000, Some((1_030, 1_000))),
            (1_030, 1_000, Some((1_030, 1_000))),
        ]);
        let run_closure_cap = |cap: Option<u32>, threads: u32| -> Vec<(Vec<usize>, BigUint, BigUint)> {
            let mut out = Vec::new();
            session
                .enumerate_with_frozen_closure_slices(
                    CompactJointOverlaySlices {
                        indices: &[r5, r6],
                        has_value: &[1, 1],
                        val_float: &[1.03, 1.03],
                        quote_float: &[1.03, 1.03],
                        bigint_words: &words,
                        bigint_offsets: &offsets,
                        signal_buys: &[],
                        signal_sells: &[],
                        funding_tokens: &[0],
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 6.0,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: false,
                        max_prefix_drawdown_bps: 500.0,
                        hop_tokens_per_step: 0.0,
                        deadline_at_ms: f64::INFINITY,
                        threads,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        max_results: cap,
                        require_overlay_edge: true,
                        overlay_role_mask: Some(&[1, 1]),
                        required_role_mask: 1,
                        cancel_flag: None,
                    },
                    |path, n, d| {
                        out.push((path.to_vec(), n.clone(), d.clone()));
                        Ok(())
                    },
                )
                .unwrap();
            out
        };

        // Compare uncapped Fix 3A–3D against an independent brute-force DFS oracle!
        let mut adj: HashMap<u32, Vec<(usize, u32, u32, u64, u64, bool)>> = HashMap::new();
        for (slot, &(u, v, pool, n, d, _)) in edges.iter().enumerate() {
            let (eff_n, eff_d, is_ov) = if slot == r5 as usize || slot == r6 as usize {
                (1_030u64, 1_000u64, true)
            } else {
                (n as u64, d as u64, false)
            };
            adj.entry(u)
                .or_default()
                .push((slot, v, pool, eff_n, eff_d, is_ov));
        }
        let mut oracle_set: HashSet<Vec<usize>> = HashSet::new();
        fn dfs_oracle(
            adj: &HashMap<u32, Vec<(usize, u32, u32, u64, u64, bool)>>,
            curr: u32,
            path: &mut Vec<usize>,
            used_pools: &mut Vec<u32>,
            used_toks: &mut Vec<u32>,
            has_ov: bool,
            num: &BigUint,
            den: &BigUint,
            out: &mut HashSet<Vec<usize>>,
        ) {
            if path.len() >= 6 {
                return;
            }
            let Some(nexts) = adj.get(&curr) else {
                return;
            };
            for &(slot, nxt, pool, en, ed, is_ov) in nexts {
                if used_pools.contains(&pool) {
                    continue;
                }
                let n2 = num * en;
                let d2 = den * ed;
                let ov2 = has_ov || is_ov;
                path.push(slot);
                used_pools.push(pool);
                if nxt == 0 && path.len() >= 2 {
                    if ov2 && &n2 * 10_000u32 >= &d2 * 10_010u32 {
                        out.insert(path.clone());
                    }
                } else if !used_toks.contains(&nxt) {
                    used_toks.push(nxt);
                    dfs_oracle(adj, nxt, path, used_pools, used_toks, ov2, &n2, &d2, out);
                    used_toks.pop();
                }
                used_pools.pop();
                path.pop();
            }
        }
        dfs_oracle(
            &adj,
            0,
            &mut Vec::new(),
            &mut Vec::new(),
            &mut vec![0u32],
            false,
            &BigUint::from(1u32),
            &BigUint::from(1u32),
            &mut oracle_set,
        );
        let closure_uncapped = run_closure_cap(None, 1);
        let closure_set: HashSet<Vec<usize>> =
            closure_uncapped.iter().map(|(p, _, _)| p.clone()).collect();
        assert_eq!(
            closure_set, oracle_set,
            "uncapped Fix 3A–3D 2..=6 hop output must match exact brute-force DFS oracle 100%!"
        );

        // Verify capped (`Some(12)` & `Some(224)`) includes BOTH 5-hop and strictly better 6-hop
        // cycles and is 100% bit-identical across 1-thread and multi-thread runs!
        for cap in [Some(12u32), Some(224u32)] {
            let c1 = run_closure_cap(cap, 1);
            let cm = run_closure_cap(cap, shared_flat_hot_pool().thread_count() as u32);
            assert_eq!(c1, cm, "capped ({cap:?}) 1-thread vs multi-thread must be bit-identical");
            assert!(c1.iter().any(|(p, _, _)| p.len() == 5), "must retain 5-hop cycles (cap={cap:?})");
            assert!(c1.iter().any(|(p, _, _)| p.len() == 6), "must retain top 6-hop cycles (cap={cap:?})");
        }
    }

    #[test]
    fn c11_red_team_simd_relax_subnormal_extreme_and_nonfinite_admissibility() {
        let src_f32: Vec<f32> = vec![
            0.0,
            f32::from_bits(1),      // smallest positive f32 subnormal (~1.4e-45)
            f32::MIN_POSITIVE,      // ~1.175e-38
            1e-20_f32,
            1.0_f32,
            1e20_f32,
            f32::MAX,               // ~3.4028e38
            f32::INFINITY,
        ];
        let src_f64: Vec<f64> = vec![
            0.0,
            f64::from_bits(1),      // smallest positive f64 subnormal (~5e-324)
            1e-310_f64,
            f64::MIN_POSITIVE,      // ~2.225e-308
            1e-200_f64,
            1e-100_f64,
            1.0_f64,
            1e100_f64,
            1e200_f64,
            1e300_f64,
            f64::MAX,
            f64::INFINITY,
        ];
        let r_values: &[f64] = &[
            0.0,
            -1.0,
            f64::from_bits(1),
            1e-315,
            1e-310,
            1e-250,
            1e-201,
            1e-200,
            1e-100,
            1.0,
            1.0 + 1e-12,
            1e100,
            1e200,
            1e201,
            1e280,
            f64::MAX,
            f64::INFINITY,
            f64::NAN,
        ];

        for &r in r_values {
            let mut dst32 = vec![0.0_f64; src_f32.len()];
            let mut max32 = 0.0_f64;
            relax_dense_f32_slice(&src_f32, r, &mut dst32, &mut max32);
            let mut expected_max32 = 0.0_f64;
            for (i, &b2_f32) in src_f32.iter().enumerate() {
                let b2 = b2_f32 as f64;
                let ref_val = if b2 <= 0.0 || r <= 0.0 {
                    0.0
                } else {
                    mul_ub_reassoc_admissible(b2, r)
                };
                if b2 == 0.0 || r <= 0.0 {
                    assert_eq!(dst32[i], 0.0, "zero src/r must stay 0.0 (r={r}, i={i})");
                } else {
                    assert!(
                        dst32[i] >= ref_val,
                        "f32 SIMD admissibility violation r={r} b2={b2}: got={} < ref={ref_val}",
                        dst32[i]
                    );
                    if ref_val.is_infinite() {
                        assert!(dst32[i].is_infinite(), "f32 +Inf must be preserved r={r} b2={b2}");
                    }
                }
                if dst32[i] > expected_max32 {
                    expected_max32 = dst32[i];
                }
            }
            assert_eq!(max32.to_bits(), expected_max32.to_bits(), "max32 mismatch for r={r}");

            let mut dst64 = vec![0.0_f64; src_f64.len()];
            let mut max64 = 0.0_f64;
            relax_dense_f64_slice(&src_f64, r, &mut dst64, &mut max64);
            let mut expected_max64 = 0.0_f64;
            for (i, &b3) in src_f64.iter().enumerate() {
                let ref_val = if b3 <= 0.0 || r <= 0.0 {
                    0.0
                } else {
                    mul_ub_reassoc_admissible(b3, r)
                };
                if b3 == 0.0 || r <= 0.0 {
                    assert_eq!(dst64[i], 0.0, "zero src/r must stay 0.0 (r={r}, i={i})");
                } else {
                    assert!(
                        dst64[i] >= ref_val,
                        "f64 SIMD admissibility violation r={r} b3={b3}: got={} < ref={ref_val}",
                        dst64[i]
                    );
                    if ref_val.is_infinite() {
                        assert!(dst64[i].is_infinite(), "f64 +Inf must be preserved r={r} b3={b3}");
                    }
                }
                if dst64[i] > expected_max64 {
                    expected_max64 = dst64[i];
                }
            }
            assert_eq!(max64.to_bits(), expected_max64.to_bits(), "max64 mismatch for r={r}");
        }
    }

    #[test]
    fn c11_theorem1_theorem2_protocol_repeat_5_6_hop_exact_oracle() {
        // Exercises EVERY Theorem 1 & Theorem 2 protocol-repeat case on a graph where token 1 is
        // a dense-out hub (`out_deg >= DENSE_HUB_INDEX_MIN_DEG = 16`) so both `DeepTargetBounds::successors`
        // slot 1 (`!entering_is_proto`) AND slot 4 (`entering_is_proto`) are directly exercised:
        // 1. `a == 0` (`nxt == target_u`): non-protocol edge enters `target_u` mid-cycle, protocol edge closes (`must_close_proto = true`).
        // 2. `rem == 3` (`m2 == curr`): `curr = 1` entered by protocol edge (`entering_is_proto = true` -> slot 4), `nxt -> curr` non-protocol.
        // 3. `rem == 3` (`m2 == curr`): `curr = 1` entered by non-protocol edge (`slot 1`), `nxt -> curr` IS protocol (`pair_has_proto = true`).
        // 4. `rem == 3` (`m2 == curr`): `curr = 1` entered by non-protocol edge, `nxt -> curr` non-protocol (MUST be rejected!).
        // 5. Compare ALL 2..=6 hop outputs against an independent brute-force oracle calling `is_protocol_repeat_eligible_closure`!
        let num_tokens = 26usize;
        let token_names: Vec<String> = (0..num_tokens).map(|i| format!("P{i}")).collect();
        let token_refs: Vec<&str> = token_names.iter().map(|s| s.as_str()).collect();
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut is_proto: Vec<u8> = Vec::new();
        let mut pool_id = 1u32;
        let mut add = |u: u32, v: u32, n: u32, proto: bool| -> u32 {
            let id = edges.len() as u32;
            edges.push((u, v, pool_id, n, 1_000, Some((n, 1_000))));
            is_proto.push(u8::from(proto));
            pool_id += 1;
            id
        };

        // Make token 1 a dense-out hub (`out_deg >= 16`) with dummy low-rate edges into 10..25
        for dst in 10u32..26u32 {
            add(1, dst, 900, false);
        }

        // Case 1 (5-hop & 6-hop): `0 -e0-> 2 -nonproto-> 0 -> 3 -> 4 -proto-> 0` (`a == 0`, `must_close_proto = true`)
        let r0 = add(0, 2, 1_020, false);
        let e_2_0_np = add(2, 0, 1_020, false);
        let e_0_3 = add(0, 3, 1_020, false);
        let e_3_4 = add(3, 4, 1_020, false);
        let e_4_0_p = add(4, 0, 1_020, true);
        let e_4_0_np = add(4, 0, 1_025, false); // higher rate, non-protocol -> MUST be rejected when `e_2_0_np` is used!
        // 6-hop extension: `0 -> 2 -> 0 -> 3 -> 5 -> 4 -proto-> 0`
        let e_3_5 = add(3, 5, 1_015, false);
        let e_5_4 = add(5, 4, 1_015, false);

        // Case 2 (6-hop, dense hub slot 4): `0 -e0-> 6 -proto-> 1 -> 7 -nonproto-> 1 -> 8 -> 0`
        // At `depth = 2, rem = 4`, then `depth = 3 (curr = 1), rem = 3`, `entering_is_proto == true`!
        // `nxt = 7, m2 = 1 == curr`, `pair_has_proto(7, 1) == false`!
        let r1 = add(0, 6, 1_020, false);
        let e_6_1_p = add(6, 1, 1_020, true);
        let e_1_7 = add(1, 7, 1_020, false);
        let e_7_1_np = add(7, 1, 1_020, false);
        let e_1_8 = add(1, 8, 1_020, false);
        let e_8_0 = add(8, 0, 1_020, false);

        // Case 3 (5-hop & 6-hop, dense hub slot 1): `0 -> 6 -nonproto-> 1 -> 9 -proto-> 1 -> 8 -> 0`
        // `entering_is_proto == false`, `pair_has_proto(9, 1) == true`!
        let e_6_1_np = add(6, 1, 1_018, false);
        let e_1_9 = add(1, 9, 1_020, false);
        let e_9_1_p = add(9, 1, 1_020, true);
        let e_9_1_np = add(9, 1, 1_025, false); // non-protocol -> rejected when paired with `e_6_1_np`, legal with `e_6_1_p`!

        let session = init_session(&edges, &token_refs, pool_id + 1, Some(&is_proto));
        session
            .build_frozen_closure_with_hops(&[0, 1], true, 5)
            .unwrap();
        let table = session.frozen_closure().unwrap();
        assert_ne!(
            table.dense_out_slot_of(1),
            u8::MAX,
            "token 1 must be a dense-out hub to exercise DeepTargetBounds::successors slots 1 & 4"
        );

        let (words, offsets) = pack_u32_words(&[
            (1_020, 1_000, Some((1_020, 1_000))),
            (1_020, 1_000, Some((1_020, 1_000))),
        ]);
        let run_closure = |cap: Option<u32>, threads: u32| -> Vec<(Vec<usize>, BigUint, BigUint)> {
            let mut out = Vec::new();
            session
                .enumerate_with_frozen_closure_slices(
                    CompactJointOverlaySlices {
                        indices: &[r0, r1],
                        has_value: &[1, 1],
                        val_float: &[1.02, 1.02],
                        quote_float: &[1.02, 1.02],
                        bigint_words: &words,
                        bigint_offsets: &offsets,
                        signal_buys: &[],
                        signal_sells: &[],
                        funding_tokens: &[0, 7],
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 6.0,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: true,
                        prefix_pruning_enabled: false,
                        max_prefix_drawdown_bps: 500.0,
                        hop_tokens_per_step: 0.0,
                        deadline_at_ms: f64::INFINITY,
                        threads,
                        memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                        max_results: cap,
                        require_overlay_edge: true,
                        overlay_role_mask: Some(&[1, 1]),
                        required_role_mask: 1,
                        cancel_flag: None,
                    },
                    |path, n, d| {
                        out.push((path.to_vec(), n.clone(), d.clone()));
                        Ok(())
                    },
                )
                .unwrap();
            out
        };

        // Independent brute-force oracle checking `is_protocol_repeat_eligible_closure` across all
        // valid funded rotations (`funding_tokens = {0, 7}`), matching `admit_cycle` verbatim.
        let mut adj: HashMap<u32, Vec<(usize, u32, u32, u64, u64, bool)>> = HashMap::new();
        for (slot, &(u, v, pool, n, d, _)) in edges.iter().enumerate() {
            let is_ov = slot == r0 as usize || slot == r1 as usize;
            adj.entry(u)
                .or_default()
                .push((slot, v, pool, n as u64, d as u64, is_ov));
        }
        let mut oracle_set: HashSet<Vec<usize>> = HashSet::new();
        fn dfs_proto_oracle(
            session: &JointSessionState,
            adj: &HashMap<u32, Vec<(usize, u32, u32, u64, u64, bool)>>,
            curr: u32,
            path: &mut Vec<usize>,
            used_pools: &mut Vec<u32>,
            tok_counts: &mut [u32; 26],
            has_ov: bool,
            num: &BigUint,
            den: &BigUint,
            out: &mut HashSet<Vec<usize>>,
        ) {
            if path.len() >= 6 {
                return;
            }
            let Some(nexts) = adj.get(&curr) else {
                return;
            };
            let s_edges = session.edges();
            for &(slot, nxt, pool, en, ed, is_ov) in nexts {
                if used_pools.contains(&pool) {
                    continue;
                }
                let n2 = num * en;
                let d2 = den * ed;
                let ov2 = has_ov || is_ov;
                path.push(slot);
                used_pools.push(pool);
                if nxt == 0 && path.len() >= 2 && ov2 && &n2 * 10_000u32 >= &d2 * 10_010u32 {
                    let k = path.len();
                    for start in 0..k {
                        let start_tok = s_edges[path[start]].from;
                        if start_tok != 0 && start_tok != 7 {
                            continue;
                        }
                        let mut rot = Vec::with_capacity(k);
                        for step in 0..k {
                            rot.push(path[(start + step) % k]);
                        }
                        if is_protocol_repeat_eligible_closure(session, &rot) {
                            out.insert(rot);
                        }
                    }
                }
                if path.len() < 6 && tok_counts[nxt as usize] < 2 {
                    tok_counts[nxt as usize] += 1;
                    dfs_proto_oracle(session, adj, nxt, path, used_pools, tok_counts, ov2, &n2, &d2, out);
                    tok_counts[nxt as usize] -= 1;
                }
                used_pools.pop();
                path.pop();
            }
        }
        let mut tok_counts = [0u32; 26];
        tok_counts[0] = 1;
        dfs_proto_oracle(
            &session,
            &adj,
            0,
            &mut Vec::new(),
            &mut Vec::new(),
            &mut tok_counts,
            false,
            &BigUint::from(1u32),
            &BigUint::from(1u32),
            &mut oracle_set,
        );

        let got_1t = run_closure(None, 1);
        let got_mt = run_closure(None, shared_flat_hot_pool().thread_count() as u32);
        let got_set_1t: HashSet<Vec<usize>> = got_1t.iter().map(|(p, _, _)| p.clone()).collect();
        let got_set_mt: HashSet<Vec<usize>> = got_mt.iter().map(|(p, _, _)| p.clone()).collect();
        assert_eq!(
            got_set_1t, oracle_set,
            "Theorem 1+2 1t uncapped output must match exact protocol-repeat oracle 100%"
        );
        assert_eq!(got_set_mt, oracle_set, "Theorem 1+2 mt uncapped output must match exact oracle");

        // Verify each specific tricky witness cycle is present (in its valid funded rotation) or rejected!
        let c_a0_5hop_rot = vec![
            e_0_3 as usize, e_3_4 as usize, e_4_0_p as usize, r0 as usize, e_2_0_np as usize,
        ];
        let c_a0_6hop_rot = vec![
            e_0_3 as usize, e_3_5 as usize, e_5_4 as usize, e_4_0_p as usize, r0 as usize, e_2_0_np as usize,
        ];
        let c_a0_bad_rot = vec![
            e_0_3 as usize, e_3_4 as usize, e_4_0_np as usize, r0 as usize, e_2_0_np as usize,
        ];
        let c_slot4_6hop_rot = vec![
            e_7_1_np as usize, e_1_8 as usize, e_8_0 as usize, r1 as usize, e_6_1_p as usize, e_1_7 as usize,
        ];
        let c_slot1_ok = vec![
            r1 as usize, e_6_1_np as usize, e_1_9 as usize, e_9_1_p as usize, e_1_8 as usize, e_8_0 as usize,
        ];
        let c_slot1_bad = vec![
            r1 as usize, e_6_1_np as usize, e_1_9 as usize, e_9_1_np as usize, e_1_8 as usize, e_8_0 as usize,
        ];
        assert!(got_set_1t.contains(&c_a0_5hop_rot), "a==0 must_close_proto 5-hop witness missing");
        assert!(got_set_1t.contains(&c_a0_6hop_rot), "a==0 must_close_proto 6-hop witness missing");
        assert!(!got_set_1t.contains(&c_a0_bad_rot), "a==0 non-protocol close must be rejected");
        assert!(got_set_1t.contains(&c_slot4_6hop_rot), "slot 4 entering_is_proto 6-hop witness missing");
        assert!(got_set_1t.contains(&c_slot1_ok), "slot 1 pair_has_proto 6-hop witness missing");
        assert!(!got_set_1t.contains(&c_slot1_bad), "slot 1 non-protocol repeat must be rejected");

        // Capped 1t vs mt bit-exact parity
        assert_eq!(run_closure(Some(16), 1), run_closure(Some(16), shared_flat_hot_pool().thread_count() as u32));

        // C11 P0-05: Bit-exact deterministic candidates & exact spreads across eff_threads ∈ {1, 2, 4, 8}
        // for BOTH uncapped and tightly capped (max_results = Some(8) & Some(16)) 2..6-hop searches!
        let ref_uncapped = run_closure(None, 1);
        let ref_cap8 = run_closure(Some(8), 1);
        let ref_cap16 = run_closure(Some(16), 1);
        assert!(!ref_uncapped.is_empty());
        assert!(!ref_cap8.is_empty());
        for &threads in &[2u32, 4, 8] {
            assert_eq!(
                run_closure(None, threads),
                ref_uncapped,
                "P0-05: uncapped candidates & spreads must be bit-exact across eff_threads={threads}"
            );
            assert_eq!(
                run_closure(Some(8), threads),
                ref_cap8,
                "P0-05: cap=8 candidates & spreads must be bit-exact across eff_threads={threads}"
            );
            assert_eq!(
                run_closure(Some(16), threads),
                ref_cap16,
                "P0-05: cap=16 candidates & spreads must be bit-exact across eff_threads={threads}"
            );
        }
    }

    #[test]
    fn c12_2c_enum_flat_1_2_4_8_thread_deterministic_parity_and_o1_cancel() {
        use std::sync::Barrier;

        // 1. Verify `FlatExecHint` propagation preserves caller's `tier` & `stream_weight` while
        //    upgrading `stage` to `ComputeStage::Enum`.
        let hinted = mev_revm::with_flat_exec_hint(
            FlatExecHint::new(ComputePriorityTier::BestEffort, ComputeStage::R2, 250),
            resolve_enum_exec_hint,
        );
        assert_eq!(hinted.tier, ComputePriorityTier::BestEffort);
        assert_eq!(hinted.stage, ComputeStage::Enum);
        assert_eq!(hinted.stream_weight, 250);

        // 2. Build a multi-hop 2..=6 hop graph with dense hubs, protocol repeats, and many
        //    competing overlay roots exercising Phases 1, 2, 3, 4 and `flush_capped_buckets`.
        let num_tokens = 32usize;
        let token_names: Vec<String> = (0..num_tokens).map(|i| format!("T{i}")).collect();
        let token_refs: Vec<&str> = token_names.iter().map(String::as_str).collect();
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut is_proto: Vec<u8> = Vec::new();
        let mut pool_id = 1u32;
        let mut add = |u: u32, v: u32, n: u32, proto: bool| -> u32 {
            let id = edges.len() as u32;
            edges.push((u, v, pool_id, n, 1_000, Some((n, 1_000))));
            is_proto.push(u8::from(proto));
            pool_id += 1;
            id
        };

        // Dense-out hub `0` & `1` with spoke edges to tokens 10..30
        for dst in 10u32..30u32 {
            add(0, dst, 998, false);
            add(dst, 0, 1_004, false);
            add(1, dst, 999, false);
            add(dst, 1, 1_003, false);
        }
        // Rich 2, 3, 4, 5, 6-hop profitable cycles + protocol repeat cycle
        let mut ov_root_ids: Vec<u32> = Vec::new();
        for k in 0..8u32 {
            let t1 = 2 + (k % 4);
            let t2 = 6 + (k % 4);
            let e_root = add(0, t1, 1_012 + k, false);
            ov_root_ids.push(e_root);
            add(t1, 0, 1_008, false); // 2-hop
            add(t1, t2, 1_010 + (k % 3), false);
            add(t2, 0, 1_011, false); // 3-hop
            add(t2, 1, 1_009, false);
            add(1, 0, 1_010, false); // 4-hop
            add(1, 10 + k, 1_007, false);
            add(10 + k, 0, 1_014, false); // 5-hop
            add(10 + k, 20 + k, 1_006, k % 2 == 0);
            add(20 + k, 0, 1_018, false); // 6-hop
        }
        // Extra 5-hop protocol repeat witness
        let e_proto = add(0, 2, 1_015, false);
        ov_root_ids.push(e_proto);
        add(2, 3, 1_012, true);
        add(3, 4, 1_010, false);
        add(4, 3, 1_010, false);
        add(3, 0, 1_012, false);

        let session = init_session(&edges, &token_refs, pool_id + 1, Some(&is_proto));
        let ov_specs: Vec<(u32, u32, Option<(u32, u32)>)> = ov_root_ids
            .iter()
            .enumerate()
            .map(|(i, _)| {
                let n = 1_025 + (i as u32);
                (n, 1_000, Some((n, 1_000)))
            })
            .collect();
        let (ov_words, ov_offsets) = pack_u32_words(&ov_specs);
        let ov_has = vec![1u8; ov_root_ids.len()];
        let ov_vf: Vec<f64> = ov_specs.iter().map(|s| s.0 as f64 / s.1 as f64).collect();
        let ov_qf = ov_vf.clone();
        let ov_roles = vec![1u8; ov_root_ids.len()];

        let make_overlay = |threads: u32, max_results: Option<u32>| CompactJointOverlaySlices {
            indices: &ov_root_ids,
            has_value: &ov_has,
            val_float: &ov_vf,
            quote_float: &ov_qf,
            bigint_words: &ov_words,
            bigint_offsets: &ov_offsets,
            signal_buys: &[],
            signal_sells: &[],
            funding_tokens: &[0, 1],
            funding_empty: false,
            min_spread_bps: 10.0,
            max_hops: 6.0,
            allow_repeated_pools: false,
            allow_repeated_tokens: false,
            allow_protocol_repeats: true,
            prefix_pruning_enabled: false,
            max_prefix_drawdown_bps: 500.0,
            hop_tokens_per_step: 0.0,
            deadline_at_ms: f64::INFINITY,
            threads,
            memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
            max_results,
            require_overlay_edge: true,
            overlay_role_mask: Some(&ov_roles),
            required_role_mask: 1,
            cancel_flag: None,
        };

        // 3. Bit-for-bit deterministic parity across custom FlatComputePool with 1, 2, 4, 8 threads!
        let mut ref_table: Option<FrozenClosureTable> = None;
        let mut ref_uncapped: Option<Vec<(Vec<usize>, BigUint, BigUint)>> = None;
        let mut ref_cap16: Option<Vec<(Vec<usize>, BigUint, BigUint)>> = None;
        let mut ref_cap96: Option<Vec<(Vec<usize>, BigUint, BigUint)>> = None;

        for &n_threads in &[1usize, 2, 4, 8] {
            let custom_pool =
                FlatComputePool::new_custom("mev-hot-", ComputePoolKind::Hot, n_threads);
            let table = FrozenClosureTable::build_on_pool(
                &session,
                &[0, 1, 2, 6],
                true,
                5,
                &custom_pool,
                FlatExecHint::cutover(),
            )
            .expect("build on custom pool");
            if let Some(ref rt) = ref_table {
                assert!(
                    table.is_bit_identical(rt),
                    "FrozenClosureTable build must be bit-identical at threads={n_threads}"
                );
            } else {
                ref_table = Some(table.shallow_clone());
            }

            let run_on = |cap: Option<u32>| -> Vec<(Vec<usize>, BigUint, BigUint)> {
                let mut out = Vec::new();
                enumerate_with_frozen_closure_slices_on_pool(
                    &session,
                    &table,
                    make_overlay(n_threads as u32, cap),
                    None,
                    false,
                    &custom_pool,
                    FlatExecHint::r2().with_stage(ComputeStage::Enum),
                    |path, n, d| {
                        out.push((path.to_vec(), n.clone(), d.clone()));
                        Ok(())
                    },
                )
                .expect("flat enum");
                out
            };

            let uncapped = run_on(None);
            let cap16 = run_on(Some(16));
            let cap96 = run_on(Some(96));
            assert!(!uncapped.is_empty());
            assert!(uncapped.iter().any(|(p, _, _)| p.len() == 2));
            assert!(uncapped.iter().any(|(p, _, _)| p.len() == 3));
            assert!(uncapped.iter().any(|(p, _, _)| p.len() == 4));
            assert!(uncapped.iter().any(|(p, _, _)| p.len() == 5));
            assert!(uncapped.iter().any(|(p, _, _)| p.len() == 6));
            assert!(cap96.len() >= 64, "cap96 must exercise parallel flush_capped_buckets");

            if let Some(ref r) = ref_uncapped {
                assert_eq!(
                    &uncapped, r,
                    "uncapped candidates & exact order must be bit-identical at threads={n_threads}"
                );
            } else {
                ref_uncapped = Some(uncapped);
            }
            if let Some(ref r) = ref_cap16 {
                assert_eq!(
                    &cap16, r,
                    "cap=16 candidates & exact order must be bit-identical at threads={n_threads}"
                );
            } else {
                ref_cap16 = Some(cap16);
            }
            if let Some(ref r) = ref_cap96 {
                assert_eq!(
                    &cap96, r,
                    "cap=96 candidates & exact order must be bit-identical at threads={n_threads}"
                );
            } else {
                ref_cap96 = Some(cap96);
            }

            assert_eq!(
                custom_pool.nested_reject_count(),
                0,
                "zero NestedSubmissionForbidden allowed on {n_threads}-thread pool"
            );
            custom_pool.shutdown();
        }

        // 4. Verify O(1) cancellation stops claiming remaining tasks immediately!
        {
            let cancel_pool = FlatComputePool::new_custom("mev-hot-", ComputePoolKind::Hot, 2);
            let table = ref_table.as_ref().expect("ref table").shallow_clone();

            // 4a. Pre-set cancel flag aborts immediately with Err("cancelled").
            let preset_cancel = AtomicBool::new(true);
            let mut preset_overlay = make_overlay(2, Some(64));
            preset_overlay.cancel_flag = Some(&preset_cancel);
            let preset_res = enumerate_with_frozen_closure_slices_on_pool(
                &session,
                &table,
                preset_overlay,
                None,
                false,
                &cancel_pool,
                FlatExecHint::r2().with_stage(ComputeStage::Enum),
                |_, _, _| Ok(()),
            );
            assert_eq!(preset_res.unwrap_err(), "cancelled");

            // 4b. Mid-job O(1) cancel on a 64-chunk flat range stops claiming remaining chunks!
            let total_chunks = 64usize;
            let claimed_chunks = Arc::new(AtomicUsize::new(0));
            let first_chunk_started = Arc::new(AtomicBool::new(false));
            let ext_cancel = Arc::new(AtomicBool::new(false));
            let shared_atomics =
                SharedQueryAtomics::new(16, Arc::new(AtomicBool::new(false)));
            let dummy_ctx = Arc::new(ClosureQueryCtx {
                session: session.read_snapshot(),
                table: table.shallow_clone(),
                active_overlays: Vec::new(),
                suffix_role_mask: Vec::new(),
                anchor_role_bit: 0,
                non_anchor_role_mask: 0,
                pair_groups: Vec::new(),
                group_by_pair: FxHashMap::default(),
                out_ov_groups_by_token: FxHashMap::default(),
                in_ov_groups_by_token: FxHashMap::default(),
                ov_max_out_ub1: FxHashMap::default(),
                ov_max_in_ub1: FxHashMap::default(),
                out_ov_bits: PooledBitset::empty(),
                in_ov_bits: PooledBitset::empty(),
                ov_out_proto_tokens: FxHashSet::default(),
                out_ov_dead_ends: Vec::new(),
                masked_base_bits: PooledBitset::empty(),
                overlay_by_idx: FxHashMap::default(),
                victim_tokens: FxHashSet::default(),
                funding_set: FxHashSet::default(),
                funding_empty: true,
                preferred_start_token: None,
                dedup_cyclic_rotations: true,
                max_hops: 6,
                threshold: BigUint::from(10_010u32),
                spread_reject_f64: 1.001,
                spread_accept_f64: 1.001,
                float_break_threshold: 1.001,
                prefix_pruning_enabled: false,
                prefix_floor: BigUint::from(9_500u32),
                prefix_floor_f64: 0.95,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: true,
                effective_required_mask: 0,
                max_results_cap: Some(16),
                deadline_instant: None,
                mem_limit: 64 * 1024 * 1024,
                blockscan_any_seed: false,
                shared: shared_atomics,
                ub2_by_target: FxHashMap::default(),
            });

            let fcs_bg = Arc::clone(&first_chunk_started);
            let ext_bg = Arc::clone(&ext_cancel);
            let canceller = std::thread::spawn(move || {
                let start = Instant::now();
                while !fcs_bg.load(AtomicOrdering::Acquire) && start.elapsed() < Duration::from_secs(2) {
                    std::thread::yield_now();
                }
                ext_bg.store(true, AtomicOrdering::Release);
            });

            let cc = Arc::clone(&claimed_chunks);
            let fcs = Arc::clone(&first_chunk_started);
            let cancel_res = flat_run_collectors_on_pool(
                &cancel_pool,
                FlatExecHint::r2().with_stage(ComputeStage::Enum),
                "c12-2c-o1-cancel-test",
                &dummy_ctx,
                total_chunks,
                1,
                2,
                Some(ext_cancel.as_ref()),
                move |_local, _idx| {
                    cc.fetch_add(1, AtomicOrdering::SeqCst);
                    fcs.store(true, AtomicOrdering::Release);
                    std::thread::sleep(Duration::from_millis(20));
                },
            );
            canceller.join().unwrap();
            assert_eq!(
                cancel_res.err().as_deref(),
                Some("cancelled"),
                "mid-flight external_cancel must return Err(\"cancelled\")"
            );
            let claimed = claimed_chunks.load(AtomicOrdering::SeqCst);
            assert!(
                claimed < 16,
                "O(1) cancel must stop claiming remaining chunks immediately (claimed {claimed} of {total_chunks})"
            );
            assert_eq!(cancel_pool.nested_reject_count(), 0);
            cancel_pool.shutdown();
        }

        // 5. HOT=1 zero deadlock (concurrent external BaseDeepTargetBounds single-flight +
        //    nested invocation from INSIDE the sole HOT=1 worker thread)!
        {
            let hot1 = FlatComputePool::new_custom("mev-hot-", ComputePoolKind::Hot, 1);
            let fresh_table = FrozenClosureTable::build_on_pool(
                &session,
                &[0, 1, 2, 6],
                true,
                5,
                &hot1,
                FlatExecHint::cutover(),
            )
            .expect("build on hot1");
            assert_eq!(fresh_table.base_deep_compute_count(), 0);

            // 5a. 4 external coordinator threads concurrently call `get_or_build_base_deep_bounds`
            //     for the same target (outside HOT=1 pool!) -> single-flight computes ONCE and
            //     all 4 share exact same Arc<BaseDeepTargetBounds>, then run 6-hop enum on HOT=1!
            struct PauseClock {
                entered: Arc<(Mutex<bool>, Condvar)>,
                release: Arc<(Mutex<bool>, Condvar)>,
                calls: AtomicUsize,
            }
            impl RuntimeClock for PauseClock {
                fn now_unix_ms(&self) -> u64 {
                    if self.calls.fetch_add(1, AtomicOrdering::SeqCst) == 0 {
                        {
                            let mut g = self.entered.0.lock().unwrap();
                            *g = true;
                            self.entered.1.notify_all();
                        }
                        let mut r = self.release.0.lock().unwrap();
                        while !*r {
                            let (next, _) = self
                                .release
                                .1
                                .wait_timeout(r, Duration::from_secs(5))
                                .unwrap();
                            r = next;
                        }
                    }
                    1_000
                }
            }

            let entered = Arc::new((Mutex::new(false), Condvar::new()));
            let release = Arc::new((Mutex::new(false), Condvar::new()));
            let t_leader = fresh_table.shallow_clone();
            let e_c = Arc::clone(&entered);
            let r_c = Arc::clone(&release);
            let leader_handle = std::thread::spawn(move || {
                let clock = PauseClock {
                    entered: e_c,
                    release: r_c,
                    calls: AtomicUsize::new(0),
                };
                t_leader.get_or_build_base_deep_bounds(
                    0,
                    true,
                    None,
                    10_000.0,
                    &AtomicBool::new(false),
                    Some(&clock),
                    &AtomicBool::new(false),
                )
            });

            // Wait until external leader is actively inside `compute_base_ub3`.
            {
                let mut g = entered.0.lock().unwrap();
                let start = Instant::now();
                while !*g && start.elapsed() < Duration::from_secs(5) {
                    let (next, _) = entered
                        .1
                        .wait_timeout(g, Duration::from_millis(50))
                        .unwrap();
                    g = next;
                }
                assert!(*g, "leader must enter compute_base_ub3");
            }

            // 5b. Spawn 2 external coordinator followers (waiting cleanly outside HOT=1).
            let follower_barrier = Arc::new(Barrier::new(3));
            let mut follower_handles = Vec::new();
            for _ in 0..2 {
                let ft = fresh_table.shallow_clone();
                let fb = Arc::clone(&follower_barrier);
                follower_handles.push(std::thread::spawn(move || {
                    fb.wait();
                    ft.get_or_build_base_deep_bounds(
                        0,
                        true,
                        None,
                        f64::INFINITY,
                        &AtomicBool::new(false),
                        None,
                        &AtomicBool::new(false),
                    )
                }));
            }
            follower_barrier.wait();
            std::thread::sleep(Duration::from_millis(5));

            // 5c. WHILE the external leader is STILL paused on target `0`, invoke
            //     `get_or_build_base_deep_bounds(0, true, ...)` + `enumerate_with_frozen_closure_slices_on_pool`
            //     from INSIDE the sole `HOT=1` worker thread!
            //     It MUST NOT park on a Condvar, MUST NOT deadlock, MUST return bit-exact results,
            //     and MUST record 0 `NestedSubmissionForbidden`!
            let hot1_clone = Arc::clone(&hot1);
            let table_in_worker = fresh_table.shallow_clone();
            let session_edges_for_worker = edges.clone();
            let token_names_for_worker = token_names.clone();
            let is_proto_for_worker = is_proto.clone();
            let ov_root_for_worker = ov_root_ids.clone();
            let ov_words_for_worker = ov_words.clone();
            let ov_offsets_for_worker = ov_offsets.clone();
            let ov_has_for_worker = ov_has.clone();
            let ov_vf_for_worker = ov_vf.clone();
            let ov_qf_for_worker = ov_qf.clone();
            let ov_roles_for_worker = ov_roles.clone();
            let nested_res = hot1
                .run_single(
                    mev_revm::FlatJobSpec::new(
                        "c12-2c-hot1-nested-check",
                        ComputePriorityTier::HighPriority,
                        ComputeStage::Enum,
                    ),
                    Arc::new(AtomicBool::new(false)),
                    move || {
                        assert!(
                            is_current_thread_in_any_flat_pool(),
                            "must be executing inside HOT=1 flat worker"
                        );
                        // Non-blocking worker fallback on single-flight collision (ZERO Condvar!)
                        let b = table_in_worker
                            .get_or_build_base_deep_bounds(
                                0,
                                true,
                                None,
                                f64::INFINITY,
                                &AtomicBool::new(false),
                                None,
                                &AtomicBool::new(false),
                            )
                            .expect("worker non-blocking base deep bounds");
                        assert!(b.base_ub4().is_some());

                        // Nested build + nested 6-hop enumeration inside HOT=1 worker -> inline
                        // fallback with ZERO NestedSubmissionForbidden and ZERO deadlock!
                        let t_refs: Vec<&str> =
                            token_names_for_worker.iter().map(String::as_str).collect();
                        let inner_session = init_session(
                            &session_edges_for_worker,
                            &t_refs,
                            pool_id + 1,
                            Some(&is_proto_for_worker),
                        );
                        let inner_table = FrozenClosureTable::build_on_pool(
                            &inner_session,
                            &[0, 1, 2, 6],
                            true,
                            5,
                            &hot1_clone,
                            FlatExecHint::cutover(),
                        )
                        .expect("nested build on HOT=1 must run inline without deadlock");
                        let mut out = Vec::new();
                        enumerate_with_frozen_closure_slices_on_pool(
                            &inner_session,
                            &inner_table,
                            CompactJointOverlaySlices {
                                indices: &ov_root_for_worker,
                                has_value: &ov_has_for_worker,
                                val_float: &ov_vf_for_worker,
                                quote_float: &ov_qf_for_worker,
                                bigint_words: &ov_words_for_worker,
                                bigint_offsets: &ov_offsets_for_worker,
                                signal_buys: &[],
                                signal_sells: &[],
                                funding_tokens: &[0, 1],
                                funding_empty: false,
                                min_spread_bps: 10.0,
                                max_hops: 6.0,
                                allow_repeated_pools: false,
                                allow_repeated_tokens: false,
                                allow_protocol_repeats: true,
                                prefix_pruning_enabled: false,
                                max_prefix_drawdown_bps: 500.0,
                                hop_tokens_per_step: 0.0,
                                deadline_at_ms: f64::INFINITY,
                                threads: 4,
                                memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                                max_results: Some(16),
                                require_overlay_edge: true,
                                overlay_role_mask: Some(&ov_roles_for_worker),
                                required_role_mask: 1,
                                cancel_flag: None,
                            },
                            None,
                            false,
                            &hot1_clone,
                            FlatExecHint::r2().with_stage(ComputeStage::Enum),
                            |path, n, d| {
                                out.push((path.to_vec(), n.clone(), d.clone()));
                                Ok(())
                            },
                        )
                        .expect("nested enum on HOT=1 must run inline without deadlock");
                        out
                    },
                )
                .expect("HOT=1 nested run_single must succeed without deadlock");

            assert_eq!(
                &nested_res,
                ref_cap16.as_ref().unwrap(),
                "nested inline HOT=1 enum output must be bit-identical to external flat execution"
            );

            // Release the external leader and confirm external leader + followers all share exact Arc!
            {
                let mut r = release.0.lock().unwrap();
                *r = true;
                release.1.notify_all();
            }
            let leader_arc = leader_handle.join().unwrap().expect("leader arc");
            for fh in follower_handles {
                let farc = fh.join().unwrap().expect("follower arc");
                assert!(
                    Arc::ptr_eq(&leader_arc, &farc),
                    "external coordinator followers must share single-flight Arc with leader"
                );
            }
            assert_eq!(
                hot1.nested_reject_count(),
                0,
                "HOT=1 nested execution must record 0 NestedSubmissionForbidden"
            );
            hot1.shutdown();
        }
    }

    #[test]
    fn c12_3c_p1_exact_block_proto_ub_matches_uncapped_oracle_and_prunes_dead_repeats() {
        // 1. Construct a graph where token 0 (WETH) has:
        //    - A giant high-spread DEX trap (`0 -> 1 -> 0` non-proto repeat + huge DEX fanout
        //      `0 -> 10..26 -> 0` at rate 1.50 non-proto!)
        //    - A tiny unprofitable base ERC-4626 protocol edge `27 -> 0` at rate `0.20` (so
        //      `token_has_in_proto(0) == true`, triggering `must_close_proto` on `0 -> 1 -> 0`),
        //    - PLUS genuine profitable uncapped 5-hop & 6-hop protocol-repeat cycles via both base
        //      (`4 -> 0` proto) and overlay (`5 -> 0` proto) edges!
        // 2. Verify:
        //    (a) Block-level `BaseDeepTargetBounds::base_proto_ub1..3` are tightly bounded vs DEX
        //        `base_ub3`/`base_ub4` AND strictly admissible;
        //    (b) Uncapped 2..=6 hop enumeration matches an independent brute-force exhaustive DFS
        //        oracle 100.00% bit-exact (proving zero losslessness even uncapped!);
        //    (c) On the dead-repeat-only graph (`proto_ub = 0.20` while DEX `ub = 1.50`), `P1-Exact`
        //        prunes the dead `0 -> DEX -> 0` subtree cleanly with tiny `expanded`!
        let num_tokens = 28usize;
        let token_names: Vec<String> = (0..num_tokens).map(|i| format!("T{i}")).collect();
        let token_refs: Vec<&str> = token_names.iter().map(String::as_str).collect();
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut is_proto: Vec<u8> = Vec::new();
        let mut pool_id = 1u32;
        let mut add = |u: u32, v: u32, n: u32, d: u32, proto: bool| -> u32 {
            let id = edges.len() as u32;
            edges.push((u, v, pool_id, n, d, Some((n, d))));
            is_proto.push(u8::from(proto));
            pool_id += 1;
            id
        };

        // Dead DEX trap subgraph: `0 -r0-> 1 -np-> 0` plus rich non-proto DEX web on `10..25`.
        let r0 = add(0, 1, 1_010, 1_000, false);
        let _e_1_0_np = add(1, 0, 1_010, 1_000, false);
        for k in 10u32..24u32 {
            add(0, k, 1_200, 1_000, false);
            add(k, 0, 1_200, 1_000, false);
            if k + 1 < 24 {
                add(k, k + 1, 1_100, 1_000, false);
            }
        }
        // Unprofitable base protocol edge into token 0 (`27 -> 0` at 0.20): makes `token_has_in_proto(0) == true`.
        add(0, 27, 900, 1_000, false);
        add(27, 0, 200, 1_000, true);

        // Profitable 5-hop & 6-hop protocol-repeat cycles:
        // 5-hop: `0 -r0-> 1 -np-> 0 -> 2 -> 3 -proto-> 0`
        // 6-hop: `0 -r0-> 1 -np-> 0 -> 2 -> 4 -> 3 -proto-> 0`
        // Overlay-proto 5-hop: `0 -r0-> 1 -np-> 0 -> 2 -> 5 -ov_proto-> 0`
        add(0, 2, 1_030, 1_000, false);
        add(2, 3, 1_030, 1_000, false);
        add(3, 0, 1_030, 1_000, true);
        add(2, 4, 1_025, 1_000, false);
        add(4, 3, 1_025, 1_000, false);
        add(2, 5, 1_020, 1_000, false);
        let ov_proto_slot = add(5, 0, 500, 1_000, true); // base rate 0.50, boosted by overlay to 1.05!

        let session = init_session(&edges, &token_refs, pool_id + 1, Some(&is_proto));
        session
            .build_frozen_closure_with_hops(&[0, 1, 2], true, 5)
            .unwrap();
        let table = session.frozen_closure().unwrap();

        let base_deep = table
            .get_or_build_base_deep_bounds(
                0,
                true,
                None,
                f64::INFINITY,
                &AtomicBool::new(false),
                None,
                &AtomicBool::new(false),
            )
            .expect("base deep bounds for token 0");
        assert!(
            !base_deep.base_proto_ub1().is_empty()
                && !base_deep.base_proto_ub2().is_empty()
                && !base_deep.base_proto_ub3().is_empty(),
            "base_proto_ub1..3 must be populated when token 0 has incoming base protocol edges"
        );
        // `base_proto_ub3` must be strictly tighter than all-DEX `base_ub3` (no 1.2^3 DEX inflation).
        let lid_0 = table.live_tok_id(0) as usize;
        assert!(
            base_deep.base_proto_ub3()[lid_0] < base_deep.base_ub3()[lid_0],
            "base_proto_ub3 ({}) must be strictly tighter than all-DEX base_ub3 ({})",
            base_deep.base_proto_ub3()[lid_0],
            base_deep.base_ub3()[lid_0]
        );

        let (words, offsets) = pack_u32_words(&[
            (1_010, 1_000, Some((1_010, 1_000))),
            (1_050, 1_000, Some((1_050, 1_000))),
        ]);
        let mut got_uncapped: Vec<(Vec<usize>, BigUint, BigUint)> = Vec::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &[r0, ov_proto_slot],
                    has_value: &[1, 1],
                    val_float: &[1.01, 1.05],
                    quote_float: &[1.01, 1.05],
                    bigint_words: &words,
                    bigint_offsets: &offsets,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 6.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 500.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 2,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    max_results: None,
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&[1, 2]),
                    required_role_mask: 1,
                    cancel_flag: None,
                },
                |path, n, d| {
                    got_uncapped.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();

        // Brute-force exhaustive oracle over the exact effective graph (with `ov_proto_slot` at 1050/1000).
        let mut eff_edges = edges.clone();
        eff_edges[ov_proto_slot as usize].3 = 1_050;
        let mut adj: HashMap<u32, Vec<(usize, u32, u32, u64, u64, bool)>> = HashMap::new();
        for (slot, &(u, v, pool, n, d, _)) in eff_edges.iter().enumerate() {
            adj.entry(u)
                .or_default()
                .push((slot, v, pool, n as u64, d as u64, is_proto[slot] != 0));
        }
        let mut oracle_map: HashMap<RouteKey, (Vec<usize>, BigUint, BigUint)> = HashMap::new();
        #[allow(clippy::too_many_arguments)]
        fn brute_oracle(
            session: &JointSessionState,
            adj: &HashMap<u32, Vec<(usize, u32, u32, u64, u64, bool)>>,
            eff_edges: &[(u32, u32, u32, u32, u32, Option<(u32, u32)>)],
            r0: usize,
            curr: u32,
            target: u32,
            path: &mut Vec<usize>,
            pools: &mut Vec<u32>,
            n: BigUint,
            d: BigUint,
            out: &mut HashMap<RouteKey, (Vec<usize>, BigUint, BigUint)>,
        ) {
            if path.len() >= 2
                && curr == target
                && path.contains(&r0)
                && (&n * BigUint::from(10_000u32) > &d * BigUint::from(10_010u32))
            {
                let mut best_rot: Option<Vec<usize>> = None;
                for rot in 0..path.len() {
                    if eff_edges[path[rot]].0 != 0 {
                        continue;
                    }
                    let mut cand = Vec::with_capacity(path.len());
                    cand.extend_from_slice(&path[rot..]);
                    cand.extend_from_slice(&path[..rot]);
                    if !is_protocol_repeat_eligible_closure(session, &cand) {
                        continue;
                    }
                    if best_rot.as_ref().is_none_or(|b| cand < *b) {
                        best_rot = Some(cand);
                    }
                }
                if let Some(canon) = best_rot {
                    out.entry(RouteKey::from_slice(&canon))
                        .or_insert((canon, n.clone(), d.clone()));
                }
            }
            if path.len() == 6 {
                return;
            }
            if let Some(outs) = adj.get(&curr) {
                for &(slot, nxt, pool, en, ed, _) in outs {
                    if pools.contains(&pool) {
                        continue;
                    }
                    path.push(slot);
                    pools.push(pool);
                    brute_oracle(
                        session,
                        adj,
                        eff_edges,
                        r0,
                        nxt,
                        target,
                        path,
                        pools,
                        &n * BigUint::from(en),
                        &d * BigUint::from(ed),
                        out,
                    );
                    path.pop();
                    pools.pop();
                }
            }
        }
        let mut p_buf = vec![r0 as usize];
        let mut pl_buf = vec![eff_edges[r0 as usize].2];
        brute_oracle(
            &session,
            &adj,
            &eff_edges,
            r0 as usize,
            1,
            0,
            &mut p_buf,
            &mut pl_buf,
            BigUint::from(1_010u32),
            BigUint::from(1_000u32),
            &mut oracle_map,
        );

        let mut got_map: HashMap<RouteKey, (BigUint, BigUint)> = HashMap::new();
        for (p, n, d) in &got_uncapped {
            got_map.insert(RouteKey::from_slice(p), (n.clone(), d.clone()));
        }
        assert!(
            got_uncapped.iter().any(|(p, _, _)| p.len() == 5)
                && got_uncapped.iter().any(|(p, _, _)| p.len() == 6),
            "expected both 5-hop and 6-hop protocol-repeat cycles in uncapped output"
        );
        assert_eq!(
            got_map.len(),
            oracle_map.len(),
            "P1-Exact uncapped output count must match brute-force oracle 100%"
        );
        for (k, (_, on, od)) in &oracle_map {
            let (gn, gd) = got_map
                .get(k)
                .expect("every oracle cycle must appear in P1-Exact uncapped output");
            assert_eq!(gn * od, on * gd, "exact rational spread mismatch");
        }

        // Part 2: Pure dead-repeat pruning check (only dead `27 -> 0` proto edge at `0.05` on a
        // huge 20-node DEX graph -> `P1-Exact` prunes all dead `0 -> DEX -> 0` branches immediately!).
        let mut dead_edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut dead_proto: Vec<u8> = Vec::new();
        let mut dp = 1u32;
        let mut add_d = |u: u32, v: u32, n: u32, d: u32, proto: bool| -> u32 {
            let id = dead_edges.len() as u32;
            dead_edges.push((u, v, dp, n, d, Some((n, d))));
            dead_proto.push(u8::from(proto));
            dp += 1;
            id
        };
        let dr0 = add_d(0, 1, 1_010, 1_000, false);
        add_d(1, 0, 1_005, 1_000, false); // non-proto return to 0!
        for k in 2u32..18u32 {
            add_d(0, k, 1_002, 1_000, false);
            add_d(k, 0, 1_002, 1_000, false);
            for j in 2u32..18u32 {
                if j != k {
                    add_d(k, j, 1_001, 1_000, false);
                }
            }
        }
        add_d(0, 18, 900, 1_000, false);
        add_d(18, 0, 50, 1_000, true); // tiny dead protocol edge `0.05` into WETH!
        let d_names: Vec<String> = (0..19).map(|i| format!("D{i}")).collect();
        let d_refs: Vec<&str> = d_names.iter().map(String::as_str).collect();
        let d_sess = init_session(&dead_edges, &d_refs, dp + 1, Some(&dead_proto));
        d_sess
            .build_frozen_closure_with_hops(&[0, 1], true, 5)
            .unwrap();
        let (dw, doff) = pack_u32_words(&[(1_010, 1_000, Some((1_010, 1_000)))]);
        let mut dead_out = Vec::new();
        let d_stats = d_sess
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &[dr0],
                    has_value: &[1],
                    val_float: &[1.01],
                    quote_float: &[1.01],
                    bigint_words: &dw,
                    bigint_offsets: &doff,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0],
                    funding_empty: false,
                    min_spread_bps: 100.0,
                    max_hops: 6.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 500.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    max_results: Some(32),
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&[1]),
                    required_role_mask: 1,
                    cancel_flag: None,
                },
                |path, n, d| {
                    dead_out.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();
        // Without P1-Exact, `0 -> 1 -> 0` would explore 16^3 = 4096+ dead 5-6 hop states;
        // with P1-Exact `base_proto_ub3` (`<= 0.06`), `must_close_proto` prunes immediately!
        assert!(
            d_stats.expanded < 200.0,
            "P1-Exact must prune dead WETH->DEX->WETH repeat branches (expanded={})",
            d_stats.expanded
        );
    }

    #[test]
    fn c12_3c_p3_minimax_token_scale_collapses_global_ub1_losslessly() {
        // Multi-decimal heterogeneous-scale graph where naive single-pass BFS visits a low-rate
        // trap edge `0 -> 1` (1e-12) first while a parallel `0 -> 1` edge has rate 1e0, leaving
        // single-pass BFS with `max_global_edge_ub1 >= 1e12`, whereas P3 bidirectional minimax
        // log-potential relaxation collapses `max_global_edge_ub1 < 10.0` while keeping every
        // closed-cycle product invariant (= 1.0) and uncapped 2..=6 hop enumeration 100% lossless!
        let token_refs = ["WETH", "USDC6", "WBTC8", "SHIB18", "LONG_TAIL"];
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut pool_id = 1u32;
        let mut add = |u: u32, v: u32, n: u32, d: u32| -> u32 {
            let id = edges.len() as u32;
            edges.push((u, v, pool_id, n, d, Some((1, 1))));
            pool_id += 1;
            id
        };

        // WETH(0) <-> USDC6(1) at ~2e-6 scale, with an outlier bad-quote edge 1e-9!
        let r0 = add(0, 1, 2_020, 1_000_000_000); // ~2.02e-6
        add(0, 1, 1, 1_000_000_000); // 2000x spread distortion if picked by single-pass BFS!
        add(1, 0, 500_000, 1); // ~5e5 -> 2-hop cycle product = 1.01 (100 bps)
        // USDC6(1) <-> WBTC8(2) at 1e-4 / 1e4
        add(1, 2, 1, 10_000);
        add(2, 1, 10_050, 1);
        // WBTC8(2) <-> SHIB18(3) at 1e9 / 1e-9
        add(2, 3, 1_000_000_000, 1);
        add(3, 2, 1, 995_000_000);
        // SHIB18(3) <-> LONG_TAIL(4) <-> WETH(0)
        add(3, 4, 1_000, 1_000);
        add(4, 3, 1_000, 1_000);
        // 5-hop `0 -> 1 -> 2 -> 3 -> 4 -> 0`:
        // raw product = (2020/1e9) * (1/1e4) * (1e9/1) * 1 * (5_100 / 1_000) = 1.0302 (+302 bps)!
        add(4, 0, 5_100, 1_000);
        add(0, 4, 1_000, 5_100);

        let session = init_session(&edges, &token_refs, pool_id + 1, None);
        session
            .build_frozen_closure_with_hops(&[0, 1, 2], false, 5)
            .unwrap();
        let table = session.frozen_closure().unwrap();

        assert!(
            table.max_global_edge_ub1() < 10.0,
            "P3 minimax token_scale must collapse max_global_edge_ub1 < 10.0, got {}",
            table.max_global_edge_ub1()
        );

        // Verify exact telescoping cycle product invariant on every cycle:
        // prod_i norm_rate(r_i, scale[u_i], scale[v_i]) == prod_i r_i (within f64 epsilon)!
        let cycle_edges = [
            (0u32, 1u32, 2_020.0 / 1e9),
            (1, 2, 1.0 / 1e4),
            (2, 3, 1e9),
            (3, 4, 1.0),
            (4, 0, 5_100.0 / 1_000.0),
        ];
        let mut raw_prod = 1.0_f64;
        let mut norm_prod = 1.0_f64;
        for &(u, v, r) in &cycle_edges {
            raw_prod *= r;
            norm_prod *= norm_rate(r, table.scale_of(u), table.scale_of(v));
        }
        assert!(
            (norm_prod - raw_prod).abs() / raw_prod < 1e-11,
            "cycle telescoping invariant violated: raw={raw_prod} norm={norm_prod}"
        );

        // Verify uncapped 2..=5 hop lossless recall finds the 5-hop cycle cleanly!
        let (words, offsets) = pack_u32_words(&[(2_020, 1_000_000_000, None)]);
        let mut out = Vec::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &[r0],
                    has_value: &[1],
                    val_float: &[1.0],
                    quote_float: &[2_020.0 / 1e9],
                    bigint_words: &words,
                    bigint_offsets: &offsets,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 6.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: false,
                    prefix_pruning_enabled: false,
                    max_prefix_drawdown_bps: 500.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 2,
                    memory_limit_bytes: 256.0 * 1024.0 * 1024.0,
                    max_results: None,
                    require_overlay_edge: true,
                    overlay_role_mask: Some(&[1]),
                    required_role_mask: 1,
                    cancel_flag: None,
                },
                |path, n, d| {
                    out.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();
        assert!(
            out.iter().any(|(p, _, _)| p.len() == 2) && out.iter().any(|(p, _, _)| p.len() == 5),
            "P3 minimax scales must preserve all 2-hop and 5-hop profitable cycles losslessly (got {})",
            out.len()
        );
    }

    #[test]
    fn c14_1_low_level_capped_dedups_rotations_preferring_non_zero_weth_and_uncapped_keeps_oracle() {
        // Put WETH intentionally at non-zero token ID 2 (`["USDC", "USDT", "WETH", "DAI"]`)
        // to prove WETH preference works regardless of token interning ID, AND verify:
        // - Low-level `max_results: None` keeps all 3 funded rotations (exact-oracle contract);
        // - Low-level `max_results: Some(16)` collapses to 1 cycle starting at WETH (tid 2),
        //   and collapses a non-WETH cycle (`USDC -> USDT -> DAI -> USDC`) to 1 cycle starting at
        //   deterministic smallest funded token ID (`USDC` = tid 0).
        let tokens = ["USDC", "USDT", "WETH", "DAI"];
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = Vec::new();
        let mut p = 0u32;
        let mut add = |u: u32, v: u32, num: u32| -> usize {
            let idx = edges.len();
            edges.push((u, v, p, num, 10_000, Some((num, 10_000))));
            p += 1;
            idx
        };

        // Trigger overlay edge `0 (USDC) -> 1 (USDT)` (starts at USDC, NOT WETH!)
        let e_usdc_usdt = add(0, 1, 10_000);
        // WETH cycle: `USDC(0) -> USDT(1) -> WETH(2) -> USDC(0)`
        let e_usdt_weth = add(1, 2, 10_150);
        let e_weth_usdc = add(2, 0, 10_150);
        // Non-WETH cycle: `USDC(0) -> USDT(1) -> DAI(3) -> USDC(0)`
        let e_usdt_dai = add(1, 3, 10_120);
        let e_dai_usdc = add(3, 0, 10_120);

        let session = init_session(&edges, &tokens, p, None);
        session
            .build_frozen_closure_with_hops(&[0, 1, 2, 3], true, 3)
            .unwrap();

        let (ov_w, ov_o) = pack_u32_words(&[(10_200, 10_000, Some((10_200, 10_000)))]);
        let run = |cap: Option<u32>| -> Vec<Vec<usize>> {
            let mut out = Vec::new();
            session
                .enumerate_with_frozen_closure_slices(
                    CompactJointOverlaySlices {
                        indices: &[e_usdc_usdt as u32],
                        has_value: &[1],
                        val_float: &[1.02],
                        quote_float: &[1.02],
                        bigint_words: &ov_w,
                        bigint_offsets: &ov_o,
                        signal_buys: &[],
                        signal_sells: &[],
                        funding_tokens: &[3, 1, 0, 2],
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 3.0,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: false,
                        prefix_pruning_enabled: false,
                        max_prefix_drawdown_bps: 500.0,
                        hop_tokens_per_step: 0.0,
                        deadline_at_ms: f64::INFINITY,
                        threads: 2,
                        memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                        max_results: cap,
                        require_overlay_edge: true,
                        overlay_role_mask: Some(&[1]),
                        required_role_mask: 1,
                        cancel_flag: None,
                    },
                    |path, _, _| {
                        out.push(path.to_vec());
                        Ok(())
                    },
                )
                .unwrap();
            out
        };

        // Uncapped low-level exact-oracle preserves all 3 funded rotations per 3-hop cycle (6 total).
        let uncapped = run(None);
        assert_eq!(uncapped.len(), 6);

        // Capped mode deduplicates cyclic rotations before cap (strictly 2 unique physical cycles!).
        let capped = run(Some(16));
        assert_eq!(capped.len(), 2);
        assert_eq!(
            capped[0],
            vec![e_weth_usdc, e_usdc_usdt, e_usdt_weth],
            "WETH-containing cycle must rotate to WETH start even when WETH has tid=2"
        );
        assert_eq!(
            capped[1],
            vec![e_usdc_usdt, e_usdt_dai, e_dai_usdc],
            "non-WETH cycle must rotate deterministically to smallest funded token ID (USDC=0)"
        );
    }

    #[test]
    fn select_r3a_seats_preserves_maker_bucketed_order_and_synthesized_incumbent() {
        use crate::econ_rules::{
            hop_bucket_index, prepare_r3a_seat_selection_with_maker_buckets, EdgeTopologyIndex,
            EdgeTopologyRecord, MakerBucketSeatConfig, R3aSeatPrepInput, RankedCycleCandidate,
            SeatFilterReason, TokenMarkRate,
        };
        use alloy_primitives::{Address, U256};
        use std::collections::{BTreeMap, BTreeSet};

        let weth = Address::repeat_byte(0x01);
        let usdc = Address::repeat_byte(0x02);
        let mut edges = Vec::new();
        let mut edge_maker_mask = HashMap::new();
        let mut quotes = HashMap::new();

        let mut add_e = |id: &str, inst: &str, tin: Address, tout: Address, mask: u64| {
            edges.push(EdgeTopologyRecord {
                edge_id: id.to_string(),
                instance_key: inst.to_string(),
                token_in: tin,
                token_out: tout,
                resources: vec![inst.to_string()],
                conflict_resources: vec![inst.to_string()],
                depth_score: None,
                leaves_standing_position: false,
                conversion: true,
            });
            if mask != 0 {
                edge_maker_mask.insert(id.to_string(), mask);
            }
            quotes.insert(
                id.to_string(),
                (U256::from(1_000_000u64), U256::from(1_020_000u64)),
            );
        };

        // bit 0 = FakeZero (0 bps), bit 1 = Goliath (9000 bps), bit 2 = ElZorro (7000 bps), bit 3 = Wilbrr (5000 bps)
        add_e("fake", "m_fake", weth, usdc, 1 << 0);
        add_e("goliath", "m_goliath", weth, usdc, 1 << 1);
        add_e("elzorro", "m_elzorro", weth, usdc, 1 << 2);
        add_e("wilbrr", "m_wilbrr", usdc, weth, 1 << 3);

        let mut ranked = Vec::new();
        let mut r = 1usize;
        for i in 0..20usize {
            let p = format!("p_fake_{i}");
            add_e(&p, &p, usdc, weth, 0);
            ranked.push(RankedCycleCandidate {
                edge_ids: vec!["fake".into(), p],
                spread_num: BigUint::from(120u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 3_000.0 - i as f64,
                hops: 2,
                hop_bucket: hop_bucket_index(2),
                in_bucket_rank: i + 1,
                merged_rank: r,
            });
            r += 1;
        }
        // 7 pure Goliath cycles (exceeds MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL = 6 if closure were allowed to cap them!)
        for i in 0..7usize {
            let p = format!("p_gol_{i}");
            add_e(&p, &p, usdc, weth, 0);
            ranked.push(RankedCycleCandidate {
                edge_ids: vec!["goliath".into(), p],
                spread_num: BigUint::from(103u32),
                spread_den: BigUint::from(100u32),
                spread_bps: 200.0 - i as f64,
                hops: 2,
                hop_bucket: 0,
                in_bucket_rank: 21 + i,
                merged_rank: r,
            });
            r += 1;
        }
        add_e("p_ez", "p_ez", usdc, weth, 0);
        ranked.push(RankedCycleCandidate {
            edge_ids: vec!["elzorro".into(), "p_ez".into()],
            spread_num: BigUint::from(102u32),
            spread_den: BigUint::from(100u32),
            spread_bps: 160.0,
            hops: 2,
            hop_bucket: 0,
            in_bucket_rank: 28,
            merged_rank: r,
        });
        r += 1;
        ranked.push(RankedCycleCandidate {
            edge_ids: vec!["goliath".into(), "wilbrr".into()],
            spread_num: BigUint::from(104u32),
            spread_den: BigUint::from(100u32),
            spread_bps: 350.0,
            hops: 2,
            hop_bucket: 0,
            in_bucket_rank: 29,
            merged_rank: r,
        });

        // Absent incumbent route to test synthesized Seat #1 (`-1`) alongside 27 bucketed seats!
        add_e("p_inc", "p_inc", usdc, weth, 0);
        let synth_inc_edges = vec!["elzorro".to_string(), "p_inc".to_string()];

        let index = EdgeTopologyIndex::from_records(edges);
        let marks = BTreeMap::from([(weth, TokenMarkRate::one())]);
        let rel = [0u16, 9_000, 7_000, 5_000];
        let cfg_maker = MakerBucketSeatConfig {
            edge_maker_mask: &edge_maker_mask,
            maker_reliability_bps: &rel,
        };
        let prep = prepare_r3a_seat_selection_with_maker_buckets(
            &R3aSeatPrepInput {
                ranked_candidates: &ranked,
                pre_filter_reasons: &[],
                index: &index,
                active_quotes: &quotes,
                base_quotes: &HashMap::new(),
                token_marks: &marks,
                weth_address: weth,
                disabled_edge_ids: &BTreeSet::new(),
                rejected_pool_instance_keys: &HashSet::new(),
                touched_instance_keys: &HashSet::new(),
                incumbent_route_edge_ids: Some(&synth_inc_edges),
                max_cycles: 28,
                distinct_scan_cap: 112,
                multi_cycle_packing_enabled: true,
                requested_fine_top_k: None,
            },
            Some(&cfg_maker),
        );
        assert!(prep.synthesized_incumbent.is_some());

        let to_r = |r: SeatFilterReason| match r {
            SeatFilterReason::ScanCap => R3aFilterReason::ScanCap,
            SeatFilterReason::DuplicatePoolSet => R3aFilterReason::DuplicatePoolSet,
            SeatFilterReason::RejectCachePool => R3aFilterReason::RejectCachePool,
            SeatFilterReason::RejectCacheOverlayWatermark => {
                R3aFilterReason::RejectCacheOverlayWatermark
            }
            SeatFilterReason::RejectCacheRoute => R3aFilterReason::RejectCacheRoute,
            SeatFilterReason::SeatCap => R3aFilterReason::SeatCap,
            SeatFilterReason::DeadlineExpired => R3aFilterReason::DeadlineExpired,
        };
        let inputs: Vec<R3aSeatCandidateInput> = prep
            .candidates
            .iter()
            .map(|c| R3aSeatCandidateInput {
                edge_ids: c.edge_ids.clone(),
                pool_set_key: c.pool_set_key.clone(),
                spread_bps: c.spread_bps,
                capacity_weth: BigUint::from(0u32),
                pre_filter_reason: c.pre_filter_reason.map(to_r),
            })
            .collect();
        let synth = prep.synthesized_incumbent.as_ref().map(|c| R3aSeatCandidateInput {
            edge_ids: c.edge_ids.clone(),
            pool_set_key: c.pool_set_key.clone(),
            spread_bps: c.spread_bps,
            capacity_weth: BigUint::from(0u32),
            pre_filter_reason: None,
        });

        let out = select_r3a_seats(
            &inputs,
            &R3aSeatSelectionConfig {
                max_cycles: 28,
                distinct_scan_cap: 112,
                has_capacity: false,
                incumbent_route_keys: prep.incumbent_route_keys.clone(),
                synthesized_incumbent: synth,
            },
        );
        assert_eq!(out.distinct_pool_count, ranked.len());
        assert_eq!(out.selected_indices.len(), 28);
        assert_eq!(out.selected_indices[0], -1, "synthesized incumbent MUST be Seat #1");

        // All 7 Goliath pools, pure ElZorro, and Wilbrr + Goliath must appear immediately after Seat #1!
        let selected_edges: Vec<&Vec<String>> = out
            .selected_indices
            .iter()
            .filter(|&&idx| idx >= 0)
            .map(|&idx| &prep.candidates[idx as usize].edge_ids)
            .collect();
        for i in 0..7usize {
            assert!(
                selected_edges
                    .iter()
                    .any(|e| **e == vec!["goliath".to_string(), format!("p_gol_{i}")]),
                "all 7 Goliath pools (including 7th past MAX_2HOP_NOVEL_UNWIND_SEATS_PER_POOL=6) MUST survive select_r3a_seats!"
            );
        }
        assert!(selected_edges
            .iter()
            .any(|e| **e == vec!["elzorro".to_string(), "p_ez".to_string()]));
        assert!(selected_edges
            .iter()
            .any(|e| **e == vec!["goliath".to_string(), "wilbrr".to_string()]));
    }
}
