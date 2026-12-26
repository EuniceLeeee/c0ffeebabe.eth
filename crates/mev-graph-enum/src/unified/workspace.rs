//! Per-thread reusable search workspace (`UnifiedWorkerState`) and dual-bound fast-float +
//! exact `BigUint` prefix pruning (`PrefixBounds`), absorbed from BlockScan `joint_dfs.rs`
//! into the unified 2–6 hop lossless enumeration kernel.
//!
//! Zero recursive `Vec`/`HashSet` allocations in hot 5–6 hop loops; `#![forbid(unsafe_code)]`;
//! ZERO runtime `.unwrap()`/`.expect()`.

#![forbid(unsafe_code)]

use std::cell::RefCell;

use num_bigint::BigUint;

use crate::closure::PairSpan;
use crate::joint_dfs::{FxHashSet, JointSessionState, RouteKey};

/// Candidate middle token `(mid_tok, ub1_src_mid * ub1_mid_dst, span_src_mid, span_mid_dst, ub1_mid_dst)`.
pub(crate) type UnifiedMidCand = (u32, f64, Option<PairSpan>, Option<PairSpan>, f64);

/// Deep 5–6 hop successor `(next_tok, r1 * tail_ub, tail_ub)`.
pub(crate) type UnifiedDeepStep = (u32, f64, f64);

/// Outcome of the fast O(1) dual-bound float prefix check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrefixCheckOutcome {
    /// Strictly above `prefix_accept_bound`: guaranteed safe without `BigUint` math.
    Accept,
    /// Strictly below `prefix_reject_bound`: guaranteed pruned without `BigUint` math.
    Reject,
    /// Inside the `[prefix_reject_bound, prefix_accept_bound]` band or `val_exact_only`:
    /// must verify using exact `BigUint` multiplication.
    NeedExact,
}

/// Dual-bound fast-float + exact `BigUint` prefix pruning parameters (absorbed from `joint_dfs.rs`).
#[derive(Debug, Clone)]
pub struct PrefixBounds {
    pub enabled: bool,
    pub prefix_floor: BigUint,
    pub prefix_floor_f64: f64,
    pub prefix_reject_bound: f64,
    pub prefix_accept_bound: f64,
}

impl PrefixBounds {
    pub fn new(enabled: bool, max_prefix_drawdown_bps: f64) -> Self {
        let floor_u64 = (10_000.0 - max_prefix_drawdown_bps).clamp(0.0, 10_000.0) as u64;
        let floor_f64 = floor_u64 as f64;
        Self {
            enabled,
            prefix_floor: BigUint::from(floor_u64),
            prefix_floor_f64: floor_f64 / 10_000.0,
            prefix_reject_bound: floor_f64 * 0.999999,
            prefix_accept_bound: floor_f64 * 1.000001,
        }
    }

    /// Dual-bound fast float check (`prefix_reject_bound / prefix_accept_bound`) matching
    /// `joint_dfs.rs` verbatim: O(1) float compare outside `[0.999999, 1.000001] * prefix_floor`.
    #[inline(always)]
    pub fn check_fast(&self, val_float: f64, val_exact_only: bool) -> PrefixCheckOutcome {
        if !self.enabled {
            return PrefixCheckOutcome::Accept;
        }
        if val_exact_only || !val_float.is_finite() || val_float <= 0.0 {
            return PrefixCheckOutcome::NeedExact;
        }
        let scaled = val_float * 10_000.0;
        if scaled < self.prefix_reject_bound {
            PrefixCheckOutcome::Reject
        } else if scaled > self.prefix_accept_bound {
            PrefixCheckOutcome::Accept
        } else {
            PrefixCheckOutcome::NeedExact
        }
    }

