use std::collections::{HashMap, HashSet, VecDeque};
use std::mem::size_of;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use napi::{Error, Result};
use num_bigint::BigUint;

use super::{
    above_spread, deadline_expired, integer_bytes, intern, positive, route_key_bytes, send_batch,
    Cycle, EnumerationInput, EnumerationStats, IndexedQuote, Rate, ScratchBudget, Worker,
    WorkerOutcome, WorkerStatus, CANCELLED_ERROR, CYCLE_BATCH_BYTES, CYCLE_BATCH_SIZE,
    MAX_SAFE_INTEGER,
};

const NUM_MEMO_MAX_ENTRIES: usize = 131_072;
const MEMO_MAX_ENTRIES: usize = 16_384;
const MEMO_MAX_CHARACTERS: usize = 1_048_576;
const PACK_BASE: usize = 131_072;
const PACK_CUBE: u64 = (PACK_BASE as u64) * (PACK_BASE as u64) * (PACK_BASE as u64);

fn biguint_top60(x: &BigUint) -> (f64, i32) {
    let bits = x.bits();
    if bits == 0 {
        return (0.0, 0);
    }
    if bits <= 60 {
        let digits = x.to_u64_digits();
        let val = digits.first().copied().unwrap_or(0);
        return (val as f64, 0);
    }
    let shift = bits - 60;
    let shifted = x >> shift;
    let digits = shifted.to_u64_digits();
    let val = digits.first().copied().unwrap_or(0);
    (val as f64, shift as i32)
}

fn fast_positive_ratio_float(num: &BigUint, den: &BigUint) -> f64 {
    let (mn, sn) = biguint_top60(num);
    let (md, sd) = biguint_top60(den);
    if mn <= 0.0 || md <= 0.0 || !mn.is_finite() || !md.is_finite() {
        return f64::NAN;
    }
    let exp_diff = sn - sd;
    if !(-1000..=1000).contains(&exp_diff) {
        return f64::NAN;
    }
    let q = (mn / md) * (2.0_f64).powi(exp_diff);
    if q > 0.0 && q.is_finite() {
        q
    } else {
        f64::NAN
    }
}

fn decimal_digits(mut n: usize) -> usize {
    if n == 0 {
        return 1;
    }
    let mut digits = 0;
    while n > 0 {
        digits += 1;
        n /= 10;
    }
    digits
}

fn memo_key_char_len(left: &[usize], right: &[usize]) -> usize {
    let mut len = 1; // '|'
    for (i, &v) in left.iter().enumerate() {
        if i > 0 {
            len += 1;
        }
        len += decimal_digits(v);
    }
    for (i, &v) in right.iter().enumerate() {
        if i > 0 {
            len += 1;
        }
        len += decimal_digits(v);
    }
    len
}

struct JointEdge {
    quote: IndexedQuote,
    val_num: BigUint,
    val_den: BigUint,
    val_float: f64,
    val_exact_only: bool,
    quote_float: f64,
    quote_exact_only: bool,
}

#[derive(Clone, Copy)]
struct JointSeed {
    buy: usize,
    sell: usize,
}

struct HopNeighbor<'a> {
    neighbor: &'a str,
    val_num: &'a BigUint,
    val_den: &'a BigUint,
    val_float: f64,
    ids: Vec<usize>,
}

