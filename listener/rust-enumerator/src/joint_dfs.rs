use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::{BuildHasherDefault, Hasher};
use std::mem::size_of;
use std::ops::{BitXor, Range};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

use napi::{Error, Result};
use num_bigint::BigUint;

use super::{
    above_spread, deadline_expired, integer_bytes, positive, route_key_bytes, CompactJointInput,
    Cycle, EnumerationInput, EnumerationStats, ScratchBudget, WorkerStatus, CANCELLED_ERROR,
    CYCLE_BATCH_BYTES, MAX_SAFE_INTEGER,
};

const NUM_MEMO_MAX_ENTRIES: usize = 131_072;
const MEMO_MAX_ENTRIES: usize = 16_384;
const MEMO_MAX_CHARACTERS: usize = 1_048_576;
const PACK_BASE: usize = 131_072;
const PACK_CUBE: u64 = (PACK_BASE as u64) * (PACK_BASE as u64) * (PACK_BASE as u64);
const JOINT_CYCLE_BATCH_SIZE: usize = 64;
const JOINT_CHANNEL_SLOTS: usize = 4;

#[derive(Default)]
struct FxHasher {
    hash: u64,
}

const FX_K: u64 = 0x517cc1b727220a95;

impl FxHasher {
    #[inline]
    fn add_to_hash(&mut self, value: u64) {
        self.hash = self.hash.rotate_left(5).bitxor(value).wrapping_mul(FX_K);
    }
}

impl Hasher for FxHasher {
    #[inline]
    fn finish(&self) -> u64 {
        self.hash
    }

    #[inline]
    fn write(&mut self, mut bytes: &[u8]) {
        while bytes.len() >= 8 {
            let word = u64::from_ne_bytes(bytes[..8].try_into().unwrap());
            self.add_to_hash(word);
            bytes = &bytes[8..];
        }
        if bytes.len() >= 4 {
            let word = u32::from_ne_bytes(bytes[..4].try_into().unwrap()) as u64;
            self.add_to_hash(word);
            bytes = &bytes[4..];
        }
        if bytes.len() >= 2 {
            let word = u16::from_ne_bytes(bytes[..2].try_into().unwrap()) as u64;
            self.add_to_hash(word);
            bytes = &bytes[2..];
        }
        if let Some(&byte) = bytes.first() {
            self.add_to_hash(byte as u64);
        }
    }

    #[inline]
    fn write_u8(&mut self, value: u8) {
        self.add_to_hash(value as u64);
    }

    #[inline]
    fn write_u16(&mut self, value: u16) {
        self.add_to_hash(value as u64);
    }

    #[inline]
    fn write_u32(&mut self, value: u32) {
        self.add_to_hash(value as u64);
    }

    #[inline]
    fn write_u64(&mut self, value: u64) {
        self.add_to_hash(value);
    }

    #[inline]
    fn write_usize(&mut self, value: usize) {
        self.add_to_hash(value as u64);
    }
}

type FxHashMap<K, V> = HashMap<K, V, BuildHasherDefault<FxHasher>>;
type FxHashSet<V> = HashSet<V, BuildHasherDefault<FxHasher>>;

#[derive(Clone, PartialEq, Eq, Hash)]
enum RouteKey {
    Small { len: u8, elems: [u32; 8] },
    Large(Vec<usize>),
}

impl RouteKey {
    #[inline]
    fn from_slice(path: &[usize]) -> Self {
        if path.len() <= 8 {
            let mut elems = [0u32; 8];
            for (i, &v) in path.iter().enumerate() {
                elems[i] = v as u32;
            }
            RouteKey::Small {
                len: path.len() as u8,
                elems,
            }
        } else {
            RouteKey::Large(path.to_vec())
        }
    }
}

#[inline]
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

#[inline]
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

#[derive(Clone, Copy)]
struct WordRange {
    start: u32,
    end: u32,
}

impl WordRange {
    #[inline]
    fn load(self, words: &[u32]) -> BigUint {
        BigUint::from_slice(&words[self.start as usize..self.end as usize])
    }
}