    /// Evaluates whether a 2-edge seed `(b, s)` passes dual-bound prefix pruning.
    #[inline]
    pub fn passes_seed_pair<F>(
        &self,
        vf_b: f64,
        ex_b: bool,
        vf_s: f64,
        ex_s: bool,
        exact_prod: F,
    ) -> bool
    where
        F: FnOnce() -> (BigUint, BigUint),
    {
        if !self.enabled {
            return true;
        }
        let prod_f = vf_b * vf_s;
        let exact_only = ex_b || ex_s;
        match self.check_fast(prod_f, exact_only) {
            PrefixCheckOutcome::Accept => true,
            PrefixCheckOutcome::Reject => false,
            PrefixCheckOutcome::NeedExact => {
                let (vn, vd) = exact_prod();
                &vn * 10_000u32 >= &vd * &self.prefix_floor
            }
        }
    }

    /// Evaluates whether a closed cycle `[e_0, e_1, ..., e_{k-1}]` has a valid bidirectional
    /// left/right interleaving from seed `(e_0, e_1)` whose every intermediate prefix stays
    /// `>= prefix_floor` (100% lossless w.r.t. `joint_dfs` bidirectional expansion!).
    pub fn passes_cycle_from_seed<F>(
        &self,
        k: usize,
        val_floats: &[f64; 6],
        all_f64_clean: bool,
        exact_vals: F,
    ) -> bool
    where
        F: FnOnce() -> ([BigUint; 6], [BigUint; 6]),
    {
        if !self.enabled || k <= 1 || k > 6 {
            return true;
        }
        if k == 2 {
            // Seed (0, 1) IS the full cycle.
            if all_f64_clean {
                match self.check_fast(val_floats[0] * val_floats[1], false) {
                    PrefixCheckOutcome::Accept => return true,
                    PrefixCheckOutcome::Reject => return false,
                    PrefixCheckOutcome::NeedExact => {}
                }
            }
            let (vn, vd) = exact_vals();
            let pn = &vn[0] * &vn[1];
            let pd = &vd[0] * &vd[1];
            return &pn * 10_000u32 >= &pd * &self.prefix_floor;
        }

        if all_f64_clean {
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

            // Optimistic reject bound (`prefix_reject_bound / 10_000.0`)
            let opt_floor = self.prefix_reject_bound / 10_000.0;
            let mut memo_opt = [[0u8; 7]; 6];
            if !can_expand_f64(0, 2, k, val_floats, opt_floor, &mut memo_opt) {
                return false;
            }
            // Pessimistic accept bound (`prefix_accept_bound / 10_000.0`)
            let pess_floor = self.prefix_accept_bound / 10_000.0;
            let mut memo_pess = [[0u8; 7]; 6];
            if can_expand_f64(0, 2, k, val_floats, pess_floor, &mut memo_pess) {
                return true;
            }
        }

        // Exact BigUint DP inside the dual-bound uncertainty band or on exact-only edges.
        let (vn, vd) = exact_vals();
        let mut memo = [[0u8; 7]; 6];
        fn can_expand_exact(
            start: usize,
            len: usize,
            k: usize,
            vn: &[BigUint; 6],
            vd: &[BigUint; 6],
            prefix_floor: &BigUint,
            memo: &mut [[u8; 7]; 6],
        ) -> bool {
            if memo[start][len] != 0 {
                return memo[start][len] == 2;
            }
            let mut pn = BigUint::from(1u32);
            let mut pd = BigUint::from(1u32);
            for off in 0..len {
                let idx = (start + off) % k;
                pn *= &vn[idx];
                pd *= &vd[idx];
            }
            if &pn * 10_000u32 < &pd * prefix_floor {
                memo[start][len] = 1;
                return false;
            }
            if len == k {
                memo[start][len] = 2;
                return true;
            }
            let left_start = (start + k - 1) % k;
            let ok = can_expand_exact(left_start, len + 1, k, vn, vd, prefix_floor, memo)
                || can_expand_exact(start, len + 1, k, vn, vd, prefix_floor, memo);
            memo[start][len] = if ok { 2 } else { 1 };
            ok
        }

        can_expand_exact(0, 2, k, &vn, &vd, &self.prefix_floor, &mut memo)
    }
}

