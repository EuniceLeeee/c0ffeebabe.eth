use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::hash::{BuildHasherDefault, Hasher};
use std::mem::size_of;
use std::ops::{BitXor, Range};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::thread;
use std::time::Duration;

use num_bigint::BigUint;

#[cfg(feature = "napi")]
use super::{
    positive, CompactJointDeltaInput, CompactJointInput, CompactJointOverlayInput,
    EnumerationInput,
};
use super::{
    above_spread, deadline_expired, integer_bytes, route_key_bytes, Cycle, EnumerationStats,
    ScratchBudget, WorkerStatus, CANCELLED_ERROR, CYCLE_BATCH_BYTES, MAX_SAFE_INTEGER,
};

type Result<T> = std::result::Result<T, String>;

#[inline]
fn err_reason(msg: impl Into<String>) -> String {
    msg.into()
}

const NUM_MEMO_MAX_ENTRIES: usize = 131_072;
const MEMO_MAX_ENTRIES: usize = 16_384;
const MEMO_MAX_CHARACTERS: usize = 1_048_576;
const PACK_BASE: usize = 131_072;
const PACK_CUBE: u64 = (PACK_BASE as u64) * (PACK_BASE as u64) * (PACK_BASE as u64);
const JOINT_CYCLE_BATCH_SIZE: usize = 64;
const JOINT_CHANNEL_SLOTS: usize = 4;