fn select_top_hop_tokens(edges: &[JointEdge], limit: usize) -> (Vec<bool>, Vec<bool>, usize, usize) {
    let count = edges.len();
    if limit == 0 {
        let mut forward = vec![false; count];
        let mut reverse = vec![false; count];
        let mut fwd_n = 0usize;
        let mut rev_n = 0usize;
        for (i, e) in edges.iter().enumerate() {
            if e.quote.value.is_some() {
                forward[i] = true;
                reverse[i] = true;
                fwd_n += 1;
                rev_n += 1;
            }
        }
        return (forward, reverse, fwd_n, rev_n);
    }

    let select_dir = |rev: bool| -> (Vec<bool>, usize) {
        let mut roots: HashMap<&str, HashMap<&str, HopNeighbor<'_>>> = HashMap::new();
        for (id, e) in edges.iter().enumerate() {
            let Some(ref v) = e.quote.value else {
                continue;
            };
            let vf = e.val_float;
            let root = if rev {
                e.quote.token_out.as_str()
            } else {
                e.quote.token_in.as_str()
            };
            let neighbor = if rev {
                e.quote.token_in.as_str()
            } else {
                e.quote.token_out.as_str()
            };
            let neighbors = roots.entry(root).or_default();
            match neighbors.get_mut(neighbor) {
                None => {
                    neighbors.insert(
                        neighbor,
                        HopNeighbor {
                            neighbor,
                            val_num: &v.n,
                            val_den: &v.d,
                            val_float: vf,
                            ids: vec![id],
                        },
                    );
                }
                Some(group) => {
                    group.ids.push(id);
                    let mut better = false;
                    if vf.is_finite() && group.val_float.is_finite() {
                        let diff = vf - group.val_float;
                        let tol = (vf + group.val_float) * 1e-11;
                        if diff > tol {
                            better = true;
                        } else if diff >= -tol {
                            better = (&v.n * group.val_den) > (group.val_num * &v.d);
                        }
                    } else {
                        better = (&v.n * group.val_den) > (group.val_num * &v.d);
                    }
                    if better {
                        group.val_num = &v.n;
                        group.val_den = &v.d;
                        group.val_float = vf;
                    }
                }
            }
        }
        let mut selected = vec![false; count];
        let mut selected_count = 0usize;
        for (_, neighbors) in roots {
            if neighbors.len() <= limit {
                for (_, group) in neighbors {
                    for id in group.ids {
                        if !selected[id] {
                            selected[id] = true;
                            selected_count += 1;
                        }
                    }
                }
            } else {
                let mut entries: Vec<HopNeighbor<'_>> = neighbors.into_values().collect();
                entries.sort_by(|left, right| {
                    if left.val_float.is_finite() && right.val_float.is_finite() {
                        let diff = left.val_float - right.val_float;
                        let tol = (left.val_float + right.val_float) * 1e-11;
                        if diff > tol {
                            return std::cmp::Ordering::Less;
                        }
                        if diff < -tol {
                            return std::cmp::Ordering::Greater;
                        }
                    }
                    let l = left.val_num * right.val_den;
                    let r = right.val_num * left.val_den;
                    if l != r {
                        return if l > r {
                            std::cmp::Ordering::Less
                        } else {
                            std::cmp::Ordering::Greater
                        };
                    }
                    left.neighbor.cmp(right.neighbor)
                });
                for group in entries.into_iter().take(limit) {
                    for id in group.ids {
                        if !selected[id] {
                            selected[id] = true;
                            selected_count += 1;
                        }
                    }
                }
            }
        }
        (selected, selected_count)
    };

    let (fwd, fwd_n) = select_dir(false);
    let (rev, rev_n) = select_dir(true);
    (fwd, rev, fwd_n, rev_n)
}

#[derive(Clone)]
struct JointEnumerator {
    edges: Arc<Vec<JointEdge>>,
    outgoing: Arc<Vec<Vec<usize>>>,
    incoming: Arc<Vec<Vec<usize>>>,
    anchors: Arc<Vec<Vec<JointSeed>>>,
    can_start: Arc<Vec<bool>>,
    max_hops: usize,
    threshold: BigUint,
    spread_reject_bound: f64,
    prefix_floor: BigUint,
    prefix_accept_bound: f64,
    prefix_reject_bound: f64,
    allow_repeated_pools: bool,
    allow_repeated_tokens: bool,
    prefix_pruning_enabled: bool,
    pools_len: usize,
    tokens_len: usize,
    deadline_at_ms: f64,
    stats: EnumerationStats,
    memory: Arc<ScratchBudget>,
    cancelled: Option<Arc<AtomicBool>>,
}

struct WorkerSearchState {
    used_pools: Vec<u8>,
    used_tokens: Vec<u8>,
    can_pack_memo: bool,
    num_memo: HashSet<u64>,
    str_memo: HashSet<(Vec<usize>, Vec<usize>)>,
    str_memo_chars: usize,
    left: Vec<usize>,
    right: Vec<usize>,
    emitted: HashSet<Vec<usize>>,
    deduplicate_locally: bool,
}