/// Per-thread reusable search workspace absorbed from `joint_dfs::WorkerSearchState` and
/// extended with 2–6 hop closure scratch buffers (zero recursive heap allocations!).
pub struct UnifiedWorkerState {
    use_small_pools: bool,
    use_small_tokens: bool,
    used_pools_small: [u32; 16],
    used_pools_len: usize,
    /// Generation-stamped O(1) pool/extra-resource conflict tracker (zero memset between frames!).
    used_pools_gen: Vec<u32>,
    pool_gen: u32,
    used_tokens_small: [u32; 16],
    used_tokens_len: usize,
    used_tokens: Vec<u8>,
    pub(crate) rotated_buf: Vec<usize>,
    pub(crate) scratch_m2: Vec<UnifiedMidCand>,
    pub(crate) scratch_seen: FxHashSet<u32>,
    pub(crate) deep_scratch: [Vec<UnifiedDeepStep>; 4],
    pub(crate) emitted_keys: FxHashSet<RouteKey>,
    pub(crate) reuse_count: u64,
}

thread_local! {
    static UNIFIED_WORKER_POOL: RefCell<Vec<UnifiedWorkerState>> = const { RefCell::new(Vec::new()) };
}

impl UnifiedWorkerState {
    fn new_empty() -> Self {
        Self {
            use_small_pools: true,
            use_small_tokens: true,
            used_pools_small: [0; 16],
            used_pools_len: 0,
            used_pools_gen: Vec::new(),
            pool_gen: 0,
            used_tokens_small: [0; 16],
            used_tokens_len: 0,
            used_tokens: Vec::new(),
            rotated_buf: Vec::with_capacity(8),
            scratch_m2: Vec::with_capacity(64),
            scratch_seen: FxHashSet::default(),
            deep_scratch: std::array::from_fn(|_| Vec::with_capacity(64)),
            emitted_keys: FxHashSet::default(),
            reuse_count: 0,
        }
    }

    /// Acquires a reusable per-thread workspace (or allocates once on first call on this thread).
    /// Returns `(workspace, was_reused)`.
    pub fn acquire(
        pools_len: usize,
        tokens_len: usize,
        max_hops: usize,
        has_extra_resources: bool,
    ) -> (Self, bool) {
        let popped = UNIFIED_WORKER_POOL.with(|cell| cell.borrow_mut().pop());
        let (mut state, reused) = match popped {
            Some(mut s) => {
                s.reuse_count = s.reuse_count.saturating_add(1);
                (s, true)
            }
            None => (Self::new_empty(), false),
        };
        state.prepare(pools_len, tokens_len, max_hops, has_extra_resources);
        (state, reused)
    }

    /// Returns this workspace to the current thread's pool, preserving heap capacities.
    pub fn release(mut self) {
        self.rotated_buf.clear();
        self.scratch_m2.clear();
        self.scratch_seen.clear();
        for row in &mut self.deep_scratch {
            row.clear();
        }
        self.emitted_keys.clear();
        self.used_pools_len = 0;
        self.used_tokens_len = 0;
        UNIFIED_WORKER_POOL.with(|cell| {
            let mut pool = cell.borrow_mut();
            if pool.len() < 16 {
                pool.push(self);
            }
        });
    }

    /// O(1) generation-stamped workspace reset for a new query.
    pub fn prepare(
        &mut self,
        pools_len: usize,
        tokens_len: usize,
        max_hops: usize,
        has_extra_resources: bool,
    ) {
        self.use_small_tokens = max_hops <= 8;
        self.use_small_pools = self.use_small_tokens && !has_extra_resources;
        self.used_pools_len = 0;
        self.used_tokens_len = 0;
        if !self.use_small_pools {
            if self.used_pools_gen.len() < pools_len {
                self.used_pools_gen.resize(pools_len, 0);
            }
            self.bump_pool_gen();
        }
        if !self.use_small_tokens {
            self.used_tokens.clear();
            self.used_tokens.resize(tokens_len, 0);
        }
        self.rotated_buf.clear();
        self.scratch_m2.clear();
        self.scratch_seen.clear();
        for row in &mut self.deep_scratch {
            row.clear();
        }
        self.emitted_keys.clear();
    }