#[derive(Default)]
pub(crate) struct FxHasher {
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

pub(crate) type FxHashMap<K, V> = HashMap<K, V, BuildHasherDefault<FxHasher>>;
pub(crate) type FxHashSet<V> = HashSet<V, BuildHasherDefault<FxHasher>>;

#[derive(Clone, PartialEq, Eq, Hash)]
pub(crate) enum RouteKey {
    Small { len: u8, elems: [u32; 8] },
    Large(Vec<usize>),
}

impl RouteKey {
    #[inline]
    pub(crate) fn from_slice(path: &[usize]) -> Self {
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
pub(crate) fn fast_positive_ratio_float(num: &BigUint, den: &BigUint) -> f64 {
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
pub(crate) struct WordRange {
    pub(crate) start: u32,
    pub(crate) end: u32,
}

impl WordRange {
    #[inline]
    pub(crate) fn load(self, words: &[u32]) -> BigUint {
        BigUint::from_slice(&words[self.start as usize..self.end as usize])
    }

    #[inline]
    pub(crate) fn is_nonzero(self, words: &[u32]) -> bool {
        self.start < self.end
            && words[self.start as usize..self.end as usize]
                .iter()
                .any(|&w| w != 0)
    }
}

#[derive(Clone, Copy)]
pub(crate) struct JointEdge {
    pub(crate) from: u32,
    pub(crate) to: u32,
    pub(crate) pool: u32,
    pub(crate) has_value: bool,
    pub(crate) is_protocol: bool,
    pub(crate) rate_n: WordRange,
    pub(crate) rate_d: WordRange,
    pub(crate) val_n: WordRange,
    pub(crate) val_d: WordRange,
    pub(crate) val_float: f64,
    pub(crate) val_exact_only: bool,
    pub(crate) quote_float: f64,
    pub(crate) quote_exact_only: bool,
}

#[derive(Clone, Copy)]
#[repr(C)]
struct CsrStep {
    next_tok: u32,
    pool: u32,
    id: u32,
}

#[derive(Default)]
struct CsrAdj {
    offsets: Vec<u32>,
    steps: Vec<CsrStep>,
    val_float: Vec<f64>,
    val_exact: Vec<u8>,
}

impl CsrAdj {
    #[inline(always)]
    fn range(&self, tok: usize) -> Range<usize> {
        self.offsets[tok] as usize..self.offsets[tok + 1] as usize
    }

    fn build_from_flags(
        edges: &[JointEdge],
        selected: &[bool],
        tokens_len: usize,
        is_reverse: bool,
    ) -> Self {
        let mut counts = vec![0u32; tokens_len];
        let mut total = 0usize;
        for (id, e) in edges.iter().enumerate() {
            if selected[id] {
                let root = if is_reverse { e.to } else { e.from } as usize;
                counts[root] += 1;
                total += 1;
            }
        }
        let mut offsets = vec![0u32; tokens_len + 1];
        for t in 0..tokens_len {
            offsets[t + 1] = offsets[t] + counts[t];
        }
        let mut cursor = offsets[..tokens_len].to_vec();
        let mut steps = vec![
            CsrStep {
                next_tok: 0,
                pool: 0,
                id: 0,
            };
            total
        ];
        let mut val_float = vec![0.0f64; total];
        let mut val_exact = vec![0u8; total];
        for (id, e) in edges.iter().enumerate() {
            if selected[id] {
                let root = if is_reverse { e.to } else { e.from } as usize;
                let pos = cursor[root] as usize;
                cursor[root] += 1;
                steps[pos] = CsrStep {
                    next_tok: if is_reverse { e.from } else { e.to },
                    pool: e.pool,
                    id: id as u32,
                };
                val_float[pos] = e.val_float;
                val_exact[pos] = if e.val_exact_only { 1 } else { 0 };
            }
        }
        Self {
            offsets,
            steps,
            val_float,
            val_exact,
        }
    }

    fn rebuild_from_selected(
        &mut self,
        edges: &[JointEdge],
        sel_by_tok: &[Vec<u32>],
        is_reverse: bool,
    ) {
        let tokens_len = sel_by_tok.len();
        self.offsets.clear();
        self.offsets.reserve(tokens_len + 1);
        let mut total = 0usize;
        self.offsets.push(0);
        for ids in sel_by_tok {
            total += ids.len();
            self.offsets.push(total as u32);
        }
        self.steps.clear();
        self.val_float.clear();
        self.val_exact.clear();
        self.steps.reserve(total);
        self.val_float.reserve(total);
        self.val_exact.reserve(total);
        for ids in sel_by_tok {
            for &id in ids {
                let e = &edges[id as usize];
                self.steps.push(CsrStep {
                    next_tok: if is_reverse { e.from } else { e.to },
                    pool: e.pool,
                    id,
                });
                self.val_float.push(e.val_float);
                self.val_exact.push(if e.val_exact_only { 1 } else { 0 });
            }
        }
    }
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
            let root = if rev { e.to } else { e.from } as usize;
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
            let root = if rev { e.to } else { e.from } as usize;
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
                let neighbor = if rev { e.from } else { e.to } as usize;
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

struct TokenAdjOverride {
    steps: Vec<CsrStep>,
    val_float: Vec<f64>,
    val_exact: Vec<u8>,
}

/// 256-bit inline bloom filter (zero heap allocations, 1 CPU cycle probe) to skip
/// `FxHashMap::get` for untouched base edges and untouched tokens on the DFS hot path.
#[derive(Clone, Copy, Default)]
struct OverlayBloom256 {
    words: [u64; 4],
}

impl OverlayBloom256 {
    #[inline(always)]
    fn insert(&mut self, key: usize) {
        let h = (key as u64).wrapping_mul(FX_K) >> 56; // 8-bit index in 0..256
        let word = (h >> 6) as usize;
        let bit = h & 63;
        self.words[word] |= 1u64 << bit;
    }

    #[inline(always)]
    fn may_contain(&self, key: usize) -> bool {
        let h = (key as u64).wrapping_mul(FX_K) >> 56;
        let word = (h >> 6) as usize;
        let bit = h & 63;
        (self.words[word] & (1u64 << bit)) != 0
    }
}

struct GraphOverlay<'a> {
    edges: FxHashMap<usize, JointEdge>,
    edge_bloom: OverlayBloom256,
    roles: FxHashMap<usize, u8>,
    bigint_words: &'a [u32],
    outgoing_override: FxHashMap<usize, Arc<TokenAdjOverride>>,
    out_bloom: OverlayBloom256,
    incoming_override: FxHashMap<usize, Arc<TokenAdjOverride>>,
    in_bloom: OverlayBloom256,
}

#[derive(Clone, PartialEq, Eq)]
struct TokenOverlayEdgeSig {
    idx: usize,
    has_value: bool,
    val_float_bits: u64,
    val_n_words: Vec<u32>,
    val_d_words: Vec<u32>,
}

struct CachedTokenOverlay {
    sig_hash: u64,
    edge_sigs: Vec<TokenOverlayEdgeSig>,
    adj: Arc<TokenAdjOverride>,
    sel_changes: Vec<(usize, bool)>,
    delta: isize,
}

const MAX_CACHED_TOKEN_OVERLAYS: usize = 512;

#[derive(Default)]
struct OverlayProjectionCache {
    base_revision: u64,
    entries: FxHashMap<(bool, usize), CachedTokenOverlay>,
}

impl OverlayProjectionCache {
    fn clear_for_revision(&mut self, rev: u64) {
        self.base_revision = rev;
        self.entries.clear();
    }
}

/// Thread-local zero-allocation flat scratch buffers for `compute_token_dir_overlay`
/// (replaces per-token `FxHashMap`, `FxHashSet`, and per-neighbor `Vec<usize>` heap allocs!).
struct OverlayDirGroup {
    neighbor: usize,
    val_n: WordRange,
    val_d: WordRange,
    from_overlay: bool,
    val_float: f64,
    head_pos: u32,
    tail_pos: u32,
}

struct OverlayDirScratch {
    stamp: Vec<u32>,
    stamp_gen: u32,
    slot: Vec<usize>,
    sel_stamp: Vec<u32>,
    sel_gen: u32,
    groups: Vec<OverlayDirGroup>,
    edge_next: Vec<u32>,
}

impl OverlayDirScratch {
    fn new() -> Self {
        Self {
            stamp: Vec::new(),
            stamp_gen: 0,
            slot: Vec::new(),
            sel_stamp: Vec::new(),
            sel_gen: 0,
            groups: Vec::with_capacity(64),
            edge_next: Vec::with_capacity(256),
        }
    }

    #[inline]
    fn prepare_tokens(&mut self, tokens_len: usize) -> u32 {
        if self.stamp.len() < tokens_len {
            self.stamp.resize(tokens_len, 0);
            self.slot.resize(tokens_len, 0);
        }
        self.stamp_gen = self.stamp_gen.wrapping_add(1);
        if self.stamp_gen == 0 {
            self.stamp.fill(0);
            self.stamp_gen = 1;
        }
        self.stamp_gen
    }

    #[inline]
    fn prepare_selected(&mut self, edges_len: usize) -> u32 {
        if self.sel_stamp.len() < edges_len {
            self.sel_stamp.resize(edges_len, 0);
        }
        self.sel_gen = self.sel_gen.wrapping_add(1);
        if self.sel_gen == 0 {
            self.sel_stamp.fill(0);
            self.sel_gen = 1;
        }
        self.sel_gen
    }
}

thread_local! {
    static OVERLAY_DIR_SCRATCH: RefCell<OverlayDirScratch> = RefCell::new(OverlayDirScratch::new());
    static OVERLAY_WORKER_STATES: RefCell<Vec<WorkerSearchState>> = RefCell::new(Vec::new());
}

struct JointGraph<'a> {
    edges: &'a [JointEdge],
    extra_resources: &'a [Vec<u32>],
    has_extra_resources: bool,
    bigint_words: &'a [u32],
    outgoing: &'a CsrAdj,
    incoming: &'a CsrAdj,
    overlay: Option<&'a GraphOverlay<'a>>,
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
    allow_protocol_repeats: bool,
    token_in_protocol_count: Option<&'a [u32]>,
    prefix_pruning_enabled: bool,
    pools_len: usize,
    tokens_len: usize,
    deadline_at_ms: f64,
}

impl<'a> JointGraph<'a> {
    #[inline(always)]
    fn token_has_in_protocol(&self, tok: u32) -> bool {
        self.token_in_protocol_count
            .and_then(|counts| counts.get(tok as usize))
            .is_some_and(|&c| c > 0)
    }

    #[inline(always)]
    fn extra_resources_of(&self, id: usize) -> &[u32] {
        if self.has_extra_resources && id < self.extra_resources.len() {
            &self.extra_resources[id]
        } else {
            &[]
        }
    }

    #[inline(always)]
    fn edge(&self, id: usize) -> &JointEdge {
        if let Some(ov) = self.overlay {
            if ov.edge_bloom.may_contain(id) {
                if let Some(e) = ov.edges.get(&id) {
                    return e;
                }
            }
        }
        &self.edges[id]
    }

    #[inline(always)]
    fn edge_and_words(&self, id: usize) -> (&JointEdge, &[u32]) {
        if let Some(ov) = self.overlay {
            if ov.edge_bloom.may_contain(id) {
                if let Some(e) = ov.edges.get(&id) {
                    return (e, ov.bigint_words);
                }
            }
        }
        (&self.edges[id], self.bigint_words)
    }

    #[inline(always)]
    fn adj_slices(&self, reverse: bool, tok: usize) -> (&[CsrStep], &[f64], &[u8]) {
        if let Some(ov) = self.overlay {
            let (bloom, map) = if reverse {
                (&ov.in_bloom, &ov.incoming_override)
            } else {
                (&ov.out_bloom, &ov.outgoing_override)
            };
            if bloom.may_contain(tok) {
                if let Some(overridden) = map.get(&tok) {
                    return (
                        &overridden.steps,
                        &overridden.val_float,
                        &overridden.val_exact,
                    );
                }
            }
        }
        let adj = if reverse { self.incoming } else { self.outgoing };
        let range = adj.range(tok);
        (
            &adj.steps[range.clone()],
            &adj.val_float[range.clone()],
            &adj.val_exact[range],
        )
    }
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
    use_small_pools: bool,
    use_small_sets: bool,
    used_pools_small: [u32; 16],
    used_pools_len: usize,
    used_tokens_small: [u32; 16],
    used_tokens_len: usize,
    /// Generation-stamped pool membership vector (O(1) reset in `prepare()`, zero 100KB memset!).
    used_pools_gen: Vec<u32>,
    pool_gen: u32,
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
    fn new_empty() -> Self {
        Self {
            use_small_pools: true,
            use_small_sets: true,
            used_pools_small: [0; 16],
            used_pools_len: 0,
            used_tokens_small: [0; 16],
            used_tokens_len: 0,
            used_pools_gen: Vec::new(),
            pool_gen: 0,
            used_tokens: Vec::new(),
            can_pack_memo: true,
            num_memo: FxHashSet::default(),
            str_memo: FxHashSet::default(),
            str_memo_chars: 0,
            left: Vec::with_capacity(8),
            right: Vec::with_capacity(8),
            path_buf: Vec::with_capacity(8),
            rotated_buf: Vec::with_capacity(8),
            emitted: FxHashSet::default(),
            deduplicate_locally: false,
        }
    }

    fn new(graph: &JointGraph<'_>, deduplicate_locally: bool) -> Self {
        let mut s = Self::new_empty();
        s.prepare(graph, deduplicate_locally);
        s
    }

    fn prepare(&mut self, graph: &JointGraph<'_>, deduplicate_locally: bool) {
        self.use_small_sets = graph.max_hops <= 8;
        self.use_small_pools = self.use_small_sets && !graph.has_extra_resources;
        self.used_pools_len = 0;
        self.used_tokens_len = 0;
        if !self.use_small_pools {
            if self.used_pools_gen.len() < graph.pools_len {
                self.used_pools_gen.resize(graph.pools_len, 0);
            }
            self.pool_gen = self.pool_gen.wrapping_add(1);
            if self.pool_gen == 0 {
                self.used_pools_gen.fill(0);
                self.pool_gen = 1;
            }
        }
        if !self.use_small_sets {
            self.used_tokens.clear();
            self.used_tokens.resize(graph.tokens_len, 0);
        }
        self.can_pack_memo = graph.edges.len() < PACK_BASE;
        self.num_memo.clear();
        self.str_memo.clear();
        self.str_memo_chars = 0;
        self.left.clear();
        self.right.clear();
        self.path_buf.clear();
        self.rotated_buf.clear();
        if self.left.capacity() < graph.max_hops {
            self.left.reserve(graph.max_hops - self.left.capacity());
            self.right.reserve(graph.max_hops - self.right.capacity());
            self.path_buf.reserve(graph.max_hops - self.path_buf.capacity());
            self.rotated_buf.reserve(graph.max_hops - self.rotated_buf.capacity());
        }
        self.emitted.clear();
        self.deduplicate_locally = deduplicate_locally;
    }

    #[inline(always)]
    fn has_pool(&self, pool: u32) -> bool {
        if self.use_small_pools {
            let n = self.used_pools_len;
            let mut i = 0;
            while i < n {
                if self.used_pools_small[i] == pool {
                    return true;
                }
                i += 1;
            }
            false
        } else {
            self.used_pools_gen[pool as usize] == self.pool_gen
        }
    }

    #[inline(always)]
    fn push_pool(&mut self, pool: u32) {
        if self.use_small_pools {
            self.used_pools_small[self.used_pools_len] = pool;
            self.used_pools_len += 1;
        } else {
            self.used_pools_gen[pool as usize] = self.pool_gen;
        }
    }

    #[inline(always)]
    fn pop_pool(&mut self, pool: u32) {
        if self.use_small_pools {
            self.used_pools_len -= 1;
        } else {
            self.used_pools_gen[pool as usize] = 0;
        }
    }

    #[inline(always)]
    fn edge_conflicts(&self, graph: &JointGraph<'_>, id: usize, primary_pool: u32) -> bool {
        if self.has_pool(primary_pool) {
            return true;
        }
        if graph.has_extra_resources {
            for &r in graph.extra_resources_of(id) {
                if self.has_pool(r) {
                    return true;
                }
            }
        }
        false
    }

    #[inline(always)]
    fn push_edge_resources(&mut self, graph: &JointGraph<'_>, id: usize, primary_pool: u32) {
        self.push_pool(primary_pool);
        if graph.has_extra_resources {
            for &r in graph.extra_resources_of(id) {
                self.push_pool(r);
            }
        }
    }

    #[inline(always)]
    fn pop_edge_resources(&mut self, graph: &JointGraph<'_>, id: usize, primary_pool: u32) {
        if graph.has_extra_resources {
            for &r in graph.extra_resources_of(id) {
                self.pop_pool(r);
            }
        }
        self.pop_pool(primary_pool);
    }

    #[inline(always)]
    fn has_token(&self, tok: u32) -> bool {
        if self.use_small_sets {
            let n = self.used_tokens_len;
            let mut i = 0;
            while i < n {
                if self.used_tokens_small[i] == tok {
                    return true;
                }
                i += 1;
            }
            false
        } else {
            self.used_tokens[tok as usize] != 0
        }
    }

    #[inline(always)]
    fn token_count(&self, tok: u32) -> u8 {
        if self.use_small_sets {
            let n = self.used_tokens_len;
            let mut i = 0;
            let mut count = 0u8;
            while i < n {
                if self.used_tokens_small[i] == tok {
                    count = count.saturating_add(1);
                }
                i += 1;
            }
            count
        } else {
            self.used_tokens[tok as usize]
        }
    }

    #[inline(always)]
    fn has_protocol_entering(&self, graph: &JointGraph<'_>, tok: u32) -> bool {
        for &id in &self.left {
            let e = graph.edge(id);
            if e.is_protocol && e.to == tok {
                return true;
            }
        }
        for &id in &self.right {
            let e = graph.edge(id);
            if e.is_protocol && e.to == tok {
                return true;
            }
        }
        false
    }

    #[inline(always)]
    fn push_token(&mut self, tok: u32) {
        if self.use_small_sets {
            self.used_tokens_small[self.used_tokens_len] = tok;
            self.used_tokens_len += 1;
        } else {
            self.used_tokens[tok as usize] = self.used_tokens[tok as usize].saturating_add(1);
        }
    }

    #[inline(always)]
    fn pop_token(&mut self, tok: u32) {
        if self.use_small_sets {
            self.used_tokens_len -= 1;
        } else {
            self.used_tokens[tok as usize] = self.used_tokens[tok as usize].saturating_sub(1);
        }
    }

    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    fn try_init_seed_sets(
        &mut self,
        graph: &JointGraph<'_>,
        sell_id: usize,
        buy_id: usize,
        sell_pool: u32,
        buy_pool: u32,
        sell_from: u32,
        sell_to: u32,
        buy_from: u32,
    ) -> bool {
        if !graph.allow_repeated_pools {
            if sell_pool == buy_pool {
                return false;
            }
            if self.use_small_pools {
                self.used_pools_small[0] = sell_pool;
                self.used_pools_small[1] = buy_pool;
                self.used_pools_len = 2;
            } else {
                self.push_edge_resources(graph, sell_id, sell_pool);
                if self.edge_conflicts(graph, buy_id, buy_pool) {
                    self.pop_edge_resources(graph, sell_id, sell_pool);
                    return false;
                }
                self.push_edge_resources(graph, buy_id, buy_pool);
            }
        } else if self.use_small_pools {
            self.used_pools_len = 0;
        }
        if self.use_small_sets {
            self.used_tokens_small[0] = sell_from;
            self.used_tokens_small[1] = sell_to;
            if buy_from != sell_to {
                self.used_tokens_small[2] = buy_from;
                self.used_tokens_len = 3;
            } else {
                self.used_tokens_len = 2;
            }
        } else {
            self.used_tokens[sell_from as usize] = 1;
            self.used_tokens[sell_to as usize] = 1;
            self.used_tokens[buy_from as usize] = 1;
        }
        true
    }

    #[inline(always)]
    #[allow(clippy::too_many_arguments)]
    fn clear_seed_sets(
        &mut self,
        graph: &JointGraph<'_>,
        sell_id: usize,
        buy_id: usize,
        sell_pool: u32,
        buy_pool: u32,
        sell_from: u32,
        sell_to: u32,
        buy_from: u32,
    ) {
        if !graph.allow_repeated_pools {
            if self.use_small_pools {
                self.used_pools_len = 0;
            } else {
                self.pop_edge_resources(graph, buy_id, buy_pool);
                self.pop_edge_resources(graph, sell_id, sell_pool);
            }
        }
        if self.use_small_sets {
            self.used_tokens_len = 0;
        } else {
            self.used_tokens[sell_from as usize] = 0;
            self.used_tokens[sell_to as usize] = 0;
            self.used_tokens[buy_from as usize] = 0;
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
        let (e, words) = graph.edge_and_words(id);
        if e.has_value {
            vn *= e.val_n.load(words);
            vd *= e.val_d.load(words);
        }
    }
    for &id in right {
        let (e, words) = graph.edge_and_words(id);
        if e.has_value {
            vn *= e.val_n.load(words);
            vd *= e.val_d.load(words);
        }
    }
    &vn * 10_000u32 < &vd * &graph.prefix_floor
}

fn is_protocol_repeat_eligible(graph: &JointGraph<'_>, rotated: &[usize]) -> bool {
    let k = rotated.len();
    if k == 0 {
        return false;
    }
    let mut has_repeat = false;
    for i in 0..k {
        let ti = graph.edge(rotated[i]).from;
        let mut count = 1u32;
        for j in (i + 1)..k {
            if graph.edge(rotated[j]).from == ti {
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
        let ti = graph.edge(rotated[i]).from;
        let mut seen_before = false;
        for j in 0..i {
            if graph.edge(rotated[j]).from == ti {
                seen_before = true;
                break;
            }
        }
        if seen_before {
            let entering_id = rotated[i - 1];
            let entering = graph.edge(entering_id);
            if !entering.is_protocol {
                return false;
            }
            let ent_extra = graph.extra_resources_of(entering_id);
            for &prev_id in &rotated[0..(i - 1)] {
                let prev = graph.edge(prev_id);
                if prev.pool == entering.pool {
                    return false;
                }
                let prev_extra = graph.extra_resources_of(prev_id);
                if prev_extra.contains(&entering.pool) || ent_extra.contains(&prev.pool) {
                    return false;
                }
                for &r in ent_extra {
                    if prev_extra.contains(&r) {
                        return false;
                    }
                }
            }
        }
    }
    true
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
        let e = graph.edge(id);
        q_float *= e.quote_float;
        if e.quote_exact_only {
            q_exact = true;
        }
    }
    for &id in state.right.iter().rev() {
        state.path_buf.push(id);
        let e = graph.edge(id);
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
        let (e, words) = graph.edge_and_words(id);
        n *= e.rate_n.load(words);
        d *= e.rate_d.load(words);
    }
    if !above_spread(&n, &d, &graph.threshold) {
        return Ok(());
    }
    for start in 0..path_len {
        if check_expired(stats, graph.deadline_at_ms, cancelled) {
            return Ok(());
        }
        if !graph.can_start[graph.edge(state.path_buf[start]).from as usize] {
            continue;
        }
        state.rotated_buf.clear();
        for offset in 0..path_len {
            state.rotated_buf.push(state.path_buf[(start + offset) % path_len]);
        }
        if graph.allow_protocol_repeats
            && !graph.allow_repeated_tokens
            && !is_protocol_repeat_eligible(graph, &state.rotated_buf)
        {
            continue;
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
    let mut bumped_meeting_token: Option<u32> = None;
    if left_token == right_token {
        emit_cycle(graph, stats, state, cancelled, emit)?;
        if !graph.allow_repeated_tokens {
            if !graph.allow_protocol_repeats
                || !graph.token_has_in_protocol(left_token as u32)
                || state.token_count(left_token as u32) >= 2
            {
                return Ok(());
            }
            bumped_meeting_token = Some(left_token as u32);
        }
    }
    if stats.deadline_hit || hops >= graph.max_hops {
        return Ok(());
    }
    if let Some(tok) = bumped_meeting_token {
        state.push_token(tok);
    }
    let expand_res = visit_expand(
        graph,
        stats,
        state,
        cancelled,
        left_token,
        right_token,
        hops,
        val_float,
        val_exact,
        emit,
    );
    if let Some(tok) = bumped_meeting_token {
        state.pop_token(tok);
    }
    expand_res
}

#[allow(clippy::too_many_arguments)]
fn visit_expand<F>(
    graph: &JointGraph<'_>,
    stats: &mut HotStats,
    state: &mut WorkerSearchState,
    cancelled: Option<&AtomicBool>,
    left_token: usize,
    right_token: usize,
    hops: usize,
    val_float: f64,
    val_exact: bool,
    emit: &mut F,
) -> Result<()>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    if hops + 1 == graph.max_hops {
        let allow_repeated_pools = graph.allow_repeated_pools;
        for reverse in [false, true] {
            if stats.deadline_hit {
                return Ok(());
            }
            let (root_tok, target_tok) = if reverse {
                (right_token, left_token as u32)
            } else {
                (left_token, right_token as u32)
            };
            let (steps, adj_val_float, adj_val_exact) = graph.adj_slices(reverse, root_tok);
            for (offset, step) in steps.iter().enumerate() {
                let prev_expanded = stats.expanded;
                stats.expanded += 1;
                if (prev_expanded & 1023) == 0
                    && check_expired(stats, graph.deadline_at_ms, cancelled)
                {
                    return Ok(());
                }
                let id = step.id as usize;
                if !allow_repeated_pools && state.edge_conflicts(graph, id, step.pool) {
                    continue;
                }
                if step.next_tok != target_tok {
                    stats.final_hop_unclosed_pruned += 1;
                    continue;
                }
                if stats.deadline_hit
                    || ((stats.joint_states & 255) == 0
                        && check_expired(stats, graph.deadline_at_ms, cancelled))
                {
                    return Ok(());
                }
                if reverse {
                    state.right.push(id);
                } else {
                    state.left.push(id);
                }
                let pruned = if graph.prefix_pruning_enabled {
                    let nf = val_float * adj_val_float[offset];
                    let ne = val_exact || adj_val_exact[offset] != 0;
                    if !ne && nf.is_finite() && nf > 0.0 {
                        let scaled = nf * 10_000.0;
                        scaled < graph.prefix_reject_bound
                            || (scaled <= graph.prefix_accept_bound
                                && exact_prefix_pruned(graph, &state.left, &state.right))
                    } else {
                        exact_prefix_pruned(graph, &state.left, &state.right)
                    }
                } else {
                    false
                };
                let res = if pruned {
                    stats.prefix_pruned_joint += 1;
                    stats.prefix_pruned_total += 1;
                    Ok(())
                } else {
                    stats.joint_states += 1;
                    emit_cycle(graph, stats, state, cancelled, emit)
                };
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
        return Ok(());
    }

    let allow_repeated_pools = graph.allow_repeated_pools;
    let allow_repeated_tokens = graph.allow_repeated_tokens;
    let allow_protocol_repeats = graph.allow_protocol_repeats;
    for reverse in [false, true] {
        if stats.deadline_hit {
            return Ok(());
        }
        let (root_tok, target_tok) = if reverse {
            (right_token, left_token as u32)
        } else {
            (left_token, right_token as u32)
        };
        let (steps, adj_val_float, adj_val_exact) = graph.adj_slices(reverse, root_tok);
        for (offset, step) in steps.iter().enumerate() {
            let prev_expanded = stats.expanded;
            stats.expanded += 1;
            if (prev_expanded & 1023) == 0 && check_expired(stats, graph.deadline_at_ms, cancelled)
            {
                return Ok(());
            }
            let pool = step.pool;
            let id = step.id as usize;
            if !allow_repeated_pools && state.edge_conflicts(graph, id, pool) {
                continue;
            }
            let next_u32 = step.next_tok;
            let closes = next_u32 == target_tok;
            if !allow_repeated_tokens {
                if !allow_protocol_repeats {
                    if !closes && state.has_token(next_u32) {
                        continue;
                    }
                } else {
                    if reverse
                        && state.token_count(right_token as u32) >= 2
                        && !graph.edge(id).is_protocol
                        && !state.has_protocol_entering(graph, right_token as u32)
                    {
                        continue;
                    }
                    if !closes {
                        let cnt = state.token_count(next_u32);
                        if cnt >= 2 {
                            continue;
                        }
                        if cnt == 1 {
                            if !graph.token_has_in_protocol(next_u32) {
                                continue;
                            }
                            if !reverse
                                && !graph.edge(id).is_protocol
                                && !state.has_protocol_entering(graph, next_u32)
                            {
                                continue;
                            }
                        }
                    }
                }
            }
            if reverse {
                state.right.push(id);
            } else {
                state.left.push(id);
            }
            if !allow_repeated_pools {
                state.push_edge_resources(graph, id, pool);
            }
            if !allow_repeated_tokens && !closes {
                state.push_token(next_u32);
            }
            let next_float = if graph.prefix_pruning_enabled {
                val_float * adj_val_float[offset]
            } else {
                1.0
            };
            let next_exact = if graph.prefix_pruning_enabled {
                val_exact || adj_val_exact[offset] != 0
            } else {
                false
            };
            let next = next_u32 as usize;
            let next_left = if reverse { left_token } else { next };
            let next_right = if reverse { next } else { right_token };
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
            if !allow_repeated_pools {
                state.pop_edge_resources(graph, id, pool);
            }
            if !allow_repeated_tokens && !closes {
                state.pop_token(next_u32);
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

fn run_seed_slice<F>(
    graph: &JointGraph<'_>,
    seeds: &[JointSeed],
    stats: &mut HotStats,
    state: &mut WorkerSearchState,
    cancelled: Option<&AtomicBool>,
    emit: &mut F,
) -> Result<()>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    for &seed in seeds {
        if check_expired(stats, graph.deadline_at_ms, cancelled) {
            break;
        }
        let sell = graph.edge(seed.sell);
        let buy = graph.edge(seed.buy);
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
        if !state.try_init_seed_sets(
            graph,
            seed.sell,
            seed.buy,
            sell_pool,
            buy_pool,
            sell_from,
            sell_to,
            buy_from,
        ) {
            stats.completed_signal_pairs += 1;
            continue;
        }
        state.left.clear();
        state.right.clear();
        state.left.push(seed.sell);
        state.right.push(seed.buy);
        state.num_memo.clear();
        state.str_memo.clear();
        state.str_memo_chars = 0;

        let res = visit(
            graph,
            stats,
            state,
            cancelled,
            sell_to as usize,
            buy_from as usize,
            init_val_float,
            init_val_exact,
            emit,
        );

        state.clear_seed_sets(
            graph,
            seed.sell,
            seed.buy,
            sell_pool,
            buy_pool,
            sell_from,
            sell_to,
            buy_from,
        );
        res?;
        if stats.deadline_hit {
            break;
        }
        stats.completed_signal_pairs += 1;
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
        run_seed_slice(graph, seeds, stats, state, cancelled, emit)?;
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

struct SeedChunkJob {
    anchor: usize,
    seed_start: usize,
    seed_end: usize,
    sender: mpsc::SyncSender<WorkerMsg>,
}

struct SeedChunkSpec {
    anchor: usize,
    seed_start: usize,
    seed_end: usize,
    is_last_of_anchor: bool,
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
    reusable_states: Option<&mut Vec<WorkerSearchState>>,
    emit: &mut F,
) -> Result<()>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    let anchor_count = graph.anchors.len();
    if anchor_count == 0 || graph.can_start.iter().all(|&b| !b) {
        return Ok(());
    }

    let total_seeds: usize = graph.anchors.iter().map(|s| s.len()).sum();
    let chunk_size = if total_seeds <= threads * 4 { 1 } else { 4 };
    let mut chunk_specs = Vec::with_capacity(anchor_count + total_seeds / chunk_size);
    for (anchor, seeds) in graph.anchors.iter().enumerate() {
        let len = seeds.len();
        if len == 0 {
            continue;
        }
        let mut start = 0;
        while start < len {
            let end = (start + chunk_size).min(len);
            chunk_specs.push(SeedChunkSpec {
                anchor,
                seed_start: start,
                seed_end: end,
                is_last_of_anchor: end == len,
            });
            start = end;
        }
    }
    if chunk_specs.is_empty() {
        return Ok(());
    }

    let num_workers = threads.min(chunk_specs.len());
    let max_in_flight = if memory.limit >= 16 * 1024 * 1024 {
        (num_workers * 4).min(chunk_specs.len())
    } else {
        num_workers.min(chunk_specs.len())
    };
    let cancelled = AtomicBool::new(false);
    let (job_tx, job_rx) = mpsc::channel::<SeedChunkJob>();
    let job_rx = Mutex::new(job_rx);

    let mut local_states: Vec<WorkerSearchState> = Vec::new();
    let states_vec = match reusable_states {
        Some(existing) => existing,
        None => &mut local_states,
    };
    while states_vec.len() < num_workers {
        states_vec.push(WorkerSearchState::new_empty());
    }
    for state in &mut states_vec[..num_workers] {
        state.prepare(graph, false);
    }

    let mut hot_stats = HotStats::default();
    let mut error: Option<String> = None;
    let mut timed_out = false;
    let mut emitted_memory = memory.reserve(0)?;
    let mut global_emitted = FxHashSet::<RouteKey>::default();

    thread::scope(|scope| -> Result<()> {
        let mut handles = Vec::with_capacity(num_workers);
        for (worker_id, state) in states_vec[..num_workers].iter_mut().enumerate() {
            let rx_ref = &job_rx;
            let cancel_ref = &cancelled;
            let mem_ref = Arc::clone(memory);
            let handle = thread::Builder::new()
                .name(format!("blockscan-joint-worker-{worker_id}"))
                .spawn_scoped(scope, move || {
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
                        let mut chunk_stats = HotStats::default();
                        let mut batch = Vec::new();
                        let mut batch_bytes = 0usize;
                        let mut send_cancelled = false;
                        let deadline = graph.deadline_at_ms;
                        let seeds = &graph.anchors[job.anchor][job.seed_start..job.seed_end];
                        let result = run_seed_slice(
                            graph,
                            seeds,
                            &mut chunk_stats,
                            state,
                            Some(cancel_ref),
                            &mut |path, n, d| {
                                if cancel_ref.load(Ordering::Acquire) || deadline_expired(deadline)
                                {
                                    send_cancelled = true;
                                    return Err(err_reason(CANCELLED_ERROR));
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
                                        return Err(err_reason(CANCELLED_ERROR));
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
                                        return Err(err_reason(CANCELLED_ERROR));
                                    }
                                    batch_bytes = 0;
                                }
                                Ok(())
                            },
                        );
                        check_expired(&mut chunk_stats, deadline, Some(cancel_ref));

                        let status = match result {
                            Err(err) if !send_cancelled => {
                                cancel_ref.store(true, Ordering::Release);
                                WorkerStatus::Failed(err)
                            }
                            _ if send_cancelled
                                || chunk_stats.deadline_hit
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
                        let stats_copy = chunk_stats.clone();
                        let delivered = match job.sender.try_send(WorkerMsg::Done {
                            stats: chunk_stats,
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
                    err_reason(format!(
                        "blockscan Rust joint enumeration worker spawn failed: {err}"
                    ))
                })?;
            handles.push(handle);
        }

        let mut in_flight: VecDeque<(bool, mpsc::Receiver<WorkerMsg>)> =
            VecDeque::with_capacity(max_in_flight);
        let mut next_chunk = 0usize;
        let enqueue = |next: &mut usize,
                       queue: &mut VecDeque<(bool, mpsc::Receiver<WorkerMsg>)>,
                       tx: &mpsc::Sender<SeedChunkJob>|
         -> bool {
            if *next >= chunk_specs.len() {
                return false;
            }
            let spec = &chunk_specs[*next];
            let (reply_tx, reply_rx) = mpsc::sync_channel(JOINT_CHANNEL_SLOTS);
            if tx
                .send(SeedChunkJob {
                    anchor: spec.anchor,
                    seed_start: spec.seed_start,
                    seed_end: spec.seed_end,
                    sender: reply_tx,
                })
                .is_err()
            {
                return false;
            }
            queue.push_back((spec.is_last_of_anchor, reply_rx));
            *next += 1;
            true
        };

        while in_flight.len() < max_in_flight
            && enqueue(&mut next_chunk, &mut in_flight, &job_tx)
        {}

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
                .1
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
                    let (is_last, _) = in_flight.pop_front().unwrap();
                    hot_stats.add_work(&stats);
                    match status {
                        WorkerStatus::Complete => {
                            if is_last {
                                hot_stats.completed_signal_tokens += 1;
                            }
                            enqueue(&mut next_chunk, &mut in_flight, &job_tx);
                        }
                        WorkerStatus::Cancelled => {
                            timed_out |= deadline_expired(graph.deadline_at_ms);
                            break 'drain;
                        }
                        WorkerStatus::Failed(reason) => {
                            error = Some(err_reason(reason));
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
                            error = Some(err_reason(reason));
                        }
                    }
                }
                Err(_) => {
                    if error.is_none() {
                        error = Some(err_reason(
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
        return Err(err_reason(CANCELLED_ERROR));
    }
    hot_stats.deadline_hit = timed_out;
    hot_stats.apply_to(base_stats);
    base_stats.phase = if timed_out { "interrupted" } else { "complete" }.into();
    Ok(())
}

pub(crate) fn validate_joint_options(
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
        return Err(err_reason(
            "hopTokensPerStep must be a nonnegative safe integer",
        ));
    }
    if !safe_integer(min_spread_bps)
        || min_spread_bps < 0.0
        || !safe_integer(max_hops)
        || max_hops < 2.0
    {
        return Err(err_reason(
            "paired enumeration requires integer spread bps and maxHops >= 2",
        ));
    }
    if !safe_integer(max_prefix_drawdown_bps)
        || max_prefix_drawdown_bps < 0.0
        || max_prefix_drawdown_bps > 10_000.0
    {
        return Err(err_reason(
            "maxPrefixDrawdownBps must be a safe integer from 0 to 10000",
        ));
    }
    if !(1..=8).contains(&threads) {
        return Err(err_reason(
            "Rust enumeration threads must be an integer from 1 to 8",
        ));
    }
    if !safe_integer(memory_limit_bytes)
        || !(1.0..=2_147_483_648.0).contains(&memory_limit_bytes)
    {
        return Err(err_reason(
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
    reusable_states: Option<&mut Vec<WorkerSearchState>>,
    mut emit: F,
) -> Result<()>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    if threads == 1 {
        let mut hot_stats = HotStats::default();
        let mut owned_state;
        let state = match reusable_states {
            Some(vec) => {
                if vec.is_empty() {
                    vec.push(WorkerSearchState::new_empty());
                }
                vec[0].prepare(graph, true);
                &mut vec[0]
            }
            None => {
                owned_state = WorkerSearchState::new(graph, true);
                &mut owned_state
            }
        };
        let len = graph.anchors.len();
        run_anchors(graph, 0..len, &mut hot_stats, state, None, &mut emit)?;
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
        run_parallel(
            graph,
            &memory,
            threads as usize,
            stats,
            reusable_states,
            &mut emit,
        )?;
    }
    Ok(())
}

pub(crate) struct CompactJointSlices<'a> {
    pub(crate) from: &'a [u32],
    pub(crate) to: &'a [u32],
    pub(crate) pool: &'a [u32],
    pub(crate) has_value: &'a [u8],
    pub(crate) val_float: &'a [f64],
    pub(crate) quote_float: &'a [f64],
    pub(crate) bigint_words: &'a [u32],
    pub(crate) bigint_offsets: &'a [u32],
    pub(crate) token_names: Vec<String>,
    pub(crate) pools_len: u32,
    pub(crate) signal_buys: &'a [u32],
    pub(crate) signal_sells: &'a [u32],
    pub(crate) funding_tokens: &'a [u32],
    pub(crate) funding_empty: bool,
    pub(crate) min_spread_bps: f64,
    pub(crate) max_hops: f64,
    pub(crate) allow_repeated_pools: bool,
    pub(crate) allow_repeated_tokens: bool,
    pub(crate) prefix_pruning_enabled: bool,
    pub(crate) max_prefix_drawdown_bps: f64,
    pub(crate) hop_tokens_per_step: f64,
    pub(crate) deadline_at_ms: f64,
    pub(crate) threads: u32,
    pub(crate) memory_limit_bytes: f64,
    pub(crate) extra_resource_offsets: Option<&'a [u32]>,
    pub(crate) extra_resource_pools: Option<&'a [u32]>,
    pub(crate) is_protocol: Option<&'a [u8]>,
}

pub(crate) struct CompactJointOverlaySlices<'a> {
    pub(crate) indices: &'a [u32],
    pub(crate) has_value: &'a [u8],
    pub(crate) val_float: &'a [f64],
    pub(crate) quote_float: &'a [f64],
    pub(crate) bigint_words: &'a [u32],
    pub(crate) bigint_offsets: &'a [u32],
    pub(crate) signal_buys: &'a [u32],
    pub(crate) signal_sells: &'a [u32],
    pub(crate) funding_tokens: &'a [u32],
    pub(crate) funding_empty: bool,
    pub(crate) min_spread_bps: f64,
    pub(crate) max_hops: f64,
    pub(crate) allow_repeated_pools: bool,
    pub(crate) allow_repeated_tokens: bool,
    pub(crate) allow_protocol_repeats: bool,
    pub(crate) prefix_pruning_enabled: bool,
    pub(crate) max_prefix_drawdown_bps: f64,
    pub(crate) hop_tokens_per_step: f64,
    pub(crate) deadline_at_ms: f64,
    pub(crate) threads: u32,
    pub(crate) memory_limit_bytes: f64,
    pub(crate) max_results: Option<u32>,
    pub(crate) require_overlay_edge: bool,
    pub(crate) overlay_role_mask: Option<&'a [u8]>,
    pub(crate) required_role_mask: u8,
    pub(crate) cancel_flag: Option<&'a std::sync::atomic::AtomicBool>,
}

struct CompactJointDeltaSlices<'a> {
    indices: &'a [u32],
    from: &'a [u32],
    to: &'a [u32],
    pool: &'a [u32],
    has_value: &'a [u8],
    val_float: &'a [f64],
    quote_float: &'a [f64],
    bigint_words: &'a [u32],
    bigint_offsets: &'a [u32],
    new_token_names: Vec<String>,
    pools_len: u32,
    signal_buys: &'a [u32],
    signal_sells: &'a [u32],
    funding_tokens: &'a [u32],
    funding_empty: bool,
    min_spread_bps: f64,
    max_hops: f64,
    allow_repeated_pools: bool,
    allow_repeated_tokens: bool,
    prefix_pruning_enabled: bool,
    max_prefix_drawdown_bps: f64,
    hop_tokens_per_step: f64,
    deadline_at_ms: f64,
    threads: u32,
    memory_limit_bytes: f64,
    removed_indices: Option<&'a [u32]>,
    value_only: Option<&'a [u8]>,
    slot_orders: Option<&'a [f64]>,
    slots_len: Option<u32>,
    extra_resource_offsets: Option<&'a [u32]>,
    extra_resource_pools: Option<&'a [u32]>,
    is_protocol: Option<&'a [u8]>,
}

fn parse_extra_resources(
    count: usize,
    primary_pools: &[u32],
    offsets_opt: Option<&[u32]>,
    pools_opt: Option<&[u32]>,
    pools_len: usize,
) -> Result<(Vec<Vec<u32>>, usize)> {
    match (offsets_opt, pools_opt) {
        (None, None) => Ok((Vec::new(), 0)),
        (Some(offsets), Some(pools)) => {
            if offsets.is_empty() && pools.is_empty() {
                return Ok((Vec::new(), 0));
            }
            if offsets.len() != count + 1 {
                return Err(err_reason(
                    "malformed compact joint extra resource offsets",
                ));
            }
            let total_pools = pools.len();
            let mut out = Vec::with_capacity(count);
            let mut non_empty = 0usize;
            for i in 0..count {
                let start = offsets[i] as usize;
                let end = offsets[i + 1] as usize;
                if start > end || end > total_pools {
                    return Err(err_reason(
                        "compact joint extra resource offsets out of bounds",
                    ));
                }
                if start == end {
                    out.push(Vec::new());
                    continue;
                }
                let primary = primary_pools[i];
                let mut list = Vec::with_capacity(end - start);
                for &r in &pools[start..end] {
                    if (r as usize) >= pools_len {
                        return Err(err_reason(
                            "compact joint extra resource pool out of bounds",
                        ));
                    }
                    if r != primary {
                        list.push(r);
                    }
                }
                list.sort_unstable();
                list.dedup();
                if !list.is_empty() {
                    non_empty += 1;
                }
                out.push(list);
            }
            if non_empty == 0 {
                Ok((Vec::new(), 0))
            } else {
                Ok((out, non_empty))
            }
        }
        _ => Err(err_reason(
            "malformed compact joint extra resource input",
        )),
    }
}

fn parse_delta_extra_resources(
    delta_count: usize,
    primary_pools: &[u32],
    value_only: Option<&[u8]>,
    offsets_opt: Option<&[u32]>,
    pools_opt: Option<&[u32]>,
    pools_len: usize,
) -> Result<(Option<Vec<Vec<u32>>>, bool)> {
    match (offsets_opt, pools_opt) {
        (None, None) => Ok((None, false)),
        (Some(offsets), Some(pools)) => {
            if offsets.is_empty() && pools.is_empty() {
                return Ok((None, false));
            }
            if offsets.len() != delta_count + 1 {
                return Err(err_reason(
                    "malformed compact joint delta extra resource offsets",
                ));
            }
            let total_pools = pools.len();
            let mut out = Vec::with_capacity(delta_count);
            let mut has_any = false;
            for i in 0..delta_count {
                let start = offsets[i] as usize;
                let end = offsets[i + 1] as usize;
                if start > end || end > total_pools {
                    return Err(err_reason(
                        "compact joint delta extra resource offsets out of bounds",
                    ));
                }
                if value_only.is_some_and(|s| s[i] != 0) || start == end {
                    out.push(Vec::new());
                    continue;
                }
                let primary = primary_pools[i];
                let mut list = Vec::with_capacity(end - start);
                for &r in &pools[start..end] {
                    if (r as usize) >= pools_len {
                        return Err(err_reason(
                            "compact joint delta extra resource pool out of bounds",
                        ));
                    }
                    if r != primary {
                        list.push(r);
                    }
                }
                list.sort_unstable();
                list.dedup();
                if !list.is_empty() {
                    has_any = true;
                }
                out.push(list);
            }
            Ok((Some(out), has_any))
        }
        _ => Err(err_reason(
            "malformed compact joint delta extra resource input",
        )),
    }
}

#[cfg(feature = "napi")]
pub(super) fn enumerate_joint_compact_inner<F>(
    input: CompactJointInput,
    emit: F,
) -> Result<EnumerationStats>
where
    F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
{
    enumerate_joint_compact_slices(
        CompactJointSlices {
            from: input.from.as_ref(),
            to: input.to.as_ref(),
            pool: input.pool.as_ref(),
            has_value: input.has_value.as_ref(),
            val_float: input.val_float.as_ref(),
            quote_float: input.quote_float.as_ref(),
            bigint_words: input.bigint_words.as_ref(),
            bigint_offsets: input.bigint_offsets.as_ref(),
            token_names: input.token_names,
            pools_len: input.pools_len,
            signal_buys: input.signal_buys.as_ref(),
            signal_sells: input.signal_sells.as_ref(),
            funding_tokens: input.funding_tokens.as_ref(),
            funding_empty: input.funding_empty,
            min_spread_bps: input.min_spread_bps,
            max_hops: input.max_hops,
            allow_repeated_pools: input.allow_repeated_pools,
            allow_repeated_tokens: input.allow_repeated_tokens,
            prefix_pruning_enabled: input.prefix_pruning_enabled,
            max_prefix_drawdown_bps: input.max_prefix_drawdown_bps,
            hop_tokens_per_step: input.hop_tokens_per_step,
            deadline_at_ms: input.deadline_at_ms,
            threads: input.threads,
            memory_limit_bytes: input.memory_limit_bytes,
            extra_resource_offsets: input.extra_resource_offsets.as_ref().map(|a| a.as_ref()),
            extra_resource_pools: input.extra_resource_pools.as_ref().map(|a| a.as_ref()),
            is_protocol: input.is_protocol.as_ref().map(|a| a.as_ref()),
        },
        emit,
    )
}

fn enumerate_joint_compact_slices<F>(
    input: CompactJointSlices<'_>,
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

    let from_slice = input.from;
    let to_slice = input.to;
    let pool_slice = input.pool;
    let has_value_slice = input.has_value;
    let val_float_slice = input.val_float;
    let quote_float_slice = input.quote_float;
    let bigint_words = input.bigint_words;
    let bigint_offsets = input.bigint_offsets;
    let signal_buys = input.signal_buys;
    let signal_sells = input.signal_sells;
    let funding_tokens = input.funding_tokens;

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
        return Err(err_reason("malformed compact joint enumeration input"));
    }
    let (extra_resources, extra_non_empty) = parse_extra_resources(
        quote_count,
        pool_slice,
        input.extra_resource_offsets,
        input.extra_resource_pools,
        pools_len,
    )?;

    let words_len = bigint_words.len();
    let mut edges = Vec::with_capacity(quote_count);
    for i in 0..quote_count {
        if (i & 1023) == 0 && deadline_expired(input.deadline_at_ms) {
            stats.deadline_hit = true;
            stats.phase = "interrupted".into();
            return Ok(stats);
        }
        let from = from_slice[i];
        let to = to_slice[i];
        let pool = pool_slice[i];
        if (from as usize) >= tokens_len
            || (to as usize) >= tokens_len
            || (pool as usize) >= pools_len
        {
            return Err(err_reason("compact joint edge index out of bounds"));
        }
        let base = i * 4;
        let o0 = bigint_offsets[base];
        let o1 = bigint_offsets[base + 1];
        let o2 = bigint_offsets[base + 2];
        let o3 = bigint_offsets[base + 3];
        let o4 = bigint_offsets[base + 4];
        if o0 > o1 || o1 > o2 || o2 > o3 || o3 > o4 || (o4 as usize) > words_len {
            return Err(err_reason("compact joint bigint offsets out of bounds"));
        }
        let has_value = has_value_slice[i] != 0;
        let vf = if has_value { val_float_slice[i] } else { 1.0 };
        let qf = quote_float_slice[i];
        let is_protocol = input.is_protocol.is_some_and(|s| s.get(i).copied().unwrap_or(0) != 0);
        edges.push(JointEdge {
            from,
            to,
            pool,
            has_value,
            is_protocol,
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

    if deadline_expired(input.deadline_at_ms) {
        stats.deadline_hit = true;
        stats.phase = "interrupted".into();
        return Ok(stats);
    }
    let outgoing = CsrAdj::build_from_flags(&edges, &forward_selected, tokens_len, false);
    let incoming = CsrAdj::build_from_flags(&edges, &reverse_selected, tokens_len, true);

    let mut anchors: Vec<Vec<JointSeed>> = Vec::new();
    let mut anchor_index: FxHashMap<u32, usize> = FxHashMap::default();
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
            return Err(err_reason("compact joint signal index out of bounds"));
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
        edges: &edges,
        extra_resources: &extra_resources,
        has_extra_resources: extra_non_empty > 0,
        bigint_words,
        outgoing: &outgoing,
        incoming: &incoming,
        overlay: None,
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
        allow_protocol_repeats: false,
        token_in_protocol_count: None,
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
        None,
        emit,
    )?;
    Ok(stats)
}

#[cfg(feature = "napi")]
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
            return Err(err_reason("duplicate directed quote id"));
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
        let from = intern_token(&mut tokens, &mut token_names, quote.token_in) as u32;
        let to = intern_token(&mut tokens, &mut token_names, quote.token_out) as u32;
        let pool = intern_fx(&mut pools, quote.instance) as u32;
        edges.push(JointEdge {
            from,
            to,
            pool,
            has_value,
            is_protocol: false,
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

    if deadline_expired(input.deadline_at_ms) {
        stats.deadline_hit = true;
        stats.phase = "interrupted".into();
        return Ok(stats);
    }
    let outgoing = CsrAdj::build_from_flags(&edges, &forward_selected, token_names.len(), false);
    let incoming = CsrAdj::build_from_flags(&edges, &reverse_selected, token_names.len(), true);

    let threshold = BigUint::from((10_000.0 + input.min_spread_bps) as u64);
    let mut anchors: Vec<Vec<JointSeed>> = Vec::new();
    let mut anchor_index: FxHashMap<u32, usize> = FxHashMap::default();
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
        if token_names[buy.to as usize] != signal.token
            || token_names[sell.from as usize] != signal.token
            || (!input.allow_repeated_pools && buy.pool == sell.pool)
        {
            return Err(err_reason("invalid directed price signal"));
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
        edges: &edges,
        extra_resources: &[],
        has_extra_resources: false,
        bigint_words: &bigint_words,
        outgoing: &outgoing,
        incoming: &incoming,
        overlay: None,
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
        allow_protocol_repeats: false,
        token_in_protocol_count: None,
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
        None,
        emit,
    )?;
    Ok(stats)
}

const SLOT_ORDER_STEP: u64 = 1u64 << 28;

#[inline]
fn empty_joint_edge() -> JointEdge {
    JointEdge {
        from: 0,
        to: 0,
        pool: 0,
        has_value: false,
        is_protocol: false,
        rate_n: WordRange { start: 0, end: 0 },
        rate_d: WordRange { start: 0, end: 0 },
        val_n: WordRange { start: 0, end: 0 },
        val_d: WordRange { start: 0, end: 0 },
        val_float: 1.0,
        val_exact_only: false,
        quote_float: 1.0,
        quote_exact_only: false,
    }
}

#[inline]
fn edge_word_len(edge: &JointEdge) -> usize {
    (edge.rate_n.end - edge.rate_n.start) as usize
        + (edge.rate_d.end - edge.rate_d.start) as usize
        + (edge.val_n.end - edge.val_n.start) as usize
        + (edge.val_d.end - edge.val_d.start) as usize
}

#[inline]
fn val_word_len(edge: &JointEdge) -> usize {
    (edge.val_n.end - edge.val_n.start) as usize + (edge.val_d.end - edge.val_d.start) as usize
}

fn sorted_remove_by_order(vec: &mut Vec<u32>, value: u32, orders: &[u64]) {
    let key = (orders[value as usize], value);
    if let Ok(pos) = vec.binary_search_by_key(&key, |&id| (orders[id as usize], id)) {
        vec.remove(pos);
    } else if let Some(pos) = vec.iter().position(|&id| id == value) {
        vec.remove(pos);
    }
}

fn sorted_insert_by_order(vec: &mut Vec<u32>, value: u32, orders: &[u64]) {
    let key = (orders[value as usize], value);
    if let Err(pos) = vec.binary_search_by_key(&key, |&id| (orders[id as usize], id)) {
        vec.insert(pos, value);
    }
}

/// Persistent incremental joint-DFS graph session across consecutive blocks.
/// Default per-token cached endpoint signal pair limit (matches TS `ENDPOINT_PAIRS_CACHE_LIMIT`).
pub(crate) const DEFAULT_ENDPOINT_PAIRS_LIMIT: usize = 64;
const ENDPOINT_BUCKET_DIRECT_LIMIT: usize = 32;
const ENDPOINT_BUCKET_GENERAL_LIMIT: usize = 48;
const ENDPOINT_BUCKET_PER_NEIGHBOR_LIMIT: usize = 3;

#[derive(Clone, Debug)]
pub(crate) struct WarmedTokenEndpointPairs {
    pub(crate) token: u32,
    pub(crate) buy_slots: Vec<u32>,
    pub(crate) sell_slots: Vec<u32>,
    pub(crate) spreads: Vec<f64>,
}

#[derive(Clone, Debug)]
pub(crate) struct EndpointPrewarmResult {
    pub(crate) base_revision: u64,
    pub(crate) warmed_tokens: u32,
    pub(crate) liquidity_hubs: Vec<u32>,
    pub(crate) pairs_by_token: Vec<WarmedTokenEndpointPairs>,
    pub(crate) elapsed_ms: f64,
}

#[derive(Clone, Debug)]
struct CachedEndpointPrewarm {
    base_revision: u64,
    max_tokens: usize,
    funding_key: Vec<u32>,
    max_pairs_per_token: usize,
    result: EndpointPrewarmResult,
}

/// Keeps edges, bigint arena, per-token adjacency, top-K hop selection, CSR arrays,
/// and worker search buffers resident in Rust so steady-state blocks only recompute
/// touched tokens instead of repacking and resorting the entire graph.
pub(crate) type JointDfsSessionHandle = std::sync::RwLock<JointSessionState>;

pub(crate) struct JointSessionState {
    valid: bool,
    base_revision: u64,
    frozen_closure: RwLock<Option<Arc<crate::closure::FrozenClosureTable>>>,
    overlay_proj_cache: RwLock<OverlayProjectionCache>,
    endpoint_signals_cache: RwLock<Option<CachedEndpointPrewarm>>,
    edges: Vec<JointEdge>,
    extra_resources: Vec<Vec<u32>>,
    extra_non_empty_slots: usize,
    slot_active: Vec<bool>,
    slot_order: Vec<u64>,
    bigint_words: Vec<u32>,
    live_words: usize,
    token_names: Vec<String>,
    pools_len: usize,
    hop_tokens_per_step: usize,
    all_out: Vec<Vec<u32>>,
    all_in: Vec<Vec<u32>>,
    token_in_protocol_count: Vec<u32>,
    sel_out: Vec<Vec<u32>>,
    sel_in: Vec<Vec<u32>>,
    forward_selected: Vec<bool>,
    reverse_selected: Vec<bool>,
    fwd_count: usize,
    rev_count: usize,
    outgoing_csr: CsrAdj,
    incoming_csr: CsrAdj,
    stamp: Vec<u32>,
    stamp_gen: u32,
    slot: Vec<usize>,
    groups: Vec<HopNeighbor>,
    worker_states: Vec<WorkerSearchState>,
}

impl JointSessionState {
    pub(crate) fn new() -> Self {
        Self {
            valid: false,
            base_revision: 0,
            frozen_closure: RwLock::new(None),
            overlay_proj_cache: RwLock::new(OverlayProjectionCache::default()),
            endpoint_signals_cache: RwLock::new(None),
            edges: Vec::new(),
            extra_resources: Vec::new(),
            extra_non_empty_slots: 0,
            slot_active: Vec::new(),
            slot_order: Vec::new(),
            bigint_words: Vec::new(),
            live_words: 0,
            token_names: Vec::new(),
            pools_len: 0,
            hop_tokens_per_step: 0,
            all_out: Vec::new(),
            all_in: Vec::new(),
            token_in_protocol_count: Vec::new(),
            sel_out: Vec::new(),
            sel_in: Vec::new(),
            forward_selected: Vec::new(),
            reverse_selected: Vec::new(),
            fwd_count: 0,
            rev_count: 0,
            outgoing_csr: CsrAdj::default(),
            incoming_csr: CsrAdj::default(),
            stamp: Vec::new(),
            stamp_gen: 0,
            slot: Vec::new(),
            groups: Vec::new(),
            worker_states: Vec::new(),
        }
    }

    fn next_stamp(&mut self) -> u32 {
        self.stamp_gen = self.stamp_gen.wrapping_add(1);
        if self.stamp_gen == 0 {
            self.stamp.fill(0);
            self.stamp_gen = 1;
        }
        self.stamp_gen
    }

    fn recompute_token_dir(&mut self, root: usize, rev: bool) {
        let limit = self.hop_tokens_per_step;
        let cur_stamp = self.next_stamp();
        let (all_ids, prev_sel, selected, selected_count) = if rev {
            (
                &self.all_in[root],
                &mut self.sel_in[root],
                &mut self.reverse_selected,
                &mut self.rev_count,
            )
        } else {
            (
                &self.all_out[root],
                &mut self.sel_out[root],
                &mut self.forward_selected,
                &mut self.fwd_count,
            )
        };

        for &old_id in prev_sel.iter() {
            let idx = old_id as usize;
            if selected[idx] {
                selected[idx] = false;
                *selected_count -= 1;
            }
        }
        prev_sel.clear();

        if all_ids.is_empty() {
            return;
        }
        if limit == 0 || all_ids.len() <= limit {
            for &id in all_ids.iter() {
                let idx = id as usize;
                if self.edges[idx].has_value {
                    selected[idx] = true;
                    *selected_count += 1;
                    prev_sel.push(id);
                }
            }
            return;
        }

        let bigint_words = &self.bigint_words;
        let token_names = &self.token_names;
        self.groups.clear();
        for &id in all_ids.iter() {
            let idx = id as usize;
            let e = &self.edges[idx];
            if !e.has_value {
                continue;
            }
            let vf = e.val_float;
            let neighbor = if rev { e.from } else { e.to } as usize;
            if self.stamp[neighbor] != cur_stamp {
                self.stamp[neighbor] = cur_stamp;
                self.slot[neighbor] = self.groups.len();
                self.groups.push(HopNeighbor {
                    neighbor,
                    val_n: e.val_n,
                    val_d: e.val_d,
                    val_float: vf,
                    ids: vec![idx],
                });
            } else {
                let group = &mut self.groups[self.slot[neighbor]];
                group.ids.push(idx);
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

        if self.groups.is_empty() {
            return;
        }

        if self.groups.len() <= limit {
            for group in &self.groups {
                for &idx in &group.ids {
                    if !selected[idx] {
                        selected[idx] = true;
                        *selected_count += 1;
                    }
                }
            }
        } else {
            self.groups.sort_by(|left, right| {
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
            for group in self.groups.iter().take(limit) {
                for &idx in &group.ids {
                    if !selected[idx] {
                        selected[idx] = true;
                        *selected_count += 1;
                    }
                }
            }
        }

        // Preserve exact ascending edge-ID order inside prev_sel.
        for &id in all_ids.iter() {
            if selected[id as usize] {
                prev_sel.push(id);
            }
        }
    }

    fn compact_arena_if_needed(&mut self, incoming_words: usize) {
        let projected = self.bigint_words.len().saturating_add(incoming_words);
        let needs_compact = projected > self.live_words.saturating_mul(2).saturating_add(262_144)
            || projected >= (u32::MAX as usize / 2);
        if !needs_compact {
            return;
        }
        let mut compacted = Vec::with_capacity(self.live_words + incoming_words + 1024);
        let copy_range = |src: &[u32], dst: &mut Vec<u32>, r: WordRange| -> WordRange {
            let start = dst.len() as u32;
            dst.extend_from_slice(&src[r.start as usize..r.end as usize]);
            let end = dst.len() as u32;
            WordRange { start, end }
        };
        for (idx, edge) in self.edges.iter_mut().enumerate() {
            if !self.slot_active[idx] {
                edge.rate_n = WordRange { start: 0, end: 0 };
                edge.rate_d = WordRange { start: 0, end: 0 };
                edge.val_n = WordRange { start: 0, end: 0 };
                edge.val_d = WordRange { start: 0, end: 0 };
                continue;
            }
            edge.rate_n = copy_range(&self.bigint_words, &mut compacted, edge.rate_n);
            edge.rate_d = copy_range(&self.bigint_words, &mut compacted, edge.rate_d);
            edge.val_n = copy_range(&self.bigint_words, &mut compacted, edge.val_n);
            edge.val_d = copy_range(&self.bigint_words, &mut compacted, edge.val_d);
        }
        self.live_words = compacted.len();
        self.bigint_words = compacted;
    }

    #[allow(clippy::too_many_arguments)]
    fn run_search<F>(
        &mut self,
        signal_buys: &[u32],
        signal_sells: &[u32],
        funding_tokens: &[u32],
        funding_empty: bool,
        min_spread_bps: f64,
        max_hops: f64,
        allow_repeated_pools: bool,
        allow_repeated_tokens: bool,
        prefix_pruning_enabled: bool,
        max_prefix_drawdown_bps: f64,
        hop_tokens_raw: f64,
        deadline_at_ms: f64,
        threads: u32,
        memory_limit_bytes: f64,
        emit: F,
    ) -> Result<EnumerationStats>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        let mut stats = EnumerationStats::new_joint_fields(
            prefix_pruning_enabled,
            max_prefix_drawdown_bps,
            allow_repeated_tokens,
            hop_tokens_raw,
        );
        stats.hop_token_forward_quotes = Some(self.fwd_count as f64);
        stats.hop_token_reverse_quotes = Some(self.rev_count as f64);

        let quote_count = self.edges.len();
        let tokens_len = self.token_names.len();
        let mut anchors: Vec<Vec<JointSeed>> = Vec::new();
        let mut anchor_index: FxHashMap<u32, usize> = FxHashMap::default();
        let mut seed_keys: FxHashSet<(usize, usize)> =
            FxHashSet::with_capacity_and_hasher(signal_buys.len() + 16, Default::default());
        let mut selected_pairs = 0usize;
        for i in 0..signal_buys.len() {
            if (i & 1023) == 0 && deadline_expired(deadline_at_ms) {
                stats.deadline_hit = true;
                stats.phase = "interrupted".into();
                return Ok(stats);
            }
            let b = signal_buys[i] as usize;
            let s = signal_sells[i] as usize;
            if b >= quote_count || s >= quote_count || !self.slot_active[b] || !self.slot_active[s]
            {
                return Err(err_reason("compact joint signal index out of bounds"));
            }
            let (buy, sell) = (&self.edges[b], &self.edges[s]);
            if !allow_repeated_tokens && (sell.from == sell.to || buy.from == buy.to) {
                continue;
            }
            if !self.forward_selected[s] || !self.reverse_selected[b] {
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
        if funding_empty || anchors.is_empty() {
            stats.phase = "complete".into();
            return Ok(stats);
        }

        stats.phase = "joint".into();
        let threshold = BigUint::from((10_000.0 + min_spread_bps) as u64);
        let prefix_floor_u64 = (10_000.0 - max_prefix_drawdown_bps) as u64;
        let prefix_floor_float = prefix_floor_u64 as f64;
        let graph = JointGraph {
            edges: &self.edges,
            extra_resources: &self.extra_resources,
            has_extra_resources: self.extra_non_empty_slots > 0,
            bigint_words: &self.bigint_words,
            outgoing: &self.outgoing_csr,
            incoming: &self.incoming_csr,
            overlay: None,
            anchors,
            can_start,
            max_hops: max_hops as usize,
            threshold,
            spread_reject_bound: (10_000.0 + min_spread_bps) * 0.999999,
            prefix_floor: BigUint::from(prefix_floor_u64),
            prefix_accept_bound: prefix_floor_float * 1.000001,
            prefix_reject_bound: prefix_floor_float * 0.999999,
            allow_repeated_pools,
            allow_repeated_tokens,
            allow_protocol_repeats: false,
            token_in_protocol_count: Some(&self.token_in_protocol_count),
            prefix_pruning_enabled,
            pools_len: self.pools_len,
            tokens_len,
            deadline_at_ms,
        };

        execute_joint_graph(
            &graph,
            threads,
            memory_limit_bytes,
            &mut stats,
            Some(&mut self.worker_states),
            emit,
        )?;
        Ok(stats)
    }

    #[cfg(feature = "napi")]
    pub(super) fn reset_slots(&mut self, input: CompactJointInput) -> Result<()> {
        self.reset_slots_slices(CompactJointSlices {
            from: input.from.as_ref(),
            to: input.to.as_ref(),
            pool: input.pool.as_ref(),
            has_value: input.has_value.as_ref(),
            val_float: input.val_float.as_ref(),
            quote_float: input.quote_float.as_ref(),
            bigint_words: input.bigint_words.as_ref(),
            bigint_offsets: input.bigint_offsets.as_ref(),
            token_names: input.token_names,
            pools_len: input.pools_len,
            signal_buys: input.signal_buys.as_ref(),
            signal_sells: input.signal_sells.as_ref(),
            funding_tokens: input.funding_tokens.as_ref(),
            funding_empty: input.funding_empty,
            min_spread_bps: input.min_spread_bps,
            max_hops: input.max_hops,
            allow_repeated_pools: input.allow_repeated_pools,
            allow_repeated_tokens: input.allow_repeated_tokens,
            prefix_pruning_enabled: input.prefix_pruning_enabled,
            max_prefix_drawdown_bps: input.max_prefix_drawdown_bps,
            hop_tokens_per_step: input.hop_tokens_per_step,
            deadline_at_ms: input.deadline_at_ms,
            threads: input.threads,
            memory_limit_bytes: input.memory_limit_bytes,
            extra_resource_offsets: input.extra_resource_offsets.as_ref().map(|a| a.as_ref()),
            extra_resource_pools: input.extra_resource_pools.as_ref().map(|a| a.as_ref()),
            is_protocol: input.is_protocol.as_ref().map(|a| a.as_ref()),
        })
    }

    #[cfg(feature = "napi")]
    pub(super) fn reset_and_enumerate<F>(
        &mut self,
        input: CompactJointInput,
        emit: F,
    ) -> Result<EnumerationStats>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        self.reset_and_enumerate_slices(
            CompactJointSlices {
                from: input.from.as_ref(),
                to: input.to.as_ref(),
                pool: input.pool.as_ref(),
                has_value: input.has_value.as_ref(),
                val_float: input.val_float.as_ref(),
                quote_float: input.quote_float.as_ref(),
                bigint_words: input.bigint_words.as_ref(),
                bigint_offsets: input.bigint_offsets.as_ref(),
                token_names: input.token_names,
                pools_len: input.pools_len,
                signal_buys: input.signal_buys.as_ref(),
                signal_sells: input.signal_sells.as_ref(),
                funding_tokens: input.funding_tokens.as_ref(),
                funding_empty: input.funding_empty,
                min_spread_bps: input.min_spread_bps,
                max_hops: input.max_hops,
                allow_repeated_pools: input.allow_repeated_pools,
                allow_repeated_tokens: input.allow_repeated_tokens,
                prefix_pruning_enabled: input.prefix_pruning_enabled,
                max_prefix_drawdown_bps: input.max_prefix_drawdown_bps,
                hop_tokens_per_step: input.hop_tokens_per_step,
                deadline_at_ms: input.deadline_at_ms,
                threads: input.threads,
                memory_limit_bytes: input.memory_limit_bytes,
                extra_resource_offsets: input.extra_resource_offsets.as_ref().map(|a| a.as_ref()),
                extra_resource_pools: input.extra_resource_pools.as_ref().map(|a| a.as_ref()),
                is_protocol: input.is_protocol.as_ref().map(|a| a.as_ref()),
            },
            emit,
        )
    }

    pub(crate) fn reset_slots_slices(&mut self, input: CompactJointSlices<'_>) -> Result<()> {
        validate_joint_options(
            input.hop_tokens_per_step,
            input.min_spread_bps,
            input.max_hops,
            input.max_prefix_drawdown_bps,
            input.threads,
            input.memory_limit_bytes,
        )?;
        let hop_tokens_per_step = input.hop_tokens_per_step as usize;

        let from_slice = input.from;
        let to_slice = input.to;
        let pool_slice = input.pool;
        let has_value_slice = input.has_value;
        let val_float_slice = input.val_float;
        let quote_float_slice = input.quote_float;
        let bigint_words = input.bigint_words;
        let bigint_offsets = input.bigint_offsets;
        let signal_buys = input.signal_buys;
        let signal_sells = input.signal_sells;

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
            return Err(err_reason("malformed compact joint enumeration input"));
        }
        let (new_extra_resources, new_extra_non_empty) = parse_extra_resources(
            quote_count,
            pool_slice,
            input.extra_resource_offsets,
            input.extra_resource_pools,
            pools_len,
        )?;

        let words_len = bigint_words.len();
        let mut new_edges = Vec::with_capacity(quote_count);
        let mut live_words = 0usize;
        for i in 0..quote_count {
            let from = from_slice[i];
            let to = to_slice[i];
            let pool = pool_slice[i];
            if (from as usize) >= tokens_len
                || (to as usize) >= tokens_len
                || (pool as usize) >= pools_len
            {
                return Err(err_reason("compact joint edge index out of bounds"));
            }
            let base = i * 4;
            let o0 = bigint_offsets[base];
            let o1 = bigint_offsets[base + 1];
            let o2 = bigint_offsets[base + 2];
            let o3 = bigint_offsets[base + 3];
            let o4 = bigint_offsets[base + 4];
            if o0 > o1 || o1 > o2 || o2 > o3 || o3 > o4 || (o4 as usize) > words_len {
                return Err(err_reason("compact joint bigint offsets out of bounds"));
            }
            let has_value = has_value_slice[i] != 0;
            let vf = if has_value { val_float_slice[i] } else { 1.0 };
            let qf = quote_float_slice[i];
            let is_protocol = input.is_protocol.is_some_and(|s| s.get(i).copied().unwrap_or(0) != 0);
            let edge = JointEdge {
                from,
                to,
                pool,
                has_value,
                is_protocol,
                rate_n: WordRange { start: o0, end: o1 },
                rate_d: WordRange { start: o1, end: o2 },
                val_n: WordRange { start: o2, end: o3 },
                val_d: WordRange { start: o3, end: o4 },
                val_float: vf,
                val_exact_only: has_value && (!vf.is_finite() || vf <= 0.0),
                quote_float: qf,
                quote_exact_only: !qf.is_finite() || qf <= 0.0,
            };
            live_words += edge_word_len(&edge);
            new_edges.push(edge);
        }

        // Validation complete — commit session state atomically.
        self.valid = false;
        self.edges = new_edges;
        self.extra_resources = new_extra_resources;
        self.extra_non_empty_slots = new_extra_non_empty;
        self.slot_active.clear();
        self.slot_active.resize(quote_count, true);
        self.slot_order.clear();
        self.slot_order.reserve(quote_count);
        for i in 0..quote_count {
            self.slot_order.push(((i as u64) + 1) * SLOT_ORDER_STEP);
        }
        self.bigint_words.clear();
        self.bigint_words.extend_from_slice(bigint_words);
        self.live_words = live_words;
        self.token_names = input.token_names;
        self.pools_len = pools_len;
        self.hop_tokens_per_step = hop_tokens_per_step;

        self.all_out.clear();
        self.all_out.resize_with(tokens_len, Vec::new);
        self.all_in.clear();
        self.all_in.resize_with(tokens_len, Vec::new);
        self.token_in_protocol_count.clear();
        self.token_in_protocol_count.resize(tokens_len, 0);
        for (id, e) in self.edges.iter().enumerate() {
            self.all_out[e.from as usize].push(id as u32);
            self.all_in[e.to as usize].push(id as u32);
            if e.is_protocol {
                self.token_in_protocol_count[e.to as usize] += 1;
            }
        }

        let (forward_selected, reverse_selected, fwd_count, rev_count) = select_top_hop_tokens(
            &self.edges,
            &self.bigint_words,
            &self.token_names,
            hop_tokens_per_step,
        );
        self.forward_selected = forward_selected;
        self.reverse_selected = reverse_selected;
        self.fwd_count = fwd_count;
        self.rev_count = rev_count;

        self.sel_out.clear();
        self.sel_out.resize_with(tokens_len, Vec::new);
        self.sel_in.clear();
        self.sel_in.resize_with(tokens_len, Vec::new);
        for (id, e) in self.edges.iter().enumerate() {
            if self.forward_selected[id] {
                self.sel_out[e.from as usize].push(id as u32);
            }
            if self.reverse_selected[id] {
                self.sel_in[e.to as usize].push(id as u32);
            }
        }

        self.stamp.clear();
        self.stamp.resize(tokens_len, 0);
        self.stamp_gen = 0;
        self.slot.clear();
        self.slot.resize(tokens_len, 0);

        self.outgoing_csr
            .rebuild_from_selected(&self.edges, &self.sel_out, false);
        self.incoming_csr
            .rebuild_from_selected(&self.edges, &self.sel_in, true);
        self.base_revision = self.base_revision.wrapping_add(1);
        if let Ok(mut guard) = self.frozen_closure.write() {
            *guard = None;
        }
        if let Ok(mut guard) = self.overlay_proj_cache.write() {
            guard.clear_for_revision(self.base_revision);
        }
        self.valid = true;
        Ok(())
    }

    pub(crate) fn reset_and_enumerate_slices<F>(
        &mut self,
        input: CompactJointSlices<'_>,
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
        let signal_buys = input.signal_buys;
        let signal_sells = input.signal_sells;
        let funding_tokens = input.funding_tokens;
        let funding_empty = input.funding_empty;
        let min_spread_bps = input.min_spread_bps;
        let max_hops = input.max_hops;
        let allow_repeated_pools = input.allow_repeated_pools;
        let prefix_pruning_enabled = input.prefix_pruning_enabled;
        let max_prefix_drawdown_bps = input.max_prefix_drawdown_bps;
        let hop_tokens_per_step = input.hop_tokens_per_step;
        let deadline_at_ms = input.deadline_at_ms;
        let threads = input.threads;
        let memory_limit_bytes = input.memory_limit_bytes;

        if deadline_expired(deadline_at_ms) {
            let mut stats = EnumerationStats::new_joint_fields(
                prefix_pruning_enabled,
                max_prefix_drawdown_bps,
                allow_repeated_tokens,
                hop_tokens_per_step,
            );
            stats.deadline_hit = true;
            stats.phase = "interrupted".into();
            return Ok(stats);
        }

        self.reset_slots_slices(input)?;

        self.run_search(
            signal_buys,
            signal_sells,
            funding_tokens,
            funding_empty,
            min_spread_bps,
            max_hops,
            allow_repeated_pools,
            allow_repeated_tokens,
            prefix_pruning_enabled,
            max_prefix_drawdown_bps,
            hop_tokens_per_step,
            deadline_at_ms,
            threads,
            memory_limit_bytes,
            emit,
        )
    }

    #[cfg(feature = "napi")]
    pub(super) fn update_slots(&mut self, delta: CompactJointDeltaInput) -> Result<bool> {
        self.update_slots_slices(CompactJointDeltaSlices {
            indices: delta.indices.as_ref(),
            from: delta.from.as_ref(),
            to: delta.to.as_ref(),
            pool: delta.pool.as_ref(),
            has_value: delta.has_value.as_ref(),
            val_float: delta.val_float.as_ref(),
            quote_float: delta.quote_float.as_ref(),
            bigint_words: delta.bigint_words.as_ref(),
            bigint_offsets: delta.bigint_offsets.as_ref(),
            new_token_names: delta.new_token_names,
            pools_len: delta.pools_len,
            signal_buys: delta.signal_buys.as_ref(),
            signal_sells: delta.signal_sells.as_ref(),
            funding_tokens: delta.funding_tokens.as_ref(),
            funding_empty: delta.funding_empty,
            min_spread_bps: delta.min_spread_bps,
            max_hops: delta.max_hops,
            allow_repeated_pools: delta.allow_repeated_pools,
            allow_repeated_tokens: delta.allow_repeated_tokens,
            prefix_pruning_enabled: delta.prefix_pruning_enabled,
            max_prefix_drawdown_bps: delta.max_prefix_drawdown_bps,
            hop_tokens_per_step: delta.hop_tokens_per_step,
            deadline_at_ms: delta.deadline_at_ms,
            threads: delta.threads,
            memory_limit_bytes: delta.memory_limit_bytes,
            removed_indices: delta.removed_indices.as_ref().map(|a| a.as_ref()),
            value_only: delta.value_only.as_ref().map(|a| a.as_ref()),
            slot_orders: delta.slot_orders.as_ref().map(|a| a.as_ref()),
            slots_len: delta.slots_len,
            extra_resource_offsets: delta.extra_resource_offsets.as_ref().map(|a| a.as_ref()),
            extra_resource_pools: delta.extra_resource_pools.as_ref().map(|a| a.as_ref()),
            is_protocol: delta.is_protocol.as_ref().map(|a| a.as_ref()),
        })
    }

    #[cfg(feature = "napi")]
    pub(super) fn update_and_enumerate<F>(
        &mut self,
        delta: CompactJointDeltaInput,
        emit: F,
    ) -> Result<EnumerationStats>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        self.update_and_enumerate_slices(
            CompactJointDeltaSlices {
                indices: delta.indices.as_ref(),
                from: delta.from.as_ref(),
                to: delta.to.as_ref(),
                pool: delta.pool.as_ref(),
                has_value: delta.has_value.as_ref(),
                val_float: delta.val_float.as_ref(),
                quote_float: delta.quote_float.as_ref(),
                bigint_words: delta.bigint_words.as_ref(),
                bigint_offsets: delta.bigint_offsets.as_ref(),
                new_token_names: delta.new_token_names,
                pools_len: delta.pools_len,
                signal_buys: delta.signal_buys.as_ref(),
                signal_sells: delta.signal_sells.as_ref(),
                funding_tokens: delta.funding_tokens.as_ref(),
                funding_empty: delta.funding_empty,
                min_spread_bps: delta.min_spread_bps,
                max_hops: delta.max_hops,
                allow_repeated_pools: delta.allow_repeated_pools,
                allow_repeated_tokens: delta.allow_repeated_tokens,
                prefix_pruning_enabled: delta.prefix_pruning_enabled,
                max_prefix_drawdown_bps: delta.max_prefix_drawdown_bps,
                hop_tokens_per_step: delta.hop_tokens_per_step,
                deadline_at_ms: delta.deadline_at_ms,
                threads: delta.threads,
                memory_limit_bytes: delta.memory_limit_bytes,
                removed_indices: delta.removed_indices.as_ref().map(|a| a.as_ref()),
                value_only: delta.value_only.as_ref().map(|a| a.as_ref()),
                slot_orders: delta.slot_orders.as_ref().map(|a| a.as_ref()),
                slots_len: delta.slots_len,
                extra_resource_offsets: delta.extra_resource_offsets.as_ref().map(|a| a.as_ref()),
                extra_resource_pools: delta.extra_resource_pools.as_ref().map(|a| a.as_ref()),
                is_protocol: delta.is_protocol.as_ref().map(|a| a.as_ref()),
            },
            emit,
        )
    }

    fn update_slots_slices(&mut self, delta: CompactJointDeltaSlices<'_>) -> Result<bool> {
        if !self.valid {
            return Err(err_reason(
                "joint graph session must be initialized with reset before update",
            ));
        }
        validate_joint_options(
            delta.hop_tokens_per_step,
            delta.min_spread_bps,
            delta.max_hops,
            delta.max_prefix_drawdown_bps,
            delta.threads,
            delta.memory_limit_bytes,
        )?;
        let hop_tokens_per_step = delta.hop_tokens_per_step as usize;

        let indices = delta.indices;
        let from_slice = delta.from;
        let to_slice = delta.to;
        let pool_slice = delta.pool;
        let has_value_slice = delta.has_value;
        let val_float_slice = delta.val_float;
        let quote_float_slice = delta.quote_float;
        let bigint_words = delta.bigint_words;
        let bigint_offsets = delta.bigint_offsets;
        let signal_buys = delta.signal_buys;
        let signal_sells = delta.signal_sells;
        let removed_indices = delta.removed_indices.unwrap_or(&[]);
        let value_only_slice = delta.value_only;
        let slot_orders_slice = delta.slot_orders;

        let delta_count = indices.len();
        let old_slots_len = self.edges.len();
        let new_slots_len = (delta.slots_len.unwrap_or(old_slots_len as u32) as usize).max(old_slots_len);
        let new_tokens_len = self.token_names.len() + delta.new_token_names.len();
        let new_pools_len = (delta.pools_len as usize).max(self.pools_len);
        if from_slice.len() != delta_count
            || to_slice.len() != delta_count
            || pool_slice.len() != delta_count
            || has_value_slice.len() != delta_count
            || val_float_slice.len() != delta_count
            || quote_float_slice.len() != delta_count
            || bigint_offsets.len() != delta_count * 4 + 1
            || signal_buys.len() != signal_sells.len()
            || value_only_slice.is_some_and(|s| s.len() != delta_count)
            || slot_orders_slice.is_some_and(|s| s.len() != delta_count)
        {
            return Err(err_reason("malformed compact joint delta input"));
        }

        let mut removed_set: FxHashSet<usize> = FxHashSet::default();
        for &r in removed_indices {
            let idx = r as usize;
            if idx >= old_slots_len {
                return Err(err_reason("compact joint delta removed index out of bounds"));
            }
            removed_set.insert(idx);
        }

        let words_len = bigint_words.len();
        for i in 0..delta_count {
            let idx = indices[i] as usize;
            let is_val_only = value_only_slice.is_some_and(|s| s[i] != 0);
            if idx >= new_slots_len {
                return Err(err_reason("compact joint delta index out of bounds"));
            }
            if is_val_only {
                if idx >= old_slots_len || !self.slot_active[idx] || removed_set.contains(&idx) {
                    return Err(err_reason("compact joint value-only delta targets inactive slot"));
                }
            } else {
                let from = from_slice[i] as usize;
                let to = to_slice[i] as usize;
                let pool = pool_slice[i] as usize;
                if from >= new_tokens_len || to >= new_tokens_len || pool >= new_pools_len {
                    return Err(err_reason("compact joint delta index out of bounds"));
                }
                if let Some(orders) = slot_orders_slice {
                    let ord = orders[i];
                    if !ord.is_finite() || ord < 1.0 || ord > MAX_SAFE_INTEGER || ord.fract() != 0.0 {
                        return Err(err_reason("compact joint delta invalid slot order"));
                    }
                } else if idx >= old_slots_len || !self.slot_active[idx] || removed_set.contains(&idx) {
                    return Err(err_reason("compact joint delta missing slot order for new slot"));
                }
            }
            let base = i * 4;
            let o0 = bigint_offsets[base];
            let o1 = bigint_offsets[base + 1];
            let o2 = bigint_offsets[base + 2];
            let o3 = bigint_offsets[base + 3];
            let o4 = bigint_offsets[base + 4];
            if o0 > o1 || o1 > o2 || o2 > o3 || o3 > o4 || (o4 as usize) > words_len {
                return Err(err_reason(
                    "compact joint delta bigint offsets out of bounds",
                ));
            }
        }
        let (mut parsed_delta_extra, delta_has_extra) = parse_delta_extra_resources(
            delta_count,
            pool_slice,
            value_only_slice,
            delta.extra_resource_offsets,
            delta.extra_resource_pools,
            new_pools_len,
        )?;

        // Validation complete — apply delta in place.
        self.valid = false;
        if !delta.new_token_names.is_empty() {
            self.token_names.extend(delta.new_token_names);
            self.all_out.resize_with(new_tokens_len, Vec::new);
            self.all_in.resize_with(new_tokens_len, Vec::new);
            self.token_in_protocol_count.resize(new_tokens_len, 0);
            self.sel_out.resize_with(new_tokens_len, Vec::new);
            self.sel_in.resize_with(new_tokens_len, Vec::new);
            self.stamp.resize(new_tokens_len, 0);
            self.slot.resize(new_tokens_len, 0);
        }
        if new_slots_len > old_slots_len {
            self.edges.resize(new_slots_len, empty_joint_edge());
            self.slot_active.resize(new_slots_len, false);
            self.slot_order.resize(new_slots_len, 0);
            self.forward_selected.resize(new_slots_len, false);
            self.reverse_selected.resize(new_slots_len, false);
        }
        if (!self.extra_resources.is_empty() || delta_has_extra)
            && self.extra_resources.len() < new_slots_len
        {
            self.extra_resources.resize_with(new_slots_len, Vec::new);
        }
        self.pools_len = new_pools_len;

        let mut dirty_out: FxHashSet<usize> = FxHashSet::default();
        let mut dirty_in: FxHashSet<usize> = FxHashSet::default();
        let mut proj_dirty_out: FxHashSet<usize> = FxHashSet::default();
        let mut proj_dirty_in: FxHashSet<usize> = FxHashSet::default();
        let mut base_graph_mutated = false;

        for &r in removed_indices {
            let idx = r as usize;
            if !self.slot_active[idx] {
                continue;
            }
            if idx < self.extra_resources.len() && !self.extra_resources[idx].is_empty() {
                self.extra_resources[idx].clear();
                self.extra_non_empty_slots -= 1;
            }
            let old = self.edges[idx];
            let was_fwd_sel = self.forward_selected[idx];
            let was_rev_sel = self.reverse_selected[idx];
            if old.has_value || was_fwd_sel || was_rev_sel {
                base_graph_mutated = true;
                dirty_out.insert(old.from as usize);
                dirty_in.insert(old.to as usize);
            }
            proj_dirty_out.insert(old.from as usize);
            proj_dirty_in.insert(old.to as usize);
            if old.is_protocol {
                self.token_in_protocol_count[old.to as usize] =
                    self.token_in_protocol_count[old.to as usize].saturating_sub(1);
            }
            self.live_words = self.live_words.saturating_sub(edge_word_len(&old));
            sorted_remove_by_order(&mut self.all_out[old.from as usize], r, &self.slot_order);
            sorted_remove_by_order(&mut self.all_in[old.to as usize], r, &self.slot_order);
            if was_fwd_sel {
                self.forward_selected[idx] = false;
                self.fwd_count -= 1;
                sorted_remove_by_order(&mut self.sel_out[old.from as usize], r, &self.slot_order);
            }
            if was_rev_sel {
                self.reverse_selected[idx] = false;
                self.rev_count -= 1;
                sorted_remove_by_order(&mut self.sel_in[old.to as usize], r, &self.slot_order);
            }
            self.slot_active[idx] = false;
            self.edges[idx] = empty_joint_edge();
        }

        if !bigint_words.is_empty() {
            self.compact_arena_if_needed(bigint_words.len());
        }
        let word_base = self.bigint_words.len() as u32;
        self.bigint_words.extend_from_slice(bigint_words);

        let hop_changed = self.hop_tokens_per_step != hop_tokens_per_step;
        self.hop_tokens_per_step = hop_tokens_per_step;

        for i in 0..delta_count {
            let idx = indices[i] as usize;
            let id_u32 = idx as u32;
            let base = i * 4;
            let o0 = word_base + bigint_offsets[base];
            let o1 = word_base + bigint_offsets[base + 1];
            let o2 = word_base + bigint_offsets[base + 2];
            let o3 = word_base + bigint_offsets[base + 3];
            let o4 = word_base + bigint_offsets[base + 4];
            let has_value = has_value_slice[i] != 0;
            let vf = if has_value { val_float_slice[i] } else { 1.0 };

            if value_only_slice.is_some_and(|s| s[i] != 0) {
                let edge = &mut self.edges[idx];
                let was_valued = edge.has_value;
                self.live_words = self.live_words.saturating_sub(val_word_len(edge));
                edge.has_value = has_value;
                edge.val_n = WordRange { start: o2, end: o3 };
                edge.val_d = WordRange { start: o3, end: o4 };
                edge.val_float = vf;
                edge.val_exact_only = has_value && (!vf.is_finite() || vf <= 0.0);
                self.live_words += val_word_len(edge);
                if has_value || was_valued {
                    base_graph_mutated = true;
                    dirty_out.insert(edge.from as usize);
                    dirty_in.insert(edge.to as usize);
                    proj_dirty_out.insert(edge.from as usize);
                    proj_dirty_in.insert(edge.to as usize);
                }
                continue;
            }

            let was_active = self.slot_active[idx];
            let old = self.edges[idx];
            let old_valued = was_active && old.has_value;
            if has_value || old_valued {
                base_graph_mutated = true;
            }
            if was_active {
                self.live_words = self.live_words.saturating_sub(edge_word_len(&old));
            }

            let from = from_slice[i];
            let to = to_slice[i];
            let pool = pool_slice[i];
            let qf = quote_float_slice[i];
            let is_protocol = match delta.is_protocol {
                Some(s) => s.get(i).copied().unwrap_or(0) != 0,
                None => if was_active { old.is_protocol } else { false },
            };
            if was_active && old.is_protocol {
                self.token_in_protocol_count[old.to as usize] =
                    self.token_in_protocol_count[old.to as usize].saturating_sub(1);
            }
            if is_protocol {
                self.token_in_protocol_count[to as usize] += 1;
            }

            let next = JointEdge {
                from,
                to,
                pool,
                has_value,
                is_protocol,
                rate_n: WordRange { start: o0, end: o1 },
                rate_d: WordRange { start: o1, end: o2 },
                val_n: WordRange { start: o2, end: o3 },
                val_d: WordRange { start: o3, end: o4 },
                val_float: vf,
                val_exact_only: has_value && (!vf.is_finite() || vf <= 0.0),
                quote_float: qf,
                quote_exact_only: !qf.is_finite() || qf <= 0.0,
            };
            self.live_words += edge_word_len(&next);
            self.edges[idx] = next;
            if let Some(ref mut extra_vec) = parsed_delta_extra {
                let next_extra = std::mem::take(&mut extra_vec[i]);
                if !self.extra_resources.is_empty() {
                    let was_non_empty = !self.extra_resources[idx].is_empty();
                    let now_non_empty = !next_extra.is_empty();
                    self.extra_resources[idx] = next_extra;
                    if !was_non_empty && now_non_empty {
                        self.extra_non_empty_slots += 1;
                    } else if was_non_empty && !now_non_empty {
                        self.extra_non_empty_slots -= 1;
                    }
                }
            } else if idx < self.extra_resources.len() && !self.extra_resources[idx].is_empty() {
                if !was_active {
                    self.extra_resources[idx].clear();
                    self.extra_non_empty_slots -= 1;
                } else if old.pool != pool {
                    self.extra_resources[idx].retain(|&r| r != pool);
                    if self.extra_resources[idx].is_empty() {
                        self.extra_non_empty_slots -= 1;
                    }
                }
            }

            if !was_active {
                self.slot_active[idx] = true;
                self.slot_order[idx] = slot_orders_slice.unwrap()[i] as u64;
                sorted_insert_by_order(&mut self.all_out[from as usize], id_u32, &self.slot_order);
                sorted_insert_by_order(&mut self.all_in[to as usize], id_u32, &self.slot_order);
            } else {
                proj_dirty_out.insert(old.from as usize);
                proj_dirty_in.insert(old.to as usize);
                if old.from != from {
                    sorted_remove_by_order(&mut self.all_out[old.from as usize], id_u32, &self.slot_order);
                    sorted_insert_by_order(&mut self.all_out[from as usize], id_u32, &self.slot_order);
                    if self.forward_selected[idx] {
                        self.forward_selected[idx] = false;
                        self.fwd_count -= 1;
                        sorted_remove_by_order(&mut self.sel_out[old.from as usize], id_u32, &self.slot_order);
                        dirty_out.insert(old.from as usize);
                    }
                }
                if old.to != to {
                    sorted_remove_by_order(&mut self.all_in[old.to as usize], id_u32, &self.slot_order);
                    sorted_insert_by_order(&mut self.all_in[to as usize], id_u32, &self.slot_order);
                    if self.reverse_selected[idx] {
                        self.reverse_selected[idx] = false;
                        self.rev_count -= 1;
                        sorted_remove_by_order(&mut self.sel_in[old.to as usize], id_u32, &self.slot_order);
                        dirty_in.insert(old.to as usize);
                    }
                }
            }
            if old_valued {
                dirty_out.insert(old.from as usize);
                dirty_in.insert(old.to as usize);
            }
            if has_value {
                dirty_out.insert(from as usize);
                dirty_in.insert(to as usize);
            }
            proj_dirty_out.insert(from as usize);
            proj_dirty_in.insert(to as usize);
        }

        if hop_changed || !dirty_out.is_empty() || !dirty_in.is_empty() {
            base_graph_mutated = true;
        }
        if hop_changed {
            for tok in 0..self.token_names.len() {
                self.recompute_token_dir(tok, false);
                self.recompute_token_dir(tok, true);
            }
            self.outgoing_csr
                .rebuild_from_selected(&self.edges, &self.sel_out, false);
            self.incoming_csr
                .rebuild_from_selected(&self.edges, &self.sel_in, true);
        } else {
            if !dirty_out.is_empty() {
                for tok in dirty_out {
                    self.recompute_token_dir(tok, false);
                }
                self.outgoing_csr
                    .rebuild_from_selected(&self.edges, &self.sel_out, false);
            } else if self.outgoing_csr.offsets.len() < new_tokens_len + 1 {
                let last_out = *self.outgoing_csr.offsets.last().unwrap_or(&0);
                self.outgoing_csr.offsets.resize(new_tokens_len + 1, last_out);
            }
            if !dirty_in.is_empty() {
                for tok in dirty_in {
                    self.recompute_token_dir(tok, true);
                }
                self.incoming_csr
                    .rebuild_from_selected(&self.edges, &self.sel_in, true);
            } else if self.incoming_csr.offsets.len() < new_tokens_len + 1 {
                let last_in = *self.incoming_csr.offsets.last().unwrap_or(&0);
                self.incoming_csr.offsets.resize(new_tokens_len + 1, last_in);
            }
        }
        if base_graph_mutated {
            self.base_revision = self.base_revision.wrapping_add(1);
            if let Ok(mut guard) = self.frozen_closure.write() {
                *guard = None;
            }
            if let Ok(mut guard) = self.overlay_proj_cache.write() {
                guard.clear_for_revision(self.base_revision);
            }
        } else if !proj_dirty_out.is_empty() || !proj_dirty_in.is_empty() {
            if let Ok(mut guard) = self.overlay_proj_cache.write() {
                for tok in proj_dirty_out {
                    guard.entries.remove(&(false, tok));
                }
                for tok in proj_dirty_in {
                    guard.entries.remove(&(true, tok));
                }
            }
        }
        self.valid = true;
        Ok(base_graph_mutated)
    }

    fn update_and_enumerate_slices<F>(
        &mut self,
        delta: CompactJointDeltaSlices<'_>,
        emit: F,
    ) -> Result<EnumerationStats>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        if !self.valid {
            return Err(err_reason(
                "joint graph session must be initialized with reset before update",
            ));
        }
        validate_joint_options(
            delta.hop_tokens_per_step,
            delta.min_spread_bps,
            delta.max_hops,
            delta.max_prefix_drawdown_bps,
            delta.threads,
            delta.memory_limit_bytes,
        )?;
        let allow_repeated_tokens = delta.allow_repeated_tokens;
        let signal_buys = delta.signal_buys;
        let signal_sells = delta.signal_sells;
        let funding_tokens = delta.funding_tokens;
        let funding_empty = delta.funding_empty;
        let min_spread_bps = delta.min_spread_bps;
        let max_hops = delta.max_hops;
        let allow_repeated_pools = delta.allow_repeated_pools;
        let prefix_pruning_enabled = delta.prefix_pruning_enabled;
        let max_prefix_drawdown_bps = delta.max_prefix_drawdown_bps;
        let hop_tokens_per_step = delta.hop_tokens_per_step;
        let deadline_at_ms = delta.deadline_at_ms;
        let threads = delta.threads;
        let memory_limit_bytes = delta.memory_limit_bytes;

        if deadline_expired(deadline_at_ms) {
            let mut stats = EnumerationStats::new_joint_fields(
                prefix_pruning_enabled,
                max_prefix_drawdown_bps,
                allow_repeated_tokens,
                hop_tokens_per_step,
            );
            stats.deadline_hit = true;
            stats.phase = "interrupted".into();
            return Ok(stats);
        }

        self.update_slots_slices(delta)?;

        self.run_search(
            signal_buys,
            signal_sells,
            funding_tokens,
            funding_empty,
            min_spread_bps,
            max_hops,
            allow_repeated_pools,
            allow_repeated_tokens,
            prefix_pruning_enabled,
            max_prefix_drawdown_bps,
            hop_tokens_per_step,
            deadline_at_ms,
            threads,
            memory_limit_bytes,
            emit,
        )
    }

    fn build_token_overlay_sig(
        edge_ids: &mut [usize],
        overlay_edges: &FxHashMap<usize, JointEdge>,
        overlay_words: &[u32],
    ) -> (u64, Vec<TokenOverlayEdgeSig>) {
        edge_ids.sort_unstable();
        let mut h = FxHasher::default();
        h.write_usize(edge_ids.len());
        let mut sigs = Vec::with_capacity(edge_ids.len());
        for &idx in edge_ids.iter() {
            let e = &overlay_edges[&idx];
            let vf_bits = e.val_float.to_bits();
            let vn = &overlay_words[e.val_n.start as usize..e.val_n.end as usize];
            let vd = &overlay_words[e.val_d.start as usize..e.val_d.end as usize];
            h.write_usize(idx);
            h.write_u8(if e.has_value { 1 } else { 0 });
            h.write_u64(vf_bits);
            h.write_usize(vn.len());
            for &w in vn {
                h.write_u32(w);
            }
            h.write_usize(vd.len());
            for &w in vd {
                h.write_u32(w);
            }
            sigs.push(TokenOverlayEdgeSig {
                idx,
                has_value: e.has_value,
                val_float_bits: vf_bits,
                val_n_words: vn.to_vec(),
                val_d_words: vd.to_vec(),
            });
        }
        (h.finish(), sigs)
    }

    /// Zero-allocation flat-scratch token-direction overlay projection.
    /// Uses thread-local stamp arrays + intrusive linked list (`edge_next`) so hub tokens
    /// like WETH/USDC (thousands of edges) incur ZERO per-neighbor `Vec` / `HashMap` / `HashSet` allocs!
    fn compute_token_dir_overlay(
        &self,
        root: usize,
        rev: bool,
        overlay_edges: &FxHashMap<usize, JointEdge>,
        overlay_words: &[u32],
    ) -> (Arc<TokenAdjOverride>, Vec<(usize, bool)>, isize) {
        let limit = self.hop_tokens_per_step;
        let all_ids = if rev {
            &self.all_in[root]
        } else {
            &self.all_out[root]
        };
        let base_selected = if rev {
            &self.reverse_selected
        } else {
            &self.forward_selected
        };
        let base_words = &self.bigint_words;
        let token_names = &self.token_names;
        let tokens_len = token_names.len();
        let edges_len = self.edges.len();

        OVERLAY_DIR_SCRATCH.with(|cell| {
            let mut sc = cell.borrow_mut();
            let sel_gen = sc.prepare_selected(edges_len);
            let mut selected_count: usize = 0;

            if !all_ids.is_empty() {
                if limit == 0 || all_ids.len() <= limit {
                    for &id in all_ids.iter() {
                        let idx = id as usize;
                        let e = overlay_edges.get(&idx).unwrap_or(&self.edges[idx]);
                        if e.has_value {
                            sc.sel_stamp[idx] = sel_gen;
                            selected_count += 1;
                        }
                    }
                } else {
                    let cur_stamp = sc.prepare_tokens(tokens_len);
                    sc.groups.clear();
                    sc.edge_next.clear();
                    sc.edge_next.resize(all_ids.len(), u32::MAX);

                    for (pos, &id) in all_ids.iter().enumerate() {
                        let idx = id as usize;
                        let (e, is_ov) = match overlay_edges.get(&idx) {
                            Some(ov) => (ov, true),
                            None => (&self.edges[idx], false),
                        };
                        if !e.has_value {
                            continue;
                        }
                        let vf = e.val_float;
                        let neighbor = if rev { e.from } else { e.to } as usize;
                        let pos_u32 = pos as u32;
                        if sc.stamp[neighbor] == cur_stamp {
                            let slot_idx = sc.slot[neighbor];
                            let prev_tail = sc.groups[slot_idx].tail_pos as usize;
                            sc.edge_next[prev_tail] = pos_u32;
                            let group = &mut sc.groups[slot_idx];
                            group.tail_pos = pos_u32;
                            let mut better = false;
                            if vf.is_finite() && group.val_float.is_finite() {
                                let diff = vf - group.val_float;
                                let tol = (vf + group.val_float) * 1e-11;
                                if diff > tol {
                                    better = true;
                                } else if diff >= -tol {
                                    let e_words = if is_ov { overlay_words } else { base_words };
                                    let g_words = if group.from_overlay {
                                        overlay_words
                                    } else {
                                        base_words
                                    };
                                    better = (e.val_n.load(e_words) * group.val_d.load(g_words))
                                        > (group.val_n.load(g_words) * e.val_d.load(e_words));
                                }
                            } else {
                                let e_words = if is_ov { overlay_words } else { base_words };
                                let g_words = if group.from_overlay {
                                    overlay_words
                                } else {
                                    base_words
                                };
                                better = (e.val_n.load(e_words) * group.val_d.load(g_words))
                                    > (group.val_n.load(g_words) * e.val_d.load(e_words));
                            }
                            if better {
                                group.val_n = e.val_n;
                                group.val_d = e.val_d;
                                group.from_overlay = is_ov;
                                group.val_float = vf;
                            }
                        } else {
                            let slot_idx = sc.groups.len();
                            sc.stamp[neighbor] = cur_stamp;
                            sc.slot[neighbor] = slot_idx;
                            sc.groups.push(OverlayDirGroup {
                                neighbor,
                                val_n: e.val_n,
                                val_d: e.val_d,
                                from_overlay: is_ov,
                                val_float: vf,
                                head_pos: pos_u32,
                                tail_pos: pos_u32,
                            });
                        }
                    }

                    let take_n = if sc.groups.len() <= limit {
                        sc.groups.len()
                    } else {
                        sc.groups.sort_by(|left, right| {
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
                            let l_words = if left.from_overlay {
                                overlay_words
                            } else {
                                base_words
                            };
                            let r_words = if right.from_overlay {
                                overlay_words
                            } else {
                                base_words
                            };
                            let l = left.val_n.load(l_words) * right.val_d.load(r_words);
                            let r = right.val_n.load(r_words) * left.val_d.load(l_words);
                            if l != r {
                                return if l > r {
                                    std::cmp::Ordering::Less
                                } else {
                                    std::cmp::Ordering::Greater
                                };
                            }
                            token_names[left.neighbor].cmp(&token_names[right.neighbor])
                        });
                        limit
                    };

                    for g_i in 0..take_n {
                        let mut cur = sc.groups[g_i].head_pos;
                        while cur != u32::MAX {
                            let idx = all_ids[cur as usize] as usize;
                            if sc.sel_stamp[idx] != sel_gen {
                                sc.sel_stamp[idx] = sel_gen;
                                selected_count += 1;
                            }
                            cur = sc.edge_next[cur as usize];
                        }
                    }
                }
            }

            let mut delta_count: isize = 0;
            let mut sel_changes = Vec::new();
            let mut steps = Vec::with_capacity(selected_count);
            let mut val_float = Vec::with_capacity(selected_count);
            let mut val_exact = Vec::with_capacity(selected_count);
            for &id in all_ids.iter() {
                let idx = id as usize;
                let was_sel = base_selected[idx];
                let now_sel = sc.sel_stamp[idx] == sel_gen;
                if was_sel != now_sel {
                    sel_changes.push((idx, now_sel));
                    delta_count += if now_sel { 1 } else { -1 };
                }
                if now_sel {
                    let e = overlay_edges.get(&idx).unwrap_or(&self.edges[idx]);
                    steps.push(CsrStep {
                        next_tok: if rev { e.from } else { e.to },
                        pool: e.pool,
                        id,
                    });
                    val_float.push(e.val_float);
                    val_exact.push(if e.val_exact_only { 1 } else { 0 });
                }
            }
            (
                Arc::new(TokenAdjOverride {
                    steps,
                    val_float,
                    val_exact,
                }),
                sel_changes,
                delta_count,
            )
        })
    }

    #[cfg(feature = "napi")]
    pub(super) fn enumerate_with_overlay<F>(
        &self,
        overlay: CompactJointOverlayInput,
        emit: F,
    ) -> Result<EnumerationStats>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        self.enumerate_with_overlay_slices(
            CompactJointOverlaySlices {
                indices: overlay.indices.as_ref(),
                has_value: overlay.has_value.as_ref(),
                val_float: overlay.val_float.as_ref(),
                quote_float: overlay.quote_float.as_ref(),
                bigint_words: overlay.bigint_words.as_ref(),
                bigint_offsets: overlay.bigint_offsets.as_ref(),
                signal_buys: overlay.signal_buys.as_ref(),
                signal_sells: overlay.signal_sells.as_ref(),
                funding_tokens: overlay.funding_tokens.as_ref(),
                funding_empty: overlay.funding_empty,
                min_spread_bps: overlay.min_spread_bps,
                max_hops: overlay.max_hops,
                allow_repeated_pools: overlay.allow_repeated_pools,
                allow_repeated_tokens: overlay.allow_repeated_tokens,
                allow_protocol_repeats: overlay.allow_protocol_repeats.unwrap_or(false),
                prefix_pruning_enabled: overlay.prefix_pruning_enabled,
                max_prefix_drawdown_bps: overlay.max_prefix_drawdown_bps,
                hop_tokens_per_step: overlay.hop_tokens_per_step,
                deadline_at_ms: overlay.deadline_at_ms,
                threads: overlay.threads,
                memory_limit_bytes: overlay.memory_limit_bytes,
                max_results: overlay.max_results,
                require_overlay_edge: overlay.require_overlay_edge.unwrap_or(false),
                overlay_role_mask: overlay.overlay_role_mask.as_ref().map(|a| a.as_ref()),
                required_role_mask: (overlay.required_role_mask.unwrap_or(0) & 0xff) as u8,
                cancel_flag: None,
            },
            emit,
        )
    }

    pub(crate) fn enumerate_with_overlay_slices<F>(
        &self,
        overlay: CompactJointOverlaySlices<'_>,
        mut emit: F,
    ) -> Result<EnumerationStats>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        if !self.valid {
            return Err(err_reason(
                "joint graph session must be initialized with reset before overlay enumeration",
            ));
        }
        validate_joint_options(
            overlay.hop_tokens_per_step,
            overlay.min_spread_bps,
            overlay.max_hops,
            overlay.max_prefix_drawdown_bps,
            overlay.threads,
            overlay.memory_limit_bytes,
        )?;
        let hop_tokens_per_step = overlay.hop_tokens_per_step as usize;
        if hop_tokens_per_step != self.hop_tokens_per_step {
            return Err(err_reason(
                "compact joint overlay hop_tokens_per_step must match initialized session",
            ));
        }
        let allow_repeated_tokens = overlay.allow_repeated_tokens;

        if deadline_expired(overlay.deadline_at_ms) {
            let mut stats = EnumerationStats::new_joint_fields(
                overlay.prefix_pruning_enabled,
                overlay.max_prefix_drawdown_bps,
                allow_repeated_tokens,
                overlay.hop_tokens_per_step,
            );
            stats.deadline_hit = true;
            stats.phase = "interrupted".into();
            return Ok(stats);
        }

        let ov_count = overlay.indices.len();
        if overlay.has_value.len() != ov_count
            || overlay.val_float.len() != ov_count
            || overlay.quote_float.len() != ov_count
            || overlay.bigint_offsets.len() != ov_count * 4 + 1
            || overlay.signal_buys.len() != overlay.signal_sells.len()
            || overlay.overlay_role_mask.is_some_and(|m| m.len() != ov_count)
        {
            return Err(err_reason("malformed compact joint overlay input"));
        }

        let quote_count = self.edges.len();
        let tokens_len = self.token_names.len();
        let words_len = overlay.bigint_words.len();
        let mut overlay_edges: FxHashMap<usize, JointEdge> =
            FxHashMap::with_capacity_and_hasher(ov_count, Default::default());
        let mut edge_bloom = OverlayBloom256::default();
        let mut overlay_roles: FxHashMap<usize, u8> =
            FxHashMap::with_capacity_and_hasher(ov_count, Default::default());
        let mut dirty_out_edges: FxHashMap<usize, Vec<usize>> = FxHashMap::default();
        let mut dirty_in_edges: FxHashMap<usize, Vec<usize>> = FxHashMap::default();

        for i in 0..ov_count {
            let idx = overlay.indices[i] as usize;
            if idx >= quote_count || !self.slot_active[idx] {
                return Err(err_reason(
                    "compact joint overlay targets inactive or out-of-bounds slot",
                ));
            }
            let base = i * 4;
            let o0 = overlay.bigint_offsets[base];
            let o1 = overlay.bigint_offsets[base + 1];
            let o2 = overlay.bigint_offsets[base + 2];
            let o3 = overlay.bigint_offsets[base + 3];
            let o4 = overlay.bigint_offsets[base + 4];
            if o0 > o1 || o1 > o2 || o2 > o3 || o3 > o4 || (o4 as usize) > words_len {
                return Err(err_reason(
                    "compact joint overlay bigint offsets out of bounds",
                ));
            }
            let prev = self.edges[idx];
            let has_value = overlay.has_value[i] != 0;
            let vf = if has_value { overlay.val_float[i] } else { 1.0 };
            let qf = overlay.quote_float[i];
            let is_new_edge = overlay_edges
                .insert(
                    idx,
                    JointEdge {
                        from: prev.from,
                        to: prev.to,
                        pool: prev.pool,
                        has_value,
                        is_protocol: prev.is_protocol,
                        rate_n: WordRange { start: o0, end: o1 },
                        rate_d: WordRange { start: o1, end: o2 },
                        val_n: WordRange { start: o2, end: o3 },
                        val_d: WordRange { start: o3, end: o4 },
                        val_float: vf,
                        val_exact_only: has_value && (!vf.is_finite() || vf <= 0.0),
                        quote_float: qf,
                        quote_exact_only: !qf.is_finite() || qf <= 0.0,
                    },
                )
                .is_none();
            edge_bloom.insert(idx);
            let role_bits = if has_value {
                overlay.overlay_role_mask.map(|m| m[i]).unwrap_or(1)
            } else {
                0
            };
            if role_bits != 0 {
                overlay_roles.insert(idx, role_bits);
            } else {
                overlay_roles.remove(&idx);
            }
            if is_new_edge {
                dirty_out_edges.entry(prev.from as usize).or_default().push(idx);
                dirty_in_edges.entry(prev.to as usize).or_default().push(idx);
            }
        }

        let mut outgoing_override: FxHashMap<usize, Arc<TokenAdjOverride>> =
            FxHashMap::with_capacity_and_hasher(dirty_out_edges.len(), Default::default());
        let mut out_bloom = OverlayBloom256::default();
        let mut incoming_override: FxHashMap<usize, Arc<TokenAdjOverride>> =
            FxHashMap::with_capacity_and_hasher(dirty_in_edges.len(), Default::default());
        let mut in_bloom = OverlayBloom256::default();
        let mut fwd_sel_override: FxHashMap<usize, bool> = FxHashMap::default();
        let mut rev_sel_override: FxHashMap<usize, bool> = FxHashMap::default();
        let mut fwd_delta: isize = 0;
        let mut rev_delta: isize = 0;
        let mut new_cache_entries: Vec<((bool, usize), CachedTokenOverlay)> = Vec::new();

        // Incremental per-(dir, tok) overlay projection cache: reuse cached `TokenAdjOverride`
        // whenever a token's overlaid edge set is unchanged across consecutive frames on the
        // same `base_revision`; recompute ONLY dirty tokens via zero-alloc flat scratch!
        {
            let cache_read = self.overlay_proj_cache.read().ok();
            let cache_rev_ok = cache_read
                .as_ref()
                .is_some_and(|c| c.base_revision == self.base_revision);

            for (tok, mut edge_ids) in dirty_out_edges {
                let (sig_hash, edge_sigs) = Self::build_token_overlay_sig(
                    &mut edge_ids,
                    &overlay_edges,
                    overlay.bigint_words,
                );
                let hit = if cache_rev_ok {
                    cache_read
                        .as_ref()
                        .and_then(|c| c.entries.get(&(false, tok)))
                        .filter(|e| e.sig_hash == sig_hash && e.edge_sigs == edge_sigs)
                } else {
                    None
                };
                if let Some(cached) = hit {
                    outgoing_override.insert(tok, Arc::clone(&cached.adj));
                    out_bloom.insert(tok);
                    for &(eidx, sel) in &cached.sel_changes {
                        fwd_sel_override.insert(eidx, sel);
                    }
                    fwd_delta += cached.delta;
                } else {
                    let (adj_ov, sel_changes, delta) = self.compute_token_dir_overlay(
                        tok,
                        false,
                        &overlay_edges,
                        overlay.bigint_words,
                    );
                    outgoing_override.insert(tok, Arc::clone(&adj_ov));
                    out_bloom.insert(tok);
                    for &(eidx, sel) in &sel_changes {
                        fwd_sel_override.insert(eidx, sel);
                    }
                    fwd_delta += delta;
                    new_cache_entries.push((
                        (false, tok),
                        CachedTokenOverlay {
                            sig_hash,
                            edge_sigs,
                            adj: adj_ov,
                            sel_changes,
                            delta,
                        },
                    ));
                }
            }

            for (tok, mut edge_ids) in dirty_in_edges {
                let (sig_hash, edge_sigs) = Self::build_token_overlay_sig(
                    &mut edge_ids,
                    &overlay_edges,
                    overlay.bigint_words,
                );
                let hit = if cache_rev_ok {
                    cache_read
                        .as_ref()
                        .and_then(|c| c.entries.get(&(true, tok)))
                        .filter(|e| e.sig_hash == sig_hash && e.edge_sigs == edge_sigs)
                } else {
                    None
                };
                if let Some(cached) = hit {
                    incoming_override.insert(tok, Arc::clone(&cached.adj));
                    in_bloom.insert(tok);
                    for &(eidx, sel) in &cached.sel_changes {
                        rev_sel_override.insert(eidx, sel);
                    }
                    rev_delta += cached.delta;
                } else {
                    let (adj_ov, sel_changes, delta) = self.compute_token_dir_overlay(
                        tok,
                        true,
                        &overlay_edges,
                        overlay.bigint_words,
                    );
                    incoming_override.insert(tok, Arc::clone(&adj_ov));
                    in_bloom.insert(tok);
                    for &(eidx, sel) in &sel_changes {
                        rev_sel_override.insert(eidx, sel);
                    }
                    rev_delta += delta;
                    new_cache_entries.push((
                        (true, tok),
                        CachedTokenOverlay {
                            sig_hash,
                            edge_sigs,
                            adj: adj_ov,
                            sel_changes,
                            delta,
                        },
                    ));
                }
            }
        }

        if !new_cache_entries.is_empty() {
            if let Ok(mut cache_write) = self.overlay_proj_cache.write() {
                if cache_write.base_revision != self.base_revision {
                    cache_write.clear_for_revision(self.base_revision);
                }
                if cache_write.entries.len() + new_cache_entries.len() > MAX_CACHED_TOKEN_OVERLAYS {
                    cache_write.entries.clear();
                }
                for (k, v) in new_cache_entries {
                    cache_write.entries.insert(k, v);
                }
            }
        }

        let mut stats = EnumerationStats::new_joint_fields(
            overlay.prefix_pruning_enabled,
            overlay.max_prefix_drawdown_bps,
            allow_repeated_tokens,
            overlay.hop_tokens_per_step,
        );
        stats.hop_token_forward_quotes = Some(((self.fwd_count as isize) + fwd_delta) as f64);
        stats.hop_token_reverse_quotes = Some(((self.rev_count as isize) + rev_delta) as f64);

        let mut anchors: Vec<Vec<JointSeed>> = Vec::new();
        let mut anchor_index: FxHashMap<u32, usize> = FxHashMap::default();
        let mut seed_keys: FxHashSet<(usize, usize)> = FxHashSet::with_capacity_and_hasher(
            overlay.signal_buys.len() + 16,
            Default::default(),
        );
        let mut selected_pairs = 0usize;
        for i in 0..overlay.signal_buys.len() {
            if (i & 1023) == 0 && deadline_expired(overlay.deadline_at_ms) {
                stats.deadline_hit = true;
                stats.phase = "interrupted".into();
                return Ok(stats);
            }
            let b = overlay.signal_buys[i] as usize;
            let s = overlay.signal_sells[i] as usize;
            if b >= quote_count || s >= quote_count || !self.slot_active[b] || !self.slot_active[s]
            {
                return Err(err_reason(
                    "compact joint overlay signal index out of bounds",
                ));
            }
            let buy = overlay_edges.get(&b).unwrap_or(&self.edges[b]);
            let sell = overlay_edges.get(&s).unwrap_or(&self.edges[s]);
            if !allow_repeated_tokens && (sell.from == sell.to || buy.from == buy.to) {
                continue;
            }
            let s_selected = fwd_sel_override
                .get(&s)
                .copied()
                .unwrap_or(self.forward_selected[s]);
            let b_selected = rev_sel_override
                .get(&b)
                .copied()
                .unwrap_or(self.reverse_selected[b]);
            if !s_selected || !b_selected {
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
        for &tid in overlay.funding_tokens {
            let idx = tid as usize;
            if idx < tokens_len {
                can_start[idx] = true;
            }
        }
        if overlay.funding_empty || anchors.is_empty() {
            stats.phase = "complete".into();
            return Ok(stats);
        }

        let graph_overlay = GraphOverlay {
            edges: overlay_edges,
            edge_bloom,
            roles: overlay_roles,
            bigint_words: overlay.bigint_words,
            outgoing_override,
            out_bloom,
            incoming_override,
            in_bloom,
        };

        stats.phase = "joint".into();
        let target_max_hops = overlay.max_hops as usize;
        let threshold = BigUint::from((10_000.0 + overlay.min_spread_bps) as u64);
        let prefix_floor_u64 = (10_000.0 - overlay.max_prefix_drawdown_bps) as u64;
        let prefix_floor_float = prefix_floor_u64 as f64;
        let eff_threads = overlay.threads.min(anchors.len().max(1) as u32);
        let mut graph = JointGraph {
            edges: &self.edges,
            extra_resources: &self.extra_resources,
            has_extra_resources: self.extra_non_empty_slots > 0,
            bigint_words: &self.bigint_words,
            outgoing: &self.outgoing_csr,
            incoming: &self.incoming_csr,
            overlay: Some(&graph_overlay),
            anchors,
            can_start,
            max_hops: target_max_hops,
            threshold,
            spread_reject_bound: (10_000.0 + overlay.min_spread_bps) * 0.999999,
            prefix_floor: BigUint::from(prefix_floor_u64),
            prefix_accept_bound: prefix_floor_float * 1.000001,
            prefix_reject_bound: prefix_floor_float * 0.999999,
            allow_repeated_pools: overlay.allow_repeated_pools,
            allow_repeated_tokens,
            allow_protocol_repeats: overlay.allow_protocol_repeats,
            token_in_protocol_count: Some(&self.token_in_protocol_count),
            prefix_pruning_enabled: overlay.prefix_pruning_enabled,
            pools_len: self.pools_len,
            tokens_len,
            deadline_at_ms: overlay.deadline_at_ms,
        };

        let effective_required_mask: u8 = if overlay.required_role_mask != 0 {
            overlay.required_role_mask
        } else if overlay.require_overlay_edge {
            1
        } else {
            0
        };
        let path_satisfies_roles = |ov: Option<&GraphOverlay<'_>>, path: &[usize]| -> bool {
            if effective_required_mask == 0 {
                return true;
            }
            let Some(ov_ref) = ov else {
                return false;
            };
            let mut seen: u8 = 0;
            for idx in path {
                if let Some(&r) = ov_ref.roles.get(idx) {
                    seen |= r;
                    if (seen & effective_required_mask) == effective_required_mask {
                        return true;
                    }
                }
            }
            false
        };

        // Reuse thread-local `WorkerSearchState` buffers across all layered tiers and consecutive frames!
        let mut reusable_states =
            OVERLAY_WORKER_STATES.with(|cell| std::mem::take(&mut *cell.borrow_mut()));
        let search_result: Result<()> = (|| {
        if let Some(max_res) = overlay.max_results.filter(|&k| k > 0) {
            const JOINT_HOP_BUCKETS: usize = 4;
            #[inline]
            fn joint_hop_bucket(hops: usize) -> usize {
                match hops {
                    0..=2 => 0,
                    3 => 1,
                    4 => 2,
                    _ => 3,
                }
            }
            let cap = max_res as usize;
            let mut best_by_pool_set: [FxHashMap<Vec<u32>, (Vec<usize>, BigUint, BigUint, f64)>;
                JOINT_HOP_BUCKETS] = std::array::from_fn(|_| {
                FxHashMap::with_capacity_and_hasher(cap, Default::default())
            });
            let mut min_kept_ratio = [0.0f64; JOINT_HOP_BUCKETS];

            let mut collect = |g: &JointGraph<'_>, path: &[usize], n: &BigUint, d: &BigUint| {
                if !path_satisfies_roles(g.overlay, path) {
                    return;
                }
                let b_idx = joint_hop_bucket(path.len());
                let ratio = fast_positive_ratio_float(n, d);
                if best_by_pool_set[b_idx].len() >= cap
                    && ratio.is_finite()
                    && ratio < min_kept_ratio[b_idx] * 0.9999
                {
                    return;
                }
                let mut pool_key: Vec<u32> = Vec::with_capacity(path.len() * 2);
                for &idx in path {
                    pool_key.push(g.edge(idx).pool);
                    pool_key.extend_from_slice(g.extra_resources_of(idx));
                }
                pool_key.sort_unstable();
                pool_key.dedup();
                let bucket = &mut best_by_pool_set[b_idx];
                match bucket.get_mut(&pool_key) {
                    Some(prev) => {
                        let better = (n * &prev.2) > (&prev.1 * d);
                        if better {
                            *prev = (path.to_vec(), n.clone(), d.clone(), ratio);
                        }
                    }
                    None => {
                        bucket.insert(pool_key, (path.to_vec(), n.clone(), d.clone(), ratio));
                        if bucket.len() >= cap * 4 {
                            let mut entries: Vec<_> = bucket.drain().collect();
                            entries.sort_by(|a, b| {
                                b.1 .3
                                    .partial_cmp(&a.1 .3)
                                    .unwrap_or(std::cmp::Ordering::Equal)
                            });
                            entries.truncate(cap);
                            min_kept_ratio[b_idx] = entries.last().map(|e| e.1 .3).unwrap_or(0.0);
                            for (k, v) in entries {
                                bucket.insert(k, v);
                            }
                        }
                    }
                }
            };

            // Layered search: exhaust 2-hop & 3-hop completely first (~6-8ms), then give 4-hop a
            // dedicated time slice when target_max_hops >= 5 so deep 5-6 hop DFS cannot starve 4-hop
            // backrun cycles, and finish with target_max_hops on the remaining deadline.
            if target_max_hops >= 4 {
                graph.max_hops = 3;
                execute_joint_graph(
                    &graph,
                    eff_threads,
                    overlay.memory_limit_bytes,
                    &mut stats,
                    Some(&mut reusable_states),
                    |path, n, d| {
                        collect(&graph, path, n, d);
                        Ok(())
                    },
                )?;
                if target_max_hops >= 5
                    && overlay.deadline_at_ms.is_finite()
                    && !deadline_expired(overlay.deadline_at_ms)
                {
                    let now_ms = super::now_unix_ms();
                    let remaining_ms = (overlay.deadline_at_ms - now_ms).max(0.0);
                    if remaining_ms > 2.0 {
                        graph.max_hops = 4;
                        graph.deadline_at_ms = now_ms + remaining_ms * 0.5;
                        let mut tier4_stats = EnumerationStats::new_joint_fields(
                            overlay.prefix_pruning_enabled,
                            overlay.max_prefix_drawdown_bps,
                            allow_repeated_tokens,
                            overlay.hop_tokens_per_step,
                        );
                        execute_joint_graph(
                            &graph,
                            eff_threads,
                            overlay.memory_limit_bytes,
                            &mut tier4_stats,
                            Some(&mut reusable_states),
                            |path, n, d| {
                                collect(&graph, path, n, d);
                                Ok(())
                            },
                        )?;
                        stats.expanded += tier4_stats.expanded;
                        stats.closed += tier4_stats.closed;
                        graph.deadline_at_ms = overlay.deadline_at_ms;
                    }
                }
                if !deadline_expired(overlay.deadline_at_ms) {
                    graph.max_hops = target_max_hops;
                    graph.deadline_at_ms = overlay.deadline_at_ms;
                    let mut phase2_stats = EnumerationStats::new_joint_fields(
                        overlay.prefix_pruning_enabled,
                        overlay.max_prefix_drawdown_bps,
                        allow_repeated_tokens,
                        overlay.hop_tokens_per_step,
                    );
                    execute_joint_graph(
                        &graph,
                        eff_threads,
                        overlay.memory_limit_bytes,
                        &mut phase2_stats,
                        Some(&mut reusable_states),
                        |path, n, d| {
                            collect(&graph, path, n, d);
                            Ok(())
                        },
                    )?;
                    stats.expanded += phase2_stats.expanded;
                    stats.closed += phase2_stats.closed;
                    stats.deadline_hit = stats.deadline_hit || phase2_stats.deadline_hit;
                    stats.phase = phase2_stats.phase;
                }
            } else {
                execute_joint_graph(
                    &graph,
                    eff_threads,
                    overlay.memory_limit_bytes,
                    &mut stats,
                    Some(&mut reusable_states),
                    |path, n, d| {
                        collect(&graph, path, n, d);
                        Ok(())
                    },
                )?;
            }

            let mut sorted_buckets: [Vec<(Vec<usize>, BigUint, BigUint, f64)>; JOINT_HOP_BUCKETS] =
                std::array::from_fn(|_| Vec::new());
            for (b_idx, bucket_map) in best_by_pool_set.into_iter().enumerate() {
                let mut list: Vec<(Vec<usize>, BigUint, BigUint, f64)> =
                    bucket_map.into_values().collect();
                list.sort_by(|a, b| {
                    let lhs = &a.1 * &b.2;
                    let rhs = &b.1 * &a.2;
                    rhs.cmp(&lhs)
                        .then_with(|| a.0.len().cmp(&b.0.len()))
                        .then_with(|| a.0.cmp(&b.0))
                });
                sorted_buckets[b_idx] = list;
            }
            let mut emitted = 0usize;
            let mut rank = 0usize;
            while emitted < cap {
                let mut progressed = false;
                for bucket_list in &sorted_buckets {
                    if let Some((path, n, d, _)) = bucket_list.get(rank) {
                        emit(path, n, d)?;
                        emitted += 1;
                        progressed = true;
                        if emitted >= cap {
                            break;
                        }
                    }
                }
                if !progressed {
                    break;
                }
                rank += 1;
            }
        } else if effective_required_mask != 0 {
            execute_joint_graph(
                &graph,
                eff_threads,
                overlay.memory_limit_bytes,
                &mut stats,
                Some(&mut reusable_states),
                |path, n, d| {
                    if !path_satisfies_roles(Some(&graph_overlay), path) {
                        return Ok(());
                    }
                    emit(path, n, d)
                },
            )?;
        } else {
            execute_joint_graph(
                &graph,
                eff_threads,
                overlay.memory_limit_bytes,
                &mut stats,
                Some(&mut reusable_states),
                emit,
            )?;
        }
        Ok(())
        })();
        OVERLAY_WORKER_STATES.with(|cell| {
            *cell.borrow_mut() = reusable_states;
        });
        search_result?;
        Ok(stats)
    }

    // -------------------------------------------------------------------------
    // Frozen Base-Graph Closure Engine (P0-6) accessors & entry points
    // -------------------------------------------------------------------------

    #[inline]
    pub(crate) fn is_valid(&self) -> bool {
        self.valid
    }

    #[inline]
    pub(crate) fn base_revision(&self) -> u64 {
        self.base_revision
    }

    #[inline]
    pub(crate) fn edges(&self) -> &[JointEdge] {
        &self.edges
    }

    #[inline]
    pub(crate) fn slot_active(&self) -> &[bool] {
        &self.slot_active
    }

    #[inline]
    pub(crate) fn bigint_words(&self) -> &[u32] {
        &self.bigint_words
    }

    #[inline]
    pub(crate) fn all_out(&self) -> &[Vec<u32>] {
        &self.all_out
    }

    #[inline]
    pub(crate) fn all_in(&self) -> &[Vec<u32>] {
        &self.all_in
    }

    #[inline]
    pub(crate) fn token_names(&self) -> &[String] {
        &self.token_names
    }

    #[inline]
    #[allow(dead_code)]
    pub(crate) fn pools_len(&self) -> usize {
        self.pools_len
    }

    #[inline]
    pub(crate) fn has_extra_resources(&self) -> bool {
        self.extra_non_empty_slots > 0
    }

    #[inline]
    pub(crate) fn extra_resources_of(&self, id: usize) -> &[u32] {
        if self.extra_non_empty_slots > 0 && id < self.extra_resources.len() {
            &self.extra_resources[id]
        } else {
            &[]
        }
    }

    #[allow(dead_code)]
    pub(crate) fn frozen_closure(&self) -> Option<Arc<crate::closure::FrozenClosureTable>> {
        let guard = self.frozen_closure.read().ok()?;
        let table = guard.as_ref()?;
        if table.base_revision() == self.base_revision {
            Some(Arc::clone(table))
        } else {
            None
        }
    }

    /// Build (or reuse if already cached for this `base_revision` and covering all `hub_tokens`)
    /// the frozen base-graph closure table for the dynamic hub set `hub_tokens`.
    pub(crate) fn build_frozen_closure(
        &self,
        hub_tokens: &[u32],
        allow_protocol_repeats: bool,
    ) -> Result<crate::closure::FrozenClosureStats> {
        self.build_frozen_closure_with_hops(hub_tokens, allow_protocol_repeats, 5)
    }

    pub(crate) fn build_frozen_closure_with_hops(
        &self,
        hub_tokens: &[u32],
        allow_protocol_repeats: bool,
        max_base_hops: u8,
    ) -> Result<crate::closure::FrozenClosureStats> {
        let clamped_hops = max_base_hops.clamp(1, 5);
        if !self.valid {
            return Err(err_reason(
                "joint graph session must be initialized before building frozen closure",
            ));
        }
        if let Ok(guard) = self.frozen_closure.read() {
            if let Some(existing) = guard.as_ref() {
                if existing.base_revision() == self.base_revision
                    && (existing.allow_protocol_repeats() || !allow_protocol_repeats)
                    && existing.max_base_hops() >= clamped_hops
                    && existing.covers_all_hubs(hub_tokens, self.token_names.len())
                {
                    return Ok(existing.stats(0.0));
                }
            }
        }
        let (table, stats) = crate::closure::build_frozen_closure_timed(
            self,
            hub_tokens,
            allow_protocol_repeats,
            clamped_hops,
        )?;
        let mut guard = self
            .frozen_closure
            .write()
            .map_err(|_| err_reason("frozen closure lock poisoned"))?;
        *guard = Some(Arc::new(table));
        Ok(stats)
    }

    /// Rebuilds the cached `FrozenClosureTable` strictly on `BULK_POOL` under `&self` (read-lock
    /// only — ZERO hot-thread write-lock stall!) masking confirmed-reverted slots and clamping
    /// downward self-healed rates so stale base upper bounds (`ub1/ub2/ub3/ub4`) never poison B&B.
    pub(crate) fn refresh_frozen_closure_with_self_heal(
        &self,
        disabled_slots: &std::collections::HashSet<u32>,
        patched_quotes: &std::collections::HashMap<u32, (BigUint, BigUint)>,
    ) -> bool {
        if !self.valid || (disabled_slots.is_empty() && patched_quotes.is_empty()) {
            return false;
        }
        let start_rev = self.base_revision;
        let (hub_tokens, allow_proto, max_hops) = {
            let Ok(guard) = self.frozen_closure.read() else {
                return false;
            };
            let Some(existing) = guard.as_ref() else {
                return false;
            };
            if existing.base_revision() != start_rev {
                return false;
            }
            (
                existing.hub_tokens().to_vec(),
                existing.allow_protocol_repeats(),
                existing.max_base_hops(),
            )
        };
        let Ok(table) = crate::closure::FrozenClosureTable::build_with_self_heal_on_bulk_pool(
            self,
            &hub_tokens,
            allow_proto,
            max_hops,
            disabled_slots,
            patched_quotes,
        ) else {
            return false;
        };
        if self.base_revision != start_rev {
            return false;
        }
        if let Ok(mut guard) = self.frozen_closure.write() {
            if self.base_revision == start_rev {
                *guard = Some(Arc::new(table));
                return true;
            }
        }
        false
    }

    /// Return up to `max_pools` ranked core counterparty pool indices from the cached frozen
    /// base-graph closure table for the current `base_revision`.
    pub(crate) fn core_closure_pool_indices(&self, max_pools: usize) -> Vec<u32> {
        if !self.valid || max_pools == 0 {
            return Vec::new();
        }
        let Ok(guard) = self.frozen_closure.read() else {
            return Vec::new();
        };
        let Some(table) = guard.as_ref() else {
            return Vec::new();
        };
        if table.base_revision() != self.base_revision {
            return Vec::new();
        }
        table.core_pool_indices(max_pools)
    }

    /// Enumerate overlay-anchored cycles via the frozen base-graph closure table (sync N-API).
    #[cfg(feature = "napi")]
    pub(crate) fn enumerate_with_frozen_closure<F>(
        &self,
        overlay: CompactJointOverlayInput,
        emit: F,
    ) -> Result<EnumerationStats>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        self.enumerate_with_frozen_closure_slices(
            CompactJointOverlaySlices {
                indices: overlay.indices.as_ref(),
                has_value: overlay.has_value.as_ref(),
                val_float: overlay.val_float.as_ref(),
                quote_float: overlay.quote_float.as_ref(),
                bigint_words: overlay.bigint_words.as_ref(),
                bigint_offsets: overlay.bigint_offsets.as_ref(),
                signal_buys: overlay.signal_buys.as_ref(),
                signal_sells: overlay.signal_sells.as_ref(),
                funding_tokens: overlay.funding_tokens.as_ref(),
                funding_empty: overlay.funding_empty,
                min_spread_bps: overlay.min_spread_bps,
                max_hops: overlay.max_hops,
                allow_repeated_pools: overlay.allow_repeated_pools,
                allow_repeated_tokens: overlay.allow_repeated_tokens,
                allow_protocol_repeats: overlay.allow_protocol_repeats.unwrap_or(false),
                prefix_pruning_enabled: overlay.prefix_pruning_enabled,
                max_prefix_drawdown_bps: overlay.max_prefix_drawdown_bps,
                hop_tokens_per_step: overlay.hop_tokens_per_step,
                deadline_at_ms: overlay.deadline_at_ms,
                threads: overlay.threads,
                memory_limit_bytes: overlay.memory_limit_bytes,
                max_results: overlay.max_results,
                require_overlay_edge: overlay.require_overlay_edge.unwrap_or(false),
                overlay_role_mask: overlay.overlay_role_mask.as_ref().map(|a| a.as_ref()),
                required_role_mask: (overlay.required_role_mask.unwrap_or(0) & 0xff) as u8,
                cancel_flag: None,
            },
            emit,
        )
    }

    /// Enumerate overlay-anchored cycles via the frozen base-graph closure table (slice / async).
    /// Lazily builds or expands the cached table for the current `base_revision` if absent,
    /// stale, or missing any active overlay endpoint token.
    pub(crate) fn enumerate_with_frozen_closure_slices<F>(
        &self,
        overlay: CompactJointOverlaySlices<'_>,
        emit: F,
    ) -> Result<EnumerationStats>
    where
        F: FnMut(&[usize], &BigUint, &BigUint) -> Result<()>,
    {
        if !self.valid {
            return Err(err_reason(
                "joint graph session must be initialized with reset before closure enumeration",
            ));
        }

        let req_max_hops = if overlay.max_hops.is_finite() && overlay.max_hops >= 2.0 {
            (overlay.max_hops as usize).clamp(2, 6)
        } else {
            4
        };
        let needed_base_hops = (req_max_hops.saturating_sub(1) as u8).clamp(1, 5);

        // ARCH-07: Do NOT trigger a wasted ~11ms full FrozenClosureTable rebuild via
        // `covers_all_hubs` when a hot overlay touches a long-tail token — `FrozenClosureTable`
        // is already lossless for non-hub endpoints via `OwnedSparse`!
        let cached = self.frozen_closure();
        let needs_rebuild = match cached.as_ref() {
            Some(table) => {
                (overlay.allow_protocol_repeats && !table.allow_protocol_repeats())
                    || table.max_base_hops() < needed_base_hops
            }
            None => true,
        };

        let table: Arc<crate::closure::FrozenClosureTable> = if !needs_rebuild {
            cached.unwrap()
        } else {
            // Collect endpoint tokens touched by active overlay edges only when building a fresh
            // or upgraded table (cold start, `allow_protocol_repeats` upgrade, or `max_base_hops` growth).
            let mut required_hubs: Vec<u32> = Vec::with_capacity(overlay.indices.len() * 2);
            let ov_count = overlay.indices.len();
            if overlay.has_value.len() == ov_count {
                for i in 0..ov_count {
                    if overlay.has_value[i] == 0 {
                        continue;
                    }
                    let idx = overlay.indices[i] as usize;
                    if idx < self.edges.len() && self.slot_active[idx] {
                        let e = &self.edges[idx];
                        required_hubs.push(e.from);
                        required_hubs.push(e.to);
                    }
                }
            }
            // NO 64-hub or 128-hub hard cap: strictly preserve EVERY active previously cached hub
            // AND EVERY intra-block new overlay endpoint hub (A12), adding up to 16 funding hubs
            // for fast funding coverage without exploding H x H on 200+ cold flash tokens.
            let mut merged_hubs: Vec<u32> = Vec::with_capacity(
                cached.as_ref().map_or(0, |t| t.hub_tokens().len())
                    + required_hubs.len()
                    + 16,
            );
            let mut seen_hubs: FxHashSet<u32> = FxHashSet::default();
            for &tid in &required_hubs {
                if (tid as usize) < self.token_names.len() && seen_hubs.insert(tid) {
                    merged_hubs.push(tid);
                }
            }
            if let Some(prev) = cached.as_ref() {
                for &tid in prev.hub_tokens() {
                    if (tid as usize) < self.token_names.len() && seen_hubs.insert(tid) {
                        merged_hubs.push(tid);
                    }
                }
            }
            for &tid in overlay.funding_tokens.iter().take(16) {
                if (tid as usize) < self.token_names.len() && seen_hubs.insert(tid) {
                    merged_hubs.push(tid);
                }
            }
            let eff_proto = overlay.allow_protocol_repeats
                || cached.as_ref().is_some_and(|t| t.allow_protocol_repeats());
            let eff_base_hops = cached
                .as_ref()
                .map_or(needed_base_hops, |t| t.max_base_hops().max(needed_base_hops));
            let built = Arc::new(crate::closure::FrozenClosureTable::build(
                self,
                &merged_hubs,
                eff_proto,
                eff_base_hops,
            )?);
            if let Ok(mut guard) = self.frozen_closure.write() {
                *guard = Some(Arc::clone(&built));
            }
            built
        };

        crate::closure::enumerate_with_frozen_closure_slices(self, &table, overlay, emit)
    }

    /// Native Rust `prewarm_endpoint_signals`: replaces the 2.72s JS `prewarmEndpointSignals`
    /// main-thread offer-pair scan in `< 5 ms` directly over `JointSessionState`'s resident CSR/edge
    /// arrays using exact `val(b) * val(s) > 1` valuation algebra (identical to `sellPrice > buyPrice`).
    pub(crate) fn prewarm_endpoint_signals(
        &self,
        max_tokens: usize,
        funding_tokens: &[u32],
        max_pairs_per_token: usize,
    ) -> Result<EndpointPrewarmResult> {
        if !self.valid {
            return Err(err_reason(
                "joint graph session must be initialized before prewarming endpoint signals",
            ));
        }
        let started = std::time::Instant::now();
        let tokens_len = self.token_names.len();
        let limit = if max_pairs_per_token == 0 {
            DEFAULT_ENDPOINT_PAIRS_LIMIT
        } else {
            max_pairs_per_token
        };

        let mut funding_key: Vec<u32> = funding_tokens
            .iter()
            .copied()
            .filter(|&t| (t as usize) < tokens_len)
            .collect();
        funding_key.sort_unstable();
        funding_key.dedup();

        // Fast cache hit if base_revision and parameters match.
        if let Ok(guard) = self.endpoint_signals_cache.read() {
            if let Some(cached) = guard.as_ref() {
                if cached.base_revision == self.base_revision
                    && cached.max_tokens == max_tokens
                    && cached.max_pairs_per_token == limit
                    && cached.funding_key == funding_key
                {
                    let mut out = cached.result.clone();
                    out.elapsed_ms = 0.0;
                    return Ok(out);
                }
            }
        }

        // 1. Rank all tokens by total degree (`out + in`) descending, deterministic tie-break on token_id.
        let mut by_degree: Vec<(usize, u32)> = Vec::with_capacity(tokens_len);
        for t in 0..tokens_len {
            let deg = self.all_out[t].len() + self.all_in[t].len();
            if deg > 0 {
                by_degree.push((deg, t as u32));
            }
        }
        by_degree.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        let liq_count = max_tokens.max(8).min(by_degree.len());
        let liquidity_hubs: Vec<u32> = by_degree[..liq_count].iter().map(|&(_, t)| t).collect();
        let hubs_to_warm: Vec<u32> = by_degree[..max_tokens.min(by_degree.len())]
            .iter()
            .map(|&(_, t)| t)
            .collect();

        if hubs_to_warm.is_empty() {
            let res = EndpointPrewarmResult {
                base_revision: self.base_revision,
                warmed_tokens: 0,
                liquidity_hubs,
                pairs_by_token: Vec::new(),
                elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
            };
            if let Ok(mut guard) = self.endpoint_signals_cache.write() {
                *guard = Some(CachedEndpointPrewarm {
                    base_revision: self.base_revision,
                    max_tokens,
                    funding_key,
                    max_pairs_per_token: limit,
                    result: res.clone(),
                });
            }
            return Ok(res);
        }

        let mut is_funding = vec![false; tokens_len];
        for &ft in &funding_key {
            is_funding[ft as usize] = true;
        }

        // 2. Single O(|E|) pass to compute per-token best sell `val_float` (outgoing) and best
        //    buy `val_float` (incoming) upper bounds for O(1) pre-filtering.
        let mut best_sell_val = vec![0.0_f64; tokens_len];
        let mut best_buy_val = vec![0.0_f64; tokens_len];
        for (idx, e) in self.edges.iter().enumerate() {
            if !self.slot_active[idx] || !e.has_value {
                continue;
            }
            let from = e.from as usize;
            let to = e.to as usize;
            if from >= tokens_len || to >= tokens_len {
                continue;
            }
            let v = if e.val_exact_only || !e.val_float.is_finite() || e.val_float <= 0.0 {
                f64::INFINITY
            } else {
                e.val_float
            };
            if v > best_sell_val[from] {
                best_sell_val[from] = v;
            }
            if v > best_buy_val[to] {
                best_buy_val[to] = v;
            }
        }

        let words = &self.bigint_words;
        let edges = &self.edges;
        let slot_active = &self.slot_active;

        let cmp_edge_val_desc = |a_idx: u32, b_idx: u32| -> std::cmp::Ordering {
            let ea = &edges[a_idx as usize];
            let eb = &edges[b_idx as usize];
            if !ea.val_exact_only
                && !eb.val_exact_only
                && ea.val_float.is_finite()
                && eb.val_float.is_finite()
                && ea.val_float > 0.0
                && eb.val_float > 0.0
            {
                let diff = ea.val_float - eb.val_float;
                let tol = (ea.val_float + eb.val_float) * 1e-11;
                if diff > tol {
                    return std::cmp::Ordering::Less;
                }
                if diff < -tol {
                    return std::cmp::Ordering::Greater;
                }
            }
            let lhs = ea.val_n.load(words) * eb.val_d.load(words);
            let rhs = eb.val_n.load(words) * ea.val_d.load(words);
            rhs.cmp(&lhs).then_with(|| a_idx.cmp(&b_idx))
        };

        let pair_positive_spread = |b_idx: u32, s_idx: u32| -> Option<f64> {
            let eb = &edges[b_idx as usize];
            let es = &edges[s_idx as usize];
            if !eb.val_exact_only
                && !es.val_exact_only
                && eb.val_float.is_finite()
                && es.val_float.is_finite()
                && eb.val_float > 0.0
                && es.val_float > 0.0
            {
                let prod = eb.val_float * es.val_float;
                if prod > 1.0 + 1e-9 {
                    return Some(prod);
                }
                if prod < 1.0 - 1e-9 {
                    return None;
                }
            }
            let num = eb.val_n.load(words) * es.val_n.load(words);
            let den = eb.val_d.load(words) * es.val_d.load(words);
            if num > den {
                let prod = if !eb.val_exact_only
                    && !es.val_exact_only
                    && eb.val_float.is_finite()
                    && es.val_float.is_finite()
                {
                    eb.val_float * es.val_float
                } else {
                    fast_positive_ratio_float(&num, &den)
                };
                Some(prod)
            } else {
                None
            }
        };

        let edges_compatible = |a_idx: u32, b_idx: u32| -> bool {
            if a_idx == b_idx {
                return false;
            }
            let ai = a_idx as usize;
            let bi = b_idx as usize;
            let pa = edges[ai].pool;
            let pb = edges[bi].pool;
            if pa == pb {
                return false;
            }
            if self.extra_non_empty_slots == 0 {
                return true;
            }
            let ea = &self.extra_resources[ai];
            let eb = &self.extra_resources[bi];
            if ea.contains(&pb) || eb.contains(&pa) {
                return false;
            }
            for &r in ea {
                if eb.contains(&r) {
                    return false;
                }
            }
            true
        };

        struct TopBucket {
            direct: Vec<u32>,
            general: Vec<u32>,
        }

        let build_bucket = |side_is_buy: bool, tok: usize| -> TopBucket {
            let list = if side_is_buy {
                &self.all_in[tok]
            } else {
                &self.all_out[tok]
            };
            let mut direct_all: Vec<u32> = Vec::new();
            let mut general_all: Vec<u32> = Vec::new();
            for &eid in list {
                let idx = eid as usize;
                if !slot_active[idx] {
                    continue;
                }
                let e = &edges[idx];
                if !e.has_value {
                    continue;
                }
                let open_end = if side_is_buy { e.from } else { e.to } as usize;
                if open_end < tokens_len && is_funding[open_end] {
                    direct_all.push(eid);
                } else {
                    general_all.push(eid);
                }
            }
            direct_all.sort_by(|&a, &b| cmp_edge_val_desc(a, b));
            general_all.sort_by(|&a, &b| cmp_edge_val_desc(a, b));
            direct_all.truncate(ENDPOINT_BUCKET_DIRECT_LIMIT);

            let mut general: Vec<u32> = Vec::with_capacity(ENDPOINT_BUCKET_GENERAL_LIMIT);
            let mut per_neighbor: FxHashMap<u32, usize> = FxHashMap::default();
            for eid in general_all {
                if general.len() >= ENDPOINT_BUCKET_GENERAL_LIMIT {
                    break;
                }
                let e = &edges[eid as usize];
                let neighbor = if side_is_buy { e.from } else { e.to };
                let cnt = per_neighbor.entry(neighbor).or_insert(0);
                if *cnt >= ENDPOINT_BUCKET_PER_NEIGHBOR_LIMIT {
                    continue;
                }
                *cnt += 1;
                general.push(eid);
            }
            TopBucket {
                direct: direct_all,
                general,
            }
        };

        let mut sell_bucket_cache: FxHashMap<usize, TopBucket> = FxHashMap::default();
        let mut buy_bucket_cache: FxHashMap<usize, TopBucket> = FxHashMap::default();
        const SLACK: f64 = 1.0 - 1e-9;

        let mut pairs_by_token: Vec<WarmedTokenEndpointPairs> =
            Vec::with_capacity(hubs_to_warm.len());
        for &hub_tok in &hubs_to_warm {
            let t = hub_tok as usize;
            let mut pairs: Vec<(u32, u32, f64)> = Vec::new();

            // Outgoing edges `b: T -> C`, matched against best compatible sell `s: C -> Y`.
            for &b_id in &self.all_out[t] {
                let b_idx = b_id as usize;
                if !slot_active[b_idx] {
                    continue;
                }
                let eb = &edges[b_idx];
                if !eb.has_value {
                    continue;
                }
                let c = eb.to as usize;
                if c >= tokens_len {
                    continue;
                }
                let sell_bound = best_sell_val[c];
                if sell_bound <= 0.0 {
                    continue;
                }
                if !eb.val_exact_only
                    && eb.val_float.is_finite()
                    && eb.val_float > 0.0
                    && sell_bound.is_finite()
                    && eb.val_float * sell_bound < SLACK
                {
                    continue;
                }
                let bucket = sell_bucket_cache
                    .entry(c)
                    .or_insert_with(|| build_bucket(false, c));
                let mut matched_or_rejected = false;
                for list in [&bucket.direct, &bucket.general] {
                    for &s_id in list {
                        if !edges_compatible(b_id, s_id) {
                            continue;
                        }
                        if let Some(spread) = pair_positive_spread(b_id, s_id) {
                            pairs.push((b_id, s_id, spread));
                        }
                        matched_or_rejected = true;
                        break;
                    }
                    if matched_or_rejected {
                        break;
                    }
                }
            }

            // Incoming edges `s: C -> T`, matched against best compatible buy `b: X -> C`.
            for &s_id in &self.all_in[t] {
                let s_idx = s_id as usize;
                if !slot_active[s_idx] {
                    continue;
                }
                let es = &edges[s_idx];
                if !es.has_value {
                    continue;
                }
                let c = es.from as usize;
                if c >= tokens_len {
                    continue;
                }
                let buy_bound = best_buy_val[c];
                if buy_bound <= 0.0 {
                    continue;
                }
                if !es.val_exact_only
                    && es.val_float.is_finite()
                    && es.val_float > 0.0
                    && buy_bound.is_finite()
                    && es.val_float * buy_bound < SLACK
                {
                    continue;
                }
                let bucket = buy_bucket_cache
                    .entry(c)
                    .or_insert_with(|| build_bucket(true, c));
                let mut matched_or_rejected = false;
                for list in [&bucket.direct, &bucket.general] {
                    for &b_id in list {
                        if !edges_compatible(b_id, s_id) {
                            continue;
                        }
                        if let Some(spread) = pair_positive_spread(b_id, s_id) {
                            pairs.push((b_id, s_id, spread));
                        }
                        matched_or_rejected = true;
                        break;
                    }
                    if matched_or_rejected {
                        break;
                    }
                }
            }

            pairs.sort_by(|a, b| {
                b.2.partial_cmp(&a.2)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.0.cmp(&b.0))
                    .then_with(|| a.1.cmp(&b.1))
            });
            pairs.truncate(limit);

            let mut buy_slots = Vec::with_capacity(pairs.len());
            let mut sell_slots = Vec::with_capacity(pairs.len());
            let mut spreads = Vec::with_capacity(pairs.len());
            for (b, s, sp) in pairs {
                buy_slots.push(b);
                sell_slots.push(s);
                spreads.push(sp);
            }
            pairs_by_token.push(WarmedTokenEndpointPairs {
                token: hub_tok,
                buy_slots,
                sell_slots,
                spreads,
            });
        }

        let res = EndpointPrewarmResult {
            base_revision: self.base_revision,
            warmed_tokens: pairs_by_token.len() as u32,
            liquidity_hubs,
            pairs_by_token,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
        };
        if let Ok(mut guard) = self.endpoint_signals_cache.write() {
            *guard = Some(CachedEndpointPrewarm {
                base_revision: self.base_revision,
                max_tokens,
                funding_key,
                max_pairs_per_token: limit,
                result: res.clone(),
            });
        }
        Ok(res)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    struct OwnedCompact {
        from: Vec<u32>,
        to: Vec<u32>,
        pool: Vec<u32>,
        has_value: Vec<u8>,
        val_float: Vec<f64>,
        quote_float: Vec<f64>,
        words: Vec<u32>,
        offsets: Vec<u32>,
        token_names: Vec<String>,
        pools_len: u32,
        signal_buys: Vec<u32>,
        signal_sells: Vec<u32>,
        funding: Vec<u32>,
        hop: f64,
        threads: u32,
    }

    impl OwnedCompact {
        fn new(
            edges: &[(u32, u32, u32, u32, u32, Option<(u32, u32)>)],
            token_names: &[&str],
            pools_len: u32,
            sigs: &[(u32, u32)],
            funding: &[u32],
            hop: f64,
            threads: u32,
        ) -> Self {
            let word_specs: Vec<_> = edges.iter().map(|e| (e.3, e.4, e.5)).collect();
            let (words, offsets) = pack_u32_words(&word_specs);
            Self {
                from: edges.iter().map(|e| e.0).collect(),
                to: edges.iter().map(|e| e.1).collect(),
                pool: edges.iter().map(|e| e.2).collect(),
                has_value: edges.iter().map(|e| u8::from(e.5.is_some())).collect(),
                val_float: edges
                    .iter()
                    .map(|e| match e.5 {
                        Some((n, d)) => n as f64 / d as f64,
                        None => 1.0,
                    })
                    .collect(),
                quote_float: edges.iter().map(|e| e.3 as f64 / e.4 as f64).collect(),
                words,
                offsets,
                token_names: token_names.iter().map(|s| (*s).to_owned()).collect(),
                pools_len,
                signal_buys: sigs.iter().map(|s| s.0).collect(),
                signal_sells: sigs.iter().map(|s| s.1).collect(),
                funding: funding.to_vec(),
                hop,
                threads,
            }
        }

        fn as_slices(&self) -> CompactJointSlices<'_> {
            CompactJointSlices {
                from: &self.from,
                to: &self.to,
                pool: &self.pool,
                has_value: &self.has_value,
                val_float: &self.val_float,
                quote_float: &self.quote_float,
                bigint_words: &self.words,
                bigint_offsets: &self.offsets,
                token_names: self.token_names.clone(),
                pools_len: self.pools_len,
                signal_buys: &self.signal_buys,
                signal_sells: &self.signal_sells,
                funding_tokens: &self.funding,
                funding_empty: self.funding.is_empty(),
                min_spread_bps: 10.0,
                max_hops: 4.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: true,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 100.0,
                hop_tokens_per_step: self.hop,
                deadline_at_ms: f64::INFINITY,
                threads: self.threads,
                memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
                extra_resource_offsets: None,
                extra_resource_pools: None,
                is_protocol: None,
            }
        }
    }

    #[test]
    fn session_incremental_deltas_and_seed_chunks_match_one_shot_bit_for_bit() {
        let tokens = ["f", "a", "b", "c", "d", "e"];
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = vec![
            (0, 1, 0, 105, 100, Some((105, 100))),
            (1, 2, 1, 104, 100, Some((104, 100))),
            (2, 0, 2, 103, 100, Some((103, 100))),
            (0, 3, 3, 102, 100, Some((102, 100))),
            (3, 2, 4, 106, 100, Some((106, 100))),
            (1, 4, 5, 101, 100, Some((101, 100))),
            (4, 0, 6, 108, 100, Some((108, 100))),
            (0, 5, 7, 99, 100, Some((99, 100))),
            (5, 0, 8, 115, 100, Some((115, 100))),
            (2, 3, 9, 101, 100, Some((101, 100))),
            (3, 0, 10, 107, 100, Some((107, 100))),
            (4, 2, 11, 103, 100, None),
        ];
        let sigs = vec![(2, 0), (6, 0), (8, 0), (10, 0), (2, 3), (6, 3), (10, 3), (8, 7)];
        let funding = [0u32, 1, 2];

        let mut session = JointSessionState::new();
        for threads in [1u32, 4] {
            let owned_exp = OwnedCompact::new(&edges, &tokens, 12, &sigs, &funding, 2.0, 1);
            let mut expected = Vec::new();
            let exp_stats = enumerate_joint_compact_slices(owned_exp.as_slices(), |path, n, d| {
                expected.push((path.to_vec(), n.clone(), d.clone()));
                Ok(())
            })
            .unwrap();
            let owned_act = OwnedCompact::new(&edges, &tokens, 12, &sigs, &funding, 2.0, threads);
            let mut actual = Vec::new();
            let act_stats = session
                .reset_and_enumerate_slices(owned_act.as_slices(), |path, n, d| {
                    actual.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                })
                .unwrap();
            assert_eq!(actual, expected);
            assert_eq!(act_stats, exp_stats);
        }

        let mutations: Vec<(Vec<(usize, (u32, u32, u32, u32, u32, Option<(u32, u32)>))>, f64)> = vec![
            (
                vec![
                    (0, (0, 1, 0, 112, 100, Some((112, 100)))),
                    (7, (0, 5, 7, 109, 100, Some((109, 100)))),
                    (11, (4, 2, 11, 110, 100, Some((110, 100)))),
                ],
                2.0,
            ),
            (
                vec![
                    (5, (1, 3, 5, 107, 100, Some((107, 100)))),
                    (1, (1, 2, 1, 95, 100, None)),
                ],
                2.0,
            ),
            (
                vec![(2, (2, 0, 2, 120, 100, Some((120, 100))))],
                3.0,
            ),
            (vec![], 0.0),
        ];

        let sig_buys: Vec<u32> = sigs.iter().map(|s| s.0).collect();
        let sig_sells: Vec<u32> = sigs.iter().map(|s| s.1).collect();
        for (updates, hop) in mutations {
            let mut d_indices = Vec::new();
            let mut d_from = Vec::new();
            let mut d_to = Vec::new();
            let mut d_pool = Vec::new();
            let mut d_has_val = Vec::new();
            let mut d_val_f = Vec::new();
            let mut d_q_f = Vec::new();
            let mut word_specs = Vec::new();
            for (idx, e) in updates {
                edges[idx] = e;
                d_indices.push(idx as u32);
                d_from.push(e.0);
                d_to.push(e.1);
                d_pool.push(e.2);
                d_has_val.push(u8::from(e.5.is_some()));
                d_val_f.push(match e.5 {
                    Some((n, d)) => n as f64 / d as f64,
                    None => 1.0,
                });
                d_q_f.push(e.3 as f64 / e.4 as f64);
                word_specs.push((e.3, e.4, e.5));
            }
            let (words, offsets) = pack_u32_words(&word_specs);
            let delta = CompactJointDeltaSlices {
                indices: &d_indices,
                from: &d_from,
                to: &d_to,
                pool: &d_pool,
                has_value: &d_has_val,
                val_float: &d_val_f,
                quote_float: &d_q_f,
                bigint_words: &words,
                bigint_offsets: &offsets,
                new_token_names: Vec::new(),
                pools_len: 12,
                signal_buys: &sig_buys,
                signal_sells: &sig_sells,
                funding_tokens: &funding,
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: true,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 100.0,
                hop_tokens_per_step: hop,
                deadline_at_ms: f64::INFINITY,
                threads: 4,
                memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
                removed_indices: None,
                value_only: None,
                slot_orders: None,
                slots_len: None,
                extra_resource_offsets: None,
                extra_resource_pools: None,
                is_protocol: None,
            };

            let owned_exp = OwnedCompact::new(&edges, &tokens, 12, &sigs, &funding, hop, 1);
            let mut expected = Vec::new();
            let exp_stats = enumerate_joint_compact_slices(owned_exp.as_slices(), |path, n, d| {
                expected.push((path.to_vec(), n.clone(), d.clone()));
                Ok(())
            })
            .unwrap();
            let mut actual = Vec::new();
            let act_stats = session
                .update_and_enumerate_slices(delta, |path, n, d| {
                    actual.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                })
                .unwrap();
            assert_eq!(actual, expected);
            assert_eq!(act_stats, exp_stats);
        }
    }

    #[test]
    fn session_slot_delta_add_remove_and_value_only_match_one_shot_bit_for_bit() {
        let tokens = ["t0", "t1", "t2", "t3", "t4"];
        let funding = [0u32, 1, 2];
        // Active edges with logical order matching `live_order`.
        let mut edges: Vec<(u32, u32, u32, u32, u32, Option<(u32, u32)>)> = vec![
            (0, 1, 0, 105, 100, Some((105, 100))),
            (0, 2, 1, 102, 100, Some((102, 100))),
            (1, 2, 2, 106, 100, Some((106, 100))),
            (1, 3, 3, 101, 100, Some((101, 100))),
            (2, 0, 4, 108, 100, Some((108, 100))),
            (2, 3, 5, 104, 100, Some((104, 100))),
            (3, 0, 6, 107, 100, Some((107, 100))),
            (3, 1, 7, 103, 100, Some((103, 100))),
        ];
        let mut session = JointSessionState::new();
        let initial_sigs = vec![(0u32, 2u32), (2, 4), (4, 0), (5, 6)];
        let init = OwnedCompact::new(&edges, &tokens, 16, &initial_sigs, &funding, 2.0, 2);
        session
            .reset_and_enumerate_slices(init.as_slices(), |_, _, _| Ok(()))
            .unwrap();

        // Step 1: remove slot 1 & slot 3, value-only update slot 0 & slot 4, add new slot 8 between slot 0 & slot 2.
        let slot0_order = SLOT_ORDER_STEP;
        let slot2_order = 3 * SLOT_ORDER_STEP;
        let mid_order = (slot0_order + slot2_order) / 2;
        let new_edge = (0u32, 3u32, 8u32, 110u32, 100u32, Some((110u32, 100u32)));
        // Update value-only on slot 0 (val 109/100) and slot 4 (val 112/100)
        edges[0].5 = Some((109, 100));
        edges[4].5 = Some((112, 100));

        // Pack delta: [slot 0 (value_only), slot 4 (value_only), slot 8 (new)]
        let d_indices = [0u32, 4, 8];
        let d_from = [0u32, 0, new_edge.0];
        let d_to = [0u32, 0, new_edge.1];
        let d_pool = [0u32, 0, new_edge.2];
        let d_has_val = [1u8, 1, 1];
        let d_val_f = [109.0 / 100.0, 112.0 / 100.0, 110.0 / 100.0];
        let d_q_f = [0.0, 0.0, 110.0 / 100.0];
        let d_val_only = [1u8, 1, 0];
        let d_orders = [slot0_order as f64, (5 * SLOT_ORDER_STEP) as f64, mid_order as f64];
        let removed = [1u32, 3];

        let mut words = Vec::new();
        let mut offsets = vec![0u32];
        // item 0 (value_only): empty rate_n, empty rate_d, val_n=109, val_d=100
        offsets.push(0);
        offsets.push(0);
        words.push(109);
        offsets.push(words.len() as u32);
        words.push(100);
        offsets.push(words.len() as u32);
        // item 1 (value_only): empty rate_n, empty rate_d, val_n=112, val_d=100
        let c = words.len() as u32;
        offsets.push(c);
        offsets.push(c);
        words.push(112);
        offsets.push(words.len() as u32);
        words.push(100);
        offsets.push(words.len() as u32);
        // item 2 (new): rate_n=110, rate_d=100, val_n=110, val_d=100
        words.push(110);
        offsets.push(words.len() as u32);
        words.push(100);
        offsets.push(words.len() as u32);
        words.push(110);
        offsets.push(words.len() as u32);
        words.push(100);
        offsets.push(words.len() as u32);

        // Live order after step 1: slots [0, 8, 2, 4, 5, 6, 7]
        let live_slots = [0usize, 8, 2, 4, 5, 6, 7];
        let live_edges: Vec<_> = live_slots
            .iter()
            .map(|&s| if s == 8 { new_edge } else { edges[s] })
            .collect();
        let slot_to_pos = |slot: usize| live_slots.iter().position(|&s| s == slot).unwrap() as u32;
        let step1_sigs_slots = [(0u32, 2u32), (8, 6), (2, 4), (4, 0), (5, 6)];
        let step1_sigs_pos: Vec<(u32, u32)> = step1_sigs_slots
            .iter()
            .map(|&(b, s)| (slot_to_pos(b as usize), slot_to_pos(s as usize)))
            .collect();
        let sig_buys: Vec<u32> = step1_sigs_slots.iter().map(|s| s.0).collect();
        let sig_sells: Vec<u32> = step1_sigs_slots.iter().map(|s| s.1).collect();

        let owned_exp = OwnedCompact::new(&live_edges, &tokens, 16, &step1_sigs_pos, &funding, 2.0, 1);
        let mut expected = Vec::new();
        let exp_stats = enumerate_joint_compact_slices(owned_exp.as_slices(), |path, n, d| {
            expected.push((path.to_vec(), n.clone(), d.clone()));
            Ok(())
        })
        .unwrap();

        let delta = CompactJointDeltaSlices {
            indices: &d_indices,
            from: &d_from,
            to: &d_to,
            pool: &d_pool,
            has_value: &d_has_val,
            val_float: &d_val_f,
            quote_float: &d_q_f,
            bigint_words: &words,
            bigint_offsets: &offsets,
            new_token_names: Vec::new(),
            pools_len: 16,
            signal_buys: &sig_buys,
            signal_sells: &sig_sells,
            funding_tokens: &funding,
            funding_empty: false,
            min_spread_bps: 10.0,
            max_hops: 4.0,
            allow_repeated_pools: false,
            allow_repeated_tokens: true,
            prefix_pruning_enabled: true,
            max_prefix_drawdown_bps: 100.0,
            hop_tokens_per_step: 2.0,
            deadline_at_ms: f64::INFINITY,
            threads: 4,
            memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
            removed_indices: Some(&removed),
            value_only: Some(&d_val_only),
            slot_orders: Some(&d_orders),
            slots_len: Some(9),
            extra_resource_offsets: None,
            extra_resource_pools: None,
            is_protocol: None,
        };
        let mut actual = Vec::new();
        let act_stats = session
            .update_and_enumerate_slices(delta, |slots, n, d| {
                let mapped: Vec<usize> = slots.iter().map(|&s| slot_to_pos(s) as usize).collect();
                actual.push((mapped, n.clone(), d.clone()));
                Ok(())
            })
            .unwrap();
        assert_eq!(actual, expected);
        assert_eq!(act_stats, exp_stats);

        // Step 2: reuse freed slot 1 with a new edge placed at the very end (order > slot 7).
        let slot7_order = 8 * SLOT_ORDER_STEP;
        let tail_order = slot7_order + SLOT_ORDER_STEP;
        let reused_edge = (2u32, 1u32, 9u32, 109u32, 100u32, Some((109u32, 100u32)));
        let (w2, o2) = pack_u32_words(&[(reused_edge.3, reused_edge.4, reused_edge.5)]);
        let live_slots2 = [0usize, 8, 2, 4, 5, 6, 7, 1];
        let live_edges2: Vec<_> = live_slots2
            .iter()
            .map(|&s| if s == 8 { new_edge } else if s == 1 { reused_edge } else { edges[s] })
            .collect();
        let slot_to_pos2 = |slot: usize| live_slots2.iter().position(|&s| s == slot).unwrap() as u32;
        let step2_sigs_slots = [(0u32, 2u32), (8, 6), (1, 2), (2, 1), (4, 0)];
        let step2_sigs_pos: Vec<(u32, u32)> = step2_sigs_slots
            .iter()
            .map(|&(b, s)| (slot_to_pos2(b as usize), slot_to_pos2(s as usize)))
            .collect();
        let owned_exp2 = OwnedCompact::new(&live_edges2, &tokens, 16, &step2_sigs_pos, &funding, 2.0, 1);
        let mut expected2 = Vec::new();
        let exp_stats2 = enumerate_joint_compact_slices(owned_exp2.as_slices(), |path, n, d| {
            expected2.push((path.to_vec(), n.clone(), d.clone()));
            Ok(())
        })
        .unwrap();
        let sb2: Vec<u32> = step2_sigs_slots.iter().map(|s| s.0).collect();
        let ss2: Vec<u32> = step2_sigs_slots.iter().map(|s| s.1).collect();
        let delta2 = CompactJointDeltaSlices {
            indices: &[1],
            from: &[reused_edge.0],
            to: &[reused_edge.1],
            pool: &[reused_edge.2],
            has_value: &[1],
            val_float: &[109.0 / 100.0],
            quote_float: &[109.0 / 100.0],
            bigint_words: &w2,
            bigint_offsets: &o2,
            new_token_names: Vec::new(),
            pools_len: 16,
            signal_buys: &sb2,
            signal_sells: &ss2,
            funding_tokens: &funding,
            funding_empty: false,
            min_spread_bps: 10.0,
            max_hops: 4.0,
            allow_repeated_pools: false,
            allow_repeated_tokens: true,
            prefix_pruning_enabled: true,
            max_prefix_drawdown_bps: 100.0,
            hop_tokens_per_step: 2.0,
            deadline_at_ms: f64::INFINITY,
            threads: 4,
            memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
            removed_indices: None,
            value_only: Some(&[0]),
            slot_orders: Some(&[tail_order as f64]),
            slots_len: None,
            extra_resource_offsets: None,
            extra_resource_pools: None,
            is_protocol: None,
        };
        let mut actual2 = Vec::new();
        let act_stats2 = session
            .update_and_enumerate_slices(delta2, |slots, n, d| {
                let mapped: Vec<usize> = slots.iter().map(|&s| slot_to_pos2(s) as usize).collect();
                actual2.push((mapped, n.clone(), d.clone()));
                Ok(())
            })
            .unwrap();
        assert_eq!(actual2, expected2);
        assert_eq!(act_stats2, exp_stats2);
    }

    #[test]
    fn read_only_overlay_matches_full_reset_and_leaves_base_session_untouched() {
        // 5 tokens: 0(WETH), 1(A), 2(B), 3(C), 4(D)
        // hop_tokens_per_step = 2 forces top-K neighbor promotion/eviction when overlay boosts an edge!
        let tokens = ["0", "1", "2", "3", "4"];
        let base_edges = vec![
            (0u32, 1u32, 0u32, 100u32, 100u32, Some((100u32, 100u32))), // 0: WETH->A (rate 1.00)
            (1, 2, 1, 100, 100, Some((100, 100))),                       // 1: A->B (rate 1.00)
            (2, 0, 2, 101, 100, Some((101, 100))),                       // 2: B->WETH (rate 1.01)
            (0, 3, 3, 98, 100, Some((98, 100))),                         // 3: WETH->C (rate 0.98)
            (3, 0, 4, 99, 100, Some((99, 100))),                         // 4: C->WETH (rate 0.99)
            (0, 4, 5, 95, 100, Some((95, 100))),                         // 5: WETH->D (initially evicted from top-2 out of 0!)
            (4, 2, 6, 100, 100, Some((100, 100))),                       // 6: D->B (rate 1.00)
            (1, 0, 7, 99, 100, Some((99, 100))),                         // 7: A->WETH (rate 0.99)
        ];
        let funding = [0u32];
        let base_sigs = [(2u32, 0u32)];

        // Initialize base session with hop_tokens_per_step = 2.
        let owned_base = OwnedCompact::new(&base_edges, &tokens, 8, &base_sigs, &funding, 2.0, 1);
        let mut session = JointSessionState::new();
        let mut base_cycles_before = Vec::new();
        let base_stats_before = session
            .reset_and_enumerate_slices(owned_base.as_slices(), |path, n, d| {
                base_cycles_before.push((path.to_vec(), n.clone(), d.clone()));
                Ok(())
            })
            .unwrap();

        // Victim moves pool 5 (edge 5: WETH->D) from 0.95 -> 1.12 (promotes D into top-2 out of WETH,
        // evicting C!) and moves pool 2 (edge 2: B->WETH) from 1.01 -> 1.05.
        let mut overlaid_edges = base_edges.clone();
        overlaid_edges[5] = (0, 4, 5, 112, 100, Some((112, 100)));
        overlaid_edges[2] = (2, 0, 2, 105, 100, Some((105, 100)));
        let ov_sigs = [(2u32, 5u32), (2u32, 0u32)];

        for &threads in &[1u32, 4u32] {
            let owned_expected =
                OwnedCompact::new(&overlaid_edges, &tokens, 8, &ov_sigs, &funding, 2.0, threads);
            let mut expected = Vec::new();
            let exp_stats = enumerate_joint_compact_slices(owned_expected.as_slices(), |path, n, d| {
                expected.push((path.to_vec(), n.clone(), d.clone()));
                Ok(())
            })
            .unwrap();
            assert!(!expected.is_empty(), "overlay must surface new profitable backrun cycles");

            let (ov_words, ov_offsets) = pack_u32_words(&[
                (112, 100, Some((112, 100))),
                (105, 100, Some((105, 100))),
            ]);
            let sig_buys: Vec<u32> = ov_sigs.iter().map(|s| s.0).collect();
            let sig_sells: Vec<u32> = ov_sigs.iter().map(|s| s.1).collect();
            let ov_slices = CompactJointOverlaySlices {
                indices: &[5, 2],
                has_value: &[1, 1],
                val_float: &[1.12, 1.05],
                quote_float: &[1.12, 1.05],
                bigint_words: &ov_words,
                bigint_offsets: &ov_offsets,
                signal_buys: &sig_buys,
                signal_sells: &sig_sells,
                funding_tokens: &funding,
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: true,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 100.0,
                hop_tokens_per_step: 2.0,
                deadline_at_ms: f64::INFINITY,
                threads,
                memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
                max_results: None,
                require_overlay_edge: false,
                overlay_role_mask: None,
                required_role_mask: 0, cancel_flag: None,
            };
            let mut actual = Vec::new();
            let act_stats = session
                .enumerate_with_overlay_slices(ov_slices, |path, n, d| {
                    actual.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                })
                .unwrap();
            assert_eq!(actual, expected);
            assert_eq!(act_stats, exp_stats);
        }

        // Verify base session is 100% untouched after overlay calls (empty overlay == exact base state).
        let base_sb: Vec<u32> = base_sigs.iter().map(|s| s.0).collect();
        let base_ss: Vec<u32> = base_sigs.iter().map(|s| s.1).collect();
        let empty_offsets = [0u32];
        let mut base_cycles_after = Vec::new();
        let base_stats_after = session
            .enumerate_with_overlay_slices(
                CompactJointOverlaySlices {
                    indices: &[],
                    has_value: &[],
                    val_float: &[],
                    quote_float: &[],
                    bigint_words: &[],
                    bigint_offsets: &empty_offsets,
                    signal_buys: &base_sb,
                    signal_sells: &base_ss,
                    funding_tokens: &funding,
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: true,
                    allow_protocol_repeats: false,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 2.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
                    max_results: None,
                    require_overlay_edge: false,
                    overlay_role_mask: None,
                    required_role_mask: 0, cancel_flag: None,
                },
                |path, n, d| {
                    base_cycles_after.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(base_cycles_after, base_cycles_before);
        assert_eq!(base_stats_after, base_stats_before);
    }

    #[test]
    fn composite_extra_resources_prevent_self_collision_before_max_results() {
        // Tokens: 0(WETH), 1(USDC), 2(DAI)
        // Edge 0 (pool 0, MetaPool): WETH -> USDC (rate 1.20) with extra resource [pool 1 (base_pool)]
        // Edge 1 (pool 1, base_pool): USDC -> WETH (rate 1.20) -> 2-hop self-collision (+4400 bps fake spread!)
        // Edge 2 (pool 2, clean UniV3): USDC -> DAI (rate 1.00)
        // Edge 3 (pool 3, clean Curve): DAI -> WETH (rate 0.90) -> [0, 2, 3] is genuine +800 bps!
        // Edge 4 (pool 1, base_pool DAI->WETH): DAI -> WETH (rate 1.15) -> [0, 2, 4] also collides on pool 1 (+3800 bps fake!)
        let tokens = ["WETH", "USDC", "DAI"];
        let base_edges = vec![
            (0u32, 1u32, 0u32, 120u32, 100u32, Some((120u32, 100u32))),
            (1, 0, 1, 120, 100, Some((120, 100))),
            (1, 2, 2, 100, 100, Some((100, 100))),
            (2, 0, 3, 90, 100, Some((90, 100))),
            (2, 0, 1, 115, 100, Some((115, 100))),
        ];
        let sigs = [(1u32, 0u32), (3u32, 0u32), (4u32, 0u32)];
        let funding = [0u32];
        let owned = OwnedCompact::new(&base_edges, &tokens, 4, &sigs, &funding, 0.0, 2);

        // Edge 0 touches extra resource pool 1; edges 1..4 have no extra resources.
        let extra_offsets = [0u32, 1, 1, 1, 1, 1];
        let extra_pools = [1u32];

        let mut slices = owned.as_slices();
        slices.extra_resource_offsets = Some(&extra_offsets);
        slices.extra_resource_pools = Some(&extra_pools);

        let mut one_shot_cycles = Vec::new();
        enumerate_joint_compact_slices(slices, |path, _, _| {
            one_shot_cycles.push(path.to_vec());
            Ok(())
        })
        .unwrap();
        // Both [0, 1] (2-hop seed collision) and [0, 2, 4] (3-hop traversal collision) MUST be blocked!
        assert_eq!(one_shot_cycles, vec![vec![0usize, 2, 3]]);

        // Verify session + overlay with max_results = 1 does NOT let fake +4400/+3800 bps cycles evict [0, 2, 3]!
        let mut session = JointSessionState::new();
        let mut reset_slices = owned.as_slices();
        reset_slices.extra_resource_offsets = Some(&extra_offsets);
        reset_slices.extra_resource_pools = Some(&extra_pools);
        let mut session_cycles = Vec::new();
        session
            .reset_and_enumerate_slices(reset_slices, |path, _, _| {
                session_cycles.push(path.to_vec());
                Ok(())
            })
            .unwrap();
        assert_eq!(session_cycles, vec![vec![0usize, 2, 3]]);

        let (ov_words, ov_offsets) = pack_u32_words(&[(125, 100, Some((125, 100)))]);
        let sig_buys = [1u32, 3, 4];
        let sig_sells = [0u32, 0, 0];
        let mut overlay_cycles = Vec::new();
        session
            .enumerate_with_overlay_slices(
                CompactJointOverlaySlices {
                    indices: &[0],
                    has_value: &[1],
                    val_float: &[1.25],
                    quote_float: &[1.25],
                    bigint_words: &ov_words,
                    bigint_offsets: &ov_offsets,
                    signal_buys: &sig_buys,
                    signal_sells: &sig_sells,
                    funding_tokens: &funding,
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: true,
                    allow_protocol_repeats: false,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 2000.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
                    max_results: Some(1),
                    require_overlay_edge: false,
                    overlay_role_mask: None,
                    required_role_mask: 0, cancel_flag: None,
                },
                |path, _, _| {
                    overlay_cycles.push(path.to_vec());
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(overlay_cycles, vec![vec![0usize, 2, 3]]);
    }

    #[test]
    fn require_overlay_edge_prevents_non_overlay_cycles_from_evicting_victim_cycle() {
        // Tokens: 0(WETH), 1(USDC)
        // Base graph has 4 high-spread non-overlay cycles (pools 0..7):
        //   buy (0, 1) rate 1.00, sells (1, 0) rates 1.50, 1.40, 1.30, 1.20 -> +5000..+2000 bps
        // Plus one lower-spread victim cycle using overlay edge 8 (WETH->USDC pool 8, base 0.90, overlaid 1.05)
        // paired with edge 9 (USDC->WETH pool 9, rate 1.00) -> +500 bps.
        let tokens = ["WETH", "USDC"];
        let base_edges = vec![
            (0u32, 1u32, 0u32, 100u32, 100u32, Some((100u32, 100u32))),
            (1, 0, 1, 150, 100, Some((150, 100))),
            (1, 0, 2, 140, 100, Some((140, 100))),
            (1, 0, 3, 130, 100, Some((130, 100))),
            (1, 0, 4, 120, 100, Some((120, 100))),
            (0, 1, 5, 100, 100, Some((100, 100))),
            (0, 1, 6, 100, 100, Some((100, 100))),
            (0, 1, 7, 100, 100, Some((100, 100))),
            (0, 1, 8, 90, 100, Some((90, 100))),
            (1, 0, 9, 100, 100, Some((100, 100))),
        ];
        let sigs = [(1u32, 0u32), (2, 5), (3, 6), (4, 7), (9, 8)];
        let funding = [0u32];
        let owned = OwnedCompact::new(&base_edges, &tokens, 10, &sigs, &funding, 0.0, 1);

        let mut session = JointSessionState::new();
        session
            .reset_and_enumerate_slices(owned.as_slices(), |_, _, _| Ok(()))
            .unwrap();

        let (ov_words, ov_offsets) = pack_u32_words(&[(105, 100, Some((105, 100)))]);
        let sig_buys: Vec<u32> = sigs.iter().map(|s| s.0).collect();
        let sig_sells: Vec<u32> = sigs.iter().map(|s| s.1).collect();

        // Without require_overlay_edge, max_results=2 is filled by the top +5000/+4000 bps non-overlay cycles.
        let mut unfiltered = Vec::new();
        session
            .enumerate_with_overlay_slices(
                CompactJointOverlaySlices {
                    indices: &[8],
                    has_value: &[1],
                    val_float: &[1.05],
                    quote_float: &[1.05],
                    bigint_words: &ov_words,
                    bigint_offsets: &ov_offsets,
                    signal_buys: &sig_buys,
                    signal_sells: &sig_sells,
                    funding_tokens: &funding,
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: false,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 2000.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
                    max_results: Some(2),
                    require_overlay_edge: false,
                    overlay_role_mask: None,
                    required_role_mask: 0, cancel_flag: None,
                },
                |path, _, _| {
                    unfiltered.push(path.to_vec());
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(unfiltered.len(), 2);
        assert!(unfiltered.iter().all(|p| !p.contains(&8)));

        // With require_overlay_edge=true and max_results=2, non-overlay cycles are rejected before admission
        // so the lower-spread overlay cycle [8, 1] / [8, 9] is retained!
        let mut filtered = Vec::new();
        session
            .enumerate_with_overlay_slices(
                CompactJointOverlaySlices {
                    indices: &[8],
                    has_value: &[1],
                    val_float: &[1.05],
                    quote_float: &[1.05],
                    bigint_words: &ov_words,
                    bigint_offsets: &ov_offsets,
                    signal_buys: &sig_buys,
                    signal_sells: &sig_sells,
                    funding_tokens: &funding,
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: false,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 2000.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
                    max_results: Some(2),
                    require_overlay_edge: true,
                    overlay_role_mask: None,
                    required_role_mask: 0, cancel_flag: None,
                },
                |path, _, _| {
                    filtered.push(path.to_vec());
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(filtered, vec![vec![8usize, 9]]);
    }

    #[test]
    fn required_dual_role_mask_retains_33rd_hybrid_cycle_and_protects_same_pool_set() {
        // Tokens: 0(WETH), 1(USDC)
        // Slot 0: active victim buy edge WETH -> USDC (pool 0, rate 1.10, role = 1)
        // Slots 1..=32: 32 pure base sell edges USDC -> WETH (pools 1..=32, rates 1.50..=1.19 -> high spread, role = 0)
        // Slot 33: PropAMM passive sell edge USDC -> WETH (pool 33, dormant in base 0.50, overlaid 1.00 -> +1000 bps, role = 2)
        // Slot 34: higher-spread base sell edge on SAME pool 33 (rate 1.60, role = 0) to prove same-pool-set competition
        //          cannot overwrite the dual-role path [0, 33] with single-role [0, 34]!
        // Slot 35: pure PropAMM buy edge WETH -> USDC (pool 35, overlaid 1.30, role = 2) so [35, 33] has role 2 only (no victim)!
        let tokens = ["WETH", "USDC"];
        let mut base_edges = Vec::new();
        // Slot 0 (victim buy)
        base_edges.push((0u32, 1u32, 0u32, 90u32, 100u32, Some((90u32, 100u32))));
        // Slots 1..=32 (32 higher-spread base sells)
        for i in 1..=32u32 {
            let rate = 151 - i; // 150 down to 119
            base_edges.push((1, 0, i, rate, 100, Some((rate, 100))));
        }
        // Slot 33 (PropAMM passive sell on pool 33)
        base_edges.push((1, 0, 33, 50, 100, Some((50, 100))));
        // Slot 34 (same pool 33, higher base rate 1.60, non-PropAMM)
        base_edges.push((1, 0, 33, 160, 100, Some((160, 100))));
        // Slot 35 (PropAMM buy on pool 35)
        base_edges.push((0, 1, 35, 50, 100, Some((50, 100))));

        let mut sigs = Vec::new();
        for s in 1..=34u32 {
            sigs.push((s, 0u32));
        }
        sigs.push((33u32, 35u32)); // pure PropAMM [35, 33]
        let funding = [0u32];
        let owned = OwnedCompact::new(&base_edges, &tokens, 36, &sigs, &funding, 0.0, 1);

        let mut session = JointSessionState::new();
        session
            .reset_and_enumerate_slices(owned.as_slices(), |_, _, _| Ok(()))
            .unwrap();

        // Overlay slots: 0 (role 1, rate 1.10), 33 (role 2, rate 1.00), 35 (role 2, rate 1.30)
        let (ov_words, ov_offsets) = pack_u32_words(&[
            (110, 100, Some((110, 100))),
            (100, 100, Some((100, 100))),
            (130, 100, Some((130, 100))),
        ]);
        let sig_buys: Vec<u32> = sigs.iter().map(|s| s.0).collect();
        let sig_sells: Vec<u32> = sigs.iter().map(|s| s.1).collect();

        // 1. Without dual-role mask (`require_overlay_edge=true` only, `max_results=4`), the 32 higher-spread
        //    pure-victim cycles + pure PropAMM cycle completely evict [0, 33]!
        let mut without_roles = Vec::new();
        session
            .enumerate_with_overlay_slices(
                CompactJointOverlaySlices {
                    indices: &[0, 33, 35],
                    has_value: &[1, 1, 1],
                    val_float: &[1.10, 1.00, 1.30],
                    quote_float: &[1.10, 1.00, 1.30],
                    bigint_words: &ov_words,
                    bigint_offsets: &ov_offsets,
                    signal_buys: &sig_buys,
                    signal_sells: &sig_sells,
                    funding_tokens: &funding,
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: false,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 2000.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
                    max_results: Some(4),
                    require_overlay_edge: true,
                    overlay_role_mask: None,
                    required_role_mask: 0, cancel_flag: None,
                },
                |path, _, _| {
                    without_roles.push(path.to_vec());
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(without_roles.len(), 4);
        assert!(
            !without_roles.contains(&vec![0usize, 33]),
            "32+1 baseline confirms [0, 33] is evicted without pre-cap dual-role filter"
        );

        // 2. With `overlay_role_mask: Some(&[1, 2, 2])` and `required_role_mask: 3` (both capped and uncapped):
        //    ONLY the hybrid [victim(0) + PropAMM(33)] cycle passes!
        for max_res in [Some(4), Some(1), None] {
            let mut dual_role_cycles = Vec::new();
            session
                .enumerate_with_overlay_slices(
                    CompactJointOverlaySlices {
                        indices: &[0, 33, 35],
                        has_value: &[1, 1, 1],
                        val_float: &[1.10, 1.00, 1.30],
                        quote_float: &[1.10, 1.00, 1.30],
                        bigint_words: &ov_words,
                        bigint_offsets: &ov_offsets,
                        signal_buys: &sig_buys,
                        signal_sells: &sig_sells,
                        funding_tokens: &funding,
                        funding_empty: false,
                        min_spread_bps: 10.0,
                        max_hops: 4.0,
                        allow_repeated_pools: false,
                        allow_repeated_tokens: false,
                        allow_protocol_repeats: false,
                        prefix_pruning_enabled: true,
                        max_prefix_drawdown_bps: 2000.0,
                        hop_tokens_per_step: 0.0,
                        deadline_at_ms: f64::INFINITY,
                        threads: 1,
                        memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
                        max_results: max_res,
                        require_overlay_edge: true,
                        overlay_role_mask: Some(&[1, 2, 2]),
                        required_role_mask: 3, cancel_flag: None,
                    },
                    |path, _, _| {
                        dual_role_cycles.push(path.to_vec());
                        Ok(())
                    },
                )
                .unwrap();
            assert_eq!(dual_role_cycles, vec![vec![0usize, 33]]);
        }
    }

    #[test]
    fn allow_protocol_repeats_admits_6hop_protocol_reentry_and_rejects_swap_repeats_before_cap() {
        // 6-hop figure-8 modeled after 26640825#76:
        // Tokens: 0(WETH), 1(USDC), 2(TOK_A), 3(TOK_B), 4(sUSDC), 5(TOK_C)
        // Valid 6-hop protocol-reentry cycle (re-enters USDC via protocol redeem edge 4):
        //   0: WETH -> USDC (pool 0, swap, 1.00)
        //   1: USDC -> TOK_A (pool 1, swap, 1.00)
        //   2: TOK_A -> TOK_B (pool 2, swap, overlay 1.08)
        //   3: TOK_B -> sUSDC (pool 3, swap, 1.00)
        //   4: sUSDC -> USDC (pool 4, PROTOCOL, 1.00)
        //   5: USDC -> WETH (pool 5, swap, 1.00)
        // Invalid higher-spread swap-only repeated-USDC cycle (must NEVER evict the valid cycle under max_results=1):
        //   6: TOK_B -> TOK_C (pool 6, swap, 1.25)
        //   7: TOK_C -> USDC (pool 7, SWAP — NOT protocol!, 1.25)
        //   8: WETH -> USDC (pool 8, swap, 1.00, alternate entry)
        let tokens = ["WETH", "USDC", "TOK_A", "TOK_B", "sUSDC", "TOK_C"];
        let base_edges = vec![
            (0u32, 1u32, 0u32, 100u32, 100u32, Some((100u32, 100u32))), // 0: WETH->USDC
            (1, 2, 1, 100, 100, Some((100, 100))),                      // 1: USDC->A
            (2, 3, 2, 95, 100, Some((95, 100))),                        // 2: A->B (victim overlay -> 108/100)
            (3, 4, 3, 100, 100, Some((100, 100))),                      // 3: B->sUSDC
            (4, 1, 4, 100, 100, Some((100, 100))),                      // 4: sUSDC->USDC (PROTOCOL)
            (1, 0, 5, 100, 100, Some((100, 100))),                      // 5: USDC->WETH
            (3, 5, 6, 125, 100, Some((125, 100))),                      // 6: B->C (swap, higher spread)
            (5, 1, 7, 125, 100, Some((125, 100))),                      // 7: C->USDC (SWAP, invalid repeat!)
        ];
        let is_proto = [0u8, 0, 0, 0, 1, 0, 0, 0];
        let funding = [0u32]; // WETH only
        let sigs = [(1u32, 2u32), (2, 3), (2, 6)];
        let owned = OwnedCompact::new(&base_edges, &tokens, 8, &sigs, &funding, 0.0, 1);
        let mut init_slices = owned.as_slices();
        init_slices.is_protocol = Some(&is_proto);

        let mut session = JointSessionState::new();
        session
            .reset_and_enumerate_slices(init_slices, |_, _, _| Ok(()))
            .unwrap();

        let (ov_words, ov_offsets) = pack_u32_words(&[(108, 100, Some((108, 100)))]);
        let sig_buys: Vec<u32> = sigs.iter().map(|s| s.0).collect();
        let sig_sells: Vec<u32> = sigs.iter().map(|s| s.1).collect();

        // 1. With allow_protocol_repeats=false, 6-hop repeated-USDC cycle is pruned.
        let mut without_proto = Vec::new();
        session
            .enumerate_with_overlay_slices(
                CompactJointOverlaySlices {
                    indices: &[2],
                    has_value: &[1],
                    val_float: &[1.08],
                    quote_float: &[1.08],
                    bigint_words: &ov_words,
                    bigint_offsets: &ov_offsets,
                    signal_buys: &sig_buys,
                    signal_sells: &sig_sells,
                    funding_tokens: &funding,
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 6.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: false,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
                    max_results: Some(1),
                    require_overlay_edge: true,
                    overlay_role_mask: None,
                    required_role_mask: 0, cancel_flag: None,
                },
                |path, _, _| {
                    without_proto.push(path.to_vec());
                    Ok(())
                },
            )
            .unwrap();
        assert!(without_proto.is_empty(), "expected 0 cycles without allow_protocol_repeats, got {:?}", without_proto);

        // 2. With allow_protocol_repeats=true and max_results=1, ONLY the valid protocol-reentry
        //    6-hop cycle [0, 1, 2, 3, 4, 5] is admitted — the higher-spread swap-repeat [0, 1, 2, 6, 7, 5]
        //    is rejected inline BEFORE best_by_pool_set and cannot evict it!
        let mut with_proto = Vec::new();
        session
            .enumerate_with_overlay_slices(
                CompactJointOverlaySlices {
                    indices: &[2],
                    has_value: &[1],
                    val_float: &[1.08],
                    quote_float: &[1.08],
                    bigint_words: &ov_words,
                    bigint_offsets: &ov_offsets,
                    signal_buys: &sig_buys,
                    signal_sells: &sig_sells,
                    funding_tokens: &funding,
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 6.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
                    max_results: Some(1),
                    require_overlay_edge: true,
                    overlay_role_mask: None,
                    required_role_mask: 0, cancel_flag: None,
                },
                |path, _, _| {
                    with_proto.push(path.to_vec());
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(with_proto, vec![vec![0usize, 1, 2, 3, 4, 5]]);

        // 3. Also verify finding the same 6-hop figure-8 when seeded from the closed 2-hop anchor (buy=5, sell=0)
        //    where left_token == right_token == USDC at hops=2!
        let mut from_meeting_anchor = Vec::new();
        session
            .enumerate_with_overlay_slices(
                CompactJointOverlaySlices {
                    indices: &[2],
                    has_value: &[1],
                    val_float: &[1.08],
                    quote_float: &[1.08],
                    bigint_words: &ov_words,
                    bigint_offsets: &ov_offsets,
                    signal_buys: &[5u32],
                    signal_sells: &[0u32],
                    funding_tokens: &funding,
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 6.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 512.0 * 1024.0 * 1024.0,
                    max_results: Some(4),
                    require_overlay_edge: true,
                    overlay_role_mask: None,
                    required_role_mask: 0, cancel_flag: None,
                },
                |path, _, _| {
                    from_meeting_anchor.push(path.to_vec());
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(from_meeting_anchor, vec![vec![0usize, 1, 2, 3, 4, 5]]);
    }

    #[test]
    fn incremental_overlay_projection_cache_matches_cold_dfs_bit_for_bit() {
        // Build a 2-hub / 6-token graph with hop_tokens_per_step=2 so top-K neighbor selection
        // exercises the flat-scratch intrusive-list sorter AND incremental projection cache!
        let mut words = Vec::new();
        let mut offsets = vec![0u32];
        let mut push_edge = |n: u32, d: u32| {
            words.push(n);
            offsets.push(words.len() as u32);
            words.push(d);
            offsets.push(words.len() as u32);
            words.push(n);
            offsets.push(words.len() as u32);
            words.push(d);
            offsets.push(words.len() as u32);
        };
        // Edges:
        // 0: 0 -> 1 (pool 0) 1.00
        // 1: 1 -> 0 (pool 1) 1.00
        // 2: 0 -> 2 (pool 2) 1.00
        // 3: 2 -> 0 (pool 3) 1.00
        // 4: 0 -> 3 (pool 4) 0.99
        // 5: 3 -> 0 (pool 5) 0.99
        // 6: 1 -> 2 (pool 6) 1.00
        // 7: 2 -> 1 (pool 7) 1.00
        let from = [0u32, 1, 0, 2, 0, 3, 1, 2];
        let to = [1u32, 0, 2, 0, 3, 0, 2, 1];
        let pool = [0u32, 1, 2, 3, 4, 5, 6, 7];
        let has_value = [1u8; 8];
        let val_float = [1.0, 1.0, 1.0, 1.0, 0.99, 0.99, 1.0, 1.0];
        let quote_float = val_float;
        for &r in &val_float {
            let n = (r * 1000.0) as u32;
            push_edge(n, 1000);
        }
        let token_names: Vec<String> = (0..4).map(|i| format!("T{i}")).collect();

        let make_session = || {
            let mut s = JointSessionState::new();
            s.reset_and_enumerate_slices(
                CompactJointSlices {
                    from: &from,
                    to: &to,
                    pool: &pool,
                    has_value: &has_value,
                    val_float: &val_float,
                    quote_float: &quote_float,
                    bigint_words: &words,
                    bigint_offsets: &offsets,
                    token_names: token_names.clone(),
                    pools_len: 8,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0u32],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 2.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                    extra_resource_offsets: None,
                    extra_resource_pools: None,
                    is_protocol: None,
                },
                |_, _, _| Ok(()),
            )
            .unwrap();
            s
        };

        let mut warm_session = make_session();

        // Run 3 consecutive frames on warm_session (frame 2 keeps edge 0 unchanged and mutates edge 4;
        // frame 3 repeats frame 2 so all tokens hit the incremental projection cache!) and compare
        // bit-for-bit against a brand-new cold session on every frame!
        let frames: Vec<Vec<(u32, u32, f64)>> = vec![
            vec![(0, 1050, 1.05), (4, 1020, 1.02)],
            vec![(0, 1050, 1.05), (4, 1090, 1.09)],
            vec![(0, 1050, 1.05), (4, 1090, 1.09)],
        ];

        for frame in &frames {
            let mut ov_indices = Vec::new();
            let mut ov_has_val = Vec::new();
            let mut ov_vf = Vec::new();
            let mut ov_qf = Vec::new();
            let mut ov_words = Vec::new();
            let mut ov_offsets = vec![0u32];
            for &(idx, num, f) in frame {
                ov_indices.push(idx);
                ov_has_val.push(1u8);
                ov_vf.push(f);
                ov_qf.push(f);
                ov_words.push(num);
                ov_offsets.push(ov_words.len() as u32);
                ov_words.push(1000);
                ov_offsets.push(ov_words.len() as u32);
                ov_words.push(num);
                ov_offsets.push(ov_words.len() as u32);
                ov_words.push(1000);
                ov_offsets.push(ov_words.len() as u32);
            }
            let sig_buys = [0u32, 4u32];
            let sig_sells = [1u32, 5u32];
            let mk_slices = || CompactJointOverlaySlices {
                indices: &ov_indices,
                has_value: &ov_has_val,
                val_float: &ov_vf,
                quote_float: &ov_qf,
                bigint_words: &ov_words,
                bigint_offsets: &ov_offsets,
                signal_buys: &sig_buys,
                signal_sells: &sig_sells,
                funding_tokens: &[0u32],
                funding_empty: false,
                min_spread_bps: 10.0,
                max_hops: 4.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                allow_protocol_repeats: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 100.0,
                hop_tokens_per_step: 2.0,
                deadline_at_ms: f64::INFINITY,
                threads: 1,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                max_results: Some(16),
                require_overlay_edge: true,
                overlay_role_mask: None,
                required_role_mask: 0, cancel_flag: None,
            };

            let mut warm_out = Vec::new();
            warm_session
                .enumerate_with_overlay_slices(mk_slices(), |p, n, d| {
                    warm_out.push((p.to_vec(), n.clone(), d.clone()));
                    Ok(())
                })
                .unwrap();

            let cold_session = make_session();
            let mut cold_out = Vec::new();
            cold_session
                .enumerate_with_overlay_slices(mk_slices(), |p, n, d| {
                    cold_out.push((p.to_vec(), n.clone(), d.clone()));
                    Ok(())
                })
                .unwrap();

            assert_eq!(warm_out, cold_out);
            assert!(!warm_out.is_empty());
        }

        // Verify `value_only` update and `hop_changed` both bump `base_revision` and invalidate
        // `overlay_proj_cache` so stale cached token projections are never served.
        let rev_before = warm_session.base_revision;
        assert!(
            !warm_session.overlay_proj_cache.read().unwrap().entries.is_empty(),
            "overlay_proj_cache should be populated after warm overlay enumeration"
        );
        let mut vo_words = Vec::new();
        let mut vo_offsets = vec![0u32];
        vo_words.push(1000);
        vo_offsets.push(vo_words.len() as u32);
        vo_words.push(1000);
        vo_offsets.push(vo_words.len() as u32);
        vo_words.push(1250);
        vo_offsets.push(vo_words.len() as u32);
        vo_words.push(1000);
        vo_offsets.push(vo_words.len() as u32);
        warm_session
            .update_and_enumerate_slices(
                CompactJointDeltaSlices {
                    indices: &[2u32],
                    from: &[1u32],
                    to: &[2u32],
                    pool: &[2u32],
                    has_value: &[1u8],
                    val_float: &[1.25],
                    quote_float: &[1.0],
                    bigint_words: &vo_words,
                    bigint_offsets: &vo_offsets,
                    new_token_names: Vec::new(),
                    pools_len: 10,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0u32],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 2.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                    removed_indices: None,
                    value_only: Some(&[1u8]),
                    slot_orders: None,
                    slots_len: None,
                    extra_resource_offsets: None,
                    extra_resource_pools: None,
                    is_protocol: None,
                },
                |_p, _n, _d| Ok(()),
            )
            .unwrap();
        assert!(
            warm_session.base_revision > rev_before,
            "value_only delta must bump base_revision"
        );
        assert!(
            warm_session.overlay_proj_cache.read().unwrap().entries.is_empty(),
            "value_only delta must clear overlay_proj_cache"
        );

        let rev_after_vo = warm_session.base_revision;
        warm_session
            .update_and_enumerate_slices(
                CompactJointDeltaSlices {
                    indices: &[],
                    from: &[],
                    to: &[],
                    pool: &[],
                    has_value: &[],
                    val_float: &[],
                    quote_float: &[],
                    bigint_words: &[],
                    bigint_offsets: &[0u32],
                    new_token_names: Vec::new(),
                    pools_len: 10,
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0u32],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 3.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                    removed_indices: None,
                    value_only: None,
                    slot_orders: None,
                    slots_len: None,
                    extra_resource_offsets: None,
                    extra_resource_pools: None,
                    is_protocol: None,
                },
                |_p, _n, _d| Ok(()),
            )
            .unwrap();
        assert!(
            warm_session.base_revision > rev_after_vo,
            "hop_changed delta must bump base_revision"
        );
    }

    #[test]
    fn dormant_update_slots_preserves_frozen_closure_and_lazy_expansion_keeps_80_hubs() {
        let num_hubs = 80usize;
        let mut from = Vec::new();
        let mut to = Vec::new();
        let mut pool = Vec::new();
        let mut has_value = Vec::new();
        let mut val_float = Vec::new();
        let mut quote_float = Vec::new();
        let mut words = Vec::new();
        let mut offsets = vec![0u32];

        for i in 1..num_hubs {
            // 0 -> i (rate 1.0)
            from.push(0u32);
            to.push(i as u32);
            pool.push((i * 2) as u32);
            has_value.push(1u8);
            val_float.push(1.0);
            quote_float.push(1.0);
            for _ in 0..4 {
                words.push(1000u32);
                offsets.push(words.len() as u32);
            }
            // i -> 0 (rate 0.99)
            from.push(i as u32);
            to.push(0u32);
            pool.push((i * 2 + 1) as u32);
            has_value.push(1u8);
            val_float.push(0.99);
            quote_float.push(0.99);
            words.extend_from_slice(&[990u32, 1000, 990, 1000]);
            for k in 1..=4 {
                offsets.push((words.len() - (4 - k)) as u32);
            }
        }
        let token_names: Vec<String> = (0..num_hubs).map(|i| format!("tok_{i}")).collect();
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
                token_names,
                pools_len: 512,
                signal_buys: &[],
                signal_sells: &[],
                funding_tokens: &[0u32],
                funding_empty: false,
                min_spread_bps: 5.0,
                max_hops: 4.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                prefix_pruning_enabled: true,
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

        let initial_hubs: Vec<u32> = (0..79u32).collect();
        let stats = session
            .build_frozen_closure_with_hops(&initial_hubs, true, 3)
            .unwrap();
        assert_eq!(stats.hub_count, 79);
        let rev0 = session.base_revision();

        // Append a dormant standby slot (`has_value = 0`) touching hub 79 and introducing new token 80
        let standby_slot = from.len() as u32;
        let mutated = session
            .update_slots_slices(CompactJointDeltaSlices {
                indices: &[standby_slot, standby_slot + 1],
                from: &[79u32, 80u32],
                to: &[0u32, 0u32],
                pool: &[300u32, 301u32],
                has_value: &[0u8, 0u8],
                val_float: &[1.0, 1.0],
                quote_float: &[1.0, 1.0],
                bigint_words: &[1u32, 1u32, 1u32, 1u32],
                bigint_offsets: &[0u32, 1, 2, 2, 2, 3, 4, 4, 4],
                new_token_names: vec!["tok_80".into()],
                pools_len: 512,
                signal_buys: &[],
                signal_sells: &[],
                funding_tokens: &[0u32],
                funding_empty: false,
                min_spread_bps: 5.0,
                max_hops: 4.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 100.0,
                hop_tokens_per_step: 0.0,
                deadline_at_ms: f64::INFINITY,
                threads: 1,
                memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                removed_indices: None,
                value_only: Some(&[0u8, 0u8]),
                slot_orders: Some(&[
                    ((standby_slot as u64 + 1) * SLOT_ORDER_STEP) as f64,
                    ((standby_slot as u64 + 2) * SLOT_ORDER_STEP) as f64,
                ]),
                slots_len: Some(standby_slot + 2),
                extra_resource_offsets: None,
                extra_resource_pools: None,
                is_protocol: None,
            })
            .unwrap();
        assert!(!mutated, "pure dormant standby update_slots must not mark base_graph_mutated");
        assert_eq!(session.base_revision(), rev0, "dormant standby update must not bump base_revision");
        assert!(session.frozen_closure().is_some(), "dormant standby update must preserve cached FrozenClosureTable");
        assert_eq!(session.outgoing_csr.offsets.len(), 82, "CSR offsets must extend cleanly for new dormant tokens");
        assert_eq!(session.incoming_csr.offsets.len(), 82);

        // Wake `standby_slot` (`79 -> 0` at +500 bps): ARCH-07 guarantees NO wasted full table
        // rebuild on long-tail hub 79 — `FrozenClosureTable` covers it losslessly via `OwnedSparse`!
        let cached_before = session.frozen_closure().unwrap();
        let mut emitted = Vec::new();
        session
            .enumerate_with_frozen_closure_slices(
                CompactJointOverlaySlices {
                    indices: &[standby_slot],
                    has_value: &[1u8],
                    val_float: &[1.05],
                    quote_float: &[1.05],
                    bigint_words: &[1050u32, 1000, 1050, 1000],
                    bigint_offsets: &[0u32, 1, 2, 3, 4],
                    signal_buys: &[],
                    signal_sells: &[],
                    funding_tokens: &[0u32],
                    funding_empty: false,
                    min_spread_bps: 10.0,
                    max_hops: 4.0,
                    allow_repeated_pools: false,
                    allow_repeated_tokens: false,
                    allow_protocol_repeats: true,
                    prefix_pruning_enabled: true,
                    max_prefix_drawdown_bps: 100.0,
                    hop_tokens_per_step: 0.0,
                    deadline_at_ms: f64::INFINITY,
                    threads: 1,
                    memory_limit_bytes: 64.0 * 1024.0 * 1024.0,
                    max_results: Some(32),
                    require_overlay_edge: true,
                    overlay_role_mask: None,
                    required_role_mask: 0, cancel_flag: None,
                },
                |path, n, d| {
                    emitted.push((path.to_vec(), n.clone(), d.clone()));
                    Ok(())
                },
            )
            .unwrap();
        assert!(!emitted.is_empty(), "woken dormant standby slot must emit profitable cycle");
        let cached_after = session.frozen_closure().unwrap();
        assert!(
            Arc::ptr_eq(&cached_before, &cached_after),
            "ARCH-07: waking a long-tail standby slot must NOT rebuild FrozenClosureTable"
        );
        assert_eq!(cached_after.hub_tokens().len(), 79);
    }

    #[test]
    fn prewarm_endpoint_signals_exact_parity_cache_and_sub_5ms_latency() {
        // 1. Exact parity test: verify val(b) * val(s) > 1 selection, pool conflict exclusion,
        //    and direct-bucket short-circuit (`if pick(direct) === undefined { pick(general) }`).
        // Tokens: 0=WETH (funding), 1=HUB (center token), 2=T2 (non-funding)
        // Incoming to HUB (buys):
        //   slot 0: 0 -> 1, pool 10, val = 1.05 (direct funding neighbor!)
        //   slot 1: 2 -> 1, pool 11, val = 1.02 (general neighbor)
        // Outgoing from HUB (sells):
        //   slot 2: 1 -> 0, pool 10 (CONFLICTS with slot 0!), val = 1.20
        //   slot 3: 1 -> 0, pool 12 (direct funding neighbor, NO conflict), val = 1.04 -> spread 1.05*1.04 - 1 = 0.092 > 0!
        //   slot 4: 1 -> 2, pool 13 (general neighbor), val = 1.10 -> for buy=slot 0, direct slot 3 ALREADY picked, so general slot 4 MUST NOT also be paired for buy=slot 0!
        //   slot 5: 1 -> 0, pool 14 (direct funding, val = 0.90 -> 1.02*0.90 = 0.918 <= 1, rejected in direct -> short-circuits general for buy=slot 1 too!)
        // Wait: let's test BOTH positive match in direct (slot 0 -> slot 3) AND general fallback when direct is empty!
        let from = vec![0u32, 2, 1, 1, 1];
        let to = vec![1u32, 1, 0, 0, 2];
        let pool = vec![10u32, 11, 10, 12, 13];
        let has_value = vec![1u8; 5];
        let val_float = vec![1.05, 1.02, 1.20, 1.04, 1.10];
        let quote_float = val_float.clone();
        let mut words = Vec::new();
        let mut offsets = vec![0u32];
        for (n, d) in [
            (105u32, 100u32),
            (102, 100),
            (120, 100),
            (104, 100),
            (110, 100),
        ] {
            words.extend_from_slice(&[n, d, n, d]);
            for k in 1..=4 {
                offsets.push((words.len() - (4 - k)) as u32);
            }
        }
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
                token_names: vec!["WETH".into(), "HUB".into(), "T2".into()],
                pools_len: 32,
                signal_buys: &[],
                signal_sells: &[],
                funding_tokens: &[0],
                funding_empty: false,
                min_spread_bps: 1.0,
                max_hops: 4.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                prefix_pruning_enabled: true,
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

        let res = session.prewarm_endpoint_signals(2, &[0], 1024).unwrap();
        assert_eq!(res.warmed_tokens, 2);
        assert_eq!(res.liquidity_hubs[0], 1, "HUB has highest degree (5)");
        let hub_pairs = res.pairs_by_token.iter().find(|p| p.token == 1).unwrap();
        // Matches TS `warmEndpointPairsAsync(HUB)` verbatim (`backrun-overlay-graph.ts:L2018-2087`):
        // - Outgoing from HUB:
        //     slot 2 (1->0, pool 10): buys token 0; sell bucket of token 0 has slot 0 (pool 10 CONFLICT -> skipped!)
        //     slot 3 (1->0, pool 12): buys token 0; sell bucket of token 0 has slot 0 (pool 10 -> MATCH, spread = 1.04*1.05)
        //     slot 4 (1->2, pool 13): buys token 2; sell bucket of token 2 has slot 1 (pool 11 -> MATCH, spread = 1.10*1.02)
        // - Incoming to HUB:
        //     slot 0 (0->1, pool 10): sells token 0; buy bucket of token 0 has slot 2 (conflict) & slot 3 (MATCH, spread = 1.04*1.05)
        //     slot 1 (2->1, pool 11): sells token 2; buy bucket of token 2 has slot 4 (MATCH, spread = 1.10*1.02)
        // Sorted descending by `spread = sellPrice / buyPrice = val(b) * val(s)`!
        assert_eq!(hub_pairs.buy_slots, vec![4, 4, 3, 3]);
        assert_eq!(hub_pairs.sell_slots, vec![1, 1, 0, 0]);
        assert!((hub_pairs.spreads[0] - (1.10 * 1.02)).abs() < 1e-12);
        assert!((hub_pairs.spreads[1] - (1.10 * 1.02)).abs() < 1e-12);
        assert!((hub_pairs.spreads[2] - (1.04 * 1.05)).abs() < 1e-12);
        assert!((hub_pairs.spreads[3] - (1.04 * 1.05)).abs() < 1e-12);

        // Repeat call on same base_revision hits cache immediately!
        let res_cached = session.prewarm_endpoint_signals(2, &[0], 1024).unwrap();
        assert_eq!(res_cached.base_revision, res.base_revision);
        assert_eq!(res_cached.pairs_by_token.len(), res.pairs_by_token.len());

        // 2. Latency benchmark on a large synthetic mainnet-scale graph (500 tokens, 4,000 edges):
        //    must finish in < 5ms in release (replacing 2.72s JS prewarmEndpointSignals)!
        let n_tok = 500u32;
        let mut l_from = Vec::with_capacity(4000);
        let mut l_to = Vec::with_capacity(4000);
        let mut l_pool = Vec::with_capacity(4000);
        let mut l_has = Vec::with_capacity(4000);
        let mut l_vf = Vec::with_capacity(4000);
        let mut l_qf = Vec::with_capacity(4000);
        let mut l_words = Vec::with_capacity(16000);
        let mut l_offs = Vec::with_capacity(16001);
        l_offs.push(0u32);
        let mut pid = 0u32;
        for t in 2..n_tok {
            for hub in 0..4u32 {
                let n1 = 995 + ((t + hub) % 20);
                let n2 = 995 + ((t * 3 + hub) % 20);
                for (u, v, num) in [(hub, t, n1), (t, hub, n2)] {
                    l_from.push(u);
                    l_to.push(v);
                    l_pool.push(pid);
                    l_has.push(1);
                    let f = num as f64 / 1000.0;
                    l_vf.push(f);
                    l_qf.push(f);
                    l_words.extend_from_slice(&[num, 1000, num, 1000]);
                    for k in 1..=4 {
                        l_offs.push((l_words.len() - (4 - k)) as u32);
                    }
                }
                pid += 1;
            }
        }
        let mut big_session = JointSessionState::new();
        big_session
            .reset_slots_slices(CompactJointSlices {
                from: &l_from,
                to: &l_to,
                pool: &l_pool,
                has_value: &l_has,
                val_float: &l_vf,
                quote_float: &l_qf,
                bigint_words: &l_words,
                bigint_offsets: &l_offs,
                token_names: (0..n_tok).map(|i| format!("T{i}")).collect(),
                pools_len: pid,
                signal_buys: &[],
                signal_sells: &[],
                funding_tokens: &[0, 1],
                funding_empty: false,
                min_spread_bps: 1.0,
                max_hops: 4.0,
                allow_repeated_pools: false,
                allow_repeated_tokens: false,
                prefix_pruning_enabled: true,
                max_prefix_drawdown_bps: 100.0,
                hop_tokens_per_step: 0.0,
                deadline_at_ms: f64::INFINITY,
                threads: 1,
                memory_limit_bytes: 128.0 * 1024.0 * 1024.0,
                extra_resource_offsets: None,
                extra_resource_pools: None,
                is_protocol: None,
            })
            .unwrap();
        let big_res = big_session.prewarm_endpoint_signals(8, &[0, 1], 1024).unwrap();
        assert_eq!(big_res.warmed_tokens, 8);
        assert!(big_res.pairs_by_token.iter().any(|p| !p.buy_slots.is_empty()));
        let max_ms = if cfg!(debug_assertions) { 100.0 } else { 5.0 };
        assert!(
            big_res.elapsed_ms < max_ms,
            "native prewarm_endpoint_signals took {:.3}ms (limit {:.1}ms)",
            big_res.elapsed_ms,
            max_ms
        );
    }
}