impl JointEnumerator {
    fn expired(&mut self) -> bool {
        if self
            .cancelled
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire))
        {
            self.stats.deadline_hit = true;
            return true;
        }
        if !self.stats.deadline_hit {
            self.stats.deadline_hit = deadline_expired(self.deadline_at_ms);
        }
        self.stats.deadline_hit
    }

    fn exact_prefix_pruned(&self, left: &[usize], right: &[usize]) -> bool {
        let mut vn = BigUint::from(1u32);
        let mut vd = BigUint::from(1u32);
        for &id in left {
            let e = &self.edges[id];
            vn *= &e.val_num;
            vd *= &e.val_den;
        }
        for &id in right {
            let e = &self.edges[id];
            vn *= &e.val_num;
            vd *= &e.val_den;
        }
        &vn * 10_000u32 < &vd * &self.prefix_floor
    }

    fn emit_cycle<F>(&mut self, state: &mut WorkerSearchState, emit: &mut F) -> Result<()>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        self.stats.joins += 1.0;
        self.stats.signal_matched += 1.0;
        let path_len = state.left.len() + state.right.len();
        let mut path = Vec::with_capacity(path_len);
        let mut q_float = 1.0_f64;
        let mut q_exact = false;
        for &id in &state.left {
            path.push(id);
            let e = &self.edges[id];
            q_float *= e.quote_float;
            if e.quote_exact_only {
                q_exact = true;
            }
        }
        for &id in state.right.iter().rev() {
            path.push(id);
            let e = &self.edges[id];
            q_float *= e.quote_float;
            if e.quote_exact_only {
                q_exact = true;
            }
        }
        if !q_exact && q_float.is_finite() && q_float > 0.0 && q_float * 10_000.0 < self.spread_reject_bound {
            return Ok(());
        }
        let mut n = BigUint::from(1u32);
        let mut d = BigUint::from(1u32);
        for &id in &path {
            let r = &self.edges[id].quote.rate;
            n *= &r.n;
            d *= &r.d;
        }
        if !above_spread(&n, &d, &self.threshold) {
            return Ok(());
        }
        for start in 0..path_len {
            if self.expired() {
                return Ok(());
            }
            if !self.can_start[self.edges[path[start]].quote.from] {
                continue;
            }
            let mut rotated = Vec::with_capacity(path_len);
            for offset in 0..path_len {
                rotated.push(path[(start + offset) % path_len]);
            }
            if state.emitted.contains(&rotated) {
                continue;
            }
            state.emitted.insert(rotated.clone());
            if state.deduplicate_locally {
                self.stats.closed += 1.0;
            }
            emit(&rotated, &n, &d)?;
            if self.expired() {
                return Ok(());
            }
        }
        Ok(())
    }

    fn visit<F>(
        &mut self,
        state: &mut WorkerSearchState,
        left_token: usize,
        right_token: usize,
        val_float: f64,
        val_exact: bool,
        emit: &mut F,
    ) -> Result<()>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        let joint_states_int = self.stats.joint_states.unwrap_or(0.0) as u64;
        if self.stats.deadline_hit || ((joint_states_int & 255) == 0 && self.expired()) {
            return Ok(());
        }
        if self.prefix_pruning_enabled {
            let pruned = if !val_exact && val_float.is_finite() && val_float > 0.0 {
                let scaled = val_float * 10_000.0;
                scaled < self.prefix_reject_bound
                    || (scaled <= self.prefix_accept_bound
                        && self.exact_prefix_pruned(&state.left, &state.right))
            } else {
                self.exact_prefix_pruned(&state.left, &state.right)
            };
            if pruned {
                if let Some(ref mut v) = self.stats.prefix_pruned_joint {
                    *v += 1.0;
                }
                self.stats.prefix_pruned_total += 1.0;
                return Ok(());
            }
        }
        let hops = state.left.len() + state.right.len();
        if state.left.len() > 1 && state.right.len() > 1 && hops < self.max_hops {
            if state.can_pack_memo && hops <= 5 {
                let packed: u64 = if state.left.len() == 2 && state.right.len() == 2 {
                    (state.left[1] as u64) * (PACK_BASE as u64) + (state.right[1] as u64)
                } else if state.left.len() == 3 {
                    PACK_CUBE
                        + ((state.left[1] as u64) * (PACK_BASE as u64) + (state.left[2] as u64))
                            * (PACK_BASE as u64)
                        + (state.right[1] as u64)
                } else {
                    2 * PACK_CUBE
                        + ((state.left[1] as u64) * (PACK_BASE as u64) + (state.right[1] as u64))
                            * (PACK_BASE as u64)
                        + (state.right[2] as u64)
                };
                if state.num_memo.contains(&packed) {
                    if let Some(ref mut v) = self.stats.duplicate_states_skipped {
                        *v += 1.0;
                    }
                    return Ok(());
                }
                if state.num_memo.len() >= NUM_MEMO_MAX_ENTRIES {
                    state.num_memo.clear();
                }
                state.num_memo.insert(packed);
            } else {
                let key = (state.left.clone(), state.right.clone());
                let key_len = memo_key_char_len(&key.0, &key.1);
                if state.str_memo.contains(&key) {
                    if let Some(ref mut v) = self.stats.duplicate_states_skipped {
                        *v += 1.0;
                    }
                    return Ok(());
                }
                if state.str_memo.len() >= MEMO_MAX_ENTRIES
                    || state.str_memo_chars + key_len > MEMO_MAX_CHARACTERS
                {
                    state.str_memo.clear();
                    state.str_memo_chars = 0;
                }
                if key_len <= MEMO_MAX_CHARACTERS {
                    state.str_memo.insert(key);
                    state.str_memo_chars += key_len;
                }
            }
        }
        if let Some(ref mut v) = self.stats.joint_states {
            *v += 1.0;
        }
        if left_token == right_token {
            self.emit_cycle(state, emit)?;
            if !self.allow_repeated_tokens {
                return Ok(());
            }
        }
        if self.stats.deadline_hit || hops >= self.max_hops {
            return Ok(());
        }

        for reverse in [false, true] {
            if self.stats.deadline_hit {
                return Ok(());
            }
            let candidates = if reverse {
                Arc::clone(&self.incoming)
            } else {
                Arc::clone(&self.outgoing)
            };
            let token = if reverse { right_token } else { left_token };
            let len = candidates[token].len();
            for ci in 0..len {
                let id = candidates[token][ci];
                let prev_expanded = self.stats.expanded as u64;
                self.stats.expanded += 1.0;
                if (prev_expanded & 1023) == 0 && self.expired() {
                    return Ok(());
                }
                let pool = self.edges[id].quote.pool;
                if !self.allow_repeated_pools && state.used_pools[pool] != 0 {
                    continue;
                }
                let from_tok = self.edges[id].quote.from;
                let to_tok = self.edges[id].quote.to;
                let edge_val_float = self.edges[id].val_float;
                let edge_val_exact = self.edges[id].val_exact_only;
                let next = if reverse { from_tok } else { to_tok };
                let closes = next == if reverse { left_token } else { right_token };
                if hops + 1 == self.max_hops && !closes {
                    if let Some(ref mut v) = self.stats.final_hop_unclosed_pruned {
                        *v += 1.0;
                    }
                    continue;
                }
                if !self.allow_repeated_tokens && state.used_tokens[next] != 0 && !closes {
                    continue;
                }
                if reverse {
                    state.right.push(id);
                } else {
                    state.left.push(id);
                }
                if !self.allow_repeated_pools {
                    state.used_pools[pool] = 1;
                }
                if !self.allow_repeated_tokens && !closes {
                    state.used_tokens[next] = 1;
                }
                let next_float = if self.prefix_pruning_enabled {
                    val_float * edge_val_float
                } else {
                    1.0
                };
                let next_exact = if self.prefix_pruning_enabled {
                    val_exact || edge_val_exact
                } else {
                    false
                };
                let next_left = if reverse { left_token } else { to_tok };
                let next_right = if reverse { from_tok } else { right_token };
                let res = self.visit(state, next_left, next_right, next_float, next_exact, emit);
                if !self.allow_repeated_pools {
                    state.used_pools[pool] = 0;
                }
                if !self.allow_repeated_tokens && !closes {
                    state.used_tokens[next] = 0;
                }
                if reverse {
                    state.right.pop();
                } else {
                    state.left.pop();
                }
                res?;
                if self.stats.deadline_hit {
                    return Ok(());
                }
            }
        }
        Ok(())
    }

    fn run<F>(&mut self, anchors: std::ops::Range<usize>, emit: &mut F, deduplicate_locally: bool) -> Result<()>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        let mut state = WorkerSearchState {
            used_pools: vec![0; self.pools_len],
            used_tokens: vec![0; self.tokens_len],
            can_pack_memo: self.edges.len() < PACK_BASE,
            num_memo: HashSet::new(),
            str_memo: HashSet::new(),
            str_memo_chars: 0,
            left: Vec::new(),
            right: Vec::new(),
            emitted: HashSet::new(),
            deduplicate_locally,
        };
        let anchors_ref = Arc::clone(&self.anchors);
        for anchor_idx in anchors {
            let seeds = &anchors_ref[anchor_idx];
            for &seed in seeds {
                if self.expired() {
                    break;
                }
                let sell = &self.edges[seed.sell];
                let buy = &self.edges[seed.buy];
                let sell_pool = sell.quote.pool;
                let buy_pool = buy.quote.pool;
                let sell_from = sell.quote.from;
                let sell_to = sell.quote.to;
                let buy_from = buy.quote.from;
                let init_val_float = if self.prefix_pruning_enabled {
                    sell.val_float * buy.val_float
                } else {
                    1.0
                };
                let init_val_exact = if self.prefix_pruning_enabled {
                    sell.val_exact_only || buy.val_exact_only
                } else {
                    false
                };
                state.left.clear();
                state.right.clear();
                state.left.push(seed.sell);
                state.right.push(seed.buy);
                state.used_pools[sell_pool] = 1;
                state.used_pools[buy_pool] = 1;
                state.used_tokens[sell_from] = 1;
                state.used_tokens[sell_to] = 1;
                state.used_tokens[buy_from] = 1;
                state.num_memo.clear();
                state.str_memo.clear();
                state.str_memo_chars = 0;

                let res = self.visit(&mut state, sell_to, buy_from, init_val_float, init_val_exact, emit);

                state.used_pools[sell_pool] = 0;
                state.used_pools[buy_pool] = 0;
                state.used_tokens[sell_from] = 0;
                state.used_tokens[sell_to] = 0;
                state.used_tokens[buy_from] = 0;
                res?;
                if self.stats.deadline_hit {
                    break;
                }
                if let Some(ref mut v) = self.stats.completed_signal_pairs {
                    *v += 1.0;
                }
            }
            if self.stats.deadline_hit {
                break;
            }
            self.stats.completed_signal_tokens += 1.0;
        }
        self.expired();
        self.stats.phase = if self.stats.deadline_hit {
            "interrupted"
        } else {
            "complete"
        }
        .into();
        Ok(())
    }

    fn run_parallel<F>(&mut self, threads: usize, emit: &mut F) -> Result<()>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        if self.can_start.iter().all(|&b| !b) && self.anchors.is_empty() {
            return Ok(());
        }
        let template = self.clone();
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut workers = VecDeque::<Worker>::new();
        let mut next_anchor = 0usize;
        let mut error = None;
        let mut timed_out = false;
        let mut emitted_memory = self.memory.reserve(0)?;
        let mut emitted = HashSet::<Vec<usize>>::new();
        while next_anchor < self.anchors.len() && workers.len() < threads {
            match spawn_joint_worker(&template, next_anchor, &cancelled) {
                Ok(worker) => {
                    workers.push_back(worker);
                    next_anchor += 1;
                }
                Err(failure) => {
                    error = Some(failure);
                    break;
                }
            }
        }
        'drain: while error.is_none() && !workers.is_empty() {
            if deadline_expired(self.deadline_at_ms) {
                timed_out = true;
                break;
            }
            if cancelled.load(Ordering::Acquire) {
                break;
            }
            let received = workers
                .front()
                .unwrap()
                .receiver
                .as_ref()
                .unwrap()
                .recv_timeout(Duration::from_millis(2));
            match received {
                Ok(batch) => {
                    for cycle in batch {
                        if deadline_expired(self.deadline_at_ms) {
                            timed_out = true;
                            break 'drain;
                        }
                        if cancelled.load(Ordering::Acquire) {
                            break 'drain;
                        }
                        if emitted.contains(&cycle.path) {
                            continue;
                        }
                        if let Err(failure) = emitted_memory.grow(route_key_bytes(cycle.path.len()))
                        {
                            error = Some(failure);
                            break 'drain;
                        }
                        emitted.insert(cycle.path.clone());
                        self.stats.closed += 1.0;
                        if let Err(failure) = emit(&cycle.path, &cycle.n, &cycle.d) {
                            error = Some(failure);
                            break 'drain;
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let mut worker = workers.pop_front().unwrap();
                    match worker.finish() {
                        Ok(outcome) => {
                            add_joint_work(&mut self.stats, &outcome.stats);
                            match outcome.status {
                                WorkerStatus::Complete => self.stats.completed_signal_tokens += 1.0,
                                WorkerStatus::Cancelled => {
                                    timed_out |= deadline_expired(self.deadline_at_ms);
                                    break;
                                }
                                WorkerStatus::Failed(reason) => {
                                    error = Some(Error::from_reason(reason));
                                    break;
                                }
                            }
                        }
                        Err(reason) => {
                            error = Some(Error::from_reason(reason));
                            break;
                        }
                    }
                    if next_anchor < self.anchors.len() {
                        match spawn_joint_worker(&template, next_anchor, &cancelled) {
                            Ok(worker) => {
                                workers.push_back(worker);
                                next_anchor += 1;
                            }
                            Err(failure) => {
                                error = Some(failure);
                                break;
                            }
                        }
                    }
                }
            }
        }
        cancelled.store(true, Ordering::Release);
        for worker in &mut workers {
            worker.receiver.take();
        }
        for mut worker in workers {
            match worker.finish() {
                Ok(outcome) => {
                    add_joint_work(&mut self.stats, &outcome.stats);
                    if let WorkerStatus::Failed(reason) = outcome.status {
                        if error.is_none() {
                            error = Some(Error::from_reason(reason));
                        }
                    }
                }
                Err(reason) => {
                    if error.is_none() {
                        error = Some(Error::from_reason(reason));
                    }
                }
            }
        }
        if let Some(error) = error {
            return Err(error);
        }
        timed_out |= deadline_expired(self.deadline_at_ms);
        if !timed_out && self.stats.completed_signal_tokens != self.anchors.len() as f64 {
            return Err(Error::from_reason(CANCELLED_ERROR));
        }
        self.stats.deadline_hit = timed_out;
        self.stats.phase = if timed_out { "interrupted" } else { "complete" }.into();
        Ok(())
    }
}