#[derive(Clone, Copy)]
struct JointEdge {
    from: usize,
    to: usize,
    pool: usize,
    has_value: bool,
    rate_n: WordRange,
    rate_d: WordRange,
    val_n: WordRange,
    val_d: WordRange,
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

struct HopNeighbor {
    neighbor: usize,
    val_n: WordRange,
    val_d: WordRange,
    val_float: f64,
    ids: Vec<usize>,
}

fn select_top_hop_tokens(
    edges: &[JointEdge],
    bigint_words: &[u32],
    token_names: &[String],
    limit: usize,
) -> (Vec<bool>, Vec<bool>, usize, usize) {
    let count = edges.len();
    if limit == 0 {
        let mut forward = vec![false; count];
        let mut reverse = vec![false; count];
        let mut fwd_n = 0usize;
        let mut rev_n = 0usize;
        for (i, e) in edges.iter().enumerate() {
            if e.has_value {
                forward[i] = true;
                reverse[i] = true;
                fwd_n += 1;
                rev_n += 1;
            }
        }
        return (forward, reverse, fwd_n, rev_n);
    }

    let token_count = token_names.len();
    let select_dir = |rev: bool| -> (Vec<bool>, usize) {
        let mut counts = vec![0usize; token_count];
        let mut total_valued = 0usize;
        for e in edges {
            if !e.has_value {
                continue;
            }
            let root = if rev { e.to } else { e.from };
            counts[root] += 1;
            total_valued += 1;
        }
        let mut offsets = vec![0usize; token_count + 1];
        for t in 0..token_count {
            offsets[t + 1] = offsets[t] + counts[t];
        }
        let mut cursor = offsets[..token_count].to_vec();
        let mut grouped_ids = vec![0usize; total_valued];
        for (id, e) in edges.iter().enumerate() {
            if !e.has_value {
                continue;
            }
            let root = if rev { e.to } else { e.from };
            grouped_ids[cursor[root]] = id;
            cursor[root] += 1;
        }

        let mut selected = vec![false; count];
        let mut selected_count = 0usize;
        let mut stamp = vec![0u32; token_count];
        let mut slot = vec![0usize; token_count];
        let mut groups: Vec<HopNeighbor> = Vec::new();

        for root in 0..token_count {
            let start = offsets[root];
            let end = offsets[root + 1];
            if start == end {
                continue;
            }
            let cur_stamp = (root as u32) + 1;
            groups.clear();
            for &id in &grouped_ids[start..end] {
                let e = &edges[id];
                let vf = e.val_float;
                let neighbor = if rev { e.from } else { e.to };
                if stamp[neighbor] != cur_stamp {
                    stamp[neighbor] = cur_stamp;
                    slot[neighbor] = groups.len();
                    groups.push(HopNeighbor {
                        neighbor,
                        val_n: e.val_n,
                        val_d: e.val_d,
                        val_float: vf,
                        ids: vec![id],
                    });
                } else {
                    let group = &mut groups[slot[neighbor]];
                    group.ids.push(id);
                    let mut better = false;
                    if vf.is_finite() && group.val_float.is_finite() {
                        let diff = vf - group.val_float;
                        let tol = (vf + group.val_float) * 1e-11;
                        if diff > tol {
                            better = true;
                        } else if diff >= -tol {
                            better = (e.val_n.load(bigint_words) * group.val_d.load(bigint_words))
                                > (group.val_n.load(bigint_words) * e.val_d.load(bigint_words));
                        }
                    } else {
                        better = (e.val_n.load(bigint_words) * group.val_d.load(bigint_words))
                            > (group.val_n.load(bigint_words) * e.val_d.load(bigint_words));
                    }
                    if better {
                        group.val_n = e.val_n;
                        group.val_d = e.val_d;
                        group.val_float = vf;
                    }
                }
            }

            if groups.len() <= limit {
                for group in &groups {
                    for &id in &group.ids {
                        if !selected[id] {
                            selected[id] = true;
                            selected_count += 1;
                        }
                    }
                }
            } else {
                groups.sort_by(|left, right| {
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
                    let l = left.val_n.load(bigint_words) * right.val_d.load(bigint_words);
                    let r = right.val_n.load(bigint_words) * left.val_d.load(bigint_words);
                    if l != r {
                        return if l > r {
                            std::cmp::Ordering::Less
                        } else {
                            std::cmp::Ordering::Greater
                        };
                    }
                    token_names[left.neighbor].cmp(&token_names[right.neighbor])
                });
                for group in groups.iter().take(limit) {
                    for &id in &group.ids {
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

struct JointGraph<'a> {
    edges: Vec<JointEdge>,
    bigint_words: &'a [u32],
    outgoing: Vec<Vec<usize>>,
    incoming: Vec<Vec<usize>>,
    anchors: Vec<Vec<JointSeed>>,
    can_start: Vec<bool>,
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
}

#[derive(Default, Clone)]
struct HotStats {
    expanded: u64,
    completed_signal_tokens: u64,
    completed_signal_pairs: u64,
    closed: u64,
    joins: u64,
    signal_matched: u64,
    prefix_pruned_joint: u64,
    prefix_pruned_total: u64,
    joint_states: u64,
    duplicate_states_skipped: u64,
    final_hop_unclosed_pruned: u64,
    deadline_hit: bool,
}

impl HotStats {
    fn add_work(&mut self, other: &Self) {
        self.expanded += other.expanded;
        self.completed_signal_pairs += other.completed_signal_pairs;
        self.joins += other.joins;
        self.signal_matched += other.signal_matched;
        self.prefix_pruned_joint += other.prefix_pruned_joint;
        self.prefix_pruned_total += other.prefix_pruned_total;
        self.joint_states += other.joint_states;
        self.duplicate_states_skipped += other.duplicate_states_skipped;
        self.final_hop_unclosed_pruned += other.final_hop_unclosed_pruned;
    }

    fn apply_to(&self, target: &mut EnumerationStats) {
        target.expanded = self.expanded as f64;
        target.completed_signal_tokens = self.completed_signal_tokens as f64;
        target.completed_signal_pairs = Some(self.completed_signal_pairs as f64);
        target.closed = self.closed as f64;
        target.joins = self.joins as f64;
        target.signal_matched = self.signal_matched as f64;
        target.prefix_pruned_joint = Some(self.prefix_pruned_joint as f64);
        target.prefix_pruned_total = self.prefix_pruned_total as f64;
        target.joint_states = Some(self.joint_states as f64);
        target.duplicate_states_skipped = Some(self.duplicate_states_skipped as f64);
        target.final_hop_unclosed_pruned = Some(self.final_hop_unclosed_pruned as f64);
        target.deadline_hit = self.deadline_hit;
    }
}

struct WorkerSearchState {
    used_pools: Vec<u8>,
    used_tokens: Vec<u8>,
    can_pack_memo: bool,
    num_memo: FxHashSet<u64>,
    str_memo: FxHashSet<(Vec<usize>, Vec<usize>)>,
    str_memo_chars: usize,
    left: Vec<usize>,
    right: Vec<usize>,
    path_buf: Vec<usize>,
    rotated_buf: Vec<usize>,
    emitted: FxHashSet<RouteKey>,
    deduplicate_locally: bool,
}

impl WorkerSearchState {
    fn new(graph: &JointGraph<'_>, deduplicate_locally: bool) -> Self {
        Self {
            used_pools: vec![0; graph.pools_len],
            used_tokens: vec![0; graph.tokens_len],
            can_pack_memo: graph.edges.len() < PACK_BASE,
            num_memo: FxHashSet::default(),
            str_memo: FxHashSet::default(),
            str_memo_chars: 0,
            left: Vec::with_capacity(graph.max_hops),
            right: Vec::with_capacity(graph.max_hops),
            path_buf: Vec::with_capacity(graph.max_hops),
            rotated_buf: Vec::with_capacity(graph.max_hops),
            emitted: FxHashSet::default(),
            deduplicate_locally,
        }
    }
}

#[inline]
fn check_expired(
    stats: &mut HotStats,
    deadline_at_ms: f64,
    cancelled: Option<&AtomicBool>,
) -> bool {
    if cancelled.is_some_and(|flag| flag.load(Ordering::Acquire)) {
        stats.deadline_hit = true;
        return true;
    }
    if !stats.deadline_hit {
        stats.deadline_hit = deadline_expired(deadline_at_ms);
    }
    stats.deadline_hit
}

fn exact_prefix_pruned(graph: &JointGraph<'_>, left: &[usize], right: &[usize]) -> bool {
    let mut vn = BigUint::from(1u32);
    let mut vd = BigUint::from(1u32);
    for &id in left {
        let e = &graph.edges[id];
        if e.has_value {
            vn *= e.val_n.load(graph.bigint_words);
            vd *= e.val_d.load(graph.bigint_words);
        }
    }
    for &id in right {
        let e = &graph.edges[id];
        if e.has_value {
            vn *= e.val_n.load(graph.bigint_words);
            vd *= e.val_d.load(graph.bigint_words);
        }
    }
    &vn * 10_000u32 < &vd * &graph.prefix_floor
}

fn emit_cycle<F>(
    graph: &JointGraph<'_>,
    stats: &mut HotStats,
    state: &mut WorkerSearchState,
    cancelled: Option<&AtomicBool>,
    emit: &mut F,
) -> Result<()>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    stats.joins += 1;
    stats.signal_matched += 1;
    let path_len = state.left.len() + state.right.len();
    state.path_buf.clear();
    let mut q_float = 1.0_f64;
    let mut q_exact = false;
    for &id in &state.left {
        state.path_buf.push(id);
        let e = &graph.edges[id];
        q_float *= e.quote_float;
        if e.quote_exact_only {
            q_exact = true;
        }
    }
    for &id in state.right.iter().rev() {
        state.path_buf.push(id);
        let e = &graph.edges[id];
        q_float *= e.quote_float;
        if e.quote_exact_only {
            q_exact = true;
        }
    }
    if !q_exact
        && q_float.is_finite()
        && q_float > 0.0
        && q_float * 10_000.0 < graph.spread_reject_bound
    {
        return Ok(());
    }
    let mut n = BigUint::from(1u32);
    let mut d = BigUint::from(1u32);
    for &id in &state.path_buf {
        let e = &graph.edges[id];
        n *= e.rate_n.load(graph.bigint_words);
        d *= e.rate_d.load(graph.bigint_words);
    }
    if !above_spread(&n, &d, &graph.threshold) {
        return Ok(());
    }
    for start in 0..path_len {
        if check_expired(stats, graph.deadline_at_ms, cancelled) {
            return Ok(());
        }
        if !graph.can_start[graph.edges[state.path_buf[start]].from] {
            continue;
        }
        state.rotated_buf.clear();
        for offset in 0..path_len {
            state.rotated_buf.push(state.path_buf[(start + offset) % path_len]);
        }
        let key = RouteKey::from_slice(&state.rotated_buf);
        if state.emitted.contains(&key) {
            continue;
        }
        state.emitted.insert(key);
        if state.deduplicate_locally {
            stats.closed += 1;
        }
        emit(&state.rotated_buf, &n, &d)?;
        if check_expired(stats, graph.deadline_at_ms, cancelled) {
            return Ok(());
        }
    }
    Ok(())
}

fn visit<F>(
    graph: &JointGraph<'_>,
    stats: &mut HotStats,
    state: &mut WorkerSearchState,
    cancelled: Option<&AtomicBool>,
    left_token: usize,
    right_token: usize,
    val_float: f64,
    val_exact: bool,
    emit: &mut F,
) -> Result<()>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    if stats.deadline_hit
        || ((stats.joint_states & 255) == 0 && check_expired(stats, graph.deadline_at_ms, cancelled))
    {
        return Ok(());
    }
    if graph.prefix_pruning_enabled {
        let pruned = if !val_exact && val_float.is_finite() && val_float > 0.0 {
            let scaled = val_float * 10_000.0;
            scaled < graph.prefix_reject_bound
                || (scaled <= graph.prefix_accept_bound
                    && exact_prefix_pruned(graph, &state.left, &state.right))
        } else {
            exact_prefix_pruned(graph, &state.left, &state.right)
        };
        if pruned {
            stats.prefix_pruned_joint += 1;
            stats.prefix_pruned_total += 1;
            return Ok(());
        }
    }
    let hops = state.left.len() + state.right.len();
    if state.left.len() > 1 && state.right.len() > 1 && hops < graph.max_hops {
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
                stats.duplicate_states_skipped += 1;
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
                stats.duplicate_states_skipped += 1;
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
    stats.joint_states += 1;
    if left_token == right_token {
        emit_cycle(graph, stats, state, cancelled, emit)?;
        if !graph.allow_repeated_tokens {
            return Ok(());
        }
    }
    if stats.deadline_hit || hops >= graph.max_hops {
        return Ok(());
    }

    for reverse in [false, true] {
        if stats.deadline_hit {
            return Ok(());
        }
        let candidates: &[usize] = if reverse {
            &graph.incoming[right_token]
        } else {
            &graph.outgoing[left_token]
        };
        for &id in candidates {
            let prev_expanded = stats.expanded;
            stats.expanded += 1;
            if (prev_expanded & 1023) == 0 && check_expired(stats, graph.deadline_at_ms, cancelled)
            {
                return Ok(());
            }
            let edge = &graph.edges[id];
            let pool = edge.pool;
            if !graph.allow_repeated_pools && state.used_pools[pool] != 0 {
                continue;
            }
            let from_tok = edge.from;
            let to_tok = edge.to;
            let next = if reverse { from_tok } else { to_tok };
            let closes = next == if reverse { left_token } else { right_token };
            if hops + 1 == graph.max_hops && !closes {
                stats.final_hop_unclosed_pruned += 1;
                continue;
            }
            if !graph.allow_repeated_tokens && state.used_tokens[next] != 0 && !closes {
                continue;
            }
            if reverse {
                state.right.push(id);
            } else {
                state.left.push(id);
            }
            if !graph.allow_repeated_pools {
                state.used_pools[pool] = 1;
            }
            if !graph.allow_repeated_tokens && !closes {
                state.used_tokens[next] = 1;
            }
            let next_float = if graph.prefix_pruning_enabled {
                val_float * edge.val_float
            } else {
                1.0
            };
            let next_exact = if graph.prefix_pruning_enabled {
                val_exact || edge.val_exact_only
            } else {
                false
            };
            let next_left = if reverse { left_token } else { to_tok };
            let next_right = if reverse { from_tok } else { right_token };
            let res = visit(
                graph,
                stats,
                state,
                cancelled,
                next_left,
                next_right,
                next_float,
                next_exact,
                emit,
            );
            if !graph.allow_repeated_pools {
                state.used_pools[pool] = 0;
            }
            if !graph.allow_repeated_tokens && !closes {
                state.used_tokens[next] = 0;
            }
            if reverse {
                state.right.pop();
            } else {
                state.left.pop();
            }
            res?;
            if stats.deadline_hit {
                return Ok(());
            }
        }
    }
    Ok(())
}

fn run_anchors<F>(
    graph: &JointGraph<'_>,
    anchors: Range<usize>,
    stats: &mut HotStats,
    state: &mut WorkerSearchState,
    cancelled: Option<&AtomicBool>,
    emit: &mut F,
) -> Result<()>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    for anchor_idx in anchors {
        let seeds = &graph.anchors[anchor_idx];
        for &seed in seeds {
            if check_expired(stats, graph.deadline_at_ms, cancelled) {
                break;
            }
            let sell = &graph.edges[seed.sell];
            let buy = &graph.edges[seed.buy];
            let sell_pool = sell.pool;
            let buy_pool = buy.pool;
            let sell_from = sell.from;
            let sell_to = sell.to;
            let buy_from = buy.from;
            let init_val_float = if graph.prefix_pruning_enabled {
                sell.val_float * buy.val_float
            } else {
                1.0
            };
            let init_val_exact = if graph.prefix_pruning_enabled {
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

            let res = visit(
                graph,
                stats,
                state,
                cancelled,
                sell_to,
                buy_from,
                init_val_float,
                init_val_exact,
                emit,
            );

            state.used_pools[sell_pool] = 0;
            state.used_pools[buy_pool] = 0;
            state.used_tokens[sell_from] = 0;
            state.used_tokens[sell_to] = 0;
            state.used_tokens[buy_from] = 0;
            res?;
            if stats.deadline_hit {
                break;
            }
            stats.completed_signal_pairs += 1;
        }
        if stats.deadline_hit {
            break;
        }
        stats.completed_signal_tokens += 1;
    }
    check_expired(stats, graph.deadline_at_ms, cancelled);
    Ok(())
}

enum WorkerMsg {
    Batch(Vec<Cycle>),
    Done {
        stats: HotStats,
        status: WorkerStatus,
    },
}

struct AnchorJob {
    anchor: usize,
    sender: mpsc::SyncSender<WorkerMsg>,
}

struct WorkerFinal {
    unsent_stats: HotStats,
    failed_reason: Option<String>,
}

fn send_msg(
    sender: &mpsc::SyncSender<WorkerMsg>,
    mut msg: WorkerMsg,
    deadline: f64,
    cancelled: &AtomicBool,
) -> bool {
    let mut spins = 0u32;
    loop {
        if cancelled.load(Ordering::Acquire) || deadline_expired(deadline) {
            return false;
        }
        match sender.try_send(msg) {
            Ok(()) => return true,
            Err(mpsc::TrySendError::Disconnected(_)) => return false,
            Err(mpsc::TrySendError::Full(returned)) => msg = returned,
        }
        if spins < 16 {
            spins += 1;
            thread::yield_now();
        } else {
            thread::sleep(Duration::from_micros(250));
        }
    }
}

fn run_parallel<F>(
    graph: &JointGraph<'_>,
    memory: &Arc<ScratchBudget>,
    threads: usize,
    base_stats: &mut EnumerationStats,
    emit: &mut F,
) -> Result<()>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    let anchor_count = graph.anchors.len();
    if anchor_count == 0 || graph.can_start.iter().all(|&b| !b) {
        return Ok(());
    }

    let num_workers = threads.min(anchor_count);
    let cancelled = AtomicBool::new(false);
    let (job_tx, job_rx) = mpsc::channel::<AnchorJob>();
    let job_rx = Mutex::new(job_rx);

    let mut hot_stats = HotStats::default();
    let mut error: Option<Error> = None;
    let mut timed_out = false;
    let mut emitted_memory = memory.reserve(0)?;
    let mut global_emitted = FxHashSet::<RouteKey>::default();

    thread::scope(|scope| -> Result<()> {
        let mut handles = Vec::with_capacity(num_workers);
        for worker_id in 0..num_workers {
            let rx_ref = &job_rx;
            let cancel_ref = &cancelled;
            let mem_ref = Arc::clone(memory);
            let handle = thread::Builder::new()
                .name(format!("blockscan-joint-worker-{worker_id}"))
                .spawn_scoped(scope, move || {
                    let mut state = WorkerSearchState::new(graph, false);
                    let mut unsent_stats = HotStats::default();
                    let mut failed_reason: Option<String> = None;
                    loop {
                        if cancel_ref.load(Ordering::Acquire) {
                            break;
                        }
                        let next_job = {
                            let guard = rx_ref.lock().unwrap();
                            guard.recv()
                        };
                        let Ok(job) = next_job else {
                            break;
                        };
                        if cancel_ref.load(Ordering::Acquire)
                            || deadline_expired(graph.deadline_at_ms)
                        {
                            let _ = send_msg(
                                &job.sender,
                                WorkerMsg::Done {
                                    stats: HotStats::default(),
                                    status: WorkerStatus::Cancelled,
                                },
                                graph.deadline_at_ms,
                                cancel_ref,
                            );
                            break;
                        }

                        state.emitted.clear();
                        let mut anchor_stats = HotStats::default();
                        let mut batch = Vec::new();
                        let mut batch_bytes = 0usize;
                        let mut send_cancelled = false;
                        let deadline = graph.deadline_at_ms;
                        let result = run_anchors(
                            graph,
                            job.anchor..job.anchor + 1,
                            &mut anchor_stats,
                            &mut state,
                            Some(cancel_ref),
                            &mut |path, n, d| {
                                if cancel_ref.load(Ordering::Acquire) || deadline_expired(deadline)
                                {
                                    send_cancelled = true;
                                    return Err(Error::from_reason(CANCELLED_ERROR));
                                }
                                let bytes = 2 * size_of::<Cycle>()
                                    + route_key_bytes(path.len())
                                    + integer_bytes(n.bits())
                                    + integer_bytes(d.bits())
                                    + 128;
                                if !batch.is_empty()
                                    && batch_bytes.saturating_add(bytes) > CYCLE_BATCH_BYTES
                                {
                                    if !send_msg(
                                        &job.sender,
                                        WorkerMsg::Batch(std::mem::take(&mut batch)),
                                        deadline,
                                        cancel_ref,
                                    ) {
                                        send_cancelled = true;
                                        return Err(Error::from_reason(CANCELLED_ERROR));
                                    }
                                    batch_bytes = 0;
                                }
                                let lease = mem_ref.reserve(bytes)?;
                                batch.push(Cycle {
                                    path: path.to_vec(),
                                    n: n.clone(),
                                    d: d.clone(),
                                    _memory: lease,
                                });
                                batch_bytes += bytes;
                                if batch.len() == JOINT_CYCLE_BATCH_SIZE
                                    || batch_bytes >= CYCLE_BATCH_BYTES
                                {
                                    if !send_msg(
                                        &job.sender,
                                        WorkerMsg::Batch(std::mem::take(&mut batch)),
                                        deadline,
                                        cancel_ref,
                                    ) {
                                        send_cancelled = true;
                                        return Err(Error::from_reason(CANCELLED_ERROR));
                                    }
                                    batch_bytes = 0;
                                }
                                Ok(())
                            },
                        );

                        let status = match result {
                            Err(err) if !send_cancelled => {
                                cancel_ref.store(true, Ordering::Release);
                                WorkerStatus::Failed(err.reason)
                            }
                            _ if send_cancelled
                                || anchor_stats.deadline_hit
                                || cancel_ref.load(Ordering::Acquire) =>
                            {
                                WorkerStatus::Cancelled
                            }
                            _ => {
                                if batch.is_empty()
                                    || send_msg(
                                        &job.sender,
                                        WorkerMsg::Batch(batch),
                                        deadline,
                                        cancel_ref,
                                    )
                                {
                                    WorkerStatus::Complete
                                } else {
                                    WorkerStatus::Cancelled
                                }
                            }
                        };

                        let failed_copy = match &status {
                            WorkerStatus::Failed(reason) => Some(reason.clone()),
                            _ => None,
                        };
                        let stats_copy = anchor_stats.clone();
                        let delivered = match job.sender.try_send(WorkerMsg::Done {
                            stats: anchor_stats,
                            status,
                        }) {
                            Ok(()) => true,
                            Err(mpsc::TrySendError::Disconnected(_)) => false,
                            Err(mpsc::TrySendError::Full(msg)) => {
                                send_msg(&job.sender, msg, deadline, cancel_ref)
                            }
                        };
                        if !delivered {
                            unsent_stats.add_work(&stats_copy);
                            if failed_reason.is_none() {
                                failed_reason = failed_copy;
                            }
                            break;
                        }
                        if failed_copy.is_some() {
                            break;
                        }
                    }
                    WorkerFinal {
                        unsent_stats,
                        failed_reason,
                    }
                })
                .map_err(|err| {
                    cancelled.store(true, Ordering::Release);
                    Error::from_reason(format!(
                        "blockscan Rust joint enumeration worker spawn failed: {err}"
                    ))
                })?;
            handles.push(handle);
        }

        let mut in_flight: VecDeque<mpsc::Receiver<WorkerMsg>> =
            VecDeque::with_capacity(num_workers);
        let mut next_anchor = 0usize;
        let enqueue = |next: &mut usize,
                       queue: &mut VecDeque<mpsc::Receiver<WorkerMsg>>,
                       tx: &mpsc::Sender<AnchorJob>|
         -> bool {
            if *next >= anchor_count {
                return false;
            }
            let (reply_tx, reply_rx) = mpsc::sync_channel(JOINT_CHANNEL_SLOTS);
            if tx
                .send(AnchorJob {
                    anchor: *next,
                    sender: reply_tx,
                })
                .is_err()
            {
                return false;
            }
            queue.push_back(reply_rx);
            *next += 1;
            true
        };

        while in_flight.len() < num_workers && enqueue(&mut next_anchor, &mut in_flight, &job_tx) {}

        'drain: while error.is_none() && !in_flight.is_empty() {
            if deadline_expired(graph.deadline_at_ms) {
                timed_out = true;
                break;
            }
            if cancelled.load(Ordering::Acquire) {
                break;
            }
            let received = in_flight
                .front()
                .unwrap()
                .recv_timeout(Duration::from_millis(2));
            match received {
                Ok(WorkerMsg::Batch(batch)) => {
                    for cycle in batch {
                        if deadline_expired(graph.deadline_at_ms) {
                            timed_out = true;
                            break 'drain;
                        }
                        if cancelled.load(Ordering::Acquire) {
                            break 'drain;
                        }
                        let key = RouteKey::from_slice(&cycle.path);
                        if global_emitted.contains(&key) {
                            continue;
                        }
                        if let Err(failure) = emitted_memory.grow(route_key_bytes(cycle.path.len()))
                        {
                            error = Some(failure);
                            break 'drain;
                        }
                        global_emitted.insert(key);
                        hot_stats.closed += 1;
                        if let Err(failure) = emit(&cycle.path, &cycle.n, &cycle.d) {
                            error = Some(failure);
                            break 'drain;
                        }
                    }
                }
                Ok(WorkerMsg::Done { stats, status }) => {
                    in_flight.pop_front();
                    hot_stats.add_work(&stats);
                    match status {
                        WorkerStatus::Complete => {
                            hot_stats.completed_signal_tokens += 1;
                            enqueue(&mut next_anchor, &mut in_flight, &job_tx);
                        }
                        WorkerStatus::Cancelled => {
                            timed_out |= deadline_expired(graph.deadline_at_ms);
                            break 'drain;
                        }
                        WorkerStatus::Failed(reason) => {
                            error = Some(Error::from_reason(reason));
                            break 'drain;
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    in_flight.pop_front();
                    timed_out |= deadline_expired(graph.deadline_at_ms);
                    break 'drain;
                }
            }
        }

        cancelled.store(true, Ordering::Release);
        drop(job_tx);
        in_flight.clear();

        for handle in handles {
            match handle.join() {
                Ok(worker_final) => {
                    hot_stats.add_work(&worker_final.unsent_stats);
                    if let Some(reason) = worker_final.failed_reason {
                        if error.is_none() {
                            error = Some(Error::from_reason(reason));
                        }
                    }
                }
                Err(_) => {
                    if error.is_none() {
                        error = Some(Error::from_reason(
                            "blockscan Rust enumeration worker panicked",
                        ));
                    }
                }
            }
        }
        Ok(())
    })?;

    if let Some(err) = error {
        return Err(err);
    }
    timed_out |= deadline_expired(graph.deadline_at_ms);
    if !timed_out && hot_stats.completed_signal_tokens != anchor_count as u64 {
        return Err(Error::from_reason(CANCELLED_ERROR));
    }
    hot_stats.deadline_hit = timed_out;
    hot_stats.apply_to(base_stats);
    base_stats.phase = if timed_out { "interrupted" } else { "complete" }.into();
    Ok(())
}

fn validate_joint_options(
    hop_tokens_raw: f64,
    min_spread_bps: f64,
    max_hops: f64,
    max_prefix_drawdown_bps: f64,
    threads: u32,
    memory_limit_bytes: f64,
) -> Result<()> {
    let safe_integer =
        |value: f64| value.is_finite() && value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER;
    if !safe_integer(hop_tokens_raw) || hop_tokens_raw < 0.0 {
        return Err(Error::from_reason(
            "hopTokensPerStep must be a nonnegative safe integer",
        ));
    }
    if !safe_integer(min_spread_bps)
        || min_spread_bps < 0.0
        || !safe_integer(max_hops)
        || max_hops < 2.0
    {
        return Err(Error::from_reason(
            "paired enumeration requires integer spread bps and maxHops >= 2",
        ));
    }
    if !safe_integer(max_prefix_drawdown_bps)
        || max_prefix_drawdown_bps < 0.0
        || max_prefix_drawdown_bps > 10_000.0
    {
        return Err(Error::from_reason(
            "maxPrefixDrawdownBps must be a safe integer from 0 to 10000",
        ));
    }
    if !(1..=8).contains(&threads) {
        return Err(Error::from_reason(
            "Rust enumeration threads must be an integer from 1 to 8",
        ));
    }
    if !safe_integer(memory_limit_bytes)
        || !(1.0..=2_147_483_648.0).contains(&memory_limit_bytes)
    {
        return Err(Error::from_reason(
            "Rust enumeration memoryLimitBytes must be an integer from 1 to 2147483648",
        ));
    }
    Ok(())
}

#[inline]
fn push_biguint(words: &mut Vec<u32>, value: &BigUint) -> WordRange {
    let start = words.len() as u32;
    let digits = value.to_u32_digits();
    words.extend_from_slice(&digits);
    let end = words.len() as u32;
    WordRange { start, end }
}

#[inline]
fn intern_token(
    tokens: &mut FxHashMap<String, usize>,
    token_names: &mut Vec<String>,
    key: String,
) -> usize {
    if let Some(&id) = tokens.get(&key) {
        return id;
    }
    let id = token_names.len();
    token_names.push(key.clone());
    tokens.insert(key, id);
    id
}

#[inline]
fn intern_fx(map: &mut FxHashMap<String, usize>, key: String) -> usize {
    if let Some(&id) = map.get(&key) {
        return id;
    }
    let id = map.len();
    map.insert(key, id);
    id
}

fn execute_joint_graph<F>(
    graph: &JointGraph<'_>,
    threads: u32,
    memory_limit_bytes: f64,
    stats: &mut EnumerationStats,
    mut emit: F,
) -> Result<()>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    if threads == 1 {
        let mut hot_stats = HotStats::default();
        let mut state = WorkerSearchState::new(graph, true);
        let len = graph.anchors.len();
        run_anchors(graph, 0..len, &mut hot_stats, &mut state, None, &mut emit)?;
        hot_stats.apply_to(stats);
        stats.phase = if hot_stats.deadline_hit {
            "interrupted"
        } else {
            "complete"
        }
        .into();
    } else {
        let memory = Arc::new(ScratchBudget {
            used: std::sync::atomic::AtomicUsize::new(0),
            limit: memory_limit_bytes as usize,
        });
        run_parallel(graph, &memory, threads as usize, stats, &mut emit)?;
    }
    Ok(())
}

pub(super) fn enumerate_joint_compact_inner<F>(
    input: CompactJointInput,
    emit: F,
) -> Result<EnumerationStats>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    validate_joint_options(
        input.hop_tokens_per_step,
        input.min_spread_bps,
        input.max_hops,
        input.max_prefix_drawdown_bps,
        input.threads,
        input.memory_limit_bytes,
    )?;
    let allow_repeated_tokens = input.allow_repeated_tokens;
    let hop_tokens_per_step = input.hop_tokens_per_step as usize;

    let mut stats = EnumerationStats::new_joint_fields(
        input.prefix_pruning_enabled,
        input.max_prefix_drawdown_bps,
        allow_repeated_tokens,
        input.hop_tokens_per_step,
    );
    if deadline_expired(input.deadline_at_ms) {
        stats.deadline_hit = true;
        stats.phase = "interrupted".into();
        return Ok(stats);
    }

    let from_slice = input.from.as_ref();
    let to_slice = input.to.as_ref();
    let pool_slice = input.pool.as_ref();
    let has_value_slice = input.has_value.as_ref();
    let val_float_slice = input.val_float.as_ref();
    let quote_float_slice = input.quote_float.as_ref();
    let bigint_words = input.bigint_words.as_ref();
    let bigint_offsets = input.bigint_offsets.as_ref();
    let signal_buys = input.signal_buys.as_ref();
    let signal_sells = input.signal_sells.as_ref();
    let funding_tokens = input.funding_tokens.as_ref();

    let quote_count = from_slice.len();
    let tokens_len = input.token_names.len();
    let pools_len = input.pools_len as usize;
    if to_slice.len() != quote_count
        || pool_slice.len() != quote_count
        || has_value_slice.len() != quote_count
        || val_float_slice.len() != quote_count
        || quote_float_slice.len() != quote_count
        || bigint_offsets.len() != quote_count * 4 + 1
        || signal_buys.len() != signal_sells.len()
    {
        return Err(Error::from_reason("malformed compact joint enumeration input"));
    }

    let words_len = bigint_words.len();
    let mut edges = Vec::with_capacity(quote_count);
    for i in 0..quote_count {
        if (i & 1023) == 0 && deadline_expired(input.deadline_at_ms) {
            stats.deadline_hit = true;
            stats.phase = "interrupted".into();
            return Ok(stats);
        }
        let from = from_slice[i] as usize;
        let to = to_slice[i] as usize;
        let pool = pool_slice[i] as usize;
        if from >= tokens_len || to >= tokens_len || pool >= pools_len {
            return Err(Error::from_reason("compact joint edge index out of bounds"));
        }
        let base = i * 4;
        let o0 = bigint_offsets[base];
        let o1 = bigint_offsets[base + 1];
        let o2 = bigint_offsets[base + 2];
        let o3 = bigint_offsets[base + 3];
        let o4 = bigint_offsets[base + 4];
        if o0 > o1 || o1 > o2 || o2 > o3 || o3 > o4 || (o4 as usize) > words_len {
            return Err(Error::from_reason("compact joint bigint offsets out of bounds"));
        }
        let has_value = has_value_slice[i] != 0;
        let vf = if has_value { val_float_slice[i] } else { 1.0 };
        let qf = quote_float_slice[i];
        edges.push(JointEdge {
            from,
            to,
            pool,
            has_value,
            rate_n: WordRange { start: o0, end: o1 },
            rate_d: WordRange { start: o1, end: o2 },
            val_n: WordRange { start: o2, end: o3 },
            val_d: WordRange { start: o3, end: o4 },
            val_float: vf,
            val_exact_only: has_value && (!vf.is_finite() || vf <= 0.0),
            quote_float: qf,
            quote_exact_only: !qf.is_finite() || qf <= 0.0,
        });
    }

    let (forward_selected, reverse_selected, fwd_count, rev_count) =
        select_top_hop_tokens(&edges, bigint_words, &input.token_names, hop_tokens_per_step);
    stats.hop_token_forward_quotes = Some(fwd_count as f64);
    stats.hop_token_reverse_quotes = Some(rev_count as f64);

    let mut outgoing = vec![Vec::new(); tokens_len];
    let mut incoming = vec![Vec::new(); tokens_len];
    for (id, edge) in edges.iter().enumerate() {
        if (id & 1023) == 0 && deadline_expired(input.deadline_at_ms) {
            stats.deadline_hit = true;
            stats.phase = "interrupted".into();
            return Ok(stats);
        }
        if forward_selected[id] {
            outgoing[edge.from].push(id);
        }
        if reverse_selected[id] {
            incoming[edge.to].push(id);
        }
    }

    let mut anchors: Vec<Vec<JointSeed>> = Vec::new();
    let mut anchor_index: FxHashMap<usize, usize> = FxHashMap::default();
    let mut seed_keys: FxHashSet<(usize, usize)> =
        FxHashSet::with_capacity_and_hasher(signal_buys.len() + 16, Default::default());
    let mut selected_pairs = 0usize;
    for i in 0..signal_buys.len() {
        if (i & 1023) == 0 && deadline_expired(input.deadline_at_ms) {
            stats.deadline_hit = true;
            stats.phase = "interrupted".into();
            return Ok(stats);
        }
        let b = signal_buys[i] as usize;
        let s = signal_sells[i] as usize;
        if b >= quote_count || s >= quote_count {
            return Err(Error::from_reason("compact joint signal index out of bounds"));
        }
        let (buy, sell) = (&edges[b], &edges[s]);
        if !allow_repeated_tokens && (sell.from == sell.to || buy.from == buy.to) {
            continue;
        }
        if !forward_selected[s] || !reverse_selected[b] {
            continue;
        }
        if !seed_keys.insert((s, b)) {
            continue;
        }
        selected_pairs += 1;
        let idx = *anchor_index.entry(sell.from).or_insert_with(|| {
            let next = anchors.len();
            anchors.push(Vec::new());
            next
        });
        anchors[idx].push(JointSeed { buy: b, sell: s });
    }
    stats.hop_signal_pairs_selected = Some(selected_pairs as f64);

    let mut can_start = vec![false; tokens_len];
    for &tid in funding_tokens {
        let idx = tid as usize;
        if idx < tokens_len {
            can_start[idx] = true;
        }
    }
    if input.funding_empty || anchors.is_empty() {
        stats.phase = "complete".into();
        return Ok(stats);
    }

    stats.phase = "joint".into();
    let threshold = BigUint::from((10_000.0 + input.min_spread_bps) as u64);
    let prefix_floor_u64 = (10_000.0 - input.max_prefix_drawdown_bps) as u64;
    let prefix_floor_float = prefix_floor_u64 as f64;
    let graph = JointGraph {
        edges,
        bigint_words,
        outgoing,
        incoming,
        anchors,
        can_start,
        max_hops: input.max_hops as usize,
        threshold,
        spread_reject_bound: (10_000.0 + input.min_spread_bps) * 0.999999,
        prefix_floor: BigUint::from(prefix_floor_u64),
        prefix_accept_bound: prefix_floor_float * 1.000001,
        prefix_reject_bound: prefix_floor_float * 0.999999,
        allow_repeated_pools: input.allow_repeated_pools,
        allow_repeated_tokens,
        prefix_pruning_enabled: input.prefix_pruning_enabled,
        pools_len,
        tokens_len,
        deadline_at_ms: input.deadline_at_ms,
    };

    execute_joint_graph(
        &graph,
        input.threads,
        input.memory_limit_bytes,
        &mut stats,
        emit,
    )?;
    Ok(stats)
}

pub(super) fn enumerate_joint_inner<F>(
    input: EnumerationInput,
    emit: F,
) -> Result<EnumerationStats>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    let hop_tokens_raw = input.hop_tokens_per_step.unwrap_or(3.0);
    validate_joint_options(
        hop_tokens_raw,
        input.min_spread_bps,
        input.max_hops,
        input.max_prefix_drawdown_bps,
        input.threads,
        input.memory_limit_bytes,
    )?;
    let allow_repeated_tokens = input.allow_repeated_tokens.unwrap_or(false);
    let hop_tokens_per_step = hop_tokens_raw as usize;

    let mut stats = EnumerationStats::new_joint(&input, allow_repeated_tokens, hop_tokens_raw);
    if deadline_expired(input.deadline_at_ms) {
        stats.deadline_hit = true;
        stats.phase = "interrupted".into();
        return Ok(stats);
    }

    let quote_count = input.quotes.len();
    let mut tokens: FxHashMap<String, usize> =
        FxHashMap::with_capacity_and_hasher(quote_count / 2 + 16, Default::default());
    let mut token_names: Vec<String> = Vec::with_capacity(quote_count / 2 + 16);
    let mut pools: FxHashMap<String, usize> =
        FxHashMap::with_capacity_and_hasher(quote_count + 16, Default::default());
    let mut by_id: FxHashMap<String, usize> =
        FxHashMap::with_capacity_and_hasher(quote_count + 16, Default::default());
    let mut edges = Vec::with_capacity(quote_count);
    let mut bigint_words: Vec<u32> = Vec::with_capacity(quote_count * 12);

    for quote in input.quotes {
        if (edges.len() & 1023) == 0 && deadline_expired(input.deadline_at_ms) {
            stats.deadline_hit = true;
            stats.phase = "interrupted".into();
            return Ok(stats);
        }
        if by_id.contains_key(&quote.id) {
            return Err(Error::from_reason("duplicate directed quote id"));
        }
        let rate_n_big = positive(&quote.num, "invalid directed quote amount")?;
        let rate_d_big = positive(&quote.den, "invalid directed quote amount")?;
        let quote_float = fast_positive_ratio_float(&rate_n_big, &rate_d_big);
        let quote_exact_only = !quote_float.is_finite() || quote_float <= 0.0;
        let rate_n = push_biguint(&mut bigint_words, &rate_n_big);
        let rate_d = push_biguint(&mut bigint_words, &rate_d_big);

        let (has_value, val_n, val_d, val_float, val_exact_only) = match quote.value {
            Some(value) => {
                let vn_big = positive(&value.num, "invalid quote value")?;
                let vd_big = positive(&value.den, "invalid quote value")?;
                let vf = fast_positive_ratio_float(&vn_big, &vd_big);
                let vn = push_biguint(&mut bigint_words, &vn_big);
                let vd = push_biguint(&mut bigint_words, &vd_big);
                (true, vn, vd, vf, !vf.is_finite() || vf <= 0.0)
            }
            None => (
                false,
                WordRange { start: 0, end: 0 },
                WordRange { start: 0, end: 0 },
                1.0,
                false,
            ),
        };

        let idx = edges.len();
        by_id.insert(quote.id, idx);
        let from = intern_token(&mut tokens, &mut token_names, quote.token_in);
        let to = intern_token(&mut tokens, &mut token_names, quote.token_out);
        let pool = intern_fx(&mut pools, quote.instance);
        edges.push(JointEdge {
            from,
            to,
            pool,
            has_value,
            rate_n,
            rate_d,
            val_n,
            val_d,
            val_float,
            val_exact_only,
            quote_float,
            quote_exact_only,
        });
    }

    let (forward_selected, reverse_selected, fwd_count, rev_count) =
        select_top_hop_tokens(&edges, &bigint_words, &token_names, hop_tokens_per_step);
    stats.hop_token_forward_quotes = Some(fwd_count as f64);
    stats.hop_token_reverse_quotes = Some(rev_count as f64);

    let mut outgoing = vec![Vec::new(); token_names.len()];
    let mut incoming = vec![Vec::new(); token_names.len()];
    for (id, edge) in edges.iter().enumerate() {
        if (id & 1023) == 0 && deadline_expired(input.deadline_at_ms) {
            stats.deadline_hit = true;
            stats.phase = "interrupted".into();
            return Ok(stats);
        }
        if forward_selected[id] {
            outgoing[edge.from].push(id);
        }
        if reverse_selected[id] {
            incoming[edge.to].push(id);
        }
    }

    let threshold = BigUint::from((10_000.0 + input.min_spread_bps) as u64);
    let mut anchors: Vec<Vec<JointSeed>> = Vec::new();
    let mut anchor_index: FxHashMap<usize, usize> = FxHashMap::default();
    let mut seed_keys: FxHashSet<(usize, usize)> =
        FxHashSet::with_capacity_and_hasher(input.signals.len() + 16, Default::default());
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
        if token_names[buy.to] != signal.token
            || token_names[sell.from] != signal.token
            || (!input.allow_repeated_pools && buy.pool == sell.pool)
        {
            return Err(Error::from_reason("invalid directed price signal"));
        }
        let den = positive(&signal.den, "invalid directed price signal")?;
        let num = positive(&signal.num, "invalid directed price signal")?;
        if !above_spread(&num, &den, &threshold) {
            continue;
        }
        if !allow_repeated_tokens && (sell.from == sell.to || buy.from == buy.to) {
            continue;
        }
        if !forward_selected[s] || !reverse_selected[b] {
            continue;
        }
        if !seed_keys.insert((s, b)) {
            continue;
        }
        selected_pairs += 1;
        let idx = *anchor_index.entry(sell.from).or_insert_with(|| {
            let next = anchors.len();
            anchors.push(Vec::new());
            next
        });
        anchors[idx].push(JointSeed { buy: b, sell: s });
    }
    stats.hop_signal_pairs_selected = Some(selected_pairs as f64);

    let funding_empty = input.funding.is_empty();
    let mut can_start = vec![false; token_names.len()];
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
    let pools_len = pools.len();
    let tokens_len = token_names.len();

    let graph = JointGraph {
        edges,
        bigint_words: &bigint_words,
        outgoing,
        incoming,
        anchors,
        can_start,
        max_hops: input.max_hops as usize,
        threshold,
        spread_reject_bound: (10_000.0 + input.min_spread_bps) * 0.999999,
        prefix_floor: BigUint::from(prefix_floor_u64),
        prefix_accept_bound: prefix_floor_float * 1.000001,
        prefix_reject_bound: prefix_floor_float * 0.999999,
        allow_repeated_pools: input.allow_repeated_pools,
        allow_repeated_tokens,
        prefix_pruning_enabled: input.prefix_pruning_enabled,
        pools_len,
        tokens_len,
        deadline_at_ms: input.deadline_at_ms,
    };

    execute_joint_graph(
        &graph,
        input.threads,
        input.memory_limit_bytes,
        &mut stats,
        emit,
    )?;
    Ok(stats)
}