    #[inline(always)]
    pub fn bump_pool_gen(&mut self) {
        self.used_pools_len = 0;
        if !self.use_small_pools {
            self.pool_gen = self.pool_gen.wrapping_add(1);
            if self.pool_gen == 0 {
                self.used_pools_gen.fill(0);
                self.pool_gen = 1;
            }
        }
    }

    #[inline(always)]
    pub fn has_pool(&self, pool: u32) -> bool {
        if self.use_small_pools {
            let mut i = 0;
            while i < self.used_pools_len {
                if self.used_pools_small[i] == pool {
                    return true;
                }
                i += 1;
            }
            false
        } else {
            self.used_pools_gen
                .get(pool as usize)
                .is_some_and(|&g| g == self.pool_gen)
        }
    }

    #[inline(always)]
    pub fn push_pool(&mut self, pool: u32) {
        if self.use_small_pools {
            if self.used_pools_len < self.used_pools_small.len() {
                self.used_pools_small[self.used_pools_len] = pool;
                self.used_pools_len += 1;
            }
        } else if let Some(slot) = self.used_pools_gen.get_mut(pool as usize) {
            *slot = self.pool_gen;
        }
    }

    #[inline(always)]
    pub fn pop_pool(&mut self, pool: u32) {
        if self.use_small_pools {
            self.used_pools_len = self.used_pools_len.saturating_sub(1);
        } else if let Some(slot) = self.used_pools_gen.get_mut(pool as usize) {
            *slot = 0;
        }
    }

    #[inline(always)]
    pub fn edge_conflicts(
        &self,
        session: &JointSessionState,
        edge_id: u32,
        primary_pool: u32,
    ) -> bool {
        if self.has_pool(primary_pool) {
            return true;
        }
        if session.has_extra_resources() {
            for &r in session.extra_resources_of(edge_id as usize) {
                if self.has_pool(r) {
                    return true;
                }
            }
        }
        false
    }

    #[inline(always)]
    pub fn push_edge_resources(
        &mut self,
        session: &JointSessionState,
        edge_id: u32,
        primary_pool: u32,
    ) {
        self.push_pool(primary_pool);
        if session.has_extra_resources() {
            for &r in session.extra_resources_of(edge_id as usize) {
                self.push_pool(r);
            }
        }
    }

    #[inline(always)]
    pub fn pop_edge_resources(
        &mut self,
        session: &JointSessionState,
        edge_id: u32,
        primary_pool: u32,
    ) {
        if session.has_extra_resources() {
            for &r in session.extra_resources_of(edge_id as usize) {
                self.pop_pool(r);
            }
        }
        self.pop_pool(primary_pool);
    }

    #[inline(always)]
    pub fn clear_tokens(&mut self) {
        self.used_tokens_len = 0;
        if !self.use_small_tokens {
            self.used_tokens.fill(0);
        }
    }

    #[inline(always)]
    pub fn token_count(&self, tok: u32) -> u8 {
        if self.use_small_tokens {
            let mut count = 0u8;
            let mut i = 0;
            while i < self.used_tokens_len {
                if self.used_tokens_small[i] == tok {
                    count = count.saturating_add(1);
                }
                i += 1;
            }
            count
        } else {
            self.used_tokens.get(tok as usize).copied().unwrap_or(0)
        }
    }

    #[inline(always)]
    pub fn push_token(&mut self, tok: u32) {
        if self.use_small_tokens {
            if self.used_tokens_len < self.used_tokens_small.len() {
                self.used_tokens_small[self.used_tokens_len] = tok;
                self.used_tokens_len += 1;
            }
        } else if let Some(slot) = self.used_tokens.get_mut(tok as usize) {
            *slot = slot.saturating_add(1);
        }
    }

    #[inline(always)]
    pub fn pop_token(&mut self, tok: u32) {
        if self.use_small_tokens {
            self.used_tokens_len = self.used_tokens_len.saturating_sub(1);
        } else if let Some(slot) = self.used_tokens.get_mut(tok as usize) {
            *slot = slot.saturating_sub(1);
        }
    }
}