fn add_joint_work(target: &mut EnumerationStats, other: &EnumerationStats) {
    target.add_work(other);
    if let (Some(t), Some(o)) = (&mut target.completed_signal_pairs, other.completed_signal_pairs) {
        *t += o;
    }
    if let (Some(t), Some(o)) = (&mut target.prefix_pruned_joint, other.prefix_pruned_joint) {
        *t += o;
    }
    if let (Some(t), Some(o)) = (&mut target.joint_states, other.joint_states) {
        *t += o;
    }
    if let (Some(t), Some(o)) = (&mut target.duplicate_states_skipped, other.duplicate_states_skipped) {
        *t += o;
    }
    if let (Some(t), Some(o)) = (&mut target.final_hop_unclosed_pruned, other.final_hop_unclosed_pruned) {
        *t += o;
    }
}

fn spawn_joint_worker(
    template: &JointEnumerator,
    anchor: usize,
    cancelled: &Arc<AtomicBool>,
) -> Result<Worker> {
    let mut engine = template.clone();
    engine.cancelled = Some(Arc::clone(cancelled));
    let cancelled_worker = Arc::clone(cancelled);
    let memory = Arc::clone(&engine.memory);
    let deadline = engine.deadline_at_ms;
    let (sender, receiver) = mpsc::sync_channel(1);
    let handle = thread::Builder::new()
        .name(format!("blockscan-joint-anchor-{anchor}"))
        .spawn(move || {
            let mut batch = Vec::new();
            let mut batch_bytes = 0usize;
            let mut send_cancelled = false;
            let result = engine.run(
                anchor..anchor + 1,
                &mut |path, n, d| {
                    if cancelled_worker.load(Ordering::Acquire) || deadline_expired(deadline) {
                        send_cancelled = true;
                        return Err(Error::from_reason(CANCELLED_ERROR));
                    }
                    let bytes = 2 * size_of::<Cycle>()
                        + route_key_bytes(path.len())
                        + integer_bytes(n.bits())
                        + integer_bytes(d.bits())
                        + 128;
                    if !batch.is_empty() && batch_bytes.saturating_add(bytes) > CYCLE_BATCH_BYTES {
                        if !send_batch(&sender, std::mem::take(&mut batch), deadline, &cancelled_worker)
                        {
                            send_cancelled = true;
                            return Err(Error::from_reason(CANCELLED_ERROR));
                        }
                        batch_bytes = 0;
                    }
                    let lease = memory.reserve(bytes)?;
                    batch.push(Cycle {
                        path: path.to_vec(),
                        n: n.clone(),
                        d: d.clone(),
                        _memory: lease,
                    });
                    batch_bytes += bytes;
                    if batch.len() == CYCLE_BATCH_SIZE || batch_bytes >= CYCLE_BATCH_BYTES {
                        if !send_batch(&sender, std::mem::take(&mut batch), deadline, &cancelled_worker)
                        {
                            send_cancelled = true;
                            return Err(Error::from_reason(CANCELLED_ERROR));
                        }
                        batch_bytes = 0;
                    }
                    Ok(())
                },
                false,
            );
            let status = match result {
                Err(error) if !send_cancelled => {
                    cancelled_worker.store(true, Ordering::Release);
                    WorkerStatus::Failed(error.reason)
                }
                _ if send_cancelled
                    || engine.stats.deadline_hit
                    || cancelled_worker.load(Ordering::Acquire) =>
                {
                    WorkerStatus::Cancelled
                }
                _ => {
                    if batch.is_empty() || send_batch(&sender, batch, deadline, &cancelled_worker) {
                        WorkerStatus::Complete
                    } else {
                        WorkerStatus::Cancelled
                    }
                }
            };
            WorkerOutcome {
                stats: engine.stats,
                status,
            }
        })
        .map_err(|error| {
            Error::from_reason(format!(
                "blockscan Rust joint enumeration worker spawn failed: {error}"
            ))
        })?;
    Ok(Worker {
        receiver: Some(receiver),
        handle: Some(handle),
        cancelled: Arc::clone(cancelled),
    })
}

pub(super) fn enumerate_joint_inner<F>(input: EnumerationInput, mut emit: F) -> Result<EnumerationStats>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    let safe_integer =
        |value: f64| value.is_finite() && value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER;
    let hop_tokens_raw = input.hop_tokens_per_step.unwrap_or(3.0);
    if !safe_integer(hop_tokens_raw) || hop_tokens_raw < 0.0 {
        return Err(Error::from_reason(
            "hopTokensPerStep must be a nonnegative safe integer",
        ));
    }
    if !safe_integer(input.min_spread_bps)
        || input.min_spread_bps < 0.0
        || !safe_integer(input.max_hops)
        || input.max_hops < 2.0
    {
        return Err(Error::from_reason(
            "paired enumeration requires integer spread bps and maxHops >= 2",
        ));
    }
    if !safe_integer(input.max_prefix_drawdown_bps)
        || input.max_prefix_drawdown_bps < 0.0
        || input.max_prefix_drawdown_bps > 10_000.0
    {
        return Err(Error::from_reason(
            "maxPrefixDrawdownBps must be a safe integer from 0 to 10000",
        ));
    }
    if !(1..=8).contains(&input.threads) {
        return Err(Error::from_reason(
            "Rust enumeration threads must be an integer from 1 to 8",
        ));
    }
    if !safe_integer(input.memory_limit_bytes)
        || !(1.0..=2_147_483_648.0).contains(&input.memory_limit_bytes)
    {
        return Err(Error::from_reason(
            "Rust enumeration memoryLimitBytes must be an integer from 1 to 2147483648",
        ));
    }
    let allow_repeated_tokens = input.allow_repeated_tokens.unwrap_or(false);
    let hop_tokens_per_step = hop_tokens_raw as usize;

    let mut stats = EnumerationStats::new_joint(&input, allow_repeated_tokens, hop_tokens_raw);
    if deadline_expired(input.deadline_at_ms) {
        stats.deadline_hit = true;
        stats.phase = "interrupted".into();
        return Ok(stats);
    }

    let mut tokens = HashMap::new();
    let mut pools = HashMap::new();
    let mut by_id = HashMap::new();
    let mut edges = Vec::with_capacity(input.quotes.len());
    for quote in input.quotes {
        if (edges.len() & 1023) == 0 && deadline_expired(input.deadline_at_ms) {
            stats.deadline_hit = true;
            stats.phase = "interrupted".into();
            return Ok(stats);
        }
        if by_id.contains_key(&quote.id) {
            return Err(Error::from_reason("duplicate directed quote id"));
        }
        let rate = Rate {
            n: positive(&quote.num, "invalid directed quote amount")?,
            d: positive(&quote.den, "invalid directed quote amount")?,
        };
        let value = quote
            .value
            .map(|value| -> Result<Rate> {
                Ok(Rate {
                    n: positive(&value.num, "invalid quote value")?,
                    d: positive(&value.den, "invalid quote value")?,
                })
            })
            .transpose()?;
        let (val_num, val_den, val_float, val_exact_only) = match value {
            Some(ref v) => {
                let vf = fast_positive_ratio_float(&v.n, &v.d);
                (
                    v.n.clone(),
                    v.d.clone(),
                    vf,
                    !vf.is_finite() || vf <= 0.0,
                )
            }
            None => (BigUint::from(1u32), BigUint::from(1u32), 1.0, false),
        };
        let quote_float = fast_positive_ratio_float(&rate.n, &rate.d);
        let quote_exact_only = !quote_float.is_finite() || quote_float <= 0.0;
        let idx = edges.len();
        by_id.insert(quote.id, idx);
        edges.push(JointEdge {
            quote: IndexedQuote {
                from: intern(&mut tokens, &quote.token_in),
                to: intern(&mut tokens, &quote.token_out),
                pool: intern(&mut pools, &quote.instance),
                token_in: quote.token_in,
                token_out: quote.token_out,
                rate,
                value,
            },
            val_num,
            val_den,
            val_float,
            val_exact_only,
            quote_float,
            quote_exact_only,
        });
    }

    let (forward_selected, reverse_selected, fwd_count, rev_count) =
        select_top_hop_tokens(&edges, hop_tokens_per_step);
    stats.hop_token_forward_quotes = Some(fwd_count as f64);
    stats.hop_token_reverse_quotes = Some(rev_count as f64);

    let mut outgoing = vec![Vec::new(); tokens.len()];
    let mut incoming = vec![Vec::new(); tokens.len()];
    for (id, edge) in edges.iter().enumerate() {
        if (id & 1023) == 0 && deadline_expired(input.deadline_at_ms) {
            stats.deadline_hit = true;
            stats.phase = "interrupted".into();
            return Ok(stats);
        }
        if forward_selected[id] {
            outgoing[edge.quote.from].push(id);
        }
        if reverse_selected[id] {
            incoming[edge.quote.to].push(id);
        }
    }

    let threshold = BigUint::from((10_000.0 + input.min_spread_bps) as u64);
    let mut anchors: Vec<Vec<JointSeed>> = Vec::new();
    let mut anchor_index: HashMap<usize, usize> = HashMap::new();
    let mut seed_keys: HashSet<(usize, usize)> = HashSet::new();
    let mut selected_pairs = 0usize;
    for (i, signal) in input.signals.iter().enumerate() {
        if (i & 1023) == 0 && deadline_expired(input.deadline_at_ms) {
            stats.deadline_hit = true;
            stats.phase = "interrupted".into();
            return Ok(stats);
        }
        let (Some(&b), Some(&s)) = (by_id.get(&signal.buy), by_id.get(&signal.sell)) else {
            continue;
        };
        let (buy, sell) = (&edges[b], &edges[s]);
        if buy.quote.token_out != signal.token
            || sell.quote.token_in != signal.token
            || (!input.allow_repeated_pools && buy.quote.pool == sell.quote.pool)
        {
            return Err(Error::from_reason("invalid directed price signal"));
        }
        let den = positive(&signal.den, "invalid directed price signal")?;
        let num = positive(&signal.num, "invalid directed price signal")?;
        if !above_spread(&num, &den, &threshold) {
            continue;
        }
        if !allow_repeated_tokens
            && (sell.quote.from == sell.quote.to || buy.quote.from == buy.quote.to)
        {
            continue;
        }
        if !forward_selected[s] || !reverse_selected[b] {
            continue;
        }
        if !seed_keys.insert((s, b)) {
            continue;
        }
        selected_pairs += 1;
        let idx = *anchor_index.entry(sell.quote.from).or_insert_with(|| {
            let next = anchors.len();
            anchors.push(Vec::new());
            next
        });
        anchors[idx].push(JointSeed { buy: b, sell: s });
    }
    stats.hop_signal_pairs_selected = Some(selected_pairs as f64);

    let funding_empty = input.funding.is_empty();
    let mut can_start = vec![false; tokens.len()];
    for f in input.funding {
        if let Some(&tid) = tokens.get(&f) {
            can_start[tid] = true;
        }
    }
    if funding_empty || anchors.is_empty() {
        stats.phase = "complete".into();
        return Ok(stats);
    }

    stats.phase = "joint".into();
    let prefix_floor_u64 = (10_000.0 - input.max_prefix_drawdown_bps) as u64;
    let prefix_floor_float = prefix_floor_u64 as f64;
    let max_hops = input.max_hops as usize;

    let mut engine = JointEnumerator {
        edges: Arc::new(edges),
        outgoing: Arc::new(outgoing),
        incoming: Arc::new(incoming),
        anchors: Arc::new(anchors),
        can_start: Arc::new(can_start),
        max_hops,
        threshold,
        spread_reject_bound: (10_000.0 + input.min_spread_bps) * 0.999999,
        prefix_floor: BigUint::from(prefix_floor_u64),
        prefix_accept_bound: prefix_floor_float * 1.000001,
        prefix_reject_bound: prefix_floor_float * 0.999999,
        allow_repeated_pools: input.allow_repeated_pools,
        allow_repeated_tokens,
        prefix_pruning_enabled: input.prefix_pruning_enabled,
        pools_len: pools.len(),
        tokens_len: tokens.len(),
        deadline_at_ms: input.deadline_at_ms,
        stats,
        memory: Arc::new(ScratchBudget {
            used: std::sync::atomic::AtomicUsize::new(0),
            limit: input.memory_limit_bytes as usize,
        }),
        cancelled: None,
    };

    if input.threads == 1 {
        let len = engine.anchors.len();
        engine.run(0..len, &mut emit, true)?;
    } else {
        engine.run_parallel(input.threads as usize, &mut emit)?;
    }
    Ok(engine.stats)
}
